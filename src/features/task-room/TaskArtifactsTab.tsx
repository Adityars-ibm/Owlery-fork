import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  Layers,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  deleteTaskArtifact,
  getTaskArtifact,
  getTaskArtifactViewUrl,
  type TaskArtifact,
  type TaskArtifactSummary,
} from '../../api';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { AgentIcon, ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { Markdown } from '../../ui/Markdown';
import './task-artifacts-tab.css';

export type ArtifactPreviewKind = 'html' | 'svg' | 'image' | 'pdf' | 'markdown' | 'text' | 'other';

export interface ArtifactMediaMeta {
  mime: string;
  badge: string;
  kind: ArtifactPreviewKind;
}

export function classifyArtifactMediaType(mediaType: string): ArtifactMediaMeta {
  const mime = (mediaType || '').split(';')[0].trim().toLowerCase();

  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    return { mime, badge: 'HTML', kind: 'html' };
  }
  if (mime === 'image/svg+xml') {
    return { mime, badge: 'SVG', kind: 'svg' };
  }
  if (mime === 'image/png') {
    return { mime, badge: 'PNG', kind: 'image' };
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return { mime, badge: 'JPEG', kind: 'image' };
  }
  if (mime === 'image/webp') {
    return { mime, badge: 'WEBP', kind: 'image' };
  }
  if (mime === 'image/gif') {
    return { mime, badge: 'GIF', kind: 'image' };
  }
  if (mime === 'application/pdf') {
    return { mime, badge: 'PDF', kind: 'pdf' };
  }
  if (mime === 'text/markdown' || mime === 'text/x-markdown') {
    return { mime, badge: 'MD', kind: 'markdown' };
  }
  if (mime === 'application/json' || mime.endsWith('+json')) {
    return { mime, badge: 'JSON', kind: 'text' };
  }
  if (mime === 'text/plain') {
    return { mime, badge: 'TXT', kind: 'text' };
  }
  if (mime.startsWith('text/')) {
    const sub = mime.slice('text/'.length).replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
    return { mime, badge: sub || 'TXT', kind: 'text' };
  }
  if (mime.startsWith('image/')) {
    const sub = mime.slice('image/'.length).replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
    return { mime, badge: sub || 'IMG', kind: 'image' };
  }

  const slashIdx = mime.indexOf('/');
  const sub =
    slashIdx >= 0
      ? mime.slice(slashIdx + 1).replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase()
      : '';
  return { mime, badge: sub || 'FILE', kind: 'other' };
}

export function formatArtifactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAbsoluteTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 7 * 86400) return `${Math.floor(diffSec / 86400)}d ago`;
  return formatAbsoluteTime(iso);
}

interface TaskArtifactsTabProps {
  taskId: string;
  projectPath?: string;
  artifacts: TaskArtifactSummary[];
  onRefresh: () => void;
  onDeleted: (artifactId: string) => void;
  onError: (err: unknown) => void;
}

export function TaskArtifactsTab({
  taskId,
  projectPath,
  artifacts,
  onRefresh,
  onDeleted,
  onError,
}: TaskArtifactsTabProps) {
  const [selectedId, setSelectedId] = useState<string | null>(() => artifacts[0]?.id ?? null);
  const [previewOpen, setPreviewOpen] = useState(true);
  const [fullArtifact, setFullArtifact] = useState<TaskArtifact | null>(null);
  const [loadingContent, setLoadingContent] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TaskArtifactSummary | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const fetchSeqRef = useRef(0);

  // Keep selectedId synchronized when artifacts list changes (or switches task).
  useEffect(() => {
    if (artifacts.length === 0) {
      setSelectedId(null);
      return;
    }
    setSelectedId((prev) => {
      if (prev && artifacts.some((a) => a.id === prev)) {
        return prev;
      }
      return artifacts[0].id;
    });
  }, [artifacts]);

  const selectedArtifact = useMemo(
    () => artifacts.find((a) => a.id === selectedId) ?? null,
    [artifacts, selectedId]
  );

  const selectedMedia = useMemo(
    () => (selectedArtifact ? classifyArtifactMediaType(selectedArtifact.media_type) : null),
    [selectedArtifact]
  );

  const loadFullArtifact = useCallback(
    async (targetTaskId: string, artifactId: string) => {
      const reqSeq = ++fetchSeqRef.current;
      setLoadingContent(true);
      setContentError(null);
      try {
        const fetched = await getTaskArtifact(targetTaskId, artifactId);
        if (fetchSeqRef.current !== reqSeq) return;
        setFullArtifact(fetched);
      } catch (err) {
        if (fetchSeqRef.current !== reqSeq) return;
        const msg = err instanceof Error ? err.message : String(err);
        setContentError(msg);
      } finally {
        if (fetchSeqRef.current === reqSeq) {
          setLoadingContent(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    if (!previewOpen || !selectedArtifact || !selectedMedia) {
      fetchSeqRef.current += 1;
      setFullArtifact(null);
      setLoadingContent(false);
      setContentError(null);
      return;
    }

    if (selectedMedia.kind !== 'markdown' && selectedMedia.kind !== 'text') {
      fetchSeqRef.current += 1;
      setFullArtifact(null);
      setLoadingContent(false);
      setContentError(null);
      return;
    }

    void loadFullArtifact(taskId, selectedArtifact.id);
  }, [
    taskId,
    previewOpen,
    selectedArtifact?.id,
    selectedArtifact?.updated_at,
    selectedMedia?.kind,
    loadFullArtifact,
  ]);

  const handleSelectArtifact = (artifactId: string) => {
    setSelectedId(artifactId);
    setPreviewOpen(true);
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setDeletingId(target.id);
    try {
      await deleteTaskArtifact(taskId, target.id);
      setPendingDelete(null);
      if (selectedId === target.id) {
        const remaining = artifacts.filter((a) => a.id !== target.id);
        setSelectedId(remaining[0]?.id ?? null);
      }
      onDeleted(target.id);
    } catch (err) {
      onError(err);
    } finally {
      setDeletingId(null);
    }
  };

  if (artifacts.length === 0) {
    return (
      <div className="view-scroll">
        <div className="view-toolbar">
          <div className="view-subheading">
            Visual reports, diagrams, previews, and files published by agents for this task.
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={onRefresh}
            title="Refresh artifacts"
          >
            <RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            Refresh
          </button>
        </div>

        <div className="empty-state empty-state-compact">
          <div className="empty-state-icon">
            <Layers size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
          </div>
          <h3>No artifacts yet</h3>
          <p>
            Bob agents can publish HTML, SVG, Markdown, PDF, or image artifacts for this task. When
            created, they appear here for inline preview or opening in a browser tab.
          </p>
        </div>
      </div>
    );
  }

  const selectedViewUrl = selectedArtifact
    ? getTaskArtifactViewUrl(taskId, selectedArtifact.id)
    : '';
  const selectedDownloadUrl = selectedArtifact
    ? getTaskArtifactViewUrl(taskId, selectedArtifact.id, { download: true })
    : '';

  const showPreviewPane = Boolean(previewOpen && selectedArtifact && selectedMedia);

  return (
    <div className="ta-root">
      <div className="ta-toolbar">
        <div className="view-subheading">
          {artifacts.length} {artifacts.length === 1 ? 'artifact' : 'artifacts'} published for this
          task. Preview inline or open in a new browser tab.
        </div>
        <div className="ta-toolbar-actions">
          {!showPreviewPane && selectedArtifact && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setPreviewOpen(true)}
            >
              <Eye size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              Show Preview
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={onRefresh}
            title="Refresh artifacts"
          >
            <RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            Refresh
          </button>
        </div>
      </div>

      <div className={`ta-split${showPreviewPane ? '' : ' is-list-only'}`}>
        <div className="ta-list-pane" role="list" aria-label="Task artifacts">
          {artifacts.map((artifact) => {
            const media = classifyArtifactMediaType(artifact.media_type);
            const isSelected = artifact.id === selectedId;
            const viewUrl = getTaskArtifactViewUrl(taskId, artifact.id);
            const downloadUrl = getTaskArtifactViewUrl(taskId, artifact.id, { download: true });

            return (
              <article
                key={artifact.id}
                role="listitem"
                tabIndex={0}
                className={`ta-card${isSelected ? ' is-selected' : ''}`}
                aria-current={isSelected ? 'true' : undefined}
                onClick={() => handleSelectArtifact(artifact.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleSelectArtifact(artifact.id);
                  }
                }}
              >
                <div className="ta-card-header">
                  <h3 className="ta-card-title" title={artifact.title}>
                    {artifact.title}
                  </h3>
                  <span className={`ta-type-badge kind-${media.kind}`} title={artifact.media_type}>
                    {media.badge}
                  </span>
                </div>

                {artifact.description && (
                  <p className="ta-card-desc" title={artifact.description}>
                    {artifact.description}
                  </p>
                )}

                <div className="ta-card-meta">
                  {artifact.agent_name && (
                    <>
                      <span className="ta-meta-agent">
                        <AgentIcon name={artifact.agent_name} size={ICON_SIZE.xs} />@
                        {artifact.agent_name}
                      </span>
                      <span className="ta-meta-sep" aria-hidden="true">
                        ·
                      </span>
                    </>
                  )}
                  <span>{formatArtifactSize(artifact.size_bytes)}</span>
                  <span className="ta-meta-sep" aria-hidden="true">
                    ·
                  </span>
                  <time
                    dateTime={artifact.updated_at || artifact.created_at}
                    title={formatAbsoluteTime(artifact.updated_at || artifact.created_at)}
                  >
                    {formatRelativeTime(artifact.updated_at || artifact.created_at)}
                  </time>
                </div>

                <div
                  className="ta-card-actions"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <div className="ta-card-actions-left">
                    <button
                      type="button"
                      className={`btn btn-xs${isSelected && previewOpen ? ' btn-primary' : ' btn-ghost'}`}
                      onClick={() => {
                        if (isSelected && previewOpen) {
                          setPreviewOpen(false);
                        } else {
                          handleSelectArtifact(artifact.id);
                        }
                      }}
                      title={isSelected && previewOpen ? 'Hide internal preview' : 'Preview inline'}
                    >
                      <Eye size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Preview
                    </button>
                    <a
                      href={viewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-xs btn-ghost"
                      title="Open in new browser tab"
                    >
                      <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Open
                    </a>
                  </div>
                  <div className="ta-card-actions-right">
                    <a
                      href={downloadUrl}
                      download
                      className="btn-icon"
                      title={`Download ${artifact.title}`}
                      aria-label={`Download ${artifact.title}`}
                    >
                      <Download size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    </a>
                    <button
                      type="button"
                      className="btn-icon danger"
                      title={`Delete ${artifact.title}`}
                      aria-label={`Delete ${artifact.title}`}
                      disabled={deletingId === artifact.id}
                      onClick={() => setPendingDelete(artifact)}
                    >
                      {deletingId === artifact.id ? (
                        <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                      ) : (
                        <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      )}
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>

        {showPreviewPane && selectedArtifact && selectedMedia && (
          <section className="ta-preview-pane" aria-label={`Preview of ${selectedArtifact.title}`}>
            <header className="ta-preview-header">
              <div className="ta-preview-heading">
                <div className="ta-preview-title-row">
                  <h2 className="ta-preview-title">{selectedArtifact.title}</h2>
                  <span
                    className={`ta-type-badge kind-${selectedMedia.kind}`}
                    title={selectedArtifact.media_type}
                  >
                    {selectedMedia.badge}
                  </span>
                </div>
                {selectedArtifact.description && (
                  <p className="ta-preview-desc">{selectedArtifact.description}</p>
                )}
                <div className="ta-card-meta">
                  {selectedArtifact.agent_name && (
                    <>
                      <span className="ta-meta-agent">
                        <AgentIcon name={selectedArtifact.agent_name} size={ICON_SIZE.xs} />@
                        {selectedArtifact.agent_name}
                      </span>
                      <span className="ta-meta-sep" aria-hidden="true">
                        ·
                      </span>
                    </>
                  )}
                  <span>{formatArtifactSize(selectedArtifact.size_bytes)}</span>
                  <span className="ta-meta-sep" aria-hidden="true">
                    ·
                  </span>
                  <time
                    dateTime={selectedArtifact.updated_at || selectedArtifact.created_at}
                    title={formatAbsoluteTime(
                      selectedArtifact.updated_at || selectedArtifact.created_at
                    )}
                  >
                    {formatAbsoluteTime(
                      selectedArtifact.updated_at || selectedArtifact.created_at
                    )}
                  </time>
                </div>
              </div>

              <div className="ta-preview-actions">
                <a
                  href={selectedViewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-sm btn-primary"
                >
                  <ExternalLink size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Open in Browser
                </a>
                <a href={selectedDownloadUrl} download className="btn btn-sm">
                  <Download size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Download
                </a>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={deletingId === selectedArtifact.id}
                  onClick={() => setPendingDelete(selectedArtifact)}
                  title="Delete artifact"
                >
                  {deletingId === selectedArtifact.id ? (
                    <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  )}
                  Delete
                </button>
                <button
                  type="button"
                  className="btn-icon"
                  aria-label="Close preview"
                  title="Close preview"
                  onClick={() => setPreviewOpen(false)}
                >
                  <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
                </button>
              </div>
            </header>

            <div className="ta-preview-body">
              {(selectedMedia.kind === 'html' || selectedMedia.kind === 'svg') && (
                <iframe
                  key={`${selectedArtifact.id}:${selectedArtifact.updated_at}`}
                  className="ta-preview-iframe"
                  sandbox=""
                  src={selectedViewUrl}
                  title={selectedArtifact.title}
                />
              )}

              {selectedMedia.kind === 'image' && (
                <div className="ta-preview-image-wrap">
                  <img
                    key={`${selectedArtifact.id}:${selectedArtifact.updated_at}`}
                    className="ta-preview-image"
                    src={selectedViewUrl}
                    alt={selectedArtifact.title}
                  />
                </div>
              )}

              {selectedMedia.kind === 'pdf' && (
                <iframe
                  key={`${selectedArtifact.id}:${selectedArtifact.updated_at}`}
                  className="ta-preview-iframe"
                  src={selectedViewUrl}
                  title={selectedArtifact.title}
                />
              )}

              {(selectedMedia.kind === 'markdown' || selectedMedia.kind === 'text') && (
                <>
                  {loadingContent ? (
                    <div className="ta-preview-state" role="status" aria-live="polite">
                      <Loader2 size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} className="spin" />
                      <span>Loading artifact content…</span>
                    </div>
                  ) : contentError ? (
                    <div className="ta-preview-state" role="alert">
                      <AlertCircle size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
                      <h3 className="ta-preview-state-title">Unable to load artifact preview</h3>
                      <p className="ta-preview-state-desc">{contentError}</p>
                      <div className="ta-preview-state-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void loadFullArtifact(taskId, selectedArtifact.id)}
                        >
                          <RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                          Retry
                        </button>
                        <a
                          href={selectedViewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-sm btn-primary"
                        >
                          <ExternalLink size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                          Open in Browser
                        </a>
                      </div>
                    </div>
                  ) : fullArtifact ? (
                    selectedMedia.kind === 'markdown' ? (
                      <div className="ta-preview-markdown">
                        <Markdown content={fullArtifact.content} projectPath={projectPath} />
                      </div>
                    ) : (
                      <pre className="ta-preview-pre">{fullArtifact.content}</pre>
                    )
                  ) : null}
                </>
              )}

              {selectedMedia.kind === 'other' && (
                <div className="ta-preview-state">
                  <FileCode2 size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
                  <h3 className="ta-preview-state-title">Inline preview unavailable</h3>
                  <p className="ta-preview-state-desc">
                    Media type <code>{selectedArtifact.media_type}</code> cannot be rendered inline.
                    Open it in a new browser tab or download it directly.
                  </p>
                  <div className="ta-preview-state-actions">
                    <a
                      href={selectedViewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-sm btn-primary"
                    >
                      <ExternalLink size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      Open in Browser
                    </a>
                    <a href={selectedDownloadUrl} download className="btn btn-sm">
                      <Download size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      Download
                    </a>
                  </div>
                </div>
              )}
            </div>
          </section>
        )}
      </div>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete artifact?"
        description={
          pendingDelete
            ? `Delete artifact "${pendingDelete.title}"? This action cannot be undone.`
            : ''
        }
        confirmLabel="Delete"
        variant="danger"
        busy={pendingDelete !== null && deletingId === pendingDelete.id}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!deletingId) setPendingDelete(null);
        }}
      />
    </div>
  );
}
