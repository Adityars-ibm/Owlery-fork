export type RunConfigKind = 'service' | 'script'

export type RunConfigSource = 'project' | 'owlery_json' | 'pycharm' | 'package_json'

export type TaskProcessStatus = 'starting' | 'running' | 'exited' | 'failed' | 'stopped'

export type ProcessLogStream = 'stdout' | 'stderr' | 'system'

export interface ProjectRunConfig {
  id: string
  project_id: string
  name: string
  kind: RunConfigKind
  command: string
  cwd_rel: string
  env: Record<string, string>
  env_file: string | null
  port_names: string[]
  url_template: string | null
  ready_pattern: string | null
  created_at: string
  updated_at: string
}

export interface ResolvedRunConfig {
  id: string | null
  project_id: string
  name: string
  kind: RunConfigKind
  command: string
  cwd_rel: string
  env: Record<string, string>
  env_file: string | null
  port_names: string[]
  url_template: string | null
  ready_pattern: string | null
  created_at: string
  updated_at: string
  source: RunConfigSource
  source_path: string | null
  editable: boolean
}

export interface ProjectRunConfigsResponse {
  saved: ProjectRunConfig[]
  discovered: ResolvedRunConfig[]
  resolved: ResolvedRunConfig[]
}

export interface TaskProcess {
  id: string
  project_id: string
  task_id: string
  config_id: string | null
  name: string
  kind: RunConfigKind
  command: string
  cwd: string
  started_by: string
  status: TaskProcessStatus
  pid: number | null
  exit_code: number | null
  signal: string | null
  ports: Record<string, number>
  urls: string[]
  log_path: string
  log_truncated: boolean
  started_at: string
  ended_at: string | null
}

export interface ProcessLogEntry {
  seq: number
  ts: string
  stream: ProcessLogStream
  text: string
}

export interface ProcessLogsResponse {
  process: TaskProcess
  entries: ProcessLogEntry[]
  total_lines: number
  last_seq: number
  truncated: boolean
}

export type ProcessLogStreamFrame =
  | {
      type: 'snapshot'
      entries: ProcessLogEntry[]
      last_seq: number
      status: TaskProcessStatus
      truncated: boolean
    }
  | {
      type: 'log'
      entries: ProcessLogEntry[]
      last_seq: number
      truncated: boolean
    }
  | {
      type: 'status'
      process: TaskProcess
    }

export interface StartTaskProcessInput {
  config_id?: string | null
  config_name?: string | null
  name?: string
  command?: string
  kind?: RunConfigKind
  cwd_rel?: string
  env?: Record<string, string>
  env_file?: string | null
  port_names?: string[]
  url_template?: string | null
  ready_pattern?: string | null
  replace?: boolean
  started_by?: string
  wait_for?: string
  wait_port?: boolean
  wait_exit?: boolean
  timeout_sec?: number
  save_as_config?: boolean
}

export type StartTaskProcessResult = TaskProcess & {
  ready?: boolean
  timed_out?: boolean
  tail_lines?: ProcessLogEntry[]
}

export interface CreateProjectRunConfigInput {
  project_id: string
  name: string
  kind?: RunConfigKind
  command: string
  cwd_rel?: string
  env?: Record<string, string>
  env_file?: string | null
  port_names?: string[]
  url_template?: string | null
  ready_pattern?: string | null
}

export interface UpdateProjectRunConfigInput {
  name?: string
  kind?: RunConfigKind
  command?: string
  cwd_rel?: string
  env?: Record<string, string>
  env_file?: string | null
  port_names?: string[]
  url_template?: string | null
  ready_pattern?: string | null
}
