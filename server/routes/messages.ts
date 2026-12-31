import type { MessageAuthorType } from '../db.ts'
import { parseMentions } from '../events.ts'
import { readJsonBody, sendError, sendJson } from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

export function registerMessageRoutes(router: Router): void {
  // Messages
  router.get('/api/projects/:id/messages', (_req, res, ctx, params, parsedUrl) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const limitParam = parsedUrl.searchParams.get('limit')
    const limit = limitParam ? Number(limitParam) : undefined
    const taskId = ctx.parseTaskIdQuery(parsedUrl.searchParams.get('taskId'))
    sendJson(res, 200, ctx.db.listMessages(project.id, limit, taskId))
  })

  router.post('/api/projects/:id/messages', async (req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const body = await readJsonBody(req)
    if (typeof body.body !== 'string' || !body.body.trim()) {
      sendError(res, 400, 'body is required')
      return
    }
    let taskId =
      typeof body.task_id === 'string' && body.task_id.trim() ? body.task_id.trim() : null
    if (taskId) {
      const task = ctx.db.getTask(taskId)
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

    const message = ctx.db.createMessage({
      project_id: project.id,
      task_id: taskId,
      run_id,
      thread_id,
      author_type,
      author_name,
      body: body.body,
      event_type,
      mentions,
      hop_count,
    })
    ctx.emit({ type: 'message.created', projectId: project.id, payload: message })
    const interrupt = body.interrupt === true
    if (taskId) {
      // User messages in open Task Rooms route directly to mentioned agents or primary agent
      const task = ctx.db.getTask(taskId)
      if (author_type === 'user' && task && task.status === 'open') {
        ctx.bus.dispatchMessage(message, undefined, interrupt ? { interrupt: true } : undefined)
      }
    } else {
      ctx.bus.dispatchMessage(message, undefined, interrupt ? { interrupt: true } : undefined)
    }
    sendJson(res, 201, message)
  })

  // Memories
  router.get('/api/projects/:id/memories', (_req, res, ctx, params, parsedUrl) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const rawScope = parsedUrl.searchParams.get('scope')
    const scope = rawScope ? rawScope.trim().toLowerCase() : 'all'
    if (scope !== 'all' && scope !== 'shared' && scope !== 'agent') {
      sendError(res, 400, 'Invalid scope (expected "all", "shared", or "agent")')
      return
    }
    const agentIdFilter = (parsedUrl.searchParams.get('agent_id') ?? '').trim()
    const keyFilter = parsedUrl.searchParams.get('key')
    const qFilter = (parsedUrl.searchParams.get('q') ?? '').trim().toLowerCase()
    let memories = ctx.db.listMemories(project.id)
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
  })

  router.post('/api/projects/:id/memories', async (req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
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
      const agent = ctx.db.getAgent(agentId)
      if (!agent || agent.project_id !== project.id) {
        sendError(res, 404, 'Agent not found in this project')
        return
      }
    }
    const memory = ctx.db.upsertMemory(project.id, agentId, body.key, body.content)
    ctx.emit({ type: 'memory.updated', projectId: project.id, payload: memory })
    sendJson(res, 201, memory)
  })

  router.patch('/api/memories/:memId', async (req, res, ctx, params) => {
    const body = await readJsonBody(req)
    const updated = ctx.db.updateMemory(params.memId, {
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
    ctx.emit({ type: 'memory.updated', projectId: updated.project_id, payload: updated })
    sendJson(res, 200, updated)
  })

  router.delete('/api/memories/:memId', (_req, res, ctx, params) => {
    const existing = ctx.db.getMemory(params.memId)
    if (!existing) {
      sendError(res, 404, 'Memory not found')
      return
    }
    ctx.db.deleteMemory(existing.id)
    ctx.emit({ type: 'memory.deleted', projectId: existing.project_id, payload: { id: existing.id } })
    sendJson(res, 200, { ok: true, id: existing.id })
  })
}
