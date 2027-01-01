import {
  normalizeCiAutoFixEnabled,
  normalizeCiAutoFixMaxAttempts,
  normalizeCiLogCommand,
} from '../db.ts'
import { discoverSkills } from '../skills.ts'
import { removeTaskWorktreeAsync } from '../worktree.ts'
import {
  parseOptionalGitHubQueueLimit,
  parseOptionalWorktreeSetupCommand,
  readJsonBody,
  sendError,
  sendJson,
} from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

export function registerProjectRoutes(router: Router): void {
  router.get('/api/projects', (_req, res, ctx) => {
    sendJson(res, 200, ctx.db.listProjects())
  })

  router.get('/api/projects/:id/skills', (_req, res, ctx, params, parsedUrl) => {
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
    sendJson(res, 200, discoverSkills({ workspacePath }))
  })

  router.post('/api/projects', async (req, res, ctx) => {
    const body = await readJsonBody(req)
    if (typeof body.name !== 'string' || typeof body.path !== 'string') {
      sendError(res, 400, 'name and path are required strings')
      return
    }
    const project = ctx.db.createProject({
      name: body.name,
      path: body.path,
      description: typeof body.description === 'string' ? body.description : '',
      github_issues_repo:
        body.github_issues_repo === null || typeof body.github_issues_repo === 'string'
          ? body.github_issues_repo
          : undefined,
      github_queue_limit: parseOptionalGitHubQueueLimit(body.github_queue_limit),
      worktree_setup_command: parseOptionalWorktreeSetupCommand(body.worktree_setup_command),
      ci_auto_fix_enabled:
        body.ci_auto_fix_enabled !== undefined
          ? normalizeCiAutoFixEnabled(body.ci_auto_fix_enabled)
          : undefined,
      ci_auto_fix_max_attempts:
        body.ci_auto_fix_max_attempts !== undefined
          ? normalizeCiAutoFixMaxAttempts(body.ci_auto_fix_max_attempts)
          : undefined,
      ci_log_command:
        body.ci_log_command !== undefined ? normalizeCiLogCommand(body.ci_log_command) : undefined,
    })
    ctx.emit({ type: 'project.created', projectId: project.id, payload: project })
    sendJson(res, 201, project)
  })

  router.patch('/api/projects/:id', async (req, res, ctx, params) => {
    const existing = ctx.db.getProject(params.id)
    if (!existing) {
      sendError(res, 404, 'Project not found')
      return
    }
    const body = await readJsonBody(req)
    const updated = ctx.db.updateProject(params.id, {
      name: typeof body.name === 'string' ? body.name : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      github_issues_repo:
        body.github_issues_repo === null || typeof body.github_issues_repo === 'string'
          ? body.github_issues_repo
          : undefined,
      github_queue_limit: parseOptionalGitHubQueueLimit(body.github_queue_limit),
      worktree_setup_command: parseOptionalWorktreeSetupCommand(body.worktree_setup_command),
      ci_auto_fix_enabled:
        body.ci_auto_fix_enabled !== undefined
          ? normalizeCiAutoFixEnabled(body.ci_auto_fix_enabled)
          : undefined,
      ci_auto_fix_max_attempts:
        body.ci_auto_fix_max_attempts !== undefined
          ? normalizeCiAutoFixMaxAttempts(body.ci_auto_fix_max_attempts)
          : undefined,
      ci_log_command:
        body.ci_log_command !== undefined ? normalizeCiLogCommand(body.ci_log_command) : undefined,
    })
    if (!updated) {
      sendError(res, 404, 'Project not found')
      return
    }
    if (
      updated.github_queue_limit !== existing.github_queue_limit ||
      updated.github_issues_repo !== existing.github_issues_repo
    ) {
      ctx.githubQueueWatcher.invalidateProject(updated.id, { refresh: true })
    }
    ctx.emit({ type: 'project.updated', projectId: updated.id, payload: updated })
    sendJson(res, 200, updated)
  })

  router.delete('/api/projects/:id', async (_req, res, ctx, params) => {
    const existing = ctx.db.getProject(params.id)
    if (!existing) {
      sendError(res, 404, 'Project not found')
      return
    }
    await ctx.bus.cancelProjectRuns(existing.id)
    await ctx.processManager.stopProjectProcesses(existing.id, { deleteLogs: true })
    for (const task of ctx.db.listTasks(existing.id)) {
      if (task.worktree_path) {
        await removeTaskWorktreeAsync(existing.path, task.worktree_path)
      }
    }
    ctx.db.deleteProject(existing.id)
    ctx.emit({ type: 'project.deleted', projectId: existing.id })
    sendJson(res, 200, { ok: true, id: existing.id })
  })

  router.post('/api/projects/:id/reset', async (req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const body = await readJsonBody(req)
    const includeAgentsAndWorkflows = Boolean(body.includeAgentsAndWorkflows)
    await ctx.bus.cancelProjectRuns(project.id)
    await ctx.processManager.stopProjectProcesses(project.id, { deleteLogs: true })
    for (const task of ctx.db.listTasks(project.id)) {
      if (task.worktree_path) {
        await removeTaskWorktreeAsync(project.path, task.worktree_path)
      }
    }
    const result = ctx.db.resetProjectData(project.id, { includeAgentsAndWorkflows })
    if (!result) {
      sendError(res, 404, 'Project not found')
      return
    }
    ctx.emit({
      type: 'project.reset',
      projectId: project.id,
      payload: {
        id: project.id,
        includeAgentsAndWorkflows,
        deleted: result.deleted,
      },
    })
    sendJson(res, 200, { ok: true, project: result.project, deleted: result.deleted })
  })
}
