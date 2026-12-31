import type { TaskWorkflow, WorkflowStepDef } from '../db.ts'
import {
  ACTIVE_WORKFLOW_STATUSES,
  parseMaxLoops,
  readJsonBody,
  sendError,
  sendJson,
} from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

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
    if (step.type === 'command') {
      const tags: string[] = ['CMD']
      if (step.on_fail === 'send_back') tags.push('auto-loop')
      if (step.timeout_sec !== undefined) tags.push(`${step.timeout_sec}s`)
      lines.push(
        `${idx + 1}. **${step.agent}** \`[${tags.join(', ')}]\` — gate: \`${step.gate}\``,
      )
      if (step.command) {
        lines.push(`   - Command: \`${step.command}\``)
      }
      if (step.instruction && step.instruction.trim()) {
        lines.push(`   - Instruction: ${step.instruction.trim()}`)
      }
      return
    }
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

export function registerWorkflowRoutes(router: Router): void {
  // Workflows (project templates)
  router.get('/api/projects/:id/workflows', (_req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    sendJson(res, 200, ctx.db.listWorkflows(project.id))
  })

  router.post('/api/projects/:id/workflows', async (req, res, ctx, params) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const body = await readJsonBody(req)
    if (typeof body.name !== 'string' || !body.name.trim()) {
      sendError(res, 400, 'name is required')
      return
    }
    const workflow = ctx.db.createWorkflow({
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
    ctx.emit({ type: 'workflow.created', projectId: project.id, payload: workflow })
    sendJson(res, 201, workflow)
  })

  router.patch('/api/workflows/:workflowId', async (req, res, ctx, params) => {
    const body = await readJsonBody(req)
    const updated = ctx.db.updateWorkflow(params.workflowId, {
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
    ctx.emit({ type: 'workflow.updated', projectId: updated.project_id, payload: updated })
    sendJson(res, 200, updated)
  })

  router.delete('/api/workflows/:workflowId', (_req, res, ctx, params) => {
    const existing = ctx.db.getWorkflow(params.workflowId)
    if (!existing) {
      sendError(res, 404, 'Workflow not found')
      return
    }
    ctx.db.deleteWorkflow(existing.id)
    ctx.emit({
      type: 'workflow.deleted',
      projectId: existing.project_id,
      payload: { id: existing.id },
    })
    sendJson(res, 200, { ok: true, id: existing.id })
  })

  // Task Workflows (list all runs for a task, newest first)
  router.get('/api/tasks/:taskId/workflows', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    sendJson(res, 200, ctx.db.listTaskWorkflows(task.id))
  })

  // Task Workflows
  router.get('/api/tasks/:taskId/workflow', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    sendJson(res, 200, ctx.db.getTaskWorkflow(task.id))
  })

  router.post('/api/tasks/:taskId/workflow', async (req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const body = await readJsonBody(req)
    if (task.status === 'done') {
      sendError(res, 409, `Task "${task.title}" is already completed`)
      return
    }
    const existingWf = ctx.db.getTaskWorkflow(task.id)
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
      const template = ctx.db.getWorkflow(body.workflow_id.trim())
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
      const template = ctx.db.createWorkflow({
        project_id: task.project_id,
        name,
        description,
        max_loops: maxLoops,
        max_cost_usd: maxCostUsd,
        steps: stepDefs,
      })
      ctx.emit({ type: 'workflow.created', projectId: task.project_id, payload: template })
      workflowId = template.id
      stepDefs = template.steps
    }

    const taskWorkflow = ctx.db.createTaskWorkflow({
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
      ctx.emit({
        type: 'task_workflow.updated',
        projectId: task.project_id,
        payload: { task_id: task.id, workflow: existingWf },
      })
      sendJson(res, 201, taskWorkflow)
      return
    }

    ctx.emit({ type: 'task_workflow.updated', projectId: task.project_id, payload: taskWorkflow })

    if (body.auto_start === true) {
      const initialPrompt =
        typeof body.initial_prompt === 'string' ? body.initial_prompt : undefined
      const started = ctx.bus.startTaskWorkflow(task.id, initialPrompt)
      sendJson(res, 201, started)
      return
    }

    sendJson(res, 201, taskWorkflow)
  })

  router.delete('/api/tasks/:taskId/workflow', async (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    ctx.bus.cancelTaskWorkflow(task.id, { silent: true })
    await ctx.bus.cancelTaskRuns(task.id)
    ctx.db.deleteTaskWorkflow(task.id)
    ctx.bus.autoResolveWorkflowProposalApprovals(task.id, 'rejected', 'Workflow removed')
    ctx.emit({
      type: 'task_workflow.updated',
      projectId: task.project_id,
      payload: { task_id: task.id, workflow: ctx.db.getTaskWorkflow(task.id) },
    })
    sendJson(res, 200, { ok: true })
  })

  router.post('/api/tasks/:taskId/workflow/propose', async (req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    if (task.status === 'done') {
      sendError(res, 409, `Task "${task.title}" is already completed`)
      return
    }
    const existingWf = ctx.db.getTaskWorkflow(task.id)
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
      let template = ctx.db.getWorkflow(templateRef)
      if (!template || template.project_id !== task.project_id) {
        const lowerRef = templateRef.toLowerCase()
        template =
          ctx.db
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
      const template = ctx.db.createWorkflow({
        project_id: task.project_id,
        name,
        description,
        max_loops: maxLoops,
        max_cost_usd: maxCostUsd,
        steps: stepDefs,
      })
      ctx.emit({ type: 'workflow.created', projectId: task.project_id, payload: template })
      workflowId = template.id
      stepDefs = template.steps
    }

    const initialPromptRaw =
      typeof body.prompt === 'string' && body.prompt.trim()
        ? body.prompt.trim()
        : typeof body.initial_prompt === 'string' && body.initial_prompt.trim()
          ? body.initial_prompt.trim()
          : null

    const taskWorkflow = ctx.db.createTaskWorkflow({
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
          ? ctx.db.getAgent(proposerAgentId)?.name ?? 'engineer'
          : 'engineer'

    const approval = ctx.db.createApproval({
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

    ctx.emit({ type: 'task_workflow.updated', projectId: task.project_id, payload: taskWorkflow })
    ctx.emit({ type: 'approval.created', projectId: task.project_id, payload: approval })

    const notice = ctx.db.createMessage({
      project_id: task.project_id,
      task_id: task.id,
      author_type: 'system',
      author_name: 'owlery',
      body: `Needs your approval: **${approval.title}** (from ${approval.agent_name}). Review in the Needs You inbox.`,
      event_type: null,
      mentions: [],
      hop_count: 0,
    })
    ctx.emit({ type: 'message.created', projectId: task.project_id, payload: notice })

    sendJson(res, 201, { workflow: taskWorkflow, approval })
  })

  router.post('/api/tasks/:taskId/workflow/cancel', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const cancelled = ctx.bus.cancelTaskWorkflow(task.id)
    if (!cancelled) {
      sendError(res, 404, 'No workflow found for this task')
      return
    }
    sendJson(res, 200, cancelled)
  })

  router.post('/api/tasks/:taskId/workflow/start', async (req, res, ctx, params) => {
    const body = await readJsonBody(req)
    const prompt = typeof body.prompt === 'string' ? body.prompt : undefined
    sendJson(res, 200, ctx.bus.startTaskWorkflow(params.taskId, prompt))
  })

  router.post('/api/tasks/:taskId/workflow/pause', async (req, res, ctx, params) => {
    const body = await readJsonBody(req)
    const reason = typeof body.reason === 'string' ? body.reason : undefined
    sendJson(res, 200, ctx.bus.pauseTaskWorkflow(params.taskId, reason))
  })

  router.post('/api/tasks/:taskId/workflow/resume', (_req, res, ctx, params) => {
    sendJson(res, 200, ctx.bus.resumeTaskWorkflow(params.taskId))
  })

  router.post('/api/tasks/:taskId/workflow/advance', async (req, res, ctx, params) => {
    const body = await readJsonBody(req)
    const note = typeof body.note === 'string' ? body.note : undefined
    sendJson(res, 200, ctx.bus.advanceTaskWorkflow(params.taskId, note))
  })

  router.post('/api/tasks/:taskId/workflow/skip', (_req, res, ctx, params) => {
    sendJson(res, 200, ctx.bus.skipTaskWorkflowStep(params.taskId))
  })

  router.post('/api/tasks/:taskId/workflow/send-back', async (req, res, ctx, params) => {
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
    sendJson(res, 200, ctx.bus.sendBackTaskWorkflow(params.taskId, target, body.feedback))
  })

  router.post('/api/tasks/:taskId/workflow/complete', async (req, res, ctx, params) => {
    const body = await readJsonBody(req)
    const summary = typeof body.summary === 'string' ? body.summary : undefined
    sendJson(res, 200, ctx.bus.completeTaskWorkflow(params.taskId, summary))
  })

  router.delete('/api/tasks/:taskId/workflows/:workflowId', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    const wf = ctx.db.getTaskWorkflowById(params.workflowId)
    if (!wf || wf.task_id !== task.id) {
      sendError(res, 404, 'Workflow not found for this task')
      return
    }
    if (wf.status !== 'queued') {
      sendError(res, 409, 'Only queued workflows can be removed from the queue')
      return
    }
    ctx.db.deleteTaskWorkflowById(wf.id)
    ctx.emit({
      type: 'task_workflow.updated',
      projectId: task.project_id,
      payload: { task_id: task.id, workflow: ctx.db.getTaskWorkflow(task.id) },
    })
    sendJson(res, 200, { ok: true })
  })

  router.post('/api/tasks/:taskId/workflows/:workflowId/start', (_req, res, ctx, params) => {
    const task = ctx.db.getTask(params.taskId)
    if (!task) {
      sendError(res, 404, 'Task not found')
      return
    }
    sendJson(res, 200, ctx.bus.startQueuedTaskWorkflow(task.id, params.workflowId))
  })
}
