import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue, StatementSync } from 'node:sqlite'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export type AgentStatus = 'idle' | 'running' | 'paused'
export type MessageAuthorType = 'user' | 'agent' | 'system'
export type MessageChannel = 'user' | 'agents'
export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export type TaskStatus = 'open' | 'done'
export type ApprovalStatus = 'pending' | 'approved' | 'rejected'
export type WorkflowStepGate = 'auto' | 'approval' | 'orchestrator'
export type TaskWorkflowStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'paused'
  | 'waiting_approval'
  | 'waiting_orchestrator'
  | 'completed'
  | 'failed'
  | 'cancelled'
export type TaskWorkflowStepStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'waiting_orchestrator'
  | 'completed'
  | 'failed'
  | 'skipped'
export type RunActorType = 'agent' | 'orchestrator'
export type TaskMemorySourceType = 'orchestrator' | 'worker' | 'user'
export type ApprovalKind = 'standard' | 'guardrail_budget' | 'guardrail_wakes'
export type OrchestratorNoticeKind =
  | 'user_message'
  | 'worker_finished'
  | 'workflow_gate'
  | 'workflow_completed'
  | 'approval_decided'

export type NotificationKind =
  | 'pr_merged'
  | 'pr_closed'
  | 'pr_ci_failed'
  | 'pr_changes_requested'
  | 'pr_comment'
  | 'approval_requested'
  | 'run_completed'
  | 'run_failed'

export interface Notification {
  id: string
  project_id: string
  task_id: string | null
  kind: NotificationKind
  title: string
  body: string
  metadata_json: string | null
  dedupe_key: string | null
  read_at: string | null
  dismissed_at: string | null
  created_at: string
}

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

export interface WorkflowStepDef {
  agent: string
  instruction?: string
  gate: WorkflowStepGate
}

export interface Workflow {
  id: string
  project_id: string
  name: string
  description: string
  final_orchestrator_review: boolean
  max_loops: number
  max_cost_usd: number | null
  steps: WorkflowStepDef[]
  created_at: string
  updated_at: string
}

export interface CreateWorkflowInput {
  project_id: string
  name: string
  description?: string
  final_orchestrator_review?: boolean
  max_loops?: number
  max_cost_usd?: number | null
  steps: WorkflowStepDef[]
}

export interface UpdateWorkflowInput {
  name?: string
  description?: string
  final_orchestrator_review?: boolean
  max_loops?: number
  max_cost_usd?: number | null
  steps?: WorkflowStepDef[]
}

export interface TaskWorkflowStepState {
  agent: string
  instruction?: string
  gate: WorkflowStepGate
  status: TaskWorkflowStepStatus
  run_id?: string | null
  summary?: string | null
  attempts: number
}

export interface TaskWorkflow {
  id: string
  project_id: string
  task_id: string
  workflow_id: string | null
  name: string
  final_orchestrator_review: boolean
  status: TaskWorkflowStatus
  current_step_index: number
  loop_count: number
  max_loops: number
  max_cost_usd: number | null
  steps: TaskWorkflowStepState[]
  last_error: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
}

export interface CreateTaskWorkflowInput {
  project_id: string
  task_id: string
  workflow_id?: string | null
  name: string
  final_orchestrator_review?: boolean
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
  final_orchestrator_review?: boolean
  status?: TaskWorkflowStatus
  current_step_index?: number
  loop_count?: number
  max_loops?: number
  max_cost_usd?: number | null
  steps?: TaskWorkflowStepState[]
  last_error?: string | null
  completed_at?: string | null
}

export interface Project {
  id: string
  name: string
  path: string
  description: string
  github_issues_repo: string | null
  github_queue_limit: number | null
  worktree_setup_command: string | null
  created_at: string
}

export interface Agent {
  id: string
  project_id: string
  name: string
  role_prompt: string
  subscriptions: string[]
  status: AgentStatus
  max_turns: number | null
  max_cost_usd: number | null
  allow_mcp: boolean
  bob_session_id: string | null
  bob_cumulative_cost_usd: number
  created_at: string
}

export interface Memory {
  id: string
  project_id: string
  agent_id: string | null
  key: string
  content: string
  updated_at: string
}

export interface Message {
  id: string
  project_id: string
  task_id: string | null
  run_id: string | null
  thread_id: string | null
  author_type: MessageAuthorType
  author_name: string
  body: string
  channel: MessageChannel
  event_type: string | null
  mentions: string[]
  hop_count: number
  created_at: string
}

export interface Run {
  id: string
  project_id: string
  task_id: string | null
  agent_id: string | null
  actor_type: RunActorType
  actor_name: string
  trigger_message_id: string | null
  status: RunStatus
  prompt: string
  output: string
  error: string | null
  cost_usd: number
  max_turns_override: number | null
  max_cost_override_usd: number | null
  notice_ids_json: string | null
  started_at: string
  finished_at: string | null
}

export interface Task {
  id: string
  project_id: string
  title: string
  description: string
  scope: string
  status: TaskStatus
  branch_name: string | null
  worktree_path: string | null
  pr_url: string | null
  pr_comments_seen_at: string | null
  pr_watcher_state_json: string | null
  source_url: string | null
  orchestrator_session_id: string | null
  orchestrator_cumulative_cost_usd: number
  max_cost_usd: number | null
  max_consecutive_wakes: number
  consecutive_wakes: number
  created_at: string
  closed_at: string | null
}

export interface TaskSession {
  task_id: string
  agent_id: string
  bob_session_id: string
  cumulative_cost_usd: number
  last_pr_head_sha: string | null
  updated_at: string
}

export interface TaskMemory {
  id: string
  project_id: string
  task_id: string
  key: string
  content: string
  source_type: TaskMemorySourceType
  source_name: string
  updated_at: string
}

export interface TaskArtifact {
  id: string
  task_id: string
  project_id: string
  artifact_id: string | null
  title: string
  description: string
  media_type: string
  content: string
  is_base64: boolean
  size_bytes: number
  agent_name: string | null
  run_id: string | null
  created_at: string
  updated_at: string
}

export type TaskArtifactSummary = Omit<TaskArtifact, 'content'>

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

export interface OrchestratorNotice {
  id: string
  project_id: string
  task_id: string
  kind: OrchestratorNoticeKind
  payload: Record<string, unknown>
  created_at: string
  consumed_at: string | null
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
  orchestrator_session_id?: string | null
  orchestrator_cumulative_cost_usd?: number
  max_cost_usd?: number | null
  max_consecutive_wakes?: number
  consecutive_wakes?: number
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
  orchestrator_session_id?: string | null
  orchestrator_cumulative_cost_usd?: number
  max_cost_usd?: number | null
  max_consecutive_wakes?: number
  consecutive_wakes?: number
  closed_at?: string | null
}

export interface Approval {
  id: string
  project_id: string
  task_id: string | null
  agent_id: string | null
  agent_name: string
  kind: ApprovalKind
  title: string
  brief: string
  next_agent: string | null
  next_prompt: string | null
  next_event: string | null
  workflow_step_index: number | null
  payload_json: string | null
  status: ApprovalStatus
  decision_note: string | null
  created_at: string
  decided_at: string | null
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

export interface ResetProjectOptions {
  includeAgentsAndWorkflows?: boolean
}

export interface ResetProjectDeletedCounts {
  tasks: number
  task_workflows: number
  task_sessions: number
  task_memories: number
  orchestrator_notices: number
  messages: number
  runs: number
  approvals: number
  memories: number
  agents: number
  workflows: number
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
  channel?: MessageChannel
  event_type?: string | null
  mentions?: string[]
  hop_count?: number
}

export interface CreateRunInput {
  project_id: string
  task_id?: string | null
  agent_id?: string | null
  actor_type?: RunActorType
  actor_name?: string
  trigger_message_id?: string | null
  status?: RunStatus
  prompt: string
  output?: string
  error?: string | null
  cost_usd?: number
  max_turns_override?: number | null
  max_cost_override_usd?: number | null
  notice_ids_json?: string | null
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
  notice_ids_json?: string | null
  started_at?: string
  finished_at?: string | null
}

export interface DbError extends Error {
  statusCode?: number
}

function makeDbError(message: string, statusCode: number): DbError {
  const err = new Error(message) as DbError
  err.statusCode = statusCode
  return err
}

function parseJsonStringArray(raw: unknown): string[] {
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

function normalizeStringList(values: unknown): string[] {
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

function validateAgentName(rawName: string): string {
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

function normalizeGitHubQueueLimit(raw: number | null | undefined): number | null {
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

function toProject(row: Record<string, unknown>): Project {
  const rawIssuesRepo =
    typeof row.github_issues_repo === 'string' && row.github_issues_repo.trim()
      ? row.github_issues_repo.trim()
      : null
  const rawQueueLimit =
    row.github_queue_limit === null || row.github_queue_limit === undefined
      ? null
      : Number(row.github_queue_limit)
  const github_queue_limit =
    rawQueueLimit !== null && Number.isInteger(rawQueueLimit)
      ? Math.min(GITHUB_QUEUE_LIMIT_MAX, Math.max(GITHUB_QUEUE_LIMIT_MIN, rawQueueLimit))
      : null
  const worktree_setup_command =
    typeof row.worktree_setup_command === 'string' && row.worktree_setup_command.trim()
      ? row.worktree_setup_command.trim()
      : null
  return {
    id: String(row.id),
    name: String(row.name),
    path: String(row.path),
    description: String(row.description ?? ''),
    github_issues_repo: rawIssuesRepo,
    github_queue_limit,
    worktree_setup_command,
    created_at: String(row.created_at),
  }
}

function toAgent(row: Record<string, unknown>): Agent {
  const rawStatus = String(row.status)
  const status: AgentStatus =
    rawStatus === 'running' || rawStatus === 'paused' ? rawStatus : 'idle'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    name: String(row.name),
    role_prompt: String(row.role_prompt),
    subscriptions: parseJsonStringArray(row.subscriptions),
    status,
    max_turns: row.max_turns === null || row.max_turns === undefined ? null : Number(row.max_turns),
    max_cost_usd:
      row.max_cost_usd === null || row.max_cost_usd === undefined ? null : Number(row.max_cost_usd),
    allow_mcp: Boolean(row.allow_mcp),
    bob_session_id:
      row.bob_session_id === null || row.bob_session_id === undefined
        ? null
        : String(row.bob_session_id),
    bob_cumulative_cost_usd: Number(row.bob_cumulative_cost_usd ?? 0),
    created_at: String(row.created_at),
  }
}

function toMemory(row: Record<string, unknown>): Memory {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    agent_id: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
    key: String(row.key),
    content: String(row.content),
    updated_at: String(row.updated_at),
  }
}

function toMessage(row: Record<string, unknown>): Message {
  const rawAuthorType = String(row.author_type)
  const author_type: MessageAuthorType =
    rawAuthorType === 'agent' || rawAuthorType === 'system' ? rawAuthorType : 'user'
  const channel: MessageChannel = row.channel === 'agents' ? 'agents' : 'user'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    run_id: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
    thread_id: row.thread_id === null || row.thread_id === undefined ? null : String(row.thread_id),
    author_type,
    author_name: String(row.author_name),
    body: String(row.body),
    channel,
    event_type:
      row.event_type === null || row.event_type === undefined ? null : String(row.event_type),
    mentions: parseJsonStringArray(row.mentions),
    hop_count: Number(row.hop_count ?? 0),
    created_at: String(row.created_at),
  }
}

function toRun(row: Record<string, unknown>): Run {
  const rawStatus = String(row.status)
  const status: RunStatus =
    rawStatus === 'running' ||
    rawStatus === 'completed' ||
    rawStatus === 'failed' ||
    rawStatus === 'cancelled'
      ? rawStatus
      : 'queued'
  const rawActorType = String(row.actor_type ?? 'agent')
  const actor_type: RunActorType = rawActorType === 'orchestrator' ? 'orchestrator' : 'agent'
  const agent_id =
    row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id)
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    agent_id,
    actor_type,
    actor_name:
      typeof row.actor_name === 'string' && row.actor_name
        ? row.actor_name
        : actor_type === 'orchestrator'
          ? 'orchestrator'
          : '',
    trigger_message_id:
      row.trigger_message_id === null || row.trigger_message_id === undefined
        ? null
        : String(row.trigger_message_id),
    status,
    prompt: String(row.prompt),
    output: String(row.output ?? ''),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    cost_usd: Number(row.cost_usd ?? 0),
    max_turns_override:
      row.max_turns_override === null || row.max_turns_override === undefined
        ? null
        : Number(row.max_turns_override),
    max_cost_override_usd:
      row.max_cost_override_usd === null || row.max_cost_override_usd === undefined
        ? null
        : Number(row.max_cost_override_usd),
    notice_ids_json:
      row.notice_ids_json === null || row.notice_ids_json === undefined
        ? null
        : String(row.notice_ids_json),
    started_at: String(row.started_at),
    finished_at:
      row.finished_at === null || row.finished_at === undefined ? null : String(row.finished_at),
  }
}

const VALID_GATES = new Set<WorkflowStepGate>(['auto', 'approval', 'orchestrator'])
const VALID_WORKFLOW_STATUSES = new Set<TaskWorkflowStatus>([
  'idle',
  'queued',
  'running',
  'paused',
  'waiting_approval',
  'waiting_orchestrator',
  'completed',
  'failed',
  'cancelled',
])
const VALID_STEP_STATUSES = new Set<TaskWorkflowStepStatus>([
  'pending',
  'running',
  'waiting_approval',
  'waiting_orchestrator',
  'completed',
  'failed',
  'skipped',
])

const VALID_TASK_MEMORY_SOURCES = new Set<TaskMemorySourceType>([
  'orchestrator',
  'worker',
  'user',
])
const VALID_APPROVAL_KINDS = new Set<ApprovalKind>([
  'standard',
  'guardrail_budget',
  'guardrail_wakes',
])
export const VALID_NOTIFICATION_KINDS = new Set<NotificationKind>([
  'pr_merged',
  'pr_closed',
  'pr_ci_failed',
  'pr_changes_requested',
  'pr_comment',
  'approval_requested',
  'run_completed',
  'run_failed',
])

function toTaskArtifactSummary(row: Record<string, unknown>): TaskArtifactSummary {
  return {
    id: String(row.id),
    task_id: String(row.task_id),
    project_id: String(row.project_id),
    artifact_id:
      row.artifact_id === null || row.artifact_id === undefined
        ? null
        : String(row.artifact_id),
    title: String(row.title),
    description: String(row.description ?? ''),
    media_type: String(row.media_type ?? 'text/html'),
    is_base64: Boolean(row.is_base64),
    size_bytes: Number(row.size_bytes ?? 0),
    agent_name:
      row.agent_name === null || row.agent_name === undefined
        ? null
        : String(row.agent_name),
    run_id:
      row.run_id === null || row.run_id === undefined
        ? null
        : String(row.run_id),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  }
}

function toTaskArtifact(row: Record<string, unknown>): TaskArtifact {
  return {
    ...toTaskArtifactSummary(row),
    content: String(row.content ?? ''),
  }
}

function toNotification(row: Record<string, unknown>): Notification {
  const rawKind = String(row.kind) as NotificationKind
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    kind: VALID_NOTIFICATION_KINDS.has(rawKind) ? rawKind : 'approval_requested',
    title: String(row.title),
    body: String(row.body),
    metadata_json:
      row.metadata_json === null || row.metadata_json === undefined
        ? null
        : String(row.metadata_json),
    dedupe_key:
      row.dedupe_key === null || row.dedupe_key === undefined ? null : String(row.dedupe_key),
    read_at: row.read_at === null || row.read_at === undefined ? null : String(row.read_at),
    dismissed_at:
      row.dismissed_at === null || row.dismissed_at === undefined
        ? null
        : String(row.dismissed_at),
    created_at: String(row.created_at),
  }
}
const TASK_MEMORY_KEY_RE = /^[a-zA-Z0-9:._-]{1,128}$/

function validateTaskMemoryKey(rawKey: string): string {
  const trimmed = rawKey.trim()
  if (!trimmed) {
    throw makeDbError('Task memory key is required', 400)
  }
  if (!TASK_MEMORY_KEY_RE.test(trimmed)) {
    throw makeDbError(
      'Task memory key must match ^[a-zA-Z0-9:._-]{1,128}$ (no slashes or spaces)',
      400,
    )
  }
  return trimmed
}

function validateMaxConsecutiveWakes(raw: unknown): number {
  if (raw === undefined || raw === null) return 12
  const num = Number(raw)
  if (!Number.isInteger(num) || num <= 0) {
    throw makeDbError('max_consecutive_wakes must be a positive integer', 400)
  }
  return num
}

function validateMaxLoops(raw: unknown): number {
  if (raw === undefined || raw === null) return 2
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 0) {
    throw makeDbError('max_loops must be a non-negative integer', 400)
  }
  return num
}

function validateMaxCostUsd(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) {
    throw makeDbError('max_cost_usd must be a non-negative number or null', 400)
  }
  return num
}

function normalizeWorkflowStepDefs(raw: unknown): WorkflowStepDef[] {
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
      throw makeDbError(`steps[${idx}].gate must be one of: auto, approval, orchestrator`, 400)
    }
    const instruction =
      typeof obj.instruction === 'string' && obj.instruction.trim()
        ? obj.instruction.trim()
        : undefined
    return instruction !== undefined ? { agent, instruction, gate } : { agent, gate }
  })
}

function normalizeTaskWorkflowSteps(raw: unknown): TaskWorkflowStepState[] {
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
      throw makeDbError(`steps[${idx}].gate must be one of: auto, approval, orchestrator`, 400)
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
    const run_id =
      obj.run_id === null || obj.run_id === undefined ? null : String(obj.run_id)
    const summary =
      obj.summary === null || obj.summary === undefined ? null : String(obj.summary)
    return {
      agent,
      ...(instruction !== undefined ? { instruction } : {}),
      gate,
      status,
      run_id,
      summary,
      attempts,
    }
  })
}

function parseWorkflowStepDefsJson(raw: unknown): WorkflowStepDef[] {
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
        return instruction !== undefined ? { agent, instruction, gate } : { agent, gate }
      })
  } catch {
    return []
  }
}

function parseTaskWorkflowStepsJson(raw: unknown): TaskWorkflowStepState[] {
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

function toWorkflow(row: Record<string, unknown>): Workflow {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    name: String(row.name),
    description: String(row.description ?? ''),
    final_orchestrator_review: Boolean(row.final_orchestrator_review),
    max_loops: Number(row.max_loops ?? 2),
    max_cost_usd:
      row.max_cost_usd === null || row.max_cost_usd === undefined ? null : Number(row.max_cost_usd),
    steps: parseWorkflowStepDefsJson(row.steps),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  }
}

function toTaskWorkflow(row: Record<string, unknown>): TaskWorkflow {
  const rawStatus = String(row.status)
  const status: TaskWorkflowStatus = VALID_WORKFLOW_STATUSES.has(rawStatus as TaskWorkflowStatus)
    ? (rawStatus as TaskWorkflowStatus)
    : 'idle'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: String(row.task_id),
    workflow_id:
      row.workflow_id === null || row.workflow_id === undefined ? null : String(row.workflow_id),
    name: String(row.name),
    final_orchestrator_review: Boolean(row.final_orchestrator_review),
    status,
    current_step_index: Number(row.current_step_index ?? 0),
    loop_count: Number(row.loop_count ?? 0),
    max_loops: Number(row.max_loops ?? 2),
    max_cost_usd:
      row.max_cost_usd === null || row.max_cost_usd === undefined ? null : Number(row.max_cost_usd),
    steps: parseTaskWorkflowStepsJson(row.steps),
    last_error:
      row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    completed_at:
      row.completed_at === null || row.completed_at === undefined ? null : String(row.completed_at),
  }
}

function toTask(row: Record<string, unknown>): Task {
  const status: TaskStatus = row.status === 'done' ? 'done' : 'open'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    title: String(row.title),
    description: String(row.description ?? ''),
    scope: String(row.scope ?? ''),
    status,
    branch_name:
      row.branch_name === null || row.branch_name === undefined ? null : String(row.branch_name),
    worktree_path:
      row.worktree_path === null || row.worktree_path === undefined
        ? null
        : String(row.worktree_path),
    pr_url: row.pr_url === null || row.pr_url === undefined ? null : String(row.pr_url),
    pr_comments_seen_at:
      row.pr_comments_seen_at === null || row.pr_comments_seen_at === undefined
        ? null
        : String(row.pr_comments_seen_at),
    pr_watcher_state_json:
      row.pr_watcher_state_json === null || row.pr_watcher_state_json === undefined
        ? null
        : String(row.pr_watcher_state_json),
    source_url:
      row.source_url === null || row.source_url === undefined ? null : String(row.source_url),
    orchestrator_session_id:
      row.orchestrator_session_id === null || row.orchestrator_session_id === undefined
        ? null
        : String(row.orchestrator_session_id),
    orchestrator_cumulative_cost_usd: Number(row.orchestrator_cumulative_cost_usd ?? 0),
    max_cost_usd:
      row.max_cost_usd === null || row.max_cost_usd === undefined
        ? null
        : Number(row.max_cost_usd),
    max_consecutive_wakes:
      row.max_consecutive_wakes === null || row.max_consecutive_wakes === undefined
        ? 12
        : Number(row.max_consecutive_wakes),
    consecutive_wakes:
      row.consecutive_wakes === null || row.consecutive_wakes === undefined
        ? 0
        : Number(row.consecutive_wakes),
    created_at: String(row.created_at),
    closed_at: row.closed_at === null || row.closed_at === undefined ? null : String(row.closed_at),
  }
}

function toTaskSession(row: Record<string, unknown>): TaskSession {
  return {
    task_id: String(row.task_id),
    agent_id: String(row.agent_id),
    bob_session_id: String(row.bob_session_id),
    cumulative_cost_usd: Number(row.cumulative_cost_usd ?? 0),
    last_pr_head_sha:
      typeof row.last_pr_head_sha === 'string' && row.last_pr_head_sha.trim()
        ? row.last_pr_head_sha.trim()
        : null,
    updated_at: String(row.updated_at),
  }
}

function toTaskMemory(row: Record<string, unknown>): TaskMemory {
  const rawSource = String(row.source_type ?? 'user')
  const source_type: TaskMemorySourceType = VALID_TASK_MEMORY_SOURCES.has(
    rawSource as TaskMemorySourceType,
  )
    ? (rawSource as TaskMemorySourceType)
    : 'user'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: String(row.task_id),
    key: String(row.key),
    content: String(row.content),
    source_type,
    source_name: String(row.source_name ?? ''),
    updated_at: String(row.updated_at),
  }
}

function toOrchestratorNotice(row: Record<string, unknown>): OrchestratorNotice {
  let payload: Record<string, unknown> = {}
  if (typeof row.payload === 'string' && row.payload.trim()) {
    try {
      const parsed: unknown = JSON.parse(row.payload)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>
      }
    } catch {
      payload = {}
    }
  }
  const rawKind = String(row.kind)
  const kind: OrchestratorNoticeKind =
    rawKind === 'worker_finished' ||
    rawKind === 'workflow_gate' ||
    rawKind === 'workflow_completed' ||
    rawKind === 'approval_decided'
      ? rawKind
      : 'user_message'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: String(row.task_id),
    kind,
    payload,
    created_at: String(row.created_at),
    consumed_at:
      row.consumed_at === null || row.consumed_at === undefined ? null : String(row.consumed_at),
  }
}

function toApproval(row: Record<string, unknown>): Approval {
  const rawStatus = String(row.status)
  const status: ApprovalStatus =
    rawStatus === 'approved' || rawStatus === 'rejected' ? rawStatus : 'pending'
  const rawKind = String(row.kind ?? 'standard')
  const kind: ApprovalKind = VALID_APPROVAL_KINDS.has(rawKind as ApprovalKind)
    ? (rawKind as ApprovalKind)
    : 'standard'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    agent_id: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
    agent_name: String(row.agent_name),
    kind,
    title: String(row.title),
    brief: String(row.brief),
    next_agent:
      row.next_agent === null || row.next_agent === undefined ? null : String(row.next_agent),
    next_prompt:
      row.next_prompt === null || row.next_prompt === undefined ? null : String(row.next_prompt),
    next_event:
      row.next_event === null || row.next_event === undefined ? null : String(row.next_event),
    workflow_step_index:
      row.workflow_step_index === null || row.workflow_step_index === undefined
        ? null
        : Number(row.workflow_step_index),
    payload_json:
      row.payload_json === null || row.payload_json === undefined
        ? null
        : String(row.payload_json),
    status,
    decision_note:
      row.decision_note === null || row.decision_note === undefined
        ? null
        : String(row.decision_note),
    created_at: String(row.created_at),
    decided_at:
      row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
  }
}

export function createDb(dbPath?: string) {
  const resolvedPath = dbPath || process.env.OWLERY_DB_PATH || 'owlery.sqlite'
  if (resolvedPath !== ':memory:') {
    const dir = path.dirname(path.resolve(resolvedPath))
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
  }

  const sqlite = new DatabaseSync(resolvedPath)
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec('PRAGMA journal_mode = WAL;')
  sqlite.exec('PRAGMA busy_timeout = 5000;')

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      github_issues_repo TEXT,
      github_queue_limit INTEGER,
      worktree_setup_command TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      role_prompt TEXT NOT NULL,
      subscriptions TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'idle',
      max_turns INTEGER,
      max_cost_usd REAL,
      allow_mcp INTEGER NOT NULL DEFAULT 0,
      bob_session_id TEXT,
      bob_cumulative_cost_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(project_id, name)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      branch_name TEXT,
      worktree_path TEXT,
      pr_url TEXT,
      pr_comments_seen_at TEXT,
      pr_watcher_state_json TEXT,
      source_url TEXT,
      orchestrator_session_id TEXT,
      orchestrator_cumulative_cost_usd REAL NOT NULL DEFAULT 0,
      max_cost_usd REAL DEFAULT 20.0,
      max_consecutive_wakes INTEGER NOT NULL DEFAULT 12,
      consecutive_wakes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      closed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS workflows (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      final_orchestrator_review INTEGER NOT NULL DEFAULT 0,
      max_loops INTEGER NOT NULL DEFAULT 2,
      max_cost_usd REAL,
      steps TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflows_project_name_ci
      ON workflows (project_id, LOWER(name));

    CREATE TABLE IF NOT EXISTS task_workflows (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      final_orchestrator_review INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'idle',
      current_step_index INTEGER NOT NULL DEFAULT 0,
      loop_count INTEGER NOT NULL DEFAULT 0,
      max_loops INTEGER NOT NULL DEFAULT 2,
      max_cost_usd REAL,
      steps TEXT NOT NULL DEFAULT '[]',
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS task_sessions (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      bob_session_id TEXT NOT NULL,
      cumulative_cost_usd REAL NOT NULL DEFAULT 0,
      last_pr_head_sha TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, agent_id)
    );

    CREATE TABLE IF NOT EXISTS task_memories (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      content TEXT NOT NULL,
      source_type TEXT NOT NULL DEFAULT 'user',
      source_name TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      UNIQUE(task_id, key)
    );

    CREATE TABLE IF NOT EXISTS task_artifacts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      artifact_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      media_type TEXT NOT NULL DEFAULT 'text/html',
      content TEXT NOT NULL,
      is_base64 INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT,
      run_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orchestrator_notices (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      consumed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_orchestrator_notices_unconsumed
      ON orchestrator_notices (task_id, consumed_at, created_at);

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      run_id TEXT,
      thread_id TEXT,
      author_type TEXT NOT NULL,
      author_name TEXT NOT NULL,
      body TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'user',
      event_type TEXT,
      mentions TEXT NOT NULL DEFAULT '[]',
      hop_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
      actor_type TEXT NOT NULL DEFAULT 'agent',
      actor_name TEXT NOT NULL DEFAULT '',
      trigger_message_id TEXT,
      status TEXT NOT NULL,
      prompt TEXT NOT NULL,
      output TEXT NOT NULL DEFAULT '',
      error TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      max_turns_override INTEGER,
      max_cost_override_usd REAL,
      notice_ids_json TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      agent_name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'standard',
      title TEXT NOT NULL,
      brief TEXT NOT NULL,
      next_agent TEXT,
      next_prompt TEXT,
      next_event TEXT,
      workflow_step_index INTEGER,
      payload_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      decision_note TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      metadata_json TEXT,
      dedupe_key TEXT,
      read_at TEXT,
      dismissed_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_project_created
      ON notifications (project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_notifications_unread
      ON notifications (dismissed_at, read_at, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_dedupe
      ON notifications (dedupe_key)
      WHERE dedupe_key IS NOT NULL;
  `)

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

  const hasColumn = (table: string, column: string): boolean => {
    return (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Record<string, unknown>[]).some(
      (col) => col.name === column,
    )
  }

  if (!hasColumn('messages', 'channel')) {
    sqlite.exec("ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'user';")
  }
  if (!hasColumn('messages', 'task_id')) {
    sqlite.exec('ALTER TABLE messages ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE;')
  }
  if (!hasColumn('messages', 'run_id')) {
    sqlite.exec('ALTER TABLE messages ADD COLUMN run_id TEXT;')
  }
  if (!hasColumn('runs', 'task_id')) {
    sqlite.exec('ALTER TABLE runs ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;')
  }
  if (!hasColumn('agents', 'bob_session_id')) {
    sqlite.exec('ALTER TABLE agents ADD COLUMN bob_session_id TEXT;')
  }
  if (!hasColumn('agents', 'bob_cumulative_cost_usd')) {
    sqlite.exec('ALTER TABLE agents ADD COLUMN bob_cumulative_cost_usd REAL NOT NULL DEFAULT 0;')
  }
  if (!hasColumn('agents', 'allow_mcp')) {
    sqlite.exec('ALTER TABLE agents ADD COLUMN allow_mcp INTEGER NOT NULL DEFAULT 0;')
    sqlite.exec("UPDATE agents SET allow_mcp = 1 WHERE LOWER(name) = 'researcher';")
  }
  if (!hasColumn('projects', 'github_issues_repo')) {
    sqlite.exec('ALTER TABLE projects ADD COLUMN github_issues_repo TEXT;')
  }
  if (!hasColumn('projects', 'github_queue_limit')) {
    sqlite.exec('ALTER TABLE projects ADD COLUMN github_queue_limit INTEGER;')
  }
  if (!hasColumn('projects', 'worktree_setup_command')) {
    sqlite.exec('ALTER TABLE projects ADD COLUMN worktree_setup_command TEXT;')
  }
  if (!hasColumn('tasks', 'scope')) {
    sqlite.exec("ALTER TABLE tasks ADD COLUMN scope TEXT NOT NULL DEFAULT '';")
  }
  if (!hasColumn('tasks', 'source_url')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN source_url TEXT;')
  }
  if (!hasColumn('tasks', 'pr_comments_seen_at')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN pr_comments_seen_at TEXT;')
  }
  if (!hasColumn('tasks', 'pr_watcher_state_json')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN pr_watcher_state_json TEXT;')
  }
  if (!hasColumn('tasks', 'orchestrator_session_id')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN orchestrator_session_id TEXT;')
  }
  if (!hasColumn('tasks', 'orchestrator_cumulative_cost_usd')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN orchestrator_cumulative_cost_usd REAL NOT NULL DEFAULT 0;')
  }
  if (!hasColumn('tasks', 'max_cost_usd')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN max_cost_usd REAL DEFAULT 20.0;')
  }
  if (!hasColumn('tasks', 'max_consecutive_wakes')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN max_consecutive_wakes INTEGER NOT NULL DEFAULT 12;')
  }
  if (!hasColumn('tasks', 'consecutive_wakes')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN consecutive_wakes INTEGER NOT NULL DEFAULT 0;')
  }
  if (!hasColumn('task_sessions', 'cumulative_cost_usd')) {
    sqlite.exec('ALTER TABLE task_sessions ADD COLUMN cumulative_cost_usd REAL NOT NULL DEFAULT 0;')
  }
  if (!hasColumn('task_sessions', 'last_pr_head_sha')) {
    sqlite.exec('ALTER TABLE task_sessions ADD COLUMN last_pr_head_sha TEXT;')
  }
  if (!hasColumn('approvals', 'workflow_step_index')) {
    sqlite.exec('ALTER TABLE approvals ADD COLUMN workflow_step_index INTEGER;')
  }
  if (!hasColumn('approvals', 'payload_json')) {
    sqlite.exec('ALTER TABLE approvals ADD COLUMN payload_json TEXT;')
  }
  if (!hasColumn('approvals', 'kind')) {
    sqlite.exec("ALTER TABLE approvals ADD COLUMN kind TEXT NOT NULL DEFAULT 'standard';")
  }
  if (!hasColumn('workflows', 'final_orchestrator_review')) {
    sqlite.exec('ALTER TABLE workflows ADD COLUMN final_orchestrator_review INTEGER NOT NULL DEFAULT 0;')
  }
  if (!hasColumn('task_workflows', 'final_orchestrator_review')) {
    sqlite.exec('ALTER TABLE task_workflows ADD COLUMN final_orchestrator_review INTEGER NOT NULL DEFAULT 0;')
  }

  const getRow = (sql: string, ...params: SQLInputValue[]): Record<string, unknown> | undefined => {
    return prepareCached(sql).get(...params) as Record<string, unknown> | undefined
  }

  const runsAgentCol = (
    sqlite.prepare('PRAGMA table_info(runs)').all() as Record<string, unknown>[]
  ).find((c) => c.name === 'agent_id')
  if (runsAgentCol && Number(runsAgentCol.notnull) === 1) {
    sqlite.exec('BEGIN IMMEDIATE;')
    try {
      sqlite.exec(`
        CREATE TABLE runs_new (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
          actor_type TEXT NOT NULL DEFAULT 'agent',
          actor_name TEXT NOT NULL DEFAULT '',
          trigger_message_id TEXT,
          status TEXT NOT NULL,
          prompt TEXT NOT NULL,
          output TEXT NOT NULL DEFAULT '',
          error TEXT,
          cost_usd REAL NOT NULL DEFAULT 0,
          max_turns_override INTEGER,
          max_cost_override_usd REAL,
          notice_ids_json TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        INSERT INTO runs_new
          (id, project_id, task_id, agent_id, actor_type, actor_name, trigger_message_id, status, prompt, output, error, cost_usd, max_turns_override, max_cost_override_usd, notice_ids_json, started_at, finished_at)
        SELECT
          id, project_id, task_id, agent_id, 'agent', '', trigger_message_id, status, prompt, output, error, cost_usd, NULL, NULL, NULL, started_at, finished_at
        FROM runs;
        DROP TABLE runs;
        ALTER TABLE runs_new RENAME TO runs;
      `)
      sqlite.exec('COMMIT;')
    } catch (err) {
      sqlite.exec('ROLLBACK;')
      throw err
    }
  } else {
    if (!hasColumn('runs', 'actor_type')) {
      sqlite.exec("ALTER TABLE runs ADD COLUMN actor_type TEXT NOT NULL DEFAULT 'agent';")
    }
    if (!hasColumn('runs', 'actor_name')) {
      sqlite.exec("ALTER TABLE runs ADD COLUMN actor_name TEXT NOT NULL DEFAULT '';")
    }
    if (!hasColumn('runs', 'max_turns_override')) {
      sqlite.exec('ALTER TABLE runs ADD COLUMN max_turns_override INTEGER;')
    }
    if (!hasColumn('runs', 'max_cost_override_usd')) {
      sqlite.exec('ALTER TABLE runs ADD COLUMN max_cost_override_usd REAL;')
    }
    if (!hasColumn('runs', 'notice_ids_json')) {
      sqlite.exec('ALTER TABLE runs ADD COLUMN notice_ids_json TEXT;')
    }
  }

  const taskWorkflowsTableRow = getRow(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_workflows'",
  )
  const taskWorkflowsSql =
    typeof taskWorkflowsTableRow?.sql === 'string' ? taskWorkflowsTableRow.sql : ''
  if (/\btask_id\b[^,]*\bUNIQUE\b|\bUNIQUE\s*\(\s*task_id\s*\)/i.test(taskWorkflowsSql)) {
    sqlite.exec('BEGIN IMMEDIATE;')
    try {
      sqlite.exec(`
        CREATE TABLE task_workflows_new (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,
          name TEXT NOT NULL,
          final_orchestrator_review INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'idle',
          current_step_index INTEGER NOT NULL DEFAULT 0,
          loop_count INTEGER NOT NULL DEFAULT 0,
          max_loops INTEGER NOT NULL DEFAULT 2,
          max_cost_usd REAL,
          steps TEXT NOT NULL DEFAULT '[]',
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO task_workflows_new
          (id, project_id, task_id, workflow_id, name, final_orchestrator_review, status, current_step_index, loop_count, max_loops, max_cost_usd, steps, last_error, created_at, updated_at, completed_at)
        SELECT
          id, project_id, task_id, workflow_id, name, COALESCE(final_orchestrator_review, 0), status, current_step_index, loop_count, max_loops, max_cost_usd, steps, last_error, created_at, updated_at, completed_at
        FROM task_workflows;
        DROP TABLE task_workflows;
        ALTER TABLE task_workflows_new RENAME TO task_workflows;
      `)
      sqlite.exec('COMMIT;')
    } catch (err) {
      sqlite.exec('ROLLBACK;')
      throw err
    }
  }

  sqlite.exec('DROP INDEX IF EXISTS idx_task_workflows_one_active;')
  sqlite.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_task_workflows_one_active
      ON task_workflows (task_id)
      WHERE status IN ('idle', 'running', 'paused', 'waiting_approval', 'waiting_orchestrator');
    CREATE INDEX IF NOT EXISTS idx_messages_project_task_created
      ON messages (project_id, task_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_messages_project_channel_task_created
      ON messages (project_id, channel, task_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_messages_run_id
      ON messages (run_id);
    CREATE INDEX IF NOT EXISTS idx_runs_project_task_started
      ON runs (project_id, task_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_runs_task_actor
      ON runs (task_id, actor_type);
    CREATE INDEX IF NOT EXISTS idx_approvals_project_status_created
      ON approvals (project_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_approvals_task_kind_status
      ON approvals (task_id, kind, status);
    CREATE INDEX IF NOT EXISTS idx_tasks_project_status_created
      ON tasks (project_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_task_workflows_task_status
      ON task_workflows (task_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_memories_project_agent_key
      ON memories (project_id, agent_id, key);
    CREATE INDEX IF NOT EXISTS idx_task_memories_task_updated
      ON task_memories (task_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_task_artifacts_task_created
      ON task_artifacts (task_id, created_at DESC);
  `)

  const runSql = (sql: string, ...params: SQLInputValue[]) => {
    return prepareCached(sql).run(...params)
  }

  // Projects
  function listProjects(): Project[] {
    return allRows('SELECT * FROM projects ORDER BY created_at ASC, rowid ASC').map(toProject)
  }

  function getProject(id: string): Project | null {
    const row = getRow('SELECT * FROM projects WHERE id = ?', id)
    return row ? toProject(row) : null
  }

  function createProject(input: CreateProjectInput): Project {
    const name = input.name.trim()
    const projectPath = input.path.trim()
    if (!name) throw makeDbError('Project name is required', 400)
    if (!projectPath) throw makeDbError('Project path is required', 400)

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const description = (input.description ?? '').trim()
    const github_issues_repo =
      input.github_issues_repo !== undefined
        ? normalizeGitHubRepo(input.github_issues_repo)
        : null
    const github_queue_limit =
      input.github_queue_limit !== undefined
        ? normalizeGitHubQueueLimit(input.github_queue_limit)
        : null
    const worktree_setup_command =
      input.worktree_setup_command !== undefined
        ? normalizeWorktreeSetupCommand(input.worktree_setup_command)
        : null

    runSql(
      'INSERT INTO projects (id, name, path, description, github_issues_repo, github_queue_limit, worktree_setup_command, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      name,
      projectPath,
      description,
      github_issues_repo,
      github_queue_limit,
      worktree_setup_command,
      created_at,
    )
    return {
      id,
      name,
      path: projectPath,
      description,
      github_issues_repo,
      github_queue_limit,
      worktree_setup_command,
      created_at,
    }
  }

  function updateProject(id: string, input: UpdateProjectInput): Project | null {
    const existing = getProject(id)
    if (!existing) return null

    const name = input.name !== undefined ? input.name.trim() : existing.name
    if (!name) throw makeDbError('Project name is required', 400)

    const description =
      input.description !== undefined ? input.description.trim() : existing.description

    const github_issues_repo =
      input.github_issues_repo !== undefined
        ? normalizeGitHubRepo(input.github_issues_repo)
        : existing.github_issues_repo

    const github_queue_limit =
      input.github_queue_limit !== undefined
        ? normalizeGitHubQueueLimit(input.github_queue_limit)
        : existing.github_queue_limit

    const worktree_setup_command =
      input.worktree_setup_command !== undefined
        ? normalizeWorktreeSetupCommand(input.worktree_setup_command)
        : existing.worktree_setup_command

    runSql(
      'UPDATE projects SET name = ?, description = ?, github_issues_repo = ?, github_queue_limit = ?, worktree_setup_command = ? WHERE id = ?',
      name,
      description,
      github_issues_repo,
      github_queue_limit,
      worktree_setup_command,
      id,
    )
    return getProject(id)
  }

  function deleteProject(id: string): boolean {
    const info = runSql('DELETE FROM projects WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  function resetProjectData(
    projectId: string,
    options: ResetProjectOptions = {},
  ): { project: Project; deleted: ResetProjectDeletedCounts } | null {
    const project = getProject(projectId)
    if (!project) return null

    const includeAgentsAndWorkflows = Boolean(options.includeAgentsAndWorkflows)

    sqlite.exec('BEGIN IMMEDIATE;')
    try {
      const taskSessions = Number(
        runSql(
          'DELETE FROM task_sessions WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)',
          projectId,
        ).changes,
      )
      const taskWorkflows = Number(
        runSql('DELETE FROM task_workflows WHERE project_id = ?', projectId).changes,
      )
      const taskMemories = Number(
        runSql('DELETE FROM task_memories WHERE project_id = ?', projectId).changes,
      )
      runSql('DELETE FROM task_artifacts WHERE project_id = ?', projectId)
      const orchestratorNotices = Number(
        runSql('DELETE FROM orchestrator_notices WHERE project_id = ?', projectId).changes,
      )
      const approvals = Number(
        runSql('DELETE FROM approvals WHERE project_id = ?', projectId).changes,
      )
      runSql('DELETE FROM notifications WHERE project_id = ?', projectId)
      const runs = Number(
        runSql('DELETE FROM runs WHERE project_id = ?', projectId).changes,
      )
      const messages = Number(
        runSql('DELETE FROM messages WHERE project_id = ?', projectId).changes,
      )
      const memories = Number(
        runSql('DELETE FROM memories WHERE project_id = ?', projectId).changes,
      )
      const tasks = Number(
        runSql('DELETE FROM tasks WHERE project_id = ?', projectId).changes,
      )

      let workflows = 0
      let agents = 0
      if (includeAgentsAndWorkflows) {
        workflows = Number(
          runSql('DELETE FROM workflows WHERE project_id = ?', projectId).changes,
        )
        agents = Number(
          runSql('DELETE FROM agents WHERE project_id = ?', projectId).changes,
        )
      } else {
        runSql(
          "UPDATE agents SET status = 'idle', bob_session_id = NULL WHERE project_id = ?",
          projectId,
        )
      }

      sqlite.exec('COMMIT;')
      return {
        project,
        deleted: {
          tasks,
          task_workflows: taskWorkflows,
          task_sessions: taskSessions,
          task_memories: taskMemories,
          orchestrator_notices: orchestratorNotices,
          messages,
          runs,
          approvals,
          memories,
          agents,
          workflows,
        },
      }
    } catch (err) {
      sqlite.exec('ROLLBACK;')
      throw err
    }
  }

  // Agents
  function listAgents(projectId: string): Agent[] {
    return allRows(
      'SELECT * FROM agents WHERE project_id = ? ORDER BY created_at ASC, rowid ASC',
      projectId,
    ).map(toAgent)
  }

  function getAgent(agentId: string): Agent | null {
    const row = getRow('SELECT * FROM agents WHERE id = ?', agentId)
    return row ? toAgent(row) : null
  }

  function getAgentByName(projectId: string, name: string): Agent | null {
    const row = getRow(
      'SELECT * FROM agents WHERE project_id = ? AND LOWER(name) = LOWER(?)',
      projectId,
      name.trim(),
    )
    return row ? toAgent(row) : null
  }

  function createAgent(input: CreateAgentInput): Agent {
    const name = validateAgentName(input.name)
    const role_prompt = input.role_prompt.trim()
    if (!role_prompt) throw makeDbError('Agent role_prompt is required', 400)

    const existing = getAgentByName(input.project_id, name)
    if (existing) {
      throw makeDbError(`Agent "${name}" already exists in this project`, 409)
    }

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const subscriptions = normalizeStringList(input.subscriptions)
    const status: AgentStatus = input.status ?? 'idle'
    const max_turns = input.max_turns === undefined ? null : input.max_turns
    const max_cost_usd = input.max_cost_usd === undefined ? null : input.max_cost_usd
    const allow_mcp = input.allow_mcp ?? name.toLowerCase() === 'researcher'
    const bob_session_id = input.bob_session_id === undefined ? null : input.bob_session_id
    const bob_cumulative_cost_usd =
      typeof input.bob_cumulative_cost_usd === 'number' &&
      Number.isFinite(input.bob_cumulative_cost_usd) &&
      input.bob_cumulative_cost_usd >= 0
        ? input.bob_cumulative_cost_usd
        : 0

    runSql(
      `INSERT INTO agents
        (id, project_id, name, role_prompt, subscriptions, status, max_turns, max_cost_usd, allow_mcp, bob_session_id, bob_cumulative_cost_usd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      name,
      role_prompt,
      JSON.stringify(subscriptions),
      status,
      max_turns,
      max_cost_usd,
      allow_mcp ? 1 : 0,
      bob_session_id,
      bob_cumulative_cost_usd,
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      name,
      role_prompt,
      subscriptions,
      status,
      max_turns,
      max_cost_usd,
      allow_mcp,
      bob_session_id,
      bob_cumulative_cost_usd,
      created_at,
    }
  }

  function updateAgent(agentId: string, input: UpdateAgentInput): Agent | null {
    const existing = getAgent(agentId)
    if (!existing) return null

    const nextName = input.name !== undefined ? validateAgentName(input.name) : existing.name
    if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
      const collision = getAgentByName(existing.project_id, nextName)
      if (collision && collision.id !== existing.id) {
        throw makeDbError(`Agent "${nextName}" already exists in this project`, 409)
      }
    }

    const nextRolePrompt =
      input.role_prompt !== undefined ? input.role_prompt.trim() : existing.role_prompt
    if (!nextRolePrompt) throw makeDbError('Agent role_prompt cannot be empty', 400)

    const nextSubscriptions =
      input.subscriptions !== undefined
        ? normalizeStringList(input.subscriptions)
        : existing.subscriptions
    const nextStatus = input.status ?? existing.status
    const nextMaxTurns = input.max_turns !== undefined ? input.max_turns : existing.max_turns
    const nextMaxCostUsd =
      input.max_cost_usd !== undefined ? input.max_cost_usd : existing.max_cost_usd
    const nextAllowMcp =
      input.allow_mcp !== undefined ? Boolean(input.allow_mcp) : existing.allow_mcp
    const nextBobSessionId =
      input.bob_session_id !== undefined ? input.bob_session_id : existing.bob_session_id
    const nextBobCumulativeCostUsd =
      input.bob_cumulative_cost_usd !== undefined &&
      Number.isFinite(input.bob_cumulative_cost_usd) &&
      input.bob_cumulative_cost_usd >= 0
        ? input.bob_cumulative_cost_usd
        : nextBobSessionId === null
          ? 0
          : existing.bob_cumulative_cost_usd

    runSql(
      `UPDATE agents
       SET name = ?, role_prompt = ?, subscriptions = ?, status = ?, max_turns = ?, max_cost_usd = ?, allow_mcp = ?, bob_session_id = ?, bob_cumulative_cost_usd = ?
       WHERE id = ?`,
      nextName,
      nextRolePrompt,
      JSON.stringify(nextSubscriptions),
      nextStatus,
      nextMaxTurns,
      nextMaxCostUsd,
      nextAllowMcp ? 1 : 0,
      nextBobSessionId,
      nextBobCumulativeCostUsd,
      agentId,
    )
    return {
      ...existing,
      name: nextName,
      role_prompt: nextRolePrompt,
      subscriptions: nextSubscriptions,
      status: nextStatus,
      max_turns: nextMaxTurns,
      max_cost_usd: nextMaxCostUsd,
      allow_mcp: nextAllowMcp,
      bob_session_id: nextBobSessionId,
      bob_cumulative_cost_usd: nextBobCumulativeCostUsd,
    }
  }

  function deleteAgent(agentId: string): boolean {
    const info = runSql('DELETE FROM agents WHERE id = ?', agentId)
    return Number(info.changes) > 0
  }

  // Memories
  function listMemories(projectId: string): Memory[] {
    return allRows(
      'SELECT * FROM memories WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC',
      projectId,
    ).map(toMemory)
  }

  function listProjectMemories(projectId: string): Memory[] {
    return allRows(
      'SELECT * FROM memories WHERE project_id = ? AND agent_id IS NULL ORDER BY updated_at DESC, rowid DESC',
      projectId,
    ).map(toMemory)
  }

  function listAgentMemories(projectId: string, agentId: string): Memory[] {
    return allRows(
      'SELECT * FROM memories WHERE project_id = ? AND agent_id = ? ORDER BY updated_at DESC, rowid DESC',
      projectId,
      agentId,
    ).map(toMemory)
  }

  function getMemory(memId: string): Memory | null {
    const row = getRow('SELECT * FROM memories WHERE id = ?', memId)
    return row ? toMemory(row) : null
  }

  function createMemory(input: CreateMemoryInput): Memory {
    const key = input.key.trim()
    if (!key) throw makeDbError('Memory key is required', 400)
    const content = input.content
    const agent_id = input.agent_id ?? null
    const id = crypto.randomUUID()
    const updated_at = new Date().toISOString()

    runSql(
      'INSERT INTO memories (id, project_id, agent_id, key, content, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      input.project_id,
      agent_id,
      key,
      content,
      updated_at,
    )
    return { id, project_id: input.project_id, agent_id, key, content, updated_at }
  }

  function updateMemory(memId: string, input: UpdateMemoryInput): Memory | null {
    const existing = getMemory(memId)
    if (!existing) return null

    const nextKey = input.key !== undefined ? input.key.trim() : existing.key
    if (!nextKey) throw makeDbError('Memory key cannot be empty', 400)
    const nextContent = input.content !== undefined ? input.content : existing.content
    const nextAgentId = input.agent_id !== undefined ? input.agent_id : existing.agent_id
    const updated_at = new Date().toISOString()

    runSql(
      'UPDATE memories SET agent_id = ?, key = ?, content = ?, updated_at = ? WHERE id = ?',
      nextAgentId,
      nextKey,
      nextContent,
      updated_at,
      memId,
    )
    return {
      ...existing,
      agent_id: nextAgentId,
      key: nextKey,
      content: nextContent,
      updated_at,
    }
  }

  function upsertMemory(
    projectId: string,
    agentId: string | null,
    key: string,
    content: string,
  ): Memory {
    const trimmedKey = key.trim()
    if (!trimmedKey) throw makeDbError('Memory key is required', 400)

    const existingRow =
      agentId === null
        ? getRow(
            'SELECT * FROM memories WHERE project_id = ? AND agent_id IS NULL AND key = ?',
            projectId,
            trimmedKey,
          )
        : getRow(
            'SELECT * FROM memories WHERE project_id = ? AND agent_id = ? AND key = ?',
            projectId,
            agentId,
            trimmedKey,
          )

    if (existingRow) {
      const updated_at = new Date().toISOString()
      runSql(
        'UPDATE memories SET content = ?, updated_at = ? WHERE id = ?',
        content,
        updated_at,
        String(existingRow.id),
      )
      return {
        ...toMemory(existingRow),
        content,
        updated_at,
      }
    }

    return createMemory({
      project_id: projectId,
      agent_id: agentId,
      key: trimmedKey,
      content,
    })
  }

  function deleteMemory(memId: string): boolean {
    const info = runSql('DELETE FROM memories WHERE id = ?', memId)
    return Number(info.changes) > 0
  }

  // Tasks
  function listTasks(projectId: string, status?: TaskStatus): Task[] {
    if (status === 'open' || status === 'done') {
      return allRows(
        'SELECT * FROM tasks WHERE project_id = ? AND status = ? ORDER BY created_at DESC, rowid DESC',
        projectId,
        status,
      ).map(toTask)
    }
    return allRows(
      'SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC, rowid DESC',
      projectId,
    ).map(toTask)
  }

  function getTask(id: string): Task | null {
    const row = getRow('SELECT * FROM tasks WHERE id = ?', id)
    return row ? toTask(row) : null
  }

  function createTask(input: CreateTaskInput): Task {
    const title = input.title.trim()
    if (!title) throw makeDbError('Task title is required', 400)

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const description = (input.description ?? '').trim()
    const scope = (input.scope ?? '').trim()
    const status: TaskStatus = input.status === 'done' ? 'done' : 'open'
    const branch_name = input.branch_name ?? null
    const worktree_path = input.worktree_path ?? null
    const pr_url = input.pr_url ?? null
    const pr_comments_seen_at = input.pr_comments_seen_at ?? null
    const pr_watcher_state_json = input.pr_watcher_state_json ?? null
    const source_url = input.source_url ?? null
    const orchestrator_session_id = input.orchestrator_session_id ?? null
    const orchestrator_cumulative_cost_usd =
      typeof input.orchestrator_cumulative_cost_usd === 'number' &&
      Number.isFinite(input.orchestrator_cumulative_cost_usd) &&
      input.orchestrator_cumulative_cost_usd >= 0
        ? input.orchestrator_cumulative_cost_usd
        : 0
    const max_cost_usd =
      input.max_cost_usd === undefined ? 20.0 : validateMaxCostUsd(input.max_cost_usd)
    const max_consecutive_wakes = validateMaxConsecutiveWakes(input.max_consecutive_wakes)
    const consecutive_wakes =
      typeof input.consecutive_wakes === 'number' && Number.isInteger(input.consecutive_wakes)
        ? Math.max(0, input.consecutive_wakes)
        : 0
    const closed_at = status === 'done' ? created_at : null

    runSql(
      `INSERT INTO tasks
        (id, project_id, title, description, scope, status, branch_name, worktree_path, pr_url, pr_comments_seen_at, pr_watcher_state_json, source_url, orchestrator_session_id, orchestrator_cumulative_cost_usd, max_cost_usd, max_consecutive_wakes, consecutive_wakes, created_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      title,
      description,
      scope,
      status,
      branch_name,
      worktree_path,
      pr_url,
      pr_comments_seen_at,
      pr_watcher_state_json,
      source_url,
      orchestrator_session_id,
      orchestrator_cumulative_cost_usd,
      max_cost_usd,
      max_consecutive_wakes,
      consecutive_wakes,
      created_at,
      closed_at,
    )
    return {
      id,
      project_id: input.project_id,
      title,
      description,
      scope,
      status,
      branch_name,
      worktree_path,
      pr_url,
      pr_comments_seen_at,
      pr_watcher_state_json,
      source_url,
      orchestrator_session_id,
      orchestrator_cumulative_cost_usd,
      max_cost_usd,
      max_consecutive_wakes,
      consecutive_wakes,
      created_at,
      closed_at,
    }
  }

  function updateTask(id: string, input: UpdateTaskInput): Task | null {
    const existing = getTask(id)
    if (!existing) return null

    const nextTitle = input.title !== undefined ? input.title.trim() : existing.title
    if (!nextTitle) throw makeDbError('Task title cannot be empty', 400)
    const nextDescription =
      input.description !== undefined ? input.description.trim() : existing.description
    const nextScope = input.scope !== undefined ? input.scope.trim() : existing.scope
    const nextStatus: TaskStatus = input.status ?? existing.status
    const nextBranchName =
      input.branch_name !== undefined ? input.branch_name : existing.branch_name
    const nextWorktreePath =
      input.worktree_path !== undefined ? input.worktree_path : existing.worktree_path
    const nextPrUrl = input.pr_url !== undefined ? input.pr_url : existing.pr_url
    const nextPrCommentsSeenAt =
      input.pr_comments_seen_at !== undefined
        ? input.pr_comments_seen_at
        : existing.pr_comments_seen_at
    const nextPrWatcherStateJson =
      input.pr_watcher_state_json !== undefined
        ? input.pr_watcher_state_json
        : existing.pr_watcher_state_json
    const nextSourceUrl = input.source_url !== undefined ? input.source_url : existing.source_url
    const nextOrchestratorSessionId =
      input.orchestrator_session_id !== undefined
        ? input.orchestrator_session_id
        : existing.orchestrator_session_id
    const nextOrchestratorCumulativeCostUsd =
      input.orchestrator_cumulative_cost_usd !== undefined &&
      Number.isFinite(input.orchestrator_cumulative_cost_usd) &&
      input.orchestrator_cumulative_cost_usd >= 0
        ? input.orchestrator_cumulative_cost_usd
        : nextOrchestratorSessionId === null
          ? 0
          : existing.orchestrator_cumulative_cost_usd
    const nextMaxCostUsd =
      input.max_cost_usd !== undefined
        ? validateMaxCostUsd(input.max_cost_usd)
        : existing.max_cost_usd
    const nextMaxConsecutiveWakes =
      input.max_consecutive_wakes !== undefined
        ? validateMaxConsecutiveWakes(input.max_consecutive_wakes)
        : existing.max_consecutive_wakes
    const nextConsecutiveWakes =
      input.consecutive_wakes !== undefined && Number.isInteger(input.consecutive_wakes)
        ? Math.max(0, input.consecutive_wakes)
        : existing.consecutive_wakes
    const nextClosedAt =
      input.closed_at !== undefined
        ? input.closed_at
        : nextStatus === 'done'
          ? existing.closed_at ?? new Date().toISOString()
          : null

    runSql(
      `UPDATE tasks
       SET title = ?, description = ?, scope = ?, status = ?, branch_name = ?, worktree_path = ?, pr_url = ?, pr_comments_seen_at = ?, pr_watcher_state_json = ?, source_url = ?,
           orchestrator_session_id = ?, orchestrator_cumulative_cost_usd = ?, max_cost_usd = ?, max_consecutive_wakes = ?, consecutive_wakes = ?, closed_at = ?
       WHERE id = ?`,
      nextTitle,
      nextDescription,
      nextScope,
      nextStatus,
      nextBranchName,
      nextWorktreePath,
      nextPrUrl,
      nextPrCommentsSeenAt,
      nextPrWatcherStateJson,
      nextSourceUrl,
      nextOrchestratorSessionId,
      nextOrchestratorCumulativeCostUsd,
      nextMaxCostUsd,
      nextMaxConsecutiveWakes,
      nextConsecutiveWakes,
      nextClosedAt,
      id,
    )
    return {
      ...existing,
      title: nextTitle,
      description: nextDescription,
      scope: nextScope,
      status: nextStatus,
      branch_name: nextBranchName,
      worktree_path: nextWorktreePath,
      pr_url: nextPrUrl,
      pr_comments_seen_at: nextPrCommentsSeenAt,
      pr_watcher_state_json: nextPrWatcherStateJson,
      source_url: nextSourceUrl,
      orchestrator_session_id: nextOrchestratorSessionId,
      orchestrator_cumulative_cost_usd: nextOrchestratorCumulativeCostUsd,
      max_cost_usd: nextMaxCostUsd,
      max_consecutive_wakes: nextMaxConsecutiveWakes,
      consecutive_wakes: nextConsecutiveWakes,
      closed_at: nextClosedAt,
    }
  }

  function markTaskPrCommentsSeen(taskId: string, seenAt?: string): Task | null {
    const existing = getTask(taskId)
    if (!existing) return null
    const nextSeenAt = seenAt && seenAt.trim() ? seenAt.trim() : new Date().toISOString()
    runSql('UPDATE tasks SET pr_comments_seen_at = ? WHERE id = ?', nextSeenAt, taskId)
    return {
      ...existing,
      pr_comments_seen_at: nextSeenAt,
    }
  }

  function updateTaskPrWatcherState(taskId: string, stateJson: string | null): void {
    runSql('UPDATE tasks SET pr_watcher_state_json = ? WHERE id = ?', stateJson, taskId)
  }

  function deleteTask(id: string): boolean {
    const info = runSql('DELETE FROM tasks WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  // Task Sessions
  function getTaskSession(taskId: string, agentId: string): TaskSession | null {
    const row = getRow(
      'SELECT * FROM task_sessions WHERE task_id = ? AND agent_id = ?',
      taskId,
      agentId,
    )
    return row ? toTaskSession(row) : null
  }

  function listTaskSessions(taskId: string): TaskSession[] {
    return allRows(
      'SELECT * FROM task_sessions WHERE task_id = ? ORDER BY updated_at DESC',
      taskId,
    ).map(toTaskSession)
  }

  function listProjectTaskSessions(projectId: string): TaskSession[] {
    return allRows(
      `SELECT ts.* FROM task_sessions ts
       INNER JOIN tasks t ON t.id = ts.task_id
       WHERE t.project_id = ?
       ORDER BY ts.updated_at DESC`,
      projectId,
    ).map(toTaskSession)
  }

  function upsertTaskSession(
    taskId: string,
    agentId: string,
    bobSessionId: string,
    cumulativeCostUsd?: number,
    lastPrHeadSha?: string | null,
  ): TaskSession {
    const existing = getTaskSession(taskId, agentId)
    const nextCost =
      cumulativeCostUsd !== undefined && Number.isFinite(cumulativeCostUsd) && cumulativeCostUsd >= 0
        ? cumulativeCostUsd
        : existing && existing.bob_session_id === bobSessionId
          ? existing.cumulative_cost_usd
          : 0
    const nextLastPrHeadSha =
      lastPrHeadSha !== undefined
        ? typeof lastPrHeadSha === 'string' && lastPrHeadSha.trim()
          ? lastPrHeadSha.trim()
          : null
        : existing && existing.bob_session_id === bobSessionId
          ? existing.last_pr_head_sha
          : null
    const updated_at = new Date().toISOString()
    runSql(
      `INSERT INTO task_sessions (task_id, agent_id, bob_session_id, cumulative_cost_usd, last_pr_head_sha, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id, agent_id) DO UPDATE SET
         bob_session_id = excluded.bob_session_id,
         cumulative_cost_usd = excluded.cumulative_cost_usd,
         last_pr_head_sha = excluded.last_pr_head_sha,
         updated_at = excluded.updated_at`,
      taskId,
      agentId,
      bobSessionId,
      nextCost,
      nextLastPrHeadSha,
      updated_at,
    )
    return {
      task_id: taskId,
      agent_id: agentId,
      bob_session_id: bobSessionId,
      cumulative_cost_usd: nextCost,
      last_pr_head_sha: nextLastPrHeadSha,
      updated_at,
    }
  }

  function updateTaskSessionCost(
    taskId: string,
    agentId: string,
    bobSessionId: string,
    cumulativeCostUsd: number,
  ): TaskSession | null {
    const existing = getTaskSession(taskId, agentId)
    if (!existing) return null
    const safeCost = Number.isFinite(cumulativeCostUsd) && cumulativeCostUsd >= 0
      ? cumulativeCostUsd
      : existing.cumulative_cost_usd
    const updated_at = new Date().toISOString()
    runSql(
      `UPDATE task_sessions
       SET bob_session_id = ?, cumulative_cost_usd = ?, updated_at = ?
       WHERE task_id = ? AND agent_id = ?`,
      bobSessionId,
      safeCost,
      updated_at,
      taskId,
      agentId,
    )
    return {
      task_id: taskId,
      agent_id: agentId,
      bob_session_id: bobSessionId,
      cumulative_cost_usd: safeCost,
      last_pr_head_sha: existing.last_pr_head_sha,
      updated_at,
    }
  }

  function deleteTaskSession(taskId: string, agentId: string): boolean {
    const info = runSql(
      'DELETE FROM task_sessions WHERE task_id = ? AND agent_id = ?',
      taskId,
      agentId,
    )
    return Number(info.changes) > 0
  }

  function deleteTaskSessionsForTask(taskId: string): number {
    const info = runSql('DELETE FROM task_sessions WHERE task_id = ?', taskId)
    return Number(info.changes)
  }

  // Task Memories (task-scoped working memory)
  function listTaskMemories(taskId: string): TaskMemory[] {
    return allRows(
      'SELECT * FROM task_memories WHERE task_id = ? ORDER BY updated_at DESC, rowid DESC',
      taskId,
    ).map(toTaskMemory)
  }

  function getTaskMemoryByKey(taskId: string, key: string): TaskMemory | null {
    const row = getRow(
      'SELECT * FROM task_memories WHERE task_id = ? AND key = ?',
      taskId,
      key.trim(),
    )
    return row ? toTaskMemory(row) : null
  }

  function upsertTaskMemory(input: {
    project_id: string
    task_id: string
    key: string
    content: string
    source_type?: TaskMemorySourceType
    source_name?: string
  }): TaskMemory {
    const key = validateTaskMemoryKey(input.key)
    const source_type: TaskMemorySourceType =
      input.source_type && VALID_TASK_MEMORY_SOURCES.has(input.source_type)
        ? input.source_type
        : 'user'
    const source_name = (input.source_name ?? source_type).trim() || source_type
    const updated_at = new Date().toISOString()
    const existing = getTaskMemoryByKey(input.task_id, key)
    if (existing) {
      runSql(
        `UPDATE task_memories
         SET content = ?, source_type = ?, source_name = ?, updated_at = ?
         WHERE task_id = ? AND key = ?`,
        input.content,
        source_type,
        source_name,
        updated_at,
        input.task_id,
        key,
      )
      return {
        ...existing,
        content: input.content,
        source_type,
        source_name,
        updated_at,
      }
    }
    const id = crypto.randomUUID()
    runSql(
      `INSERT INTO task_memories
        (id, project_id, task_id, key, content, source_type, source_name, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      input.task_id,
      key,
      input.content,
      source_type,
      source_name,
      updated_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id: input.task_id,
      key,
      content: input.content,
      source_type,
      source_name,
      updated_at,
    }
  }

  function deleteTaskMemory(taskId: string, key: string): boolean {
    const info = runSql(
      'DELETE FROM task_memories WHERE task_id = ? AND key = ?',
      taskId,
      key.trim(),
    )
    return Number(info.changes) > 0
  }

  // Task Artifacts (task-scoped rendered artifacts)
  function listTaskArtifacts(taskId: string): TaskArtifactSummary[] {
    return allRows(
      `SELECT id, task_id, project_id, artifact_id, title, description, media_type, is_base64, size_bytes, agent_name, run_id, created_at, updated_at
       FROM task_artifacts
       WHERE task_id = ?
       ORDER BY created_at DESC, rowid DESC`,
      taskId,
    ).map(toTaskArtifactSummary)
  }

  function getTaskArtifact(taskId: string, id: string): TaskArtifact | null {
    const row = getRow(
      'SELECT * FROM task_artifacts WHERE task_id = ? AND id = ?',
      taskId,
      id,
    )
    return row ? toTaskArtifact(row) : null
  }

  function createTaskArtifact(input: CreateTaskArtifactInput): TaskArtifactSummary {
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (!title) {
      throw makeDbError('Artifact title is required', 400)
    }
    if (typeof input.content !== 'string') {
      throw makeDbError('Artifact content must be a string', 400)
    }
    const description = typeof input.description === 'string' ? input.description : ''
    const media_type =
      typeof input.media_type === 'string' && input.media_type.trim()
        ? input.media_type.trim()
        : 'text/html'
    const artifact_id =
      typeof input.artifact_id === 'string' && input.artifact_id.trim()
        ? input.artifact_id.trim()
        : null
    const agent_name =
      typeof input.agent_name === 'string' && input.agent_name.trim()
        ? input.agent_name.trim()
        : null
    const run_id =
      typeof input.run_id === 'string' && input.run_id.trim()
        ? input.run_id.trim()
        : null
    const is_base64 = Boolean(input.is_base64)
    const size_bytes =
      typeof input.size_bytes === 'number' && Number.isFinite(input.size_bytes) && input.size_bytes >= 0
        ? Math.floor(input.size_bytes)
        : is_base64
          ? Buffer.from(input.content, 'base64').byteLength
          : Buffer.byteLength(input.content, 'utf8')
    const id = crypto.randomUUID()
    const now = new Date().toISOString()

    runSql(
      `INSERT INTO task_artifacts
        (id, project_id, task_id, artifact_id, title, description, media_type, content, is_base64, size_bytes, agent_name, run_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      input.task_id,
      artifact_id,
      title,
      description,
      media_type,
      input.content,
      is_base64 ? 1 : 0,
      size_bytes,
      agent_name,
      run_id,
      now,
      now,
    )

    return {
      id,
      task_id: input.task_id,
      project_id: input.project_id,
      artifact_id,
      title,
      description,
      media_type,
      is_base64,
      size_bytes,
      agent_name,
      run_id,
      created_at: now,
      updated_at: now,
    }
  }

  function deleteTaskArtifact(taskId: string, id: string): boolean {
    const info = runSql(
      'DELETE FROM task_artifacts WHERE task_id = ? AND id = ?',
      taskId,
      id,
    )
    return Number(info.changes) > 0
  }

  // Orchestrator Notices (durable FIFO queue)
  function enqueueOrchestratorNotice(input: {
    project_id: string
    task_id: string
    kind: OrchestratorNoticeKind
    payload?: Record<string, unknown>
  }): OrchestratorNotice {
    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const payload = input.payload ?? {}
    runSql(
      `INSERT INTO orchestrator_notices
        (id, project_id, task_id, kind, payload, created_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      id,
      input.project_id,
      input.task_id,
      input.kind,
      JSON.stringify(payload),
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id: input.task_id,
      kind: input.kind,
      payload,
      created_at,
      consumed_at: null,
    }
  }

  function listUnconsumedOrchestratorNotices(taskId: string): OrchestratorNotice[] {
    return allRows(
      `SELECT * FROM orchestrator_notices
       WHERE task_id = ? AND consumed_at IS NULL
       ORDER BY created_at ASC, rowid ASC`,
      taskId,
    ).map(toOrchestratorNotice)
  }

  function markOrchestratorNoticesConsumed(ids: string[]): number {
    if (ids.length === 0) return 0
    const consumed_at = new Date().toISOString()
    let updated = 0
    for (const id of ids) {
      const info = runSql(
        'UPDATE orchestrator_notices SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL',
        consumed_at,
        id,
      )
      updated += Number(info.changes)
    }
    return updated
  }

  function unconsumeOrchestratorNotices(ids: string[]): number {
    if (ids.length === 0) return 0
    let updated = 0
    for (const id of ids) {
      const info = runSql(
        'UPDATE orchestrator_notices SET consumed_at = NULL WHERE id = ? AND consumed_at IS NOT NULL',
        id,
      )
      updated += Number(info.changes)
    }
    return updated
  }

  function pruneConsumedOrchestratorNoticesForTask(taskId: string): number {
    const info = runSql(
      'DELETE FROM orchestrator_notices WHERE task_id = ? AND consumed_at IS NOT NULL',
      taskId,
    )
    return Number(info.changes)
  }

  function consumePendingNoticesForTask(taskId: string): number {
    const consumed_at = new Date().toISOString()
    const info = runSql(
      'UPDATE orchestrator_notices SET consumed_at = ? WHERE task_id = ? AND consumed_at IS NULL',
      consumed_at,
      taskId,
    )
    return Number(info.changes)
  }

  function listTasksWithUnconsumedNotices(): string[] {
    return allRows(
      'SELECT DISTINCT task_id FROM orchestrator_notices WHERE consumed_at IS NULL',
    ).map((r) => String(r.task_id))
  }

  // Messages
  function listMessages(
    projectId: string,
    limit?: number,
    channel?: MessageChannel,
    taskId?: string | null,
  ): Message[] {
    const conditions: string[] = ['project_id = ?']
    const params: SQLInputValue[] = [projectId]

    if (channel === 'user' || channel === 'agents') {
      conditions.push('channel = ?')
      params.push(channel)
    }
    if (taskId === null) {
      conditions.push('task_id IS NULL')
    } else if (typeof taskId === 'string') {
      conditions.push('task_id = ?')
      params.push(taskId)
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`

    if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
      const rows = allRows(
        `SELECT * FROM (
          SELECT *, rowid AS _rowid FROM messages ${whereClause} ORDER BY created_at DESC, rowid DESC LIMIT ?
        ) ORDER BY created_at ASC, _rowid ASC`,
        ...params,
        Math.floor(limit),
      )
      return rows.map(toMessage)
    }
    return allRows(
      `SELECT * FROM messages ${whereClause} ORDER BY created_at ASC, rowid ASC`,
      ...params,
    ).map(toMessage)
  }

  function hasAgentMessageForRun(
    projectId: string,
    taskId: string | null,
    authorName: string,
    startedAt: string,
    runId?: string | null,
  ): boolean {
    if (taskId === null) {
      const row = runId
        ? getRow(
            `SELECT 1 AS found FROM messages
             WHERE project_id = ? AND task_id IS NULL AND author_type = 'agent'
               AND LOWER(author_name) = LOWER(?) AND (run_id = ? OR created_at >= ?)
             LIMIT 1`,
            projectId,
            authorName,
            runId,
            startedAt,
          )
        : getRow(
            `SELECT 1 AS found FROM messages
             WHERE project_id = ? AND task_id IS NULL AND author_type = 'agent'
               AND LOWER(author_name) = LOWER(?) AND created_at >= ?
             LIMIT 1`,
            projectId,
            authorName,
            startedAt,
          )
      return Boolean(row)
    }
    const row = runId
      ? getRow(
          `SELECT 1 AS found FROM messages
           WHERE project_id = ? AND task_id = ? AND author_type = 'agent'
             AND LOWER(author_name) = LOWER(?) AND (run_id = ? OR created_at >= ?)
           LIMIT 1`,
          projectId,
          taskId,
          authorName,
          runId,
          startedAt,
        )
      : getRow(
          `SELECT 1 AS found FROM messages
           WHERE project_id = ? AND task_id = ? AND author_type = 'agent'
             AND LOWER(author_name) = LOWER(?) AND created_at >= ?
           LIMIT 1`,
          projectId,
          taskId,
          authorName,
          startedAt,
        )
    return Boolean(row)
  }

  function listAgentMessagesForRun(
    projectId: string,
    taskId: string | null,
    authorName: string,
    startedAt: string,
    runId?: string | null,
  ): Message[] {
    if (taskId === null) {
      const rows = runId
        ? allRows(
            `SELECT * FROM messages
             WHERE project_id = ? AND task_id IS NULL AND author_type = 'agent'
               AND LOWER(author_name) = LOWER(?) AND (run_id = ? OR created_at >= ?)
             ORDER BY created_at ASC, rowid ASC`,
            projectId,
            authorName,
            runId,
            startedAt,
          )
        : allRows(
            `SELECT * FROM messages
             WHERE project_id = ? AND task_id IS NULL AND author_type = 'agent'
               AND LOWER(author_name) = LOWER(?) AND created_at >= ?
             ORDER BY created_at ASC, rowid ASC`,
            projectId,
            authorName,
            startedAt,
          )
      return rows.map(toMessage)
    }
    const rows = runId
      ? allRows(
          `SELECT * FROM messages
           WHERE project_id = ? AND task_id = ? AND author_type = 'agent'
             AND LOWER(author_name) = LOWER(?) AND (run_id = ? OR created_at >= ?)
           ORDER BY created_at ASC, rowid ASC`,
          projectId,
          taskId,
          authorName,
          runId,
          startedAt,
        )
      : allRows(
          `SELECT * FROM messages
           WHERE project_id = ? AND task_id = ? AND author_type = 'agent'
             AND LOWER(author_name) = LOWER(?) AND created_at >= ?
           ORDER BY created_at ASC, rowid ASC`,
          projectId,
          taskId,
          authorName,
          startedAt,
        )
    return rows.map(toMessage)
  }

  function getMessage(messageId: string): Message | null {
    const row = getRow('SELECT * FROM messages WHERE id = ?', messageId)
    return row ? toMessage(row) : null
  }

  function createMessage(input: CreateMessageInput): Message {
    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const task_id = input.task_id ?? null
    const run_id = input.run_id ?? null
    const thread_id = input.thread_id ?? null
    const channel: MessageChannel = input.channel === 'agents' ? 'agents' : 'user'
    const event_type = input.event_type ? input.event_type.trim() || null : null
    const mentions = normalizeStringList(
      Array.isArray(input.mentions)
        ? input.mentions.map((m) => (typeof m === 'string' ? m.toLowerCase() : m))
        : undefined,
    )
    const hop_count = Number.isFinite(input.hop_count) ? Math.max(0, Math.floor(input.hop_count!)) : 0

    runSql(
      `INSERT INTO messages
        (id, project_id, task_id, run_id, thread_id, author_type, author_name, body, channel, event_type, mentions, hop_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      task_id,
      run_id,
      thread_id,
      input.author_type,
      input.author_name,
      input.body,
      channel,
      event_type,
      JSON.stringify(mentions),
      hop_count,
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id,
      run_id,
      thread_id,
      author_type: input.author_type,
      author_name: input.author_name,
      body: input.body,
      channel,
      event_type,
      mentions,
      hop_count,
      created_at,
    }
  }

  // Runs
  function listRuns(projectId: string, taskId?: string | null): Run[] {
    if (taskId === null) {
      return allRows(
        'SELECT * FROM runs WHERE project_id = ? AND task_id IS NULL ORDER BY started_at DESC, rowid DESC',
        projectId,
      ).map(toRun)
    }
    if (typeof taskId === 'string') {
      return allRows(
        'SELECT * FROM runs WHERE project_id = ? AND task_id = ? ORDER BY started_at DESC, rowid DESC',
        projectId,
        taskId,
      ).map(toRun)
    }
    return allRows(
      'SELECT * FROM runs WHERE project_id = ? ORDER BY started_at DESC, rowid DESC',
      projectId,
    ).map(toRun)
  }

  function listRunSummaries(projectId: string, taskId?: string | null): Run[] {
    const cols =
      "id, project_id, task_id, agent_id, actor_type, actor_name, trigger_message_id, status, '' AS prompt, '' AS output, error, cost_usd, max_turns_override, max_cost_override_usd, notice_ids_json, started_at, finished_at"
    if (taskId === null) {
      return allRows(
        `SELECT ${cols} FROM runs WHERE project_id = ? AND task_id IS NULL ORDER BY started_at DESC, rowid DESC`,
        projectId,
      ).map(toRun)
    }
    if (typeof taskId === 'string') {
      return allRows(
        `SELECT ${cols} FROM runs WHERE project_id = ? AND task_id = ? ORDER BY started_at DESC, rowid DESC`,
        projectId,
        taskId,
      ).map(toRun)
    }
    return allRows(
      `SELECT ${cols} FROM runs WHERE project_id = ? ORDER BY started_at DESC, rowid DESC`,
      projectId,
    ).map(toRun)
  }

  function getRun(runId: string): Run | null {
    const row = getRow('SELECT * FROM runs WHERE id = ?', runId)
    return row ? toRun(row) : null
  }

  function createRun(input: CreateRunInput): Run {
    const id = crypto.randomUUID()
    const task_id = input.task_id ?? null
    const agent_id = input.agent_id ?? null
    const actor_type: RunActorType = input.actor_type ?? (agent_id ? 'agent' : 'orchestrator')
    const actor_name =
      input.actor_name?.trim() || (actor_type === 'orchestrator' ? 'orchestrator' : '')
    const started_at = input.started_at ?? new Date().toISOString()
    const status: RunStatus = input.status ?? 'queued'
    const trigger_message_id = input.trigger_message_id ?? null
    const output = input.output ?? ''
    const error = input.error ?? null
    const cost_usd = Number.isFinite(input.cost_usd) ? Number(input.cost_usd) : 0
    const max_turns_override =
      input.max_turns_override === undefined || input.max_turns_override === null
        ? null
        : Number(input.max_turns_override)
    const max_cost_override_usd =
      input.max_cost_override_usd === undefined || input.max_cost_override_usd === null
        ? null
        : Number(input.max_cost_override_usd)
    const notice_ids_json = input.notice_ids_json ?? null
    const finished_at = input.finished_at ?? null

    runSql(
      `INSERT INTO runs
        (id, project_id, task_id, agent_id, actor_type, actor_name, trigger_message_id, status, prompt, output, error, cost_usd, max_turns_override, max_cost_override_usd, notice_ids_json, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      task_id,
      agent_id,
      actor_type,
      actor_name,
      trigger_message_id,
      status,
      input.prompt,
      output,
      error,
      cost_usd,
      max_turns_override,
      max_cost_override_usd,
      notice_ids_json,
      started_at,
      finished_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id,
      agent_id,
      actor_type,
      actor_name,
      trigger_message_id,
      status,
      prompt: input.prompt,
      output,
      error,
      cost_usd,
      max_turns_override,
      max_cost_override_usd,
      notice_ids_json,
      started_at,
      finished_at,
    }
  }

  function updateRun(runId: string, input: UpdateRunInput): Run | null {
    const existing = getRun(runId)
    if (!existing) return null

    const nextStatus = input.status ?? existing.status
    const nextPrompt = input.prompt !== undefined ? input.prompt : existing.prompt
    const nextOutput = input.output !== undefined ? input.output : existing.output
    const nextError = input.error !== undefined ? input.error : existing.error
    const nextCostUsd =
      input.cost_usd !== undefined && Number.isFinite(input.cost_usd)
        ? Number(input.cost_usd)
        : existing.cost_usd
    const nextMaxTurnsOverride =
      input.max_turns_override !== undefined
        ? input.max_turns_override
        : existing.max_turns_override
    const nextMaxCostOverrideUsd =
      input.max_cost_override_usd !== undefined
        ? input.max_cost_override_usd
        : existing.max_cost_override_usd
    const nextNoticeIdsJson =
      input.notice_ids_json !== undefined ? input.notice_ids_json : existing.notice_ids_json
    const nextStartedAt = input.started_at ?? existing.started_at
    const nextFinishedAt =
      input.finished_at !== undefined ? input.finished_at : existing.finished_at

    runSql(
      `UPDATE runs
       SET status = ?, prompt = ?, output = ?, error = ?, cost_usd = ?, max_turns_override = ?, max_cost_override_usd = ?, notice_ids_json = ?, started_at = ?, finished_at = ?
       WHERE id = ?`,
      nextStatus,
      nextPrompt,
      nextOutput,
      nextError,
      nextCostUsd,
      nextMaxTurnsOverride,
      nextMaxCostOverrideUsd,
      nextNoticeIdsJson,
      nextStartedAt,
      nextFinishedAt,
      runId,
    )
    return {
      ...existing,
      status: nextStatus,
      prompt: nextPrompt,
      output: nextOutput,
      error: nextError,
      cost_usd: nextCostUsd,
      max_turns_override: nextMaxTurnsOverride,
      max_cost_override_usd: nextMaxCostOverrideUsd,
      notice_ids_json: nextNoticeIdsJson,
      started_at: nextStartedAt,
      finished_at: nextFinishedAt,
    }
  }

  function countOrchestratorRunsForTask(taskId: string): number {
    const row = getRow(
      "SELECT COUNT(*) AS cnt FROM runs WHERE task_id = ? AND actor_type = 'orchestrator'",
      taskId,
    )
    return Number(row?.cnt ?? 0)
  }

  function getLastOrchestratorRunStartedAt(
    taskId: string,
    sessionId?: string | null,
  ): string | null {
    if (!sessionId || !sessionId.trim()) return null
    const row = getRow(
      `SELECT started_at FROM runs
       WHERE task_id = ? AND actor_type = 'orchestrator' AND status = 'completed'
       ORDER BY started_at DESC, rowid DESC
       LIMIT 1`,
      taskId,
    )
    return row && typeof row.started_at === 'string' && row.started_at ? row.started_at : null
  }

  function failRunningRunsOnStartup(): Run[] {
    const stale = allRows("SELECT * FROM runs WHERE status = 'running'").map(toRun)
    if (stale.length === 0) return []
    const finished_at = new Date().toISOString()
    runSql(
      "UPDATE runs SET status = 'failed', error = 'Server restarted while run was in progress', finished_at = ? WHERE status = 'running'",
      finished_at,
    )
    return stale.map((r) => ({
      ...r,
      status: 'failed' as const,
      error: 'Server restarted while run was in progress',
      finished_at,
    }))
  }

  function reconcileStaleStateOnStartup(): {
    runs: Run[]
    agents: Agent[]
    workflows: TaskWorkflow[]
  } {
    const now = new Date().toISOString()
    const runError = 'Server restarted while run was in progress'
    const wfError = 'Server restarted while workflow step was in progress'

    sqlite.exec('BEGIN IMMEDIATE;')
    try {
      const staleRuns = allRows("SELECT * FROM runs WHERE status IN ('running', 'queued')").map(
        toRun,
      )
      if (staleRuns.length > 0) {
        runSql(
          "UPDATE runs SET status = 'failed', error = ?, finished_at = ? WHERE status IN ('running', 'queued')",
          runError,
          now,
        )
      }
      const updatedRuns: Run[] = staleRuns.map((r) => ({
        ...r,
        status: 'failed' as const,
        error: runError,
        finished_at: now,
      }))

      const staleAgents = allRows("SELECT * FROM agents WHERE status = 'running'").map(toAgent)
      if (staleAgents.length > 0) {
        runSql("UPDATE agents SET status = 'idle' WHERE status = 'running'")
      }
      const updatedAgents: Agent[] = staleAgents.map((a) => ({
        ...a,
        status: 'idle' as const,
      }))

      const staleWorkflows = allRows("SELECT * FROM task_workflows WHERE status = 'running'").map(
        toTaskWorkflow,
      )
      const updatedWorkflows: TaskWorkflow[] = staleWorkflows.map((wf) => {
        const nextSteps: TaskWorkflowStepState[] = wf.steps.map((step) =>
          step.status === 'running' ? { ...step, status: 'failed' as const } : step,
        )
        runSql(
          "UPDATE task_workflows SET status = 'paused', last_error = ?, steps = ?, updated_at = ? WHERE id = ?",
          wfError,
          JSON.stringify(nextSteps),
          now,
          wf.id,
        )
        return {
          ...wf,
          status: 'paused' as const,
          last_error: wfError,
          steps: nextSteps,
          updated_at: now,
        }
      })

      sqlite.exec('COMMIT;')
      return {
        runs: updatedRuns,
        agents: updatedAgents,
        workflows: updatedWorkflows,
      }
    } catch (err) {
      sqlite.exec('ROLLBACK;')
      throw err
    }
  }

  function deleteRunsForTask(taskId: string): number {
    const info = runSql('DELETE FROM runs WHERE task_id = ?', taskId)
    return Number(info.changes)
  }

  // Approvals
  function listApprovals(projectId: string, status?: ApprovalStatus): Approval[] {
    if (status === 'pending' || status === 'approved' || status === 'rejected') {
      return allRows(
        `SELECT * FROM approvals
         WHERE project_id = ? AND status = ?
         ORDER BY created_at DESC, rowid DESC`,
        projectId,
        status,
      ).map(toApproval)
    }
    return allRows(
      `SELECT * FROM approvals
       WHERE project_id = ?
       ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC`,
      projectId,
    ).map(toApproval)
  }

  function getApproval(id: string): Approval | null {
    const row = getRow('SELECT * FROM approvals WHERE id = ?', id)
    return row ? toApproval(row) : null
  }

  function createApproval(input: CreateApprovalInput): Approval {
    const title = input.title.trim()
    const brief = input.brief.trim()
    const agent_name = input.agent_name.trim()
    if (!title) throw makeDbError('Approval title is required', 400)
    if (!brief) throw makeDbError('Approval brief is required', 400)
    if (!agent_name) throw makeDbError('Approval agent_name is required', 400)

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const task_id = input.task_id ?? null
    const agent_id = input.agent_id ?? null
    const kind: ApprovalKind =
      input.kind && VALID_APPROVAL_KINDS.has(input.kind) ? input.kind : 'standard'
    const next_agent = input.next_agent?.replace(/^@+/, '').trim() || null
    const next_prompt = input.next_prompt?.trim() || null
    const next_event = input.next_event?.trim() || null
    const workflow_step_index =
      input.workflow_step_index === undefined || input.workflow_step_index === null
        ? null
        : Number(input.workflow_step_index)
    const payload_json = input.payload_json ?? null
    const status: ApprovalStatus = 'pending'

    runSql(
      `INSERT INTO approvals
        (id, project_id, task_id, agent_id, agent_name, kind, title, brief, next_agent, next_prompt, next_event, workflow_step_index, payload_json, status, decision_note, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      id,
      input.project_id,
      task_id,
      agent_id,
      agent_name,
      kind,
      title,
      brief,
      next_agent,
      next_prompt,
      next_event,
      workflow_step_index,
      payload_json,
      status,
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id,
      agent_id,
      agent_name,
      kind,
      title,
      brief,
      next_agent,
      next_prompt,
      next_event,
      workflow_step_index,
      payload_json,
      status,
      decision_note: null,
      created_at,
      decided_at: null,
    }
  }

  function findPendingGuardrailApproval(taskId: string, kind: ApprovalKind): Approval | null {
    const row = getRow(
      "SELECT * FROM approvals WHERE task_id = ? AND kind = ? AND status = 'pending' LIMIT 1",
      taskId,
      kind,
    )
    return row ? toApproval(row) : null
  }

  function linkApprovalToWorkflowStep(approvalId: string, stepIndex: number): Approval | null {
    if (!Number.isInteger(stepIndex) || stepIndex < 0) {
      throw makeDbError('stepIndex must be a non-negative integer', 400)
    }
    const info = runSql(
      'UPDATE approvals SET workflow_step_index = ? WHERE id = ?',
      stepIndex,
      approvalId,
    )
    if (Number(info.changes) === 0) return null
    return getApproval(approvalId)
  }

  function decideApproval(id: string, input: DecideApprovalInput): Approval | null {
    const existing = getApproval(id)
    if (!existing || existing.status !== 'pending') return null
    const decision_note = input.decision_note?.trim() || null
    const decided_at = new Date().toISOString()

    const info = runSql(
      "UPDATE approvals SET status = ?, decision_note = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
      input.status,
      decision_note,
      decided_at,
      id,
    )
    if (Number(info.changes) === 0) return null
    return {
      ...existing,
      status: input.status,
      decision_note,
      decided_at,
    }
  }

  function resolvePendingWorkflowApprovals(
    taskId: string,
    decisionStatus: 'approved' | 'rejected',
    note?: string | null,
  ): Approval[] {
    const pendingRows = allRows(
      `SELECT * FROM approvals
       WHERE task_id = ? AND workflow_step_index IS NOT NULL AND status = 'pending'
       ORDER BY created_at ASC, rowid ASC`,
      taskId,
    )
    if (pendingRows.length === 0) return []
    const decision_note = note?.trim() || null
    const decided_at = new Date().toISOString()
    runSql(
      `UPDATE approvals
       SET status = ?, decision_note = ?, decided_at = ?
       WHERE task_id = ? AND workflow_step_index IS NOT NULL AND status = 'pending'`,
      decisionStatus,
      decision_note,
      decided_at,
      taskId,
    )
    return pendingRows.map((row) => ({
      ...toApproval(row),
      status: decisionStatus,
      decision_note,
      decided_at,
    }))
  }

  // Workflows (Project Templates)
  function listWorkflows(projectId: string): Workflow[] {
    return allRows(
      'SELECT * FROM workflows WHERE project_id = ? ORDER BY created_at ASC, rowid ASC',
      projectId,
    ).map(toWorkflow)
  }

  function getWorkflow(id: string): Workflow | null {
    const row = getRow('SELECT * FROM workflows WHERE id = ?', id)
    return row ? toWorkflow(row) : null
  }

  function getWorkflowByName(projectId: string, name: string): Workflow | null {
    const row = getRow(
      'SELECT * FROM workflows WHERE project_id = ? AND LOWER(name) = LOWER(?)',
      projectId,
      name.trim(),
    )
    return row ? toWorkflow(row) : null
  }

  function createWorkflow(input: CreateWorkflowInput): Workflow {
    const name = input.name.trim()
    if (!name) throw makeDbError('Workflow name is required', 400)
    const existing = getWorkflowByName(input.project_id, name)
    if (existing) {
      throw makeDbError(`Workflow "${name}" already exists in this project`, 409)
    }
    const description = (input.description ?? '').trim()
    const final_orchestrator_review = Boolean(input.final_orchestrator_review)
    const max_loops = validateMaxLoops(input.max_loops)
    const max_cost_usd = validateMaxCostUsd(input.max_cost_usd)
    const steps = normalizeWorkflowStepDefs(input.steps)
    const id = crypto.randomUUID()
    const now = new Date().toISOString()

    runSql(
      `INSERT INTO workflows
        (id, project_id, name, description, final_orchestrator_review, max_loops, max_cost_usd, steps, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      name,
      description,
      final_orchestrator_review ? 1 : 0,
      max_loops,
      max_cost_usd,
      JSON.stringify(steps),
      now,
      now,
    )
    return {
      id,
      project_id: input.project_id,
      name,
      description,
      final_orchestrator_review,
      max_loops,
      max_cost_usd,
      steps,
      created_at: now,
      updated_at: now,
    }
  }

  function updateWorkflow(id: string, input: UpdateWorkflowInput): Workflow | null {
    const existing = getWorkflow(id)
    if (!existing) return null

    const nextName = input.name !== undefined ? input.name.trim() : existing.name
    if (!nextName) throw makeDbError('Workflow name cannot be empty', 400)
    if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
      const collision = getWorkflowByName(existing.project_id, nextName)
      if (collision && collision.id !== existing.id) {
        throw makeDbError(`Workflow "${nextName}" already exists in this project`, 409)
      }
    }
    const nextDescription =
      input.description !== undefined ? input.description.trim() : existing.description
    const nextFinalOrchestratorReview =
      input.final_orchestrator_review !== undefined
        ? Boolean(input.final_orchestrator_review)
        : existing.final_orchestrator_review
    const nextMaxLoops =
      input.max_loops !== undefined ? validateMaxLoops(input.max_loops) : existing.max_loops
    const nextMaxCostUsd =
      input.max_cost_usd !== undefined
        ? validateMaxCostUsd(input.max_cost_usd)
        : existing.max_cost_usd
    const nextSteps =
      input.steps !== undefined ? normalizeWorkflowStepDefs(input.steps) : existing.steps
    const updated_at = new Date().toISOString()

    runSql(
      `UPDATE workflows
       SET name = ?, description = ?, final_orchestrator_review = ?, max_loops = ?, max_cost_usd = ?, steps = ?, updated_at = ?
       WHERE id = ?`,
      nextName,
      nextDescription,
      nextFinalOrchestratorReview ? 1 : 0,
      nextMaxLoops,
      nextMaxCostUsd,
      JSON.stringify(nextSteps),
      updated_at,
      id,
    )
    return {
      ...existing,
      name: nextName,
      description: nextDescription,
      final_orchestrator_review: nextFinalOrchestratorReview,
      max_loops: nextMaxLoops,
      max_cost_usd: nextMaxCostUsd,
      steps: nextSteps,
      updated_at,
    }
  }

  function deleteWorkflow(id: string): boolean {
    const info = runSql('DELETE FROM workflows WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  // Task Workflows (Instances)
  function getTaskWorkflow(taskId: string): TaskWorkflow | null {
    const row = getRow(
      `SELECT * FROM task_workflows
       WHERE task_id = ?
       ORDER BY CASE
                  WHEN status IN ('idle', 'running', 'paused', 'waiting_approval', 'waiting_orchestrator') THEN 0
                  WHEN status = 'queued' THEN 1
                  ELSE 2
                END,
                CASE WHEN status = 'queued' THEN created_at END ASC,
                CASE WHEN status = 'queued' THEN rowid END ASC,
                created_at DESC,
                rowid DESC
       LIMIT 1`,
      taskId,
    )
    return row ? toTaskWorkflow(row) : null
  }

  function getNextQueuedTaskWorkflow(taskId: string): TaskWorkflow | null {
    const row = getRow(
      `SELECT * FROM task_workflows
       WHERE task_id = ? AND status = 'queued'
       ORDER BY created_at ASC, rowid ASC
       LIMIT 1`,
      taskId,
    )
    return row ? toTaskWorkflow(row) : null
  }

  function listWaitingOrchestratorWorkflows(): TaskWorkflow[] {
    return allRows(
      "SELECT * FROM task_workflows WHERE status = 'waiting_orchestrator'",
    ).map(toTaskWorkflow)
  }

  function listTaskWorkflows(taskId: string): TaskWorkflow[] {
    return allRows(
      'SELECT * FROM task_workflows WHERE task_id = ? ORDER BY created_at DESC, rowid DESC',
      taskId,
    ).map(toTaskWorkflow)
  }

  function listProjectTaskWorkflows(projectId: string): TaskWorkflow[] {
    return allRows(
      `SELECT * FROM task_workflows
       WHERE project_id = ?
       ORDER BY CASE
                  WHEN status IN ('idle', 'running', 'paused', 'waiting_approval', 'waiting_orchestrator') THEN 0
                  WHEN status = 'queued' THEN 1
                  ELSE 2
                END,
                CASE WHEN status = 'queued' THEN created_at END ASC,
                CASE WHEN status = 'queued' THEN rowid END ASC,
                created_at DESC,
                rowid DESC`,
      projectId,
    ).map(toTaskWorkflow)
  }

  function getTaskWorkflowById(id: string): TaskWorkflow | null {
    const row = getRow('SELECT * FROM task_workflows WHERE id = ?', id)
    return row ? toTaskWorkflow(row) : null
  }

  function createTaskWorkflow(input: CreateTaskWorkflowInput): TaskWorkflow {
    const name = input.name.trim()
    if (!name) throw makeDbError('Workflow name is required', 400)
    const status: TaskWorkflowStatus =
      input.status && VALID_WORKFLOW_STATUSES.has(input.status) ? input.status : 'idle'
    if (status !== 'queued') {
      const existingActive = getRow(
        `SELECT id FROM task_workflows
         WHERE task_id = ? AND status IN ('idle', 'running', 'paused', 'waiting_approval', 'waiting_orchestrator')
         LIMIT 1`,
        input.task_id,
      )
      if (existingActive) {
        throw makeDbError('Task already has an active workflow', 409)
      }
    }
    const final_orchestrator_review = Boolean(input.final_orchestrator_review)
    const max_loops = validateMaxLoops(input.max_loops)
    const max_cost_usd = validateMaxCostUsd(input.max_cost_usd)
    const steps = normalizeTaskWorkflowSteps(input.steps)
    const current_step_index =
      typeof input.current_step_index === 'number' && Number.isInteger(input.current_step_index)
        ? Math.max(0, input.current_step_index)
        : 0
    const loop_count =
      typeof input.loop_count === 'number' && Number.isInteger(input.loop_count)
        ? Math.max(0, input.loop_count)
        : 0
    const workflow_id = input.workflow_id ?? null
    const last_error = input.last_error ?? null
    const completed_at = input.completed_at ?? null
    const id = crypto.randomUUID()
    const now = new Date().toISOString()

    runSql(
      `INSERT INTO task_workflows
        (id, project_id, task_id, workflow_id, name, final_orchestrator_review, status, current_step_index, loop_count, max_loops, max_cost_usd, steps, last_error, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      input.task_id,
      workflow_id,
      name,
      final_orchestrator_review ? 1 : 0,
      status,
      current_step_index,
      loop_count,
      max_loops,
      max_cost_usd,
      JSON.stringify(steps),
      last_error,
      now,
      now,
      completed_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id: input.task_id,
      workflow_id,
      name,
      final_orchestrator_review,
      status,
      current_step_index,
      loop_count,
      max_loops,
      max_cost_usd,
      steps,
      last_error,
      created_at: now,
      updated_at: now,
      completed_at,
    }
  }

  function updateTaskWorkflow(id: string, input: UpdateTaskWorkflowInput): TaskWorkflow | null {
    const existing = getTaskWorkflowById(id)
    if (!existing) return null

    const nextName = input.name !== undefined ? input.name.trim() : existing.name
    if (!nextName) throw makeDbError('Workflow name cannot be empty', 400)
    const nextFinalOrchestratorReview =
      input.final_orchestrator_review !== undefined
        ? Boolean(input.final_orchestrator_review)
        : existing.final_orchestrator_review
    const nextStatus: TaskWorkflowStatus =
      input.status && VALID_WORKFLOW_STATUSES.has(input.status) ? input.status : existing.status
    const nextStepIndex =
      input.current_step_index !== undefined && Number.isInteger(input.current_step_index)
        ? Math.max(0, input.current_step_index)
        : existing.current_step_index
    const nextLoopCount =
      input.loop_count !== undefined && Number.isInteger(input.loop_count)
        ? Math.max(0, input.loop_count)
        : existing.loop_count
    const nextMaxLoops =
      input.max_loops !== undefined ? validateMaxLoops(input.max_loops) : existing.max_loops
    const nextMaxCostUsd =
      input.max_cost_usd !== undefined
        ? validateMaxCostUsd(input.max_cost_usd)
        : existing.max_cost_usd
    const nextSteps =
      input.steps !== undefined ? normalizeTaskWorkflowSteps(input.steps) : existing.steps
    const nextLastError = input.last_error !== undefined ? input.last_error : existing.last_error
    const nextCompletedAt =
      input.completed_at !== undefined ? input.completed_at : existing.completed_at
    const updated_at = new Date().toISOString()

    runSql(
      `UPDATE task_workflows
       SET name = ?, final_orchestrator_review = ?, status = ?, current_step_index = ?, loop_count = ?, max_loops = ?, max_cost_usd = ?, steps = ?, last_error = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`,
      nextName,
      nextFinalOrchestratorReview ? 1 : 0,
      nextStatus,
      nextStepIndex,
      nextLoopCount,
      nextMaxLoops,
      nextMaxCostUsd,
      JSON.stringify(nextSteps),
      nextLastError,
      updated_at,
      nextCompletedAt,
      id,
    )
    return {
      ...existing,
      name: nextName,
      final_orchestrator_review: nextFinalOrchestratorReview,
      status: nextStatus,
      current_step_index: nextStepIndex,
      loop_count: nextLoopCount,
      max_loops: nextMaxLoops,
      max_cost_usd: nextMaxCostUsd,
      steps: nextSteps,
      last_error: nextLastError,
      updated_at,
      completed_at: nextCompletedAt,
    }
  }

  function deleteTaskWorkflowById(id: string): boolean {
    const info = runSql('DELETE FROM task_workflows WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  function deleteTaskWorkflow(taskId: string): boolean {
    const target = getTaskWorkflow(taskId)
    if (!target) return false
    return deleteTaskWorkflowById(target.id)
  }

  function getTaskTotalCostUsd(taskId: string): number {
    const row = getRow('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE task_id = ?', taskId)
    return Number(row?.total ?? 0)
  }

  function createNotification(input: CreateNotificationInput): Notification | null {
    const title = input.title.trim()
    const body = input.body.trim()
    if (!title) throw makeDbError('Notification title is required', 400)
    if (!VALID_NOTIFICATION_KINDS.has(input.kind)) {
      throw makeDbError(`Invalid notification kind: ${input.kind}`, 400)
    }

    const dedupe_key =
      typeof input.dedupe_key === 'string' && input.dedupe_key.trim()
        ? input.dedupe_key.trim()
        : null

    if (dedupe_key) {
      const existing = getRow('SELECT id FROM notifications WHERE dedupe_key = ? LIMIT 1', dedupe_key)
      if (existing) return null
    }

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const task_id = input.task_id ?? null
    const metadata_json = input.metadata_json ?? null

    runSql(
      `INSERT OR IGNORE INTO notifications
        (id, project_id, task_id, kind, title, body, metadata_json, dedupe_key, read_at, dismissed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      id,
      input.project_id,
      task_id,
      input.kind,
      title,
      body,
      metadata_json,
      dedupe_key,
      created_at,
    )

    const row = getRow('SELECT * FROM notifications WHERE id = ?', id)
    return row ? toNotification(row) : null
  }

  function getNotification(id: string): Notification | null {
    const row = getRow('SELECT * FROM notifications WHERE id = ?', id)
    return row ? toNotification(row) : null
  }

  function listNotifications(opts: ListNotificationsOptions = {}): Notification[] {
    const conditions: string[] = []
    const params: SQLInputValue[] = []
    if (!opts.includeDismissed) {
      conditions.push('dismissed_at IS NULL')
    }
    if (opts.projectId) {
      conditions.push('project_id = ?')
      params.push(opts.projectId)
    }
    if (opts.unreadOnly) {
      conditions.push('read_at IS NULL')
    }
    if (opts.kinds && opts.kinds.length > 0) {
      const placeholders = opts.kinds.map(() => '?').join(', ')
      conditions.push(`kind IN (${placeholders})`)
      params.push(...opts.kinds)
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : 100
    const limit = Math.max(1, Math.min(200, Math.floor(rawLimit)))
    params.push(limit)
    const rows = allRows(
      `SELECT * FROM notifications ${whereClause} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ...params,
    )
    return rows.map(toNotification)
  }

  function getUnreadNotificationCount(projectId?: string): number {
    if (projectId) {
      const row = getRow(
        'SELECT COUNT(*) AS count FROM notifications WHERE dismissed_at IS NULL AND read_at IS NULL AND project_id = ?',
        projectId,
      )
      return Number(row?.count ?? 0)
    }
    const row = getRow(
      'SELECT COUNT(*) AS count FROM notifications WHERE dismissed_at IS NULL AND read_at IS NULL',
    )
    return Number(row?.count ?? 0)
  }

  function markNotificationRead(id: string, read = true): Notification | null {
    const existing = getNotification(id)
    if (!existing) return null
    const read_at = read ? (existing.read_at ?? new Date().toISOString()) : null
    runSql('UPDATE notifications SET read_at = ? WHERE id = ?', read_at, id)
    return getNotification(id)
  }

  function markAllNotificationsRead(projectId?: string, kinds?: NotificationKind[]): number {
    const now = new Date().toISOString()
    const conditions = ['dismissed_at IS NULL', 'read_at IS NULL']
    const params: SQLInputValue[] = [now]
    if (projectId) {
      conditions.push('project_id = ?')
      params.push(projectId)
    }
    if (kinds && kinds.length > 0) {
      const placeholders = kinds.map(() => '?').join(', ')
      conditions.push(`kind IN (${placeholders})`)
      params.push(...kinds)
    }
    const info = runSql(
      `UPDATE notifications SET read_at = ? WHERE ${conditions.join(' AND ')}`,
      ...params,
    )
    return Number(info.changes)
  }

  function markTaskNotificationsRead(taskId: string, kinds?: NotificationKind[]): number {
    const now = new Date().toISOString()
    if (kinds && kinds.length > 0) {
      const placeholders = kinds.map(() => '?').join(', ')
      const info = runSql(
        `UPDATE notifications SET read_at = ? WHERE dismissed_at IS NULL AND read_at IS NULL AND task_id = ? AND kind IN (${placeholders})`,
        now,
        taskId,
        ...kinds,
      )
      return Number(info.changes)
    }
    const info = runSql(
      'UPDATE notifications SET read_at = ? WHERE dismissed_at IS NULL AND read_at IS NULL AND task_id = ?',
      now,
      taskId,
    )
    return Number(info.changes)
  }

  function dismissNotification(id: string): Notification | null {
    const existing = getNotification(id)
    if (!existing) return null
    const now = new Date().toISOString()
    runSql(
      'UPDATE notifications SET dismissed_at = ?, read_at = COALESCE(read_at, ?) WHERE id = ?',
      now,
      now,
      id,
    )
    return getNotification(id)
  }

  function clearNotifications(projectId?: string, kinds?: NotificationKind[]): number {
    const now = new Date().toISOString()
    const conditions = ['dismissed_at IS NULL']
    const params: SQLInputValue[] = [now, now]
    if (projectId) {
      conditions.push('project_id = ?')
      params.push(projectId)
    }
    if (kinds && kinds.length > 0) {
      const placeholders = kinds.map(() => '?').join(', ')
      conditions.push(`kind IN (${placeholders})`)
      params.push(...kinds)
    }
    const info = runSql(
      `UPDATE notifications SET dismissed_at = ?, read_at = COALESCE(read_at, ?) WHERE ${conditions.join(' AND ')}`,
      ...params,
    )
    return Number(info.changes)
  }

  function close(): void {
    stmtCache.clear()
    sqlite.close()
  }

  return {
    dbPath: resolvedPath,
    close,
    listProjects,
    getProject,
    createProject,
    updateProject,
    deleteProject,
    resetProjectData,
    listAgents,
    getAgent,
    getAgentByName,
    createAgent,
    updateAgent,
    deleteAgent,
    listMemories,
    listProjectMemories,
    listAgentMemories,
    getMemory,
    createMemory,
    updateMemory,
    upsertMemory,
    deleteMemory,
    listTasks,
    getTask,
    createTask,
    updateTask,
    markTaskPrCommentsSeen,
    updateTaskPrWatcherState,
    deleteTask,
    getTaskSession,
    listTaskSessions,
    listProjectTaskSessions,
    upsertTaskSession,
    updateTaskSessionCost,
    deleteTaskSession,
    deleteTaskSessionsForTask,
    listTaskMemories,
    getTaskMemoryByKey,
    upsertTaskMemory,
    deleteTaskMemory,
    listTaskArtifacts,
    getTaskArtifact,
    createTaskArtifact,
    deleteTaskArtifact,
    enqueueOrchestratorNotice,
    listUnconsumedOrchestratorNotices,
    markOrchestratorNoticesConsumed,
    unconsumeOrchestratorNotices,
    pruneConsumedOrchestratorNoticesForTask,
    consumePendingNoticesForTask,
    listTasksWithUnconsumedNotices,
    listMessages,
    hasAgentMessageForRun,
    listAgentMessagesForRun,
    getMessage,
    createMessage,
    listRuns,
    listRunSummaries,
    getRun,
    createRun,
    updateRun,
    countOrchestratorRunsForTask,
    getLastOrchestratorRunStartedAt,
    deleteRunsForTask,
    failRunningRunsOnStartup,
    reconcileStaleStateOnStartup,
    listApprovals,
    getApproval,
    createApproval,
    findPendingGuardrailApproval,
    linkApprovalToWorkflowStep,
    decideApproval,
    resolvePendingWorkflowApprovals,
    listWorkflows,
    getWorkflow,
    getWorkflowByName,
    createWorkflow,
    updateWorkflow,
    deleteWorkflow,
    getTaskWorkflow,
    getNextQueuedTaskWorkflow,
    listWaitingOrchestratorWorkflows,
    listTaskWorkflows,
    listProjectTaskWorkflows,
    getTaskWorkflowById,
    createTaskWorkflow,
    updateTaskWorkflow,
    deleteTaskWorkflow,
    deleteTaskWorkflowById,
    getTaskTotalCostUsd,
    createNotification,
    getNotification,
    listNotifications,
    getUnreadNotificationCount,
    markNotificationRead,
    markAllNotificationsRead,
    markTaskNotificationsRead,
    dismissNotification,
    clearNotifications,
  }
}

export type OwleryDb = ReturnType<typeof createDb>
