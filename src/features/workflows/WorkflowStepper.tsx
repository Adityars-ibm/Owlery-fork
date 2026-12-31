import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Clock,
  FastForward,
  FileText,
  GitBranch,
  History,
  Loader2,
  Pause,
  Play,
  Plus,
  Repeat,
  RotateCcw,
  SkipForward,
  Square,
  Terminal,
  Trash2,
  Unlink,
  UserCheck,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  advanceTaskWorkflow,
  attachTaskWorkflow,
  cancelTaskWorkflow,
  detachTaskWorkflow,
  pauseTaskWorkflow,
  resumeTaskWorkflow,
  skipTaskWorkflowStep,
  startTaskWorkflow,
  type Agent,
  type Task,
  type TaskWorkflow,
  type TaskWorkflowStatus,
  type TaskWorkflowStepStatus,
  type Workflow,
  type WorkflowCommandOnFail,
  type WorkflowStepDef,
  type WorkflowStepGate,
  type WorkflowStepType,
} from '../../api';
import { AgentIcon, BobcoinIcon, ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { SelectDropdown } from '../../ui/SelectDropdown';
import { findMissingWorkflowAgents } from './workflowTemplates';
import {
  buildRestartWorkflowInput,
  formatCommandDuration,
  isCommandStep,
  serializeWorkflowStepDef,
} from './workflowFlowchartUtils';
import { ConfirmDialog } from '../../ui/ConfirmDialog';

interface WorkflowStepperProps {
  task: Task;
  agents: Agent[];
  workflows: Workflow[];
  workflowHistory?: TaskWorkflow[];
  showAttachPanel?: boolean;
  onOpenAttachPanel?: () => void;
  onCloseAttachPanel?: () => void;
  onOpenArtifact?: (artifactId: string) => void;
  onTaskUpdated: (task: Task) => void;
  onWorkflowUpdated: (wf: TaskWorkflow | null) => void;
  onRefresh: () => void;
  onError: (err: unknown) => void;
}

const TERMINAL_WORKFLOW_STATUSES = new Set<TaskWorkflowStatus>([
  'completed',
  'failed',
  'cancelled',
]);

type AttachMode = 'saved' | 'custom';

interface CustomStepDraft extends WorkflowStepDef {
  id: string;
}

let customStepSeq = 0;

function makeCustomStep(agent: string): CustomStepDraft {
  customStepSeq += 1;
  return {
    id: `custom-wf-step-${customStepSeq}`,
    type: 'agent',
    agent,
    instruction: '',
    command: '',
    on_fail: 'pause',
    save_artifact: true,
    gate: 'auto',
    ephemeral: false,
    role_prompt: '',
    fresh_session: false,
  };
}

function gateLabel(gate: WorkflowStepGate): string {
  switch (gate) {
    case 'approval':
      return 'Needs You';
    default:
      return 'Auto';
  }
}

function statusLabel(status: TaskWorkflowStatus): string {
  switch (status) {
    case 'waiting_approval':
      return 'Waiting Approval';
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
    case 'skipped':
      return <FastForward size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
    default:
      return <Circle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />;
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

export function WorkflowStepper({
  task,
  agents,
  workflows,
  workflowHistory = [],
  showAttachPanel = false,
  onOpenAttachPanel,
  onCloseAttachPanel,
  onOpenArtifact,
  onTaskUpdated: _onTaskUpdated,
  onWorkflowUpdated,
  onRefresh,
  onError,
}: WorkflowStepperProps) {
  const isDone = task.status === 'done';
  const latestWorkflow = task.workflow ?? null;
  const isTerminalWorkflow = Boolean(
    latestWorkflow && TERMINAL_WORKFLOW_STATUSES.has(latestWorkflow.status)
  );

  // Workflow strip & drawer state
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [selectedHistoryId, setSelectedHistoryId] = useState<string | null>(null);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const historyMenuRef = useRef<HTMLDivElement | null>(null);

  const workflow = useMemo(() => {
    if (selectedHistoryId) {
      const found = workflowHistory.find((w) => w.id === selectedHistoryId);
      if (found) return found;
    }
    return latestWorkflow;
  }, [selectedHistoryId, workflowHistory, latestWorkflow]);

  const isViewingPastRun = Boolean(
    workflow && latestWorkflow && workflow.id !== latestWorkflow.id
  );

  // Inline Attach Workflow panel state
  const [attachMode, setAttachMode] = useState<AttachMode>(
    workflows.length > 0 ? 'saved' : 'custom'
  );
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>(workflows[0]?.id ?? '');
  const [customName, setCustomName] = useState('');
  const [customMaxLoops, setCustomMaxLoops] = useState('2');
  const [customMaxCost, setCustomMaxCost] = useState('');
  const [saveAsTemplate, setSaveAsTemplate] = useState(false);
  const [customSteps, setCustomSteps] = useState<CustomStepDraft[]>(() => [
    makeCustomStep(agents[0]?.name ?? 'engineer'),
  ]);
  const [attaching, setAttaching] = useState(false);

  // Collapse details drawer and reset history selection when switching tasks
  useEffect(() => {
    setDetailsOpen(false);
    setSelectedHistoryId(null);
    setHistoryMenuOpen(false);
    setConfirmCancelOpen(false);
    setConfirmDetachOpen(false);
  }, [task.id]);

  // Reset history selection when a new latest workflow is attached
  useEffect(() => {
    setSelectedHistoryId(null);
  }, [latestWorkflow?.id]);

  useEffect(() => {
    if (!historyMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (historyMenuRef.current && !historyMenuRef.current.contains(e.target as Node)) {
        setHistoryMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [historyMenuOpen]);

  // Reset inline attach draft whenever the attach panel is opened
  useEffect(() => {
    if (!showAttachPanel) return;
    setAttachMode(workflows.length > 0 ? 'saved' : 'custom');
    setSelectedWorkflowId(workflows[0]?.id ?? '');
    setCustomName('');
    setCustomMaxLoops('2');
    setCustomMaxCost('');
    setSaveAsTemplate(false);
    setCustomSteps([makeCustomStep(agents[0]?.name ?? 'engineer')]);
  }, [showAttachPanel, task.id]);

  useEffect(() => {
    if (workflows.length > 0 && !workflows.some((w) => w.id === selectedWorkflowId)) {
      setSelectedWorkflowId(workflows[0].id);
    }
  }, [workflows, selectedWorkflowId]);

  const selectedWorkflow = useMemo(
    () => workflows.find((w) => w.id === selectedWorkflowId) ?? null,
    [workflows, selectedWorkflowId]
  );

  const attachedMissingAgents = useMemo(() => {
    if (!workflow) return [];
    return findMissingWorkflowAgents(workflow.steps, agents);
  }, [workflow, agents]);

  const selectedMissingAgents = useMemo(() => {
    if (!selectedWorkflow) return [];
    return findMissingWorkflowAgents(selectedWorkflow.steps, agents);
  }, [selectedWorkflow, agents]);

  const customMissingAgents = useMemo(
    () => findMissingWorkflowAgents(customSteps, agents),
    [customSteps, agents]
  );

  const runWorkflowAction = async (
    key: string,
    fn: () => Promise<TaskWorkflow>,
    refreshAll = false
  ) => {
    setBusyAction(key);
    try {
      const updated = await fn();
      onWorkflowUpdated(updated);
      if (refreshAll) {
        onRefresh();
      }
    } catch (err) {
      onError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const [confirmDetachOpen, setConfirmDetachOpen] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);

  const handleConfirmCancel = async () => {
    if (!workflow) return;
    setBusyAction('cancel');
    try {
      const updated = await cancelTaskWorkflow(task.id);
      setConfirmCancelOpen(false);
      onWorkflowUpdated(updated);
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmDetach = async () => {
    if (!workflow) return;
    setBusyAction('detach');
    try {
      await detachTaskWorkflow(task.id);
      setConfirmDetachOpen(false);
      setDetailsOpen(false);
      onWorkflowUpdated(null);
    } catch (err) {
      onError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddCustomStep = () => {
    setCustomSteps((prev) => [...prev, makeCustomStep(agents[0]?.name ?? 'engineer')]);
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
          .map((s) => serializeWorkflowStepDef(s))
          .filter((s) =>
            isCommandStep(s) ? Boolean(s.command?.trim()) : s.agent.length > 0
          );
        if (cleanSteps.length === 0) return;

        const trimmedName = customName.trim();
        if (saveAsTemplate && !trimmedName) {
          onError(new Error('Enter a workflow name to save it as a shared project workflow.'));
          return;
        }

        wf = await attachTaskWorkflow(task.id, {
          name: trimmedName || 'Custom Workflow',
          max_loops: parseMaxLoops(customMaxLoops),
          max_cost_usd: parseOptionalFloat(customMaxCost),
          steps: cleanSteps,
          save_as_template: saveAsTemplate,
          auto_start: autoStart,
        });
      }

      onWorkflowUpdated(wf);
      onCloseAttachPanel?.();
      if (attachMode === 'custom' && saveAsTemplate) {
        onRefresh();
      }
    } catch (err) {
      onError(err);
    } finally {
      setAttaching(false);
    }
  };

  const canShowAttachPanel = showAttachPanel && (!latestWorkflow || isTerminalWorkflow);

  if (!workflow && !canShowAttachPanel) {
    return null;
  }

  const missingTemplateName =
    attachMode === 'custom' && saveAsTemplate && customName.trim().length === 0;
  const canAttachSaved = attachMode === 'saved' && Boolean(selectedWorkflowId);
  const canAttachCustom =
    attachMode === 'custom' &&
    customSteps.length > 0 &&
    customSteps.every((s) =>
      isCommandStep(s) ? Boolean(s.command?.trim()) : s.agent.trim().length > 0
    ) &&
    !missingTemplateName;
  const canSubmitAttach = !attaching && (canAttachSaved || canAttachCustom);

  const renderPrimaryAction = () => {
    if (!workflow || isDone || isViewingPastRun) return null;

    if (workflow.status === 'idle') {
      return (
        <button
          type="button"
          className="btn btn-sm btn-primary wf-strip-action-btn"
          disabled={busyAction !== null}
          onClick={() => void runWorkflowAction('start', () => startTaskWorkflow(task.id))}
        >
          {busyAction === 'start' ? (
            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
          ) : (
            <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          )}
          Start
        </button>
      );
    }

    if (workflow.status === 'running') {
      return (
        <button
          type="button"
          className="btn btn-sm wf-strip-action-btn"
          disabled={busyAction !== null}
          onClick={() => void runWorkflowAction('pause', () => pauseTaskWorkflow(task.id))}
        >
          {busyAction === 'pause' ? (
            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
          ) : (
            <Pause size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          )}
          Pause
        </button>
      );
    }

    if (workflow.status === 'paused' || workflow.status === 'failed') {
      return (
        <button
          type="button"
          className="btn btn-sm btn-primary wf-strip-action-btn"
          disabled={busyAction !== null}
          onClick={() => void runWorkflowAction('resume', () => resumeTaskWorkflow(task.id))}
        >
          {busyAction === 'resume' ? (
            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
          ) : (
            <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          )}
          Resume
        </button>
      );
    }

    if (workflow.status === 'waiting_approval') {
      return (
        <button
          type="button"
          className="btn btn-sm btn-primary wf-strip-action-btn"
          disabled={busyAction !== null}
          onClick={() => void runWorkflowAction('advance', () => advanceTaskWorkflow(task.id))}
        >
          {busyAction === 'advance' ? (
            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
          ) : (
            <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          )}
          Advance
        </button>
      );
    }

    return null;
  };

  return (
    <div className="wf-room-bar">
      {workflow && (
        <div className={`wf-stepper${detailsOpen ? ' is-expanded' : ''}`}>
          {/* Slim single-line horizontal strip (~36px) */}
          <div className="wf-stepper-strip">
            <div className="wf-stepper-main">
              <span className="wf-stepper-name">
                <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                <span>{workflow.name}</span>
              </span>

              <span
                className={`badge badge-status wf-status-pill ${statusBadgeClass(workflow.status)}`}
              >
                {workflow.status === 'running' ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : workflow.status === 'waiting_approval' ? (
                  <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                ) : (
                  <span className="dot" />
                )}
                {statusLabel(workflow.status)}
              </span>

              {workflow.loop_count > 0 && (
                <span className="hop-badge wf-loop-pill">
                  loops {workflow.loop_count}/{workflow.max_loops}
                </span>
              )}

              <span className="wf-stepper-divider" aria-hidden="true" />

              <div className="wf-stepper-steps">
                {workflow.steps.map((step, idx) => {
                  const isCmd = isCommandStep(step);
                  const isCurrent =
                    idx === workflow.current_step_index &&
                    workflow.status !== 'completed' &&
                    workflow.status !== 'cancelled';
                  const showGateBadge =
                    step.gate !== 'auto' &&
                    step.status !== 'completed' &&
                    step.status !== 'skipped';
                  const hasExitCode = typeof step.exit_code === 'number';
                  const tooltipParts: string[] = [];
                  if (isCmd && step.command) tooltipParts.push(`Command: ${step.command}`);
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
                        className={`wf-step-chip${isCmd ? ' is-command' : ''} status-${step.status}${isCurrent ? ' current' : ''}`}
                        title={tooltipParts.length > 0 ? tooltipParts.join('\n') : undefined}
                      >
                        <span className="wf-step-chip-status">
                          <StepStatusIcon status={step.status} />
                        </span>
                        {isCmd ? (
                          <Terminal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        ) : (
                          <AgentIcon name={step.agent} size={ICON_SIZE.xs} />
                        )}
                        <span className="wf-step-chip-agent">
                          {step.agent || (isCmd ? 'verify' : '')}
                        </span>
                        {isCmd ? (
                          <>
                            <span className="wf-cmd-badge">CMD</span>
                            {hasExitCode && (
                              <span
                                className={`wf-exit-badge ${step.exit_code === 0 ? 'is-pass' : 'is-fail'}`}
                              >
                                exit {step.exit_code}
                              </span>
                            )}
                          </>
                        ) : step.ephemeral ? (
                          <span className="wf-ephemeral-badge" title="Zero-context ephemeral step">
                            0-context
                          </span>
                        ) : step.fresh_session ? (
                          <span className="wf-ephemeral-badge" title="Runs in a fresh session">
                            fresh
                          </span>
                        ) : null}
                        {showGateBadge && (
                          <span className={`wf-step-chip-gate gate-${step.gate}`}>
                            <GateIcon gate={step.gate} />
                            {gateLabel(step.gate)}
                          </span>
                        )}
                        {step.attempts > 1 && (
                          <span className="wf-step-chip-attempts">×{step.attempts}</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="wf-stepper-actions">
              {renderPrimaryAction()}
              {!isViewingPastRun &&
                !isDone &&
                (workflow.status === 'running' ||
                  workflow.status === 'waiting_approval' ||
                  workflow.status === 'paused') && (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger wf-strip-action-btn"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmCancelOpen(true)}
                    title="Cancel this workflow and any active runs"
                  >
                    {busyAction === 'cancel' ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Cancel
                  </button>
                )}
              {isTerminalWorkflow && !isDone && workflow && (
                <button
                  type="button"
                  className={
                    workflow.status !== 'failed' && !isViewingPastRun
                      ? 'btn btn-sm btn-primary wf-strip-action-btn'
                      : 'btn btn-sm wf-strip-action-btn'
                  }
                  disabled={busyAction !== null}
                  onClick={() => {
                    setSelectedHistoryId(null);
                    void runWorkflowAction(
                      'restart',
                      () =>
                        attachTaskWorkflow(
                          task.id,
                          buildRestartWorkflowInput(workflow, workflows)
                        ),
                      true
                    );
                  }}
                  title="Start a new run of this workflow"
                >
                  {busyAction === 'restart' ? (
                    <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                  Restart
                </button>
              )}
              {!isViewingPastRun && isTerminalWorkflow && !isDone && !canShowAttachPanel && onOpenAttachPanel && (
                <button
                  type="button"
                  className="btn btn-sm wf-strip-action-btn"
                  onClick={onOpenAttachPanel}
                >
                  <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  Run another workflow
                </button>
              )}
              {workflowHistory.length > 1 && (
                <div className="wf-history-wrap" ref={historyMenuRef}>
                  <button
                    type="button"
                    className={`btn btn-sm btn-ghost wf-history-btn${historyMenuOpen ? ' active' : ''}`}
                    aria-expanded={historyMenuOpen}
                    onClick={() => setHistoryMenuOpen((v) => !v)}
                    title="View previous workflow runs for this task"
                  >
                    <History size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    History ({workflowHistory.length})
                  </button>
                  {historyMenuOpen && (
                    <div className="wf-history-menu" role="menu">
                      {workflowHistory.map((item, idx) => {
                        const isSelected = workflow?.id === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="menuitem"
                            className={`wf-history-item${isSelected ? ' active' : ''}`}
                            onClick={() => {
                              setSelectedHistoryId(
                                latestWorkflow && item.id === latestWorkflow.id ? null : item.id
                              );
                              setHistoryMenuOpen(false);
                            }}
                          >
                            <span className="wf-history-item-name">
                              {idx === 0 ? `${item.name} (latest)` : item.name}
                            </span>
                            <span
                              className={`badge badge-status wf-status-pill ${statusBadgeClass(item.status)}`}
                            >
                              {statusLabel(item.status)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              <button
                type="button"
                className={`wf-expand-btn${attachedMissingAgents.length > 0 ? ' has-warning' : ''}`}
                aria-expanded={detailsOpen}
                aria-label={detailsOpen ? 'Hide workflow details' : 'Show workflow details'}
                title={
                  detailsOpen
                    ? 'Hide workflow details'
                    : attachedMissingAgents.length > 0
                      ? 'Show workflow details (missing agents)'
                      : 'Show workflow details'
                }
                onClick={() => setDetailsOpen((open) => !open)}
              >
                {detailsOpen ? (
                  <ChevronUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                ) : (
                  <ChevronDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                )}
              </button>
            </div>
          </div>

          {/* Past run indicator banner */}
          {isViewingPastRun && (
            <div className="wf-past-banner">
              <span>Viewing past workflow run</span>
              <button
                type="button"
                className="btn btn-sm btn-ghost wf-strip-action-btn"
                onClick={() => setSelectedHistoryId(null)}
              >
                Back to latest
              </button>
            </div>
          )}

          {/* Compact error line kept visible right under the strip */}
          {workflow.last_error && (
            <div className="wf-error-inline" role="alert">
              <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              <span>{workflow.last_error}</span>
            </div>
          )}

          {/* Collapsible details drawer */}
          {detailsOpen && (
            <div className="wf-stepper-details">
              <div className="wf-details-top">
                <div className="wf-details-meta">
                  <span className="hop-badge">
                    loops {workflow.loop_count}/{workflow.max_loops}
                  </span>
                  {workflow.max_cost_usd !== null && (
                    <span className="hop-badge bobcoin-amount" title="Max cost (Bobcoins)">
                      cap <BobcoinIcon size={ICON_SIZE.xs} />
                      {workflow.max_cost_usd.toFixed(2)}
                    </span>
                  )}
                </div>

                {!isDone && !isViewingPastRun && (
                  <div className="wf-details-actions">
                    {workflow.status === 'paused' && (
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

                    <button
                      type="button"
                      className="btn btn-sm btn-ghost wf-detach-btn"
                      disabled={busyAction !== null}
                      onClick={() => setConfirmDetachOpen(true)}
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

              {attachedMissingAgents.length > 0 && (
                <div className="wf-missing-inline">
                  <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span>
                    Missing project {attachedMissingAgents.length === 1 ? 'agent' : 'agents'}:{' '}
                    {attachedMissingAgents.map((n) => `@${n}`).join(', ')}
                  </span>
                </div>
              )}

              <div className="wf-details-steps">
                {workflow.steps.map((step, idx) => {
                  const isCmd = isCommandStep(step);
                  const hasExitCode = typeof step.exit_code === 'number';
                  const durationLabel = formatCommandDuration(step.duration_ms);
                  const stepLabel = step.agent || (isCmd ? 'verify' : '');
                  return (
                    <div
                      key={`${workflow.id}-detail-${idx}`}
                      className={`wf-detail-step${isCmd ? ' is-command' : ''} status-${step.status}`}
                    >
                      <div className="wf-detail-step-head">
                        <span className="wf-step-chip-status">
                          <StepStatusIcon status={step.status} />
                        </span>
                        <span className="wf-detail-step-num">{idx + 1}.</span>
                        {isCmd ? (
                          <Terminal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        ) : (
                          <AgentIcon name={stepLabel} size={ICON_SIZE.xs} />
                        )}
                        <span className="wf-detail-step-agent">
                          {isCmd ? stepLabel : `@${stepLabel}`}
                        </span>
                        {isCmd ? (
                          <>
                            <span className="wf-cmd-badge">CMD</span>
                            {step.on_fail === 'send_back' && (
                              <span
                                className="wf-autoloop-badge"
                                title="Loops back to previous agent on failure"
                              >
                                <Repeat size={10} strokeWidth={ICON_STROKE} />
                                auto-loop
                              </span>
                            )}
                            {hasExitCode && (
                              <span
                                className={`wf-exit-badge ${step.exit_code === 0 ? 'is-pass' : 'is-fail'}`}
                              >
                                exit {step.exit_code}
                              </span>
                            )}
                            {durationLabel && (
                              <span className="wf-duration-badge">{durationLabel}</span>
                            )}
                          </>
                        ) : step.ephemeral ? (
                          <span className="wf-ephemeral-badge" title="Zero-context ephemeral step">
                            0-context
                          </span>
                        ) : step.fresh_session ? (
                          <span className="wf-ephemeral-badge" title="Runs in a fresh session">
                            fresh session
                          </span>
                        ) : null}
                        <span className={`wf-gate-badge gate-${step.gate}`}>
                          <GateIcon gate={step.gate} />
                          {gateLabel(step.gate)}
                        </span>
                        {step.attempts > 0 && (
                          <span className="wf-detail-step-attempts">
                            {step.attempts} {step.attempts === 1 ? 'attempt' : 'attempts'}
                          </span>
                        )}
                        {step.artifact_id && onOpenArtifact && (
                          <button
                            type="button"
                            className="wf-proof-btn"
                            onClick={() => onOpenArtifact(step.artifact_id!)}
                            title="Open Proof-of-Work artifact"
                          >
                            <FileText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            Proof of Work
                          </button>
                        )}
                      </div>
                      {isCmd && step.command && (
                        <div className="wf-detail-step-text">
                          <code className="wf-cmd-preview" title={step.command}>
                            {step.command}
                          </code>
                        </div>
                      )}
                      {!isCmd && step.ephemeral && step.role_prompt && (
                        <div className="wf-detail-step-text">
                          <span className="wf-detail-step-label">Role Prompt:</span>{' '}
                          {step.role_prompt}
                        </div>
                      )}
                      {step.instruction && (
                        <div className="wf-detail-step-text">
                          <span className="wf-detail-step-label">
                            {isCmd ? 'Notes:' : 'Instruction:'}
                          </span>{' '}
                          {step.instruction}
                        </div>
                      )}
                      {step.summary && (
                        <div className="wf-detail-step-text">
                          <span className="wf-detail-step-label">Summary:</span> {step.summary}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
      {canShowAttachPanel && (
        <div className="wf-attach-wrap">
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
                onClick={() => onCloseAttachPanel?.()}
              >
                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </button>
            </div>

            {attachMode === 'saved' ? (
              <div className="wf-attach-body">
                <SelectDropdown
                  ariaLabel="Select saved workflow"
                  value={selectedWorkflowId}
                  options={workflows.map((w) => ({
                    value: w.id,
                    label: w.name,
                    hint: `${w.steps.length} ${w.steps.length === 1 ? 'step' : 'steps'}`,
                  }))}
                  onChange={(nextId) => setSelectedWorkflowId(nextId)}
                />

                {selectedWorkflow && (
                  <div className="wf-attach-preview">
                    <div className="wf-chain">
                      {selectedWorkflow.steps.map((step, idx) => {
                        const isCmd = isCommandStep(step);
                        return (
                          <span key={`${selectedWorkflow.id}-${idx}`} className="wf-chain-segment">
                            {idx > 0 && (
                              <ArrowRight
                                size={ICON_SIZE.xs}
                                strokeWidth={ICON_STROKE}
                                className="wf-chain-arrow"
                              />
                            )}
                            <span
                              className={`wf-step-pill${isCmd ? ' is-command' : ''}`}
                              title={isCmd ? step.command : undefined}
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
                                <span className="wf-autoloop-badge">
                                  <Repeat size={10} strokeWidth={ICON_STROKE} />
                                  auto-loop
                                </span>
                              )}
                              <span className={`wf-gate-badge gate-${step.gate}`}>
                                {gateLabel(step.gate)}
                              </span>
                            </span>
                          </span>
                        );
                      })}
                    </div>
                    <div className="wf-card-badges">
                      <span className="hop-badge">loops: {selectedWorkflow.max_loops}</span>
                      {selectedWorkflow.max_cost_usd !== null && (
                        <span className="hop-badge bobcoin-amount" title="Max cost (Bobcoins)">
                          <BobcoinIcon size={ICON_SIZE.xs} />
                          {selectedWorkflow.max_cost_usd.toFixed(2)}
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

                <div className="wf-step-rows">
                  {customSteps.map((step, idx) => {
                    const isCmd = isCommandStep(step);
                    return (
                      <div key={step.id} className="wf-step-row compact">
                        <div className="wf-step-row-top">
                          <span className="wf-step-index">{idx + 1}</span>
                          <SelectDropdown
                            className="wf-step-type-field"
                            ariaLabel={`Custom step ${idx + 1} type`}
                            value={isCmd ? 'command' : 'agent'}
                            options={[
                              { value: 'agent', label: 'Agent' },
                              { value: 'command', label: 'Command' },
                            ]}
                            onChange={(nextType) => {
                              const t = nextType as WorkflowStepType;
                              if (t === 'command') {
                                handleUpdateCustomStep(step.id, {
                                  type: 'command',
                                  agent: 'verify',
                                  on_fail: step.on_fail ?? 'pause',
                                  save_artifact: step.save_artifact !== false,
                                  ephemeral: false,
                                  fresh_session: false,
                                  role_prompt: '',
                                });
                              } else {
                                handleUpdateCustomStep(step.id, {
                                  type: 'agent',
                                  agent: agents[0]?.name ?? 'engineer',
                                });
                              }
                            }}
                          />
                          {isCmd || step.ephemeral || agents.length === 0 ? (
                            <input
                              className="input input-mono wf-step-agent-field"
                              aria-label={
                                isCmd
                                  ? `Custom step ${idx + 1} command label`
                                  : `Custom step ${idx + 1} agent name`
                              }
                              placeholder={
                                isCmd
                                  ? 'verify'
                                  : step.ephemeral
                                    ? 'e.g. research-pass / security-audit'
                                    : 'Agent name'
                              }
                              value={step.agent}
                              onChange={(e) =>
                                handleUpdateCustomStep(step.id, { agent: e.target.value })
                              }
                            />
                          ) : (
                            <SelectDropdown
                              className="wf-step-agent-field"
                              ariaLabel={`Custom step ${idx + 1} agent`}
                              value={step.agent}
                              options={agents.map((a) => ({ value: a.name, label: `@${a.name}` }))}
                              onChange={(nextAgent) =>
                                handleUpdateCustomStep(step.id, { agent: nextAgent })
                              }
                            />
                          )}
                          <SelectDropdown
                            className="wf-step-gate-field"
                            ariaLabel={`Custom step ${idx + 1} gate`}
                            value={step.gate}
                            options={[
                              { value: 'auto', label: 'Auto' },
                              { value: 'approval', label: 'Needs You' },
                            ]}
                            onChange={(nextGate) =>
                              handleUpdateCustomStep(step.id, {
                                gate: nextGate as WorkflowStepGate,
                              })
                            }
                          />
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
                        {isCmd && (
                          <div className="wf-cmd-fields">
                            <input
                              className="input wf-cmd-input"
                              aria-label={`Custom step ${idx + 1} shell command`}
                              placeholder="e.g. npm test && npm run build"
                              value={step.command ?? ''}
                              onChange={(e) =>
                                handleUpdateCustomStep(step.id, { command: e.target.value })
                              }
                            />
                            <div className="wf-step-options-row">
                              <SelectDropdown
                                className="wf-step-onfail-field"
                                ariaLabel={`Custom step ${idx + 1} on failure`}
                                value={step.on_fail ?? 'pause'}
                                options={[
                                  { value: 'pause', label: 'On fail: Pause' },
                                  { value: 'send_back', label: 'On fail: Loop back' },
                                ]}
                                onChange={(val) =>
                                  handleUpdateCustomStep(step.id, {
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
                                  value={step.timeout_sec ?? ''}
                                  onChange={(e) => {
                                    const raw = e.target.value.trim();
                                    const parsed = raw ? Number.parseInt(raw, 10) : undefined;
                                    handleUpdateCustomStep(step.id, {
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
                                    handleUpdateCustomStep(step.id, {
                                      save_artifact: e.target.checked,
                                    })
                                  }
                                />
                                <span>Proof-of-Work</span>
                              </label>
                            </div>
                          </div>
                        )}
                        <input
                          className="input wf-step-instruction-input"
                          placeholder={isCmd ? 'Optional notes...' : 'Optional instruction...'}
                          value={step.instruction ?? ''}
                          onChange={(e) =>
                            handleUpdateCustomStep(step.id, { instruction: e.target.value })
                          }
                        />
                        {!isCmd && (
                          <>
                            <div className="wf-step-options-row">
                              <label className="checkbox-row wf-step-option-toggle">
                                <input
                                  type="checkbox"
                                  checked={Boolean(step.ephemeral)}
                                  onChange={(e) => {
                                    const checked = e.target.checked;
                                    handleUpdateCustomStep(step.id, {
                                      ephemeral: checked,
                                      ...(checked ? { fresh_session: false } : {}),
                                    });
                                  }}
                                />
                                <span>Fresh (0-context)</span>
                              </label>
                              {!step.ephemeral && (
                                <label className="checkbox-row wf-step-option-toggle">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(step.fresh_session)}
                                    onChange={(e) =>
                                      handleUpdateCustomStep(step.id, {
                                        fresh_session: e.target.checked,
                                      })
                                    }
                                  />
                                  <span>Fresh session</span>
                                </label>
                              )}
                            </div>
                            {step.ephemeral && (
                              <textarea
                                className="textarea wf-step-role-prompt-input"
                                rows={2}
                                aria-label={`Custom step ${idx + 1} ephemeral role prompt`}
                                placeholder="Optional role prompt for this zero-context session..."
                                value={step.role_prompt ?? ''}
                                onChange={(e) =>
                                  handleUpdateCustomStep(step.id, { role_prompt: e.target.value })
                                }
                              />
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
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
                      <span className="bobcoin-amount" title="Max cost (Bobcoins)">
                        Max <BobcoinIcon size={ICON_SIZE.xs} />
                      </span>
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
                onClick={() => onCloseAttachPanel?.()}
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
        </div>
      )}

      <ConfirmDialog
        open={confirmCancelOpen && workflow !== null}
        title={workflow ? `Cancel "${workflow.name}"?` : 'Cancel workflow?'}
        description={
          workflow
            ? `Cancel workflow "${workflow.name}" and stop any active agent runs?`
            : ''
        }
        confirmLabel="Cancel Workflow"
        variant="danger"
        busy={busyAction === 'cancel'}
        onConfirm={() => void handleConfirmCancel()}
        onCancel={() => {
          if (busyAction !== 'cancel') setConfirmCancelOpen(false);
        }}
      />

      <ConfirmDialog
        open={confirmDetachOpen && workflow !== null}
        title={workflow ? `Detach "${workflow.name}"?` : 'Detach workflow?'}
        description={
          workflow
            ? `Detach workflow "${workflow.name}" from this task?`
            : ''
        }
        confirmLabel="Detach"
        variant="danger"
        busy={busyAction === 'detach'}
        onConfirm={() => void handleConfirmDetach()}
        onCancel={() => {
          if (busyAction !== 'detach') setConfirmDetachOpen(false);
        }}
      />
    </div>
  );
}
