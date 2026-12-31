import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  Inbox,
  Loader2,
  MessageSquare,
  RotateCcw,
  Square,
  Tag,
  User,
  Wrench,
  X,
} from 'lucide-react';
import { AgentIcon, BobcoinIcon, ICON_SIZE, ICON_STROKE } from './icons';
import type { Agent, Approval, Message, Run, Task } from './api';
import { selectPrimaryTaskAgent } from '../shared/routing';
import { Markdown } from './Markdown';
import {
  DeferredMarkdown,
  TASK_STARTERS,
  copyTextToClipboard,
  extractFailedAgentName,
  formatRunDuration,
  formatTimestamp,
} from './components/board/boardUtils';
import { InlineApprovalCard } from './components/board/InlineApprovalCard';
import { TaskComposer, type TaskComposerHandle } from './components/board/TaskComposer';
import './ux-enhancements.css';

interface BoardProps {
  projectId: string;
  projectPath?: string;
  task: Task;
  taskCostUsd?: number;
  messages: Message[];
  agents: Agent[];
  taskRuns: Run[];
  pendingApprovals?: Approval[];
  runActivityByRunId: Record<string, string>;
  activityLogByRunId?: Record<string, string[]>;
  streamingTextByRunId?: Record<string, string>;
  focusComposerToken?: number;
  reopeningTask?: boolean;
  onReopenTask?: () => void;
  onCancelRun: (runId: string) => void | Promise<void>;
  onRetryRun?: (runId: string) => void | Promise<void>;
  onDecideApproval?: (
    approvalId: string,
    decision: 'approved' | 'rejected',
    note?: string,
    opts?: { new_max_cost_usd?: number; unlimited?: boolean },
    action?: 'skip' | 'dismiss'
  ) => Promise<void>;
  onOpenRuns?: () => void;
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

export function Board({
  projectId,
  projectPath,
  task,
  taskCostUsd,
  messages,
  agents,
  taskRuns,
  pendingApprovals,
  runActivityByRunId,
  activityLogByRunId,
  streamingTextByRunId,
  focusComposerToken,
  reopeningTask = false,
  onReopenTask,
  onCancelRun,
  onRetryRun,
  onDecideApproval,
  onOpenRuns,
  onRefresh,
  onError,
}: BoardProps) {
  const isTaskDone = task.status === 'done';
  const primaryAgent = useMemo(
    () => selectPrimaryTaskAgent(agents, { fallbackToPaused: true }),
    [agents]
  );
  const hasReviewer = useMemo(
    () => agents.some((a) => a.name.toLowerCase() === 'reviewer'),
    [agents]
  );

  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [retryingRunId, setRetryingRunId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [expandedStepRunIds, setExpandedStepRunIds] = useState<Set<string>>(() => new Set());
  const [showJumpButton, setShowJumpButton] = useState(false);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<TaskComposerHandle | null>(null);
  const isNearBottomRef = useRef(true);
  const prevCountRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  const agentById = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const agent of agents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agents]);

  const runById = useMemo(() => {
    const map = new Map<string, Run>();
    for (const run of taskRuns) {
      map.set(run.id, run);
    }
    return map;
  }, [taskRuns]);

  const knownAgentNames = useMemo(
    () => new Set(agents.map((a) => a.name.toLowerCase())),
    [agents]
  );

  const activeRuns = useMemo(
    () => taskRuns.filter((r) => r.status === 'running' || r.status === 'queued'),
    [taskRuns]
  );

  const streamingRuns = useMemo(() => {
    if (isTaskDone) return [];
    return taskRuns.filter((r) => {
      if (r.status !== 'running') return false;
      const hasText = Boolean(streamingTextByRunId?.[r.id]?.trim());
      const hasSteps = (activityLogByRunId?.[r.id]?.length ?? 0) > 0;
      return hasText || hasSteps;
    });
  }, [taskRuns, streamingTextByRunId, activityLogByRunId, isTaskDone]);

  const sortedMessages = useMemo(() => {
    const copy = [...messages];
    copy.sort((a, b) => {
      const ta = new Date(a.created_at).getTime();
      const tb = new Date(b.created_at).getTime();
      if (Number.isNaN(ta) || Number.isNaN(tb)) return a.created_at.localeCompare(b.created_at);
      return ta - tb;
    });
    return copy;
  }, [messages]);

  const completedRunByMsgId = useMemo(() => {
    const result = new Map<string, Run>();
    const legacyMessages: Message[] = [];
    const usedRunIds = new Set<string>();

    // Fast O(1) lookup via msg.run_id when present
    for (const msg of sortedMessages) {
      if (msg.author_type !== 'agent') continue;
      if (msg.run_id) {
        const direct = runById.get(msg.run_id);
        if (direct && direct.status === 'completed' && direct.finished_at) {
          result.set(msg.id, direct);
          usedRunIds.add(direct.id);
        }
        continue;
      }
      legacyMessages.push(msg);
    }

    if (legacyMessages.length === 0) return result;

    const completedRuns = taskRuns.filter(
      (r) => r.status === 'completed' && r.finished_at && !usedRunIds.has(r.id)
    );
    if (completedRuns.length === 0) return result;

    const candidates: Array<{ msgId: string; run: Run; delta: number }> = [];
    for (const msg of legacyMessages) {
      const msgTime = new Date(msg.created_at).getTime();
      if (Number.isNaN(msgTime)) continue;
      const authorLower = msg.author_name.toLowerCase();

      for (const run of completedRuns) {
        if (!run.agent_id) {
          if (run.actor_name && run.actor_name.toLowerCase() === authorLower) {
            const finishTime = new Date(run.finished_at!).getTime();
            if (!Number.isNaN(finishTime)) {
              const delta = Math.abs(msgTime - finishTime);
              if (delta <= 10_000) candidates.push({ msgId: msg.id, run, delta });
            }
          }
          continue;
        }
        const agent = agentById.get(run.agent_id);
        if (!agent || agent.name.toLowerCase() !== authorLower) continue;
        const finishTime = new Date(run.finished_at!).getTime();
        if (Number.isNaN(finishTime)) continue;
        const delta = Math.abs(msgTime - finishTime);
        if (delta <= 10_000) {
          candidates.push({ msgId: msg.id, run, delta });
        }
      }
    }

    candidates.sort((a, b) => a.delta - b.delta);
    const usedMsgIds = new Set<string>();
    for (const c of candidates) {
      if (usedMsgIds.has(c.msgId) || usedRunIds.has(c.run.id)) continue;
      usedMsgIds.add(c.msgId);
      usedRunIds.add(c.run.id);
      result.set(c.msgId, c.run);
    }
    return result;
  }, [taskRuns, sortedMessages, agentById, runById]);

  const failedRunByMsgId = useMemo(() => {
    const result = new Map<string, Run>();
    const legacyMessages: Message[] = [];
    const usedRunIds = new Set<string>();

    // Fast O(1) lookup via msg.run_id when present
    for (const msg of sortedMessages) {
      if (msg.author_type !== 'system') continue;
      if (msg.run_id) {
        const direct = runById.get(msg.run_id);
        if (direct && direct.status === 'failed') {
          result.set(msg.id, direct);
          usedRunIds.add(direct.id);
        }
        continue;
      }
      legacyMessages.push(msg);
    }

    if (legacyMessages.length === 0) return result;

    const failedRuns = taskRuns.filter((r) => r.status === 'failed' && !usedRunIds.has(r.id));
    if (failedRuns.length === 0) return result;

    const candidates: Array<{ msgId: string; run: Run; delta: number }> = [];
    for (const msg of legacyMessages) {
      const msgTime = new Date(msg.created_at).getTime();
      if (Number.isNaN(msgTime)) continue;

      const agentLower = extractFailedAgentName(msg.body);
      if (!agentLower) continue;

      for (const run of failedRuns) {
        if (!run.agent_id) {
          if (!run.actor_name || run.actor_name.toLowerCase() !== agentLower) {
            continue;
          }
        } else {
          const agent = agentById.get(run.agent_id);
          if (!agent || agent.name.toLowerCase() !== agentLower) continue;
        }
        const refIso = run.finished_at ?? run.started_at;
        const refTime = new Date(refIso).getTime();
        if (Number.isNaN(refTime)) continue;
        const delta = Math.abs(msgTime - refTime);
        if (delta <= 60_000) {
          candidates.push({ msgId: msg.id, run, delta });
        }
      }
    }

    candidates.sort((a, b) => a.delta - b.delta);
    const usedMsgIds = new Set<string>();
    for (const c of candidates) {
      if (usedMsgIds.has(c.msgId) || usedRunIds.has(c.run.id)) continue;
      usedMsgIds.add(c.msgId);
      usedRunIds.add(c.run.id);
      result.set(c.msgId, c.run);
    }
    return result;
  }, [taskRuns, sortedMessages, agentById, runById]);

  const visiblePendingApprovals = useMemo(() => {
    if (isTaskDone || !pendingApprovals || pendingApprovals.length === 0) {
      return [];
    }
    return pendingApprovals;
  }, [isTaskDone, pendingApprovals]);

  const streamingFingerprint = useMemo(() => {
    if (streamingRuns.length === 0) return '';
    return streamingRuns
      .map((r) => `${r.id}:${streamingTextByRunId?.[r.id]?.length ?? 0}:${activityLogByRunId?.[r.id]?.length ?? 0}`)
      .join('|');
  }, [streamingRuns, streamingTextByRunId, activityLogByRunId]);

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    const el = feedRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setShowJumpButton(false);
    isNearBottomRef.current = true;
  };

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const count = messages.length;
    const isInitial = prevCountRef.current === 0 && count > 0;
    const hasNew = count > prevCountRef.current;
    prevCountRef.current = count;

    if (isInitial) {
      scrollToBottom('auto');
    } else if (hasNew) {
      if (isNearBottomRef.current) {
        scrollToBottom('smooth');
      } else {
        setShowJumpButton(true);
      }
    }
  }, [messages]);

  useEffect(() => {
    if (!streamingFingerprint) return;
    if (isNearBottomRef.current) {
      scrollToBottom('auto');
    }
  }, [streamingFingerprint]);

  useEffect(() => {
    prevCountRef.current = 0;
    isNearBottomRef.current = true;
    setShowJumpButton(false);
  }, [projectId, task.id]);

  const handleScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 100;
    isNearBottomRef.current = near;
    if (near) {
      setShowJumpButton(false);
    }
  };

  const handleCopyMessage = async (msg: Message) => {
    const ok = await copyTextToClipboard(msg.body);
    if (!ok) return;
    setCopiedMsgId(msg.id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedMsgId((prev) => (prev === msg.id ? null : prev));
      copyTimerRef.current = null;
    }, 1500);
  };

  const handleRetryRun = async (runId: string) => {
    if (!onRetryRun || retryingRunId === runId) return;
    setRetryingRunId(runId);
    try {
      await Promise.resolve(onRetryRun(runId));
    } catch (err) {
      onError(err);
    } finally {
      setRetryingRunId((prev) => (prev === runId ? null : prev));
    }
  };

  const toggleStepsExpanded = (runId: string) => {
    setExpandedStepRunIds((prev) => {
      const next = new Set(prev);
      if (next.has(runId)) {
        next.delete(runId);
      } else {
        next.add(runId);
      }
      return next;
    });
  };

  return (
    <div className="board-layout">
      {activeRuns.length > 0 && !isTaskDone && (
        <div className="working-bar" role="status" aria-live="polite">
          <span className="working-bar-label">Currently working:</span>
          {activeRuns.map((run) => {
            const agent = run.agent_id ? agentById.get(run.agent_id) : undefined;
            const label = agent?.name ?? (run.actor_name || run.agent_id?.slice(0, 8) || 'agent');
            const isCancelling = cancellingRunId === run.id;
            const liveActivity = runActivityByRunId[run.id];
            return (
              <span key={run.id} className="working-pill">
                {run.status === 'running' ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                <span>@{label}</span>
                {run.status === 'running' && liveActivity ? (
                  <span className="working-pill-activity" title={liveActivity}>
                    · {liveActivity}
                  </span>
                ) : (
                  <span>{run.status === 'running' ? 'working...' : 'queued'}</span>
                )}
                <button
                  type="button"
                  className="working-pill-cancel"
                  title={isCancelling ? `Cancelling @${label} run...` : `Cancel @${label} run`}
                  aria-label={isCancelling ? `Cancelling ${label} run` : `Cancel ${label} run`}
                  disabled={isCancelling}
                  onClick={() => {
                    setCancellingRunId(run.id);
                    void Promise.resolve(onCancelRun(run.id)).finally(() => {
                      setCancellingRunId((prev) => (prev === run.id ? null : prev));
                    });
                  }}
                >
                  {isCancelling ? (
                    <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div className="message-feed-wrap">
        <div className="message-feed" ref={feedRef} onScroll={handleScroll}>
          <div className="message-feed-inner">
          {sortedMessages.length === 0 && streamingRuns.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-icon">
                <MessageSquare size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
              </div>
              <h3>No messages yet</h3>
              <p>
                {primaryAgent
                  ? `Message @${primaryAgent.name} directly — no @tag needed. Use @reviewer${
                      hasReviewer ? '' : ' or another @agent'
                    } when you want a fresh-eyes review or targeted handoff.`
                  : 'Add an agent (like @engineer) to start chatting in this task room.'}
              </p>
              {!isTaskDone && (
                <div className="starter-chips">
                  {TASK_STARTERS.map((starter) => (
                    <button
                      key={starter.label}
                      type="button"
                      className="starter-chip"
                      onClick={() => composerRef.current?.applyStarter(starter.prompt)}
                    >
                      {starter.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              {sortedMessages.map((msg) => {
                const matchedCompletedRun = completedRunByMsgId.get(msg.id);
                const matchedFailedRun = failedRunByMsgId.get(msg.id);
                const isCopied = copiedMsgId === msg.id;
                const isRetrying = matchedFailedRun ? retryingRunId === matchedFailedRun.id : false;

                const messageContents = (
                  <>
                    <div className="message-body">
                      <Markdown
                        content={msg.body}
                        knownAgentNames={knownAgentNames}
                        projectPath={projectPath}
                      />
                    </div>

                    {msg.mentions.length > 0 && (
                      <div className="message-footer-mentions">
                        <span>Mentions:</span>
                        {msg.mentions.map((mention) => (
                          <span key={mention} className="mention-chip">
                            @{mention}
                          </span>
                        ))}
                      </div>
                    )}

                    {matchedCompletedRun && (
                      <div className="message-run-footer">
                        <span className="message-run-stat" title="Run duration">
                          <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          {formatRunDuration(
                            matchedCompletedRun.started_at,
                            matchedCompletedRun.finished_at
                          )}
                        </span>
                        <span className="message-run-stat" title="Estimated run cost (Bobcoins)">
                          <BobcoinIcon size={ICON_SIZE.xs} />
                          {matchedCompletedRun.cost_usd.toFixed(4)}
                        </span>
                        {onOpenRuns && (
                          <button
                            type="button"
                            className="message-run-link"
                            onClick={onOpenRuns}
                          >
                            <span>View run</span>
                            <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          </button>
                        )}
                      </div>
                    )}

                    {matchedFailedRun && onRetryRun && !isTaskDone && (
                      <div className="message-retry-row">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={isRetrying}
                          onClick={() => void handleRetryRun(matchedFailedRun.id)}
                        >
                          {isRetrying ? (
                            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          )}
                          {isRetrying ? 'Retrying...' : 'Retry'}
                        </button>
                      </div>
                    )}
                  </>
                );

                return (
                  <article
                    key={msg.id}
                    className={`message-card author-${msg.author_type}`}
                  >
                    <div className="message-meta">
                      <span className={`message-author ${msg.author_type}`}>
                        {msg.author_type === 'user' && (
                          <User size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        )}
                        {msg.author_type === 'agent' && (
                          <AgentIcon name={msg.author_name} size={ICON_SIZE.sm} />
                        )}
                        {msg.author_type === 'system' && (
                          <Cpu size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        )}
                        {msg.author_type === 'agent' ? `@${msg.author_name}` : msg.author_name}
                      </span>

                      {msg.event_type && (
                        <span className="badge-event" title="Event type">
                          <Tag size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          {msg.event_type}
                        </span>
                      )}

                      {msg.hop_count > 0 && (
                        <span className="hop-badge" title="Agent handoff hop count">
                          hop {msg.hop_count}
                        </span>
                      )}

                      <span className="message-time">{formatTimestamp(msg.created_at)}</span>

                      <button
                        type="button"
                        className={`msg-copy-btn${isCopied ? ' copied' : ''}`}
                        onClick={() => void handleCopyMessage(msg)}
                        title={isCopied ? 'Copied' : 'Copy message'}
                        aria-label={isCopied ? 'Copied message' : 'Copy message'}
                      >
                        {isCopied ? (
                          <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        ) : (
                          <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                        <span>{isCopied ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>

                    {messageContents}
                  </article>
                );
              })}

              {streamingRuns.map((run) => {
                const agent = run.agent_id ? agentById.get(run.agent_id) : undefined;
                const label = agent?.name ?? run.actor_name ?? run.agent_id?.slice(0, 8) ?? 'agent';
                const streamText = streamingTextByRunId?.[run.id] ?? '';
                const steps = activityLogByRunId?.[run.id] ?? [];
                const latestStep =
                  steps.length > 0 ? steps[steps.length - 1] : runActivityByRunId[run.id];
                const isStepsExpanded = expandedStepRunIds.has(run.id);
                const isCancelling = cancellingRunId === run.id;

                return (
                  <article
                    key={`stream-${run.id}`}
                    className="message-card author-agent streaming"
                    aria-live="polite"
                  >
                    <div className="message-meta">
                      <span className="message-author agent">
                        <AgentIcon name={label} size={ICON_SIZE.sm} />@{label}
                      </span>
                      <span className="streaming-live-badge">
                        <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        streaming
                      </span>
                      <button
                        type="button"
                        className="streaming-cancel-btn"
                        disabled={isCancelling}
                        aria-label={`Cancel ${label} run`}
                        onClick={() => {
                          setCancellingRunId(run.id);
                          void Promise.resolve(onCancelRun(run.id)).finally(() => {
                            setCancellingRunId((prev) => (prev === run.id ? null : prev));
                          });
                        }}
                      >
                        <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        <span>{isCancelling ? 'Cancelling...' : 'Cancel'}</span>
                      </button>
                    </div>

                    {steps.length > 0 && (
                      <div className="streaming-steps">
                        <button
                          type="button"
                          className="streaming-steps-toggle"
                          aria-expanded={isStepsExpanded}
                          onClick={() => toggleStepsExpanded(run.id)}
                        >
                          {isStepsExpanded ? (
                            <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          ) : (
                            <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          )}
                          <Wrench size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          <span className="streaming-steps-count">
                            {steps.length} {steps.length === 1 ? 'step' : 'steps'}
                          </span>
                          {!isStepsExpanded && latestStep && (
                            <span className="streaming-steps-latest" title={latestStep}>
                              {latestStep}
                            </span>
                          )}
                        </button>
                        {isStepsExpanded && (
                          <ol className="streaming-steps-list">
                            {steps.map((step, idx) => (
                              <li key={`${run.id}-step-${idx}`} className="streaming-step-item">
                                {step}
                              </li>
                            ))}
                          </ol>
                        )}
                      </div>
                    )}

                    <div className="message-body streaming-output">
                      {streamText.trim().length > 0 ? (
                        <>
                          <DeferredMarkdown
                            content={streamText}
                            knownAgentNames={knownAgentNames}
                            projectPath={projectPath}
                          />
                          <span className="streaming-cursor-row">
                            <span className="streaming-cursor" aria-hidden="true" />
                          </span>
                        </>
                      ) : (
                        <span className="streaming-cursor-row">
                          <span className="streaming-cursor" aria-hidden="true" />
                          <span>{latestStep || 'Working...'}</span>
                        </span>
                      )}
                    </div>
                  </article>
                );
              })}
            </>
          )}
          </div>
        </div>

        {showJumpButton && (
          <button
            type="button"
            className="btn btn-primary btn-sm jump-latest-btn"
            onClick={() => scrollToBottom('smooth')}
          >
            <ArrowDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            Jump to latest
          </button>
        )}
      </div>

      {visiblePendingApprovals.length > 0 && (
        <section className="inline-approvals-strip" aria-label="Pending approvals">
          <div className="inline-approvals-inner">
            <div className="inline-approvals-heading">
              <Inbox size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              <span>Needs You ({visiblePendingApprovals.length})</span>
            </div>
            {visiblePendingApprovals.map((approval) => (
              <InlineApprovalCard
                key={approval.id}
                approval={approval}
                taskCostUsd={taskCostUsd}
                taskMaxCostUsd={task.max_cost_usd}
                knownAgentNames={knownAgentNames}
                projectPath={projectPath}
                onDecideApproval={onDecideApproval}
                onError={onError}
              />
            ))}
          </div>
        </section>
      )}

      <TaskComposer
        ref={composerRef}
        projectId={projectId}
        taskId={task.id}
        isTaskDone={isTaskDone}
        agents={agents}
        primaryAgent={primaryAgent}
        hasReviewer={hasReviewer}
        hasRunningRun={activeRuns.some((r) => r.status === 'running')}
        focusComposerToken={focusComposerToken}
        reopeningTask={reopeningTask}
        onReopenTask={onReopenTask}
        onMessageSent={() => {
          isNearBottomRef.current = true;
        }}
        onRefresh={onRefresh}
        onError={onError}
      />
    </div>
  );
}
