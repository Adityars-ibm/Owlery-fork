import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Folder, ListTodo, Search, X } from 'lucide-react';
import type { Project, Task } from '../../api';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';
import type { MainMode } from '../../utils/appHelpers';

export interface QuickSwitcherModalProps {
  open: boolean;
  projects: Project[];
  activeProjectId: string | null;
  tasks: Task[];
  mainMode: MainMode;
  activeTaskId: string | null;
  onClose: () => void;
  onSelectProject: (projectId: string) => void;
  onSelectTask: (taskId: string) => void;
}

type QuickSwitcherItem =
  | { kind: 'project'; id: string; label: string; subtitle: string; active: boolean }
  | {
      kind: 'task';
      id: string;
      label: string;
      subtitle: string;
      status: Task['status'];
      active: boolean;
    };

export function QuickSwitcherModal({
  open,
  projects,
  activeProjectId,
  tasks,
  mainMode,
  activeTaskId,
  onClose,
  onSelectProject,
  onSelectTask,
}: QuickSwitcherModalProps) {
  const [quickSwitcherQuery, setQuickSwitcherQuery] = useState('');
  const [quickSwitcherIndex, setQuickSwitcherIndex] = useState(0);
  const quickSwitcherInputRef = useRef<HTMLInputElement | null>(null);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );

  // Quick Switcher items (all projects + current project's task rooms)
  const quickSwitcherItems = useMemo(() => {
    const q = quickSwitcherQuery.trim().toLowerCase();
    const items: QuickSwitcherItem[] = [];

    for (const p of projects) {
      if (!q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)) {
        items.push({
          kind: 'project',
          id: p.id,
          label: p.name,
          subtitle: p.path,
          active: p.id === activeProjectId,
        });
      }
    }

    if (activeProject) {
      for (const t of tasks) {
        if (
          !q ||
          t.title.toLowerCase().includes(q) ||
          (t.branch_name && t.branch_name.toLowerCase().includes(q))
        ) {
          items.push({
            kind: 'task',
            id: t.id,
            label: t.title,
            subtitle: `${activeProject.name} · ${t.branch_name ?? t.status}`,
            status: t.status,
            active: mainMode === 'task' && t.id === activeTaskId,
          });
        }
      }
    }

    return items;
  }, [quickSwitcherQuery, projects, activeProject, activeProjectId, tasks, mainMode, activeTaskId]);

  useEffect(() => {
    if (open) {
      setQuickSwitcherQuery('');
      setQuickSwitcherIndex(0);
      const timerId = window.setTimeout(() => quickSwitcherInputRef.current?.focus(), 0);
      return () => window.clearTimeout(timerId);
    }
  }, [open]);

  useEffect(() => {
    setQuickSwitcherIndex(0);
  }, [quickSwitcherQuery, open]);

  const handleClose = useCallback(() => {
    setQuickSwitcherQuery('');
    setQuickSwitcherIndex(0);
    onClose();
  }, [onClose]);

  const quickSwitcherModalRef = useModalFocusTrap<HTMLDivElement>({
    active: open,
    onClose: handleClose,
    initialFocusRef: quickSwitcherInputRef,
  });

  const selectQuickSwitcherItem = useCallback(
    (item: QuickSwitcherItem) => {
      if (item.kind === 'project') {
        onSelectProject(item.id);
      } else {
        onSelectTask(item.id);
      }
      handleClose();
    },
    [onSelectProject, onSelectTask, handleClose]
  );

  if (!open) return null;

  return (
    <div
      className="modal-backdrop quick-switcher-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Quick switcher"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          handleClose();
        }
      }}
    >
      <div ref={quickSwitcherModalRef} className="modal-card quick-switcher-card">
        <div className="quick-switcher-input-wrap">
          <Search size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="quick-switcher-search-icon" />
          <input
            ref={quickSwitcherInputRef}
            type="text"
            className="quick-switcher-input"
            placeholder="Jump to a project or task room..."
            aria-label="Search projects and task rooms"
            value={quickSwitcherQuery}
            onChange={(e) => setQuickSwitcherQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setQuickSwitcherIndex((idx) =>
                  quickSwitcherItems.length === 0 ? 0 : (idx + 1) % quickSwitcherItems.length
                );
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setQuickSwitcherIndex((idx) =>
                  quickSwitcherItems.length === 0
                    ? 0
                    : (idx - 1 + quickSwitcherItems.length) % quickSwitcherItems.length
                );
              } else if (e.key === 'Enter') {
                const target = quickSwitcherItems[quickSwitcherIndex];
                if (target) {
                  e.preventDefault();
                  selectQuickSwitcherItem(target);
                }
              }
            }}
          />
          <button
            type="button"
            className="btn-icon"
            aria-label="Close quick switcher"
            onClick={handleClose}
          >
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
        </div>
        <div className="quick-switcher-list" role="listbox">
          {quickSwitcherItems.length === 0 ? (
            <div className="quick-switcher-empty">No matching projects or task rooms.</div>
          ) : (
            quickSwitcherItems.map((item, idx) => (
              <button
                key={`${item.kind}:${item.id}`}
                type="button"
                role="option"
                aria-selected={idx === quickSwitcherIndex}
                className={`quick-switcher-item${idx === quickSwitcherIndex ? ' highlighted' : ''}${
                  item.active ? ' current' : ''
                }`}
                onMouseEnter={() => setQuickSwitcherIndex(idx)}
                onClick={() => selectQuickSwitcherItem(item)}
              >
                <span className="quick-switcher-item-icon">
                  {item.kind === 'project' ? (
                    <Folder size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  ) : item.status === 'done' ? (
                    <CheckCircle2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  ) : (
                    <ListTodo size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  )}
                </span>
                <span className="quick-switcher-item-text">
                  <span className="quick-switcher-item-label">{item.label}</span>
                  <span className="quick-switcher-item-subtitle">{item.subtitle}</span>
                </span>
                <span className="quick-switcher-item-kind">
                  {item.kind === 'project' ? 'Project' : item.status === 'done' ? 'Done' : 'Task'}
                </span>
              </button>
            ))
          )}
        </div>
        <div className="quick-switcher-footer">
          <span>↑↓ Navigate</span>
          <span>↵ Open</span>
          <span>Esc Close</span>
        </div>
      </div>
    </div>
  );
}
