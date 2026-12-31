import type { Run } from '../db.ts'
import {
  isEphemeralAgentKey,
  makeEphemeralAgentKey,
  makeLaneKey,
} from './state.ts'
import type { RuntimeContext } from './state.ts'

export interface LifecycleDeps {
  pauseWorkflowIfActiveStepRun: (
    taskId: string | null,
    runId: string,
    reason?: string,
  ) => void
}

export function createLifecycleManager(ctx: RuntimeContext, deps: LifecycleDeps) {
  const {
    db,
    runner,
    queues,
    activeRunIdByKey,
    activeWorkersByTask,
    inFlightWorkerCountByTask,
    workerPromises,
    activeRunIdsByAgent,
    activeCommands,
    activeCountByAgent,
    reservedCostByRunId,
    setShuttingDown,
    safeEmit,
    releaseBudget,
    clearActiveWorker,
    decrementAgentActive,
    reconcileAgentStatus,
    emitTaskWorkflow,
  } = ctx

  function cancelRunInternal(runId: string, opts?: { skipWorkflowPause?: boolean }): Run | null {
    const existing = db.getRun(runId)
    if (!existing) return null

    const isEphemeral = !existing.agent_id
    const workerKey = existing.agent_id ?? makeEphemeralAgentKey(existing.actor_name)

    if (existing.status === 'queued') {
      const laneKey = makeLaneKey(workerKey, existing.task_id)
      const queue = queues.get(laneKey)
      if (queue) {
        const nextQueue = queue.filter((item) => item.runId !== runId)
        if (nextQueue.length === 0) {
          queues.delete(laneKey)
        } else {
          queues.set(laneKey, nextQueue)
        }
      }
      releaseBudget(runId)
      const updated = db.updateRun(runId, {
        status: 'cancelled',
        finished_at: new Date().toISOString(),
      })
      if (updated) {
        safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
      }
      if (!isEphemeral && existing.agent_id) {
        reconcileAgentStatus(existing.agent_id, existing.project_id)
      }
      if (!opts?.skipWorkflowPause) {
        deps.pauseWorkflowIfActiveStepRun(existing.task_id, runId, 'Step run cancelled')
      }
      return updated
    }

    if (existing.status === 'running') {
      const activeCmd = activeCommands.get(runId)
      if (activeCmd) {
        activeCmd.cancel({ skipWorkflowPause: opts?.skipWorkflowPause })
        return existing
      }
      const signalled = runner.cancelRun(runId)
      if (!signalled) {
        const laneKey = makeLaneKey(workerKey, existing.task_id)
        releaseBudget(runId)
        if (activeRunIdByKey.get(laneKey) === runId) {
          activeRunIdByKey.delete(laneKey)
        }
        if (existing.task_id) {
          clearActiveWorker(existing.task_id, workerKey, runId)
        }
        if (!isEphemeral && existing.agent_id) {
          decrementAgentActive(existing.agent_id, runId)
        }
        const updated = db.updateRun(runId, {
          status: 'cancelled',
          error: existing.error ?? 'Orphaned run cancelled',
          finished_at: new Date().toISOString(),
        })
        if (updated) {
          safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
        }
        if (!isEphemeral && existing.agent_id) {
          reconcileAgentStatus(existing.agent_id, existing.project_id)
        }
        if (!opts?.skipWorkflowPause) {
          deps.pauseWorkflowIfActiveStepRun(existing.task_id, runId, 'Step run cancelled')
        }
        return updated ?? existing
      }
      return existing
    }

    return existing
  }

  function cancelRun(runId: string): Run | null {
    return cancelRunInternal(runId)
  }

  function reconcileOnStartup(): void {
    const { runs: staleRuns, agents: staleAgents, workflows: staleWorkflows } =
      db.reconcileStaleStateOnStartup()
    for (const run of staleRuns) {
      safeEmit({ type: 'run.updated', projectId: run.project_id, payload: run })
    }
    for (const agent of staleAgents) {
      safeEmit({ type: 'agent.updated', projectId: agent.project_id, payload: agent })
    }
    for (const wf of staleWorkflows) {
      emitTaskWorkflow(wf)
    }
  }

  async function cancelTaskRuns(taskId: string): Promise<void> {
    const task = db.getTask(taskId)
    const affectedAgents = new Map<string, string>()

    for (const [laneKey, queue] of queues.entries()) {
      const removed = queue.filter((item) => item.taskId === taskId)
      if (removed.length === 0) continue
      const remaining = queue.filter((item) => item.taskId !== taskId)
      if (remaining.length === 0) {
        queues.delete(laneKey)
      } else {
        queues.set(laneKey, remaining)
      }
      for (const item of removed) {
        releaseBudget(item.runId)
        if (item.agentId) {
          affectedAgents.set(item.agentId, item.projectId)
        }
        const updated = db.updateRun(item.runId, {
          status: 'cancelled',
          error: 'Task cancelled or completed',
          finished_at: new Date().toISOString(),
        })
        if (updated) {
          safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
        }
      }
    }

    const wf = db.getTaskWorkflow(taskId)
    const runningRunIds = new Set<string>()
    if (task) {
      for (const r of db.listRuns(task.project_id, taskId)) {
        if (r.status === 'running' || r.status === 'queued') {
          runningRunIds.add(r.id)
          if (r.agent_id) {
            affectedAgents.set(r.agent_id, r.project_id)
          }
        }
      }
    }
    const activeWorkers = activeWorkersByTask.get(taskId)
    if (activeWorkers) {
      for (const meta of activeWorkers.values()) {
        runningRunIds.add(meta.runId)
        if (task && !isEphemeralAgentKey(meta.agentId)) {
          affectedAgents.set(meta.agentId, task.project_id)
        }
      }
    }
    if (wf && wf.status !== 'completed' && wf.status !== 'cancelled' && wf.status !== 'failed') {
      const stepRunId = wf.steps[wf.current_step_index]?.run_id
      if (stepRunId) {
        const sr = db.getRun(stepRunId)
        if (sr && (sr.status === 'running' || sr.status === 'queued')) {
          runningRunIds.add(sr.id)
          if (sr.agent_id) affectedAgents.set(sr.agent_id, sr.project_id)
        }
      }
      const cancelledWf = db.updateTaskWorkflow(wf.id, {
        status: 'cancelled',
        last_error: 'Task cancelled or completed',
      })
      if (cancelledWf) {
        emitTaskWorkflow(cancelledWf)
      }
    }

    if (runningRunIds.size > 0) {
      await Promise.allSettled(
        [...runningRunIds].map((runId) => {
          const activeCmd = activeCommands.get(runId)
          if (activeCmd) {
            activeCmd.cancel({ skipWorkflowPause: true })
            return activeCmd.done
          }
          return typeof runner.cancelRunAndWait === 'function'
            ? runner.cancelRunAndWait(runId)
            : Promise.resolve(runner.cancelRun(runId))
        }),
      )
    }

    for (const runId of runningRunIds) {
      releaseBudget(runId)
      const cur = db.getRun(runId)
      if (cur && (cur.status === 'running' || cur.status === 'queued')) {
        const updated = db.updateRun(runId, {
          status: 'cancelled',
          error: cur.error ?? 'Task cancelled or completed',
          finished_at: new Date().toISOString(),
        })
        if (updated) {
          safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
        }
      }
      if (cur?.agent_id) {
        const laneKey = makeLaneKey(cur.agent_id, taskId)
        if (activeRunIdByKey.get(laneKey) === runId) {
          activeRunIdByKey.delete(laneKey)
        }
        decrementAgentActive(cur.agent_id, runId)
        affectedAgents.set(cur.agent_id, cur.project_id)
      } else if (cur && cur.actor_name) {
        const laneKey = makeLaneKey(makeEphemeralAgentKey(cur.actor_name), taskId)
        if (activeRunIdByKey.get(laneKey) === runId) {
          activeRunIdByKey.delete(laneKey)
        }
      }
    }

    activeWorkersByTask.delete(taskId)

    for (const [runId, entry] of reservedCostByRunId.entries()) {
      if (entry.taskId === taskId) {
        reservedCostByRunId.delete(runId)
      }
    }

    for (const [agentId, projectId] of affectedAgents.entries()) {
      reconcileAgentStatus(agentId, projectId)
    }
  }

  async function cancelAgentRuns(agentId: string): Promise<void> {
    const agent = db.getAgent(agentId)
    const projectId = agent?.project_id ?? null
    const runningRunIds = new Set<string>()
    const laneKeysToClear = new Map<string, string>()

    for (const [laneKey, queue] of queues.entries()) {
      const removed = queue.filter((item) => item.agentId === agentId)
      if (removed.length === 0) continue
      const remaining = queue.filter((item) => item.agentId !== agentId)
      if (remaining.length === 0) {
        queues.delete(laneKey)
      } else {
        queues.set(laneKey, remaining)
      }
      for (const item of removed) {
        releaseBudget(item.runId)
        const updated = db.updateRun(item.runId, {
          status: 'cancelled',
          error: 'Agent paused or deleted',
          finished_at: new Date().toISOString(),
        })
        if (updated) {
          safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
        }
        deps.pauseWorkflowIfActiveStepRun(item.taskId, item.runId, 'Step run cancelled')
      }
    }

    const activeSet = activeRunIdsByAgent.get(agentId)
    if (activeSet) {
      for (const runId of activeSet) {
        runningRunIds.add(runId)
      }
    }
    const suffix = `:${agentId}`
    for (const [laneKey, runId] of activeRunIdByKey.entries()) {
      if (laneKey.endsWith(suffix)) {
        runningRunIds.add(runId)
        laneKeysToClear.set(runId, laneKey)
      }
    }
    if (projectId) {
      for (const r of db.listRuns(projectId)) {
        if (r.agent_id === agentId && (r.status === 'running' || r.status === 'queued')) {
          runningRunIds.add(r.id)
        }
      }
    }

    if (runningRunIds.size > 0) {
      await Promise.allSettled(
        [...runningRunIds].map((runId) => {
          const activeCmd = activeCommands.get(runId)
          if (activeCmd) {
            activeCmd.cancel({ skipWorkflowPause: true })
            return activeCmd.done
          }
          return typeof runner.cancelRunAndWait === 'function'
            ? runner.cancelRunAndWait(runId)
            : Promise.resolve(runner.cancelRun(runId))
        }),
      )
    }

    let resolvedProjectId = projectId
    for (const runId of runningRunIds) {
      releaseBudget(runId)
      const laneKey = laneKeysToClear.get(runId)
      if (laneKey && activeRunIdByKey.get(laneKey) === runId) {
        activeRunIdByKey.delete(laneKey)
      }
      decrementAgentActive(agentId, runId)
      const cur = db.getRun(runId)
      if (cur) {
        resolvedProjectId = resolvedProjectId ?? cur.project_id
        if (cur.task_id) {
          clearActiveWorker(cur.task_id, agentId, runId)
        }
        if (cur.status === 'running' || cur.status === 'queued') {
          const updated = db.updateRun(runId, {
            status: 'cancelled',
            error: cur.error ?? 'Agent paused or deleted',
            finished_at: new Date().toISOString(),
          })
          if (updated) {
            safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
          }
          deps.pauseWorkflowIfActiveStepRun(cur.task_id, runId, 'Step run cancelled')
        }
      }
    }

    if (resolvedProjectId) {
      reconcileAgentStatus(agentId, resolvedProjectId)
    }
  }

  async function shutdown(): Promise<void> {
    setShuttingDown(true)

    const now = new Date().toISOString()
    for (const [laneKey, queue] of queues.entries()) {
      queues.delete(laneKey)
      for (const item of queue) {
        releaseBudget(item.runId)
        try {
          const updated = db.updateRun(item.runId, {
            status: 'cancelled',
            error: 'Server shutting down',
            finished_at: now,
          })
          if (updated) {
            safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
          }
        } catch (err) {
          console.error(`[events] shutdown failed to cancel queued run=${item.runId}:`, err)
        }
      }
    }

    try {
      const cmdCancels: Promise<void>[] = []
      for (const cmd of activeCommands.values()) {
        cmd.cancel({ skipWorkflowPause: true })
        cmdCancels.push(cmd.done)
      }
      if (cmdCancels.length > 0) {
        await Promise.allSettled(cmdCancels)
      }
      if (typeof runner.cancelAllRunsAndWait === 'function') {
        await runner.cancelAllRunsAndWait()
      } else {
        const activeIds = runner.getActiveRunIds()
        await Promise.allSettled(
          activeIds.map((runId) =>
            typeof runner.cancelRunAndWait === 'function'
              ? runner.cancelRunAndWait(runId)
              : Promise.resolve(runner.cancelRun(runId)),
          ),
        )
      }
    } catch (err) {
      console.error('[events] shutdown cancelAllRunsAndWait error:', err)
    }

    const inFlight = [...workerPromises]
    if (inFlight.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled(inFlight),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000)
          timer.unref?.()
        }),
      ])
      if (timer) clearTimeout(timer)
    }

    reservedCostByRunId.clear()
    activeWorkersByTask.clear()
    inFlightWorkerCountByTask.clear()
    activeRunIdByKey.clear()
    activeRunIdsByAgent.clear()
    activeCountByAgent.clear()

    try {
      const stale = db.reconcileStaleStateOnStartup()
      for (const run of stale.runs) {
        safeEmit({ type: 'run.updated', projectId: run.project_id, payload: run })
      }
      for (const agent of stale.agents) {
        safeEmit({ type: 'agent.updated', projectId: agent.project_id, payload: agent })
      }
      for (const wf of stale.workflows) {
        emitTaskWorkflow(wf)
      }
    } catch (err) {
      console.error('[events] shutdown DB reconcile error:', err)
    }
  }

  async function cancelProjectRuns(projectId: string): Promise<void> {
    const taskIds = new Set(db.listTasks(projectId).map((t) => t.id))

    const affectedAgents = new Set<string>()
    for (const [laneKey, queue] of queues.entries()) {
      const removed = queue.filter((item) => item.projectId === projectId)
      if (removed.length === 0) continue
      for (const item of removed) {
        releaseBudget(item.runId)
        if (item.agentId) {
          affectedAgents.add(item.agentId)
        }
        const updated = db.updateRun(item.runId, {
          status: 'cancelled',
          finished_at: new Date().toISOString(),
        })
        if (updated) {
          safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
        }
      }
      const remaining = queue.filter((item) => item.projectId !== projectId)
      if (remaining.length === 0) {
        queues.delete(laneKey)
      } else {
        queues.set(laneKey, remaining)
      }
    }

    const runningRunIds = new Set<string>()
    for (const r of db.listRuns(projectId)) {
      if (r.status === 'running') {
        runningRunIds.add(r.id)
        if (r.agent_id) affectedAgents.add(r.agent_id)
      }
    }

    await Promise.allSettled(
      [...runningRunIds].map((runId) => {
        const activeCmd = activeCommands.get(runId)
        if (activeCmd) {
          activeCmd.cancel({ skipWorkflowPause: true })
          return activeCmd.done
        }
        return typeof runner.cancelRunAndWait === 'function'
          ? runner.cancelRunAndWait(runId)
          : Promise.resolve(runner.cancelRun(runId))
      }),
    )

    for (const [runId, entry] of reservedCostByRunId.entries()) {
      if (taskIds.has(entry.taskId)) {
        reservedCostByRunId.delete(runId)
      }
    }

    for (const agentId of affectedAgents) {
      reconcileAgentStatus(agentId, projectId)
    }
  }

  async function waitForIdle(): Promise<void> {
    while (workerPromises.size > 0 || queues.size > 0) {
      const pending = [...workerPromises]
      if (pending.length > 0) {
        await Promise.all(pending)
      } else {
        break
      }
    }
  }

  return {
    cancelRunInternal,
    cancelRun,
    reconcileOnStartup,
    cancelTaskRuns,
    cancelAgentRuns,
    cancelProjectRuns,
    shutdown,
    waitForIdle,
  }
}
