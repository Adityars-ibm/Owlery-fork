import crypto from 'node:crypto'
import type { Memory } from '../../../shared/types/domain.ts'
import { makeDbError } from '../connection.ts'
import type {
  CreateMemoryInput,
  DbContext,
  UpdateMemoryInput,
} from '../connection.ts'
import { toMemory } from '../mappers.ts'

export function createMemoriesRepo(ctx: DbContext) {
  const { allRows, getRow, runSql } = ctx

  function listMemories(projectId: string): Memory[] {
    return allRows(
      'SELECT * FROM memories WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC',
      projectId,
    ).map(toMemory)
  }

  function listProjectMemories(projectId: string): Memory[] {
    return allRows(
      'SELECT * FROM memories WHERE project_id = ? AND agent_id IS NULL ORDER BY updated_at DESC, rowid DESC',
      projectId,
    ).map(toMemory)
  }

  function listAgentMemories(projectId: string, agentId: string): Memory[] {
    return allRows(
      'SELECT * FROM memories WHERE project_id = ? AND agent_id = ? ORDER BY updated_at DESC, rowid DESC',
      projectId,
      agentId,
    ).map(toMemory)
  }

  function getMemory(memId: string): Memory | null {
    const row = getRow('SELECT * FROM memories WHERE id = ?', memId)
    return row ? toMemory(row) : null
  }

  function createMemory(input: CreateMemoryInput): Memory {
    const key = input.key.trim()
    if (!key) throw makeDbError('Memory key is required', 400)
    const content = input.content
    const agent_id = input.agent_id ?? null
    const id = crypto.randomUUID()
    const updated_at = new Date().toISOString()

    runSql(
      'INSERT INTO memories (id, project_id, agent_id, key, content, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      input.project_id,
      agent_id,
      key,
      content,
      updated_at,
    )
    return { id, project_id: input.project_id, agent_id, key, content, updated_at }
  }

  function updateMemory(memId: string, input: UpdateMemoryInput): Memory | null {
    const existing = getMemory(memId)
    if (!existing) return null

    const nextKey = input.key !== undefined ? input.key.trim() : existing.key
    if (!nextKey) throw makeDbError('Memory key cannot be empty', 400)
    const nextContent = input.content !== undefined ? input.content : existing.content
    const nextAgentId = input.agent_id !== undefined ? input.agent_id : existing.agent_id
    const updated_at = new Date().toISOString()

    runSql(
      'UPDATE memories SET agent_id = ?, key = ?, content = ?, updated_at = ? WHERE id = ?',
      nextAgentId,
      nextKey,
      nextContent,
      updated_at,
      memId,
    )
    return {
      ...existing,
      agent_id: nextAgentId,
      key: nextKey,
      content: nextContent,
      updated_at,
    }
  }

  function upsertMemory(
    projectId: string,
    agentId: string | null,
    key: string,
    content: string,
  ): Memory {
    const trimmedKey = key.trim()
    if (!trimmedKey) throw makeDbError('Memory key is required', 400)

    const existingRow =
      agentId === null
        ? getRow(
            'SELECT * FROM memories WHERE project_id = ? AND agent_id IS NULL AND key = ?',
            projectId,
            trimmedKey,
          )
        : getRow(
            'SELECT * FROM memories WHERE project_id = ? AND agent_id = ? AND key = ?',
            projectId,
            agentId,
            trimmedKey,
          )

    if (existingRow) {
      const updated_at = new Date().toISOString()
      runSql(
        'UPDATE memories SET content = ?, updated_at = ? WHERE id = ?',
        content,
        updated_at,
        String(existingRow.id),
      )
      return {
        ...toMemory(existingRow),
        content,
        updated_at,
      }
    }

    return createMemory({
      project_id: projectId,
      agent_id: agentId,
      key: trimmedKey,
      content,
    })
  }

  function deleteMemory(memId: string): boolean {
    const info = runSql('DELETE FROM memories WHERE id = ?', memId)
    return Number(info.changes) > 0
  }

  return {
    listMemories,
    listProjectMemories,
    listAgentMemories,
    getMemory,
    createMemory,
    updateMemory,
    upsertMemory,
    deleteMemory,
  }
}
