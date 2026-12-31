import type {
  Agent,
  AgentStatus,
  Memory,
  Project,
  ResetProjectDeletedCounts,
  ResetProjectOptions,
  Run,
} from '../../shared/types/domain.ts';
import type { DiscoveredSkill } from '../../shared/types/skills.ts';
import { apiFetch } from './client.ts';

export interface Health {
  ok: boolean;
  bobAvailable: boolean;
  platform?: string;
  native_folder_picker?: boolean;
}

export interface BrowseFolderEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface BrowseFolderResult {
  path: string;
  parent: string | null;
  dirs: BrowseFolderEntry[];
}

export interface PickFolderResult {
  path: string | null;
  cancelled: boolean;
}

export interface CreateProjectInput {
  name: string;
  path: string;
  description?: string;
  github_issues_repo?: string | null;
  github_queue_limit?: number | null;
  worktree_setup_command?: string | null;
  ci_auto_fix_enabled?: boolean;
  ci_auto_fix_max_attempts?: number;
  ci_log_command?: string | null;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  github_issues_repo?: string | null;
  github_queue_limit?: number | null;
  worktree_setup_command?: string | null;
  ci_auto_fix_enabled?: boolean;
  ci_auto_fix_max_attempts?: number;
  ci_log_command?: string | null;
}

export interface ResetProjectResult {
  ok: true;
  project: Project;
  deleted: ResetProjectDeletedCounts;
}

export interface CreateAgentInput {
  name: string;
  role_prompt: string;
  subscriptions?: string[];
  max_turns?: number | null;
  max_cost_usd?: number | null;
  allow_mcp?: boolean;
}

export interface UpdateAgentInput {
  name?: string;
  role_prompt?: string;
  subscriptions?: string[];
  status?: AgentStatus;
  max_turns?: number | null;
  max_cost_usd?: number | null;
  allow_mcp?: boolean;
  bob_session_id?: string | null;
}

export interface CreateMemoryInput {
  key: string;
  content: string;
  agent_id?: string | null;
}

export interface UpdateMemoryInput {
  key?: string;
  content?: string;
  agent_id?: string | null;
}

export function getHealth(): Promise<Health> {
  return apiFetch<Health>('/api/health');
}

export function pickFolder(): Promise<PickFolderResult> {
  return apiFetch<PickFolderResult>('/api/fs/pick-folder', {
    method: 'POST',
  });
}

export function browseFolders(path?: string, query?: string): Promise<BrowseFolderResult> {
  const params = new URLSearchParams();
  if (path && path.trim()) {
    params.set('path', path.trim());
  }
  if (query && query.trim()) {
    params.set('query', query.trim());
  }
  const qs = params.toString();
  return apiFetch<BrowseFolderResult>(qs ? `/api/fs/browse?${qs}` : '/api/fs/browse');
}

export function listProjects(): Promise<Project[]> {
  return apiFetch<Project[]>('/api/projects');
}

export function createProject(input: CreateProjectInput): Promise<Project> {
  return apiFetch<Project>('/api/projects', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateProject(id: string, input: UpdateProjectInput): Promise<Project> {
  return apiFetch<Project>(`/api/projects/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function deleteProject(id: string): Promise<void> {
  return apiFetch<void>(`/api/projects/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function resetProject(
  id: string,
  input?: ResetProjectOptions
): Promise<ResetProjectResult> {
  return apiFetch<ResetProjectResult>(`/api/projects/${encodeURIComponent(id)}/reset`, {
    method: 'POST',
    body: JSON.stringify(input ?? {}),
  });
}

export function listAgents(projectId: string): Promise<Agent[]> {
  return apiFetch<Agent[]>(`/api/projects/${encodeURIComponent(projectId)}/agents`);
}

export function createAgent(projectId: string, input: CreateAgentInput): Promise<Agent> {
  return apiFetch<Agent>(`/api/projects/${encodeURIComponent(projectId)}/agents`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateAgent(agentId: string, input: UpdateAgentInput): Promise<Agent> {
  return apiFetch<Agent>(`/api/agents/${encodeURIComponent(agentId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function deleteAgent(agentId: string): Promise<void> {
  return apiFetch<void>(`/api/agents/${encodeURIComponent(agentId)}`, {
    method: 'DELETE',
  });
}

export function wakeAgent(agentId: string, prompt?: string, taskId?: string | null): Promise<Run> {
  const payload: { prompt?: string; task_id?: string } = {};
  if (prompt && prompt.trim()) {
    payload.prompt = prompt.trim();
  }
  if (taskId) {
    payload.task_id = taskId;
  }
  return apiFetch<Run>(`/api/agents/${encodeURIComponent(agentId)}/wake`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function listMemories(projectId: string): Promise<Memory[]> {
  return apiFetch<Memory[]>(`/api/projects/${encodeURIComponent(projectId)}/memories`);
}

export function createMemory(projectId: string, input: CreateMemoryInput): Promise<Memory> {
  return apiFetch<Memory>(`/api/projects/${encodeURIComponent(projectId)}/memories`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateMemory(memId: string, input: UpdateMemoryInput): Promise<Memory> {
  return apiFetch<Memory>(`/api/memories/${encodeURIComponent(memId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function deleteMemory(memId: string): Promise<void> {
  return apiFetch<void>(`/api/memories/${encodeURIComponent(memId)}`, {
    method: 'DELETE',
  });
}

export function fetchProjectSkills(
  projectId: string,
  taskId?: string
): Promise<DiscoveredSkill[]> {
  const params = new URLSearchParams();
  if (taskId && taskId.trim()) {
    params.set('taskId', taskId.trim());
  }
  const qs = params.toString();
  const base = `/api/projects/${encodeURIComponent(projectId)}/skills`;
  return apiFetch<DiscoveredSkill[]>(qs ? `${base}?${qs}` : base);
}
