import { parseMentions, selectPrimaryTaskAgent } from '../../shared/routing.ts'
import type { ResolvedRunConfig, TaskProcess } from '../../shared/types/processes.ts'
import { redactEnvForDisplay, resolveProjectRunConfigs } from '../runConfigs.ts'
import { resolveInvokedSkills } from '../skills.ts'
import type {
  Agent,
  Message,
  Project,
  Run,
  Task,
  TaskSession,
  TaskWorkflow,
} from '../db.ts'
import {
  buildContinuationPrompt,
  buildEphemeralStepPrompt,
  buildPrompt,
} from '../bob.ts'
import type {
  BobRunner,
  PrWorktreeStatus,
  WorkflowContext,
} from '../bob.ts'
import {
  createTaskWorktreeAsync,
  syncTaskWorktreeForPrAsync,
} from '../worktree.ts'
import { extractPrRefFromText } from '../github.ts'
import type { PrStatusSnapshot } from '../github.ts'
import {
  DEFAULT_EPHEMERAL_MAX_TURNS,
  PR_URL_RE,
  extractTriggerPrompt,
  makeEphemeralAgentKey,
  makeHttpError,
  makeLaneKey,
  makeSyntheticEphemeralAgent,
  normalizeText,
  truncateSummary,
} from './state.ts'
import type {
  DispatchMessageOptions,
  QueuedTask,
  RuntimeContext,
} from './state.ts'

type RunExecutionResult = Awaited<ReturnType<BobRunner['run']>>

export interface LaneExecutorDeps {
  pauseWorkflowIfActiveStepRun: (taskId: string | null, runId: string, reason?: string) => void
  failOrPauseWorkflowStep: (
    wfCtx: WorkflowContext,
    runId: string,
    mode: 'failed' | 'paused',
    errMsg: string,
  ) => void
  isBudgetExceeded: (
    wf: TaskWorkflow,
    taskId: string,
  ) => { exceeded: boolean; totalCost: number; cap: number }
  pauseForBudgetCap: (wf: TaskWorkflow, totalCost: number, cap?: number) => TaskWorkflow
  dispatchWorkflowStep: (
    wf: TaskWorkflow,
    stepIndex: number,
    promptOverride: string | null,
    reviewNote?: string | null,
    handoffNotice?: string | null,
  ) => TaskWorkflow
  finishWorkflowCompleted: (wf: TaskWorkflow, summary?: string | null) => TaskWorkflow
  cancelRunInternal: (runId: string, opts?: { skipWorkflowPause?: boolean }) => Run | null
}

export function createLaneExecutor(ctx: RuntimeContext, deps: LaneExecutorDeps) {
  const {
    db,
    runner,
    maxHops,
    emit,
    getApiUrl,
    worktreeRoot,
    processManager,
    queues,
    runningKeys,
    activeRunIdByKey,
    activeCountByAgent,
    workerPromises,
    isShuttingDown,
    safeEmit,
    resolvePrStatus,
    computeReadOnlyPr,
    incrementInFlightTaskWorker,
    decrementInFlightTaskWorker,
    incrementAgentActive,
    decrementAgentActive,
    hasQueuedForAgent,
    reconcileAgentStatus,
    reserveBudget,
    releaseBudget,
    getAvailableTaskBudget,
    setActiveWorker,
    clearActiveWorker,
    emitTaskWorkflow,
    postSystemMessage,
    ensureGuardrailApproval,
    getLastAgentRunCutoff,
    getRecentMessagesForRun,
  } = ctx

  function cancelRunBeforeStart(
    item: QueuedTask,
    error: string,
    isEphemeral: boolean,
    opts?: { updateIfQueued?: boolean; pauseWorkflow?: boolean },
  ): void {
    releaseBudget(item.runId)
    if (opts?.updateIfQueued) {
      const currentRun = db.getRun(item.runId)
      if (currentRun && currentRun.status === 'queued') {
        const cancelled = db.updateRun(item.runId, {
          status: 'cancelled',
          error,
          finished_at: new Date().toISOString(),
        })
        if (cancelled) {
          safeEmit({ type: 'run.updated', projectId: item.projectId, payload: cancelled })
        }
      }
    } else {
      const cancelled = db.updateRun(item.runId, {
        status: 'cancelled',
        error,
        finished_at: new Date().toISOString(),
      })
      if (cancelled) {
        safeEmit({ type: 'run.updated', projectId: item.projectId, payload: cancelled })
      }
    }
    if (opts?.pauseWorkflow && item.workflowContext && item.taskId) {
      deps.pauseWorkflowIfActiveStepRun(item.taskId, item.runId, 'Step run cancelled')
    }
    if (!isEphemeral && item.agentId) {
      reconcileAgentStatus(item.agentId, item.projectId)
    }
  }

  async function prepareTaskWorktree(
    item: QueuedTask,
    project: Project,
    initialTask: Task | null,
    isEphemeral: boolean,
  ): Promise<{ cancelled: true } | { cancelled: false; task: Task | null; createdWorktreeThisRun: boolean }> {
    let task = initialTask
    let createdWorktreeThisRun = false
    if (task && task.worktree_path === null) {
      const readOnlyPr = computeReadOnlyPr(task)
      const { worktreePath, branchName, setupError } = await createTaskWorktreeAsync(
        project.path,
        task.id,
        task.title,
        worktreeRoot,
        task.branch_name,
        { prUrl: task.pr_url, readOnlyPr, setupCommand: project.worktree_setup_command },
      )
      createdWorktreeThisRun = Boolean(worktreePath)
      if (worktreePath || branchName) {
        task =
          db.updateTask(task.id, {
            worktree_path: worktreePath,
            branch_name: branchName,
          }) ?? task
        safeEmit({
          type: 'task.updated',
          projectId: project.id,
          payload: task ? { ...task, sessions: db.listTaskSessions(task.id), workflow: db.getTaskWorkflow(task.id) } : task,
        })
      }
      if (setupError && db.getTask(task.id)) {
        const setupErrMsg = db.createMessage({
          project_id: project.id,
          task_id: task.id,
          author_type: 'system',
          author_name: 'System',
          body: `Worktree setup command failed: ${setupError}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        safeEmit({ type: 'message.created', projectId: project.id, payload: setupErrMsg })
      }
      const postWtRun = db.getRun(item.runId)
      const postWtTask = item.taskId ? db.getTask(item.taskId) : null
      const shuttingDown = isShuttingDown()
      if (
        shuttingDown ||
        !postWtRun ||
        postWtRun.status === 'cancelled' ||
        (item.taskId && (!postWtTask || postWtTask.status === 'done'))
      ) {
        cancelRunBeforeStart(
          item,
          shuttingDown
            ? 'Server shutting down'
            : 'Task was completed or deleted before execution',
          isEphemeral,
          { updateIfQueued: true, pauseWorkflow: !shuttingDown },
        )
        return { cancelled: true }
      }
      task = postWtTask
    }
    return { cancelled: false, task, createdWorktreeThisRun }
  }

  function checkTaskBudgetBeforeRun(
    item: QueuedTask,
    agent: Agent,
    task: Task | null,
    isEphemeral: boolean,
  ): { ok: true; effectiveRunCapUsd: number | null } | { ok: false } {
    let effectiveRunCapUsd: number | null = item.maxCostOverrideUsd ?? agent.max_cost_usd ?? null
    if (item.taskId && task) {
      const spent = db.getTaskTotalCostUsd(task.id)
      if (task.max_cost_usd !== null && spent >= task.max_cost_usd) {
        releaseBudget(item.runId)
        const cancelled = db.updateRun(item.runId, {
          status: 'cancelled',
          error: 'Task budget ceiling reached',
          finished_at: new Date().toISOString(),
        })
        if (cancelled) {
          safeEmit({ type: 'run.updated', projectId: item.projectId, payload: cancelled })
        }
        ensureGuardrailApproval(
          task,
          'guardrail_budget',
          `Task budget ceiling reached (${spent.toFixed(2)} / ${task.max_cost_usd.toFixed(2)} Bobcoins)`,
          `Total task spend (**${spent.toFixed(2)} Bobcoins**) reached the configured ceiling of **${task.max_cost_usd.toFixed(2)} Bobcoins** before launching @${agent.name}.\n\n- **Raise ceiling** to continue working.\n- **Switch to unlimited** to remove the task cap.\n- **Reject** to keep dispatch paused.`,
        )
        if (item.workflowContext && item.taskId) {
          const wf = db.getTaskWorkflowById(item.workflowContext.workflowId)
          if (wf) deps.pauseForBudgetCap(wf, spent, task.max_cost_usd)
        }
        if (!isEphemeral && item.agentId) {
          reconcileAgentStatus(item.agentId, item.projectId)
        }
        return { ok: false }
      }
      if (item.reservedBudgetUsd && item.reservedBudgetUsd > 0) {
        effectiveRunCapUsd = item.reservedBudgetUsd
      } else if (task.max_cost_usd !== null) {
        const available = getAvailableTaskBudget(task)
        effectiveRunCapUsd = Math.min(effectiveRunCapUsd ?? available, available)
      }
      if (task.max_cost_usd !== null && effectiveRunCapUsd !== null && effectiveRunCapUsd <= 0) {
        releaseBudget(item.runId)
        const cancelled = db.updateRun(item.runId, {
          status: 'cancelled',
          error: 'Task budget ceiling reached',
          finished_at: new Date().toISOString(),
        })
        if (cancelled) {
          safeEmit({ type: 'run.updated', projectId: item.projectId, payload: cancelled })
        }
        ensureGuardrailApproval(
          task,
          'guardrail_budget',
          `Task budget ceiling reached (${spent.toFixed(2)} / ${task.max_cost_usd.toFixed(2)} Bobcoins)`,
          `No remaining task budget is available to launch @${agent.name} (**${spent.toFixed(2)} Bobcoins** spent of **${task.max_cost_usd.toFixed(2)} Bobcoins**).\n\n- **Raise ceiling** to continue working.\n- **Switch to unlimited** to remove the task cap.\n- **Reject** to keep dispatch paused.`,
        )
        if (item.workflowContext && item.taskId) {
          const wf = db.getTaskWorkflowById(item.workflowContext.workflowId)
          if (wf) deps.pauseForBudgetCap(wf, spent, task.max_cost_usd)
        }
        if (!isEphemeral && item.agentId) {
          reconcileAgentStatus(item.agentId, item.projectId)
        }
        return { ok: false }
      }
    }
    return { ok: true, effectiveRunCapUsd }
  }

  async function hydratePrContextForRun(
    item: QueuedTask,
    initialTask: Task | null,
    createdWorktreeThisRun: boolean,
    isEphemeral: boolean,
  ): Promise<
    | { cancelled: true }
    | {
        cancelled: false
        task: Task | null
        prStatus: PrStatusSnapshot | null
        prWorktreeStatus: PrWorktreeStatus | null
      }
  > {
    let task = initialTask
    let prStatus: PrStatusSnapshot | null = null
    let prWorktreeStatus: PrWorktreeStatus | null = null
    if (item.taskId && task?.pr_url?.trim()) {
      prStatus = await resolvePrStatus(task.id, { fresh: true, maxAgeMs: 30_000 })
      if (task.worktree_path) {
        const readOnlyPr = computeReadOnlyPr(task)
        prWorktreeStatus = await syncTaskWorktreeForPrAsync(task.worktree_path, {
          prUrl: task.pr_url,
          readOnlyPr,
          targetHeadSha: prStatus?.headRefOid ?? null,
          fetchRemote: !createdWorktreeThisRun,
        })
      }
      const postPrRun = db.getRun(item.runId)
      const postPrTask = db.getTask(item.taskId)
      const shuttingDown = isShuttingDown()
      if (
        shuttingDown ||
        !postPrRun ||
        postPrRun.status === 'cancelled' ||
        !postPrTask ||
        postPrTask.status === 'done'
      ) {
        cancelRunBeforeStart(
          item,
          shuttingDown
            ? 'Server shutting down'
            : 'Task was completed or deleted before execution',
          isEphemeral,
          { updateIfQueued: true, pauseWorkflow: !shuttingDown },
        )
        return { cancelled: true }
      }
      task = postPrTask
    }
    return { cancelled: false, task, prStatus, prWorktreeStatus }
  }

  function buildRunPrompts(
    item: QueuedTask,
    project: Project,
    agent: Agent,
    task: Task | null,
    isEphemeral: boolean,
    resumeSessionId: string | null,
    existingTaskSession: TaskSession | null,
    prStatus: PrStatusSnapshot | null,
    prWorktreeStatus: PrWorktreeStatus | null,
  ): { freshPrompt: string; fallbackPrompt: string } {
    const workspacePath = task?.worktree_path || project.path
    let runConfigs: ResolvedRunConfig[] = []
    let taskProcesses: TaskProcess[] = []
    if (task) {
      try {
        runConfigs = resolveProjectRunConfigs(db, project, workspacePath).resolved.map((cfg) => ({
          ...cfg,
          env: redactEnvForDisplay(cfg.env),
        }))
      } catch {
        runConfigs = []
      }
      try {
        taskProcesses = processManager
          ? processManager.listTaskProcesses(task.id)
          : db.listTaskProcesses(task.id)
      } catch {
        taskProcesses = []
      }
    }

    if (isEphemeral) {
      const freshPrompt = buildEphemeralStepPrompt({
        project,
        agentName: agent.name,
        rolePrompt: agent.role_prompt,
        task: task!,
        workflowContext: item.workflowContext!,
        promptOverride: item.promptOverride,
        prStatus,
        prWorktreeStatus,
        runConfigs,
        taskProcesses,
      })
      return { freshPrompt, fallbackPrompt: freshPrompt }
    }

    const lastRunCutoff = resumeSessionId
      ? getLastAgentRunCutoff(project.id, item.taskId, agent.id, item.runId)
      : null
    const lastPrHeadSha = existingTaskSession?.last_pr_head_sha ?? null
    const triggerText = item.promptOverride?.trim() || item.triggerMessage?.body || ''
    const invokedSkills = triggerText
      ? resolveInvokedSkills(triggerText, { workspacePath })
      : []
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
      lastRunCutoff,
      prStatus,
      lastPrHeadSha,
      prWorktreeStatus,
      invokedSkills,
      runConfigs,
      taskProcesses,
    }
    const fallbackPrompt = buildPrompt({
      ...promptInput,
      recentMessages: item.taskId
        ? db.listMessages(project.id, 15, item.taskId)
        : db.listMessages(project.id, 15),
    })
    const freshPrompt = resumeSessionId ? buildContinuationPrompt(promptInput) : fallbackPrompt
    return { freshPrompt, fallbackPrompt }
  }

  function persistRunOutcomeAndSessions(
    item: QueuedTask,
    project: Project,
    agent: Agent,
    isEphemeral: boolean,
    isFreshSession: boolean,
    existingTaskSession: TaskSession | null,
    resumeSessionId: string | null,
    resumeCumulativeCostUsd: number,
    prStatus: PrStatusSnapshot | null,
    taskLabel: string,
    startedAt: string,
    result: RunExecutionResult,
  ): { selfName: string; selfLower: string } {
    const finishedAt = new Date().toISOString()
    const durationSec = ((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000).toFixed(1)
    if (result.status === 'completed') {
      console.log(
        `[run] done agent=${agent.name} task="${taskLabel}" status=completed cost=${result.costUsd.toFixed(4)} duration=${durationSec}s run=${item.runId.slice(0, 8)}`,
      )
    } else {
      console.error(
        `[run] done agent=${agent.name} task="${taskLabel}" status=${result.status} cost=${result.costUsd.toFixed(4)} duration=${durationSec}s run=${item.runId.slice(0, 8)} error="${result.error ?? ''}"`,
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
      safeEmit({ type: 'run.updated', projectId: project.id, payload: finishedRun })
    }

    const latestAgent = isEphemeral ? null : db.getAgent(agent.id)
    let taskUpdated = false

    if (!isEphemeral && !isFreshSession && item.taskId) {
      const latestTask = db.getTask(item.taskId)
      if (latestTask && latestTask.status === 'open' && latestAgent) {
        if (result.sessionId) {
          const nextCumulative = result.usedFreshFallback
            ? result.sessionCostUsd
            : Math.max(resumeCumulativeCostUsd, result.sessionCostUsd)
          const isSameSession =
            !result.usedFreshFallback &&
            Boolean(existingTaskSession) &&
            existingTaskSession!.bob_session_id === result.sessionId
          const nextPrHeadSha =
            result.status === 'completed'
              ? (prStatus?.headRefOid ?? (isSameSession ? existingTaskSession!.last_pr_head_sha : null))
              : (isSameSession ? existingTaskSession!.last_pr_head_sha : null)
          db.upsertTaskSession(
            item.taskId,
            agent.id,
            result.sessionId,
            nextCumulative,
            nextPrHeadSha,
          )
          taskUpdated = true
        } else if (
          result.status === 'failed' &&
          resumeSessionId &&
          result.costUsd === 0 &&
          /max[- ]cost/i.test(result.error ?? '')
        ) {
          db.deleteTaskSession(item.taskId, agent.id)
          taskUpdated = true
        } else if (existingTaskSession && result.sessionCostUsd > existingTaskSession.cumulative_cost_usd) {
          db.updateTaskSessionCost(
            item.taskId,
            agent.id,
            existingTaskSession.bob_session_id,
            result.sessionCostUsd,
          )
        }
      }
    }

    if (latestAgent) {
      const agentPatch: {
        status?: 'idle'
        bob_session_id?: string | null
        bob_cumulative_cost_usd?: number
      } = {}
      if (!item.taskId) {
        if (result.sessionId) {
          const nextCumulative =
            result.usedFreshFallback || result.sessionId !== latestAgent.bob_session_id
              ? result.sessionCostUsd
              : Math.max(resumeCumulativeCostUsd, result.sessionCostUsd)
          if (result.sessionId !== latestAgent.bob_session_id) {
            agentPatch.bob_session_id = result.sessionId
          }
          if (Math.abs(nextCumulative - (latestAgent.bob_cumulative_cost_usd ?? 0)) > 1e-9) {
            agentPatch.bob_cumulative_cost_usd = nextCumulative
          }
        } else if (
          result.status === 'failed' &&
          resumeSessionId &&
          result.costUsd === 0 &&
          /max[- ]cost/i.test(result.error ?? '')
        ) {
          agentPatch.bob_session_id = null
          agentPatch.bob_cumulative_cost_usd = 0
        } else if (
          resumeSessionId &&
          result.sessionCostUsd > (latestAgent.bob_cumulative_cost_usd ?? 0)
        ) {
          agentPatch.bob_cumulative_cost_usd = result.sessionCostUsd
        }
      }
      const stillRunning = (activeCountByAgent.get(agent.id) ?? 0) > 0
      if (latestAgent.status !== 'paused' && !stillRunning && !hasQueuedForAgent(agent.id)) {
        agentPatch.status = 'idle'
      }
      if (Object.keys(agentPatch).length > 0) {
        const updatedAgent = db.updateAgent(agent.id, agentPatch)
        if (updatedAgent) {
          safeEmit({ type: 'agent.updated', projectId: project.id, payload: updatedAgent })
        }
      }
    }

    if (item.taskId && result.status === 'completed' && result.output) {
      const latestTask = db.getTask(item.taskId)
      const existingPrUrl = latestTask?.pr_url?.trim() || null
      if (!existingPrUrl) {
        const extracted =
          extractPrRefFromText(result.output, latestTask?.source_url) ??
          result.output.match(PR_URL_RE)?.[0] ??
          null
        if (extracted && latestTask) {
          db.updateTask(item.taskId, { pr_url: extracted })
          taskUpdated = true
        }
      }
    }

    if (taskUpdated && item.taskId) {
      const updatedTask = db.getTask(item.taskId)
      if (updatedTask) {
        safeEmit({
          type: 'task.updated',
          projectId: project.id,
          payload: {
            ...updatedTask,
            sessions: db.listTaskSessions(updatedTask.id),
            workflow: db.getTaskWorkflow(updatedTask.id),
          },
        })
      }
    }

    const selfName = latestAgent?.name ?? agent.name
    return { selfName, selfLower: selfName.toLowerCase() }
  }

  function handleCompletedRunOutput(
    item: QueuedTask,
    project: Project,
    agent: Agent,
    selfName: string,
    selfLower: string,
    isEphemeral: boolean,
    startedAt: string,
    result: RunExecutionResult,
  ): void {
    if (result.status === 'failed' && db.getProject(project.id)) {
      const failMsg = db.createMessage({
        project_id: project.id,
        task_id: item.taskId,
        run_id: item.runId,
        thread_id: item.triggerMessage?.thread_id ?? null,
        author_type: 'system',
        author_name: 'owlery',
        body: `Run failed for @${selfName}: ${result.error || 'Unknown error'} (see Runs tab for details)`,
        event_type: null,
        mentions: [],
        hop_count: item.hopCount,
      })
      safeEmit({ type: 'message.created', projectId: project.id, payload: failMsg })
    } else if (result.status === 'completed' && result.output.trim() && db.getProject(project.id)) {
      const body = result.output.trim()
      const mentions = parseMentions(body)
      const projectAgents = db.listAgents(project.id)

      const hasRunMsgs = db.hasAgentMessageForRun(
        project.id,
        item.taskId,
        selfName,
        startedAt,
        item.runId,
      )
      const runMessages = hasRunMsgs
        ? db.listAgentMessagesForRun(project.id, item.taskId, selfName, startedAt, item.runId)
        : []
      const runApprovals = db
        .listApprovals(project.id)
        .filter(
          (a) =>
            a.created_at >= startedAt &&
            a.task_id === item.taskId &&
            ((!isEphemeral && a.agent_id === agent.id) ||
              a.agent_name.toLowerCase() === selfLower),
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

      const lastAgentMsg = runMessages.at(-1)
      const normalizedBody = normalizeText(body)
      const isDuplicatePost =
        Boolean(lastAgentMsg && normalizeText(lastAgentMsg.body) === normalizedBody) ||
        runApprovals.some(
          (a) =>
            normalizeText(a.brief) === normalizedBody ||
            normalizeText(a.title) === normalizedBody,
        )

      if (!isDuplicatePost) {
        const replyMsg = db.createMessage({
          project_id: project.id,
          task_id: item.taskId,
          run_id: item.runId,
          thread_id: item.triggerMessage?.thread_id ?? null,
          author_type: 'agent',
          author_name: selfName,
          body,
          event_type: null,
          mentions,
          hop_count: item.hopCount + 1,
        })
        safeEmit({ type: 'message.created', projectId: project.id, payload: replyMsg })
        // Auto-dispatch @mentions only in Project Rooms (task_id === null)
        if (!item.taskId && !item.workflowContext) {
          dispatchMessage(replyMsg, notifiedPeers.size > 0 ? notifiedPeers : undefined)
        }
      }
    }
  }

  function advanceWorkflowAfterRun(
    item: QueuedTask,
    project: Project,
    agent: Agent,
    selfName: string,
    isEphemeral: boolean,
    startedAt: string,
    result: RunExecutionResult,
  ): void {
    // Deterministic workflow step transition
    if (!item.workflowContext || !item.taskId || !db.getProject(project.id)) {
      return
    }

    const wfCtx = item.workflowContext
    const currentWf = db.getTaskWorkflowById(wfCtx.workflowId)

    if (!currentWf) {
      return
    }
    if (
      currentWf.status === 'paused' ||
      currentWf.status === 'cancelled' ||
      currentWf.status === 'completed'
    ) {
      return
    }

    const step = currentWf.steps[wfCtx.stepIndex]
    if (
      !step ||
      currentWf.current_step_index !== wfCtx.stepIndex ||
      currentWf.status !== 'running' ||
      (step.run_id && step.run_id !== item.runId)
    ) {
      return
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
      return
    }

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

    const budget = deps.isBudgetExceeded(savedWf, item.taskId)
    if (budget.exceeded) {
      deps.pauseForBudgetCap(savedWf, budget.totalCost, budget.cap)
      return
    }

    const pendingApprovalsCreated = db
      .listApprovals(project.id, 'pending')
      .filter((a) => a.task_id === item.taskId && a.created_at >= startedAt)
    if (pendingApprovalsCreated.length > 0) {
      for (const pendingApproval of pendingApprovalsCreated) {
        if (pendingApproval.workflow_step_index === null) {
          const linked = db.linkApprovalToWorkflowStep(pendingApproval.id, wfCtx.stepIndex)
          if (linked) {
            safeEmit({ type: 'approval.updated', projectId: project.id, payload: linked })
          }
        }
      }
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
      return
    }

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
      const approval = db.createApproval({
        project_id: project.id,
        task_id: item.taskId,
        agent_id: isEphemeral ? null : agent.id,
        agent_name: selfName,
        kind: 'standard',
        title: `${savedWf.name}: Step ${wfCtx.stepIndex + 1} (${selfName}) approval`,
        brief: result.output.trim() || `Step ${wfCtx.stepIndex + 1} (${selfName}) completed and awaits approval.`,
        next_agent: nextStep ? nextStep.agent : null,
        workflow_step_index: wfCtx.stepIndex,
      })
      safeEmit({ type: 'approval.created', projectId: project.id, payload: approval })
      postSystemMessage(
        project.id,
        item.taskId,
        `Needs your approval: **${approval.title}** (from ${selfName}). Review in the Needs You inbox.`,
      )
    } else {
      // gate === 'auto'
      if (wfCtx.stepIndex + 1 < savedWf.steps.length) {
        const nextStep = savedWf.steps[wfCtx.stepIndex + 1]
        deps.dispatchWorkflowStep(
          savedWf,
          wfCtx.stepIndex + 1,
          null,
          null,
          `Workflow "${savedWf.name}": Step ${wfCtx.stepIndex + 1} (${selfName}) → Step ${wfCtx.stepIndex + 2} (${nextStep.agent})`,
        )
      } else {
        deps.finishWorkflowCompleted(savedWf, summary || null)
      }
    }
  }

  function enqueueTask(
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
  ): Run {
    const project = db.getProject(agent.project_id)
    if (!project) {
      throw makeHttpError(`Project ${agent.project_id} not found`, 404)
    }

    const freshSession = overrides?.freshSession === true
    const task = taskId ? db.getTask(taskId) : null
    const existingTaskSession = !freshSession && taskId ? db.getTaskSession(taskId, agent.id) : null
    const sessionId = freshSession
      ? null
      : taskId
        ? (existingTaskSession?.bob_session_id ?? null)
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

    const lastRunCutoff = sessionId
      ? getLastAgentRunCutoff(agent.project_id, taskId, agent.id, null)
      : null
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
      lastRunCutoff,
      lastPrHeadSha: existingTaskSession?.last_pr_head_sha ?? null,
    }
    const prompt = sessionId
      ? buildContinuationPrompt(promptInput)
      : buildPrompt(promptInput)

    const run = db.createRun({
      project_id: agent.project_id,
      task_id: taskId,
      agent_id: agent.id,
      actor_name: agent.name,
      trigger_message_id: triggerMessage?.id ?? null,
      status: 'queued',
      prompt,
      max_turns_override: overrides?.maxTurnsOverride ?? null,
      max_cost_override_usd: overrides?.maxCostOverrideUsd ?? null,
    })

    if (taskId && overrides?.reservedBudgetUsd && overrides.reservedBudgetUsd > 0) {
      reserveBudget(run.id, taskId, overrides.reservedBudgetUsd)
    }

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
      maxTurnsOverride: overrides?.maxTurnsOverride ?? null,
      maxCostOverrideUsd: overrides?.maxCostOverrideUsd ?? null,
      reservedBudgetUsd: overrides?.reservedBudgetUsd ?? null,
      freshSession,
      ephemeral: null,
    })
    queues.set(laneKey, queue)

    startWorkerIfNeeded(laneKey)
    return run
  }

  function enqueueEphemeralWorkflowStep(
    projectId: string,
    taskId: string,
    opts: {
      name: string
      rolePrompt: string
      prompt: string
      workflowContext: WorkflowContext
      reservedBudgetUsd?: number | null
    },
  ): Run {
    const project = db.getProject(projectId)
    if (!project) {
      throw makeHttpError(`Project ${projectId} not found`, 404)
    }
    const task = db.getTask(taskId)
    if (!task) {
      throw makeHttpError(`Task ${taskId} not found`, 404)
    }
    const prompt = buildEphemeralStepPrompt({
      project,
      agentName: opts.name,
      rolePrompt: opts.rolePrompt,
      task,
      workflowContext: opts.workflowContext,
      promptOverride: opts.prompt,
    })

    const run = db.createRun({
      project_id: projectId,
      task_id: taskId,
      agent_id: null,
      actor_name: opts.name,
      trigger_message_id: null,
      status: 'queued',
      prompt,
      max_turns_override: DEFAULT_EPHEMERAL_MAX_TURNS,
      max_cost_override_usd: null,
    })

    if (opts.reservedBudgetUsd && opts.reservedBudgetUsd > 0) {
      reserveBudget(run.id, taskId, opts.reservedBudgetUsd)
    }

    emit({ type: 'run.created', projectId, payload: run })

    const ephemeralKey = makeEphemeralAgentKey(opts.name)
    const laneKey = makeLaneKey(ephemeralKey, taskId)
    const queue = queues.get(laneKey) ?? []
    queue.push({
      runId: run.id,
      agentId: null,
      projectId,
      taskId,
      triggerMessage: null,
      promptOverride: opts.prompt,
      hopCount: 0,
      workflowContext: opts.workflowContext,
      maxTurnsOverride: DEFAULT_EPHEMERAL_MAX_TURNS,
      maxCostOverrideUsd: null,
      reservedBudgetUsd: opts.reservedBudgetUsd ?? null,
      freshSession: true,
      ephemeral: {
        name: opts.name,
        rolePrompt: opts.rolePrompt,
      },
    })
    queues.set(laneKey, queue)

    startWorkerIfNeeded(laneKey)
    return run
  }

  function startWorkerIfNeeded(laneKey: string): void {
    if (isShuttingDown()) return
    if (runningKeys.has(laneKey)) return
    runningKeys.add(laneKey)

    const worker = drainLaneQueue(laneKey)
      .catch((err) => {
        console.error(`[events] worker lane error lane=${laneKey}:`, err)
      })
      .finally(() => {
        runningKeys.delete(laneKey)
        activeRunIdByKey.delete(laneKey)
        workerPromises.delete(worker)

        const remaining = queues.get(laneKey)
        if (remaining && remaining.length > 0 && !isShuttingDown()) {
          startWorkerIfNeeded(laneKey)
        }
      })
    workerPromises.add(worker)
  }

  async function drainLaneQueue(laneKey: string): Promise<void> {
    while (!isShuttingDown()) {
      const queue = queues.get(laneKey)
      if (!queue || queue.length === 0) break

      const item = queue.shift()!
      if (queue.length === 0) {
        queues.delete(laneKey)
      }
      incrementInFlightTaskWorker(item.taskId)

      try {
        const isEphemeral = Boolean(item.ephemeral)
        const isFreshSession = isEphemeral || item.freshSession === true
        const existingRun = db.getRun(item.runId)
        if (!existingRun || existingRun.status === 'cancelled') {
          releaseBudget(item.runId)
          if (!isEphemeral && item.agentId) {
            reconcileAgentStatus(item.agentId, item.projectId)
          }
          continue
        }

        activeRunIdByKey.set(laneKey, item.runId)

        const agent: Agent | null = isEphemeral
          ? makeSyntheticEphemeralAgent(
              item.projectId,
              item.ephemeral!.name,
              item.ephemeral!.rolePrompt,
            )
          : item.agentId
            ? db.getAgent(item.agentId)
            : null
        const project = db.getProject(item.projectId)
        let task = item.taskId ? db.getTask(item.taskId) : null
        if (!agent || !project || (item.taskId && (!task || task.status === 'done'))) {
          cancelRunBeforeStart(
            item,
            item.taskId && (!task || task.status === 'done')
              ? 'Task was completed or deleted before execution'
              : 'Agent or project was deleted before execution',
            isEphemeral,
            { pauseWorkflow: true },
          )
          continue
        }

        const wtOutcome = await prepareTaskWorktree(item, project, task, isEphemeral)
        if (wtOutcome.cancelled) continue
        task = wtOutcome.task
        const { createdWorktreeThisRun } = wtOutcome

        const existingTaskSession =
          !isEphemeral && !isFreshSession && item.taskId
            ? db.getTaskSession(item.taskId, agent.id)
            : null
        const resumeSessionId =
          isEphemeral || isFreshSession
            ? null
            : item.taskId
              ? (existingTaskSession?.bob_session_id?.trim() || null)
              : (agent.bob_session_id?.trim() || null)
        const resumeCumulativeCostUsd =
          isEphemeral || isFreshSession
            ? 0
            : item.taskId
              ? (existingTaskSession?.cumulative_cost_usd ?? 0)
              : (resumeSessionId ? (agent.bob_cumulative_cost_usd ?? 0) : 0)

        const budgetCheck = checkTaskBudgetBeforeRun(item, agent, task, isEphemeral)
        if (!budgetCheck.ok) continue
        const { effectiveRunCapUsd } = budgetCheck

        const prOutcome = await hydratePrContextForRun(
          item,
          task,
          createdWorktreeThisRun,
          isEphemeral,
        )
        if (prOutcome.cancelled) continue
        task = prOutcome.task
        const { prStatus, prWorktreeStatus } = prOutcome

        const { freshPrompt, fallbackPrompt } = buildRunPrompts(
          item,
          project,
          agent,
          task,
          isEphemeral,
          resumeSessionId,
          existingTaskSession,
          prStatus,
          prWorktreeStatus,
        )

        const taskLabel = task ? task.title : 'project'
        const startedAt = new Date().toISOString()
        const fullPromptText = item.promptOverride ?? item.triggerMessage?.body ?? ''
        activeRunIdByKey.set(laneKey, item.runId)
        if (item.taskId) {
          setActiveWorker(item.taskId, {
            agentId: agent.id,
            agentName: agent.name,
            runId: item.runId,
            startedAt,
            promptSummary: truncateSummary(fullPromptText, 220),
            fullPrompt: fullPromptText,
          })
        }
        const startedRun = db.updateRun(item.runId, {
          status: 'running',
          prompt: freshPrompt,
          started_at: startedAt,
        })
        if (startedRun) {
          safeEmit({ type: 'run.updated', projectId: project.id, payload: startedRun })
        }
        console.log(
          `[run] start agent=${agent.name} task="${taskLabel}" resume=${Boolean(resumeSessionId)}${isEphemeral ? ' ephemeral=true' : isFreshSession ? ' fresh=true' : ''} run=${item.runId.slice(0, 8)}`,
        )

        if (!isEphemeral) {
          const prevCount = incrementAgentActive(agent.id, item.runId)
          if (prevCount === 0 && agent.status !== 'paused') {
            const runningAgent = db.updateAgent(agent.id, { status: 'running' })
            if (runningAgent) {
              safeEmit({ type: 'agent.updated', projectId: project.id, payload: runningAgent })
            }
          }
        }

        let lastDeltaText = ''
        let result: RunExecutionResult
        try {
          result = await runner.run({
            runId: item.runId,
            project,
            agent,
            task,
            prompt: freshPrompt,
            fallbackPrompt,
            resumeSessionId,
            resumeCumulativeCostUsd,
            maxTurnsOverride: item.maxTurnsOverride ?? null,
            effectiveRunCapUsd,
            hopCount: item.hopCount,
            apiUrl: getApiUrl(),
            workflowContext: item.workflowContext ?? null,
            onActivity: (activity) => {
              safeEmit({
                type: 'run.activity',
                projectId: project.id,
                payload: {
                  runId: item.runId,
                  taskId: item.taskId,
                  agentId: isEphemeral ? null : agent.id,
                  agentName: agent.name,
                  activity,
                },
              })
            },
            onDelta: (text, delta, reset) => {
              const incremental =
                delta !== undefined
                  ? delta
                  : !reset && text.startsWith(lastDeltaText)
                    ? text.slice(lastDeltaText.length)
                    : text
              lastDeltaText = text
              safeEmit({
                type: 'run.delta',
                projectId: project.id,
                payload: {
                  runId: item.runId,
                  taskId: item.taskId,
                  agentId: isEphemeral ? null : agent.id,
                  agentName: agent.name,
                  text,
                  delta: incremental,
                  ...(reset ? { reset: true } : {}),
                },
              })
            },
            onArtifact: (captured) => {
              if (!item.taskId) return
              try {
                const summary = db.createTaskArtifact({
                  project_id: project.id,
                  task_id: item.taskId,
                  artifact_id: captured.artifactId,
                  title: captured.title,
                  description: captured.description,
                  media_type: captured.mediaType,
                  content: captured.content,
                  is_base64: false,
                  agent_name: agent.name,
                  run_id: item.runId,
                })
                safeEmit({
                  type: 'task_artifact_created',
                  projectId: project.id,
                  taskId: item.taskId,
                  artifact: summary,
                })
              } catch (err) {
                console.error(`[events] failed to persist captured artifact run=${item.runId}:`, err)
              }
            },
          })
        } finally {
          releaseBudget(item.runId)
          if (activeRunIdByKey.get(laneKey) === item.runId) {
            activeRunIdByKey.delete(laneKey)
          }
          if (item.taskId) {
            clearActiveWorker(item.taskId, agent.id, item.runId)
          }
          if (!isEphemeral) {
            decrementAgentActive(agent.id, item.runId)
          }
        }

        const { selfName, selfLower } = persistRunOutcomeAndSessions(
          item,
          project,
          agent,
          isEphemeral,
          isFreshSession,
          existingTaskSession,
          resumeSessionId,
          resumeCumulativeCostUsd,
          prStatus,
          taskLabel,
          startedAt,
          result,
        )

        handleCompletedRunOutput(
          item,
          project,
          agent,
          selfName,
          selfLower,
          isEphemeral,
          startedAt,
          result,
        )

        advanceWorkflowAfterRun(
          item,
          project,
          agent,
          selfName,
          isEphemeral,
          startedAt,
          result,
        )
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        console.error(`[events] worker run failed lane=${laneKey} run=${item.runId}:`, err)
        try {
          const curRun = db.getRun(item.runId)
          if (curRun && (curRun.status === 'queued' || curRun.status === 'running')) {
            const failedRun = db.updateRun(item.runId, {
              status: 'failed',
              error: errMsg,
              finished_at: new Date().toISOString(),
            })
            if (failedRun) {
              safeEmit({ type: 'run.updated', projectId: item.projectId, payload: failedRun })
            }
          }
        } catch (dbErr) {
          console.error(`[events] failed to mark run failed run=${item.runId}:`, dbErr)
        }
        if (item.workflowContext && item.taskId) {
          deps.failOrPauseWorkflowStep(item.workflowContext, item.runId, 'paused', errMsg)
        }
      } finally {
        decrementInFlightTaskWorker(item.taskId)
        releaseBudget(item.runId)
        if (activeRunIdByKey.get(laneKey) === item.runId) {
          activeRunIdByKey.delete(laneKey)
        }
        if (item.taskId) {
          const workerKey =
            item.agentId ?? (item.ephemeral ? makeEphemeralAgentKey(item.ephemeral.name) : null)
          if (workerKey) {
            clearActiveWorker(item.taskId, workerKey, item.runId)
          }
        }
        if (item.agentId) {
          decrementAgentActive(item.agentId, item.runId)
          reconcileAgentStatus(item.agentId, item.projectId)
        }
      }
    }
  }

  function interruptLane(agentId: string, taskId: string | null): void {
    const laneKey = makeLaneKey(agentId, taskId)
    const queue = queues.get(laneKey)
    if (queue && queue.length > 0) {
      queues.delete(laneKey)
      const now = new Date().toISOString()
      for (const item of queue) {
        releaseBudget(item.runId)
        const updated = db.updateRun(item.runId, {
          status: 'cancelled',
          error: 'Interrupted by new user message',
          finished_at: now,
        })
        if (updated) {
          safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
        }
      }
    }
    const activeRunId = activeRunIdByKey.get(laneKey)
    if (activeRunId) {
      releaseBudget(activeRunId)
      deps.cancelRunInternal(activeRunId)
    }
  }

  function dispatchMessage(
    message: Message,
    excludeAgentNames?: Set<string>,
    dispatchOpts?: DispatchMessageOptions,
  ): Run[] {
    const agents = db.listAgents(message.project_id)
    const excludedSet = excludeAgentNames
      ? new Set(Array.from(excludeAgentNames, (n) => n.toLowerCase()))
      : null

    // Task Room direct routing: explicit @mentions to project agents, or primary agent fallback
    if (message.task_id) {
      if (message.author_type !== 'user') {
        return []
      }
      const task = db.getTask(message.task_id)
      if (!task || task.status !== 'open') {
        return []
      }
      const mentionSet = new Set(message.mentions.map((m) => m.toLowerCase()))
      const mentionedProjectAgents = agents.filter((a) =>
        mentionSet.has(a.name.toLowerCase()),
      )

      let targets: Agent[]
      if (mentionedProjectAgents.length > 0) {
        targets = mentionedProjectAgents.filter(
          (a) => a.status !== 'paused' && !excludedSet?.has(a.name.toLowerCase()),
        )
      } else {
        const eligible = agents.filter(
          (a) => a.status !== 'paused' && !excludedSet?.has(a.name.toLowerCase()),
        )
        const primary = selectPrimaryTaskAgent(eligible)
        targets = primary ? [primary] : []
      }

      if (targets.length === 0) return []

      if (dispatchOpts?.interrupt) {
        for (const agent of targets) {
          interruptLane(agent.id, task.id)
        }
      }

      const freshTask = db.getTask(task.id) ?? task
      if (freshTask.max_cost_usd !== null) {
        const spent = db.getTaskTotalCostUsd(freshTask.id)
        if (spent >= freshTask.max_cost_usd) {
          const names = targets.map((a) => `@${a.name}`).join(', ')
          ensureGuardrailApproval(
            freshTask,
            'guardrail_budget',
            `Task budget ceiling reached (${spent.toFixed(2)} / ${freshTask.max_cost_usd.toFixed(2)} Bobcoins)`,
            `Total task spend (**${spent.toFixed(2)} Bobcoins**) reached the configured ceiling of **${freshTask.max_cost_usd.toFixed(2)} Bobcoins** before launching ${names}.\n\n- **Raise ceiling** to continue working.\n- **Switch to unlimited** to remove the task cap.\n- **Reject** to keep dispatch paused.`,
          )
          return []
        }
      }

      const available = getAvailableTaskBudget(freshTask)
      const perTargetShare =
        Number.isFinite(available) && targets.length > 0 ? available / targets.length : Infinity
      const queuedRuns: Run[] = []
      for (const agent of targets) {
        const reservedUsd = Number.isFinite(available)
          ? Math.max(0, Math.min(agent.max_cost_usd ?? perTargetShare, available))
          : (agent.max_cost_usd ?? null)
        const run = enqueueTask(agent, message, null, 0, freshTask.id, null, {
          reservedBudgetUsd: reservedUsd,
        })
        queuedRuns.push(run)
      }
      return queuedRuns
    }

    // Project Room dispatch: @mentions and event subscriptions with loop guard
    const mentionSet = new Set(message.mentions.map((m) => m.toLowerCase()))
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
        event_type: null,
        mentions: [],
        hop_count: message.hop_count,
      })
      emit({ type: 'message.created', projectId: message.project_id, payload: sysMsg })
      return []
    }

    if (dispatchOpts?.interrupt) {
      for (const agent of matching) {
        interruptLane(agent.id, null)
      }
    }

    const queuedRuns: Run[] = []
    for (const agent of matching) {
      const run = enqueueTask(agent, message, null, message.hop_count, null)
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
    let reservedUsd: number | null = null
    if (normalizedTaskId) {
      const task = db.getTask(normalizedTaskId)
      if (!task || task.project_id !== agent.project_id) {
        throw makeHttpError('Task not found in this project', 404)
      }
      if (task.status === 'done') {
        throw makeHttpError(`Task "${task.title}" is already completed`, 409)
      }
      if (task.max_cost_usd !== null) {
        const spent = db.getTaskTotalCostUsd(task.id)
        if (spent >= task.max_cost_usd) {
          ensureGuardrailApproval(
            task,
            'guardrail_budget',
            `Task budget ceiling reached (${spent.toFixed(2)} / ${task.max_cost_usd.toFixed(2)} Bobcoins)`,
            `Total task spend (**${spent.toFixed(2)} Bobcoins**) reached the configured ceiling of **${task.max_cost_usd.toFixed(2)} Bobcoins** before waking @${agent.name}.\n\n- **Raise ceiling** to continue working.\n- **Switch to unlimited** to remove the task cap.\n- **Reject** to keep dispatch paused.`,
          )
          throw makeHttpError(
            `Task budget ceiling reached (${spent.toFixed(2)} / ${task.max_cost_usd.toFixed(2)} Bobcoins)`,
            409,
          )
        }
        const available = getAvailableTaskBudget(task)
        reservedUsd = Math.max(0, Math.min(agent.max_cost_usd ?? available, available))
      }
    }
    return enqueueTask(agent, null, promptOverride ?? null, 0, normalizedTaskId, null, {
      reservedBudgetUsd: reservedUsd,
    })
  }

  function retryRun(runId: string): Run {
    const existing = db.getRun(runId)
    if (!existing) {
      throw makeHttpError('Run not found', 404)
    }
    if (!existing.agent_id) {
      throw makeHttpError('Run has no associated agent and cannot be retried directly', 400)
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

  return {
    enqueueTask,
    enqueueEphemeralWorkflowStep,
    startWorkerIfNeeded,
    drainLaneQueue,
    interruptLane,
    dispatchMessage,
    wakeAgent,
    retryRun,
  }
}
