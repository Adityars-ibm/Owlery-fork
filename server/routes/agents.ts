import type { AgentStatus } from '../db.ts'
import {
  parseOptionalInt,
  parseOptionalNonNegFloat,
  parseSubscriptions,
  readJsonBody,
  sendError,
  sendJson,
} from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

export function registerAgentRoutes(router: Router): void {
  router.get('/api/projects/:id/agents', (_req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    sendJson(res, 200, ctx.db.listAgents(project.id))
  })

  router.post('/api/projects/:id/agents', async (req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const body = await readJsonBody(req)
    if (typeof body.name !== 'string' || typeof body.role_prompt !== 'string') {
      sendError(res, 400, 'name and role_prompt are required strings')
      return
    }
    const agent = ctx.db.createAgent({
      project_id: project.id,
      name: body.name,
      role_prompt: body.role_prompt,
      subscriptions: parseSubscriptions(body.subscriptions),
      max_turns: parseOptionalInt(body.max_turns, 'max_turns'),
      max_cost_usd: parseOptionalNonNegFloat(body.max_cost_usd, 'max_cost_usd'),
      allow_mcp: typeof body.allow_mcp === 'boolean' ? body.allow_mcp : undefined,
    })
    ctx.emit({ type: 'agent.created', projectId: project.id, payload: agent })
    sendJson(res, 201, agent)
  })

  router.patch('/api/agents/:agentId', async (req, res, ctx, params) => {
    const existing = ctx.db.getAgent(params.agentId)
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
      await ctx.bus.cancelAgentRuns(existing.id)
    }
    const updated = ctx.db.updateAgent(existing.id, {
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
    ctx.emit({ type: 'agent.updated', projectId: updated.project_id, payload: updated })
    sendJson(res, 200, updated)
  })

  router.delete('/api/agents/:agentId', async (_req, res, ctx, params) => {
    const existing = ctx.db.getAgent(params.agentId)
    if (!existing) {
      sendError(res, 404, 'Agent not found')
      return
    }
    await ctx.bus.cancelAgentRuns(existing.id)
    ctx.db.deleteAgent(existing.id)
    ctx.emit({ type: 'agent.deleted', projectId: existing.project_id, payload: { id: existing.id } })
    sendJson(res, 200, { ok: true, id: existing.id })
  })

  router.post('/api/agents/:agentId/wake', async (req, res, ctx, params) => {
    const body = await readJsonBody(req)
    const prompt = typeof body.prompt === 'string' ? body.prompt : null
    const taskId =
      typeof body.task_id === 'string' && body.task_id.trim() ? body.task_id.trim() : null
    const run = ctx.bus.wakeAgent(params.agentId, prompt, taskId)
    sendJson(res, 201, run)
  })
}
