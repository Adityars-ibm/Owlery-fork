import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { checkBobAvailableAsync } from '../bob.ts'
import {
  defaultPickFolder,
  expandHomeDir,
  normalizePickedPath,
  parseOptionalNotificationKinds,
  readJsonBody,
  sendError,
  sendJson,
} from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

interface BrowseFolderEntry {
  name: string
  path: string
  isGitRepo: boolean
}

export function registerSystemRoutes(router: Router): void {
  // GET /api/health
  router.get('/api/health', async (_req, res, ctx) => {
    sendJson(res, 200, {
      ok: true,
      bobAvailable: await checkBobAvailableAsync(ctx.bobBin),
      platform: process.platform,
      native_folder_picker: process.platform === 'darwin',
    })
  })

  // GET /api/events (SSE)
  router.get('/api/events', (req, res, ctx) => {
    req.setTimeout(0)
    res.setTimeout(0)
    res.statusCode = 200
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    const cleanup = () => {
      ctx.sseClients.delete(res)
    }
    req.on('close', cleanup)
    req.on('error', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
    res.flushHeaders()
    if (!res.writableEnded && !res.destroyed) {
      ctx.sseClients.add(res)
      try {
        res.write('data: {"type":"connected","projectId":null}\n\n')
      } catch {
        cleanup()
      }
    }
  })

  // Local filesystem helpers
  router.post('/api/fs/pick-folder', async (_req, res, ctx) => {
    if (!ctx.pickFolderFn && process.platform !== 'darwin') {
      sendError(res, 501, 'Native folder picker is only supported on macOS')
      return
    }
    const picked = ctx.pickFolderFn ? await ctx.pickFolderFn() : await defaultPickFolder()
    if (picked === null || !picked.trim()) {
      sendJson(res, 200, { path: null, cancelled: true })
      return
    }
    sendJson(res, 200, { path: normalizePickedPath(picked), cancelled: false })
  })

  router.get('/api/fs/browse', async (_req, res, _ctx, _params, parsedUrl) => {
    const rawPath = parsedUrl.searchParams.get('path') ?? ''
    const rawQuery = (parsedUrl.searchParams.get('query') ?? '').trim()
    const lowerQuery = rawQuery.toLowerCase()
    const includeHidden = rawQuery.startsWith('.')
    const resolvedDir = path.resolve(expandHomeDir(rawPath))

    let stats: fs.Stats
    try {
      stats = await fs.promises.stat(resolvedDir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        sendError(res, 404, `Directory not found: ${resolvedDir}`)
        return
      }
      sendError(res, 400, `Cannot access directory: ${resolvedDir}`)
      return
    }

    if (!stats.isDirectory()) {
      sendError(res, 400, `Not a directory: ${resolvedDir}`)
      return
    }

    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(resolvedDir, { withFileTypes: true })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to read directory'
      sendError(res, 400, message)
      return
    }

    const candidates = entries.filter((entry) => {
      const name = entry.name
      if (!includeHidden && name.startsWith('.')) return false
      if (lowerQuery && !name.toLowerCase().includes(lowerQuery)) return false
      return true
    })

    const resolvedEntries = await Promise.all(
      candidates.map(async (entry): Promise<BrowseFolderEntry | null> => {
        const name = entry.name
        const fullPath = path.join(resolvedDir, name)
        let isDir = entry.isDirectory()
        if (!isDir && entry.isSymbolicLink()) {
          try {
            isDir = (await fs.promises.stat(fullPath)).isDirectory()
          } catch {
            isDir = false
          }
        }
        if (!isDir) return null
        let isGitRepo = false
        try {
          await fs.promises.access(path.join(fullPath, '.git'))
          isGitRepo = true
        } catch {
          isGitRepo = false
        }
        return { name, path: fullPath, isGitRepo }
      }),
    )

    const dirs = resolvedEntries.filter((item): item is BrowseFolderEntry => item !== null)
    dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    const parentDir = path.dirname(resolvedDir)
    sendJson(res, 200, {
      path: resolvedDir,
      parent: parentDir === resolvedDir ? null : parentDir,
      dirs,
    })
  })

  // Notifications (static sub-paths before :notificationId siblings)
  router.get('/api/notifications', (_req, res, ctx, _params, parsedUrl) => {
    const projectId = parsedUrl.searchParams.get('projectId') || undefined
    const unreadParam = parsedUrl.searchParams.get('unreadOnly')
    const unreadOnly = unreadParam === '1' || unreadParam === 'true'
    const rawLimit = parsedUrl.searchParams.get('limit')
    const limit = rawLimit !== null ? Number(rawLimit) : 100
    const notifications = ctx.db.listNotifications({
      projectId,
      unreadOnly,
      limit: Number.isFinite(limit) ? limit : 100,
    })
    const unreadCount = ctx.db.getUnreadNotificationCount(projectId)
    sendJson(res, 200, { notifications, unreadCount })
  })

  router.post('/api/notifications/read-all', async (req, res, ctx) => {
    const body = await readJsonBody(req)
    const projectId =
      typeof body.projectId === 'string' && body.projectId.trim()
        ? body.projectId.trim()
        : undefined
    const kinds = parseOptionalNotificationKinds(body.kinds)
    const updated = ctx.db.markAllNotificationsRead(projectId, kinds)
    ctx.emit({
      type: 'notification.bulk_updated',
      projectId: projectId ?? null,
      payload: { action: 'read_all', projectId: projectId ?? null, kinds: kinds ?? null, updated },
    })
    sendJson(res, 200, { updated })
  })

  router.post('/api/notifications/clear', async (req, res, ctx) => {
    const body = await readJsonBody(req)
    const projectId =
      typeof body.projectId === 'string' && body.projectId.trim()
        ? body.projectId.trim()
        : undefined
    const kinds = parseOptionalNotificationKinds(body.kinds)
    const cleared = ctx.db.clearNotifications(projectId, kinds)
    ctx.emit({
      type: 'notification.bulk_updated',
      projectId: projectId ?? null,
      payload: { action: 'clear', projectId: projectId ?? null, kinds: kinds ?? null, cleared },
    })
    sendJson(res, 200, { cleared })
  })

  router.post('/api/notifications/:notificationId/read', async (req, res, ctx, params) => {
    const body = await readJsonBody(req)
    const read = body.read === undefined ? true : Boolean(body.read)
    const updated = ctx.db.markNotificationRead(params.notificationId, read)
    if (!updated) {
      sendError(res, 404, 'Notification not found')
      return
    }
    ctx.emit({
      type: 'notification.updated',
      projectId: updated.project_id,
      payload: updated,
    })
    sendJson(res, 200, updated)
  })

  router.post('/api/notifications/:notificationId/dismiss', (_req, res, ctx, params) => {
    const dismissed = ctx.db.dismissNotification(params.notificationId)
    if (!dismissed) {
      sendError(res, 404, 'Notification not found')
      return
    }
    ctx.emit({
      type: 'notification.dismissed',
      projectId: dismissed.project_id,
      payload: { id: dismissed.id },
    })
    sendJson(res, 200, { ok: true, id: dismissed.id })
  })

  // User profile & relay registration
  router.get('/api/profile', async (_req, res, ctx) => {
    const profile = ctx.profileStore.getProfile()
    const suggested = await ctx.profileStore.detectSuggestedIdentity()
    sendJson(res, 200, { profile, suggested })
  })

  router.patch('/api/profile', async (req, res, ctx) => {
    const body = await readJsonBody(req)
    const profile = ctx.profileStore.updateProfile({
      display_name: body.display_name,
      handle: body.handle,
    })
    ctx.emit({ type: 'profile_updated', projectId: null })
    sendJson(res, 200, { profile })
  })

  router.post('/api/profile/register', async (req, res, ctx) => {
    const body = await readJsonBody(req)
    const profile = await ctx.profileStore.registerWithRelay({
      relay_url: body.relay_url,
      handle: body.handle,
      display_name: body.display_name,
    })
    ctx.emit({ type: 'profile_updated', projectId: null })
    sendJson(res, 201, { profile })
  })

  router.post('/api/profile/connect', async (req, res, ctx) => {
    const body = await readJsonBody(req)
    const profile = await ctx.profileStore.connectWithRelayToken({
      relay_url: body.relay_url,
      relay_token: body.relay_token,
      display_name: body.display_name,
    })
    ctx.emit({ type: 'profile_updated', projectId: null })
    sendJson(res, 200, { profile })
  })

  router.post('/api/profile/verify', async (_req, res, ctx) => {
    const result = await ctx.profileStore.verifyRelayConnection()
    sendJson(res, 200, result)
  })

  router.delete('/api/profile/relay', async (req, res, ctx, _params, parsedUrl) => {
    const body = await readJsonBody(req)
    const clearUrlParam = parsedUrl.searchParams.get('clearUrl')
    const clearUrl =
      clearUrlParam === '1' || clearUrlParam === 'true' || body.clearUrl === true
    const profile = ctx.profileStore.disconnectRelay({ clearUrl })
    ctx.emit({ type: 'profile_updated', projectId: null })
    sendJson(res, 200, { profile })
  })
}
