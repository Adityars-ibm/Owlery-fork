import type { TaskWorkflow, Workflow, WorkflowStepDef } from '../../shared/types/domain.ts';
import { apiFetch } from './client.ts';

export interface CreateWorkflowInput {
  name: string;
  description?: string;
  max_loops?: number;
  max_cost_usd?: number | null;
  steps: WorkflowStepDef[];
}

export interface UpdateWorkflowInput {
  name?: string;
  description?: string;
  max_loops?: number;
  max_cost_usd?: number | null;
  steps?: WorkflowStepDef[];
}

export interface AttachTaskWorkflowInput {
  workflow_id?: string;
  name?: string;
  description?: string;
  max_loops?: number;
  max_cost_usd?: number | null;
  steps?: WorkflowStepDef[];
  save_as_template?: boolean;
  initial_prompt?: string;
  auto_start?: boolean;
  queue?: boolean;
}

export function listWorkflows(projectId: string): Promise<Workflow[]> {
  return apiFetch<Workflow[]>(`/api/projects/${encodeURIComponent(projectId)}/workflows`);
}

export function createWorkflow(projectId: string, input: CreateWorkflowInput): Promise<Workflow> {
  return apiFetch<Workflow>(`/api/projects/${encodeURIComponent(projectId)}/workflows`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateWorkflow(workflowId: string, input: UpdateWorkflowInput): Promise<Workflow> {
  return apiFetch<Workflow>(`/api/workflows/${encodeURIComponent(workflowId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function deleteWorkflow(workflowId: string): Promise<void> {
  await apiFetch<unknown>(`/api/workflows/${encodeURIComponent(workflowId)}`, {
    method: 'DELETE',
  });
}

export function getTaskWorkflow(taskId: string): Promise<TaskWorkflow | null> {
  return apiFetch<TaskWorkflow | null>(`/api/tasks/${encodeURIComponent(taskId)}/workflow`);
}

export function listTaskWorkflows(taskId: string): Promise<TaskWorkflow[]> {
  return apiFetch<TaskWorkflow[]>(`/api/tasks/${encodeURIComponent(taskId)}/workflows`);
}

export function attachTaskWorkflow(
  taskId: string,
  input: AttachTaskWorkflowInput
): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function detachTaskWorkflow(taskId: string): Promise<void> {
  await apiFetch<unknown>(`/api/tasks/${encodeURIComponent(taskId)}/workflow`, {
    method: 'DELETE',
  });
}

export async function removeQueuedTaskWorkflow(
  taskId: string,
  workflowId: string
): Promise<void> {
  await apiFetch<unknown>(
    `/api/tasks/${encodeURIComponent(taskId)}/workflows/${encodeURIComponent(workflowId)}`,
    { method: 'DELETE' }
  );
}

export function startQueuedTaskWorkflow(
  taskId: string,
  workflowId: string
): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(
    `/api/tasks/${encodeURIComponent(taskId)}/workflows/${encodeURIComponent(workflowId)}/start`,
    { method: 'POST', body: JSON.stringify({}) }
  );
}

export function startTaskWorkflow(taskId: string, prompt?: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/start`, {
    method: 'POST',
    body: JSON.stringify(prompt ? { prompt } : {}),
  });
}

export function pauseTaskWorkflow(taskId: string, reason?: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/pause`, {
    method: 'POST',
    body: JSON.stringify(reason ? { reason } : {}),
  });
}

export function resumeTaskWorkflow(taskId: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/resume`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function cancelTaskWorkflow(taskId: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/cancel`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function advanceTaskWorkflow(taskId: string, note?: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/advance`, {
    method: 'POST',
    body: JSON.stringify(note ? { note } : {}),
  });
}

export function skipTaskWorkflowStep(taskId: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/skip`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function sendBackTaskWorkflow(
  taskId: string,
  target: string | number,
  feedback: string
): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/send-back`, {
    method: 'POST',
    body: JSON.stringify({ target, feedback }),
  });
}

export function completeTaskWorkflow(taskId: string, summary?: string): Promise<TaskWorkflow> {
  return apiFetch<TaskWorkflow>(`/api/tasks/${encodeURIComponent(taskId)}/workflow/complete`, {
    method: 'POST',
    body: JSON.stringify(summary ? { summary } : {}),
  });
}
