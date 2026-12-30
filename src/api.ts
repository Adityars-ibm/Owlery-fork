export interface Project {
  id: string;
  name: string;
  path: string;
  description: string;
  github_issues_repo?: string | null;
  github_queue_limit?: number | null;
  worktree_setup_command?: string | null;
  created_at: string;
}

export type AgentStatus = 'idle' | 'running' | 'paused';

export interface Agent {
  id: string;
  project_id: string;
  name: string;
  role_prompt: string;
  subscriptions: string[];
  status: AgentStatus;
  max_turns: number | null;
  max_cost_usd: number | null;
  allow_mcp: boolean;
  bob_session_id: string | null;
  created_at: string;
}

export interface Memory {
  id: string;
  project_id: string;
  agent_id: string | null;
  key: string;
  content: string;
  updated_at: string;
}

export type AuthorType = 'user' | 'agent' | 'system';

export type MessageChannel = 'user' | 'agents';

export type TaskStatus = 'open' | 'done';

export interface TaskSession {
  task_id: string;
  agent_id: string;
  bob_session_id: string;
  cumulative_cost_usd?: number;
  updated_at: string;
}

export type TaskMemorySourceType = 'orchestrator' | 'worker' | 'user';

export interface TaskMemory {
  id: string;
  project_id: string;
  task_id: string;
  key: string;
  content: string;
  source_type: TaskMemorySourceType;
  source_name: string;
  updated_at: string;
}

export interface UpsertTaskMemoryInput {
  key: string;
  content: string;
  source_type?: TaskMemorySourceType;
  source_name?: string;
}

export interface TaskArtifactSummary {
  id: string;
  task_id: string;
  project_id: string;
  artifact_id: string | null;
  title: string;
  description: string;
  media_type: string;
  is_base64: boolean;
  size_bytes: number;
  agent_name: string | null;
  run_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskArtifact extends TaskArtifactSummary {
  content: string;
}

export interface Task {
  id: string;
  project_id: string;
  title: string;
  description: string;
  scope: string;
  status: TaskStatus;
  branch_name: string | null;
  worktree_path: string | null;
  pr_url: string | null;
  pr_comments_seen_at?: string | null;
  source_url?: string | null;
  orchestrator_session_id?: string | null;
  max_cost_usd?: number | null;
  max_consecutive_wakes?: number;
  consecutive_wakes?: number;
  created_at: string;
  closed_at: string | null;
  sessions?: TaskSession[];
  workflow?: TaskWorkflow | null;
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  scope?: string;
  source_url?: string | null;
  pr_url?: string | null;
  branch_name?: string | null;
  max_cost_usd?: number | null;
  max_consecutive_wakes?: number;
  createWorktree?: boolean;
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  scope?: string;
  status?: TaskStatus;
  pr_url?: string | null;
  source_url?: string | null;
  max_cost_usd?: number | null;
  max_consecutive_wakes?: number;
}

export type WorkflowStepGate = 'auto' | 'approval' | 'orchestrator';

export interface WorkflowStepDef {
  agent: string;
  instruction?: string;
  gate: WorkflowStepGate;
}

export interface Workflow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  final_orchestrator_review: boolean;
  max_loops: number;
  max_cost_usd: number | null;
  steps: WorkflowStepDef[];
  created_at: string;
  updated_at: string;
}

export type TaskWorkflowStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'paused'
  | 'waiting_approval'
  | 'waiting_orchestrator'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TaskWorkflowStepStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'waiting_orchestrator'
  | 'completed'
  | 'failed'
  | 'skipped';

export interface TaskWorkflowStepState {
  agent: string;
  instruction?: string;
  gate: WorkflowStepGate;
  status: TaskWorkflowStepStatus;
  run_id?: string | null;
  summary?: string | null;
  attempts: number;
}

export interface TaskWorkflow {
  id: string;
  project_id: string;
  task_id: string;
  workflow_id: string | null;
  name: string;
  final_orchestrator_review: boolean;
  status: TaskWorkflowStatus;
  current_step_index: number;
  loop_count: number;
  max_loops: number;
  max_cost_usd: number | null;
  steps: TaskWorkflowStepState[];
  last_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface CreateWorkflowInput {
  name: string;
  description?: string;
  final_orchestrator_review?: boolean;
  max_loops?: number;
  max_cost_usd?: number | null;
  steps: WorkflowStepDef[];
}

export interface UpdateWorkflowInput {
  name?: string;
  description?: string;
  final_orchestrator_review?: boolean;
  max_loops?: number;
  max_cost_usd?: number | null;
  steps?: WorkflowStepDef[];
}

export interface AttachTaskWorkflowInput {
  workflow_id?: string;
  name?: string;
  description?: string;
  final_orchestrator_review?: boolean;
  max_loops?: number;
  max_cost_usd?: number | null;
  steps?: WorkflowStepDef[];
  save_as_template?: boolean;
  initial_prompt?: string;
  auto_start?: boolean;
  queue?: boolean;
}

export interface CompleteTaskInput {
  summary?: string;
  saveToMemory?: boolean;
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';
export type ApprovalKind = 'standard' | 'guardrail_budget' | 'guardrail_wakes';

export interface Approval {
  id: string;
  project_id: string;
  task_id: string | null;
  agent_id: string | null;
  agent_name: string;
  kind?: ApprovalKind;
  title: string;
  brief: string;
  next_agent: string | null;
  next_prompt: string | null;
  next_event: string | null;
  workflow_step_index?: number | null;
  status: ApprovalStatus;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface DecideApprovalInput {
  decision: 'approved' | 'rejected';
  action?: 'skip' | 'dismiss';
  note?: string;
  new_max_cost_usd?: number;
  unlimited?: boolean;
}

export interface Message {
  id: string;
  project_id: string;
  task_id: string | null;
  thread_id: string | null;
  channel: MessageChannel;
  author_type: AuthorType;
  author_name: string;
  body: string;
  event_type: string | null;
  mentions: string[];
  hop_count: number;
  run_id?: string | null;
  created_at: string;
}

export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type RunActorType = 'agent' | 'orchestrator';

export interface Run {
  id: string;
  project_id: string;
  task_id: string | null;
  agent_id: string | null;
  actor_type?: RunActorType;
  actor_name?: string;
  trigger_message_id: string | null;
  status: RunStatus;
  prompt: string;
  output: string;
  error: string | null;
  cost_usd: number;
  max_turns_override?: number | null;
  max_cost_override_usd?: number | null;
  started_at: string;
  finished_at: string | null;
}

export interface TaskGitFile {
  status: string;
  path: string;
}

export interface TaskGitStatus {
  isGitRepo: boolean;
  branch: string | null;
  worktreePath: string | null;
  changedFiles: TaskGitFile[];
  diffStat: string;
  unpushedCommits?: number;
  hasUncommittedChanges?: boolean;
}

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  author: string;
  labels: string[];
  updatedAt: string;
}

export interface GitHubPullRequest {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  author: string;
  reviewDecision: string | null;
  updatedAt: string;
  ciSummary?: CiSummary;
  failedCheckCount?: number;
  pendingCheckCount?: number;
  mergeable?: string | null;
}

export interface GitHubListResult<T> {
  available: boolean;
  items: T[];
  repo?: string | null;
  error?: string;
}

export interface GitHubQueueSnapshot {
  projectId: string;
  available: boolean;
  issues: GitHubIssue[];
  prs: GitHubPullRequest[];
  myPrs?: GitHubPullRequest[];
  syncedAt: string | null;
  error: string | null;
  repo: string | null;
}

export interface PrCheck {
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
}

export interface PrReview {
  id: string;
  author: string;
  state: string;
  body: string;
  submittedAt: string;
}

export type PrCommentKind = 'comment' | 'review' | 'inline';

export interface PrCommentSummary {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url: string | null;
  kind: PrCommentKind;
}

export type CiSummary = 'passing' | 'failing' | 'pending' | 'none';

export interface PrStatusSnapshot {
  url: string;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  mergeable: string | null;
  reviewDecision: string | null;
  headRefName: string;
  baseRefName: string;
  author?: string;
  isOwnPr?: boolean | null;
  ciSummary: CiSummary;
  checks: PrCheck[];
  failedChecks: PrCheck[];
  pendingChecks: PrCheck[];
  reviews: PrReview[];
  latestFeedback: string | null;
  fetchedAt: string;
  error?: string | null;
  comments?: PrCommentSummary[];
  unaddressedCommentCount?: number;
  unaddressedComments?: PrCommentSummary[];
  latestUnaddressedComment?: PrCommentSummary | null;
}

export interface Health {
  ok: boolean;
  bobAvailable: boolean;
  platform?: string;
  native_folder_picker?: boolean;
}

export interface PublicUserProfile {
  handle: string | null;
  display_name: string;
  relay_url: string | null;
  has_relay_token: boolean;
  token_preview: string | null;
  registered_at: string | null;
  updated_at: string | null;
  configured: boolean;
  env_locked: boolean;
}

export interface SuggestedIdentity {
  handle: string;
  display_name: string;
}

export interface UserProfileResponse {
  profile: PublicUserProfile;
  suggested: SuggestedIdentity;
}

export interface VerifyRelayResult {
  ok: boolean;
  connected: boolean;
  handle: string | null;
  display_name: string | null;
  relay_url: string | null;
  error: string | null;
}

export interface UpdateUserProfileInput {
  display_name?: string;
  handle?: string;
}

export interface RegisterUserProfileInput {
  relay_url: string;
  handle: string;
  display_name?: string;
}

export interface ConnectRelayProfileInput {
  relay_url: string;
  relay_token: string;
  display_name?: string;
}

export interface BrowseFolderEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface BrowseFolderResult {
  path: string;
  parent: string | null;
  dirs: BrowseFolderEntry[];
}

export interface PickFolderResult {
  path: string | null;
  cancelled: boolean;
}

export type SseEvent =
  | {
      type: 'task_artifact_created';
      projectId: string;
      taskId: string;
      artifact: TaskArtifactSummary;
      payload?: unknown;
    }
  | {
      type: 'task_artifact_deleted';
      projectId: string;
      taskId: string;
      artifactId: string;
      payload?: unknown;
    }
  | {
      type: string;
      projectId: string | null;
      payload?: unknown;
    };

export interface CreateProjectInput {
  name: string;
  path: string;
  description?: string;
  github_issues_repo?: string | null;
  github_queue_limit?: number | null;
  worktree_setup_command?: string | null;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  github_issues_repo?: string | null;
  github_queue_limit?: number | null;
  worktree_setup_command?: string | null;
}

export interface ResetProjectOptions {
  includeAgentsAndWorkflows?: boolean;
}

export interface ResetProjectDeletedCounts {
  tasks: number;
  task_workflows: number;
  task_sessions: number;
  task_memories: number;
  orchestrator_notices: number;
  messages: number;
  runs: number;
  approvals: number;
  memories: number;
  agents: number;
  workflows: number;
}

export interface ResetProjectResult {
  ok: true;
  project: Project;
  deleted: ResetProjectDeletedCounts;
}

export interface CreateAgentInput {
  name: string;
  role_prompt: string;
  subscriptions?: string[];
  max_turns?: number | null;
  max_cost_usd?: number | null;
  allow_mcp?: boolean;
}

export interface UpdateAgentInput {
  name?: string;
  role_prompt?: string;
  subscriptions?: string[];
  status?: AgentStatus;
  max_turns?: number | null;
  max_cost_usd?: number | null;
  allow_mcp?: boolean;
  bob_session_id?: string | null;
}

export interface PostMessageInput {
  body: string;
  task_id?: string | null;
  channel?: MessageChannel;
  author_type?: AuthorType;
  author_name?: string;
  event_type?: string | null;
  thread_id?: string | null;
  hop_count?: number;
}

export interface CreateMemoryInput {
  key: string;
  content: string;
  agent_id?: string | null;
}

export interface UpdateMemoryInput {
  key?: string;
  content?: string;
  agent_id?: string | null;
}

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    ...init,
    headers,
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string; message?: string };
      if (data.error) {
        message = data.error;
      } else if (data.message) {
        message = data.message;
      }
    } catch {
      const text = await res.text().catch(() => '');
      if (text.trim()) {
        message = text.trim();
      }
    }
    throw new ApiError(res.status, message);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  if (!text) {
    return undefined as T;
  }
  return JSON.parse(text) as T;
}

export interface NotificationListResponse {
  notifications: AppNotification[];
  unreadCount: number;
}

export type NotificationKind =
  | 'pr_merged'
  | 'pr_closed'
  | 'pr_ci_failed'
  | 'pr_changes_requested'
  | 'pr_comment'
  | 'approval_requested'
  | 'run_completed'
  | 'run_failed';

export interface AppNotification {
  id: string;
  project_id: string;
  task_id: string | null;
  kind: NotificationKind;
  title: string;
  body: string;
  metadata_json: string | null;
  dedupe_key: string | null;
  read_at: string | null;
  dismissed_at: string | null;
  created_at: string;
}

export function fetchNotifications(opts?: {
  projectId?: string;
  unreadOnly?: boolean;
  limit?: number;
}): Promise<NotificationListResponse> {
  const params = new URLSearchParams();
  if (opts?.projectId) params.set('projectId', opts.projectId);
  if (opts?.unreadOnly) params.set('unreadOnly', 'true');
  if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return apiFetch<NotificationListResponse>(
    qs ? `/api/notifications?${qs}` : '/api/notifications'
  );
}

export function markNotificationRead(id: string, read = true): Promise<AppNotification> {
  return apiFetch<AppNotification>(`/api/notifications/${encodeURIComponent(id)}/read`, {
    method: 'POST',
    body: JSON.stringify({ read }),
  });
}

export function markAllNotificationsRead(
  projectId?: string,
  kinds?: NotificationKind[]
): Promise<{ updated: number }> {
  const body: { projectId?: string; kinds?: NotificationKind[] } = {};
  if (projectId) body.projectId = projectId;
  if (kinds && kinds.length > 0) body.kinds = kinds;
  return apiFetch<{ updated: number }>('/api/notifications/read-all', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function dismissNotification(id: string): Promise<{ ok: boolean; id: string }> {
  return apiFetch<{ ok: boolean; id: string }>(
    `/api/notifications/${encodeURIComponent(id)}/dismiss`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  );
}

export function clearNotifications(
  projectId?: string,
  kinds?: NotificationKind[]
): Promise<{ cleared: number }> {
  const body: { projectId?: string; kinds?: NotificationKind[] } = {};
  if (projectId) body.projectId = projectId;
  if (kinds && kinds.length > 0) body.kinds = kinds;
  return apiFetch<{ cleared: number }>('/api/notifications/clear', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function getHealth(): Promise<Health> {
  return apiFetch<Health>('/api/health');
}

export function getUserProfile(): Promise<UserProfileResponse> {
  return apiFetch<UserProfileResponse>('/api/profile');
}

export function updateUserProfile(
  input: UpdateUserProfileInput
): Promise<{ profile: PublicUserProfile }> {
  return apiFetch<{ profile: PublicUserProfile }>('/api/profile', {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function registerUserProfile(
  input: RegisterUserProfileInput
): Promise<{ profile: PublicUserProfile }> {
  return apiFetch<{ profile: PublicUserProfile }>('/api/profile/register', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function connectRelayProfile(
  input: ConnectRelayProfileInput
): Promise<{ profile: PublicUserProfile }> {
  return apiFetch<{ profile: PublicUserProfile }>('/api/profile/connect', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function verifyRelayProfile(): Promise<VerifyRelayResult> {
  return apiFetch<VerifyRelayResult>('/api/profile/verify', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function disconnectRelayProfile(): Promise<{ profile: PublicUserProfile }> {
  return apiFetch<{ profile: PublicUserProfile }>('/api/profile/relay', {
    method: 'DELETE',
  });
}

export function pickFolder(): Promise<PickFolderResult> {
  return apiFetch<PickFolderResult>('/api/fs/pick-folder', {
    method: 'POST',
  });
}

export function browseFolders(path?: string, query?: string): Promise<BrowseFolderResult> {
  const params = new URLSearchParams();
  if (path && path.trim()) {
    params.set('path', path.trim());
  }
  if (query && query.trim()) {
    params.set('query', query.trim());
  }
  const qs = params.toString();
  return apiFetch<BrowseFolderResult>(qs ? `/api/fs/browse?${qs}` : '/api/fs/browse');
}

export function listProjects(): Promise<Project[]> {
  return apiFetch<Project[]>('/api/projects');
}

export function createProject(input: CreateProjectInput): Promise<Project> {
  return apiFetch<Project>('/api/projects', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateProject(id: string, input: UpdateProjectInput): Promise<Project> {
  return apiFetch<Project>(`/api/projects/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function deleteProject(id: string): Promise<void> {
  return apiFetch<void>(`/api/projects/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function resetProject(
  id: string,
  input?: ResetProjectOptions
): Promise<ResetProjectResult> {
  return apiFetch<ResetProjectResult>(`/api/projects/${encodeURIComponent(id)}/reset`, {
    method: 'POST',
    body: JSON.stringify(input ?? {}),
  });
}

export function listAgents(projectId: string): Promise<Agent[]> {
  return apiFetch<Agent[]>(`/api/projects/${encodeURIComponent(projectId)}/agents`);
}

export function createAgent(projectId: string, input: CreateAgentInput): Promise<Agent> {
  return apiFetch<Agent>(`/api/projects/${encodeURIComponent(projectId)}/agents`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateAgent(agentId: string, input: UpdateAgentInput): Promise<Agent> {
  return apiFetch<Agent>(`/api/agents/${encodeURIComponent(agentId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function deleteAgent(agentId: string): Promise<void> {
  return apiFetch<void>(`/api/agents/${encodeURIComponent(agentId)}`, {
    method: 'DELETE',
  });
}

export function listTasks(projectId: string): Promise<Task[]> {
  return apiFetch<Task[]>(`/api/projects/${encodeURIComponent(projectId)}/tasks`);
}

export function createTask(projectId: string, input: CreateTaskInput): Promise<Task> {
  return apiFetch<Task>(`/api/projects/${encodeURIComponent(projectId)}/tasks`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateTask(taskId: string, input: UpdateTaskInput): Promise<Task> {
  return apiFetch<Task>(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function completeTask(taskId: string, input?: CompleteTaskInput): Promise<Task> {
  return apiFetch<Task>(`/api/tasks/${encodeURIComponent(taskId)}/complete`, {
    method: 'POST',
    body: JSON.stringify(input ?? {}),
  });
}

export function deleteTask(taskId: string): Promise<void> {
  return apiFetch<void>(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'DELETE',
  });
}

export function resetTaskSession(taskId: string, agentId: string): Promise<void> {
  return apiFetch<void>(
    `/api/tasks/${encodeURIComponent(taskId)}/sessions/${encodeURIComponent(agentId)}`,
    { method: 'DELETE' }
  );
}

export function resetOrchestratorSession(taskId: string): Promise<{ ok: boolean; task: Task }> {
  return apiFetch<{ ok: boolean; task: Task }>(
    `/api/tasks/${encodeURIComponent(taskId)}/orchestrator-session`,
    { method: 'DELETE' }
  );
}

export function listTaskMemories(taskId: string): Promise<TaskMemory[]> {
  return apiFetch<TaskMemory[]>(`/api/tasks/${encodeURIComponent(taskId)}/memories`);
}

export function upsertTaskMemory(
  taskId: string,
  input: UpsertTaskMemoryInput
): Promise<TaskMemory> {
  return apiFetch<TaskMemory>(`/api/tasks/${encodeURIComponent(taskId)}/memories`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function deleteTaskMemory(taskId: string, key: string): Promise<void> {
  return apiFetch<void>(
    `/api/tasks/${encodeURIComponent(taskId)}/memories/${encodeURIComponent(key)}`,
    { method: 'DELETE' }
  );
}

export function getTaskArtifacts(taskId: string): Promise<TaskArtifactSummary[]> {
  return apiFetch<TaskArtifactSummary[]>(`/api/tasks/${encodeURIComponent(taskId)}/artifacts`);
}

export function getTaskArtifact(taskId: string, id: string): Promise<TaskArtifact> {
  return apiFetch<TaskArtifact>(
    `/api/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(id)}`
  );
}

export function deleteTaskArtifact(taskId: string, id: string): Promise<{ deleted: true }> {
  return apiFetch<{ deleted: true }>(
    `/api/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(id)}`,
    { method: 'DELETE' }
  );
}

export function getTaskArtifactViewUrl(
  taskId: string,
  id: string,
  options?: { download?: boolean }
): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(id)}/view${
    options?.download ? '?download=1' : ''
  }`;
}

export function getTaskGitStatus(taskId: string): Promise<TaskGitStatus> {
  return apiFetch<TaskGitStatus>(`/api/tasks/${encodeURIComponent(taskId)}/git`);
}

export function listWorkflows(projectId: string): Promise<Workflow[]> {
  return apiFetch<Workflow[]>(`/api/projects/${encodeURIComponent(projectId)}/workflows`);
}

export function createWorkflow(projectId: string, input: CreateWorkflowInput): Promise<Workflow> {
  return apiFetch<Workflow>(`/api/projects/${encodeURIComponent(projectId)}/workflows`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateWorkflow(workflowId: string, input: UpdateWorkflowInput): Promise<Workflow> {
  return apiFetch<Workflow>(`/api/workflows/${encodeURIComponent(workflowId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function deleteWorkflow(workflowId: string): Promise<void> {
  await apiFetch<unknown>(`/api/workflows/${encodeURIComponent(workflowId)}`, {
    method: 'DELETE',
  });
}

export function getTaskWorkflow(taskId: string): Promise<TaskWorkflow | null> {
  return apiFetch<TaskWorkflow | null>(`/api/tasks/${encodeURIComponent(taskId)}/workflow`);
}

export function listTaskWorkflows(taskId: string): Promise<TaskWorkflow[]> {
  return apiFetch<TaskWorkflow[]>(`/api/tasks/${encodeURIComponent(taskId)}/workflows`);
}

export function listGitHubIssues(
  projectId: string,
  opts?: { assignee?: string; state?: 'open' | 'closed' | 'all' }
): Promise<GitHubListResult<GitHubIssue>> {
  const params = new URLSearchParams();
  if (opts?.assignee) params.set('assignee', opts.assignee);
  if (opts?.state) params.set('state', opts.state);
  const qs = params.toString();
  return apiFetch<GitHubListResult<GitHubIssue>>(
    `/api/projects/${encodeURIComponent(projectId)}/github/issues${qs ? `?${qs}` : ''}`
  );
}

export function listGitHubPrs(
  projectId: string,
  opts?: { filter?: 'review-requested' | 'mine' | 'all'; state?: 'open' | 'closed' | 'all' }
): Promise<GitHubListResult<GitHubPullRequest>> {
  const params = new URLSearchParams();
  if (opts?.filter) params.set('filter', opts.filter);
  if (opts?.state) params.set('state', opts.state);
  const qs = params.toString();
  return apiFetch<GitHubListResult<GitHubPullRequest>>(
    `/api/projects/${encodeURIComponent(projectId)}/github/prs${qs ? `?${qs}` : ''}`
  );
}

export function getLinkedPrForIssue(
  projectId: string,
  issueNumber: number
): Promise<{ available: boolean; pr: GitHubPullRequest | null }> {
  return apiFetch<{ available: boolean; pr: GitHubPullRequest | null }>(
    `/api/projects/${encodeURIComponent(projectId)}/github/issues/${issueNumber}/linked-pr`
  );
}

export function getTaskPrStatus(taskId: string): Promise<PrStatusSnapshot | null> {
  return apiFetch<PrStatusSnapshot | null>(`/api/tasks/${encodeURIComponent(taskId)}/pr-status`);
}

export function refreshTaskPrStatus(taskId: string): Promise<PrStatusSnapshot | null> {
  return apiFetch<PrStatusSnapshot | null>(
    `/api/tasks/${encodeURIComponent(taskId)}/pr-status/refresh`,
    { method: 'POST', body: JSON.stringify({}) }
  );
}

export function getGitHubQueue(
  projectId: string,
  opts?: { refresh?: boolean }
): Promise<GitHubQueueSnapshot> {
  const qs = opts?.refresh ? '?refresh=1' : '';
  return apiFetch<GitHubQueueSnapshot>(
    `/api/projects/${encodeURIComponent(projectId)}/github/queue${qs}`
  );
}

export function refreshGitHubQueue(projectId: string): Promise<GitHubQueueSnapshot> {
  return apiFetch<GitHubQueueSnapshot>(
    `/api/projects/${encodeURIComponent(projectId)}/github/queue/refresh`,
    { method: 'POST', body: JSON.stringify({}) }
  );
}

export function listProjectPrStatuses(
  projectId: string
): Promise<Record<string, PrStatusSnapshot>> {
  return apiFetch<Record<string, PrStatusSnapshot>>(
    `/api/projects/${encodeURIComponent(projectId)}/pr-statuses`
  );
}

export function markTaskPrCommentsSeen(
  taskId: string
): Promise<{ ok: true; pr_comments_seen_at: string }> {
  return apiFetch<{ ok: true; pr_comments_seen_at: string }>(
    `/api/tasks/${encodeURIComponent(taskId)}/pr-comments-seen`,
    { method: 'POST', body: JSON.stringify({}) }
  );
}

export function attachTaskWorkflow(
  taskId: string,
  input: AttachTaskWorkflowInput
): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function detachTaskWorkflow(taskId: string): Promise<void> {
  await apiFetch<unknown>(`/api/tasks/${encodeURIComponent(taskId)}/workflow`, {
    method: 'DELETE',
  });
}

export async function removeQueuedTaskWorkflow(
  taskId: string,
  workflowId: string
): Promise<void> {
  await apiFetch<unknown>(
    `/api/tasks/${encodeURIComponent(taskId)}/workflows/${encodeURIComponent(workflowId)}`,
    { method: 'DELETE' }
  );
}

export function startQueuedTaskWorkflow(
  taskId: string,
  workflowId: string
): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(
    `/api/tasks/${encodeURIComponent(taskId)}/workflows/${encodeURIComponent(workflowId)}/start`,
    { method: 'POST', body: JSON.stringify({}) }
  );
}

export function startTaskWorkflow(taskId: string, prompt?: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/start`, {
    method: 'POST',
    body: JSON.stringify(prompt ? { prompt } : {}),
  });
}

export function pauseTaskWorkflow(taskId: string, reason?: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/pause`, {
    method: 'POST',
    body: JSON.stringify(reason ? { reason } : {}),
  });
}

export function resumeTaskWorkflow(taskId: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/resume`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function cancelTaskWorkflow(taskId: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/cancel`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function advanceTaskWorkflow(taskId: string, note?: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/advance`, {
    method: 'POST',
    body: JSON.stringify(note ? { note } : {}),
  });
}

export function skipTaskWorkflowStep(taskId: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/skip`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function sendBackTaskWorkflow(
  taskId: string,
  target: string | number,
  feedback: string
): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/send-back`, {
    method: 'POST',
    body: JSON.stringify({ target, feedback }),
  });
}

export function completeTaskWorkflow(taskId: string, summary?: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/complete`, {
    method: 'POST',
    body: JSON.stringify(summary ? { summary } : {}),
  });
}

export function listApprovals(projectId: string, status?: ApprovalStatus): Promise<Approval[]> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  return apiFetch<Approval[]>(`/api/projects/${encodeURIComponent(projectId)}/approvals${qs}`);
}

export function decideApproval(
  approvalId: string,
  input: DecideApprovalInput
): Promise<{ approval: Approval; message: Message }> {
  return apiFetch<{ approval: Approval; message: Message }>(
    `/api/approvals/${encodeURIComponent(approvalId)}/decide`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  );
}

export function wakeAgent(agentId: string, prompt?: string, taskId?: string | null): Promise<Run> {
  const payload: { prompt?: string; task_id?: string } = {};
  if (prompt && prompt.trim()) {
    payload.prompt = prompt.trim();
  }
  if (taskId) {
    payload.task_id = taskId;
  }
  return apiFetch<Run>(`/api/agents/${encodeURIComponent(agentId)}/wake`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function listMessages(
  projectId: string,
  channel?: MessageChannel,
  taskId?: string | 'none'
): Promise<Message[]> {
  const params = new URLSearchParams();
  if (channel) {
    params.set('channel', channel);
  }
  if (taskId) {
    params.set('taskId', taskId);
  }
  const qs = params.toString();
  return apiFetch<Message[]>(
    `/api/projects/${encodeURIComponent(projectId)}/messages${qs ? `?${qs}` : ''}`
  );
}

export function postMessage(projectId: string, input: PostMessageInput): Promise<Message> {
  return apiFetch<Message>(`/api/projects/${encodeURIComponent(projectId)}/messages`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function listMemories(projectId: string): Promise<Memory[]> {
  return apiFetch<Memory[]>(`/api/projects/${encodeURIComponent(projectId)}/memories`);
}

export function createMemory(projectId: string, input: CreateMemoryInput): Promise<Memory> {
  return apiFetch<Memory>(`/api/projects/${encodeURIComponent(projectId)}/memories`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateMemory(memId: string, input: UpdateMemoryInput): Promise<Memory> {
  return apiFetch<Memory>(`/api/memories/${encodeURIComponent(memId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function deleteMemory(memId: string): Promise<void> {
  return apiFetch<void>(`/api/memories/${encodeURIComponent(memId)}`, {
    method: 'DELETE',
  });
}

export function listRuns(projectId: string, opts?: { summary?: boolean }): Promise<Run[]> {
  const qs = opts?.summary ? '?summary=1' : '';
  return apiFetch<Run[]>(`/api/projects/${encodeURIComponent(projectId)}/runs${qs}`);
}

export function getRun(runId: string): Promise<Run> {
  return apiFetch<Run>(`/api/runs/${encodeURIComponent(runId)}`);
}

export function cancelRun(runId: string): Promise<Run> {
  return apiFetch<Run>(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
  });
}

export function retryRun(runId: string): Promise<Run> {
  return apiFetch<Run>(`/api/runs/${encodeURIComponent(runId)}/retry`, {
    method: 'POST',
  });
}

export interface EventSubscription {
  close: () => void;
  reconnect: () => void;
}

const SSE_INITIAL_BACKOFF_MS = 1000;
const SSE_MAX_BACKOFF_MS = 15_000;

export function subscribeEvents(
  onEvent: (ev: SseEvent) => void,
  onStatusChange?: (connected: boolean) => void,
  onConnected?: () => void
): EventSubscription {
  let closed = false;
  let source: EventSource | null = null;
  let reconnectTimer: number | null = null;
  let backoffMs = SSE_INITIAL_BACKOFF_MS;
  let isConnected = false;

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const detachSource = () => {
    if (!source) return;
    source.onopen = null;
    source.onerror = null;
    source.onmessage = null;
    source.close();
    source = null;
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== null || typeof window === 'undefined') return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, SSE_MAX_BACKOFF_MS);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (closed) return;
    clearReconnectTimer();
    detachSource();

    const es = new EventSource('/api/events');
    source = es;

    es.onopen = () => {
      if (closed || source !== es) return;
      backoffMs = SSE_INITIAL_BACKOFF_MS;
      isConnected = true;
      onStatusChange?.(true);
    };

    es.onerror = () => {
      if (closed || source !== es) return;
      isConnected = false;
      onStatusChange?.(false);
      if (es.readyState === EventSource.CLOSED) {
        detachSource();
        scheduleReconnect();
      }
    };

    es.onmessage = (event) => {
      if (closed || source !== es) return;
      backoffMs = SSE_INITIAL_BACKOFF_MS;
      isConnected = true;
      onStatusChange?.(true);
      try {
        const parsed = JSON.parse(event.data) as SseEvent;
        if (!parsed || typeof parsed.type !== 'string') {
          return;
        }
        if (parsed.type === 'connected') {
          onConnected?.();
          return;
        }
        onEvent(parsed);
      } catch {
        // Ignore malformed SSE frames.
      }
    };
  };

  const reconnectIfNeeded = () => {
    if (closed) return;
    if (!source || source.readyState === EventSource.CLOSED || !isConnected) {
      backoffMs = SSE_INITIAL_BACKOFF_MS;
      connect();
    }
  };

  const handleOnline = () => reconnectIfNeeded();
  const handleVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      reconnectIfNeeded();
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  connect();

  return {
    close: () => {
      closed = true;
      isConnected = false;
      clearReconnectTimer();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      detachSource();
      onStatusChange?.(false);
    },
    reconnect: () => {
      if (closed) return;
      backoffMs = SSE_INITIAL_BACKOFF_MS;
      isConnected = false;
      onStatusChange?.(false);
      connect();
    },
  };
}
