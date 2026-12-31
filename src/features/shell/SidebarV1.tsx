import { useEffect, useRef, useState } from 'react';
import {
  Bell,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Folder,
  LayoutGrid,
  ListTodo,
  Loader2,
  Plus,
  Search,
  Settings,
  Trash2,
  Workflow as WorkflowIcon,
  X,
} from 'lucide-react';
import { ICON_SIZE, ICON_STROKE, OwlMark } from '../../ui/icons';
import { workflowDotColor, workflowStatusLabel } from '../../utils/appHelpers';
import type { SidebarV2Props } from './SidebarV2';
import { StatusFooterBar } from './StatusFooterBar';

export type SidebarV1Props = SidebarV2Props;

export function SidebarV1({
  mobileNav,
  projectNav,
  taskNav,
  counts,
  systemStatus,
  uiControls,
}: SidebarV1Props) {
  const {
    projects,
    loading: loadingProjects,
    activeProject,
    activeProjectId,
    onSelect: onSelectProject,
    onAdd: onAddProject,
    onDelete: onDeleteProject,
  } = projectNav;

  const {
    mainMode,
    onSelectMainMode,
    openTasks,
    completedTasks,
    activeTaskId,
    activeRunsByTaskId,
    pendingApprovalsByTaskId,
    showCompletedTasks,
    onToggleCompletedTasks,
    onSelectTaskRoom,
    onOpenNewTask,
    onOpenGitHubImport,
  } = taskNav;

  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(true);
  const statusMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!statusMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (statusMenuRef.current && !statusMenuRef.current.contains(target)) {
        setStatusMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setStatusMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [statusMenuOpen]);

  const {
    showNotificationCenter,
    onToggleNotificationCenter,
    onOpenQuickSwitcher,
  } = uiControls;

  const unreadNotificationCount = counts.unreadNotifications;

  return (
    <aside className={`sidebar${mobileNav.open ? ' is-open' : ''}`}>
      <div className="brand-header">
        <div className="brand-mark">
          <span className="brand-icon" aria-hidden="true">
            <OwlMark size={ICON_SIZE.lg} />
          </span>
          <div>
            <div className="brand-title">Owlery</div>
            <div className="brand-subtitle">Multi-agent control room</div>
          </div>
        </div>
        <div className="brand-header-actions">
          <button
            type="button"
            className={`notif-bell-btn${unreadNotificationCount > 0 ? ' has-unread' : ''}`}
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
              <span className="notif-bell-badge" aria-hidden="true">
                {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className="sidebar-quick-open-btn"
            onClick={onOpenQuickSwitcher}
            title="Quick switcher (Cmd/Ctrl+K)"
            aria-label="Open quick switcher"
          >
            <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            <span>⌘K</span>
          </button>
          <button
            type="button"
            className="btn-icon mobile-sidebar-close-btn"
            aria-label="Close navigation menu"
            onClick={mobileNav.onClose}
          >
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
        </div>
      </div>

      <div className="sidebar-scroll">
        {/* Projects section */}
        <div className="sidebar-section">
          <div className="sidebar-section-header">
            <span className="sidebar-label">Projects</span>
            <button
              type="button"
              className={`btn btn-sm${projects.length === 0 ? ' btn-primary' : ''}`}
              onClick={onAddProject}
            >
              <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Add
            </button>
          </div>

          <div className="project-list">
            {loadingProjects ? (
              <div className="sidebar-empty">Loading projects...</div>
            ) : projects.length === 0 ? (
              <div className="sidebar-empty">No projects yet. Add a local repo to begin.</div>
            ) : (
              projects.map((project) => {
                const isActive = project.id === activeProjectId;
                return (
                  <div
                    key={project.id}
                    className={`project-item${isActive ? ' active' : ''}`}
                  >
                    <button
                      type="button"
                      className="project-item-main"
                      onClick={() => {
                        onSelectProject(project.id);
                        mobileNav.onClose();
                      }}
                    >
                      <Folder
                        size={ICON_SIZE.sm}
                        strokeWidth={ICON_STROKE}
                        className="project-item-icon"
                      />
                      <div className="project-item-text">
                        <div className="project-item-name">{project.name}</div>
                        <div className="project-item-path" title={project.path}>
                          {project.path}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="btn-icon danger project-delete-btn"
                      title={`Delete ${project.name}`}
                      aria-label={`Delete ${project.name}`}
                      onClick={() => onDeleteProject(project)}
                    >
                      <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {activeProject && (
          <>
            {/* Pinned Project Board button */}
            <div className="sidebar-section">
              <div className="sidebar-nav-list">
                <button
                  type="button"
                  className={`sidebar-nav-item${mainMode === 'board' ? ' active' : ''}`}
                  onClick={() => {
                    onSelectMainMode('board');
                    mobileNav.onClose();
                  }}
                >
                  <LayoutGrid size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  <span>Project Board</span>
                  <span className="tab-count push-right">{openTasks.length}</span>
                </button>
              </div>
            </div>

            {/* Task Rooms section */}
            <div className="sidebar-section">
              <div className="sidebar-section-header">
                <span className="sidebar-label">Task Rooms</span>
                <div className="sidebar-section-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    title="Import GitHub Issue or Pull Request"
                    onClick={onOpenGitHubImport}
                  >
                    <Download size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    GitHub
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={onOpenNewTask}
                  >
                    <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    New Task
                  </button>
                </div>
              </div>

              <div className="sidebar-task-list">
                {openTasks.length === 0 ? (
                  <div className="sidebar-empty">No open tasks.</div>
                ) : (
                  openTasks.map((task) => {
                    const isSelected = mainMode === 'task' && activeTaskId === task.id;
                    const isRunning = activeRunsByTaskId.has(task.id);
                    const pendingCount = pendingApprovalsByTaskId.get(task.id) ?? 0;
                    const wfDot = task.workflow ? workflowDotColor(task.workflow.status) : null;
                    return (
                      <button
                        key={task.id}
                        type="button"
                        className={`sidebar-task-item${isSelected ? ' active' : ''}`}
                        onClick={() => onSelectTaskRoom(task.id)}
                        title={task.title}
                      >
                        {isRunning ? (
                          <Loader2
                            size={ICON_SIZE.sm}
                            strokeWidth={ICON_STROKE}
                            className="spin sidebar-task-spinner"
                          />
                        ) : (
                          <ListTodo
                            size={ICON_SIZE.sm}
                            strokeWidth={ICON_STROKE}
                            className="sidebar-task-icon"
                          />
                        )}
                        <span className="sidebar-task-title">{task.title}</span>
                        {wfDot && task.workflow && (
                          <span
                            className="sidebar-task-wf-dot"
                            title={`Workflow: ${task.workflow.name} (${workflowStatusLabel(
                              task.workflow.status
                            )})`}
                            aria-label={`Workflow ${workflowStatusLabel(task.workflow.status)}`}
                            style={{ background: wfDot }}
                          />
                        )}
                        {pendingCount > 0 && (
                          <span
                            className="tab-count alert sidebar-task-badge"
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
                  <div className="sidebar-completed-group">
                    <button
                      type="button"
                      className="sidebar-completed-toggle"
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
                      <div className="sidebar-completed-list">
                        {completedTasks.map((task) => {
                          const isSelected = mainMode === 'task' && activeTaskId === task.id;
                          return (
                            <button
                              key={task.id}
                              type="button"
                              className={`sidebar-task-item done${isSelected ? ' active' : ''}`}
                              onClick={() => onSelectTaskRoom(task.id)}
                              title={task.title}
                            >
                              <CheckCircle2
                                size={ICON_SIZE.xs}
                                strokeWidth={ICON_STROKE}
                                className="sidebar-task-icon"
                              />
                              <span className="sidebar-task-title">{task.title}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Workspace resources section */}
            <div className="sidebar-section">
              <button
                type="button"
                className="sidebar-section-toggle"
                onClick={() => setWorkspaceOpen((v) => !v)}
                aria-expanded={workspaceOpen}
              >
                <span className="sidebar-label">Workspace</span>
                {workspaceOpen ? (
                  <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                ) : (
                  <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
              </button>
              {workspaceOpen && (
                <div className="sidebar-nav-list">
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'agents' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('agents');
                      mobileNav.onClose();
                    }}
                  >
                    <Bot size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Agents</span>
                    <span className="tab-count push-right">{counts.agents}</span>
                    {counts.runningAgents > 0 && <span className="tab-live-dot" title="Agent running" />}
                  </button>
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'workflows' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('workflows');
                      mobileNav.onClose();
                    }}
                  >
                    <WorkflowIcon size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Workflows</span>
                    <span className="tab-count push-right">{counts.workflows}</span>
                  </button>
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'memory' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('memory');
                      mobileNav.onClose();
                    }}
                  >
                    <Brain size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Memory</span>
                    <span className="tab-count push-right">{counts.memories}</span>
                  </button>
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'settings' ? ' active' : ''}`}
                    onClick={() => {
                      onSelectMainMode('settings');
                      mobileNav.onClose();
                    }}
                  >
                    <Settings size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Settings</span>
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      <StatusFooterBar
        containerRef={statusMenuRef}
        open={statusMenuOpen}
        onToggle={() => setStatusMenuOpen((prev) => !prev)}
        onClose={() => setStatusMenuOpen(false)}
        systemStatus={systemStatus}
        themeMode={uiControls.themeMode}
        onCycleTheme={uiControls.onCycleTheme}
        onToggleUiVersion={uiControls.onToggleUiVersion}
        uiVersion="v1"
      />
    </aside>
  );
}
