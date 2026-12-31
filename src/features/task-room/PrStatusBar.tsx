import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Loader2,
  Play,
  RefreshCw,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import type { Agent, PrStatusSnapshot, Task, Workflow } from '../../api';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { getPendingCiLabel, isApprovalRequiredCheck, isExternalPrTask } from './prStatusUtils';

interface PrStatusBarProps {
  task: Task;
  status: PrStatusSnapshot | null;
  loading: boolean;
  agents: Agent[];
  workflows: Workflow[];
  hasActiveWorkflow: boolean;
  onRefresh: () => void;
  onWakeBuilder: (prompt: string) => Promise<void>;
  onStartPrReviewWorkflow: () => Promise<void>;
}

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function prStateMeta(status: PrStatusSnapshot | null): {
  label: string;
  cls: string;
  icon: 'draft' | 'open' | 'merged' | 'closed';
} {
  if (!status) {
    return { label: 'PR', cls: 'pr-state-open', icon: 'open' };
  }
  const st = (status.state || '').toUpperCase();
  if (st === 'MERGED') return { label: `PR #${status.number} Merged`, cls: 'pr-state-merged', icon: 'merged' };
  if (st === 'CLOSED') return { label: `PR #${status.number} Closed`, cls: 'pr-state-closed', icon: 'closed' };
  if (status.isDraft) return { label: `PR #${status.number} Draft`, cls: 'pr-state-draft', icon: 'draft' };
  return { label: `PR #${status.number} Open`, cls: 'pr-state-open', icon: 'open' };
}

function ciBadgeMeta(status: PrStatusSnapshot | null): {
  label: string;
  cls: string;
  kind: 'passing' | 'failing' | 'pending' | 'none';
} | null {
  if (!status) return null;
  switch (status.ciSummary) {
    case 'passing':
      return { label: 'CI Passing', cls: 'ci-passing', kind: 'passing' };
    case 'failing':
      return {
        label: `CI Failing (${status.failedChecks.length || 1})`,
        cls: 'ci-failing',
        kind: 'failing',
      };
    case 'pending':
      return { label: getPendingCiLabel(status), cls: 'ci-pending', kind: 'pending' };
    default:
      return null;
  }
}

function reviewBadgeMeta(decision: string | null | undefined): {
  label: string;
  cls: string;
} | null {
  if (!decision) return null;
  switch (decision.toUpperCase()) {
    case 'APPROVED':
      return { label: 'Approved', cls: 'review-approved' };
    case 'CHANGES_REQUESTED':
      return { label: 'Changes Requested', cls: 'review-changes' };
    case 'REVIEW_REQUIRED':
      return { label: 'Review Required', cls: 'review-required' };
    default:
      return null;
  }
}

export function PrStatusBar({
  task,
  status,
  loading,
  agents,
  workflows,
  hasActiveWorkflow,
  onRefresh,
  onWakeBuilder,
  onStartPrReviewWorkflow,
}: PrStatusBarProps) {
  const [expanded, setExpanded] = useState(false);
  const [actionBusy, setActionBusy] = useState<'builder' | 'workflow' | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setExpanded(false);
  }, [task.id]);

  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setExpanded(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setExpanded(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [expanded]);

  if (!isSafeHttpUrl(task.pr_url)) {
    return null;
  }

  const stateMeta = prStateMeta(status);
  const ciMeta = ciBadgeMeta(status);
  const revMeta = reviewBadgeMeta(status?.reviewDecision);
  const fixAgent =
    agents.find((a) => a.name.toLowerCase() === 'engineer') ??
    agents.find((a) => a.name.toLowerCase() === 'builder') ??
    null;
  const hasBuilder = Boolean(fixAgent);
  const prCommentsWorkflow =
    workflows.find((w) => /address\s*pr\s*comments/i.test(w.name)) ??
    workflows.find((w) => /pr\s*review\s*(&|and)\s*fix/i.test(w.name));
  const hasAddressPrCommentsTemplate = Boolean(prCommentsWorkflow);
  const isOpenTask = task.status === 'open';
  const isExternalPr = isExternalPrTask(task, status);

  const buildFixPrompt = (): string => {
    const parts: string[] = [`Please fix the issues on ${task.pr_url}.`];
    if (status?.failedChecks.length) {
      parts.push(
        `Failing CI checks:\n${status.failedChecks
          .map((c) => `- ${c.name}${c.detailsUrl ? ` (${c.detailsUrl})` : ''}`)
          .join('\n')}`
      );
    }
    if (status?.latestFeedback) {
      parts.push(`Latest reviewer feedback:\n${status.latestFeedback}`);
    }
    return parts.join('\n\n');
  };

  const handleWakeBuilder = async () => {
    if (actionBusy) return;
    setActionBusy('builder');
    try {
      await onWakeBuilder(buildFixPrompt());
      setExpanded(false);
    } finally {
      setActionBusy(null);
    }
  };

  const handleStartWorkflow = async () => {
    if (actionBusy) return;
    setActionBusy('workflow');
    try {
      await onStartPrReviewWorkflow();
      setExpanded(false);
    } finally {
      setActionBusy(null);
    }
  };

  const renderStateIcon = () => {
    switch (stateMeta.icon) {
      case 'merged':
        return <GitMerge size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
      case 'closed':
        return <GitPullRequestClosed size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
      case 'draft':
        return <GitPullRequestDraft size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
      default:
        return <GitPullRequest size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    }
  };

  const ciAutoFix = status?.ciAutoFix;
  const showAutoFixPill = Boolean(ciAutoFix && ciAutoFix.attempts > 0);

  return (
    <div className="pr-status-bar" ref={wrapRef}>
      <a
        className={`task-pill pr-link ${stateMeta.cls}`}
        href={task.pr_url}
        target="_blank"
        rel="noopener noreferrer"
        title={task.pr_url}
      >
        {renderStateIcon()}
        <span>{stateMeta.label}</span>
        <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
      </a>

      {ciMeta && (
        <button
          type="button"
          className={`task-pill pr-badge ${ciMeta.cls}${expanded ? ' active' : ''}`}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          title="Click to inspect CI checks and actions"
        >
          {ciMeta.kind === 'passing' && <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          {ciMeta.kind === 'failing' && <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          {ciMeta.kind === 'pending' && <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          <span>{ciMeta.label}</span>
          <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden="true" />
        </button>
      )}

      {showAutoFixPill && ciAutoFix && (
        <span
          className={`task-pill pr-badge ${ciAutoFix.exhausted ? 'ci-autofix-paused' : 'ci-autofix'}`}
          title={
            ciAutoFix.exhausted
              ? `CI auto-fix attempts exhausted (${ciAutoFix.attempts}/${ciAutoFix.maxAttempts}) — escalated to Needs You`
              : `CI auto-fix attempts used: ${ciAutoFix.attempts}/${ciAutoFix.maxAttempts}`
          }
        >
          <Wrench size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          <span>
            Auto-fix {ciAutoFix.attempts}/{ciAutoFix.maxAttempts}
            {ciAutoFix.exhausted ? ' (paused)' : ''}
          </span>
        </span>
      )}

      {revMeta && (
        <button
          type="button"
          className={`task-pill pr-badge ${revMeta.cls}${expanded ? ' active' : ''}`}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          title="Click to inspect reviewer feedback and actions"
        >
          <span>{revMeta.label}</span>
          <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden="true" />
        </button>
      )}

      {!ciMeta && !revMeta && status?.error && (
        <button
          type="button"
          className="task-pill pr-badge ci-failing"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          title={status.error}
        >
          <AlertCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          <span>PR status error</span>
          <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden="true" />
        </button>
      )}

      <button
        type="button"
        className="task-pill git-changes-btn pr-refresh-btn"
        onClick={onRefresh}
        disabled={loading}
        title="Refresh PR & CI status from GitHub"
        aria-label="Refresh PR status"
      >
        <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={loading ? 'spin' : ''} />
      </button>

      {expanded && (
        <div className="git-changes-popover pr-status-popover" role="dialog" aria-label="PR and CI details">
          <div className="git-changes-header">
            <span className="git-changes-title">
              {renderStateIcon()}
              {status ? `PR #${status.number}: ${status.title}` : 'PR Status'}
            </span>
            <div className="git-changes-header-actions">
              <button
                type="button"
                className="btn-icon"
                title="Refresh PR status"
                aria-label="Refresh PR status"
                disabled={loading}
                onClick={onRefresh}
              >
                <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={loading ? 'spin' : ''} />
              </button>
              <button
                type="button"
                className="btn-icon"
                title="Close"
                aria-label="Close PR status details"
                onClick={() => setExpanded(false)}
              >
                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </button>
            </div>
          </div>

          <div className="git-changes-body">
            {status?.error && (
              <div className="git-changes-error" role="alert">
                <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                <span>{status.error}</span>
              </div>
            )}

            {status && status.failedChecks.length > 0 && (
              <div className="pr-popover-section">
                <div className="pr-popover-label">Failing Checks ({status.failedChecks.length})</div>
                <ul className="pr-checks-list">
                  {status.failedChecks.map((check, idx) => (
                    <li key={`${check.name}-${idx}`} className="pr-check-row failing">
                      <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      <div className="pr-check-info">
                        <span className="pr-check-name">{check.name}</span>
                        {check.description && (
                          <span className="pr-check-desc" title={check.description}>
                            {check.description}
                          </span>
                        )}
                      </div>
                      {isSafeHttpUrl(check.detailsUrl) && (
                        <a
                          href={check.detailsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="pr-check-link"
                        >
                          Logs <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {status && status.pendingChecks.length > 0 && (
              <div className="pr-popover-section">
                <div className="pr-popover-label">Pending Checks ({status.pendingChecks.length})</div>
                <ul className="pr-checks-list">
                  {status.pendingChecks.slice(0, 6).map((check, idx) => (
                    <li key={`${check.name}-${idx}`} className="pr-check-row pending">
                      <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      <span className="pr-check-name">
                        {isApprovalRequiredCheck(check)
                          ? `${check.name} (needs approval)`
                          : check.name}
                      </span>
                      {isSafeHttpUrl(check.detailsUrl) && (
                        <a
                          href={check.detailsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="pr-check-link"
                        >
                          View <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {status?.latestFeedback && (
              <div className="pr-popover-section">
                <div className="pr-popover-label">Latest Reviewer Feedback</div>
                <div className="pr-feedback-box">{status.latestFeedback}</div>
              </div>
            )}

            {status &&
              !status.error &&
              status.failedChecks.length === 0 &&
              status.pendingChecks.length === 0 &&
              !status.latestFeedback && (
                <div className="git-changes-empty">
                  {status.ciSummary === 'passing'
                    ? 'All CI checks are passing.'
                    : 'No failing checks or pending feedback.'}
                </div>
              )}

            {isExternalPr && (
              <div className="git-changes-empty">
                {`External PR${status?.author ? ` by @${status.author}` : ''} — read-only review`}
              </div>
            )}

            {isOpenTask &&
              !isExternalPr &&
              (hasBuilder || (!hasActiveWorkflow && hasAddressPrCommentsTemplate)) && (
              <div className="pr-popover-actions">
                {hasBuilder && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={actionBusy !== null}
                    onClick={() => void handleWakeBuilder()}
                  >
                    {actionBusy === 'builder' ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Wrench size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Wake @{fixAgent?.name ?? 'engineer'} to fix
                  </button>
                )}
                {!hasActiveWorkflow && hasAddressPrCommentsTemplate && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={actionBusy !== null}
                    onClick={() => void handleStartWorkflow()}
                  >
                    {actionBusy === 'workflow' ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Start {prCommentsWorkflow?.name ?? 'Address PR Comments'} workflow
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
