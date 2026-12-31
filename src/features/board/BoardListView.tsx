import type { ReactNode } from 'react';
import type { PrStatusSnapshot, Task } from '../../api';

export interface BoardListEntry {
  task: Task;
  lane: 'needs' | 'progress' | 'done';
}

interface BoardListViewProps {
  entries: BoardListEntry[];
  prStatusByTaskId: Record<string, PrStatusSnapshot | null>;
  onOpenTask: (taskId: string) => void;
  renderPrBadge: (task: Task, prStatus: PrStatusSnapshot | null) => ReactNode;
  renderCost: (task: Task) => ReactNode;
}

export function BoardListView({
  entries,
  prStatusByTaskId,
  onOpenTask,
  renderPrBadge,
  renderCost,
}: BoardListViewProps) {
  return (
    <div className="pb-board-scroll v2-board-list-wrap">
      <div className="v2-board-list">
        {entries.length === 0 ? (
          <div className="pb-column-empty">No tasks in this project yet.</div>
        ) : (
          entries.map(({ task, lane }) => {
            const prStatus = prStatusByTaskId[task.id] ?? null;
            return (
              <button
                key={task.id}
                type="button"
                className="v2-board-list-row"
                onClick={() => onOpenTask(task.id)}
              >
                <span className={`v2-list-dot is-${lane}`} aria-hidden="true" />
                <span className="v2-list-title">{task.title}</span>
                <span className="v2-list-meta">
                  {task.workflow && (
                    <span className="v2-list-wf">{task.workflow.name}</span>
                  )}
                  {renderPrBadge(task, prStatus)}
                  {renderCost(task)}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
