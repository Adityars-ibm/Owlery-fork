import crypto from 'node:crypto'
import type {
  Agent,
  Run,
  RunStatus,
  TaskWorkflow,
  TaskWorkflowStepState,
} from '../../../shared/types/domain.ts'
import type { CreateRunInput, DbContext, UpdateRunInput } from '../connection.ts'
import { toAgent, toRun, toTaskWorkflow } from '../mappers.ts'

export function createRunsRepo(ctx: DbContext) {
  const { getRow, allRows, runSql, inTransaction } = ctx

  // Runs
  function listRuns(projectId: string, taskId?: string | null): Run[] {
    if (taskId === null) {
      return allRows(
        'SELECT * FROM runs WHERE project_id = ? AND task_id IS NULL ORDER BY started_at DESC, rowid DESC',
        projectId,
      ).map(toRun)
    }
    if (typeof taskId === 'string') {
      return allRows(
        'SELECT * FROM runs WHERE project_id = ? AND task_id = ? ORDER BY started_at DESC, rowid DESC',
        projectId,
        taskId,
      ).map(toRun)
    }
    return allRows(
      'SELECT * FROM runs WHERE project_id = ? ORDER BY started_at DESC, rowid DESC',
      projectId,
    ).map(toRun)
  }

  function listRunSummaries(projectId: string, taskId?: string | null): Run[] {
    const cols =
      "id, project_id, task_id, agent_id, actor_name, trigger_message_id, status, '' AS prompt, '' AS output, error, cost_usd, max_turns_override, max_cost_override_usd, started_at, finished_at"
    if (taskId === null) {
      return allRows(
        `SELECT ${cols} FROM runs WHERE project_id = ? AND task_id IS NULL ORDER BY started_at DESC, rowid DESC`,
        projectId,
      ).map(toRun)
    }
    if (typeof taskId === 'string') {
      return allRows(
        `SELECT ${cols} FROM runs WHERE project_id = ? AND task_id = ? ORDER BY started_at DESC, rowid DESC`,
        projectId,
        taskId,
      ).map(toRun)
    }
    return allRows(
      `SELECT ${cols} FROM runs WHERE project_id = ? ORDER BY started_at DESC, rowid DESC`,
      projectId,
    ).map(toRun)
  }

  function getRun(runId: string): Run | null {
    const row = getRow('SELECT * FROM runs WHERE id = ?', runId)
    return row ? toRun(row) : null
  }

  function createRun(input: CreateRunInput): Run {
    const id = crypto.randomUUID()
    const task_id = input.task_id ?? null
    const agent_id = input.agent_id ?? null
    const actor_name = input.actor_name?.trim() || ''
    const started_at = input.started_at ?? new Date().toISOString()
    const status: RunStatus = input.status ?? 'queued'
    const trigger_message_id = input.trigger_message_id ?? null
    const output = input.output ?? ''
    const error = input.error ?? null
    const cost_usd = Number.isFinite(input.cost_usd) ? Number(input.cost_usd) : 0
    const max_turns_override =
      input.max_turns_override === undefined || input.max_turns_override === null
        ? null
        : Number(input.max_turns_override)
    const max_cost_override_usd =
      input.max_cost_override_usd === undefined || input.max_cost_override_usd === null
        ? null
        : Number(input.max_cost_override_usd)
    const finished_at = input.finished_at ?? null

    runSql(
      `INSERT INTO runs
        (id, project_id, task_id, agent_id, actor_name, trigger_message_id, status, prompt, output, error, cost_usd, max_turns_override, max_cost_override_usd, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      task_id,
      agent_id,
      actor_name,
      trigger_message_id,
      status,
      input.prompt,
      output,
      error,
      cost_usd,
      max_turns_override,
      max_cost_override_usd,
      started_at,
      finished_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id,
      agent_id,
      actor_name,
      trigger_message_id,
      status,
      prompt: input.prompt,
      output,
      error,
      cost_usd,
      max_turns_override,
      max_cost_override_usd,
      started_at,
      finished_at,
    }
  }

  function updateRun(runId: string, input: UpdateRunInput): Run | null {
    const existing = getRun(runId)
    if (!existing) return null

    const nextStatus = input.status ?? existing.status
    const nextPrompt = input.prompt !== undefined ? input.prompt : existing.prompt
    const nextOutput = input.output !== undefined ? input.output : existing.output
    const nextError = input.error !== undefined ? input.error : existing.error
    const nextCostUsd =
      input.cost_usd !== undefined && Number.isFinite(input.cost_usd)
        ? Number(input.cost_usd)
        : existing.cost_usd
    const nextMaxTurnsOverride =
      input.max_turns_override !== undefined
        ? input.max_turns_override
        : existing.max_turns_override
    const nextMaxCostOverrideUsd =
      input.max_cost_override_usd !== undefined
        ? input.max_cost_override_usd
        : existing.max_cost_override_usd
    const nextStartedAt = input.started_at ?? existing.started_at
    const nextFinishedAt =
      input.finished_at !== undefined ? input.finished_at : existing.finished_at

    runSql(
      `UPDATE runs
       SET status = ?, prompt = ?, output = ?, error = ?, cost_usd = ?, max_turns_override = ?, max_cost_override_usd = ?, started_at = ?, finished_at = ?
       WHERE id = ?`,
      nextStatus,
      nextPrompt,
      nextOutput,
      nextError,
      nextCostUsd,
      nextMaxTurnsOverride,
      nextMaxCostOverrideUsd,
      nextStartedAt,
      nextFinishedAt,
      runId,
    )
    return {
      ...existing,
      status: nextStatus,
      prompt: nextPrompt,
      output: nextOutput,
      error: nextError,
      cost_usd: nextCostUsd,
      max_turns_override: nextMaxTurnsOverride,
      max_cost_override_usd: nextMaxCostOverrideUsd,
      started_at: nextStartedAt,
      finished_at: nextFinishedAt,
    }
  }

  function failRunningRunsOnStartup(): Run[] {
    const stale = allRows("SELECT * FROM runs WHERE status = 'running'").map(toRun)
    if (stale.length === 0) return []
    const finished_at = new Date().toISOString()
    runSql(
      "UPDATE runs SET status = 'failed', error = 'Server restarted while run was in progress', finished_at = ? WHERE status = 'running'",
      finished_at,
    )
    return stale.map((r) => ({
      ...r,
      status: 'failed' as const,
      error: 'Server restarted while run was in progress',
      finished_at,
    }))
  }

  function reconcileStaleStateOnStartup(): {
    runs: Run[]
    agents: Agent[]
    workflows: TaskWorkflow[]
  } {
    const now = new Date().toISOString()
    const runError = 'Server restarted while run was in progress'
    const wfError = 'Server restarted while workflow step was in progress'

    return inTransaction(() => {
      const staleRuns = allRows("SELECT * FROM runs WHERE status IN ('running', 'queued')").map(
        toRun,
      )
      if (staleRuns.length > 0) {
        runSql(
          "UPDATE runs SET status = 'failed', error = ?, finished_at = ? WHERE status IN ('running', 'queued')",
          runError,
          now,
        )
      }
      const updatedRuns: Run[] = staleRuns.map((r) => ({
        ...r,
        status: 'failed' as const,
        error: runError,
        finished_at: now,
      }))

      const staleAgents = allRows("SELECT * FROM agents WHERE status = 'running'").map(toAgent)
      if (staleAgents.length > 0) {
        runSql("UPDATE agents SET status = 'idle' WHERE status = 'running'")
      }
      const updatedAgents: Agent[] = staleAgents.map((a) => ({
        ...a,
        status: 'idle' as const,
      }))

      const staleWorkflows = allRows("SELECT * FROM task_workflows WHERE status = 'running'").map(
        toTaskWorkflow,
      )
      const updatedWorkflows: TaskWorkflow[] = staleWorkflows.map((wf) => {
        const nextSteps: TaskWorkflowStepState[] = wf.steps.map((step) =>
          step.status === 'running' ? { ...step, status: 'failed' as const } : step,
        )
        runSql(
          "UPDATE task_workflows SET status = 'paused', last_error = ?, steps = ?, updated_at = ? WHERE id = ?",
          wfError,
          JSON.stringify(nextSteps),
          now,
          wf.id,
        )
        return {
          ...wf,
          status: 'paused' as const,
          last_error: wfError,
          steps: nextSteps,
          updated_at: now,
        }
      })

      return {
        runs: updatedRuns,
        agents: updatedAgents,
        workflows: updatedWorkflows,
      }
    })
  }

  function deleteRunsForTask(taskId: string): number {
    const info = runSql('DELETE FROM runs WHERE task_id = ?', taskId)
    return Number(info.changes)
  }

  return {
    listRuns,
    listRunSummaries,
    getRun,
    createRun,
    updateRun,
    failRunningRunsOnStartup,
    reconcileStaleStateOnStartup,
    deleteRunsForTask,
  }
}
