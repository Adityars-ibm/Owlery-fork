import {
  checkGhAvailableAsync,
  findLinkedPrForIssue,
  listGitHubIssues,
  listGitHubPrs,
} from '../github.ts'
import type { PrStatusSnapshot } from '../github.ts'
import { readJsonBody, sendError, sendJson } from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

export function registerGitHubRoutes(router: Router): void {
  // GitHub Issues & PRs import
  router.get('/api/projects/:id/github/issues/:number/linked-pr', async (_req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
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
    const available = Boolean(ctx.ghExecFn) || (await checkGhAvailableAsync(ctx.ghBin))
    if (!available) {
      sendJson(res, 200, { available: false, pr: null })
      return
    }
    try {
      const pr = await findLinkedPrForIssue(project.path, issueNum, {
        ghBin: ctx.ghBin,
        execFn: ctx.ghExecFn,
      })
      sendJson(res, 200, { available: true, pr })
    } catch (err) {
      sendJson(res, 200, {
        available: true,
        pr: null,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  })

  router.get('/api/projects/:id/github/issues', async (_req, res, ctx, params, parsedUrl) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const available = Boolean(ctx.ghExecFn) || (await checkGhAvailableAsync(ctx.ghBin))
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
        ghBin: ctx.ghBin,
        execFn: ctx.ghExecFn,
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
  })

  router.get('/api/projects/:id/github/prs', async (_req, res, ctx, params, parsedUrl) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const available = Boolean(ctx.ghExecFn) || (await checkGhAvailableAsync(ctx.ghBin))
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
        ghBin: ctx.ghBin,
        execFn: ctx.ghExecFn,
      })
      sendJson(res, 200, { available: true, items })
    } catch (err) {
      sendJson(res, 200, {
        available: true,
        items: [],
        error: err instanceof Error ? err.message : String(err),
      })
    }
  })

  // GitHub Auto-Sync Queue
  router.post('/api/projects/:id/github/queue/refresh', async (_req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const snapshot = await ctx.githubQueueWatcher.getQueue(project.id, { force: true })
    sendJson(res, 200, snapshot)
  })

  router.get('/api/projects/:id/github/queue', async (_req, res, ctx, params, parsedUrl) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const force = parsedUrl.searchParams.get('refresh') === '1'
    const snapshot = await ctx.githubQueueWatcher.getQueue(project.id, { force })
    sendJson(res, 200, snapshot)
  })

  // Project PR Statuses (hydrate open tasks' cached PR statuses)
  router.get('/api/projects/:id/pr-statuses', (_req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const openTasks = ctx.db.listTasks(project.id, 'open')
    const statuses: Record<string, PrStatusSnapshot> = {}
    for (const task of openTasks) {
      const cached = ctx.prWatcher.getCachedStatus(task.id)
      if (cached) {
        statuses[task.id] = cached
      }
    }
    sendJson(res, 200, statuses)
  })

  // Task PR Status
  router.post('/api/tasks/:taskId/pr-status/refresh', async (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const snapshot = await ctx.prWatcher.refreshTask(task.id)
    sendJson(res, 200, snapshot)
  })

  router.get('/api/tasks/:taskId/pr-status', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    sendJson(res, 200, ctx.prWatcher.getCachedStatus(task.id))
  })

  router.post('/api/tasks/:taskId/pr-comments-seen', async (req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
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
    const updated = ctx.db.markTaskPrCommentsSeen(task.id, requestedSeenAt)
    if (!updated) {
      sendError(res, 404, 'Task not found')
      return
    }
    if (updated.pr_comments_seen_at) {
      ctx.prWatcher.markCommentsSeen(task.id, updated.pr_comments_seen_at)
    }
    const enriched = ctx.enrichTask(updated)
    ctx.emit({ type: 'task.updated', projectId: updated.project_id, payload: enriched })
    sendJson(res, 200, { ok: true, pr_comments_seen_at: updated.pr_comments_seen_at })
  })
}
