import type {
  GitHubIssue,
  GitHubListResult,
  GitHubPullRequest,
  GitHubQueueSnapshot,
  PrStatusSnapshot,
} from '../../shared/types/github.ts';
import { apiFetch } from './client.ts';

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
