import type {
  Approval,
  ApprovalStatus,
  AuthorType,
  Message,
  Run,
  Task,
  TaskArtifact,
  TaskArtifactSummary,
  TaskStatus,
} from '../../shared/types/domain.ts';
import { apiFetch } from './client.ts';

export interface CreateTaskInput {
  title: string;
  description?: string;
  scope?: string;
  source_url?: string | null;
  pr_url?: string | null;
  branch_name?: string | null;
  max_cost_usd?: number | null;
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
}

export interface CompleteTaskInput {
  summary?: string;
  saveToMemory?: boolean;
}

export interface DecideApprovalInput {
  decision: 'approved' | 'rejected';
  action?: 'skip' | 'dismiss';
  note?: string;
  new_max_cost_usd?: number;
  unlimited?: boolean;
}

export interface PostMessageInput {
  body: string;
  task_id?: string | null;
  author_type?: AuthorType;
  author_name?: string;
  event_type?: string | null;
  thread_id?: string | null;
  hop_count?: number;
  interrupt?: boolean;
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

export interface TaskDiffLine {
  type: 'context' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface TaskDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: TaskDiffLine[];
}

export interface TaskDiffFile {
  path: string;
  oldPath: string | null;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
  additions: number;
  deletions: number;
  isBinary: boolean;
  truncated: boolean;
  hunks: TaskDiffHunk[];
}

export interface TaskDiffCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  relativeDate: string;
}

export interface TaskDiffResponse {
  available: boolean;
  reason?: string;
  mode: 'branch' | 'working';
  worktreePath: string | null;
  currentBranch: string | null;
  baseBranch: string | null;
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  files: TaskDiffFile[];
  commits: TaskDiffCommit[];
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

export function fetchTaskDiff(
  taskId: string,
  mode: 'branch' | 'working' = 'branch'
): Promise<TaskDiffResponse> {
  const qs = `?mode=${encodeURIComponent(mode)}`;
  return apiFetch<TaskDiffResponse>(`/api/tasks/${encodeURIComponent(taskId)}/diff${qs}`);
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

export function listMessages(projectId: string, taskId?: string | 'none'): Promise<Message[]> {
  const params = new URLSearchParams();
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
