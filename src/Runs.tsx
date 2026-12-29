import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  RotateCcw,
  Square,
  XCircle,
} from 'lucide-react';
import { cancelRun, type Agent, type Run, type RunStatus } from './api';
import { ICON_SIZE, ICON_STROKE } from './icons';

interface RunsProps {
  runs: Run[];
  agents: Agent[];
  onRetryRun?: (runId: string) => void | Promise<void>;
  onRefresh: () => void | Promise<void>;
  onError: (err: unknown) => void;
}

const STATUS_FILTERS: Array<'all' | RunStatus> = [
  'all',
  'running',
  'queued',
  'completed',
  'failed',
  'cancelled',
];

function formatDuration(startedAt: string, finishedAt: string | null, nowMs: number): string {
  const start = new Date(startedAt).getTime();
  if (Number.isNaN(start)) return '—';
  const end = finishedAt ? new Date(finishedAt).getTime() : nowMs;
  const elapsedSec = Math.max(0, (end - start) / 1000);
  if (elapsedSec < 60) {
    return `${elapsedSec.toFixed(1)}s`;
  }
  const mins = Math.floor(elapsedSec / 60);
  const secs = Math.floor(elapsedSec % 60);
  return `${mins}m ${secs}s`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function StatusIcon({ status }: { status: RunStatus }) {
  switch (status) {
    case 'running':
      return <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />;
    case 'queued':
      return <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    case 'completed':
      return <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    case 'failed':
      return <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    case 'cancelled':
      return <Ban size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
  }
}

export function Runs({ runs, agents, onRetryRun, onRefresh, onError }: RunsProps) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState<'all' | RunStatus>('all');
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasActiveRun = useMemo(
    () => runs.some((r) => r.status === 'running' || r.status === 'queued'),
    [runs]
  );

  useEffect(() => {
    if (!hasActiveRun) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [hasActiveRun]);

  const agentMap = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const agent of agents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agents]);

  const sortedRuns = useMemo(() => {
    const copy = [...runs].sort((a, b) => {
      const ta = new Date(a.started_at).getTime();
      const tb = new Date(b.started_at).getTime();
      return tb - ta;
    });
    if (filter === 'all') return copy;
    return copy.filter((r) => r.status === filter);
  }, [runs, filter]);

  const toggleExpand = (runId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(runId)) {
        next.delete(runId);
      } else {
        next.add(runId);
      }
      return next;
    });
  };

  const handleCancel = async (runId: string) => {
    setCancellingId(runId);
    try {
      const updated = await cancelRun(runId);
      await onRefresh();
      if (updated.status === 'running' || updated.status === 'queued') {
        onError(
          new Error(
            `Run ${runId.slice(0, 8)} could not be cancelled (status: ${updated.status}).`
          )
        );
      }
    } catch (err) {
      onError(err);
    } finally {
      setCancellingId((prev) => (prev === runId ? null : prev));
    }
  };

  const handleRetry = async (runId: string) => {
    if (!onRetryRun) return;
    setRetryingId(runId);
    try {
      await Promise.resolve(onRetryRun(runId));
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setRetryingId(null);
    }
  };

  return (
    <div className="view-scroll">
      <div className="view-toolbar">
        <div className="view-subheading">
          Live and historical Bob CLI executions, sorted newest first.
        </div>

        <div className="filter-pills">
          {STATUS_FILTERS.map((status) => (
            <button
              key={status}
              type="button"
              className={`filter-pill${filter === status ? ' active' : ''}`}
              onClick={() => setFilter(status)}
            >
              {status}
            </button>
          ))}
        </div>
      </div>

      {sortedRuns.length === 0 ? (
        <div className="empty-state empty-state-compact">
          <div className="empty-state-icon">
            <Activity size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
          </div>
          <h3>No runs {filter !== 'all' ? `with status "${filter}"` : 'yet'}</h3>
          <p>Runs appear here whenever an agent is woken manually or triggered via the board.</p>
        </div>
      ) : (
        <div className="runs-list">
          {sortedRuns.map((run) => {
            const expanded = expandedIds.has(run.id);
            const isOrchestrator = run.actor_type === 'orchestrator' || !run.agent_id;
            const agent = run.agent_id ? agentMap.get(run.agent_id) : undefined;
            const actorLabel = isOrchestrator
              ? run.actor_name || 'orchestrator'
              : agent?.name ?? run.agent_id?.slice(0, 8) ?? 'agent';
            const canCancel = run.status === 'queued' || run.status === 'running';
            const canRetry =
              !isOrchestrator &&
              Boolean(onRetryRun) &&
              (run.status === 'failed' || run.status === 'cancelled');
            const isCancelling = cancellingId === run.id;
            const isRetrying = retryingId === run.id;
            let formattedActions: string | null = null;
            if (isOrchestrator && run.output) {
              try {
                const parsed = JSON.parse(run.output) as { actions?: Array<{ type: string }> };
                if (Array.isArray(parsed.actions)) {
                  formattedActions = parsed.actions
                    .map((a, idx) => `${idx + 1}. ${a.type}: ${JSON.stringify(a)}`)
                    .join('\n');
                }
              } catch {
                formattedActions = null;
              }
            }

            return (
              <div key={run.id} className="card run-card">
                <div className="run-row-top">
                  <button
                    type="button"
                    className="run-summary"
                    onClick={() => toggleExpand(run.id)}
                    aria-expanded={expanded}
                  >
                    <span className="run-chevron">
                      {expanded ? (
                        <ChevronDown size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
                      ) : (
                        <ChevronRight size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
                      )}
                    </span>

                    <span className="run-agent">
                      {isOrchestrator ? actorLabel : `@${actorLabel}`}
                    </span>

                    {isOrchestrator && (
                      <span className="badge badge-info badge-mono">orchestrator</span>
                    )}

                    <span className={`badge badge-status badge-${run.status}`}>
                      <StatusIcon status={run.status} />
                      {run.status}
                    </span>

                    <div className="run-stats">
                      <span className="run-stat" title="Estimated cost">
                        ${run.cost_usd.toFixed(4)}
                      </span>
                      <span className="run-stat" title="Duration">
                        <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        {formatDuration(run.started_at, run.finished_at, nowMs)}
                      </span>
                      <span title="Started at">{formatTime(run.started_at)}</span>
                    </div>
                  </button>

                  {canCancel && (
                    <div className="run-cancel-wrap">
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => void handleCancel(run.id)}
                        disabled={isCancelling}
                      >
                        {isCancelling ? (
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                        Cancel
                      </button>
                    </div>
                  )}

                  {canRetry && (
                    <div className="run-cancel-wrap">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleRetry(run.id)}
                        disabled={isRetrying}
                      >
                        {isRetrying ? (
                          <Loader2 size={11} className="spin" />
                        ) : (
                          <RotateCcw size={11} />
                        )}
                        Retry
                      </button>
                    </div>
                  )}
                </div>

                {expanded && (
                  <div className="run-details">
                    <div className="agent-limits">
                      <span>run id: {run.id}</span>
                      <span>started: {formatTime(run.started_at)}</span>
                      {run.finished_at && <span>finished: {formatTime(run.finished_at)}</span>}
                      {run.trigger_message_id && <span>trigger msg: {run.trigger_message_id}</span>}
                      {run.max_turns_override !== null && run.max_turns_override !== undefined && (
                        <span>max_turns override: {run.max_turns_override}</span>
                      )}
                      {run.max_cost_override_usd !== null &&
                        run.max_cost_override_usd !== undefined && (
                          <span>max_cost override: ${run.max_cost_override_usd.toFixed(2)}</span>
                        )}
                    </div>

                    <div>
                      <div className="run-detail-label">Prompt</div>
                      <pre className="run-pre">{run.prompt || '(empty)'}</pre>
                    </div>

                    {run.output && (
                      <div>
                        <div className="run-detail-label">
                          {formattedActions ? 'Orchestrator Actions' : 'Output'}
                        </div>
                        <pre className="run-pre">{formattedActions ?? run.output}</pre>
                      </div>
                    )}

                    {run.error && (
                      <div>
                        <div className="run-detail-label">Error</div>
                        <pre className="run-pre error">{run.error}</pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
