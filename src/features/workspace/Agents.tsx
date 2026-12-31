import { useMemo, useState, type FormEvent } from 'react';
import {
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Tag,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  createAgent,
  deleteAgent,
  updateAgent,
  wakeAgent,
  type Agent,
  type Task,
} from '../../api';
import {
  AGENT_TEMPLATES,
  pickUniqueAgentName,
  type AgentTemplate,
  type AgentTemplateId,
} from './agentTemplates';
import { AgentIcon, BobcoinIcon, ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { SelectDropdown } from '../../ui/SelectDropdown';
import { ConfirmDialog } from '../../ui/ConfirmDialog';

interface AgentsProps {
  projectId: string;
  agents: Agent[];
  tasks?: Task[];
  activeTaskId?: string | null;
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

interface AgentFormState {
  name: string;
  role_prompt: string;
  subscriptions: string;
  max_turns: string;
  max_cost_usd: string;
  allow_mcp: boolean;
}

const EMPTY_FORM: AgentFormState = {
  name: '',
  role_prompt: '',
  subscriptions: '',
  max_turns: '',
  max_cost_usd: '',
  allow_mcp: false,
};

function parseSubscriptions(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

function parseOptionalInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseOptionalFloat(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function Agents({
  projectId,
  agents,
  tasks,
  activeTaskId,
  onRefresh,
  onError,
}: AgentsProps) {
  const [showForm, setShowForm] = useState(false);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState<AgentTemplateId | null>(null);
  const [form, setForm] = useState<AgentFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [creatingStarters, setCreatingStarters] = useState(false);

  const [wakeTargetId, setWakeTargetId] = useState<string | null>(null);
  const [wakePrompt, setWakePrompt] = useState('');
  const [wakeTaskId, setWakeTaskId] = useState('');
  const [wakingId, setWakingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDeleteAgent, setPendingDeleteAgent] = useState<Agent | null>(null);

  const openTasks = useMemo(
    () => (tasks ?? []).filter((t) => t.status === 'open'),
    [tasks]
  );

  const getDefaultWakeTaskId = (): string => {
    if (activeTaskId && openTasks.some((t) => t.id === activeTaskId)) {
      return activeTaskId;
    }
    return openTasks[0]?.id ?? '';
  };

  const applyTemplate = (tpl: AgentTemplate) => {
    setSelectedTemplateId(tpl.id);
    setForm({
      name: pickUniqueAgentName(tpl.name, agents),
      role_prompt: tpl.role_prompt,
      subscriptions: tpl.subscriptions.join(', '),
      max_turns: String(tpl.max_turns),
      max_cost_usd: tpl.max_cost_usd !== null ? String(tpl.max_cost_usd) : '',
      allow_mcp: tpl.allow_mcp,
    });
  };

  const openCreateForm = (template?: AgentTemplate) => {
    setEditingAgentId(null);
    if (template) {
      applyTemplate(template);
    } else {
      setSelectedTemplateId(null);
      setForm(EMPTY_FORM);
    }
    setShowForm(true);
  };

  const openEditForm = (agent: Agent) => {
    setEditingAgentId(agent.id);
    setSelectedTemplateId(null);
    setForm({
      name: agent.name,
      role_prompt: agent.role_prompt,
      subscriptions: agent.subscriptions.join(', '),
      max_turns: agent.max_turns !== null ? String(agent.max_turns) : '',
      max_cost_usd: agent.max_cost_usd !== null ? String(agent.max_cost_usd) : '',
      allow_mcp: Boolean(agent.allow_mcp),
    });
    setShowForm(true);
  };

  const closeForm = () => {
    setShowForm(false);
    setEditingAgentId(null);
    setSelectedTemplateId(null);
    setForm(EMPTY_FORM);
  };

  const handleCreateAllStarters = async () => {
    if (creatingStarters) return;
    setCreatingStarters(true);
    let createdAny = false;
    try {
      const existing = new Set(agents.map((a) => a.name.toLowerCase()));
      for (const tpl of AGENT_TEMPLATES) {
        if (existing.has(tpl.name.toLowerCase())) continue;
        await createAgent(projectId, {
          name: tpl.name,
          role_prompt: tpl.role_prompt,
          subscriptions: [...tpl.subscriptions],
          max_turns: tpl.max_turns,
          max_cost_usd: tpl.max_cost_usd,
          allow_mcp: tpl.allow_mcp,
        });
        existing.add(tpl.name.toLowerCase());
        createdAny = true;
      }
      onRefresh();
    } catch (err) {
      if (createdAny) {
        onRefresh();
      }
      onError(err);
    } finally {
      setCreatingStarters(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const name = form.name.trim();
    const rolePrompt = form.role_prompt.trim();
    if (!name || !rolePrompt) return;

    const payload = {
      name,
      role_prompt: rolePrompt,
      subscriptions: parseSubscriptions(form.subscriptions),
      max_turns: parseOptionalInt(form.max_turns),
      max_cost_usd: parseOptionalFloat(form.max_cost_usd),
      allow_mcp: form.allow_mcp,
    };

    setSaving(true);
    try {
      if (editingAgentId) {
        await updateAgent(editingAgentId, payload);
      } else {
        await createAgent(projectId, payload);
      }
      closeForm();
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleResetSession = async (agent: Agent) => {
    setBusyId(agent.id);
    try {
      await updateAgent(agent.id, { bob_session_id: null });
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePause = async (agent: Agent) => {
    setBusyId(agent.id);
    try {
      await updateAgent(agent.id, {
        status: agent.status === 'paused' ? 'idle' : 'paused',
      });
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyId(null);
    }
  };

  const handleForceIdle = async (agent: Agent) => {
    setBusyId(agent.id);
    try {
      await updateAgent(agent.id, { status: 'idle' });
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDeleteAgent) return;
    const agent = pendingDeleteAgent;
    setBusyId(agent.id);
    try {
      await deleteAgent(agent.id);
      if (editingAgentId === agent.id) {
        closeForm();
      }
      setPendingDeleteAgent(null);
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyId(null);
    }
  };

  const handleWake = async (agent: Agent, prompt?: string, selectedTaskId?: string) => {
    setWakingId(agent.id);
    try {
      await wakeAgent(agent.id, prompt, selectedTaskId || null);
      setWakeTargetId(null);
      setWakePrompt('');
      setWakeTaskId('');
      onRefresh();
    } catch (err) {
      // Refresh so any guardrail_budget approval created server-side on 409 surfaces immediately.
      onRefresh();
      onError(err);
    } finally {
      setWakingId(null);
    }
  };

  return (
    <div className="view-scroll">
      <div className="view-toolbar">
        <div className="view-subheading">
          Task agents you can message directly, mention in Task Rooms, or wire into workflows.
        </div>
        <button type="button" className="btn btn-primary" onClick={() => openCreateForm()}>
          <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          New Agent
        </button>
      </div>

      {showForm && (
        <form className="card card-form form-grid" onSubmit={(e) => void handleSubmit(e)}>
          <div className="card-form-header">
            <h2 className="modal-title">
              {editingAgentId ? 'Edit Agent' : 'Create Agent'}
            </h2>
            <button
              type="button"
              className="btn-icon"
              aria-label="Close agent form"
              onClick={closeForm}
              disabled={saving}
            >
              <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            </button>
          </div>

          {!editingAgentId && (
            <div className="template-picker">
              <span className="template-picker-label">Start from a template</span>
              <div className="template-grid">
                {AGENT_TEMPLATES.map((tpl) => {
                  const isSelected = selectedTemplateId === tpl.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      className={`template-card${isSelected ? ' selected' : ''}`}
                      onClick={() => applyTemplate(tpl)}
                      aria-pressed={isSelected}
                    >
                      <div className="template-card-head">
                        <span className="template-card-icon">
                          <AgentIcon name={tpl.id} size={ICON_SIZE.sm} />
                        </span>
                        <span className="template-card-title">{tpl.label}</span>
                      </div>
                      <span className="template-card-tagline">{tpl.tagline}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="form-row-2">
            <div className="field">
              <label className="field-label" htmlFor="agent-name">
                Agent Name
              </label>
              <input
                id="agent-name"
                className="input input-mono"
                placeholder="e.g. engineer or reviewer"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                required
              />
              <span className="field-hint">Slug-friendly handle used for @mentions.</span>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="agent-subs">
                Event Subscriptions <span className="field-hint">(comma-separated)</span>
              </label>
              <input
                id="agent-subs"
                className="input input-mono"
                placeholder="review-requested, build-failed"
                value={form.subscriptions}
                onChange={(e) => setForm((f) => ({ ...f, subscriptions: e.target.value }))}
              />
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="agent-role">
              Role Prompt
            </label>
            <textarea
              id="agent-role"
              className="textarea"
              placeholder="Describe this agent's responsibilities, style, and handoff rules..."
              value={form.role_prompt}
              onChange={(e) => setForm((f) => ({ ...f, role_prompt: e.target.value }))}
              required
            />
          </div>

          <div className="form-row-2">
            <div className="field">
              <label className="field-label" htmlFor="agent-max-turns">
                Max Turns <span className="field-hint">(optional)</span>
              </label>
              <input
                id="agent-max-turns"
                type="number"
                min={1}
                step={1}
                className="input input-mono"
                placeholder="Default"
                value={form.max_turns}
                onChange={(e) => setForm((f) => ({ ...f, max_turns: e.target.value }))}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="agent-max-cost">
                Max Cost (Bobcoins) <span className="field-hint">(optional)</span>
              </label>
              <input
                id="agent-max-cost"
                type="number"
                min={0.01}
                step="0.01"
                className="input input-mono"
                placeholder="Default"
                value={form.max_cost_usd}
                onChange={(e) => setForm((f) => ({ ...f, max_cost_usd: e.target.value }))}
              />
            </div>
          </div>

          <div className="field">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={form.allow_mcp}
                onChange={(e) => setForm((f) => ({ ...f, allow_mcp: e.target.checked }))}
              />
              <span>Allow MCP tools</span>
            </label>
            <span className="field-hint">
              Enable configured Bob MCP servers for this agent, e.g. platform docs.
            </span>
          </div>

          <div className="form-actions">
            <button type="button" className="btn btn-ghost" onClick={closeForm} disabled={saving}>
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={saving || !form.name.trim() || !form.role_prompt.trim()}
            >
              {saving && <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />}
              {saving ? 'Saving...' : editingAgentId ? 'Save Changes' : 'Create Agent'}
            </button>
          </div>
        </form>
      )}

      {agents.length === 0 ? (
        <div className="empty-templates-wrap">
          <div className="empty-state empty-state-compact">
            <div className="empty-state-icon">
              <AgentIcon size={ICON_SIZE.lg} />
            </div>
            <h3>No agents configured</h3>
            <p>
              Start quickly from a starter profile below, or create a custom agent tailored to your
              workflow.
            </p>
            <div className="empty-templates-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleCreateAllStarters()}
                disabled={creatingStarters}
              >
                {creatingStarters ? (
                  <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                )}
                {creatingStarters
                  ? 'Creating starter agents...'
                  : `Create all ${AGENT_TEMPLATES.length} starter agents`}
              </button>
              {!showForm && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => openCreateForm()}
                  disabled={creatingStarters}
                >
                  <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Create custom agent
                </button>
              )}
            </div>
          </div>

          <div className="template-grid empty">
            {AGENT_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="template-card quick-create"
                onClick={() => openCreateForm(tpl)}
                disabled={creatingStarters}
              >
                <div className="template-card-head">
                  <span className="template-card-icon">
                    <AgentIcon name={tpl.id} size={ICON_SIZE.sm} />
                  </span>
                  <span className="template-card-title">{tpl.label}</span>
                  <span className="hop-badge push-right">@{tpl.name}</span>
                </div>
                <span className="template-card-tagline">{tpl.tagline}</span>
                <div className="template-card-meta">
                  {tpl.subscriptions.map((sub) => (
                    <span key={sub} className="badge-event">
                      {sub}
                    </span>
                  ))}
                  <span className="template-card-limit">
                    {tpl.max_turns}t
                    {tpl.max_cost_usd !== null ? (
                      <>
                        {' · '}
                        <span className="bobcoin-amount">
                          <BobcoinIcon size={ICON_SIZE.xs} />
                          {tpl.max_cost_usd}
                        </span>
                      </>
                    ) : null}
                  </span>
                </div>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="agents-grid">
          {agents.map((agent) => {
            const isPaused = agent.status === 'paused';
            const isRunning = agent.status === 'running';
            const isBusy = busyId === agent.id;
            const isWaking = wakingId === agent.id;
            const showWake = wakeTargetId === agent.id;

            return (
              <div key={agent.id} className="card agent-card">
                <div className="agent-card-header">
                  <div className="agent-name">
                    <span className="agent-name-icon">
                      <AgentIcon name={agent.name} size={ICON_SIZE.sm} />
                    </span>
                    @{agent.name}
                  </div>
                  <span className={`badge badge-status badge-${agent.status}`}>
                    {isRunning ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <span className="dot" />
                    )}
                    {agent.status}
                  </span>
                </div>

                <div className="agent-prompt" title={agent.role_prompt}>
                  {agent.role_prompt}
                </div>

                {(agent.subscriptions.length > 0 || agent.allow_mcp) && (
                  <div className="agent-meta-row">
                    {agent.allow_mcp && (
                      <span
                        className="badge badge-info badge-mono"
                        title="Bob MCP servers are enabled for this agent"
                      >
                        MCP
                      </span>
                    )}
                    {agent.subscriptions.map((sub) => (
                      <span key={sub} className="badge-event">
                        <Tag size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        {sub}
                      </span>
                    ))}
                  </div>
                )}

                {(agent.max_turns !== null || agent.max_cost_usd !== null) && (
                  <div className="agent-limits">
                    {agent.max_turns !== null && <span>max turns: {agent.max_turns}</span>}
                    {agent.max_cost_usd !== null && (
                      <span className="bobcoin-amount">
                        max cost:{' '}
                        <BobcoinIcon size={ICON_SIZE.xs} />
                        {agent.max_cost_usd.toFixed(2)}
                      </span>
                    )}
                  </div>
                )}

                {agent.bob_session_id && (
                  <div className="session-row">
                    <span className="session-badge" title={agent.bob_session_id}>
                      Session
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => void handleResetSession(agent)}
                      disabled={isBusy}
                      title="Clear saved Bob CLI session so next run starts fresh"
                    >
                      <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Reset session
                    </button>
                  </div>
                )}

                {showWake && (
                  <div className="wake-panel">
                    {tasks !== undefined && (
                      <div className="field">
                        <label className="field-label" htmlFor={`wake-task-${agent.id}`}>
                          Task room
                        </label>
                        <SelectDropdown
                          id={`wake-task-${agent.id}`}
                          ariaLabel="Task room"
                          value={wakeTaskId}
                          options={[
                            ...openTasks.map((t) => ({ value: t.id, label: t.title })),
                            { value: '', label: 'Project-level (no task room)' },
                          ]}
                          onChange={(nextId) => setWakeTaskId(nextId)}
                        />
                      </div>
                    )}
                    <div className="field">
                      <label className="field-label" htmlFor={`wake-${agent.id}`}>
                        Wake prompt <span className="field-hint">(optional)</span>
                      </label>
                      <input
                        id={`wake-${agent.id}`}
                        className="input"
                        placeholder="Leave empty for default board check..."
                        value={wakePrompt}
                        onChange={(e) => setWakePrompt(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleWake(agent, wakePrompt, wakeTaskId);
                          }
                        }}
                        autoFocus
                      />
                    </div>
                    <div className="form-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => {
                          setWakeTargetId(null);
                          setWakePrompt('');
                          setWakeTaskId('');
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => void handleWake(agent, wakePrompt, wakeTaskId)}
                        disabled={isWaking || isPaused || isRunning}
                      >
                        {isWaking ? (
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <Zap size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                        Run Wake
                      </button>
                    </div>
                  </div>
                )}

                <div className="agent-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleTogglePause(agent)}
                    disabled={isBusy}
                  >
                    {isPaused ? (
                      <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    ) : (
                      <Pause size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    {isPaused ? 'Resume' : 'Pause'}
                  </button>

                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      if (showWake) {
                        setWakeTargetId(null);
                        setWakePrompt('');
                        setWakeTaskId('');
                      } else {
                        setWakeTargetId(agent.id);
                        setWakePrompt('');
                        setWakeTaskId(getDefaultWakeTaskId());
                      }
                    }}
                    disabled={isPaused || isRunning || isWaking}
                    title={
                      isPaused
                        ? 'Resume agent before waking'
                        : isRunning
                          ? 'Agent is currently running'
                          : 'Manually trigger a run'
                    }
                  >
                    <Zap size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Wake
                  </button>

                  {isRunning && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleForceIdle(agent)}
                      disabled={isBusy}
                      title="Force agent status back to idle"
                    >
                      {isBusy ? (
                        <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                      ) : (
                        <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      )}
                      Force Idle
                    </button>
                  )}

                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => openEditForm(agent)}
                    disabled={isBusy}
                  >
                    <Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Edit
                  </button>

                  <button
                    type="button"
                    className="btn-icon danger push-right"
                    title={`Delete @${agent.name}`}
                    aria-label={`Delete @${agent.name}`}
                    onClick={() => setPendingDeleteAgent(agent)}
                    disabled={isBusy}
                  >
                    <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={pendingDeleteAgent !== null}
        title={pendingDeleteAgent ? `Delete @${pendingDeleteAgent.name}?` : 'Delete agent?'}
        description={
          pendingDeleteAgent
            ? `Delete agent "@${pendingDeleteAgent.name}"? Its memories and runs will also be removed.`
            : ''
        }
        confirmLabel="Delete"
        variant="danger"
        busy={pendingDeleteAgent !== null && busyId === pendingDeleteAgent.id}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!pendingDeleteAgent || busyId !== pendingDeleteAgent.id) {
            setPendingDeleteAgent(null);
          }
        }}
      />
    </div>
  );
}
