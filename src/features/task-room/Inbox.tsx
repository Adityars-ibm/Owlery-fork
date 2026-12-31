import { useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  ListTodo,
  Loader2,
  SkipForward,
  Tag,
  XCircle,
} from 'lucide-react';
import {
  decideApproval,
  type Agent,
  type Approval,
  type Task,
} from '../../api';
import { AgentIcon, ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { Markdown } from '../../ui/Markdown';
import { getBudgetGuardrailStats, validateBudgetCeiling } from './guardrailUtils';

interface InboxViewProps {
  approvals: Approval[];
  tasks: Task[];
  agents: Agent[];
  activeTaskId?: string | null;
  taskCostUsd?: number;
  onOpenTaskBoard: (taskId: string) => void;
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

function formatApprovalBrief(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\n')) return trimmed;

  const hasInlineList = /(?:^|[:.;]\s+)\(1\)\s+/.test(trimmed) && /\s+\(2\)\s+/.test(trimmed);
  const hasCallout = /\s+(?:Rejected|Recommendation|Question|Next steps):/i.test(trimmed);
  if (!hasInlineList && !hasCallout) return trimmed;

  let text = trimmed;
  if (hasCallout) {
    text = text.replace(/\s+(Rejected|Next steps|Question):\s*/gi, '\n\n**$1:** ');
    text = text.replace(/\s+(Recommendation):\s*/gi, '\n\n> **$1:** ');
  }

  if (hasInlineList) {
    const sections = text.split('\n\n');
    text = sections
      .map((section) => {
        if (!/(?:^|[:.;]\s+)\(1\)\s+/.test(section) || !/\s+\(2\)\s+/.test(section)) {
          return section;
        }
        const match = section.match(/^(.*?(?:^|[:.;]))\s*(\(1\)\s+[\s\S]*)$/);
        if (!match) return section;
        const intro = match[1].trim();
        let rest = match[2];
        const items: { num: number; body: string }[] = [];
        let n = 1;
        while (true) {
          const curRe = new RegExp(`^\\(${n}\\)\\s+`);
          if (!curRe.test(rest)) break;
          rest = rest.replace(curRe, '');
          const nextMarker = new RegExp(`(?:^|[:.;])\\s+\\(${n + 1}\\)\\s+`);
          const nextMatch = nextMarker.exec(rest);
          if (!nextMatch) {
            items.push({ num: n, body: rest.trim() });
            break;
          }
          const cutIdx = nextMatch.index + (nextMatch[0].startsWith(' ') ? 0 : 1);
          items.push({ num: n, body: rest.slice(0, cutIdx).trim() });
          rest = rest.slice(nextMatch.index + nextMatch[0].length - `(${n + 1}) `.length);
          n += 1;
        }
        if (items.length < 2) return section;
        const bullets = items.map(({ num, body }) => {
          const formattedBody = body.replace(
            /^([a-zA-Z0-9_./-]+)(?=\s)/,
            (token) => `**${token}**`
          );
          return `- **${num}.** ${formattedBody}`;
        });
        return intro ? `${intro}\n\n${bullets.join('\n')}` : bullets.join('\n');
      })
      .join('\n\n');
  }

  return text;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function cleanHandle(raw: string): string {
  return raw.replace(/^@+/, '').trim();
}

export function InboxView({
  approvals,
  tasks,
  agents,
  activeTaskId,
  taskCostUsd,
  onOpenTaskBoard,
  onRefresh,
  onError,
}: InboxViewProps) {
  const [notesById, setNotesById] = useState<Record<string, string>>({});
  const [ceilingById, setCeilingById] = useState<Record<string, string>>({});
  const [unlimitedById, setUnlimitedById] = useState<Record<string, boolean>>({});
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [decidingAction, setDecidingAction] = useState<
    'approved' | 'rejected' | 'skip' | 'dismiss' | null
  >(null);
  const [batchApproving, setBatchApproving] = useState(false);

  const taskMap = useMemo(() => {
    const map = new Map<string, Task>();
    for (const task of tasks) {
      map.set(task.id, task);
    }
    return map;
  }, [tasks]);

  const knownAgentNames = useMemo(
    () => new Set(agents.map((a) => a.name.toLowerCase())),
    [agents]
  );

  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.status === 'pending'),
    [approvals]
  );

  const batchApprovable = useMemo(
    () =>
      pendingApprovals.filter(
        (a) => a.kind !== 'guardrail_budget' && a.kind !== 'workflow_proposal'
      ),
    [pendingApprovals]
  );

  const resolvedApprovals = useMemo(
    () => approvals.filter((a) => a.status !== 'pending'),
    [approvals]
  );

  const handleDecision = async (
    approval: Approval,
    decision: 'approved' | 'rejected',
    action?: 'skip' | 'dismiss'
  ) => {
    if (decidingId || batchApproving) return;
    const isBudgetGuardrail = approval.kind === 'guardrail_budget' && decision === 'approved';
    const isUnlimited = Boolean(unlimitedById[approval.id]);
    const liveSpend = approval.task_id && approval.task_id === activeTaskId ? taskCostUsd : undefined;
    const stats = getBudgetGuardrailStats(
      approval.title,
      approval.brief,
      liveSpend,
      approval.task_id ? taskMap.get(approval.task_id)?.max_cost_usd : undefined
    );
    const rawCeiling = ceilingById[approval.id] ?? stats.defaultCeiling;
    const validation = isBudgetGuardrail
      ? validateBudgetCeiling(rawCeiling, isUnlimited, stats.currentSpend)
      : { valid: true, parsed: undefined, error: null };
    if (isBudgetGuardrail && !validation.valid) {
      return;
    }

    setDecidingId(approval.id);
    setDecidingAction(action ?? decision);
    try {
      const note = notesById[approval.id]?.trim();
      await decideApproval(approval.id, {
        decision,
        ...(action ? { action } : {}),
        note: note || undefined,
        ...(isBudgetGuardrail
          ? isUnlimited
            ? { unlimited: true }
            : validation.parsed !== undefined
              ? { new_max_cost_usd: validation.parsed }
              : {}
          : {}),
      });
      setNotesById((prev) => {
        const next = { ...prev };
        delete next[approval.id];
        return next;
      });
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setDecidingId(null);
      setDecidingAction(null);
    }
  };

  const handleApproveAll = async () => {
    if (batchApproving || decidingId || batchApprovable.length < 2) return;
    setBatchApproving(true);
    try {
      for (const approval of batchApprovable) {
        setDecidingId(approval.id);
        setDecidingAction('approved');
        await decideApproval(approval.id, { decision: 'approved' });
      }
    } catch (err) {
      onError(err);
    } finally {
      setDecidingId(null);
      setDecidingAction(null);
      setBatchApproving(false);
      onRefresh();
    }
  };

  const renderCard = (item: Approval) => {
    const isPending = item.status === 'pending';
    const linkedTask = item.task_id ? taskMap.get(item.task_id) : undefined;
    const requesterName = cleanHandle(item.agent_name);
    const targetName = item.next_agent ? cleanHandle(item.next_agent) : requesterName;
    const noteValue = notesById[item.id] ?? '';
    const hasNote = noteValue.trim().length > 0;
    const isWorkflowProposal = item.kind === 'workflow_proposal';
    const isWorkflowApproval = !isWorkflowProposal && item.workflow_step_index != null;
    const isBudgetGuardrail = item.kind === 'guardrail_budget';
    const isGuardrail = isBudgetGuardrail;
    const isStandardApproval = !isWorkflowApproval && !isWorkflowProposal && !isGuardrail;
    const isGitHubRequester = requesterName.toLowerCase() === 'github';
    const isBusy = decidingId === item.id;
    const isDisabled = isBusy || batchApproving;
    const isUnlimited = Boolean(unlimitedById[item.id]);
    const liveSpend = item.task_id && item.task_id === activeTaskId ? taskCostUsd : undefined;
    const budgetStats = isBudgetGuardrail
      ? getBudgetGuardrailStats(item.title, item.brief, liveSpend, linkedTask?.max_cost_usd)
      : null;
    const ceilingInputValue = budgetStats ? (ceilingById[item.id] ?? budgetStats.defaultCeiling) : '';
    const budgetValidation = budgetStats
      ? validateBudgetCeiling(ceilingInputValue, isUnlimited, budgetStats.currentSpend)
      : { valid: true, parsed: undefined, error: null };

    return (
      <article
        key={item.id}
        className={`card approval-card ${isPending ? 'pending' : 'resolved'}`}
      >
        <div className="approval-header">
          <div className="approval-title-group">
            <h3 className="approval-title">{item.title}</h3>
            {!isPending && (
              <span
                className={`badge badge-status ${
                  item.status === 'approved' ? 'badge-completed' : 'badge-failed'
                }`}
              >
                {item.status === 'approved' && (
                  <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                {item.status === 'rejected' && (
                  <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                {item.status}
              </span>
            )}
          </div>
          <div className="approval-header-right">
            <span className="badge badge-info badge-mono">
              <AgentIcon name={requesterName} size={ICON_SIZE.xs} />@{requesterName}
            </span>
            {linkedTask && linkedTask.id !== activeTaskId && (
              <button
                type="button"
                className="approval-task-btn"
                onClick={() => onOpenTaskBoard(linkedTask.id)}
                title={`Open "${linkedTask.title}" on Chat`}
              >
                <ListTodo size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                {linkedTask.title}
              </button>
            )}
            <span className="task-timestamp">{formatTimestamp(item.created_at)}</span>
          </div>
        </div>

        <div className="approval-brief">
          <Markdown
            content={formatApprovalBrief(item.brief)}
            knownAgentNames={knownAgentNames}
          />
        </div>

        {isPending ? (
          <>
            {isBudgetGuardrail && budgetStats ? (
              <div className="approval-guardrail-controls">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={isUnlimited}
                    onChange={(e) =>
                      setUnlimitedById((prev) => ({ ...prev, [item.id]: e.target.checked }))
                    }
                  />
                  <span>Switch task budget to unlimited</span>
                </label>
                {!isUnlimited && (
                  <div className="guardrail-ceiling-field">
                    <input
                      type="number"
                      min={Math.max(0.01, budgetStats.currentSpend + 0.01).toFixed(2)}
                      step="1"
                      className={`input input-sm${!budgetValidation.valid ? ' is-invalid' : ''}`}
                      placeholder={`Above ${budgetStats.currentSpend.toFixed(2)} Bobcoins`}
                      aria-label={`New budget ceiling (Bobcoins) for ${item.title}`}
                      aria-invalid={!budgetValidation.valid}
                      value={ceilingInputValue}
                      onChange={(e) =>
                        setCeilingById((prev) => ({ ...prev, [item.id]: e.target.value }))
                      }
                    />
                    {!budgetValidation.valid && budgetValidation.error && (
                      <span className="guardrail-validation-error" role="alert">
                        {budgetValidation.error}
                      </span>
                    )}
                  </div>
                )}
              </div>
            ) : isWorkflowProposal ? (
              <div className="approval-handoff-inline">
                <span className="approval-handoff-label">
                  On approve <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                </span>
                <span className="approval-handoff-prompt">
                  Starts the proposed workflow immediately on this task.
                </span>
              </div>
            ) : (
              <div className="approval-handoff-inline">
                <span className="approval-handoff-label">
                  On approve <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                </span>
                <span className="mention-chip">@{targetName}</span>
                {item.next_event && (
                  <span className="badge-event">
                    <Tag size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    {item.next_event}
                  </span>
                )}
                {item.next_prompt && (
                  <span className="approval-handoff-prompt">· {item.next_prompt}</span>
                )}
              </div>
            )}

            <div className="approval-decision">
              <textarea
                className="textarea approval-note-input"
                placeholder="Optional feedback, constraints, or changes requested..."
                aria-label={`Feedback note for ${item.title}`}
                value={noteValue}
                disabled={isDisabled}
                onChange={(e) =>
                  setNotesById((prev) => ({
                    ...prev,
                    [item.id]: e.target.value,
                  }))
                }
              />
              <div className="approval-decision-footer">
                <span className="approval-decision-hint">
                  {isWorkflowProposal
                    ? hasNote
                      ? `Reject sends your feedback back to @${requesterName}; Approve starts the workflow.`
                      : 'Approve to start this workflow, or Reject (with optional feedback note).'
                    : isWorkflowApproval
                      ? hasNote
                        ? `Send Back to Revise re-runs this step with your feedback.`
                        : 'Approve to continue, Skip Step to move on, Dismiss to pause, or add feedback to revise.'
                      : isStandardApproval
                        ? isGitHubRequester
                          ? 'Dismiss closes this alert silently, or Approve & Continue.'
                          : hasNote
                            ? `Note will wake @${requesterName} to revise if requesting changes.`
                            : 'Dismiss closes silently, or add a note to request changes.'
                        : 'Reject to keep paused, or Approve & Continue.'}
                </span>
                <div className="approval-decision-actions">
                  {isWorkflowApproval ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={isDisabled}
                        onClick={() => void handleDecision(item, 'rejected', 'dismiss')}
                      >
                        {isBusy && decidingAction === 'dismiss' ? (
                          <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <XCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        )}
                        Dismiss
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={isDisabled}
                        onClick={() => void handleDecision(item, 'rejected', 'skip')}
                      >
                        {isBusy && decidingAction === 'skip' ? (
                          <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <SkipForward size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        )}
                        Skip Step
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={isDisabled || !hasNote}
                        title="Enter revision feedback above to re-run this step"
                        onClick={() => void handleDecision(item, 'rejected')}
                      >
                        {isBusy && decidingAction === 'rejected' ? (
                          <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <XCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        )}
                        Send Back to Revise
                      </button>
                    </>
                  ) : isStandardApproval ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={isDisabled}
                        onClick={() => void handleDecision(item, 'rejected', 'dismiss')}
                      >
                        {isBusy && decidingAction === 'dismiss' ? (
                          <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <XCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        )}
                        Dismiss
                      </button>
                      {hasNote && !isGitHubRequester && (
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={isDisabled}
                          onClick={() => void handleDecision(item, 'rejected')}
                        >
                          {isBusy && decidingAction === 'rejected' ? (
                            <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <XCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                          )}
                          Request Changes
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={isDisabled}
                      onClick={() => void handleDecision(item, 'rejected')}
                    >
                      {isBusy && decidingAction === 'rejected' ? (
                        <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                      ) : (
                        <XCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      )}
                      Reject
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={isDisabled || (isBudgetGuardrail && !budgetValidation.valid)}
                    onClick={() => void handleDecision(item, 'approved')}
                  >
                    {isBusy && decidingAction === 'approved' ? (
                      <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <CheckCircle2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    )}
                    {isWorkflowProposal ? 'Approve & Start Workflow' : 'Approve & Continue'}
                  </button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="approval-resolved-footer">
            {item.decided_at && (
              <span className="task-timestamp">
                {item.status === 'approved' ? 'approved' : 'rejected'}{' '}
                {formatTimestamp(item.decided_at)}
              </span>
            )}
            {item.decision_note && (
              <div className="approval-note-box">
                <span className="approval-note-label">Decision note:</span> {item.decision_note}
              </div>
            )}
          </div>
        )}
      </article>
    );
  };

  return (
    <div className="view-scroll">
      <section className="memory-section">
        <div className="memory-section-header">
          <h2 className="memory-section-title">
            <Clock size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            Pending
            <span className={`tab-count${pendingApprovals.length > 0 ? ' alert' : ''}`}>
              {pendingApprovals.length}
            </span>
          </h2>
          {batchApprovable.length >= 2 && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={batchApproving || Boolean(decidingId)}
              onClick={() => void handleApproveAll()}
            >
              {batchApproving ? (
                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
              ) : (
                <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              )}
              Approve All ({batchApprovable.length})
            </button>
          )}
        </div>
        {pendingApprovals.length === 0 ? (
          <div className="card approval-empty">
            <CheckCircle2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            <span>All caught up — no approvals waiting on you right now.</span>
          </div>
        ) : (
          <div className="approval-list">{pendingApprovals.map(renderCard)}</div>
        )}
      </section>

      {resolvedApprovals.length > 0 && (
        <section className="memory-section">
          <div className="memory-section-header">
            <h2 className="memory-section-title">
              <CheckCircle2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
              Resolved
              <span className="tab-count">{resolvedApprovals.length}</span>
            </h2>
          </div>
          <div className="approval-list">{resolvedApprovals.map(renderCard)}</div>
        </section>
      )}
    </div>
  );
}
