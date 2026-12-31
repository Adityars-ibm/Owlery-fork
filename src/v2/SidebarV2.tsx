import { useEffect, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Inbox,
  Layers,
  LayoutGrid,
  Loader2,
  Monitor,
  Moon,
  Plus,
  Radio,
  Search,
  Settings,
  Sun,
  Terminal,
  Trash2,
  User,
  Workflow as WorkflowIcon,
  X,
} from 'lucide-react';
import type { Health, Project, PublicUserProfile, Task } from '../api';
import { ICON_SIZE, ICON_STROKE, OwlMark } from '../icons';
import {
  workflowDotColor,
  workflowStatusLabel,
  type MainMode,
  type ThemeMode,
} from '../utils/appHelpers';

export interface SidebarV2Props {
  mobileSidebarOpen: boolean;
  onCloseMobileSidebar: () => void;
  projects: Project[];
  loadingProjects: boolean;
  activeProject: Project | null;
  activeProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  onAddProject: () => void;
  onDeleteProject: (project: Project) => void;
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
  onSelectTaskRoom: (taskId: string) => void;
  onOpenNewTaskModal: () => void;
  onOpenGitHubImport: () => void;
  agentsCount: number;
  runningAgentsCount: number;
  workflowsCount: number;
  memoriesCount: number;
  unreadNotificationCount: number;
  showNotificationCenter: boolean;
  onToggleNotificationCenter: () => void;
  onOpenQuickSwitcher: () => void;
  userProfile: PublicUserProfile | null;
  onOpenProfile: () => void;
  sseConnected: boolean;
  onReconnectSse: () => void;
  health: Health | null;
  onRefreshHealth: () => void;
  notificationsEnabled: boolean;
  onToggleNotifications: () => void;
  themeMode: ThemeMode;
  onCycleTheme: () => void;
  onToggleUiVersion: () => void;
}

export function SidebarV2({
  mobileSidebarOpen,
  onCloseMobileSidebar,
  projects,
  loadingProjects,
  activeProject,
  activeProjectId,
  onSelectProject,
  onAddProject,
  onDeleteProject,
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
  onOpenNewTaskModal,
  onOpenGitHubImport,
  agentsCount,
  runningAgentsCount,
  workflowsCount,
  memoriesCount,
  unreadNotificationCount,
  showNotificationCenter,
  onToggleNotificationCenter,
  onOpenQuickSwitcher,
  userProfile,
  onOpenProfile,
  sseConnected,
  onReconnectSse,
  health,
  onRefreshHealth,
  notificationsEnabled,
  onToggleNotifications,
  themeMode,
  onCycleTheme,
  onToggleUiVersion,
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

  const notificationsSupported = typeof Notification !== 'undefined';
  const isHealthy = sseConnected && (health === null || health.bobAvailable);
  const healthLabel = !sseConnected
    ? 'Offline'
    : health !== null && !health.bobAvailable
      ? 'No CLI'
      : 'Live';
  const healthTone = !sseConnected
    ? 'bad'
    : health !== null && !health.bobAvailable
      ? 'warn'
      : 'ok';
  const profileLabel =
    userProfile?.configured && userProfile.handle ? `@${userProfile.handle}` : 'Set up';
  const profileInitial =
    userProfile?.configured && userProfile.handle
      ? userProfile.handle.charAt(0).toUpperCase()
      : null;

  return (
    <aside className={`sidebar v2-sidebar${mobileSidebarOpen ? ' is-open' : ''}`}>
      {/* Top: Unified Project Switcher + Search + Bell */}
      <div className="v2-sidebar-top" ref={projectMenuRef}>
        <button
          type="button"
          className={`v2-project-trigger${projectMenuOpen ? ' is-open' : ''}`}
          aria-expanded={projectMenuOpen}
          aria-haspopup="menu"
          onClick={() => {
            setStatusMenuOpen(false);
            setProjectMenuOpen((prev) => !prev);
          }}
        >
          <span className="v2-brand-badge" aria-hidden="true">
            <OwlMark size={ICON_SIZE.md} />
          </span>
          <span className="v2-project-trigger-text">
            <span className="v2-project-trigger-name">
              <span>{activeProject ? activeProject.name : loadingProjects ? 'Loading…' : 'Owlery'}</span>
              <ChevronDown
                size={ICON_SIZE.xs}
                strokeWidth={ICON_STROKE}
                className="v2-project-chevron"
              />
            </span>
            <span className="v2-project-trigger-path" title={activeProject?.path}>
              {activeProject
                ? activeProject.path
                : projects.length === 0
                  ? 'Add a repository'
                  : 'Select project'}
            </span>
          </span>
        </button>

        <div className="v2-top-actions">
          <button
            type="button"
            className="v2-icon-btn"
            onClick={onOpenQuickSwitcher}
            title="Quick switcher (Cmd/Ctrl+K)"
            aria-label="Open quick switcher"
          >
            <Search size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </button>
          <button
            type="button"
            className={`v2-icon-btn v2-bell-btn${unreadNotificationCount > 0 ? ' has-unread' : ''}`}
            onClick={onToggleNotificationCenter}
            title="Notifications"
            aria-label={
              unreadNotificationCount > 0
                ? `Notifications (${unreadNotificationCount} unread)`
                : 'Notifications'
            }
            aria-expanded={showNotificationCenter}
          >
            <Bell size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            {unreadNotificationCount > 0 && (
              <span className="v2-bell-dot" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="btn-icon mobile-sidebar-close-btn"
            aria-label="Close navigation menu"
            onClick={onCloseMobileSidebar}
          >
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
        </div>

        {projectMenuOpen && (
          <div className="v2-popover v2-project-popover" role="menu" aria-label="Switch project">
            <div className="v2-popover-label">Projects</div>
            <div className="v2-project-menu-list">
              {loadingProjects ? (
                <div className="v2-popover-empty">Loading projects…</div>
              ) : projects.length === 0 ? (
                <div className="v2-popover-empty">No projects yet.</div>
              ) : (
                projects.map((project) => {
                  const isActive = project.id === activeProjectId;
                  return (
                    <div
                      key={project.id}
                      className={`v2-project-menu-row${isActive ? ' active' : ''}`}
                    >
                      <button
                        type="button"
                        role="menuitem"
                        className="v2-project-menu-item"
                        onClick={() => {
                          onSelectProject(project.id);
                          setProjectMenuOpen(false);
                          onCloseMobileSidebar();
                        }}
                      >
                        <span className="v2-project-menu-text">
                          <span className="v2-project-menu-name">{project.name}</span>
                          <span className="v2-project-menu-path" title={project.path}>
                            {project.path}
                          </span>
                        </span>
                        {isActive && (
                          <Check
                            size={ICON_SIZE.xs}
                            strokeWidth={ICON_STROKE}
                            className="v2-project-menu-check"
                          />
                        )}
                      </button>
                      <button
                        type="button"
                        className="v2-project-menu-delete"
                        title={`Delete ${project.name}`}
                        aria-label={`Delete ${project.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setProjectMenuOpen(false);
                          onDeleteProject(project);
                        }}
                      >
                        <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
            <div className="v2-popover-footer">
              <button
                type="button"
                className="v2-popover-action"
                onClick={() => {
                  setProjectMenuOpen(false);
                  onAddProject();
                }}
              >
                <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                <span>Add project…</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Scrollable Navigation Body */}
      <div className="sidebar-scroll v2-sidebar-scroll">
        {activeProject ? (
          <>
            {/* Single Primary CTA Row */}
            <div className="v2-cta-row">
              <button
                type="button"
                className="v2-cta-primary"
                onClick={onOpenNewTaskModal}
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
                  onCloseMobileSidebar();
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
                  onCloseMobileSidebar();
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
                      onCloseMobileSidebar();
                    }}
                  >
                    <Bot size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    <span className="v2-ws-label">Agents</span>
                    <span className="v2-count">{agentsCount}</span>
                    {runningAgentsCount > 0 && (
                      <span className="tab-live-dot" title="Agent running" />
                    )}
                  </button>
                  <button
                    type="button"
                    className={`v2-ws-item${mainMode === 'workflows' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('workflows');
                      onCloseMobileSidebar();
                    }}
                  >
                    <WorkflowIcon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    <span className="v2-ws-label">Workflows</span>
                    <span className="v2-count">{workflowsCount}</span>
                  </button>
                  <button
                    type="button"
                    className={`v2-ws-item${mainMode === 'memory' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('memory');
                      onCloseMobileSidebar();
                    }}
                  >
                    <Brain size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    <span className="v2-ws-label">Memory</span>
                    <span className="v2-count">{memoriesCount}</span>
                  </button>
                  <button
                    type="button"
                    className={`v2-ws-item${mainMode === 'settings' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('settings');
                      onCloseMobileSidebar();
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
      <div className="v2-footer-bar" ref={statusMenuRef}>
        {statusMenuOpen && (
          <div className="v2-popover v2-status-popover" role="menu" aria-label="System status">
            <div className="v2-status-popover-head">
              <span>System Status</span>
              <span className={`v2-tone-${healthTone}`}>
                {isHealthy ? 'Operational' : 'Attention'}
              </span>
            </div>

            <div className="v2-status-popover-list">
              <button
                type="button"
                className="v2-status-row"
                onClick={() => {
                  onReconnectSse();
                }}
              >
                <span className="v2-status-row-left">
                  <Radio size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span>SSE Stream</span>
                </span>
                <span className={`v2-status-pill ${sseConnected ? 'ok' : 'bad'}`}>
                  <span className="dot" />
                  {sseConnected ? 'Live' : 'Disconnected'}
                </span>
              </button>

              <button
                type="button"
                className="v2-status-row"
                onClick={() => {
                  onRefreshHealth();
                }}
              >
                <span className="v2-status-row-left">
                  <Terminal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span>Bob CLI</span>
                </span>
                <span
                  className={`v2-status-pill ${
                    health === null ? 'warn' : health.bobAvailable ? 'ok' : 'bad'
                  }`}
                >
                  <span className="dot" />
                  {health === null ? 'Checking…' : health.bobAvailable ? 'Available' : 'Missing'}
                </span>
              </button>

              <button
                type="button"
                className="v2-status-row"
                onClick={onToggleNotifications}
              >
                <span className="v2-status-row-left">
                  {notificationsEnabled ? (
                    <Bell size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  ) : (
                    <BellOff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                  <span>Desktop Alerts</span>
                </span>
                <span
                  className={`v2-status-pill ${
                    !notificationsSupported ? 'warn' : notificationsEnabled ? 'ok' : 'muted'
                  }`}
                >
                  <span className="dot" />
                  {!notificationsSupported ? 'N/A' : notificationsEnabled ? 'On' : 'Off'}
                </span>
              </button>
            </div>

            <div className="v2-popover-footer">
              <button
                type="button"
                className="v2-status-row v2-version-switch"
                onClick={() => {
                  setStatusMenuOpen(false);
                  onToggleUiVersion();
                }}
              >
                <span className="v2-status-row-left">
                  <Layers size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span>UI Version</span>
                </span>
                <span className="v2-version-chip">v2 · Switch to v1</span>
              </button>
            </div>
          </div>
        )}

        <button
          type="button"
          className="v2-profile-chip"
          onClick={onOpenProfile}
          title={
            userProfile?.configured && userProfile.handle
              ? `Signed in as @${userProfile.handle}`
              : 'Set up your profile and relay connection'
          }
        >
          <span className="v2-profile-avatar" aria-hidden="true">
            {profileInitial ?? <User size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          </span>
          <span className="v2-profile-text">
            <span className="v2-profile-name">Profile</span>
            <span className="v2-profile-sub">{profileLabel}</span>
          </span>
        </button>

        <div className="v2-footer-actions">
          <button
            type="button"
            className={`v2-health-pill ${healthTone}${statusMenuOpen ? ' is-open' : ''}`}
            aria-expanded={statusMenuOpen}
            aria-haspopup="menu"
            title="System health, alerts & UI version"
            onClick={() => {
              setProjectMenuOpen(false);
              setStatusMenuOpen((prev) => !prev);
            }}
          >
            <span className="dot" />
            <span>{healthLabel}</span>
          </button>

          <button
            type="button"
            className="v2-footer-icon-btn"
            onClick={onCycleTheme}
            title={`Theme: ${themeMode} (click to cycle System / Dark / Light)`}
            aria-label={`Theme: ${themeMode}. Click to switch theme`}
          >
            {themeMode === 'dark' ? (
              <Moon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            ) : themeMode === 'light' ? (
              <Sun size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            ) : (
              <Monitor size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
          </button>
        </div>
      </div>
    </aside>
  );
}
