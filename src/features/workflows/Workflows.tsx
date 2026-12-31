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
  Repeat,
  Sparkles,
  Terminal,
  Trash2,
  UserCheck,
  X,
  Zap,
} from 'lucide-react';
import {
  createWorkflow,
  deleteWorkflow,
  updateWorkflow,
  type Agent,
  type Workflow,
  type WorkflowCommandOnFail,
  type WorkflowStepDef,
  type WorkflowStepGate,
  type WorkflowStepType,
} from '../../api';
import { AgentIcon, BobcoinIcon, ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { SelectDropdown } from '../../ui/SelectDropdown';
import {
  WORKFLOW_TEMPLATES,
  findMissingWorkflowAgents,
  type WorkflowTemplate,
} from './workflowTemplates';
import { isCommandStep, serializeWorkflowStepDef } from './workflowFlowchartUtils';
import { ConfirmDialog } from '../../ui/ConfirmDialog';

interface WorkflowsProps {
  projectId: string;
  workflows: Workflow[];
  agents: Agent[];
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

interface WorkflowStepDraft extends WorkflowStepDef {
  id: string;
  isCustom?: boolean;
}

interface WorkflowFormState {
  name: string;
  description: string;
  max_loops: string;
  max_cost_usd: string;
  steps: WorkflowStepDraft[];
}

const DEFAULT_STEP: WorkflowStepDef = {
  agent: 'engineer',
  instruction: '',
  gate: 'auto',
};

let stepDraftSeq = 0;

function makeStepDraft(step: WorkflowStepDef, isCustom = false): WorkflowStepDraft {
  stepDraftSeq += 1;
  const isCmd = isCommandStep(step);
  return {
    id: `wf-step-${stepDraftSeq}`,
    type: isCmd ? 'command' : 'agent',
    agent: step.agent || (isCmd ? 'verify' : ''),
    instruction: step.instruction ?? '',
    command: step.command ?? '',
    timeout_sec: step.timeout_sec,
    on_fail: step.on_fail ?? 'pause',
    save_artifact: step.save_artifact !== false,
    gate: step.gate,
    ephemeral: Boolean(step.ephemeral),
    role_prompt: step.role_prompt ?? '',
    fresh_session: Boolean(step.fresh_session),
    isCustom,
  };
}

function makeEmptyForm(agents: Agent[]): WorkflowFormState {
  const defaultAgent = agents[0]?.name ?? DEFAULT_STEP.agent;
  return {
    name: '',
    description: '',
    max_loops: '2',
    max_cost_usd: '',
    steps: [makeStepDraft({ agent: defaultAgent, instruction: '', gate: 'auto' })],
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
    default:
      return 'Auto';
  }
}

function GateIcon({ gate }: { gate: WorkflowStepGate }) {
  switch (gate) {
    case 'approval':
      return <UserCheck size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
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
    () => findMissingWorkflowAgents(form.steps, agents),
    [form.steps, agents]
  );

  const applyTemplate = (tpl: WorkflowTemplate) => {
    setSelectedTemplateId(tpl.id);
    setForm({
      name: tpl.name,
      description: tpl.description,
      max_loops: String(tpl.max_loops),
      max_cost_usd: tpl.max_cost_usd !== null ? String(tpl.max_cost_usd) : '',
      steps: tpl.steps.map((s) => makeStepDraft(s)),
    });
  };

  const openCreateForm = (template?: WorkflowTemplate) => {
    setEditingId(null);
    if (template) {
      applyTemplate(template);
    } else {
      setSelectedTemplateId(null);
      setForm(makeEmptyForm(agents));
    }
    setShowForm(true);
  };

  const openEditForm = (wf: Workflow) => {
    setEditingId(wf.id);
    setSelectedTemplateId(null);
    setForm({
      name: wf.name,
      description: wf.description,
      max_loops: String(wf.max_loops),
      max_cost_usd: wf.max_cost_usd !== null ? String(wf.max_cost_usd) : '',
      steps:
        wf.steps.length > 0
          ? wf.steps.map((s) => makeStepDraft(s))
          : [makeStepDraft({ ...DEFAULT_STEP, agent: agents[0]?.name ?? DEFAULT_STEP.agent })],
    });
    setShowForm(true);
  };

  const closeForm = () => {
    setShowForm(false);
    setEditingId(null);
    setSelectedTemplateId(null);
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
          max_loops: tpl.max_loops,
          max_cost_usd: tpl.max_cost_usd,
          steps: tpl.steps.map((s) => serializeWorkflowStepDef(s)),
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
      steps: [...prev.steps, makeStepDraft({ agent: nextAgent, instruction: '', gate: 'auto' })],
    }));
  };

  const handleUpdateStep = (stepId: string, patch: Partial<WorkflowStepDraft>) => {
    setForm((prev) => ({
      ...prev,
      steps: prev.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s)),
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
  };

  const handleRemoveStep = (stepId: string) => {
    setForm((prev) => {
      if (prev.steps.length <= 1) return prev;
      return { ...prev, steps: prev.steps.filter((s) => s.id !== stepId) };
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const name = form.name.trim();
    const cleanSteps: WorkflowStepDef[] = form.steps
      .map((s) => serializeWorkflowStepDef(s))
      .filter((s) =>
        isCommandStep(s) ? Boolean(s.command?.trim()) : s.agent.length > 0
      );

    if (!name || cleanSteps.length === 0) return;

    const payload = {
      name,
      description: form.description.trim(),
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

  const [pendingDeleteWf, setPendingDeleteWf] = useState<Workflow | null>(null);

  const handleConfirmDelete = async () => {
    if (!pendingDeleteWf) return;
    const wf = pendingDeleteWf;
    setBusyId(wf.id);
    try {
      await deleteWorkflow(wf.id);
      if (editingId === wf.id) {
        closeForm();
      }
      setPendingDeleteWf(null);
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyId(null);
    }
  };

  const canSubmit =
    form.name.trim().length > 0 &&
    form.steps.length > 0 &&
    form.steps.every((s) =>
      isCommandStep(s) ? Boolean(s.command?.trim()) : s.agent.trim().length > 0
    ) &&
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
              disabled={saving}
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
                        {tpl.steps
                          .map((s) => (isCommandStep(s) ? `⌘${s.agent || 'verify'}` : s.agent))
                          .join(' → ')}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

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
                Max Cost (Bobcoins) <span className="field-hint">(optional)</span>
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
                const isCmd = isCommandStep(step);
                const isEphemeral = !isCmd && Boolean(step.ephemeral);
                const isCustom =
                  !isCmd &&
                  (Boolean(step.isCustom) ||
                    (step.agent.trim().length > 0 &&
                      !agentNameSet.has(step.agent.trim().toLowerCase()) &&
                      agents.length > 0));
                const useInput = isCmd || isEphemeral || isCustom || agents.length === 0;

                return (
                  <div key={step.id} className="wf-step-row">
                    <div className="wf-step-row-top">
                      <span className="wf-step-index">{index + 1}</span>

                      <SelectDropdown
                        className="wf-step-type-field"
                        ariaLabel={`Step ${index + 1} type`}
                        value={isCmd ? 'command' : 'agent'}
                        options={[
                          { value: 'agent', label: 'Agent' },
                          { value: 'command', label: 'Command' },
                        ]}
                        onChange={(nextType) => {
                          const t = nextType as WorkflowStepType;
                          if (t === 'command') {
                            handleUpdateStep(step.id, {
                              type: 'command',
                              agent:
                                !step.agent.trim() || agentNameSet.has(step.agent.trim().toLowerCase())
                                  ? 'verify'
                                  : step.agent,
                              on_fail: step.on_fail ?? 'pause',
                              save_artifact: step.save_artifact !== false,
                              ephemeral: false,
                              fresh_session: false,
                              role_prompt: '',
                            });
                          } else {
                            handleUpdateStep(step.id, {
                              type: 'agent',
                              agent: agents[0]?.name ?? 'engineer',
                              isCustom: false,
                            });
                          }
                        }}
                      />

                      {useInput ? (
                        <div className="wf-agent-custom-row wf-step-agent-field">
                          <input
                            className="input input-mono"
                            aria-label={
                              isCmd
                                ? `Step ${index + 1} command label`
                                : `Step ${index + 1} agent name`
                            }
                            placeholder={
                              isCmd
                                ? 'verify'
                                : isEphemeral
                                  ? 'e.g. research-pass / security-audit'
                                  : 'Agent name'
                            }
                            value={step.agent}
                            onChange={(e) =>
                              handleUpdateStep(step.id, { agent: e.target.value })
                            }
                            required={!isCmd}
                          />
                          {!isCmd && !isEphemeral && agents.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={() =>
                                handleUpdateStep(step.id, {
                                  isCustom: false,
                                  agent: agents[0].name,
                                })
                              }
                            >
                              List
                            </button>
                          )}
                        </div>
                      ) : (
                        <SelectDropdown
                          className="wf-step-agent-field"
                          ariaLabel={`Step ${index + 1} agent`}
                          value={step.agent}
                          options={[
                            ...agents.map((a) => ({ value: a.name, label: `@${a.name}` })),
                            { value: '__custom__', label: 'Custom agent name…' },
                          ]}
                          onChange={(nextVal) => {
                            if (nextVal === '__custom__') {
                              handleUpdateStep(step.id, { isCustom: true });
                              return;
                            }
                            handleUpdateStep(step.id, { agent: nextVal });
                          }}
                        />
                      )}

                      <SelectDropdown
                        className="wf-step-gate-field"
                        ariaLabel={`Step ${index + 1} gate`}
                        value={step.gate}
                        options={[
                          { value: 'auto', label: 'Auto' },
                          { value: 'approval', label: 'Needs You' },
                        ]}
                        onChange={(nextGate) =>
                          handleUpdateStep(step.id, {
                            gate: nextGate as WorkflowStepGate,
                          })
                        }
                      />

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
                          onClick={() => handleRemoveStep(step.id)}
                        >
                          <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        </button>
                      </div>
                    </div>

                    {isCmd ? (
                      <div className="wf-cmd-fields">
                        <input
                          className="input wf-cmd-input"
                          aria-label={`Step ${index + 1} shell command`}
                          placeholder="e.g. npm test && npm run build"
                          value={step.command ?? ''}
                          onChange={(e) =>
                            handleUpdateStep(step.id, { command: e.target.value })
                          }
                          required
                        />
                        <div className="wf-step-options-row">
                          <SelectDropdown
                            className="wf-step-onfail-field"
                            ariaLabel={`Step ${index + 1} on failure`}
                            value={step.on_fail ?? 'pause'}
                            options={[
                              { value: 'pause', label: 'On fail: Pause workflow' },
                              { value: 'send_back', label: 'On fail: Loop back to agent' },
                            ]}
                            onChange={(val) =>
                              handleUpdateStep(step.id, {
                                on_fail: val as WorkflowCommandOnFail,
                              })
                            }
                          />
                          <label className="wf-inline-num-label">
                            <span>Timeout (s)</span>
                            <input
                              type="number"
                              min={5}
                              max={3600}
                              step={1}
                              placeholder="300"
                              className="input input-mono wf-num-input"
                              aria-label={`Step ${index + 1} timeout seconds`}
                              value={step.timeout_sec ?? ''}
                              onChange={(e) => {
                                const raw = e.target.value.trim();
                                const parsed = raw ? Number.parseInt(raw, 10) : undefined;
                                handleUpdateStep(step.id, {
                                  timeout_sec:
                                    parsed !== undefined && Number.isFinite(parsed)
                                      ? parsed
                                      : undefined,
                                });
                              }}
                            />
                          </label>
                          <label className="checkbox-row wf-step-option-toggle">
                            <input
                              type="checkbox"
                              checked={step.save_artifact !== false}
                              onChange={(e) =>
                                handleUpdateStep(step.id, { save_artifact: e.target.checked })
                              }
                            />
                            <span>Save Proof-of-Work artifact</span>
                          </label>
                        </div>
                      </div>
                    ) : null}

                    <input
                      className="input wf-step-instruction-input"
                      aria-label={`Step ${index + 1} instruction`}
                      placeholder={
                        isCmd
                          ? 'Optional notes/label for this verification step...'
                          : 'Optional step instruction for this agent...'
                      }
                      value={step.instruction ?? ''}
                      onChange={(e) =>
                        handleUpdateStep(step.id, { instruction: e.target.value })
                      }
                    />

                    {!isCmd && (
                      <>
                        <div className="wf-step-options-row">
                          <label className="checkbox-row wf-step-option-toggle">
                            <input
                              type="checkbox"
                              checked={isEphemeral}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                handleUpdateStep(step.id, {
                                  ephemeral: checked,
                                  ...(checked ? { fresh_session: false } : {}),
                                });
                              }}
                            />
                            <span>Fresh (0-context)</span>
                          </label>
                          {!isEphemeral && (
                            <label className="checkbox-row wf-step-option-toggle">
                              <input
                                type="checkbox"
                                checked={Boolean(step.fresh_session)}
                                onChange={(e) =>
                                  handleUpdateStep(step.id, { fresh_session: e.target.checked })
                                }
                              />
                              <span>Fresh session</span>
                            </label>
                          )}
                        </div>

                        {isEphemeral && (
                          <textarea
                            className="textarea wf-step-role-prompt-input"
                            rows={2}
                            aria-label={`Step ${index + 1} ephemeral role prompt`}
                            placeholder="Optional role prompt for this zero-context session..."
                            value={step.role_prompt ?? ''}
                            onChange={(e) =>
                              handleUpdateStep(step.id, { role_prompt: e.target.value })
                            }
                          />
                        )}
                      </>
                    )}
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
              {saving && <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />}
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
              const missing = findMissingWorkflowAgents(tpl.steps, agents);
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
                    {tpl.steps.map((step, idx) => {
                      const isCmd = isCommandStep(step);
                      return (
                        <span key={`${tpl.id}-${idx}`} className="wf-chain-segment">
                          {idx > 0 && (
                            <ArrowRight
                              size={ICON_SIZE.xs}
                              strokeWidth={ICON_STROKE}
                              className="wf-chain-arrow"
                            />
                          )}
                          <span
                            className={`wf-step-pill${isCmd ? ' is-command' : ''}`}
                            title={isCmd ? step.command : step.instruction || undefined}
                          >
                            {isCmd && (
                              <span className="wf-cmd-badge">
                                <Terminal size={10} strokeWidth={ICON_STROKE} />
                                CMD
                              </span>
                            )}
                            <span className="wf-step-pill-agent">{step.agent}</span>
                            {isCmd && step.on_fail === 'send_back' && (
                              <span className="wf-autoloop-badge">
                                <Repeat size={10} strokeWidth={ICON_STROKE} />
                                auto-loop
                              </span>
                            )}
                            <span className={`wf-gate-badge gate-${step.gate}`}>
                              <GateIcon gate={step.gate} />
                              {gateLabel(step.gate)}
                            </span>
                          </span>
                        </span>
                      );
                    })}
                  </div>
                  <div className="template-card-meta">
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
            const missing = findMissingWorkflowAgents(wf.steps, agents);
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
                      <span className="hop-badge bobcoin-amount" title="Max cost (Bobcoins)">
                        <BobcoinIcon size={ICON_SIZE.xs} />
                        {wf.max_cost_usd.toFixed(2)}
                      </span>
                    )}
                  </div>
                </div>

                {wf.description && <p className="wf-card-desc">{wf.description}</p>}

                <div className="wf-card-badges">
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
                  {wf.steps.map((step, idx) => {
                    const isCmd = isCommandStep(step);
                    return (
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
                            isCmd
                              ? ' is-command'
                              : !step.ephemeral && !agentNameSet.has(step.agent.trim().toLowerCase())
                                ? ' missing'
                                : ''
                          }`}
                          title={isCmd ? step.command || step.instruction : step.instruction || undefined}
                        >
                          {isCmd ? (
                            <span className="wf-cmd-badge">
                              <Terminal size={10} strokeWidth={ICON_STROKE} />
                              CMD
                            </span>
                          ) : (
                            <AgentIcon name={step.agent} size={ICON_SIZE.xs} />
                          )}
                          <span className="wf-step-pill-agent">{step.agent}</span>
                          {isCmd && step.on_fail === 'send_back' && (
                            <span
                              className="wf-autoloop-badge"
                              title="Loops back to previous agent on failure"
                            >
                              <Repeat size={10} strokeWidth={ICON_STROKE} />
                              auto-loop
                            </span>
                          )}
                          {!isCmd && step.ephemeral ? (
                            <span className="wf-ephemeral-badge" title="Zero-context ephemeral step">
                              0-context
                            </span>
                          ) : !isCmd && step.fresh_session ? (
                            <span className="wf-ephemeral-badge" title="Runs in a fresh session">
                              fresh
                            </span>
                          ) : null}
                          <span className={`wf-gate-badge gate-${step.gate}`}>
                            <GateIcon gate={step.gate} />
                            {gateLabel(step.gate)}
                          </span>
                        </span>
                      </span>
                    );
                  })}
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
                    onClick={() => setPendingDeleteWf(wf)}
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
        open={pendingDeleteWf !== null}
        title={pendingDeleteWf ? `Delete "${pendingDeleteWf.name}"?` : 'Delete workflow?'}
        description={
          pendingDeleteWf
            ? `Delete shared workflow "${pendingDeleteWf.name}"? Tasks already using it will keep their snapshot.`
            : ''
        }
        confirmLabel="Delete"
        variant="danger"
        busy={pendingDeleteWf !== null && busyId === pendingDeleteWf.id}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!pendingDeleteWf || busyId !== pendingDeleteWf.id) {
            setPendingDeleteWf(null);
          }
        }}
      />
    </div>
  );
}
