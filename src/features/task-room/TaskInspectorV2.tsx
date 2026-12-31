import type { ReactNode } from 'react';

export type InspectorTabKey = 'workflows' | 'changes' | 'artifacts' | 'inbox' | 'runs';

export interface TaskInspectorV2Props {
  activeTab: InspectorTabKey;
  onSelectTab: (tab: InspectorTabKey) => void;
  hasActiveWorkflow: boolean;
  changesCount: number;
  artifactsCount: number;
  pendingApprovalsCount: number;
  runsCount: number;
  children: ReactNode;
}

export function TaskInspectorV2({
  activeTab,
  onSelectTab,
  hasActiveWorkflow,
  changesCount,
  artifactsCount,
  pendingApprovalsCount,
  runsCount,
  children,
}: TaskInspectorV2Props) {
  return (
    <aside className="v2-room-inspector" aria-label="Task inspector">
      <div className="v2-inspector-tabs" role="tablist" aria-label="Inspector sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'workflows'}
          className={`v2-inspector-tab${activeTab === 'workflows' ? ' active' : ''}`}
          onClick={() => onSelectTab('workflows')}
        >
          <span>Workflow</span>
          {hasActiveWorkflow && <span className="tab-live-dot" title="Active workflow" />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'changes'}
          className={`v2-inspector-tab${activeTab === 'changes' ? ' active' : ''}`}
          onClick={() => onSelectTab('changes')}
        >
          <span>Changes</span>
          <span className="v2-count">{changesCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'artifacts'}
          className={`v2-inspector-tab${activeTab === 'artifacts' ? ' active' : ''}`}
          onClick={() => onSelectTab('artifacts')}
        >
          <span>Files</span>
          <span className="v2-count">{artifactsCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'inbox'}
          className={`v2-inspector-tab${activeTab === 'inbox' ? ' active' : ''}`}
          onClick={() => onSelectTab('inbox')}
        >
          <span>Needs</span>
          {pendingApprovalsCount > 0 ? (
            <span className="v2-badge-amber">{pendingApprovalsCount}</span>
          ) : (
            <span className="v2-count">0</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'runs'}
          className={`v2-inspector-tab${activeTab === 'runs' ? ' active' : ''}`}
          onClick={() => onSelectTab('runs')}
        >
          <span>Runs</span>
          <span className="v2-count">{runsCount}</span>
        </button>
      </div>
      <div className="v2-inspector-body">{children}</div>
    </aside>
  );
}
