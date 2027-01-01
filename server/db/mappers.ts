import type {
  Agent,
  AgentStatus,
  Approval,
  ApprovalKind,
  ApprovalStatus,
  Memory,
  Message,
  MessageAuthorType,
  Notification,
  NotificationKind,
  Project,
  Run,
  RunStatus,
  Task,
  TaskArtifact,
  TaskArtifactSummary,
  TaskSession,
  TaskStatus,
  TaskWorkflow,
  TaskWorkflowStatus,
  Workflow,
} from '../../shared/types/domain.ts'
import type {
  ProjectRunConfig,
  RunConfigKind,
  TaskProcess,
  TaskProcessStatus,
} from '../../shared/types/processes.ts'
import {
  CI_AUTO_FIX_MAX_ATTEMPTS_DEFAULT,
  CI_AUTO_FIX_MAX_ATTEMPTS_MAX,
  CI_AUTO_FIX_MAX_ATTEMPTS_MIN,
  GITHUB_QUEUE_LIMIT_MAX,
  GITHUB_QUEUE_LIMIT_MIN,
  VALID_APPROVAL_KINDS,
  VALID_NOTIFICATION_KINDS,
  VALID_WORKFLOW_STATUSES,
  parseJsonNumberRecord,
  parseJsonStringArray,
  parseJsonStringRecord,
  parseTaskWorkflowStepsJson,
  parseWorkflowStepDefsJson,
} from './connection.ts'

export function toProject(row: Record<string, unknown>): Project {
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
  const ci_auto_fix_enabled = Boolean(row.ci_auto_fix_enabled)
  const rawMaxAttempts =
    row.ci_auto_fix_max_attempts === null || row.ci_auto_fix_max_attempts === undefined
      ? CI_AUTO_FIX_MAX_ATTEMPTS_DEFAULT
      : Number(row.ci_auto_fix_max_attempts)
  const ci_auto_fix_max_attempts = Number.isInteger(rawMaxAttempts)
    ? Math.min(CI_AUTO_FIX_MAX_ATTEMPTS_MAX, Math.max(CI_AUTO_FIX_MAX_ATTEMPTS_MIN, rawMaxAttempts))
    : CI_AUTO_FIX_MAX_ATTEMPTS_DEFAULT
  const ci_log_command =
    typeof row.ci_log_command === 'string' && row.ci_log_command.trim()
      ? row.ci_log_command.trim()
      : null
  return {
    id: String(row.id),
    name: String(row.name),
    path: String(row.path),
    description: String(row.description ?? ''),
    github_issues_repo: rawIssuesRepo,
    github_queue_limit,
    worktree_setup_command,
    ci_auto_fix_enabled,
    ci_auto_fix_max_attempts,
    ci_log_command,
    created_at: String(row.created_at),
  }
}

export function toAgent(row: Record<string, unknown>): Agent {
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

export function toMemory(row: Record<string, unknown>): Memory {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    agent_id: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
    key: String(row.key),
    content: String(row.content),
    updated_at: String(row.updated_at),
  }
}

export function toMessage(row: Record<string, unknown>): Message {
  const rawAuthorType = String(row.author_type)
  const author_type: MessageAuthorType =
    rawAuthorType === 'agent' || rawAuthorType === 'system' ? rawAuthorType : 'user'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    run_id: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
    thread_id: row.thread_id === null || row.thread_id === undefined ? null : String(row.thread_id),
    author_type,
    author_name: String(row.author_name),
    body: String(row.body),
    event_type:
      row.event_type === null || row.event_type === undefined ? null : String(row.event_type),
    mentions: parseJsonStringArray(row.mentions),
    hop_count: Number(row.hop_count ?? 0),
    created_at: String(row.created_at),
  }
}

export function toRun(row: Record<string, unknown>): Run {
  const rawStatus = String(row.status)
  const status: RunStatus =
    rawStatus === 'running' ||
    rawStatus === 'completed' ||
    rawStatus === 'failed' ||
    rawStatus === 'cancelled'
      ? rawStatus
      : 'queued'
  const agent_id =
    row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id)
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    agent_id,
    actor_name: typeof row.actor_name === 'string' ? row.actor_name : '',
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
    started_at: String(row.started_at),
    finished_at:
      row.finished_at === null || row.finished_at === undefined ? null : String(row.finished_at),
  }
}

export function toTaskArtifactSummary(row: Record<string, unknown>): TaskArtifactSummary {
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

export function toTaskArtifact(row: Record<string, unknown>): TaskArtifact {
  return {
    ...toTaskArtifactSummary(row),
    content: String(row.content ?? ''),
  }
}

export function toNotification(row: Record<string, unknown>): Notification {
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

export function toWorkflow(row: Record<string, unknown>): Workflow {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    name: String(row.name),
    description: String(row.description ?? ''),
    max_loops: Number(row.max_loops ?? 2),
    max_cost_usd:
      row.max_cost_usd === null || row.max_cost_usd === undefined ? null : Number(row.max_cost_usd),
    steps: parseWorkflowStepDefsJson(row.steps),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  }
}

export function toTaskWorkflow(row: Record<string, unknown>): TaskWorkflow {
  const rawStatus = String(row.status)
  const status: TaskWorkflowStatus = VALID_WORKFLOW_STATUSES.has(rawStatus as TaskWorkflowStatus)
    ? (rawStatus as TaskWorkflowStatus)
    : rawStatus.startsWith('waiting_')
      ? 'paused'
      : 'idle'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: String(row.task_id),
    workflow_id:
      row.workflow_id === null || row.workflow_id === undefined ? null : String(row.workflow_id),
    name: String(row.name),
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

export function toTask(row: Record<string, unknown>): Task {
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
    max_cost_usd:
      row.max_cost_usd === null || row.max_cost_usd === undefined
        ? null
        : Number(row.max_cost_usd),
    created_at: String(row.created_at),
    closed_at: row.closed_at === null || row.closed_at === undefined ? null : String(row.closed_at),
  }
}

export function toTaskSession(row: Record<string, unknown>): TaskSession {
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

export function toApproval(row: Record<string, unknown>): Approval {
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

export function toProjectRunConfig(row: Record<string, unknown>): ProjectRunConfig {
  const rawKind = String(row.kind ?? 'service')
  const kind: RunConfigKind = rawKind === 'script' ? 'script' : 'service'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    name: String(row.name),
    kind,
    command: String(row.command),
    cwd_rel: String(row.cwd_rel ?? ''),
    env: parseJsonStringRecord(row.env_json),
    env_file: row.env_file === null || row.env_file === undefined ? null : String(row.env_file),
    port_names: parseJsonStringArray(row.port_names_json),
    url_template:
      row.url_template === null || row.url_template === undefined
        ? null
        : String(row.url_template),
    ready_pattern:
      row.ready_pattern === null || row.ready_pattern === undefined
        ? null
        : String(row.ready_pattern),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  }
}

export function toTaskProcess(row: Record<string, unknown>): TaskProcess {
  const rawKind = String(row.kind ?? 'service')
  const kind: RunConfigKind = rawKind === 'script' ? 'script' : 'service'
  const rawStatus = String(row.status ?? 'starting')
  const status: TaskProcessStatus =
    rawStatus === 'running' ||
    rawStatus === 'exited' ||
    rawStatus === 'failed' ||
    rawStatus === 'stopped'
      ? rawStatus
      : 'starting'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: String(row.task_id),
    config_id:
      row.config_id === null || row.config_id === undefined ? null : String(row.config_id),
    name: String(row.name),
    kind,
    command: String(row.command),
    cwd: String(row.cwd),
    started_by: String(row.started_by ?? 'user'),
    status,
    pid: row.pid === null || row.pid === undefined ? null : Number(row.pid),
    exit_code:
      row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
    signal: row.signal === null || row.signal === undefined ? null : String(row.signal),
    ports: parseJsonNumberRecord(row.ports_json),
    urls: parseJsonStringArray(row.urls_json),
    log_path: String(row.log_path),
    log_truncated: Boolean(row.log_truncated),
    started_at: String(row.started_at),
    ended_at: row.ended_at === null || row.ended_at === undefined ? null : String(row.ended_at),
  }
}

