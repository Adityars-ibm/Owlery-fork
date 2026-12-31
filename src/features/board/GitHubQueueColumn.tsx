import type { ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CircleDot,
  ExternalLink,
  GitPullRequest,
  Inbox,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import type {
  GitHubPullRequest,
  GitHubQueueSnapshot,
  Task,
  Workflow,
} from '../../api';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { isSafeHttpUrl } from '../../ui/markdownParser';
import { SelectDropdown } from '../../ui/SelectDropdown';
import type { QueueEntry, QueueFilter } from './ProjectBoard';

interface GitHubQueueColumnProps {
  queue: GitHubQueueSnapshot | null;
  queueLoading: boolean;
  totalCount: number;
  queueFilter: QueueFilter;
  filterPills: ReactNode;
  visibleQueueEntries: QueueEntry[];
  workflows: Workflow[];
  expandedQueueKey: string | null;
  selectedWorkflowId: string;
  autoStartWorkflow: boolean;
  startingKey: string | null;
  reopeningTaskId: string | null;
  nowMs: number;
  formatSyncedAgo: (iso: string | null | undefined, nowMs: number) => string;
  formatRelativeTime: (iso: string | null | undefined, nowMs: number) => string;
  onRefreshQueue: () => void;
  onExpandQueueItem: (entry: QueueEntry) => void;
  onCollapseQueueItem: () => void;
  onSelectWorkflowId: (nextId: string) => void;
  onToggleAutoStart: (checked: boolean) => void;
  onCreateFromQueue: (entry: QueueEntry) => void;
  onReopenTask: (doneTask: Task) => void;
  renderQueuePrCiBadge: (pr: GitHubPullRequest) => ReactNode;
  renderReviewDecisionBadge: (decision: string | null | undefined) => ReactNode;
  renderLinkedPrBadge: (entry: QueueEntry) => ReactNode;
  getEntryKindLabel: (entry: QueueEntry) => string;
  getEntryStartLabel: (entry: QueueEntry) => string;
}

export function GitHubQueueColumn({
  queue,
  queueLoading,
  totalCount,
  queueFilter,
  filterPills,
  visibleQueueEntries,
  workflows,
  expandedQueueKey,
  selectedWorkflowId,
  autoStartWorkflow,
  startingKey,
  reopeningTaskId,
  nowMs,
  formatSyncedAgo,
  formatRelativeTime,
  onRefreshQueue,
  onExpandQueueItem,
  onCollapseQueueItem,
  onSelectWorkflowId,
  onToggleAutoStart,
  onCreateFromQueue,
  onReopenTask,
  renderQueuePrCiBadge,
  renderReviewDecisionBadge,
  renderLinkedPrBadge,
  getEntryKindLabel,
  getEntryStartLabel,
}: GitHubQueueColumnProps) {
  return (
    <section className="pb-column pb-col-queue" aria-label="GitHub Queue">
      <div className="pb-column-header">
        <div className="pb-column-title-row">
          <div className="pb-column-title-group">
            <Inbox size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="pb-col-icon" />
            <h2 className="pb-column-title">GitHub Queue</h2>
            <span className="pb-column-count">{totalCount}</span>
          </div>
          <div className="pb-col-sync">
            <span className="pb-sync-time">
              {queueLoading && !queue
                ? 'Syncing…'
                : formatSyncedAgo(queue?.syncedAt, nowMs)}
            </span>
            <button
              type="button"
              className="pb-sync-btn"
              title="Refresh GitHub queue"
              aria-label="Refresh GitHub queue"
              disabled={queueLoading}
              onClick={onRefreshQueue}
            >
              <RefreshCw
                size={ICON_SIZE.sm}
                strokeWidth={ICON_STROKE}
                className={queueLoading ? 'spin' : ''}
              />
            </button>
          </div>
        </div>

        <div className="pb-filter-pills" role="group" aria-label="Filter GitHub queue">
          {filterPills}
        </div>
      </div>

      <div className="pb-column-body">
        {queueLoading && !queue ? (
          <div className="pb-column-empty">
            <Loader2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="spin" />
            <span>Loading GitHub issues &amp; PRs…</span>
          </div>
        ) : queue && !queue.available ? (
          <div className="pb-column-empty">
            <AlertCircle size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            <span>
              {queue.error ||
                'GitHub queue is unavailable. Ensure gh CLI is installed, authenticated, and this folder has a GitHub remote.'}
            </span>
          </div>
        ) : (
          <>
            {queue?.error && (
              <div className="pb-queue-error" role="alert">
                <AlertTriangle
                  size={ICON_SIZE.sm}
                  strokeWidth={ICON_STROKE}
                  className="pb-queue-error-icon"
                />
                <span>{queue.error}</span>
              </div>
            )}

            {visibleQueueEntries.length === 0 ? (
              <div className="pb-column-empty">
                <span>
                  {totalCount === 0
                    ? 'Queue is clear — all open GitHub items are already tracked or none found.'
                    : queueFilter === 'my-prs'
                      ? 'No untracked open PRs authored by you.'
                      : queueFilter === 'reviews'
                        ? 'No untracked PRs awaiting your review.'
                        : 'No untracked open issues.'}
                </span>
              </div>
            ) : (
              visibleQueueEntries.map((entry) => {
                const isExpanded = expandedQueueKey === entry.key;
                const isStarting = startingKey === entry.key;
                const url = entry.kind === 'issue' ? entry.issue.url : entry.pr.url;
                const number =
                  entry.kind === 'issue' ? entry.issue.number : entry.pr.number;
                const title =
                  entry.kind === 'issue' ? entry.issue.title : entry.pr.title;
                const author =
                  entry.kind === 'issue' ? entry.issue.author : entry.pr.author;
                const updatedAt =
                  entry.kind === 'issue' ? entry.issue.updatedAt : entry.pr.updatedAt;

                return (
                  <article key={entry.key} className="pb-card pb-card-queue">
                    <div className="pb-card-top">
                      <div className="pb-card-title-wrap">
                        {entry.kind === 'issue' ? (
                          <CircleDot
                            size={ICON_SIZE.sm}
                            strokeWidth={ICON_STROKE}
                            className="pb-card-kind-icon issue"
                          />
                        ) : (
                          <GitPullRequest
                            size={ICON_SIZE.sm}
                            strokeWidth={ICON_STROKE}
                            className="pb-card-kind-icon pr"
                          />
                        )}
                        <div className="pb-card-title">
                          <span className="pb-card-num">#{number}</span>
                          {title}
                        </div>
                      </div>
                      {url && isSafeHttpUrl(url) && (
                        <a
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="pb-ext-link"
                          title="Open on GitHub"
                          aria-label={`Open #${number} on GitHub`}
                        >
                          <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        </a>
                      )}
                    </div>

                    <div className="pb-card-meta">
                      <span>{author || 'unknown'}</span>
                      {updatedAt && <span>· {formatRelativeTime(updatedAt, nowMs)}</span>}
                      {entry.kind === 'issue' &&
                        entry.issue.labels.slice(0, 3).map((label) => {
                          const isBug = /bug|fix|defect|regression/i.test(label);
                          return (
                            <span
                              key={label}
                              className={`pb-label-pill${isBug ? ' bug' : ''}`}
                            >
                              {label}
                            </span>
                          );
                        })}
                      {entry.kind !== 'issue' && (
                        <>
                          {entry.pr.isDraft && <span className="pb-label-pill">Draft</span>}
                          {entry.pr.headRefName && (
                            <span className="pb-label-pill" title={entry.pr.headRefName}>
                              {entry.pr.headRefName}
                            </span>
                          )}
                        </>
                      )}
                    </div>

                    {entry.kind !== 'issue' && (
                      <div className="pb-badges">
                        <span
                          className={`pb-pill ${
                            entry.kind === 'my-pr' ? 'kind-my-pr' : 'kind-review'
                          }`}
                        >
                          {getEntryKindLabel(entry)}
                        </span>
                        {renderQueuePrCiBadge(entry.pr)}
                        {renderReviewDecisionBadge(entry.pr.reviewDecision)}
                      </div>
                    )}

                    {entry.doneTask ? (
                      <div className="pb-done-reopen-row">
                        <span>Done in Owlery</span>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={reopeningTaskId === entry.doneTask.id}
                          onClick={() => onReopenTask(entry.doneTask!)}
                        >
                          {reopeningTaskId === entry.doneTask.id ? (
                            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          )}
                          Reopen
                        </button>
                      </div>
                    ) : isExpanded ? (
                      <div className="pb-inline-picker">
                        {renderLinkedPrBadge(entry)}
                        <label className="pb-inline-picker-label">
                          <span>Workflow</span>
                          <SelectDropdown
                            ariaLabel="Workflow"
                            value={selectedWorkflowId}
                            disabled={isStarting}
                            options={[
                              { value: '', label: 'None (Ad-hoc)' },
                              ...workflows.map((wf) => ({
                                value: wf.id,
                                label: wf.name,
                                hint: `${wf.steps.length} ${wf.steps.length === 1 ? 'step' : 'steps'}`,
                              })),
                            ]}
                            onChange={onSelectWorkflowId}
                          />
                        </label>

                        <label className="pb-inline-checkbox">
                          <input
                            type="checkbox"
                            checked={Boolean(selectedWorkflowId) && autoStartWorkflow}
                            disabled={!selectedWorkflowId || isStarting}
                            onChange={(e) => onToggleAutoStart(e.target.checked)}
                          />
                          <span>Auto-start workflow</span>
                        </label>

                        <div className="pb-inline-picker-actions">
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={isStarting}
                            onClick={onCollapseQueueItem}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={isStarting}
                            onClick={() => onCreateFromQueue(entry)}
                          >
                            {isStarting ? (
                              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                            ) : selectedWorkflowId && autoStartWorkflow ? (
                              <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            ) : (
                              <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            )}
                            {isStarting ? 'Creating…' : 'Create & Open'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="pb-queue-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onExpandQueueItem(entry)}
                        >
                          {getEntryStartLabel(entry)}
                        </button>
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </>
        )}
      </div>
    </section>
  );
}
