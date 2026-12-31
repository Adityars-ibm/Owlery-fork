import crypto from 'node:crypto'
import type {
  Task,
  TaskArtifact,
  TaskArtifactSummary,
  TaskSession,
  TaskStatus,
} from '../../../shared/types/domain.ts'
import type {
  CreateTaskArtifactInput,
  CreateTaskInput,
  DbContext,
  UpdateTaskInput,
} from '../connection.ts'
import { makeDbError, validateMaxCostUsd } from '../connection.ts'
import {
  toTask,
  toTaskArtifact,
  toTaskArtifactSummary,
  toTaskSession,
} from '../mappers.ts'

export function createTasksRepo(ctx: DbContext) {
  const { getRow, allRows, runSql } = ctx

  // Tasks
  function listTasks(projectId: string, status?: TaskStatus): Task[] {
    if (status === 'open' || status === 'done') {
      return allRows(
        'SELECT * FROM tasks WHERE project_id = ? AND status = ? ORDER BY created_at DESC, rowid DESC',
        projectId,
        status,
      ).map(toTask)
    }
    return allRows(
      'SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC, rowid DESC',
      projectId,
    ).map(toTask)
  }

  function getTask(id: string): Task | null {
    const row = getRow('SELECT * FROM tasks WHERE id = ?', id)
    return row ? toTask(row) : null
  }

  function createTask(input: CreateTaskInput): Task {
    const title = input.title.trim()
    if (!title) throw makeDbError('Task title is required', 400)

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const description = (input.description ?? '').trim()
    const scope = (input.scope ?? '').trim()
    const status: TaskStatus = input.status === 'done' ? 'done' : 'open'
    const branch_name = input.branch_name ?? null
    const worktree_path = input.worktree_path ?? null
    const pr_url = input.pr_url ?? null
    const pr_comments_seen_at = input.pr_comments_seen_at ?? null
    const pr_watcher_state_json = input.pr_watcher_state_json ?? null
    const source_url = input.source_url ?? null
    const max_cost_usd =
      input.max_cost_usd === undefined ? 20.0 : validateMaxCostUsd(input.max_cost_usd)
    const closed_at = status === 'done' ? created_at : null

    runSql(
      `INSERT INTO tasks
        (id, project_id, title, description, scope, status, branch_name, worktree_path, pr_url, pr_comments_seen_at, pr_watcher_state_json, source_url, max_cost_usd, created_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      title,
      description,
      scope,
      status,
      branch_name,
      worktree_path,
      pr_url,
      pr_comments_seen_at,
      pr_watcher_state_json,
      source_url,
      max_cost_usd,
      created_at,
      closed_at,
    )
    return {
      id,
      project_id: input.project_id,
      title,
      description,
      scope,
      status,
      branch_name,
      worktree_path,
      pr_url,
      pr_comments_seen_at,
      pr_watcher_state_json,
      source_url,
      max_cost_usd,
      created_at,
      closed_at,
    }
  }

  function updateTask(id: string, input: UpdateTaskInput): Task | null {
    const existing = getTask(id)
    if (!existing) return null

    const nextTitle = input.title !== undefined ? input.title.trim() : existing.title
    if (!nextTitle) throw makeDbError('Task title cannot be empty', 400)
    const nextDescription =
      input.description !== undefined ? input.description.trim() : existing.description
    const nextScope = input.scope !== undefined ? input.scope.trim() : existing.scope
    const nextStatus: TaskStatus = input.status ?? existing.status
    const nextBranchName =
      input.branch_name !== undefined ? input.branch_name : existing.branch_name
    const nextWorktreePath =
      input.worktree_path !== undefined ? input.worktree_path : existing.worktree_path
    const nextPrUrl = input.pr_url !== undefined ? input.pr_url : existing.pr_url
    const nextPrCommentsSeenAt =
      input.pr_comments_seen_at !== undefined
        ? input.pr_comments_seen_at
        : existing.pr_comments_seen_at
    const nextPrWatcherStateJson =
      input.pr_watcher_state_json !== undefined
        ? input.pr_watcher_state_json
        : existing.pr_watcher_state_json
    const nextSourceUrl = input.source_url !== undefined ? input.source_url : existing.source_url
    const nextMaxCostUsd =
      input.max_cost_usd !== undefined
        ? validateMaxCostUsd(input.max_cost_usd)
        : existing.max_cost_usd
    const nextClosedAt =
      input.closed_at !== undefined
        ? input.closed_at
        : nextStatus === 'done'
          ? existing.closed_at ?? new Date().toISOString()
          : null

    runSql(
      `UPDATE tasks
       SET title = ?, description = ?, scope = ?, status = ?, branch_name = ?, worktree_path = ?, pr_url = ?, pr_comments_seen_at = ?, pr_watcher_state_json = ?, source_url = ?,
           max_cost_usd = ?, closed_at = ?
       WHERE id = ?`,
      nextTitle,
      nextDescription,
      nextScope,
      nextStatus,
      nextBranchName,
      nextWorktreePath,
      nextPrUrl,
      nextPrCommentsSeenAt,
      nextPrWatcherStateJson,
      nextSourceUrl,
      nextMaxCostUsd,
      nextClosedAt,
      id,
    )
    return {
      ...existing,
      title: nextTitle,
      description: nextDescription,
      scope: nextScope,
      status: nextStatus,
      branch_name: nextBranchName,
      worktree_path: nextWorktreePath,
      pr_url: nextPrUrl,
      pr_comments_seen_at: nextPrCommentsSeenAt,
      pr_watcher_state_json: nextPrWatcherStateJson,
      source_url: nextSourceUrl,
      max_cost_usd: nextMaxCostUsd,
      closed_at: nextClosedAt,
    }
  }

  function markTaskPrCommentsSeen(taskId: string, seenAt?: string): Task | null {
    const existing = getTask(taskId)
    if (!existing) return null
    const nextSeenAt = seenAt && seenAt.trim() ? seenAt.trim() : new Date().toISOString()
    runSql('UPDATE tasks SET pr_comments_seen_at = ? WHERE id = ?', nextSeenAt, taskId)
    return {
      ...existing,
      pr_comments_seen_at: nextSeenAt,
    }
  }

  function updateTaskPrWatcherState(taskId: string, stateJson: string | null): void {
    runSql('UPDATE tasks SET pr_watcher_state_json = ? WHERE id = ?', stateJson, taskId)
  }

  function deleteTask(id: string): boolean {
    const info = runSql('DELETE FROM tasks WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  // Task Sessions
  function getTaskSession(taskId: string, agentId: string): TaskSession | null {
    const row = getRow(
      'SELECT * FROM task_sessions WHERE task_id = ? AND agent_id = ?',
      taskId,
      agentId,
    )
    return row ? toTaskSession(row) : null
  }

  function listTaskSessions(taskId: string): TaskSession[] {
    return allRows(
      'SELECT * FROM task_sessions WHERE task_id = ? ORDER BY updated_at DESC',
      taskId,
    ).map(toTaskSession)
  }

  function listProjectTaskSessions(projectId: string): TaskSession[] {
    return allRows(
      `SELECT ts.* FROM task_sessions ts
       INNER JOIN tasks t ON t.id = ts.task_id
       WHERE t.project_id = ?
       ORDER BY ts.updated_at DESC`,
      projectId,
    ).map(toTaskSession)
  }

  function upsertTaskSession(
    taskId: string,
    agentId: string,
    bobSessionId: string,
    cumulativeCostUsd?: number,
    lastPrHeadSha?: string | null,
  ): TaskSession {
    const existing = getTaskSession(taskId, agentId)
    const nextCost =
      cumulativeCostUsd !== undefined && Number.isFinite(cumulativeCostUsd) && cumulativeCostUsd >= 0
        ? cumulativeCostUsd
        : existing && existing.bob_session_id === bobSessionId
          ? existing.cumulative_cost_usd
          : 0
    const nextLastPrHeadSha =
      lastPrHeadSha !== undefined
        ? typeof lastPrHeadSha === 'string' && lastPrHeadSha.trim()
          ? lastPrHeadSha.trim()
          : null
        : existing && existing.bob_session_id === bobSessionId
          ? existing.last_pr_head_sha
          : null
    const updated_at = new Date().toISOString()
    runSql(
      `INSERT INTO task_sessions (task_id, agent_id, bob_session_id, cumulative_cost_usd, last_pr_head_sha, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id, agent_id) DO UPDATE SET
         bob_session_id = excluded.bob_session_id,
         cumulative_cost_usd = excluded.cumulative_cost_usd,
         last_pr_head_sha = excluded.last_pr_head_sha,
         updated_at = excluded.updated_at`,
      taskId,
      agentId,
      bobSessionId,
      nextCost,
      nextLastPrHeadSha,
      updated_at,
    )
    return {
      task_id: taskId,
      agent_id: agentId,
      bob_session_id: bobSessionId,
      cumulative_cost_usd: nextCost,
      last_pr_head_sha: nextLastPrHeadSha,
      updated_at,
    }
  }

  function updateTaskSessionCost(
    taskId: string,
    agentId: string,
    bobSessionId: string,
    cumulativeCostUsd: number,
  ): TaskSession | null {
    const existing = getTaskSession(taskId, agentId)
    if (!existing) return null
    const safeCost = Number.isFinite(cumulativeCostUsd) && cumulativeCostUsd >= 0
      ? cumulativeCostUsd
      : existing.cumulative_cost_usd
    const updated_at = new Date().toISOString()
    runSql(
      `UPDATE task_sessions
       SET bob_session_id = ?, cumulative_cost_usd = ?, updated_at = ?
       WHERE task_id = ? AND agent_id = ?`,
      bobSessionId,
      safeCost,
      updated_at,
      taskId,
      agentId,
    )
    return {
      task_id: taskId,
      agent_id: agentId,
      bob_session_id: bobSessionId,
      cumulative_cost_usd: safeCost,
      last_pr_head_sha: existing.last_pr_head_sha,
      updated_at,
    }
  }

  function deleteTaskSession(taskId: string, agentId: string): boolean {
    const info = runSql(
      'DELETE FROM task_sessions WHERE task_id = ? AND agent_id = ?',
      taskId,
      agentId,
    )
    return Number(info.changes) > 0
  }

  function deleteTaskSessionsForTask(taskId: string): number {
    const info = runSql('DELETE FROM task_sessions WHERE task_id = ?', taskId)
    return Number(info.changes)
  }

  // Task Artifacts (task-scoped rendered artifacts)
  function listTaskArtifacts(taskId: string): TaskArtifactSummary[] {
    return allRows(
      `SELECT id, task_id, project_id, artifact_id, title, description, media_type, is_base64, size_bytes, agent_name, run_id, created_at, updated_at
       FROM task_artifacts
       WHERE task_id = ?
       ORDER BY created_at DESC, rowid DESC`,
      taskId,
    ).map(toTaskArtifactSummary)
  }

  function getTaskArtifact(taskId: string, id: string): TaskArtifact | null {
    const row = getRow(
      'SELECT * FROM task_artifacts WHERE task_id = ? AND id = ?',
      taskId,
      id,
    )
    return row ? toTaskArtifact(row) : null
  }

  function createTaskArtifact(input: CreateTaskArtifactInput): TaskArtifactSummary {
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (!title) {
      throw makeDbError('Artifact title is required', 400)
    }
    if (typeof input.content !== 'string') {
      throw makeDbError('Artifact content must be a string', 400)
    }
    const description = typeof input.description === 'string' ? input.description : ''
    const media_type =
      typeof input.media_type === 'string' && input.media_type.trim()
        ? input.media_type.trim()
        : 'text/html'
    const artifact_id =
      typeof input.artifact_id === 'string' && input.artifact_id.trim()
        ? input.artifact_id.trim()
        : null
    const agent_name =
      typeof input.agent_name === 'string' && input.agent_name.trim()
        ? input.agent_name.trim()
        : null
    const run_id =
      typeof input.run_id === 'string' && input.run_id.trim()
        ? input.run_id.trim()
        : null
    const is_base64 = Boolean(input.is_base64)
    const size_bytes =
      typeof input.size_bytes === 'number' && Number.isFinite(input.size_bytes) && input.size_bytes >= 0
        ? Math.floor(input.size_bytes)
        : is_base64
          ? Buffer.from(input.content, 'base64').byteLength
          : Buffer.byteLength(input.content, 'utf8')
    const id = crypto.randomUUID()
    const now = new Date().toISOString()

    runSql(
      `INSERT INTO task_artifacts
        (id, project_id, task_id, artifact_id, title, description, media_type, content, is_base64, size_bytes, agent_name, run_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      input.task_id,
      artifact_id,
      title,
      description,
      media_type,
      input.content,
      is_base64 ? 1 : 0,
      size_bytes,
      agent_name,
      run_id,
      now,
      now,
    )

    return {
      id,
      task_id: input.task_id,
      project_id: input.project_id,
      artifact_id,
      title,
      description,
      media_type,
      is_base64,
      size_bytes,
      agent_name,
      run_id,
      created_at: now,
      updated_at: now,
    }
  }

  function deleteTaskArtifact(taskId: string, id: string): boolean {
    const info = runSql(
      'DELETE FROM task_artifacts WHERE task_id = ? AND id = ?',
      taskId,
      id,
    )
    return Number(info.changes) > 0
  }

  return {
    listTasks,
    getTask,
    createTask,
    updateTask,
    markTaskPrCommentsSeen,
    updateTaskPrWatcherState,
    deleteTask,
    getTaskSession,
    listTaskSessions,
    listProjectTaskSessions,
    upsertTaskSession,
    updateTaskSessionCost,
    deleteTaskSession,
    deleteTaskSessionsForTask,
    listTaskArtifacts,
    getTaskArtifact,
    createTaskArtifact,
    deleteTaskArtifact,
  }
}
