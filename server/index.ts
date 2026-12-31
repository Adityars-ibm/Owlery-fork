import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { checkBobAvailableAsync, createBobRunner } from './bob.ts'
import type { SpawnFn } from './bob.ts'
import { createDb, normalizeWorktreeSetupCommand, VALID_NOTIFICATION_KINDS } from './db.ts'
import type {
  AgentStatus,
  Approval,
  ApprovalStatus,
  MessageAuthorType,
  MessageChannel,
  NotificationKind,
  Run,
  Task,
  TaskSession,
  TaskStatus,
  TaskWorkflow,
  WorkflowStepDef,
} from './db.ts'
import { createEventBus, parseMentions } from './events.ts'
import type { SseEvent } from './events.ts'
import {
  checkGhAvailable,
  checkGhAvailableAsync,
  createGitHubQueueWatcher,
  createPrWatcher,
  findLinkedPrForIssue,
  listGitHubIssues,
  listGitHubPrs,
} from './github.ts'
import type { ExecFileFn, PrStatusSnapshot, fetchPrStatus } from './github.ts'
import {
  createTaskWorktreeAsync,
  getWorktreeGitStatusAsync,
  removeTaskWorktreeAsync,
  slugifyTaskTitle,
} from './worktree.ts'
import { createProfileStore } from './profile.ts'

const MAX_BODY_BYTES = 1024 * 1024
const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024
const MAX_ARTIFACT_BODY_BYTES = 8 * 1024 * 1024
const ARTIFACT_SANDBOX_CSP =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;"
const SSE_HEARTBEAT_MS = 20_000
const ACTIVE_WORKFLOW_STATUSES = new Set([
  'idle',
  'running',
  'paused',
  'waiting_approval',
])

export interface CreateAppOptions {
  dbPath?: string
  spawnFn?: SpawnFn
  bobBin?: string
  maxHops?: number
  port?: number
  host?: string
  apiUrl?: string
  pickFolderFn?: () => Promise<string | null>
  worktreeRoot?: string
  enablePrWatcher?: boolean
  prPollIntervalMs?: number
  ghBin?: string
  ghExecFn?: ExecFileFn
  fetchPrStatusFn?: typeof fetchPrStatus
  profilePath?: string
  fetchFn?: typeof fetch
}

interface BrowseFolderEntry {
  name: string
  path: string
  isGitRepo: boolean
}

function normalizePickedPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '/') return '/'
  const stripped = trimmed.replace(/\/+$/, '')
  return stripped || '/'
}

function expandHomeDir(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '~') {
    return os.homedir()
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function defaultPickFolder(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "Select project folder")'],
      (err, stdout, stderr) => {
        if (err) {
          const detail = `${err.message ?? ''}\n${stderr ?? ''}`
          if (detail.includes('-128') || /user canceled/i.test(detail)) {
            resolve(null)
            return
          }
          reject(err)
          return
        }
        const trimmed = String(stdout ?? '').trim()
        resolve(trimmed || null)
      },
    )
  })
}

interface HttpError extends Error {
  statusCode?: number
}

function getErrorStatus(err: unknown): number {
  if (typeof err === 'object' && err !== null && 'statusCode' in err) {
    const code = Number((err as HttpError).statusCode)
    if (Number.isInteger(code) && code >= 400 && code < 600) {
      return code
    }
  }
  return 500
}

const ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i
const ALLOWED_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

function readSingleHeader(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) return value[0]
  return undefined
}

function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('Vary', 'Origin')
  const origin = readSingleHeader(req.headers.origin)
  if (origin && ALLOWED_ORIGIN_RE.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data)
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.end(body)
}

function sendError(res: ServerResponse, statusCode: number, message: string): void {
  sendJson(res, statusCode, { error: message })
}

function resolveArtifactContentType(rawMediaType: string): string {
  const baseType = rawMediaType.split(';')[0].trim().toLowerCase() || 'application/octet-stream'
  if (
    baseType.startsWith('text/') ||
    baseType === 'image/svg+xml' ||
    baseType === 'application/json' ||
    baseType === 'application/javascript'
  ) {
    return `${baseType}; charset=utf-8`
  }
  return baseType
}

function extensionForMediaType(mediaType: string): string {
  const baseType = mediaType.split(';')[0].trim().toLowerCase()
  switch (baseType) {
    case 'text/html':
      return '.html'
    case 'image/svg+xml':
      return '.svg'
    case 'text/markdown':
      return '.md'
    case 'image/png':
      return '.png'
    case 'image/jpeg':
      return '.jpg'
    case 'image/webp':
      return '.webp'
    case 'application/pdf':
      return '.pdf'
    case 'application/json':
      return '.json'
    case 'text/plain':
      return '.txt'
    default:
      return ''
  }
}

function buildArtifactDownloadFilename(
  title: string,
  artifactId: string | null,
  id: string,
  mediaType: string,
): string {
  const rawBase = (title || artifactId || id || 'artifact').trim()
  const sanitized = rawBase
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
  const base = sanitized || id || 'artifact'
  const ext = extensionForMediaType(mediaType)
  if (ext && !base.toLowerCase().endsWith(ext)) {
    return `${base}${ext}`
  }
  return base
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        const err = new Error('Request body too large') as HttpError
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object') as HttpError
          err.statusCode = 400
          reject(err)
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        const err = new Error('Invalid JSON body') as HttpError
        err.statusCode = 400
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function parseOptionalWorktreeSetupCommand(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  return normalizeWorktreeSetupCommand(value)
}

function parseOptionalGitHubQueueLimit(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  if (typeof value === 'boolean') {
    const err = new Error('github_queue_limit must be an integer between 10 and 200') as HttpError
    err.statusCode = 400
    throw err
  }
  const num = Number(value)
  if (!Number.isInteger(num) || num < 10 || num > 200) {
    const err = new Error('github_queue_limit must be an integer between 10 and 200') as HttpError
    err.statusCode = 400
    throw err
  }
  return num
}

function parseOptionalInt(value: unknown, label: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const num = Number(value)
  if (!Number.isInteger(num) || num <= 0) {
    const err = new Error(`${label} must be a positive integer`) as HttpError
    err.statusCode = 400
    throw err
  }
  return num
}

function parseOptionalNonNegFloat(value: unknown, label: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) {
    const err = new Error(`${label} must be a non-negative number`) as HttpError
    err.statusCode = 400
    throw err
  }
  return num
}

function parseMaxLoops(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '' || typeof value === 'boolean') {
    const err = new Error('max_loops must be a non-negative integer') as HttpError
    err.statusCode = 400
    throw err
  }
  const num = Number(value)
  if (!Number.isInteger(num) || num < 0) {
    const err = new Error('max_loops must be a non-negative integer') as HttpError
    err.statusCode = 400
    throw err
  }
  return num
}

function parseSubscriptions(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string')
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const err = new Error('subscriptions must be an array of strings') as HttpError
  err.statusCode = 400
  throw err
}

function parseOptionalNotificationKinds(value: unknown): NotificationKind[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    const err = new Error('kinds must be an array of notification kinds') as HttpError
    err.statusCode = 400
    throw err
  }
  const seen = new Set<NotificationKind>()
  const result: NotificationKind[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !VALID_NOTIFICATION_KINDS.has(item as NotificationKind)) {
      const err = new Error(`Invalid notification kind: ${String(item)}`) as HttpError
      err.statusCode = 400
      throw err
    }
    const kind = item as NotificationKind
    if (!seen.has(kind)) {
      seen.add(kind)
      result.push(kind)
    }
  }
  return result.length > 0 ? result : undefined
}

function matchPath(pathname: string, pattern: string): Record<string, string> | null {
  const actualParts = pathname.split('/').filter(Boolean)
  const patternParts = pattern.split('/').filter(Boolean)
  if (actualParts.length !== patternParts.length) return null

  const params: Record<string, string> = {}
  for (let i = 0; i < patternParts.length; i += 1) {
    const pat = patternParts[i]
    const act = actualParts[i]
    if (pat.startsWith(':')) {
      params[pat.slice(1)] = decodeURIComponent(act)
    } else if (pat !== act) {
      return null
    }
  }
  return params
}

function formatWorkflowProposalBrief(
  wf: TaskWorkflow,
  initialPrompt: string | null,
  description: string,
): string {
  const lines: string[] = []
  if (description.trim()) {
    lines.push(description.trim(), '')
  }
  if (initialPrompt) {
    lines.push(`**Prompt:** ${initialPrompt}`, '')
  }
  lines.push('**Steps:**')
  wf.steps.forEach((step, idx) => {
    const tags: string[] = []
    if (step.ephemeral) tags.push('0-context')
    else if (step.fresh_session) tags.push('fresh session')
    const tagSuffix = tags.length > 0 ? ` \`[${tags.join(', ')}]\`` : ''
    lines.push(`${idx + 1}. **@${step.agent}**${tagSuffix} — gate: \`${step.gate}\``)
    if (step.role_prompt && step.role_prompt.trim()) {
      const rp = step.role_prompt.trim().replace(/\s+/g, ' ')
      const preview = rp.length > 160 ? `${rp.slice(0, 159)}…` : rp
      lines.push(`   - Role prompt: ${preview}`)
    }
    if (step.instruction && step.instruction.trim()) {
      lines.push(`   - Instruction: ${step.instruction.trim()}`)
    }
  })
  return lines.join('\n')
}

export function createApp(options: CreateAppOptions = {}) {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? Number(process.env.OWLERY_PORT || process.env.PORT || 8787)
  const maxHops =
    options.maxHops ??
    (Number.isFinite(Number(process.env.OWLERY_MAX_HOPS)) && Number(process.env.OWLERY_MAX_HOPS) > 0
      ? Number(process.env.OWLERY_MAX_HOPS)
      : 5)

  const db = createDb(options.dbPath)
  const profileStore = createProfileStore({
    profilePath: options.profilePath,
    fetchFn: options.fetchFn,
  })
  const runner = createBobRunner({
    spawnFn: options.spawnFn,
    bobBin: options.bobBin,
  })

  const sseClients = new Set<ServerResponse>()
  const broadcastSse = (event: SseEvent): void => {
    const payload = `data: ${JSON.stringify(event)}\n\n`
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client)
        continue
      }
      try {
        client.write(payload)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  const truncateNotificationText = (text: string, maxLen = 200): string => {
    const cleaned = text.trim().replace(/\s+/g, ' ')
    if (!cleaned) return ''
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
  }

  const recordNotificationForEvent = (event: SseEvent): void => {
    try {
      if (event.type === 'approval.created' && event.payload && typeof event.payload === 'object') {
        const approval = event.payload as Approval
        if (!approval.id || !approval.project_id || !approval.title) return
        if (
          approval.agent_name === 'github' &&
          (approval.title.startsWith('CI failed on ') ||
            approval.title.startsWith('Changes requested on '))
        ) {
          return
        }
        const taskTitle = approval.task_id ? db.getTask(approval.task_id)?.title ?? null : null
        const notif = db.createNotification({
          project_id: approval.project_id,
          task_id: approval.task_id ?? null,
          kind: 'approval_requested',
          title: approval.title,
          body: truncateNotificationText(approval.brief || 'Approval requested', 200),
          dedupe_key: `approval:${approval.id}`,
          metadata_json: JSON.stringify({
            approval_id: approval.id,
            agent_name: approval.agent_name,
            kind: approval.kind,
            task_title: taskTitle,
          }),
        })
        if (notif) {
          broadcastSse({
            type: 'notification.created',
            projectId: notif.project_id,
            payload: notif,
          })
        }
        return
      }

      if (event.type === 'run.updated' && event.payload && typeof event.payload === 'object') {
        const run = event.payload as Run
        if (!run.id || !run.project_id) return
        if (run.status !== 'completed' && run.status !== 'failed') return
        const actorLabel = run.agent_id
          ? `@${db.getAgent(run.agent_id)?.name ?? run.actor_name ?? 'agent'}`
          : run.actor_name || 'agent'
        const taskTitle = run.task_id ? db.getTask(run.task_id)?.title ?? null : null
        const body =
          run.status === 'failed'
            ? truncateNotificationText(run.error || 'Run failed', 200)
            : taskTitle
              ? `Completed work on ${taskTitle}`
              : 'Run completed'
        const notif = db.createNotification({
          project_id: run.project_id,
          task_id: run.task_id ?? null,
          kind: run.status === 'failed' ? 'run_failed' : 'run_completed',
          title: run.status === 'failed' ? `${actorLabel} run failed` : `${actorLabel} finished run`,
          body,
          dedupe_key: `run:${run.id}:${run.status}`,
          metadata_json: JSON.stringify({
            run_id: run.id,
            actor_name: actorLabel,
            status: run.status,
            task_title: taskTitle,
          }),
        })
        if (notif) {
          broadcastSse({
            type: 'notification.created',
            projectId: notif.project_id,
            payload: notif,
          })
        }
      }
    } catch {
      // Never break event broadcasting if notification persistence fails.
    }
  }

  const emit = (event: SseEvent): void => {
    broadcastSse(event)
    recordNotificationForEvent(event)
  }

  let server: http.Server

  const resolveApiUrl = (): string => {
    if (options.apiUrl) return options.apiUrl
    const addr = server?.address() as AddressInfo | null
    if (addr && typeof addr === 'object') {
      const boundHost = addr.address === '::' ? '127.0.0.1' : addr.address
      return `http://${boundHost}:${addr.port}`
    }
    return `http://${host}:${port}`
  }

  const enrichTask = (task: Task) => ({
    ...task,
    sessions: db.listTaskSessions(task.id),
    workflow: db.getTaskWorkflow(task.id),
  })

  const parseTaskIdQuery = (raw: string | null): string | null | undefined => {
    if (raw === null || raw === '') return undefined
    if (raw === 'none') return null
    return raw
  }

  const bus = createEventBus({
    db,
    runner,
    apiUrl: resolveApiUrl,
    maxHops,
    emit,
    worktreeRoot: options.worktreeRoot,
  })

  const prWatcher = createPrWatcher({
    db,
    emit,
    pollIntervalMs: options.prPollIntervalMs,
    ghBin: options.ghBin,
    fetchPrStatusFn: options.fetchPrStatusFn,
    isTaskWorkerActiveFn: (tid) => bus.hasActiveWorkersForTask(tid),
  })

  const githubQueueWatcher = createGitHubQueueWatcher({
    db,
    emit,
    ghBin: options.ghBin,
    execFn: options.ghExecFn,
    isGhAvailableFn: options.ghExecFn ? async () => true : undefined,
  })

  const shouldStartPrWatcher =
    options.enablePrWatcher === true
      ? Boolean(options.fetchPrStatusFn) || checkGhAvailable(options.ghBin)
      : options.enablePrWatcher !== false &&
        !process.env.NODE_TEST_CONTEXT &&
        checkGhAvailable(options.ghBin)

  bus.setPrStatusProvider((taskId, opts) => {
    if (shouldStartPrWatcher && opts?.fresh) {
      return prWatcher.getFreshStatus(taskId, opts.maxAgeMs)
    }
    return Promise.resolve(prWatcher.getCachedStatus(taskId))
  })

  if (shouldStartPrWatcher) {
    prWatcher.start()
    githubQueueWatcher.start()
  }

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client)
        continue
      }
      try {
        client.write(': keepalive\n\n')
      } catch {
        sseClients.delete(client)
      }
    }
  }, SSE_HEARTBEAT_MS)
  heartbeat.unref()

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hostHeader = readSingleHeader(req.headers.host)
    if (hostHeader !== undefined && !ALLOWED_HOST_RE.test(hostHeader)) {
      sendError(res, 403, 'Forbidden host')
      return
    }
    const originHeader = readSingleHeader(req.headers.origin)
    if (originHeader !== undefined && !ALLOWED_ORIGIN_RE.test(originHeader)) {
      sendError(res, 403, 'Forbidden origin')
      return
    }
    const secFetchSite = readSingleHeader(req.headers['sec-fetch-site'])
    if (secFetchSite?.trim().toLowerCase() === 'cross-site') {
      sendError(res, 403, 'Forbidden cross-site request')
      return
    }

    setCorsHeaders(req, res)
    const method = req.method || 'GET'
    if (method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
      return
    }

    const parsedUrl = new URL(req.url || '/', `http://${host}:${port}`)
    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/'

    // GET /api/health
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        bobAvailable: await checkBobAvailableAsync(options.bobBin),
        platform: process.platform,
        native_folder_picker: process.platform === 'darwin',
      })
      return
    }

    // GET /api/events (SSE)
    if (method === 'GET' && pathname === '/api/events') {
      req.setTimeout(0)
      res.setTimeout(0)
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      res.setHeader('Cache-Control', 'no-cache, no-transform')
      res.setHeader('Connection', 'keep-alive')
      res.setHeader('X-Accel-Buffering', 'no')
      const cleanup = () => {
        sseClients.delete(res)
      }
      req.on('close', cleanup)
      req.on('error', cleanup)
      res.on('close', cleanup)
      res.on('error', cleanup)
      res.flushHeaders()
      if (!res.writableEnded && !res.destroyed) {
        sseClients.add(res)
        try {
          res.write('data: {"type":"connected","projectId":null}\n\n')
        } catch {
          cleanup()
        }
      }
      return
    }

    // Local filesystem helpers
    if (method === 'POST' && pathname === '/api/fs/pick-folder') {
      if (!options.pickFolderFn && process.platform !== 'darwin') {
        sendError(res, 501, 'Native folder picker is only supported on macOS')
        return
      }
      const picked = options.pickFolderFn
        ? await options.pickFolderFn()
        : await defaultPickFolder()
      if (picked === null || !picked.trim()) {
        sendJson(res, 200, { path: null, cancelled: true })
        return
      }
      sendJson(res, 200, { path: normalizePickedPath(picked), cancelled: false })
      return
    }

    if (method === 'GET' && pathname === '/api/fs/browse') {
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
      return
    }

    // Projects
    if (method === 'GET' && pathname === '/api/projects') {
      sendJson(res, 200, db.listProjects())
      return
    }

    if (method === 'POST' && pathname === '/api/projects') {
      const body = await readJsonBody(req)
      if (typeof body.name !== 'string' || typeof body.path !== 'string') {
        sendError(res, 400, 'name and path are required strings')
        return
      }
      const project = db.createProject({
        name: body.name,
        path: body.path,
        description: typeof body.description === 'string' ? body.description : '',
        github_issues_repo:
          body.github_issues_repo === null || typeof body.github_issues_repo === 'string'
            ? body.github_issues_repo
            : undefined,
        github_queue_limit: parseOptionalGitHubQueueLimit(body.github_queue_limit),
        worktree_setup_command: parseOptionalWorktreeSetupCommand(body.worktree_setup_command),
      })
      emit({ type: 'project.created', projectId: project.id, payload: project })
      sendJson(res, 201, project)
      return
    }

    let params = matchPath(pathname, '/api/projects/:id')
    if (params && method === 'PATCH') {
      const existing = db.getProject(params.id)
      if (!existing) {
        sendError(res, 404, 'Project not found')
        return
      }
      const body = await readJsonBody(req)
      const updated = db.updateProject(params.id, {
        name: typeof body.name === 'string' ? body.name : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        github_issues_repo:
          body.github_issues_repo === null || typeof body.github_issues_repo === 'string'
            ? body.github_issues_repo
            : undefined,
        github_queue_limit: parseOptionalGitHubQueueLimit(body.github_queue_limit),
        worktree_setup_command: parseOptionalWorktreeSetupCommand(body.worktree_setup_command),
      })
      if (!updated) {
        sendError(res, 404, 'Project not found')
        return
      }
      if (
        updated.github_queue_limit !== existing.github_queue_limit ||
        updated.github_issues_repo !== existing.github_issues_repo
      ) {
        githubQueueWatcher.invalidateProject(updated.id, { refresh: true })
      }
      emit({ type: 'project.updated', projectId: updated.id, payload: updated })
      sendJson(res, 200, updated)
      return
    }
    if (params && method === 'DELETE') {
      const existing = db.getProject(params.id)
      if (!existing) {
        sendError(res, 404, 'Project not found')
        return
      }
      await bus.cancelProjectRuns(existing.id)
      for (const task of db.listTasks(existing.id)) {
        if (task.worktree_path) {
          await removeTaskWorktreeAsync(existing.path, task.worktree_path)
        }
      }
      db.deleteProject(existing.id)
      emit({ type: 'project.deleted', projectId: existing.id })
      sendJson(res, 200, { ok: true, id: existing.id })
      return
    }

    params = matchPath(pathname, '/api/projects/:id/reset')
    if (params && method === 'POST') {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      const body = await readJsonBody(req)
      const includeAgentsAndWorkflows = Boolean(body.includeAgentsAndWorkflows)
      await bus.cancelProjectRuns(project.id)
      for (const task of db.listTasks(project.id)) {
        if (task.worktree_path) {
          await removeTaskWorktreeAsync(project.path, task.worktree_path)
        }
      }
      const result = db.resetProjectData(project.id, { includeAgentsAndWorkflows })
      if (!result) {
        sendError(res, 404, 'Project not found')
        return
      }
      emit({
        type: 'project.reset',
        projectId: project.id,
        payload: {
          id: project.id,
          includeAgentsAndWorkflows,
          deleted: result.deleted,
        },
      })
      sendJson(res, 200, { ok: true, project: result.project, deleted: result.deleted })
      return
    }

    // Tasks
    params = matchPath(pathname, '/api/projects/:id/tasks')
    if (params) {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      if (method === 'GET') {
        const rawStatus = parsedUrl.searchParams.get('status')
        let status: TaskStatus | undefined
        if (rawStatus !== null && rawStatus !== '') {
          if (rawStatus !== 'open' && rawStatus !== 'done') {
            sendError(res, 400, 'status must be open or done')
            return
          }
          status = rawStatus
        }
        const tasks = db.listTasks(project.id, status)
        const allSessions = db.listProjectTaskSessions(project.id)
        const sessionsByTask = new Map<string, TaskSession[]>()
        for (const s of allSessions) {
          const list = sessionsByTask.get(s.task_id)
          if (list) {
            list.push(s)
          } else {
            sessionsByTask.set(s.task_id, [s])
          }
        }
        const allWorkflows = db.listProjectTaskWorkflows(project.id)
        const workflowByTask = new Map<string, TaskWorkflow>()
        for (const wf of allWorkflows) {
          if (!workflowByTask.has(wf.task_id)) {
            workflowByTask.set(wf.task_id, wf)
          }
        }
        sendJson(
          res,
          200,
          tasks.map((task) => ({
            ...task,
            sessions: sessionsByTask.get(task.id) ?? [],
            workflow: workflowByTask.get(task.id) ?? null,
          })),
        )
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.title !== 'string' || !body.title.trim()) {
          sendError(res, 400, 'title is required')
          return
        }
        const sourceUrl =
          typeof body.source_url === 'string' && body.source_url.trim()
            ? body.source_url.trim()
            : null
        let prUrl =
          typeof body.pr_url === 'string' && body.pr_url.trim() ? body.pr_url.trim() : null
        if (
          !prUrl &&
          sourceUrl &&
          (!process.env.NODE_TEST_CONTEXT || body.autoLinkPr === true)
        ) {
          const issueMatch = sourceUrl.match(/\/issues\/(\d+)/)
          if (issueMatch) {
            const issueNum = Number(issueMatch[1])
            if (Number.isInteger(issueNum) && issueNum > 0) {
              try {
                const linkedPr = await findLinkedPrForIssue(project.path, issueNum, {
                  ghBin: options.ghBin,
                  execFn: options.ghExecFn,
                })
                if (linkedPr?.url) {
                  prUrl = linkedPr.url
                }
              } catch {
                // Best-effort linked PR discovery; ignore errors.
              }
            }
          }
        }
        let task = db.createTask({
          project_id: project.id,
          title: body.title,
          description: typeof body.description === 'string' ? body.description : '',
          scope: typeof body.scope === 'string' ? body.scope : '',
          pr_url: prUrl,
          source_url: sourceUrl,
          max_cost_usd: parseOptionalNonNegFloat(body.max_cost_usd, 'max_cost_usd'),
        })
        const requestedBranch =
          typeof body.branch_name === 'string' && body.branch_name.trim()
            ? body.branch_name.trim()
            : null
        let worktreeSetupError: string | null | undefined = null
        if (body.createWorktree !== false) {
          const { worktreePath, branchName, setupError } = await createTaskWorktreeAsync(
            project.path,
            task.id,
            task.title,
            options.worktreeRoot,
            requestedBranch,
            { setupCommand: project.worktree_setup_command },
          )
          worktreeSetupError = setupError
          if (worktreePath || branchName || prUrl) {
            task =
              db.updateTask(task.id, {
                worktree_path: worktreePath,
                branch_name: branchName ?? requestedBranch,
                ...(prUrl ? { pr_url: prUrl } : {}),
              }) ?? task
          }
        } else if (prUrl || requestedBranch) {
          task =
            db.updateTask(task.id, {
              ...(prUrl ? { pr_url: prUrl } : {}),
              ...(requestedBranch ? { branch_name: requestedBranch } : {}),
            }) ?? task
        }
        const enriched = enrichTask(task)
        emit({ type: 'task.created', projectId: project.id, payload: enriched })
        if (worktreeSetupError) {
          const sysMsg = db.createMessage({
            project_id: project.id,
            task_id: task.id,
            author_type: 'system',
            author_name: 'System',
            body: `Worktree setup command failed: ${worktreeSetupError}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: project.id, payload: sysMsg })
        }
        sendJson(res, 201, enriched)
        return
      }
    }

    params = matchPath(pathname, '/api/tasks/:taskId')
    if (params) {
      if (method === 'PATCH') {
        const existing = db.getTask(params.taskId)
        if (!existing) {
          sendError(res, 404, 'Task not found')
          return
        }
        const body = await readJsonBody(req)
        let status: TaskStatus | undefined
        if (body.status !== undefined) {
          if (body.status !== 'open' && body.status !== 'done') {
            sendError(res, 400, 'status must be open or done')
            return
          }
          status = body.status
        }
        const transitioningToDone = status === 'done' && existing.status !== 'done'
        if (transitioningToDone) {
          await bus.cancelTaskRuns(existing.id)
          const project = db.getProject(existing.project_id)
          if (project && existing.worktree_path) {
            await removeTaskWorktreeAsync(project.path, existing.worktree_path)
          }
          db.deleteTaskSessionsForTask(existing.id)
        }
        const updated = db.updateTask(existing.id, {
          title: typeof body.title === 'string' ? body.title : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          scope: typeof body.scope === 'string' ? body.scope : undefined,
          status,
          ...(transitioningToDone
            ? {
                worktree_path: null,
                closed_at: new Date().toISOString(),
              }
            : {}),
          pr_url:
            body.pr_url === null
              ? null
              : typeof body.pr_url === 'string'
                ? body.pr_url.trim() || null
                : undefined,
          source_url:
            body.source_url === null
              ? null
              : typeof body.source_url === 'string'
                ? body.source_url.trim() || null
                : undefined,
          max_cost_usd: parseOptionalNonNegFloat(body.max_cost_usd, 'max_cost_usd'),
        })
        if (!updated) {
          sendError(res, 404, 'Task not found')
          return
        }
        const enriched = enrichTask(updated)
        emit({ type: 'task.updated', projectId: updated.project_id, payload: enriched })
        if (transitioningToDone) {
          const markedRead = db.markTaskNotificationsRead(existing.id, ['pr_merged', 'pr_closed'])
          if (markedRead > 0) {
            emit({
              type: 'notification.bulk_updated',
              projectId: updated.project_id,
              payload: { action: 'read_task', taskId: existing.id },
            })
          }
        }
        sendJson(res, 200, enriched)
        return
      }
      if (method === 'DELETE') {
        const existing = db.getTask(params.taskId)
        if (!existing) {
          sendError(res, 404, 'Task not found')
          return
        }
        await bus.cancelTaskRuns(existing.id)
        const project = db.getProject(existing.project_id)
        if (project && existing.worktree_path) {
          await removeTaskWorktreeAsync(project.path, existing.worktree_path)
        }
        db.deleteRunsForTask(existing.id)
        db.deleteTask(existing.id)
        emit({ type: 'task.deleted', projectId: existing.project_id, payload: { id: existing.id } })
        sendJson(res, 200, { ok: true, id: existing.id })
        return
      }
    }

    params = matchPath(pathname, '/api/tasks/:taskId/git')
    if (params && method === 'GET') {
      const existing = db.getTask(params.taskId)
      if (!existing) {
        sendError(res, 404, 'Task not found')
        return
      }
      const project = db.getProject(existing.project_id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      const targetPath = existing.worktree_path || project.path
      sendJson(res, 200, await getWorktreeGitStatusAsync(targetPath))
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/complete')
    if (params && method === 'POST') {
      const existing = db.getTask(params.taskId)
      if (!existing) {
        sendError(res, 404, 'Task not found')
        return
      }
      const project = db.getProject(existing.project_id)
      const body = await readJsonBody(req)
      await bus.cancelTaskRuns(existing.id)
      if (project && existing.worktree_path) {
        await removeTaskWorktreeAsync(project.path, existing.worktree_path)
      }
      db.deleteTaskSessionsForTask(existing.id)
      const closed_at = new Date().toISOString()
      const updated = db.updateTask(existing.id, {
        status: 'done',
        closed_at,
        worktree_path: null,
      })!

      const summary = typeof body.summary === 'string' ? body.summary.trim() : ''
      if (body.saveToMemory === true && summary) {
        const memKey = `task:${slugifyTaskTitle(existing.title)}`
        const memory = db.upsertMemory(existing.project_id, null, memKey, summary)
        emit({ type: 'memory.created', projectId: existing.project_id, payload: memory })
      }

      const enriched = enrichTask(updated)
      emit({ type: 'task.updated', projectId: updated.project_id, payload: enriched })
      const markedRead = db.markTaskNotificationsRead(existing.id, ['pr_merged', 'pr_closed'])
      if (markedRead > 0) {
        emit({
          type: 'notification.bulk_updated',
          projectId: updated.project_id,
          payload: { action: 'read_task', taskId: existing.id },
        })
      }
      sendJson(res, 200, enriched)
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/sessions/:agentId')
    if (params && method === 'DELETE') {
      const existing = db.getTask(params.taskId)
      if (!existing) {
        sendError(res, 404, 'Task not found')
        return
      }
      const deleted = db.deleteTaskSession(params.taskId, params.agentId)
      if (!deleted) {
        sendError(res, 404, 'Task session not found')
        return
      }
      const enriched = enrichTask(existing)
      emit({ type: 'task.updated', projectId: existing.project_id, payload: enriched })
      sendJson(res, 200, { ok: true, task: enriched })
      return
    }

    // Task Artifacts
    params = matchPath(pathname, '/api/tasks/:taskId/artifacts')
    if (params) {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      if (method === 'GET') {
        sendJson(res, 200, db.listTaskArtifacts(task.id))
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, MAX_ARTIFACT_BODY_BYTES)
        if (typeof body.title !== 'string' || !body.title.trim()) {
          sendError(res, 400, 'title is required')
          return
        }
        if (typeof body.content !== 'string') {
          sendError(res, 400, 'content must be a string')
          return
        }
        const isBase64 = Boolean(body.is_base64)
        const rawBytes = Buffer.byteLength(body.content, 'utf8')
        const decodedBytes = isBase64
          ? Buffer.from(body.content, 'base64').byteLength
          : rawBytes
        if (
          decodedBytes > MAX_ARTIFACT_BYTES ||
          rawBytes > Math.ceil((MAX_ARTIFACT_BYTES * 4) / 3) + 64
        ) {
          sendError(res, 413, 'Artifact content exceeds 5 MB limit')
          return
        }
        const mediaType =
          typeof body.media_type === 'string' && body.media_type.trim()
            ? body.media_type.trim()
            : 'text/html'
        const description = typeof body.description === 'string' ? body.description : ''
        const artifactId =
          typeof body.artifact_id === 'string' && body.artifact_id.trim()
            ? body.artifact_id.trim()
            : null
        const agentName =
          typeof body.agent_name === 'string' && body.agent_name.trim()
            ? body.agent_name.trim()
            : null
        const runId =
          typeof body.run_id === 'string' && body.run_id.trim()
            ? body.run_id.trim()
            : null
        const summary = db.createTaskArtifact({
          project_id: task.project_id,
          task_id: task.id,
          artifact_id: artifactId,
          title: body.title.trim(),
          description,
          media_type: mediaType,
          content: body.content,
          is_base64: isBase64,
          size_bytes: decodedBytes,
          agent_name: agentName,
          run_id: runId,
        })
        emit({
          type: 'task_artifact_created',
          projectId: task.project_id,
          taskId: task.id,
          artifact: summary,
        })
        sendJson(res, 201, summary)
        return
      }
    }

    params = matchPath(pathname, '/api/tasks/:taskId/artifacts/:id/view')
    if (params && method === 'GET') {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      const artifact = db.getTaskArtifact(task.id, params.id)
      if (!artifact) {
        sendError(res, 404, 'Artifact not found')
        return
      }
      const buf = artifact.is_base64
        ? Buffer.from(artifact.content, 'base64')
        : Buffer.from(artifact.content, 'utf8')
      const baseType = artifact.media_type.split(';')[0].trim().toLowerCase()
      res.statusCode = 200
      res.setHeader('Content-Type', resolveArtifactContentType(artifact.media_type))
      res.setHeader('Content-Length', buf.byteLength)
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (baseType === 'text/html' || baseType === 'image/svg+xml') {
        res.setHeader('Content-Security-Policy', ARTIFACT_SANDBOX_CSP)
      }
      if (parsedUrl.searchParams.get('download') === '1') {
        const filename = buildArtifactDownloadFilename(
          artifact.title,
          artifact.artifact_id,
          artifact.id,
          artifact.media_type,
        )
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      }
      res.end(buf)
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/artifacts/:id')
    if (params) {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      if (method === 'GET') {
        const artifact = db.getTaskArtifact(task.id, params.id)
        if (!artifact) {
          sendError(res, 404, 'Artifact not found')
          return
        }
        sendJson(res, 200, artifact)
        return
      }
      if (method === 'DELETE') {
        const deleted = db.deleteTaskArtifact(task.id, params.id)
        if (!deleted) {
          sendError(res, 404, 'Artifact not found')
          return
        }
        emit({
          type: 'task_artifact_deleted',
          projectId: task.project_id,
          taskId: task.id,
          artifactId: params.id,
        })
        sendJson(res, 200, { deleted: true })
        return
      }
    }

    // Workflows (project templates)
    params = matchPath(pathname, '/api/projects/:id/workflows')
    if (params) {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      if (method === 'GET') {
        sendJson(res, 200, db.listWorkflows(project.id))
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.name !== 'string' || !body.name.trim()) {
          sendError(res, 400, 'name is required')
          return
        }
        const workflow = db.createWorkflow({
          project_id: project.id,
          name: body.name,
          description: typeof body.description === 'string' ? body.description : '',
          max_loops: parseMaxLoops(body.max_loops),
          max_cost_usd:
            body.max_cost_usd === undefined || body.max_cost_usd === null || body.max_cost_usd === ''
              ? null
              : Number(body.max_cost_usd),
          steps: body.steps as WorkflowStepDef[],
        })
        emit({ type: 'workflow.created', projectId: project.id, payload: workflow })
        sendJson(res, 201, workflow)
        return
      }
    }

    params = matchPath(pathname, '/api/workflows/:workflowId')
    if (params) {
      if (method === 'PATCH') {
        const body = await readJsonBody(req)
        const updated = db.updateWorkflow(params.workflowId, {
          name: typeof body.name === 'string' ? body.name : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          max_loops: parseMaxLoops(body.max_loops),
          max_cost_usd:
            body.max_cost_usd === undefined
              ? undefined
              : body.max_cost_usd === null || body.max_cost_usd === ''
                ? null
                : Number(body.max_cost_usd),
          steps: body.steps === undefined ? undefined : (body.steps as WorkflowStepDef[]),
        })
        if (!updated) {
          sendError(res, 404, 'Workflow not found')
          return
        }
        emit({ type: 'workflow.updated', projectId: updated.project_id, payload: updated })
        sendJson(res, 200, updated)
        return
      }
      if (method === 'DELETE') {
        const existing = db.getWorkflow(params.workflowId)
        if (!existing) {
          sendError(res, 404, 'Workflow not found')
          return
        }
        db.deleteWorkflow(existing.id)
        emit({
          type: 'workflow.deleted',
          projectId: existing.project_id,
          payload: { id: existing.id },
        })
        sendJson(res, 200, { ok: true, id: existing.id })
        return
      }
    }

    // GitHub Issues & PRs import
    params = matchPath(pathname, '/api/projects/:id/github/issues/:number/linked-pr')
    if (params && method === 'GET') {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      if (!/^\d+$/.test(params.number)) {
        sendError(res, 400, 'Issue number must be a positive integer')
        return
      }
      const issueNum = Number(params.number)
      if (!Number.isInteger(issueNum) || issueNum <= 0) {
        sendError(res, 400, 'Issue number must be a positive integer')
        return
      }
      const available = Boolean(options.ghExecFn) || (await checkGhAvailableAsync(options.ghBin))
      if (!available) {
        sendJson(res, 200, { available: false, pr: null })
        return
      }
      try {
        const pr = await findLinkedPrForIssue(project.path, issueNum, {
          ghBin: options.ghBin,
          execFn: options.ghExecFn,
        })
        sendJson(res, 200, { available: true, pr })
      } catch (err) {
        sendJson(res, 200, {
          available: true,
          pr: null,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return
    }

    params = matchPath(pathname, '/api/projects/:id/github/issues')
    if (params && method === 'GET') {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      const available = Boolean(options.ghExecFn) || (await checkGhAvailableAsync(options.ghBin))
      if (!available) {
        sendJson(res, 200, { available: false, items: [], repo: project.github_issues_repo })
        return
      }
      const rawAssignee = parsedUrl.searchParams.get('assignee')
      const assignee = rawAssignee && rawAssignee.trim() ? rawAssignee.trim() : '@me'
      const rawState = parsedUrl.searchParams.get('state')
      const state: 'open' | 'closed' | 'all' =
        rawState === 'closed' || rawState === 'all' ? rawState : 'open'
      try {
        const items = await listGitHubIssues(project.path, {
          assignee,
          state,
          limit: project.github_queue_limit ?? 50,
          repo: project.github_issues_repo,
          ghBin: options.ghBin,
          execFn: options.ghExecFn,
        })
        sendJson(res, 200, { available: true, items, repo: project.github_issues_repo })
      } catch (err) {
        sendJson(res, 200, {
          available: true,
          items: [],
          repo: project.github_issues_repo,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return
    }

    params = matchPath(pathname, '/api/projects/:id/github/prs')
    if (params && method === 'GET') {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      const available = Boolean(options.ghExecFn) || (await checkGhAvailableAsync(options.ghBin))
      if (!available) {
        sendJson(res, 200, { available: false, items: [] })
        return
      }
      const rawFilter = parsedUrl.searchParams.get('filter')
      const filter: 'review-requested' | 'mine' | 'all' =
        rawFilter === 'mine' || rawFilter === 'all' ? rawFilter : 'review-requested'
      const rawState = parsedUrl.searchParams.get('state')
      const state: 'open' | 'closed' | 'all' =
        rawState === 'closed' || rawState === 'all' ? rawState : 'open'
      try {
        const items = await listGitHubPrs(project.path, {
          filter,
          state,
          limit: project.github_queue_limit ?? 50,
          ghBin: options.ghBin,
          execFn: options.ghExecFn,
        })
        sendJson(res, 200, { available: true, items })
      } catch (err) {
        sendJson(res, 200, {
          available: true,
          items: [],
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return
    }

    // GitHub Auto-Sync Queue
    params = matchPath(pathname, '/api/projects/:id/github/queue')
    if (params && method === 'GET') {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      const force = parsedUrl.searchParams.get('refresh') === '1'
      const snapshot = await githubQueueWatcher.getQueue(project.id, { force })
      sendJson(res, 200, snapshot)
      return
    }

    params = matchPath(pathname, '/api/projects/:id/github/queue/refresh')
    if (params && method === 'POST') {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      const snapshot = await githubQueueWatcher.getQueue(project.id, { force: true })
      sendJson(res, 200, snapshot)
      return
    }

    // Project PR Statuses (hydrate open tasks' cached PR statuses)
    params = matchPath(pathname, '/api/projects/:id/pr-statuses')
    if (params && method === 'GET') {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      const openTasks = db.listTasks(project.id, 'open')
      const statuses: Record<string, PrStatusSnapshot> = {}
      for (const task of openTasks) {
        const cached = prWatcher.getCachedStatus(task.id)
        if (cached) {
          statuses[task.id] = cached
        }
      }
      sendJson(res, 200, statuses)
      return
    }

    // Task PR Status
    params = matchPath(pathname, '/api/tasks/:taskId/pr-status')
    if (params && method === 'GET') {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      sendJson(res, 200, prWatcher.getCachedStatus(task.id))
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/pr-status/refresh')
    if (params && method === 'POST') {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      const snapshot = await prWatcher.refreshTask(task.id)
      sendJson(res, 200, snapshot)
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/pr-comments-seen')
    if (params && method === 'POST') {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      const body = await readJsonBody(req)
      const requestedSeenAt =
        typeof body.pr_comments_seen_at === 'string' && body.pr_comments_seen_at.trim()
          ? body.pr_comments_seen_at.trim()
          : typeof body.seenAt === 'string' && body.seenAt.trim()
            ? body.seenAt.trim()
            : undefined
      const updated = db.markTaskPrCommentsSeen(task.id, requestedSeenAt)
      if (!updated) {
        sendError(res, 404, 'Task not found')
        return
      }
      if (updated.pr_comments_seen_at) {
        prWatcher.markCommentsSeen(task.id, updated.pr_comments_seen_at)
      }
      const enriched = enrichTask(updated)
      emit({ type: 'task.updated', projectId: updated.project_id, payload: enriched })
      sendJson(res, 200, { ok: true, pr_comments_seen_at: updated.pr_comments_seen_at })
      return
    }

    // Task Workflows (list all runs for a task, newest first)
    params = matchPath(pathname, '/api/tasks/:taskId/workflows')
    if (params && method === 'GET') {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      sendJson(res, 200, db.listTaskWorkflows(task.id))
      return
    }

    // Task Workflows
    params = matchPath(pathname, '/api/tasks/:taskId/workflow')
    if (params) {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      if (method === 'GET') {
        sendJson(res, 200, db.getTaskWorkflow(task.id))
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        if (task.status === 'done') {
          sendError(res, 409, `Task "${task.title}" is already completed`)
          return
        }
        const existingWf = db.getTaskWorkflow(task.id)
        const hasActiveWf = Boolean(existingWf && ACTIVE_WORKFLOW_STATUSES.has(existingWf.status))
        const shouldQueue = body.queue === true && hasActiveWf
        if (hasActiveWf && !shouldQueue) {
          sendError(res, 409, 'Task already has an active workflow attached')
          return
        }

        let workflowId: string | null = null
        let name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : ''
        let description = typeof body.description === 'string' ? body.description : ''
        let maxLoops: number | undefined = parseMaxLoops(body.max_loops)
        let maxCostUsd: number | null =
          body.max_cost_usd === undefined || body.max_cost_usd === null || body.max_cost_usd === ''
            ? null
            : Number(body.max_cost_usd)
        let stepDefs: WorkflowStepDef[]

        if (typeof body.workflow_id === 'string' && body.workflow_id.trim()) {
          const template = db.getWorkflow(body.workflow_id.trim())
          if (!template || template.project_id !== task.project_id) {
            sendError(res, 404, 'Workflow template not found in this project')
            return
          }
          workflowId = template.id
          name = name || template.name
          description = description || template.description
          maxLoops = maxLoops !== undefined ? maxLoops : template.max_loops
          maxCostUsd = body.max_cost_usd !== undefined ? maxCostUsd : template.max_cost_usd
          stepDefs = template.steps
        } else {
          stepDefs = body.steps as WorkflowStepDef[]
          name = name || 'Custom Workflow'
        }

        if (body.save_as_template === true && !workflowId) {
          const template = db.createWorkflow({
            project_id: task.project_id,
            name,
            description,
            max_loops: maxLoops,
            max_cost_usd: maxCostUsd,
            steps: stepDefs,
          })
          emit({ type: 'workflow.created', projectId: task.project_id, payload: template })
          workflowId = template.id
          stepDefs = template.steps
        }

        const taskWorkflow = db.createTaskWorkflow({
          project_id: task.project_id,
          task_id: task.id,
          workflow_id: workflowId,
          name,
          ...(shouldQueue ? { status: 'queued' as const } : {}),
          max_loops: maxLoops,
          max_cost_usd: maxCostUsd,
          steps: stepDefs,
        })

        if (shouldQueue) {
          emit({
            type: 'task_workflow.updated',
            projectId: task.project_id,
            payload: { task_id: task.id, workflow: existingWf },
          })
          sendJson(res, 201, taskWorkflow)
          return
        }

        emit({ type: 'task_workflow.updated', projectId: task.project_id, payload: taskWorkflow })

        if (body.auto_start === true) {
          const initialPrompt =
            typeof body.initial_prompt === 'string' ? body.initial_prompt : undefined
          const started = bus.startTaskWorkflow(task.id, initialPrompt)
          sendJson(res, 201, started)
          return
        }

        sendJson(res, 201, taskWorkflow)
        return
      }
      if (method === 'DELETE') {
        bus.cancelTaskWorkflow(task.id, { silent: true })
        await bus.cancelTaskRuns(task.id)
        db.deleteTaskWorkflow(task.id)
        bus.autoResolveWorkflowProposalApprovals(task.id, 'rejected', 'Workflow removed')
        emit({
          type: 'task_workflow.updated',
          projectId: task.project_id,
          payload: { task_id: task.id, workflow: db.getTaskWorkflow(task.id) },
        })
        sendJson(res, 200, { ok: true })
        return
      }
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflow/propose')
    if (params && method === 'POST') {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      if (task.status === 'done') {
        sendError(res, 409, `Task "${task.title}" is already completed`)
        return
      }
      const existingWf = db.getTaskWorkflow(task.id)
      if (existingWf && ACTIVE_WORKFLOW_STATUSES.has(existingWf.status)) {
        sendError(res, 409, `Task already has an active workflow (${existingWf.status})`)
        return
      }

      const body = await readJsonBody(req)
      const templateRef =
        typeof body.workflow_id === 'string' && body.workflow_id.trim()
          ? body.workflow_id.trim()
          : typeof body.template === 'string' && body.template.trim()
            ? body.template.trim()
            : null

      let workflowId: string | null = null
      let name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : ''
      let description = typeof body.description === 'string' ? body.description : ''
      let maxLoops: number | undefined = parseMaxLoops(body.max_loops)
      let maxCostUsd: number | null =
        body.max_cost_usd === undefined || body.max_cost_usd === null || body.max_cost_usd === ''
          ? null
          : Number(body.max_cost_usd)
      let stepDefs: WorkflowStepDef[]

      if (templateRef) {
        let template = db.getWorkflow(templateRef)
        if (!template || template.project_id !== task.project_id) {
          const lowerRef = templateRef.toLowerCase()
          template =
            db
              .listWorkflows(task.project_id)
              .find((w) => w.name.toLowerCase() === lowerRef) ?? null
        }
        if (!template || template.project_id !== task.project_id) {
          sendError(res, 404, `Workflow template "${templateRef}" not found in this project`)
          return
        }
        workflowId = template.id
        name = name || template.name
        description = description || template.description
        maxLoops = maxLoops !== undefined ? maxLoops : template.max_loops
        maxCostUsd = body.max_cost_usd !== undefined ? maxCostUsd : template.max_cost_usd
        stepDefs = template.steps
      } else {
        if (!Array.isArray(body.steps) || body.steps.length === 0) {
          sendError(res, 400, 'steps must be a non-empty array when no template is specified')
          return
        }
        stepDefs = body.steps as WorkflowStepDef[]
        name = name || 'Proposed Workflow'
      }

      if (body.save_as_template === true && !workflowId) {
        const template = db.createWorkflow({
          project_id: task.project_id,
          name,
          description,
          max_loops: maxLoops,
          max_cost_usd: maxCostUsd,
          steps: stepDefs,
        })
        emit({ type: 'workflow.created', projectId: task.project_id, payload: template })
        workflowId = template.id
        stepDefs = template.steps
      }

      const initialPromptRaw =
        typeof body.prompt === 'string' && body.prompt.trim()
          ? body.prompt.trim()
          : typeof body.initial_prompt === 'string' && body.initial_prompt.trim()
            ? body.initial_prompt.trim()
            : null

      const taskWorkflow = db.createTaskWorkflow({
        project_id: task.project_id,
        task_id: task.id,
        workflow_id: workflowId,
        name,
        status: 'idle',
        max_loops: maxLoops,
        max_cost_usd: maxCostUsd,
        steps: stepDefs,
      })

      const proposerAgentId =
        typeof body.agent_id === 'string' && body.agent_id.trim() ? body.agent_id.trim() : null
      const proposerAgentName =
        typeof body.agent_name === 'string' && body.agent_name.trim()
          ? body.agent_name.trim()
          : proposerAgentId
            ? db.getAgent(proposerAgentId)?.name ?? 'engineer'
            : 'engineer'

      const approval = db.createApproval({
        project_id: task.project_id,
        task_id: task.id,
        agent_id: proposerAgentId,
        agent_name: proposerAgentName,
        kind: 'workflow_proposal',
        title: `Approve workflow: ${taskWorkflow.name}`,
        brief: formatWorkflowProposalBrief(taskWorkflow, initialPromptRaw, description),
        next_prompt: initialPromptRaw,
        payload_json: JSON.stringify({ workflow_id: taskWorkflow.id }),
      })

      emit({ type: 'task_workflow.updated', projectId: task.project_id, payload: taskWorkflow })
      emit({ type: 'approval.created', projectId: task.project_id, payload: approval })

      const notice = db.createMessage({
        project_id: task.project_id,
        task_id: task.id,
        author_type: 'system',
        author_name: 'owlery',
        body: `Needs your approval: **${approval.title}** (from ${approval.agent_name}). Review in the Needs You inbox.`,
        channel: 'user',
        event_type: null,
        mentions: [],
        hop_count: 0,
      })
      emit({ type: 'message.created', projectId: task.project_id, payload: notice })

      sendJson(res, 201, { workflow: taskWorkflow, approval })
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflow/cancel')
    if (params && method === 'POST') {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      const cancelled = bus.cancelTaskWorkflow(task.id)
      if (!cancelled) {
        sendError(res, 404, 'No workflow found for this task')
        return
      }
      sendJson(res, 200, cancelled)
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflow/start')
    if (params && method === 'POST') {
      const body = await readJsonBody(req)
      const prompt = typeof body.prompt === 'string' ? body.prompt : undefined
      sendJson(res, 200, bus.startTaskWorkflow(params.taskId, prompt))
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflow/pause')
    if (params && method === 'POST') {
      const body = await readJsonBody(req)
      const reason = typeof body.reason === 'string' ? body.reason : undefined
      sendJson(res, 200, bus.pauseTaskWorkflow(params.taskId, reason))
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflow/resume')
    if (params && method === 'POST') {
      sendJson(res, 200, bus.resumeTaskWorkflow(params.taskId))
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflow/advance')
    if (params && method === 'POST') {
      const body = await readJsonBody(req)
      const note = typeof body.note === 'string' ? body.note : undefined
      sendJson(res, 200, bus.advanceTaskWorkflow(params.taskId, note))
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflow/skip')
    if (params && method === 'POST') {
      sendJson(res, 200, bus.skipTaskWorkflowStep(params.taskId))
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflow/send-back')
    if (params && method === 'POST') {
      const body = await readJsonBody(req)
      if (body.target === undefined || body.target === null || body.target === '') {
        sendError(res, 400, 'target is required')
        return
      }
      if (typeof body.feedback !== 'string' || !body.feedback.trim()) {
        sendError(res, 400, 'feedback is required')
        return
      }
      const target =
        typeof body.target === 'number' || typeof body.target === 'string'
          ? body.target
          : String(body.target)
      sendJson(res, 200, bus.sendBackTaskWorkflow(params.taskId, target, body.feedback))
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflow/complete')
    if (params && method === 'POST') {
      const body = await readJsonBody(req)
      const summary = typeof body.summary === 'string' ? body.summary : undefined
      sendJson(res, 200, bus.completeTaskWorkflow(params.taskId, summary))
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflows/:workflowId')
    if (params && method === 'DELETE') {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      const wf = db.getTaskWorkflowById(params.workflowId)
      if (!wf || wf.task_id !== task.id) {
        sendError(res, 404, 'Workflow not found for this task')
        return
      }
      if (wf.status !== 'queued') {
        sendError(res, 409, 'Only queued workflows can be removed from the queue')
        return
      }
      db.deleteTaskWorkflowById(wf.id)
      emit({
        type: 'task_workflow.updated',
        projectId: task.project_id,
        payload: { task_id: task.id, workflow: db.getTaskWorkflow(task.id) },
      })
      sendJson(res, 200, { ok: true })
      return
    }

    params = matchPath(pathname, '/api/tasks/:taskId/workflows/:workflowId/start')
    if (params && method === 'POST') {
      const task = db.getTask(params.taskId)
      if (!task) {
        sendError(res, 404, 'Task not found')
        return
      }
      sendJson(res, 200, bus.startQueuedTaskWorkflow(task.id, params.workflowId))
      return
    }

    // Agents
    params = matchPath(pathname, '/api/projects/:id/agents')
    if (params) {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      if (method === 'GET') {
        sendJson(res, 200, db.listAgents(project.id))
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.name !== 'string' || typeof body.role_prompt !== 'string') {
          sendError(res, 400, 'name and role_prompt are required strings')
          return
        }
        const agent = db.createAgent({
          project_id: project.id,
          name: body.name,
          role_prompt: body.role_prompt,
          subscriptions: parseSubscriptions(body.subscriptions),
          max_turns: parseOptionalInt(body.max_turns, 'max_turns'),
          max_cost_usd: parseOptionalNonNegFloat(body.max_cost_usd, 'max_cost_usd'),
          allow_mcp: typeof body.allow_mcp === 'boolean' ? body.allow_mcp : undefined,
        })
        emit({ type: 'agent.created', projectId: project.id, payload: agent })
        sendJson(res, 201, agent)
        return
      }
    }

    params = matchPath(pathname, '/api/agents/:agentId')
    if (params) {
      if (method === 'PATCH') {
        const existing = db.getAgent(params.agentId)
        if (!existing) {
          sendError(res, 404, 'Agent not found')
          return
        }
        const body = await readJsonBody(req)
        let status: AgentStatus | undefined
        if (body.status !== undefined) {
          if (body.status === 'running') {
            sendError(res, 400, 'Agent status cannot be set to running manually')
            return
          }
          if (body.status !== 'idle' && body.status !== 'paused') {
            sendError(res, 400, 'status must be idle or paused')
            return
          }
          status = body.status
        }
        let bobSessionId: string | null | undefined
        if (body.bob_session_id !== undefined) {
          if (body.bob_session_id === null || body.bob_session_id === '') {
            bobSessionId = null
          } else if (typeof body.bob_session_id === 'string') {
            bobSessionId = body.bob_session_id.trim() || null
          } else {
            sendError(res, 400, 'bob_session_id must be a string or null')
            return
          }
        }
        if (status === 'paused') {
          await bus.cancelAgentRuns(existing.id)
        }
        const updated = db.updateAgent(existing.id, {
          name: typeof body.name === 'string' ? body.name : undefined,
          role_prompt: typeof body.role_prompt === 'string' ? body.role_prompt : undefined,
          subscriptions: parseSubscriptions(body.subscriptions),
          status,
          max_turns: parseOptionalInt(body.max_turns, 'max_turns'),
          max_cost_usd: parseOptionalNonNegFloat(body.max_cost_usd, 'max_cost_usd'),
          allow_mcp: typeof body.allow_mcp === 'boolean' ? body.allow_mcp : undefined,
          bob_session_id: bobSessionId,
        })
        if (!updated) {
          sendError(res, 404, 'Agent not found')
          return
        }
        emit({ type: 'agent.updated', projectId: updated.project_id, payload: updated })
        sendJson(res, 200, updated)
        return
      }
      if (method === 'DELETE') {
        const existing = db.getAgent(params.agentId)
        if (!existing) {
          sendError(res, 404, 'Agent not found')
          return
        }
        await bus.cancelAgentRuns(existing.id)
        db.deleteAgent(existing.id)
        emit({ type: 'agent.deleted', projectId: existing.project_id, payload: { id: existing.id } })
        sendJson(res, 200, { ok: true, id: existing.id })
        return
      }
    }

    params = matchPath(pathname, '/api/agents/:agentId/wake')
    if (params && method === 'POST') {
      const body = await readJsonBody(req)
      const prompt = typeof body.prompt === 'string' ? body.prompt : null
      const taskId =
        typeof body.task_id === 'string' && body.task_id.trim() ? body.task_id.trim() : null
      const run = bus.wakeAgent(params.agentId, prompt, taskId)
      sendJson(res, 201, run)
      return
    }

    // Messages
    params = matchPath(pathname, '/api/projects/:id/messages')
    if (params) {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      if (method === 'GET') {
        const limitParam = parsedUrl.searchParams.get('limit')
        const limit = limitParam ? Number(limitParam) : undefined
        const rawChannel = parsedUrl.searchParams.get('channel')
        let channel: MessageChannel | undefined
        if (rawChannel !== null && rawChannel !== '') {
          if (rawChannel !== 'user' && rawChannel !== 'agents') {
            sendError(res, 400, 'channel must be user or agents')
            return
          }
          channel = rawChannel
        }
        const taskId = parseTaskIdQuery(parsedUrl.searchParams.get('taskId'))
        sendJson(res, 200, db.listMessages(project.id, limit, channel, taskId))
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.body !== 'string' || !body.body.trim()) {
          sendError(res, 400, 'body is required')
          return
        }
        let taskId =
          typeof body.task_id === 'string' && body.task_id.trim() ? body.task_id.trim() : null
        if (taskId) {
          const task = db.getTask(taskId)
          if (!task || task.project_id !== project.id) {
            sendError(res, 404, 'Task not found in this project')
            return
          }
        }
        const rawAuthorType = body.author_type
        const author_type: MessageAuthorType =
          rawAuthorType === 'agent' || rawAuthorType === 'system' ? rawAuthorType : 'user'
        const author_name =
          typeof body.author_name === 'string' && body.author_name.trim()
            ? body.author_name.trim()
            : author_type === 'system'
              ? 'owlery'
              : 'user'
        let channel: MessageChannel
        if (body.channel === undefined || body.channel === null || body.channel === '') {
          channel = author_type === 'agent' ? 'agents' : 'user'
        } else if (body.channel === 'user' || body.channel === 'agents') {
          channel = body.channel
        } else {
          sendError(res, 400, 'channel must be user or agents')
          return
        }
        const event_type =
          typeof body.event_type === 'string' && body.event_type.trim()
            ? body.event_type.trim()
            : null
        const thread_id =
          typeof body.thread_id === 'string' && body.thread_id.trim()
            ? body.thread_id.trim()
            : null
        const run_id =
          typeof body.run_id === 'string' && body.run_id.trim()
            ? body.run_id.trim()
            : null
        const hop_count =
          body.hop_count !== undefined && Number.isFinite(Number(body.hop_count))
            ? Math.max(0, Math.floor(Number(body.hop_count)))
            : 0
        const mentions = parseMentions(body.body)

        const message = db.createMessage({
          project_id: project.id,
          task_id: taskId,
          run_id,
          thread_id,
          author_type,
          author_name,
          body: body.body,
          channel,
          event_type,
          mentions,
          hop_count,
        })
        emit({ type: 'message.created', projectId: project.id, payload: message })
        const interrupt = body.interrupt === true
        if (taskId) {
          // User messages in open Task Rooms route directly to mentioned agents or primary agent
          const task = db.getTask(taskId)
          if (author_type === 'user' && task && task.status === 'open') {
            bus.dispatchMessage(message, undefined, interrupt ? { interrupt: true } : undefined)
          }
        } else {
          bus.dispatchMessage(message, undefined, interrupt ? { interrupt: true } : undefined)
        }
        sendJson(res, 201, message)
        return
      }
    }

    // Memories
    params = matchPath(pathname, '/api/projects/:id/memories')
    if (params) {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      if (method === 'GET') {
        const rawScope = parsedUrl.searchParams.get('scope')
        const scope = rawScope ? rawScope.trim().toLowerCase() : 'all'
        if (scope !== 'all' && scope !== 'shared' && scope !== 'agent') {
          sendError(res, 400, 'Invalid scope (expected "all", "shared", or "agent")')
          return
        }
        const agentIdFilter = (parsedUrl.searchParams.get('agent_id') ?? '').trim()
        const keyFilter = parsedUrl.searchParams.get('key')
        const qFilter = (parsedUrl.searchParams.get('q') ?? '').trim().toLowerCase()
        let memories = db.listMemories(project.id)
        if (scope === 'shared') {
          memories = memories.filter((m) => m.agent_id === null)
        } else if (scope === 'agent') {
          memories = memories.filter((m) => m.agent_id !== null)
        }
        if (agentIdFilter) {
          memories = memories.filter((m) => m.agent_id === agentIdFilter)
        }
        if (keyFilter !== null) {
          memories = memories.filter((m) => m.key === keyFilter)
        }
        if (qFilter) {
          memories = memories.filter(
            (m) =>
              m.key.toLowerCase().includes(qFilter) || m.content.toLowerCase().includes(qFilter),
          )
        }
        sendJson(res, 200, memories)
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.key !== 'string' || !body.key.trim()) {
          sendError(res, 400, 'key is required')
          return
        }
        if (typeof body.content !== 'string') {
          sendError(res, 400, 'content is required')
          return
        }
        const agentId =
          typeof body.agent_id === 'string' && body.agent_id.trim() ? body.agent_id.trim() : null
        if (agentId) {
          const agent = db.getAgent(agentId)
          if (!agent || agent.project_id !== project.id) {
            sendError(res, 404, 'Agent not found in this project')
            return
          }
        }
        const memory = db.upsertMemory(project.id, agentId, body.key, body.content)
        emit({ type: 'memory.updated', projectId: project.id, payload: memory })
        sendJson(res, 201, memory)
        return
      }
    }

    params = matchPath(pathname, '/api/memories/:memId')
    if (params) {
      if (method === 'PATCH') {
        const body = await readJsonBody(req)
        const updated = db.updateMemory(params.memId, {
          key: typeof body.key === 'string' ? body.key : undefined,
          content: typeof body.content === 'string' ? body.content : undefined,
          agent_id:
            body.agent_id === null
              ? null
              : typeof body.agent_id === 'string'
                ? body.agent_id
                : undefined,
        })
        if (!updated) {
          sendError(res, 404, 'Memory not found')
          return
        }
        emit({ type: 'memory.updated', projectId: updated.project_id, payload: updated })
        sendJson(res, 200, updated)
        return
      }
      if (method === 'DELETE') {
        const existing = db.getMemory(params.memId)
        if (!existing) {
          sendError(res, 404, 'Memory not found')
          return
        }
        db.deleteMemory(existing.id)
        emit({ type: 'memory.deleted', projectId: existing.project_id, payload: { id: existing.id } })
        sendJson(res, 200, { ok: true, id: existing.id })
        return
      }
    }

    // Approvals (Needs You inbox)
    params = matchPath(pathname, '/api/projects/:id/approvals')
    if (params) {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      if (method === 'GET') {
        const rawStatus = parsedUrl.searchParams.get('status')
        let status: ApprovalStatus | undefined
        if (rawStatus !== null && rawStatus !== '') {
          if (rawStatus !== 'pending' && rawStatus !== 'approved' && rawStatus !== 'rejected') {
            sendError(res, 400, 'status must be pending, approved, or rejected')
            return
          }
          status = rawStatus
        }
        sendJson(res, 200, db.listApprovals(project.id, status))
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.title !== 'string' || !body.title.trim()) {
          sendError(res, 400, 'title is required')
          return
        }
        if (typeof body.brief !== 'string' || !body.brief.trim()) {
          sendError(res, 400, 'brief is required')
          return
        }
        const taskId =
          typeof body.task_id === 'string' && body.task_id.trim() ? body.task_id.trim() : null
        if (taskId) {
          const task = db.getTask(taskId)
          if (!task || task.project_id !== project.id) {
            sendError(res, 404, 'Task not found in this project')
            return
          }
        }
        const agentId =
          typeof body.agent_id === 'string' && body.agent_id.trim() ? body.agent_id.trim() : null
        const resolvedAgent = agentId ? db.getAgent(agentId) : null
        const agentName =
          typeof body.agent_name === 'string' && body.agent_name.trim()
            ? body.agent_name.trim()
            : resolvedAgent?.name ?? 'agent'

        const approval = db.createApproval({
          project_id: project.id,
          task_id: taskId,
          agent_id: resolvedAgent ? resolvedAgent.id : null,
          agent_name: agentName,
          title: body.title,
          brief: body.brief,
          next_agent: typeof body.next_agent === 'string' ? body.next_agent : null,
          next_prompt: typeof body.next_prompt === 'string' ? body.next_prompt : null,
          next_event: typeof body.next_event === 'string' ? body.next_event : null,
        })
        emit({ type: 'approval.created', projectId: project.id, payload: approval })

        const notice = db.createMessage({
          project_id: project.id,
          task_id: approval.task_id,
          author_type: 'system',
          author_name: 'owlery',
          body: `Needs your approval: **${approval.title}** (from ${approval.agent_name}). Review in the Needs You inbox.`,
          channel: 'user',
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        emit({ type: 'message.created', projectId: project.id, payload: notice })

        sendJson(res, 201, approval)
        return
      }
    }

    params = matchPath(pathname, '/api/approvals/:approvalId/decide')
    if (params && method === 'POST') {
      const body = await readJsonBody(req)
      const existing = db.getApproval(params.approvalId)
      if (!existing) {
        sendError(res, 404, 'Approval not found')
        return
      }
      if (existing.status !== 'pending') {
        sendError(res, 409, `Approval is already ${existing.status}`)
        return
      }
      if (body.decision !== 'approved' && body.decision !== 'rejected') {
        sendError(res, 400, 'decision must be approved or rejected')
        return
      }
      let action: 'skip' | 'dismiss' | undefined
      if (body.action !== undefined && body.action !== null && body.action !== '') {
        if (body.action !== 'skip' && body.action !== 'dismiss') {
          sendError(res, 400, 'action must be skip or dismiss')
          return
        }
        action = body.action
      }
      const effectiveDecision: 'approved' | 'rejected' =
        action === 'dismiss' ? 'rejected' : body.decision
      const trimmedNote = typeof body.note === 'string' ? body.note.trim() : ''
      const isWorkflowProposal =
        existing.kind === 'workflow_proposal' && existing.task_id !== null
      const isWorkflowApproval =
        existing.workflow_step_index !== null &&
        existing.task_id !== null &&
        existing.kind !== 'workflow_proposal'
      const isGuardrailApproval =
        existing.kind === 'guardrail_budget' && existing.task_id !== null

      if (isWorkflowProposal && existing.task_id && effectiveDecision === 'approved' && action !== 'dismiss') {
        const task = db.getTask(existing.task_id)
        if (!task || task.status === 'done') {
          sendError(res, 409, 'Task is already completed or deleted')
          return
        }
        const wf = db.getTaskWorkflow(existing.task_id)
        if (!wf || wf.status !== 'idle') {
          sendError(res, 409, 'Proposed workflow is no longer idle')
          return
        }
      }

      let guardrailBudgetUpdate: number | null | undefined
      if (isGuardrailApproval && existing.task_id && effectiveDecision === 'approved') {
        const task = db.getTask(existing.task_id)
        if (!task || task.status === 'done') {
          sendError(res, 409, 'Task is already completed or deleted')
          return
        }
        if (existing.kind === 'guardrail_budget') {
          const isUnlimited = body.unlimited === true
          const newCeiling =
            body.new_max_cost_usd !== undefined && body.new_max_cost_usd !== null && body.new_max_cost_usd !== ''
              ? Number(body.new_max_cost_usd)
              : null
          const currentSpend = db.getTaskTotalCostUsd(task.id)
          if (!isUnlimited) {
            if (newCeiling === null || !Number.isFinite(newCeiling) || newCeiling <= currentSpend) {
              sendError(
                res,
                400,
                `Approving a budget guardrail requires unlimited: true or new_max_cost_usd greater than current spend (${currentSpend.toFixed(2)} Bobcoins)`,
              )
              return
            }
          }
          guardrailBudgetUpdate = isUnlimited ? null : newCeiling
        }
      }

      let workflowIsStale = false
      if (isWorkflowApproval && existing.task_id && existing.workflow_step_index !== null) {
        const wf = db.getTaskWorkflow(existing.task_id)
        const task = db.getTask(existing.task_id)
        const allowStaleDismiss = effectiveDecision === 'rejected' && action !== 'skip'
        if (!wf) {
          if (allowStaleDismiss) {
            workflowIsStale = true
          } else {
            sendError(res, 409, 'Workflow no longer exists for this approval')
            return
          }
        } else if (
          wf.status !== 'waiting_approval' ||
          wf.current_step_index !== existing.workflow_step_index
        ) {
          if (allowStaleDismiss) {
            workflowIsStale = true
          } else {
            sendError(res, 409, 'Approval is stale — workflow has already moved past this step')
            return
          }
        } else if (!task || task.status === 'done') {
          if (allowStaleDismiss) {
            workflowIsStale = true
          } else {
            sendError(res, 409, 'Task is already completed or deleted')
            return
          }
        }
      }

      const updated = db.decideApproval(existing.id, {
        status: effectiveDecision,
        decision_note: trimmedNote || null,
      })
      if (!updated) {
        const latest = db.getApproval(existing.id)
        sendError(res, 409, `Approval is already ${latest?.status ?? 'decided'}`)
        return
      }
      emit({ type: 'approval.updated', projectId: updated.project_id, payload: updated })

      if (
        existing.task_id &&
        existing.agent_name === 'github' &&
        existing.title.startsWith('Changes requested on ') &&
        (effectiveDecision === 'approved' || effectiveDecision === 'rejected')
      ) {
        const updatedTask = db.markTaskPrCommentsSeen(existing.task_id, new Date().toISOString())
        if (updatedTask) {
          if (updatedTask.pr_comments_seen_at) {
            prWatcher.markCommentsSeen(existing.task_id, updatedTask.pr_comments_seen_at)
          }
          emit({
            type: 'task.updated',
            projectId: updatedTask.project_id,
            payload: enrichTask(updatedTask),
          })
        }
      }

      if (isGuardrailApproval && existing.task_id && body.decision === 'approved') {
        const updatedTask = db.updateTask(existing.task_id, {
          max_cost_usd: guardrailBudgetUpdate ?? null,
        })
        if (updatedTask) {
          emit({ type: 'task.updated', projectId: updatedTask.project_id, payload: enrichTask(updatedTask) })
        }
      }

      let message
      if (isWorkflowProposal && existing.task_id) {
        if (action === 'dismiss' || effectiveDecision === 'rejected') {
          const wf = db.getTaskWorkflow(existing.task_id)
          if (wf && wf.status === 'idle') {
            db.deleteTaskWorkflow(existing.task_id)
            emit({
              type: 'task_workflow.updated',
              projectId: existing.project_id,
              payload: { task_id: existing.task_id, workflow: db.getTaskWorkflow(existing.task_id) },
            })
          }
          const noteSuffix = trimmedNote ? `: ${trimmedNote}` : '.'
          const isDismiss = action === 'dismiss'
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: isDismiss || !trimmedNote ? 'system' : 'user',
            author_name: isDismiss || !trimmedNote ? 'owlery' : 'user',
            body: isDismiss
              ? `Dismissed "${existing.title}"${trimmedNote ? ` — ${trimmedNote}` : ''}`
              : trimmedNote
                ? `Rejected "${existing.title}"${noteSuffix}`
                : `Rejected "${existing.title}".`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })

          if (!isDismiss && trimmedNote) {
            const targetName = existing.agent_name?.replace(/^@+/, '').trim() || ''
            const targetAgent =
              (targetName ? db.getAgentByName(existing.project_id, targetName) : null) ??
              (existing.agent_id ? db.getAgent(existing.agent_id) : null)
            if (targetAgent && targetAgent.status !== 'paused') {
              const feedbackPrompt = [
                `Workflow proposal rejected: "${existing.title}".`,
                `User feedback: ${trimmedNote}`,
                existing.brief ? `### Proposed Workflow\n${existing.brief}` : '',
              ]
                .filter(Boolean)
                .join('\n\n')
              try {
                bus.wakeAgent(targetAgent.id, feedbackPrompt, existing.task_id)
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err)
                const noticeMsg = db.createMessage({
                  project_id: existing.project_id,
                  task_id: existing.task_id,
                  author_type: 'system',
                  author_name: 'owlery',
                  body: `Could not wake @${targetAgent.name} for "${existing.title}" (${reason}).`,
                  channel: 'user',
                  event_type: null,
                  mentions: [],
                  hop_count: 0,
                })
                emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
              }
            }
          }
        } else {
          const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'user',
            author_name: 'user',
            body: `Approved "${existing.title}" — starting workflow.${noteSuffix}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
          bus.startTaskWorkflow(existing.task_id, existing.next_prompt ?? undefined)
        }
      } else if (isGuardrailApproval && existing.task_id) {
        if (body.decision === 'approved') {
          const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
          const detail =
            body.unlimited === true
              ? ' (switched to unlimited budget)'
              : ` (raised ceiling to ${Number(body.new_max_cost_usd).toFixed(2)} Bobcoins)`
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'user',
            author_name: 'user',
            body: `Approved "${existing.title}"${detail}${noteSuffix}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
          const wf = db.getTaskWorkflow(existing.task_id)
          const workflowPausedForBudget =
            wf !== null &&
            wf.status === 'paused' &&
            typeof wf.last_error === 'string' &&
            wf.last_error.toLowerCase().includes('budget')
          if (workflowPausedForBudget) {
            bus.resumeTaskWorkflow(existing.task_id)
          }
        } else {
          // Rejecting a budget guardrail keeps dispatch paused
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'system',
            author_name: 'owlery',
            body: `Rejected "${existing.title}". Dispatch remains paused.`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        }
      } else if (isWorkflowApproval && existing.task_id && existing.workflow_step_index !== null) {
        if (workflowIsStale) {
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'system',
            author_name: 'owlery',
            body: `Dismissed stale approval "${existing.title}".`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        } else if (action === 'skip') {
          const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'user',
            author_name: 'user',
            body: `Skipped step on "${existing.title}"${noteSuffix}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
          bus.skipTaskWorkflowStep(existing.task_id)
        } else if (action === 'dismiss') {
          const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'system',
            author_name: 'owlery',
            body: `Dismissed "${existing.title}"${noteSuffix}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
          bus.pauseTaskWorkflow(existing.task_id, trimmedNote || 'Approval dismissed')
        } else if (effectiveDecision === 'approved') {
          const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'user',
            author_name: 'user',
            body: `Approved "${existing.title}"${noteSuffix}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
          bus.advanceTaskWorkflow(existing.task_id, trimmedNote || undefined)
        } else if (trimmedNote) {
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'user',
            author_name: 'user',
            body: `Changes requested on "${existing.title}": ${trimmedNote}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
          bus.sendBackTaskWorkflow(existing.task_id, existing.workflow_step_index, trimmedNote)
        } else {
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'system',
            author_name: 'owlery',
            body: `Rejected "${existing.title}".`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
          bus.pauseTaskWorkflow(existing.task_id, 'Approval rejected')
        }
      } else if (existing.task_id) {
        // Non-workflow Task Room approvals resume next_agent ?? agent_name directly
        const resolveApprovalTarget = () => {
          const targetName = existing.next_agent?.replace(/^@+/, '').trim() || existing.agent_name
          const byName = targetName ? db.getAgentByName(existing.project_id, targetName) : null
          if (byName) return { agent: byName, label: byName.name }
          if (!existing.next_agent && existing.agent_id) {
            const byId = db.getAgent(existing.agent_id)
            if (byId) return { agent: byId, label: byId.name }
          }
          return { agent: null, label: targetName || 'agent' }
        }

        if (action === 'dismiss') {
          const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'system',
            author_name: 'owlery',
            body: `Dismissed "${existing.title}"${noteSuffix}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        } else if (effectiveDecision === 'approved') {
          const noteSuffix = trimmedNote ? `\n\nUser note: ${trimmedNote}` : ''
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'user',
            author_name: 'user',
            body: `Approved "${existing.title}"${noteSuffix}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
          const { agent: targetAgent, label: targetLabel } = resolveApprovalTarget()
          if (targetAgent && targetAgent.status !== 'paused') {
            const directPrompt = [
              `Approved: "${existing.title}"`,
              existing.next_prompt?.trim() ||
                (existing.next_agent
                  ? 'Please proceed based on the approved brief.'
                  : 'Please proceed.'),
              trimmedNote ? `User note: ${trimmedNote}` : '',
              existing.brief ? `### Approved Brief (from ${existing.agent_name})\n${existing.brief}` : '',
            ]
              .filter(Boolean)
              .join('\n\n')
            try {
              bus.wakeAgent(targetAgent.id, directPrompt, existing.task_id)
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err)
              const noticeMsg = db.createMessage({
                project_id: existing.project_id,
                task_id: existing.task_id,
                author_type: 'system',
                author_name: 'owlery',
                body: `Could not wake @${targetLabel} for "${existing.title}" (${reason}).`,
                channel: 'user',
                event_type: null,
                mentions: [],
                hop_count: 0,
              })
              emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
            }
          } else {
            const noticeMsg = db.createMessage({
              project_id: existing.project_id,
              task_id: existing.task_id,
              author_type: 'system',
              author_name: 'owlery',
              body: `Could not wake @${targetLabel} for "${existing.title}" (${!targetAgent ? 'agent not found' : 'agent is paused'}).`,
              channel: 'user',
              event_type: null,
              mentions: [],
              hop_count: 0,
            })
            emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
          }
        } else if (trimmedNote) {
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'user',
            author_name: 'user',
            body: `Changes requested on "${existing.title}": ${trimmedNote}`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
          const { agent: targetAgent, label: targetLabel } = resolveApprovalTarget()
          if (targetAgent && targetAgent.status !== 'paused') {
            const feedbackPrompt = [
              `Changes requested on "${existing.title}".`,
              `User feedback: ${trimmedNote}`,
              existing.brief ? `### Original Request Brief\n${existing.brief}` : '',
            ]
              .filter(Boolean)
              .join('\n\n')
            try {
              bus.wakeAgent(targetAgent.id, feedbackPrompt, existing.task_id)
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err)
              const noticeMsg = db.createMessage({
                project_id: existing.project_id,
                task_id: existing.task_id,
                author_type: 'system',
                author_name: 'owlery',
                body: `Could not wake @${targetLabel} for "${existing.title}" (${reason}).`,
                channel: 'user',
                event_type: null,
                mentions: [],
                hop_count: 0,
              })
              emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
            }
          } else {
            const noticeMsg = db.createMessage({
              project_id: existing.project_id,
              task_id: existing.task_id,
              author_type: 'system',
              author_name: 'owlery',
              body: `Could not wake @${targetLabel} for "${existing.title}" (${!targetAgent ? 'agent not found' : 'agent is paused'}).`,
              channel: 'user',
              event_type: null,
              mentions: [],
              hop_count: 0,
            })
            emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
          }
        } else {
          message = db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'system',
            author_name: 'owlery',
            body: `Rejected "${existing.title}".`,
            channel: 'user',
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        }
      } else if (body.decision === 'approved') {
        const target = existing.next_agent?.replace(/^@+/, '').trim() || existing.agent_name
        const noteBlock = trimmedNote ? `\n\nUser note: ${trimmedNote}` : ''
        const msgBody = existing.next_agent
          ? `Approved "${existing.title}" — @${target} ${existing.next_prompt || 'Please proceed based on the approved brief.'}${noteBlock}\n\n### Approved Brief (from ${existing.agent_name})\n${existing.brief}`
          : `Approved "${existing.title}" — @${target} Please proceed.${noteBlock}`

        message = db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'user',
          author_name: 'user',
          body: msgBody,
          channel: 'user',
          event_type: existing.next_event ?? null,
          mentions: parseMentions(msgBody),
          hop_count: 0,
        })
        emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        bus.dispatchMessage(message)
      } else if (trimmedNote) {
        const msgBody = `Changes requested on "${existing.title}" — @${existing.agent_name} ${trimmedNote}`
        message = db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'user',
          author_name: 'user',
          body: msgBody,
          channel: 'user',
          event_type: null,
          mentions: parseMentions(msgBody),
          hop_count: 0,
        })
        emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        bus.dispatchMessage(message)
      } else {
        message = db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'system',
          author_name: 'owlery',
          body: `Rejected "${existing.title}".`,
          channel: 'user',
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        emit({ type: 'message.created', projectId: existing.project_id, payload: message })
      }

      sendJson(res, 200, { approval: updated, message })
      return
    }

    // Runs
    params = matchPath(pathname, '/api/projects/:id/runs')
    if (params && method === 'GET') {
      const project = db.getProject(params.id)
      if (!project) {
        sendError(res, 404, 'Project not found')
        return
      }
      const taskId = parseTaskIdQuery(parsedUrl.searchParams.get('taskId'))
      const summaryOnly = parsedUrl.searchParams.get('summary') === '1'
      sendJson(
        res,
        200,
        summaryOnly ? db.listRunSummaries(project.id, taskId) : db.listRuns(project.id, taskId),
      )
      return
    }

    params = matchPath(pathname, '/api/runs/:runId')
    if (params && method === 'GET') {
      const run = db.getRun(params.runId)
      if (!run) {
        sendError(res, 404, 'Run not found')
        return
      }
      sendJson(res, 200, run)
      return
    }

    params = matchPath(pathname, '/api/runs/:runId/cancel')
    if (params && method === 'POST') {
      const updated = bus.cancelRun(params.runId)
      if (!updated) {
        sendError(res, 404, 'Run not found')
        return
      }
      sendJson(res, 200, updated)
      return
    }

    params = matchPath(pathname, '/api/runs/:runId/retry')
    if (params && method === 'POST') {
      const retried = bus.retryRun(params.runId)
      sendJson(res, 201, retried)
      return
    }

    // Notifications
    if (method === 'GET' && pathname === '/api/notifications') {
      const projectId = parsedUrl.searchParams.get('projectId') || undefined
      const unreadParam = parsedUrl.searchParams.get('unreadOnly')
      const unreadOnly = unreadParam === '1' || unreadParam === 'true'
      const rawLimit = parsedUrl.searchParams.get('limit')
      const limit = rawLimit !== null ? Number(rawLimit) : 100
      const notifications = db.listNotifications({
        projectId,
        unreadOnly,
        limit: Number.isFinite(limit) ? limit : 100,
      })
      const unreadCount = db.getUnreadNotificationCount(projectId)
      sendJson(res, 200, { notifications, unreadCount })
      return
    }

    if (method === 'POST' && pathname === '/api/notifications/read-all') {
      const body = await readJsonBody(req)
      const projectId =
        typeof body.projectId === 'string' && body.projectId.trim()
          ? body.projectId.trim()
          : undefined
      const kinds = parseOptionalNotificationKinds(body.kinds)
      const updated = db.markAllNotificationsRead(projectId, kinds)
      emit({
        type: 'notification.bulk_updated',
        projectId: projectId ?? null,
        payload: { action: 'read_all', projectId: projectId ?? null, kinds: kinds ?? null, updated },
      })
      sendJson(res, 200, { updated })
      return
    }

    if (method === 'POST' && pathname === '/api/notifications/clear') {
      const body = await readJsonBody(req)
      const projectId =
        typeof body.projectId === 'string' && body.projectId.trim()
          ? body.projectId.trim()
          : undefined
      const kinds = parseOptionalNotificationKinds(body.kinds)
      const cleared = db.clearNotifications(projectId, kinds)
      emit({
        type: 'notification.bulk_updated',
        projectId: projectId ?? null,
        payload: { action: 'clear', projectId: projectId ?? null, kinds: kinds ?? null, cleared },
      })
      sendJson(res, 200, { cleared })
      return
    }

    params = matchPath(pathname, '/api/notifications/:notificationId/read')
    if (params && method === 'POST') {
      const body = await readJsonBody(req)
      const read = body.read === undefined ? true : Boolean(body.read)
      const updated = db.markNotificationRead(params.notificationId, read)
      if (!updated) {
        sendError(res, 404, 'Notification not found')
        return
      }
      emit({
        type: 'notification.updated',
        projectId: updated.project_id,
        payload: updated,
      })
      sendJson(res, 200, updated)
      return
    }

    params = matchPath(pathname, '/api/notifications/:notificationId/dismiss')
    if (params && method === 'POST') {
      const dismissed = db.dismissNotification(params.notificationId)
      if (!dismissed) {
        sendError(res, 404, 'Notification not found')
        return
      }
      emit({
        type: 'notification.dismissed',
        projectId: dismissed.project_id,
        payload: { id: dismissed.id },
      })
      sendJson(res, 200, { ok: true, id: dismissed.id })
      return
    }

    // User profile & relay registration
    if (method === 'GET' && pathname === '/api/profile') {
      const profile = profileStore.getProfile()
      const suggested = await profileStore.detectSuggestedIdentity()
      sendJson(res, 200, { profile, suggested })
      return
    }

    if (method === 'PATCH' && pathname === '/api/profile') {
      const body = await readJsonBody(req)
      const profile = profileStore.updateProfile({
        display_name: body.display_name,
        handle: body.handle,
      })
      emit({ type: 'profile_updated', projectId: null })
      sendJson(res, 200, { profile })
      return
    }

    if (method === 'POST' && pathname === '/api/profile/register') {
      const body = await readJsonBody(req)
      const profile = await profileStore.registerWithRelay({
        relay_url: body.relay_url,
        handle: body.handle,
        display_name: body.display_name,
      })
      emit({ type: 'profile_updated', projectId: null })
      sendJson(res, 201, { profile })
      return
    }

    if (method === 'POST' && pathname === '/api/profile/connect') {
      const body = await readJsonBody(req)
      const profile = await profileStore.connectWithRelayToken({
        relay_url: body.relay_url,
        relay_token: body.relay_token,
        display_name: body.display_name,
      })
      emit({ type: 'profile_updated', projectId: null })
      sendJson(res, 200, { profile })
      return
    }

    if (method === 'POST' && pathname === '/api/profile/verify') {
      const result = await profileStore.verifyRelayConnection()
      sendJson(res, 200, result)
      return
    }

    if (method === 'DELETE' && pathname === '/api/profile/relay') {
      const body = await readJsonBody(req)
      const clearUrlParam = parsedUrl.searchParams.get('clearUrl')
      const clearUrl =
        clearUrlParam === '1' || clearUrlParam === 'true' || body.clearUrl === true
      const profile = profileStore.disconnectRelay({ clearUrl })
      emit({ type: 'profile_updated', projectId: null })
      sendJson(res, 200, { profile })
      return
    }

    sendError(res, 404, `Route not found: ${method} ${pathname}`)
  }

  server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err: unknown) => {
      const status = getErrorStatus(err)
      const message = err instanceof Error ? err.message : 'Internal server error'
      if (status >= 500) {
        console.error('[owlery] Unhandled error:', err)
      }
      if (!res.headersSent) {
        sendError(res, status, message)
      } else {
        res.end()
      }
    })
  })

  let closePromise: Promise<void> | null = null
  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      bus.setPrStatusProvider(null)
      await bus.shutdown()
      prWatcher.stop()
      githubQueueWatcher.stop()
      clearInterval(heartbeat)
      for (const client of sseClients) {
        try {
          client.end()
        } catch {
          // Ignore already-closed SSE sockets.
        }
      }
      sseClients.clear()

      if (server.listening) {
        server.closeAllConnections?.()
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()))
        })
      }
      db.close()
    })()
    return closePromise
  }

  return {
    server,
    db,
    bus,
    prWatcher,
    githubQueueWatcher,
    emit,
    close,
  }
}

export async function startServer(options: CreateAppOptions = {}) {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? Number(process.env.OWLERY_PORT || process.env.PORT || 8787)
  const app = createApp({ ...options, host, port })

  await new Promise<void>((resolve, reject) => {
    app.server.once('error', reject)
    app.server.listen(port, host, () => {
      app.server.off('error', reject)
      resolve()
    })
  })

  const address = app.server.address() as AddressInfo | null
  const boundPort = address ? address.port : port
  console.log(`Owlery API listening on http://${host}:${boundPort}`)
  return app
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  startServer()
    .then((app) => {
      let shuttingDown = false
      const shutdown = () => {
        if (shuttingDown) return
        shuttingDown = true
        app
          .close()
          .then(() => process.exit(0))
          .catch((err) => {
            console.error('[owlery] Shutdown error:', err)
            process.exit(1)
          })
      }
      process.on('SIGINT', shutdown)
      process.on('SIGTERM', shutdown)
    })
    .catch((err) => {
      console.error('[owlery] Failed to start server:', err)
      process.exit(1)
    })
}
