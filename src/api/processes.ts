import type {
  CreateProjectRunConfigInput,
  ProcessLogStreamFrame,
  ProcessLogsResponse,
  ProjectRunConfig,
  ProjectRunConfigsResponse,
  StartTaskProcessInput,
  StartTaskProcessResult,
  TaskProcess,
  UpdateProjectRunConfigInput,
} from '../../shared/types/processes.ts';
import { apiFetch } from './client.ts';

export function listProjectRunConfigs(
  projectId: string,
  taskId?: string
): Promise<ProjectRunConfigsResponse> {
  const qs = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
  return apiFetch<ProjectRunConfigsResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/run-configs${qs}`
  );
}

export function createProjectRunConfig(
  projectId: string,
  input: Omit<CreateProjectRunConfigInput, 'project_id'> & { project_id?: string }
): Promise<ProjectRunConfig> {
  return apiFetch<ProjectRunConfig>(
    `/api/projects/${encodeURIComponent(projectId)}/run-configs`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  );
}

export function updateProjectRunConfig(
  projectId: string,
  configId: string,
  input: UpdateProjectRunConfigInput
): Promise<ProjectRunConfig> {
  return apiFetch<ProjectRunConfig>(
    `/api/projects/${encodeURIComponent(projectId)}/run-configs/${encodeURIComponent(configId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    }
  );
}

export function deleteProjectRunConfig(
  projectId: string,
  configId: string
): Promise<{ ok: true; id: string }> {
  return apiFetch<{ ok: true; id: string }>(
    `/api/projects/${encodeURIComponent(projectId)}/run-configs/${encodeURIComponent(configId)}`,
    { method: 'DELETE' }
  );
}

export function listTaskProcesses(taskId: string): Promise<TaskProcess[]> {
  return apiFetch<TaskProcess[]>(`/api/tasks/${encodeURIComponent(taskId)}/processes`);
}

export function startTaskProcess(
  taskId: string,
  input: StartTaskProcessInput
): Promise<StartTaskProcessResult> {
  return apiFetch<StartTaskProcessResult>(
    `/api/tasks/${encodeURIComponent(taskId)}/processes`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  );
}

export function stopTaskProcess(taskId: string, procId: string): Promise<TaskProcess> {
  return apiFetch<TaskProcess>(
    `/api/tasks/${encodeURIComponent(taskId)}/processes/${encodeURIComponent(procId)}/stop`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  );
}

export function restartTaskProcess(
  taskId: string,
  procId: string,
  opts?: { wait_for?: string; wait_port?: boolean; timeout_sec?: number }
): Promise<StartTaskProcessResult> {
  return apiFetch<StartTaskProcessResult>(
    `/api/tasks/${encodeURIComponent(taskId)}/processes/${encodeURIComponent(procId)}/restart`,
    {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }
  );
}

export function deleteTaskProcess(
  taskId: string,
  procId: string,
  opts?: { force?: boolean }
): Promise<{ deleted: true; id: string }> {
  const qs = opts?.force ? '?force=1' : '';
  return apiFetch<{ deleted: true; id: string }>(
    `/api/tasks/${encodeURIComponent(taskId)}/processes/${encodeURIComponent(procId)}${qs}`,
    { method: 'DELETE' }
  );
}

export function getTaskProcessLogs(
  taskId: string,
  procId: string,
  opts?: {
    tail?: number;
    head?: number;
    afterSeq?: number;
    grep?: string;
    stream?: string;
    since?: string;
  }
): Promise<ProcessLogsResponse> {
  const params = new URLSearchParams();
  if (opts?.tail !== undefined) params.set('tail', String(opts.tail));
  if (opts?.head !== undefined) params.set('head', String(opts.head));
  if (opts?.afterSeq !== undefined) params.set('afterSeq', String(opts.afterSeq));
  if (opts?.grep !== undefined && opts.grep !== '') params.set('grep', opts.grep);
  if (opts?.stream !== undefined && opts.stream !== '') params.set('stream', opts.stream);
  if (opts?.since !== undefined && opts.since !== '') params.set('since', opts.since);
  const qs = params.toString();
  return apiFetch<ProcessLogsResponse>(
    `/api/tasks/${encodeURIComponent(taskId)}/processes/${encodeURIComponent(procId)}/logs${
      qs ? `?${qs}` : ''
    }`
  );
}

export function getTaskProcessLogDownloadUrl(taskId: string, procId: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/processes/${encodeURIComponent(procId)}/logs?download=1`;
}

export function subscribeProcessLogs(
  taskId: string,
  procId: string,
  opts: {
    afterSeq?: number;
    onFrame: (frame: ProcessLogStreamFrame) => void;
    onError?: () => void;
  }
): { close: () => void } {
  const params = new URLSearchParams();
  if (opts.afterSeq !== undefined) {
    params.set('afterSeq', String(opts.afterSeq));
  }
  const qs = params.toString();
  const url = `/api/tasks/${encodeURIComponent(taskId)}/processes/${encodeURIComponent(procId)}/logs/stream${
    qs ? `?${qs}` : ''
  }`;

  let closed = false;
  const es = new EventSource(url);

  es.onmessage = (event) => {
    if (closed) return;
    try {
      const parsed = JSON.parse(event.data) as ProcessLogStreamFrame;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        return;
      }
      opts.onFrame(parsed);
    } catch {
      // Ignore malformed SSE frames.
    }
  };

  es.onerror = () => {
    if (closed) return;
    opts.onError?.();
  };

  return {
    close: () => {
      if (closed) return;
      closed = true;
      es.onmessage = null;
      es.onerror = null;
      es.close();
    },
  };
}
