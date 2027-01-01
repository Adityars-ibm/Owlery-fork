import crypto from 'node:crypto'
import type {
  CreateProjectRunConfigInput,
  ProjectRunConfig,
  TaskProcess,
  UpdateProjectRunConfigInput,
} from '../../../shared/types/processes.ts'
import type {
  CreateTaskProcessInput,
  DbContext,
  UpdateTaskProcessInput,
} from '../connection.ts'
import {
  makeDbError,
  normalizeOptionalNullableString,
  normalizeRunConfigCommand,
  normalizeRunConfigCwdRel,
  normalizeRunConfigEnv,
  normalizeRunConfigKind,
  normalizeRunConfigName,
  normalizeRunConfigPortNames,
  normalizeRunConfigReadyPattern,
  normalizeStringList,
  normalizeTaskProcessPorts,
  normalizeTaskProcessStatus,
} from '../connection.ts'
import { toProjectRunConfig, toTaskProcess } from '../mappers.ts'

function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(err.message)
}

function normalizeNonEmptyNoNull(raw: unknown, field: string): string {
  if (typeof raw !== 'string') {
    throw makeDbError(`${field} must be a string`, 400)
  }
  if (raw.includes('\0')) {
    throw makeDbError(`${field} must not contain null bytes`, 400)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw makeDbError(`${field} is required`, 400)
  }
  return trimmed
}

function normalizeNullableInteger(
  raw: unknown,
  field: string,
  options?: { min?: number },
): number | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw makeDbError(`${field} must be an integer or null`, 400)
  }
  if (options?.min !== undefined && raw < options.min) {
    throw makeDbError(`${field} must be at least ${options.min}`, 400)
  }
  return raw
}

function normalizeUrlList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw makeDbError('urls must be an array of strings', 400)
  }
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw makeDbError('urls entries must be strings', 400)
    }
  }
  return normalizeStringList(raw)
}

export function createProcessesRepo(ctx: DbContext) {
  const { allRows, getRow, runSql, inTransaction } = ctx

  // Project Run Configurations
  function listProjectRunConfigs(projectId: string): ProjectRunConfig[] {
    return allRows(
      'SELECT * FROM project_run_configs WHERE project_id = ? ORDER BY created_at ASC, rowid ASC',
      projectId,
    ).map(toProjectRunConfig)
  }

  function getProjectRunConfig(id: string): ProjectRunConfig | null {
    const row = getRow('SELECT * FROM project_run_configs WHERE id = ?', id)
    return row ? toProjectRunConfig(row) : null
  }

  function getProjectRunConfigByName(
    projectId: string,
    name: string,
  ): ProjectRunConfig | null {
    const row = getRow(
      'SELECT * FROM project_run_configs WHERE project_id = ? AND LOWER(name) = LOWER(?)',
      projectId,
      name.trim(),
    )
    return row ? toProjectRunConfig(row) : null
  }

  function createProjectRunConfig(input: CreateProjectRunConfigInput): ProjectRunConfig {
    const name = normalizeRunConfigName(input.name)
    const existing = getProjectRunConfigByName(input.project_id, name)
    if (existing) {
      throw makeDbError(`Run config "${name}" already exists in this project`, 409)
    }
    const kind = normalizeRunConfigKind(input.kind, 'service')
    const command = normalizeRunConfigCommand(input.command)
    const cwd_rel = normalizeRunConfigCwdRel(input.cwd_rel)
    const env = normalizeRunConfigEnv(input.env)
    const env_file = normalizeOptionalNullableString(input.env_file, 'env_file')
    const port_names = normalizeRunConfigPortNames(input.port_names)
    const url_template = normalizeOptionalNullableString(input.url_template, 'url_template')
    const ready_pattern = normalizeRunConfigReadyPattern(input.ready_pattern)
    const id = crypto.randomUUID()
    const now = new Date().toISOString()

    try {
      runSql(
        `INSERT INTO project_run_configs
          (id, project_id, name, kind, command, cwd_rel, env_json, env_file, port_names_json, url_template, ready_pattern, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.project_id,
        name,
        kind,
        command,
        cwd_rel,
        JSON.stringify(env),
        env_file,
        JSON.stringify(port_names),
        url_template,
        ready_pattern,
        now,
        now,
      )
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw makeDbError(`Run config "${name}" already exists in this project`, 409)
      }
      throw err
    }

    return {
      id,
      project_id: input.project_id,
      name,
      kind,
      command,
      cwd_rel,
      env,
      env_file,
      port_names,
      url_template,
      ready_pattern,
      created_at: now,
      updated_at: now,
    }
  }

  function updateProjectRunConfig(
    id: string,
    input: UpdateProjectRunConfigInput,
  ): ProjectRunConfig | null {
    const existing = getProjectRunConfig(id)
    if (!existing) return null

    const nextName =
      input.name !== undefined ? normalizeRunConfigName(input.name) : existing.name
    if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
      const collision = getProjectRunConfigByName(existing.project_id, nextName)
      if (collision && collision.id !== existing.id) {
        throw makeDbError(`Run config "${nextName}" already exists in this project`, 409)
      }
    }
    const nextKind =
      input.kind !== undefined ? normalizeRunConfigKind(input.kind) : existing.kind
    const nextCommand =
      input.command !== undefined
        ? normalizeRunConfigCommand(input.command)
        : existing.command
    const nextCwdRel =
      input.cwd_rel !== undefined
        ? normalizeRunConfigCwdRel(input.cwd_rel)
        : existing.cwd_rel
    const nextEnv =
      input.env !== undefined ? normalizeRunConfigEnv(input.env) : existing.env
    const nextEnvFile =
      input.env_file !== undefined
        ? normalizeOptionalNullableString(input.env_file, 'env_file')
        : existing.env_file
    const nextPortNames =
      input.port_names !== undefined
        ? normalizeRunConfigPortNames(input.port_names)
        : existing.port_names
    const nextUrlTemplate =
      input.url_template !== undefined
        ? normalizeOptionalNullableString(input.url_template, 'url_template')
        : existing.url_template
    const nextReadyPattern =
      input.ready_pattern !== undefined
        ? normalizeRunConfigReadyPattern(input.ready_pattern)
        : existing.ready_pattern
    const updated_at = new Date().toISOString()

    try {
      runSql(
        `UPDATE project_run_configs
         SET name = ?, kind = ?, command = ?, cwd_rel = ?, env_json = ?, env_file = ?, port_names_json = ?, url_template = ?, ready_pattern = ?, updated_at = ?
         WHERE id = ?`,
        nextName,
        nextKind,
        nextCommand,
        nextCwdRel,
        JSON.stringify(nextEnv),
        nextEnvFile,
        JSON.stringify(nextPortNames),
        nextUrlTemplate,
        nextReadyPattern,
        updated_at,
        id,
      )
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw makeDbError(`Run config "${nextName}" already exists in this project`, 409)
      }
      throw err
    }

    return {
      ...existing,
      name: nextName,
      kind: nextKind,
      command: nextCommand,
      cwd_rel: nextCwdRel,
      env: nextEnv,
      env_file: nextEnvFile,
      port_names: nextPortNames,
      url_template: nextUrlTemplate,
      ready_pattern: nextReadyPattern,
      updated_at,
    }
  }

  function deleteProjectRunConfig(id: string): boolean {
    const info = runSql('DELETE FROM project_run_configs WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  // Task Processes
  function listTaskProcesses(taskId: string): TaskProcess[] {
    return allRows(
      'SELECT * FROM task_processes WHERE task_id = ? ORDER BY started_at DESC, rowid DESC',
      taskId,
    ).map(toTaskProcess)
  }

  function listProjectProcesses(projectId: string): TaskProcess[] {
    return allRows(
      'SELECT * FROM task_processes WHERE project_id = ? ORDER BY started_at DESC, rowid DESC',
      projectId,
    ).map(toTaskProcess)
  }

  function getTaskProcess(id: string): TaskProcess | null {
    const row = getRow('SELECT * FROM task_processes WHERE id = ?', id)
    return row ? toTaskProcess(row) : null
  }

  function createTaskProcess(input: CreateTaskProcessInput): TaskProcess {
    const id =
      input.id !== undefined ? normalizeNonEmptyNoNull(input.id, 'id') : crypto.randomUUID()
    const config_id =
      input.config_id === undefined || input.config_id === null
        ? null
        : normalizeOptionalNullableString(input.config_id, 'config_id')
    const name = normalizeRunConfigName(input.name)
    const kind = normalizeRunConfigKind(input.kind, 'service')
    const command = normalizeRunConfigCommand(input.command)
    const cwd = normalizeNonEmptyNoNull(input.cwd, 'cwd')
    const started_by =
      normalizeOptionalNullableString(input.started_by, 'started_by') ?? 'user'
    const status = normalizeTaskProcessStatus(input.status, 'starting')
    const pid = normalizeNullableInteger(input.pid, 'pid', { min: 0 })
    const exit_code = normalizeNullableInteger(input.exit_code, 'exit_code')
    const signal = normalizeOptionalNullableString(input.signal, 'signal')
    const ports = normalizeTaskProcessPorts(input.ports)
    const urls = normalizeUrlList(input.urls)
    const log_path = normalizeNonEmptyNoNull(input.log_path, 'log_path')
    const log_truncated = Boolean(input.log_truncated)
    const started_at =
      normalizeOptionalNullableString(input.started_at, 'started_at') ??
      new Date().toISOString()
    const ended_at = normalizeOptionalNullableString(input.ended_at, 'ended_at')

    runSql(
      `INSERT INTO task_processes
        (id, project_id, task_id, config_id, name, kind, command, cwd, started_by, status, pid, exit_code, signal, ports_json, urls_json, log_path, log_truncated, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      input.task_id,
      config_id,
      name,
      kind,
      command,
      cwd,
      started_by,
      status,
      pid,
      exit_code,
      signal,
      JSON.stringify(ports),
      JSON.stringify(urls),
      log_path,
      log_truncated ? 1 : 0,
      started_at,
      ended_at,
    )

    return {
      id,
      project_id: input.project_id,
      task_id: input.task_id,
      config_id,
      name,
      kind,
      command,
      cwd,
      started_by,
      status,
      pid,
      exit_code,
      signal,
      ports,
      urls,
      log_path,
      log_truncated,
      started_at,
      ended_at,
    }
  }

  function updateTaskProcess(
    id: string,
    patch: UpdateTaskProcessInput,
  ): TaskProcess | null {
    const existing = getTaskProcess(id)
    if (!existing) return null

    const nextStatus =
      patch.status !== undefined
        ? normalizeTaskProcessStatus(patch.status)
        : existing.status
    const nextPid =
      patch.pid !== undefined
        ? normalizeNullableInteger(patch.pid, 'pid', { min: 0 })
        : existing.pid
    const nextExitCode =
      patch.exit_code !== undefined
        ? normalizeNullableInteger(patch.exit_code, 'exit_code')
        : existing.exit_code
    const nextSignal =
      patch.signal !== undefined
        ? normalizeOptionalNullableString(patch.signal, 'signal')
        : existing.signal
    const nextPorts =
      patch.ports !== undefined ? normalizeTaskProcessPorts(patch.ports) : existing.ports
    const nextUrls =
      patch.urls !== undefined ? normalizeUrlList(patch.urls) : existing.urls
    const nextLogPath =
      patch.log_path !== undefined
        ? normalizeNonEmptyNoNull(patch.log_path, 'log_path')
        : existing.log_path
    const nextLogTruncated =
      patch.log_truncated !== undefined
        ? Boolean(patch.log_truncated)
        : existing.log_truncated
    const nextEndedAt =
      patch.ended_at !== undefined
        ? normalizeOptionalNullableString(patch.ended_at, 'ended_at')
        : existing.ended_at

    runSql(
      `UPDATE task_processes
       SET status = ?, pid = ?, exit_code = ?, signal = ?, ports_json = ?, urls_json = ?, log_path = ?, log_truncated = ?, ended_at = ?
       WHERE id = ?`,
      nextStatus,
      nextPid,
      nextExitCode,
      nextSignal,
      JSON.stringify(nextPorts),
      JSON.stringify(nextUrls),
      nextLogPath,
      nextLogTruncated ? 1 : 0,
      nextEndedAt,
      id,
    )

    return {
      ...existing,
      status: nextStatus,
      pid: nextPid,
      exit_code: nextExitCode,
      signal: nextSignal,
      ports: nextPorts,
      urls: nextUrls,
      log_path: nextLogPath,
      log_truncated: nextLogTruncated,
      ended_at: nextEndedAt,
    }
  }

  function deleteTaskProcess(id: string): boolean {
    const info = runSql('DELETE FROM task_processes WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  function reconcileStaleTaskProcessesOnStartup(): TaskProcess[] {
    return inTransaction(() => {
      const stale = allRows(
        "SELECT * FROM task_processes WHERE status IN ('starting', 'running') ORDER BY started_at DESC, rowid DESC",
      ).map(toTaskProcess)
      if (stale.length === 0) return []
      const now = new Date().toISOString()
      runSql(
        "UPDATE task_processes SET status = 'stopped', ended_at = ?, pid = NULL WHERE status IN ('starting', 'running')",
        now,
      )
      return stale.map((proc) => ({
        ...proc,
        status: 'stopped' as const,
        pid: null,
        ended_at: now,
      }))
    })
  }

  return {
    listProjectRunConfigs,
    getProjectRunConfig,
    getProjectRunConfigByName,
    createProjectRunConfig,
    updateProjectRunConfig,
    deleteProjectRunConfig,
    listTaskProcesses,
    listProjectProcesses,
    getTaskProcess,
    createTaskProcess,
    updateTaskProcess,
    deleteTaskProcess,
    reconcileStaleTaskProcessesOnStartup,
  }
}
