import type {
  AttachTaskWorkflowInput,
  TaskWorkflow,
  TaskWorkflowStatus,
  TaskWorkflowStepState,
  TaskWorkflowStepStatus,
  Workflow,
  WorkflowStepDef,
  WorkflowStepGate,
} from '../../api';

export function isCommandStep(
  step: Pick<WorkflowStepDef, 'type'> | null | undefined
): boolean {
  return step?.type === 'command';
}

export function formatCommandDuration(durationMs: number | null | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return '';
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  const totalSec = durationMs / 1000;
  if (totalSec < 10) {
    return `${totalSec.toFixed(1)}s`;
  }
  if (totalSec < 60) {
    return `${Math.round(totalSec)}s`;
  }
  const minutes = Math.floor(totalSec / 60);
  const seconds = Math.round(totalSec % 60);
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function serializeWorkflowStepDef(step: WorkflowStepDef): WorkflowStepDef {
  if (step.type === 'command') {
    const label = step.agent.trim() || 'verify';
    const command = step.command?.trim() ?? '';
    const out: WorkflowStepDef = {
      type: 'command',
      agent: label,
      command,
      gate: step.gate,
      on_fail: step.on_fail === 'send_back' ? 'send_back' : 'pause',
      save_artifact: step.save_artifact !== false,
    };
    if (step.instruction?.trim()) {
      out.instruction = step.instruction.trim();
    }
    if (
      typeof step.timeout_sec === 'number' &&
      Number.isFinite(step.timeout_sec) &&
      step.timeout_sec >= 5 &&
      step.timeout_sec <= 3600
    ) {
      out.timeout_sec = Math.round(step.timeout_sec);
    }
    return out;
  }

  return {
    agent: step.agent.trim(),
    gate: step.gate,
    ...(step.instruction?.trim() ? { instruction: step.instruction.trim() } : {}),
    ...(step.ephemeral ? { ephemeral: true } : {}),
    ...(step.ephemeral && step.role_prompt?.trim()
      ? { role_prompt: step.role_prompt.trim() }
      : {}),
    ...(!step.ephemeral && step.fresh_session ? { fresh_session: true } : {}),
  };
}

export const TERMINAL_WORKFLOW_STATUSES: ReadonlySet<TaskWorkflowStatus> =
  new Set<TaskWorkflowStatus>(['completed', 'failed', 'cancelled']);

export const ACTIVE_WORKFLOW_STATUSES: ReadonlySet<TaskWorkflowStatus> =
  new Set<TaskWorkflowStatus>([
    'idle',
    'running',
    'paused',
    'waiting_approval',
  ]);

export interface FlowchartNode {
  id: string;
  kind: 'start' | 'step' | 'end';
  label: string;
  status: TaskWorkflowStepStatus | TaskWorkflowStatus;
  isCurrent: boolean;
  stepIndex?: number;
  step?: TaskWorkflowStepState;
}

export interface FlowchartEdge {
  id: string;
  from: string;
  to: string;
  gate?: WorkflowStepGate;
  state: 'done' | 'active' | 'pending' | 'failed';
}

export interface FlowchartLoopInfo {
  enabled: boolean;
  loopCount: number;
  maxLoops: number;
  fromNodeId: string;
  toNodeId: string;
}

export interface WorkflowFlowchartModel {
  nodes: FlowchartNode[];
  edges: FlowchartEdge[];
  loop: FlowchartLoopInfo | null;
}

export interface WorkflowProgress {
  completedSteps: number;
  totalSteps: number;
  currentStepNumber: number;
  isTerminal: boolean;
  isQueued: boolean;
  isActive: boolean;
}

export interface WorkflowRunGroupSummary {
  key: string;
  name: string;
  total: number;
  active: number;
  queued: number;
  completed: number;
  failed: number;
  cancelled: number;
  latestStatus: TaskWorkflowStatus;
}

function edgeStateForStatus(
  status: TaskWorkflowStepStatus | TaskWorkflowStatus
): FlowchartEdge['state'] {
  if (status === 'completed' || status === 'skipped') {
    return 'done';
  }
  if (status === 'failed') {
    return 'failed';
  }
  if (status === 'running' || status === 'waiting_approval') {
    return 'active';
  }
  return 'pending';
}

function endNodeLabel(status: TaskWorkflowStatus): string {
  switch (status) {
    case 'completed':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    default:
      return 'End';
  }
}

export function buildWorkflowFlowchart(workflow: TaskWorkflow): WorkflowFlowchartModel {
  const isTerminal = TERMINAL_WORKFLOW_STATUSES.has(workflow.status);
  const isQueued = workflow.status === 'queued';
  const nodes: FlowchartNode[] = [
    {
      id: 'start',
      kind: 'start',
      label: 'Start',
      status: workflow.status === 'idle' || isQueued ? workflow.status : 'completed',
      isCurrent: workflow.status === 'idle',
    },
  ];

  for (let i = 0; i < workflow.steps.length; i += 1) {
    const step = workflow.steps[i];
    const isCurrent =
      !isQueued &&
      i === workflow.current_step_index &&
      workflow.status !== 'completed' &&
      workflow.status !== 'cancelled';

    nodes.push({
      id: `step-${i}`,
      kind: 'step',
      label: step.agent || (isCommandStep(step) ? 'verify' : ''),
      status: step.status,
      isCurrent,
      stepIndex: i,
      step,
    });
  }

  nodes.push({
    id: 'end',
    kind: 'end',
    label: endNodeLabel(workflow.status),
    status: isTerminal ? workflow.status : 'pending',
    isCurrent: isTerminal,
  });

  const edges: FlowchartEdge[] = [];
  for (let i = 0; i < nodes.length - 1; i += 1) {
    const from = nodes[i];
    const to = nodes[i + 1];
    let state: FlowchartEdge['state'] = 'pending';
    if (from.kind === 'start') {
      state = workflow.status !== 'idle' && workflow.status !== 'queued' ? 'done' : 'pending';
    } else {
      state = edgeStateForStatus(from.status);
    }

    const edge: FlowchartEdge = {
      id: `edge-${from.id}-${to.id}`,
      from: from.id,
      to: to.id,
      state,
    };
    if (from.kind === 'step' && from.step) {
      edge.gate = from.step.gate;
    }
    edges.push(edge);
  }

  const loop: FlowchartLoopInfo | null =
    workflow.max_loops > 0 && workflow.steps.length > 0
      ? {
          enabled: true,
          loopCount: workflow.loop_count,
          maxLoops: workflow.max_loops,
          fromNodeId: `step-${workflow.steps.length - 1}`,
          toNodeId: 'step-0',
        }
      : null;

  return { nodes, edges, loop };
}

export function getWorkflowProgress(workflow: TaskWorkflow): WorkflowProgress {
  const totalSteps = workflow.steps.length;
  const completedSteps = workflow.steps.filter(
    (step) => step.status === 'completed' || step.status === 'skipped'
  ).length;
  const isTerminal = TERMINAL_WORKFLOW_STATUSES.has(workflow.status);
  const isQueued = workflow.status === 'queued';
  const isActive = ACTIVE_WORKFLOW_STATUSES.has(workflow.status);
  const currentStepNumber =
    totalSteps === 0 ? 0 : Math.min(Math.max(workflow.current_step_index + 1, 1), totalSteps);

  return {
    completedSteps,
    totalSteps,
    currentStepNumber,
    isTerminal,
    isQueued,
    isActive,
  };
}

function parseTimestampMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function workflowSortRank(status: TaskWorkflowStatus): number {
  if (ACTIVE_WORKFLOW_STATUSES.has(status)) return 0;
  if (status === 'queued') return 1;
  return 2;
}

export function sortTaskWorkflows(
  history: TaskWorkflow[],
  latest?: TaskWorkflow | null
): TaskWorkflow[] {
  const byId = new Map<string, TaskWorkflow>();
  for (const wf of history) {
    byId.set(wf.id, wf);
  }
  if (latest) {
    byId.set(latest.id, latest);
  }

  return Array.from(byId.values()).sort((a, b) => {
    const aRank = workflowSortRank(a.status);
    const bRank = workflowSortRank(b.status);
    if (aRank !== bRank) {
      return aRank - bRank;
    }
    if (aRank === 1) {
      // Queued workflows run oldest-first (FIFO)
      return parseTimestampMs(a.created_at) - parseTimestampMs(b.created_at);
    }
    return parseTimestampMs(b.created_at) - parseTimestampMs(a.created_at);
  });
}

export function summarizeWorkflowRuns(workflows: TaskWorkflow[]): WorkflowRunGroupSummary[] {
  const groups = new Map<string, WorkflowRunGroupSummary>();
  // Order by active -> queued (FIFO) -> terminal (newest-first) so latestStatus reflects priority
  const ordered = sortTaskWorkflows(workflows);
  for (const wf of ordered) {
    const key = wf.name.trim().toLowerCase();
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        name: wf.name.trim(),
        total: 0,
        active: 0,
        queued: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        latestStatus: wf.status,
      };
      groups.set(key, group);
    }
    group.total += 1;
    if (ACTIVE_WORKFLOW_STATUSES.has(wf.status)) {
      group.active += 1;
    } else if (wf.status === 'queued') {
      group.queued += 1;
    } else if (wf.status === 'completed') {
      group.completed += 1;
    } else if (wf.status === 'failed') {
      group.failed += 1;
    } else if (wf.status === 'cancelled') {
      group.cancelled += 1;
    }
  }
  return Array.from(groups.values());
}

export function getWorkflowRunNumbers(
  workflows: TaskWorkflow[]
): Map<string, { runNumber: number; totalForWorkflow: number }> {
  const byName = new Map<string, TaskWorkflow[]>();
  for (const wf of workflows) {
    const key = wf.name.trim().toLowerCase();
    const list = byName.get(key);
    if (list) {
      list.push(wf);
    } else {
      byName.set(key, [wf]);
    }
  }

  const result = new Map<string, { runNumber: number; totalForWorkflow: number }>();
  for (const list of byName.values()) {
    const chronological = [...list].sort(
      (a, b) => parseTimestampMs(a.created_at) - parseTimestampMs(b.created_at)
    );
    const totalForWorkflow = chronological.length;
    chronological.forEach((wf, idx) => {
      result.set(wf.id, { runNumber: idx + 1, totalForWorkflow });
    });
  }
  return result;
}

export function formatWorkflowDuration(
  createdAt: string,
  completedAt: string | null,
  nowMs?: number
): string {
  const startMs = Date.parse(createdAt);
  if (!Number.isFinite(startMs)) {
    return '';
  }

  let endMs: number;
  if (completedAt) {
    const parsedEnd = Date.parse(completedAt);
    endMs = Number.isFinite(parsedEnd)
      ? parsedEnd
      : typeof nowMs === 'number' && Number.isFinite(nowMs)
        ? nowMs
        : Date.now();
  } else {
    endMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  }

  const totalSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (totalSeconds < 60) {
    return '< 1m';
  }

  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

export function buildRestartWorkflowInput(
  workflow: TaskWorkflow,
  savedWorkflows: Workflow[],
  opts?: { queue?: boolean }
): AttachTaskWorkflowInput {
  const shouldQueue = Boolean(opts?.queue);
  const runFlags = shouldQueue
    ? { queue: true, auto_start: false }
    : { auto_start: true };

  if (
    workflow.workflow_id &&
    savedWorkflows.some((w) => w.id === workflow.workflow_id)
  ) {
    return {
      workflow_id: workflow.workflow_id,
      ...runFlags,
    };
  }

  return {
    name: workflow.name,
    max_loops: workflow.max_loops,
    max_cost_usd: workflow.max_cost_usd,
    steps: workflow.steps.map((s) => serializeWorkflowStepDef(s)),
    ...runFlags,
  };
}
