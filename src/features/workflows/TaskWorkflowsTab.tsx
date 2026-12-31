import { Fragment, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  ExternalLink,
  FastForward,
  FileText,
  Flag,
  GitBranch,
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
  removeQueuedTaskWorkflow,
  resumeTaskWorkflow,
  skipTaskWorkflowStep,
  startQueuedTaskWorkflow,
  startTaskWorkflow,
  type Agent,
  type Task,
  type TaskWorkflow,
  type TaskWorkflowStatus,
  type TaskWorkflowStepState,
  type TaskWorkflowStepStatus,
  type Workflow,
  type WorkflowCommandOnFail,
  type WorkflowStepDef,
  type WorkflowStepGate,
  type WorkflowStepType,
} from '../../api';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { AgentIcon, BobcoinIcon, ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { SelectDropdown } from '../../ui/SelectDropdown';
import { findMissingWorkflowAgents } from './workflowTemplates';
import {
  ACTIVE_WORKFLOW_STATUSES,
  TERMINAL_WORKFLOW_STATUSES,
  buildRestartWorkflowInput,
  buildWorkflowFlowchart,
  formatCommandDuration,
  formatWorkflowDuration,
  getWorkflowProgress,
  getWorkflowRunNumbers,
  isCommandStep,
  serializeWorkflowStepDef,
  sortTaskWorkflows,
  summarizeWorkflowRuns,
  type FlowchartEdge,
  type FlowchartNode,
} from './workflowFlowchartUtils';
import './task-workflows-tab.css';

export interface TaskWorkflowsTabProps {
  task: Task;
  agents: Agent[];
  workflows: Workflow[];
  workflowHistory: TaskWorkflow[];
  openAttachRequestSeq?: number;
  onWorkflowUpdated: (wf: TaskWorkflow | null) => void;
  onOpenRuns: () => void;
  onOpenArtifact?: (artifactId: string) => void;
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
    id: `twf-custom-step-${customStepSeq}`,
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

function statusLabel(status: TaskWorkflowStatus | TaskWorkflowStepStatus): string {
  switch (status) {
    case 'waiting_approval':
      return 'Waiting Approval';
    default:
      return status.charAt(0).toUpperCase() + status.slice(1);
  }
}

function statusBadgeClass(status: TaskWorkflowStatus | TaskWorkflowStepStatus): string {
  switch (status) {
    case 'running':
      return 'badge-running';
    case 'queued':
      return 'badge-info';
    case 'paused':
    case 'waiting_approval':
      return 'badge-warning';
    case 'completed':
      return 'badge-completed';
    case 'failed':
      return 'badge-failed';
    case 'cancelled':
    case 'skipped':
      return 'badge-cancelled';
    default:
      return 'badge-idle';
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

function formatCreatedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function StepStatusIcon({
  status,
  size = ICON_SIZE.xs,
}: {
  status: TaskWorkflowStepStatus | TaskWorkflowStatus;
  size?: number;
}): JSX.Element {
  switch (status) {
    case 'running':
      return <Loader2 size={size} strokeWidth={ICON_STROKE} className="spin" />;
    case 'completed':
      return <CheckCircle2 size={size} strokeWidth={ICON_STROKE} />;
    case 'failed':
      return <XCircle size={size} strokeWidth={ICON_STROKE} />;
    case 'waiting_approval':
      return <UserCheck size={size} strokeWidth={ICON_STROKE} />;
    case 'skipped':
      return <FastForward size={size} strokeWidth={ICON_STROKE} />;
    case 'paused':
      return <Pause size={size} strokeWidth={ICON_STROKE} />;
    case 'cancelled':
      return <Square size={size} strokeWidth={ICON_STROKE} />;
    default:
      return <Circle size={size} strokeWidth={ICON_STROKE} />;
  }
}

function GateIcon({
  gate,
  size = ICON_SIZE.xs,
}: {
  gate: WorkflowStepGate;
  size?: number;
}): JSX.Element {
  switch (gate) {
    case 'approval':
      return <UserCheck size={size} strokeWidth={ICON_STROKE} />;
    default:
      return <Zap size={size} strokeWidth={ICON_STROKE} />;
  }
}

function FlowchartEdgeView({ edge }: { edge: FlowchartEdge }): JSX.Element {
  const showGate = Boolean(edge.gate && edge.gate !== 'auto');
  return (
    <div className={`twf-edge state-${edge.state}`} aria-hidden="true">
      {showGate && edge.gate && (
        <span className={`twf-edge-gate gate-${edge.gate}`}>
          <GateIcon gate={edge.gate} />
          <span>{gateLabel(edge.gate)}</span>
        </span>
      )}
      <span className="twf-edge-line">
        <ArrowRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
      </span>
    </div>
  );
}

function FlowchartNodeView({
  node,
  selected,
  onSelectStep,
}: {
  node: FlowchartNode;
  selected: boolean;
  onSelectStep: (stepIndex: number) => void;
}): JSX.Element {
  if (node.kind === 'start') {
    return (
      <div className={`twf-node twf-node-start status-${node.status}`}>
        <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden="true" />
        <span>{node.label}</span>
      </div>
    );
  }

  if (node.kind === 'end') {
    return (
      <div className={`twf-node twf-node-end status-${node.status}`}>
        {node.status === 'completed' ? (
          <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden="true" />
        ) : node.status === 'failed' ? (
          <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden="true" />
        ) : (
          <Flag size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden="true" />
        )}
        <span>{node.label}</span>
      </div>
    );
  }

  const stepIndex = node.stepIndex ?? 0;
  const step = node.step;
  const isCmd = isCommandStep(step);
  const agentName = step?.agent || node.label || (isCmd ? 'verify' : '');
  const gate: WorkflowStepGate = step?.gate ?? 'auto';
  const attempts = step?.attempts ?? 0;
  const hasExitCode = typeof step?.exit_code === 'number';
  const durationLabel = formatCommandDuration(step?.duration_ms);

  const className = [
    'twf-node',
    'twf-node-step',
    isCmd ? 'twf-node-command' : '',
    `status-${node.status}`,
    node.isCurrent ? 'is-current' : '',
    selected ? 'is-selected' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type="button"
      className={className}
      aria-pressed={selected}
      onClick={() => onSelectStep(stepIndex)}
      title={`Step ${stepIndex + 1}: ${isCmd ? `${agentName} (${step?.command ?? ''})` : `@${agentName}`} (${statusLabel(node.status)}). Click to inspect details.`}
    >
      <div className="twf-node-head">
        <span className="twf-node-title">
          <StepStatusIcon status={node.status} />
          <span>#{stepIndex + 1}</span>
          {isCmd ? (
            <Terminal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          ) : (
            <AgentIcon name={agentName} size={ICON_SIZE.sm} />
          )}
          <span>{isCmd ? agentName : `@${agentName}`}</span>
        </span>
      </div>
      {isCmd && step?.command && (
        <span className="twf-node-command-preview" title={step.command}>
          {step.command}
        </span>
      )}
      <div className="twf-node-meta">
        {isCmd ? (
          <>
            <span className="wf-cmd-badge">CMD</span>
            {step?.on_fail === 'send_back' && (
              <span className="wf-autoloop-badge" title="Loops back to previous agent on failure">
                <Repeat size={10} strokeWidth={ICON_STROKE} />
                auto-loop
              </span>
            )}
            {hasExitCode && (
              <span className={`wf-exit-badge ${step!.exit_code === 0 ? 'is-pass' : 'is-fail'}`}>
                exit {step!.exit_code}
              </span>
            )}
            {durationLabel && <span className="wf-duration-badge">{durationLabel}</span>}
          </>
        ) : step?.ephemeral ? (
          <span className="wf-ephemeral-badge" title="Zero-context ephemeral step">
            0-context
          </span>
        ) : step?.fresh_session ? (
          <span className="wf-ephemeral-badge" title="Runs in a fresh session">
            fresh
          </span>
        ) : null}
        <span className={`wf-gate-badge gate-${gate}`}>
          <GateIcon gate={gate} />
          {gateLabel(gate)}
        </span>
        {attempts > 0 && <span className="wf-detail-step-attempts">×{attempts}</span>}
      </div>
    </button>
  );
}

function StepInspector({
  step,
  stepIndex,
  onOpenRuns,
  onOpenArtifact,
  onClose,
}: {
  step: TaskWorkflowStepState;
  stepIndex: number;
  onOpenRuns: () => void;
  onOpenArtifact?: (artifactId: string) => void;
  onClose: () => void;
}): JSX.Element {
  const isCmd = isCommandStep(step);
  const hasExitCode = typeof step.exit_code === 'number';
  const durationLabel = formatCommandDuration(step.duration_ms);
  const label = step.agent || (isCmd ? 'verify' : '');

  return (
    <div className="twf-step-inspector" role="region" aria-label={`Step ${stepIndex + 1} details`}>
      <div className="twf-step-inspector-header">
        <div className="twf-step-inspector-title">
          <span className="wf-detail-step-num">Step {stepIndex + 1}</span>
          {isCmd ? (
            <Terminal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          ) : (
            <AgentIcon name={label} size={ICON_SIZE.sm} />
          )}
          <span className="wf-detail-step-agent">{isCmd ? label : `@${label}`}</span>
          {isCmd && <span className="wf-cmd-badge">CMD</span>}
          <span className={`badge badge-status wf-status-pill ${statusBadgeClass(step.status)}`}>
            <StepStatusIcon status={step.status} />
            {statusLabel(step.status)}
          </span>
        </div>

        <div className="twf-step-inspector-meta">
          {isCmd && step.on_fail === 'send_back' && (
            <span className="wf-autoloop-badge" title="Loops back to previous agent on failure">
              <Repeat size={10} strokeWidth={ICON_STROKE} />
              auto-loop
            </span>
          )}
          {hasExitCode && (
            <span className={`wf-exit-badge ${step.exit_code === 0 ? 'is-pass' : 'is-fail'}`}>
              exit {step.exit_code}
            </span>
          )}
          {durationLabel && <span className="wf-duration-badge">{durationLabel}</span>}
          {!isCmd && step.ephemeral ? (
            <span className="wf-ephemeral-badge" title="Zero-context ephemeral step">
              0-context
            </span>
          ) : !isCmd && step.fresh_session ? (
            <span className="wf-ephemeral-badge" title="Runs in a fresh session">
              fresh session
            </span>
          ) : null}
          <span className={`wf-gate-badge gate-${step.gate}`}>
            <GateIcon gate={step.gate} />
            {gateLabel(step.gate)}
          </span>
          <span className="hop-badge">
            {step.attempts} {step.attempts === 1 ? 'attempt' : 'attempts'}
          </span>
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
          {step.run_id && (
            <button type="button" className="btn btn-sm" onClick={onOpenRuns}>
              <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              View in Runs
            </button>
          )}
          <button
            type="button"
            className="btn-icon"
            aria-label="Close step inspector"
            onClick={onClose}
          >
            <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </button>
        </div>
      </div>

      {isCmd && step.command && (
        <div className="twf-step-inspector-section">
          <span className="twf-step-inspector-label">Shell Command</span>
          <pre className="twf-step-command-code">{step.command}</pre>
        </div>
      )}

      <div className="twf-step-inspector-section">
        <span className="twf-step-inspector-label">{isCmd ? 'Notes' : 'Instruction'}</span>
        <p className="twf-step-inspector-text">
          {step.instruction ||
            (isCmd
              ? `On failure: ${step.on_fail === 'send_back' ? 'loop back to previous agent' : 'pause workflow'}${step.timeout_sec ? ` · Timeout: ${step.timeout_sec}s` : ''}`
              : 'No instruction provided for this step.')}
        </p>
      </div>

      {!isCmd && step.ephemeral && step.role_prompt && (
        <div className="twf-step-inspector-section">
          <span className="twf-step-inspector-label">Role Prompt</span>
          <p className="twf-step-inspector-text">{step.role_prompt}</p>
        </div>
      )}

      {step.summary && (
        <div className="twf-step-inspector-section">
          <span className="twf-step-inspector-label">Summary</span>
          <p className="twf-step-inspector-text">{step.summary}</p>
        </div>
      )}
    </div>
  );
}

export function TaskWorkflowsTab({
  task,
  agents,
  workflows,
  workflowHistory,
  openAttachRequestSeq = 0,
  onWorkflowUpdated,
  onOpenRuns,
  onOpenArtifact,
  onRefresh,
  onError,
}: TaskWorkflowsTabProps): JSX.Element {
  const isDone = task.status === 'done';
  const latestTaskWorkflow = task.workflow ?? null;

  const orderedWorkflows = useMemo(
    () => sortTaskWorkflows(workflowHistory, latestTaskWorkflow),
    [workflowHistory, latestTaskWorkflow]
  );

  const activeCount = useMemo(
    () => orderedWorkflows.filter((wf) => ACTIVE_WORKFLOW_STATUSES.has(wf.status)).length,
    [orderedWorkflows]
  );
  const queuedWorkflows = useMemo(
    () => orderedWorkflows.filter((wf) => wf.status === 'queued'),
    [orderedWorkflows]
  );
  const queuedCount = queuedWorkflows.length;
  const queuedPositionById = useMemo(() => {
    const map = new Map<string, number>();
    queuedWorkflows.forEach((wf, idx) => {
      map.set(wf.id, idx + 1);
    });
    return map;
  }, [queuedWorkflows]);

  const runGroups = useMemo(
    () => summarizeWorkflowRuns(orderedWorkflows),
    [orderedWorkflows]
  );
  const runNumbersById = useMemo(
    () => getWorkflowRunNumbers(orderedWorkflows),
    [orderedWorkflows]
  );

  const hasActiveWorkflow = activeCount > 0;
  const canOpenAttachPanel = !isDone;
  const canAttachNewWorkflow = !isDone && !hasActiveWorkflow;

  const [attachOpen, setAttachOpen] = useState(false);
  const [selectedGroupFilter, setSelectedGroupFilter] = useState<string>('all');
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [selectedSteps, setSelectedSteps] = useState<Record<string, number | null>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmDetachWorkflow, setConfirmDetachWorkflow] = useState<TaskWorkflow | null>(null);
  const [confirmCancelWorkflow, setConfirmCancelWorkflow] = useState<TaskWorkflow | null>(null);

  // Attach panel draft state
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

  const prevTaskIdRef = useRef<string>(task.id);
  const prevAttachSeqRef = useRef<number>(0);

  // Reset tab state cleanly when switching tasks
  useEffect(() => {
    if (prevTaskIdRef.current !== task.id) {
      prevTaskIdRef.current = task.id;
      setExpandedOverrides({});
      setSelectedSteps({});
      setBusyKey(null);
      setConfirmDetachWorkflow(null);
      setConfirmCancelWorkflow(null);
      setAttachOpen(false);
      setSelectedGroupFilter('all');
      prevAttachSeqRef.current = 0;
    }
  }, [task.id]);

  // Reset filter if the selected workflow group disappears
  useEffect(() => {
    if (
      selectedGroupFilter !== 'all' &&
      !runGroups.some((g) => g.key === selectedGroupFilter)
    ) {
      setSelectedGroupFilter('all');
    }
  }, [runGroups, selectedGroupFilter]);

  // Open attach panel when openAttachRequestSeq increments (> 0)
  useEffect(() => {
    if (openAttachRequestSeq > 0 && openAttachRequestSeq !== prevAttachSeqRef.current) {
      prevAttachSeqRef.current = openAttachRequestSeq;
      if (canOpenAttachPanel) {
        setAttachOpen(true);
      }
    } else if (openAttachRequestSeq === 0) {
      prevAttachSeqRef.current = 0;
    }
  }, [openAttachRequestSeq, canOpenAttachPanel]);

  // Close attach panel only when task becomes done
  useEffect(() => {
    if (isDone && attachOpen) {
      setAttachOpen(false);
    }
  }, [isDone, attachOpen]);

  // Reset attach draft whenever the attach panel opens
  useEffect(() => {
    if (!attachOpen) return;
    setAttachMode(workflows.length > 0 ? 'saved' : 'custom');
    setSelectedWorkflowId(workflows[0]?.id ?? '');
    setCustomName('');
    setCustomMaxLoops('2');
    setCustomMaxCost('');
    setSaveAsTemplate(false);
    setCustomSteps([makeCustomStep(agents[0]?.name ?? 'engineer')]);
  }, [attachOpen, task.id]);

  useEffect(() => {
    if (workflows.length > 0 && !workflows.some((w) => w.id === selectedWorkflowId)) {
      setSelectedWorkflowId(workflows[0].id);
    }
  }, [workflows, selectedWorkflowId]);

  const selectedWorkflow = useMemo(
    () => workflows.find((w) => w.id === selectedWorkflowId) ?? null,
    [workflows, selectedWorkflowId]
  );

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
    setBusyKey(key);
    try {
      const updated = await fn();
      onWorkflowUpdated(updated);
      if (refreshAll) {
        onRefresh();
      }
    } catch (err) {
      onError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmCancel = async () => {
    if (!confirmCancelWorkflow) return;
    const targetId = confirmCancelWorkflow.id;
    setBusyKey(`${targetId}:cancel`);
    try {
      const updated = await cancelTaskWorkflow(task.id);
      setConfirmCancelWorkflow(null);
      onWorkflowUpdated(updated);
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmDetach = async () => {
    if (!confirmDetachWorkflow) return;
    setBusyKey(`detach:${confirmDetachWorkflow.id}`);
    try {
      await detachTaskWorkflow(task.id);
      setConfirmDetachWorkflow(null);
      onWorkflowUpdated(null);
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRestartWorkflow = async (wf: TaskWorkflow, queue = false) => {
    setBusyKey(`${wf.id}:${queue ? 'queue' : 'restart'}`);
    try {
      const created = await attachTaskWorkflow(
        task.id,
        buildRestartWorkflowInput(wf, workflows, { queue })
      );
      if (!queue) {
        onWorkflowUpdated(created);
        setAttachOpen(false);
        setExpandedOverrides((prev) => ({ ...prev, [created.id]: true }));
      }
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleQuickAddSaved = async (workflowId: string) => {
    if (attaching || busyKey !== null) return;
    setBusyKey(`quick:${workflowId}`);
    try {
      const shouldQueue = hasActiveWorkflow;
      const created = await attachTaskWorkflow(task.id, {
        workflow_id: workflowId,
        queue: shouldQueue,
        auto_start: !shouldQueue,
      });
      if (!shouldQueue) {
        onWorkflowUpdated(created);
        setExpandedOverrides((prev) => ({ ...prev, [created.id]: true }));
      }
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleStartQueued = async (wf: TaskWorkflow) => {
    setBusyKey(`${wf.id}:start_queued`);
    try {
      const started = await startQueuedTaskWorkflow(task.id, wf.id);
      onWorkflowUpdated(started);
      setExpandedOverrides((prev) => ({ ...prev, [started.id]: true }));
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveQueued = async (wf: TaskWorkflow) => {
    setBusyKey(`${wf.id}:remove_queued`);
    try {
      await removeQueuedTaskWorkflow(task.id, wf.id);
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddCustomStep = () => {
    setCustomSteps((prev) => [...prev, makeCustomStep(agents[0]?.name ?? 'engineer')]);
  };

  const handleUpdateCustomStep = (stepId: string, patch: Partial<WorkflowStepDef>) => {
    setCustomSteps((prev) => prev.map((s) => (s.id === stepId ? { ...s, ...patch } : s)));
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
    setCustomSteps((prev) => (prev.length <= 1 ? prev : prev.filter((s) => s.id !== stepId)));
  };

  const handleAttach = async (autoStart: boolean, queue = false) => {
    if (attaching) return;

    setAttaching(true);
    try {
      let wf: TaskWorkflow;
      const runFlags = queue ? { queue: true, auto_start: false } : { auto_start: autoStart };
      if (attachMode === 'saved') {
        if (!selectedWorkflowId) return;
        wf = await attachTaskWorkflow(task.id, {
          workflow_id: selectedWorkflowId,
          ...runFlags,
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
          ...runFlags,
        });
      }

      if (!queue) {
        onWorkflowUpdated(wf);
        setAttachOpen(false);
        setExpandedOverrides((prev) => ({ ...prev, [wf.id]: true }));
      }
      onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setAttaching(false);
    }
  };

  const toggleCardExpanded = (wfId: string, currentlyExpanded: boolean) => {
    setExpandedOverrides((prev) => ({ ...prev, [wfId]: !currentlyExpanded }));
  };

  const toggleSelectedStep = (wfId: string, stepIndex: number) => {
    setSelectedSteps((prev) => ({
      ...prev,
      [wfId]: prev[wfId] === stepIndex ? null : stepIndex,
    }));
  };

  const countSummary = useMemo(() => {
    if (orderedWorkflows.length === 0) return 'No runs yet';
    const parts = [
      `${orderedWorkflows.length} ${orderedWorkflows.length === 1 ? 'run' : 'runs'}`,
    ];
    if (activeCount > 0) {
      parts.push(`${activeCount} active`);
    }
    if (queuedCount > 0) {
      parts.push(`${queuedCount} queued`);
    }
    return parts.join(' · ');
  }, [orderedWorkflows.length, activeCount, queuedCount]);

  const visibleWorkflows = useMemo(() => {
    if (selectedGroupFilter === 'all') return orderedWorkflows;
    return orderedWorkflows.filter(
      (wf) => wf.name.trim().toLowerCase() === selectedGroupFilter
    );
  }, [orderedWorkflows, selectedGroupFilter]);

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
  const canShowAttachPanel = attachOpen && canOpenAttachPanel;

  const renderCardActions = (wf: TaskWorkflow, isControllable: boolean) => {
    const prefix = `${wf.id}:`;
    const isBusy = busyKey !== null;
    const isQueued = wf.status === 'queued';
    const isTerminal = TERMINAL_WORKFLOW_STATUSES.has(wf.status);
    const canRestartNow = isTerminal && canAttachNewWorkflow;
    const canQueueAgain = isTerminal && !isDone && hasActiveWorkflow;

    return (
      <div className="twf-card-actions">
        {isControllable && wf.status === 'idle' && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={isBusy}
            onClick={() =>
              void runWorkflowAction(`${prefix}start`, () => startTaskWorkflow(task.id), true)
            }
          >
            {busyKey === `${prefix}start` ? (
              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            Start
          </button>
        )}

        {isControllable && wf.status === 'running' && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={isBusy}
            onClick={() =>
              void runWorkflowAction(`${prefix}pause`, () => pauseTaskWorkflow(task.id))
            }
          >
            {busyKey === `${prefix}pause` ? (
              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <Pause size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            Pause
          </button>
        )}

        {isControllable && (wf.status === 'paused' || wf.status === 'failed') && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={isBusy}
            onClick={() =>
              void runWorkflowAction(`${prefix}resume`, () => resumeTaskWorkflow(task.id), true)
            }
          >
            {busyKey === `${prefix}resume` ? (
              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            Resume
          </button>
        )}

        {isControllable &&
          (wf.status === 'waiting_approval' || wf.status === 'paused') && (
            <button
              type="button"
              className={`btn btn-sm${wf.status === 'paused' ? '' : ' btn-primary'}`}
              disabled={isBusy}
              onClick={() =>
                void runWorkflowAction(`${prefix}advance`, () => advanceTaskWorkflow(task.id), true)
              }
            >
              {busyKey === `${prefix}advance` ? (
                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
              ) : (
                <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              )}
              Advance
            </button>
          )}

        {isControllable &&
          (wf.status === 'running' ||
            wf.status === 'waiting_approval' ||
            wf.status === 'paused') && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={isBusy}
              onClick={() =>
                void runWorkflowAction(`${prefix}skip`, () => skipTaskWorkflowStep(task.id), true)
              }
            >
              {busyKey === `${prefix}skip` ? (
                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
              ) : (
                <SkipForward size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              )}
              Skip
            </button>
          )}

        {isControllable &&
          (wf.status === 'running' ||
            wf.status === 'waiting_approval' ||
            wf.status === 'paused') && (
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={isBusy}
              onClick={() => setConfirmCancelWorkflow(wf)}
              title="Cancel this workflow and any active runs"
            >
              {busyKey === `${prefix}cancel` ? (
                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
              ) : (
                <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              )}
              Cancel
            </button>
          )}

        {isQueued && !isDone && !hasActiveWorkflow && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={isBusy}
            onClick={() => void handleStartQueued(wf)}
            title="Start this queued workflow now"
          >
            {busyKey === `${prefix}start_queued` ? (
              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            Start Now
          </button>
        )}

        {isQueued && !isDone && (
          <button
            type="button"
            className="btn btn-sm btn-ghost wf-detach-btn"
            disabled={isBusy}
            onClick={() => void handleRemoveQueued(wf)}
            title="Remove workflow from queue"
          >
            {busyKey === `${prefix}remove_queued` ? (
              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            Remove
          </button>
        )}

        {canRestartNow && (
          <button
            type="button"
            className={wf.status !== 'failed' ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
            disabled={isBusy}
            onClick={() => void handleRestartWorkflow(wf, false)}
            title="Start a new run of this workflow"
          >
            {busyKey === `${prefix}restart` ? (
              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            Restart
          </button>
        )}

        {canQueueAgain && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={isBusy}
            onClick={() => void handleRestartWorkflow(wf, true)}
            title="Add another run of this workflow to the queue"
          >
            {busyKey === `${prefix}queue` ? (
              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            Queue Again
          </button>
        )}

        {isControllable && (
          <button
            type="button"
            className="btn btn-sm btn-ghost wf-detach-btn"
            disabled={isBusy}
            onClick={() => setConfirmDetachWorkflow(wf)}
            title="Detach workflow from task"
          >
            {busyKey === `detach:${wf.id}` ? (
              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <Unlink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            Detach
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="twf-tab">
      <div className="twf-toolbar">
        <div className="twf-toolbar-info">
          <h3 className="twf-toolbar-title">Task Workflows</h3>
          <span className="twf-toolbar-summary">{countSummary}</span>
        </div>

        {canOpenAttachPanel && !canShowAttachPanel && (
          <div className="twf-toolbar-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setAttachOpen(true)}
            >
              <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              {hasActiveWorkflow
                ? 'Queue Workflow'
                : orderedWorkflows.length > 0
                  ? 'Run Another Workflow'
                  : 'Attach Workflow'}
            </button>
          </div>
        )}
      </div>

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
                  Custom Workflow
                </button>
              </div>
              <button
                type="button"
                className="btn-icon"
                aria-label="Close attach workflow panel"
                onClick={() => setAttachOpen(false)}
              >
                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </button>
            </div>

            {hasActiveWorkflow && (
              <div className="twf-queue-banner" role="status">
                <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                <span>
                  A workflow is currently active — added workflows will queue and start
                  automatically when it completes.
                </span>
              </div>
            )}

            {attachMode === 'saved' ? (
              <div className="wf-attach-body">
                {workflows.length > 0 && (
                  <div
                    className="twf-saved-grid"
                    role="listbox"
                    aria-label="Select saved workflow"
                  >
                    {workflows.map((w) => {
                      const isSelected = w.id === selectedWorkflowId;
                      const isQuickBusy = busyKey === `quick:${w.id}`;
                      const chainPreview = w.steps
                        .map((s) => (isCommandStep(s) ? `⌘${s.agent || 'verify'}` : `@${s.agent}`))
                        .join(' → ');
                      return (
                        <div
                          key={w.id}
                          role="option"
                          tabIndex={0}
                          aria-selected={isSelected}
                          className={`twf-saved-card${isSelected ? ' is-selected' : ''}`}
                          onClick={() => setSelectedWorkflowId(w.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedWorkflowId(w.id);
                            }
                          }}
                        >
                          <div className="twf-saved-card-top">
                            <span className="twf-saved-card-name" title={w.name}>
                              {w.name}
                            </span>
                            <button
                              type="button"
                              className="twf-saved-card-quick"
                              disabled={attaching || busyKey !== null}
                              aria-label={
                                hasActiveWorkflow
                                  ? `Queue ${w.name}`
                                  : `Attach and start ${w.name}`
                              }
                              title={
                                hasActiveWorkflow
                                  ? `Queue "${w.name}" immediately`
                                  : `Attach & start "${w.name}" immediately`
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleQuickAddSaved(w.id);
                              }}
                            >
                              {isQuickBusy ? (
                                <Loader2
                                  size={ICON_SIZE.xs}
                                  strokeWidth={ICON_STROKE}
                                  className="spin"
                                />
                              ) : (
                                <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              )}
                              <span>{hasActiveWorkflow ? 'Queue' : 'Run'}</span>
                            </button>
                          </div>
                          <div className="twf-saved-card-chain" title={chainPreview}>
                            {chainPreview || 'No steps'}
                          </div>
                          <div className="twf-saved-card-meta">
                            <span>
                              {w.steps.length} {w.steps.length === 1 ? 'step' : 'steps'}
                            </span>
                            {w.max_loops > 0 && <span>· {w.max_loops} loops</span>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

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
                  <button type="button" className="btn btn-sm" onClick={handleAddCustomStep}>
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
                onClick={() => setAttachOpen(false)}
                disabled={attaching}
              >
                {hasActiveWorkflow ? 'Done' : 'Cancel'}
              </button>
              {hasActiveWorkflow ? (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={!canSubmitAttach}
                  onClick={() => void handleAttach(false, true)}
                >
                  {attaching ? (
                    <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                  Add to Queue
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!canSubmitAttach}
                    onClick={() => void handleAttach(false, false)}
                  >
                    Attach Idle
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={!canSubmitAttach}
                    onClick={() => void handleAttach(true, false)}
                  >
                    {attaching ? (
                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    )}
                    Attach &amp; Start
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {orderedWorkflows.length === 0 && !canShowAttachPanel && (
        <div className="twf-empty">
          <div className="twf-empty-icon">
            <GitBranch size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} aria-hidden="true" />
          </div>
          <h4 className="twf-empty-title">No workflows attached yet</h4>
          <p className="twf-empty-desc">
            Workflows coordinate multi-agent steps in sequence with optional approval gates
            and automatic loop-back retries.
          </p>
          {task.status === 'open' && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setAttachOpen(true)}
            >
              <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Attach Workflow
            </button>
          )}
        </div>
      )}

      {orderedWorkflows.length > 1 && (
        <div className="twf-filter-bar" role="group" aria-label="Filter workflow runs">
          <button
            type="button"
            className={`filter-pill filter-pill-raw twf-filter-pill${
              selectedGroupFilter === 'all' ? ' active' : ''
            }`}
            onClick={() => setSelectedGroupFilter('all')}
          >
            <span>All ({orderedWorkflows.length})</span>
          </button>
          {runGroups.map((group) => {
            const countParts: string[] = [];
            if (group.active > 0) countParts.push(`${group.active} active`);
            if (group.queued > 0) countParts.push(`${group.queued} queued`);
            if (group.completed > 0) countParts.push(`${group.completed} done`);
            if (group.failed > 0) countParts.push(`${group.failed} failed`);
            return (
              <button
                key={group.key}
                type="button"
                className={`filter-pill filter-pill-raw twf-filter-pill${
                  selectedGroupFilter === group.key ? ' active' : ''
                }`}
                onClick={() => setSelectedGroupFilter(group.key)}
              >
                <span>
                  {group.name} ({group.total})
                </span>
                {countParts.length > 0 && (
                  <span className="twf-filter-counts">· {countParts.join(', ')}</span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {visibleWorkflows.length > 0 && (
        <div className="twf-list">
          {visibleWorkflows.map((wf, idx) => {
            const progress = getWorkflowProgress(wf);
            const model = buildWorkflowFlowchart(wf);
            const missingAgents = findMissingWorkflowAgents(wf.steps, agents);
            const duration = formatWorkflowDuration(wf.created_at, wf.completed_at);
            const createdLabel = formatCreatedAt(wf.created_at);
            const isExpanded = expandedOverrides[wf.id] ?? idx === 0;
            const isActiveCard = progress.isActive;
            const isQueuedCard = progress.isQueued;
            const isControllable =
              !isDone &&
              !isQueuedCard &&
              Boolean(latestTaskWorkflow && wf.id === latestTaskWorkflow.id);
            const showCardActions =
              isControllable ||
              (isQueuedCard && !isDone) ||
              (progress.isTerminal && !isDone);
            const selectedStepIndex = selectedSteps[wf.id] ?? null;
            const selectedStep =
              selectedStepIndex !== null ? wf.steps[selectedStepIndex] ?? null : null;
            const runNumberInfo = runNumbersById.get(wf.id);
            const queuePos = queuedPositionById.get(wf.id);
            const runBadgeLabel = isActiveCard
              ? 'Active'
              : isQueuedCard
                ? `Queued #${queuePos ?? 1}`
                : runNumberInfo && runNumberInfo.totalForWorkflow > 1
                  ? `Run #${runNumberInfo.runNumber} of ${runNumberInfo.totalForWorkflow}`
                  : idx === 0
                    ? 'Latest'
                    : 'Run #1';
            const bodyId = `twf-card-body-${wf.id}`;

            return (
              <section
                key={wf.id}
                className={`twf-card${isActiveCard ? ' is-active' : ''}${isQueuedCard ? ' is-queued' : ''}${isExpanded ? ' is-expanded' : ''}`}
              >
                <div className="twf-card-header">
                  <button
                    type="button"
                    className={`wf-expand-btn${missingAgents.length > 0 ? ' has-warning' : ''}`}
                    aria-expanded={isExpanded}
                    aria-controls={bodyId}
                    aria-label={
                      isExpanded ? `Collapse ${wf.name}` : `Expand ${wf.name}`
                    }
                    title={isExpanded ? 'Collapse workflow' : 'Expand workflow'}
                    onClick={() => toggleCardExpanded(wf.id, isExpanded)}
                  >
                    {isExpanded ? (
                      <ChevronDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    ) : (
                      <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    )}
                  </button>

                  <div className="twf-card-heading">
                    <div className="twf-card-title-row">
                      <span
                        className={`badge badge-status wf-status-pill ${
                          isActiveCard
                            ? 'badge-running'
                            : isQueuedCard
                              ? 'badge-info'
                              : 'badge-idle'
                        }`}
                      >
                        {runBadgeLabel}
                      </span>
                      <h4 className="twf-card-title">{wf.name}</h4>
                      <span
                        className={`badge badge-status wf-status-pill ${statusBadgeClass(wf.status)}`}
                      >
                        {wf.status === 'running' ? (
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : wf.status === 'waiting_approval' ? (
                          <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        ) : (
                          <span className="dot" />
                        )}
                        {statusLabel(wf.status)}
                      </span>
                      {missingAgents.length > 0 && (
                        <span
                          className="wf-missing-badge"
                          title={`Missing agents: ${missingAgents.map((n) => `@${n}`).join(', ')}`}
                        >
                          <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          {missingAgents.length} missing
                        </span>
                      )}
                    </div>

                    <div className="twf-card-meta">
                      <span>
                        {progress.completedSteps}/{progress.totalSteps}{' '}
                        {progress.totalSteps === 1 ? 'step' : 'steps'}
                      </span>
                      {(wf.max_loops > 0 || wf.loop_count > 0) && (
                        <>
                          <span className="twf-card-meta-sep" aria-hidden="true">
                            ·
                          </span>
                          <span className="hop-badge">
                            loops {wf.loop_count}/{wf.max_loops}
                          </span>
                        </>
                      )}
                      {wf.max_cost_usd !== null && (
                        <>
                          <span className="twf-card-meta-sep" aria-hidden="true">
                            ·
                          </span>
                          <span className="hop-badge bobcoin-amount" title="Max cost (Bobcoins)">
                            cap <BobcoinIcon size={ICON_SIZE.xs} />
                            {wf.max_cost_usd.toFixed(2)}
                          </span>
                        </>
                      )}
                      {(duration || createdLabel) && (
                        <>
                          <span className="twf-card-meta-sep" aria-hidden="true">
                            ·
                          </span>
                          <span title={wf.created_at}>
                            {duration}
                            {duration && createdLabel ? ' · ' : ''}
                            {createdLabel}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  {showCardActions && renderCardActions(wf, isControllable)}
                </div>

                {wf.last_error && (
                  <div className="wf-error-inline" role="alert">
                    <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    <span>{wf.last_error}</span>
                  </div>
                )}

                {isExpanded && (
                  <div id={bodyId} className="twf-card-body">
                    {missingAgents.length > 0 && (
                      <div className="wf-missing-warning">
                        <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        <span>
                          Missing project {missingAgents.length === 1 ? 'agent' : 'agents'}:{' '}
                          {missingAgents.map((n) => `@${n}`).join(', ')}
                        </span>
                      </div>
                    )}

                    <div className="twf-flowchart-scroll">
                      <div className="twf-flowchart-track">
                        {model.nodes.map((node, nodeIdx) => (
                          <Fragment key={node.id}>
                            {nodeIdx > 0 && model.edges[nodeIdx - 1] && (
                              <FlowchartEdgeView edge={model.edges[nodeIdx - 1]} />
                            )}
                            <FlowchartNodeView
                              node={node}
                              selected={
                                node.kind === 'step' &&
                                node.stepIndex !== undefined &&
                                selectedStepIndex === node.stepIndex
                              }
                              onSelectStep={(stepIdx) => toggleSelectedStep(wf.id, stepIdx)}
                            />
                          </Fragment>
                        ))}
                      </div>
                      {model.loop && model.loop.enabled && (
                        <div className="twf-loop-bar">
                          <Repeat size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden="true" />
                          <span>
                            Loop-back up to {model.loop.maxLoops}× (used {model.loop.loopCount}/
                            {model.loop.maxLoops})
                          </span>
                        </div>
                      )}
                    </div>

                    {selectedStep && selectedStepIndex !== null && (
                      <StepInspector
                        step={selectedStep}
                        stepIndex={selectedStepIndex}
                        onOpenRuns={onOpenRuns}
                        onOpenArtifact={onOpenArtifact}
                        onClose={() =>
                          setSelectedSteps((prev) => ({ ...prev, [wf.id]: null }))
                        }
                      />
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={confirmCancelWorkflow !== null}
        title={
          confirmCancelWorkflow
            ? `Cancel "${confirmCancelWorkflow.name}"?`
            : 'Cancel workflow?'
        }
        description={
          confirmCancelWorkflow
            ? `Cancel workflow "${confirmCancelWorkflow.name}" and stop any active agent runs?`
            : ''
        }
        confirmLabel="Cancel Workflow"
        variant="danger"
        busy={confirmCancelWorkflow !== null && busyKey === `${confirmCancelWorkflow.id}:cancel`}
        onConfirm={() => void handleConfirmCancel()}
        onCancel={() => {
          if (!confirmCancelWorkflow || busyKey !== `${confirmCancelWorkflow.id}:cancel`) {
            setConfirmCancelWorkflow(null);
          }
        }}
      />

      <ConfirmDialog
        open={confirmDetachWorkflow !== null}
        title={
          confirmDetachWorkflow
            ? `Detach "${confirmDetachWorkflow.name}"?`
            : 'Detach workflow?'
        }
        description={
          confirmDetachWorkflow
            ? `Detach workflow "${confirmDetachWorkflow.name}" from this task?`
            : ''
        }
        confirmLabel="Detach"
        variant="danger"
        busy={confirmDetachWorkflow !== null && busyKey === `detach:${confirmDetachWorkflow.id}`}
        onConfirm={() => void handleConfirmDetach()}
        onCancel={() => {
          if (confirmDetachWorkflow && busyKey !== `detach:${confirmDetachWorkflow.id}`) {
            setConfirmDetachWorkflow(null);
          }
        }}
      />
    </div>
  );
}
