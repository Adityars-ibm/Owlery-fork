import { useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  GitBranch,
  Loader2,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  UserCheck,
  Users,
  X,
  Zap,
} from 'lucide-react';
import {
  createWorkflow,
  deleteWorkflow,
  updateWorkflow,
  type Agent,
  type Workflow,
  type WorkflowStepDef,
  type WorkflowStepGate,
} from './api';
import { AgentIcon, ICON_SIZE, ICON_STROKE } from './icons';
import {
  WORKFLOW_TEMPLATES,
  findMissingWorkflowAgents,
  type WorkflowTemplate,
} from './workflowTemplates';

interface WorkflowsProps {
  projectId: string;
  workflows: Workflow[];
  agents: Agent[];
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

interface WorkflowFormState {
  name: string;
  description: string;
  lead_agent: string;
  max_loops: string;
  max_cost_usd: string;
  steps: WorkflowStepDef[];
}

const DEFAULT_STEP: WorkflowStepDef = {
  agent: 'builder',
  instruction: '',
  gate: 'auto',
};

function makeEmptyForm(agents: Agent[]): WorkflowFormState {
  const defaultAgent = agents[0]?.name ?? DEFAULT_STEP.agent;
  return {
    name: '',
    description: '',
    lead_agent: '',
    max_loops: '2',
    max_cost_usd: '',
    steps: [{ agent: defaultAgent, instruction: '', gate: 'auto' }],
  };
}

function parseMaxLoops(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parseOptionalFloat(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function gateLabel(gate: WorkflowStepGate): string {
  switch (gate) {
    case 'approval':
      return 'Needs You';
    case 'lead':
      return 'Lead';
    default:
      return 'Auto';
  }
}

function GateIcon({ gate }: { gate: WorkflowStepGate }) {
  switch (gate) {
    case 'approval':
      return <UserCheck size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    case 'lead':
      return <Users size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    default:
      return <Zap size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
  }
}

export function Workflows({
  projectId,
  workflows,
  agents,
  onRefresh,
  onError,
}: WorkflowsProps) {
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [form, setForm] = useState<WorkflowFormState>(() => makeEmptyForm(agents));
  const [customStepRows, setCustomStepRows] = useState<Record<number, boolean>>({});
  const [customLead, setCustomLead] = useState(false);
  const [saving, setSaving] = useState(false);
  const [addingStarters, setAddingStarters] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const agentNameSet = useMemo(
    () => new Set(agents.map((a) => a.name.toLowerCase())),
    [agents]
  );

  const missingStarterTemplates = useMemo(() => {
    const existingNames = new Set(workflows.map((w) => w.name.trim().toLowerCase()));
    return WORKFLOW_TEMPLATES.filter((t) => !existingNames.has(t.name.trim().toLowerCase()));
  }, [workflows]);

  const formMissingAgents = useMemo(
    () => findMissingWorkflowAgents(form.steps, form.lead_agent || null, agents),
    [form.steps, form.lead_agent, agents]
  );

  const applyTemplate = (tpl: WorkflowTemplate) => {
    setSelectedTemplateId(tpl.id);
    setCustomStepRows({});
    setCustomLead(
      Boolean(tpl.lead_agent && !agentNameSet.has(tpl.lead_agent.toLowerCase()))
    );
    setForm({
      name: tpl.name,
      description: tpl.description,
      lead_agent: tpl.lead_agent ?? '',
      max_loops: String(tpl.max_loops),
      max_cost_usd: tpl.max_cost_usd !== null ? String(tpl.max_cost_usd) : '',
      steps: tpl.steps.map((s) => ({
        agent: s.agent,
        instruction: s.instruction ?? '',
        gate: s.gate,
      })),
    });
  };

  const openCreateForm = (template?: WorkflowTemplate) => {
    setEditingId(null);
    if (template) {
      applyTemplate(template);
    } else {
      setSelectedTemplateId(null);
      setCustomStepRows({});
      setCustomLead(false);
      setForm(makeEmptyForm(agents));
    }
    setShowForm(true);
  };

  const openEditForm = (wf: Workflow) => {
    setEditingId(wf.id);
    setSelectedTemplateId(null);
    setCustomStepRows({});
    setCustomLead(
      Boolean(wf.lead_agent && !agentNameSet.has(wf.lead_agent.toLowerCase()))
    );
    setForm({
      name: wf.name,
      description: wf.description,
      lead_agent: wf.lead_agent ?? '',
      max_loops: String(wf.max_loops),
      max_cost_usd: wf.max_cost_usd !== null ? String(wf.max_cost_usd) : '',
      steps:
        wf.steps.length > 0
          ? wf.steps.map((s) => ({
              agent: s.agent,
              instruction: s.instruction ?? '',
              gate: s.gate,
            }))
          : [{ ...DEFAULT_STEP, agent: agents[0]?.name ?? DEFAULT_STEP.agent }],
    });
    setShowForm(true);
  };

  const closeForm = () => {
    setShowForm(false);
    setEditingId(null);
    setSelectedTemplateId(null);
    setCustomStepRows({});
    setCustomLead(false);
    setForm(makeEmptyForm(agents));
  };

  const handleAddStarters = async () => {
    if (addingStarters || missingStarterTemplates.length === 0) return;
    setAddingStarters(true);
    let createdAny = false;
    try {
      const existing = new Set(workflows.map((w) => w.name.trim().toLowerCase()));
      for (const tpl of WORKFLOW_TEMPLATES) {
        if (existing.has(tpl.name.trim().toLowerCase())) continue;
        await createWorkflow(projectId, {
          name: tpl.name,
          description: tpl.description,
          lead_agent: tpl.lead_agent,
          max_loops: tpl.max_loops,
          max_cost_usd: tpl.max_cost_usd,
          steps: tpl.steps.map((s) => ({
            agent: s.agent,
            ...(s.instruction ? { instruction: s.instruction } : {}),
            gate: s.gate,
          })),
        });
        existing.add(tpl.name.trim().toLowerCase());
        createdAny = true;
      }
      onRefresh();
    } catch (err) {
      if (createdAny) onRefresh();
      onError(err);
    } finally {
      setAddingStarters(false);
    }
  };

  const handleAddStep = () => {
    const nextAgent = agents[0]?.name ?? DEFAULT_STEP.agent;
    setForm((prev) => ({
      ...prev,
      steps: [...prev.steps, { agent: nextAgent, instruction: '', gate: 'auto' }],
    }));
  };

  const handleUpdateStep = (index: number, patch: Partial<WorkflowStepDef>) => {
    setForm((prev) => ({
      ...prev,
      steps: prev.steps.map((s, i) => (i === index ? { ...s, ...patch } : s)),
    }));
  };

  const handleMoveStep = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= form.steps.length) return;
    setForm((prev) => {
      const next = [...prev.steps];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return { ...prev, steps: next };
    });
    setCustomStepRows((prev) => {
      const next: Record<number, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        const idx = Number(k);
        if (idx === index) next[target] = v;
        else if (idx === target) next[index] = v;
        else next[idx] = v;
      }
      return next;
    });
  };

  const handleRemoveStep = (index: number) => {
    setForm((prev) => {
      if (prev.steps.length <= 1) return prev;
      return { ...prev, steps: prev.steps.filter((_, i) => i !== index) };
    });
    setCustomStepRows((prev) => {
      const next: Record<number, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        const idx = Number(k);
        if (idx < index) next[idx] = v;
        else if (idx > index) next[idx - 1] = v;
      }
      return next;
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const name = form.name.trim();
    const cleanSteps: WorkflowStepDef[] = form.steps
      .map((s) => ({
        agent: s.agent.trim(),
        gate: s.gate,
        ...(s.instruction?.trim() ? { instruction: s.instruction.trim() } : {}),
      }))
      .filter((s) => s.agent.length > 0);

    if (!name || cleanSteps.length === 0) return;

    const payload = {
      name,
      description: form.description.trim(),
      lead_agent: form.lead_agent.trim() ? form.lead_agent.trim() : null,
      max_loops: parseMaxLoops(form.max_loops),
      max_cost_usd: parseOptionalFloat(form.max_cost_usd),
      steps: cleanSteps,
    };

    setSaving(true);
    try {
      if (editingId) {
        await updateWorkflow(editingId, payload);
      } else {
        await createWorkflow(projectId, payload);
      }
      closeForm();
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (wf: Workflow) => {
    const confirmed = window.confirm(
      `Delete shared workflow "${wf.name}"? Tasks already using it will keep their snapshot.`
    );
    if (!confirmed) return;

    setBusyId(wf.id);
    try {
      await deleteWorkflow(wf.id);
      if (editingId === wf.id) {
        closeForm();
      }
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyId(null);
    }
  };

  const canSubmit =
    form.name.trim().length > 0 &&
    form.steps.some((s) => s.agent.trim().length > 0) &&
    !saving;

  return (
    <div className="view-scroll">
      <div className="view-toolbar">
        <div className="view-subheading">
          Shareable multi-agent pipelines you can attach to any task room.
        </div>
        <div className="wf-toolbar-actions">
          {workflows.length > 0 && missingStarterTemplates.length > 0 && (
            <button
              type="button"
              className="btn"
              onClick={() => void handleAddStarters()}
              disabled={addingStarters}
            >
              {addingStarters ? (
                <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
              ) : (
                <Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              )}
              Add Starter Workflows
            </button>
          )}
          <button type="button" className="btn btn-primary" onClick={() => openCreateForm()}>
            <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            New Workflow
          </button>
        </div>
      </div>

      {showForm && (
        <form className="card card-form form-grid" onSubmit={(e) => void handleSubmit(e)}>
          <div className="card-form-header">
            <h2 className="modal-title">
              {editingId ? 'Edit Workflow' : 'Create Workflow'}
            </h2>
            <button
              type="button"
              className="btn-icon"
              aria-label="Close workflow form"
              onClick={closeForm}
            >
              <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            </button>
          </div>

          {!editingId && (
            <div className="template-picker">
              <span className="template-picker-label">Start from a template</span>
              <div className="template-grid">
                {WORKFLOW_TEMPLATES.map((tpl) => {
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
                          <GitBranch size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        </span>
                        <span className="template-card-title">{tpl.name}</span>
                      </div>
                      <span className="template-card-tagline">{tpl.description}</span>
                      <div className="wf-template-chain-preview">
                        {tpl.steps.map((s) => s.agent).join(' → ')}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="form-row-2">
            <div className="field">
              <label className="field-label" htmlFor="wf-name">
                Workflow Name
              </label>
              <input
                id="wf-name"
                className="input"
                placeholder="e.g. Feature End-to-End"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                required
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="wf-lead">
                Lead Agent <span className="field-hint">(optional)</span>
              </label>
              {customLead ? (
                <div className="wf-agent-custom-row">
                  <input
                    id="wf-lead"
                    className="input input-mono"
                    placeholder="e.g. lead"
                    value={form.lead_agent}
                    onChange={(e) => setForm((f) => ({ ...f, lead_agent: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      setCustomLead(false);
                      setForm((f) => ({ ...f, lead_agent: '' }));
                    }}
                  >
                    List
                  </button>
                </div>
              ) : (
                <select
                  id="wf-lead"
                  className="select"
                  value={form.lead_agent}
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomLead(true);
                      return;
                    }
                    setForm((f) => ({ ...f, lead_agent: e.target.value }));
                  }}
                >
                  <option value="">None (no lead)</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.name}>
                      @{a.name}
                    </option>
                  ))}
                  {form.lead_agent && !agentNameSet.has(form.lead_agent.toLowerCase()) && (
                    <option value={form.lead_agent}>
                      @{form.lead_agent} (missing)
                    </option>
                  )}
                  <option value="__custom__">Custom agent name...</option>
                </select>
              )}
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="wf-desc">
              Description <span className="field-hint">(optional)</span>
            </label>
            <input
              id="wf-desc"
              className="input"
              placeholder="When should the team use this workflow?"
              value={form.description}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
            />
          </div>

          <div className="form-row-2">
            <div className="field">
              <label className="field-label" htmlFor="wf-max-loops">
                Max Loops
              </label>
              <input
                id="wf-max-loops"
                type="number"
                min={0}
                step={1}
                className="input input-mono"
                value={form.max_loops}
                onChange={(e) => setForm((f) => ({ ...f, max_loops: e.target.value }))}
              />
              <span className="field-hint">Maximum send-back iterations before halting.</span>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="wf-max-cost">
                Max Cost USD <span className="field-hint">(optional)</span>
              </label>
              <input
                id="wf-max-cost"
                type="number"
                min={0.01}
                step="0.01"
                className="input input-mono"
                placeholder="No limit"
                value={form.max_cost_usd}
                onChange={(e) => setForm((f) => ({ ...f, max_cost_usd: e.target.value }))}
              />
            </div>
          </div>

          <div className="wf-step-builder">
            <div className="wf-step-builder-header">
              <span className="field-label">Steps ({form.steps.length})</span>
              <button type="button" className="btn btn-sm" onClick={handleAddStep}>
                <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Add step
              </button>
            </div>

            <div className="wf-step-rows">
              {form.steps.map((step, index) => {
                const isCustom =
                  customStepRows[index] ||
                  (step.agent.trim().length > 0 &&
                    !agentNameSet.has(step.agent.trim().toLowerCase()) &&
                    agents.length > 0);
                const useInput = isCustom || agents.length === 0;

                return (
                  <div key={index} className="wf-step-row">
                    <div className="wf-step-row-top">
                      <span className="wf-step-index">{index + 1}</span>

                      {useInput ? (
                        <div className="wf-agent-custom-row wf-step-agent-field">
                          <input
                            className="input input-mono"
                            aria-label={`Step ${index + 1} agent name`}
                            placeholder="Agent name"
                            value={step.agent}
                            onChange={(e) =>
                              handleUpdateStep(index, { agent: e.target.value })
                            }
                            required
                          />
                          {agents.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={() => {
                                setCustomStepRows((prev) => ({ ...prev, [index]: false }));
                                handleUpdateStep(index, { agent: agents[0].name });
                              }}
                            >
                              List
                            </button>
                          )}
                        </div>
                      ) : (
                        <select
                          className="select wf-step-agent-field"
                          aria-label={`Step ${index + 1} agent`}
                          value={step.agent}
                          onChange={(e) => {
                            if (e.target.value === '__custom__') {
                              setCustomStepRows((prev) => ({ ...prev, [index]: true }));
                              return;
                            }
                            handleUpdateStep(index, { agent: e.target.value });
                          }}
                        >
                          {agents.map((a) => (
                            <option key={a.id} value={a.name}>
                              @{a.name}
                            </option>
                          ))}
                          <option value="__custom__">Custom agent name...</option>
                        </select>
                      )}

                      <select
                        className="select wf-step-gate-field"
                        aria-label={`Step ${index + 1} gate`}
                        value={step.gate}
                        onChange={(e) =>
                          handleUpdateStep(index, {
                            gate: e.target.value as WorkflowStepGate,
                          })
                        }
                      >
                        <option value="auto">Auto</option>
                        <option value="approval">Needs You</option>
                        <option value="lead">Lead</option>
                      </select>

                      <div className="wf-step-row-controls">
                        <button
                          type="button"
                          className="btn-icon"
                          aria-label={`Move step ${index + 1} up`}
                          title="Move up"
                          disabled={index === 0}
                          onClick={() => handleMoveStep(index, -1)}
                        >
                          <ArrowUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        </button>
                        <button
                          type="button"
                          className="btn-icon"
                          aria-label={`Move step ${index + 1} down`}
                          title="Move down"
                          disabled={index === form.steps.length - 1}
                          onClick={() => handleMoveStep(index, 1)}
                        >
                          <ArrowDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        </button>
                        <button
                          type="button"
                          className="btn-icon danger"
                          aria-label={`Remove step ${index + 1}`}
                          title="Remove step"
                          disabled={form.steps.length <= 1}
                          onClick={() => handleRemoveStep(index)}
                        >
                          <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        </button>
                      </div>
                    </div>

                    <input
                      className="input wf-step-instruction-input"
                      aria-label={`Step ${index + 1} instruction`}
                      placeholder="Optional step instruction for this agent..."
                      value={step.instruction ?? ''}
                      onChange={(e) =>
                        handleUpdateStep(index, { instruction: e.target.value })
                      }
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {formMissingAgents.length > 0 && (
            <div className="wf-missing-warning">
              <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              <span>
                Missing project {formMissingAgents.length === 1 ? 'agent' : 'agents'}:{' '}
                {formMissingAgents.map((n) => `@${n}`).join(', ')}
              </span>
            </div>
          )}

          <div className="form-actions">
            <button type="button" className="btn btn-ghost" onClick={closeForm} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
              {saving ? 'Saving...' : editingId ? 'Save Changes' : 'Create Workflow'}
            </button>
          </div>
        </form>
      )}

      {workflows.length > 0 && missingStarterTemplates.length > 0 && !showForm && (
        <div className="wf-starter-strip">
          <span className="wf-starter-strip-label">Starter templates</span>
          <div className="wf-starter-strip-items">
            {missingStarterTemplates.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="wf-starter-chip"
                onClick={() => openCreateForm(tpl)}
                disabled={addingStarters}
              >
                <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                {tpl.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {workflows.length === 0 ? (
        <div className="empty-templates-wrap">
          <div className="empty-state empty-state-compact">
            <div className="empty-state-icon">
              <GitBranch size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
            </div>
            <h3>No workflows yet</h3>
            <p>
              Add starter pipelines for common team handoffs, or build a custom reusable
              workflow.
            </p>
            <div className="empty-templates-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleAddStarters()}
                disabled={addingStarters}
              >
                {addingStarters ? (
                  <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                )}
                {addingStarters ? 'Adding Starter Workflows...' : 'Add Starter Workflows'}
              </button>
              {!showForm && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => openCreateForm()}
                  disabled={addingStarters}
                >
                  <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Create custom workflow
                </button>
              )}
            </div>
          </div>

          <div className="template-grid empty">
            {WORKFLOW_TEMPLATES.map((tpl) => {
              const missing = findMissingWorkflowAgents(tpl.steps, tpl.lead_agent, agents);
              return (
                <button
                  key={tpl.id}
                  type="button"
                  className="template-card quick-create"
                  onClick={() => openCreateForm(tpl)}
                  disabled={addingStarters}
                >
                  <div className="template-card-head">
                    <span className="template-card-icon">
                      <GitBranch size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    </span>
                    <span className="template-card-title">{tpl.name}</span>
                  </div>
                  <span className="template-card-tagline">{tpl.description}</span>
                  <div className="wf-chain">
                    {tpl.steps.map((step, idx) => (
                      <span key={`${tpl.id}-${idx}`} className="wf-chain-segment">
                        {idx > 0 && (
                          <ArrowRight
                            size={ICON_SIZE.xs}
                            strokeWidth={ICON_STROKE}
                            className="wf-chain-arrow"
                          />
                        )}
                        <span className="wf-step-pill">
                          <span className="wf-step-pill-agent">{step.agent}</span>
                          <span className={`wf-gate-badge gate-${step.gate}`}>
                            <GateIcon gate={step.gate} />
                            {gateLabel(step.gate)}
                          </span>
                        </span>
                      </span>
                    ))}
                  </div>
                  <div className="template-card-meta">
                    {tpl.lead_agent && (
                      <span className="wf-lead-badge">
                        <Users size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        Lead: @{tpl.lead_agent}
                      </span>
                    )}
                    <span className="template-card-limit">loops: {tpl.max_loops}</span>
                  </div>
                  {missing.length > 0 && (
                    <span className="wf-missing-inline">
                      <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Missing: {missing.map((m) => `@${m}`).join(', ')}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="wf-grid">
          {workflows.map((wf) => {
            const missing = findMissingWorkflowAgents(wf.steps, wf.lead_agent, agents);
            const isBusy = busyId === wf.id;

            return (
              <div key={wf.id} className="card wf-card">
                <div className="wf-card-header">
                  <div className="wf-card-title-group">
                    <span className="wf-card-icon">
                      <GitBranch size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    </span>
                    <h3 className="wf-card-title">{wf.name}</h3>
                  </div>
                  <div className="wf-card-limits">
                    <span className="hop-badge">loops: {wf.max_loops}</span>
                    {wf.max_cost_usd !== null && (
                      <span className="hop-badge">${wf.max_cost_usd.toFixed(2)}</span>
                    )}
                  </div>
                </div>

                {wf.description && <p className="wf-card-desc">{wf.description}</p>}

                <div className="wf-card-badges">
                  {wf.lead_agent && (
                    <span className="wf-lead-badge">
                      <Users size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Lead: @{wf.lead_agent}
                    </span>
                  )}
                  {missing.length > 0 && (
                    <span
                      className="wf-missing-badge"
                      title={`Create missing agents: ${missing.map((m) => `@${m}`).join(', ')}`}
                    >
                      <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Missing: {missing.map((m) => `@${m}`).join(', ')}
                    </span>
                  )}
                </div>

                <div className="wf-chain">
                  {wf.steps.map((step, idx) => (
                    <span key={`${wf.id}-${idx}`} className="wf-chain-segment">
                      {idx > 0 && (
                        <ArrowRight
                          size={ICON_SIZE.xs}
                          strokeWidth={ICON_STROKE}
                          className="wf-chain-arrow"
                        />
                      )}
                      <span
                        className={`wf-step-pill${
                          !agentNameSet.has(step.agent.trim().toLowerCase()) ? ' missing' : ''
                        }`}
                        title={step.instruction || undefined}
                      >
                        <AgentIcon name={step.agent} size={ICON_SIZE.xs} />
                        <span className="wf-step-pill-agent">{step.agent}</span>
                        <span className={`wf-gate-badge gate-${step.gate}`}>
                          <GateIcon gate={step.gate} />
                          {gateLabel(step.gate)}
                        </span>
                      </span>
                    </span>
                  ))}
                </div>

                <div className="wf-card-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => openEditForm(wf)}
                    disabled={isBusy}
                  >
                    <Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Edit
                  </button>
                  <button
                    type="button"
                    className="btn-icon danger push-right"
                    title={`Delete workflow "${wf.name}"`}
                    aria-label={`Delete workflow "${wf.name}"`}
                    onClick={() => void handleDelete(wf)}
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
    </div>
  );
}
