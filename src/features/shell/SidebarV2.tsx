import { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Inbox,
  LayoutGrid,
  Loader2,
  Plus,
  Settings,
  Workflow as WorkflowIcon,
} from 'lucide-react';
import type { Health, Project, PublicUserProfile, Task } from '../../api';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import {
  workflowDotColor,
  workflowStatusLabel,
  type MainMode,
  type ThemeMode,
} from '../../utils/appHelpers';
import { ProjectSwitcherPopover } from './ProjectSwitcherPopover';
import { StatusFooterBar } from './StatusFooterBar';

export interface MobileNavProps {
  open: boolean;
  onClose: () => void;
}

export interface ProjectNavProps {
  projects: Project[];
  loading: boolean;
  activeProject: Project | null;
  activeProjectId: string | null;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onDelete: (project: Project) => void;
}

export interface TaskNavProps {
  mainMode: MainMode;
  onSelectMainMode: (mode: MainMode) => void;
  openTasks: Task[];
  completedTasks: Task[];
  activeTaskId: string | null;
  activeRunsByTaskId: Set<string>;
  pendingApprovalsByTaskId: Map<string, number>;
  totalPendingApprovals: number;
  showCompletedTasks: boolean;
  onToggleCompletedTasks: () => void;
  onSelectTaskRoom: (id: string) => void;
  onOpenNewTask: () => void;
  onOpenGitHubImport: () => void;
}

export interface SidebarCounts {
  agents: number;
  runningAgents: number;
  workflows: number;
  memories: number;
  unreadNotifications: number;
}

export interface SystemStatusProps {
  sseConnected: boolean;
  onReconnectSse: () => void;
  health: Health | null;
  onRefreshHealth: () => void;
  notificationsEnabled: boolean;
  onToggleNotifications: () => void;
  userProfile: PublicUserProfile | null;
  onOpenProfile: () => void;
}

export interface UiControlsProps {
  showNotificationCenter: boolean;
  onToggleNotificationCenter: () => void;
  onOpenQuickSwitcher: () => void;
  themeMode: ThemeMode;
  onCycleTheme: () => void;
  onToggleUiVersion: () => void;
}

export interface SidebarV2Props {
  mobileNav: MobileNavProps;
  projectNav: ProjectNavProps;
  taskNav: TaskNavProps;
  counts: SidebarCounts;
  systemStatus: SystemStatusProps;
  uiControls: UiControlsProps;
}

export function SidebarV2({
  mobileNav,
  projectNav,
  taskNav,
  counts,
  systemStatus,
  uiControls,
}: SidebarV2Props) {
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(true);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const statusMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!projectMenuOpen && !statusMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (projectMenuOpen && projectMenuRef.current && !projectMenuRef.current.contains(target)) {
        setProjectMenuOpen(false);
      }
      if (statusMenuOpen && statusMenuRef.current && !statusMenuRef.current.contains(target)) {
        setStatusMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setProjectMenuOpen(false);
        setStatusMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [projectMenuOpen, statusMenuOpen]);

  const { activeProject, loading: loadingProjects } = projectNav;
  const {
    mainMode,
    onSelectMainMode,
    openTasks,
    completedTasks,
    activeTaskId,
    activeRunsByTaskId,
    pendingApprovalsByTaskId,
    totalPendingApprovals,
    showCompletedTasks,
    onToggleCompletedTasks,
    onSelectTaskRoom,
    onOpenNewTask,
    onOpenGitHubImport,
  } = taskNav;

  return (
    <aside className={`sidebar v2-sidebar${mobileNav.open ? ' is-open' : ''}`}>
      {/* Top: Unified Project Switcher + Search + Bell */}
      <ProjectSwitcherPopover
        containerRef={projectMenuRef}
        open={projectMenuOpen}
        onToggle={() => {
          setStatusMenuOpen(false);
          setProjectMenuOpen((prev) => !prev);
        }}
        onClose={() => setProjectMenuOpen(false)}
        mobileNav={mobileNav}
        projectNav={projectNav}
        unreadNotifications={counts.unreadNotifications}
        showNotificationCenter={uiControls.showNotificationCenter}
        onToggleNotificationCenter={uiControls.onToggleNotificationCenter}
        onOpenQuickSwitcher={uiControls.onOpenQuickSwitcher}
      />

      {/* Scrollable Navigation Body */}
      <div className="sidebar-scroll v2-sidebar-scroll">
        {activeProject ? (
          <>
            {/* Single Primary CTA Row */}
            <div className="v2-cta-row">
              <button
                type="button"
                className="v2-cta-primary"
                onClick={onOpenNewTask}
              >
                <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                <span>New Task</span>
              </button>
              <button
                type="button"
                className="v2-cta-gh"
                title="Import GitHub Issue or Pull Request"
                onClick={onOpenGitHubImport}
              >
                <Download size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                <span>GH</span>
              </button>
            </div>

            {/* Primary Navigation */}
            <nav className="v2-nav-group" aria-label="Primary navigation">
              <button
                type="button"
                className={`v2-nav-item${mainMode === 'inbox' ? ' active' : ''}`}
                onClick={() => {
                  onSelectMainMode('inbox');
                  mobileNav.onClose();
                }}
              >
                <Inbox size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                <span>Needs You</span>
                {totalPendingApprovals > 0 && (
                  <span className="v2-badge-amber push-right">{totalPendingApprovals}</span>
                )}
              </button>

              <button
                type="button"
                className={`v2-nav-item${mainMode === 'board' ? ' active' : ''}`}
                onClick={() => {
                  onSelectMainMode('board');
                  mobileNav.onClose();
                }}
              >
                <LayoutGrid size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                <span>Project Board</span>
                <span className="v2-count push-right">{openTasks.length}</span>
              </button>
            </nav>

            {/* Task Rooms (Hero List) */}
            <div className="v2-rooms-section">
              <div className="v2-section-heading">
                <span>Task Rooms</span>
                <span className="v2-section-meta">{openTasks.length} active</span>
              </div>

              <div className="v2-room-list">
                {openTasks.length === 0 ? (
                  <div className="v2-empty-hint">No open task rooms.</div>
                ) : (
                  openTasks.map((task) => {
                    const isSelected = mainMode === 'task' && activeTaskId === task.id;
                    const isRunning = activeRunsByTaskId.has(task.id);
                    const pendingCount = pendingApprovalsByTaskId.get(task.id) ?? 0;
                    const wfDot = task.workflow ? workflowDotColor(task.workflow.status) : null;
                    const dotColor =
                      pendingCount > 0 ? 'var(--accent)' : wfDot ?? 'var(--text-muted)';

                    return (
                      <button
                        key={task.id}
                        type="button"
                        className={`v2-room-item${isSelected ? ' active' : ''}`}
                        onClick={() => onSelectTaskRoom(task.id)}
                        title={task.title}
                      >
                        {isRunning ? (
                          <Loader2
                            size={ICON_SIZE.xs}
                            strokeWidth={ICON_STROKE}
                            className="spin v2-room-spinner"
                          />
                        ) : (
                          <span
                            className="v2-room-dot"
                            style={{ background: dotColor }}
                            title={
                              task.workflow
                                ? `Workflow: ${task.workflow.name} (${workflowStatusLabel(task.workflow.status)})`
                                : pendingCount > 0
                                  ? `${pendingCount} pending approval${pendingCount > 1 ? 's' : ''}`
                                  : 'Idle'
                            }
                          />
                        )}
                        <span className="v2-room-title">{task.title}</span>
                        {pendingCount > 0 && (
                          <span
                            className="v2-badge-amber"
                            title={`${pendingCount} pending approval${pendingCount > 1 ? 's' : ''}`}
                          >
                            {pendingCount}
                          </span>
                        )}
                      </button>
                    );
                  })
                )}

                {completedTasks.length > 0 && (
                  <div className="v2-completed-group">
                    <button
                      type="button"
                      className="v2-completed-toggle"
                      onClick={onToggleCompletedTasks}
                      aria-expanded={showCompletedTasks}
                    >
                      {showCompletedTasks ? (
                        <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      ) : (
                        <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      )}
                      <span>Completed ({completedTasks.length})</span>
                    </button>
                    {showCompletedTasks && (
                      <div className="v2-completed-list">
                        {completedTasks.map((task) => {
                          const isSelected = mainMode === 'task' && activeTaskId === task.id;
                          return (
                            <button
                              key={task.id}
                              type="button"
                              className={`v2-room-item done${isSelected ? ' active' : ''}`}
                              onClick={() => onSelectTaskRoom(task.id)}
                              title={task.title}
                            >
                              <CheckCircle2
                                size={ICON_SIZE.xs}
                                strokeWidth={ICON_STROKE}
                                className="v2-room-done-icon"
                              />
                              <span className="v2-room-title">{task.title}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Collapsible Compact Workspace 2×2 Grid */}
            <div className="v2-workspace-section">
              <button
                type="button"
                className="v2-workspace-toggle"
                onClick={() => setWorkspaceOpen((v) => !v)}
                aria-expanded={workspaceOpen}
              >
                <span>Workspace</span>
                {workspaceOpen ? (
                  <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                ) : (
                  <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
              </button>

              {workspaceOpen && (
                <div className="v2-workspace-grid">
                  <button
                    type="button"
                    className={`v2-ws-item${mainMode === 'agents' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('agents');
                      mobileNav.onClose();
                    }}
                  >
                    <Bot size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    <span className="v2-ws-label">Agents</span>
                    <span className="v2-count">{counts.agents}</span>
                    {counts.runningAgents > 0 && (
                      <span className="tab-live-dot" title="Agent running" />
                    )}
                  </button>
                  <button
                    type="button"
                    className={`v2-ws-item${mainMode === 'workflows' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('workflows');
                      mobileNav.onClose();
                    }}
                  >
                    <WorkflowIcon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    <span className="v2-ws-label">Workflows</span>
                    <span className="v2-count">{counts.workflows}</span>
                  </button>
                  <button
                    type="button"
                    className={`v2-ws-item${mainMode === 'memory' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('memory');
                      mobileNav.onClose();
                    }}
                  >
                    <Brain size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    <span className="v2-ws-label">Memory</span>
                    <span className="v2-count">{counts.memories}</span>
                  </button>
                  <button
                    type="button"
                    className={`v2-ws-item${mainMode === 'settings' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('settings');
                      mobileNav.onClose();
                    }}
                  >
                    <Settings size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    <span className="v2-ws-label">Settings</span>
                  </button>
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="v2-empty-hint" style={{ padding: '16px 8px' }}>
            {loadingProjects
              ? 'Loading projects…'
              : 'Add a local repository from the project switcher above to start.'}
          </div>
        )}
      </div>

      {/* Single 48px Consolidated Footer Bar */}
      <StatusFooterBar
        containerRef={statusMenuRef}
        open={statusMenuOpen}
        onToggle={() => {
          setProjectMenuOpen(false);
          setStatusMenuOpen((prev) => !prev);
        }}
        onClose={() => setStatusMenuOpen(false)}
        systemStatus={systemStatus}
        themeMode={uiControls.themeMode}
        onCycleTheme={uiControls.onCycleTheme}
        onToggleUiVersion={uiControls.onToggleUiVersion}
      />
    </aside>
  );
}
