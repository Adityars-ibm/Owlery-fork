import { useEffect, useMemo, useRef, useState } from 'react';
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
import { cancelRun, getRun, type Agent, type Run, type RunStatus, type Task } from './api';
import { BobcoinIcon, ICON_SIZE, ICON_STROKE } from './icons';

export type RunsScope = 'task' | 'all';

interface RunsProps {
  runs: Run[];
  agents: Agent[];
  tasks?: Task[];
  scope?: RunsScope;
  onScopeChange?: (scope: RunsScope) => void;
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

/**
 * Isolated leaf timer ticking every 1000ms only for active runs so the
 * full Runs list never re-renders on a global interval.
 */
function LiveDuration({ startedAt }: { startedAt: string }) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  return <>{formatDuration(startedAt, null, nowMs)}</>;
}

function needsDetailFetch(run: Run, cached: Run | undefined): boolean {
  const hasInlineDetails = Boolean(run.prompt || run.output);
  if (hasInlineDetails) return false;
  if (!cached) return true;
  // Re-fetch if the cached snapshot was still active when fetched, but the run has since ended.
  const cachedActive = cached.status === 'running' || cached.status === 'queued';
  const currentActive = run.status === 'running' || run.status === 'queued';
  return cachedActive && !currentActive;
}

export function Runs({
  runs,
  agents,
  tasks,
  scope,
  onScopeChange,
  onRetryRun,
  onRefresh,
  onError,
}: RunsProps) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState<'all' | RunStatus>('all');
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [detailsById, setDetailsById] = useState<Record<string, Run>>({});
  const [loadingDetailIds, setLoadingDetailIds] = useState<Set<string>>(() => new Set());
  const [detailErrorById, setDetailErrorById] = useState<Record<string, string>>({});
  const inFlightRef = useRef<Set<string>>(new Set());

  const agentMap = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const agent of agents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agents]);

  const taskMap = useMemo(() => {
    const map = new Map<string, Task>();
    for (const task of tasks ?? []) {
      map.set(task.id, task);
    }
    return map;
  }, [tasks]);

  const sortedRuns = useMemo(() => {
    const copy = [...runs].sort((a, b) => {
      const ta = new Date(a.started_at).getTime();
      const tb = new Date(b.started_at).getTime();
      return tb - ta;
    });
    if (filter === 'all') return copy;
    return copy.filter((r) => r.status === filter);
  }, [runs, filter]);

  const fetchRunDetails = async (runId: string) => {
    if (inFlightRef.current.has(runId)) return;
    inFlightRef.current.add(runId);
    setLoadingDetailIds((prev) => {
      const next = new Set(prev);
      next.add(runId);
      return next;
    });
    setDetailErrorById((prev) => {
      if (!(runId in prev)) return prev;
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    try {
      const full = await getRun(runId);
      setDetailsById((prev) => ({ ...prev, [runId]: full }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDetailErrorById((prev) => ({ ...prev, [runId]: msg }));
    } finally {
      inFlightRef.current.delete(runId);
      setLoadingDetailIds((prev) => {
        if (!prev.has(runId)) return prev;
        const next = new Set(prev);
        next.delete(runId);
        return next;
      });
    }
  };

  // Refresh details for any currently expanded run whose status finished after summary fetch
  useEffect(() => {
    for (const run of runs) {
      if (!expandedIds.has(run.id)) continue;
      if (detailErrorById[run.id]) continue;
      if (needsDetailFetch(run, detailsById[run.id])) {
        void fetchRunDetails(run.id);
      }
    }
  }, [runs, expandedIds, detailsById, detailErrorById]);

  const toggleExpand = (run: Run) => {
    const willExpand = !expandedIds.has(run.id);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (willExpand) {
        next.add(run.id);
      } else {
        next.delete(run.id);
      }
      return next;
    });
    if (willExpand && needsDetailFetch(run, detailsById[run.id])) {
      void fetchRunDetails(run.id);
    }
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
      <div className="view-toolbar runs-toolbar">
        <div className="view-subheading">
          Live and historical Bob CLI executions, sorted newest first.
        </div>

        <div className="runs-toolbar-controls">
          {scope !== undefined && onScopeChange && (
            <div className="filter-pills runs-scope-toggle" role="group" aria-label="Runs scope">
              <button
                type="button"
                className={`filter-pill${scope === 'task' ? ' active' : ''}`}
                aria-pressed={scope === 'task'}
                onClick={() => onScopeChange('task')}
              >
                Current Task
              </button>
              <button
                type="button"
                className={`filter-pill${scope === 'all' ? ' active' : ''}`}
                aria-pressed={scope === 'all'}
                onClick={() => onScopeChange('all')}
              >
                All Project Runs
              </button>
            </div>
          )}

          <div className="filter-pills">
            {STATUS_FILTERS.map((status) => (
              <button
                key={status}
                type="button"
                className={`filter-pill${filter === status ? ' active' : ''}`}
                aria-pressed={filter === status}
                onClick={() => setFilter(status)}
              >
                {status}
              </button>
            ))}
          </div>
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
            const cached = detailsById[run.id];
            const promptText = run.prompt || cached?.prompt || '';
            const outputText = run.output || cached?.output || '';
            const errorText = run.error ?? cached?.error ?? null;
            const isLoadingDetails = loadingDetailIds.has(run.id);
            const detailError = detailErrorById[run.id];

            const isOrchestrator = run.actor_type === 'orchestrator' || (!run.actor_type && !run.agent_id);
            const agent = run.agent_id ? agentMap.get(run.agent_id) : undefined;
            const actorLabel = isOrchestrator
              ? run.actor_name || 'orchestrator'
              : agent?.name ?? (run.actor_name || run.agent_id?.slice(0, 8) || 'agent');
            const isActive = run.status === 'queued' || run.status === 'running';
            const canCancel = isActive;
            const canRetry =
              Boolean(onRetryRun) &&
              (isOrchestrator
                ? run.status === 'failed'
                : Boolean(run.agent_id) && (run.status === 'failed' || run.status === 'cancelled'));
            const isCancelling = cancellingId === run.id;
            const isRetrying = retryingId === run.id;
            const linkedTask = run.task_id ? taskMap.get(run.task_id) : undefined;

            let formattedActions: string | null = null;
            if (isOrchestrator && outputText) {
              try {
                const parsed = JSON.parse(outputText) as { actions?: Array<{ type: string }> };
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
                    onClick={() => toggleExpand(run)}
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

                    {run.task_id === null ? (
                      <span className="badge badge-warning badge-mono" title="Project-level run (no task room)">
                        Project-level
                      </span>
                    ) : scope === 'all' && linkedTask ? (
                      <span className="badge badge-idle run-task-badge" title={`Task: ${linkedTask.title}`}>
                        {linkedTask.title}
                      </span>
                    ) : null}

                    <span className={`badge badge-status badge-${run.status}`}>
                      <StatusIcon status={run.status} />
                      {run.status}
                    </span>

                    <div className="run-stats">
                      <span className="run-stat" title="Estimated cost (Bobcoins)">
                        <BobcoinIcon size={ICON_SIZE.xs} />
                        {run.cost_usd.toFixed(4)}
                      </span>
                      <span className="run-stat" title="Duration">
                        <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        {isActive && !run.finished_at ? (
                          <LiveDuration startedAt={run.started_at} />
                        ) : (
                          formatDuration(run.started_at, run.finished_at, Date.now())
                        )}
                      </span>
                      <span className="run-stat" title="Started at">
                        {formatTime(run.started_at)}
                      </span>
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
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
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
                          <span className="bobcoin-amount">
                            max_cost override:{' '}
                            <BobcoinIcon size={ICON_SIZE.xs} />
                            {run.max_cost_override_usd.toFixed(2)}
                          </span>
                        )}
                    </div>

                    {isLoadingDetails ? (
                      <div className="run-detail-loading" role="status">
                        <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        <span>Loading run details…</span>
                      </div>
                    ) : detailError ? (
                      <div className="run-pre error" role="alert">
                        <span>Failed to load run details: {detailError}</span>{' '}
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void fetchRunDetails(run.id)}
                        >
                          <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          Retry
                        </button>
                      </div>
                    ) : (
                      <>
                        <div>
                          <div className="run-detail-label">Prompt</div>
                          <pre className="run-pre">{promptText || '(empty)'}</pre>
                        </div>

                        {outputText && (
                          <div>
                            <div className="run-detail-label">
                              {formattedActions ? 'Orchestrator Actions' : 'Output'}
                            </div>
                            <pre className="run-pre">{formattedActions ?? outputText}</pre>
                          </div>
                        )}
                      </>
                    )}

                    {errorText && (
                      <div>
                        <div className="run-detail-label">Error</div>
                        <pre className="run-pre error">{errorText}</pre>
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
