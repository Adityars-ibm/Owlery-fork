import type {
  Agent,
  ApprovalKind,
  Message,
  MessageChannel,
  OrchestratorNotice,
  OrchestratorNoticeKind,
  OwleryDb,
  Run,
  Task,
  TaskWorkflow,
  TaskWorkflowStepState,
} from './db.ts'
import {
  buildContinuationPrompt,
  buildEphemeralPrompt,
  buildOrchestratorContinuationPrompt,
  buildOrchestratorPrompt,
  buildPrompt,
  DEFAULT_EPHEMERAL_ROLE_PROMPT,
  parseOrchestratorActions,
} from './bob.ts'
import type {
  ActiveWorkerSnapshot,
  BobRunner,
  OrchestratorAction,
  PrWorktreeStatus,
  WorkflowContext,
} from './bob.ts'
import {
  createTaskWorktreeAsync,
  getWorktreeGitStatusAsync,
  syncTaskWorktreeForPrAsync,
} from './worktree.ts'
import { extractPrRefFromText } from './github.ts'
import type { PrStatusSnapshot } from './github.ts'

const PR_URL_RE = /https:\/\/github\.com\/[^\s)\]>]+\/pull\/\d+/i
const ORCHESTRATOR_ROTATE_EVERY_TURNS = 20
const MAX_REPORT_CHARS = 4096
const MAX_REVIEWER_REPORT_CHARS = 12000
const FALLBACK_REPORT_TAIL_CHARS = 1500
const ORCHESTRATOR_TURN_MAX_COST_USD = 1.0

export interface SseEvent {
  type: string
  projectId: string | null
  payload?: unknown
  taskId?: string | null
  artifact?: unknown
  artifactId?: string
}

export type PrStatusProvider = (
  taskId: string,
  opts?: { fresh?: boolean; maxAgeMs?: number },
) => Promise<PrStatusSnapshot | null>

export interface EventBusOptions {
  db: OwleryDb
  runner: BobRunner
  apiUrl: string | (() => string)
  maxHops?: number
  emit?: (event: SseEvent) => void
  worktreeRoot?: string
  orchestratorDebounceMs?: number
  getPrStatus?: PrStatusProvider
}

const EPHEMERAL_KEY_PREFIX = 'ephemeral:'
function makeEphemeralAgentKey(name: string): string {
  return `${EPHEMERAL_KEY_PREFIX}${name.toLowerCase()}`
}
function isEphemeralAgentKey(key: string | null | undefined): boolean {
  return Boolean(key && key.startsWith(EPHEMERAL_KEY_PREFIX))
}

interface QueuedTask {
  runId: string
  agentId: string | null
  projectId: string
  taskId: string | null
  triggerMessage: Message | null
  promptOverride: string | null
  hopCount: number
  workflowContext?: WorkflowContext | null
  maxTurnsOverride?: number | null
  maxCostOverrideUsd?: number | null
  reservedBudgetUsd?: number | null
  ephemeral?: {
    name: string
    rolePrompt: string
  } | null
}

interface ActiveWorkerMeta {
  agentId: string
  agentName: string
  runId: string
  startedAt: string
  promptSummary: string
  fullPrompt: string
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

function makeOrchestratorLaneKey(taskId: string): string {
  return `${taskId}:orchestrator`
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

function truncateSummary(text: string, maxLen = 280): string {
  const cleaned = text.trim().replace(/\s+/g, ' ')
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function extractWorkerReport(
  status: 'completed' | 'failed' | 'cancelled',
  output: string,
  error: string | null,
  costUsd: number,
  prUrl: string | null,
  agentName?: string,
): string {
  const trimmed = output.trim()
  if (status === 'failed' && !trimmed) {
    return `Status: failed — ${error || 'Unknown error'}`
  }

  const header = `Status: ${status} | Cost: ${costUsd.toFixed(4)} Bobcoins${prUrl ? ` | PR: ${prUrl}` : ''}`
  if (agentName?.toLowerCase() === 'reviewer') {
    const parts = [header]
    if (error) parts.push(`Error: ${error}`)
    if (trimmed) parts.push(trimmed)
    const full = parts.join('\n')
    return full.length > MAX_REVIEWER_REPORT_CHARS
      ? `${full.slice(0, MAX_REVIEWER_REPORT_CHARS)}… [truncated]`
      : full
  }

  const reportMatch = trimmed.match(/(?:^|\r?\n)##\s+Report\b[^\r\n]*\r?\n([\s\S]*?)(?=\r?\n##\s+|$)/i)
  if (reportMatch && reportMatch[1].trim()) {
    const body = reportMatch[1].trim()
    const full = `${header}\n${body}`
    return full.length > MAX_REPORT_CHARS ? `${full.slice(0, MAX_REPORT_CHARS)}… [truncated]` : full
  }

  const tail =
    trimmed.length > FALLBACK_REPORT_TAIL_CHARS
      ? `…${trimmed.slice(trimmed.length - FALLBACK_REPORT_TAIL_CHARS)}`
      : trimmed
  const parts = [header]
  if (error) parts.push(`Error: ${error}`)
  if (tail) parts.push(tail)
  const combined = parts.join('\n')
  return combined.length > MAX_REPORT_CHARS
    ? `${combined.slice(0, MAX_REPORT_CHARS)}… [truncated]`
    : combined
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
  const orchestratorDebounceMs = Math.max(0, options.orchestratorDebounceMs ?? 0)
  const emit = options.emit ?? (() => {})
  const getApiUrl = () => (typeof options.apiUrl === 'function' ? options.apiUrl() : options.apiUrl)

  const queues = new Map<string, QueuedTask[]>()
  const runningKeys = new Set<string>()
  const activeRunIdByKey = new Map<string, string>()
  const activeCountByAgent = new Map<string, number>()
  const activeWorkersByTask = new Map<string, Map<string, ActiveWorkerMeta>>()
  const inFlightWorkerCountByTask = new Map<string, number>()
  const workerPromises = new Set<Promise<void>>()
  const orchestratorRunningTasks = new Set<string>()
  const orchestratorPendingRetrigger = new Set<string>()
  const orchestratorDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const activeOrchestratorRunIdByTask = new Map<string, string>()
  const orchestratorPromises = new Set<Promise<void>>()
  const orchestratorCancelledRunIds = new Set<string>()
  const activeRunIdsByAgent = new Map<string, Set<string>>()
  const reservedCostByRunId = new Map<string, { taskId: string; reservedUsd: number }>()
  let prStatusProvider: PrStatusProvider | null = options.getPrStatus ?? null
  let shuttingDown = false

  async function resolvePrStatus(
    taskId: string,
    opts?: { fresh?: boolean; maxAgeMs?: number },
  ): Promise<PrStatusSnapshot | null> {
    if (!prStatusProvider) return null
    try {
      return await prStatusProvider(taskId, opts)
    } catch (err) {
      console.error(`[events] failed to resolve PR status task=${taskId}:`, err)
      return null
    }
  }

  function computeReadOnlyPr(task: Task): boolean {
    if (!task.pr_url) return false
    const activeWf = db.getTaskWorkflow(task.id)
    return Boolean(activeWf && !activeWf.steps.some((s) => s.agent.toLowerCase() === 'builder'))
  }

  function clearOrchestratorDebounceTimer(taskId: string): void {
    const timer = orchestratorDebounceTimers.get(taskId)
    if (timer) {
      clearTimeout(timer)
      orchestratorDebounceTimers.delete(taskId)
    }
  }

  function scheduleOrchestratorDebounced(taskId: string): void {
    if (shuttingDown) return
    clearOrchestratorDebounceTimer(taskId)
    const timer = setTimeout(() => {
      orchestratorDebounceTimers.delete(taskId)
      if (!shuttingDown) {
        scheduleOrchestrator(taskId)
      }
    }, orchestratorDebounceMs)
    timer.unref?.()
    orchestratorDebounceTimers.set(taskId, timer)
  }

  function autoResolveWorkflowApprovals(
    taskId: string,
    decisionStatus: 'approved' | 'rejected',
    note?: string | null,
  ): void {
    try {
      const resolved = db.resolvePendingWorkflowApprovals(taskId, decisionStatus, note)
      for (const approval of resolved) {
        safeEmit({ type: 'approval.updated', projectId: approval.project_id, payload: approval })
      }
    } catch (err) {
      console.error(`[events] failed to auto-resolve workflow approvals task=${taskId}:`, err)
    }
  }

  function incrementInFlightTaskWorker(taskId: string | null): void {
    if (!taskId) return
    inFlightWorkerCountByTask.set(taskId, (inFlightWorkerCountByTask.get(taskId) ?? 0) + 1)
  }

  function decrementInFlightTaskWorker(taskId: string | null): void {
    if (!taskId) return
    const next = (inFlightWorkerCountByTask.get(taskId) ?? 1) - 1
    if (next <= 0) {
      inFlightWorkerCountByTask.delete(taskId)
    } else {
      inFlightWorkerCountByTask.set(taskId, next)
    }
  }

  function hasActiveWorkersForTask(taskId: string): boolean {
    if ((inFlightWorkerCountByTask.get(taskId) ?? 0) > 0) return true
    const active = activeWorkersByTask.get(taskId)
    if (active && active.size > 0) return true
    for (const queue of queues.values()) {
      if (queue.some((item) => item.taskId === taskId)) return true
    }
    return false
  }

  function safeEmit(event: SseEvent): void {
    try {
      emit(event)
    } catch (err) {
      console.error(`[events] emit error type=${event.type}:`, err)
    }
  }

  function incrementAgentActive(agentId: string, runId: string): number {
    let set = activeRunIdsByAgent.get(agentId)
    if (!set) {
      set = new Set<string>()
      activeRunIdsByAgent.set(agentId, set)
    }
    const prevCount = set.size
    set.add(runId)
    activeCountByAgent.set(agentId, set.size)
    return prevCount
  }

  function decrementAgentActive(agentId: string, runId: string): number {
    const set = activeRunIdsByAgent.get(agentId)
    if (!set) {
      activeCountByAgent.delete(agentId)
      return 0
    }
    set.delete(runId)
    if (set.size === 0) {
      activeRunIdsByAgent.delete(agentId)
      activeCountByAgent.delete(agentId)
      return 0
    }
    activeCountByAgent.set(agentId, set.size)
    return set.size
  }

  function reconcileAgentStatus(agentId: string, projectId: string): void {
    try {
      const latestAgent = db.getAgent(agentId)
      if (
        latestAgent &&
        latestAgent.status === 'running' &&
        (activeCountByAgent.get(agentId) ?? 0) === 0 &&
        !hasQueuedForAgent(agentId)
      ) {
        const updatedAgent = db.updateAgent(agentId, { status: 'idle' })
        if (updatedAgent) {
          safeEmit({ type: 'agent.updated', projectId, payload: updatedAgent })
        }
      }
    } catch (err) {
      console.error(`[events] failed to reconcile agent status agent=${agentId}:`, err)
    }
  }

  function safeConsumeNotices(noticeIds: string[]): void {
    if (noticeIds.length === 0) return
    try {
      db.markOrchestratorNoticesConsumed(noticeIds)
    } catch (err) {
      console.error('[events] failed to mark orchestrator notices consumed:', err)
    }
  }

  function markOrchestratorRunCancelledId(runId: string): void {
    orchestratorCancelledRunIds.add(runId)
    if (orchestratorCancelledRunIds.size > 1000) {
      const oldest = orchestratorCancelledRunIds.values().next().value
      if (oldest) orchestratorCancelledRunIds.delete(oldest)
    }
  }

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

  function pauseUnresolvedWorkflowGates(
    notices: OrchestratorNotice[],
    reason: string,
  ): void {
    const checkedWorkflowIds = new Set<string>()
    for (const n of notices) {
      if (n.kind !== 'workflow_gate') continue
      const wfId = typeof n.payload.workflowId === 'string' ? n.payload.workflowId : null
      if (!wfId || checkedWorkflowIds.has(wfId)) continue
      checkedWorkflowIds.add(wfId)
      try {
        const wf = db.getTaskWorkflowById(wfId)
        if (wf && wf.status === 'waiting_orchestrator') {
          const paused = db.updateTaskWorkflow(wf.id, {
            status: 'paused',
            last_error: reason,
          })
          if (paused) {
            safeEmit({ type: 'task_workflow.updated', projectId: paused.project_id, payload: paused })
            try {
              postSystemMessage(
                paused.project_id,
                paused.task_id,
                `Workflow "${paused.name}" paused: ${reason}`,
                'user',
              )
            } catch (msgErr) {
              console.error(`[events] failed to post workflow pause notice wf=${wfId}:`, msgErr)
            }
          }
        }
      } catch (err) {
        console.error(`[events] failed to pause unresolved workflow gate wf=${wfId}:`, err)
      }
    }
  }

  function getReservedTaskCost(taskId: string): number {
    let total = 0
    for (const entry of reservedCostByRunId.values()) {
      if (entry.taskId === taskId) {
        total += entry.reservedUsd
      }
    }
    return total
  }

  function reserveBudget(runId: string, taskId: string, amountUsd: number): void {
    if (amountUsd > 0 && Number.isFinite(amountUsd)) {
      reservedCostByRunId.set(runId, { taskId, reservedUsd: amountUsd })
    }
  }

  function releaseBudget(runId: string): void {
    reservedCostByRunId.delete(runId)
  }

  function getAvailableTaskBudget(task: Task): number {
    if (task.max_cost_usd === null) return Infinity
    const spent = db.getTaskTotalCostUsd(task.id)
    const reserved = getReservedTaskCost(task.id)
    return Math.max(0, task.max_cost_usd - spent - reserved)
  }

  function setActiveWorker(taskId: string, meta: ActiveWorkerMeta): void {
    const map = activeWorkersByTask.get(taskId) ?? new Map<string, ActiveWorkerMeta>()
    map.set(meta.agentId, meta)
    activeWorkersByTask.set(taskId, map)
  }

  function clearActiveWorker(taskId: string, agentId: string, runId: string): void {
    const map = activeWorkersByTask.get(taskId)
    if (!map) return
    if (map.get(agentId)?.runId === runId) {
      map.delete(agentId)
    }
    if (map.size === 0) {
      activeWorkersByTask.delete(taskId)
    }
  }

  function getActiveWorkerSnapshots(taskId: string): ActiveWorkerSnapshot[] {
    const map = activeWorkersByTask.get(taskId)
    if (!map) return []
    return Array.from(map.values()).map((w) => ({
      agent: w.agentName,
      runId: w.runId,
      startedAt: w.startedAt,
      promptSummary: w.promptSummary,
    }))
  }

  function enrichTask(task: Task) {
    return {
      ...task,
      sessions: db.listTaskSessions(task.id),
      workflow: db.getTaskWorkflow(task.id),
    }
  }

  function emitTaskWorkflow(wf: TaskWorkflow): void {
    safeEmit({ type: 'task_workflow.updated', projectId: wf.project_id, payload: wf })
  }

  function postSystemMessage(
    projectId: string,
    taskId: string | null,
    body: string,
    channel: MessageChannel = 'user',
    runId?: string | null,
  ): Message {
    const msg = db.createMessage({
      project_id: projectId,
      task_id: taskId,
      run_id: runId ?? null,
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

  function postOrchestratorMessage(
    projectId: string,
    taskId: string,
    body: string,
    channel: MessageChannel,
    runId?: string | null,
  ): Message {
    const msg = db.createMessage({
      project_id: projectId,
      task_id: taskId,
      run_id: runId ?? null,
      author_type: 'agent',
      author_name: 'orchestrator',
      body,
      channel,
      event_type: null,
      mentions: [],
      hop_count: 0,
    })
    emit({ type: 'message.created', projectId, payload: msg })
    return msg
  }

  function ensureGuardrailApproval(
    task: Task,
    kind: Exclude<ApprovalKind, 'standard'>,
    title: string,
    brief: string,
    payloadJson?: string | null,
  ): void {
    const existing = db.findPendingGuardrailApproval(task.id, kind)
    if (existing) return
    const approval = db.createApproval({
      project_id: task.project_id,
      task_id: task.id,
      agent_id: null,
      agent_name: 'orchestrator',
      kind,
      title,
      brief,
      next_agent: null,
      next_prompt: null,
      next_event: null,
      payload_json: payloadJson ?? null,
    })
    emit({ type: 'approval.created', projectId: task.project_id, payload: approval })
    postSystemMessage(
      task.project_id,
      task.id,
      `Needs your approval: **${approval.title}** (from orchestrator). Review in the Needs You inbox.`,
      'user',
    )
  }

  function isBudgetExceeded(wf: TaskWorkflow, taskId: string): { exceeded: boolean; totalCost: number; cap: number } {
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
      finalOrchestratorReview: wf.final_orchestrator_review,
      isFinalReview,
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

  function enqueueTaskOrchestratorNotice(
    taskId: string,
    kind: OrchestratorNoticeKind,
    payload: Record<string, unknown> = {},
    opts?: { resetConsecutiveWakes?: boolean },
  ): OrchestratorNotice {
    const task = db.getTask(taskId)
    if (!task) {
      throw makeHttpError('Task not found', 404)
    }
    if (opts?.resetConsecutiveWakes && task.consecutive_wakes !== 0) {
      const updated = db.updateTask(task.id, { consecutive_wakes: 0 })
      if (updated) {
        emit({ type: 'task.updated', projectId: task.project_id, payload: enrichTask(updated) })
      }
    }
    const notice = db.enqueueOrchestratorNotice({
      project_id: task.project_id,
      task_id: task.id,
      kind,
      payload,
    })
    if (kind === 'approval_decided' && orchestratorDebounceMs > 0) {
      scheduleOrchestratorDebounced(task.id)
    } else {
      clearOrchestratorDebounceTimer(task.id)
      scheduleOrchestrator(task.id)
    }
    return notice
  }

  function scheduleOrchestrator(taskId: string): void {
    if (shuttingDown) return
    if (orchestratorRunningTasks.has(taskId)) {
      orchestratorPendingRetrigger.add(taskId)
      return
    }
    orchestratorRunningTasks.add(taskId)
    const p = drainOrchestratorQueue(taskId)
      .catch((err) => {
        console.error(`[events] orchestrator queue error task=${taskId}:`, err)
      })
      .finally(() => {
        orchestratorRunningTasks.delete(taskId)
        activeOrchestratorRunIdByTask.delete(taskId)
        orchestratorPromises.delete(p)
        if (orchestratorPendingRetrigger.delete(taskId) && !shuttingDown) {
          try {
            const remaining = db.listUnconsumedOrchestratorNotices(taskId)
            if (remaining.length > 0) {
              scheduleOrchestrator(taskId)
            }
          } catch (err) {
            console.error(`[events] failed to inspect remaining orchestrator notices task=${taskId}:`, err)
          }
        }
      })
    orchestratorPromises.add(p)
  }

  async function drainOrchestratorQueue(taskId: string): Promise<void> {
    while (!shuttingDown) {
      const notices = db.listUnconsumedOrchestratorNotices(taskId)
      if (notices.length === 0) break

      const noticeIds = notices.map((n) => n.id)
      let projectId: string | null = null
      let createdRunId: string | null = null
      let totalCost = 0
      let actionsFailed = false

      try {
        const task = db.getTask(taskId)
        const project = task ? db.getProject(task.project_id) : null
        if (!task || !project || task.status === 'done') {
          db.consumePendingNoticesForTask(taskId)
          if (task && task.status === 'done') {
            db.pruneConsumedOrchestratorNoticesForTask(taskId)
          }
          break
        }
        projectId = project.id

        const hasUserTrigger = notices.some(
          (n) => n.kind === 'user_message' || n.kind === 'approval_decided',
        )

        // Check actual spent budget before waking Orchestrator (ignore in-flight worker
        // reservations so the Orchestrator can always wake to steer/cancel/pause them).
        if (task.max_cost_usd !== null) {
          const spent = db.getTaskTotalCostUsd(task.id)
          if (spent >= task.max_cost_usd) {
            ensureGuardrailApproval(
              task,
              'guardrail_budget',
              `Task budget ceiling reached (${spent.toFixed(2)} / ${task.max_cost_usd.toFixed(2)} Bobcoins)`,
              `Total task spend (**${spent.toFixed(2)} Bobcoins**) reached the configured ceiling of **${task.max_cost_usd.toFixed(2)} Bobcoins**.\n\n- **Raise ceiling** to continue working.\n- **Switch to unlimited** to remove the task cap.\n- **Reject** to keep dispatch paused.`,
            )
            break
          }
        }

        // Check consecutive wake cap on automated wakes
        let activeTask = task
        if (!hasUserTrigger) {
          if (activeTask.consecutive_wakes >= activeTask.max_consecutive_wakes) {
            ensureGuardrailApproval(
              activeTask,
              'guardrail_wakes',
              `Consecutive wake cap reached (${activeTask.consecutive_wakes}/${activeTask.max_consecutive_wakes})`,
              `The Task Orchestrator reached **${activeTask.consecutive_wakes}** consecutive automated wakes without user input.\n\n- **Approve & Continue** resets the wake counter to \`0\` and resumes processing pending notices.\n- **Reject** leaves dispatch paused.`,
            )
            break
          }
          activeTask =
            db.updateTask(activeTask.id, { consecutive_wakes: activeTask.consecutive_wakes + 1 }) ??
            activeTask
          safeEmit({ type: 'task.updated', projectId: project.id, payload: enrichTask(activeTask) })
        } else if (activeTask.consecutive_wakes !== 0) {
          activeTask = db.updateTask(activeTask.id, { consecutive_wakes: 0 }) ?? activeTask
          safeEmit({ type: 'task.updated', projectId: project.id, payload: enrichTask(activeTask) })
        }

        // Filter stale worker_finished notices for runs that were cancelled by Orchestrator
        const filteredNotices = notices.filter((n) => {
          if (n.kind !== 'worker_finished') return true
          const runId = typeof n.payload.runId === 'string' ? n.payload.runId : null
          if (runId && orchestratorCancelledRunIds.delete(runId)) return false
          return true
        })
        if (filteredNotices.length === 0) {
          safeConsumeNotices(noticeIds)
          continue
        }

        const projectAgents = db.listAgents(project.id)
        const projectWorkflows = db.listWorkflows(project.id)
        const sessionMap = new Map(
          db.listTaskSessions(activeTask.id).map((s) => [s.agent_id, s.bob_session_id]),
        )
        const availableAgents = projectAgents.map((a) => ({
          ...a,
          hasTaskSession: sessionMap.has(a.id),
        }))
        const activeWorkers = getActiveWorkerSnapshots(activeTask.id)
        const taskMemories = db.listTaskMemories(activeTask.id)
        const wf = db.getTaskWorkflow(activeTask.id)
        const workflowContext = wf
          ? buildWorkflowContext(wf, wf.current_step_index, wf.steps.every((s) => s.status === 'completed' || s.status === 'skipped'))
          : null
        const recentMessages = db.listMessages(project.id, 15, undefined, activeTask.id)

        // Rotate Orchestrator session every 20 turns
        const priorOrchTurns = db.countOrchestratorRunsForTask(activeTask.id)
        let resumeSessionId = activeTask.orchestrator_session_id?.trim() || null
        let orchCumulativeCost = resumeSessionId ? (activeTask.orchestrator_cumulative_cost_usd ?? 0) : 0
        if (resumeSessionId && priorOrchTurns > 0 && priorOrchTurns % ORCHESTRATOR_ROTATE_EVERY_TURNS === 0) {
          resumeSessionId = null
          orchCumulativeCost = 0
          activeTask =
            db.updateTask(activeTask.id, {
              orchestrator_session_id: null,
              orchestrator_cumulative_cost_usd: 0,
            }) ?? activeTask
          safeEmit({ type: 'task.updated', projectId: project.id, payload: enrichTask(activeTask) })
        }

        const lastOrchestratorTurnAt = resumeSessionId
          ? db.getLastOrchestratorRunStartedAt(activeTask.id, resumeSessionId)
          : null

        const prStatus = activeTask.pr_url?.trim()
          ? await resolvePrStatus(activeTask.id, { fresh: false })
          : null

        const buildBaseInput = (repairError?: string | null) => ({
          project,
          task: activeTask,
          availableAgents,
          availableWorkflows: projectWorkflows,
          activeWorkers,
          taskMemories,
          workflowContext,
          recentMessages,
          pendingNotices: filteredNotices,
          repairError: repairError ?? null,
          lastOrchestratorTurnAt,
          prStatus,
        })

        const fullPrompt = buildOrchestratorPrompt(buildBaseInput())
        const turnPrompt = resumeSessionId
          ? buildOrchestratorContinuationPrompt(buildBaseInput())
          : fullPrompt

        const run = db.createRun({
          project_id: project.id,
          task_id: activeTask.id,
          agent_id: null,
          actor_type: 'orchestrator',
          actor_name: 'orchestrator',
          status: 'running',
          prompt: turnPrompt,
          notice_ids_json: JSON.stringify(noticeIds),
        })
        createdRunId = run.id
        activeOrchestratorRunIdByTask.set(activeTask.id, run.id)
        emit({ type: 'run.created', projectId: project.id, payload: run })

        const validationCtx = {
          availableAgents: projectAgents.filter((a) => a.status !== 'paused').map((a) => a.name),
          activeWorkerAgents: activeWorkers.map((w) => w.agent),
          availableWorkflows: projectWorkflows.map((w) => ({
            id: w.id,
            name: w.name,
            stepAgents: w.steps.map((s) => s.agent),
          })),
          workflowId: wf?.id ?? null,
          workflowName: wf?.name ?? null,
          workflowStatus: wf?.status ?? null,
          workflowStepCount: wf?.steps.length ?? 0,
          workflowStepAgents: wf?.steps.map((s) => s.agent) ?? [],
          allowWaitingApprovalActions: hasUserTrigger,
        }

        const spentBeforeTurn = db.getTaskTotalCostUsd(activeTask.id)
        const computeTurnBudget = (additionalSpent: number): number => {
          if (activeTask.max_cost_usd === null) return ORCHESTRATOR_TURN_MAX_COST_USD
          return Math.min(
            ORCHESTRATOR_TURN_MAX_COST_USD,
            Math.max(0, activeTask.max_cost_usd - (spentBeforeTurn + additionalSpent)),
          )
        }
        const turnBudget = computeTurnBudget(0)

        let finalSessionId = resumeSessionId
        let finalOutput = ''
        let finalError: string | null = null
        let actions: OrchestratorAction[] | null = null
        let wasCancelled = false
        let budgetExhaustedDuringTurn = false

        const updateOrchSessionFromResult = (
          prevSessionId: string | null,
          attempt: {
            status: 'completed' | 'failed' | 'cancelled'
            costUsd: number
            sessionCostUsd: number
            sessionId: string | null
            error: string | null
            usedFreshFallback?: boolean
          },
        ) => {
          if (attempt.usedFreshFallback) {
            finalSessionId = attempt.sessionId
            orchCumulativeCost = attempt.sessionId ? attempt.sessionCostUsd : 0
          } else if (attempt.sessionId) {
            if (attempt.sessionId !== prevSessionId) {
              orchCumulativeCost = attempt.sessionCostUsd
            } else {
              orchCumulativeCost = Math.max(orchCumulativeCost, attempt.sessionCostUsd)
            }
            finalSessionId = attempt.sessionId
          } else if (
            attempt.status === 'failed' &&
            prevSessionId &&
            attempt.costUsd === 0 &&
            /max[- ]cost/i.test(attempt.error ?? '')
          ) {
            finalSessionId = null
            orchCumulativeCost = 0
          } else if (prevSessionId && attempt.sessionCostUsd > orchCumulativeCost) {
            orchCumulativeCost = attempt.sessionCostUsd
          }
          if (!finalSessionId) {
            orchCumulativeCost = 0
          }
        }

        try {
          const emitActivity = (activity: string) => {
            safeEmit({
              type: 'run.activity',
              projectId: project.id,
              payload: {
                runId: run.id,
                taskId: activeTask.id,
                agentId: null,
                agentName: 'orchestrator',
                activity,
              },
            })
          }

          if (activeTask.max_cost_usd !== null && turnBudget <= 0) {
            budgetExhaustedDuringTurn = true
          } else {
            const attempt1 = await runner.runOrchestrator({
              runId: run.id,
              project,
              task: activeTask,
              prompt: turnPrompt,
              fallbackPrompt: fullPrompt,
              resumeSessionId,
              resumeCumulativeCostUsd: orchCumulativeCost,
              maxCostUsd: turnBudget,
              onActivity: emitActivity,
            })
            totalCost += attempt1.costUsd
            updateOrchSessionFromResult(resumeSessionId, attempt1)

            if (attempt1.status === 'cancelled') {
              wasCancelled = true
            } else if (attempt1.status === 'failed') {
              finalError = attempt1.error || 'Orchestrator run failed'
            } else {
              finalOutput = attempt1.output
              const parsed1 = parseOrchestratorActions(attempt1.output, validationCtx)
              if (parsed1.ok) {
                actions = parsed1.actions
              } else {
                const repairTurnBudget = computeTurnBudget(totalCost)
                if (activeTask.max_cost_usd !== null && repairTurnBudget <= 0) {
                  budgetExhaustedDuringTurn = true
                } else {
                  // 1 in-session self-repair retry (updates same runs row; does not double-increment wakes)
                  const repairPrompt = finalSessionId
                    ? buildOrchestratorContinuationPrompt(buildBaseInput(parsed1.error))
                    : buildOrchestratorPrompt(buildBaseInput(parsed1.error))
                  const prevSessionBeforeAttempt2 = finalSessionId
                  const attempt2 = await runner.runOrchestrator({
                    runId: run.id,
                    project,
                    task: activeTask,
                    prompt: repairPrompt,
                    fallbackPrompt: buildOrchestratorPrompt(buildBaseInput(parsed1.error)),
                    resumeSessionId: finalSessionId,
                    resumeCumulativeCostUsd: finalSessionId ? orchCumulativeCost : 0,
                    maxCostUsd: repairTurnBudget,
                    onActivity: emitActivity,
                  })
                  totalCost += attempt2.costUsd
                  updateOrchSessionFromResult(prevSessionBeforeAttempt2, attempt2)
                  if (attempt2.status === 'cancelled') {
                    wasCancelled = true
                  } else if (attempt2.status === 'completed') {
                    finalOutput = attempt2.output
                    const parsed2 = parseOrchestratorActions(attempt2.output, validationCtx)
                    if (parsed2.ok) {
                      actions = parsed2.actions
                    } else if (finalSessionId) {
                      const freshTurnBudget = computeTurnBudget(totalCost)
                      if (activeTask.max_cost_usd !== null && freshTurnBudget <= 0) {
                        budgetExhaustedDuringTurn = true
                      } else {
                        // 1 fresh-session fallback seeded from SQLite state
                        const freshPrompt = buildOrchestratorPrompt(buildBaseInput(parsed2.error))
                        const attempt3 = await runner.runOrchestrator({
                          runId: run.id,
                          project,
                          task: activeTask,
                          prompt: freshPrompt,
                          fallbackPrompt: freshPrompt,
                          resumeSessionId: null,
                          resumeCumulativeCostUsd: 0,
                          maxCostUsd: freshTurnBudget,
                          onActivity: emitActivity,
                        })
                        totalCost += attempt3.costUsd
                        finalSessionId = attempt3.sessionId
                        orchCumulativeCost = attempt3.sessionId ? attempt3.sessionCostUsd : 0
                        if (attempt3.status === 'cancelled') {
                          wasCancelled = true
                        } else if (attempt3.status === 'completed') {
                          finalOutput = attempt3.output
                          const parsed3 = parseOrchestratorActions(attempt3.output, validationCtx)
                          if (parsed3.ok) {
                            actions = parsed3.actions
                          } else {
                            finalError = `Orchestrator JSON validation failed after retry and fresh fallback: ${parsed3.error}`
                          }
                        } else {
                          finalError = attempt3.error || 'Fresh fallback Orchestrator run failed'
                        }
                      }
                    } else {
                      finalError = `Orchestrator JSON validation failed after retry: ${parsed2.error}`
                    }
                  } else {
                    finalError = attempt2.error || `Orchestrator repair failed after: ${parsed1.error}`
                  }
                }
              }
            }
          }
        } finally {
          if (activeOrchestratorRunIdByTask.get(activeTask.id) === run.id) {
            activeOrchestratorRunIdByTask.delete(activeTask.id)
          }
        }

        if (wasCancelled) {
          const cancelled = db.updateRun(run.id, {
            status: 'cancelled',
            cost_usd: totalCost,
            finished_at: new Date().toISOString(),
          })
          if (cancelled) safeEmit({ type: 'run.updated', projectId: project.id, payload: cancelled })
          pauseUnresolvedWorkflowGates(filteredNotices, 'Orchestrator review cancelled')
          // Preserve unconsumed noticeIds so in-flight notices remain queued for the next turn.
          break
        }

        const latestForSession = db.getTask(activeTask.id)
        const nextSessionId = finalSessionId || null
        const nextCumulativeCost = nextSessionId ? orchCumulativeCost : 0
        if (
          latestForSession &&
          (nextSessionId !== latestForSession.orchestrator_session_id ||
            Math.abs(nextCumulativeCost - (latestForSession.orchestrator_cumulative_cost_usd ?? 0)) > 1e-9)
        ) {
          activeTask =
            db.updateTask(activeTask.id, {
              orchestrator_session_id: nextSessionId,
              orchestrator_cumulative_cost_usd: nextCumulativeCost,
            }) ?? latestForSession
          safeEmit({ type: 'task.updated', projectId: project.id, payload: enrichTask(activeTask) })
        }

        if (budgetExhaustedDuringTurn && activeTask.max_cost_usd !== null) {
          const cancelled = db.updateRun(run.id, {
            status: 'cancelled',
            error: 'Task budget ceiling reached',
            cost_usd: totalCost,
            finished_at: new Date().toISOString(),
          })
          if (cancelled) safeEmit({ type: 'run.updated', projectId: project.id, payload: cancelled })
          const spentNow = db.getTaskTotalCostUsd(activeTask.id)
          ensureGuardrailApproval(
            activeTask,
            'guardrail_budget',
            `Task budget ceiling reached (${spentNow.toFixed(2)} / ${activeTask.max_cost_usd.toFixed(2)} Bobcoins)`,
            `Total task spend (**${spentNow.toFixed(2)} Bobcoins**) reached the configured ceiling of **${activeTask.max_cost_usd.toFixed(2)} Bobcoins**.\n\n- **Raise ceiling** to continue working.\n- **Switch to unlimited** to remove the task cap.\n- **Reject** to keep dispatch paused.`,
          )
          break
        }

        if (!actions) {
          const errMsg = finalError || 'Orchestrator failed to produce valid actions'
          const failed = db.updateRun(run.id, {
            status: 'failed',
            output: finalOutput,
            error: errMsg,
            cost_usd: totalCost,
            finished_at: new Date().toISOString(),
          })
          if (failed) safeEmit({ type: 'run.updated', projectId: project.id, payload: failed })
          pauseUnresolvedWorkflowGates(filteredNotices, `Orchestrator review failed: ${errMsg}`)
          postSystemMessage(
            project.id,
            activeTask.id,
            `Orchestrator paused due to error: ${finalError || 'Invalid response'}`,
            'user',
            run.id,
          )
          safeConsumeNotices(noticeIds)
          break
        }

        // Re-check task existence / done status before executing actions
        const latestTask = db.getTask(activeTask.id)
        if (!latestTask || latestTask.status === 'done') {
          const cancelled = db.updateRun(run.id, {
            status: 'cancelled',
            output: JSON.stringify({ actions }),
            error: 'Task was completed or deleted during Orchestrator turn',
            cost_usd: totalCost,
            finished_at: new Date().toISOString(),
          })
          if (cancelled) safeEmit({ type: 'run.updated', projectId: project.id, payload: cancelled })
          safeConsumeNotices(noticeIds)
          break
        }

        const completed = db.updateRun(run.id, {
          status: 'completed',
          output: JSON.stringify({ actions }),
          cost_usd: totalCost,
          finished_at: new Date().toISOString(),
        })
        if (completed) safeEmit({ type: 'run.updated', projectId: project.id, payload: completed })

        try {
          await executeOrchestratorActions(latestTask, project.id, actions, run.id)
        } catch (actionErr) {
          actionsFailed = true
          throw actionErr
        }

        // If this turn handled a workflow_gate and left the workflow in waiting_orchestrator, pause it so it never deadlocks.
        pauseUnresolvedWorkflowGates(
          filteredNotices,
          'Orchestrator turn finished without resolving workflow gate',
        )
        safeConsumeNotices(noticeIds)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        console.error(`[events] orchestrator turn failed task=${taskId}:`, err)
        if (createdRunId) {
          try {
            const curRun = db.getRun(createdRunId)
            if (curRun && (curRun.status === 'running' || curRun.status === 'queued' || actionsFailed)) {
              const failed = db.updateRun(createdRunId, {
                status: 'failed',
                error: errMsg,
                cost_usd: totalCost,
                finished_at: new Date().toISOString(),
              })
              if (failed && projectId) {
                safeEmit({ type: 'run.updated', projectId, payload: failed })
              }
            }
          } catch (dbErr) {
            console.error(`[events] failed to mark orchestrator run failed run=${createdRunId}:`, dbErr)
          }
        }
        pauseUnresolvedWorkflowGates(notices, `Orchestrator review failed: ${errMsg}`)
        if (projectId && db.getTask(taskId)) {
          try {
            postSystemMessage(
              projectId,
              taskId,
              `Orchestrator paused due to error: ${errMsg}`,
              'user',
              createdRunId,
            )
          } catch (msgErr) {
            console.error(`[events] failed to post orchestrator error notice task=${taskId}:`, msgErr)
          }
        }
        safeConsumeNotices(noticeIds)
        break
      } finally {
        if (createdRunId && activeOrchestratorRunIdByTask.get(taskId) === createdRunId) {
          activeOrchestratorRunIdByTask.delete(taskId)
        }
      }
    }
  }

  async function executeOrchestratorActions(
    task: Task,
    projectId: string,
    actions: OrchestratorAction[],
    runId?: string | null,
  ): Promise<void> {
    const freshTask = db.getTask(task.id) ?? task
    const delegateActions = actions.filter(
      (
        a,
      ): a is Extract<OrchestratorAction, { type: 'delegate' | 'delegate_ephemeral' }> =>
        a.type === 'delegate' || a.type === 'delegate_ephemeral',
    )

    // Pre-validate budget for delegate actions in batch; if blocked, execute non-delegating
    // update_task_memory and reply_user actions first and defer delegations in payload_json.
    const plannedReservations = new Map<string, number>()
    let budgetBlocked: { title: string; brief: string } | null = null
    if (delegateActions.length > 0 && freshTask.max_cost_usd !== null) {
      const available = getAvailableTaskBudget(freshTask)
      if (available <= 0) {
        const spent = db.getTaskTotalCostUsd(freshTask.id)
        const targetNames = delegateActions
          .map((d) => (d.type === 'delegate' ? d.agent : d.name))
          .join(', ')
        budgetBlocked = {
          title: `Task budget ceiling reached (${spent.toFixed(2)} / ${freshTask.max_cost_usd.toFixed(2)} Bobcoins)`,
          brief: `Total task spend (**${spent.toFixed(2)} Bobcoins**) reached the configured ceiling of **${freshTask.max_cost_usd.toFixed(2)} Bobcoins** before launching ${targetNames}.\n\n- **Raise ceiling** to continue.\n- **Switch to unlimited** to remove the task cap.\n- **Reject** to keep dispatch paused.`,
        }
      } else {
        const unpricedCount = delegateActions.filter((d) => d.max_cost_usd === undefined).length
        const explicitTotal = delegateActions.reduce((sum, d) => sum + (d.max_cost_usd ?? 0), 0)
        const remainingForUnpriced = Math.max(0, available - explicitTotal)
        if (explicitTotal > available) {
          budgetBlocked = {
            title: `Insufficient budget for parallel delegations (${explicitTotal.toFixed(2)} requested / ${available.toFixed(2)} left)`,
            brief: `Requested parallel delegations require **${explicitTotal.toFixed(2)} Bobcoins**, exceeding remaining budget **${available.toFixed(2)} Bobcoins**.\n\n- **Raise ceiling** or **Switch to unlimited** to proceed.`,
          }
        } else {
          const defaultShare = unpricedCount > 0 ? remainingForUnpriced / unpricedCount : 0
          for (const d of delegateActions) {
            if (d.type === 'delegate') {
              const agent = db.getAgentByName(projectId, d.agent)
              const cap = Math.min(d.max_cost_usd ?? agent?.max_cost_usd ?? defaultShare, available)
              plannedReservations.set(d.agent.toLowerCase(), Math.max(0, cap))
            } else {
              const cap = Math.min(d.max_cost_usd ?? defaultShare, available)
              plannedReservations.set(makeEphemeralAgentKey(d.name), Math.max(0, cap))
            }
          }
        }
      }
    }

    if (budgetBlocked) {
      const hasUserReply = actions.some((a) => a.type === 'reply_user' || a.type === 'complete')
    for (const action of actions) {
        if (action.type === 'update_task_memory') {
          const mem = db.upsertTaskMemory({
            project_id: projectId,
            task_id: task.id,
            key: action.key,
            content: action.content,
            source_type: 'orchestrator',
            source_name: 'orchestrator',
          })
          emit({ type: 'task_memory.updated', projectId, payload: mem })
        } else if (action.type === 'reply_user') {
          postOrchestratorMessage(projectId, task.id, action.message, 'user', runId)
        }
      }
      ensureGuardrailApproval(
        freshTask,
        'guardrail_budget',
        budgetBlocked.title,
        budgetBlocked.brief,
        JSON.stringify({ deferred_delegations: delegateActions }),
      )
      return
    }

    const hasUserReply = actions.some((a) => a.type === 'reply_user' || a.type === 'complete')
    for (const action of actions) {
      if (action.type === 'update_task_memory') {
        const mem = db.upsertTaskMemory({
          project_id: projectId,
          task_id: task.id,
          key: action.key,
          content: action.content,
          source_type: 'orchestrator',
          source_name: 'orchestrator',
        })
        emit({ type: 'task_memory.updated', projectId, payload: mem })
      } else if (action.type === 'cancel') {
        const agent = db.getAgentByName(projectId, action.agent)
        const dbLaneKey = agent ? makeLaneKey(agent.id, task.id) : null
        const dbActiveRunId = dbLaneKey ? activeRunIdByKey.get(dbLaneKey) : undefined
        if (agent && dbActiveRunId) {
          markOrchestratorRunCancelledId(dbActiveRunId)
          await runner.cancelRunAndWait(dbActiveRunId)
          postOrchestratorMessage(
            projectId,
            task.id,
            `Cancelled @${agent.name}${action.reason ? `: ${action.reason}` : '.'}`,
            'agents',
            runId,
          )
        } else {
          const ephLaneKey = makeLaneKey(makeEphemeralAgentKey(action.agent), task.id)
          const ephActiveRunId = activeRunIdByKey.get(ephLaneKey)
          if (ephActiveRunId) {
            markOrchestratorRunCancelledId(ephActiveRunId)
            await runner.cancelRunAndWait(ephActiveRunId)
            postOrchestratorMessage(
              projectId,
              task.id,
              `Cancelled @${action.agent}${action.reason ? `: ${action.reason}` : '.'}`,
              'agents',
              runId,
            )
          }
        }
      } else if (action.type === 'delegate_ephemeral') {
        const ephemeralKey = makeEphemeralAgentKey(action.name)
        const laneKey = makeLaneKey(ephemeralKey, task.id)
        const normPrompt = normalizeText(action.prompt)
        const queued = queues.get(laneKey) ?? []
        const isDuplicateQueued = queued.some((q) => normalizeText(q.promptOverride ?? '') === normPrompt)
        const activeMeta = activeWorkersByTask.get(task.id)?.get(ephemeralKey)
        const isDuplicateActive = Boolean(activeMeta && normalizeText(activeMeta.fullPrompt) === normPrompt)
        if (isDuplicateQueued || isDuplicateActive) {
          postOrchestratorMessage(
            projectId,
            task.id,
            `Skipped duplicate one-off delegation to @${action.name} (already active/queued).`,
            'agents',
            runId,
          )
          continue
        }
        const reservedUsd = plannedReservations.get(ephemeralKey) ?? null
        postOrchestratorMessage(
          projectId,
          task.id,
          `Spawning one-off agent ${action.name}: ${truncateSummary(action.prompt, 320)}`,
          'agents',
          runId,
        )
        enqueueEphemeralTask(projectId, task.id, {
          name: action.name,
          rolePrompt: action.role_prompt?.trim() || DEFAULT_EPHEMERAL_ROLE_PROMPT,
          prompt: action.prompt,
          maxTurnsOverride: action.max_turns ?? 30,
          maxCostOverrideUsd: action.max_cost_usd ?? null,
          reservedBudgetUsd: reservedUsd,
        })
      } else if (action.type === 'delegate') {
        const agent = db.getAgentByName(projectId, action.agent)
        if (!agent || agent.status === 'paused') continue
        // Duplicate prompt check against active/queued runs on this (task, agent) lane
        const normPrompt = normalizeText(action.prompt)
        const laneKey = makeLaneKey(agent.id, task.id)
        const queued = queues.get(laneKey) ?? []
        const isDuplicateQueued = queued.some((q) => normalizeText(q.promptOverride ?? '') === normPrompt)
        const activeMeta = activeWorkersByTask.get(task.id)?.get(agent.id)
        const isDuplicateActive = Boolean(activeMeta && normalizeText(activeMeta.fullPrompt) === normPrompt)
        if (isDuplicateQueued || isDuplicateActive) {
          postOrchestratorMessage(
            projectId,
            task.id,
            `Skipped duplicate delegation to @${agent.name} (already active/queued).`,
            'agents',
            runId,
          )
          continue
        }
        const reservedUsd = plannedReservations.get(action.agent.toLowerCase()) ?? null
        postOrchestratorMessage(
          projectId,
          task.id,
          `Delegating to ${agent.name}: ${truncateSummary(action.prompt, 320)}`,
          'agents',
          runId,
        )
        enqueueTask(agent, null, action.prompt, 0, task.id, null, {
          maxTurnsOverride: action.max_turns ?? null,
          maxCostOverrideUsd: action.max_cost_usd ?? null,
          reservedBudgetUsd: reservedUsd,
        })
      } else if (action.type === 'reply_user') {
        postOrchestratorMessage(projectId, task.id, action.message, 'user', runId)
      } else if (action.type === 'complete') {
        postOrchestratorMessage(projectId, task.id, action.summary, 'user', runId)
      } else if (action.type === 'ask_user') {
        const approval = db.createApproval({
          project_id: projectId,
          task_id: task.id,
          agent_id: null,
          agent_name: 'orchestrator',
          kind: 'standard',
          title: action.title,
          brief: action.brief,
          next_agent: null,
          next_prompt: null,
          next_event: null,
        })
        emit({ type: 'approval.created', projectId, payload: approval })
        postSystemMessage(
          projectId,
          task.id,
          `Needs your approval: **${approval.title}** (from orchestrator). Review in the Needs You inbox.`,
          'user',
        )
      } else if (action.type === 'wait') {
        // Intentional no-op while active workers finish.
      } else if (action.type === 'workflow_advance') {
        advanceTaskWorkflow(task.id, action.note, { notifyOrchestrator: !hasUserReply })
      } else if (action.type === 'workflow_send_back') {
        sendBackTaskWorkflow(task.id, action.target, action.feedback)
      } else if (action.type === 'workflow_complete') {
        const trimmedSummary = action.summary?.trim() || ''
        if (!hasUserReply && trimmedSummary) {
          completeTaskWorkflow(task.id, trimmedSummary, {
            notifyOrchestrator: false,
            skipSummaryInSystemMessage: true,
          })
          postOrchestratorMessage(projectId, task.id, trimmedSummary, 'user', runId)
        } else if (!hasUserReply && !trimmedSummary) {
          completeTaskWorkflow(task.id, undefined, { notifyOrchestrator: true })
        } else {
          completeTaskWorkflow(task.id, action.summary, { notifyOrchestrator: false })
        }
      } else if (action.type === 'workflow_pause') {
        pauseTaskWorkflow(task.id, action.reason)
      } else if (action.type === 'workflow_start') {
        const existingWf = db.getTaskWorkflow(task.id)
        if (existingWf && existingWf.status === 'idle') {
          startTaskWorkflow(task.id, action.prompt)
        } else if (
          existingWf &&
          (existingWf.status === 'running' ||
            existingWf.status === 'paused' ||
            existingWf.status === 'waiting_approval' ||
            existingWf.status === 'waiting_orchestrator')
        ) {
          throw makeHttpError(`Task already has an active workflow (${existingWf.status})`, 409)
        } else {
          const template = action.workflow
            ? (db.getWorkflow(action.workflow) ?? db.getWorkflowByName(projectId, action.workflow))
            : null
          if (!template || template.project_id !== projectId) {
            throw makeHttpError(`Workflow "${action.workflow ?? ''}" not found in this project`, 404)
          }
          const taskWorkflow = db.createTaskWorkflow({
            project_id: projectId,
            task_id: task.id,
            workflow_id: template.id,
            name: template.name,
            final_orchestrator_review: template.final_orchestrator_review,
            max_loops: template.max_loops,
            max_cost_usd: template.max_cost_usd,
            steps: template.steps,
          })
          emitTaskWorkflow(taskWorkflow)
          postSystemMessage(
            projectId,
            task.id,
            `Orchestrator started workflow "${template.name}".`,
            'agents',
            runId,
          )
          startTaskWorkflow(task.id, action.prompt)
        }
      } else if (action.type === 'workflow_resume') {
        resumeTaskWorkflow(task.id)
      }
    }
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

    const wfCtx = buildWorkflowContext(updatedWf, stepIndex, false, reviewNote)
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

    const available = getAvailableTaskBudget(task)
    const reservedUsd = Number.isFinite(available)
      ? Math.min(agent.max_cost_usd ?? available, available)
      : agent.max_cost_usd ?? null

    const run = enqueueTask(agent, null, finalPrompt, 0, wf.task_id, wfCtx, {
      reservedBudgetUsd: reservedUsd,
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
    opts?: { notifyOrchestrator?: boolean; skipSummaryInSystemMessage?: boolean },
  ): TaskWorkflow {
    const now = new Date().toISOString()
    const nextSteps: TaskWorkflowStepState[] = wf.steps.map((s, idx) => {
      if (s.status === 'waiting_orchestrator' || s.status === 'waiting_approval') {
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
    const summaryText =
      !opts?.skipSummaryInSystemMessage && summary?.trim() ? ` — ${summary.trim()}` : ''
    postSystemMessage(
      wf.project_id,
      wf.task_id,
      `Workflow "${wf.name}" completed${summaryText}`,
    )
    const notifyOrchestrator = opts?.notifyOrchestrator ?? true
    if (notifyOrchestrator) {
      const task = db.getTask(completed.task_id)
      if (task && task.status !== 'done') {
        enqueueTaskOrchestratorNotice(completed.task_id, 'workflow_completed', {
          workflowId: completed.id,
          workflowName: completed.name,
          summary: summary?.trim() || null,
          steps: completed.steps.map((s, idx) => ({
            step: idx + 1,
            agent: s.agent,
            status: s.status,
            summary: s.summary ?? null,
          })),
        })
      }
    }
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
        current.status === 'waiting_approval' ||
        current.status === 'waiting_orchestrator')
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

  function dispatchOrchestratorWorkflowGate(
    wf: TaskWorkflow,
    stepIndex: number,
    isFinalReview: boolean,
    reviewNote?: string | null,
  ): TaskWorkflow {
    const budget = isBudgetExceeded(wf, wf.task_id)
    if (budget.exceeded) {
      return pauseForBudgetCap(wf, budget.totalCost, budget.cap)
    }

    const waitingWf =
      db.updateTaskWorkflow(wf.id, {
        status: 'waiting_orchestrator',
        current_step_index: stepIndex,
        last_error: null,
      }) ?? wf
    emitTaskWorkflow(waitingWf)

    const stepAgent = wf.steps[stepIndex]?.agent ?? ''
    postSystemMessage(
      wf.project_id,
      wf.task_id,
      isFinalReview
        ? `Workflow "${wf.name}": Step ${stepIndex + 1} (${stepAgent}) → Orchestrator final review`
        : `Workflow "${wf.name}": Step ${stepIndex + 1} (${stepAgent}) → Orchestrator review`,
      'agents',
    )

    enqueueTaskOrchestratorNotice(wf.task_id, 'workflow_gate', {
      workflowId: wf.id,
      workflowName: wf.name,
      stepIndex,
      stepAgent,
      isFinalReview,
      reviewNote: reviewNote ?? null,
    })
    return waitingWf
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

  function hasQueuedForAgent(agentId: string): boolean {
    for (const queue of queues.values()) {
      if (queue.some((item) => item.agentId === agentId)) {
        return true
      }
    }
    return false
  }

  function getLastAgentRunCutoff(
    projectId: string,
    taskId: string | null,
    agentId: string,
    excludeRunId: string | null,
  ): string | null {
    const runs = db.listRuns(projectId, taskId)
    const lastRun = runs.find(
      (r) =>
        r.id !== excludeRunId &&
        r.agent_id === agentId &&
        (r.status === 'completed' || r.status === 'failed'),
    )
    if (!lastRun) return null
    return lastRun.finished_at || lastRun.started_at || null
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

    const cutoff = getLastAgentRunCutoff(projectId, taskId, agentId, currentRunId)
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
    overrides?: {
      maxTurnsOverride?: number | null
      maxCostOverrideUsd?: number | null
      reservedBudgetUsd?: number | null
    },
  ): Run {
    const project = db.getProject(agent.project_id)
    if (!project) {
      throw makeHttpError(`Project ${agent.project_id} not found`, 404)
    }

    const task = taskId ? db.getTask(taskId) : null
    const existingTaskSession = taskId ? db.getTaskSession(taskId, agent.id) : null
    const sessionId = taskId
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
      isOrchestratorDelegation: Boolean(taskId && !workflowContext && promptOverride),
      lastPrHeadSha: existingTaskSession?.last_pr_head_sha ?? null,
    }
    const prompt = sessionId
      ? buildContinuationPrompt(promptInput)
      : buildPrompt(promptInput)

    const run = db.createRun({
      project_id: agent.project_id,
      task_id: taskId,
      agent_id: agent.id,
      actor_type: 'agent',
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
    })
    queues.set(laneKey, queue)

    startWorkerIfNeeded(laneKey)
    return run
  }

  function enqueueEphemeralTask(
    projectId: string,
    taskId: string,
    opts: {
      name: string
      rolePrompt: string
      prompt: string
      maxTurnsOverride?: number | null
      maxCostOverrideUsd?: number | null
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
    const prompt = buildEphemeralPrompt({
      project,
      name: opts.name,
      rolePrompt: opts.rolePrompt,
      prompt: opts.prompt,
      task,
    })

    const run = db.createRun({
      project_id: projectId,
      task_id: taskId,
      agent_id: null,
      actor_type: 'agent',
      actor_name: opts.name,
      trigger_message_id: null,
      status: 'queued',
      prompt,
      max_turns_override: opts.maxTurnsOverride ?? 30,
      max_cost_override_usd: opts.maxCostOverrideUsd ?? null,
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
      workflowContext: null,
      maxTurnsOverride: opts.maxTurnsOverride ?? 30,
      maxCostOverrideUsd: opts.maxCostOverrideUsd ?? null,
      reservedBudgetUsd: opts.reservedBudgetUsd ?? null,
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
    if (shuttingDown) return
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
        if (remaining && remaining.length > 0 && !shuttingDown) {
          startWorkerIfNeeded(laneKey)
        }
      })
    workerPromises.add(worker)
  }

  async function drainLaneQueue(laneKey: string): Promise<void> {
    while (!shuttingDown) {
      const queue = queues.get(laneKey)
      if (!queue || queue.length === 0) break

      const item = queue.shift()!
      if (queue.length === 0) {
        queues.delete(laneKey)
      }
      incrementInFlightTaskWorker(item.taskId)

      try {
        const isEphemeral = Boolean(item.ephemeral)
        const existingRun = db.getRun(item.runId)
        if (!existingRun || existingRun.status === 'cancelled') {
          releaseBudget(item.runId)
          if (!isEphemeral && item.agentId) {
            reconcileAgentStatus(item.agentId, item.projectId)
          }
          continue
        }

        const agent: Agent | null = isEphemeral
          ? {
              id: makeEphemeralAgentKey(item.ephemeral!.name),
              project_id: item.projectId,
              name: item.ephemeral!.name,
              role_prompt: item.ephemeral!.rolePrompt,
              subscriptions: [],
              status: 'idle',
              max_turns: item.maxTurnsOverride ?? 30,
              max_cost_usd: item.maxCostOverrideUsd ?? null,
              allow_mcp: false,
              bob_session_id: null,
              bob_cumulative_cost_usd: 0,
              created_at: new Date().toISOString(),
            }
          : item.agentId
            ? db.getAgent(item.agentId)
            : null
        const project = db.getProject(item.projectId)
        let task = item.taskId ? db.getTask(item.taskId) : null
        if (!agent || !project || (item.taskId && (!task || task.status === 'done'))) {
          releaseBudget(item.runId)
          const cancelled = db.updateRun(item.runId, {
            status: 'cancelled',
            error: item.taskId && (!task || task.status === 'done')
              ? 'Task was completed or deleted before execution'
              : 'Agent or project was deleted before execution',
            finished_at: new Date().toISOString(),
          })
          if (cancelled) {
            safeEmit({ type: 'run.updated', projectId: item.projectId, payload: cancelled })
          }
          if (item.workflowContext && item.taskId) {
            pauseWorkflowIfActiveStepRun(item.taskId, item.runId, 'Step run cancelled')
          }
          if (!isEphemeral && item.agentId) {
            reconcileAgentStatus(item.agentId, item.projectId)
          }
          continue
        }

        let createdWorktreeThisRun = false
        if (task && task.worktree_path === null) {
          const readOnlyPr = computeReadOnlyPr(task)
          const { worktreePath, branchName, setupError } = await createTaskWorktreeAsync(
            project.path,
            task.id,
            task.title,
            options.worktreeRoot,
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
              payload: enrichTask(task),
            })
          }
          if (setupError && db.getTask(task.id)) {
            const setupErrMsg = db.createMessage({
              project_id: project.id,
              task_id: task.id,
              author_type: 'system',
              author_name: 'System',
              body: `Worktree setup command failed: ${setupError}`,
              channel: 'user',
              event_type: null,
              mentions: [],
              hop_count: 0,
            })
            safeEmit({ type: 'message.created', projectId: project.id, payload: setupErrMsg })
          }
          // Re-check run/task state after awaiting worktree creation (git fetch/add may race with cancel/shutdown/done).
          const postWtRun = db.getRun(item.runId)
          const postWtTask = item.taskId ? db.getTask(item.taskId) : null
          if (
            shuttingDown ||
            !postWtRun ||
            postWtRun.status === 'cancelled' ||
            (item.taskId && (!postWtTask || postWtTask.status === 'done'))
          ) {
            releaseBudget(item.runId)
            if (postWtRun && postWtRun.status === 'queued') {
              const cancelled = db.updateRun(item.runId, {
                status: 'cancelled',
                error: shuttingDown
                  ? 'Server shutting down'
                  : 'Task was completed or deleted before execution',
                finished_at: new Date().toISOString(),
              })
              if (cancelled) {
                safeEmit({ type: 'run.updated', projectId: item.projectId, payload: cancelled })
              }
            }
            if (item.workflowContext && item.taskId && !shuttingDown) {
              pauseWorkflowIfActiveStepRun(item.taskId, item.runId, 'Step run cancelled')
            }
            if (!isEphemeral && item.agentId) {
              reconcileAgentStatus(item.agentId, item.projectId)
            }
            continue
          }
          task = postWtTask
        }

        const existingTaskSession = !isEphemeral && item.taskId
          ? db.getTaskSession(item.taskId, agent.id)
          : null
        const resumeSessionId = isEphemeral
          ? null
          : item.taskId
            ? (existingTaskSession?.bob_session_id?.trim() || null)
            : (agent.bob_session_id?.trim() || null)
        const resumeCumulativeCostUsd = isEphemeral
          ? 0
          : item.taskId
            ? (existingTaskSession?.cumulative_cost_usd ?? 0)
            : (resumeSessionId ? (agent.bob_cumulative_cost_usd ?? 0) : 0)

        // Compute effective run cap using task remaining budget if not already reserved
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
              if (wf) pauseForBudgetCap(wf, spent, task.max_cost_usd)
            }
            if (!isEphemeral && item.agentId) {
              reconcileAgentStatus(item.agentId, item.projectId)
            }
            continue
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
              if (wf) pauseForBudgetCap(wf, spent, task.max_cost_usd)
            }
            if (!isEphemeral && item.agentId) {
              reconcileAgentStatus(item.agentId, item.projectId)
            }
            continue
          }
        }

        let prStatus: PrStatusSnapshot | null = null
        let prWorktreeStatus: PrWorktreeStatus | null = null
        if (!isEphemeral && item.taskId && task?.pr_url?.trim()) {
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
          // Re-check run/task state after awaiting PR status / git sync.
          const postPrRun = db.getRun(item.runId)
          const postPrTask = db.getTask(item.taskId)
          if (
            shuttingDown ||
            !postPrRun ||
            postPrRun.status === 'cancelled' ||
            !postPrTask ||
            postPrTask.status === 'done'
          ) {
            releaseBudget(item.runId)
            if (postPrRun && postPrRun.status === 'queued') {
              const cancelled = db.updateRun(item.runId, {
                status: 'cancelled',
                error: shuttingDown
                  ? 'Server shutting down'
                  : 'Task was completed or deleted before execution',
                finished_at: new Date().toISOString(),
              })
              if (cancelled) {
                safeEmit({ type: 'run.updated', projectId: item.projectId, payload: cancelled })
              }
            }
            if (item.workflowContext && !shuttingDown) {
              pauseWorkflowIfActiveStepRun(item.taskId, item.runId, 'Step run cancelled')
            }
            if (!isEphemeral && item.agentId) {
              reconcileAgentStatus(item.agentId, item.projectId)
            }
            continue
          }
          task = postPrTask
        }

        // Rebuild prompt right before execution so the agent sees the latest board & memories.
        let fallbackPrompt: string
        let freshPrompt: string
        if (isEphemeral) {
          freshPrompt = buildEphemeralPrompt({
            project,
            name: agent.name,
            rolePrompt: agent.role_prompt,
            prompt: item.promptOverride ?? '',
            task,
          })
          fallbackPrompt = freshPrompt
        } else {
          const lastRunCutoff = resumeSessionId
            ? getLastAgentRunCutoff(project.id, item.taskId, agent.id, item.runId)
            : null
          const lastPrHeadSha = existingTaskSession?.last_pr_head_sha ?? null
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
            isOrchestratorDelegation: Boolean(item.taskId && !item.workflowContext && item.promptOverride),
            prStatus,
            lastPrHeadSha,
            prWorktreeStatus,
          }
          fallbackPrompt = buildPrompt({
            ...promptInput,
            recentMessages: item.taskId
              ? db.listMessages(project.id, 15, undefined, item.taskId)
              : db.listMessages(project.id, 15),
          })
          freshPrompt = resumeSessionId ? buildContinuationPrompt(promptInput) : fallbackPrompt
        }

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
          `[run] start agent=${agent.name} task="${taskLabel}" resume=${Boolean(resumeSessionId)}${isEphemeral ? ' ephemeral=true' : ''} run=${item.runId.slice(0, 8)}`,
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

        const wasCancelledByOrchestrator = orchestratorCancelledRunIds.delete(item.runId)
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

        if (!isEphemeral && item.taskId) {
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
              // Rotate worker session if cumulative --max-cost drift aborted at $0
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

        let capturedPrUrl: string | null = null
        if (item.taskId && result.status === 'completed' && result.output) {
          const latestTask = db.getTask(item.taskId)
          const existingPrUrl = latestTask?.pr_url?.trim() || null
          if (existingPrUrl) {
            capturedPrUrl = existingPrUrl
          } else {
            const extracted =
              extractPrRefFromText(result.output, latestTask?.source_url) ??
              result.output.match(PR_URL_RE)?.[0] ??
              null
            if (extracted) {
              capturedPrUrl = extracted
              if (latestTask) {
                db.updateTask(item.taskId, { pr_url: extracted })
                taskUpdated = true
              }
            }
          }
        }

        if (taskUpdated && item.taskId) {
          const updatedTask = db.getTask(item.taskId)
          if (updatedTask) {
            safeEmit({
              type: 'task.updated',
              projectId: project.id,
              payload: enrichTask(updatedTask),
            })
          }
        }

        const selfName = latestAgent?.name ?? agent.name
        const selfLower = selfName.toLowerCase()

        // Task Room: auto-capture worker:<agent>:latest into task_memories (skipped if cancelled by Orchestrator)
        let extractedReport = ''
        if (
          item.taskId &&
          !wasCancelledByOrchestrator &&
          (result.status === 'completed' || result.status === 'failed') &&
          db.getProject(project.id)
        ) {
          extractedReport = extractWorkerReport(
            result.status,
            result.output,
            result.error,
            result.costUsd,
            capturedPrUrl,
            selfName,
          )
          if (
            result.status === 'failed' &&
            /max cost limit/i.test(result.error ?? '') &&
            task?.worktree_path
          ) {
            try {
              const gitStatus = await getWorktreeGitStatusAsync(task.worktree_path)
              if (gitStatus.changedFiles.length > 0) {
                const fileList = gitStatus.changedFiles
                  .slice(0, 25)
                  .map((f) => `- ${f.status} ${f.path}`)
                  .join('\n')
                const more =
                  gitStatus.changedFiles.length > 25
                    ? `\n- …and ${gitStatus.changedFiles.length - 25} more`
                    : ''
                extractedReport = `${extractedReport}\n\nUncommitted changes on disk:\n${fileList}${more}`
              }
            } catch {
              // Best-effort partial progress summary.
            }
          }
          if (!isEphemeral) {
            const mem = db.upsertTaskMemory({
              project_id: project.id,
              task_id: item.taskId,
              key: `worker:${selfLower}:latest`,
              content: extractedReport,
              source_type: 'worker',
              source_name: selfName,
            })
            safeEmit({ type: 'task_memory.updated', projectId: project.id, payload: mem })
          }
        }

        if (result.status === 'failed' && !wasCancelledByOrchestrator && db.getProject(project.id)) {
          const failMsg = db.createMessage({
            project_id: project.id,
            task_id: item.taskId,
            run_id: item.runId,
            thread_id: item.triggerMessage?.thread_id ?? null,
            author_type: 'system',
            author_name: 'owlery',
            body: `Run failed for @${selfName}: ${result.error || 'Unknown error'} (see Runs tab for details)`,
            channel: item.taskId ? 'agents' : (item.triggerMessage?.channel ?? 'user'),
            event_type: null,
            mentions: [],
            hop_count: item.hopCount,
          })
          safeEmit({ type: 'message.created', projectId: project.id, payload: failMsg })
        } else if (result.status === 'completed' && result.output.trim() && db.getProject(project.id)) {
          const body = result.output.trim()
          const mentions = parseMentions(body)
          const projectAgents = db.listAgents(project.id)
          const hasOtherAgentMention = mentions.some(
            (m) => m !== selfLower && projectAgents.some((a) => a.name.toLowerCase() === m),
          )
          // In Task Rooms, worker outputs always post to Agent Chat so User Chat stays uncluttered
          const replyChannel: MessageChannel = item.taskId
            ? 'agents'
            : hasOtherAgentMention || item.triggerMessage?.channel === 'agents'
              ? 'agents'
              : 'user'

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
              run_id: item.runId,
              thread_id: item.triggerMessage?.thread_id ?? null,
              author_type: 'agent',
              author_name: selfName,
              body,
              channel: replyChannel,
              event_type: null,
              mentions,
              hop_count: item.hopCount + 1,
            })
            safeEmit({ type: 'message.created', projectId: project.id, payload: replyMsg })
            // Only auto-dispatch @mentions in Project Rooms (task_id === null)
            if (!item.taskId && !item.workflowContext) {
              dispatchMessage(replyMsg, notifiedPeers.size > 0 ? notifiedPeers : undefined)
            }
          }
        }

        // Non-workflow Task Room worker finished -> notify Orchestrator
        if (
          item.taskId &&
          !item.workflowContext &&
          !wasCancelledByOrchestrator &&
          (result.status === 'completed' || result.status === 'failed') &&
          db.getProject(project.id)
        ) {
          const latestTask = db.getTask(item.taskId)
          if (latestTask && latestTask.status === 'open') {
            enqueueTaskOrchestratorNotice(item.taskId, 'worker_finished', {
              agent: selfName,
              ...(isEphemeral ? { ephemeral: true } : {}),
              runId: item.runId,
              status: result.status,
              costUsd: result.costUsd,
              prUrl: capturedPrUrl,
              summary: extractedReport,
            })
          }
        }

        // Workflow step transition
        if (item.workflowContext && item.taskId && db.getProject(project.id)) {
          const wfCtx = item.workflowContext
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
            pauseForBudgetCap(savedWf, budget.totalCost, budget.cap)
            continue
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
            continue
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
              agent_id: agent.id,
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
          } else if (step.gate === 'orchestrator') {
            const orchSteps = completedSteps.map((s, idx) =>
              idx === wfCtx.stepIndex ? { ...s, status: 'waiting_orchestrator' as const } : s,
            )
            const waitingWf =
              db.updateTaskWorkflow(savedWf.id, {
                status: 'waiting_orchestrator',
                steps: orchSteps,
                last_error: null,
              }) ?? savedWf
            dispatchOrchestratorWorkflowGate(waitingWf, wfCtx.stepIndex, false)
          } else {
            // gate === 'auto'
            if (wfCtx.stepIndex + 1 < savedWf.steps.length) {
              const nextStep = savedWf.steps[wfCtx.stepIndex + 1]
              dispatchWorkflowStep(
                savedWf,
                wfCtx.stepIndex + 1,
                null,
                null,
                `Workflow "${savedWf.name}": Step ${wfCtx.stepIndex + 1} (${selfName}) → Step ${wfCtx.stepIndex + 2} (${nextStep.agent})`,
              )
            } else if (savedWf.final_orchestrator_review) {
              dispatchOrchestratorWorkflowGate(savedWf, wfCtx.stepIndex, true)
            } else {
              finishWorkflowCompleted(savedWf, summary || null)
            }
          }
        }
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
          failOrPauseWorkflowStep(item.workflowContext, item.runId, 'paused', errMsg)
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

  function dispatchMessage(message: Message, excludeAgentNames?: Set<string>): Run[] {
    // Task Rooms never do direct @mention dispatch; messages route via the Task Orchestrator
    if (message.task_id) {
      return []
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
      }
    }
    return enqueueTask(agent, null, promptOverride ?? null, 0, normalizedTaskId)
  }

  function cancelRunInternal(runId: string, opts?: { skipWorkflowPause?: boolean }): Run | null {
    const existing = db.getRun(runId)
    if (!existing) return null

    if (existing.actor_type === 'orchestrator') {
      if (existing.status === 'running') {
        const signalled = runner.cancelRun(runId)
        if (!signalled) {
          releaseBudget(runId)
          if (existing.task_id && activeOrchestratorRunIdByTask.get(existing.task_id) === runId) {
            activeOrchestratorRunIdByTask.delete(existing.task_id)
          }
          const updated = db.updateRun(runId, {
            status: 'cancelled',
            error: existing.error ?? 'Orphaned run cancelled',
            finished_at: new Date().toISOString(),
          })
          if (updated) {
            safeEmit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
          }
          return updated ?? existing
        }
      }
      return existing
    }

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
        pauseWorkflowIfActiveStepRun(existing.task_id, runId, 'Step run cancelled')
      }
      return updated
    }

    if (existing.status === 'running') {
      const signalled = runner.cancelRun(runId)
      if (!signalled) {
        const laneKey = makeLaneKey(workerKey, existing.task_id)
        releaseBudget(runId)
        if (activeRunIdByKey.get(laneKey) === runId) {
          activeRunIdByKey.delete(laneKey)
        }
        if (existing.task_id) {
          clearActiveWorker(existing.task_id, workerKey, runId)
          if (activeOrchestratorRunIdByTask.get(existing.task_id) === runId) {
            activeOrchestratorRunIdByTask.delete(existing.task_id)
          }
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
          pauseWorkflowIfActiveStepRun(existing.task_id, runId, 'Step run cancelled')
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

  function retryRun(runId: string): Run {
    const existing = db.getRun(runId)
    if (!existing) {
      throw makeHttpError('Run not found', 404)
    }
    if (existing.actor_type === 'orchestrator') {
      if (existing.status === 'running' || existing.status === 'queued') {
        throw makeHttpError(`Orchestrator run is already ${existing.status}`, 409)
      }
      if (!existing.task_id) {
        throw makeHttpError('Orchestrator run has no associated task', 400)
      }
      const task = db.getTask(existing.task_id)
      if (!task) {
        throw makeHttpError('Task not found in this project', 404)
      }
      if (task.status === 'done') {
        throw makeHttpError(`Task "${task.title}" is already completed`, 409)
      }
      let noticeIds: string[] = []
      if (existing.notice_ids_json) {
        try {
          const parsed: unknown = JSON.parse(existing.notice_ids_json)
          if (Array.isArray(parsed)) {
            noticeIds = parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          }
        } catch {
          noticeIds = []
        }
      }
      const restored = noticeIds.length > 0 ? db.unconsumeOrchestratorNotices(noticeIds) : 0
      if (restored === 0 && db.listUnconsumedOrchestratorNotices(task.id).length === 0) {
        db.enqueueOrchestratorNotice({
          project_id: task.project_id,
          task_id: task.id,
          kind: 'user_message',
          payload: {
            retriedFromRunId: existing.id,
            body: 'Retrying previous Orchestrator turn.',
          },
        })
      }
      scheduleOrchestrator(task.id)
      const activeOrchId = activeOrchestratorRunIdByTask.get(task.id)
      return (activeOrchId ? db.getRun(activeOrchId) : null) ?? existing
    }
    if (!existing.agent_id) {
      throw makeHttpError('Ephemeral one-off runs cannot be retried directly', 400)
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

  async function resetOrchestratorSession(taskId: string): Promise<Task> {
    const task = db.getTask(taskId)
    if (!task) throw makeHttpError('Task not found', 404)
    const activeRunId = activeOrchestratorRunIdByTask.get(taskId)
    if (activeRunId) {
      await runner.cancelRunAndWait(activeRunId)
    }
    const updated = db.updateTask(taskId, {
      orchestrator_session_id: null,
      orchestrator_cumulative_cost_usd: 0,
    })!
    emit({ type: 'task.updated', projectId: updated.project_id, payload: enrichTask(updated) })
    return updated
  }

  function cancelWorkflowActiveStepRun(wf: TaskWorkflow): void {
    const step = wf.steps[wf.current_step_index]
    if (step?.run_id) {
      const r = db.getRun(step.run_id)
      if (r && (r.status === 'queued' || r.status === 'running')) {
        cancelRunInternal(r.id, { skipWorkflowPause: true })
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
        current.status === 'waiting_approval' ||
        current.status === 'waiting_orchestrator')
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
      if (wf.final_orchestrator_review) {
        return dispatchOrchestratorWorkflowGate(wf, wf.steps.length - 1, true)
      }
      return finishWorkflowCompleted(wf)
    }
    const curStep = wf.steps[wf.current_step_index]
    if (curStep?.status === 'waiting_orchestrator') {
      return dispatchOrchestratorWorkflowGate(wf, wf.current_step_index, false)
    }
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
      if (wf.final_orchestrator_review) {
        return dispatchOrchestratorWorkflowGate(wf, wf.current_step_index, true)
      }
      return finishWorkflowCompleted(wf)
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

  function advanceTaskWorkflow(
    taskId: string,
    note?: string,
    opts?: { notifyOrchestrator?: boolean },
  ): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled') {
      throw makeHttpError(`Cannot advance a ${wf.status} workflow`, 409)
    }
    requireOpenTaskForWorkflow(taskId)
    const prevStatus = wf.status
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
    // Last step
    if (
      updatedWf.final_orchestrator_review &&
      (prevStatus === 'waiting_approval' || prevStatus === 'paused' || prevStatus === 'running')
    ) {
      return dispatchOrchestratorWorkflowGate(updatedWf, idx, true, cleanNote)
    }
    return finishWorkflowCompleted(updatedWf, cleanNote, opts)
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
    if (updatedWf.final_orchestrator_review) {
      return dispatchOrchestratorWorkflowGate(updatedWf, idx, true)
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

  function completeTaskWorkflow(
    taskId: string,
    summary?: string,
    opts?: { notifyOrchestrator?: boolean; skipSummaryInSystemMessage?: boolean },
  ): TaskWorkflow {
    const wf = requireTaskWorkflow(taskId)
    if (wf.status === 'completed' || wf.status === 'cancelled') {
      throw makeHttpError(`Cannot complete a ${wf.status} workflow`, 409)
    }
    cancelWorkflowActiveStepRun(wf)
    autoResolveWorkflowApprovals(taskId, 'approved', summary?.trim() || 'Workflow completed')
    return finishWorkflowCompleted(wf, summary ?? null, opts)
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
    const waitingWfs = db.listWaitingOrchestratorWorkflows()
    for (const wf of waitingWfs) {
      const task = db.getTask(wf.task_id)
      if (!task || task.status === 'done') continue
      const existing = db.listUnconsumedOrchestratorNotices(wf.task_id)
      const hasGate = existing.some((n) => n.kind === 'workflow_gate')
      if (!hasGate) {
        const isFinal = wf.steps.every((s) => s.status === 'completed' || s.status === 'skipped')
        db.enqueueOrchestratorNotice({
          project_id: wf.project_id,
          task_id: wf.task_id,
          kind: 'workflow_gate',
          payload: {
            workflowId: wf.id,
            workflowName: wf.name,
            stepIndex: wf.current_step_index,
            stepAgent: wf.steps[wf.current_step_index]?.agent ?? '',
            isFinalReview: isFinal,
            reviewNote: 'Recovered after server restart',
          },
        })
      }
    }
    const tasksToDrain = db.listTasksWithUnconsumedNotices()
    for (const taskId of tasksToDrain) {
      const task = db.getTask(taskId)
      if (task && task.status === 'open') {
        scheduleOrchestrator(taskId)
      }
    }
  }

  async function cancelTaskRuns(taskId: string): Promise<void> {
    clearOrchestratorDebounceTimer(taskId)
    orchestratorPendingRetrigger.delete(taskId)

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
    const activeOrchId = activeOrchestratorRunIdByTask.get(taskId)
    if (activeOrchId) {
      runningRunIds.add(activeOrchId)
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
      for (const runId of runningRunIds) {
        markOrchestratorRunCancelledId(runId)
      }
      await Promise.allSettled(
        [...runningRunIds].map((runId) =>
          typeof runner.cancelRunAndWait === 'function'
            ? runner.cancelRunAndWait(runId)
            : Promise.resolve(runner.cancelRun(runId)),
        ),
      )
    }

    // Reconcile any remaining in-flight DB rows and in-memory maps for this task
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
      } else if (cur?.actor_type === 'agent' && cur.actor_name) {
        const laneKey = makeLaneKey(makeEphemeralAgentKey(cur.actor_name), taskId)
        if (activeRunIdByKey.get(laneKey) === runId) {
          activeRunIdByKey.delete(laneKey)
        }
      }
    }

    activeWorkersByTask.delete(taskId)
    activeOrchestratorRunIdByTask.delete(taskId)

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
        pauseWorkflowIfActiveStepRun(item.taskId, item.runId, 'Step run cancelled')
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
        [...runningRunIds].map((runId) =>
          typeof runner.cancelRunAndWait === 'function'
            ? runner.cancelRunAndWait(runId)
            : Promise.resolve(runner.cancelRun(runId)),
        ),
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
          pauseWorkflowIfActiveStepRun(cur.task_id, runId, 'Step run cancelled')
        }
      }
    }

    if (resolvedProjectId) {
      reconcileAgentStatus(agentId, resolvedProjectId)
    }
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true
    for (const timer of orchestratorDebounceTimers.values()) {
      clearTimeout(timer)
    }
    orchestratorDebounceTimers.clear()
    orchestratorPendingRetrigger.clear()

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

    const inFlight = [...workerPromises, ...orchestratorPromises]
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
    activeOrchestratorRunIdByTask.clear()
    activeRunIdsByAgent.clear()
    activeCountByAgent.clear()
    orchestratorCancelledRunIds.clear()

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

    for (const taskId of taskIds) {
      clearOrchestratorDebounceTimer(taskId)
      orchestratorPendingRetrigger.delete(taskId)
    }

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
    for (const taskId of taskIds) {
      const activeOrchId = activeOrchestratorRunIdByTask.get(taskId)
      if (activeOrchId) {
        runningRunIds.add(activeOrchId)
      }
    }

    await Promise.allSettled(
      [...runningRunIds].map((runId) =>
        typeof runner.cancelRunAndWait === 'function'
          ? runner.cancelRunAndWait(runId)
          : Promise.resolve(runner.cancelRun(runId)),
      ),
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
    while (
      workerPromises.size > 0 ||
      queues.size > 0 ||
      orchestratorPromises.size > 0 ||
      orchestratorRunningTasks.size > 0 ||
      orchestratorDebounceTimers.size > 0
    ) {
      const pending = [...workerPromises, ...orchestratorPromises]
      if (pending.length > 0) {
        await Promise.all(pending)
      } else if (orchestratorDebounceTimers.size > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(25, Math.max(5, orchestratorDebounceMs))),
        )
      } else {
        break
      }
    }
  }

  reconcileOnStartup()

  return {
    emit,
    dispatchMessage,
    enqueueTaskOrchestratorNotice,
    resetOrchestratorSession,
    wakeAgent,
    cancelRun,
    cancelTaskRuns,
    cancelAgentRuns,
    cancelProjectRuns,
    shutdown,
    retryRun,
    waitForIdle,
    startTaskWorkflow,
    startQueuedTaskWorkflow,
    advanceTaskWorkflow,
    sendBackTaskWorkflow,
    completeTaskWorkflow,
    pauseTaskWorkflow,
    resumeTaskWorkflow,
    skipTaskWorkflowStep,
    cancelTaskWorkflow,
    getActiveRunIdForAgent: (agentId: string, taskId: string | null = null) =>
      activeRunIdByKey.get(makeLaneKey(agentId, taskId)) ?? null,
    getActiveOrchestratorRunId: (taskId: string) =>
      activeOrchestratorRunIdByTask.get(taskId) ?? null,
    getOrchestratorLaneKey: makeOrchestratorLaneKey,
    getReservedTaskCost,
    hasActiveWorkersForTask,
    setPrStatusProvider: (provider: PrStatusProvider | null) => {
      prStatusProvider = provider
    },
  }
}

export type EventBus = ReturnType<typeof createEventBus>
