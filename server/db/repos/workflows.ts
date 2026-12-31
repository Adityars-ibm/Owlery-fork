import crypto from 'node:crypto'
import type {
  TaskWorkflow,
  TaskWorkflowStatus,
  Workflow,
} from '../../../shared/types/domain.ts'
import type {
  CreateTaskWorkflowInput,
  CreateWorkflowInput,
  DbContext,
  UpdateTaskWorkflowInput,
  UpdateWorkflowInput,
} from '../connection.ts'
import {
  VALID_WORKFLOW_STATUSES,
  makeDbError,
  normalizeTaskWorkflowSteps,
  normalizeWorkflowStepDefs,
  validateMaxCostUsd,
  validateMaxLoops,
} from '../connection.ts'
import { toTaskWorkflow, toWorkflow } from '../mappers.ts'

export function createWorkflowsRepo(ctx: DbContext) {
  const { allRows, getRow, runSql } = ctx

  // Workflows (Project Templates)
  function listWorkflows(projectId: string): Workflow[] {
    return allRows(
      'SELECT * FROM workflows WHERE project_id = ? ORDER BY created_at ASC, rowid ASC',
      projectId,
    ).map(toWorkflow)
  }

  function getWorkflow(id: string): Workflow | null {
    const row = getRow('SELECT * FROM workflows WHERE id = ?', id)
    return row ? toWorkflow(row) : null
  }

  function getWorkflowByName(projectId: string, name: string): Workflow | null {
    const row = getRow(
      'SELECT * FROM workflows WHERE project_id = ? AND LOWER(name) = LOWER(?)',
      projectId,
      name.trim(),
    )
    return row ? toWorkflow(row) : null
  }

  function createWorkflow(input: CreateWorkflowInput): Workflow {
    const name = input.name.trim()
    if (!name) throw makeDbError('Workflow name is required', 400)
    const existing = getWorkflowByName(input.project_id, name)
    if (existing) {
      throw makeDbError(`Workflow "${name}" already exists in this project`, 409)
    }
    const description = (input.description ?? '').trim()
    const max_loops = validateMaxLoops(input.max_loops)
    const max_cost_usd = validateMaxCostUsd(input.max_cost_usd)
    const steps = normalizeWorkflowStepDefs(input.steps)
    const id = crypto.randomUUID()
    const now = new Date().toISOString()

    runSql(
      `INSERT INTO workflows
        (id, project_id, name, description, max_loops, max_cost_usd, steps, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      name,
      description,
      max_loops,
      max_cost_usd,
      JSON.stringify(steps),
      now,
      now,
    )
    return {
      id,
      project_id: input.project_id,
      name,
      description,
      max_loops,
      max_cost_usd,
      steps,
      created_at: now,
      updated_at: now,
    }
  }

  function updateWorkflow(id: string, input: UpdateWorkflowInput): Workflow | null {
    const existing = getWorkflow(id)
    if (!existing) return null

    const nextName = input.name !== undefined ? input.name.trim() : existing.name
    if (!nextName) throw makeDbError('Workflow name cannot be empty', 400)
    if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
      const collision = getWorkflowByName(existing.project_id, nextName)
      if (collision && collision.id !== existing.id) {
        throw makeDbError(`Workflow "${nextName}" already exists in this project`, 409)
      }
    }
    const nextDescription =
      input.description !== undefined ? input.description.trim() : existing.description
    const nextMaxLoops =
      input.max_loops !== undefined ? validateMaxLoops(input.max_loops) : existing.max_loops
    const nextMaxCostUsd =
      input.max_cost_usd !== undefined
        ? validateMaxCostUsd(input.max_cost_usd)
        : existing.max_cost_usd
    const nextSteps =
      input.steps !== undefined ? normalizeWorkflowStepDefs(input.steps) : existing.steps
    const updated_at = new Date().toISOString()

    runSql(
      `UPDATE workflows
       SET name = ?, description = ?, max_loops = ?, max_cost_usd = ?, steps = ?, updated_at = ?
       WHERE id = ?`,
      nextName,
      nextDescription,
      nextMaxLoops,
      nextMaxCostUsd,
      JSON.stringify(nextSteps),
      updated_at,
      id,
    )
    return {
      ...existing,
      name: nextName,
      description: nextDescription,
      max_loops: nextMaxLoops,
      max_cost_usd: nextMaxCostUsd,
      steps: nextSteps,
      updated_at,
    }
  }

  function deleteWorkflow(id: string): boolean {
    const info = runSql('DELETE FROM workflows WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  // Task Workflows (Instances)
  function getTaskWorkflow(taskId: string): TaskWorkflow | null {
    const row = getRow(
      `SELECT * FROM task_workflows
       WHERE task_id = ?
       ORDER BY CASE
                  WHEN status IN ('idle', 'running', 'paused', 'waiting_approval') THEN 0
                  WHEN status = 'queued' THEN 1
                  ELSE 2
                END,
                CASE WHEN status = 'queued' THEN created_at END ASC,
                CASE WHEN status = 'queued' THEN rowid END ASC,
                created_at DESC,
                rowid DESC
       LIMIT 1`,
      taskId,
    )
    return row ? toTaskWorkflow(row) : null
  }

  function getNextQueuedTaskWorkflow(taskId: string): TaskWorkflow | null {
    const row = getRow(
      `SELECT * FROM task_workflows
       WHERE task_id = ? AND status = 'queued'
       ORDER BY created_at ASC, rowid ASC
       LIMIT 1`,
      taskId,
    )
    return row ? toTaskWorkflow(row) : null
  }

  function listTaskWorkflows(taskId: string): TaskWorkflow[] {
    return allRows(
      'SELECT * FROM task_workflows WHERE task_id = ? ORDER BY created_at DESC, rowid DESC',
      taskId,
    ).map(toTaskWorkflow)
  }

  function listProjectTaskWorkflows(projectId: string): TaskWorkflow[] {
    return allRows(
      `SELECT * FROM task_workflows
       WHERE project_id = ?
       ORDER BY CASE
                  WHEN status IN ('idle', 'running', 'paused', 'waiting_approval') THEN 0
                  WHEN status = 'queued' THEN 1
                  ELSE 2
                END,
                CASE WHEN status = 'queued' THEN created_at END ASC,
                CASE WHEN status = 'queued' THEN rowid END ASC,
                created_at DESC,
                rowid DESC`,
      projectId,
    ).map(toTaskWorkflow)
  }

  function getTaskWorkflowById(id: string): TaskWorkflow | null {
    const row = getRow('SELECT * FROM task_workflows WHERE id = ?', id)
    return row ? toTaskWorkflow(row) : null
  }

  function createTaskWorkflow(input: CreateTaskWorkflowInput): TaskWorkflow {
    const name = input.name.trim()
    if (!name) throw makeDbError('Workflow name is required', 400)
    const status: TaskWorkflowStatus =
      input.status && VALID_WORKFLOW_STATUSES.has(input.status) ? input.status : 'idle'
    if (status !== 'queued') {
      const existingActive = getRow(
        `SELECT id FROM task_workflows
         WHERE task_id = ? AND status IN ('idle', 'running', 'paused', 'waiting_approval')
         LIMIT 1`,
        input.task_id,
      )
      if (existingActive) {
        throw makeDbError('Task already has an active workflow', 409)
      }
    }
    const max_loops = validateMaxLoops(input.max_loops)
    const max_cost_usd = validateMaxCostUsd(input.max_cost_usd)
    const steps = normalizeTaskWorkflowSteps(input.steps)
    const current_step_index =
      typeof input.current_step_index === 'number' && Number.isInteger(input.current_step_index)
        ? Math.max(0, input.current_step_index)
        : 0
    const loop_count =
      typeof input.loop_count === 'number' && Number.isInteger(input.loop_count)
        ? Math.max(0, input.loop_count)
        : 0
    const workflow_id = input.workflow_id ?? null
    const last_error = input.last_error ?? null
    const completed_at = input.completed_at ?? null
    const id = crypto.randomUUID()
    const now = new Date().toISOString()

    runSql(
      `INSERT INTO task_workflows
        (id, project_id, task_id, workflow_id, name, status, current_step_index, loop_count, max_loops, max_cost_usd, steps, last_error, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      input.task_id,
      workflow_id,
      name,
      status,
      current_step_index,
      loop_count,
      max_loops,
      max_cost_usd,
      JSON.stringify(steps),
      last_error,
      now,
      now,
      completed_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id: input.task_id,
      workflow_id,
      name,
      status,
      current_step_index,
      loop_count,
      max_loops,
      max_cost_usd,
      steps,
      last_error,
      created_at: now,
      updated_at: now,
      completed_at,
    }
  }

  function updateTaskWorkflow(id: string, input: UpdateTaskWorkflowInput): TaskWorkflow | null {
    const existing = getTaskWorkflowById(id)
    if (!existing) return null

    const nextName = input.name !== undefined ? input.name.trim() : existing.name
    if (!nextName) throw makeDbError('Workflow name cannot be empty', 400)
    const nextStatus: TaskWorkflowStatus =
      input.status && VALID_WORKFLOW_STATUSES.has(input.status) ? input.status : existing.status
    const nextStepIndex =
      input.current_step_index !== undefined && Number.isInteger(input.current_step_index)
        ? Math.max(0, input.current_step_index)
        : existing.current_step_index
    const nextLoopCount =
      input.loop_count !== undefined && Number.isInteger(input.loop_count)
        ? Math.max(0, input.loop_count)
        : existing.loop_count
    const nextMaxLoops =
      input.max_loops !== undefined ? validateMaxLoops(input.max_loops) : existing.max_loops
    const nextMaxCostUsd =
      input.max_cost_usd !== undefined
        ? validateMaxCostUsd(input.max_cost_usd)
        : existing.max_cost_usd
    const nextSteps =
      input.steps !== undefined ? normalizeTaskWorkflowSteps(input.steps) : existing.steps
    const nextLastError = input.last_error !== undefined ? input.last_error : existing.last_error
    const nextCompletedAt =
      input.completed_at !== undefined ? input.completed_at : existing.completed_at
    const updated_at = new Date().toISOString()

    runSql(
      `UPDATE task_workflows
       SET name = ?, status = ?, current_step_index = ?, loop_count = ?, max_loops = ?, max_cost_usd = ?, steps = ?, last_error = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`,
      nextName,
      nextStatus,
      nextStepIndex,
      nextLoopCount,
      nextMaxLoops,
      nextMaxCostUsd,
      JSON.stringify(nextSteps),
      nextLastError,
      updated_at,
      nextCompletedAt,
      id,
    )
    return {
      ...existing,
      name: nextName,
      status: nextStatus,
      current_step_index: nextStepIndex,
      loop_count: nextLoopCount,
      max_loops: nextMaxLoops,
      max_cost_usd: nextMaxCostUsd,
      steps: nextSteps,
      last_error: nextLastError,
      updated_at,
      completed_at: nextCompletedAt,
    }
  }

  function deleteTaskWorkflowById(id: string): boolean {
    const info = runSql('DELETE FROM task_workflows WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  function deleteTaskWorkflow(taskId: string): boolean {
    const target = getTaskWorkflow(taskId)
    if (!target) return false
    return deleteTaskWorkflowById(target.id)
  }

  function getTaskTotalCostUsd(taskId: string): number {
    const row = getRow('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE task_id = ?', taskId)
    return Number(row?.total ?? 0)
  }

  return {
    listWorkflows,
    getWorkflow,
    getWorkflowByName,
    createWorkflow,
    updateWorkflow,
    deleteWorkflow,
    getTaskWorkflow,
    getNextQueuedTaskWorkflow,
    listTaskWorkflows,
    listProjectTaskWorkflows,
    getTaskWorkflowById,
    createTaskWorkflow,
    updateTaskWorkflow,
    deleteTaskWorkflow,
    deleteTaskWorkflowById,
    getTaskTotalCostUsd,
  }
}
