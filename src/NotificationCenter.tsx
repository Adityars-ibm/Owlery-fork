import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Bell,
  Check,
  CheckCheck,
  CheckCircle2,
  CircleDot,
  GitMerge,
  GitPullRequest,
  Inbox,
  Loader2,
  MessageSquare,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type { AppNotification, NotificationKind, Project, Task } from './api';
import { ICON_SIZE, ICON_STROKE } from './icons';

export type NotificationTargetTab = 'chat' | 'inbox' | 'runs';

type FilterKey = 'all' | 'unread' | 'prs' | 'approvals' | 'runs';

const PR_KINDS = new Set<NotificationKind>([
  'pr_merged',
  'pr_closed',
  'pr_ci_failed',
  'pr_changes_requested',
  'pr_comment',
]);

const RUN_KINDS = new Set<NotificationKind>(['run_completed', 'run_failed']);

interface NotificationCenterProps {
  open: boolean;
  onClose: () => void;
  notifications: AppNotification[];
  unreadCount: number;
  projects: Project[];
  tasksById: Record<string, Task>;
  activeProjectId: string | null;
  onOpenTask: (notification: AppNotification, tab: NotificationTargetTab) => void;
  onCompleteTask: (notification: AppNotification) => void;
  onMarkRead: (id: string, read: boolean) => void;
  onMarkAllRead: (projectId?: string) => void;
  onDismiss: (id: string) => void;
  onClearAll: (projectId?: string) => void;
  completingNotificationId: string | null;
}

function parseMetadata(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed metadata JSON.
  }
  return null;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(ts).toLocaleDateString();
}

function renderKindIcon(kind: NotificationKind) {
  switch (kind) {
    case 'pr_merged':
      return <GitMerge size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
    case 'pr_closed':
      return <GitPullRequest size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
    case 'pr_ci_failed':
      return <XCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
    case 'pr_changes_requested':
      return <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
    case 'pr_comment':
      return <MessageSquare size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
    case 'approval_requested':
      return <Inbox size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
    case 'run_completed':
      return <CheckCircle2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
    case 'run_failed':
      return <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
  }
}

export function NotificationCenter({
  open,
  onClose,
  notifications,
  unreadCount,
  projects,
  tasksById,
  activeProjectId,
  onOpenTask,
  onCompleteTask,
  onMarkRead,
  onMarkAllRead,
  onDismiss,
  onClearAll,
  completingNotificationId,
}: NotificationCenterProps) {
  const [filter, setFilter] = useState<FilterKey>('all');
  const [currentProjectOnly, setCurrentProjectOnly] = useState(false);

  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const scopedProjectId = currentProjectOnly && activeProjectId ? activeProjectId : undefined;

  const scopedNotifications = useMemo(() => {
    if (!scopedProjectId) return notifications;
    return notifications.filter((n) => n.project_id === scopedProjectId);
  }, [notifications, scopedProjectId]);

  const scopedUnreadCount = useMemo(
    () => scopedNotifications.filter((n) => !n.read_at && !n.dismissed_at).length,
    [scopedNotifications]
  );

  const filtered = useMemo(() => {
    return scopedNotifications.filter((n) => {
      if (filter === 'unread') return !n.read_at;
      if (filter === 'prs') return PR_KINDS.has(n.kind);
      if (filter === 'approvals') return n.kind === 'approval_requested';
      if (filter === 'runs') return RUN_KINDS.has(n.kind);
      return true;
    });
  }, [scopedNotifications, filter]);

  const filterCounts = useMemo(() => {
    let unread = 0;
    let prs = 0;
    let approvals = 0;
    let runs = 0;
    for (const n of scopedNotifications) {
      if (!n.read_at) unread += 1;
      if (PR_KINDS.has(n.kind)) prs += 1;
      if (n.kind === 'approval_requested') approvals += 1;
      if (RUN_KINDS.has(n.kind)) runs += 1;
    }
    return {
      all: scopedNotifications.length,
      unread,
      prs,
      approvals,
      runs,
    };
  }, [scopedNotifications]);

  if (!open) return null;

  const displayUnread = scopedProjectId ? scopedUnreadCount : unreadCount;

  return (
    <div
      className="notif-drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="notif-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Notification Center"
      >
        <div className="notif-drawer-header">
          <div className="notif-drawer-title-group">
            <Bell size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            <h2 className="notif-drawer-title">Notifications</h2>
            {displayUnread > 0 && (
              <span className="notif-header-badge" aria-label={`${displayUnread} unread`}>
                {displayUnread > 99 ? '99+' : displayUnread}
              </span>
            )}
          </div>
          <div className="notif-drawer-header-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={displayUnread === 0}
              onClick={() => onMarkAllRead(scopedProjectId)}
              title="Mark all visible notifications as read"
            >
              <CheckCheck size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Mark all read
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={scopedNotifications.length === 0}
              onClick={() => onClearAll(scopedProjectId)}
              title="Clear notifications"
            >
              <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Clear
            </button>
            <button
              type="button"
              className="btn-icon"
              aria-label="Close notifications"
              onClick={onClose}
            >
              <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            </button>
          </div>
        </div>

        <div className="notif-drawer-controls">
          <div className="notif-filter-tabs" role="tablist" aria-label="Filter notifications">
            {(
              [
                ['all', 'All', filterCounts.all],
                ['unread', 'Unread', filterCounts.unread],
                ['prs', 'PRs', filterCounts.prs],
                ['approvals', 'Needs You', filterCounts.approvals],
                ['runs', 'Runs', filterCounts.runs],
              ] as const
            ).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`notif-filter-chip${filter === key ? ' active' : ''}`}
                onClick={() => setFilter(key)}
              >
                <span>{label}</span>
                {count > 0 && <span className="notif-filter-count">{count}</span>}
              </button>
            ))}
          </div>

          {activeProjectId && (
            <div className="notif-scope-toggle">
              <button
                type="button"
                className={`notif-scope-btn${!currentProjectOnly ? ' active' : ''}`}
                onClick={() => setCurrentProjectOnly(false)}
              >
                All projects
              </button>
              <button
                type="button"
                className={`notif-scope-btn${currentProjectOnly ? ' active' : ''}`}
                onClick={() => setCurrentProjectOnly(true)}
              >
                Current project
              </button>
            </div>
          )}
        </div>

        <div className="notif-drawer-list">
          {filtered.length === 0 ? (
            <div className="notif-empty">
              <Bell size={24} strokeWidth={ICON_STROKE} />
              <div className="notif-empty-title">You&apos;re all caught up</div>
              <div className="notif-empty-subtitle">
                {filter === 'unread'
                  ? 'No unread notifications right now.'
                  : 'PR events, approvals, and finished runs will appear here.'}
              </div>
            </div>
          ) : (
            filtered.map((notif) => {
              const isUnread = !notif.read_at;
              const meta = parseMetadata(notif.metadata_json);
              const projectName = projectNames.get(notif.project_id) ?? 'Project';
              const task = notif.task_id ? tasksById[notif.task_id] : undefined;
              const taskTitle =
                task?.title ?? (typeof meta?.task_title === 'string' ? meta.task_title : null);
              const isTaskDone = task?.status === 'done';
              const isPrLifecycle = notif.kind === 'pr_merged' || notif.kind === 'pr_closed';
              const isCompleting = completingNotificationId === notif.id;

              return (
                <div
                  key={notif.id}
                  className={`notif-item${isUnread ? ' is-unread' : ''} kind-${notif.kind}`}
                >
                  <div className={`notif-item-icon kind-${notif.kind}`} aria-hidden="true">
                    {renderKindIcon(notif.kind)}
                  </div>

                  <div className="notif-item-content">
                    <div className="notif-item-top">
                      <div className="notif-item-title-row">
                        {isUnread && <span className="notif-unread-dot" aria-label="Unread" />}
                        <span className="notif-item-title">{notif.title}</span>
                      </div>
                      <div className="notif-item-row-actions">
                        <button
                          type="button"
                          className="btn-icon notif-row-icon-btn"
                          title={isUnread ? 'Mark as read' : 'Mark as unread'}
                          aria-label={isUnread ? 'Mark as read' : 'Mark as unread'}
                          onClick={() => onMarkRead(notif.id, isUnread)}
                        >
                          {isUnread ? (
                            <Check size={13} strokeWidth={ICON_STROKE} />
                          ) : (
                            <CircleDot size={13} strokeWidth={ICON_STROKE} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="btn-icon notif-row-icon-btn"
                          title="Dismiss notification"
                          aria-label="Dismiss notification"
                          onClick={() => onDismiss(notif.id)}
                        >
                          <X size={13} strokeWidth={ICON_STROKE} />
                        </button>
                      </div>
                    </div>

                    {notif.body && <div className="notif-item-body">{notif.body}</div>}

                    <div className="notif-item-meta">
                      <span className="notif-meta-pill">{projectName}</span>
                      {taskTitle && (
                        <span className="notif-meta-task" title={taskTitle}>
                          {taskTitle}
                        </span>
                      )}
                      <span className="notif-meta-time">{formatRelativeTime(notif.created_at)}</span>
                    </div>

                    {notif.task_id && (
                      <div className="notif-item-actions">
                        {isPrLifecycle && (
                          isTaskDone ? (
                            <span className="notif-completed-badge">
                              <CheckCircle2 size={12} strokeWidth={ICON_STROKE} />
                              Completed
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={isCompleting}
                              onClick={() => onCompleteTask(notif)}
                            >
                              {isCompleting ? (
                                <Loader2 size={12} strokeWidth={ICON_STROKE} className="spin" />
                              ) : (
                                <CheckCircle2 size={12} strokeWidth={ICON_STROKE} />
                              )}
                              Complete &amp; Offboard
                            </button>
                          )
                        )}

                        {(notif.kind === 'approval_requested' ||
                          notif.kind === 'pr_ci_failed' ||
                          notif.kind === 'pr_changes_requested') && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => onOpenTask(notif, 'inbox')}
                          >
                            Review
                          </button>
                        )}

                        {RUN_KINDS.has(notif.kind) && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onOpenTask(notif, 'runs')}
                          >
                            View Run
                          </button>
                        )}

                        {(isPrLifecycle || notif.kind === 'pr_comment') && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onOpenTask(notif, 'chat')}
                          >
                            Open Task
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
