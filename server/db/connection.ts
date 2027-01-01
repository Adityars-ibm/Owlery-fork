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
  WorkflowCommandOnFail,
  WorkflowStepDef,
  WorkflowStepGate,
  WorkflowStepType,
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
  ci_auto_fix_enabled?: boolean
  ci_auto_fix_max_attempts?: number
  ci_log_command?: string | null
}

export interface UpdateProjectInput {
  name?: string
  description?: string
  github_issues_repo?: string | null
  github_queue_limit?: number | null
  worktree_setup_command?: string | null
  ci_auto_fix_enabled?: boolean
  ci_auto_fix_max_attempts?: number
  ci_log_command?: string | null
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

export const CI_AUTO_FIX_MAX_ATTEMPTS_MIN = 1
export const CI_AUTO_FIX_MAX_ATTEMPTS_MAX = 5
export const CI_AUTO_FIX_MAX_ATTEMPTS_DEFAULT = 2
export const CI_LOG_COMMAND_MAX_LENGTH = 1000

export function normalizeCiAutoFixEnabled(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false
  if (typeof raw !== 'boolean') {
    throw makeDbError('ci_auto_fix_enabled must be a boolean', 400)
  }
  return raw
}

export function normalizeCiAutoFixMaxAttempts(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return CI_AUTO_FIX_MAX_ATTEMPTS_DEFAULT
  if (typeof raw === 'boolean') {
    throw makeDbError(
      `ci_auto_fix_max_attempts must be an integer between ${CI_AUTO_FIX_MAX_ATTEMPTS_MIN} and ${CI_AUTO_FIX_MAX_ATTEMPTS_MAX}`,
      400,
    )
  }
  const num = Number(raw)
  if (
    !Number.isInteger(num) ||
    num < CI_AUTO_FIX_MAX_ATTEMPTS_MIN ||
    num > CI_AUTO_FIX_MAX_ATTEMPTS_MAX
  ) {
    throw makeDbError(
      `ci_auto_fix_max_attempts must be an integer between ${CI_AUTO_FIX_MAX_ATTEMPTS_MIN} and ${CI_AUTO_FIX_MAX_ATTEMPTS_MAX}`,
      400,
    )
  }
  return num
}

export function normalizeCiLogCommand(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') {
    throw makeDbError('ci_log_command must be a string', 400)
  }
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length > CI_LOG_COMMAND_MAX_LENGTH) {
    throw makeDbError(
      `ci_log_command must be at most ${CI_LOG_COMMAND_MAX_LENGTH} characters`,
      400,
    )
  }
  return trimmed
}

export const VALID_GATES = new Set<WorkflowStepGate>(['auto', 'approval'])
export const VALID_STEP_TYPES = new Set<WorkflowStepType>(['agent', 'command'])
export const VALID_COMMAND_ON_FAIL = new Set<WorkflowCommandOnFail>(['pause', 'send_back'])
export const COMMAND_MAX_LENGTH = 4000
export const COMMAND_TIMEOUT_MIN_SEC = 5
export const COMMAND_TIMEOUT_MAX_SEC = 3600
export const DEFAULT_COMMAND_AGENT_LABEL = 'verify'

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

function extractStepTypeAndCommandFields(
  obj: Record<string, unknown>,
  idx: number,
): {
  type?: WorkflowStepType
  command?: string
  timeout_sec?: number
  on_fail?: WorkflowCommandOnFail
  save_artifact?: boolean
} {
  let type: WorkflowStepType | undefined
  if (obj.type !== undefined && obj.type !== null && obj.type !== '') {
    if (typeof obj.type !== 'string' || !VALID_STEP_TYPES.has(obj.type as WorkflowStepType)) {
      throw makeDbError(`steps[${idx}].type must be one of: agent, command`, 400)
    }
    type = obj.type as WorkflowStepType
  }

  if (type === 'command') {
    if (typeof obj.command !== 'string') {
      throw makeDbError(`steps[${idx}].command is required for command steps`, 400)
    }
    const command = obj.command.trim()
    if (!command) {
      throw makeDbError(`steps[${idx}].command cannot be empty`, 400)
    }
    if (command.length > COMMAND_MAX_LENGTH) {
      throw makeDbError(
        `steps[${idx}].command must be at most ${COMMAND_MAX_LENGTH} characters`,
        400,
      )
    }

    let timeout_sec: number | undefined
    if (obj.timeout_sec !== undefined && obj.timeout_sec !== null && obj.timeout_sec !== '') {
      if (typeof obj.timeout_sec === 'boolean') {
        throw makeDbError(
          `steps[${idx}].timeout_sec must be an integer between ${COMMAND_TIMEOUT_MIN_SEC} and ${COMMAND_TIMEOUT_MAX_SEC}`,
          400,
        )
      }
      const num = Number(obj.timeout_sec)
      if (
        !Number.isInteger(num) ||
        num < COMMAND_TIMEOUT_MIN_SEC ||
        num > COMMAND_TIMEOUT_MAX_SEC
      ) {
        throw makeDbError(
          `steps[${idx}].timeout_sec must be an integer between ${COMMAND_TIMEOUT_MIN_SEC} and ${COMMAND_TIMEOUT_MAX_SEC}`,
          400,
        )
      }
      timeout_sec = num
    }

    let on_fail: WorkflowCommandOnFail | undefined
    if (obj.on_fail !== undefined && obj.on_fail !== null && obj.on_fail !== '') {
      if (
        typeof obj.on_fail !== 'string' ||
        !VALID_COMMAND_ON_FAIL.has(obj.on_fail as WorkflowCommandOnFail)
      ) {
        throw makeDbError(`steps[${idx}].on_fail must be one of: pause, send_back`, 400)
      }
      on_fail = obj.on_fail as WorkflowCommandOnFail
    }

    let save_artifact: boolean | undefined
    if (obj.save_artifact !== undefined && obj.save_artifact !== null) {
      if (typeof obj.save_artifact !== 'boolean') {
        throw makeDbError(`steps[${idx}].save_artifact must be a boolean`, 400)
      }
      save_artifact = obj.save_artifact
    }

    return {
      type,
      command,
      ...(timeout_sec !== undefined ? { timeout_sec } : {}),
      ...(on_fail !== undefined ? { on_fail } : {}),
      ...(save_artifact !== undefined ? { save_artifact } : {}),
    }
  }

  return type !== undefined ? { type } : {}
}

function parseStepTypeAndCommandFields(obj: Record<string, unknown>): {
  type?: WorkflowStepType
  command?: string
  timeout_sec?: number
  on_fail?: WorkflowCommandOnFail
  save_artifact?: boolean
} {
  const type: WorkflowStepType | undefined =
    typeof obj.type === 'string' && VALID_STEP_TYPES.has(obj.type as WorkflowStepType)
      ? (obj.type as WorkflowStepType)
      : undefined
  if (type !== 'command') {
    return type !== undefined ? { type } : {}
  }
  const command =
    typeof obj.command === 'string' && obj.command.trim() ? obj.command.trim() : undefined
  const timeout_sec =
    typeof obj.timeout_sec === 'number' &&
    Number.isInteger(obj.timeout_sec) &&
    obj.timeout_sec >= COMMAND_TIMEOUT_MIN_SEC &&
    obj.timeout_sec <= COMMAND_TIMEOUT_MAX_SEC
      ? obj.timeout_sec
      : undefined
  const on_fail: WorkflowCommandOnFail | undefined =
    typeof obj.on_fail === 'string' &&
    VALID_COMMAND_ON_FAIL.has(obj.on_fail as WorkflowCommandOnFail)
      ? (obj.on_fail as WorkflowCommandOnFail)
      : undefined
  const save_artifact = typeof obj.save_artifact === 'boolean' ? obj.save_artifact : undefined
  return {
    type,
    ...(command !== undefined ? { command } : {}),
    ...(timeout_sec !== undefined ? { timeout_sec } : {}),
    ...(on_fail !== undefined ? { on_fail } : {}),
    ...(save_artifact !== undefined ? { save_artifact } : {}),
  }
}

function parseCommandResultFields(obj: Record<string, unknown>): {
  exit_code?: number | null
  duration_ms?: number | null
  artifact_id?: string | null
} {
  const result: {
    exit_code?: number | null
    duration_ms?: number | null
    artifact_id?: string | null
  } = {}
  if (obj.exit_code !== undefined) {
    result.exit_code =
      obj.exit_code === null
        ? null
        : typeof obj.exit_code === 'number' && Number.isFinite(obj.exit_code)
          ? Math.trunc(obj.exit_code)
          : null
  }
  if (obj.duration_ms !== undefined) {
    result.duration_ms =
      obj.duration_ms === null
        ? null
        : typeof obj.duration_ms === 'number' && Number.isFinite(obj.duration_ms) && obj.duration_ms >= 0
          ? obj.duration_ms
          : null
  }
  if (obj.artifact_id !== undefined) {
    result.artifact_id =
      obj.artifact_id === null
        ? null
        : typeof obj.artifact_id === 'string' && obj.artifact_id.trim()
          ? obj.artifact_id.trim()
          : null
  }
  return result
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
    const cmdFields = extractStepTypeAndCommandFields(obj, idx)
    let agent: string
    if (cmdFields.type === 'command') {
      if (obj.agent !== undefined && obj.agent !== null && typeof obj.agent !== 'string') {
        throw makeDbError(`steps[${idx}].agent must be a string`, 400)
      }
      const cleaned = typeof obj.agent === 'string' ? obj.agent.replace(/^@+/, '').trim() : ''
      agent = cleaned || DEFAULT_COMMAND_AGENT_LABEL
    } else {
      if (typeof obj.agent !== 'string') {
        throw makeDbError(`steps[${idx}].agent is required`, 400)
      }
      agent = obj.agent.replace(/^@+/, '').trim()
      if (!agent) {
        throw makeDbError(`steps[${idx}].agent cannot be empty`, 400)
      }
    }
    const gate = obj.gate as WorkflowStepGate
    if (!VALID_GATES.has(gate)) {
      throw makeDbError(`steps[${idx}].gate must be one of: auto, approval`, 400)
    }
    const instruction =
      typeof obj.instruction === 'string' && obj.instruction.trim()
        ? obj.instruction.trim()
        : undefined
    const extras = cmdFields.type === 'command' ? {} : extractOptionalStepFlags(obj, idx)
    return {
      ...cmdFields,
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
    const cmdFields = extractStepTypeAndCommandFields(obj, idx)
    let agent: string
    if (cmdFields.type === 'command') {
      if (obj.agent !== undefined && obj.agent !== null && typeof obj.agent !== 'string') {
        throw makeDbError(`steps[${idx}].agent must be a string`, 400)
      }
      const cleaned = typeof obj.agent === 'string' ? obj.agent.replace(/^@+/, '').trim() : ''
      agent = cleaned || DEFAULT_COMMAND_AGENT_LABEL
    } else {
      if (typeof obj.agent !== 'string') {
        throw makeDbError(`steps[${idx}].agent is required`, 400)
      }
      agent = obj.agent.replace(/^@+/, '').trim()
      if (!agent) {
        throw makeDbError(`steps[${idx}].agent cannot be empty`, 400)
      }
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
    const extras = cmdFields.type === 'command' ? {} : extractOptionalStepFlags(obj, idx)
    const run_id =
      obj.run_id === null || obj.run_id === undefined ? null : String(obj.run_id)
    const summary =
      obj.summary === null || obj.summary === undefined ? null : String(obj.summary)
    const cmdResult = parseCommandResultFields(obj)
    return {
      ...cmdFields,
      agent,
      ...(instruction !== undefined ? { instruction } : {}),
      gate,
      ...extras,
      status,
      run_id,
      summary,
      attempts,
      ...cmdResult,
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
        const cmdFields = parseStepTypeAndCommandFields(obj)
        const rawAgent = typeof obj.agent === 'string' ? obj.agent : ''
        const agent =
          cmdFields.type === 'command'
            ? rawAgent.replace(/^@+/, '').trim() || DEFAULT_COMMAND_AGENT_LABEL
            : rawAgent
        const gate: WorkflowStepGate = VALID_GATES.has(obj.gate as WorkflowStepGate)
          ? (obj.gate as WorkflowStepGate)
          : 'auto'
        const instruction =
          typeof obj.instruction === 'string' && obj.instruction.trim()
            ? obj.instruction.trim()
            : undefined
        const extras = cmdFields.type === 'command' ? {} : parseOptionalStepFlags(obj)
        return {
          ...cmdFields,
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
        const cmdFields = parseStepTypeAndCommandFields(obj)
        const rawAgent = typeof obj.agent === 'string' ? obj.agent : ''
        const agent =
          cmdFields.type === 'command'
            ? rawAgent.replace(/^@+/, '').trim() || DEFAULT_COMMAND_AGENT_LABEL
            : rawAgent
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
        const extras = cmdFields.type === 'command' ? {} : parseOptionalStepFlags(obj)
        const run_id =
          obj.run_id === null || obj.run_id === undefined ? null : String(obj.run_id)
        const summary =
          obj.summary === null || obj.summary === undefined ? null : String(obj.summary)
        const attempts =
          typeof obj.attempts === 'number' && Number.isInteger(obj.attempts) && obj.attempts >= 0
            ? obj.attempts
            : 0
        const cmdResult = parseCommandResultFields(obj)
        return {
          ...cmdFields,
          agent,
          ...(instruction !== undefined ? { instruction } : {}),
          gate,
          ...extras,
          status,
          run_id,
          summary,
          attempts,
          ...cmdResult,
        }
      })
  } catch {
    return []
  }
}

export interface CreateTaskProcessInput {
  id?: string
  project_id: string
  task_id: string
  config_id?: string | null
  name: string
  kind?: import('../../shared/types/processes.ts').RunConfigKind
  command: string
  cwd: string
  started_by?: string
  status?: import('../../shared/types/processes.ts').TaskProcessStatus
  pid?: number | null
  exit_code?: number | null
  signal?: string | null
  ports?: Record<string, number>
  urls?: string[]
  log_path: string
  log_truncated?: boolean
  started_at?: string
  ended_at?: string | null
}

export interface UpdateTaskProcessInput {
  status?: import('../../shared/types/processes.ts').TaskProcessStatus
  pid?: number | null
  exit_code?: number | null
  signal?: string | null
  ports?: Record<string, number>
  urls?: string[]
  log_path?: string
  log_truncated?: boolean
  ended_at?: string | null
}

export const RUN_CONFIG_NAME_MAX_LENGTH = 80
export const RUN_CONFIG_COMMAND_MAX_LENGTH = 2000
export const RUN_CONFIG_PORT_NAMES_MAX = 8
const PORT_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i

export const VALID_RUN_CONFIG_KINDS = new Set<
  import('../../shared/types/processes.ts').RunConfigKind
>(['service', 'script'])

export const VALID_TASK_PROCESS_STATUSES = new Set<
  import('../../shared/types/processes.ts').TaskProcessStatus
>(['starting', 'running', 'exited', 'failed', 'stopped'])

export function normalizeRunConfigName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw makeDbError('Run config name must be a string', 400)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw makeDbError('Run config name is required', 400)
  }
  if (trimmed.length > RUN_CONFIG_NAME_MAX_LENGTH) {
    throw makeDbError(
      `Run config name must be at most ${RUN_CONFIG_NAME_MAX_LENGTH} characters`,
      400,
    )
  }
  return trimmed
}

export function normalizeRunConfigKind(
  raw: unknown,
  fallback: import('../../shared/types/processes.ts').RunConfigKind = 'service',
): import('../../shared/types/processes.ts').RunConfigKind {
  if (raw === undefined || raw === null) return fallback
  if (
    typeof raw !== 'string' ||
    !VALID_RUN_CONFIG_KINDS.has(raw as import('../../shared/types/processes.ts').RunConfigKind)
  ) {
    throw makeDbError('kind must be one of: service, script', 400)
  }
  return raw as import('../../shared/types/processes.ts').RunConfigKind
}

export function normalizeRunConfigCommand(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw makeDbError('Command must be a string', 400)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw makeDbError('Command is required', 400)
  }
  if (trimmed.length > RUN_CONFIG_COMMAND_MAX_LENGTH) {
    throw makeDbError(
      `Command must be at most ${RUN_CONFIG_COMMAND_MAX_LENGTH} characters`,
      400,
    )
  }
  return trimmed
}

export function normalizeRunConfigCwdRel(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') {
    throw makeDbError('cwd_rel must be a string', 400)
  }
  if (raw.includes('\0')) {
    throw makeDbError('cwd_rel must not contain null bytes', 400)
  }
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw makeDbError('cwd_rel must be a relative path', 400)
  }
  const parts = trimmed.split(/[/\\]+/)
  const normalized: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      throw makeDbError('cwd_rel must not contain ".." path segments', 400)
    }
    normalized.push(part)
  }
  return normalized.join('/')
}

export function normalizeRunConfigEnv(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeDbError('env must be a plain object mapping string keys to string values', 400)
  }
  const proto = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) {
    throw makeDbError('env must be a plain object mapping string keys to string values', 400)
  }
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !key.trim() || key.includes('\0') || key.includes('=')) {
      throw makeDbError(`Invalid env key "${key}"`, 400)
    }
    if (typeof value !== 'string') {
      throw makeDbError(`env["${key}"] must be a string`, 400)
    }
    if (value.includes('\0')) {
      throw makeDbError(`env["${key}"] must not contain null bytes`, 400)
    }
    result[key] = value
  }
  return result
}

export function normalizeRunConfigPortNames(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw makeDbError('port_names must be an array of env identifier names', 400)
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw makeDbError('port_names entries must be strings', 400)
    }
    const trimmed = item.trim()
    if (!PORT_NAME_RE.test(trimmed)) {
      throw makeDbError(
        `Invalid port name "${item}". Must match /^[A-Z_][A-Z0-9_]*$/i`,
        400,
      )
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  if (result.length > RUN_CONFIG_PORT_NAMES_MAX) {
    throw makeDbError(
      `port_names may contain at most ${RUN_CONFIG_PORT_NAMES_MAX} entries`,
      400,
    )
  }
  return result
}

export function normalizeOptionalNullableString(raw: unknown, field: string): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') {
    throw makeDbError(`${field} must be a string or null`, 400)
  }
  if (raw.includes('\0')) {
    throw makeDbError(`${field} must not contain null bytes`, 400)
  }
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

export function normalizeRunConfigReadyPattern(raw: unknown): string | null {
  const pattern = normalizeOptionalNullableString(raw, 'ready_pattern')
  if (pattern === null) return null
  try {
    new RegExp(pattern)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw makeDbError(`Invalid ready_pattern regex: ${detail}`, 400)
  }
  return pattern
}

export function normalizeTaskProcessStatus(
  raw: unknown,
  fallback: import('../../shared/types/processes.ts').TaskProcessStatus = 'starting',
): import('../../shared/types/processes.ts').TaskProcessStatus {
  if (raw === undefined || raw === null) return fallback
  if (
    typeof raw !== 'string' ||
    !VALID_TASK_PROCESS_STATUSES.has(
      raw as import('../../shared/types/processes.ts').TaskProcessStatus,
    )
  ) {
    throw makeDbError(
      'status must be one of: starting, running, exited, failed, stopped',
      400,
    )
  }
  return raw as import('../../shared/types/processes.ts').TaskProcessStatus
}

export function normalizeTaskProcessPorts(raw: unknown): Record<string, number> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeDbError('ports must be an object mapping port names to integers', 400)
  }
  const result: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.trim() || typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw makeDbError(`ports["${key}"] must be a non-negative integer`, 400)
    }
    result[key] = value
  }
  return result
}

export function parseJsonStringRecord(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const result: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') {
        result[k] = v
      }
    }
    return result
  } catch {
    return {}
  }
}

export function parseJsonNumberRecord(raw: unknown): Record<string, number> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const result: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        result[k] = v
      }
    }
    return result
  } catch {
    return {}
  }
}

