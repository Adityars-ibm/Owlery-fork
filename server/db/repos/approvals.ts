import crypto from 'node:crypto'
import type {
  Approval,
  ApprovalKind,
  ApprovalStatus,
} from '../../../shared/types/domain.ts'
import type {
  CreateApprovalInput,
  DbContext,
  DecideApprovalInput,
} from '../connection.ts'
import { VALID_APPROVAL_KINDS, makeDbError } from '../connection.ts'
import { toApproval } from '../mappers.ts'

export function createApprovalsRepo(ctx: DbContext) {
  const { getRow, allRows, runSql } = ctx

  // Approvals
  function listApprovals(projectId: string, status?: ApprovalStatus): Approval[] {
    if (status === 'pending' || status === 'approved' || status === 'rejected') {
      return allRows(
        `SELECT * FROM approvals
         WHERE project_id = ? AND status = ?
         ORDER BY created_at DESC, rowid DESC`,
        projectId,
        status,
      ).map(toApproval)
    }
    return allRows(
      `SELECT * FROM approvals
       WHERE project_id = ?
       ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC`,
      projectId,
    ).map(toApproval)
  }

  function getApproval(id: string): Approval | null {
    const row = getRow('SELECT * FROM approvals WHERE id = ?', id)
    return row ? toApproval(row) : null
  }

  function createApproval(input: CreateApprovalInput): Approval {
    const title = input.title.trim()
    const brief = input.brief.trim()
    const agent_name = input.agent_name.trim()
    if (!title) throw makeDbError('Approval title is required', 400)
    if (!brief) throw makeDbError('Approval brief is required', 400)
    if (!agent_name) throw makeDbError('Approval agent_name is required', 400)

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const task_id = input.task_id ?? null
    const agent_id = input.agent_id ?? null
    const kind: ApprovalKind =
      input.kind && VALID_APPROVAL_KINDS.has(input.kind) ? input.kind : 'standard'
    const next_agent = input.next_agent?.replace(/^@+/, '').trim() || null
    const next_prompt = input.next_prompt?.trim() || null
    const next_event = input.next_event?.trim() || null
    const workflow_step_index =
      input.workflow_step_index === undefined || input.workflow_step_index === null
        ? null
        : Number(input.workflow_step_index)
    const payload_json = input.payload_json ?? null
    const status: ApprovalStatus = 'pending'

    runSql(
      `INSERT INTO approvals
        (id, project_id, task_id, agent_id, agent_name, kind, title, brief, next_agent, next_prompt, next_event, workflow_step_index, payload_json, status, decision_note, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      id,
      input.project_id,
      task_id,
      agent_id,
      agent_name,
      kind,
      title,
      brief,
      next_agent,
      next_prompt,
      next_event,
      workflow_step_index,
      payload_json,
      status,
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id,
      agent_id,
      agent_name,
      kind,
      title,
      brief,
      next_agent,
      next_prompt,
      next_event,
      workflow_step_index,
      payload_json,
      status,
      decision_note: null,
      created_at,
      decided_at: null,
    }
  }

  function findPendingGuardrailApproval(taskId: string, kind: ApprovalKind): Approval | null {
    const row = getRow(
      "SELECT * FROM approvals WHERE task_id = ? AND kind = ? AND status = 'pending' LIMIT 1",
      taskId,
      kind,
    )
    return row ? toApproval(row) : null
  }

  function linkApprovalToWorkflowStep(approvalId: string, stepIndex: number): Approval | null {
    if (!Number.isInteger(stepIndex) || stepIndex < 0) {
      throw makeDbError('stepIndex must be a non-negative integer', 400)
    }
    const info = runSql(
      'UPDATE approvals SET workflow_step_index = ? WHERE id = ?',
      stepIndex,
      approvalId,
    )
    if (Number(info.changes) === 0) return null
    return getApproval(approvalId)
  }

  function decideApproval(id: string, input: DecideApprovalInput): Approval | null {
    const existing = getApproval(id)
    if (!existing || existing.status !== 'pending') return null
    const decision_note = input.decision_note?.trim() || null
    const decided_at = new Date().toISOString()

    const info = runSql(
      "UPDATE approvals SET status = ?, decision_note = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
      input.status,
      decision_note,
      decided_at,
      id,
    )
    if (Number(info.changes) === 0) return null
    return {
      ...existing,
      status: input.status,
      decision_note,
      decided_at,
    }
  }

  function resolvePendingWorkflowApprovals(
    taskId: string,
    decisionStatus: 'approved' | 'rejected',
    note?: string | null,
  ): Approval[] {
    const pendingRows = allRows(
      `SELECT * FROM approvals
       WHERE task_id = ? AND workflow_step_index IS NOT NULL AND status = 'pending'
       ORDER BY created_at ASC, rowid ASC`,
      taskId,
    )
    if (pendingRows.length === 0) return []
    const decision_note = note?.trim() || null
    const decided_at = new Date().toISOString()
    runSql(
      `UPDATE approvals
       SET status = ?, decision_note = ?, decided_at = ?
       WHERE task_id = ? AND workflow_step_index IS NOT NULL AND status = 'pending'`,
      decisionStatus,
      decision_note,
      decided_at,
      taskId,
    )
    return pendingRows.map((row) => ({
      ...toApproval(row),
      status: decisionStatus,
      decision_note,
      decided_at,
    }))
  }

  return {
    listApprovals,
    getApproval,
    createApproval,
    findPendingGuardrailApproval,
    linkApprovalToWorkflowStep,
    decideApproval,
    resolvePendingWorkflowApprovals,
  }
}
