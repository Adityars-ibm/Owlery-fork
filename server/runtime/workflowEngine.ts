import { spawn } from 'node:child_process'
import fs from 'node:fs'
import process from 'node:process'
import type {
  Agent,
  Message,
  Run,
  Task,
  TaskWorkflow,
  TaskWorkflowStepState,
} from '../db.ts'
import { DEFAULT_EPHEMERAL_STEP_ROLE_PROMPT } from '../bob.ts'
import type { WorkflowContext } from '../bob.ts'
import { createTaskWorktreeAsync, isGitRepo } from '../worktree.ts'
import {
  formatStepsSummary,
  makeHttpError,
  truncateSummary,
} from './state.ts'
import type { RuntimeContext } from './state.ts'

const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024
const COMMAND_HEAD_KEEP_BYTES = 16 * 1024
const COMMAND_TAIL_KEEP_BYTES = 48 * 1024
const DEFAULT_COMMAND_TIMEOUT_SEC = 300
const COMMAND_SIGKILL_GRACE_MS = 1500

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const secs = ms / 1000
  if (secs < 60) return `${secs.toFixed(1)}s`
  const mins = Math.floor(secs / 60)
  const remSecs = Math.round(secs - mins * 60)
  return `${mins}m ${remSecs}s`
}

function makeFence(text: string): string {
  let maxLen = 3
  const matches = text.match(/`+/g)
  if (matches) {
    for (const m of matches) {
      if (m.length + 1 > maxLen) maxLen = m.length + 1
    }
  }
  return '`'.repeat(Math.max(4, maxLen))
}

function createBoundedOutputBuffer() {
  let totalBytes = 0
  let truncated = false
  let headChunks: Buffer[] = []
  let headBytes = 0
  let tailBuf = Buffer.alloc(0)
  let rawBuf = Buffer.alloc(0)

  const append = (chunk: Buffer): string => {
    const chunkStr = chunk.toString('utf8')
    totalBytes += chunk.length
    if (!truncated) {
      if (rawBuf.length + chunk.length <= MAX_COMMAND_OUTPUT_BYTES) {
        rawBuf = Buffer.concat([rawBuf, chunk])
        return chunkStr
      }
      truncated = true
      const headSlice = rawBuf.subarray(0, Math.min(rawBuf.length, COMMAND_HEAD_KEEP_BYTES))
      headChunks = [Buffer.from(headSlice)]
      headBytes = headSlice.length
      tailBuf = Buffer.from(rawBuf)
      rawBuf = Buffer.alloc(0)
    }
    if (headBytes < COMMAND_HEAD_KEEP_BYTES) {
      const need = COMMAND_HEAD_KEEP_BYTES - headBytes
      const take = chunk.subarray(0, need)
      headChunks.push(Buffer.from(take))
      headBytes += take.length
    }
    const combined = Buffer.concat([tailBuf, chunk])
    tailBuf =
      combined.length > COMMAND_TAIL_KEEP_BYTES
        ? combined.subarray(combined.length - COMMAND_TAIL_KEEP_BYTES)
        : combined
    return chunkStr
  }

  const getText = (): string => {
    if (!truncated) {
      return rawBuf.toString('utf8')
    }
    const head = Buffer.concat(headChunks).toString('utf8')
    const tail = tailBuf.toString('utf8')
    return `${head}\n... [output truncated: ${totalBytes} bytes total] ...\n${tail}`
  }

  const isTruncated = (): boolean => truncated

  return { append, getText, isTruncated }
}

function tailOutputForNote(text: string, maxLines = 20, maxChars = 1500): string {
  const trimmed = text.trim()
  if (!trimmed) return '(no output)'
  const lines = trimmed.split(/\r?\n/)
  const sliced = lines.slice(-maxLines).join('\n')
  if (sliced.length <= maxChars) return sliced
  return `…${sliced.slice(sliced.length - (maxChars - 1))}`
}

function killProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (process.platform !== 'win32' && pid && pid > 0) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Fall back to killing the direct child handle below.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Process may already have exited.
  }
}

export interface WorkflowEngineDeps {
  enqueueTask: (
    agent: Agent,
    triggerMessage: Message | null,
    promptOverride: string | null,
    hopCount: number,
    taskId: string | null,
    workflowContext?: WorkflowContext | null,
    overrides?: {
      maxTurnsOverride?: number | null
      maxCostOverrideUsd?: number | null
      reservedBudgetUsd?: number | null
      freshSession?: boolean
    },
  ) => Run
  enqueueEphemeralWorkflowStep: (
    projectId: string,
    taskId: string,
    opts: {
      name: string
      rolePrompt: string
      prompt: string
      workflowContext: WorkflowContext
      reservedBudgetUsd?: number | null
    },
  ) => Run
  cancelRunInternal: (runId: string, opts?: { skipWorkflowPause?: boolean }) => Run | null
}

export function createWorkflowEngine(ctx: RuntimeContext, deps: WorkflowEngineDeps) {
  const {
    db,
    safeEmit,
    emitTaskWorkflow,
    ensureGuardrailApproval,
    postSystemMessage,
    getAvailableTaskBudget,
    autoResolveWorkflowApprovals,
    autoResolveWorkflowProposalApprovals,
    activeCommands,
    workerPromises,
    getApiUrl,
    worktreeRoot,
    computeReadOnlyPr,
    isShuttingDown,
    incrementInFlightTaskWorker,
    decrementInFlightTaskWorker,
  } = ctx

  function pauseWorkflowIfActiveStepRun(
    taskId: string | null,
    runId: string,
    reason = 'Step run cancelled',
  ): void {
    if (!taskId) return
    try {
      const wf = db.getTaskWorkflow(taskId)
      if (!wf || wf.status !== 'running') return
      const step = wf.steps[wf.current_step_index]
      if (!step || step.run_id !== runId) return
      const nextSteps = wf.steps.map((s, idx) =>
        idx === wf.current_step_index ? { ...s, status: 'failed' as const } : s,
      )
      const updated = db.updateTaskWorkflow(wf.id, {
        status: 'paused',
        steps: nextSteps,
        last_error: reason,
      })
      if (updated) {
        safeEmit({ type: 'task_workflow.updated', projectId: updated.project_id, payload: updated })
      }
    } catch (err) {
      console.error(`[events] failed to pause workflow for cancelled run=${runId}:`, err)
    }
  }

  function failOrPauseWorkflowStep(
    wfCtx: WorkflowContext,
    runId: string,
    mode: 'failed' | 'paused',
    errMsg: string,
  ): void {
    try {
      const currentWf = db.getTaskWorkflowById(wfCtx.workflowId)
      if (!currentWf) return
      if (
        currentWf.status === 'paused' ||
        currentWf.status === 'cancelled' ||
        currentWf.status === 'completed' ||
        currentWf.status === 'failed'
      ) {
        return
      }
      const step = currentWf.steps[wfCtx.stepIndex]
      if (
        !step ||
        currentWf.current_step_index !== wfCtx.stepIndex ||
        currentWf.status !== 'running' ||
        (step.run_id && step.run_id !== runId)
      ) {
        return
      }
      const nextSteps = currentWf.steps.map((s, idx) =>
        idx === wfCtx.stepIndex ? { ...s, status: 'failed' as const } : s,
      )
      const updated = db.updateTaskWorkflow(currentWf.id, {
        status: mode,
        steps: nextSteps,
        last_error: errMsg,
      })
      if (updated) {
        safeEmit({ type: 'task_workflow.updated', projectId: updated.project_id, payload: updated })
      }
    } catch (err) {
      console.error(`[events] failed to update workflow step wf=${wfCtx.workflowId}:`, err)
    }
  }

  function isBudgetExceeded(
    wf: TaskWorkflow,
    taskId: string,
  ): { exceeded: boolean; totalCost: number; cap: number } {
    const task = db.getTask(taskId)
    const totalCost = db.getTaskTotalCostUsd(taskId)
    const caps: number[] = []
    if (task?.max_cost_usd !== null && task?.max_cost_usd !== undefined) {
      caps.push(task.max_cost_usd)
    }
    if (wf.max_cost_usd !== null && wf.max_cost_usd !== undefined) {
      caps.push(wf.max_cost_usd)
    }
    if (caps.length === 0) return { exceeded: false, totalCost, cap: 0 }
    const cap = Math.min(...caps)
    return { exceeded: totalCost >= cap, totalCost, cap }
  }

  function pauseForBudgetCap(wf: TaskWorkflow, totalCost: number, cap?: number): TaskWorkflow {
    const effectiveCap = cap ?? wf.max_cost_usd ?? 0
    const reason = `Paused: reached budget cap (${totalCost.toFixed(2)} / ${effectiveCap.toFixed(2)} Bobcoins)`
    const updated =
      db.updateTaskWorkflow(wf.id, {
        status: 'paused',
        last_error: reason,
      }) ?? wf
    emitTaskWorkflow(updated)
    const task = db.getTask(wf.task_id)
    if (task && task.max_cost_usd !== null && totalCost >= task.max_cost_usd) {
      ensureGuardrailApproval(
        task,
        'guardrail_budget',
        `Task budget ceiling reached (${totalCost.toFixed(2)} / ${task.max_cost_usd.toFixed(2)} Bobcoins)`,
        `Workflow **${wf.name}** paused because total task spend hit the configured ceiling of **${task.max_cost_usd.toFixed(2)} Bobcoins**.\n\n- **Raise ceiling** to allow additional spend.\n- **Switch to unlimited** to remove the task cap.\n- **Reject** to keep dispatch paused.`,
      )
    } else {
      postSystemMessage(
        wf.project_id,
        wf.task_id,
        `Workflow "${wf.name}" paused: budget cap reached (${totalCost.toFixed(2)} / ${effectiveCap.toFixed(2)} Bobcoins).`,
      )
    }
    return updated
  }

  function buildWorkflowContext(
    wf: TaskWorkflow,
    stepIndex: number,
    reviewNote?: string | null,
  ): WorkflowContext {
    const safeIdx = Math.min(Math.max(0, stepIndex), Math.max(0, wf.steps.length - 1))
    const step = wf.steps[safeIdx]
    return {
      workflowId: wf.id,
      workflowName: wf.name,
      stepIndex: safeIdx,
      totalSteps: wf.steps.length,
      stepAgent: step?.agent ?? '',
      stepInstruction: step?.instruction,
      gate: step?.gate ?? 'auto',
      loopCount: wf.loop_count,
      maxLoops: wf.max_loops,
      stepsSummary: formatStepsSummary(wf.steps, safeIdx),
      reviewNote: reviewNote ?? null,
      status: wf.status,
    }
  }

  function requireTaskWorkflow(taskId: string): TaskWorkflow {
    const wf = db.getTaskWorkflow(taskId)
    if (!wf) {
      throw makeHttpError('No workflow attached to this task', 404)
    }
    return wf
  }

  function requireOpenTaskForWorkflow(taskId: string): Task {
    const task = db.getTask(taskId)
    if (!task) throw makeHttpError('Task not found', 404)
    if (task.status === 'done') {
      throw makeHttpError(`Task "${task.title}" is already completed`, 409)
    }
    return task
  }

  function dispatchWorkflowStep(
    wf: TaskWorkflow,
    stepIndex: number,
    promptOverride: string | null,
    reviewNote?: string | null,
    handoffNotice?: string | null,
  ): TaskWorkflow {
    const budget = isBudgetExceeded(wf, wf.task_id)
    if (budget.exceeded) {
      return pauseForBudgetCap(wf, budget.totalCost, budget.cap)
    }

    const task = db.getTask(wf.task_id)
    if (!task) {
      throw makeHttpError('Task not found', 404)
    }
    if (task.status === 'done') {
      throw makeHttpError(`Task "${task.title}" is already completed`, 409)
    }

    const step = wf.steps[stepIndex]
    if (!step) {
      throw makeHttpError(`Invalid workflow step index: ${stepIndex}`, 400)
    }

    if (step.type === 'command') {
      return dispatchCommandStep(wf, task, stepIndex, step, handoffNotice)
    }

    const isEphemeral = step.ephemeral === true
    let agent: Agent | null = null
    if (!isEphemeral) {
      agent = db.getAgentByName(wf.project_id, step.agent)
      if (!agent || agent.status === 'paused') {
        const reason = !agent
          ? `Agent "${step.agent}" not found in project`
          : `Agent "${step.agent}" is paused`
        const paused =
          db.updateTaskWorkflow(wf.id, {
            status: 'paused',
            current_step_index: stepIndex,
            last_error: reason,
          }) ?? wf
        emitTaskWorkflow(paused)
        postSystemMessage(wf.project_id, wf.task_id, `Workflow "${wf.name}" paused: ${reason}.`)
        return paused
      }
    }

    const nextSteps: TaskWorkflowStepState[] = wf.steps.map((s, idx) =>
      idx === stepIndex
        ? { ...s, status: 'running', attempts: (s.attempts ?? 0) + 1 }
        : s,
    )
    const updatedWf =
      db.updateTaskWorkflow(wf.id, {
        status: 'running',
        current_step_index: stepIndex,
        steps: nextSteps,
        last_error: null,
      }) ?? wf

    const wfCtx = buildWorkflowContext(updatedWf, stepIndex, reviewNote)
    const prevStep = stepIndex > 0 ? wf.steps[stepIndex - 1] : null
    const defaultPromptLines = [
      `Execute workflow step ${stepIndex + 1}/${wf.steps.length} for "${wf.name}".`,
    ]
    if (step.instruction) {
      defaultPromptLines.push(`Instruction: ${step.instruction}`)
    }
    if (prevStep?.summary) {
      defaultPromptLines.push(`Previous step (${prevStep.agent}) summary: ${prevStep.summary}`)
    }
    if (reviewNote && reviewNote.trim()) {
      defaultPromptLines.push(`Note / Feedback: ${reviewNote.trim()}`)
    }
    const finalPrompt = promptOverride && promptOverride.trim()
      ? promptOverride.trim()
      : defaultPromptLines.join('\n')

    if (handoffNotice) {
      postSystemMessage(wf.project_id, wf.task_id, handoffNotice)
    }

    const available = getAvailableTaskBudget(task)
    const run = isEphemeral
      ? deps.enqueueEphemeralWorkflowStep(wf.project_id, wf.task_id, {
          name: step.agent,
          rolePrompt: step.role_prompt?.trim() || DEFAULT_EPHEMERAL_STEP_ROLE_PROMPT,
          prompt: finalPrompt,
          workflowContext: wfCtx,
          reservedBudgetUsd: Number.isFinite(available) ? available : null,
        })
      : deps.enqueueTask(agent!, null, finalPrompt, 0, wf.task_id, wfCtx, {
          freshSession: step.fresh_session === true,
          reservedBudgetUsd: Number.isFinite(available)
            ? Math.min(agent!.max_cost_usd ?? available, available)
            : agent!.max_cost_usd ?? null,
        })
    const stepsWithRun: TaskWorkflowStepState[] = nextSteps.map((s, idx) =>
      idx === stepIndex ? { ...s, run_id: run.id } : s,
    )
    const withRun =
      db.updateTaskWorkflow(wf.id, {
        steps: stepsWithRun,
      }) ?? updatedWf
    emitTaskWorkflow(withRun)
    return withRun
  }

  function dispatchCommandStep(
    wf: TaskWorkflow,
    initialTask: Task,
    stepIndex: number,
    step: TaskWorkflowStepState,
    handoffNotice?: string | null,
  ): TaskWorkflow {
    const label = (step.agent || 'verify').trim() || 'verify'
    const command = (step.command || '').trim()
    const timeoutSec = step.timeout_sec ?? DEFAULT_COMMAND_TIMEOUT_SEC
    const onFail = step.on_fail ?? 'pause'
    const saveArtifact = step.save_artifact !== false

    if (!command) {
      const reason = `Command step ${stepIndex + 1} (${label}) is missing a command`
      const paused =
        db.updateTaskWorkflow(wf.id, {
          status: 'paused',
          current_step_index: stepIndex,
          last_error: reason,
        }) ?? wf
      emitTaskWorkflow(paused)
      postSystemMessage(wf.project_id, wf.task_id, `Workflow "${wf.name}" paused: ${reason}.`)
      return paused
    }

    const run = db.createRun({
      project_id: wf.project_id,
      task_id: wf.task_id,
      agent_id: null,
      actor_name: label,
      status: 'running',
      prompt: command,
      cost_usd: 0,
    })
    safeEmit({ type: 'run.created', projectId: wf.project_id, payload: run })

    const nextSteps: TaskWorkflowStepState[] = wf.steps.map((s, idx) =>
      idx === stepIndex
        ? {
            ...s,
            status: 'running' as const,
            attempts: (s.attempts ?? 0) + 1,
            run_id: run.id,
            summary: null,
            exit_code: null,
            duration_ms: null,
            artifact_id: null,
          }
        : s,
    )
    const updatedWf =
      db.updateTaskWorkflow(wf.id, {
        status: 'running',
        current_step_index: stepIndex,
        steps: nextSteps,
        last_error: null,
      }) ?? wf
    emitTaskWorkflow(updatedWf)

    if (handoffNotice) {
      postSystemMessage(wf.project_id, wf.task_id, handoffNotice)
    }

    let cancelled = false
    let skipWorkflowPause = false
    let timedOut = false
    let activeChild: ReturnType<typeof spawn> | null = null
    let killGraceTimer: ReturnType<typeof setTimeout> | null = null

    const triggerKill = () => {
      if (!activeChild) return
      killProcessTree(activeChild, 'SIGTERM')
      if (!killGraceTimer) {
        killGraceTimer = setTimeout(() => {
          if (activeChild) killProcessTree(activeChild, 'SIGKILL')
        }, COMMAND_SIGKILL_GRACE_MS)
        killGraceTimer.unref?.()
      }
    }

    incrementInFlightTaskWorker(wf.task_id)

    const donePromise = (async () => {
      const startMs = Date.now()
      const outputBuf = createBoundedOutputBuffer()
      let cwd = ''
      let exitCode: number | null = null
      let spawnError: string | null = null

      try {
        const project = db.getProject(wf.project_id)
        if (!project) {
          throw new Error('Project not found')
        }

        let task: Task | null = db.getTask(wf.task_id) ?? initialTask
        if (task.worktree_path && fs.existsSync(task.worktree_path)) {
          cwd = task.worktree_path
        } else if (task.worktree_path === null && isGitRepo(project.path)) {
          const { worktreePath, branchName, setupError } = await createTaskWorktreeAsync(
            project.path,
            task.id,
            task.title,
            worktreeRoot,
            task.branch_name,
            {
              prUrl: task.pr_url,
              readOnlyPr: computeReadOnlyPr(task),
              setupCommand: project.worktree_setup_command,
            },
          )
          if (worktreePath || branchName) {
            task =
              db.updateTask(task.id, {
                worktree_path: worktreePath,
                branch_name: branchName,
              }) ?? task
            safeEmit({
              type: 'task.updated',
              projectId: project.id,
              payload: {
                ...task,
                sessions: db.listTaskSessions(task.id),
                workflow: db.getTaskWorkflow(task.id),
              },
            })
          }
          if (setupError && db.getTask(task.id)) {
            postSystemMessage(
              project.id,
              task.id,
              `Worktree setup command failed: ${setupError}`,
            )
          }
          cwd = worktreePath && fs.existsSync(worktreePath) ? worktreePath : project.path
        } else {
          cwd = project.path
        }

        if (cancelled || isShuttingDown()) {
          cancelled = true
        } else {
          await new Promise<void>((resolve) => {
            let settled = false
            let timeoutTimer: ReturnType<typeof setTimeout> | null = null
            const settle = () => {
              if (settled) return
              settled = true
              if (timeoutTimer) clearTimeout(timeoutTimer)
              if (killGraceTimer) {
                clearTimeout(killGraceTimer)
                killGraceTimer = null
              }
              activeChild = null
              resolve()
            }

            let child: ReturnType<typeof spawn>
            try {
              child = spawn('/bin/sh', ['-lc', command], {
                cwd,
                env: {
                  ...process.env,
                  OWLERY_PROJECT_ID: wf.project_id,
                  OWLERY_TASK_ID: wf.task_id,
                  OWLERY_RUN_ID: run.id,
                  OWLERY_API_URL: getApiUrl(),
                },
                stdio: ['ignore', 'pipe', 'pipe'],
                detached: process.platform !== 'win32',
              })
            } catch (err) {
              spawnError = err instanceof Error ? err.message : String(err)
              exitCode = 1
              settle()
              return
            }

            activeChild = child
            const emitChunk = (chunk: Buffer) => {
              const delta = outputBuf.append(chunk)
              safeEmit({
                type: 'run.delta',
                projectId: wf.project_id,
                payload: {
                  runId: run.id,
                  taskId: wf.task_id,
                  agentId: null,
                  agentName: label,
                  text: outputBuf.getText(),
                  delta,
                },
              })
            }

            child.stdout?.on('data', emitChunk)
            child.stderr?.on('data', emitChunk)

            timeoutTimer = setTimeout(() => {
              timedOut = true
              triggerKill()
            }, timeoutSec * 1000)
            timeoutTimer.unref?.()

            child.once('error', (err) => {
              spawnError = err instanceof Error ? err.message : String(err)
              exitCode = 1
              settle()
            })
            child.once('close', (code, signal) => {
              if (timedOut) {
                exitCode = code !== null && code !== 0 ? code : 124
              } else if (code !== null) {
                exitCode = code
              } else if (signal) {
                exitCode = 1
              } else {
                exitCode = 0
              }
              settle()
            })

            if (cancelled) {
              triggerKill()
            }
          })
        }
      } catch (err) {
        spawnError = err instanceof Error ? err.message : String(err)
        exitCode = 1
      }

      const durationMs = Math.max(0, Date.now() - startMs)
      const finishedAt = new Date().toISOString()
      const outputText = outputBuf.getText()
      const finalOutput = spawnError
        ? `${outputText}${outputText ? '\n' : ''}${spawnError}`
        : outputText
      const resolvedExitCode = exitCode ?? (cancelled ? null : 1)
      const passed = !cancelled && !timedOut && resolvedExitCode === 0

      if (cancelled || isShuttingDown()) {
        const updatedRun = db.updateRun(run.id, {
          status: 'cancelled',
          output: finalOutput,
          error: 'Cancelled',
          cost_usd: 0,
          finished_at: finishedAt,
        })
        if (updatedRun) {
          safeEmit({ type: 'run.updated', projectId: wf.project_id, payload: updatedRun })
        }
        if (!skipWorkflowPause) {
          const curWf = db.getTaskWorkflowById(wf.id)
          const curStep = curWf?.steps[stepIndex]
          if (
            curWf &&
            curWf.status === 'running' &&
            curWf.current_step_index === stepIndex &&
            curStep?.run_id === run.id
          ) {
            const pausedSteps = curWf.steps.map((s, idx) =>
              idx === stepIndex
                ? {
                    ...s,
                    status: 'failed' as const,
                    exit_code: resolvedExitCode,
                    duration_ms: durationMs,
                    summary: 'Cancelled',
                  }
                : s,
            )
            const pausedWf = db.updateTaskWorkflow(curWf.id, {
              status: 'paused',
              steps: pausedSteps,
              last_error: 'Step run cancelled',
            })
            if (pausedWf) emitTaskWorkflow(pausedWf)
          }
        }
        return
      }

      let artifactId: string | null = null
      if (saveArtifact && db.getTask(wf.task_id)) {
        try {
          const statusLabel = passed ? 'PASS' : timedOut ? 'TIMEOUT' : 'FAIL'
          const bodyText = finalOutput.trim() || '(no output)'
          const fence = makeFence(bodyText)
          const mdLines = [
            `# Proof of Work: ${label} (${statusLabel})`,
            '',
            `- **Workflow:** ${wf.name} (step ${stepIndex + 1}/${wf.steps.length})`,
            `- **Command:** \`${command}\``,
            `- **Status:** ${statusLabel} (exit ${resolvedExitCode ?? 'unknown'})`,
            `- **Duration:** ${formatDurationMs(durationMs)}`,
            `- **Working directory:** \`${cwd || '(unknown)'}\``,
            ...(outputBuf.isTruncated()
              ? ['- **Note:** Output exceeded 64 KB and was truncated (head + tail kept).']
              : []),
            '',
            '## Output',
            '',
            `${fence}text`,
            bodyText,
            fence,
            '',
          ]
          const summary = db.createTaskArtifact({
            project_id: wf.project_id,
            task_id: wf.task_id,
            title: `Proof of Work: ${label} (${passed ? 'PASS' : 'FAIL'})`,
            description: `${command} (exit ${resolvedExitCode ?? 'unknown'}, ${formatDurationMs(durationMs)})`,
            media_type: 'text/markdown',
            content: mdLines.join('\n'),
            is_base64: false,
            agent_name: label,
            run_id: run.id,
          })
          artifactId = summary.id
          safeEmit({
            type: 'task_artifact_created',
            projectId: wf.project_id,
            taskId: wf.task_id,
            artifact: summary,
          })
        } catch (err) {
          console.error(`[events] failed to save Proof-of-Work artifact run=${run.id}:`, err)
        }
      }

      if (passed) {
        const summary = `exit 0 (${formatDurationMs(durationMs)})`
        const updatedRun = db.updateRun(run.id, {
          status: 'completed',
          output: finalOutput,
          error: null,
          cost_usd: 0,
          finished_at: finishedAt,
        })
        if (updatedRun) {
          safeEmit({ type: 'run.updated', projectId: wf.project_id, payload: updatedRun })
        }

        const curWf = db.getTaskWorkflowById(wf.id)
        const curStep = curWf?.steps[stepIndex]
        if (
          !curWf ||
          curWf.status !== 'running' ||
          curWf.current_step_index !== stepIndex ||
          (curStep?.run_id && curStep.run_id !== run.id)
        ) {
          return
        }

        const completedSteps = curWf.steps.map((s, idx) =>
          idx === stepIndex
            ? {
                ...s,
                status: step.gate === 'approval' ? ('waiting_approval' as const) : ('completed' as const),
                summary,
                exit_code: 0,
                duration_ms: durationMs,
                artifact_id: artifactId,
              }
            : s,
        )

        if (step.gate === 'approval') {
          const waitingWf =
            db.updateTaskWorkflow(curWf.id, {
              status: 'waiting_approval',
              steps: completedSteps,
              last_error: null,
            }) ?? curWf
          emitTaskWorkflow(waitingWf)
          const nextStep = waitingWf.steps[stepIndex + 1]
          const briefLines = [
            `Command \`${command}\` **passed** (exit 0 in ${formatDurationMs(durationMs)}).`,
            ...(finalOutput.trim()
              ? ['', '```text', tailOutputForNote(finalOutput), '```']
              : []),
          ]
          const approval = db.createApproval({
            project_id: wf.project_id,
            task_id: wf.task_id,
            agent_id: null,
            agent_name: label,
            kind: 'standard',
            title: `${waitingWf.name}: Step ${stepIndex + 1} (${label}) approval`,
            brief: briefLines.join('\n'),
            next_agent: nextStep ? nextStep.agent : null,
            workflow_step_index: stepIndex,
          })
          safeEmit({ type: 'approval.created', projectId: wf.project_id, payload: approval })
          postSystemMessage(
            wf.project_id,
            wf.task_id,
            `Needs your approval: **${approval.title}** (from ${label}). Review in the Needs You inbox.`,
          )
        } else {
          const savedWf =
            db.updateTaskWorkflow(curWf.id, {
              steps: completedSteps,
              last_error: null,
            }) ?? curWf
          if (stepIndex + 1 < savedWf.steps.length) {
            const nextStep = savedWf.steps[stepIndex + 1]
            dispatchWorkflowStep(
              savedWf,
              stepIndex + 1,
              null,
              null,
              `Workflow "${savedWf.name}": Step ${stepIndex + 1} (${label}) passed [exit 0] → Step ${stepIndex + 2} (${nextStep.agent})`,
            )
          } else {
            finishWorkflowCompleted(savedWf, summary)
          }
        }
        return
      }

      // Failed or timed out
      const errMsg = timedOut
        ? `Command timed out after ${timeoutSec}s`
        : spawnError && resolvedExitCode === 1 && !outputText
          ? spawnError
          : `Command exited with code ${resolvedExitCode ?? 'unknown'}`
      const updatedRun = db.updateRun(run.id, {
        status: 'failed',
        output: finalOutput,
        error: errMsg,
        cost_usd: 0,
        finished_at: finishedAt,
      })
      if (updatedRun) {
        safeEmit({ type: 'run.updated', projectId: wf.project_id, payload: updatedRun })
      }

      const curWf = db.getTaskWorkflowById(wf.id)
      const curStep = curWf?.steps[stepIndex]
      if (
        !curWf ||
        curWf.status !== 'running' ||
        curWf.current_step_index !== stepIndex ||
        (curStep?.run_id && curStep.run_id !== run.id)
      ) {
        return
      }

      const failedSteps = curWf.steps.map((s, idx) =>
        idx === stepIndex
          ? {
              ...s,
              status: 'failed' as const,
              summary: `${errMsg} (${formatDurationMs(durationMs)})`,
              exit_code: resolvedExitCode,
              duration_ms: durationMs,
              artifact_id: artifactId,
            }
          : s,
      )

      if (onFail === 'send_back') {
        let prevAgentIdx = -1
        for (let i = stepIndex - 1; i >= 0; i -= 1) {
          if (curWf.steps[i].type !== 'command') {
            prevAgentIdx = i
            break
          }
        }
        if (prevAgentIdx !== -1 && curWf.loop_count < curWf.max_loops) {
          const nextLoopCount = curWf.loop_count + 1
          const targetStep = curWf.steps[prevAgentIdx]
          const resetSteps: TaskWorkflowStepState[] = failedSteps.map((s, idx) => {
            if (idx >= prevAgentIdx) {
              return {
                ...s,
                status: 'pending' as const,
                run_id: null,
                summary: null,
                exit_code: null,
                duration_ms: null,
                artifact_id: null,
              }
            }
            return s
          })
          const loopWf =
            db.updateTaskWorkflow(curWf.id, {
              loop_count: nextLoopCount,
              current_step_index: prevAgentIdx,
              steps: resetSteps,
              last_error: null,
            }) ?? curWf

          const outputTail = tailOutputForNote(finalOutput)
          const reviewNote = [
            `Verification command \`${command}\` failed (${errMsg}, ${formatDurationMs(durationMs)}).`,
            'Tail of output:',
            outputTail,
          ].join('\n')
          postSystemMessage(
            wf.project_id,
            wf.task_id,
            `Workflow "${curWf.name}" command step ${stepIndex + 1} (${label}) failed (${errMsg}) — sending back to step ${prevAgentIdx + 1} (${targetStep.agent}) [loop ${nextLoopCount}/${curWf.max_loops}].`,
          )
          const prompt = [
            `Verification failed for workflow "${curWf.name}" at step ${stepIndex + 1} (${label}) [loop ${nextLoopCount}/${curWf.max_loops}].`,
            reviewNote,
            targetStep.instruction ? `Original step instruction: ${targetStep.instruction}` : '',
          ]
            .filter(Boolean)
            .join('\n\n')
          dispatchWorkflowStep(loopWf, prevAgentIdx, prompt, reviewNote)
          return
        }

        const pauseReason =
          prevAgentIdx === -1
            ? `Paused: ${errMsg} (no prior agent step to loop back to)`
            : `Paused: ${errMsg} (max loops reached ${curWf.loop_count}/${curWf.max_loops})`
        const pausedWf =
          db.updateTaskWorkflow(curWf.id, {
            status: 'paused',
            steps: failedSteps,
            last_error: pauseReason,
          }) ?? curWf
        emitTaskWorkflow(pausedWf)
        postSystemMessage(
          wf.project_id,
          wf.task_id,
          `Workflow "${curWf.name}" command step ${stepIndex + 1} (${label}) failed: ${pauseReason}.`,
        )
        return
      }

      const pausedWf =
        db.updateTaskWorkflow(curWf.id, {
          status: 'paused',
          steps: failedSteps,
          last_error: errMsg,
        }) ?? curWf
      emitTaskWorkflow(pausedWf)
      postSystemMessage(
        wf.project_id,
        wf.task_id,
        `Workflow "${curWf.name}" paused at command step ${stepIndex + 1} (${label}): ${errMsg}.`,
      )
    })()

    activeCommands.set(run.id, {
      runId: run.id,
      taskId: wf.task_id,
      projectId: wf.project_id,
      cancel: (cancelOpts) => {
        cancelled = true
        if (cancelOpts?.skipWorkflowPause) {
          skipWorkflowPause = true
        }
        triggerKill()
      },
      done: donePromise,
    })

    workerPromises.add(donePromise)
    donePromise.finally(() => {
      activeCommands.delete(run.id)
      workerPromises.delete(donePromise)
      decrementInFlightTaskWorker(wf.task_id)
    })

    return updatedWf
  }

  function finishWorkflowCompleted(
    wf: TaskWorkflow,
    summary?: string | null,
  ): TaskWorkflow {
    const now = new Date().toISOString()
    const nextSteps: TaskWorkflowStepState[] = wf.steps.map((s, idx) => {
      if (s.status === 'waiting_approval') {
        return {
          ...s,
          status: 'completed',
          summary: summary && idx === wf.current_step_index ? truncateSummary(summary) : s.summary,
        }
      }
      return s
    })
    const completed =
      db.updateTaskWorkflow(wf.id, {
        status: 'completed',
        steps: nextSteps,
        last_error: null,
        completed_at: now,
      }) ?? wf
    emitTaskWorkflow(completed)
    const summaryText = summary?.trim() ? ` — ${summary.trim()}` : ''
    postSystemMessage(
      wf.project_id,
      wf.task_id,
      `Workflow "${wf.name}" completed${summaryText}`,
    )
    promoteNextQueuedWorkflow(completed.task_id)
    return completed
  }

  function promoteNextQueuedWorkflow(taskId: string): TaskWorkflow | null {
    const task = db.getTask(taskId)
    if (!task || task.status !== 'open') return null
    const current = db.getTaskWorkflow(taskId)
    if (
      current &&
      (current.status === 'idle' ||
        current.status === 'running' ||
        current.status === 'paused' ||
        current.status === 'waiting_approval')
    ) {
      return null
    }
    const next = db.getNextQueuedTaskWorkflow(taskId)
    if (!next) return null
    db.updateTaskWorkflow(next.id, { status: 'idle', last_error: null })
    postSystemMessage(
      next.project_id,
      next.task_id,
      `Starting queued workflow "${next.name}"...`,
    )
    return startTaskWorkflow(taskId)
  }

  function resolveSendBackTarget(
    steps: TaskWorkflowStepState[],
    target: string | number,
    currentStepIndex?: number,
  ): number {
    const maxIdx =
      currentStepIndex !== undefined && Number.isInteger(currentStepIndex)
        ? Math.min(Math.max(0, currentStepIndex), Math.max(0, steps.length - 1))
        : steps.length - 1
    let resolvedIdx: number
    if (typeof target === 'number') {
      if (!Number.isInteger(target) || target < 0 || target >= steps.length) {
        throw makeHttpError(
          `Invalid target step index ${target} (expected 0..${steps.length - 1})`,
          400,
        )
      }
      resolvedIdx = target
    } else {
      const trimmed = String(target ?? '').trim()
      if (!trimmed) {
        throw makeHttpError('target is required', 400)
      }
      if (/^\d+$/.test(trimmed)) {
        const idx = Number(trimmed)
        if (idx < 0 || idx >= steps.length) {
          throw makeHttpError(
            `Invalid target step index ${idx} (expected 0..${steps.length - 1})`,
            400,
          )
        }
        resolvedIdx = idx
      } else {
        const lower = trimmed.replace(/^@+/, '').toLowerCase()
        let matchIdx = -1
        for (let i = maxIdx; i >= 0; i -= 1) {
          if (steps[i].agent.toLowerCase() === lower) {
            matchIdx = i
            break
          }
        }
        if (matchIdx === -1) {
          const available = steps
            .slice(0, maxIdx + 1)
            .map((s, i) => `${i}:${s.agent}`)
            .join(', ')
          throw makeHttpError(
            `No workflow step matches target "${trimmed}" at or before step ${maxIdx} (available: ${available})`,
            400,
          )
        }
        resolvedIdx = matchIdx
      }
    }
    if (currentStepIndex !== undefined && resolvedIdx > maxIdx) {
      throw makeHttpError(
        `Cannot send back forward from step ${maxIdx} to step ${resolvedIdx}`,
        400,
      )
    }
    return resolvedIdx
  }

  function cancelWorkflowActiveStepRun(wf: TaskWorkflow): void {
    const step = wf.steps[wf.current_step_index]
    if (step?.run_id) {
      const r = db.getRun(step.run_id)
      if (r && (r.status === 'queued' || r.status === 'running')) {
        deps.cancelRunInternal(r.id, { skipWorkflowPause: true })
      }
    }
  }

  function startQueuedTaskWorkflow(taskId: string, workflowId: string): TaskWorkflow {
    const task = db.getTask(taskId)
    if (!task) throw makeHttpError('Task not found', 404)
    if (task.status === 'done') {
      throw makeHttpError(`Task "${task.title}" is already completed`, 409)
    }
    const target = db.getTaskWorkflowById(workflowId)
    if (!target || target.task_id !== taskId) {
      throw makeHttpError('Queued workflow not found for this task', 404)
    }
    if (target.status !== 'queued') {
      throw makeHttpError(`Workflow "${target.name}" is not queued (status: ${target.status})`, 409)
    }
    const current = db.getTaskWorkflow(taskId)
    if (
      current &&
      (current.status === 'idle' ||
        current.status === 'running' ||
        current.status === 'paused' ||
        current.status === 'waiting_approval')
    ) {
      throw makeHttpError('Task already has an active workflow', 409)
    }
    db.updateTaskWorkflow(target.id, { status: 'idle', last_error: null })
    return startTaskWorkflow(taskId)
  }

  function startTaskWorkflow(taskId: string, prompt?: string): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    const task = db.getTask(taskId)
    if (!task) throw makeHttpError('Task not found', 404)
    if (task.status === 'done') {
      throw makeHttpError(`Task "${task.title}" is already completed`, 409)
    }
    if (wf.status === 'running') {
      throw makeHttpError('Workflow is already running', 409)
    }
    autoResolveWorkflowProposalApprovals(taskId, 'approved', 'Workflow started')
    const resetSteps: TaskWorkflowStepState[] = wf.steps.map((s) => ({
      ...s,
      status: 'pending',
      run_id: null,
      summary: null,
      attempts: 0,
      ...(s.type === 'command'
        ? { exit_code: null, duration_ms: null, artifact_id: null }
        : {}),
    }))
    const resetWf =
      db.updateTaskWorkflow(wf.id, {
        status: 'idle',
        current_step_index: 0,
        loop_count: 0,
        steps: resetSteps,
        last_error: null,
        completed_at: null,
      }) ?? wf
    return dispatchWorkflowStep(resetWf, 0, prompt?.trim() || null)
  }

  function pauseTaskWorkflow(taskId: string, reason?: string): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled' || wf.status === 'failed') {
      throw makeHttpError(`Cannot pause a ${wf.status} workflow`, 409)
    }
    cancelWorkflowActiveStepRun(wf)
    const cleanReason = reason?.trim() || 'Paused'
    autoResolveWorkflowApprovals(taskId, 'rejected', cleanReason)
    const updated =
      db.updateTaskWorkflow(wf.id, {
        status: 'paused',
        last_error: cleanReason,
      }) ?? wf
    emitTaskWorkflow(updated)
    if (reason?.trim()) {
      postSystemMessage(wf.project_id, wf.task_id, `Workflow "${wf.name}" paused: ${cleanReason}`)
    }
    return updated
  }

  function resumeTaskWorkflow(taskId: string): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled') {
      throw makeHttpError(`Cannot resume a ${wf.status} workflow`, 409)
    }
    if (wf.status === 'waiting_approval') {
      throw makeHttpError(
        'Workflow is waiting for approval; approve or reject the pending request first',
        409,
      )
    }
    if (wf.status === 'running') return wf
    if (wf.status === 'idle') {
      return startTaskWorkflow(taskId)
    }
    const allFinished = wf.steps.every((s) => s.status === 'completed' || s.status === 'skipped')
    if (allFinished) {
      return finishWorkflowCompleted(wf)
    }
    const curStep = wf.steps[wf.current_step_index]
    if (curStep?.status === 'completed' || curStep?.status === 'skipped') {
      const nextIdx = wf.current_step_index + 1
      if (nextIdx < wf.steps.length) {
        const nextStep = wf.steps[nextIdx]
        return dispatchWorkflowStep(
          wf,
          nextIdx,
          null,
          null,
          `Workflow "${wf.name}": Step ${wf.current_step_index + 1} (${curStep.agent}) → Step ${nextIdx + 1} (${nextStep.agent})`,
        )
      }
      return finishWorkflowCompleted(wf)
    }
    return dispatchWorkflowStep(wf, wf.current_step_index, null, 'Resuming workflow step.')
  }

  function advanceTaskWorkflow(taskId: string, note?: string): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled') {
      throw makeHttpError(`Cannot advance a ${wf.status} workflow`, 409)
    }
    requireOpenTaskForWorkflow(taskId)
    cancelWorkflowActiveStepRun(wf)

    const idx = Math.min(Math.max(0, wf.current_step_index), wf.steps.length - 1)
    const cleanNote = note?.trim() || null
    autoResolveWorkflowApprovals(taskId, 'approved', cleanNote || 'Workflow step advanced')
    const nextSteps: TaskWorkflowStepState[] = wf.steps.map((s, i) => {
      if (i !== idx) return s
      const summary = cleanNote
        ? s.summary
          ? truncateSummary(`${s.summary} (note: ${cleanNote})`)
          : truncateSummary(cleanNote)
        : s.summary
      return { ...s, status: 'completed', summary }
    })

    const updatedWf =
      db.updateTaskWorkflow(wf.id, {
        steps: nextSteps,
        last_error: null,
      }) ?? wf

    if (idx + 1 < updatedWf.steps.length) {
      const curStep = updatedWf.steps[idx]
      const nextStep = updatedWf.steps[idx + 1]
      return dispatchWorkflowStep(
        updatedWf,
        idx + 1,
        null,
        cleanNote,
        `Workflow "${updatedWf.name}": Step ${idx + 1} (${curStep.agent}) → Step ${idx + 2} (${nextStep.agent})`,
      )
    }
    return finishWorkflowCompleted(updatedWf, cleanNote)
  }

  function skipTaskWorkflowStep(taskId: string): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled') {
      throw makeHttpError(`Cannot skip a step in a ${wf.status} workflow`, 409)
    }
    requireOpenTaskForWorkflow(taskId)
    cancelWorkflowActiveStepRun(wf)
    autoResolveWorkflowApprovals(taskId, 'rejected', 'Workflow step skipped')

    const idx = Math.min(Math.max(0, wf.current_step_index), wf.steps.length - 1)
    const nextSteps: TaskWorkflowStepState[] = wf.steps.map((s, i) =>
      i === idx ? { ...s, status: 'skipped' } : s,
    )
    const updatedWf =
      db.updateTaskWorkflow(wf.id, {
        steps: nextSteps,
        last_error: null,
      }) ?? wf

    if (idx + 1 < updatedWf.steps.length) {
      const curStep = updatedWf.steps[idx]
      const nextStep = updatedWf.steps[idx + 1]
      return dispatchWorkflowStep(
        updatedWf,
        idx + 1,
        null,
        null,
        `Workflow "${updatedWf.name}": Step ${idx + 1} (${curStep.agent}) skipped → Step ${idx + 2} (${nextStep.agent})`,
      )
    }
    return finishWorkflowCompleted(updatedWf)
  }

  function sendBackTaskWorkflow(
    taskId: string,
    target: string | number,
    feedback: string,
  ): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled') {
      throw makeHttpError(`Cannot send back a ${wf.status} workflow`, 409)
    }
    requireOpenTaskForWorkflow(taskId)
    const cleanFeedback = feedback.trim()
    if (!cleanFeedback) {
      throw makeHttpError('feedback is required', 400)
    }
    const targetIdx = resolveSendBackTarget(wf.steps, target, wf.current_step_index)
    cancelWorkflowActiveStepRun(wf)
    autoResolveWorkflowApprovals(taskId, 'rejected', cleanFeedback)

    if (wf.loop_count >= wf.max_loops) {
      const reason = `Paused: max loops reached (${wf.loop_count}/${wf.max_loops})`
      const paused =
        db.updateTaskWorkflow(wf.id, {
          status: 'paused',
          last_error: reason,
        }) ?? wf
      emitTaskWorkflow(paused)
      postSystemMessage(
        wf.project_id,
        wf.task_id,
        `Workflow "${wf.name}" paused: max loops reached (${wf.loop_count}/${wf.max_loops}). Feedback was: ${cleanFeedback}`,
      )
      return paused
    }

    const nextLoopCount = wf.loop_count + 1
    const resetSteps: TaskWorkflowStepState[] = wf.steps.map((s, i) => {
      if (i >= targetIdx) {
        return { ...s, status: 'pending', run_id: null, summary: null }
      }
      return s
    })
    const updatedWf =
      db.updateTaskWorkflow(wf.id, {
        loop_count: nextLoopCount,
        current_step_index: targetIdx,
        steps: resetSteps,
        last_error: null,
      }) ?? wf

    const targetStep = updatedWf.steps[targetIdx]
    postSystemMessage(
      wf.project_id,
      wf.task_id,
      `Workflow "${wf.name}" sent back to step ${targetIdx + 1} (${targetStep.agent}) [loop ${nextLoopCount}/${wf.max_loops}]: ${cleanFeedback}`,
    )
    const prompt = [
      `Revision requested for workflow "${wf.name}" step ${targetIdx + 1} (${targetStep.agent}) [loop ${nextLoopCount}/${wf.max_loops}].`,
      `Feedback: ${cleanFeedback}`,
      targetStep.instruction ? `Original step instruction: ${targetStep.instruction}` : '',
    ]
      .filter(Boolean)
      .join('\n')
    return dispatchWorkflowStep(updatedWf, targetIdx, prompt, cleanFeedback)
  }

  function completeTaskWorkflow(taskId: string, summary?: string): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled') {
      throw makeHttpError(`Cannot complete a ${wf.status} workflow`, 409)
    }
    cancelWorkflowActiveStepRun(wf)
    autoResolveWorkflowApprovals(taskId, 'approved', summary?.trim() || 'Workflow completed')
    return finishWorkflowCompleted(wf, summary ?? null)
  }

  function cancelTaskWorkflow(
    taskId: string,
    opts?: { silent?: boolean },
  ): TaskWorkflow | null {
    autoResolveWorkflowProposalApprovals(taskId, 'rejected', 'Workflow cancelled')
    const wf = db.getTaskWorkflow(taskId)
    if (!wf) return null
    if (wf.status === 'completed' || wf.status === 'cancelled' || wf.status === 'failed') {
      return wf
    }
    cancelWorkflowActiveStepRun(wf)
    autoResolveWorkflowApprovals(taskId, 'rejected', 'Workflow cancelled')
    const cancelled =
      db.updateTaskWorkflow(wf.id, {
        status: 'cancelled',
        last_error: 'Cancelled',
      }) ?? wf
    if (!opts?.silent) {
      emitTaskWorkflow(cancelled)
    }
    return cancelled
  }

  return {
    pauseWorkflowIfActiveStepRun,
    failOrPauseWorkflowStep,
    isBudgetExceeded,
    pauseForBudgetCap,
    buildWorkflowContext,
    requireTaskWorkflow,
    requireOpenTaskForWorkflow,
    dispatchWorkflowStep,
    finishWorkflowCompleted,
    promoteNextQueuedWorkflow,
    resolveSendBackTarget,
    cancelWorkflowActiveStepRun,
    startQueuedTaskWorkflow,
    startTaskWorkflow,
    pauseTaskWorkflow,
    resumeTaskWorkflow,
    advanceTaskWorkflow,
    skipTaskWorkflowStep,
    sendBackTaskWorkflow,
    completeTaskWorkflow,
    cancelTaskWorkflow,
  }
}
