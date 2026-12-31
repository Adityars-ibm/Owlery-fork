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
import {
  formatStepsSummary,
  makeHttpError,
  truncateSummary,
} from './state.ts'
import type { RuntimeContext } from './state.ts'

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
