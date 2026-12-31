import { parseMentions } from '../shared/routing.ts'
import type { SseEvent } from '../shared/types/events.ts'
export { parseMentions }
export type { SseEvent }

import { createRuntimeContext, makeLaneKey } from './runtime/state.ts'
import type {
  DispatchMessageOptions,
  EventBusOptions,
  PrStatusProvider,
} from './runtime/state.ts'
import { createWorkflowEngine } from './runtime/workflowEngine.ts'
import { createLaneExecutor } from './runtime/laneExecutor.ts'
import { createLifecycleManager } from './runtime/lifecycle.ts'

export type { PrStatusProvider, EventBusOptions, DispatchMessageOptions }

export function createEventBus(options: EventBusOptions) {
  const ctx = createRuntimeContext(options)

  let workflowEngine!: ReturnType<typeof createWorkflowEngine>
  let laneExecutor!: ReturnType<typeof createLaneExecutor>
  let lifecycle!: ReturnType<typeof createLifecycleManager>

  workflowEngine = createWorkflowEngine(ctx, {
    enqueueTask: (agent, triggerMessage, promptOverride, hopCount, taskId, workflowContext, overrides) =>
      laneExecutor.enqueueTask(
        agent,
        triggerMessage,
        promptOverride,
        hopCount,
        taskId,
        workflowContext,
        overrides,
      ),
    enqueueEphemeralWorkflowStep: (projectId, taskId, opts) =>
      laneExecutor.enqueueEphemeralWorkflowStep(projectId, taskId, opts),
    cancelRunInternal: (runId, opts) => lifecycle.cancelRunInternal(runId, opts),
  })

  laneExecutor = createLaneExecutor(ctx, {
    pauseWorkflowIfActiveStepRun: (taskId, runId, reason) =>
      workflowEngine.pauseWorkflowIfActiveStepRun(taskId, runId, reason),
    failOrPauseWorkflowStep: (wfCtx, runId, mode, errMsg) =>
      workflowEngine.failOrPauseWorkflowStep(wfCtx, runId, mode, errMsg),
    isBudgetExceeded: (wf, taskId) => workflowEngine.isBudgetExceeded(wf, taskId),
    pauseForBudgetCap: (wf, totalCost, cap) => workflowEngine.pauseForBudgetCap(wf, totalCost, cap),
    dispatchWorkflowStep: (wf, stepIndex, promptOverride, reviewNote, handoffNotice) =>
      workflowEngine.dispatchWorkflowStep(wf, stepIndex, promptOverride, reviewNote, handoffNotice),
    finishWorkflowCompleted: (wf, summary) => workflowEngine.finishWorkflowCompleted(wf, summary),
    cancelRunInternal: (runId, opts) => lifecycle.cancelRunInternal(runId, opts),
  })

  lifecycle = createLifecycleManager(ctx, {
    pauseWorkflowIfActiveStepRun: (taskId, runId, reason) =>
      workflowEngine.pauseWorkflowIfActiveStepRun(taskId, runId, reason),
  })

  lifecycle.reconcileOnStartup()

  return {
    emit: ctx.emit,
    dispatchMessage: laneExecutor.dispatchMessage,
    wakeAgent: laneExecutor.wakeAgent,
    cancelRun: lifecycle.cancelRun,
    cancelTaskRuns: lifecycle.cancelTaskRuns,
    cancelAgentRuns: lifecycle.cancelAgentRuns,
    cancelProjectRuns: lifecycle.cancelProjectRuns,
    shutdown: lifecycle.shutdown,
    retryRun: laneExecutor.retryRun,
    waitForIdle: lifecycle.waitForIdle,
    startTaskWorkflow: workflowEngine.startTaskWorkflow,
    startQueuedTaskWorkflow: workflowEngine.startQueuedTaskWorkflow,
    advanceTaskWorkflow: workflowEngine.advanceTaskWorkflow,
    sendBackTaskWorkflow: workflowEngine.sendBackTaskWorkflow,
    completeTaskWorkflow: workflowEngine.completeTaskWorkflow,
    pauseTaskWorkflow: workflowEngine.pauseTaskWorkflow,
    resumeTaskWorkflow: workflowEngine.resumeTaskWorkflow,
    skipTaskWorkflowStep: workflowEngine.skipTaskWorkflowStep,
    cancelTaskWorkflow: workflowEngine.cancelTaskWorkflow,
    autoResolveWorkflowProposalApprovals: ctx.autoResolveWorkflowProposalApprovals,
    getActiveRunIdForAgent: (agentId: string, taskId: string | null = null) =>
      ctx.activeRunIdByKey.get(makeLaneKey(agentId, taskId)) ?? null,
    getReservedTaskCost: ctx.getReservedTaskCost,
    hasActiveWorkersForTask: ctx.hasActiveWorkersForTask,
    setPrStatusProvider: ctx.setPrStatusProvider,
  }
}

export type EventBus = ReturnType<typeof createEventBus>
