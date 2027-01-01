import process from 'node:process'
import type { TaskSession, TaskStatus, TaskWorkflow } from '../db.ts'
import { findLinkedPrForIssue } from '../github.ts'
import { getTaskDiffAsync } from '../diff.ts'
import {
  createTaskWorktreeAsync,
  getWorktreeGitStatusAsync,
  removeTaskWorktreeAsync,
  slugifyTaskTitle,
} from '../worktree.ts'
import {
  ARTIFACT_SANDBOX_CSP,
  MAX_ARTIFACT_BODY_BYTES,
  MAX_ARTIFACT_BYTES,
  buildArtifactDownloadFilename,
  parseOptionalNonNegFloat,
  readJsonBody,
  resolveArtifactContentType,
  sendError,
  sendJson,
} from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

export function registerTaskRoutes(router: Router): void {
  router.get('/api/projects/:id/tasks', (_req, res, ctx, params, parsedUrl) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const rawStatus = parsedUrl.searchParams.get('status')
    let status: TaskStatus | undefined
    if (rawStatus !== null && rawStatus !== '') {
      if (rawStatus !== 'open' && rawStatus !== 'done') {
        sendError(res, 400, 'status must be open or done')
        return
      }
      status = rawStatus
    }
    const tasks = ctx.db.listTasks(project.id, status)
    const allSessions = ctx.db.listProjectTaskSessions(project.id)
    const sessionsByTask = new Map<string, TaskSession[]>()
    for (const s of allSessions) {
      const list = sessionsByTask.get(s.task_id)
      if (list) {
        list.push(s)
      } else {
        sessionsByTask.set(s.task_id, [s])
      }
    }
    const allWorkflows = ctx.db.listProjectTaskWorkflows(project.id)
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
  })

  router.post('/api/projects/:id/tasks', async (req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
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
              ghBin: ctx.ghBin,
              execFn: ctx.ghExecFn,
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
    let task = ctx.db.createTask({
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
        ctx.worktreeRoot,
        requestedBranch,
        { setupCommand: project.worktree_setup_command },
      )
      worktreeSetupError = setupError
      if (worktreePath || branchName || prUrl) {
        task =
          ctx.db.updateTask(task.id, {
            worktree_path: worktreePath,
            branch_name: branchName ?? requestedBranch,
            ...(prUrl ? { pr_url: prUrl } : {}),
          }) ?? task
      }
    } else if (prUrl || requestedBranch) {
      task =
        ctx.db.updateTask(task.id, {
          ...(prUrl ? { pr_url: prUrl } : {}),
          ...(requestedBranch ? { branch_name: requestedBranch } : {}),
        }) ?? task
    }
    const enriched = ctx.enrichTask(task)
    ctx.emit({ type: 'task.created', projectId: project.id, payload: enriched })
    if (worktreeSetupError) {
      const sysMsg = ctx.db.createMessage({
        project_id: project.id,
        task_id: task.id,
        author_type: 'system',
        author_name: 'System',
        body: `Worktree setup command failed: ${worktreeSetupError}`,
        event_type: null,
        mentions: [],
        hop_count: 0,
      })
      ctx.emit({ type: 'message.created', projectId: project.id, payload: sysMsg })
    }
    sendJson(res, 201, enriched)
  })

  router.patch('/api/tasks/:taskId', async (req, res, ctx, params) => {
    const existing = ctx.db.getTask(params.taskId)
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
      await ctx.bus.cancelTaskRuns(existing.id)
      await ctx.processManager.stopTaskProcesses(existing.id)
      const project = ctx.db.getProject(existing.project_id)
      if (project && existing.worktree_path) {
        await removeTaskWorktreeAsync(project.path, existing.worktree_path)
      }
      ctx.db.deleteTaskSessionsForTask(existing.id)
    }
    const updated = ctx.db.updateTask(existing.id, {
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
    const enriched = ctx.enrichTask(updated)
    ctx.emit({ type: 'task.updated', projectId: updated.project_id, payload: enriched })
    if (transitioningToDone) {
      const markedRead = ctx.db.markTaskNotificationsRead(existing.id, ['pr_merged', 'pr_closed'])
      if (markedRead > 0) {
        ctx.emit({
          type: 'notification.bulk_updated',
          projectId: updated.project_id,
          payload: { action: 'read_task', taskId: existing.id },
        })
      }
    }
    sendJson(res, 200, enriched)
  })

  router.delete('/api/tasks/:taskId', async (_req, res, ctx, params) => {
    const existing = ctx.db.getTask(params.taskId)
    if (!existing) {
      sendError(res, 404, 'Task not found')
      return
    }
    await ctx.bus.cancelTaskRuns(existing.id)
    await ctx.processManager.stopTaskProcesses(existing.id, { deleteLogs: true })
    const project = ctx.db.getProject(existing.project_id)
    if (project && existing.worktree_path) {
      await removeTaskWorktreeAsync(project.path, existing.worktree_path)
    }
    ctx.db.deleteRunsForTask(existing.id)
    ctx.db.deleteTask(existing.id)
    ctx.emit({ type: 'task.deleted', projectId: existing.project_id, payload: { id: existing.id } })
    sendJson(res, 200, { ok: true, id: existing.id })
  })

  router.get('/api/tasks/:taskId/git', async (_req, res, ctx, params) => {
    const existing = ctx.db.getTask(params.taskId)
    if (!existing) {
      sendError(res, 404, 'Task not found')
      return
    }
    const project = ctx.db.getProject(existing.project_id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const targetPath = existing.worktree_path || project.path
    sendJson(res, 200, await getWorktreeGitStatusAsync(targetPath))
  })

  router.get('/api/tasks/:taskId/diff', async (_req, res, ctx, params, parsedUrl) => {
    const existing = ctx.db.getTask(params.taskId)
    if (!existing) {
      sendError(res, 404, 'Task not found')
      return
    }
    const rawMode = parsedUrl.searchParams.get('mode')
    let mode: 'branch' | 'working' = 'branch'
    if (rawMode !== null && rawMode !== '') {
      if (rawMode !== 'branch' && rawMode !== 'working') {
        sendError(res, 400, 'mode must be branch or working')
        return
      }
      mode = rawMode
    }
    if (!existing.worktree_path) {
      sendJson(res, 200, {
        available: false,
        reason: 'No worktree created for this task yet.',
        mode,
        worktreePath: null,
        currentBranch: null,
        baseBranch: null,
        totalAdditions: 0,
        totalDeletions: 0,
        truncated: false,
        files: [],
        commits: [],
      })
      return
    }
    sendJson(res, 200, await getTaskDiffAsync(existing.worktree_path, { mode }))
  })

  router.post('/api/tasks/:taskId/complete', async (req, res, ctx, params) => {
    const existing = ctx.db.getTask(params.taskId)
    if (!existing) {
      sendError(res, 404, 'Task not found')
      return
    }
    const project = ctx.db.getProject(existing.project_id)
    const body = await readJsonBody(req)
    await ctx.bus.cancelTaskRuns(existing.id)
    await ctx.processManager.stopTaskProcesses(existing.id)
    if (project && existing.worktree_path) {
      await removeTaskWorktreeAsync(project.path, existing.worktree_path)
    }
    ctx.db.deleteTaskSessionsForTask(existing.id)
    const closed_at = new Date().toISOString()
    const updated = ctx.db.updateTask(existing.id, {
      status: 'done',
      closed_at,
      worktree_path: null,
    })!

    const summary = typeof body.summary === 'string' ? body.summary.trim() : ''
    if (body.saveToMemory === true && summary) {
      const memKey = `task:${slugifyTaskTitle(existing.title)}`
      const memory = ctx.db.upsertMemory(existing.project_id, null, memKey, summary)
      ctx.emit({ type: 'memory.created', projectId: existing.project_id, payload: memory })
    }

    const enriched = ctx.enrichTask(updated)
    ctx.emit({ type: 'task.updated', projectId: updated.project_id, payload: enriched })
    const markedRead = ctx.db.markTaskNotificationsRead(existing.id, ['pr_merged', 'pr_closed'])
    if (markedRead > 0) {
      ctx.emit({
        type: 'notification.bulk_updated',
        projectId: updated.project_id,
        payload: { action: 'read_task', taskId: existing.id },
      })
    }
    sendJson(res, 200, enriched)
  })

  router.delete('/api/tasks/:taskId/sessions/:agentId', (_req, res, ctx, params) => {
    const existing = ctx.db.getTask(params.taskId)
    if (!existing) {
      sendError(res, 404, 'Task not found')
      return
    }
    const deleted = ctx.db.deleteTaskSession(params.taskId, params.agentId)
    if (!deleted) {
      sendError(res, 404, 'Task session not found')
      return
    }
    const enriched = ctx.enrichTask(existing)
    ctx.emit({ type: 'task.updated', projectId: existing.project_id, payload: enriched })
    sendJson(res, 200, { ok: true, task: enriched })
  })

  // Task Artifacts
  router.get('/api/tasks/:taskId/artifacts', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    sendJson(res, 200, ctx.db.listTaskArtifacts(task.id))
  })

  router.post('/api/tasks/:taskId/artifacts', async (req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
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
    const summary = ctx.db.createTaskArtifact({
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
    ctx.emit({
      type: 'task_artifact_created',
      projectId: task.project_id,
      taskId: task.id,
      artifact: summary,
    })
    sendJson(res, 201, summary)
  })

  // Static sub-path registered before :id sibling.
  router.get('/api/tasks/:taskId/artifacts/:id/view', (_req, res, ctx, params, parsedUrl) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const artifact = ctx.db.getTaskArtifact(task.id, params.id)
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
  })

  router.get('/api/tasks/:taskId/artifacts/:id', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const artifact = ctx.db.getTaskArtifact(task.id, params.id)
    if (!artifact) {
      sendError(res, 404, 'Artifact not found')
      return
    }
    sendJson(res, 200, artifact)
  })

  router.delete('/api/tasks/:taskId/artifacts/:id', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const deleted = ctx.db.deleteTaskArtifact(task.id, params.id)
    if (!deleted) {
      sendError(res, 404, 'Artifact not found')
      return
    }
    ctx.emit({
      type: 'task_artifact_deleted',
      projectId: task.project_id,
      taskId: task.id,
      artifactId: params.id,
    })
    sendJson(res, 200, { deleted: true })
  })
}
