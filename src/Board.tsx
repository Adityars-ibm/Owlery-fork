import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  ArrowDown,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  Inbox,
  Loader2,
  MessageSquare,
  MessagesSquare,
  RotateCcw,
  Send,
  SkipForward,
  Square,
  Tag,
  User,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { AgentIcon, BobcoinIcon, ICON_SIZE, ICON_STROKE } from './icons';
import {
  postMessage,
  type Agent,
  type Approval,
  type Message,
  type MessageChannel,
  type Run,
  type Task,
} from './api';
import { Markdown } from './Markdown';
import { getBudgetGuardrailStats, validateBudgetCeiling } from './guardrailUtils';
import './ux-enhancements.css';
import './orchestrator-chat.css';

interface BoardProps {
  projectId: string;
  projectPath?: string;
  task: Task;
  taskCostUsd?: number;
  channel: MessageChannel;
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
  onSwitchToUserChat?: () => void;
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

interface TaskStarter {
  label: string;
  prompt: string;
}

const TASK_STARTERS: readonly TaskStarter[] = [
  {
    label: 'Review a PR',
    prompt: 'Please review <PR URL> for bugs, edge cases, and test gaps.',
  },
  {
    label: 'Research & Spec',
    prompt: 'Investigate <topic> and propose a design spec before implementation.',
  },
  {
    label: 'Fix a bug',
    prompt: 'Find and fix <bug description>, run tests, and report the result.',
  },
  {
    label: 'Plan & Execute',
    prompt: 'Break down and implement <goal>, verifying everything before finishing.',
  },
];

function DeferredMarkdown({
  content,
  knownAgentNames,
  projectPath,
}: {
  content: string;
  knownAgentNames: Set<string>;
  projectPath?: string;
}) {
  const deferredContent = useDeferredValue(content);
  return (
    <Markdown
      content={deferredContent}
      knownAgentNames={knownAgentNames}
      projectPath={projectPath}
    />
  );
}

function formatTimestamp(iso: string): string {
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

function formatRunDuration(startedAt: string, finishedAt: string | null): string {
  const start = new Date(startedAt).getTime();
  const end = finishedAt ? new Date(finishedAt).getTime() : Date.now();
  if (Number.isNaN(start) || Number.isNaN(end)) return '—';
  const sec = Math.max(0, (end - start) / 1000);
  if (sec < 60) {
    return `${sec.toFixed(1)}s`;
  }
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${mins}m ${rem}s`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }

  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    el.style.pointerEvents = 'none';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function extractFailedAgentName(body: string): string | null {
  const match = /^Run failed for @([^\s:]+)/.exec(body);
  return match ? match[1].toLowerCase() : null;
}

function isOrchestratorFailureMessage(body: string): boolean {
  return /^Orchestrator paused due to error:/i.test(body);
}

export function Board({
  projectId,
  projectPath,
  task,
  taskCostUsd,
  channel,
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
  onSwitchToUserChat,
  onCancelRun,
  onRetryRun,
  onDecideApproval,
  onOpenRuns,
  onRefresh,
  onError,
}: BoardProps) {
  const isAgentBoard = channel === 'agents';
  const isTaskDone = task.status === 'done';
  const draftKey = `${task.id}:${channel}`;

  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [retryingRunId, setRetryingRunId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [expandedStepRunIds, setExpandedStepRunIds] = useState<Set<string>>(() => new Set());
  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>({});
  const [approvalCeilings, setApprovalCeilings] = useState<Record<string, string>>({});
  const [approvalUnlimited, setApprovalUnlimited] = useState<Record<string, boolean>>({});
  const [decidingApproval, setDecidingApproval] = useState<{
    id: string;
    action: 'approved' | 'rejected' | 'skip' | 'dismiss';
  } | null>(null);
  const [showJumpButton, setShowJumpButton] = useState(false);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isNearBottomRef = useRef(true);
  const prevCountRef = useRef(0);
  const draftsRef = useRef<Map<string, string>>(new Map());
  const activeDraftKeyRef = useRef(draftKey);
  const copyTimerRef = useRef<number | null>(null);

  const setDraftBody = (nextBody: string) => {
    setBody(nextBody);
    if (!nextBody) {
      draftsRef.current.delete(activeDraftKeyRef.current);
    } else {
      draftsRef.current.set(activeDraftKeyRef.current, nextBody);
    }
  };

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
      // Suppress raw Orchestrator JSON streaming bubbles in Chat
      if (r.actor_type === 'orchestrator' || (!r.actor_type && !r.agent_id)) return false;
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

    // Fast O(1) lookup via msg.run_id when present (supports both agents & orchestrator)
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

      const isOrchErr = isOrchestratorFailureMessage(msg.body);
      const agentLower = isOrchErr ? null : extractFailedAgentName(msg.body);
      if (!isOrchErr && !agentLower) continue;

      for (const run of failedRuns) {
        if (isOrchErr) {
          if (run.actor_type !== 'orchestrator' && run.agent_id) continue;
          if (run.actor_type === 'agent' && !run.agent_id) continue;
        } else {
          if (!run.agent_id) {
            if (run.actor_type !== 'agent' || !run.actor_name || run.actor_name.toLowerCase() !== agentLower) {
              continue;
            }
          } else {
            const agent = agentById.get(run.agent_id);
            if (!agent || agent.name.toLowerCase() !== agentLower) continue;
          }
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
    if (isAgentBoard || isTaskDone || !pendingApprovals || pendingApprovals.length === 0) {
      return [];
    }
    return pendingApprovals;
  }, [isAgentBoard, isTaskDone, pendingApprovals]);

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
    activeDraftKeyRef.current = draftKey;
    setBody(draftsRef.current.get(draftKey) ?? '');

    prevCountRef.current = 0;
    isNearBottomRef.current = true;
    setShowJumpButton(false);
  }, [projectId, draftKey]);

  useEffect(() => {
    if (!focusComposerToken || isAgentBoard || isTaskDone) return;
    const rafId = window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [focusComposerToken, isAgentBoard, isTaskDone]);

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

  const applyTaskStarter = (prompt: string) => {
    setDraftBody(prompt);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const start = prompt.indexOf('<');
      const end = prompt.indexOf('>');
      if (start >= 0 && end > start) {
        el.setSelectionRange(start, end + 1);
      } else {
        el.setSelectionRange(prompt.length, prompt.length);
      }
    });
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

  const handleDecideApproval = async (
    approval: Approval,
    decision: 'approved' | 'rejected',
    action?: 'skip' | 'dismiss'
  ) => {
    if (!onDecideApproval || decidingApproval?.id === approval.id) return;
    const isBudgetApprove = approval.kind === 'guardrail_budget' && decision === 'approved';
    const isUnlimited = Boolean(approvalUnlimited[approval.id]);
    const stats = getBudgetGuardrailStats(
      approval.title,
      approval.brief,
      taskCostUsd,
      task.max_cost_usd
    );
    const rawCeiling = approvalCeilings[approval.id] ?? stats.defaultCeiling;
    const validation = isBudgetApprove
      ? validateBudgetCeiling(rawCeiling, isUnlimited, stats.currentSpend)
      : { valid: true, parsed: undefined, error: null };
    if (isBudgetApprove && !validation.valid) {
      return;
    }

    const note = (approvalNotes[approval.id] ?? '').trim();
    const opts = isBudgetApprove
      ? isUnlimited
        ? { unlimited: true }
        : validation.parsed !== undefined
          ? { new_max_cost_usd: validation.parsed }
          : undefined
      : undefined;
    setDecidingApproval({ id: approval.id, action: action ?? decision });
    try {
      await onDecideApproval(approval.id, decision, note || undefined, opts, action);
      setApprovalNotes((prev) => {
        if (!(approval.id in prev)) return prev;
        const next = { ...prev };
        delete next[approval.id];
        return next;
      });
    } catch (err) {
      onError(err);
    } finally {
      setDecidingApproval((prev) => (prev?.id === approval.id ? null : prev));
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

  const handleSend = async () => {
    const trimmed = body.trim();
    if (!trimmed || sending || isTaskDone || isAgentBoard) return;

    const sendDraftKey = activeDraftKeyRef.current;

    setSending(true);
    try {
      await postMessage(projectId, {
        body: trimmed,
        task_id: task.id,
        channel: 'user',
        author_type: 'user',
        author_name: 'user',
        event_type: null,
      });
      draftsRef.current.delete(sendDraftKey);
      if (activeDraftKeyRef.current === sendDraftKey) {
        setBody('');
      }
      isNearBottomRef.current = true;
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  return (
    <div className={`board-layout board-channel-${channel}`}>
      {activeRuns.length > 0 && !isTaskDone && (
        <div className="working-bar" role="status" aria-live="polite">
          <span className="working-bar-label">Currently working:</span>
          {activeRuns.map((run) => {
            const isOrchestrator = run.actor_type === 'orchestrator' || (!run.actor_type && !run.agent_id);
            const agent = run.agent_id ? agentById.get(run.agent_id) : undefined;
            const label = isOrchestrator
              ? run.actor_name || 'orchestrator'
              : agent?.name ?? (run.actor_name || run.agent_id?.slice(0, 8) || 'agent');
            const isCancelling = cancellingRunId === run.id;
            const liveActivity = runActivityByRunId[run.id];
            return (
              <span key={run.id} className="working-pill">
                {run.status === 'running' ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                <span>{isOrchestrator ? label : `@${label}`}</span>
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
                {isAgentBoard ? (
                  <MessagesSquare size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
                ) : (
                  <MessageSquare size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
                )}
              </div>
              <h3>{isAgentBoard ? 'No specialist activity yet' : 'No messages yet'}</h3>
              <p>
                {isAgentBoard
                  ? 'Internal specialist logs, Orchestrator delegations, and worker completion reports for this task appear here.'
                  : 'Write naturally to the Task Orchestrator — no @tags needed. It plans work, delegates to specialists automatically, and posts summaries here.'}
              </p>
              {!isAgentBoard && !isTaskDone && (
                <div className="starter-chips">
                  {TASK_STARTERS.map((starter) => (
                    <button
                      key={starter.label}
                      type="button"
                      className="starter-chip"
                      onClick={() => applyTaskStarter(starter.prompt)}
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
                const isOrchestratorMsg =
                  msg.author_type === 'agent' && msg.author_name.toLowerCase() === 'orchestrator';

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
                    className={`message-card author-${msg.author_type}${
                      isOrchestratorMsg ? ' author-orchestrator' : ''
                    }`}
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

                    {isOrchestratorMsg ? (
                      <div className="message-orchestrator-body">{messageContents}</div>
                    ) : (
                      messageContents
                    )}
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
          {visiblePendingApprovals.map((approval) => {
            const isDeciding = decidingApproval?.id === approval.id;
            const decidingApprovalAction = isDeciding ? decidingApproval.action : null;
            const note = approvalNotes[approval.id] ?? '';
            const hasNote = note.trim().length > 0;
            const requesterName = approval.agent_name.replace(/^@+/, '').trim();
            const isWorkflowApproval = approval.workflow_step_index != null;
            const isBudgetGuardrail = approval.kind === 'guardrail_budget';
            const isGuardrail = isBudgetGuardrail || approval.kind === 'guardrail_wakes';
            const isStandardApproval = !isWorkflowApproval && !isGuardrail;
            const isGitHubRequester = requesterName.toLowerCase() === 'github';
            const isUnlimited = Boolean(approvalUnlimited[approval.id]);
            const budgetStats = isBudgetGuardrail
              ? getBudgetGuardrailStats(
                  approval.title,
                  approval.brief,
                  taskCostUsd,
                  task.max_cost_usd
                )
              : null;
            const ceilingValue = budgetStats
              ? (approvalCeilings[approval.id] ?? budgetStats.defaultCeiling)
              : '';
            const budgetValidation = budgetStats
              ? validateBudgetCeiling(ceilingValue, isUnlimited, budgetStats.currentSpend)
              : { valid: true, parsed: undefined, error: null };

            return (
              <div key={approval.id} className="inline-approval-card">
                <div className="inline-approval-header">
                  <div className="inline-approval-title-group">
                    <span className="inline-approval-title">{approval.title}</span>
                    <span className="mention-chip">@{requesterName}</span>
                    {approval.next_agent && (
                      <span className="inline-approval-meta">
                        <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        <span>@{approval.next_agent.replace(/^@+/, '').trim()}</span>
                      </span>
                    )}
                  </div>
                  <span className="message-time">{formatTimestamp(approval.created_at)}</span>
                </div>

                {approval.brief && (
                  <div className="inline-approval-brief">
                    <Markdown
                      content={approval.brief}
                      knownAgentNames={knownAgentNames}
                      projectPath={projectPath}
                    />
                  </div>
                )}

                {isBudgetGuardrail && budgetStats && (
                  <div className="approval-guardrail-controls">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={isUnlimited}
                        onChange={(e) =>
                          setApprovalUnlimited((prev) => ({
                            ...prev,
                            [approval.id]: e.target.checked,
                          }))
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
                          aria-label={`New budget ceiling (Bobcoins) for ${approval.title}`}
                          aria-invalid={!budgetValidation.valid}
                          value={ceilingValue}
                          onChange={(e) =>
                            setApprovalCeilings((prev) => ({
                              ...prev,
                              [approval.id]: e.target.value,
                            }))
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
                )}

                <div className="inline-approval-actions">
                  <input
                    type="text"
                    className="input input-sm inline-approval-note"
                    placeholder="Optional note or requested changes..."
                    aria-label={`Decision note for ${approval.title}`}
                    value={note}
                    disabled={isDeciding || !onDecideApproval}
                    onChange={(e) => {
                      const val = e.target.value;
                      setApprovalNotes((prev) => ({ ...prev, [approval.id]: val }));
                    }}
                  />
                  <div className="inline-approval-btns">
                    {isWorkflowApproval ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          disabled={isDeciding || !onDecideApproval}
                          onClick={() => void handleDecideApproval(approval, 'rejected', 'dismiss')}
                        >
                          {isDeciding && decidingApprovalAction === 'dismiss' ? (
                            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          )}
                          Dismiss
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={isDeciding || !onDecideApproval}
                          onClick={() => void handleDecideApproval(approval, 'rejected', 'skip')}
                        >
                          {isDeciding && decidingApprovalAction === 'skip' ? (
                            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <SkipForward size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          )}
                          Skip Step
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={isDeciding || !onDecideApproval || !hasNote}
                          title="Enter revision feedback above to re-run this step"
                          onClick={() => void handleDecideApproval(approval, 'rejected')}
                        >
                          {isDeciding && decidingApprovalAction === 'rejected' ? (
                            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          )}
                          Send Back to Revise
                        </button>
                      </>
                    ) : isStandardApproval ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          disabled={isDeciding || !onDecideApproval}
                          onClick={() => void handleDecideApproval(approval, 'rejected', 'dismiss')}
                        >
                          {isDeciding && decidingApprovalAction === 'dismiss' ? (
                            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          )}
                          Dismiss
                        </button>
                        {hasNote && !isGitHubRequester && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={isDeciding || !onDecideApproval}
                            onClick={() => void handleDecideApproval(approval, 'rejected')}
                          >
                            {isDeciding && decidingApprovalAction === 'rejected' ? (
                              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                            ) : (
                              <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            )}
                            Request Changes
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={isDeciding || !onDecideApproval}
                        onClick={() => void handleDecideApproval(approval, 'rejected')}
                      >
                        {isDeciding && decidingApprovalAction === 'rejected' ? (
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                        Reject
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={
                        isDeciding ||
                        !onDecideApproval ||
                        (isBudgetGuardrail && !budgetValidation.valid)
                      }
                      onClick={() => void handleDecideApproval(approval, 'approved')}
                    >
                      {isDeciding && decidingApprovalAction === 'approved' ? (
                        <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                      ) : (
                        <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      )}
                      Approve &amp; Continue
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
          </div>
        </section>
      )}

      {isTaskDone ? (
        <div className="composer composer-readonly" role="status">
          <div className="composer-inner composer-readonly-inner">
          <div className="composer-readonly-info">
            <CheckCircle2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            <span>This task is completed and read-only. Reopen it to continue chatting or start a new task.</span>
          </div>
          {onReopenTask && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={reopeningTask}
              onClick={onReopenTask}
            >
              {reopeningTask ? (
                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
              ) : (
                <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              )}
              {reopeningTask ? 'Reopening...' : 'Reopen Task'}
            </button>
          )}
          </div>
        </div>
      ) : isAgentBoard ? (
        <div className="composer composer-readonly agent-chat-footer" role="status">
          <div className="composer-inner composer-readonly-inner">
          <div className="composer-readonly-info">
            <MessagesSquare size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            <span>Agent Chat shows internal specialist delegations and reports.</span>
          </div>
          {onSwitchToUserChat && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={onSwitchToUserChat}
            >
              <MessageSquare size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Message Orchestrator in User Chat
            </button>
          )}
          </div>
        </div>
      ) : (
        <div className="composer">
          <div className="composer-inner">
          <div className="composer-top-row">
            <div className="composer-mentions">
              <span className="composer-label">Routed to:</span>
              <span className="badge badge-info badge-mono">
                <AgentIcon name="orchestrator" size={ICON_SIZE.xs} /> orchestrator
              </span>
              <span className="field-hint">
                Delegates to specialists automatically — no @tag needed.
              </span>
            </div>
          </div>

          <div className="composer-textarea-wrap">
            <textarea
              ref={textareaRef}
              className="textarea composer-textarea"
              placeholder="Ask the Task Orchestrator anything — e.g. Investigate OAuth login and check PR #14"
              value={body}
              onChange={(e) => setDraftBody(e.target.value)}
              onKeyDown={handleKeyDown}
            />
          </div>

          <div className="composer-footer">
            <div className="composer-footer-left">
              <span className="composer-hint">Enter to send · Shift+Enter for new line</span>
            </div>

            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleSend()}
              disabled={sending || !body.trim()}
            >
              {sending ? (
                <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
              ) : (
                <Send size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              )}
              {sending ? 'Sending...' : 'Send'}
            </button>
          </div>
          </div>
        </div>
      )}
    </div>
  );
}
