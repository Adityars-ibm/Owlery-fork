import type {
  Agent,
  Message,
  MessageChannel,
  OwleryDb,
  Run,
  Task,
  TaskWorkflow,
  TaskWorkflowStepState,
} from './db.ts'
import { buildContinuationPrompt, buildPrompt } from './bob.ts'
import type { BobRunner, WorkflowContext } from './bob.ts'
import { createTaskWorktree } from './worktree.ts'

const PR_URL_RE = /https:\/\/github\.com\/[^\s)\]>]+\/pull\/\d+/i

export interface SseEvent {
  type: string
  projectId: string | null
  payload?: unknown
}

export interface EventBusOptions {
  db: OwleryDb
  runner: BobRunner
  apiUrl: string | (() => string)
  maxHops?: number
  emit?: (event: SseEvent) => void
  worktreeRoot?: string
}

interface QueuedTask {
  runId: string
  agentId: string
  projectId: string
  taskId: string | null
  triggerMessage: Message | null
  promptOverride: string | null
  hopCount: number
  workflowContext?: WorkflowContext | null
}

interface HttpError extends Error {
  statusCode?: number
}

function makeHttpError(message: string, statusCode: number): HttpError {
  const err = new Error(message) as HttpError
  err.statusCode = statusCode
  return err
}

function makeLaneKey(agentId: string, taskId: string | null): string {
  return `${taskId ?? 'project'}:${agentId}`
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

function truncateSummary(text: string, maxLen = 280): string {
  const cleaned = text.trim().replace(/\s+/g, ' ')
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function formatStepsSummary(steps: TaskWorkflowStepState[], currentIndex: number): string {
  return steps
    .map((s, idx) => {
      const marker = idx === currentIndex ? '→ ' : '  '
      const summary = s.summary ? ` — ${truncateSummary(s.summary, 120)}` : ''
      return `${marker}${idx}. ${s.agent} [${s.gate}] (${s.status})${summary}`
    })
    .join('\n')
}

function extractTriggerPrompt(fullPrompt: string): string {
  const match = fullPrompt.match(
    /## Trigger\r?\n([\s\S]*?)\r?\n\r?\n## (?:Owlery Collaboration Tools|Tools)\b/,
  )
  if (match && match[1].trim()) {
    return match[1].trim()
  }
  return fullPrompt
}

export function parseMentions(body: string): string[] {
  const stripped = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
  const mentions: string[] = []
  const seen = new Set<string>()
  const regex = /(?:^|[\s([{"'.,;:!?])@([a-zA-Z0-9_-]+)/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(stripped)) !== null) {
    const name = match[1].toLowerCase()
    if (!seen.has(name)) {
      seen.add(name)
      mentions.push(name)
    }
  }
  return mentions
}

export function createEventBus(options: EventBusOptions) {
  const { db, runner } = options
  const maxHops = options.maxHops ?? 5
  const emit = options.emit ?? (() => {})
  const getApiUrl = () => (typeof options.apiUrl === 'function' ? options.apiUrl() : options.apiUrl)

  const queues = new Map<string, QueuedTask[]>()
  const runningKeys = new Set<string>()
  const activeRunIdByKey = new Map<string, string>()
  const activeCountByAgent = new Map<string, number>()
  const workerPromises = new Set<Promise<void>>()
  const activeLeadRunByWorkflowId = new Map<string, string>()
  const handledLeadRunIds = new Set<string>()

  function enrichTask(task: Task) {
    return {
      ...task,
      sessions: db.listTaskSessions(task.id),
      workflow: db.getTaskWorkflow(task.id),
    }
  }

  function emitTaskWorkflow(wf: TaskWorkflow): void {
    emit({ type: 'task_workflow.updated', projectId: wf.project_id, payload: wf })
  }

  function postSystemMessage(
    projectId: string,
    taskId: string | null,
    body: string,
    channel: MessageChannel = 'user',
  ): Message {
    const msg = db.createMessage({
      project_id: projectId,
      task_id: taskId,
      author_type: 'system',
      author_name: 'owlery',
      body,
      channel,
      event_type: null,
      mentions: [],
      hop_count: 0,
    })
    emit({ type: 'message.created', projectId, payload: msg })
    return msg
  }

  function markLeadRunHandled(workflowId: string): void {
    const leadRunId = activeLeadRunByWorkflowId.get(workflowId)
    if (leadRunId) {
      handledLeadRunIds.add(leadRunId)
      activeLeadRunByWorkflowId.delete(workflowId)
    }
  }

  function isBudgetExceeded(wf: TaskWorkflow, taskId: string): { exceeded: boolean; totalCost: number } {
    if (wf.max_cost_usd === null) return { exceeded: false, totalCost: 0 }
    const totalCost = db.getTaskTotalCostUsd(taskId)
    return { exceeded: totalCost >= wf.max_cost_usd, totalCost }
  }

  function pauseForBudgetCap(wf: TaskWorkflow, totalCost: number): TaskWorkflow {
    const cap = wf.max_cost_usd ?? 0
    const reason = `Paused: reached budget cap ($${totalCost.toFixed(2)} / $${cap.toFixed(2)})`
    const updated =
      db.updateTaskWorkflow(wf.id, {
        status: 'paused',
        last_error: reason,
      }) ?? wf
    emitTaskWorkflow(updated)
    postSystemMessage(wf.project_id, wf.task_id, `Workflow "${wf.name}" paused: budget cap reached ($${totalCost.toFixed(2)} / $${cap.toFixed(2)}).`)
    return updated
  }

  function buildWorkflowContext(
    wf: TaskWorkflow,
    stepIndex: number,
    isLeadReview: boolean,
    isFinalReview = false,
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
      leadAgent: wf.lead_agent,
      isLeadReview,
      isFinalReview,
      loopCount: wf.loop_count,
      maxLoops: wf.max_loops,
      stepsSummary: formatStepsSummary(wf.steps, safeIdx),
      reviewNote: reviewNote ?? null,
    }
  }

  function requireTaskWorkflow(taskId: string): TaskWorkflow {
    const wf = db.getTaskWorkflow(taskId)
    if (!wf) {
      throw makeHttpError('No workflow attached to this task', 404)
    }
    return wf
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
      return pauseForBudgetCap(wf, budget.totalCost)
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

    const agent = db.getAgentByName(wf.project_id, step.agent)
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

    const wfCtx = buildWorkflowContext(updatedWf, stepIndex, false, false, reviewNote)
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
      postSystemMessage(wf.project_id, wf.task_id, handoffNotice, 'agents')
    }

    const run = enqueueTask(agent, null, finalPrompt, 0, wf.task_id, wfCtx)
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

  function finishWorkflowCompleted(wf: TaskWorkflow, summary?: string | null): TaskWorkflow {
    const now = new Date().toISOString()
    const nextSteps: TaskWorkflowStepState[] = wf.steps.map((s, idx) => {
      if (s.status === 'waiting_lead' || s.status === 'waiting_approval') {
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
    return completed
  }

  function dispatchLeadReview(
    wf: TaskWorkflow,
    stepIndex: number,
    isFinalReview: boolean,
    reviewNote?: string | null,
  ): TaskWorkflow {
    const budget = isBudgetExceeded(wf, wf.task_id)
    if (budget.exceeded) {
      return pauseForBudgetCap(wf, budget.totalCost)
    }

    if (!wf.lead_agent) {
      if (isFinalReview || stepIndex + 1 >= wf.steps.length) {
        return finishWorkflowCompleted(wf, reviewNote)
      }
      const curStep = wf.steps[stepIndex]
      const nextStep = wf.steps[stepIndex + 1]
      return dispatchWorkflowStep(
        wf,
        stepIndex + 1,
        null,
        reviewNote,
        `Workflow "${wf.name}": Step ${stepIndex + 1} (${curStep.agent}) → Step ${stepIndex + 2} (${nextStep.agent})`,
      )
    }

    const leadAgent = db.getAgentByName(wf.project_id, wf.lead_agent)
    if (!leadAgent || leadAgent.status === 'paused') {
      const reason = !leadAgent
        ? `Lead agent "${wf.lead_agent}" not found in project`
        : `Lead agent "${wf.lead_agent}" is paused`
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

    const waitingWf =
      db.updateTaskWorkflow(wf.id, {
        status: 'waiting_lead',
        current_step_index: stepIndex,
        last_error: null,
      }) ?? wf
    emitTaskWorkflow(waitingWf)

    const stepAgent = wf.steps[stepIndex]?.agent ?? ''
    postSystemMessage(
      wf.project_id,
      wf.task_id,
      isFinalReview
        ? `Workflow "${wf.name}": Step ${stepIndex + 1} (${stepAgent}) → Lead (${wf.lead_agent}) final review`
        : `Workflow "${wf.name}": Step ${stepIndex + 1} (${stepAgent}) → Lead (${wf.lead_agent}) review`,
      'agents',
    )

    const wfCtx = buildWorkflowContext(waitingWf, stepIndex, true, isFinalReview, reviewNote)
    const prompt = isFinalReview
      ? `All steps in workflow "${wf.name}" have completed. Perform a final end-to-end review against the task scope, then run \`owlery workflow complete "<summary>"\`, \`owlery workflow send-back <target> "<feedback>"\`, or \`owlery workflow pause "<reason>"\`.`
      : `Step ${stepIndex + 1} (${wf.steps[stepIndex]?.agent}) of workflow "${wf.name}" is ready for Lead review. Inspect the result and run \`owlery workflow advance ["note"]\`, \`owlery workflow send-back <target> "<feedback>"\`, \`owlery workflow complete "<summary>"\`, or \`owlery workflow pause "<reason>"\`.`

    const run = enqueueTask(leadAgent, null, prompt, 0, wf.task_id, wfCtx)
    activeLeadRunByWorkflowId.set(wf.id, run.id)
    return waitingWf
  }

  function resolveSendBackTarget(steps: TaskWorkflowStepState[], target: string | number): number {
    if (typeof target === 'number') {
      if (!Number.isInteger(target) || target < 0 || target >= steps.length) {
        throw makeHttpError(
          `Invalid target step index ${target} (expected 0..${steps.length - 1})`,
          400,
        )
      }
      return target
    }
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
      return idx
    }
    const lower = trimmed.replace(/^@+/, '').toLowerCase()
    const matchIdx = steps.findIndex((s) => s.agent.toLowerCase() === lower)
    if (matchIdx === -1) {
      const available = steps.map((s, i) => `${i}:${s.agent}`).join(', ')
      throw makeHttpError(
        `No workflow step matches target "${trimmed}" (available: ${available})`,
        400,
      )
    }
    return matchIdx
  }

  function hasQueuedForAgent(agentId: string): boolean {
    for (const queue of queues.values()) {
      if (queue.some((item) => item.agentId === agentId)) {
        return true
      }
    }
    return false
  }

  function getRecentMessagesForRun(
    projectId: string,
    taskId: string | null,
    agentId: string,
    currentRunId: string | null,
    isResumed: boolean,
  ): Message[] {
    const messages = taskId
      ? db.listMessages(projectId, 15, undefined, taskId)
      : db.listMessages(projectId, 15)
    if (!isResumed) return messages

    const runs = db.listRuns(projectId, taskId)
    const lastRun = runs.find(
      (r) =>
        r.id !== currentRunId &&
        r.agent_id === agentId &&
        (r.status === 'completed' || r.status === 'failed'),
    )
    if (!lastRun) return messages
    const cutoff = lastRun.finished_at || lastRun.started_at
    if (!cutoff) return messages
    return messages.filter((m) => m.created_at > cutoff)
  }

  function enqueueTask(
    agent: Agent,
    triggerMessage: Message | null,
    promptOverride: string | null,
    hopCount: number,
    taskId: string | null,
    workflowContext?: WorkflowContext | null,
  ): Run {
    const project = db.getProject(agent.project_id)
    if (!project) {
      throw makeHttpError(`Project ${agent.project_id} not found`, 404)
    }

    const task = taskId ? db.getTask(taskId) : null
    const sessionId = taskId
      ? (db.getTaskSession(taskId, agent.id)?.bob_session_id ?? null)
      : agent.bob_session_id

    const projectMemories = db.listProjectMemories(agent.project_id)
    const agentMemories = db.listAgentMemories(agent.project_id, agent.id)
    const recentMessages = getRecentMessagesForRun(
      agent.project_id,
      taskId,
      agent.id,
      null,
      Boolean(sessionId),
    )

    const promptInput = {
      project,
      agent,
      projectMemories,
      agentMemories,
      recentMessages,
      task,
      triggerMessage,
      promptOverride,
      workflowContext: workflowContext ?? null,
    }
    const prompt = sessionId
      ? buildContinuationPrompt(promptInput)
      : buildPrompt(promptInput)

    const run = db.createRun({
      project_id: agent.project_id,
      task_id: taskId,
      agent_id: agent.id,
      trigger_message_id: triggerMessage?.id ?? null,
      status: 'queued',
      prompt,
    })

    emit({ type: 'run.created', projectId: agent.project_id, payload: run })

    const laneKey = makeLaneKey(agent.id, taskId)
    const queue = queues.get(laneKey) ?? []
    queue.push({
      runId: run.id,
      agentId: agent.id,
      projectId: agent.project_id,
      taskId,
      triggerMessage,
      promptOverride,
      hopCount,
      workflowContext: workflowContext ?? null,
    })
    queues.set(laneKey, queue)

    startWorkerIfNeeded(laneKey)
    return run
  }

  function startWorkerIfNeeded(laneKey: string): void {
    if (runningKeys.has(laneKey)) return
    runningKeys.add(laneKey)

    const worker = drainLaneQueue(laneKey).finally(() => {
      runningKeys.delete(laneKey)
      activeRunIdByKey.delete(laneKey)
      workerPromises.delete(worker)

      const remaining = queues.get(laneKey)
      if (remaining && remaining.length > 0) {
        startWorkerIfNeeded(laneKey)
      }
    })
    workerPromises.add(worker)
  }

  async function drainLaneQueue(laneKey: string): Promise<void> {
    while (true) {
      const queue = queues.get(laneKey)
      if (!queue || queue.length === 0) break

      const item = queue.shift()!
      if (queue.length === 0) {
        queues.delete(laneKey)
      }

      const existingRun = db.getRun(item.runId)
      if (!existingRun || existingRun.status === 'cancelled') {
        continue
      }

      const agent = db.getAgent(item.agentId)
      const project = db.getProject(item.projectId)
      let task = item.taskId ? db.getTask(item.taskId) : null
      if (!agent || !project || (item.taskId && (!task || task.status === 'done'))) {
        const cancelled = db.updateRun(item.runId, {
          status: 'cancelled',
          error: item.taskId && (!task || task.status === 'done')
            ? 'Task was completed or deleted before execution'
            : 'Agent or project was deleted before execution',
          finished_at: new Date().toISOString(),
        })
        if (cancelled) {
          emit({ type: 'run.updated', projectId: item.projectId, payload: cancelled })
        }
        continue
      }

      if (task && task.worktree_path === null && agent.name.toLowerCase() === 'builder') {
        const { worktreePath, branchName } = createTaskWorktree(
          project.path,
          task.id,
          task.title,
          options.worktreeRoot,
        )
        if (worktreePath || branchName) {
          task =
            db.updateTask(task.id, {
              worktree_path: worktreePath,
              branch_name: branchName,
            }) ?? task
          emit({
            type: 'task.updated',
            projectId: project.id,
            payload: enrichTask(task),
          })
        }
      }

      const resumeSessionId = item.taskId
        ? (db.getTaskSession(item.taskId, agent.id)?.bob_session_id?.trim() || null)
        : (agent.bob_session_id?.trim() || null)

      // Rebuild prompt right before execution so the agent sees the latest board & memories.
      const promptInput = {
        project,
        agent,
        projectMemories: db.listProjectMemories(project.id),
        agentMemories: db.listAgentMemories(project.id, agent.id),
        recentMessages: getRecentMessagesForRun(
          project.id,
          item.taskId,
          agent.id,
          item.runId,
          Boolean(resumeSessionId),
        ),
        task,
        triggerMessage: item.triggerMessage,
        promptOverride: item.promptOverride,
        workflowContext: item.workflowContext ?? null,
      }
      const fallbackPrompt = buildPrompt({
        ...promptInput,
        recentMessages: item.taskId
          ? db.listMessages(project.id, 15, undefined, item.taskId)
          : db.listMessages(project.id, 15),
      })
      const freshPrompt = resumeSessionId ? buildContinuationPrompt(promptInput) : fallbackPrompt

      const taskLabel = task ? task.title : 'project'
      const startedAt = new Date().toISOString()
      activeRunIdByKey.set(laneKey, item.runId)
      const startedRun = db.updateRun(item.runId, {
        status: 'running',
        prompt: freshPrompt,
        started_at: startedAt,
      })
      if (startedRun) {
        emit({ type: 'run.updated', projectId: project.id, payload: startedRun })
      }
      console.log(
        `[run] start agent=${agent.name} task="${taskLabel}" resume=${Boolean(resumeSessionId)} run=${item.runId.slice(0, 8)}`,
      )

      const prevCount = activeCountByAgent.get(agent.id) ?? 0
      activeCountByAgent.set(agent.id, prevCount + 1)
      if (prevCount === 0 && agent.status !== 'paused') {
        const runningAgent = db.updateAgent(agent.id, { status: 'running' })
        if (runningAgent) {
          emit({ type: 'agent.updated', projectId: project.id, payload: runningAgent })
        }
      }

      let result
      try {
        result = await runner.run({
          runId: item.runId,
          project,
          agent,
          task,
          prompt: freshPrompt,
          fallbackPrompt,
          resumeSessionId,
          hopCount: item.hopCount,
          apiUrl: getApiUrl(),
          workflowContext: item.workflowContext ?? null,
          onActivity: (activity) => {
            emit({
              type: 'run.activity',
              projectId: project.id,
              payload: {
                runId: item.runId,
                taskId: item.taskId,
                agentId: agent.id,
                agentName: agent.name,
                activity,
              },
            })
          },
          onDelta: (text) => {
            emit({
              type: 'run.delta',
              projectId: project.id,
              payload: {
                runId: item.runId,
                taskId: item.taskId,
                agentId: agent.id,
                agentName: agent.name,
                text,
              },
            })
          },
        })
      } finally {
        activeRunIdByKey.delete(laneKey)
        const nextCount = Math.max(0, (activeCountByAgent.get(agent.id) ?? 1) - 1)
        if (nextCount === 0) {
          activeCountByAgent.delete(agent.id)
        } else {
          activeCountByAgent.set(agent.id, nextCount)
        }
      }

      const finishedAt = new Date().toISOString()
      const durationSec = ((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000).toFixed(1)
      if (result.status === 'completed') {
        console.log(
          `[run] done agent=${agent.name} task="${taskLabel}" status=completed cost=$${result.costUsd.toFixed(4)} duration=${durationSec}s run=${item.runId.slice(0, 8)}`,
        )
      } else {
        console.error(
          `[run] done agent=${agent.name} task="${taskLabel}" status=${result.status} cost=$${result.costUsd.toFixed(4)} duration=${durationSec}s run=${item.runId.slice(0, 8)} error="${result.error ?? ''}"`,
        )
      }

      const finishedRun = db.updateRun(item.runId, {
        status: result.status,
        output: result.output,
        error: result.error,
        cost_usd: result.costUsd,
        finished_at: finishedAt,
      })
      if (finishedRun) {
        emit({ type: 'run.updated', projectId: project.id, payload: finishedRun })
      }

      const latestAgent = db.getAgent(agent.id)
      let taskUpdated = false

      if (item.taskId && result.sessionId) {
        const latestTask = db.getTask(item.taskId)
        if (latestTask && latestTask.status === 'open' && latestAgent) {
          const existingSession = db.getTaskSession(item.taskId, agent.id)
          if (existingSession?.bob_session_id !== result.sessionId) {
            db.upsertTaskSession(item.taskId, agent.id, result.sessionId)
            taskUpdated = true
          }
        }
      }

      if (latestAgent) {
        const agentPatch: { status?: 'idle'; bob_session_id?: string } = {}
        if (!item.taskId && result.sessionId && result.sessionId !== latestAgent.bob_session_id) {
          agentPatch.bob_session_id = result.sessionId
        }
        const stillRunning = (activeCountByAgent.get(agent.id) ?? 0) > 0
        if (latestAgent.status !== 'paused' && !stillRunning && !hasQueuedForAgent(agent.id)) {
          agentPatch.status = 'idle'
        }
        if (Object.keys(agentPatch).length > 0) {
          const updatedAgent = db.updateAgent(agent.id, agentPatch)
          if (updatedAgent) {
            emit({ type: 'agent.updated', projectId: project.id, payload: updatedAgent })
          }
        }
      }

      if (item.taskId && result.status === 'completed' && result.output) {
        const prMatch = result.output.match(PR_URL_RE)
        if (prMatch) {
          const latestTask = db.getTask(item.taskId)
          if (latestTask && latestTask.pr_url !== prMatch[0]) {
            db.updateTask(item.taskId, { pr_url: prMatch[0] })
            taskUpdated = true
          }
        }
      }

      if (taskUpdated && item.taskId) {
        const updatedTask = db.getTask(item.taskId)
        if (updatedTask) {
          emit({
            type: 'task.updated',
            projectId: project.id,
            payload: enrichTask(updatedTask),
          })
        }
      }

      if (result.status === 'failed' && db.getProject(project.id)) {
        const failMsg = db.createMessage({
          project_id: project.id,
          task_id: item.taskId,
          thread_id: item.triggerMessage?.thread_id ?? null,
          author_type: 'system',
          author_name: 'owlery',
          body: `Run failed for @${latestAgent?.name ?? agent.name}: ${result.error || 'Unknown error'} (see Runs tab for details)`,
          channel: item.triggerMessage?.channel ?? 'user',
          event_type: null,
          mentions: [],
          hop_count: item.hopCount,
        })
        emit({ type: 'message.created', projectId: project.id, payload: failMsg })
      } else if (result.status === 'completed' && result.output.trim() && db.getProject(project.id)) {
        const body = result.output.trim()
        const mentions = parseMentions(body)
        const projectAgents = db.listAgents(project.id)
        const selfName = latestAgent?.name ?? agent.name
        const selfLower = selfName.toLowerCase()
        const hasOtherAgentMention = mentions.some(
          (m) => m !== selfLower && projectAgents.some((a) => a.name.toLowerCase() === m),
        )
        let replyChannel: MessageChannel
        if (item.workflowContext) {
          const wfCtx = item.workflowContext
          const leadAlreadyActedPreview =
            wfCtx.isLeadReview && handledLeadRunIds.has(item.runId)
          const isFinalNoLeadStep =
            !wfCtx.isLeadReview &&
            !wfCtx.leadAgent &&
            wfCtx.stepIndex === wfCtx.totalSteps - 1
          const isUnhandledFinalLeadReview =
            wfCtx.isLeadReview && Boolean(wfCtx.isFinalReview) && !leadAlreadyActedPreview
          replyChannel = isFinalNoLeadStep || isUnhandledFinalLeadReview ? 'user' : 'agents'
        } else {
          replyChannel =
            hasOtherAgentMention || item.triggerMessage?.channel === 'agents' ? 'agents' : 'user'
        }

        const runMessages = db
          .listMessages(project.id, undefined, undefined, item.taskId)
          .filter(
            (m) =>
              m.created_at >= startedAt &&
              m.author_type === 'agent' &&
              m.author_name.toLowerCase() === selfLower,
          )
        const runApprovals = db
          .listApprovals(project.id)
          .filter(
            (a) =>
              a.created_at >= startedAt &&
              a.task_id === item.taskId &&
              (a.agent_id === agent.id || a.agent_name.toLowerCase() === selfLower),
          )

        const notifiedPeers = new Set<string>()
        for (const msg of runMessages) {
          for (const m of msg.mentions) {
            const lower = m.toLowerCase()
            if (lower !== selfLower) notifiedPeers.add(lower)
          }
          if (msg.event_type) {
            for (const candidate of projectAgents) {
              const lower = candidate.name.toLowerCase()
              if (lower !== selfLower && candidate.subscriptions.includes(msg.event_type)) {
                notifiedPeers.add(lower)
              }
            }
          }
        }

        const runUserMessages = runMessages.filter((m) => m.channel === 'user')
        const lastUserMsg = runUserMessages.at(-1)
        const normalizedBody = normalizeText(body)
        const isDuplicateUserPost =
          Boolean(lastUserMsg && normalizeText(lastUserMsg.body) === normalizedBody) ||
          runApprovals.some(
            (a) =>
              normalizeText(a.brief) === normalizedBody ||
              normalizeText(a.title) === normalizedBody,
          )

        if (!isDuplicateUserPost) {
          const replyMsg = db.createMessage({
            project_id: project.id,
            task_id: item.taskId,
            thread_id: item.triggerMessage?.thread_id ?? null,
            author_type: 'agent',
            author_name: selfName,
            body,
            channel: replyChannel,
            event_type: null,
            mentions,
            hop_count: item.hopCount + 1,
          })
          emit({ type: 'message.created', projectId: project.id, payload: replyMsg })
          if (!item.workflowContext) {
            dispatchMessage(replyMsg, notifiedPeers.size > 0 ? notifiedPeers : undefined)
          }
        }
      }

      if (item.workflowContext && item.taskId && db.getProject(project.id)) {
        const wfCtx = item.workflowContext
        const wasLeadRun = wfCtx.isLeadReview
        if (wasLeadRun) {
          if (activeLeadRunByWorkflowId.get(wfCtx.workflowId) === item.runId) {
            activeLeadRunByWorkflowId.delete(wfCtx.workflowId)
          }
        }
        const leadAlreadyActed = wasLeadRun && handledLeadRunIds.delete(item.runId)
        const currentWf = db.getTaskWorkflowById(wfCtx.workflowId)

        if (!currentWf) {
          continue
        }
        if (
          currentWf.status === 'paused' ||
          currentWf.status === 'cancelled' ||
          currentWf.status === 'completed'
        ) {
          continue
        }

        if (wasLeadRun) {
          if (leadAlreadyActed) {
            continue
          }
          if (result.status === 'failed') {
            const errMsg = result.error || 'Lead review failed'
            const failedWf = db.updateTaskWorkflow(currentWf.id, {
              status: 'failed',
              last_error: errMsg,
            })
            if (failedWf) emitTaskWorkflow(failedWf)
            postSystemMessage(
              project.id,
              item.taskId,
              `Workflow "${currentWf.name}" Lead review failed: ${errMsg}`,
            )
            continue
          }
          if (result.status === 'cancelled') {
            continue
          }
          const budget = isBudgetExceeded(currentWf, item.taskId)
          if (budget.exceeded) {
            pauseForBudgetCap(currentWf, budget.totalCost)
            continue
          }
          emitTaskWorkflow(currentWf)
          postSystemMessage(
            project.id,
            item.taskId,
            `Lead @${latestAgent?.name ?? agent.name} finished reviewing workflow "${currentWf.name}" without calling a workflow command. Workflow remains \`waiting_lead\` — use \`owlery workflow advance\`, \`send-back\`, \`complete\`, or \`pause\`.`,
          )
          continue
        }

        // Regular workflow step finished. Ignore stale runs if workflow already moved on.
        const step = currentWf.steps[wfCtx.stepIndex]
        if (
          !step ||
          currentWf.current_step_index !== wfCtx.stepIndex ||
          currentWf.status !== 'running' ||
          (step.run_id && step.run_id !== item.runId)
        ) {
          continue
        }

        if (result.status === 'failed' || result.status === 'cancelled') {
          const errMsg =
            result.error || (result.status === 'cancelled' ? 'Step cancelled' : 'Step failed')
          const failedSteps = currentWf.steps.map((s, idx) =>
            idx === wfCtx.stepIndex ? { ...s, status: 'failed' as const } : s,
          )
          const failedWf = db.updateTaskWorkflow(currentWf.id, {
            status: 'failed',
            steps: failedSteps,
            last_error: errMsg,
          })
          if (failedWf) emitTaskWorkflow(failedWf)
          postSystemMessage(
            project.id,
            item.taskId,
            `Workflow "${currentWf.name}" failed at step ${wfCtx.stepIndex + 1} (${step.agent}): ${errMsg}`,
          )
          continue
        }

        // Step completed cleanly
        const summary = truncateSummary(result.output)
        const completedSteps = currentWf.steps.map((s, idx) =>
          idx === wfCtx.stepIndex
            ? { ...s, status: 'completed' as const, summary: summary || s.summary }
            : s,
        )
        const savedWf =
          db.updateTaskWorkflow(currentWf.id, {
            steps: completedSteps,
            last_error: null,
          }) ?? currentWf

        const budget = isBudgetExceeded(savedWf, item.taskId)
        if (budget.exceeded) {
          pauseForBudgetCap(savedWf, budget.totalCost)
          continue
        }

        const pendingApprovalCreated = db
          .listApprovals(project.id, 'pending')
          .some((a) => a.task_id === item.taskId && a.created_at >= startedAt)
        if (pendingApprovalCreated) {
          const approvalSteps = completedSteps.map((s, idx) =>
            idx === wfCtx.stepIndex ? { ...s, status: 'waiting_approval' as const } : s,
          )
          const waitingWf =
            db.updateTaskWorkflow(savedWf.id, {
              status: 'waiting_approval',
              steps: approvalSteps,
              last_error: null,
            }) ?? savedWf
          emitTaskWorkflow(waitingWf)
          continue
        }

        const selfName = latestAgent?.name ?? agent.name
        if (step.gate === 'approval') {
          const approvalSteps = completedSteps.map((s, idx) =>
            idx === wfCtx.stepIndex ? { ...s, status: 'waiting_approval' as const } : s,
          )
          const waitingWf =
            db.updateTaskWorkflow(savedWf.id, {
              status: 'waiting_approval',
              steps: approvalSteps,
              last_error: null,
            }) ?? savedWf
          emitTaskWorkflow(waitingWf)

          const nextStep = savedWf.steps[wfCtx.stepIndex + 1]
          const nextAgent = nextStep ? nextStep.agent : savedWf.lead_agent
          const approval = db.createApproval({
            project_id: project.id,
            task_id: item.taskId,
            agent_id: agent.id,
            agent_name: selfName,
            title: `${savedWf.name}: Step ${wfCtx.stepIndex + 1} (${selfName}) approval`,
            brief: result.output.trim() || `Step ${wfCtx.stepIndex + 1} (${selfName}) completed and awaits approval.`,
            next_agent: nextAgent ?? null,
            workflow_step_index: wfCtx.stepIndex,
          })
          emit({ type: 'approval.created', projectId: project.id, payload: approval })
          postSystemMessage(
            project.id,
            item.taskId,
            `Needs your approval: **${approval.title}** (from ${selfName}). Review in the Needs You inbox.`,
          )
        } else if (step.gate === 'lead' && savedWf.lead_agent) {
          const leadSteps = completedSteps.map((s, idx) =>
            idx === wfCtx.stepIndex ? { ...s, status: 'waiting_lead' as const } : s,
          )
          const waitingWf =
            db.updateTaskWorkflow(savedWf.id, {
              status: 'waiting_lead',
              steps: leadSteps,
              last_error: null,
            }) ?? savedWf
          dispatchLeadReview(waitingWf, wfCtx.stepIndex, false)
        } else {
          // gate === 'auto' (or 'lead' with no lead_agent)
          if (wfCtx.stepIndex + 1 < savedWf.steps.length) {
            const nextStep = savedWf.steps[wfCtx.stepIndex + 1]
            dispatchWorkflowStep(
              savedWf,
              wfCtx.stepIndex + 1,
              null,
              null,
              `Workflow "${savedWf.name}": Step ${wfCtx.stepIndex + 1} (${selfName}) → Step ${wfCtx.stepIndex + 2} (${nextStep.agent})`,
            )
          } else if (savedWf.lead_agent) {
            dispatchLeadReview(savedWf, wfCtx.stepIndex, true)
          } else {
            finishWorkflowCompleted(savedWf, summary || null)
          }
        }
      }
    }
  }

  function dispatchMessage(message: Message, excludeAgentNames?: Set<string>): Run[] {
    if (message.task_id) {
      const task = db.getTask(message.task_id)
      if (!task || task.status === 'done') return []
    }

    const agents = db.listAgents(message.project_id)
    const mentionSet = new Set(message.mentions.map((m) => m.toLowerCase()))
    const excludedSet = excludeAgentNames
      ? new Set(Array.from(excludeAgentNames, (n) => n.toLowerCase()))
      : null

    const matching = agents.filter((agent) => {
      if (agent.status === 'paused') return false
      const lowerName = agent.name.toLowerCase()
      if (excludedSet?.has(lowerName)) return false
      if (message.author_type === 'agent' && message.author_name.toLowerCase() === lowerName) {
        return false
      }
      const mentioned = mentionSet.has(lowerName)
      const subscribed =
        Boolean(message.event_type) && agent.subscriptions.includes(message.event_type!)
      return mentioned || subscribed
    })

    if (matching.length === 0) return []

    if (message.hop_count >= maxHops) {
      const sysMsg = db.createMessage({
        project_id: message.project_id,
        task_id: message.task_id,
        thread_id: message.thread_id,
        author_type: 'system',
        author_name: 'owlery',
        body: `Loop guard halted dispatch after ${maxHops} hops (triggered by ${message.author_type}:${message.author_name}).`,
        channel: message.channel,
        event_type: null,
        mentions: [],
        hop_count: message.hop_count,
      })
      emit({ type: 'message.created', projectId: message.project_id, payload: sysMsg })
      return []
    }

    const queuedRuns: Run[] = []
    for (const agent of matching) {
      const run = enqueueTask(agent, message, null, message.hop_count, message.task_id)
      queuedRuns.push(run)
    }
    return queuedRuns
  }

  function wakeAgent(
    agentId: string,
    promptOverride?: string | null,
    taskId?: string | null,
  ): Run {
    const agent = db.getAgent(agentId)
    if (!agent) {
      throw makeHttpError('Agent not found', 404)
    }
    if (agent.status === 'paused') {
      throw makeHttpError(`Agent "${agent.name}" is paused`, 409)
    }
    const normalizedTaskId = taskId ?? null
    if (normalizedTaskId) {
      const task = db.getTask(normalizedTaskId)
      if (!task || task.project_id !== agent.project_id) {
        throw makeHttpError('Task not found in this project', 404)
      }
      if (task.status === 'done') {
        throw makeHttpError(`Task "${task.title}" is already completed`, 409)
      }
    }
    return enqueueTask(agent, null, promptOverride ?? null, 0, normalizedTaskId)
  }

  function cancelRun(runId: string): Run | null {
    const existing = db.getRun(runId)
    if (!existing) return null

    if (existing.status === 'queued') {
      const laneKey = makeLaneKey(existing.agent_id, existing.task_id)
      const queue = queues.get(laneKey)
      if (queue) {
        const nextQueue = queue.filter((item) => item.runId !== runId)
        if (nextQueue.length === 0) {
          queues.delete(laneKey)
        } else {
          queues.set(laneKey, nextQueue)
        }
      }
      const updated = db.updateRun(runId, {
        status: 'cancelled',
        finished_at: new Date().toISOString(),
      })
      if (updated) {
        emit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
      }
      return updated
    }

    if (existing.status === 'running') {
      runner.cancelRun(runId)
      return existing
    }

    return existing
  }

  function retryRun(runId: string): Run {
    const existing = db.getRun(runId)
    if (!existing) {
      throw makeHttpError('Run not found', 404)
    }
    const agent = db.getAgent(existing.agent_id)
    if (!agent) {
      throw makeHttpError('Agent not found', 404)
    }
    if (agent.status === 'paused') {
      throw makeHttpError(`Agent "${agent.name}" is paused`, 409)
    }
    if (existing.task_id) {
      const task = db.getTask(existing.task_id)
      if (!task || task.project_id !== agent.project_id) {
        throw makeHttpError('Task not found in this project', 404)
      }
      if (task.status === 'done') {
        throw makeHttpError(`Task "${task.title}" is already completed`, 409)
      }
    }

    const triggerMessage = existing.trigger_message_id
      ? db.getMessage(existing.trigger_message_id)
      : null
    const promptOverride = triggerMessage ? null : extractTriggerPrompt(existing.prompt)
    const hopCount = triggerMessage ? triggerMessage.hop_count : 0

    return enqueueTask(agent, triggerMessage, promptOverride, hopCount, existing.task_id)
  }

  function cancelWorkflowActiveStepRun(wf: TaskWorkflow): void {
    const step = wf.steps[wf.current_step_index]
    if (step?.run_id) {
      const r = db.getRun(step.run_id)
      if (r && (r.status === 'queued' || r.status === 'running')) {
        cancelRun(r.id)
      }
    }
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
    markLeadRunHandled(wf.id)
    const resetSteps: TaskWorkflowStepState[] = wf.steps.map((s) => ({
      ...s,
      status: 'pending',
      run_id: null,
      summary: null,
      attempts: 0,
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
    markLeadRunHandled(wf.id)
    cancelWorkflowActiveStepRun(wf)
    const cleanReason = reason?.trim() || 'Paused'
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
    if (wf.status === 'running') return wf
    if (wf.status === 'idle') {
      return startTaskWorkflow(taskId)
    }
    const allFinished = wf.steps.every((s) => s.status === 'completed' || s.status === 'skipped')
    if (allFinished) {
      if (wf.lead_agent) {
        return dispatchLeadReview(wf, wf.steps.length - 1, true)
      }
      return finishWorkflowCompleted(wf)
    }
    const curStep = wf.steps[wf.current_step_index]
    if (curStep?.status === 'waiting_lead' && wf.lead_agent) {
      return dispatchLeadReview(wf, wf.current_step_index, false)
    }
    return dispatchWorkflowStep(wf, wf.current_step_index, null, 'Resuming workflow step.')
  }

  function requireOpenTaskForWorkflow(taskId: string): Task {
    const task = db.getTask(taskId)
    if (!task) throw makeHttpError('Task not found', 404)
    if (task.status === 'done') {
      throw makeHttpError(`Task "${task.title}" is already completed`, 409)
    }
    return task
  }

  function advanceTaskWorkflow(taskId: string, note?: string): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled') {
      throw makeHttpError(`Cannot advance a ${wf.status} workflow`, 409)
    }
    requireOpenTaskForWorkflow(taskId)
    const prevStatus = wf.status
    markLeadRunHandled(wf.id)
    cancelWorkflowActiveStepRun(wf)

    const idx = Math.min(Math.max(0, wf.current_step_index), wf.steps.length - 1)
    const cleanNote = note?.trim() || null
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
    // Last step
    if (updatedWf.lead_agent && prevStatus === 'waiting_approval') {
      return dispatchLeadReview(updatedWf, idx, true, cleanNote)
    }
    return finishWorkflowCompleted(updatedWf, cleanNote)
  }

  function skipTaskWorkflowStep(taskId: string): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled') {
      throw makeHttpError(`Cannot skip a step in a ${wf.status} workflow`, 409)
    }
    requireOpenTaskForWorkflow(taskId)
    markLeadRunHandled(wf.id)
    cancelWorkflowActiveStepRun(wf)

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
    if (updatedWf.lead_agent) {
      return dispatchLeadReview(updatedWf, idx, true)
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
    const targetIdx = resolveSendBackTarget(wf.steps, target)
    markLeadRunHandled(wf.id)
    cancelWorkflowActiveStepRun(wf)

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
      if (i > targetIdx) {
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
      'agents',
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
    markLeadRunHandled(wf.id)
    cancelWorkflowActiveStepRun(wf)
    return finishWorkflowCompleted(wf, summary ?? null)
  }

  function cancelTaskWorkflow(
    taskId: string,
    opts?: { silent?: boolean },
  ): TaskWorkflow | null {
    const wf = db.getTaskWorkflow(taskId)
    if (!wf) return null
    if (wf.status === 'completed' || wf.status === 'cancelled' || wf.status === 'failed') {
      return wf
    }
    const leadRunId = activeLeadRunByWorkflowId.get(wf.id)
    if (leadRunId) {
      handledLeadRunIds.add(leadRunId)
      activeLeadRunByWorkflowId.delete(wf.id)
      cancelRun(leadRunId)
    }
    cancelWorkflowActiveStepRun(wf)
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

  async function waitForIdle(): Promise<void> {
    while (workerPromises.size > 0 || queues.size > 0) {
      const pending = Array.from(workerPromises)
      if (pending.length === 0) break
      await Promise.all(pending)
    }
  }

  return {
    emit,
    dispatchMessage,
    wakeAgent,
    cancelRun,
    retryRun,
    waitForIdle,
    startTaskWorkflow,
    advanceTaskWorkflow,
    sendBackTaskWorkflow,
    completeTaskWorkflow,
    pauseTaskWorkflow,
    resumeTaskWorkflow,
    skipTaskWorkflowStep,
    cancelTaskWorkflow,
    getActiveRunIdForAgent: (agentId: string, taskId: string | null = null) =>
      activeRunIdByKey.get(makeLaneKey(agentId, taskId)) ?? null,
  }
}

export type EventBus = ReturnType<typeof createEventBus>
