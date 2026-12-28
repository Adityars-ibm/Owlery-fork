import { useMemo, useState } from 'react';
import {
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock,
  Inbox,
  ListTodo,
  Loader2,
  Tag,
  XCircle,
} from 'lucide-react';
import {
  decideApproval,
  type Agent,
  type Approval,
  type Task,
} from './api';
import { Markdown } from './Markdown';

interface InboxViewProps {
  approvals: Approval[];
  tasks: Task[];
  agents: Agent[];
  onOpenTaskBoard: (taskId: string) => void;
  onRefresh: () => void;
  onError: (err: unknown) => void;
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
  onOpenTaskBoard,
  onRefresh,
  onError,
}: InboxViewProps) {
  const [notesById, setNotesById] = useState<Record<string, string>>({});
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [decidingAction, setDecidingAction] = useState<'approved' | 'rejected' | null>(null);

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

  const resolvedApprovals = useMemo(
    () => approvals.filter((a) => a.status !== 'pending'),
    [approvals]
  );

  const handleDecision = async (approval: Approval, decision: 'approved' | 'rejected') => {
    if (decidingId) return;
    setDecidingId(approval.id);
    setDecidingAction(decision);
    try {
      const note = notesById[approval.id]?.trim();
      await decideApproval(approval.id, {
        decision,
        note: note || undefined,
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

  const renderCard = (item: Approval) => {
    const isPending = item.status === 'pending';
    const isBusy = decidingId === item.id;
    const linkedTask = item.task_id ? taskMap.get(item.task_id) : undefined;
    const targetName = item.next_agent ? cleanHandle(item.next_agent) : cleanHandle(item.agent_name);
    const noteValue = notesById[item.id] ?? '';

    return (
      <article
        key={item.id}
        className={`card approval-card ${isPending ? 'pending' : 'resolved'}`}
      >
        <div className="approval-header">
          <div className="approval-title-group">
            <h3 className="approval-title">{item.title}</h3>
            <span
              className={`badge ${
                item.status === 'pending'
                  ? 'badge-warning'
                  : item.status === 'approved'
                  ? 'badge-completed'
                  : 'badge-failed'
              }`}
            >
              {item.status === 'pending' && <Clock size={11} />}
              {item.status === 'approved' && <CheckCircle2 size={11} />}
              {item.status === 'rejected' && <XCircle size={11} />}
              {item.status}
            </span>
          </div>
          <span className="task-timestamp">{formatTimestamp(item.created_at)}</span>
        </div>

        <div className="approval-meta">
          <span className="badge badge-info badge-mono">
            <Bot size={10} />@{cleanHandle(item.agent_name)}
          </span>
          {linkedTask && (
            <button
              type="button"
              className="approval-task-btn"
              onClick={() => onOpenTaskBoard(linkedTask.id)}
              title={`Open "${linkedTask.title}" on User Board`}
            >
              <ListTodo size={11} />
              {linkedTask.title}
            </button>
          )}
        </div>

        <div className="approval-brief">
          <Markdown content={item.brief} knownAgentNames={knownAgentNames} />
        </div>

        {isPending ? (
          <>
            <div className="approval-handoff">
              <div className="approval-handoff-row">
                <span className="approval-handoff-label">
                  On approve <ArrowRight size={12} /> wakes
                </span>
                <span className="mention-chip">@{targetName}</span>
                {item.next_event && (
                  <span className="badge-event">
                    <Tag size={10} style={{ marginRight: 4, verticalAlign: '-1px' }} />
                    {item.next_event}
                  </span>
                )}
              </div>
              {item.next_prompt && (
                <div className="approval-handoff-prompt">{item.next_prompt}</div>
              )}
            </div>

            <div className="approval-decision">
              <textarea
                className="textarea approval-note-input"
                placeholder="Optional feedback, constraints, or changes requested..."
                aria-label={`Feedback note for ${item.title}`}
                value={noteValue}
                disabled={isBusy}
                onChange={(e) =>
                  setNotesById((prev) => ({
                    ...prev,
                    [item.id]: e.target.value,
                  }))
                }
              />
              <div className="approval-decision-actions">
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={isBusy}
                  onClick={() => void handleDecision(item, 'rejected')}
                >
                  {isBusy && decidingAction === 'rejected' ? (
                    <Loader2 size={14} className="spin" />
                  ) : (
                    <XCircle size={14} />
                  )}
                  Reject / Request Changes
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={isBusy}
                  onClick={() => void handleDecision(item, 'approved')}
                >
                  {isBusy && decidingAction === 'approved' ? (
                    <Loader2 size={14} className="spin" />
                  ) : (
                    <CheckCircle2 size={14} />
                  )}
                  Approve & Continue
                </button>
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
      <div className="view-toolbar">
        <div>
          <h2 className="view-heading">
            <Inbox size={16} />
            Needs You
          </h2>
          <div className="view-subheading">
            Review agent briefs and sign off before Owlery wakes the next step in the workflow.
          </div>
        </div>
      </div>

      <section className="memory-section">
        <div className="memory-section-header">
          <h3 className="memory-section-title">
            <Clock size={15} />
            Pending
            <span className={`tab-count${pendingApprovals.length > 0 ? ' alert' : ''}`}>
              {pendingApprovals.length}
            </span>
          </h3>
        </div>
        {pendingApprovals.length === 0 ? (
          <div className="card approval-empty">
            <CheckCircle2 size={16} />
            <span>All caught up — no approvals waiting on you right now.</span>
          </div>
        ) : (
          <div className="approval-list">{pendingApprovals.map(renderCard)}</div>
        )}
      </section>

      {resolvedApprovals.length > 0 && (
        <section className="memory-section">
          <div className="memory-section-header">
            <h3 className="memory-section-title">
              <CheckCircle2 size={15} />
              Resolved
              <span className="tab-count">{resolvedApprovals.length}</span>
            </h3>
          </div>
          <div className="approval-list">{resolvedApprovals.map(renderCard)}</div>
        </section>
      )}
    </div>
  );
}
