import { useState, type FormEvent } from 'react';
import { BookOpen, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import {
  deleteTaskMemory,
  upsertTaskMemory,
  type TaskMemory,
  type TaskMemorySourceType,
} from './api';
import { ICON_SIZE, ICON_STROKE } from './icons';
import { ConfirmDialog } from './ConfirmDialog';

interface TaskMemoryPanelProps {
  taskId: string;
  memories: TaskMemory[];
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

function sourceBadgeClass(sourceType: TaskMemorySourceType): string {
  switch (sourceType) {
    case 'orchestrator':
      return 'badge-info';
    case 'worker':
      return 'badge-warning';
    default:
      return 'badge-idle';
  }
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function TaskMemoryPanel({
  taskId,
  memories,
  onRefresh,
  onError,
}: TaskMemoryPanelProps) {
  const [showAdd, setShowAdd] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [keyInput, setKeyInput] = useState('');
  const [contentInput, setContentInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [pendingDeleteKey, setPendingDeleteKey] = useState<string | null>(null);

  const openAdd = () => {
    setEditingKey(null);
    setKeyInput('');
    setContentInput('');
    setShowAdd(true);
  };

  const openEdit = (mem: TaskMemory) => {
    setShowAdd(false);
    setEditingKey(mem.key);
    setKeyInput(mem.key);
    setContentInput(mem.content);
  };

  const closeForm = () => {
    setShowAdd(false);
    setEditingKey(null);
    setKeyInput('');
    setContentInput('');
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const key = keyInput.trim();
    if (!key) return;
    setSaving(true);
    try {
      await upsertTaskMemory(taskId, {
        key,
        content: contentInput,
        source_type: 'user',
        source_name: 'user',
      });
      closeForm();
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDeleteKey) return;
    const key = pendingDeleteKey;
    setDeletingKey(key);
    try {
      await deleteTaskMemory(taskId, key);
      if (editingKey === key) closeForm();
      setPendingDeleteKey(null);
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setDeletingKey(null);
    }
  };

  return (
    <div className="view-scroll">
      <div className="view-toolbar">
        <div className="view-subheading">
          Task-scoped working memory shared between the Task Orchestrator and specialist workers.
        </div>
        <button type="button" className="btn btn-primary btn-sm" onClick={openAdd}>
          <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          Add Entry
        </button>
      </div>

      {(showAdd || editingKey !== null) && (
        <form className="card card-form form-grid" onSubmit={(e) => void handleSave(e)}>
          <div className="card-form-header">
            <h2 className="modal-title">
              {editingKey !== null ? `Edit "${editingKey}"` : 'Add Task Memory'}
            </h2>
            <button
              type="button"
              className="btn-icon"
              aria-label="Close task memory form"
              onClick={closeForm}
              disabled={saving}
            >
              <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            </button>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="tm-key">
              Key
            </label>
            <input
              id="tm-key"
              className="input input-mono"
              placeholder="e.g. goal, decisions, open_risks"
              value={keyInput}
              disabled={editingKey !== null || saving}
              onChange={(e) => setKeyInput(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="tm-content">
              Content
            </label>
            <textarea
              id="tm-content"
              className="textarea"
              rows={4}
              placeholder="Concise task facts, decisions, or summaries..."
              value={contentInput}
              disabled={saving}
              onChange={(e) => setContentInput(e.target.value)}
              required
            />
          </div>
          <div className="form-actions">
            <button type="button" className="btn btn-ghost" onClick={closeForm} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving || !keyInput.trim()}>
              {saving && <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />}
              {saving ? 'Saving...' : 'Save'}
            </button>
          </div>
        </form>
      )}

      {memories.length === 0 ? (
        <div className="empty-state empty-state-compact">
          <div className="empty-state-icon">
            <BookOpen size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
          </div>
          <h3>No task memory yet</h3>
          <p>
            Worker completion summaries (<code>worker:&lt;agent&gt;:latest</code>) and Orchestrator
            notes appear here as the task runs.
          </p>
        </div>
      ) : (
        <div className="memory-list">
          {memories.map((mem) => (
            <article key={mem.id} className="card">
              <div className="memory-card-header">
                <div className="memory-card-meta">
                  <code className="memory-key">{mem.key}</code>
                  <span className={`badge badge-mono ${sourceBadgeClass(mem.source_type)}`}>
                    {mem.source_type}:{mem.source_name}
                  </span>
                </div>
                <div className="memory-card-actions">
                  <span className="memory-updated">{formatTime(mem.updated_at)}</span>
                  <button
                    type="button"
                    className="btn-icon"
                    title="Edit entry"
                    aria-label={`Edit ${mem.key}`}
                    onClick={() => openEdit(mem)}
                  >
                    <Pencil size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  </button>
                  <button
                    type="button"
                    className="btn-icon danger"
                    title="Delete entry"
                    aria-label={`Delete ${mem.key}`}
                    disabled={deletingKey === mem.key}
                    onClick={() => setPendingDeleteKey(mem.key)}
                  >
                    {deletingKey === mem.key ? (
                      <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    )}
                  </button>
                </div>
              </div>
              <p className="memory-content">{mem.content}</p>
            </article>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={pendingDeleteKey !== null}
        title="Delete task memory?"
        description={
          pendingDeleteKey
            ? `Delete task memory entry "${pendingDeleteKey}"? This action cannot be undone.`
            : ''
        }
        confirmLabel="Delete"
        variant="danger"
        busy={pendingDeleteKey !== null && deletingKey === pendingDeleteKey}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!deletingKey) setPendingDeleteKey(null);
        }}
      />
    </div>
  );
}
