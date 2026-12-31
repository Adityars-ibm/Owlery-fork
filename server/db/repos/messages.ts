import crypto from 'node:crypto'
import type { SQLInputValue } from 'node:sqlite'
import type { Message } from '../../../shared/types/domain.ts'
import type { CreateMessageInput, DbContext } from '../connection.ts'
import { normalizeStringList } from '../connection.ts'
import { toMessage } from '../mappers.ts'

export function createMessagesRepo(ctx: DbContext) {
  const { getRow, allRows, runSql } = ctx

  // Messages
  function listMessages(
    projectId: string,
    limit?: number,
    taskId?: string | null,
  ): Message[] {
    const conditions: string[] = ['project_id = ?']
    const params: SQLInputValue[] = [projectId]

    if (taskId === null) {
      conditions.push('task_id IS NULL')
    } else if (typeof taskId === 'string') {
      conditions.push('task_id = ?')
      params.push(taskId)
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`

    if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
      const rows = allRows(
        `SELECT * FROM (
          SELECT *, rowid AS _rowid FROM messages ${whereClause} ORDER BY created_at DESC, rowid DESC LIMIT ?
        ) ORDER BY created_at ASC, _rowid ASC`,
        ...params,
        Math.floor(limit),
      )
      return rows.map(toMessage)
    }
    return allRows(
      `SELECT * FROM messages ${whereClause} ORDER BY created_at ASC, rowid ASC`,
      ...params,
    ).map(toMessage)
  }

  function hasAgentMessageForRun(
    projectId: string,
    taskId: string | null,
    authorName: string,
    startedAt: string,
    runId?: string | null,
  ): boolean {
    if (taskId === null) {
      const row = runId
        ? getRow(
            `SELECT 1 AS found FROM messages
             WHERE project_id = ? AND task_id IS NULL AND author_type = 'agent'
               AND LOWER(author_name) = LOWER(?) AND (run_id = ? OR created_at >= ?)
             LIMIT 1`,
            projectId,
            authorName,
            runId,
            startedAt,
          )
        : getRow(
            `SELECT 1 AS found FROM messages
             WHERE project_id = ? AND task_id IS NULL AND author_type = 'agent'
               AND LOWER(author_name) = LOWER(?) AND created_at >= ?
             LIMIT 1`,
            projectId,
            authorName,
            startedAt,
          )
      return Boolean(row)
    }
    const row = runId
      ? getRow(
          `SELECT 1 AS found FROM messages
           WHERE project_id = ? AND task_id = ? AND author_type = 'agent'
             AND LOWER(author_name) = LOWER(?) AND (run_id = ? OR created_at >= ?)
           LIMIT 1`,
          projectId,
          taskId,
          authorName,
          runId,
          startedAt,
        )
      : getRow(
          `SELECT 1 AS found FROM messages
           WHERE project_id = ? AND task_id = ? AND author_type = 'agent'
             AND LOWER(author_name) = LOWER(?) AND created_at >= ?
           LIMIT 1`,
          projectId,
          taskId,
          authorName,
          startedAt,
        )
    return Boolean(row)
  }

  function listAgentMessagesForRun(
    projectId: string,
    taskId: string | null,
    authorName: string,
    startedAt: string,
    runId?: string | null,
  ): Message[] {
    if (taskId === null) {
      const rows = runId
        ? allRows(
            `SELECT * FROM messages
             WHERE project_id = ? AND task_id IS NULL AND author_type = 'agent'
               AND LOWER(author_name) = LOWER(?) AND (run_id = ? OR created_at >= ?)
             ORDER BY created_at ASC, rowid ASC`,
            projectId,
            authorName,
            runId,
            startedAt,
          )
        : allRows(
            `SELECT * FROM messages
             WHERE project_id = ? AND task_id IS NULL AND author_type = 'agent'
               AND LOWER(author_name) = LOWER(?) AND created_at >= ?
             ORDER BY created_at ASC, rowid ASC`,
            projectId,
            authorName,
            startedAt,
          )
      return rows.map(toMessage)
    }
    const rows = runId
      ? allRows(
          `SELECT * FROM messages
           WHERE project_id = ? AND task_id = ? AND author_type = 'agent'
             AND LOWER(author_name) = LOWER(?) AND (run_id = ? OR created_at >= ?)
           ORDER BY created_at ASC, rowid ASC`,
          projectId,
          taskId,
          authorName,
          runId,
          startedAt,
        )
      : allRows(
          `SELECT * FROM messages
           WHERE project_id = ? AND task_id = ? AND author_type = 'agent'
             AND LOWER(author_name) = LOWER(?) AND created_at >= ?
           ORDER BY created_at ASC, rowid ASC`,
          projectId,
          taskId,
          authorName,
          startedAt,
        )
    return rows.map(toMessage)
  }

  function getMessage(messageId: string): Message | null {
    const row = getRow('SELECT * FROM messages WHERE id = ?', messageId)
    return row ? toMessage(row) : null
  }

  function createMessage(input: CreateMessageInput): Message {
    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const task_id = input.task_id ?? null
    const run_id = input.run_id ?? null
    const thread_id = input.thread_id ?? null
    const event_type = input.event_type ? input.event_type.trim() || null : null
    const mentions = normalizeStringList(
      Array.isArray(input.mentions)
        ? input.mentions.map((m) => (typeof m === 'string' ? m.toLowerCase() : m))
        : undefined,
    )
    const hop_count = Number.isFinite(input.hop_count) ? Math.max(0, Math.floor(input.hop_count!)) : 0

    runSql(
      `INSERT INTO messages
        (id, project_id, task_id, run_id, thread_id, author_type, author_name, body, event_type, mentions, hop_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      task_id,
      run_id,
      thread_id,
      input.author_type,
      input.author_name,
      input.body,
      event_type,
      JSON.stringify(mentions),
      hop_count,
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id,
      run_id,
      thread_id,
      author_type: input.author_type,
      author_name: input.author_name,
      body: input.body,
      event_type,
      mentions,
      hop_count,
      created_at,
    }
  }

  return {
    listMessages,
    hasAgentMessageForRun,
    listAgentMessagesForRun,
    getMessage,
    createMessage,
  }
}
