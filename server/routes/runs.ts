import { sendError, sendJson } from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

export function registerRunRoutes(router: Router): void {
  // Runs
  router.get('/api/projects/:id/runs', (_req, res, ctx, params, parsedUrl) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const taskId = ctx.parseTaskIdQuery(parsedUrl.searchParams.get('taskId'))
    const summaryOnly = parsedUrl.searchParams.get('summary') === '1'
    sendJson(
      res,
      200,
      summaryOnly ? ctx.db.listRunSummaries(project.id, taskId) : ctx.db.listRuns(project.id, taskId),
    )
  })

  router.get('/api/runs/:runId', (_req, res, ctx, params) => {
    const run = ctx.db.getRun(params.runId)
    if (!run) {
      sendError(res, 404, 'Run not found')
      return
    }
    sendJson(res, 200, run)
  })

  router.post('/api/runs/:runId/cancel', (_req, res, ctx, params) => {
    const updated = ctx.bus.cancelRun(params.runId)
    if (!updated) {
      sendError(res, 404, 'Run not found')
      return
    }
    sendJson(res, 200, updated)
  })

  router.post('/api/runs/:runId/retry', (_req, res, ctx, params) => {
    const retried = ctx.bus.retryRun(params.runId)
    sendJson(res, 201, retried)
  })
}
