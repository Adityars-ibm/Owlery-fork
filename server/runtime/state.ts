import type { SseEvent } from '../../shared/types/events.ts'
import type {
  Agent,
  ApprovalKind,
  Message,
  OwleryDb,
  Task,
  TaskWorkflow,
  TaskWorkflowStepState,
} from '../db.ts'
import type { BobRunner, WorkflowContext } from '../bob.ts'
import type { PrStatusSnapshot } from '../github.ts'
import type { ProcessManager } from './processManager.ts'

export const PR_URL_RE = /https:\/\/github\.com\/[^\s)\]>]+\/pull\/\d+/i
export const EPHEMERAL_LANE_PREFIX = 'ephemeral:'
export const DEFAULT_EPHEMERAL_MAX_TURNS = 35

export function makeEphemeralAgentKey(name: string): string {
  return `${EPHEMERAL_LANE_PREFIX}${name.trim().toLowerCase()}`
}

export function isEphemeralAgentKey(key: string | null | undefined): boolean {
  return Boolean(key && key.startsWith(EPHEMERAL_LANE_PREFIX))
}

export function makeSyntheticEphemeralAgent(
  projectId: string,
  name: string,
  rolePrompt: string,
): Agent {
  return {
    id: makeEphemeralAgentKey(name),
    project_id: projectId,
    name,
    role_prompt: rolePrompt,
    subscriptions: [],
    status: 'idle',
    max_turns: DEFAULT_EPHEMERAL_MAX_TURNS,
    max_cost_usd: null,
    allow_mcp: false,
    bob_session_id: null,
    bob_cumulative_cost_usd: 0,
    created_at: new Date().toISOString(),
  }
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
  getPrStatus?: PrStatusProvider
  processManager?: ProcessManager
}

export interface DispatchMessageOptions {
  interrupt?: boolean
}

export interface QueuedTask {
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
  freshSession?: boolean
  ephemeral?: {
    name: string
    rolePrompt: string
  } | null
}

export interface ActiveCommandHandle {
  runId: string
  taskId: string
  projectId: string
  cancel: (opts?: { skipWorkflowPause?: boolean }) => void
  done: Promise<void>
}

export interface ActiveWorkerMeta {
  agentId: string
  agentName: string
  runId: string
  startedAt: string
  promptSummary: string
  fullPrompt: string
}

export interface HttpError extends Error {
  statusCode?: number
}

export function makeHttpError(message: string, statusCode: number): HttpError {
  const err = new Error(message) as HttpError
  err.statusCode = statusCode
  return err
}

export function makeLaneKey(agentId: string, taskId: string | null): string {
  return `${taskId ?? 'project'}:${agentId}`
}

export function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

export function truncateSummary(text: string, maxLen = 280): string {
  const cleaned = text.trim().replace(/\s+/g, ' ')
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

export function formatStepsSummary(steps: TaskWorkflowStepState[], currentIndex: number): string {
  return steps
    .map((s, idx) => {
      const marker = idx === currentIndex ? '→ ' : '  '
      const tag = s.type === 'command' ? `cmd, ${s.gate}` : s.gate
      const summary = s.summary ? ` — ${truncateSummary(s.summary, 120)}` : ''
      return `${marker}${idx}. ${s.agent} [${tag}] (${s.status})${summary}`
    })
    .join('\n')
}

export function extractTriggerPrompt(fullPrompt: string): string {
  const match = fullPrompt.match(
    /## Trigger\r?\n([\s\S]*?)\r?\n\r?\n## (?:Owlery Tools|Owlery Collaboration Tools|Tools)\b/,
  )
  if (match && match[1].trim()) {
    return match[1].trim()
  }
  return fullPrompt
}

export interface RuntimeContext {
  db: OwleryDb
  runner: BobRunner
  maxHops: number
  emit: (event: SseEvent) => void
  getApiUrl: () => string
  worktreeRoot: string | undefined
  processManager?: ProcessManager
  queues: Map<string, QueuedTask[]>
  runningKeys: Set<string>
  activeRunIdByKey: Map<string, string>
  activeCountByAgent: Map<string, number>
  activeWorkersByTask: Map<string, Map<string, ActiveWorkerMeta>>
  inFlightWorkerCountByTask: Map<string, number>
  workerPromises: Set<Promise<void>>
  activeRunIdsByAgent: Map<string, Set<string>>
  activeCommands: Map<string, ActiveCommandHandle>
  reservedCostByRunId: Map<string, { taskId: string; reservedUsd: number }>
  getPrStatusProvider: () => PrStatusProvider | null
  setPrStatusProvider: (provider: PrStatusProvider | null) => void
  isShuttingDown: () => boolean
  setShuttingDown: (value: boolean) => void
  safeEmit: (event: SseEvent) => void
  resolvePrStatus: (
    taskId: string,
    opts?: { fresh?: boolean; maxAgeMs?: number },
  ) => Promise<PrStatusSnapshot | null>
  computeReadOnlyPr: (task: Task) => boolean
  autoResolveWorkflowApprovals: (
    taskId: string,
    decisionStatus: 'approved' | 'rejected',
    note?: string | null,
  ) => void
  autoResolveWorkflowProposalApprovals: (
    taskId: string,
    decisionStatus: 'approved' | 'rejected',
    note?: string | null,
  ) => void
  incrementInFlightTaskWorker: (taskId: string | null) => void
  decrementInFlightTaskWorker: (taskId: string | null) => void
  hasActiveWorkersForTask: (taskId: string) => boolean
  incrementAgentActive: (agentId: string, runId: string) => number
  decrementAgentActive: (agentId: string, runId: string) => number
  hasQueuedForAgent: (agentId: string) => boolean
  reconcileAgentStatus: (agentId: string, projectId: string) => void
  getReservedTaskCost: (taskId: string) => number
  reserveBudget: (runId: string, taskId: string, amountUsd: number) => void
  releaseBudget: (runId: string) => void
  getAvailableTaskBudget: (task: Task) => number
  setActiveWorker: (taskId: string, meta: ActiveWorkerMeta) => void
  clearActiveWorker: (taskId: string, agentId: string, runId: string) => void
  emitTaskWorkflow: (wf: TaskWorkflow) => void
  postSystemMessage: (
    projectId: string,
    taskId: string | null,
    body: string,
    runId?: string | null,
  ) => Message
  ensureGuardrailApproval: (
    task: Task,
    kind: Exclude<ApprovalKind, 'standard'>,
    title: string,
    brief: string,
    payloadJson?: string | null,
  ) => void
  getLastAgentRunCutoff: (
    projectId: string,
    taskId: string | null,
    agentId: string,
    excludeRunId: string | null,
  ) => string | null
  getRecentMessagesForRun: (
    projectId: string,
    taskId: string | null,
    agentId: string,
    currentRunId: string | null,
    isResumed: boolean,
  ) => Message[]
}

export function createRuntimeContext(options: EventBusOptions): RuntimeContext {
  const { db, runner } = options
  const maxHops = options.maxHops ?? 5
  const emit = options.emit ?? (() => {})
  const getApiUrl = () => (typeof options.apiUrl === 'function' ? options.apiUrl() : options.apiUrl)
  const worktreeRoot = options.worktreeRoot
  const processManager = options.processManager

  const queues = new Map<string, QueuedTask[]>()
  const runningKeys = new Set<string>()
  const activeRunIdByKey = new Map<string, string>()
  const activeCountByAgent = new Map<string, number>()
  const activeWorkersByTask = new Map<string, Map<string, ActiveWorkerMeta>>()
  const inFlightWorkerCountByTask = new Map<string, number>()
  const workerPromises = new Set<Promise<void>>()
  const activeRunIdsByAgent = new Map<string, Set<string>>()
  const activeCommands = new Map<string, ActiveCommandHandle>()
  const reservedCostByRunId = new Map<string, { taskId: string; reservedUsd: number }>()
  let prStatusProvider: PrStatusProvider | null = options.getPrStatus ?? null
  let shuttingDown = false

  function safeEmit(event: SseEvent): void {
    try {
      emit(event)
    } catch (err) {
      console.error(`[events] emit error type=${event.type}:`, err)
    }
  }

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
    if (!activeWf) return false
    return !activeWf.steps.some((s) => {
      if (s.type === 'command') return false
      const lower = s.agent.toLowerCase()
      return lower === 'engineer' || lower === 'builder'
    })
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

  function autoResolveWorkflowProposalApprovals(
    taskId: string,
    decisionStatus: 'approved' | 'rejected',
    note?: string | null,
  ): void {
    try {
      const task = db.getTask(taskId)
      if (!task) return
      const pending = db
        .listApprovals(task.project_id, 'pending')
        .filter((a) => a.task_id === taskId && a.kind === 'workflow_proposal')
      for (const approval of pending) {
        const updated = db.decideApproval(approval.id, {
          status: decisionStatus,
          decision_note: note?.trim() || null,
        })
        if (updated) {
          safeEmit({ type: 'approval.updated', projectId: updated.project_id, payload: updated })
        }
      }
    } catch (err) {
      console.error(`[events] failed to auto-resolve workflow proposal approvals task=${taskId}:`, err)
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
    for (const cmd of activeCommands.values()) {
      if (cmd.taskId === taskId) return true
    }
    for (const queue of queues.values()) {
      if (queue.some((item) => item.taskId === taskId)) return true
    }
    return false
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

  function hasQueuedForAgent(agentId: string): boolean {
    for (const queue of queues.values()) {
      if (queue.some((item) => item.agentId === agentId)) {
        return true
      }
    }
    return false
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

  function emitTaskWorkflow(wf: TaskWorkflow): void {
    safeEmit({ type: 'task_workflow.updated', projectId: wf.project_id, payload: wf })
  }

  function postSystemMessage(
    projectId: string,
    taskId: string | null,
    body: string,
    runId?: string | null,
  ): Message {
    const msg = db.createMessage({
      project_id: projectId,
      task_id: taskId,
      run_id: runId ?? null,
      author_type: 'system',
      author_name: 'owlery',
      body,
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
      agent_name: 'owlery',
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
      `Needs your approval: **${approval.title}**. Review in the Needs You inbox.`,
    )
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
      ? db.listMessages(projectId, 15, taskId)
      : db.listMessages(projectId, 15)
    if (!isResumed) return messages

    const cutoff = getLastAgentRunCutoff(projectId, taskId, agentId, currentRunId)
    if (!cutoff) return messages
    return messages.filter((m) => m.created_at > cutoff)
  }

  return {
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
    activeWorkersByTask,
    inFlightWorkerCountByTask,
    workerPromises,
    activeRunIdsByAgent,
    activeCommands,
    reservedCostByRunId,
    getPrStatusProvider: () => prStatusProvider,
    setPrStatusProvider: (provider: PrStatusProvider | null) => {
      prStatusProvider = provider
    },
    isShuttingDown: () => shuttingDown,
    setShuttingDown: (value: boolean) => {
      shuttingDown = value
    },
    safeEmit,
    resolvePrStatus,
    computeReadOnlyPr,
    autoResolveWorkflowApprovals,
    autoResolveWorkflowProposalApprovals,
    incrementInFlightTaskWorker,
    decrementInFlightTaskWorker,
    hasActiveWorkersForTask,
    incrementAgentActive,
    decrementAgentActive,
    hasQueuedForAgent,
    reconcileAgentStatus,
    getReservedTaskCost,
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
  }
}
