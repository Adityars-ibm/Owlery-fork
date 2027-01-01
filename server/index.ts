import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createBobRunner } from './bob.ts'
import type { SpawnFn } from './bob.ts'
import { createDb } from './db.ts'
import type { Approval, Run, Task } from './db.ts'
import { createEventBus } from './events.ts'
import type { SseEvent } from './events.ts'
import {
  checkGhAvailable,
  createGitHubQueueWatcher,
  createPrWatcher,
} from './github.ts'
import type { ExecFileFn, fetchCiFailureContext, fetchPrStatus } from './github.ts'
import type { RouteContext } from './http/context.ts'
import {
  ALLOWED_HOST_RE,
  ALLOWED_ORIGIN_RE,
  getErrorStatus,
  readSingleHeader,
  sendError,
  setCorsHeaders,
} from './http/helpers.ts'
import { createRouter } from './http/router.ts'
import { createProfileStore } from './profile.ts'
import { registerAgentRoutes } from './routes/agents.ts'
import { registerApprovalRoutes } from './routes/approvals.ts'
import { registerGitHubRoutes } from './routes/github.ts'
import { registerMessageRoutes } from './routes/messages.ts'
import { registerProcessRoutes } from './routes/processes.ts'
import { registerProjectRoutes } from './routes/projects.ts'
import { registerRunRoutes } from './routes/runs.ts'
import { registerSystemRoutes } from './routes/system.ts'
import { registerTaskRoutes } from './routes/tasks.ts'
import { registerWorkflowRoutes } from './routes/workflows.ts'
import { createProcessManager } from './runtime/processManager.ts'

const SSE_HEARTBEAT_MS = 20_000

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
  logRoot?: string
  maxProcessesPerTask?: number
  portRange?: string
  enablePrWatcher?: boolean
  prPollIntervalMs?: number
  ghBin?: string
  ghExecFn?: ExecFileFn
  fetchPrStatusFn?: typeof fetchPrStatus
  fetchCiFailureContextFn?: typeof fetchCiFailureContext
  profilePath?: string
  fetchFn?: typeof fetch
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

  const processManager = createProcessManager({
    db,
    emit,
    worktreeRoot: options.worktreeRoot,
    logRoot: options.logRoot,
    maxProcessesPerTask: options.maxProcessesPerTask,
    portRange: options.portRange,
  })
  processManager.reconcileOnStartup()

  const bus = createEventBus({
    db,
    runner,
    apiUrl: resolveApiUrl,
    maxHops,
    emit,
    worktreeRoot: options.worktreeRoot,
    processManager,
  })

  const prWatcher = createPrWatcher({
    db,
    emit,
    pollIntervalMs: options.prPollIntervalMs,
    ghBin: options.ghBin,
    fetchPrStatusFn: options.fetchPrStatusFn,
    fetchCiFailureContextFn: options.fetchCiFailureContextFn,
    isTaskWorkerActiveFn: (tid) => bus.hasActiveWorkersForTask(tid),
    dispatchCiAutoFixFn: async ({ projectId, taskId, agentName, body }) => {
      const msg = db.createMessage({
        project_id: projectId,
        task_id: taskId,
        author_type: 'user',
        author_name: 'ci-auto-fix',
        body,
        event_type: null,
        mentions: agentName ? [agentName] : [],
        hop_count: 0,
      })
      emit({ type: 'message.created', projectId, payload: msg })
      bus.dispatchMessage(msg)
    },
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

  const router = createRouter()
  registerSystemRoutes(router)
  registerProjectRoutes(router)
  registerTaskRoutes(router)
  registerProcessRoutes(router)
  registerWorkflowRoutes(router)
  registerGitHubRoutes(router)
  registerAgentRoutes(router)
  registerMessageRoutes(router)
  registerApprovalRoutes(router)
  registerRunRoutes(router)

  const ctx: RouteContext = {
    db,
    bus,
    processManager,
    emit,
    broadcastSse,
    sseClients,
    profileStore,
    prWatcher,
    githubQueueWatcher,
    shouldStartPrWatcher,
    pickFolderFn: options.pickFolderFn,
    worktreeRoot: options.worktreeRoot,
    bobBin: options.bobBin,
    ghBin: options.ghBin,
    ghExecFn: options.ghExecFn,
    enrichTask,
    parseTaskIdQuery,
  }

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

    const matched = router.match(method, pathname)
    if (!matched) {
      sendError(res, 404, `Route not found: ${method} ${pathname}`)
      return
    }

    await matched.handler(req, res, ctx, matched.params, parsedUrl)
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
      await processManager.shutdown()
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
    processManager,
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
