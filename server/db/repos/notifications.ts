import crypto from 'node:crypto'
import type { SQLInputValue } from 'node:sqlite'
import type { Notification, NotificationKind } from '../../../shared/types/domain.ts'
import type {
  CreateNotificationInput,
  DbContext,
  ListNotificationsOptions,
} from '../connection.ts'
import { VALID_NOTIFICATION_KINDS, makeDbError } from '../connection.ts'
import { toNotification } from '../mappers.ts'

export function createNotificationsRepo(ctx: DbContext) {
  const { allRows, getRow, runSql } = ctx

  function createNotification(input: CreateNotificationInput): Notification | null {
    const title = input.title.trim()
    const body = input.body.trim()
    if (!title) throw makeDbError('Notification title is required', 400)
    if (!VALID_NOTIFICATION_KINDS.has(input.kind)) {
      throw makeDbError(`Invalid notification kind: ${input.kind}`, 400)
    }

    const dedupe_key =
      typeof input.dedupe_key === 'string' && input.dedupe_key.trim()
        ? input.dedupe_key.trim()
        : null

    if (dedupe_key) {
      const existing = getRow('SELECT id FROM notifications WHERE dedupe_key = ? LIMIT 1', dedupe_key)
      if (existing) return null
    }

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const task_id = input.task_id ?? null
    const metadata_json = input.metadata_json ?? null

    runSql(
      `INSERT OR IGNORE INTO notifications
        (id, project_id, task_id, kind, title, body, metadata_json, dedupe_key, read_at, dismissed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      id,
      input.project_id,
      task_id,
      input.kind,
      title,
      body,
      metadata_json,
      dedupe_key,
      created_at,
    )

    const row = getRow('SELECT * FROM notifications WHERE id = ?', id)
    return row ? toNotification(row) : null
  }

  function getNotification(id: string): Notification | null {
    const row = getRow('SELECT * FROM notifications WHERE id = ?', id)
    return row ? toNotification(row) : null
  }

  function listNotifications(opts: ListNotificationsOptions = {}): Notification[] {
    const conditions: string[] = []
    const params: SQLInputValue[] = []
    if (!opts.includeDismissed) {
      conditions.push('dismissed_at IS NULL')
    }
    if (opts.projectId) {
      conditions.push('project_id = ?')
      params.push(opts.projectId)
    }
    if (opts.unreadOnly) {
      conditions.push('read_at IS NULL')
    }
    if (opts.kinds && opts.kinds.length > 0) {
      const placeholders = opts.kinds.map(() => '?').join(', ')
      conditions.push(`kind IN (${placeholders})`)
      params.push(...opts.kinds)
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : 100
    const limit = Math.max(1, Math.min(200, Math.floor(rawLimit)))
    params.push(limit)
    const rows = allRows(
      `SELECT * FROM notifications ${whereClause} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ...params,
    )
    return rows.map(toNotification)
  }

  function getUnreadNotificationCount(projectId?: string): number {
    if (projectId) {
      const row = getRow(
        'SELECT COUNT(*) AS count FROM notifications WHERE dismissed_at IS NULL AND read_at IS NULL AND project_id = ?',
        projectId,
      )
      return Number(row?.count ?? 0)
    }
    const row = getRow(
      'SELECT COUNT(*) AS count FROM notifications WHERE dismissed_at IS NULL AND read_at IS NULL',
    )
    return Number(row?.count ?? 0)
  }

  function markNotificationRead(id: string, read = true): Notification | null {
    const existing = getNotification(id)
    if (!existing) return null
    const read_at = read ? (existing.read_at ?? new Date().toISOString()) : null
    runSql('UPDATE notifications SET read_at = ? WHERE id = ?', read_at, id)
    return getNotification(id)
  }

  function markAllNotificationsRead(projectId?: string, kinds?: NotificationKind[]): number {
    const now = new Date().toISOString()
    const conditions = ['dismissed_at IS NULL', 'read_at IS NULL']
    const params: SQLInputValue[] = [now]
    if (projectId) {
      conditions.push('project_id = ?')
      params.push(projectId)
    }
    if (kinds && kinds.length > 0) {
      const placeholders = kinds.map(() => '?').join(', ')
      conditions.push(`kind IN (${placeholders})`)
      params.push(...kinds)
    }
    const info = runSql(
      `UPDATE notifications SET read_at = ? WHERE ${conditions.join(' AND ')}`,
      ...params,
    )
    return Number(info.changes)
  }

  function markTaskNotificationsRead(taskId: string, kinds?: NotificationKind[]): number {
    const now = new Date().toISOString()
    if (kinds && kinds.length > 0) {
      const placeholders = kinds.map(() => '?').join(', ')
      const info = runSql(
        `UPDATE notifications SET read_at = ? WHERE dismissed_at IS NULL AND read_at IS NULL AND task_id = ? AND kind IN (${placeholders})`,
        now,
        taskId,
        ...kinds,
      )
      return Number(info.changes)
    }
    const info = runSql(
      'UPDATE notifications SET read_at = ? WHERE dismissed_at IS NULL AND read_at IS NULL AND task_id = ?',
      now,
      taskId,
    )
    return Number(info.changes)
  }

  function dismissNotification(id: string): Notification | null {
    const existing = getNotification(id)
    if (!existing) return null
    const now = new Date().toISOString()
    runSql(
      'UPDATE notifications SET dismissed_at = ?, read_at = COALESCE(read_at, ?) WHERE id = ?',
      now,
      now,
      id,
    )
    return getNotification(id)
  }

  function clearNotifications(projectId?: string, kinds?: NotificationKind[]): number {
    const now = new Date().toISOString()
    const conditions = ['dismissed_at IS NULL']
    const params: SQLInputValue[] = [now, now]
    if (projectId) {
      conditions.push('project_id = ?')
      params.push(projectId)
    }
    if (kinds && kinds.length > 0) {
      const placeholders = kinds.map(() => '?').join(', ')
      conditions.push(`kind IN (${placeholders})`)
      params.push(...kinds)
    }
    const info = runSql(
      `UPDATE notifications SET dismissed_at = ?, read_at = COALESCE(read_at, ?) WHERE ${conditions.join(' AND ')}`,
      ...params,
    )
    return Number(info.changes)
  }

  return {
    createNotification,
    getNotification,
    listNotifications,
    getUnreadNotificationCount,
    markNotificationRead,
    markAllNotificationsRead,
    markTaskNotificationsRead,
    dismissNotification,
    clearNotifications,
  }
}
