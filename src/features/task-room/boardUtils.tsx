import { useDeferredValue } from 'react';
import type { Agent } from '../../api';
import { Markdown } from '../../ui/Markdown';

export interface TaskStarter {
  label: string;
  prompt: string;
}

export const TASK_STARTERS: readonly TaskStarter[] = [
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

export function DeferredMarkdown({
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

export function formatTimestamp(iso: string): string {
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

export function formatRunDuration(startedAt: string, finishedAt: string | null): string {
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

export async function copyTextToClipboard(text: string): Promise<boolean> {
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

export function extractFailedAgentName(body: string): string | null {
  const match = /^Run failed for @([^\s:]+)/.exec(body);
  return match ? match[1].toLowerCase() : null;
}

export interface MentionQueryState {
  start: number;
  end: number;
  query: string;
}

const MENTION_TRIGGER_RE = /(?:^|\s)@([a-zA-Z0-9_-]*)$/;

export function detectMentionQuery(value: string, cursorPos: number): MentionQueryState | null {
  const beforeCursor = value.slice(0, cursorPos);
  const match = MENTION_TRIGGER_RE.exec(beforeCursor);
  if (!match) return null;
  const query = match[1];
  const start = cursorPos - query.length - 1;
  if (start < 0 || value[start] !== '@') return null;
  return { start, end: cursorPos, query };
}

export interface SlashQueryState {
  start: number;
  end: number;
  query: string;
}

const SLASH_TRIGGER_RE = /(?:^|[\s([{"'])\/([a-zA-Z0-9._-]*)$/;

export function detectSlashQuery(value: string, cursorPos: number): SlashQueryState | null {
  const beforeCursor = value.slice(0, cursorPos);
  const match = SLASH_TRIGGER_RE.exec(beforeCursor);
  if (!match) return null;
  const query = match[1];
  const start = cursorPos - query.length - 1;
  if (start < 0 || value[start] !== '/') return null;
  return { start, end: cursorPos, query };
}

export function formatAgentMentionHint(agent: Agent, isDefault: boolean): string {
  const parts: string[] = [];
  if (isDefault) parts.push('default');
  if (agent.subscriptions && agent.subscriptions.length > 0) {
    parts.push(agent.subscriptions.slice(0, 2).join(', '));
  } else {
    parts.push(agent.status);
  }
  return parts.join(' · ');
}
