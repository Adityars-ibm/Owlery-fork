import React, { useEffect, useMemo, useRef, useState } from 'react';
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
import type { AppNotification, NotificationKind, Project, Task } from '../../api';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';

export type NotificationTargetTab = 'chat' | 'inbox' | 'runs';

type CategoryKey = 'all' | 'approvals' | 'github' | 'runs';

const APPROVAL_KINDS: NotificationKind[] = ['approval_requested'];

const GITHUB_KINDS: NotificationKind[] = [
  'pr_merged',
  'pr_closed',
  'pr_ci_failed',
  'pr_changes_requested',
  'pr_comment',
  'pr_review_requested',
];

const RUN_KINDS: NotificationKind[] = ['run_completed', 'run_failed'];

const GITHUB_KIND_SET = new Set<NotificationKind>(GITHUB_KINDS);
const RUN_KIND_SET = new Set<NotificationKind>(RUN_KINDS);

interface CategoryTabDef {
  key: CategoryKey;
  label: string;
  kinds?: NotificationKind[];
}

const CATEGORIES: readonly CategoryTabDef[] = [
  { key: 'all', label: 'All' },
  { key: 'approvals', label: 'Needs You', kinds: APPROVAL_KINDS },
  { key: 'github', label: 'GitHub', kinds: GITHUB_KINDS },
  { key: 'runs', label: 'Agent Runs', kinds: RUN_KINDS },
];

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
  onMarkAllRead: (projectId?: string, kinds?: NotificationKind[]) => void;
  onDismiss: (id: string) => void;
  onClearAll: (projectId?: string, kinds?: NotificationKind[]) => void;
  completingNotificationId: string | null;
}

function getEmptyStateSubtitle(category: CategoryKey, unreadOnly: boolean): string {
  switch (category) {
    case 'approvals':
      return unreadOnly
        ? 'No unread approvals waiting on you.'
        : 'Approval requests that need your decision will appear here.';
    case 'github':
      return unreadOnly
        ? 'No unread GitHub notifications right now.'
        : 'PR merges, closures, CI failures, review requests, and comments will appear here.';
    case 'runs':
      return unreadOnly
        ? 'No unread agent run notifications right now.'
        : 'Completed and failed agent runs will appear here.';
    case 'all':
    default:
      return unreadOnly
        ? 'No unread notifications right now.'
        : 'PR events, approvals, and finished runs will appear here.';
  }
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
    case 'pr_review_requested':
      return <GitPullRequest size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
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
  const [category, setCategory] = useState<CategoryKey>('all');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [currentProjectOnly, setCurrentProjectOnly] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const drawerRef = useModalFocusTrap<HTMLElement>({
    active: open,
    onClose,
  });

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

  const categoryUnreadCounts = useMemo(() => {
    let all = 0;
    let approvals = 0;
    let github = 0;
    let runs = 0;
    for (const n of scopedNotifications) {
      if (n.read_at || n.dismissed_at) continue;
      all += 1;
      if (n.kind === 'approval_requested') approvals += 1;
      else if (GITHUB_KIND_SET.has(n.kind)) github += 1;
      else if (RUN_KIND_SET.has(n.kind)) runs += 1;
    }
    return {
      all,
      approvals,
      github,
      runs,
    };
  }, [scopedNotifications]);

  const categoryNotifications = useMemo(() => {
    if (category === 'all') return scopedNotifications;
    if (category === 'approvals') {
      return scopedNotifications.filter((n) => n.kind === 'approval_requested');
    }
    if (category === 'github') {
      return scopedNotifications.filter((n) => GITHUB_KIND_SET.has(n.kind));
    }
    return scopedNotifications.filter((n) => RUN_KIND_SET.has(n.kind));
  }, [scopedNotifications, category]);

  const filtered = useMemo(() => {
    if (!unreadOnly) return categoryNotifications;
    return categoryNotifications.filter((n) => !n.read_at);
  }, [categoryNotifications, unreadOnly]);

  const activeCategory = CATEGORIES.find((c) => c.key === category) ?? CATEGORIES[0];
  const activeKinds = activeCategory.kinds;
  const activeCategoryUnreadCount = categoryUnreadCounts[category];
  const activeCategoryItemCount = categoryNotifications.length;

  useEffect(() => {
    setConfirmingClear(false);
  }, [open, category, currentProjectOnly, activeCategoryItemCount]);

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') {
      nextIndex = (index + 1) % CATEGORIES.length;
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (index - 1 + CATEGORIES.length) % CATEGORIES.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = CATEGORIES.length - 1;
    }
    if (nextIndex !== null) {
      e.preventDefault();
      const nextCat = CATEGORIES[nextIndex];
      setCategory(nextCat.key);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  if (!open) return null;

  const displayUnread = scopedProjectId ? categoryUnreadCounts.all : unreadCount;
  const scopeLabel = scopedProjectId ? ' in current project' : '';
  const markAllReadLabel =
    category === 'all'
      ? `Mark all notifications${scopeLabel} as read`
      : `Mark all ${activeCategory.label} notifications${scopeLabel} as read`;
  const clearAllLabel =
    category === 'all'
      ? `Clear all notifications${scopeLabel}`
      : `Clear all ${activeCategory.label} notifications${scopeLabel}`;
  const statusSummary = `Showing ${filtered.length} ${unreadOnly ? 'unread ' : ''}${
    filtered.length === 1 ? 'notification' : 'notifications'
  }${category === 'all' ? '' : ` in ${activeCategory.label}`}${
    scopedProjectId ? ' for current project' : ''
  }.`;

  return (
    <div
      className="notif-drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        ref={drawerRef}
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
              disabled={activeCategoryUnreadCount === 0}
              onClick={() => onMarkAllRead(scopedProjectId, activeKinds)}
              title={markAllReadLabel}
              aria-label={markAllReadLabel}
            >
              <CheckCheck size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Mark all read
            </button>
            {confirmingClear ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setConfirmingClear(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={activeCategoryItemCount === 0}
                  onClick={() => {
                    setConfirmingClear(false);
                    onClearAll(scopedProjectId, activeKinds);
                  }}
                  title={clearAllLabel}
                  aria-label={clearAllLabel}
                >
                  <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  Confirm Clear
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                disabled={activeCategoryItemCount === 0}
                onClick={() => setConfirmingClear(true)}
                title={clearAllLabel}
                aria-label={clearAllLabel}
              >
                <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Clear
              </button>
            )}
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
          <div className="notif-filter-tabs" role="tablist" aria-label="Notification categories">
            {CATEGORIES.map((cat, index) => {
              const count = categoryUnreadCounts[cat.key];
              const isSelected = category === cat.key;
              return (
                <button
                  key={cat.key}
                  ref={(el) => {
                    tabRefs.current[index] = el;
                  }}
                  id={`notif-tab-${cat.key}`}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  aria-controls="notif-tabpanel"
                  tabIndex={isSelected ? 0 : -1}
                  className={`notif-filter-chip${isSelected ? ' active' : ''}`}
                  onClick={() => setCategory(cat.key)}
                  onKeyDown={(e) => handleTabKeyDown(e, index)}
                >
                  <span>{cat.label}</span>
                  {count > 0 && (
                    <span className="notif-filter-count" aria-label={`${count} unread`}>
                      {count > 99 ? '99+' : count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="notif-controls-row">
            <button
              type="button"
              className={`notif-unread-toggle${unreadOnly ? ' active' : ''}`}
              aria-pressed={unreadOnly}
              onClick={() => setUnreadOnly((prev) => !prev)}
            >
              <span className="notif-unread-toggle-dot" aria-hidden="true" />
              Unread only
            </button>

            {activeProjectId && (
              <div className="notif-scope-toggle" role="group" aria-label="Project scope">
                <button
                  type="button"
                  className={`notif-scope-btn${!currentProjectOnly ? ' active' : ''}`}
                  aria-pressed={!currentProjectOnly}
                  onClick={() => setCurrentProjectOnly(false)}
                >
                  All projects
                </button>
                <button
                  type="button"
                  className={`notif-scope-btn${currentProjectOnly ? ' active' : ''}`}
                  aria-pressed={currentProjectOnly}
                  onClick={() => setCurrentProjectOnly(true)}
                >
                  Current project
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {statusSummary}
        </div>

        <div
          id="notif-tabpanel"
          className="notif-drawer-list"
          role="tabpanel"
          aria-labelledby={`notif-tab-${category}`}
        >
          {filtered.length === 0 ? (
            <div className="notif-empty">
              <Bell size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
              <div className="notif-empty-title">You&apos;re all caught up</div>
              <div className="notif-empty-subtitle">
                {getEmptyStateSubtitle(category, unreadOnly)}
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
                            <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                          ) : (
                            <CircleDot size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="btn-icon notif-row-icon-btn"
                          title="Dismiss notification"
                          aria-label="Dismiss notification"
                          onClick={() => onDismiss(notif.id)}
                        >
                          <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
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
                              <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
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
                                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                              ) : (
                                <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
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

                        {RUN_KIND_SET.has(notif.kind) && (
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
