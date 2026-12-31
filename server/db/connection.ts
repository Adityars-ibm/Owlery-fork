import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import type {
  AgentStatus,
  ApprovalKind,
  MessageAuthorType,
  NotificationKind,
  RunStatus,
  TaskStatus,
  TaskWorkflowStatus,
  TaskWorkflowStepState,
  TaskWorkflowStepStatus,
  WorkflowStepDef,
  WorkflowStepGate,
} from '../../shared/types/domain.ts'

export interface CreateNotificationInput {
  project_id: string
  task_id?: string | null
  kind: NotificationKind
  title: string
  body: string
  metadata_json?: string | null
  dedupe_key?: string | null
}

export interface ListNotificationsOptions {
  projectId?: string
  unreadOnly?: boolean
  includeDismissed?: boolean
  kinds?: NotificationKind[]
  limit?: number
}

export interface CreateWorkflowInput {
  project_id: string
  name: string
  description?: string
  max_loops?: number
  max_cost_usd?: number | null
  steps: WorkflowStepDef[]
}

export interface UpdateWorkflowInput {
  name?: string
  description?: string
  max_loops?: number
  max_cost_usd?: number | null
  steps?: WorkflowStepDef[]
}

export interface CreateTaskWorkflowInput {
  project_id: string
  task_id: string
  workflow_id?: string | null
  name: string
  status?: TaskWorkflowStatus
  current_step_index?: number
  loop_count?: number
  max_loops?: number
  max_cost_usd?: number | null
  steps: WorkflowStepDef[] | TaskWorkflowStepState[]
  last_error?: string | null
  completed_at?: string | null
}

export interface UpdateTaskWorkflowInput {
  name?: string
  status?: TaskWorkflowStatus
  current_step_index?: number
  loop_count?: number
  max_loops?: number
  max_cost_usd?: number | null
  steps?: TaskWorkflowStepState[]
  last_error?: string | null
  completed_at?: string | null
}

export interface CreateTaskArtifactInput {
  project_id: string
  task_id: string
  artifact_id?: string | null
  title: string
  description?: string
  media_type?: string
  content: string
  is_base64?: boolean
  size_bytes?: number
  agent_name?: string | null
  run_id?: string | null
}

export interface CreateTaskInput {
  project_id: string
  title: string
  description?: string
  scope?: string
  status?: TaskStatus
  branch_name?: string | null
  worktree_path?: string | null
  pr_url?: string | null
  pr_comments_seen_at?: string | null
  pr_watcher_state_json?: string | null
  source_url?: string | null
  max_cost_usd?: number | null
}

export interface UpdateTaskInput {
  title?: string
  description?: string
  scope?: string
  status?: TaskStatus
  branch_name?: string | null
  worktree_path?: string | null
  pr_url?: string | null
  pr_comments_seen_at?: string | null
  pr_watcher_state_json?: string | null
  source_url?: string | null
  max_cost_usd?: number | null
  closed_at?: string | null
}

export interface CreateApprovalInput {
  project_id: string
  task_id?: string | null
  agent_id?: string | null
  agent_name: string
  kind?: ApprovalKind
  title: string
  brief: string
  next_agent?: string | null
  next_prompt?: string | null
  next_event?: string | null
  workflow_step_index?: number | null
  payload_json?: string | null
}

export interface DecideApprovalInput {
  status: 'approved' | 'rejected'
  decision_note?: string | null
}

export interface CreateProjectInput {
  name: string
  path: string
  description?: string
  github_issues_repo?: string | null
  github_queue_limit?: number | null
  worktree_setup_command?: string | null
}

export interface UpdateProjectInput {
  name?: string
  description?: string
  github_issues_repo?: string | null
  github_queue_limit?: number | null
  worktree_setup_command?: string | null
}

export interface CreateAgentInput {
  project_id: string
  name: string
  role_prompt: string
  subscriptions?: string[]
  status?: AgentStatus
  max_turns?: number | null
  max_cost_usd?: number | null
  allow_mcp?: boolean
  bob_session_id?: string | null
  bob_cumulative_cost_usd?: number
}

export interface UpdateAgentInput {
  name?: string
  role_prompt?: string
  subscriptions?: string[]
  status?: AgentStatus
  max_turns?: number | null
  max_cost_usd?: number | null
  allow_mcp?: boolean
  bob_session_id?: string | null
  bob_cumulative_cost_usd?: number
}

export interface CreateMemoryInput {
  project_id: string
  agent_id?: string | null
  key: string
  content: string
}

export interface UpdateMemoryInput {
  key?: string
  content?: string
  agent_id?: string | null
}

export interface CreateMessageInput {
  project_id: string
  task_id?: string | null
  run_id?: string | null
  thread_id?: string | null
  author_type: MessageAuthorType
  author_name: string
  body: string
  event_type?: string | null
  mentions?: string[]
  hop_count?: number
}

export interface CreateRunInput {
  project_id: string
  task_id?: string | null
  agent_id?: string | null
  actor_name?: string
  trigger_message_id?: string | null
  status?: RunStatus
  prompt: string
  output?: string
  error?: string | null
  cost_usd?: number
  max_turns_override?: number | null
  max_cost_override_usd?: number | null
  started_at?: string
  finished_at?: string | null
}

export interface UpdateRunInput {
  status?: RunStatus
  prompt?: string
  output?: string
  error?: string | null
  cost_usd?: number
  max_turns_override?: number | null
  max_cost_override_usd?: number | null
  started_at?: string
  finished_at?: string | null
}

export interface DbError extends Error {
  statusCode?: number
}

export interface DbContext {
  sqlite: DatabaseSync
  getRow: (sql: string, ...params: SQLInputValue[]) => Record<string, unknown> | undefined
  allRows: (sql: string, ...params: SQLInputValue[]) => Record<string, unknown>[]
  runSql: (sql: string, ...params: SQLInputValue[]) => ReturnType<StatementSync['run']>
  inTransaction: <T>(fn: () => T) => T
  clearStatementCache: () => void
}

export function createDbContext(sqlite: DatabaseSync): DbContext {
  const stmtCache = new Map<string, StatementSync>()
  const prepareCached = (sql: string): StatementSync => {
    let stmt = stmtCache.get(sql)
    if (!stmt) {
      stmt = sqlite.prepare(sql)
      stmtCache.set(sql, stmt)
    }
    return stmt
  }

  const allRows = (sql: string, ...params: SQLInputValue[]): Record<string, unknown>[] => {
    return prepareCached(sql).all(...params) as Record<string, unknown>[]
  }

  const getRow = (sql: string, ...params: SQLInputValue[]): Record<string, unknown> | undefined => {
    return prepareCached(sql).get(...params) as Record<string, unknown> | undefined
  }

  const runSql = (sql: string, ...params: SQLInputValue[]) => {
    return prepareCached(sql).run(...params)
  }

  const inTransaction = <T>(fn: () => T): T => {
    sqlite.exec('BEGIN IMMEDIATE;')
    try {
      const result = fn()
      sqlite.exec('COMMIT;')
      return result
    } catch (err) {
      sqlite.exec('ROLLBACK;')
      throw err
    }
  }

  const clearStatementCache = (): void => {
    stmtCache.clear()
  }

  return {
    sqlite,
    getRow,
    allRows,
    runSql,
    inTransaction,
    clearStatementCache,
  }
}

export function makeDbError(message: string, statusCode: number): DbError {
  const err = new Error(message) as DbError
  err.statusCode = statusCode
  return err
}

export function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string')
  }
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string')
    }
    return []
  } catch {
    return []
  }
}

export function normalizeStringList(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of values) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

export function validateAgentName(rawName: string): string {
  const trimmed = rawName.trim()
  if (!trimmed) {
    throw makeDbError('Agent name is required', 400)
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    throw makeDbError(
      'Agent name must contain only letters, numbers, hyphens, and underscores',
      400,
    )
  }
  return trimmed
}

const GITHUB_REPO_RE = /^([a-zA-Z0-9.-]+\/)?[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/

export function normalizeGitHubRepo(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') {
    throw makeDbError('GitHub repository must be a string', 400)
  }
  let value = raw.trim()
  if (!value) return null

  if (/^https?:\/\/github\.com\//i.test(value)) {
    value = value.replace(/^https?:\/\/github\.com\//i, '')
  } else if (/^https?:\/\//i.test(value)) {
    value = value.replace(/^https?:\/\//i, '')
  }
  value = value.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '')

  if (!GITHUB_REPO_RE.test(value)) {
    throw makeDbError(
      'Invalid GitHub repository. Use "owner/repo", "host/owner/repo", or a GitHub URL.',
      400,
    )
  }
  return value
}

export const GITHUB_QUEUE_LIMIT_MIN = 10
export const GITHUB_QUEUE_LIMIT_MAX = 200

export function normalizeGitHubQueueLimit(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw makeDbError(
      `github_queue_limit must be an integer between ${GITHUB_QUEUE_LIMIT_MIN} and ${GITHUB_QUEUE_LIMIT_MAX}`,
      400,
    )
  }
  if (raw < GITHUB_QUEUE_LIMIT_MIN || raw > GITHUB_QUEUE_LIMIT_MAX) {
    throw makeDbError(
      `github_queue_limit must be an integer between ${GITHUB_QUEUE_LIMIT_MIN} and ${GITHUB_QUEUE_LIMIT_MAX}`,
      400,
    )
  }
  return raw
}

export const WORKTREE_SETUP_COMMAND_MAX_LENGTH = 1000

export function normalizeWorktreeSetupCommand(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') {
    throw makeDbError('worktree_setup_command must be a string', 400)
  }
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length > WORKTREE_SETUP_COMMAND_MAX_LENGTH) {
    throw makeDbError(
      `worktree_setup_command must be at most ${WORKTREE_SETUP_COMMAND_MAX_LENGTH} characters`,
      400,
    )
  }
  return trimmed
}

export const VALID_GATES = new Set<WorkflowStepGate>(['auto', 'approval'])

export const VALID_WORKFLOW_STATUSES = new Set<TaskWorkflowStatus>([
  'idle',
  'queued',
  'running',
  'paused',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
])

export const VALID_STEP_STATUSES = new Set<TaskWorkflowStepStatus>([
  'pending',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'skipped',
])

export const VALID_APPROVAL_KINDS = new Set<ApprovalKind>([
  'standard',
  'guardrail_budget',
  'workflow_proposal',
])

export const VALID_NOTIFICATION_KINDS = new Set<NotificationKind>([
  'pr_merged',
  'pr_closed',
  'pr_ci_failed',
  'pr_changes_requested',
  'pr_comment',
  'pr_review_requested',
  'approval_requested',
  'run_completed',
  'run_failed',
])

export function validateMaxLoops(raw: unknown): number {
  if (raw === undefined || raw === null) return 2
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 0) {
    throw makeDbError('max_loops must be a non-negative integer', 400)
  }
  return num
}

export function validateMaxCostUsd(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) {
    throw makeDbError('max_cost_usd must be a non-negative number or null', 400)
  }
  return num
}

export function extractOptionalStepFlags(
  obj: Record<string, unknown>,
  idx: number,
): {
  ephemeral?: boolean
  role_prompt?: string
  fresh_session?: boolean
} {
  if (obj.ephemeral !== undefined && obj.ephemeral !== null && typeof obj.ephemeral !== 'boolean') {
    throw makeDbError(`steps[${idx}].ephemeral must be a boolean`, 400)
  }
  if (
    obj.fresh_session !== undefined &&
    obj.fresh_session !== null &&
    typeof obj.fresh_session !== 'boolean'
  ) {
    throw makeDbError(`steps[${idx}].fresh_session must be a boolean`, 400)
  }
  if (
    obj.role_prompt !== undefined &&
    obj.role_prompt !== null &&
    typeof obj.role_prompt !== 'string'
  ) {
    throw makeDbError(`steps[${idx}].role_prompt must be a string`, 400)
  }
  const ephemeral = obj.ephemeral === true
  const fresh_session = obj.fresh_session === true
  const role_prompt =
    typeof obj.role_prompt === 'string' && obj.role_prompt.trim()
      ? obj.role_prompt.trim()
      : undefined
  return {
    ...(ephemeral ? { ephemeral: true } : {}),
    ...(role_prompt !== undefined ? { role_prompt } : {}),
    ...(fresh_session ? { fresh_session: true } : {}),
  }
}

export function parseOptionalStepFlags(obj: Record<string, unknown>): {
  ephemeral?: boolean
  role_prompt?: string
  fresh_session?: boolean
} {
  const ephemeral = obj.ephemeral === true
  const fresh_session = obj.fresh_session === true
  const role_prompt =
    typeof obj.role_prompt === 'string' && obj.role_prompt.trim()
      ? obj.role_prompt.trim()
      : undefined
  return {
    ...(ephemeral ? { ephemeral: true } : {}),
    ...(role_prompt !== undefined ? { role_prompt } : {}),
    ...(fresh_session ? { fresh_session: true } : {}),
  }
}

export function normalizeWorkflowStepDefs(raw: unknown): WorkflowStepDef[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw makeDbError('steps must be a non-empty array', 400)
  }
  return raw.map((item, idx) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw makeDbError(`steps[${idx}] must be an object`, 400)
    }
    const obj = item as Record<string, unknown>
    if (typeof obj.agent !== 'string') {
      throw makeDbError(`steps[${idx}].agent is required`, 400)
    }
    const agent = obj.agent.replace(/^@+/, '').trim()
    if (!agent) {
      throw makeDbError(`steps[${idx}].agent cannot be empty`, 400)
    }
    const gate = obj.gate as WorkflowStepGate
    if (!VALID_GATES.has(gate)) {
      throw makeDbError(`steps[${idx}].gate must be one of: auto, approval`, 400)
    }
    const instruction =
      typeof obj.instruction === 'string' && obj.instruction.trim()
        ? obj.instruction.trim()
        : undefined
    const extras = extractOptionalStepFlags(obj, idx)
    return {
      agent,
      ...(instruction !== undefined ? { instruction } : {}),
      gate,
      ...extras,
    }
  })
}

export function normalizeTaskWorkflowSteps(raw: unknown): TaskWorkflowStepState[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw makeDbError('steps must be a non-empty array', 400)
  }
  return raw.map((item, idx) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw makeDbError(`steps[${idx}] must be an object`, 400)
    }
    const obj = item as Record<string, unknown>
    if (typeof obj.agent !== 'string') {
      throw makeDbError(`steps[${idx}].agent is required`, 400)
    }
    const agent = obj.agent.replace(/^@+/, '').trim()
    if (!agent) {
      throw makeDbError(`steps[${idx}].agent cannot be empty`, 400)
    }
    const gate = obj.gate as WorkflowStepGate
    if (!VALID_GATES.has(gate)) {
      throw makeDbError(`steps[${idx}].gate must be one of: auto, approval`, 400)
    }
    const rawStatus = obj.status
    const status: TaskWorkflowStepStatus =
      typeof rawStatus === 'string' && VALID_STEP_STATUSES.has(rawStatus as TaskWorkflowStepStatus)
        ? (rawStatus as TaskWorkflowStepStatus)
        : 'pending'
    const attempts =
      typeof obj.attempts === 'number' && Number.isInteger(obj.attempts) && obj.attempts >= 0
        ? obj.attempts
        : 0
    const instruction =
      typeof obj.instruction === 'string' && obj.instruction.trim()
        ? obj.instruction.trim()
        : undefined
    const extras = extractOptionalStepFlags(obj, idx)
    const run_id =
      obj.run_id === null || obj.run_id === undefined ? null : String(obj.run_id)
    const summary =
      obj.summary === null || obj.summary === undefined ? null : String(obj.summary)
    return {
      agent,
      ...(instruction !== undefined ? { instruction } : {}),
      gate,
      ...extras,
      status,
      run_id,
      summary,
      attempts,
    }
  })
}

export function parseWorkflowStepDefsJson(raw: unknown): WorkflowStepDef[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((obj) => {
        const agent = typeof obj.agent === 'string' ? obj.agent : ''
        const gate: WorkflowStepGate = VALID_GATES.has(obj.gate as WorkflowStepGate)
          ? (obj.gate as WorkflowStepGate)
          : 'auto'
        const instruction =
          typeof obj.instruction === 'string' && obj.instruction.trim()
            ? obj.instruction.trim()
            : undefined
        const extras = parseOptionalStepFlags(obj)
        return {
          agent,
          ...(instruction !== undefined ? { instruction } : {}),
          gate,
          ...extras,
        }
      })
  } catch {
    return []
  }
}

export function parseTaskWorkflowStepsJson(raw: unknown): TaskWorkflowStepState[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((obj) => {
        const agent = typeof obj.agent === 'string' ? obj.agent : ''
        const gate: WorkflowStepGate = VALID_GATES.has(obj.gate as WorkflowStepGate)
          ? (obj.gate as WorkflowStepGate)
          : 'auto'
        const status: TaskWorkflowStepStatus = VALID_STEP_STATUSES.has(
          obj.status as TaskWorkflowStepStatus,
        )
          ? (obj.status as TaskWorkflowStepStatus)
          : 'pending'
        const instruction =
          typeof obj.instruction === 'string' && obj.instruction.trim()
            ? obj.instruction.trim()
            : undefined
        const extras = parseOptionalStepFlags(obj)
        const run_id =
          obj.run_id === null || obj.run_id === undefined ? null : String(obj.run_id)
        const summary =
          obj.summary === null || obj.summary === undefined ? null : String(obj.summary)
        const attempts =
          typeof obj.attempts === 'number' && Number.isInteger(obj.attempts) && obj.attempts >= 0
            ? obj.attempts
            : 0
        return {
          agent,
          ...(instruction !== undefined ? { instruction } : {}),
          gate,
          ...extras,
          status,
          run_id,
          summary,
          attempts,
        }
      })
  } catch {
    return []
  }
}
