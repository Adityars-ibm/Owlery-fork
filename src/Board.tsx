import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  AtSign,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  DollarSign,
  ExternalLink,
  Inbox,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Plus,
  RotateCcw,
  Send,
  Square,
  Tag,
  User,
  Wrench,
  X,
} from 'lucide-react';
import { AgentIcon, ICON_SIZE, ICON_STROKE } from './icons';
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
import './ux-enhancements.css';

interface BoardProps {
  projectId: string;
  projectPath?: string;
  task: Task;
  channel: MessageChannel;
  messages: Message[];
  agents: Agent[];
  taskRuns: Run[];
  pendingApprovals?: Approval[];
  runActivityByRunId: Record<string, string>;
  activityLogByRunId?: Record<string, string[]>;
  streamingTextByRunId?: Record<string, string>;
  onCancelRun: (runId: string) => void | Promise<void>;
  onRetryRun?: (runId: string) => void | Promise<void>;
  onDecideApproval?: (
    approvalId: string,
    decision: 'approved' | 'rejected',
    note?: string,
    opts?: { new_max_cost_usd?: number; unlimited?: boolean }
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

interface MentionQuery {
  start: number;
  end: number;
  prefix: string;
}

function detectActiveMention(value: string, cursorPos: number): MentionQuery | null {
  const before = value.slice(0, cursorPos);
  const match = /(?:^|[\s([{"'])@([a-zA-Z0-9_-]*)$/.exec(before);
  if (!match) return null;
  const prefix = match[1];
  const atIndex = cursorPos - prefix.length - 1;
  return {
    start: atIndex,
    end: cursorPos,
    prefix,
  };
}

function extractComposerMentions(body: string): Set<string> {
  const withoutCode = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
  const found = new Set<string>();
  const regex = /(?:^|[\s([{"'.,;:!?])@([a-zA-Z0-9_-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(withoutCode)) !== null) {
    found.add(match[1].toLowerCase());
  }
  return found;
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

interface ComposerDraft {
  body: string;
  eventType: string;
}

export function Board({
  projectId,
  projectPath,
  task,
  channel,
  messages,
  agents,
  taskRuns,
  pendingApprovals,
  runActivityByRunId,
  activityLogByRunId,
  streamingTextByRunId,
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
  const [eventType, setEventType] = useState('');
  const [showEventInput, setShowEventInput] = useState(false);
  const [sending, setSending] = useState(false);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [retryingRunId, setRetryingRunId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [expandedStepRunIds, setExpandedStepRunIds] = useState<Set<string>>(() => new Set());
  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>({});
  const [approvalCeilings, setApprovalCeilings] = useState<Record<string, string>>({});
  const [approvalUnlimited, setApprovalUnlimited] = useState<Record<string, boolean>>({});
  const [decidingApprovalId, setDecidingApprovalId] = useState<string | null>(null);
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<MentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isNearBottomRef = useRef(true);
  const prevCountRef = useRef(0);
  const draftsRef = useRef<Map<string, ComposerDraft>>(new Map());
  const activeDraftKeyRef = useRef(draftKey);
  const copyTimerRef = useRef<number | null>(null);

  const saveDraft = (key: string, next: ComposerDraft) => {
    if (!next.body && !next.eventType) {
      draftsRef.current.delete(key);
    } else {
      draftsRef.current.set(key, next);
    }
  };

  const setDraftBody = (nextBody: string) => {
    setBody(nextBody);
    const current = draftsRef.current.get(activeDraftKeyRef.current);
    saveDraft(activeDraftKeyRef.current, {
      body: nextBody,
      eventType: current?.eventType ?? eventType,
    });
  };

  const setDraftEventType = (nextEventType: string) => {
    setEventType(nextEventType);
    const current = draftsRef.current.get(activeDraftKeyRef.current);
    saveDraft(activeDraftKeyRef.current, {
      body: current?.body ?? body,
      eventType: nextEventType,
    });
  };

  const agentById = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const agent of agents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agents]);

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
      if (r.actor_type === 'orchestrator' || !r.agent_id) return false;
      const hasText = Boolean(streamingTextByRunId?.[r.id]?.trim());
      const hasSteps = (activityLogByRunId?.[r.id]?.length ?? 0) > 0;
      return hasText || hasSteps;
    });
  }, [taskRuns, streamingTextByRunId, activityLogByRunId, isTaskDone]);

  // Task Rooms route all messages to the built-in Task Orchestrator (no @mention dispatch)
  const willWakeAgents = useMemo(() => [] as Agent[], []);
  const mentionMatches = useMemo(() => [] as Agent[], []);
  const mentionPopoverOpen = false;
  const eventInputVisible = isAgentBoard || showEventInput || eventType.length > 0;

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

  const suggestedMentionAgent = useMemo(() => {
    const activeAgents = agents.filter((a) => a.status !== 'paused');
    if (activeAgents.length === 0) return null;
    for (let i = sortedMessages.length - 1; i >= 0; i -= 1) {
      const msg = sortedMessages[i];
      if (msg.author_type !== 'agent') continue;
      const needle = msg.author_name.toLowerCase();
      const found = activeAgents.find((a) => a.name.toLowerCase() === needle);
      if (found) return found;
    }
    return activeAgents[0];
  }, [agents, sortedMessages]);

  const completedRunByMsgId = useMemo(() => {
    const result = new Map<string, Run>();
    const completedRuns = taskRuns.filter((r) => r.status === 'completed' && r.finished_at);
    if (completedRuns.length === 0) return result;

    const candidates: Array<{ msgId: string; run: Run; delta: number }> = [];
    for (const msg of sortedMessages) {
      if (msg.author_type !== 'agent') continue;
      const msgTime = new Date(msg.created_at).getTime();
      if (Number.isNaN(msgTime)) continue;
      const authorLower = msg.author_name.toLowerCase();

      for (const run of completedRuns) {
        if (!run.agent_id) {
          if (authorLower === 'orchestrator' && run.actor_type === 'orchestrator') {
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
    const usedRunIds = new Set<string>();
    for (const c of candidates) {
      if (usedMsgIds.has(c.msgId) || usedRunIds.has(c.run.id)) continue;
      usedMsgIds.add(c.msgId);
      usedRunIds.add(c.run.id);
      result.set(c.msgId, c.run);
    }
    return result;
  }, [taskRuns, sortedMessages, agentById]);

  const failedRunByMsgId = useMemo(() => {
    const result = new Map<string, Run>();
    const failedRuns = taskRuns.filter((r) => r.status === 'failed');
    if (failedRuns.length === 0) return result;

    const candidates: Array<{ msgId: string; run: Run; delta: number }> = [];
    for (const msg of sortedMessages) {
      if (msg.author_type !== 'system') continue;
      const agentLower = extractFailedAgentName(msg.body);
      if (!agentLower) continue;
      const msgTime = new Date(msg.created_at).getTime();
      if (Number.isNaN(msgTime)) continue;

      for (const run of failedRuns) {
        if (!run.agent_id) continue;
        const agent = agentById.get(run.agent_id);
        if (!agent || agent.name.toLowerCase() !== agentLower) continue;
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
    const usedRunIds = new Set<string>();
    for (const c of candidates) {
      if (usedMsgIds.has(c.msgId) || usedRunIds.has(c.run.id)) continue;
      usedMsgIds.add(c.msgId);
      usedRunIds.add(c.run.id);
      result.set(c.msgId, c.run);
    }
    return result;
  }, [taskRuns, sortedMessages, agentById]);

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
    const saved = draftsRef.current.get(draftKey);
    setBody(saved?.body ?? '');
    setEventType(saved?.eventType ?? '');

    prevCountRef.current = 0;
    isNearBottomRef.current = true;
    setShowJumpButton(false);
    setMentionQuery(null);
    setMentionIndex(0);
    setShowEventInput(false);
  }, [projectId, draftKey]);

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

  const insertMention = (agentName: string) => {
    if (isTaskDone) return;
    const token = `@${agentName} `;
    const el = textareaRef.current;
    if (!el) {
      const next = body && !body.endsWith(' ') ? `${body} ${token}` : `${body}${token}`;
      setDraftBody(next);
      return;
    }

    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const prefix = body.slice(0, start);
    const suffix = body.slice(end);
    const needsSpace = prefix.length > 0 && !/\s$/.test(prefix);
    const inserted = needsSpace ? ` ${token}` : token;
    const next = `${prefix}${inserted}${suffix}`;
    setDraftBody(next);

    const cursor = prefix.length + inserted.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  };

  const prependSuggestedMention = (agentName: string) => {
    if (isTaskDone) return;
    const trimmedLeading = body.replace(/^\s+/, '');
    const next = `@${agentName} ${trimmedLeading}`;
    setDraftBody(next);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.length, next.length);
    });
  };

  const applyMentionSelection = (agentName: string) => {
    if (!mentionQuery) return;
    const prefix = body.slice(0, mentionQuery.start);
    const suffix = body.slice(mentionQuery.end);
    const inserted = `@${agentName} `;
    const next = `${prefix}${inserted}${suffix}`;
    setDraftBody(next);
    setMentionQuery(null);
    setMentionIndex(0);

    const cursor = prefix.length + inserted.length;
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  };

  const applyTaskStarter = (prompt: string) => {
    setDraftBody(prompt);
    setMentionQuery(null);
    setMentionIndex(0);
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
    decision: 'approved' | 'rejected'
  ) => {
    if (!onDecideApproval || decidingApprovalId === approval.id) return;
    const note = (approvalNotes[approval.id] ?? '').trim();
    const isBudgetApprove = approval.kind === 'guardrail_budget' && decision === 'approved';
    const isUnlimited = Boolean(approvalUnlimited[approval.id]);
    const rawCeiling = approvalCeilings[approval.id]?.trim();
    const parsedCeiling = rawCeiling ? Number.parseFloat(rawCeiling) : undefined;
    const opts = isBudgetApprove
      ? isUnlimited
        ? { unlimited: true }
        : parsedCeiling !== undefined && Number.isFinite(parsedCeiling)
          ? { new_max_cost_usd: parsedCeiling }
          : undefined
      : undefined;
    setDecidingApprovalId(approval.id);
    try {
      await onDecideApproval(approval.id, decision, note || undefined, opts);
      setApprovalNotes((prev) => {
        if (!(approval.id in prev)) return prev;
        const next = { ...prev };
        delete next[approval.id];
        return next;
      });
    } catch (err) {
      onError(err);
    } finally {
      setDecidingApprovalId((prev) => (prev === approval.id ? null : prev));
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
    if (!trimmed || sending || isTaskDone) return;

    const sendDraftKey = activeDraftKeyRef.current;
    const trimmedEvent = eventType.trim();

    setSending(true);
    setMentionQuery(null);
    try {
      await postMessage(projectId, {
        body: trimmed,
        task_id: task.id,
        channel,
        author_type: 'user',
        author_name: 'user',
        event_type: trimmedEvent || null,
      });
      draftsRef.current.delete(sendDraftKey);
      if (activeDraftKeyRef.current === sendDraftKey) {
        setBody('');
        setEventType('');
        setShowEventInput(false);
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
    if (mentionPopoverOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((idx) => (idx + 1) % mentionMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((idx) => (idx - 1 + mentionMatches.length) % mentionMatches.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const chosen = mentionMatches[mentionIndex] ?? mentionMatches[0];
        if (chosen) {
          applyMentionSelection(chosen.name);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }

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
            const isOrchestrator = run.actor_type === 'orchestrator' || !run.agent_id;
            const agent = run.agent_id ? agentById.get(run.agent_id) : undefined;
            const label = isOrchestrator
              ? run.actor_name || 'orchestrator'
              : agent?.name ?? run.agent_id?.slice(0, 8) ?? 'agent';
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
          {sortedMessages.length === 0 && streamingRuns.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-icon">
                {isAgentBoard ? (
                  <MessagesSquare size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
                ) : (
                  <MessageSquare size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
                )}
              </div>
              <h3>{isAgentBoard ? 'No agent traffic yet' : 'No messages yet'}</h3>
              <p>
                {isAgentBoard ? (
                  <>
                    Agent-to-agent handoffs with <code className="inline-code-hint">@mentions</code>{' '}
                    or subscribed events in this task will appear here.
                  </>
                ) : (
                  <>
                    Send a message in this task room and tag an agent with{' '}
                    <code className="inline-code-hint">@name</code>. Final summaries and decisions
                    land here.
                  </>
                )}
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

                return (
                  <article key={msg.id} className={`message-card author-${msg.author_type}`}>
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
                        <span className="message-run-stat" title="Estimated run cost">
                          <DollarSign size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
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
                          <Markdown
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
          <div className="inline-approvals-heading">
            <Inbox size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            <span>Needs You ({visiblePendingApprovals.length})</span>
          </div>
          {visiblePendingApprovals.map((approval) => {
            const isDeciding = decidingApprovalId === approval.id;
            const note = approvalNotes[approval.id] ?? '';
            return (
              <div key={approval.id} className="inline-approval-card">
                <div className="inline-approval-header">
                  <div className="inline-approval-title-group">
                    <span className="inline-approval-title">{approval.title}</span>
                    <span className="mention-chip">@{approval.agent_name}</span>
                    {approval.next_agent && (
                      <span className="inline-approval-meta">
                        <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        <span>@{approval.next_agent}</span>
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

                {approval.kind === 'guardrail_budget' && (
                  <div className="approval-guardrail-controls">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={Boolean(approvalUnlimited[approval.id])}
                        onChange={(e) =>
                          setApprovalUnlimited((prev) => ({
                            ...prev,
                            [approval.id]: e.target.checked,
                          }))
                        }
                      />
                      <span>Unlimited budget</span>
                    </label>
                    {!approvalUnlimited[approval.id] && (
                      <input
                        type="number"
                        min="0.01"
                        step="1"
                        className="input input-sm"
                        placeholder="New ceiling (USD)"
                        value={approvalCeilings[approval.id] ?? ''}
                        onChange={(e) =>
                          setApprovalCeilings((prev) => ({
                            ...prev,
                            [approval.id]: e.target.value,
                          }))
                        }
                      />
                    )}
                  </div>
                )}

                <div className="inline-approval-actions">
                  <input
                    type="text"
                    className="input inline-approval-note"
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
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={isDeciding || !onDecideApproval}
                      onClick={() => void handleDecideApproval(approval, 'rejected')}
                    >
                      {isDeciding && (
                        <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                      )}
                      {approval.kind === 'guardrail_budget' || approval.kind === 'guardrail_wakes'
                        ? 'Reject'
                        : 'Request Changes'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={isDeciding || !onDecideApproval}
                      onClick={() => void handleDecideApproval(approval, 'approved')}
                    >
                      {isDeciding && (
                        <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                      )}
                      Approve &amp; Continue
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </section>
      )}
      {isTaskDone ? (
        <div className="composer composer-readonly" role="status">
          <CheckCircle2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          <span>This task is completed and read-only. Create a new task to start a fresh run.</span>
        </div>
      ) : (
        <div className="composer">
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

            {isAgentBoard && (
              <input
                type="text"
                className="input input-mono composer-event-input prominent"
                placeholder="event_type (e.g. review-requested)"
                aria-label="Optional event type"
                value={eventType}
                onChange={(e) => setDraftEventType(e.target.value)}
              />
            )}
          </div>

          <div className="composer-textarea-wrap">
            <textarea
              ref={textareaRef}
              className="textarea composer-textarea"
              placeholder={
                isAgentBoard
                  ? 'Post an internal note or event in this task…'
                  : 'Ask the Task Orchestrator anything — e.g. Investigate OAuth login and check PR #14'
              }
              value={body}
              onChange={(e) => {
                const val = e.target.value;
                const cursor = e.target.selectionStart ?? val.length;
                setDraftBody(val);
                const detected = detectActiveMention(val, cursor);
                setMentionQuery(detected);
                setMentionIndex(0);
              }}
              onClick={(e) => {
                const el = e.currentTarget;
                const detected = detectActiveMention(el.value, el.selectionStart ?? el.value.length);
                setMentionQuery(detected);
                setMentionIndex(0);
              }}
              onBlur={() => {
                setMentionQuery(null);
              }}
              onKeyDown={handleKeyDown}
            />
          </div>

          <div className="composer-footer">
            <div className="composer-footer-left">
              <span className="composer-hint">Enter to send · Shift+Enter for new line</span>
              {!isAgentBoard &&
                (eventInputVisible ? (
                  <input
                    type="text"
                    className="input input-mono composer-event-input subtle"
                    placeholder="event (optional)"
                    aria-label="Optional event type"
                    value={eventType}
                    onChange={(e) => setDraftEventType(e.target.value)}
                    onBlur={() => {
                      if (!eventType.trim()) {
                        setShowEventInput(false);
                      }
                    }}
                    autoFocus
                  />
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setShowEventInput(true)}
                  >
                    <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Event
                  </button>
                ))}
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
      )}
    </div>
  );
}
