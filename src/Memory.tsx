import { useMemo, useState, type FormEvent } from 'react';
import {
  Bot,
  Brain,
  Check,
  Globe,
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
} from './api';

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

  const handleDelete = async (mem: Memory) => {
    const confirmed = window.confirm(`Delete memory entry "${mem.key}"?`);
    if (!confirmed) return;

    try {
      await deleteMemory(mem.id);
      if (editingId === mem.id) cancelEdit();
      onRefresh();
    } catch (err) {
      onError(err);
    }
  };

  const renderMemoryCard = (mem: Memory) => {
    const isEditing = editingId === mem.id;
    const ownerAgent = mem.agent_id ? agentMap.get(mem.agent_id) : undefined;

    return (
      <div key={mem.id} className="card">
        {isEditing ? (
          <div className="form-grid">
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
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={cancelEdit}
                disabled={savingEdit}
              >
                <X size={12} />
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void saveEdit(mem.id)}
                disabled={savingEdit || !editKey.trim() || !editContent.trim()}
              >
                <Check size={12} />
                {savingEdit ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="memory-card-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="memory-key">{mem.key}</span>
                {mem.agent_id === null ? (
                  <span className="badge badge-warning">
                    <Globe size={10} />
                    shared
                  </span>
                ) : (
                  <span className="badge badge-info badge-mono">
                    <Bot size={10} />@{ownerAgent?.name ?? mem.agent_id.slice(0, 8)}
                  </span>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="memory-updated">{formatUpdated(mem.updated_at)}</span>
                <button
                  type="button"
                  className="btn-icon"
                  title="Edit memory"
                  aria-label={`Edit ${mem.key}`}
                  onClick={() => startEdit(mem)}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  className="btn-icon danger"
                  title="Delete memory"
                  aria-label={`Delete ${mem.key}`}
                  onClick={() => void handleDelete(mem)}
                >
                  <Trash2 size={13} />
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
        <div>
          <h2 className="view-heading">
            <Brain size={16} />
            Memory Store
          </h2>
          <div className="view-subheading">
            Shared project facts are injected into every agent prompt; per-agent notes stay private.
          </div>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setShowAdd((v) => !v)}>
          <Plus size={14} />
          Add Memory
        </button>
      </div>

      {showAdd && (
        <form className="card card-form form-grid" onSubmit={(e) => void handleCreate(e)}>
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
              <select
                id="memory-scope"
                className="select"
                value={newScope}
                onChange={(e) => setNewScope(e.target.value)}
              >
                <option value="__shared__">Project Memory (Shared)</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    Agent: @{agent.name}
                  </option>
                ))}
              </select>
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

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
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
              {creating ? 'Saving...' : 'Save Memory'}
            </button>
          </div>
        </form>
      )}

      <section className="memory-section">
        <div className="memory-section-header">
          <h3 className="memory-section-title">
            <Globe size={15} />
            Project Memory (Shared)
            <span className="tab-count">{sharedMemories.length}</span>
          </h3>
        </div>
        {sharedMemories.length === 0 ? (
          <div className="card" style={{ color: 'var(--text-muted)', fontSize: 13 }}>
            No shared project memories yet.
          </div>
        ) : (
          <div className="memory-list">{sharedMemories.map(renderMemoryCard)}</div>
        )}
      </section>

      <section className="memory-section">
        <div className="memory-section-header">
          <h3 className="memory-section-title">
            <Bot size={15} />
            Agent Memory (Per-Agent)
            <span className="tab-count">{agentMemories.length}</span>
          </h3>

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
                  className={`filter-pill${agentFilter === agent.id ? ' active' : ''}`}
                  onClick={() => setAgentFilter(agent.id)}
                >
                  @{agent.name}
                </button>
              ))}
            </div>
          )}
        </div>

        {agentMemories.length === 0 ? (
          <div className="card" style={{ color: 'var(--text-muted)', fontSize: 13 }}>
            No agent-specific memories recorded yet.
          </div>
        ) : (
          <div className="memory-list">{agentMemories.map(renderMemoryCard)}</div>
        )}
      </section>
    </div>
  );
}
