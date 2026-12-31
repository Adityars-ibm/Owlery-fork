import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  CheckCircle2,
  Loader2,
  RotateCcw,
  Send,
  Square,
} from 'lucide-react';
import { AgentIcon, ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import {
  fetchProjectSkills,
  postMessage,
  type Agent,
  type DiscoveredSkill,
} from '../../api';
import { parseMentions, parseSkillInvocations } from '../../../shared/routing';
import {
  detectMentionQuery,
  detectSlashQuery,
  formatAgentMentionHint,
  type MentionQueryState,
  type SlashQueryState,
} from './boardUtils';

export interface TaskComposerHandle {
  applyStarter: (prompt: string) => void;
}

function scrollActiveOptionIntoView(container: HTMLElement | null, activeIndex: number): void {
  if (!container || activeIndex < 0) return;
  const activeItem = container.children[activeIndex] as HTMLElement | undefined;
  if (!activeItem) return;
  const padding = 4;
  const containerRect = container.getBoundingClientRect();
  const itemRect = activeItem.getBoundingClientRect();
  const visibleTop = containerRect.top + container.clientTop + padding;
  const visibleBottom = containerRect.top + container.clientTop + container.clientHeight - padding;
  if (itemRect.top < visibleTop) {
    container.scrollTop += itemRect.top - visibleTop;
  } else if (itemRect.bottom > visibleBottom) {
    container.scrollTop += itemRect.bottom - visibleBottom;
  }
}

export interface TaskComposerProps {
  projectId: string;
  taskId: string;
  isTaskDone: boolean;
  agents: Agent[];
  primaryAgent: Agent | null;
  hasReviewer: boolean;
  hasRunningRun: boolean;
  focusComposerToken?: number;
  reopeningTask?: boolean;
  onReopenTask?: () => void;
  onMessageSent?: () => void;
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

export const TaskComposer = forwardRef<TaskComposerHandle, TaskComposerProps>(
  function TaskComposer(
    {
      projectId,
      taskId,
      isTaskDone,
      agents,
      primaryAgent,
      hasReviewer,
      hasRunningRun,
      focusComposerToken,
      reopeningTask = false,
      onReopenTask,
      onMessageSent,
      onRefresh,
      onError,
    },
    ref
  ) {
    const draftKey = taskId;
    const [body, setBody] = useState('');
    const [sending, setSending] = useState(false);
    const [mentionQuery, setMentionQuery] = useState<MentionQueryState | null>(null);
    const [mentionActiveIndex, setMentionActiveIndex] = useState(0);
    const [skills, setSkills] = useState<DiscoveredSkill[]>([]);
    const [slashQuery, setSlashQuery] = useState<SlashQueryState | null>(null);
    const [slashActiveIndex, setSlashActiveIndex] = useState(0);

    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const mentionListboxRef = useRef<HTMLDivElement | null>(null);
    const slashListboxRef = useRef<HTMLDivElement | null>(null);
    const draftsRef = useRef<Map<string, string>>(new Map());
    const activeDraftKeyRef = useRef(draftKey);
    const prevProjectIdRef = useRef(projectId);

    const setDraftBody = (nextBody: string) => {
      setBody(nextBody);
      if (!nextBody) {
        draftsRef.current.delete(activeDraftKeyRef.current);
      } else {
        draftsRef.current.set(activeDraftKeyRef.current, nextBody);
      }
    };

    useImperativeHandle(ref, () => ({
      applyStarter: (prompt: string) => {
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
      },
    }));

    const activeAgents = useMemo(
      () => agents.filter((a) => a.status !== 'paused'),
      [agents]
    );

    const defaultTarget = useMemo(
      () => (primaryAgent && primaryAgent.status !== 'paused' ? primaryAgent : null),
      [primaryAgent]
    );

    const mentionedNames = useMemo(() => parseMentions(body), [body]);
    const mentionedNameSet = useMemo(() => new Set(mentionedNames), [mentionedNames]);

    const routingInfo = useMemo(() => {
      const mentionedProjectAgents = agents.filter((a) =>
        mentionedNameSet.has(a.name.toLowerCase())
      );
      if (mentionedProjectAgents.length > 0) {
        return {
          hasExplicitMention: true,
          activeTargets: mentionedProjectAgents.filter((a) => a.status !== 'paused'),
          pausedTargets: mentionedProjectAgents.filter((a) => a.status === 'paused'),
        };
      }
      return {
        hasExplicitMention: false,
        activeTargets: defaultTarget ? [defaultTarget] : [],
        pausedTargets: [] as Agent[],
      };
    }, [agents, mentionedNameSet, defaultTarget]);

    const otherActiveAgents = useMemo(
      () => activeAgents.filter((a) => a.id !== defaultTarget?.id),
      [activeAgents, defaultTarget]
    );

    const mentionSuggestions = useMemo(() => {
      if (!mentionQuery) return [];
      const q = mentionQuery.query.toLowerCase();
      if (!q) return activeAgents;
      const prefixMatches: Agent[] = [];
      const substringMatches: Agent[] = [];
      for (const agent of activeAgents) {
        const lower = agent.name.toLowerCase();
        if (lower.startsWith(q)) {
          prefixMatches.push(agent);
        } else if (lower.includes(q)) {
          substringMatches.push(agent);
        }
      }
      return [...prefixMatches, ...substringMatches];
    }, [activeAgents, mentionQuery]);

    const isMentionMenuOpen = mentionQuery !== null && mentionSuggestions.length > 0;

    const skillsByName = useMemo(() => {
      const map = new Map<string, DiscoveredSkill>();
      for (const skill of skills) {
        map.set(skill.name.toLowerCase(), skill);
      }
      return map;
    }, [skills]);

    const invokedSkillNames = useMemo(() => parseSkillInvocations(body), [body]);
    const invokedSkills = useMemo(() => {
      const matched: DiscoveredSkill[] = [];
      for (const name of invokedSkillNames) {
        const skill = skillsByName.get(name);
        if (skill) matched.push(skill);
      }
      return matched;
    }, [invokedSkillNames, skillsByName]);

    const slashSuggestions = useMemo(() => {
      if (!slashQuery) return [];
      const q = slashQuery.query.toLowerCase();
      if (!q) return skills;
      const namePrefixMatches: DiscoveredSkill[] = [];
      const nameSubstringMatches: DiscoveredSkill[] = [];
      const descSubstringMatches: DiscoveredSkill[] = [];
      for (const skill of skills) {
        const lowerName = skill.name.toLowerCase();
        if (lowerName.startsWith(q)) {
          namePrefixMatches.push(skill);
        } else if (lowerName.includes(q)) {
          nameSubstringMatches.push(skill);
        } else if (skill.description.toLowerCase().includes(q)) {
          descSubstringMatches.push(skill);
        }
      }
      return [...namePrefixMatches, ...nameSubstringMatches, ...descSubstringMatches];
    }, [skills, slashQuery]);

    const isSlashMenuOpen =
      slashQuery !== null && !isMentionMenuOpen && slashSuggestions.length > 0;

    useEffect(() => {
      let cancelled = false;
      if (prevProjectIdRef.current !== projectId) {
        prevProjectIdRef.current = projectId;
        setSkills([]);
      }
      fetchProjectSkills(projectId, taskId)
        .then((result) => {
          if (!cancelled) setSkills(Array.isArray(result) ? result : []);
        })
        .catch(() => {
          if (!cancelled) setSkills([]);
        });
      return () => {
        cancelled = true;
      };
    }, [projectId, taskId]);

    useEffect(() => {
      setMentionActiveIndex((prev) => {
        if (mentionSuggestions.length === 0) return 0;
        return prev >= mentionSuggestions.length ? 0 : prev;
      });
    }, [mentionSuggestions.length]);

    useEffect(() => {
      setSlashActiveIndex((prev) => {
        if (slashSuggestions.length === 0) return 0;
        return prev >= slashSuggestions.length ? 0 : prev;
      });
    }, [slashSuggestions.length]);

    useEffect(() => {
      if (!isMentionMenuOpen) return;
      scrollActiveOptionIntoView(mentionListboxRef.current, mentionActiveIndex);
    }, [isMentionMenuOpen, mentionActiveIndex]);

    useEffect(() => {
      if (!isSlashMenuOpen) return;
      scrollActiveOptionIntoView(slashListboxRef.current, slashActiveIndex);
    }, [isSlashMenuOpen, slashActiveIndex]);

    useEffect(() => {
      setMentionQuery(null);
      setMentionActiveIndex(0);
      setSlashQuery(null);
      setSlashActiveIndex(0);
    }, [draftKey]);

    useEffect(() => {
      activeDraftKeyRef.current = draftKey;
      setBody(draftsRef.current.get(draftKey) ?? '');
    }, [projectId, draftKey]);

    useEffect(() => {
      if (!focusComposerToken || isTaskDone) return;
      const rafId = window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(rafId);
    }, [focusComposerToken, isTaskDone]);

    const updateAutocompleteQueries = (value: string, cursorPos: number | null) => {
      if (cursorPos === null) {
        setMentionQuery(null);
        setSlashQuery(null);
        return;
      }
      const nextMention = detectMentionQuery(value, cursorPos);
      const nextSlash = nextMention ? null : detectSlashQuery(value, cursorPos);

      setMentionQuery((prev) => {
        if (!nextMention && !prev) return prev;
        if (
          nextMention &&
          prev &&
          nextMention.start === prev.start &&
          nextMention.end === prev.end &&
          nextMention.query === prev.query
        ) {
          return prev;
        }
        setMentionActiveIndex(0);
        return nextMention;
      });

      setSlashQuery((prev) => {
        if (!nextSlash && !prev) return prev;
        if (
          nextSlash &&
          prev &&
          nextSlash.start === prev.start &&
          nextSlash.end === prev.end &&
          nextSlash.query === prev.query
        ) {
          return prev;
        }
        setSlashActiveIndex(0);
        return nextSlash;
      });
    };

    const applyMentionSuggestion = (agent: Agent) => {
      if (!mentionQuery) return;
      const before = body.slice(0, mentionQuery.start);
      const after = body.slice(mentionQuery.end);
      const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
      const inserted = `@${agent.name}${needsTrailingSpace ? ' ' : ''}`;
      const nextBody = `${before}${inserted}${after}`;
      const nextCursor = before.length + inserted.length;
      setDraftBody(nextBody);
      setMentionQuery(null);
      setMentionActiveIndex(0);
      setSlashQuery(null);
      setSlashActiveIndex(0);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      });
    };

    const applySlashSuggestion = (skill: DiscoveredSkill) => {
      if (!slashQuery) return;
      const before = body.slice(0, slashQuery.start);
      const after = body.slice(slashQuery.end);
      const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
      const inserted = `/${skill.name}${needsTrailingSpace ? ' ' : ''}`;
      const nextBody = `${before}${inserted}${after}`;
      const nextCursor = before.length + inserted.length;
      setDraftBody(nextBody);
      setSlashQuery(null);
      setSlashActiveIndex(0);
      setMentionQuery(null);
      setMentionActiveIndex(0);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      });
    };

    const insertMentionPill = (agentName: string) => {
      const el = textareaRef.current;
      if (mentionedNameSet.has(agentName.toLowerCase())) {
        window.requestAnimationFrame(() => el?.focus());
        return;
      }
      const rawStart = el ? el.selectionStart : body.length;
      const rawEnd = el ? el.selectionEnd : body.length;
      const start = Math.max(0, Math.min(rawStart, body.length));
      const end = Math.max(start, Math.min(rawEnd, body.length));
      const before = body.slice(0, start);
      const after = body.slice(end);
      const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
      const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
      const inserted = `${needsLeadingSpace ? ' ' : ''}@${agentName}${needsTrailingSpace ? ' ' : ''}`;
      const nextBody = `${before}${inserted}${after}`;
      const nextCursor = before.length + inserted.length;
      setDraftBody(nextBody);
      setMentionQuery(null);
      setMentionActiveIndex(0);
      setSlashQuery(null);
      setSlashActiveIndex(0);
      window.requestAnimationFrame(() => {
        const target = textareaRef.current;
        if (!target) return;
        target.focus();
        target.setSelectionRange(nextCursor, nextCursor);
      });
    };

    const handleSend = async (interrupt = false) => {
      const trimmed = body.trim();
      if (!trimmed || sending || isTaskDone) return;

      const sendDraftKey = activeDraftKeyRef.current;

      setSending(true);
      try {
        await postMessage(projectId, {
          body: trimmed,
          task_id: taskId,
          author_type: 'user',
          author_name: 'user',
          event_type: null,
          ...(interrupt ? { interrupt: true } : {}),
        });
        draftsRef.current.delete(sendDraftKey);
        if (activeDraftKeyRef.current === sendDraftKey) {
          setBody('');
          setMentionQuery(null);
          setMentionActiveIndex(0);
          setSlashQuery(null);
          setSlashActiveIndex(0);
        }
        onMessageSent?.();
        onRefresh();
      } catch (err) {
        onError(err);
      } finally {
        setSending(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (isMentionMenuOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setMentionActiveIndex((prev) => (prev + 1) % mentionSuggestions.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setMentionActiveIndex(
            (prev) => (prev - 1 + mentionSuggestions.length) % mentionSuggestions.length
          );
          return;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
          e.preventDefault();
          const selected = mentionSuggestions[mentionActiveIndex] ?? mentionSuggestions[0];
          if (selected) {
            applyMentionSuggestion(selected);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setMentionQuery(null);
          setMentionActiveIndex(0);
          return;
        }
      }
      if (isSlashMenuOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setSlashActiveIndex((prev) => (prev + 1) % slashSuggestions.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setSlashActiveIndex(
            (prev) => (prev - 1 + slashSuggestions.length) % slashSuggestions.length
          );
          return;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
          e.preventDefault();
          const selected = slashSuggestions[slashActiveIndex] ?? slashSuggestions[0];
          if (selected) {
            applySlashSuggestion(selected);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setSlashQuery(null);
          setSlashActiveIndex(0);
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void handleSend();
      }
    };

    if (isTaskDone) {
      return (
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
      );
    }

    return (
      <div className="composer">
        <div className="composer-inner">
          <div className="composer-top-row">
            <div className="composer-mentions">
              <span className="composer-label">Routed to:</span>
              {routingInfo.hasExplicitMention ? (
                <>
                  {routingInfo.activeTargets.map((agent) => (
                    <span key={agent.id} className="badge badge-info badge-mono">
                      <AgentIcon name={agent.name} size={ICON_SIZE.xs} /> @{agent.name}
                    </span>
                  ))}
                  {routingInfo.pausedTargets.map((agent) => (
                    <span
                      key={agent.id}
                      className="badge badge-warning badge-mono"
                      title={`@${agent.name} is paused and will not be routed`}
                    >
                      <AgentIcon name={agent.name} size={ICON_SIZE.xs} /> @{agent.name} (paused)
                    </span>
                  ))}
                  {routingInfo.activeTargets.length === 0 && (
                    <span className="field-hint composer-paused-hint">
                      Mentioned agent is paused — unpause it or pick another agent.
                    </span>
                  )}
                </>
              ) : defaultTarget ? (
                <>
                  <span className="badge badge-info badge-mono">
                    <AgentIcon name={defaultTarget.name} size={ICON_SIZE.xs} /> @{defaultTarget.name}
                  </span>
                  {otherActiveAgents.length === 0 && (
                    <span className="field-hint">
                      {hasReviewer
                        ? 'Direct session — type @ to mention an agent.'
                        : 'Direct session.'}
                    </span>
                  )}
                </>
              ) : (
                <span className="badge badge-warning badge-mono">No active agent</span>
              )}
              {invokedSkills.length > 0 && (
                <span className="composer-invoked-skills" aria-label="Invoked skills">
                  <span className="composer-label composer-skills-label">Skills:</span>
                  {invokedSkills.map((skill) => (
                    <span
                      key={skill.name}
                      className="badge badge-mono composer-skill-pill"
                      title={
                        skill.description
                          ? `/${skill.name} (${skill.scope}) — ${skill.description}`
                          : `/${skill.name} (${skill.scope})`
                      }
                    >
                      /{skill.name}
                    </span>
                  ))}
                </span>
              )}
            </div>

            {otherActiveAgents.length > 0 && (
              <div className="composer-quick-mentions" aria-label="Mention another agent">
                <span className="composer-label">Mention:</span>
                {otherActiveAgents.map((agent) => {
                  const isMentioned = mentionedNameSet.has(agent.name.toLowerCase());
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      className={`composer-mention-pill${isMentioned ? ' is-mentioned' : ''}`}
                      title={
                        isMentioned
                          ? `@${agent.name} is already mentioned`
                          : `Insert @${agent.name}`
                      }
                      aria-pressed={isMentioned}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => insertMentionPill(agent.name)}
                    >
                      <AgentIcon name={agent.name} size={ICON_SIZE.xs} />
                      <span>@{agent.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="composer-textarea-wrap">
            {isMentionMenuOpen && (
              <div
                ref={mentionListboxRef}
                id={`mention-listbox-${taskId}`}
                className="mention-autocomplete"
                role="listbox"
                aria-label="Mention an agent"
              >
                {mentionSuggestions.map((agent, idx) => {
                  const isActive = idx === mentionActiveIndex;
                  const isDefault = defaultTarget?.id === agent.id;
                  return (
                    <button
                      key={agent.id}
                      id={`mention-option-${taskId}-${agent.id}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`mention-autocomplete-item${isActive ? ' active' : ''}`}
                      onMouseEnter={() => setMentionActiveIndex(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyMentionSuggestion(agent);
                      }}
                    >
                      <span className="mention-autocomplete-name">
                        <AgentIcon name={agent.name} size={ICON_SIZE.xs} />
                        <span>@{agent.name}</span>
                      </span>
                      <span className="mention-autocomplete-hint">
                        {formatAgentMentionHint(agent, isDefault)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {isSlashMenuOpen && (
              <div
                ref={slashListboxRef}
                id={`slash-listbox-${taskId}`}
                className="mention-autocomplete slash-autocomplete"
                role="listbox"
                aria-label="Invoke a skill"
              >
                {slashSuggestions.map((skill, idx) => {
                  const isActive = idx === slashActiveIndex;
                  return (
                    <button
                      key={skill.name}
                      id={`slash-option-${taskId}-${skill.name}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`mention-autocomplete-item slash-autocomplete-item${isActive ? ' active' : ''}`}
                      onMouseEnter={() => setSlashActiveIndex(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySlashSuggestion(skill);
                      }}
                    >
                      <span className="slash-autocomplete-header">
                        <span className="mention-autocomplete-name slash-autocomplete-name">
                          /{skill.name}
                        </span>
                        <span
                          className={`slash-autocomplete-scope slash-autocomplete-scope--${skill.scope}`}
                        >
                          {skill.scope}
                        </span>
                      </span>
                      {skill.description && (
                        <span className="mention-autocomplete-hint slash-autocomplete-desc">
                          {skill.description}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            <textarea
              ref={textareaRef}
              className="textarea composer-textarea"
              placeholder={
                defaultTarget
                  ? skills.length > 0
                    ? `Message @${defaultTarget.name} directly — type @ for agents, / for skills`
                    : `Message @${defaultTarget.name} directly — type @ to mention another agent`
                  : 'Add an active agent to this project to start messaging...'
              }
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={isMentionMenuOpen || isSlashMenuOpen}
              aria-controls={
                isMentionMenuOpen
                  ? `mention-listbox-${taskId}`
                  : isSlashMenuOpen
                    ? `slash-listbox-${taskId}`
                    : undefined
              }
              aria-activedescendant={
                isMentionMenuOpen && mentionSuggestions[mentionActiveIndex]
                  ? `mention-option-${taskId}-${mentionSuggestions[mentionActiveIndex].id}`
                  : isSlashMenuOpen && slashSuggestions[slashActiveIndex]
                    ? `slash-option-${taskId}-${slashSuggestions[slashActiveIndex].name}`
                    : undefined
              }
              value={body}
              onChange={(e) => {
                setDraftBody(e.target.value);
                updateAutocompleteQueries(e.target.value, e.target.selectionStart);
              }}
              onClick={(e) => {
                const target = e.currentTarget;
                updateAutocompleteQueries(target.value, target.selectionStart);
              }}
              onKeyUp={(e) => {
                if (
                  e.key === 'ArrowDown' ||
                  e.key === 'ArrowUp' ||
                  e.key === 'Enter' ||
                  e.key === 'Tab' ||
                  e.key === 'Escape'
                ) {
                  return;
                }
                const target = e.currentTarget;
                updateAutocompleteQueries(target.value, target.selectionStart);
              }}
              onBlur={() => {
                setMentionQuery(null);
                setMentionActiveIndex(0);
                setSlashQuery(null);
                setSlashActiveIndex(0);
              }}
              onKeyDown={handleKeyDown}
            />
          </div>

          <div className="composer-footer">
            <div className="composer-footer-left">
              <span className="composer-hint">Enter to send · Shift+Enter for new line</span>
            </div>

            <div className="composer-footer-actions">
              {hasRunningRun && (
                <button
                  type="button"
                  className="btn"
                  title="Cancel active run and send this message immediately"
                  onClick={() => void handleSend(true)}
                  disabled={sending || !body.trim()}
                >
                  <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  Interrupt &amp; Send
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSend(false)}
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
      </div>
    );
  }
);
