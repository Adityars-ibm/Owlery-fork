export type AgentStatus = 'idle' | 'running' | 'paused'
export type MessageAuthorType = 'user' | 'agent' | 'system'
export type AuthorType = MessageAuthorType
export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export type TaskStatus = 'open' | 'done'
export type ApprovalStatus = 'pending' | 'approved' | 'rejected'
export type WorkflowStepGate = 'auto' | 'approval'
export type WorkflowStepType = 'agent' | 'command'
export type WorkflowCommandOnFail = 'pause' | 'send_back'
export type TaskWorkflowStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'paused'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
export type TaskWorkflowStepStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'skipped'
export type ApprovalKind = 'standard' | 'guardrail_budget' | 'workflow_proposal'

export type NotificationKind =
  | 'pr_merged'
  | 'pr_closed'
  | 'pr_ci_failed'
  | 'pr_changes_requested'
  | 'pr_comment'
  | 'pr_review_requested'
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

export type AppNotification = Notification

export interface WorkflowStepDef {
  type?: WorkflowStepType
  agent: string
  instruction?: string
  command?: string
  timeout_sec?: number
  on_fail?: WorkflowCommandOnFail
  save_artifact?: boolean
  gate: WorkflowStepGate
  ephemeral?: boolean
  role_prompt?: string
  fresh_session?: boolean
}

export interface Workflow {
  id: string
  project_id: string
  name: string
  description: string
  max_loops: number
  max_cost_usd: number | null
  steps: WorkflowStepDef[]
  created_at: string
  updated_at: string
}

export interface TaskWorkflowStepState extends WorkflowStepDef {
  status: TaskWorkflowStepStatus
  run_id?: string | null
  summary?: string | null
  attempts: number
  exit_code?: number | null
  duration_ms?: number | null
  artifact_id?: string | null
}

export interface TaskWorkflow {
  id: string
  project_id: string
  task_id: string
  workflow_id: string | null
  name: string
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

export interface Project {
  id: string
  name: string
  path: string
  description: string
  github_issues_repo: string | null
  github_queue_limit: number | null
  worktree_setup_command: string | null
  ci_auto_fix_enabled: boolean
  ci_auto_fix_max_attempts: number
  ci_log_command: string | null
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
  run_id?: string | null
  thread_id: string | null
  author_type: MessageAuthorType
  author_name: string
  body: string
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
  actor_name: string
  trigger_message_id: string | null
  status: RunStatus
  prompt: string
  output: string
  error: string | null
  cost_usd: number
  max_turns_override: number | null
  max_cost_override_usd: number | null
  started_at: string
  finished_at: string | null
}

export interface TaskSession {
  task_id: string
  agent_id: string
  bob_session_id: string
  cumulative_cost_usd: number
  last_pr_head_sha: string | null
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
  max_cost_usd: number | null
  created_at: string
  closed_at: string | null
  sessions?: TaskSession[]
  workflow?: TaskWorkflow | null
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

export interface ResetProjectOptions {
  includeAgentsAndWorkflows?: boolean
}

export interface ResetProjectDeletedCounts {
  tasks: number
  task_workflows: number
  task_sessions: number
  messages: number
  runs: number
  approvals: number
  memories: number
  agents: number
  workflows: number
}
