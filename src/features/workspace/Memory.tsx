import { useMemo, useState, type FormEvent } from 'react';
import {
  Bot,
  Check,
  Globe,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  createMemory,
  deleteMemory,
  updateMemory,
  type Agent,
  type Memory,
} from '../../api';
import { AgentIcon, ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { SelectDropdown } from '../../ui/SelectDropdown';
import { ConfirmDialog } from '../../ui/ConfirmDialog';

interface MemoryViewProps {
  projectId: string;
  memories: Memory[];
  agents: Agent[];
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

function formatUpdated(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function MemoryView({ projectId, memories, agents, onRefresh, onError }: MemoryViewProps) {
  const [showAdd, setShowAdd] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newScope, setNewScope] = useState<string>('__shared__');
  const [creating, setCreating] = useState(false);

  const [agentFilter, setAgentFilter] = useState<string>('all');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editKey, setEditKey] = useState('');
  const [editContent, setEditContent] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [pendingDeleteMem, setPendingDeleteMem] = useState<Memory | null>(null);
  const [deletingMem, setDeletingMem] = useState(false);

  const agentMap = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const agent of agents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agents]);

  const sharedMemories = useMemo(
    () => memories.filter((m) => m.agent_id === null),
    [memories]
  );

  const agentMemories = useMemo(() => {
    const scoped = memories.filter((m) => m.agent_id !== null);
    if (agentFilter === 'all') return scoped;
    return scoped.filter((m) => m.agent_id === agentFilter);
  }, [memories, agentFilter]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    const key = newKey.trim();
    const content = newContent.trim();
    if (!key || !content) return;

    setCreating(true);
    try {
      await createMemory(projectId, {
        key,
        content,
        agent_id: newScope === '__shared__' ? null : newScope,
      });
      setNewKey('');
      setNewContent('');
      setNewScope('__shared__');
      setShowAdd(false);
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setCreating(false);
    }
  };

  const startEdit = (mem: Memory) => {
    setEditingId(mem.id);
    setEditKey(mem.key);
    setEditContent(mem.content);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditKey('');
    setEditContent('');
  };

  const saveEdit = async (memId: string) => {
    const key = editKey.trim();
    const content = editContent.trim();
    if (!key || !content) return;

    setSavingEdit(true);
    try {
      await updateMemory(memId, { key, content });
      cancelEdit();
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDeleteMem) return;
    setDeletingMem(true);
    try {
      await deleteMemory(pendingDeleteMem.id);
      if (editingId === pendingDeleteMem.id) cancelEdit();
      setPendingDeleteMem(null);
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setDeletingMem(false);
    }
  };

  const renderMemoryCard = (mem: Memory) => {
    const isEditing = editingId === mem.id;
    const ownerAgent = mem.agent_id ? agentMap.get(mem.agent_id) : undefined;

    return (
      <div key={mem.id} className="card">
        {isEditing ? (
          <div className="form-grid">
            <div className="card-form-header">
              <h2 className="modal-title">Edit Memory</h2>
              <button
                type="button"
                className="btn-icon"
                aria-label="Close edit memory form"
                onClick={cancelEdit}
                disabled={savingEdit}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
              </button>
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`edit-key-${mem.id}`}>
                Key
              </label>
              <input
                id={`edit-key-${mem.id}`}
                className="input input-mono"
                value={editKey}
                onChange={(e) => setEditKey(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`edit-content-${mem.id}`}>
                Content
              </label>
              <textarea
                id={`edit-content-${mem.id}`}
                className="textarea"
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
              />
            </div>
            <div className="form-actions">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={cancelEdit}
                disabled={savingEdit}
              >
                <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void saveEdit(mem.id)}
                disabled={savingEdit || !editKey.trim() || !editContent.trim()}
              >
                {savingEdit ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                {savingEdit ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="memory-card-header">
              <div className="memory-card-meta">
                <span className="memory-key">{mem.key}</span>
                {mem.agent_id === null ? (
                  <span className="badge badge-warning badge-status">
                    <Globe size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    shared
                  </span>
                ) : (
                  <span className="badge badge-info badge-mono">
                    <AgentIcon name={ownerAgent?.name} size={ICON_SIZE.xs} />@
                    {ownerAgent?.name ?? mem.agent_id.slice(0, 8)}
                  </span>
                )}
              </div>

              <div className="memory-card-actions">
                <span className="memory-updated">{formatUpdated(mem.updated_at)}</span>
                <button
                  type="button"
                  className="btn-icon"
                  title="Edit memory"
                  aria-label={`Edit ${mem.key}`}
                  onClick={() => startEdit(mem)}
                >
                  <Pencil size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                </button>
                <button
                  type="button"
                  className="btn-icon danger"
                  title="Delete memory"
                  aria-label={`Delete ${mem.key}`}
                  onClick={() => setPendingDeleteMem(mem)}
                >
                  <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                </button>
              </div>
            </div>
            <p className="memory-content">{mem.content}</p>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="view-scroll">
      <div className="view-toolbar">
        <div className="view-subheading">
          Shared project facts are injected into every agent prompt; per-agent notes stay private.
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setShowAdd((v) => !v)}>
          <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          Add Memory
        </button>
      </div>

      {showAdd && (
        <form className="card card-form form-grid" onSubmit={(e) => void handleCreate(e)}>
          <div className="card-form-header">
            <h2 className="modal-title">Add Memory</h2>
            <button
              type="button"
              className="btn-icon"
              aria-label="Close memory form"
              onClick={() => setShowAdd(false)}
              disabled={creating}
            >
              <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            </button>
          </div>
          <div className="form-row-2">
            <div className="field">
              <label className="field-label" htmlFor="memory-key">
                Key
              </label>
              <input
                id="memory-key"
                className="input input-mono"
                placeholder="e.g. coding-conventions"
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                required
                autoFocus
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="memory-scope">
                Scope
              </label>
              <SelectDropdown
                id="memory-scope"
                ariaLabel="Scope"
                value={newScope}
                options={[
                  { value: '__shared__', label: 'Project Memory (Shared)' },
                  ...agents.map((agent) => ({
                    value: agent.id,
                    label: `Agent: @${agent.name}`,
                  })),
                ]}
                onChange={(nextScope) => setNewScope(nextScope)}
              />
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="memory-content">
              Content
            </label>
            <textarea
              id="memory-content"
              className="textarea"
              placeholder="Write durable context, decisions, or notes..."
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              required
            />
          </div>

          <div className="form-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setShowAdd(false)}
              disabled={creating}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={creating || !newKey.trim() || !newContent.trim()}
            >
              {creating && <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />}
              {creating ? 'Saving...' : 'Save Memory'}
            </button>
          </div>
        </form>
      )}

      <section className="memory-section">
        <div className="memory-section-header">
          <h2 className="memory-section-title">
            <Globe size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            Project Memory (Shared)
            <span className="tab-count">{sharedMemories.length}</span>
          </h2>
        </div>
        {sharedMemories.length === 0 ? (
          <div className="card card-empty">No shared project memories yet.</div>
        ) : (
          <div className="memory-list">{sharedMemories.map(renderMemoryCard)}</div>
        )}
      </section>

      <section className="memory-section">
        <div className="memory-section-header">
          <h2 className="memory-section-title">
            <Bot size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            Agent Memory (Per-Agent)
            <span className="tab-count">{agentMemories.length}</span>
          </h2>

          {agents.length > 0 && (
            <div className="filter-pills">
              <button
                type="button"
                className={`filter-pill${agentFilter === 'all' ? ' active' : ''}`}
                onClick={() => setAgentFilter('all')}
              >
                All agents
              </button>
              {agents.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  className={`filter-pill filter-pill-raw${agentFilter === agent.id ? ' active' : ''}`}
                  onClick={() => setAgentFilter(agent.id)}
                >
                  @{agent.name}
                </button>
              ))}
            </div>
          )}
        </div>

        {agentMemories.length === 0 ? (
          <div className="card card-empty">No agent-specific memories recorded yet.</div>
        ) : (
          <div className="memory-list">{agentMemories.map(renderMemoryCard)}</div>
        )}
      </section>

      <ConfirmDialog
        open={pendingDeleteMem !== null}
        title="Delete memory entry?"
        description={
          pendingDeleteMem
            ? `Delete memory entry "${pendingDeleteMem.key}"? This action cannot be undone.`
            : ''
        }
        confirmLabel="Delete"
        variant="danger"
        busy={deletingMem}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!deletingMem) setPendingDeleteMem(null);
        }}
      />
    </div>
  );
}
