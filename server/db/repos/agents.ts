import crypto from 'node:crypto'
import type { Agent, AgentStatus } from '../../../shared/types/domain.ts'
import {
  makeDbError,
  normalizeStringList,
  validateAgentName,
} from '../connection.ts'
import type {
  CreateAgentInput,
  DbContext,
  UpdateAgentInput,
} from '../connection.ts'
import { toAgent } from '../mappers.ts'

export function createAgentsRepo(ctx: DbContext) {
  const { allRows, getRow, runSql } = ctx

  function listAgents(projectId: string): Agent[] {
    return allRows(
      'SELECT * FROM agents WHERE project_id = ? ORDER BY created_at ASC, rowid ASC',
      projectId,
    ).map(toAgent)
  }

  function getAgent(agentId: string): Agent | null {
    const row = getRow('SELECT * FROM agents WHERE id = ?', agentId)
    return row ? toAgent(row) : null
  }

  function getAgentByName(projectId: string, name: string): Agent | null {
    const row = getRow(
      'SELECT * FROM agents WHERE project_id = ? AND LOWER(name) = LOWER(?)',
      projectId,
      name.trim(),
    )
    return row ? toAgent(row) : null
  }

  function createAgent(input: CreateAgentInput): Agent {
    const name = validateAgentName(input.name)
    const role_prompt = input.role_prompt.trim()
    if (!role_prompt) throw makeDbError('Agent role_prompt is required', 400)

    const existing = getAgentByName(input.project_id, name)
    if (existing) {
      throw makeDbError(`Agent "${name}" already exists in this project`, 409)
    }

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const subscriptions = normalizeStringList(input.subscriptions)
    const status: AgentStatus = input.status ?? 'idle'
    const max_turns = input.max_turns === undefined ? null : input.max_turns
    const max_cost_usd = input.max_cost_usd === undefined ? null : input.max_cost_usd
    const allow_mcp = input.allow_mcp ?? name.toLowerCase() === 'researcher'
    const bob_session_id = input.bob_session_id === undefined ? null : input.bob_session_id
    const bob_cumulative_cost_usd =
      typeof input.bob_cumulative_cost_usd === 'number' &&
      Number.isFinite(input.bob_cumulative_cost_usd) &&
      input.bob_cumulative_cost_usd >= 0
        ? input.bob_cumulative_cost_usd
        : 0

    runSql(
      `INSERT INTO agents
        (id, project_id, name, role_prompt, subscriptions, status, max_turns, max_cost_usd, allow_mcp, bob_session_id, bob_cumulative_cost_usd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      name,
      role_prompt,
      JSON.stringify(subscriptions),
      status,
      max_turns,
      max_cost_usd,
      allow_mcp ? 1 : 0,
      bob_session_id,
      bob_cumulative_cost_usd,
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      name,
      role_prompt,
      subscriptions,
      status,
      max_turns,
      max_cost_usd,
      allow_mcp,
      bob_session_id,
      bob_cumulative_cost_usd,
      created_at,
    }
  }

  function updateAgent(agentId: string, input: UpdateAgentInput): Agent | null {
    const existing = getAgent(agentId)
    if (!existing) return null

    const nextName = input.name !== undefined ? validateAgentName(input.name) : existing.name
    if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
      const collision = getAgentByName(existing.project_id, nextName)
      if (collision && collision.id !== existing.id) {
        throw makeDbError(`Agent "${nextName}" already exists in this project`, 409)
      }
    }

    const nextRolePrompt =
      input.role_prompt !== undefined ? input.role_prompt.trim() : existing.role_prompt
    if (!nextRolePrompt) throw makeDbError('Agent role_prompt cannot be empty', 400)

    const nextSubscriptions =
      input.subscriptions !== undefined
        ? normalizeStringList(input.subscriptions)
        : existing.subscriptions
    const nextStatus = input.status ?? existing.status
    const nextMaxTurns = input.max_turns !== undefined ? input.max_turns : existing.max_turns
    const nextMaxCostUsd =
      input.max_cost_usd !== undefined ? input.max_cost_usd : existing.max_cost_usd
    const nextAllowMcp =
      input.allow_mcp !== undefined ? Boolean(input.allow_mcp) : existing.allow_mcp
    const nextBobSessionId =
      input.bob_session_id !== undefined ? input.bob_session_id : existing.bob_session_id
    const nextBobCumulativeCostUsd =
      input.bob_cumulative_cost_usd !== undefined &&
      Number.isFinite(input.bob_cumulative_cost_usd) &&
      input.bob_cumulative_cost_usd >= 0
        ? input.bob_cumulative_cost_usd
        : nextBobSessionId === null
          ? 0
          : existing.bob_cumulative_cost_usd

    runSql(
      `UPDATE agents
       SET name = ?, role_prompt = ?, subscriptions = ?, status = ?, max_turns = ?, max_cost_usd = ?, allow_mcp = ?, bob_session_id = ?, bob_cumulative_cost_usd = ?
       WHERE id = ?`,
      nextName,
      nextRolePrompt,
      JSON.stringify(nextSubscriptions),
      nextStatus,
      nextMaxTurns,
      nextMaxCostUsd,
      nextAllowMcp ? 1 : 0,
      nextBobSessionId,
      nextBobCumulativeCostUsd,
      agentId,
    )
    return {
      ...existing,
      name: nextName,
      role_prompt: nextRolePrompt,
      subscriptions: nextSubscriptions,
      status: nextStatus,
      max_turns: nextMaxTurns,
      max_cost_usd: nextMaxCostUsd,
      allow_mcp: nextAllowMcp,
      bob_session_id: nextBobSessionId,
      bob_cumulative_cost_usd: nextBobCumulativeCostUsd,
    }
  }

  function deleteAgent(agentId: string): boolean {
    const info = runSql('DELETE FROM agents WHERE id = ?', agentId)
    return Number(info.changes) > 0
  }

  return {
    listAgents,
    getAgent,
    getAgentByName,
    createAgent,
    updateAgent,
    deleteAgent,
  }
}
