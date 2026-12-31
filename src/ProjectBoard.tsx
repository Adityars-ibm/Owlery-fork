import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CircleDot,
  Clock,
  ExternalLink,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Inbox,
  LayoutGrid,
  List,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Workflow as WorkflowIcon,
  X,
  XCircle,
} from 'lucide-react';
import {
  attachTaskWorkflow,
  createTask,
  getLinkedPrForIssue,
  type Agent,
  type Approval,
  type GitHubIssue,
  type GitHubPullRequest,
  type GitHubQueueSnapshot,
  type PrCommentSummary,
  type PrStatusSnapshot,
  type Project,
  type Run,
  type Task,
  type TaskWorkflow,
  type Workflow,
} from './api';
import { BobcoinIcon, ICON_SIZE, ICON_STROKE } from './icons';
import { SelectDropdown } from './SelectDropdown';
import {
  getPendingCiLabel,
  hasReReviewRequested,
  hasUnaddressedChangesRequested,
  isExternalPrTask,
} from './prStatusUtils';
import './project-board.css';

interface ProjectBoardProps {
  project: Project;
  tasks: Task[];
  agents: Agent[];
  workflows: Workflow[];
  approvals: Approval[];
  runs: Run[];
  runActivityByRunId: Record<string, string>;
  prStatusByTaskId: Record<string, PrStatusSnapshot | null>;
  queue: GitHubQueueSnapshot | null;
  queueLoading: boolean;
  onRefreshQueue: () => void;
  onOpenTask: (taskId: string) => void;
  onTaskCreated: (task: Task, wf?: TaskWorkflow | null) => void;
  onReopenTask: (task: Task) => Promise<void>;
  onDismissPrComments: (taskId: string) => Promise<void>;
  onAddressPrComments: (task: Task, prStatus: PrStatusSnapshot) => Promise<void>;
  onOpenNewTaskModal: () => void;
  onError: (err: unknown) => void;
  uiVersion?: 'v1' | 'v2';
}

type QueueFilter = 'all' | 'my-prs' | 'reviews' | 'issues';

type QueueEntry =
  | {
      kind: 'issue';
      key: string;
      issue: GitHubIssue;
      doneTask: Task | null;
      updatedTs: number;
    }
  | {
      kind: 'my-pr';
      key: string;
      pr: GitHubPullRequest;
      doneTask: Task | null;
      updatedTs: number;
    }
  | {
      kind: 'review-pr';
      key: string;
      pr: GitHubPullRequest;
      doneTask: Task | null;
      updatedTs: number;
    };

function shouldPromoteMyPr(pr: GitHubPullRequest): boolean {
  return (
    pr.ciSummary === 'failing' ||
    pr.reviewDecision?.toUpperCase() === 'CHANGES_REQUESTED'
  );
}

function normalizeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\/+$/, '').toLowerCase();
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

function formatSyncedAgo(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return 'Not synced';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return 'Not synced';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'Synced just now';
  if (diffSec < 3600) return `Synced ${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `Synced ${Math.floor(diffSec / 3600)}h ago`;
  return `Synced ${Math.floor(diffSec / 86400)}d ago`;
}

function formatRelativeTime(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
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

function truncateInline(text: string, maxLen = 120): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1).trimEnd()}…`;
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

function defaultWorkflowForPr(workflows: Workflow[], isOwnPr = false): string {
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

function formatCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return '0.00';
  if (cost < 0.01) return '<0.01';
  return cost.toFixed(2);
}

function prNumberFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = url.match(/\/pull\/(\d+)(?:[/?#]|$)/i);
  return match ? `#${match[1]}` : null;
}

function latestCommentFromStatus(status: PrStatusSnapshot | null): PrCommentSummary | null {
  if (!status) return null;
  if (status.latestUnaddressedComment) return status.latestUnaddressedComment;
  if (status.unaddressedComments && status.unaddressedComments.length > 0) {
    return status.unaddressedComments[status.unaddressedComments.length - 1];
  }
  return null;
}

function workflowStepSummary(wf: TaskWorkflow | null | undefined): string | null {
  if (!wf || wf.status === 'cancelled') return null;
  const total = wf.steps.length;
  if (total === 0) return wf.name;
  const idx = Math.min(Math.max(wf.current_step_index, 0), total - 1);
  const step = wf.steps[idx];
  const stepNum = Math.min(wf.current_step_index + 1, total);
  if (wf.status === 'completed') return `${wf.name} · Done`;
  if (step) {
    return `${wf.name} · ${stepNum}/${total} @${step.agent}`;
  }
  return `${wf.name} · ${stepNum}/${total}`;
}

export function ProjectBoard({
  project,
  tasks,
  agents,
  workflows,
  approvals,
  runs,
  runActivityByRunId,
  prStatusByTaskId,
  queue,
  queueLoading,
  onRefreshQueue,
  onOpenTask,
  onTaskCreated,
  onReopenTask,
  onDismissPrComments,
  onAddressPrComments,
  onOpenNewTaskModal,
  onError,
  uiVersion = 'v1',
}: ProjectBoardProps) {
  const [v2BoardLayout, setV2BoardLayout] = useState<'kanban' | 'list'>('kanban');
  const [v2QueueDrawerOpen, setV2QueueDrawerOpen] = useState(false);
  const [queueFilter, setQueueFilter] = useState<QueueFilter>('all');
  const [expandedQueueKey, setExpandedQueueKey] = useState<string | null>(null);
  const [linkedPrEntry, setLinkedPrEntry] = useState<{
    queueKey: string;
    pr: GitHubPullRequest;
  } | null>(null);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>('');
  const [autoStartWorkflow, setAutoStartWorkflow] = useState<boolean>(true);
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [reopeningTaskId, setReopeningTaskId] = useState<string | null>(null);
  const [busyCommentTaskId, setBusyCommentTaskId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const linkedPrReqIdRef = useRef(0);

  // Tick every 30s so "Synced Xm ago" stays fresh
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Close v2 GitHub Queue slide-over on Escape
  useEffect(() => {
    if (!v2QueueDrawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setV2QueueDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [v2QueueDrawerOpen]);

  // Reset inline picker when switching projects
  useEffect(() => {
    linkedPrReqIdRef.current += 1;
    setLinkedPrEntry(null);
    setExpandedQueueKey(null);
    setQueueFilter('all');
  }, [project.id]);

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of agents) {
      map.set(a.id, a.name);
    }
    return map;
  }, [agents]);

  const projectTasks = useMemo(
    () => tasks.filter((t) => t.project_id === project.id),
    [tasks, project.id]
  );

  // Per-task aggregations
  const pendingApprovalsByTaskId = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of approvals) {
      if (a.project_id === project.id && a.task_id && a.status === 'pending') {
        map.set(a.task_id, (map.get(a.task_id) ?? 0) + 1);
      }
    }
    return map;
  }, [approvals, project.id]);

  const costByTaskId = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of runs) {
      if (r.project_id === project.id && r.task_id && Number.isFinite(r.cost_usd)) {
        map.set(r.task_id, (map.get(r.task_id) ?? 0) + r.cost_usd);
      }
    }
    return map;
  }, [runs, project.id]);

  const activeRunByTaskId = useMemo(() => {
    const map = new Map<string, Run>();
    for (const r of runs) {
      if (
        r.project_id === project.id &&
        r.task_id &&
        (r.status === 'running' || r.status === 'queued')
      ) {
        const existing = map.get(r.task_id);
        if (!existing || (existing.status === 'queued' && r.status === 'running')) {
          map.set(r.task_id, r);
        }
      }
    }
    return map;
  }, [runs, project.id]);

  // Deduplication maps for GitHub Queue
  const { openTaskUrls, doneTaskByUrl } = useMemo(() => {
    const openUrls = new Set<string>();
    const doneMap = new Map<string, Task>();
    for (const t of projectTasks) {
      const urls = [normalizeUrl(t.source_url), normalizeUrl(t.pr_url)].filter(
        (u): u is string => Boolean(u)
      );
      if (t.status === 'open') {
        for (const u of urls) openUrls.add(u);
      } else if (t.status === 'done') {
        for (const u of urls) {
          if (!doneMap.has(u)) doneMap.set(u, t);
        }
      }
    }
    return { openTaskUrls: openUrls, doneTaskByUrl: doneMap };
  }, [projectTasks]);

  const { allQueueEntries, promotedMyPrs } = useMemo<{
    allQueueEntries: QueueEntry[];
    promotedMyPrs: GitHubPullRequest[];
  }>(() => {
    if (!queue || !queue.available) {
      return { allQueueEntries: [], promotedMyPrs: [] };
    }
    const entries: QueueEntry[] = [];
    const promoted: GitHubPullRequest[] = [];
    const myPrUrls = new Set<string>();

    for (const pr of queue.myPrs ?? []) {
      const norm = normalizeUrl(pr.url);
      if (norm) myPrUrls.add(norm);
      if (norm && openTaskUrls.has(norm)) continue;
      const doneTask = norm ? doneTaskByUrl.get(norm) ?? null : null;
      if (!doneTask && shouldPromoteMyPr(pr)) {
        promoted.push(pr);
        continue;
      }
      entries.push({
        kind: 'my-pr',
        key: `my-pr-${pr.number}`,
        pr,
        doneTask,
        updatedTs: Date.parse(pr.updatedAt) || 0,
      });
    }

    for (const issue of queue.issues ?? []) {
      const norm = normalizeUrl(issue.url);
      if (norm && openTaskUrls.has(norm)) continue;
      const doneTask = norm ? doneTaskByUrl.get(norm) ?? null : null;
      entries.push({
        kind: 'issue',
        key: `issue-${issue.number}`,
        issue,
        doneTask,
        updatedTs: Date.parse(issue.updatedAt) || 0,
      });
    }

    for (const pr of queue.prs ?? []) {
      const norm = normalizeUrl(pr.url);
      if (norm && (openTaskUrls.has(norm) || myPrUrls.has(norm))) continue;
      const doneTask = norm ? doneTaskByUrl.get(norm) ?? null : null;
      entries.push({
        kind: 'review-pr',
        key: `review-pr-${pr.number}`,
        pr,
        doneTask,
        updatedTs: Date.parse(pr.updatedAt) || 0,
      });
    }

    entries.sort((a, b) => b.updatedTs - a.updatedTs);
    promoted.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    return { allQueueEntries: entries, promotedMyPrs: promoted };
  }, [queue, openTaskUrls, doneTaskByUrl]);

  const queueMyPrCount = useMemo(
    () => allQueueEntries.filter((e) => e.kind === 'my-pr').length,
    [allQueueEntries]
  );

  const queueReviewPrCount = useMemo(
    () => allQueueEntries.filter((e) => e.kind === 'review-pr').length,
    [allQueueEntries]
  );

  const queueIssueCount = useMemo(
    () => allQueueEntries.filter((e) => e.kind === 'issue').length,
    [allQueueEntries]
  );

  const visibleQueueEntries = useMemo(() => {
    if (queueFilter === 'my-prs') return allQueueEntries.filter((e) => e.kind === 'my-pr');
    if (queueFilter === 'reviews') return allQueueEntries.filter((e) => e.kind === 'review-pr');
    if (queueFilter === 'issues') return allQueueEntries.filter((e) => e.kind === 'issue');
    return allQueueEntries;
  }, [allQueueEntries, queueFilter]);

  // Partition tasks into Needs You, In Progress, Done
  const { needsYouTasks, inProgressTasks, doneTasks } = useMemo(() => {
    const needsYou: Task[] = [];
    const inProgress: Task[] = [];
    const done: Task[] = [];

    for (const task of projectTasks) {
      if (task.status === 'done') {
        done.push(task);
        continue;
      }
      const pending = pendingApprovalsByTaskId.get(task.id) ?? 0;
      const prStatus = prStatusByTaskId[task.id] ?? null;
      const isExternalPr = isExternalPrTask(task, prStatus);
      const unaddressedCount = isExternalPr ? 0 : (prStatus?.unaddressedCommentCount ?? 0);
      const ciFailing = !isExternalPr && prStatus?.ciSummary === 'failing';
      const unaddressedChangesRequested = hasUnaddressedChangesRequested(task, prStatus);
      const reReviewRequested = hasReReviewRequested(task, prStatus);

      if (
        pending > 0 ||
        unaddressedCount > 0 ||
        ciFailing ||
        unaddressedChangesRequested ||
        reReviewRequested
      ) {
        needsYou.push(task);
      } else {
        inProgress.push(task);
      }
    }

    // Needs You: highest urgency (approvals / unaddressed comments) first
    needsYou.sort((a, b) => {
      const aScore =
        (pendingApprovalsByTaskId.get(a.id) ?? 0) * 10 +
        (prStatusByTaskId[a.id]?.unaddressedCommentCount ?? 0) * 5;
      const bScore =
        (pendingApprovalsByTaskId.get(b.id) ?? 0) * 10 +
        (prStatusByTaskId[b.id]?.unaddressedCommentCount ?? 0) * 5;
      if (bScore !== aScore) return bScore - aScore;
      return (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0);
    });

    // In Progress: running tasks first, then idle open tasks by recency
    inProgress.sort((a, b) => {
      const aRun = activeRunByTaskId.has(a.id) ? 1 : 0;
      const bRun = activeRunByTaskId.has(b.id) ? 1 : 0;
      if (bRun !== aRun) return bRun - aRun;
      return (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0);
    });

    // Done: most recently closed/created first
    done.sort((a, b) => {
      const aTs = Date.parse(a.closed_at ?? a.created_at) || 0;
      const bTs = Date.parse(b.closed_at ?? b.created_at) || 0;
      return bTs - aTs;
    });

    return { needsYouTasks: needsYou, inProgressTasks: inProgress, doneTasks: done };
  }, [projectTasks, pendingApprovalsByTaskId, prStatusByTaskId, activeRunByTaskId]);

  const handleExpandQueueItem = (entry: QueueEntry) => {
    if (expandedQueueKey === entry.key) {
      linkedPrReqIdRef.current += 1;
      setLinkedPrEntry(null);
      setExpandedQueueKey(null);
      return;
    }
    const wfId =
      entry.kind === 'issue'
        ? defaultWorkflowForIssue(entry.issue, workflows)
        : defaultWorkflowForPr(workflows, entry.kind === 'my-pr');
    setSelectedWorkflowId(wfId);
    setAutoStartWorkflow(Boolean(wfId));
    setExpandedQueueKey(entry.key);
    linkedPrReqIdRef.current += 1;
    setLinkedPrEntry(null);

    if (entry.kind === 'issue') {
      const reqId = linkedPrReqIdRef.current;
      void getLinkedPrForIssue(project.id, entry.issue.number)
        .then((res) => {
          if (linkedPrReqIdRef.current !== reqId) return;
          const pr =
            res?.pr && (!res.pr.state || res.pr.state.toUpperCase() === 'OPEN') ? res.pr : null;
          setLinkedPrEntry(pr ? { queueKey: entry.key, pr } : null);
        })
        .catch(() => {
          if (linkedPrReqIdRef.current !== reqId) return;
          setLinkedPrEntry(null);
        });
    }
  };

  const handleCreateFromQueue = async (entry: QueueEntry) => {
    if (startingKey) return;
    setStartingKey(entry.key);
    try {
      let created: Task;
      let kickoffPrompt: string;

      if (entry.kind === 'issue') {
        const issue = entry.issue;
        const activeLinkedPr =
          linkedPrEntry?.queueKey === entry.key ? linkedPrEntry.pr : null;
        const title = `#${issue.number}: ${issue.title}`;
        const description = summarizeBody(issue.body);
        const scopeLines = [
          `GitHub Issue: ${issue.url}`,
          issue.labels.length > 0 ? `Labels: ${issue.labels.join(', ')}` : '',
          issue.body.trim() ? `\n${issue.body.trim()}` : '',
        ].filter(Boolean);
        created = await createTask(project.id, {
          title,
          description,
          scope: scopeLines.join('\n'),
          source_url: issue.url,
          ...(activeLinkedPr
            ? { pr_url: activeLinkedPr.url, branch_name: activeLinkedPr.headRefName }
            : {}),
          createWorktree: false,
        });
        kickoffPrompt = `Work on GitHub Issue #${issue.number}: ${issue.title}\n${issue.url}`;
      } else {
        const pr = entry.pr;
        const title = `PR #${pr.number}: ${pr.title}`;
        const description = summarizeBody(pr.body);
        const selectedWf = workflows.find((w) => w.id === selectedWorkflowId);
        const shouldAddress =
          entry.kind === 'my-pr' ||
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
        created = await createTask(project.id, {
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

      linkedPrReqIdRef.current += 1;
      setLinkedPrEntry(null);
      setExpandedQueueKey(null);
      onTaskCreated(attachedWf ? { ...created, workflow: attachedWf } : created, attachedWf);
    } catch (err) {
      onError(err);
    } finally {
      setStartingKey(null);
    }
  };

  const handleFixPromotedPr = async (pr: GitHubPullRequest) => {
    const key = `promoted-my-pr-${pr.number}`;
    if (startingKey) return;
    setStartingKey(key);
    try {
      const title = `PR #${pr.number}: ${pr.title}`;
      const description = summarizeBody(pr.body);
      const scopeLines = [
        `GitHub PR: ${pr.url}`,
        `Branch: ${pr.headRefName} -> ${pr.baseRefName}`,
        pr.author ? `Author: @${pr.author}` : '',
        pr.body.trim() ? `\n${pr.body.trim()}` : '',
      ].filter(Boolean);
      const created = await createTask(project.id, {
        title,
        description,
        scope: scopeLines.join('\n'),
        source_url: pr.url,
        pr_url: pr.url,
        branch_name: pr.headRefName,
        createWorktree: false,
      });

      const wfId = defaultWorkflowForPr(workflows, true);
      const kickoffPrompt = `Address review comments and CI status on GitHub PR #${pr.number} (${pr.headRefName} -> ${pr.baseRefName}): ${pr.title}\n${pr.url}`;

      let attachedWf: TaskWorkflow | null = null;
      if (wfId) {
        try {
          attachedWf = await attachTaskWorkflow(created.id, {
            workflow_id: wfId,
            auto_start: true,
            initial_prompt: kickoffPrompt,
          });
        } catch (wfErr) {
          onError(wfErr);
        }
      }

      onTaskCreated(attachedWf ? { ...created, workflow: attachedWf } : created, attachedWf);
    } catch (err) {
      onError(err);
    } finally {
      setStartingKey(null);
    }
  };

  const handleReopen = async (doneTask: Task) => {
    if (reopeningTaskId) return;
    setReopeningTaskId(doneTask.id);
    try {
      await onReopenTask(doneTask);
    } finally {
      setReopeningTaskId(null);
    }
  };

  const handleDismissComments = async (taskId: string) => {
    if (busyCommentTaskId) return;
    setBusyCommentTaskId(taskId);
    try {
      await onDismissPrComments(taskId);
    } finally {
      setBusyCommentTaskId(null);
    }
  };

  const handleAddressComments = async (task: Task, prStatus: PrStatusSnapshot) => {
    if (busyCommentTaskId) return;
    setBusyCommentTaskId(task.id);
    try {
      await onAddressPrComments(task, prStatus);
    } finally {
      setBusyCommentTaskId(null);
    }
  };

  const renderPrBadge = (task: Task, prStatus: PrStatusSnapshot | null) => {
    const num = prStatus?.number ? `#${prStatus.number}` : prNumberFromUrl(task.pr_url);
    if (!num && !task.pr_url) return null;

    const state = (prStatus?.state ?? '').toUpperCase();
    let cls = 'info';
    let label = num ? `PR ${num}` : 'PR';
    if (state === 'MERGED') {
      cls = 'success';
      label = `${label} Merged`;
    } else if (state === 'CLOSED') {
      cls = '';
      label = `${label} Closed`;
    } else if (prStatus?.isDraft) {
      cls = '';
      label = `${label} Draft`;
    }

    return (
      <span className={`pb-pill ${cls}`}>
        {state === 'MERGED' ? (
          <GitMerge size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        ) : (
          <GitPullRequest size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        )}
        {label}
      </span>
    );
  };

  const renderCiBadge = (prStatus: PrStatusSnapshot | null) => {
    if (!prStatus || prStatus.ciSummary === 'none') return null;
    if (prStatus.ciSummary === 'passing') {
      return (
        <span className="pb-pill success">
          <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          CI Passing
        </span>
      );
    }
    if (prStatus.ciSummary === 'failing') {
      const count = prStatus.failedChecks?.length ?? 0;
      return (
        <span className="pb-pill danger">
          <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          {count > 0 ? `CI Failing (${count})` : 'CI Failing'}
        </span>
      );
    }
    if (prStatus.ciSummary === 'pending') {
      return (
        <span className="pb-pill warning">
          <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          {getPendingCiLabel(prStatus)}
        </span>
      );
    }
    return null;
  };

  const renderQueuePrCiBadge = (pr: GitHubPullRequest) => {
    if (!pr.ciSummary || pr.ciSummary === 'none') return null;
    if (pr.ciSummary === 'passing') {
      return (
        <span className="pb-pill success">
          <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          CI Passing
        </span>
      );
    }
    if (pr.ciSummary === 'failing') {
      const count = pr.failedCheckCount ?? 0;
      return (
        <span className="pb-pill danger">
          <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          {count > 0 ? `CI Failing (${count})` : 'CI Failing'}
        </span>
      );
    }
    if (pr.ciSummary === 'pending') {
      const count = pr.pendingCheckCount ?? 0;
      return (
        <span className="pb-pill warning">
          <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          {count > 0 ? `CI Pending (${count})` : 'CI Pending'}
        </span>
      );
    }
    return null;
  };

  const renderReviewDecisionBadge = (decision: string | null | undefined) => {
    const upper = decision?.toUpperCase();
    if (upper === 'APPROVED') {
      return (
        <span className="pb-pill success">
          <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          Approved
        </span>
      );
    }
    if (upper === 'CHANGES_REQUESTED') {
      return (
        <span className="pb-pill danger">
          <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          Changes Requested
        </span>
      );
    }
    if (upper === 'REVIEW_REQUIRED') {
      return (
        <span className="pb-pill warning">
          <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          Review Required
        </span>
      );
    }
    return null;
  };

  const renderCost = (task: Task) => {
    const cost = costByTaskId.get(task.id) ?? 0;
    const ceiling = task.max_cost_usd;
    if (cost <= 0 && (ceiling === null || ceiling === undefined)) return null;
    const overHalf = ceiling != null && ceiling > 0 && cost / ceiling >= 0.7;
    return (
      <span className={`pb-cost${overHalf ? ' over-half' : ''}`} title="Task spend (Bobcoins)">
        <BobcoinIcon size={ICON_SIZE.xs} />
        {formatCost(cost)}
        {ceiling != null && ceiling > 0 ? ` / ${formatCost(ceiling)}` : ''}
      </span>
    );
  };

  const openCount = needsYouTasks.length + inProgressTasks.length;
  const needsYouCount = needsYouTasks.length + promotedMyPrs.length;
  const isV2 = uiVersion === 'v2';

  const queueColumnSection = (
          <section className="pb-column pb-col-queue" aria-label="GitHub Queue">
            <div className="pb-column-header">
              <div className="pb-column-title-row">
                <div className="pb-column-title-group">
                  <Inbox size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="pb-col-icon" />
                  <h2 className="pb-column-title">GitHub Queue</h2>
                  <span className="pb-column-count">{allQueueEntries.length}</span>
                </div>
                <div className="pb-col-sync">
                  <span className="pb-sync-time">
                    {queueLoading && !queue
                      ? 'Syncing…'
                      : formatSyncedAgo(queue?.syncedAt, nowMs)}
                  </span>
                  <button
                    type="button"
                    className="pb-sync-btn"
                    title="Refresh GitHub queue"
                    aria-label="Refresh GitHub queue"
                    disabled={queueLoading}
                    onClick={onRefreshQueue}
                  >
                    <RefreshCw
                      size={ICON_SIZE.sm}
                      strokeWidth={ICON_STROKE}
                      className={queueLoading ? 'spin' : ''}
                    />
                  </button>
                </div>
              </div>

              <div className="pb-filter-pills" role="group" aria-label="Filter GitHub queue">
                <button
                  type="button"
                  className={`pb-filter-pill${queueFilter === 'all' ? ' active' : ''}`}
                  onClick={() => setQueueFilter('all')}
                >
                  All
                </button>
                <button
                  type="button"
                  className={`pb-filter-pill${queueFilter === 'my-prs' ? ' active' : ''}`}
                  onClick={() => setQueueFilter('my-prs')}
                >
                  My PRs ({queueMyPrCount})
                </button>
                <button
                  type="button"
                  className={`pb-filter-pill${queueFilter === 'reviews' ? ' active' : ''}`}
                  onClick={() => setQueueFilter('reviews')}
                >
                  Reviews ({queueReviewPrCount})
                </button>
                <button
                  type="button"
                  className={`pb-filter-pill${queueFilter === 'issues' ? ' active' : ''}`}
                  onClick={() => setQueueFilter('issues')}
                >
                  Issues ({queueIssueCount})
                </button>
              </div>
            </div>

            <div className="pb-column-body">
              {queueLoading && !queue ? (
                <div className="pb-column-empty">
                  <Loader2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="spin" />
                  <span>Loading GitHub issues &amp; PRs…</span>
                </div>
              ) : queue && !queue.available ? (
                <div className="pb-column-empty">
                  <AlertCircle size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
                  <span>
                    {queue.error ||
                      'GitHub queue is unavailable. Ensure gh CLI is installed, authenticated, and this folder has a GitHub remote.'}
                  </span>
                </div>
              ) : (
                <>
                  {queue?.error && (
                    <div className="pb-queue-error" role="alert">
                      <AlertTriangle
                        size={ICON_SIZE.sm}
                        strokeWidth={ICON_STROKE}
                        className="pb-queue-error-icon"
                      />
                      <span>{queue.error}</span>
                    </div>
                  )}

                  {visibleQueueEntries.length === 0 ? (
                    <div className="pb-column-empty">
                      <span>
                        {allQueueEntries.length === 0
                          ? 'Queue is clear — all open GitHub items are already tracked or none found.'
                          : queueFilter === 'my-prs'
                            ? 'No untracked open PRs authored by you.'
                            : queueFilter === 'reviews'
                              ? 'No untracked PRs awaiting your review.'
                              : 'No untracked open issues.'}
                      </span>
                    </div>
                  ) : (
                    visibleQueueEntries.map((entry) => {
                      const isExpanded = expandedQueueKey === entry.key;
                      const isStarting = startingKey === entry.key;
                      const url = entry.kind === 'issue' ? entry.issue.url : entry.pr.url;
                      const number =
                        entry.kind === 'issue' ? entry.issue.number : entry.pr.number;
                      const title =
                        entry.kind === 'issue' ? entry.issue.title : entry.pr.title;
                      const author =
                        entry.kind === 'issue' ? entry.issue.author : entry.pr.author;
                      const updatedAt =
                        entry.kind === 'issue' ? entry.issue.updatedAt : entry.pr.updatedAt;

                      return (
                        <article key={entry.key} className="pb-card pb-card-queue">
                          <div className="pb-card-top">
                            <div className="pb-card-title-wrap">
                              {entry.kind === 'issue' ? (
                                <CircleDot
                                  size={ICON_SIZE.sm}
                                  strokeWidth={ICON_STROKE}
                                  className="pb-card-kind-icon issue"
                                />
                              ) : (
                                <GitPullRequest
                                  size={ICON_SIZE.sm}
                                  strokeWidth={ICON_STROKE}
                                  className="pb-card-kind-icon pr"
                                />
                              )}
                              <div className="pb-card-title">
                                <span className="pb-card-num">#{number}</span>
                                {title}
                              </div>
                            </div>
                            {isSafeHttpUrl(url) && (
                              <a
                                href={url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="pb-ext-link"
                                title="Open on GitHub"
                                aria-label={`Open #${number} on GitHub`}
                              >
                                <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              </a>
                            )}
                          </div>

                          <div className="pb-card-meta">
                            <span>{author || 'unknown'}</span>
                            {updatedAt && <span>· {formatRelativeTime(updatedAt, nowMs)}</span>}
                            {entry.kind === 'issue' &&
                              entry.issue.labels.slice(0, 3).map((label) => {
                                const isBug = /bug|fix|defect|regression/i.test(label);
                                return (
                                  <span
                                    key={label}
                                    className={`pb-label-pill${isBug ? ' bug' : ''}`}
                                  >
                                    {label}
                                  </span>
                                );
                              })}
                            {entry.kind !== 'issue' && (
                              <>
                                {entry.pr.isDraft && <span className="pb-label-pill">Draft</span>}
                                {entry.pr.headRefName && (
                                  <span className="pb-label-pill" title={entry.pr.headRefName}>
                                    {entry.pr.headRefName}
                                  </span>
                                )}
                              </>
                            )}
                          </div>

                          {entry.kind !== 'issue' && (
                            <div className="pb-badges">
                              <span
                                className={`pb-pill ${
                                  entry.kind === 'my-pr' ? 'kind-my-pr' : 'kind-review'
                                }`}
                              >
                                {entry.kind === 'my-pr' ? 'My PR' : 'Review'}
                              </span>
                              {renderQueuePrCiBadge(entry.pr)}
                              {renderReviewDecisionBadge(entry.pr.reviewDecision)}
                            </div>
                          )}

                          {entry.doneTask ? (
                            <div className="pb-done-reopen-row">
                              <span>Done in Owlery</span>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={reopeningTaskId === entry.doneTask.id}
                                onClick={() => void handleReopen(entry.doneTask!)}
                              >
                                {reopeningTaskId === entry.doneTask.id ? (
                                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                                ) : (
                                  <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                                )}
                                Reopen
                              </button>
                            </div>
                          ) : isExpanded ? (
                            <div className="pb-inline-picker">
                              {entry.kind === 'issue' && linkedPrEntry?.queueKey === entry.key && (
                                <div className="pb-badges">
                                  <span
                                    className="pb-pill info"
                                    title={linkedPrEntry.pr.title}
                                  >
                                    <GitPullRequest size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                                    Linked PR #{linkedPrEntry.pr.number} ·{' '}
                                    {linkedPrEntry.pr.headRefName}
                                  </span>
                                </div>
                              )}
                              <label className="pb-inline-picker-label">
                                <span>Workflow</span>
                                <SelectDropdown
                                  ariaLabel="Workflow"
                                  value={selectedWorkflowId}
                                  disabled={isStarting}
                                  options={[
                                    { value: '', label: 'None (Ad-hoc)' },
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

                              <label className="pb-inline-checkbox">
                                <input
                                  type="checkbox"
                                  checked={Boolean(selectedWorkflowId) && autoStartWorkflow}
                                  disabled={!selectedWorkflowId || isStarting}
                                  onChange={(e) => setAutoStartWorkflow(e.target.checked)}
                                />
                                <span>Auto-start workflow</span>
                              </label>

                              <div className="pb-inline-picker-actions">
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  disabled={isStarting}
                                  onClick={() => setExpandedQueueKey(null)}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={isStarting}
                                  onClick={() => void handleCreateFromQueue(entry)}
                                >
                                  {isStarting ? (
                                    <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                                  ) : selectedWorkflowId && autoStartWorkflow ? (
                                    <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                                  ) : (
                                    <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                                  )}
                                  {isStarting ? 'Creating…' : 'Create & Open'}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="pb-queue-actions">
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => handleExpandQueueItem(entry)}
                              >
                                {entry.kind === 'issue'
                                  ? 'Start Task →'
                                  : entry.kind === 'my-pr'
                                    ? 'Manage PR →'
                                    : 'Start Review →'}
                              </button>
                            </div>
                          )}
                        </article>
                      );
                    })
                  )}
                </>
              )}
            </div>
          </section>
  );

  const listViewTasks = [
    ...needsYouTasks.map((task) => ({ task, lane: 'needs' as const })),
    ...inProgressTasks.map((task) => ({ task, lane: 'progress' as const })),
    ...doneTasks.map((task) => ({ task, lane: 'done' as const })),
  ];

  return (
    <div className="pb-root">
      <header className="pb-header">
        <div className="pb-header-left">
          <div className="pb-title-row">
            <h1 className="pb-title">{project.name}</h1>
            {queue?.repo && (
              <span className="pb-repo-pill" title={`Connected GitHub repo: ${queue.repo}`}>
                <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                {queue.repo}
              </span>
            )}
          </div>
          <div className="pb-subtitle" title={project.path}>
            {openCount} open task{openCount === 1 ? '' : 's'}
            {needsYouCount > 0 ? ` · ${needsYouCount} needing attention` : ''}
            {project.path ? ` · ${project.path}` : ''}
          </div>
        </div>

        <div className="pb-header-actions">
          {isV2 ? (
            <>
              <div className="v2-segmented" role="group" aria-label="Board view layout">
                <button
                  type="button"
                  className={`v2-seg-btn${v2BoardLayout === 'kanban' ? ' active' : ''}`}
                  onClick={() => setV2BoardLayout('kanban')}
                >
                  <LayoutGrid size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  Board
                </button>
                <button
                  type="button"
                  className={`v2-seg-btn${v2BoardLayout === 'list' ? ' active' : ''}`}
                  onClick={() => setV2BoardLayout('list')}
                >
                  <List size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  List
                </button>
              </div>
              <button
                type="button"
                className="btn btn-sm v2-gh-drawer-trigger"
                onClick={() => setV2QueueDrawerOpen(true)}
              >
                <Inbox size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                <span>GitHub Queue</span>
                <span className="v2-gh-trigger-count">{allQueueEntries.length}</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={onOpenNewTaskModal}
            >
              <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              New Task
            </button>
          )}
        </div>
      </header>

      {isV2 && v2BoardLayout === 'list' ? (
        <div className="pb-board-scroll v2-board-list-wrap">
          <div className="v2-board-list">
            {listViewTasks.length === 0 ? (
              <div className="pb-column-empty">No tasks in this project yet.</div>
            ) : (
              listViewTasks.map(({ task, lane }) => {
                const prStatus = prStatusByTaskId[task.id] ?? null;
                return (
                  <button
                    key={task.id}
                    type="button"
                    className="v2-board-list-row"
                    onClick={() => onOpenTask(task.id)}
                  >
                    <span className={`v2-list-dot is-${lane}`} aria-hidden="true" />
                    <span className="v2-list-title">{task.title}</span>
                    <span className="v2-list-meta">
                      {task.workflow && (
                        <span className="v2-list-wf">{task.workflow.name}</span>
                      )}
                      {renderPrBadge(task, prStatus)}
                      {renderCost(task)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <div className="pb-board-scroll">
          <div className={`pb-columns${isV2 ? ' v2-3col' : ''}`}>
            {!isV2 && queueColumnSection}

          {/* Column 2: Needs You */}
          <section
            className={`pb-column pb-col-needs-you${needsYouCount > 0 ? ' has-items' : ''}`}
            aria-label="Needs You"
          >
            <div className="pb-column-header">
              <div className="pb-column-title-row">
                <div className="pb-column-title-group">
                  <ShieldAlert size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="pb-col-icon" />
                  <h2 className="pb-column-title">Needs You</h2>
                  <span className="pb-column-count">{needsYouCount}</span>
                </div>
              </div>
            </div>

            <div className="pb-column-body">
              {needsYouCount === 0 ? (
                <div className="pb-column-empty">
                  <CheckCircle2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
                  <span>Nothing waiting on you right now.</span>
                </div>
              ) : (
                <>
                  {promotedMyPrs.map((pr) => {
                    const promoKey = `promoted-my-pr-${pr.number}`;
                    const isStarting = startingKey === promoKey;

                    return (
                      <article
                        key={promoKey}
                        className="pb-card pb-card-queue pb-card-attention pb-card-promoted-pr"
                      >
                        <div className="pb-badges">
                          <span className="pb-pill kind-my-pr">
                            <GitPullRequest size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            My PR · No task room yet
                          </span>
                        </div>

                        <div className="pb-card-top">
                          <div className="pb-card-title-wrap">
                            <div className="pb-card-title">
                              <span className="pb-card-num">#{pr.number}</span>
                              {pr.title}
                            </div>
                          </div>
                          {isSafeHttpUrl(pr.url) && (
                            <a
                              href={pr.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="pb-ext-link"
                              title="Open on GitHub"
                              aria-label={`Open #${pr.number} on GitHub`}
                            >
                              <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            </a>
                          )}
                        </div>

                        <div className="pb-badges">
                          {renderQueuePrCiBadge(pr)}
                          {renderReviewDecisionBadge(pr.reviewDecision)}
                          {pr.headRefName && (
                            <span className="pb-label-pill pb-promoted-branch" title={pr.headRefName}>
                              <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              {pr.headRefName}
                            </span>
                          )}
                        </div>

                        <div className="pb-promoted-actions">
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={Boolean(startingKey)}
                            onClick={() => void handleFixPromotedPr(pr)}
                          >
                            {isStarting ? (
                              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                            ) : (
                              <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            )}
                            {isStarting ? 'Creating…' : 'Fix in Task Room →'}
                          </button>
                        </div>
                      </article>
                    );
                  })}

                  {needsYouTasks.map((task) => {
                  const pending = pendingApprovalsByTaskId.get(task.id) ?? 0;
                  const prStatus = prStatusByTaskId[task.id] ?? null;
                  const isExternalPr = isExternalPrTask(task, prStatus);
                  const unaddressedCount = isExternalPr ? 0 : (prStatus?.unaddressedCommentCount ?? 0);
                  const latestComment = latestCommentFromStatus(prStatus);
                  const changesRequested =
                    !isExternalPr &&
                    prStatus?.reviewDecision?.toUpperCase() === 'CHANGES_REQUESTED';
                  const reReviewRequested = hasReReviewRequested(task, prStatus);
                  const isBusy = busyCommentTaskId === task.id;
                  const wfSummary = workflowStepSummary(task.workflow);

                  return (
                    <article
                      key={task.id}
                      className="pb-card pb-card-clickable pb-card-attention"
                      onClick={(e) => {
                        if (!(e.target as HTMLElement).closest('button, a, input, select')) {
                          onOpenTask(task.id);
                        }
                      }}
                    >
                      <div className="pb-card-top">
                        <div className="pb-card-title">
                          <button
                            type="button"
                            className="pb-card-title-btn"
                            onClick={() => onOpenTask(task.id)}
                          >
                            {task.title}
                          </button>
                        </div>
                      </div>

                      <div className="pb-badges">
                        {pending > 0 && (
                          <span className="pb-pill accent">
                            <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            {pending} approval{pending === 1 ? '' : 's'}
                          </span>
                        )}
                        {renderPrBadge(task, prStatus)}
                        {renderCiBadge(prStatus)}
                        {changesRequested && (
                          <span className="pb-pill danger">Changes Requested</span>
                        )}
                        {reReviewRequested && (
                          <span className="pb-pill accent">Re-review Requested</span>
                        )}
                      </div>

                      {unaddressedCount > 0 && prStatus && (
                        <div
                          className="pb-comment-callout"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="pb-comment-callout-head">
                            <span className="pb-comment-callout-label">
                              <MessageSquare size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              {unaddressedCount} new comment
                              {unaddressedCount === 1 ? '' : 's'}
                            </span>
                            {latestComment?.createdAt && (
                              <span className="pb-comment-callout-time">
                                {formatRelativeTime(latestComment.createdAt, nowMs)}
                              </span>
                            )}
                          </div>
                          {latestComment ? (
                            <div className="pb-comment-preview">
                              <span className="pb-comment-author">@{latestComment.author}</span>
                              {truncateInline(latestComment.body, 120)}
                            </div>
                          ) : prStatus.latestFeedback ? (
                            <div className="pb-comment-preview">
                              {truncateInline(prStatus.latestFeedback, 120)}
                            </div>
                          ) : null}
                          <div className="pb-comment-actions">
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={isBusy}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleAddressComments(task, prStatus);
                              }}
                            >
                              {isBusy ? (
                                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                              ) : (
                                <MessageSquare size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              )}
                              Address
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={isBusy}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDismissComments(task.id);
                              }}
                            >
                              Dismiss
                            </button>
                          </div>
                        </div>
                      )}

                      {(wfSummary || renderCost(task)) && (
                        <div className="pb-card-footer">
                          <span className="pb-pill-truncate" title={wfSummary ?? undefined}>
                            {wfSummary ?? ''}
                          </span>
                          {renderCost(task)}
                        </div>
                      )}
                    </article>
                  );
                })}
                </>
              )}
            </div>
          </section>

          {/* Column 3: In Progress */}
          <section className="pb-column pb-col-in-progress" aria-label="In Progress">
            <div className="pb-column-header">
              <div className="pb-column-title-row">
                <div className="pb-column-title-group">
                  <WorkflowIcon size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="pb-col-icon" />
                  <h2 className="pb-column-title">In Progress</h2>
                  <span className="pb-column-count">{inProgressTasks.length}</span>
                </div>
              </div>
            </div>

            <div className="pb-column-body">
              {inProgressTasks.length === 0 ? (
                <div className="pb-column-empty">
                  <span>No active tasks in progress.</span>
                </div>
              ) : (
                inProgressTasks.map((task) => {
                  const activeRun = activeRunByTaskId.get(task.id) ?? null;
                  const prStatus = prStatusByTaskId[task.id] ?? null;
                  const wfSummary = workflowStepSummary(task.workflow);
                  const actorLabel = activeRun
                    ? activeRun.actor_name ||
                      (activeRun.agent_id ? agentNameById.get(activeRun.agent_id) : null) ||
                      'Agent'
                    : null;
                  const liveActivity = activeRun ? runActivityByRunId[activeRun.id] : null;

                  return (
                    <article
                      key={task.id}
                      className={`pb-card pb-card-clickable${activeRun ? ' pb-card-running' : ''}`}
                      onClick={(e) => {
                        if (!(e.target as HTMLElement).closest('button, a, input, select')) {
                          onOpenTask(task.id);
                        }
                      }}
                    >
                      <div className="pb-card-top">
                        <div className="pb-card-title">
                          <button
                            type="button"
                            className="pb-card-title-btn"
                            onClick={() => onOpenTask(task.id)}
                          >
                            {task.title}
                          </button>
                        </div>
                      </div>

                      {activeRun && (
                        <div
                          className="pb-activity-pill"
                          title={liveActivity || `${actorLabel} is ${activeRun.status}`}
                        >
                          <span className="pb-activity-dot" />
                          <span className="pb-activity-text">
                            {actorLabel}: {liveActivity || activeRun.status}
                          </span>
                        </div>
                      )}

                      <div className="pb-badges">
                        {wfSummary && (
                          <span className="pb-pill">
                            <WorkflowIcon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            <span className="pb-pill-truncate">{wfSummary}</span>
                          </span>
                        )}
                        {renderPrBadge(task, prStatus)}
                        {renderCiBadge(prStatus)}
                      </div>

                      <div className="pb-card-footer">
                        <span>{formatRelativeTime(task.created_at, nowMs)}</span>
                        {renderCost(task)}
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>

          {/* Column 4: Done */}
          <section className="pb-column pb-col-done" aria-label="Done">
            <div className="pb-column-header">
              <div className="pb-column-title-row">
                <div className="pb-column-title-group">
                  <CheckCircle2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="pb-col-icon" />
                  <h2 className="pb-column-title">Done</h2>
                  <span className="pb-column-count">{doneTasks.length}</span>
                </div>
              </div>
            </div>

            <div className="pb-column-body">
              {doneTasks.length === 0 ? (
                <div className="pb-column-empty">
                  <span>Completed tasks will appear here.</span>
                </div>
              ) : (
                doneTasks.map((task) => {
                  const prStatus = prStatusByTaskId[task.id] ?? null;
                  return (
                    <article
                      key={task.id}
                      className="pb-card pb-card-clickable pb-card-done"
                      onClick={(e) => {
                        if (!(e.target as HTMLElement).closest('button, a, input, select')) {
                          onOpenTask(task.id);
                        }
                      }}
                    >
                      <div className="pb-card-top">
                        <div className="pb-card-title">
                          <button
                            type="button"
                            className="pb-card-title-btn"
                            onClick={() => onOpenTask(task.id)}
                          >
                            {task.title}
                          </button>
                        </div>
                      </div>

                      {(task.pr_url || prStatus) && (
                        <div className="pb-badges">
                          {renderPrBadge(task, prStatus)}
                          {renderCiBadge(prStatus)}
                        </div>
                      )}

                      <div className="pb-card-footer">
                        <span>
                          {formatRelativeTime(task.closed_at ?? task.created_at, nowMs)}
                        </span>
                        {renderCost(task)}
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>
        </div>
      </div>
      )}

      {isV2 && v2QueueDrawerOpen && (
        <div className="v2-gh-drawer-overlay" role="dialog" aria-modal="true" aria-label="GitHub Queue">
          <div
            className="v2-gh-drawer-backdrop"
            aria-hidden="true"
            onClick={() => setV2QueueDrawerOpen(false)}
          />
          <div className="v2-gh-drawer">
            <div className="v2-gh-drawer-top">
              <span className="v2-gh-drawer-heading">GitHub Queue</span>
              <button
                type="button"
                className="btn-icon"
                aria-label="Close GitHub Queue"
                onClick={() => setV2QueueDrawerOpen(false)}
              >
                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </button>
            </div>
            <div className="v2-gh-drawer-body">{queueColumnSection}</div>
          </div>
        </div>
      )}
    </div>
  );
}
