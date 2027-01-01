import type {
  Message,
  Run,
  Task,
  TaskWorkflowStatus,
  WorkflowStepGate,
} from '../api';

export type ThemeMode = 'system' | 'dark' | 'light';
export type UiVersion = 'v1' | 'v2';
export type MainMode =
  | 'board'
  | 'inbox'
  | 'task'
  | 'agents'
  | 'memory'
  | 'workflows'
  | 'settings';
export type TaskTabKey =
  | 'chat'
  | 'workflows'
  | 'changes'
  | 'run'
  | 'artifacts'
  | 'inbox'
  | 'runs';
export type NewTaskWorkflowMode = 'none' | 'saved' | 'custom';

export interface DraftWorkflowStep {
  id: string;
  agent: string;
  instruction: string;
  gate: WorkflowStepGate;
}

export const THEME_STORAGE_KEY = 'owlery.theme';
export const UI_VERSION_STORAGE_KEY = 'owlery.uiVersion';
export const ACTIVE_PROJECT_STORAGE_KEY = 'owlery.activeProjectId';
export const NOTIFICATIONS_STORAGE_KEY = 'owlery.notificationsEnabled';
export const ACTIVITY_LOG_LIMIT = 30;
export const TASK_TAB_ORDER: readonly TaskTabKey[] = [
  'chat',
  'workflows',
  'changes',
  'run',
  'artifacts',
  'inbox',
  'runs',
];

export const ACTIVE_WORKFLOW_STATUSES = new Set<TaskWorkflowStatus>([
  'idle',
  'running',
  'paused',
  'waiting_approval',
]);

export function readInitialTheme(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'dark' || raw === 'light' || raw === 'system') {
      return raw;
    }
  } catch {
    // Ignore storage errors.
  }
  return 'system';
}

export function readInitialUiVersion(): UiVersion {
  try {
    const param = new URLSearchParams(window.location.search).get('ui');
    if (param === 'v2' || param === 'v1') {
      return param;
    }
  } catch {
    // Ignore location/URL errors.
  }
  try {
    const raw = window.localStorage.getItem(UI_VERSION_STORAGE_KEY);
    if (raw === 'v2' || raw === 'v1') {
      return raw;
    }
  } catch {
    // Ignore storage errors.
  }
  return 'v1';
}

export function readInitialNotificationsEnabled(): boolean {
  try {
    return (
      localStorage.getItem(NOTIFICATIONS_STORAGE_KEY) === 'true' &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    );
  } catch {
    return false;
  }
}

let draftStepCounter = 0;
export function makeDraftStep(
  agent = '',
  gate: WorkflowStepGate = 'auto',
  instruction = ''
): DraftWorkflowStep {
  draftStepCounter += 1;
  return { id: `draft-step-${draftStepCounter}`, agent, gate, instruction };
}

export function mergeTaskUpdate(existing: Task | undefined, incoming: Task): Task {
  if (!existing) return incoming;
  let merged = incoming;
  if (existing.sessions !== undefined && merged.sessions === undefined) {
    merged = { ...merged, sessions: existing.sessions };
  }
  if (existing.workflow !== undefined && merged.workflow === undefined) {
    merged = { ...merged, workflow: existing.workflow };
  }
  return merged;
}

export function workflowDotColor(status: TaskWorkflowStatus): string | null {
  switch (status) {
    case 'running':
      return 'var(--info)';
    case 'waiting_approval':
      return 'var(--accent)';
    case 'paused':
      return 'var(--warning)';
    case 'failed':
      return 'var(--danger)';
    case 'queued':
      return 'var(--info)';
    case 'idle':
      return 'var(--text-muted)';
    case 'completed':
    case 'cancelled':
    default:
      return null;
  }
}

export function workflowStatusLabel(status: TaskWorkflowStatus): string {
  return status.replace(/_/g, ' ');
}

export function cleanTaskDescription(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s*#{1,6}\s+/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function upsertById<T extends { id: string }>(list: T[], item: T, prepend = false): T[] {
  const idx = list.findIndex((entry) => entry.id === item.id);
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = item;
    return next;
  }
  return prepend ? [item, ...list] : [...list, item];
}

export function sortMessagesByCreatedAt(list: Message[]): Message[] {
  return [...list].sort((a, b) => {
    const ta = new Date(a.created_at).getTime();
    const tb = new Date(b.created_at).getTime();
    if (Number.isNaN(ta) || Number.isNaN(tb)) return a.created_at.localeCompare(b.created_at);
    return ta - tb;
  });
}

export function sortRunsByStartedAtDesc(list: Run[]): Run[] {
  return [...list].sort((a, b) => {
    const ta = new Date(a.started_at).getTime();
    const tb = new Date(b.started_at).getTime();
    if (Number.isNaN(ta) || Number.isNaN(tb)) return b.started_at.localeCompare(a.started_at);
    return tb - ta;
  });
}

export function extractDeletedId(payload: unknown, altKey?: string): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.id === 'string' && p.id) return p.id;
  if (altKey && typeof p[altKey] === 'string' && p[altKey]) return p[altKey] as string;
  return null;
}

export function gitStatusClass(status: string): string {
  const s = status.trim();
  if (s === '??' || s.includes('A')) return 'added';
  if (s.includes('D')) return 'deleted';
  if (s.includes('M') || s.includes('R') || s.includes('C')) return 'modified';
  return 'other';
}

export function folderBasename(folderPath: string): string {
  const cleaned = folderPath.replace(/\/+$/, '');
  if (!cleaned) return '';
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatSourceIssueLabel(url: string): string {
  const issueMatch = url.match(/\/issues\/(\d+)(?:[/?#]|$)/i);
  if (issueMatch) return `Issue #${issueMatch[1]}`;
  const prMatch = url.match(/\/pull\/(\d+)(?:[/?#]|$)/i);
  if (prMatch) return `PR #${prMatch[1]}`;
  return 'Source';
}
