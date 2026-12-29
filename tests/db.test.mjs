import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDb } from '../server/db.ts'

function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-db-test-'))
  const dbPath = path.join(dir, 'test.sqlite')
  const db = createDb(dbPath)
  try {
    return fn(db, dbPath)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('server/db.ts', () => {
  it('supports project CRUD', () => {
    withTempDb((db) => {
      assert.deepEqual(db.listProjects(), [])

      const p1 = db.createProject({
        name: 'Alpha',
        path: '/tmp/alpha',
        description: 'First project',
      })
      assert.ok(p1.id)
      assert.equal(p1.name, 'Alpha')
      assert.equal(p1.path, '/tmp/alpha')
      assert.equal(p1.description, 'First project')
      assert.ok(p1.created_at)

      assert.deepEqual(db.getProject(p1.id), p1)
      assert.equal(db.getProject('missing'), null)
      assert.equal(db.listProjects().length, 1)

      assert.equal(db.deleteProject(p1.id), true)
      assert.equal(db.deleteProject(p1.id), false)
      assert.deepEqual(db.listProjects(), [])
    })
  })

  it('supports agent CRUD, JSON subscriptions, and case-insensitive uniqueness per project', () => {
    withTempDb((db) => {
      const p1 = db.createProject({ name: 'P1', path: '/tmp/p1' })
      const p2 = db.createProject({ name: 'P2', path: '/tmp/p2' })

      const a1 = db.createAgent({
        project_id: p1.id,
        name: 'Builder',
        role_prompt: 'Build features',
        subscriptions: ['build-needed', 'review-requested', 'build-needed'],
        max_turns: 8,
        max_cost_usd: 1.5,
      })

      assert.deepEqual(a1.subscriptions, ['build-needed', 'review-requested'])
      assert.equal(a1.status, 'idle')
      assert.equal(a1.max_turns, 8)
      assert.equal(a1.max_cost_usd, 1.5)

      assert.deepEqual(db.getAgentByName(p1.id, 'builder'), a1)
      assert.deepEqual(db.getAgentByName(p1.id, 'BUILDER'), a1)

      // Duplicate name (case-insensitive) in the same project fails with 409.
      assert.throws(
        () =>
          db.createAgent({
            project_id: p1.id,
            name: 'builder',
            role_prompt: 'Duplicate',
          }),
        (err) => err.statusCode === 409,
      )

      // Same name in a different project is allowed.
      const a2 = db.createAgent({
        project_id: p2.id,
        name: 'Builder',
        role_prompt: 'Build P2',
      })
      assert.notEqual(a2.id, a1.id)

      const updated = db.updateAgent(a1.id, {
        status: 'paused',
        subscriptions: ['deploy-ready'],
        max_turns: null,
      })
      assert.equal(updated.status, 'paused')
      assert.deepEqual(updated.subscriptions, ['deploy-ready'])
      assert.equal(updated.max_turns, null)
      assert.equal(updated.max_cost_usd, 1.5)

      assert.equal(db.deleteAgent(a2.id), true)
      assert.equal(db.getAgent(a2.id), null)
      assert.equal(db.listAgents(p2.id).length, 0)
    })
  })

  it('filters shared vs per-agent memories and supports upsert', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'MemProj', path: '/tmp/mem' })
      const a1 = db.createAgent({ project_id: p.id, name: 'alice', role_prompt: 'Alice' })
      const a2 = db.createAgent({ project_id: p.id, name: 'bob', role_prompt: 'Bob' })

      const shared = db.createMemory({
        project_id: p.id,
        agent_id: null,
        key: 'conventions',
        content: 'Use strict mode',
      })
      const m1 = db.createMemory({
        project_id: p.id,
        agent_id: a1.id,
        key: 'notes',
        content: 'Alice initial note',
      })
      db.createMemory({
        project_id: p.id,
        agent_id: a2.id,
        key: 'notes',
        content: 'Bob note',
      })

      assert.equal(db.listMemories(p.id).length, 3)
      assert.deepEqual(
        db.listProjectMemories(p.id).map((m) => m.id),
        [shared.id],
      )
      assert.deepEqual(
        db.listAgentMemories(p.id, a1.id).map((m) => m.id),
        [m1.id],
      )

      const upsertedAgent = db.upsertMemory(p.id, a1.id, 'notes', 'Alice updated note')
      assert.equal(upsertedAgent.id, m1.id)
      assert.equal(upsertedAgent.content, 'Alice updated note')

      const upsertedShared = db.upsertMemory(p.id, null, 'conventions', 'Use node:http')
      assert.equal(upsertedShared.id, shared.id)
      assert.equal(upsertedShared.content, 'Use node:http')

      assert.equal(db.listMemories(p.id).length, 3)

      const patched = db.updateMemory(m1.id, { key: 'alice-notes', content: 'Patched' })
      assert.equal(patched.key, 'alice-notes')
      assert.equal(patched.content, 'Patched')

      assert.equal(db.deleteMemory(m1.id), true)
      assert.equal(db.listAgentMemories(p.id, a1.id).length, 0)
    })
  })

  it('round-trips message mentions JSON arrays and respects list limit', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'MsgProj', path: '/tmp/msg' })

      const m1 = db.createMessage({
        project_id: p.id,
        author_type: 'user',
        author_name: 'user',
        body: '@Builder and @Reviewer please check @builder',
        event_type: 'review-requested',
        mentions: ['Builder', 'Reviewer', 'builder'],
        hop_count: 0,
      })
      assert.deepEqual(m1.mentions, ['builder', 'reviewer'])
      assert.equal(m1.event_type, 'review-requested')
      assert.equal(m1.hop_count, 0)

      const m2 = db.createMessage({
        project_id: p.id,
        author_type: 'agent',
        author_name: 'builder',
        body: 'Working on it',
        hop_count: 1,
      })
      const m3 = db.createMessage({
        project_id: p.id,
        author_type: 'agent',
        author_name: 'reviewer',
        body: 'LGTM',
        hop_count: 2,
      })

      assert.deepEqual(db.getMessage(m1.id), m1)
      assert.deepEqual(
        db.listMessages(p.id).map((m) => m.id),
        [m1.id, m2.id, m3.id],
      )
      assert.deepEqual(
        db.listMessages(p.id, 2).map((m) => m.id),
        [m2.id, m3.id],
      )

      // Channel defaults to 'user' and listMessages filters by channel
      assert.equal(m1.channel, 'user')
      const m4 = db.createMessage({
        project_id: p.id,
        author_type: 'agent',
        author_name: 'builder',
        body: '@reviewer handoff',
        channel: 'agents',
        hop_count: 1,
      })
      assert.equal(m4.channel, 'agents')
      assert.deepEqual(
        db.listMessages(p.id, undefined, 'user').map((m) => m.id),
        [m1.id, m2.id, m3.id],
      )
      assert.deepEqual(
        db.listMessages(p.id, undefined, 'agents').map((m) => m.id),
        [m4.id],
      )
      assert.deepEqual(
        db.listMessages(p.id, 1, 'user').map((m) => m.id),
        [m3.id],
      )
    })
  })

  it('persists and resets agents.bob_session_id', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'SessProj', path: '/tmp/sess' })
      const a = db.createAgent({ project_id: p.id, name: 'coder', role_prompt: 'Code' })
      assert.equal(a.bob_session_id, null)

      const withSession = db.updateAgent(a.id, { bob_session_id: 'task-abc-123' })
      assert.equal(withSession.bob_session_id, 'task-abc-123')
      assert.equal(db.getAgent(a.id).bob_session_id, 'task-abc-123')

      const reset = db.updateAgent(a.id, { bob_session_id: null })
      assert.equal(reset.bob_session_id, null)
      assert.equal(db.getAgent(a.id).bob_session_id, null)
    })
  })

  it('supports run CRUD and cascades deletes from project and agent', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'Cascade', path: '/tmp/cascade' })
      const a1 = db.createAgent({ project_id: p.id, name: 'a1', role_prompt: 'One' })
      const a2 = db.createAgent({ project_id: p.id, name: 'a2', role_prompt: 'Two' })

      db.createMemory({ project_id: p.id, agent_id: null, key: 'shared', content: 'Keep' })
      db.createMemory({ project_id: p.id, agent_id: a1.id, key: 'a1-mem', content: 'Drop with a1' })
      db.createMemory({ project_id: p.id, agent_id: a2.id, key: 'a2-mem', content: 'Keep until project drop' })

      const msg = db.createMessage({
        project_id: p.id,
        author_type: 'user',
        author_name: 'user',
        body: 'go',
      })

      const r1 = db.createRun({
        project_id: p.id,
        agent_id: a1.id,
        trigger_message_id: msg.id,
        status: 'queued',
        prompt: 'prompt 1',
      })
      const r2 = db.createRun({
        project_id: p.id,
        agent_id: a2.id,
        status: 'running',
        prompt: 'prompt 2',
      })

      const updatedR1 = db.updateRun(r1.id, {
        status: 'completed',
        output: 'done',
        cost_usd: 0.042,
        finished_at: new Date().toISOString(),
      })
      assert.equal(updatedR1.status, 'completed')
      assert.equal(updatedR1.output, 'done')
      assert.equal(updatedR1.cost_usd, 0.042)
      assert.ok(updatedR1.finished_at)

      // Deleting agent a1 cascades its own memories and runs, keeping shared & a2 data.
      assert.equal(db.deleteAgent(a1.id), true)
      assert.equal(db.getRun(r1.id), null)
      assert.ok(db.getRun(r2.id))
      assert.equal(db.listMemories(p.id).length, 2)
      assert.equal(db.listMessages(p.id).length, 1)

      // Deleting project cascades everything remaining.
      assert.equal(db.deleteProject(p.id), true)
      assert.deepEqual(db.listAgents(p.id), [])
      assert.deepEqual(db.listMemories(p.id), [])
      assert.deepEqual(db.listMessages(p.id), [])
      assert.deepEqual(db.listRuns(p.id), [])
    })
  })

  it('supports tasks CRUD, task_sessions, taskId message filtering, and deleteTask cascade', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'TasksProj', path: '/tmp/tasks' })
      const a1 = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const a2 = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })

      const t1 = db.createTask({
        project_id: p.id,
        title: 'Task One',
        description: 'First task',
        branch_name: 'owlery/task-one-111111',
        worktree_path: '/tmp/wt-1',
      })
      const t2 = db.createTask({
        project_id: p.id,
        title: 'Task Two',
      })

      assert.equal(t1.status, 'open')
      assert.equal(t1.closed_at, null)
      assert.equal(db.listTasks(p.id).length, 2)
      assert.equal(db.listTasks(p.id, 'open').length, 2)

      const updated = db.updateTask(t2.id, {
        status: 'done',
        pr_url: 'https://github.com/acme/repo/pull/9',
        closed_at: new Date().toISOString(),
      })
      assert.equal(updated.status, 'done')
      assert.equal(updated.pr_url, 'https://github.com/acme/repo/pull/9')
      assert.deepEqual(
        db.listTasks(p.id, 'done').map((t) => t.id),
        [t2.id],
      )

      // task_sessions per (task_id, agent_id)
      db.upsertTaskSession(t1.id, a1.id, 'sess-t1-a1')
      db.upsertTaskSession(t1.id, a2.id, 'sess-t1-a2')
      db.upsertTaskSession(t1.id, a1.id, 'sess-t1-a1-v2')
      assert.equal(db.getTaskSession(t1.id, a1.id).bob_session_id, 'sess-t1-a1-v2')
      assert.equal(db.listTaskSessions(t1.id).length, 2)
      assert.equal(db.listProjectTaskSessions(p.id).length, 2)

      assert.equal(db.deleteTaskSession(t1.id, a2.id), true)
      assert.equal(db.getTaskSession(t1.id, a2.id), null)
      assert.equal(db.listTaskSessions(t1.id).length, 1)

      // listMessages taskId filtering: string, null, undefined
      const projMsg = db.createMessage({
        project_id: p.id,
        task_id: null,
        author_type: 'user',
        author_name: 'user',
        body: 'Project-level',
      })
      const t1Msg = db.createMessage({
        project_id: p.id,
        task_id: t1.id,
        author_type: 'user',
        author_name: 'user',
        body: 'Task 1 message',
      })
      const t2Msg = db.createMessage({
        project_id: p.id,
        task_id: t2.id,
        author_type: 'user',
        author_name: 'user',
        body: 'Task 2 message',
      })

      assert.deepEqual(
        db.listMessages(p.id, undefined, undefined, t1.id).map((m) => m.id),
        [t1Msg.id],
      )
      assert.deepEqual(
        db.listMessages(p.id, undefined, undefined, null).map((m) => m.id),
        [projMsg.id],
      )
      assert.deepEqual(
        db.listMessages(p.id).map((m) => m.id),
        [projMsg.id, t1Msg.id, t2Msg.id],
      )

      const runOnT1 = db.createRun({
        project_id: p.id,
        agent_id: a1.id,
        task_id: t1.id,
        status: 'completed',
        prompt: 'work on t1',
      })

      // deleteTask cascades task messages & task_sessions, and clears run.task_id (ON DELETE SET NULL)
      assert.equal(db.deleteTask(t1.id), true)
      assert.equal(db.getTask(t1.id), null)
      assert.deepEqual(db.listTaskSessions(t1.id), [])
      assert.deepEqual(db.listMessages(p.id, undefined, undefined, t1.id), [])
      assert.equal(db.getRun(runOnT1.id).task_id, null)
      assert.equal(db.listMessages(p.id, undefined, undefined, t2.id).length, 1)
    })
  })

  it('supports approvals CRUD, pending-first ordering, decideApproval, and cascades', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'ApprovalProj', path: '/tmp/approval' })
      const a = db.createAgent({ project_id: p.id, name: 'researcher', role_prompt: 'Research' })
      const t = db.createTask({ project_id: p.id, title: 'Cache study' })

      const ap1 = db.createApproval({
        project_id: p.id,
        task_id: t.id,
        agent_id: a.id,
        agent_name: 'researcher',
        title: 'First brief',
        brief: 'Option A looks best',
        next_agent: 'architect',
        next_prompt: 'Draft spec',
        next_event: 'spec',
      })
      const ap2 = db.createApproval({
        project_id: p.id,
        task_id: t.id,
        agent_id: a.id,
        agent_name: 'researcher',
        title: 'Second brief',
        brief: 'Option B comparison',
      })

      assert.equal(ap1.status, 'pending')
      assert.equal(ap1.decision_note, null)
      assert.equal(ap1.decided_at, null)

      // Decide the newer one first; pending ap1 should still sort ahead of approved ap2
      const decided = db.decideApproval(ap2.id, {
        status: 'approved',
        decision_note: 'Approved option B',
      })
      assert.equal(decided.status, 'approved')
      assert.equal(decided.decision_note, 'Approved option B')
      assert.ok(decided.decided_at)

      assert.deepEqual(
        db.listApprovals(p.id).map((row) => row.id),
        [ap1.id, ap2.id],
      )
      assert.deepEqual(
        db.listApprovals(p.id, 'pending').map((row) => row.id),
        [ap1.id],
      )
      assert.deepEqual(
        db.listApprovals(p.id, 'approved').map((row) => row.id),
        [ap2.id],
      )

      // Cascade delete from task removes task-scoped approvals
      db.deleteTask(t.id)
      assert.deepEqual(db.listApprovals(p.id), [])

      // Cascade delete from project removes project-level approvals
      db.createApproval({
        project_id: p.id,
        agent_name: 'researcher',
        title: 'Project-level brief',
        brief: 'Summary',
      })
      assert.equal(db.listApprovals(p.id).length, 1)
      db.deleteProject(p.id)
      assert.deepEqual(db.listApprovals(p.id), [])
    })
  })

  it('defaults allow_mcp to true for researcher and false for other agents, and allows toggling', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'McpProj', path: '/tmp/mcp' })
      const researcher = db.createAgent({
        project_id: p.id,
        name: 'researcher',
        role_prompt: 'Research docs',
      })
      const builder = db.createAgent({
        project_id: p.id,
        name: 'builder',
        role_prompt: 'Build code',
      })
      const customEnabled = db.createAgent({
        project_id: p.id,
        name: 'architect',
        role_prompt: 'Design',
        allow_mcp: true,
      })

      assert.equal(researcher.allow_mcp, true)
      assert.equal(builder.allow_mcp, false)
      assert.equal(customEnabled.allow_mcp, true)

      const toggled = db.updateAgent(researcher.id, { allow_mcp: false })
      assert.equal(toggled?.allow_mcp, false)
      assert.equal(db.getAgent(researcher.id)?.allow_mcp, false)

      const builderOn = db.updateAgent(builder.id, { allow_mcp: true })
      assert.equal(builderOn?.allow_mcp, true)
      assert.equal(db.getAgent(builder.id)?.allow_mcp, true)
    })
  })

  it('round-trips optional source_url on tasks', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'SourceProj', path: '/tmp/source' })

      const tDefault = db.createTask({
        project_id: p.id,
        title: 'No source URL',
      })
      assert.equal(tDefault.source_url, null)
      assert.equal(db.getTask(tDefault.id)?.source_url, null)

      const tWithSource = db.createTask({
        project_id: p.id,
        title: 'From GitHub Issue',
        source_url: 'https://github.com/acme/repo/issues/42',
      })
      assert.equal(tWithSource.source_url, 'https://github.com/acme/repo/issues/42')
      assert.equal(db.getTask(tWithSource.id)?.source_url, 'https://github.com/acme/repo/issues/42')

      const updated = db.updateTask(tDefault.id, {
        source_url: 'https://github.com/acme/repo/pull/101',
      })
      assert.equal(updated?.source_url, 'https://github.com/acme/repo/pull/101')
      assert.equal(db.getTask(tDefault.id)?.source_url, 'https://github.com/acme/repo/pull/101')

      const cleared = db.updateTask(tWithSource.id, { source_url: null })
      assert.equal(cleared?.source_url, null)
      assert.equal(db.getTask(tWithSource.id)?.source_url, null)
    })
  })
})
