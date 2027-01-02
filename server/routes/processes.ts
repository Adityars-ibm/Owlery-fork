import type {
  CreateProjectRunConfigInput,
  ProjectRunConfig,
  ProjectRunConfigsResponse,
  ResolvedRunConfig,
  RunConfigKind,
  StartTaskProcessInput,
  UpdateProjectRunConfigInput,
} from '../../shared/types/processes.ts'
import { redactEnvForDisplay, resolveProjectRunConfigs } from '../runConfigs.ts'
import { readJsonBody, readSingleHeader, sendError, sendJson } from '../http/helpers.ts'
import type { HttpError } from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

const LOG_STREAM_HEARTBEAT_MS = 20_000

function makeBadRequest(message: string): HttpError {
  const err = new Error(message) as HttpError
  err.statusCode = 400
  return err
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseOptionalNonNegIntParam(raw: string | null, label: string): number | undefined {
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/.test(raw)) {
    throw makeBadRequest(`${label} must be a non-negative integer`)
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 0) {
    throw makeBadRequest(`${label} must be a non-negative integer`)
  }
  return num
}

function isTerminalProcessStatus(status: string): boolean {
  return status !== 'starting' && status !== 'running'
}

function assertSafeProcessMutationRequest(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  opts: { requireJsonContentType: boolean },
): boolean {
  const secFetchSite = readSingleHeader(req.headers['sec-fetch-site'])?.trim().toLowerCase()
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    sendError(res, 403, 'Forbidden cross-origin process request')
    return false
  }
  if (opts.requireJsonContentType) {
    const contentType = readSingleHeader(req.headers['content-type'])?.toLowerCase() ?? ''
    if (!contentType.includes('application/json')) {
      sendError(res, 415, 'Content-Type must be application/json')
      return false
    }
  }
  return true
}

function sanitizeLogFilename(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
  const base = cleaned || 'process.log'
  return base.toLowerCase().endsWith('.log') ? base : `${base}.log`
}

function redactRunConfigForEvent(cfg: ProjectRunConfig): ProjectRunConfig {
  return {
    ...cfg,
    env: redactEnvForDisplay(cfg.env),
  }
}

function redactProjectRunConfigs(response: ProjectRunConfigsResponse): ProjectRunConfigsResponse {
  const redactResolved = (cfg: ResolvedRunConfig): ResolvedRunConfig => ({
    ...cfg,
    env: redactEnvForDisplay(cfg.env),
  })
  return {
    saved: response.saved.map(redactRunConfigForEvent),
    discovered: response.discovered.map(redactResolved),
    resolved: response.resolved.map(redactResolved),
  }
}

function pickRunConfigUpdate(body: Record<string, unknown>): UpdateProjectRunConfigInput {
  const patch: UpdateProjectRunConfigInput = {}
  if (body.name !== undefined) patch.name = body.name as string
  if (body.kind !== undefined) patch.kind = body.kind as RunConfigKind
  if (body.command !== undefined) patch.command = body.command as string
  if (body.cwd_rel !== undefined) patch.cwd_rel = body.cwd_rel as string
  if (body.env !== undefined) patch.env = body.env as Record<string, string>
  if (body.env_file !== undefined) patch.env_file = body.env_file as string | null
  if (body.port_names !== undefined) patch.port_names = body.port_names as string[]
  if (body.url_template !== undefined) patch.url_template = body.url_template as string | null
  if (body.ready_pattern !== undefined) patch.ready_pattern = body.ready_pattern as string | null
  return patch
}

export function registerProcessRoutes(router: Router): void {
  // Project Run Configurations
  router.get('/api/projects/:id/run-configs', (_req, res, ctx, params, parsedUrl) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const taskId = parsedUrl.searchParams.get('taskId')?.trim() || null
    let workspacePath = project.path
    if (taskId) {
      const task = ctx.db.getTask(taskId)
      if (!task || task.project_id !== project.id) {
        sendError(res, 404, 'Task not found')
        return
      }
      workspacePath = task.worktree_path || project.path
    }
    const result = resolveProjectRunConfigs(ctx.db, project, workspacePath)
    const forAgent = parsedUrl.searchParams.get('forAgent') === '1'
    sendJson(res, 200, forAgent ? redactProjectRunConfigs(result) : result)
  })

  router.post('/api/projects/:id/run-configs', async (req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const body = await readJsonBody(req)
    const input: CreateProjectRunConfigInput = {
      project_id: project.id,
      name: body.name as string,
      kind: body.kind as RunConfigKind | undefined,
      command: body.command as string,
      cwd_rel: body.cwd_rel as string | undefined,
      env: body.env as Record<string, string> | undefined,
      env_file: body.env_file as string | null | undefined,
      port_names: body.port_names as string[] | undefined,
      url_template: body.url_template as string | null | undefined,
      ready_pattern: body.ready_pattern as string | null | undefined,
    }
    const runConfig = ctx.db.createProjectRunConfig(input)
    const eventConfig = redactRunConfigForEvent(runConfig)
    ctx.emit({
      type: 'run_config.updated',
      projectId: project.id,
      runConfig: eventConfig,
      payload: eventConfig,
    })
    sendJson(res, 201, runConfig)
  })

  router.patch('/api/projects/:id/run-configs/:configId', async (req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const existing = ctx.db.getProjectRunConfig(params.configId)
    if (!existing || existing.project_id !== project.id) {
      sendError(res, 404, 'Run config not found')
      return
    }
    const body = await readJsonBody(req)
    const updated = ctx.db.updateProjectRunConfig(existing.id, pickRunConfigUpdate(body))
    if (!updated) {
      sendError(res, 404, 'Run config not found')
      return
    }
    const eventConfig = redactRunConfigForEvent(updated)
    ctx.emit({
      type: 'run_config.updated',
      projectId: project.id,
      runConfig: eventConfig,
      payload: eventConfig,
    })
    sendJson(res, 200, updated)
  })

  router.delete('/api/projects/:id/run-configs/:configId', (_req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const existing = ctx.db.getProjectRunConfig(params.configId)
    if (!existing || existing.project_id !== project.id) {
      sendError(res, 404, 'Run config not found')
      return
    }
    ctx.db.deleteProjectRunConfig(existing.id)
    ctx.emit({
      type: 'run_config.updated',
      projectId: project.id,
      payload: { id: existing.id, deleted: true },
    })
    sendJson(res, 200, { ok: true, id: existing.id })
  })

  // Task Processes
  router.get('/api/tasks/:taskId/processes', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    sendJson(res, 200, ctx.processManager.listTaskProcesses(task.id))
  })

  router.post('/api/tasks/:taskId/processes', async (req, res, ctx, params) => {
    if (!assertSafeProcessMutationRequest(req, res, { requireJsonContentType: true })) {
      return
    }
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const body = await readJsonBody(req)
    const input = body as StartTaskProcessInput
    const result = await ctx.processManager.startProcess(task.id, input)

    if (
      body.save_as_config === true &&
      result.name &&
      result.command &&
      !body.config_id &&
      !result.config_id
    ) {
      const originalCommand =
        typeof body.command === 'string' && body.command.trim() ? body.command : result.command
      const originalKind: RunConfigKind =
        body.kind === 'service' || body.kind === 'script' ? body.kind : result.kind
      try {
        const savedConfig = ctx.db.createProjectRunConfig({
          project_id: task.project_id,
          name: result.name,
          kind: originalKind,
          command: originalCommand,
          cwd_rel: typeof body.cwd_rel === 'string' ? body.cwd_rel : undefined,
          env: isPlainObject(body.env) ? (body.env as Record<string, string>) : undefined,
          env_file:
            body.env_file === null || typeof body.env_file === 'string'
              ? body.env_file
              : undefined,
          port_names: Array.isArray(body.port_names) ? (body.port_names as string[]) : undefined,
          url_template:
            body.url_template === null || typeof body.url_template === 'string'
              ? body.url_template
              : undefined,
          ready_pattern:
            body.ready_pattern === null || typeof body.ready_pattern === 'string'
              ? body.ready_pattern
              : undefined,
        })
        const eventConfig = redactRunConfigForEvent(savedConfig)
        ctx.emit({
          type: 'run_config.updated',
          projectId: task.project_id,
          runConfig: eventConfig,
          payload: eventConfig,
        })
      } catch {
        // Best-effort save: do not fail process start if config validation/duplicate rejects it.
      }
    }

    sendJson(res, 201, result)
  })

  // Register static sub-paths BEFORE :procId sibling.
  router.get('/api/tasks/:taskId/processes/:procId/logs/stream', (req, res, ctx, params, parsedUrl) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const afterSeq = parseOptionalNonNegIntParam(parsedUrl.searchParams.get('afterSeq'), 'afterSeq') ?? 0
    let closed = false
    let keepalive: ReturnType<typeof setInterval> | null = null
    let unsubscribe: (() => void) | null = null

    const cleanup = () => {
      if (closed) return
      closed = true
      if (keepalive) {
        clearInterval(keepalive)
        keepalive = null
      }
      if (unsubscribe) {
        unsubscribe()
        unsubscribe = null
      }
    }

    const sub = ctx.processManager.subscribeLogs(task.id, params.procId, afterSeq, (frame) => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup()
        return
      }
      try {
        res.write(`data: ${JSON.stringify(frame)}\n\n`)
        if (frame.type === 'status' && isTerminalProcessStatus(frame.process.status)) {
          res.end()
          cleanup()
        }
      } catch {
        cleanup()
      }
    })
    unsubscribe = sub.unsubscribe

    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      res.flushHeaders?.()
      res.write(`data: ${JSON.stringify(sub.snapshot)}\n\n`)
      if (sub.snapshot.type === 'snapshot' && isTerminalProcessStatus(sub.snapshot.status)) {
        res.end()
        cleanup()
        return
      }
    } catch {
      cleanup()
      return
    }

    keepalive = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup()
        return
      }
      try {
        res.write(': keepalive\n\n')
      } catch {
        cleanup()
      }
    }, LOG_STREAM_HEARTBEAT_MS)
    keepalive.unref()

    req.once('close', cleanup)
    req.once('error', cleanup)
    res.once('close', cleanup)
    res.once('error', cleanup)
  })

  router.get('/api/tasks/:taskId/processes/:procId/logs', async (_req, res, ctx, params, parsedUrl) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const format = parsedUrl.searchParams.get('format')?.trim().toLowerCase() || 'json'
    if (format !== 'json' && format !== 'text') {
      sendError(res, 400, 'format must be json or text')
      return
    }
    const download = parsedUrl.searchParams.get('download') === '1'
    const tail = parseOptionalNonNegIntParam(parsedUrl.searchParams.get('tail'), 'tail')
    const head = parseOptionalNonNegIntParam(parsedUrl.searchParams.get('head'), 'head')
    const afterSeq = parseOptionalNonNegIntParam(parsedUrl.searchParams.get('afterSeq'), 'afterSeq')
    const grep = parsedUrl.searchParams.get('grep') ?? undefined
    const stream = parsedUrl.searchParams.get('stream') ?? undefined
    const since = parsedUrl.searchParams.get('since') ?? undefined
    const hasFilters =
      tail !== undefined ||
      head !== undefined ||
      afterSeq !== undefined ||
      Boolean(grep) ||
      Boolean(stream && stream !== 'all') ||
      Boolean(since)

    if (format === 'text' || download) {
      let text: string
      let filename: string
      if (hasFilters) {
        const logs = await ctx.processManager.queryLogs(task.id, params.procId, {
          tail,
          head,
          afterSeq,
          grep,
          stream,
          since,
        })
        text = logs.entries.map((entry) => `${entry.ts} [${entry.stream}] ${entry.text}`).join('\n')
        if (text) text += '\n'
        filename = sanitizeLogFilename(`${logs.process.name}-${logs.process.id.slice(0, 8)}.log`)
      } else {
        const raw = await ctx.processManager.readLogFileRaw(task.id, params.procId)
        text = raw.text
        filename = sanitizeLogFilename(raw.filename)
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Content-Length', Buffer.byteLength(text))
      if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      }
      res.end(text)
      return
    }

    const logs = await ctx.processManager.queryLogs(task.id, params.procId, {
      tail,
      head,
      afterSeq,
      grep,
      stream,
      since,
    })
    sendJson(res, 200, logs)
  })

  router.post('/api/tasks/:taskId/processes/:procId/stop', async (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const stopped = await ctx.processManager.stopProcess(task.id, params.procId)
    sendJson(res, 200, stopped)
  })

  router.post('/api/tasks/:taskId/processes/:procId/restart', async (req, res, ctx, params) => {
    if (!assertSafeProcessMutationRequest(req, res, { requireJsonContentType: false })) {
      return
    }
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const body = await readJsonBody(req)
    const opts: { wait_for?: string; wait_port?: boolean; timeout_sec?: number } = {}
    if (body.wait_for !== undefined) {
      if (typeof body.wait_for !== 'string') {
        sendError(res, 400, 'wait_for must be a string')
        return
      }
      opts.wait_for = body.wait_for
    }
    if (body.wait_port !== undefined) {
      if (typeof body.wait_port !== 'boolean') {
        sendError(res, 400, 'wait_port must be a boolean')
        return
      }
      opts.wait_port = body.wait_port
    }
    if (body.timeout_sec !== undefined) {
      const timeout = Number(body.timeout_sec)
      if (!Number.isFinite(timeout) || timeout <= 0) {
        sendError(res, 400, 'timeout_sec must be a positive number')
        return
      }
      opts.timeout_sec = timeout
    }
    const restarted = await ctx.processManager.restartProcess(task.id, params.procId, opts)
    sendJson(res, 200, restarted)
  })

  router.get('/api/tasks/:taskId/processes/:procId', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const proc = ctx.processManager.getTaskProcess(task.id, params.procId)
    if (!proc) {
      sendError(res, 404, 'Process not found')
      return
    }
    sendJson(res, 200, proc)
  })

  router.delete('/api/tasks/:taskId/processes/:procId', async (req, res, ctx, params, parsedUrl) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    let force = parsedUrl.searchParams.get('force') === '1'
    if (!force) {
      const body = await readJsonBody(req)
      if (body.force === true) {
        force = true
      }
    }
    const deleted = await ctx.processManager.deleteProcess(task.id, params.procId, { force })
    if (!deleted) {
      sendError(res, 404, 'Process not found')
      return
    }
    sendJson(res, 200, { deleted: true, id: params.procId })
  })
}
