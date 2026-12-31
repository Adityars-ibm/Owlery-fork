import type { RefObject } from 'react';
import { Bell, Check, ChevronDown, Plus, Search, Trash2, X } from 'lucide-react';
import { ICON_SIZE, ICON_STROKE, OwlMark } from '../../ui/icons';
import type { MobileNavProps, ProjectNavProps } from './SidebarV2';

export interface ProjectSwitcherPopoverProps {
  containerRef: RefObject<HTMLDivElement | null>;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  mobileNav: MobileNavProps;
  projectNav: ProjectNavProps;
  unreadNotifications: number;
  showNotificationCenter: boolean;
  onToggleNotificationCenter: () => void;
  onOpenQuickSwitcher: () => void;
}

export function ProjectSwitcherPopover({
  containerRef,
  open,
  onToggle,
  onClose,
  mobileNav,
  projectNav,
  unreadNotifications,
  showNotificationCenter,
  onToggleNotificationCenter,
  onOpenQuickSwitcher,
}: ProjectSwitcherPopoverProps) {
  const {
    projects,
    loading: loadingProjects,
    activeProject,
    activeProjectId,
    onSelect: onSelectProject,
    onAdd: onAddProject,
    onDelete: onDeleteProject,
  } = projectNav;

  return (
    <div className="v2-sidebar-top" ref={containerRef}>
      <button
        type="button"
        className={`v2-project-trigger${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={onToggle}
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
          className={`v2-icon-btn v2-bell-btn${unreadNotifications > 0 ? ' has-unread' : ''}`}
          onClick={onToggleNotificationCenter}
          title="Notifications"
          aria-label={
            unreadNotifications > 0
              ? `Notifications (${unreadNotifications} unread)`
              : 'Notifications'
          }
          aria-expanded={showNotificationCenter}
        >
          <Bell size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          {unreadNotifications > 0 && (
            <span className="v2-bell-dot" aria-hidden="true" />
          )}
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

      {open && (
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
                        onClose();
                        mobileNav.onClose();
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
                        onClose();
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
                onClose();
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
  );
}
