import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  GitCompare,
  Loader2,
  MessageSquarePlus,
  Pencil,
  Plus,
  RefreshCw,
  Rows3,
  Send,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import {
  fetchTaskDiff,
  type Agent,
  type TaskDiffFile,
  type TaskDiffLine,
  type TaskDiffResponse,
} from '../../api';
import { selectPrimaryTaskAgent } from '../../../shared/routing';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import {
  buildSplitRows,
  formatDiffFileStatus,
  formatInlineDiffFeedback,
  getDiffLineTarget,
  makeDiffLineKey,
  type DiffCommentSide,
  type DiffLineComment,
} from './diffUtils';
import './task-changes-tab.css';

// Persist draft review comments and summary notes across tab switches keyed by taskId.
const draftCommentsByTaskId = new Map<string, DiffLineComment[]>();
const draftSummaryByTaskId = new Map<string, string>();
let commentIdCounter = 0;

function nextCommentId(): string {
  commentIdCounter += 1;
  return `diff-c-${Date.now()}-${commentIdCounter}`;
}

function splitPathParts(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf('/');
  if (idx < 0) return { name: filePath, dir: '' };
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx) };
}

interface ActiveEditorState {
  filePath: string;
  side: DiffCommentSide;
  lineNumber: number;
  lineType: TaskDiffLine['type'];
  snippet: string;
  editingCommentId: string | null;
  draftBody: string;
}

export interface TaskChangesTabProps {
  taskId: string;
  isTaskDone?: boolean;
  agents: Agent[];
  isRunning: boolean;
  refreshToken?: number;
  onSendFeedback: (
    content: string,
    options: { interrupt: boolean }
  ) => Promise<boolean>;
  onFileCountChange?: (taskId: string, count: number) => void;
  onError?: (err: unknown) => void;
}

export function TaskChangesTab({
  taskId,
  isTaskDone = false,
  agents,
  isRunning,
  refreshToken = 0,
  onSendFeedback,
  onFileCountChange,
  onError,
}: TaskChangesTabProps) {
  const [mode, setMode] = useState<'branch' | 'working'>('branch');
  const [viewMode, setViewMode] = useState<'unified' | 'split'>('unified');
  const [diff, setDiff] = useState<TaskDiffResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [commitsOpen, setCommitsOpen] = useState(false);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set());

  // Inline comment drafts keyed by taskId
  const [comments, setComments] = useState<DiffLineComment[]>(
    () => draftCommentsByTaskId.get(taskId) ?? []
  );
  const [summary, setSummary] = useState<string>(
    () => draftSummaryByTaskId.get(taskId) ?? ''
  );
  const [activeEditor, setActiveEditor] = useState<ActiveEditorState | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const fileCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeAgents = useMemo(
    () => agents.filter((a) => a.status !== 'paused'),
    [agents]
  );

  const primaryAgent = useMemo(
    () => selectPrimaryTaskAgent(agents),
    [agents]
  );

  const [selectedAgentId, setSelectedAgentId] = useState<string>(
    () => primaryAgent?.id ?? activeAgents[0]?.id ?? ''
  );

  // Keep selectedAgentId valid when project agents list changes
  useEffect(() => {
    setSelectedAgentId((prev) => {
      if (prev && activeAgents.some((a) => a.id === prev)) return prev;
      return primaryAgent?.id ?? activeAgents[0]?.id ?? '';
    });
  }, [activeAgents, primaryAgent]);

  // Synchronize drafts when taskId changes
  useEffect(() => {
    setComments(draftCommentsByTaskId.get(taskId) ?? []);
    setSummary(draftSummaryByTaskId.get(taskId) ?? '');
    setActiveEditor(null);
    setSendError(null);
    setCollapsedFiles(new Set());
    setSelectedFilePath(null);
    setCommitsOpen(false);
  }, [taskId]);

  const updateComments = useCallback(
    (updater: (prev: DiffLineComment[]) => DiffLineComment[]) => {
      setComments((prev) => {
        const next = updater(prev);
        if (next.length === 0) {
          draftCommentsByTaskId.delete(taskId);
        } else {
          draftCommentsByTaskId.set(taskId, next);
        }
        return next;
      });
    },
    [taskId]
  );

  const updateSummary = useCallback(
    (value: string) => {
      setSummary(value);
      if (!value) {
        draftSummaryByTaskId.delete(taskId);
      } else {
        draftSummaryByTaskId.set(taskId, value);
      }
    },
    [taskId]
  );

  const loadDiff = useCallback(
    async (targetTaskId: string, targetMode: 'branch' | 'working') => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetchTaskDiff(targetTaskId, targetMode);
        if (reqSeqRef.current !== seq) return;
        setDiff(res);
        setSelectedFilePath((prev) => {
          if (prev && res.files.some((f) => f.path === prev)) return prev;
          return res.files[0]?.path ?? null;
        });
        onFileCountChange?.(targetTaskId, res.available ? res.files.length : 0);
      } catch (err) {
        if (reqSeqRef.current !== seq) return;
        const msg = err instanceof Error ? err.message : String(err);
        setLoadError(msg);
      } finally {
        if (reqSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [onFileCountChange]
  );

  useEffect(() => {
    void loadDiff(taskId, mode);
  }, [taskId, mode, refreshToken, loadDiff]);

  useEffect(() => {
    if (activeEditor) {
      requestAnimationFrame(() => {
        editorTextareaRef.current?.focus();
      });
    }
  }, [activeEditor?.filePath, activeEditor?.side, activeEditor?.lineNumber, activeEditor?.editingCommentId]);

  const commentsByLineKey = useMemo(() => {
    const map = new Map<string, DiffLineComment[]>();
    for (const c of comments) {
      const key = makeDiffLineKey(c.filePath, c.side, c.lineNumber);
      const list = map.get(key);
      if (list) {
        list.push(c);
      } else {
        map.set(key, [c]);
      }
    }
    return map;
  }, [comments]);

  const commentCountByFile = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of comments) {
      map.set(c.filePath, (map.get(c.filePath) ?? 0) + 1);
    }
    return map;
  }, [comments]);

  const handleSelectFile = (filePath: string) => {
    setSelectedFilePath(filePath);
    setCollapsedFiles((prev) => {
      if (!prev.has(filePath)) return prev;
      const next = new Set(prev);
      next.delete(filePath);
      return next;
    });
    requestAnimationFrame(() => {
      const el = fileCardRefs.current.get(filePath);
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const toggleCollapseFile = (filePath: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) {
        next.delete(filePath);
      } else {
        next.add(filePath);
      }
      return next;
    });
  };

  const openNewCommentEditor = (filePath: string, line: TaskDiffLine) => {
    const { side, lineNumber } = getDiffLineTarget(line);
    if (lineNumber <= 0) return;
    setActiveEditor({
      filePath,
      side,
      lineNumber,
      lineType: line.type,
      snippet: line.content,
      editingCommentId: null,
      draftBody: '',
    });
  };

  const openEditCommentEditor = (comment: DiffLineComment) => {
    setActiveEditor({
      filePath: comment.filePath,
      side: comment.side,
      lineNumber: comment.lineNumber,
      lineType: comment.lineType,
      snippet: comment.snippet,
      editingCommentId: comment.id,
      draftBody: comment.body,
    });
  };

  const handleSaveEditor = () => {
    if (!activeEditor) return;
    const body = activeEditor.draftBody.trim();
    if (!body) {
      setActiveEditor(null);
      return;
    }

    if (activeEditor.editingCommentId) {
      const editId = activeEditor.editingCommentId;
      updateComments((prev) =>
        prev.map((c) => (c.id === editId ? { ...c, body } : c))
      );
    } else {
      const newComment: DiffLineComment = {
        id: nextCommentId(),
        filePath: activeEditor.filePath,
        side: activeEditor.side,
        lineNumber: activeEditor.lineNumber,
        lineType: activeEditor.lineType,
        snippet: activeEditor.snippet,
        body,
        createdAt: Date.now(),
      };
      updateComments((prev) => [...prev, newComment]);
    }
    setActiveEditor(null);
    setSendError(null);
  };

  const handleDeleteComment = (commentId: string) => {
    updateComments((prev) => prev.filter((c) => c.id !== commentId));
    if (activeEditor?.editingCommentId === commentId) {
      setActiveEditor(null);
    }
  };

  const handleSend = async (interrupt: boolean) => {
    if (comments.length === 0 || sending || isTaskDone) return;
    const markdown = formatInlineDiffFeedback({
      comments,
      summary,
      baseBranch: diff?.baseBranch ?? null,
      mode: diff?.mode ?? mode,
    });

    const targetAgent = activeAgents.find((a) => a.id === selectedAgentId) ?? primaryAgent;
    const isPrimary =
      targetAgent && primaryAgent && targetAgent.id === primaryAgent.id;
    const payload =
      targetAgent && !isPrimary
        ? `@${targetAgent.name} ${markdown}`
        : markdown;

    setSending(true);
    setSendError(null);
    try {
      const ok = await onSendFeedback(payload, { interrupt });
      if (ok) {
        draftCommentsByTaskId.delete(taskId);
        draftSummaryByTaskId.delete(taskId);
        setComments([]);
        setSummary('');
        setActiveEditor(null);
      } else {
        setSendError('Could not send review feedback. Your draft comments were kept.');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSendError(msg);
      onError?.(err);
    } finally {
      setSending(false);
    }
  };

  const renderInlineEditor = (colSpan: number) => {
    if (!activeEditor) return null;
    const isEditing = Boolean(activeEditor.editingCommentId);
    return (
      <tr className="tc-inline-row">
        <td colSpan={colSpan}>
          <div className="tc-comment-editor">
            <div className="tc-comment-header">
              <span className="tc-comment-loc">
                <MessageSquarePlus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                {isEditing ? 'Edit comment' : 'Comment'} on line {activeEditor.lineNumber}
                {activeEditor.side === 'old' ? ' (removed)' : ''}
              </span>
            </div>
            <textarea
              ref={editorTextareaRef}
              className="textarea tc-comment-textarea"
              placeholder="Ask for a change, flag a bug, or leave a note on this line…"
              aria-label={`Comment on ${activeEditor.filePath} line ${activeEditor.lineNumber}`}
              value={activeEditor.draftBody}
              onChange={(e) =>
                setActiveEditor((prev) =>
                  prev ? { ...prev, draftBody: e.target.value } : null
                )
              }
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  handleSaveEditor();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setActiveEditor(null);
                }
              }}
            />
            <div className="tc-comment-editor-footer">
              <span className="tc-comment-hint">⌘/Ctrl+Enter to save · Esc to cancel</span>
              <div className="tc-comment-editor-actions">
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={() => setActiveEditor(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  disabled={!activeEditor.draftBody.trim()}
                  onClick={handleSaveEditor}
                >
                  <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  {isEditing ? 'Update' : 'Add comment'}
                </button>
              </div>
            </div>
          </div>
        </td>
      </tr>
    );
  };

  const renderSavedCommentRows = (
    lineComments: DiffLineComment[],
    colSpan: number
  ) =>
    lineComments.map((comment) => {
      if (activeEditor?.editingCommentId === comment.id) {
        return <tr key={`edit-${comment.id}`} style={{ display: 'none' }} />;
      }
      return (
        <tr key={comment.id} className="tc-inline-row">
          <td colSpan={colSpan}>
            <div className="tc-comment-card">
              <div className="tc-comment-header">
                <span className="tc-comment-loc">
                  <MessageSquarePlus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  Line {comment.lineNumber}
                  {comment.side === 'old' ? ' (removed)' : ''}
                </span>
                <div className="tc-comment-actions">
                  <button
                    type="button"
                    className="btn-icon"
                    title="Edit comment"
                    aria-label={`Edit comment on line ${comment.lineNumber}`}
                    onClick={() => openEditCommentEditor(comment)}
                  >
                    <Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  </button>
                  <button
                    type="button"
                    className="btn-icon danger"
                    title="Delete comment"
                    aria-label={`Delete comment on line ${comment.lineNumber}`}
                    onClick={() => handleDeleteComment(comment.id)}
                  >
                    <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  </button>
                </div>
              </div>
              <p className="tc-comment-body">{comment.body}</p>
            </div>
          </td>
        </tr>
      );
    });

  const renderUnifiedFileDiff = (file: TaskDiffFile) =>
    file.hunks.map((hunk, hunkIdx) => (
      <div key={`${file.path}-u-h${hunkIdx}`} className="tc-hunk-wrap">
        <table className="tc-diff-table is-unified">
          <tbody>
            <tr className="tc-hunk-row">
              <td colSpan={4}>{hunk.header}</td>
            </tr>
            {hunk.lines.map((line, lineIdx) => {
              const target = getDiffLineTarget(line);
              const lineKey = makeDiffLineKey(file.path, target.side, target.lineNumber);
              const lineComments = commentsByLineKey.get(lineKey) ?? [];
              const isEditorHere =
                activeEditor !== null &&
                activeEditor.filePath === file.path &&
                activeEditor.side === target.side &&
                activeEditor.lineNumber === target.lineNumber;
              const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';

              return (
                <FragmentRows key={`${hunkIdx}-${lineIdx}-${target.side}-${target.lineNumber}`}>
                  <tr className={`tc-line-row is-${line.type}`}>
                    <td className="tc-line-num">{line.oldLine ?? ''}</td>
                    <td className="tc-line-num">{line.newLine ?? ''}</td>
                    <td className="tc-line-gutter">
                      <span className="tc-line-sign" aria-hidden="true">
                        {sign}
                      </span>
                      {target.lineNumber > 0 && !isTaskDone && (
                        <button
                          type="button"
                          className={`tc-add-comment-btn${lineComments.length > 0 ? ' has-comment' : ''}`}
                          title={`Add comment on line ${target.lineNumber}`}
                          aria-label={`Add comment on ${file.path} line ${target.lineNumber}`}
                          onClick={() => openNewCommentEditor(file.path, line)}
                        >
                          <Plus size={12} strokeWidth={2.5} />
                        </button>
                      )}
                    </td>
                    <td className="tc-line-code">{line.content || ' '}</td>
                  </tr>
                  {lineComments.length > 0 && renderSavedCommentRows(lineComments, 4)}
                  {isEditorHere && renderInlineEditor(4)}
                </FragmentRows>
              );
            })}
          </tbody>
        </table>
      </div>
    ));

  const renderSplitSide = (
    file: TaskDiffFile,
    line: TaskDiffLine | null,
    side: DiffCommentSide,
    hasDivider: boolean
  ) => {
    if (!line) {
      return (
        <td
          className={`tc-split-cell is-empty${hasDivider ? ' tc-split-divider' : ''}`}
        >
          <div className="tc-split-inner">
            <span className="tc-split-num" />
            <span className="tc-split-gutter" />
            <span className="tc-split-code"> </span>
          </div>
        </td>
      );
    }

    const num = side === 'old' ? line.oldLine : line.newLine;
    const target = getDiffLineTarget(line);
    const lineKey =
      target.lineNumber > 0
        ? makeDiffLineKey(file.path, target.side, target.lineNumber)
        : null;
    const lineComments = lineKey ? commentsByLineKey.get(lineKey) ?? [] : [];
    const sign =
      side === 'old' && line.type === 'del'
        ? '-'
        : side === 'new' && line.type === 'add'
          ? '+'
          : ' ';
    const cellType =
      line.type === 'context'
        ? 'context'
        : side === 'old'
          ? 'del'
          : 'add';

    return (
      <td
        className={`tc-split-cell is-${cellType}${hasDivider ? ' tc-split-divider' : ''}`}
      >
        <div className="tc-split-inner">
          <span className="tc-split-num">{num ?? ''}</span>
          <span className="tc-split-gutter">
            <span className="tc-line-sign" aria-hidden="true">
              {sign}
            </span>
            {target.lineNumber > 0 && !isTaskDone && (
              <button
                type="button"
                className={`tc-add-comment-btn${lineComments.length > 0 ? ' has-comment' : ''}`}
                title={`Add comment on line ${target.lineNumber}${target.side === 'old' ? ' (removed)' : ''}`}
                aria-label={`Add comment on ${file.path} line ${target.lineNumber}${target.side === 'old' ? ' (removed)' : ''}`}
                onClick={() => openNewCommentEditor(file.path, line)}
              >
                <Plus size={12} strokeWidth={2.5} />
              </button>
            )}
          </span>
          <span className="tc-split-code">{line.content || ' '}</span>
        </div>
      </td>
    );
  };

  const renderSplitFileDiff = (file: TaskDiffFile) =>
    file.hunks.map((hunk, hunkIdx) => {
      const rows = buildSplitRows(hunk, hunkIdx);
      return (
        <div key={`${file.path}-s-h${hunkIdx}`} className="tc-hunk-wrap">
          <table className="tc-diff-table is-split">
            <tbody>
              <tr className="tc-hunk-row">
                <td colSpan={2}>{hunk.header}</td>
              </tr>
              {rows.map((row) => {
                const leftTarget =
                  row.left && row.left.type === 'del'
                    ? getDiffLineTarget(row.left)
                    : null;
                const rightTarget = row.right ? getDiffLineTarget(row.right) : null;
                const leftComments =
                  leftTarget && leftTarget.lineNumber > 0
                    ? commentsByLineKey.get(
                        makeDiffLineKey(file.path, leftTarget.side, leftTarget.lineNumber)
                      ) ?? []
                    : [];
                const rightComments =
                  rightTarget && rightTarget.lineNumber > 0
                    ? commentsByLineKey.get(
                        makeDiffLineKey(file.path, rightTarget.side, rightTarget.lineNumber)
                      ) ?? []
                    : [];
                const combinedComments = [...leftComments, ...rightComments];

                const isEditorOnLeft =
                  activeEditor !== null &&
                  leftTarget !== null &&
                  activeEditor.filePath === file.path &&
                  activeEditor.side === leftTarget.side &&
                  activeEditor.lineNumber === leftTarget.lineNumber;
                const isEditorOnRight =
                  activeEditor !== null &&
                  rightTarget !== null &&
                  activeEditor.filePath === file.path &&
                  activeEditor.side === rightTarget.side &&
                  activeEditor.lineNumber === rightTarget.lineNumber;

                return (
                  <FragmentRows key={row.key}>
                    <tr>
                      {renderSplitSide(file, row.left, 'old', true)}
                      {renderSplitSide(file, row.right, 'new', false)}
                    </tr>
                    {combinedComments.length > 0 &&
                      renderSavedCommentRows(combinedComments, 2)}
                    {(isEditorOnLeft || isEditorOnRight) && renderInlineEditor(2)}
                  </FragmentRows>
                );
              })}
            </tbody>
          </table>
        </div>
      );
    });

  const fileCount = diff?.files.length ?? 0;
  const commitsCount = diff?.commits.length ?? 0;

  return (
    <div className="tc-root">
      {/* Top toolbar */}
      <div className="tc-topbar">
        <div className="tc-topbar-left">
          <div className="tc-segmented" role="group" aria-label="Diff mode">
            <button
              type="button"
              className={`tc-seg-btn${mode === 'branch' ? ' is-active' : ''}`}
              aria-pressed={mode === 'branch'}
              onClick={() => setMode('branch')}
            >
              Branch
            </button>
            <button
              type="button"
              className={`tc-seg-btn${mode === 'working' ? ' is-active' : ''}`}
              aria-pressed={mode === 'working'}
              onClick={() => setMode('working')}
            >
              Working
            </button>
          </div>

          <div className="tc-segmented" role="group" aria-label="Diff view">
            <button
              type="button"
              className={`tc-seg-btn${viewMode === 'unified' ? ' is-active' : ''}`}
              aria-pressed={viewMode === 'unified'}
              title="Unified diff view"
              onClick={() => setViewMode('unified')}
            >
              <Rows3 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Unified
            </button>
            <button
              type="button"
              className={`tc-seg-btn${viewMode === 'split' ? ' is-active' : ''}`}
              aria-pressed={viewMode === 'split'}
              title="Side-by-side split view"
              onClick={() => setViewMode('split')}
            >
              <Columns2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Split
            </button>
          </div>

          {diff?.currentBranch && (
            <span
              className="tc-branch-pill"
              title={
                diff.baseBranch
                  ? `${diff.currentBranch} compared against ${diff.baseBranch}`
                  : diff.currentBranch
              }
            >
              <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              {diff.currentBranch}
              {mode === 'branch' && diff.baseBranch ? ` ← ${diff.baseBranch}` : ''}
            </span>
          )}
        </div>

        <div className="tc-topbar-right">
          {diff?.available && (
            <div className="tc-summary-stats" aria-label="Diff summary">
              <span>
                {fileCount} {fileCount === 1 ? 'file' : 'files'}
              </span>
              <span className="tc-stat-add">+{diff.totalAdditions}</span>
              <span className="tc-stat-del">-{diff.totalDeletions}</span>
              {diff.truncated && (
                <span
                  className="tc-truncated-pill"
                  title="Overall diff payload reached size cap and was truncated"
                >
                  <AlertTriangle size={11} strokeWidth={ICON_STROKE} />
                  Truncated
                </span>
              )}
            </div>
          )}

          {commitsCount > 0 && (
            <button
              type="button"
              className={`tc-commits-toggle${commitsOpen ? ' is-open' : ''}`}
              aria-expanded={commitsOpen}
              onClick={() => setCommitsOpen((prev) => !prev)}
            >
              <GitCommitHorizontal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              <span>
                {commitsCount} {commitsCount === 1 ? 'commit' : 'commits'}
              </span>
              {commitsOpen ? (
                <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              ) : (
                <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              )}
            </button>
          )}

          <button
            type="button"
            className="btn btn-sm btn-ghost"
            title="Refresh diff"
            aria-label="Refresh diff"
            disabled={loading}
            onClick={() => void loadDiff(taskId, mode)}
          >
            <RefreshCw
              size={ICON_SIZE.xs}
              strokeWidth={ICON_STROKE}
              className={loading ? 'spin' : ''}
            />
            Refresh
          </button>
        </div>
      </div>

      {/* Collapsible commits drawer */}
      {commitsOpen && commitsCount > 0 && diff && (
        <div className="tc-commits-drawer" aria-label="Branch commits">
          <ul className="tc-commits-list">
            {diff.commits.map((commit) => (
              <li key={commit.hash} className="tc-commit-row">
                <span className="tc-commit-hash" title={commit.hash}>
                  {commit.shortHash}
                </span>
                <span className="tc-commit-subject" title={commit.subject}>
                  {commit.subject}
                </span>
                <span className="tc-commit-meta">
                  {commit.author} · {commit.relativeDate}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Body states */}
      {loading && !diff ? (
        <div className="tc-state" role="status" aria-live="polite">
          <Loader2 size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} className="spin" />
          <p className="tc-state-desc">Loading diff…</p>
        </div>
      ) : loadError ? (
        <div className="tc-state" role="alert">
          <div className="tc-state-icon">
            <AlertCircle size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
          </div>
          <h3 className="tc-state-title">Unable to load diff</h3>
          <p className="tc-state-desc">{loadError}</p>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void loadDiff(taskId, mode)}
          >
            <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            Retry
          </button>
        </div>
      ) : !diff || !diff.available ? (
        <div className="tc-state">
          <div className="tc-state-icon">
            <GitCompare size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
          </div>
          <h3 className="tc-state-title">No diff available</h3>
          <p className="tc-state-desc">
            {diff?.reason || 'No worktree created for this task yet.'}
          </p>
        </div>
      ) : diff.files.length === 0 ? (
        <div className="tc-state">
          <div className="tc-state-icon">
            <FileCode2 size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
          </div>
          <h3 className="tc-state-title">
            {mode === 'working' ? 'Working tree is clean' : 'No branch changes yet'}
          </h3>
          <p className="tc-state-desc">
            {mode === 'working'
              ? 'There are no staged, unstaged, or untracked changes relative to HEAD.'
              : diff.baseBranch
                ? `No changes found relative to ${diff.baseBranch}.`
                : 'No commits or uncommitted changes found on this branch.'}
          </p>
          {mode === 'branch' && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setMode('working')}
            >
              Check working tree
            </button>
          )}
        </div>
      ) : (
        <div className="tc-workspace">
          {/* Compact file list */}
          <nav className="tc-file-list" aria-label="Changed files">
            <div className="tc-file-list-header">
              <span>Files ({diff.files.length})</span>
            </div>
            {diff.files.map((file) => {
              const statusMeta = formatDiffFileStatus(file.status);
              const { name, dir } = splitPathParts(file.path);
              const isSelected = selectedFilePath === file.path;
              const draftCount = commentCountByFile.get(file.path) ?? 0;

              return (
                <button
                  key={file.path}
                  type="button"
                  className={`tc-file-item${isSelected ? ' is-selected' : ''}`}
                  aria-current={isSelected ? 'true' : undefined}
                  title={
                    file.oldPath
                      ? `${statusMeta.label}: ${file.oldPath} → ${file.path}`
                      : `${statusMeta.label}: ${file.path}`
                  }
                  onClick={() => handleSelectFile(file.path)}
                >
                  <span
                    className={`tc-status-badge ${statusMeta.className}`}
                    title={statusMeta.label}
                  >
                    {statusMeta.badge}
                  </span>
                  <span className="tc-file-path-wrap">
                    <span className="tc-file-name">{name}</span>
                    {dir && <span className="tc-file-dir">{dir}</span>}
                  </span>
                  <span className="tc-file-meta">
                    {draftCount > 0 && (
                      <span
                        className="tc-file-draft-badge"
                        title={`${draftCount} queued ${draftCount === 1 ? 'comment' : 'comments'}`}
                      >
                        {draftCount}
                      </span>
                    )}
                    {!file.isBinary && (
                      <>
                        {file.additions > 0 && (
                          <span className="tc-stat-add">+{file.additions}</span>
                        )}
                        {file.deletions > 0 && (
                          <span className="tc-stat-del">-{file.deletions}</span>
                        )}
                      </>
                    )}
                  </span>
                </button>
              );
            })}
          </nav>

          {/* Diff stream */}
          <div className="tc-diff-scroll">
            {diff.files.map((file) => {
              const statusMeta = formatDiffFileStatus(file.status);
              const isCollapsed = collapsedFiles.has(file.path);
              const isSelected = selectedFilePath === file.path;
              const draftCount = commentCountByFile.get(file.path) ?? 0;

              return (
                <section
                  key={file.path}
                  ref={(el) => {
                    if (el) {
                      fileCardRefs.current.set(file.path, el);
                    } else {
                      fileCardRefs.current.delete(file.path);
                    }
                  }}
                  className={`tc-file-card${isSelected ? ' is-selected' : ''}`}
                  aria-label={file.path}
                >
                  <div
                    className="tc-file-card-header"
                    role="button"
                    tabIndex={0}
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleCollapseFile(file.path)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleCollapseFile(file.path);
                      }
                    }}
                  >
                    <div className="tc-file-card-header-left">
                      {isCollapsed ? (
                        <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      ) : (
                        <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      )}
                      <span
                        className={`tc-status-badge ${statusMeta.className}`}
                        title={statusMeta.label}
                      >
                        {statusMeta.badge}
                      </span>
                      <span className="tc-file-card-path" title={file.path}>
                        {file.oldPath && file.oldPath !== file.path && (
                          <span className="tc-file-card-rename">
                            {file.oldPath} →{' '}
                          </span>
                        )}
                        {file.path}
                      </span>
                    </div>
                    <div className="tc-file-card-header-right">
                      {draftCount > 0 && (
                        <span className="tc-file-draft-badge">
                          <MessageSquarePlus size={11} strokeWidth={ICON_STROKE} />
                          {draftCount}
                        </span>
                      )}
                      {!file.isBinary && (
                        <span className="tc-file-meta">
                          <span className="tc-stat-add">+{file.additions}</span>
                          <span className="tc-stat-del">-{file.deletions}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {!isCollapsed && (
                    <>
                      {file.truncated && (
                        <div className="tc-file-notice is-warning">
                          <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          <span>Diff truncated — showing the first portion of this file.</span>
                        </div>
                      )}
                      {file.isBinary ? (
                        <div className="tc-file-notice is-muted">
                          Binary file changed — inline diff not available.
                        </div>
                      ) : file.hunks.length === 0 ? (
                        <div className="tc-file-notice is-muted">
                          No content changes to display.
                        </div>
                      ) : viewMode === 'unified' ? (
                        renderUnifiedFileDiff(file)
                      ) : (
                        renderSplitFileDiff(file)
                      )}
                    </>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      )}

      {/* Sticky bottom review bar */}
      {comments.length > 0 && (
        <div className="tc-review-bar" role="region" aria-label="Review feedback queue">
          {sendError && (
            <div className="tc-review-error" role="alert">
              <AlertCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              <span>{sendError}</span>
            </div>
          )}
          <div className="tc-review-bar-row">
            <span className="tc-review-count">
              <MessageSquarePlus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              {comments.length} {comments.length === 1 ? 'comment' : 'comments'}
            </span>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              disabled={sending}
              title="Clear all queued comments"
              onClick={() => {
                updateComments(() => []);
                updateSummary('');
                setActiveEditor(null);
                setSendError(null);
              }}
            >
              <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Clear
            </button>
            <input
              type="text"
              className="input tc-review-summary"
              placeholder="Optional overall summary note…"
              aria-label="Overall review summary"
              value={summary}
              disabled={sending || isTaskDone}
              onChange={(e) => updateSummary(e.target.value)}
            />
            {activeAgents.length > 0 && (
              <select
                className="select tc-review-agent-select"
                aria-label="Target agent"
                value={selectedAgentId}
                disabled={sending || isTaskDone}
                onChange={(e) => setSelectedAgentId(e.target.value)}
              >
                {activeAgents.map((agent) => {
                  const isPrimary = primaryAgent?.id === agent.id;
                  return (
                    <option key={agent.id} value={agent.id}>
                      @{agent.name}
                      {isPrimary ? ' (default)' : ''}
                    </option>
                  );
                })}
              </select>
            )}
            <div className="tc-review-actions">
              {isRunning && !isTaskDone && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={sending}
                  title="Interrupt the running turn and send review feedback immediately"
                  onClick={() => void handleSend(true)}
                >
                  {sending ? (
                    <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                  Interrupt & Send
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={sending || isTaskDone}
                title={
                  isTaskDone
                    ? 'Reopen this task to send review feedback'
                    : 'Send queued line comments to Task Room Chat'
                }
                onClick={() => void handleSend(false)}
              >
                {sending ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <Send size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                Send to Agent
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Tiny helper component so mapped table row groups carry React keys without importing Fragment directly everywhere.
function FragmentRows({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
