import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  Clock,
  Cpu,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Plus,
  Send,
  Square,
  Tag,
  User,
} from 'lucide-react';
import { AgentIcon, ICON_SIZE, ICON_STROKE } from './icons';
import {
  postMessage,
  type Agent,
  type Message,
  type MessageChannel,
  type Run,
  type Task,
} from './api';
import { Markdown } from './Markdown';

interface BoardProps {
  projectId: string;
  task: Task;
  channel: MessageChannel;
  messages: Message[];
  agents: Agent[];
  taskRuns: Run[];
  runActivityByRunId: Record<string, string>;
  onCancelRun: (runId: string) => void | Promise<void>;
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
    prompt: '@reviewer Please review <PR URL>',
  },
  {
    label: 'Research & Spec',
    prompt: '@researcher Investigate <topic> and submit a brief to Needs You for architect.',
  },
  {
    label: 'Fix a bug',
    prompt: '@builder Fix <bug description> and run tests.',
  },
  {
    label: 'Coordinate with Lead',
    prompt: '@lead Plan and coordinate <goal>.',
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

export function Board({
  projectId,
  task,
  channel,
  messages,
  agents,
  taskRuns,
  runActivityByRunId,
  onCancelRun,
  onRefresh,
  onError,
}: BoardProps) {
  const isAgentBoard = channel === 'agents';
  const isTaskDone = task.status === 'done';

  const [body, setBody] = useState('');
  const [eventType, setEventType] = useState('');
  const [showEventInput, setShowEventInput] = useState(false);
  const [sending, setSending] = useState(false);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<MentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isNearBottomRef = useRef(true);
  const prevCountRef = useRef(0);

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

  const willWakeAgents = useMemo(() => {
    if (isTaskDone) return [];
    const mentions = extractComposerMentions(body);
    const trimmedEvent = eventType.trim();
    if (mentions.size === 0 && !trimmedEvent) return [];
    return agents.filter(
      (agent) =>
        agent.status !== 'paused' &&
        (mentions.has(agent.name.toLowerCase()) ||
          (trimmedEvent.length > 0 && agent.subscriptions.includes(trimmedEvent)))
    );
  }, [agents, body, eventType, isTaskDone]);

  const mentionMatches = useMemo(() => {
    if (!mentionQuery || isTaskDone) return [];
    const needle = mentionQuery.prefix.toLowerCase();
    return agents.filter((agent) => agent.name.toLowerCase().startsWith(needle));
  }, [agents, mentionQuery, isTaskDone]);

  const mentionPopoverOpen = mentionQuery !== null && mentionMatches.length > 0;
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

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    const el = feedRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setShowJumpButton(false);
    isNearBottomRef.current = true;
  };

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
    prevCountRef.current = 0;
    isNearBottomRef.current = true;
    setShowJumpButton(false);
    setMentionQuery(null);
    setMentionIndex(0);
    setShowEventInput(false);
  }, [projectId, channel, task.id]);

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
      setBody((prev) => (prev && !prev.endsWith(' ') ? `${prev} ${token}` : `${prev}${token}`));
      return;
    }

    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const prefix = body.slice(0, start);
    const suffix = body.slice(end);
    const needsSpace = prefix.length > 0 && !/\s$/.test(prefix);
    const inserted = needsSpace ? ` ${token}` : token;
    const next = `${prefix}${inserted}${suffix}`;
    setBody(next);

    const cursor = prefix.length + inserted.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  };

  const applyMentionSelection = (agentName: string) => {
    if (!mentionQuery) return;
    const prefix = body.slice(0, mentionQuery.start);
    const suffix = body.slice(mentionQuery.end);
    const inserted = `@${agentName} `;
    const next = `${prefix}${inserted}${suffix}`;
    setBody(next);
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
    setBody(prompt);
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

  const handleSend = async () => {
    const trimmed = body.trim();
    if (!trimmed || sending || isTaskDone) return;

    setSending(true);
    setMentionQuery(null);
    try {
      await postMessage(projectId, {
        body: trimmed,
        task_id: task.id,
        channel,
        author_type: 'user',
        author_name: 'user',
        event_type: eventType.trim() || null,
      });
      setBody('');
      setEventType('');
      setShowEventInput(false);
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
      <div className="board-subheader">
        <span className="board-subheader-desc">
          {isAgentBoard
            ? 'Internal agent-to-agent handoffs, events, and technical chatter for this task.'
            : 'Summaries, answers, and decisions from your team for this task.'}
        </span>
      </div>

      {activeRuns.length > 0 && !isTaskDone && (
        <div className="working-bar" role="status" aria-live="polite">
          <span className="working-bar-label">Currently working:</span>
          {activeRuns.map((run) => {
            const agent = agentById.get(run.agent_id);
            const label = agent?.name ?? run.agent_id.slice(0, 8);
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
                  title={`Cancel @${label} run`}
                  aria-label={`Cancel ${label} run`}
                  disabled={isCancelling}
                  onClick={() => {
                    setCancellingRunId(run.id);
                    void Promise.resolve(onCancelRun(run.id)).finally(() => {
                      setCancellingRunId((prev) => (prev === run.id ? null : prev));
                    });
                  }}
                >
                  <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div className="message-feed-wrap">
        <div className="message-feed" ref={feedRef} onScroll={handleScroll}>
          {sortedMessages.length === 0 ? (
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
            sortedMessages.map((msg) => (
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
                </div>

                <div className="message-body">
                  <Markdown content={msg.body} knownAgentNames={knownAgentNames} />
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
              </article>
            ))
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

      {isTaskDone ? (
        <div className="composer composer-readonly" role="status">
          <CheckCircle2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          <span>This task is completed and read-only. Create a new task to start a fresh run.</span>
        </div>
      ) : (
        <div className="composer">
          <div className="composer-top-row">
            <div className="composer-mentions">
              <span className="composer-label">Quick tag:</span>
              {agents.length === 0 ? (
                <span className="field-hint">Create agents in Workspace → Agents</span>
              ) : (
                agents.map((agent) => (
                  <button
                    key={agent.id}
                    type="button"
                    className="mention-chip-btn"
                    onClick={() => insertMention(agent.name)}
                    title={`Insert @${agent.name}`}
                  >
                    <AgentIcon name={agent.name} size={ICON_SIZE.xs} />@{agent.name}
                  </button>
                ))
              )}
            </div>

            {isAgentBoard && (
              <input
                type="text"
                className="input input-mono composer-event-input prominent"
                placeholder="event_type (e.g. review-requested)"
                aria-label="Optional event type"
                value={eventType}
                onChange={(e) => setEventType(e.target.value)}
              />
            )}
          </div>

          {willWakeAgents.length > 0 && (
            <div
              className={`will-wake-bar${willWakeAgents.length > 1 ? ' multi' : ''}`}
              role="status"
              aria-live="polite"
            >
              <div className="will-wake-row">
                <span className="will-wake-label">Will wake:</span>
                {willWakeAgents.map((agent) => (
                  <span key={agent.id} className="mention-chip">
                    <AgentIcon name={agent.name} size={ICON_SIZE.xs} />@{agent.name}
                  </span>
                ))}
              </div>
              {willWakeAgents.length > 1 && (
                <div className="will-wake-warning">
                  <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span>
                    Multiple agents will run in parallel — remove{' '}
                    <code className="inline-code-hint">@</code> from names you only want to
                    reference.
                  </span>
                </div>
              )}
            </div>
          )}

          <div className="composer-textarea-wrap">
            {mentionPopoverOpen && (
              <div className="mention-popover" role="listbox" aria-label="Agent mentions">
                {mentionMatches.map((agent, idx) => {
                  const isActive = idx === mentionIndex;
                  const firstLine = agent.role_prompt.split('\n')[0] ?? '';
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`mention-option${isActive ? ' active' : ''}`}
                      onMouseEnter={() => setMentionIndex(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyMentionSelection(agent.name);
                      }}
                    >
                      <div className="mention-option-top">
                        <span className="mention-option-handle">
                          <AgentIcon name={agent.name} size={ICON_SIZE.xs} />@{agent.name}
                        </span>
                        <span className={`badge badge-status badge-${agent.status}`}>
                          {agent.status}
                        </span>
                      </div>
                      {firstLine && <div className="mention-option-role">{firstLine}</div>}
                    </button>
                  );
                })}
              </div>
            )}
            <textarea
              ref={textareaRef}
              className="textarea composer-textarea"
              placeholder={
                isAgentBoard
                  ? 'Post an internal handoff or event… e.g. @reviewer check the latest diff'
                  : 'Message your team in this task… e.g. @researcher investigate caching options'
              }
              value={body}
              onChange={(e) => {
                const val = e.target.value;
                const cursor = e.target.selectionStart ?? val.length;
                setBody(val);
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
                    onChange={(e) => setEventType(e.target.value)}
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
