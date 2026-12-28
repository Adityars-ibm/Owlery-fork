import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  FastForward,
  FileText,
  GitBranch,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  SkipForward,
  Trash2,
  Unlink,
  UserCheck,
  Users,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  advanceTaskWorkflow,
  attachTaskWorkflow,
  completeTaskWorkflow,
  detachTaskWorkflow,
  pauseTaskWorkflow,
  resumeTaskWorkflow,
  skipTaskWorkflowStep,
  startTaskWorkflow,
  updateTask,
  type Agent,
  type Task,
  type TaskWorkflow,
  type TaskWorkflowStatus,
  type TaskWorkflowStepStatus,
  type Workflow,
  type WorkflowStepDef,
  type WorkflowStepGate,
} from './api';
import { AgentIcon, ICON_SIZE, ICON_STROKE } from './icons';
import { Markdown } from './Markdown';
import { findMissingWorkflowAgents } from './workflowTemplates';

interface WorkflowStepperProps {
  task: Task;
  agents: Agent[];
  workflows: Workflow[];
  onTaskUpdated: (task: Task) => void;
  onWorkflowUpdated: (wf: TaskWorkflow | null) => void;
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

type AttachMode = 'saved' | 'custom';

interface CustomStepDraft extends WorkflowStepDef {
  id: string;
}

let customStepSeq = 0;

function makeCustomStep(agent: string): CustomStepDraft {
  customStepSeq += 1;
  return {
    id: `custom-wf-step-${customStepSeq}`,
    agent,
    instruction: '',
    gate: 'auto',
  };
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

function statusLabel(status: TaskWorkflowStatus): string {
  switch (status) {
    case 'waiting_approval':
      return 'Waiting Approval';
    case 'waiting_lead':
      return 'Waiting Lead';
    default:
      return status.charAt(0).toUpperCase() + status.slice(1);
  }
}

function statusBadgeClass(status: TaskWorkflowStatus): string {
  switch (status) {
    case 'running':
      return 'badge-running';
    case 'paused':
    case 'waiting_approval':
    case 'waiting_lead':
      return 'badge-warning';
    case 'completed':
      return 'badge-completed';
    case 'failed':
      return 'badge-failed';
    case 'cancelled':
      return 'badge-cancelled';
    default:
      return 'badge-idle';
  }
}

function StepStatusIcon({ status }: { status: TaskWorkflowStepStatus }) {
  switch (status) {
    case 'running':
      return <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />;
    case 'completed':
      return <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    case 'failed':
      return <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    case 'waiting_approval':
      return <UserCheck size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    case 'waiting_lead':
      return <Users size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    case 'skipped':
      return <FastForward size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    default:
      return <Circle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
  }
}

function GateIcon({ gate }: { gate: WorkflowStepGate }) {
  switch (gate) {
    case 'approval':
      return <UserCheck size={10} strokeWidth={ICON_STROKE} />;
    case 'lead':
      return <Users size={10} strokeWidth={ICON_STROKE} />;
    default:
      return <Zap size={10} strokeWidth={ICON_STROKE} />;
  }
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

function truncatePreview(text: string): string {
  const firstLine = text.replace(/\s+/g, ' ').trim();
  return firstLine.length > 140 ? `${firstLine.slice(0, 140)}…` : firstLine;
}

export function WorkflowStepper({
  task,
  agents,
  workflows,
  onTaskUpdated,
  onWorkflowUpdated,
  onRefresh,
  onError,
}: WorkflowStepperProps) {
  const isDone = task.status === 'done';
  const workflow = task.workflow ?? null;

  // Task Scope state
  const [scopeOpen, setScopeOpen] = useState(false);
  const [scopeEditing, setScopeEditing] = useState(false);
  const [scopeDraft, setScopeDraft] = useState(task.scope ?? '');
  const [savingScope, setSavingScope] = useState(false);

  // Workflow action busy state
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Inline Attach Workflow panel state
  const [showAttach, setShowAttach] = useState(false);
  const [attachMode, setAttachMode] = useState<AttachMode>(
    workflows.length > 0 ? 'saved' : 'custom'
  );
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>(workflows[0]?.id ?? '');
  const [customName, setCustomName] = useState('');
  const [customLead, setCustomLead] = useState('');
  const [customMaxLoops, setCustomMaxLoops] = useState('2');
  const [customMaxCost, setCustomMaxCost] = useState('');
  const [saveAsTemplate, setSaveAsTemplate] = useState(false);
  const [customSteps, setCustomSteps] = useState<CustomStepDraft[]>(() => [
    makeCustomStep(agents[0]?.name ?? 'builder'),
  ]);
  const [attaching, setAttaching] = useState(false);

  // Sync scope draft when switching tasks or when external update arrives while not editing
  useEffect(() => {
    setScopeOpen(false);
    setScopeEditing(false);
    setScopeDraft(task.scope ?? '');
    setShowAttach(false);
  }, [task.id]);

  useEffect(() => {
    if (!scopeEditing) {
      setScopeDraft(task.scope ?? '');
    }
  }, [task.scope, scopeEditing]);

  useEffect(() => {
    if (workflows.length > 0 && !workflows.some((w) => w.id === selectedWorkflowId)) {
      setSelectedWorkflowId(workflows[0].id);
    }
  }, [workflows, selectedWorkflowId]);

  const knownAgentNames = useMemo(
    () => new Set(agents.map((a) => a.name.toLowerCase())),
    [agents]
  );

  const selectedWorkflow = useMemo(
    () => workflows.find((w) => w.id === selectedWorkflowId) ?? null,
    [workflows, selectedWorkflowId]
  );

  const attachedMissingAgents = useMemo(() => {
    if (!workflow) return [];
    return findMissingWorkflowAgents(workflow.steps, workflow.lead_agent, agents);
  }, [workflow, agents]);

  const selectedMissingAgents = useMemo(() => {
    if (!selectedWorkflow) return [];
    return findMissingWorkflowAgents(
      selectedWorkflow.steps,
      selectedWorkflow.lead_agent,
      agents
    );
  }, [selectedWorkflow, agents]);

  const customMissingAgents = useMemo(
    () => findMissingWorkflowAgents(customSteps, customLead || null, agents),
    [customSteps, customLead, agents]
  );

  const handleSaveScope = async () => {
    setSavingScope(true);
    try {
      const updated = await updateTask(task.id, { scope: scopeDraft });
      onTaskUpdated(updated);
      setScopeEditing(false);
      if (!updated.scope.trim()) {
        setScopeOpen(false);
      }
    } catch (err) {
      onError(err);
    } finally {
      setSavingScope(false);
    }
  };

  const handleCancelScope = () => {
    setScopeDraft(task.scope ?? '');
    setScopeEditing(false);
    if (!(task.scope ?? '').trim()) {
      setScopeOpen(false);
    }
  };

  const runWorkflowAction = async (
    key: string,
    fn: () => Promise<TaskWorkflow>
  ) => {
    setBusyAction(key);
    try {
      const updated = await fn();
      onWorkflowUpdated(updated);
    } catch (err) {
      onError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDetach = async () => {
    if (!workflow) return;
    const confirmed = window.confirm(
      `Detach workflow "${workflow.name}" from this task?`
    );
    if (!confirmed) return;

    setBusyAction('detach');
    try {
      await detachTaskWorkflow(task.id);
      onWorkflowUpdated(null);
    } catch (err) {
      onError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const openAttachPanel = () => {
    setAttachMode(workflows.length > 0 ? 'saved' : 'custom');
    setSelectedWorkflowId(workflows[0]?.id ?? '');
    setCustomName('');
    setCustomLead('');
    setCustomMaxLoops('2');
    setCustomMaxCost('');
    setSaveAsTemplate(false);
    setCustomSteps([makeCustomStep(agents[0]?.name ?? 'builder')]);
    setShowAttach(true);
  };

  const handleAddCustomStep = () => {
    setCustomSteps((prev) => [...prev, makeCustomStep(agents[0]?.name ?? 'builder')]);
  };

  const handleUpdateCustomStep = (stepId: string, patch: Partial<WorkflowStepDef>) => {
    setCustomSteps((prev) =>
      prev.map((s) => (s.id === stepId ? { ...s, ...patch } : s))
    );
  };

  const handleMoveCustomStep = (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= customSteps.length) return;
    setCustomSteps((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const handleRemoveCustomStep = (stepId: string) => {
    setCustomSteps((prev) =>
      prev.length <= 1 ? prev : prev.filter((s) => s.id !== stepId)
    );
  };

  const handleAttach = async (autoStart: boolean) => {
    if (attaching) return;

    setAttaching(true);
    try {
      let wf: TaskWorkflow;
      if (attachMode === 'saved') {
        if (!selectedWorkflowId) return;
        wf = await attachTaskWorkflow(task.id, {
          workflow_id: selectedWorkflowId,
          auto_start: autoStart,
        });
      } else {
        const cleanSteps: WorkflowStepDef[] = customSteps
          .map((s) => ({
            agent: s.agent.trim(),
            gate: s.gate,
            ...(s.instruction?.trim() ? { instruction: s.instruction.trim() } : {}),
          }))
          .filter((s) => s.agent.length > 0);
        if (cleanSteps.length === 0) return;

        const trimmedName = customName.trim();
        if (saveAsTemplate && !trimmedName) {
          onError(new Error('Enter a workflow name to save it as a shared project workflow.'));
          return;
        }

        wf = await attachTaskWorkflow(task.id, {
          name: trimmedName || 'Custom Workflow',
          lead_agent: customLead.trim() || null,
          max_loops: parseMaxLoops(customMaxLoops),
          max_cost_usd: parseOptionalFloat(customMaxCost),
          steps: cleanSteps,
          save_as_template: saveAsTemplate,
          auto_start: autoStart,
        });
      }

      onWorkflowUpdated(wf);
      setShowAttach(false);
      if (attachMode === 'custom' && saveAsTemplate) {
        onRefresh();
      }
    } catch (err) {
      onError(err);
    } finally {
      setAttaching(false);
    }
  };

  const hasScope = Boolean((task.scope ?? '').trim());
  const missingTemplateName =
    attachMode === 'custom' && saveAsTemplate && customName.trim().length === 0;
  const canAttachSaved = attachMode === 'saved' && Boolean(selectedWorkflowId);
  const canAttachCustom =
    attachMode === 'custom' &&
    customSteps.some((s) => s.agent.trim().length > 0) &&
    !missingTemplateName;
  const canSubmitAttach = !attaching && (canAttachSaved || canAttachCustom);

  const showAny = hasScope || workflow !== null || !isDone;
  if (!showAny) return null;

  return (
    <div className="wf-room-bar">
      {/* (a) Compact collapsible Task Scope row */}
      {(hasScope || !isDone) && (
        <div className="wf-scope-wrap">
          {!scopeOpen ? (
            hasScope ? (
              <div className="wf-scope-row">
                <button
                  type="button"
                  className="wf-scope-toggle"
                  onClick={() => setScopeOpen(true)}
                  aria-expanded={false}
                >
                  <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <FileText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span className="wf-scope-label">Scope</span>
                  <span className="wf-scope-preview">{truncatePreview(task.scope)}</span>
                </button>
                {!isDone && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost wf-scope-edit-btn"
                    onClick={() => {
                      setScopeOpen(true);
                      setScopeEditing(true);
                    }}
                  >
                    <Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Edit
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                className="wf-inline-trigger"
                onClick={() => {
                  setScopeOpen(true);
                  setScopeEditing(true);
                }}
              >
                <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Add scope
              </button>
            )
          ) : (
            <div className="wf-scope-panel">
              <div className="wf-scope-panel-header">
                <button
                  type="button"
                  className="wf-scope-toggle"
                  onClick={() => {
                    if (scopeEditing) {
                      handleCancelScope();
                    } else {
                      setScopeOpen(false);
                    }
                  }}
                  aria-expanded={true}
                >
                  <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <FileText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span className="wf-scope-label">Task Scope</span>
                </button>
                {!scopeEditing && !isDone && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setScopeEditing(true)}
                  >
                    <Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Edit
                  </button>
                )}
              </div>

              {scopeEditing ? (
                <div className="wf-scope-editor">
                  <textarea
                    className="textarea textarea-mono wf-scope-textarea"
                    placeholder="Goals, constraints, acceptance criteria (Markdown supported)..."
                    value={scopeDraft}
                    onChange={(e) => setScopeDraft(e.target.value)}
                    autoFocus
                  />
                  <div className="form-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={handleCancelScope}
                      disabled={savingScope}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => void handleSaveScope()}
                      disabled={savingScope}
                    >
                      {savingScope ? (
                        <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                      ) : (
                        <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      )}
                      Save
                    </button>
                  </div>
                </div>
              ) : (
                <div className="wf-scope-content">
                  <Markdown content={task.scope} knownAgentNames={knownAgentNames} />
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* (b) Attached Workflow Pipeline Stepper */}
      {workflow ? (
        <div className="wf-stepper">
          <div className="wf-stepper-top">
            <div className="wf-stepper-meta">
              <span className="wf-stepper-name">
                <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                {workflow.name}
              </span>
              <span className={`badge badge-status ${statusBadgeClass(workflow.status)}`}>
                {workflow.status === 'running' ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : workflow.status === 'waiting_approval' ||
                  workflow.status === 'waiting_lead' ? (
                  <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                ) : (
                  <span className="dot" />
                )}
                {statusLabel(workflow.status)}
              </span>
              {workflow.lead_agent && (
                <span className="wf-lead-badge">
                  <Users size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  Lead: @{workflow.lead_agent}
                </span>
              )}
              <span className="hop-badge">
                loops {workflow.loop_count}/{workflow.max_loops}
              </span>
              {workflow.max_cost_usd !== null && (
                <span className="hop-badge">cap ${workflow.max_cost_usd.toFixed(2)}</span>
              )}
            </div>

            {!isDone && (
              <div className="wf-stepper-actions">
                {workflow.status === 'idle' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runWorkflowAction('start', () => startTaskWorkflow(task.id))
                    }
                  >
                    {busyAction === 'start' ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Start
                  </button>
                )}

                {workflow.status === 'running' && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runWorkflowAction('pause', () => pauseTaskWorkflow(task.id))
                    }
                  >
                    {busyAction === 'pause' ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Pause size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Pause
                  </button>
                )}

                {(workflow.status === 'paused' || workflow.status === 'failed') && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runWorkflowAction('resume', () => resumeTaskWorkflow(task.id))
                    }
                  >
                    {busyAction === 'resume' ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Resume
                  </button>
                )}

                {(workflow.status === 'waiting_approval' ||
                  workflow.status === 'waiting_lead' ||
                  workflow.status === 'paused') && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runWorkflowAction('advance', () => advanceTaskWorkflow(task.id))
                    }
                  >
                    {busyAction === 'advance' ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Advance
                  </button>
                )}

                {(workflow.status === 'running' ||
                  workflow.status === 'waiting_approval' ||
                  workflow.status === 'waiting_lead' ||
                  workflow.status === 'paused') && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runWorkflowAction('skip', () => skipTaskWorkflowStep(task.id))
                    }
                  >
                    {busyAction === 'skip' ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <SkipForward size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Skip
                  </button>
                )}

                {workflow.status === 'waiting_lead' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runWorkflowAction('complete', () => completeTaskWorkflow(task.id))
                    }
                  >
                    {busyAction === 'complete' ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Complete
                  </button>
                )}

                <button
                  type="button"
                  className="btn btn-sm btn-ghost wf-detach-btn"
                  disabled={busyAction !== null}
                  onClick={() => void handleDetach()}
                  title="Detach workflow from task"
                >
                  {busyAction === 'detach' ? (
                    <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <Unlink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                  Detach
                </button>
              </div>
            )}
          </div>

          <div className="wf-stepper-steps">
            {workflow.steps.map((step, idx) => {
              const isCurrent =
                idx === workflow.current_step_index &&
                workflow.status !== 'completed' &&
                workflow.status !== 'cancelled';
              const tooltipParts: string[] = [];
              if (step.instruction) tooltipParts.push(`Instruction: ${step.instruction}`);
              if (step.summary) tooltipParts.push(`Summary: ${step.summary}`);
              if (step.attempts > 0) tooltipParts.push(`Attempts: ${step.attempts}`);

              return (
                <div key={`${workflow.id}-step-${idx}`} className="wf-stepper-segment">
                  {idx > 0 && (
                    <ArrowRight
                      size={ICON_SIZE.xs}
                      strokeWidth={ICON_STROKE}
                      className="wf-chain-arrow"
                    />
                  )}
                  <div
                    className={`wf-step-chip status-${step.status}${isCurrent ? ' current' : ''}`}
                    title={tooltipParts.length > 0 ? tooltipParts.join('\n') : undefined}
                  >
                    <span className="wf-step-chip-status">
                      <StepStatusIcon status={step.status} />
                    </span>
                    <AgentIcon name={step.agent} size={ICON_SIZE.xs} />
                    <span className="wf-step-chip-agent">{step.agent}</span>
                    <span className={`wf-step-chip-gate gate-${step.gate}`}>
                      <GateIcon gate={step.gate} />
                      {gateLabel(step.gate)}
                    </span>
                    {step.attempts > 1 && (
                      <span className="wf-step-chip-attempts">×{step.attempts}</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {workflow.last_error &&
            (workflow.status === 'paused' || workflow.status === 'failed') && (
              <div className="wf-error-banner">
                <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                <span>{workflow.last_error}</span>
              </div>
            )}

          {attachedMissingAgents.length > 0 && (
            <div className="wf-missing-inline">
              <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              <span>
                Missing project {attachedMissingAgents.length === 1 ? 'agent' : 'agents'}:{' '}
                {attachedMissingAgents.map((n) => `@${n}`).join(', ')}
              </span>
            </div>
          )}
        </div>
      ) : (
        /* (c) No workflow attached & task is open */
        !isDone && (
          <div className="wf-attach-wrap">
            {!showAttach ? (
              <button
                type="button"
                className="wf-inline-trigger"
                onClick={openAttachPanel}
              >
                <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Attach Workflow
              </button>
            ) : (
              <div className="wf-attach-panel">
                <div className="wf-attach-header">
                  <div className="wf-attach-tabs">
                    <button
                      type="button"
                      className={`filter-pill filter-pill-raw${
                        attachMode === 'saved' ? ' active' : ''
                      }`}
                      onClick={() => setAttachMode('saved')}
                      disabled={workflows.length === 0}
                    >
                      Saved Workflow
                    </button>
                    <button
                      type="button"
                      className={`filter-pill filter-pill-raw${
                        attachMode === 'custom' ? ' active' : ''
                      }`}
                      onClick={() => setAttachMode('custom')}
                    >
                      Custom Row
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn-icon"
                    aria-label="Close attach workflow panel"
                    onClick={() => setShowAttach(false)}
                  >
                    <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  </button>
                </div>

                {attachMode === 'saved' ? (
                  <div className="wf-attach-body">
                    <select
                      className="select"
                      aria-label="Select saved workflow"
                      value={selectedWorkflowId}
                      onChange={(e) => setSelectedWorkflowId(e.target.value)}
                    >
                      {workflows.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name}
                        </option>
                      ))}
                    </select>

                    {selectedWorkflow && (
                      <div className="wf-attach-preview">
                        <div className="wf-chain">
                          {selectedWorkflow.steps.map((step, idx) => (
                            <span key={`${selectedWorkflow.id}-${idx}`} className="wf-chain-segment">
                              {idx > 0 && (
                                <ArrowRight
                                  size={ICON_SIZE.xs}
                                  strokeWidth={ICON_STROKE}
                                  className="wf-chain-arrow"
                                />
                              )}
                              <span className="wf-step-pill">
                                <AgentIcon name={step.agent} size={ICON_SIZE.xs} />
                                <span className="wf-step-pill-agent">{step.agent}</span>
                                <span className={`wf-gate-badge gate-${step.gate}`}>
                                  {gateLabel(step.gate)}
                                </span>
                              </span>
                            </span>
                          ))}
                        </div>
                        <div className="wf-card-badges">
                          {selectedWorkflow.lead_agent && (
                            <span className="wf-lead-badge">
                              <Users size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              Lead: @{selectedWorkflow.lead_agent}
                            </span>
                          )}
                          <span className="hop-badge">loops: {selectedWorkflow.max_loops}</span>
                          {selectedWorkflow.max_cost_usd !== null && (
                            <span className="hop-badge">
                              ${selectedWorkflow.max_cost_usd.toFixed(2)}
                            </span>
                          )}
                        </div>
                        {selectedMissingAgents.length > 0 && (
                          <div className="wf-missing-warning">
                            <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                            <span>
                              Missing project agents:{' '}
                              {selectedMissingAgents.map((n) => `@${n}`).join(', ')}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="wf-attach-body">
                    <div className="form-row-2">
                      <input
                        className="input"
                        placeholder={
                          saveAsTemplate
                            ? 'Workflow name (required to save)'
                            : 'Workflow name (e.g. Quick Bugfix)'
                        }
                        aria-invalid={missingTemplateName}
                        value={customName}
                        onChange={(e) => setCustomName(e.target.value)}
                      />
                      <select
                        className="select"
                        aria-label="Lead agent"
                        value={customLead}
                        onChange={(e) => setCustomLead(e.target.value)}
                      >
                        <option value="">No Lead agent</option>
                        {agents.map((a) => (
                          <option key={a.id} value={a.name}>
                            Lead: @{a.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="wf-step-rows">
                      {customSteps.map((step, idx) => (
                        <div key={step.id} className="wf-step-row compact">
                          <div className="wf-step-row-top">
                            <span className="wf-step-index">{idx + 1}</span>
                            {agents.length > 0 ? (
                              <select
                                className="select wf-step-agent-field"
                                aria-label={`Custom step ${idx + 1} agent`}
                                value={step.agent}
                                onChange={(e) =>
                                  handleUpdateCustomStep(step.id, { agent: e.target.value })
                                }
                              >
                                {agents.map((a) => (
                                  <option key={a.id} value={a.name}>
                                    @{a.name}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                className="input input-mono wf-step-agent-field"
                                aria-label={`Custom step ${idx + 1} agent name`}
                                placeholder="Agent name"
                                value={step.agent}
                                onChange={(e) =>
                                  handleUpdateCustomStep(step.id, { agent: e.target.value })
                                }
                              />
                            )}
                            <select
                              className="select wf-step-gate-field"
                              aria-label={`Custom step ${idx + 1} gate`}
                              value={step.gate}
                              onChange={(e) =>
                                handleUpdateCustomStep(step.id, {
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
                                disabled={idx === 0}
                                aria-label={`Move step ${idx + 1} up`}
                                onClick={() => handleMoveCustomStep(idx, -1)}
                              >
                                <ArrowUp size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              </button>
                              <button
                                type="button"
                                className="btn-icon"
                                disabled={idx === customSteps.length - 1}
                                aria-label={`Move step ${idx + 1} down`}
                                onClick={() => handleMoveCustomStep(idx, 1)}
                              >
                                <ArrowDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              </button>
                              <button
                                type="button"
                                className="btn-icon danger"
                                disabled={customSteps.length <= 1}
                                aria-label={`Remove step ${idx + 1}`}
                                onClick={() => handleRemoveCustomStep(step.id)}
                              >
                                <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              </button>
                            </div>
                          </div>
                          <input
                            className="input wf-step-instruction-input"
                            placeholder="Optional instruction..."
                            value={step.instruction ?? ''}
                            onChange={(e) =>
                              handleUpdateCustomStep(step.id, { instruction: e.target.value })
                            }
                          />
                        </div>
                      ))}
                    </div>

                    <div className="wf-custom-footer-row">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={handleAddCustomStep}
                      >
                        <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        Add step
                      </button>

                      <div className="wf-custom-limits">
                        <label className="wf-inline-num-label">
                          <span>Max loops</span>
                          <input
                            type="number"
                            min={0}
                            step={1}
                            className="input input-mono wf-num-input"
                            value={customMaxLoops}
                            onChange={(e) => setCustomMaxLoops(e.target.value)}
                          />
                        </label>
                        <label className="wf-inline-num-label">
                          <span>Max $</span>
                          <input
                            type="number"
                            min={0.01}
                            step="0.01"
                            placeholder="—"
                            className="input input-mono wf-num-input"
                            value={customMaxCost}
                            onChange={(e) => setCustomMaxCost(e.target.value)}
                          />
                        </label>
                      </div>
                    </div>

                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={saveAsTemplate}
                        onChange={(e) => setSaveAsTemplate(e.target.checked)}
                      />
                      <span>Save as shared project workflow</span>
                    </label>

                    {missingTemplateName && (
                      <div className="wf-missing-inline">
                        <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        <span>Workflow name is required to save as a shared workflow.</span>
                      </div>
                    )}

                    {customMissingAgents.length > 0 && (
                      <div className="wf-missing-warning">
                        <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        <span>
                          Missing project agents:{' '}
                          {customMissingAgents.map((n) => `@${n}`).join(', ')}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                <div className="form-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setShowAttach(false)}
                    disabled={attaching}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!canSubmitAttach}
                    onClick={() => void handleAttach(false)}
                  >
                    Attach Idle
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={!canSubmitAttach}
                    onClick={() => void handleAttach(true)}
                  >
                    {attaching ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Attach &amp; Start
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
}
