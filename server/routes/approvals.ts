import type { ApprovalStatus } from '../db.ts'
import { parseMentions } from '../events.ts'
import { readJsonBody, sendError, sendJson } from '../http/helpers.ts'
import type { Router } from '../http/router.ts'

export function registerApprovalRoutes(router: Router): void {
  // Approvals (Needs You inbox)
  router.get('/api/projects/:id/approvals', (_req, res, ctx, params, parsedUrl) => {
    const project = ctx.db.getProject(params.id)
    if (!project) {
      sendError(res, 404, 'Project not found')
      return
    }
    const rawStatus = parsedUrl.searchParams.get('status')
    let status: ApprovalStatus | undefined
    if (rawStatus !== null && rawStatus !== '') {
      if (rawStatus !== 'pending' && rawStatus !== 'approved' && rawStatus !== 'rejected') {
        sendError(res, 400, 'status must be pending, approved, or rejected')
        return
      }
      status = rawStatus
    }
    sendJson(res, 200, ctx.db.listApprovals(project.id, status))
  })

  router.post('/api/projects/:id/approvals', async (req, res, ctx, params) => {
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
    if (typeof body.brief !== 'string' || !body.brief.trim()) {
      sendError(res, 400, 'brief is required')
      return
    }
    const taskId =
      typeof body.task_id === 'string' && body.task_id.trim() ? body.task_id.trim() : null
    if (taskId) {
      const task = ctx.db.getTask(taskId)
      if (!task || task.project_id !== project.id) {
        sendError(res, 404, 'Task not found in this project')
        return
      }
    }
    const agentId =
      typeof body.agent_id === 'string' && body.agent_id.trim() ? body.agent_id.trim() : null
    const resolvedAgent = agentId ? ctx.db.getAgent(agentId) : null
    const agentName =
      typeof body.agent_name === 'string' && body.agent_name.trim()
        ? body.agent_name.trim()
        : resolvedAgent?.name ?? 'agent'

    const approval = ctx.db.createApproval({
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
    ctx.emit({ type: 'approval.created', projectId: project.id, payload: approval })

    const notice = ctx.db.createMessage({
      project_id: project.id,
      task_id: approval.task_id,
      author_type: 'system',
      author_name: 'owlery',
      body: `Needs your approval: **${approval.title}** (from ${approval.agent_name}). Review in the Needs You inbox.`,
      event_type: null,
      mentions: [],
      hop_count: 0,
    })
    ctx.emit({ type: 'message.created', projectId: project.id, payload: notice })

    sendJson(res, 201, approval)
  })

  router.post('/api/approvals/:approvalId/decide', async (req, res, ctx, params) => {
    const body = await readJsonBody(req)
    const existing = ctx.db.getApproval(params.approvalId)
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
      const task = ctx.db.getTask(existing.task_id)
      if (!task || task.status === 'done') {
        sendError(res, 409, 'Task is already completed or deleted')
        return
      }
      const wf = ctx.db.getTaskWorkflow(existing.task_id)
      if (!wf || wf.status !== 'idle') {
        sendError(res, 409, 'Proposed workflow is no longer idle')
        return
      }
    }

    let guardrailBudgetUpdate: number | null | undefined
    if (isGuardrailApproval && existing.task_id && effectiveDecision === 'approved') {
      const task = ctx.db.getTask(existing.task_id)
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
        const currentSpend = ctx.db.getTaskTotalCostUsd(task.id)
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
      const wf = ctx.db.getTaskWorkflow(existing.task_id)
      const task = ctx.db.getTask(existing.task_id)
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

    const updated = ctx.db.decideApproval(existing.id, {
      status: effectiveDecision,
      decision_note: trimmedNote || null,
    })
    if (!updated) {
      const latest = ctx.db.getApproval(existing.id)
      sendError(res, 409, `Approval is already ${latest?.status ?? 'decided'}`)
      return
    }
    ctx.emit({ type: 'approval.updated', projectId: updated.project_id, payload: updated })

    if (
      existing.task_id &&
      existing.agent_name === 'github' &&
      existing.title.startsWith('Changes requested on ') &&
      (effectiveDecision === 'approved' || effectiveDecision === 'rejected')
    ) {
      const updatedTask = ctx.db.markTaskPrCommentsSeen(existing.task_id, new Date().toISOString())
      if (updatedTask) {
        if (updatedTask.pr_comments_seen_at) {
          ctx.prWatcher.markCommentsSeen(existing.task_id, updatedTask.pr_comments_seen_at)
        }
        ctx.emit({
          type: 'task.updated',
          projectId: updatedTask.project_id,
          payload: ctx.enrichTask(updatedTask),
        })
      }
    }

    if (isGuardrailApproval && existing.task_id && body.decision === 'approved') {
      const updatedTask = ctx.db.updateTask(existing.task_id, {
        max_cost_usd: guardrailBudgetUpdate ?? null,
      })
      if (updatedTask) {
        ctx.emit({ type: 'task.updated', projectId: updatedTask.project_id, payload: ctx.enrichTask(updatedTask) })
      }
    }

    let message
    if (isWorkflowProposal && existing.task_id) {
      if (action === 'dismiss' || effectiveDecision === 'rejected') {
        const wf = ctx.db.getTaskWorkflow(existing.task_id)
        if (wf && wf.status === 'idle') {
          ctx.db.deleteTaskWorkflow(existing.task_id)
          ctx.emit({
            type: 'task_workflow.updated',
            projectId: existing.project_id,
            payload: { task_id: existing.task_id, workflow: ctx.db.getTaskWorkflow(existing.task_id) },
          })
        }
        const noteSuffix = trimmedNote ? `: ${trimmedNote}` : '.'
        const isDismiss = action === 'dismiss'
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: isDismiss || !trimmedNote ? 'system' : 'user',
          author_name: isDismiss || !trimmedNote ? 'owlery' : 'user',
          body: isDismiss
            ? `Dismissed "${existing.title}"${trimmedNote ? ` — ${trimmedNote}` : ''}`
            : trimmedNote
              ? `Rejected "${existing.title}"${noteSuffix}`
              : `Rejected "${existing.title}".`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })

        if (!isDismiss && trimmedNote) {
          const targetName = existing.agent_name?.replace(/^@+/, '').trim() || ''
          const targetAgent =
            (targetName ? ctx.db.getAgentByName(existing.project_id, targetName) : null) ??
            (existing.agent_id ? ctx.db.getAgent(existing.agent_id) : null)
          if (targetAgent && targetAgent.status !== 'paused') {
            const feedbackPrompt = [
              `Workflow proposal rejected: "${existing.title}".`,
              `User feedback: ${trimmedNote}`,
              existing.brief ? `### Proposed Workflow\n${existing.brief}` : '',
            ]
              .filter(Boolean)
              .join('\n\n')
            try {
              ctx.bus.wakeAgent(targetAgent.id, feedbackPrompt, existing.task_id)
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err)
              const noticeMsg = ctx.db.createMessage({
                project_id: existing.project_id,
                task_id: existing.task_id,
                author_type: 'system',
                author_name: 'owlery',
                body: `Could not wake @${targetAgent.name} for "${existing.title}" (${reason}).`,
                event_type: null,
                mentions: [],
                hop_count: 0,
              })
              ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
            }
          }
        }
      } else {
        const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'user',
          author_name: 'user',
          body: `Approved "${existing.title}" — starting workflow.${noteSuffix}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        ctx.bus.startTaskWorkflow(existing.task_id, existing.next_prompt ?? undefined)
      }
    } else if (isGuardrailApproval && existing.task_id) {
      if (body.decision === 'approved') {
        const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
        const detail =
          body.unlimited === true
            ? ' (switched to unlimited budget)'
            : ` (raised ceiling to ${Number(body.new_max_cost_usd).toFixed(2)} Bobcoins)`
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'user',
          author_name: 'user',
          body: `Approved "${existing.title}"${detail}${noteSuffix}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        const wf = ctx.db.getTaskWorkflow(existing.task_id)
        const workflowPausedForBudget =
          wf !== null &&
          wf.status === 'paused' &&
          typeof wf.last_error === 'string' &&
          wf.last_error.toLowerCase().includes('budget')
        if (workflowPausedForBudget) {
          ctx.bus.resumeTaskWorkflow(existing.task_id)
        }
      } else {
        // Rejecting a budget guardrail keeps dispatch paused
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'system',
          author_name: 'owlery',
          body: `Rejected "${existing.title}". Dispatch remains paused.`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
      }
    } else if (isWorkflowApproval && existing.task_id && existing.workflow_step_index !== null) {
      if (workflowIsStale) {
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'system',
          author_name: 'owlery',
          body: `Dismissed stale approval "${existing.title}".`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
      } else if (action === 'skip') {
        const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'user',
          author_name: 'user',
          body: `Skipped step on "${existing.title}"${noteSuffix}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        ctx.bus.skipTaskWorkflowStep(existing.task_id)
      } else if (action === 'dismiss') {
        const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'system',
          author_name: 'owlery',
          body: `Dismissed "${existing.title}"${noteSuffix}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        ctx.bus.pauseTaskWorkflow(existing.task_id, trimmedNote || 'Approval dismissed')
      } else if (effectiveDecision === 'approved') {
        const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'user',
          author_name: 'user',
          body: `Approved "${existing.title}"${noteSuffix}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        ctx.bus.advanceTaskWorkflow(existing.task_id, trimmedNote || undefined)
      } else if (trimmedNote) {
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'user',
          author_name: 'user',
          body: `Changes requested on "${existing.title}": ${trimmedNote}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        ctx.bus.sendBackTaskWorkflow(existing.task_id, existing.workflow_step_index, trimmedNote)
      } else {
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'system',
          author_name: 'owlery',
          body: `Rejected "${existing.title}".`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
        ctx.bus.pauseTaskWorkflow(existing.task_id, 'Approval rejected')
      }
    } else if (existing.task_id) {
      // Non-workflow Task Room approvals resume next_agent ?? agent_name directly
      const resolveApprovalTarget = () => {
        const targetName = existing.next_agent?.replace(/^@+/, '').trim() || existing.agent_name
        const byName = targetName ? ctx.db.getAgentByName(existing.project_id, targetName) : null
        if (byName) return { agent: byName, label: byName.name }
        if (!existing.next_agent && existing.agent_id) {
          const byId = ctx.db.getAgent(existing.agent_id)
          if (byId) return { agent: byId, label: byId.name }
        }
        return { agent: null, label: targetName || 'agent' }
      }

      if (action === 'dismiss') {
        const noteSuffix = trimmedNote ? ` — ${trimmedNote}` : ''
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'system',
          author_name: 'owlery',
          body: `Dismissed "${existing.title}"${noteSuffix}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
      } else if (effectiveDecision === 'approved') {
        const noteSuffix = trimmedNote ? `\n\nUser note: ${trimmedNote}` : ''
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'user',
          author_name: 'user',
          body: `Approved "${existing.title}"${noteSuffix}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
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
            ctx.bus.wakeAgent(targetAgent.id, directPrompt, existing.task_id)
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            const noticeMsg = ctx.db.createMessage({
              project_id: existing.project_id,
              task_id: existing.task_id,
              author_type: 'system',
              author_name: 'owlery',
              body: `Could not wake @${targetLabel} for "${existing.title}" (${reason}).`,
              event_type: null,
              mentions: [],
              hop_count: 0,
            })
            ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
          }
        } else {
          const noticeMsg = ctx.db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'system',
            author_name: 'owlery',
            body: `Could not wake @${targetLabel} for "${existing.title}" (${!targetAgent ? 'agent not found' : 'agent is paused'}).`,
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
        }
      } else if (trimmedNote) {
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'user',
          author_name: 'user',
          body: `Changes requested on "${existing.title}": ${trimmedNote}`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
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
            ctx.bus.wakeAgent(targetAgent.id, feedbackPrompt, existing.task_id)
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            const noticeMsg = ctx.db.createMessage({
              project_id: existing.project_id,
              task_id: existing.task_id,
              author_type: 'system',
              author_name: 'owlery',
              body: `Could not wake @${targetLabel} for "${existing.title}" (${reason}).`,
              event_type: null,
              mentions: [],
              hop_count: 0,
            })
            ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
          }
        } else {
          const noticeMsg = ctx.db.createMessage({
            project_id: existing.project_id,
            task_id: existing.task_id,
            author_type: 'system',
            author_name: 'owlery',
            body: `Could not wake @${targetLabel} for "${existing.title}" (${!targetAgent ? 'agent not found' : 'agent is paused'}).`,
            event_type: null,
            mentions: [],
            hop_count: 0,
          })
          ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: noticeMsg })
        }
      } else {
        message = ctx.db.createMessage({
          project_id: existing.project_id,
          task_id: existing.task_id,
          author_type: 'system',
          author_name: 'owlery',
          body: `Rejected "${existing.title}".`,
          event_type: null,
          mentions: [],
          hop_count: 0,
        })
        ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
      }
    } else if (body.decision === 'approved') {
      const target = existing.next_agent?.replace(/^@+/, '').trim() || existing.agent_name
      const noteBlock = trimmedNote ? `\n\nUser note: ${trimmedNote}` : ''
      const msgBody = existing.next_agent
        ? `Approved "${existing.title}" — @${target} ${existing.next_prompt || 'Please proceed based on the approved brief.'}${noteBlock}\n\n### Approved Brief (from ${existing.agent_name})\n${existing.brief}`
        : `Approved "${existing.title}" — @${target} Please proceed.${noteBlock}`

      message = ctx.db.createMessage({
        project_id: existing.project_id,
        task_id: existing.task_id,
        author_type: 'user',
        author_name: 'user',
        body: msgBody,
        event_type: existing.next_event ?? null,
        mentions: parseMentions(msgBody),
        hop_count: 0,
      })
      ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
      ctx.bus.dispatchMessage(message)
    } else if (trimmedNote) {
      const msgBody = `Changes requested on "${existing.title}" — @${existing.agent_name} ${trimmedNote}`
      message = ctx.db.createMessage({
        project_id: existing.project_id,
        task_id: existing.task_id,
        author_type: 'user',
        author_name: 'user',
        body: msgBody,
        event_type: null,
        mentions: parseMentions(msgBody),
        hop_count: 0,
      })
      ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
      ctx.bus.dispatchMessage(message)
    } else {
      message = ctx.db.createMessage({
        project_id: existing.project_id,
        task_id: existing.task_id,
        author_type: 'system',
        author_name: 'owlery',
        body: `Rejected "${existing.title}".`,
        event_type: null,
        mentions: [],
        hop_count: 0,
      })
      ctx.emit({ type: 'message.created', projectId: existing.project_id, payload: message })
    }

    sendJson(res, 200, { approval: updated, message })
  })
}
