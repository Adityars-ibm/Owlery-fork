import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CircleDot,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  attachTaskWorkflow,
  createTask,
  getLinkedPrForIssue,
  listGitHubIssues,
  listGitHubPrs,
  type Agent,
  type GitHubIssue,
  type GitHubPullRequest,
  type Task,
  type TaskWorkflow,
  type Workflow,
} from '../../api';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { SelectDropdown } from '../../ui/SelectDropdown';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';

interface GitHubImportModalProps {
  projectId: string;
  projectName: string;
  githubIssuesRepo?: string | null;
  workflows: Workflow[];
  agents: Agent[];
  onClose: () => void;
  onImported: (task: Task, wf?: TaskWorkflow | null) => void;
  onError: (err: unknown) => void;
}

type ImportTab = 'issues' | 'prs';
type IssueAssigneeFilter = '@me' | 'all';
type PrFilter = 'review-requested' | 'mine' | 'all';

function formatRelativeDate(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

function summarizeBody(body: string, maxLen = 280): string {
  const cleaned = body.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return '';
  const firstPara = cleaned.split(/\n{2,}/)[0]?.replace(/\s+/g, ' ').trim() ?? '';
  if (firstPara.length <= maxLen) return firstPara;
  return `${firstPara.slice(0, maxLen - 1).trimEnd()}…`;
}

function defaultWorkflowForIssue(issue: GitHubIssue, workflows: Workflow[]): string {
  const isBug = issue.labels.some((l) => /bug|fix|defect|regression/i.test(l));
  if (isBug) {
    const bugWf = workflows.find((w) => /bug\s*fix/i.test(w.name));
    if (bugWf) return bugWf.id;
  }
  const featWf = workflows.find((w) => /feature/i.test(w.name));
  if (featWf) return featWf.id;
  return '';
}

export function defaultWorkflowForPr(workflows: Workflow[], isOwnPr = false): string {
  if (isOwnPr) {
    const addressComments = workflows.find((w) => /address\s*pr\s*comments/i.test(w.name));
    if (addressComments) return addressComments.id;
    const reviewAndFix = workflows.find((w) => /pr\s*review\s*(&|and)\s*fix/i.test(w.name));
    if (reviewAndFix) return reviewAndFix.id;
  }
  const exact = workflows.find((w) => /^pr\s*review$/i.test(w.name.trim()));
  if (exact) return exact.id;
  const readOnlyReview = workflows.find(
    (w) => /pr\s*review/i.test(w.name) && !/address|comment|fix/i.test(w.name)
  );
  if (readOnlyReview) return readOnlyReview.id;
  const fallback = workflows.find((w) => /pr\s*review/i.test(w.name));
  return fallback?.id ?? '';
}

const ADDRESS_PR_WORKFLOW_RE = /address\s*pr\s*comments|pr\s*review\s*(&|and)\s*fix/i;

function reviewDecisionLabel(decision: string | null): { text: string; cls: string } | null {
  if (!decision) return null;
  switch (decision.toUpperCase()) {
    case 'APPROVED':
      return { text: 'Approved', cls: 'badge-completed' };
    case 'CHANGES_REQUESTED':
      return { text: 'Changes Requested', cls: 'badge-failed' };
    case 'REVIEW_REQUIRED':
      return { text: 'Review Required', cls: 'badge-warning' };
    default:
      return null;
  }
}

export function GitHubImportModal({
  projectId,
  projectName,
  githubIssuesRepo,
  workflows,
  agents,
  onClose,
  onImported,
  onError,
}: GitHubImportModalProps) {
  const [tab, setTab] = useState<ImportTab>('issues');
  const [issueFilter, setIssueFilter] = useState<IssueAssigneeFilter>('@me');
  const [prFilter, setPrFilter] = useState<PrFilter>('review-requested');
  const [query, setQuery] = useState('');

  const [issues, setIssues] = useState<GitHubIssue[]>([]);
  const [prs, setPrs] = useState<GitHubPullRequest[]>([]);
  const [available, setAvailable] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [selectedIssue, setSelectedIssue] = useState<GitHubIssue | null>(null);
  const [selectedPr, setSelectedPr] = useState<GitHubPullRequest | null>(null);
  const [linkedPrEntry, setLinkedPrEntry] = useState<{
    issueNumber: number;
    pr: GitHubPullRequest;
  } | null>(null);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>('');
  const [autoStartWorkflow, setAutoStartWorkflow] = useState(false);
  const [importing, setImporting] = useState(false);
  const linkedPrReqIdRef = useRef(0);

  const linkedPr =
    selectedIssue && linkedPrEntry?.issueNumber === selectedIssue.number
      ? linkedPrEntry.pr
      : null;

  const loadIssues = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    try {
      const res = await listGitHubIssues(projectId, {
        assignee: issueFilter,
        state: 'open',
      });
      setAvailable(res.available);
      setIssues(res.items ?? []);
      setFetchError(res.error ?? null);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : String(err));
      setIssues([]);
    } finally {
      setLoading(false);
    }
  }, [projectId, issueFilter]);

  const loadPrs = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    try {
      const res = await listGitHubPrs(projectId, {
        filter: prFilter,
        state: 'open',
      });
      setAvailable(res.available);
      setPrs(res.items ?? []);
      setFetchError(res.error ?? null);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : String(err));
      setPrs([]);
    } finally {
      setLoading(false);
    }
  }, [projectId, prFilter]);

  useEffect(() => {
    if (tab === 'issues') {
      void loadIssues();
    } else {
      void loadPrs();
    }
  }, [tab, loadIssues, loadPrs]);

  const modalRef = useModalFocusTrap<HTMLDivElement>({
    active: true,
    onClose: () => {
      if (!importing) onClose();
    },
    closeOnEscape: !importing,
  });

  const filteredIssues = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return issues;
    return issues.filter(
      (i) =>
        `#${i.number}`.includes(q) ||
        i.title.toLowerCase().includes(q) ||
        i.author.toLowerCase().includes(q) ||
        i.labels.some((l) => l.toLowerCase().includes(q))
    );
  }, [issues, query]);

  const filteredPrs = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return prs;
    return prs.filter(
      (p) =>
        `#${p.number}`.includes(q) ||
        p.title.toLowerCase().includes(q) ||
        p.author.toLowerCase().includes(q) ||
        p.headRefName.toLowerCase().includes(q)
    );
  }, [prs, query]);

  const handleSelectIssue = (issue: GitHubIssue) => {
    setSelectedPr(null);
    setSelectedIssue(issue);
    setLinkedPrEntry(null);
    const wfId = defaultWorkflowForIssue(issue, workflows);
    setSelectedWorkflowId(wfId);
    setAutoStartWorkflow(Boolean(wfId));

    const reqId = ++linkedPrReqIdRef.current;
    void getLinkedPrForIssue(projectId, issue.number)
      .then((res) => {
        if (linkedPrReqIdRef.current !== reqId) return;
        const pr =
          res?.pr && (!res.pr.state || res.pr.state.toUpperCase() === 'OPEN') ? res.pr : null;
        setLinkedPrEntry(pr ? { issueNumber: issue.number, pr } : null);
      })
      .catch(() => {
        if (linkedPrReqIdRef.current !== reqId) return;
        setLinkedPrEntry(null);
      });
  };

  const handleSelectPr = (pr: GitHubPullRequest) => {
    linkedPrReqIdRef.current += 1;
    setLinkedPrEntry(null);
    setSelectedIssue(null);
    setSelectedPr(pr);
    const wfId = defaultWorkflowForPr(workflows, prFilter === 'mine');
    setSelectedWorkflowId(wfId);
    setAutoStartWorkflow(Boolean(wfId));
  };

  const handleConfirmImport = async () => {
    if (importing) return;
    if (!selectedIssue && !selectedPr) return;

    setImporting(true);
    try {
      let created: Task;
      let kickoffPrompt: string | undefined;

      if (selectedIssue) {
        const title = `#${selectedIssue.number}: ${selectedIssue.title}`;
        const description = summarizeBody(selectedIssue.body);
        const scopeLines = [
          `GitHub Issue: ${selectedIssue.url}`,
          selectedIssue.labels.length > 0 ? `Labels: ${selectedIssue.labels.join(', ')}` : '',
          selectedIssue.body.trim() ? `\n${selectedIssue.body.trim()}` : '',
        ].filter(Boolean);
        created = await createTask(projectId, {
          title,
          description,
          scope: scopeLines.join('\n'),
          source_url: selectedIssue.url,
          ...(linkedPr ? { pr_url: linkedPr.url, branch_name: linkedPr.headRefName } : {}),
          createWorktree: false,
        });
        kickoffPrompt = `Work on GitHub Issue #${selectedIssue.number}: ${selectedIssue.title}\n${selectedIssue.url}`;
      } else {
        const pr = selectedPr!;
        const title = `PR #${pr.number}: ${pr.title}`;
        const description = summarizeBody(pr.body);
        const selectedWf = workflows.find((w) => w.id === selectedWorkflowId);
        const shouldAddress =
          prFilter === 'mine' ||
          Boolean(selectedWf && ADDRESS_PR_WORKFLOW_RE.test(selectedWf.name));
        const scopeLines = [
          `GitHub PR: ${pr.url}`,
          `Branch: ${pr.headRefName} -> ${pr.baseRefName}`,
          pr.author ? `Author: @${pr.author}` : '',
          !shouldAddress
            ? 'Review Mode: External PR review (read-only) — do NOT edit files, commit, push, or modify this PR.'
            : '',
          pr.body.trim() ? `\n${pr.body.trim()}` : '',
        ].filter(Boolean);
        created = await createTask(projectId, {
          title,
          description,
          scope: scopeLines.join('\n'),
          source_url: pr.url,
          pr_url: pr.url,
          branch_name: pr.headRefName,
          createWorktree: false,
        });
        kickoffPrompt = shouldAddress
          ? `Address review comments and CI status on GitHub PR #${pr.number} (${pr.headRefName} -> ${pr.baseRefName}): ${pr.title}\n${pr.url}`
          : `Review GitHub PR #${pr.number} (${pr.headRefName} -> ${pr.baseRefName})${pr.author ? ` by @${pr.author}` : ''}: ${pr.title}\n${pr.url}\nThis is someone else's PR — perform a read-only review for the user. Do NOT edit files, commit, push, or modify the PR.`;
      }

      let attachedWf: TaskWorkflow | null = null;
      if (selectedWorkflowId) {
        try {
          attachedWf = await attachTaskWorkflow(created.id, {
            workflow_id: selectedWorkflowId,
            auto_start: autoStartWorkflow,
            initial_prompt: autoStartWorkflow ? kickoffPrompt : undefined,
          });
        } catch (wfErr) {
          onError(wfErr);
        }
      }

      onImported(
        attachedWf ? { ...created, workflow: attachedWf } : created,
        attachedWf
      );
      onClose();
    } catch (err) {
      onError(err);
    } finally {
      setImporting(false);
    }
  };

  const activeSelection = selectedIssue ?? selectedPr;
  const hasReviewerAgent = agents.some((a) => a.name.toLowerCase() === 'reviewer');

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gh-import-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !importing) {
          onClose();
        }
      }}
    >
      <div ref={modalRef} className="modal-card wide gh-import-modal">
        <div className="modal-header">
          <div className="gh-import-header-title">
            <h2 className="modal-title" id="gh-import-title">
              Import from GitHub
            </h2>
            <span className="field-hint">{projectName}</span>
            {tab === 'issues' && githubIssuesRepo && (
              <span className="gh-import-repo-badge" title={`Issues fetched from ${githubIssuesRepo}`}>
                Issues repo: {githubIssuesRepo}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn-icon"
            aria-label="Close modal"
            disabled={importing}
            onClick={onClose}
          >
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <div className="modal-body gh-import-body">
          {/* Tabs + Filters */}
          <div className="gh-import-toolbar">
            <div className="gh-import-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'issues'}
                className={`filter-pill filter-pill-raw${tab === 'issues' ? ' active' : ''}`}
                onClick={() => {
                  linkedPrReqIdRef.current += 1;
                  setLinkedPrEntry(null);
                  setTab('issues');
                  setSelectedIssue(null);
                  setSelectedPr(null);
                }}
              >
                <CircleDot size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Issues
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'prs'}
                className={`filter-pill filter-pill-raw${tab === 'prs' ? ' active' : ''}`}
                onClick={() => {
                  linkedPrReqIdRef.current += 1;
                  setLinkedPrEntry(null);
                  setTab('prs');
                  setSelectedIssue(null);
                  setSelectedPr(null);
                }}
              >
                <GitPullRequest size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Pull Requests
              </button>
            </div>

            <div className="gh-import-filters">
              {tab === 'issues' ? (
                <>
                  <button
                    type="button"
                    className={`btn btn-sm${issueFilter === '@me' ? ' btn-active-toggle' : ''}`}
                    onClick={() => setIssueFilter('@me')}
                  >
                    Assigned to me
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm${issueFilter === 'all' ? ' btn-active-toggle' : ''}`}
                    onClick={() => setIssueFilter('all')}
                  >
                    All open
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={`btn btn-sm${prFilter === 'review-requested' ? ' btn-active-toggle' : ''}`}
                    onClick={() => setPrFilter('review-requested')}
                  >
                    Review requested
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm${prFilter === 'mine' ? ' btn-active-toggle' : ''}`}
                    onClick={() => setPrFilter('mine')}
                  >
                    My PRs
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm${prFilter === 'all' ? ' btn-active-toggle' : ''}`}
                    onClick={() => setPrFilter('all')}
                  >
                    All open
                  </button>
                </>
              )}

              <button
                type="button"
                className="btn-icon"
                title="Refresh from GitHub"
                aria-label="Refresh from GitHub"
                disabled={loading}
                onClick={() => (tab === 'issues' ? void loadIssues() : void loadPrs())}
              >
                <RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={loading ? 'spin' : ''} />
              </button>
            </div>
          </div>

          {/* Search */}
          <div className="folder-finder-filter">
            <Search
              size={ICON_SIZE.sm}
              strokeWidth={ICON_STROKE}
              className="folder-finder-filter-icon"
            />
            <input
              type="text"
              className="input folder-finder-filter-input"
              placeholder={
                tab === 'issues'
                  ? 'Filter issues by #number, title, label, or author...'
                  : 'Filter pull requests by #number, title, branch, or author...'
              }
              aria-label="Filter GitHub items"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          {/* Error / unavailable state */}
          {!available && (
            <div className="gh-import-notice" role="alert">
              <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              <span>
                GitHub CLI (<code>gh</code>) is not installed or unavailable on PATH. Install{' '}
                <code>gh</code> and run <code>gh auth login</code> to import issues and PRs.
              </span>
            </div>
          )}

          {available && fetchError && (
            <div className="gh-import-notice" role="alert">
              <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              <span>{fetchError}</span>
            </div>
          )}

          {/* Items list */}
          <div className="gh-import-list">
            {loading ? (
              <div className="gh-import-empty">
                <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                Loading {tab === 'issues' ? 'issues' : 'pull requests'} from GitHub...
              </div>
            ) : tab === 'issues' ? (
              filteredIssues.length === 0 ? (
                <div className="gh-import-empty">
                  {query.trim()
                    ? 'No issues match your filter.'
                    : issueFilter === '@me'
                      ? 'No open issues assigned to you. Try "All open".'
                      : 'No open issues found for this repository.'}
                </div>
              ) : (
                filteredIssues.map((issue) => {
                  const isSelected = selectedIssue?.number === issue.number;
                  return (
                    <button
                      key={issue.number}
                      type="button"
                      className={`gh-import-item${isSelected ? ' selected' : ''}`}
                      onClick={() => handleSelectIssue(issue)}
                    >
                      <div className="gh-import-item-top">
                        <span className="gh-import-num">#{issue.number}</span>
                        <span className="gh-import-item-title">{issue.title}</span>
                        <span className="gh-import-time">{formatRelativeDate(issue.updatedAt)}</span>
                      </div>
                      <div className="gh-import-item-meta">
                        <span>by {issue.author || 'unknown'}</span>
                        {issue.labels.slice(0, 4).map((label) => (
                          <span key={label} className="gh-label-pill">
                            {label}
                          </span>
                        ))}
                      </div>
                    </button>
                  );
                })
              )
            ) : filteredPrs.length === 0 ? (
              <div className="gh-import-empty">
                {query.trim()
                  ? 'No pull requests match your filter.'
                  : prFilter === 'review-requested'
                    ? 'No pull requests awaiting your review. Try "My PRs" or "All open".'
                    : 'No open pull requests found for this repository.'}
              </div>
            ) : (
              filteredPrs.map((pr) => {
                const isSelected = selectedPr?.number === pr.number;
                const decision = reviewDecisionLabel(pr.reviewDecision);
                return (
                  <button
                    key={pr.number}
                    type="button"
                    className={`gh-import-item${isSelected ? ' selected' : ''}`}
                    onClick={() => handleSelectPr(pr)}
                  >
                    <div className="gh-import-item-top">
                      <span className="gh-import-num">PR #{pr.number}</span>
                      <span className="gh-import-item-title">{pr.title}</span>
                      {pr.isDraft && <span className="badge badge-idle">Draft</span>}
                      {decision && (
                        <span className={`badge ${decision.cls}`}>{decision.text}</span>
                      )}
                      <span className="gh-import-time">{formatRelativeDate(pr.updatedAt)}</span>
                    </div>
                    <div className="gh-import-item-meta">
                      <span>by {pr.author || 'unknown'}</span>
                      <span className="gh-branch-pill">
                        <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        {pr.headRefName}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Selection config strip */}
          {activeSelection && (
            <div className="gh-import-config">
              <div className="gh-import-config-head">
                <div className="gh-import-config-title">
                  <strong>
                    {selectedIssue
                      ? `Import Issue #${selectedIssue.number}`
                      : `Import PR #${selectedPr!.number}`}
                  </strong>
                  {selectedIssue && linkedPr && (
                    <span className="gh-branch-pill" title={linkedPr.title}>
                      <GitPullRequest size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Linked PR #{linkedPr.number} · {linkedPr.headRefName}
                    </span>
                  )}
                </div>
                <a
                  href={activeSelection.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="gh-import-ext-link"
                >
                  View on GitHub
                  <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                </a>
              </div>

              <div className="gh-import-config-row">
                <label className="gh-import-wf-field">
                  <span className="field-label">Starter Workflow</span>
                  <SelectDropdown
                    ariaLabel="Starter Workflow"
                    value={selectedWorkflowId}
                    options={[
                      {
                        value: '',
                        label:
                          selectedPr && hasReviewerAgent
                            ? 'None (open room with @reviewer ready)'
                            : 'None (free-form task room)',
                      },
                      ...workflows.map((wf) => ({
                        value: wf.id,
                        label: wf.name,
                        hint: `${wf.steps.length} ${wf.steps.length === 1 ? 'step' : 'steps'}`,
                      })),
                    ]}
                    onChange={(nextId) => {
                      setSelectedWorkflowId(nextId);
                      if (!nextId) setAutoStartWorkflow(false);
                    }}
                  />
                </label>

                {selectedWorkflowId && (
                  <label className="checkbox-row gh-import-autostart">
                    <input
                      type="checkbox"
                      checked={autoStartWorkflow}
                      onChange={(e) => setAutoStartWorkflow(e.target.checked)}
                    />
                    <span>Start workflow immediately</span>
                  </label>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={onClose}
            disabled={importing}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!activeSelection || importing}
            onClick={() => void handleConfirmImport()}
          >
            {importing ? (
              <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
            ) : selectedWorkflowId && autoStartWorkflow ? (
              <Play size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            ) : (
              <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            )}
            {importing
              ? 'Importing...'
              : selectedWorkflowId && autoStartWorkflow
                ? 'Import & Start'
                : 'Import as Task'}
          </button>
        </div>
      </div>
    </div>
  );
}
