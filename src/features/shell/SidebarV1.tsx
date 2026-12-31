import {
  Bell,
  BellOff,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Folder,
  Layers,
  LayoutGrid,
  ListTodo,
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
import { ICON_SIZE, ICON_STROKE, OwlMark } from '../../ui/icons';
import { workflowDotColor, workflowStatusLabel } from '../../utils/appHelpers';
import type { SidebarV2Props } from './SidebarV2';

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

  const {
    sseConnected,
    onReconnectSse,
    health,
    onRefreshHealth,
    notificationsEnabled,
    onToggleNotifications,
    userProfile,
    onOpenProfile,
  } = systemStatus;

  const {
    showNotificationCenter,
    onToggleNotificationCenter,
    onOpenQuickSwitcher,
    themeMode,
    onCycleTheme,
    onToggleUiVersion,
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
              <div className="sidebar-section-header">
                <span className="sidebar-label">Workspace</span>
              </div>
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
            </div>
          </>
        )}
      </div>

      <div className="sidebar-footer">
        <button
          type="button"
          className="status-row status-row-btn"
          onClick={onOpenProfile}
          title={
            userProfile?.configured && userProfile.handle
              ? `Signed in as @${userProfile.handle}`
              : 'Set up your profile and relay connection'
          }
        >
          <span className="status-row-label">
            <User size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            Profile
          </span>
          <span className="status-row-trailing">
            <span
              className={`status-indicator status-row-profile-indicator ${
                userProfile?.configured && userProfile.handle ? 'ok' : 'muted'
              }`}
            >
              <span className="dot" />
              <span className="status-row-profile-handle">
                {userProfile?.configured && userProfile.handle
                  ? `@${userProfile.handle}`
                  : 'Set up'}
              </span>
            </span>
            <ChevronRight
              size={ICON_SIZE.xs}
              strokeWidth={ICON_STROKE}
              className="status-row-chevron"
              aria-hidden="true"
            />
          </span>
        </button>

        <button
          type="button"
          className="status-row status-row-btn"
          onClick={onReconnectSse}
          title="Click to reconnect SSE stream and refresh active data"
        >
          <span className="status-row-label">
            <Radio size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            SSE Stream
          </span>
          <span className="status-row-trailing">
            <span className={`status-indicator ${sseConnected ? 'ok' : 'bad'}`}>
              <span className={`dot${sseConnected ? ' pulse' : ''}`} />
              {sseConnected ? 'Live' : 'Disconnected'}
            </span>
            <ChevronRight
              size={ICON_SIZE.xs}
              strokeWidth={ICON_STROKE}
              className="status-row-chevron"
              aria-hidden="true"
            />
          </span>
        </button>

        <button
          type="button"
          className="status-row status-row-btn"
          onClick={onRefreshHealth}
          title="Click to re-check Bob CLI availability"
        >
          <span className="status-row-label">
            <Terminal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            Bob CLI
          </span>
          <span className="status-row-trailing">
            <span
              className={`status-indicator ${
                health === null ? 'warn' : health.bobAvailable ? 'ok' : 'bad'
              }`}
            >
              <span className="dot" />
              {health === null ? 'Checking...' : health.bobAvailable ? 'Available' : 'Missing'}
            </span>
            <ChevronRight
              size={ICON_SIZE.xs}
              strokeWidth={ICON_STROKE}
              className="status-row-chevron"
              aria-hidden="true"
            />
          </span>
        </button>

        <button
          type="button"
          className="status-row status-row-btn"
          onClick={onToggleNotifications}
          title={
            typeof Notification === 'undefined'
              ? 'Browser notifications unsupported'
              : notificationsEnabled
                ? 'Disable background OS notifications'
                : 'Enable background OS notifications for Needs You & finished runs'
          }
        >
          <span className="status-row-label">
            {notificationsEnabled ? (
              <Bell size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            ) : (
              <BellOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            )}
            Alerts
          </span>
          <span className="status-row-trailing">
            <span
              className={`status-indicator ${
                typeof Notification === 'undefined'
                  ? 'warn'
                  : notificationsEnabled
                    ? 'ok'
                    : 'muted'
              }`}
            >
              <span className="dot" />
              {typeof Notification === 'undefined'
                ? 'N/A'
                : notificationsEnabled
                  ? 'On'
                  : 'Off'}
            </span>
            <ChevronRight
              size={ICON_SIZE.xs}
              strokeWidth={ICON_STROKE}
              className="status-row-chevron"
              aria-hidden="true"
            />
          </span>
        </button>

        <button
          type="button"
          className="status-row status-row-btn"
          onClick={onCycleTheme}
          title={`Theme: ${themeMode} (click to cycle System / Dark / Light)`}
          aria-label={`Theme: ${themeMode}. Click to switch theme`}
        >
          <span className="status-row-label">
            {themeMode === 'dark' ? (
              <Moon size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            ) : themeMode === 'light' ? (
              <Sun size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            ) : (
              <Monitor size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            )}
            Theme
          </span>
          <span className="status-row-trailing">
            <span className="status-indicator muted theme-indicator">
              {themeMode === 'system' ? 'System' : themeMode === 'dark' ? 'Dark' : 'Light'}
            </span>
            <ChevronRight
              size={ICON_SIZE.xs}
              strokeWidth={ICON_STROKE}
              className="status-row-chevron"
              aria-hidden="true"
            />
          </span>
        </button>

        <button
          type="button"
          className="status-row status-row-btn"
          onClick={onToggleUiVersion}
          title="Switch to the decluttered v2 interface"
          aria-label="Interface: v1 Classic. Click to switch to v2"
        >
          <span className="status-row-label">
            <Layers size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            Interface
          </span>
          <span className="status-row-trailing">
            <span className="status-indicator muted">v1 · Try v2</span>
            <ChevronRight
              size={ICON_SIZE.xs}
              strokeWidth={ICON_STROKE}
              className="status-row-chevron"
              aria-hidden="true"
            />
          </span>
        </button>
      </div>
    </aside>
  );
}
