import type { PrStatusSnapshot, Task } from './api';

export function isApprovalRequiredCheck(check: { status?: string | null }): boolean {
  return (check.status ?? '').trim().toUpperCase() === 'ACTION_REQUIRED';
}

export function getPendingCiLabel(
  prStatus: Pick<PrStatusSnapshot, 'pendingChecks'> | null
): string {
  const pending = prStatus?.pendingChecks ?? [];
  if (pending.length > 0 && pending.every(isApprovalRequiredCheck)) {
    return 'CI Needs Approval';
  }
  return 'CI Pending';
}

export function hasUnaddressedChangesRequested(
  task: Pick<Task, 'created_at' | 'pr_comments_seen_at'>,
  prStatus: PrStatusSnapshot | null
): boolean {
  if (prStatus?.reviewDecision?.toUpperCase() !== 'CHANGES_REQUESTED') {
    return false;
  }

  const seenCutoffIso = task.pr_comments_seen_at ?? task.created_at;
  const seenCutoffMs = seenCutoffIso ? Date.parse(seenCutoffIso) : Number.NaN;

  let latestSubmittedMs: number | null = null;
  for (const review of prStatus.reviews ?? []) {
    if (review.state?.toUpperCase() !== 'CHANGES_REQUESTED') continue;
    const ms = Date.parse(review.submittedAt);
    if (Number.isFinite(ms) && (latestSubmittedMs === null || ms > latestSubmittedMs)) {
      latestSubmittedMs = ms;
    }
  }

  if (latestSubmittedMs !== null) {
    return !Number.isFinite(seenCutoffMs) || latestSubmittedMs > seenCutoffMs;
  }

  return task.pr_comments_seen_at == null;
}
