import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDb, normalizeWorktreeSetupCommand } from '../server/db.ts'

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
      assert.equal(p1.github_issues_repo, null)
      assert.ok(p1.created_at)

      assert.deepEqual(db.getProject(p1.id), p1)
      assert.equal(db.getProject('missing'), null)
      assert.equal(db.listProjects().length, 1)

      const updated = db.updateProject(p1.id, {
        name: 'Alpha Updated',
        description: 'Updated description',
        github_issues_repo: 'https://github.com/acme/issues-hub.git/',
      })
      assert.ok(updated)
      assert.equal(updated.name, 'Alpha Updated')
      assert.equal(updated.description, 'Updated description')
      assert.equal(updated.github_issues_repo, 'acme/issues-hub')

      const ghe = db.updateProject(p1.id, {
        github_issues_repo: 'https://github.ibm.com/org/tracker.git',
      })
      assert.equal(ghe.github_issues_repo, 'github.ibm.com/org/tracker')

      const cleared = db.updateProject(p1.id, { github_issues_repo: '   ' })
      assert.equal(cleared.github_issues_repo, null)

      assert.throws(
        () => db.updateProject(p1.id, { github_issues_repo: 'not-a-valid-repo' }),
        (err) => err.statusCode === 400,
      )
      assert.equal(db.updateProject('missing', { name: 'Nope' }), null)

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

  it('defaults task orchestrator/budget/wake fields and supports unlimited ceiling', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'OrchDefaults', path: '/tmp/orch-defaults' })
      const t = db.createTask({ project_id: p.id, title: 'Default limits' })

      assert.equal(t.orchestrator_session_id, null)
      assert.equal(t.max_cost_usd, 20.0)
      assert.equal(t.max_consecutive_wakes, 12)
      assert.equal(t.consecutive_wakes, 0)

      const updated = db.updateTask(t.id, {
        orchestrator_session_id: 'orch-sess-1',
        max_cost_usd: null,
        max_consecutive_wakes: 25,
        consecutive_wakes: 3,
      })
      assert.equal(updated.orchestrator_session_id, 'orch-sess-1')
      assert.equal(updated.max_cost_usd, null)
      assert.equal(updated.max_consecutive_wakes, 25)
      assert.equal(updated.consecutive_wakes, 3)

      const fetched = db.getTask(t.id)
      assert.equal(fetched.orchestrator_session_id, 'orch-sess-1')
      assert.equal(fetched.max_cost_usd, null)
      assert.equal(fetched.max_consecutive_wakes, 25)
      assert.equal(fetched.consecutive_wakes, 3)

      assert.throws(
        () => db.updateTask(t.id, { max_consecutive_wakes: 0 }),
        (err) => err.statusCode === 400,
      )
      assert.throws(
        () => db.updateTask(t.id, { max_cost_usd: -1 }),
        (err) => err.statusCode === 400,
      )
    })
  })

  it('supports task_memories CRUD, upsert, key validation, and cascade delete', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'TaskMemProj', path: '/tmp/taskmem' })
      const t1 = db.createTask({ project_id: p.id, title: 'Task 1' })
      const t2 = db.createTask({ project_id: p.id, title: 'Task 2' })

      assert.deepEqual(db.listTaskMemories(t1.id), [])

      const m1 = db.upsertTaskMemory({
        project_id: p.id,
        task_id: t1.id,
        key: 'goal',
        content: 'Fix OAuth on Safari',
        source_type: 'orchestrator',
        source_name: 'orchestrator',
      })
      const m2 = db.upsertTaskMemory({
        project_id: p.id,
        task_id: t1.id,
        key: 'worker:researcher:latest',
        content: 'Status: completed',
        source_type: 'worker',
        source_name: 'researcher',
      })
      db.upsertTaskMemory({
        project_id: p.id,
        task_id: t2.id,
        key: 'goal',
        content: 'Unrelated task',
      })

      assert.equal(m1.source_type, 'orchestrator')
      assert.equal(m2.source_name, 'researcher')
      assert.equal(db.listTaskMemories(t1.id).length, 2)
      assert.equal(db.getTaskMemoryByKey(t1.id, 'goal').id, m1.id)

      // Upsert updates existing row in place
      const updated = db.upsertTaskMemory({
        project_id: p.id,
        task_id: t1.id,
        key: 'goal',
        content: 'Fix OAuth + PKCE on Safari',
        source_type: 'user',
        source_name: 'user',
      })
      assert.equal(updated.id, m1.id)
      assert.equal(updated.content, 'Fix OAuth + PKCE on Safari')
      assert.equal(updated.source_type, 'user')
      assert.equal(db.listTaskMemories(t1.id).length, 2)

      // Rejects invalid keys (slashes, spaces, empty)
      for (const badKey of ['', 'bad/key', 'bad key', 'x'.repeat(129)]) {
        assert.throws(
          () =>
            db.upsertTaskMemory({
              project_id: p.id,
              task_id: t1.id,
              key: badKey,
              content: 'nope',
            }),
          (err) => err.statusCode === 400,
        )
      }

      // Delete by key
      assert.equal(db.deleteTaskMemory(t1.id, 'goal'), true)
      assert.equal(db.deleteTaskMemory(t1.id, 'goal'), false)
      assert.equal(db.getTaskMemoryByKey(t1.id, 'goal'), null)
      assert.equal(db.listTaskMemories(t1.id).length, 1)

      // Cascade on deleteTask does not affect t2
      db.deleteTask(t1.id)
      assert.deepEqual(db.listTaskMemories(t1.id), [])
      assert.equal(db.listTaskMemories(t2.id).length, 1)

      // Cascade on deleteProject removes t2 memories
      db.deleteProject(p.id)
      assert.deepEqual(db.listTaskMemories(t2.id), [])
    })
  })

  it('supports orchestrator_notices FIFO ordering, consumption helpers, and cascade delete', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'NoticeProj', path: '/tmp/notices' })
      const t1 = db.createTask({ project_id: p.id, title: 'Task 1' })
      const t2 = db.createTask({ project_id: p.id, title: 'Task 2' })

      const n1 = db.enqueueOrchestratorNotice({
        project_id: p.id,
        task_id: t1.id,
        kind: 'user_message',
        payload: { body: 'first' },
      })
      const n2 = db.enqueueOrchestratorNotice({
        project_id: p.id,
        task_id: t1.id,
        kind: 'worker_finished',
        payload: { agent: 'researcher', runId: 'r1' },
      })
      const n3 = db.enqueueOrchestratorNotice({
        project_id: p.id,
        task_id: t1.id,
        kind: 'workflow_gate',
        payload: { stepIndex: 0 },
      })
      const nOther = db.enqueueOrchestratorNotice({
        project_id: p.id,
        task_id: t2.id,
        kind: 'approval_decided',
        payload: { status: 'approved' },
      })

      assert.equal(n1.consumed_at, null)
      assert.deepEqual(
        db.listUnconsumedOrchestratorNotices(t1.id).map((n) => n.id),
        [n1.id, n2.id, n3.id],
      )
      assert.deepEqual(db.listTasksWithUnconsumedNotices().sort(), [t1.id, t2.id].sort())

      // Mark first two consumed
      assert.equal(db.markOrchestratorNoticesConsumed([n1.id, n2.id]), 2)
      assert.equal(db.markOrchestratorNoticesConsumed([n1.id]), 0)
      assert.deepEqual(
        db.listUnconsumedOrchestratorNotices(t1.id).map((n) => n.id),
        [n3.id],
      )

      // Consume remaining for task
      assert.equal(db.consumePendingNoticesForTask(t1.id), 1)
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(t1.id), [])
      assert.deepEqual(db.listTasksWithUnconsumedNotices(), [t2.id])

      // Cascade delete from task removes unconsumed notices
      db.deleteTask(t2.id)
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(t2.id), [])
      assert.deepEqual(db.listTasksWithUnconsumedNotices(), [])
      assert.ok(nOther.id)
    })
  })

  it('tracks task_sessions.cumulative_cost_usd accurately across upserts and updates', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'SessCost', path: '/tmp/sesscost' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const t = db.createTask({ project_id: p.id, title: 'Build feature' })

      const s1 = db.upsertTaskSession(t.id, a.id, 'bob-s1')
      assert.equal(s1.cumulative_cost_usd, 0)

      const s2 = db.upsertTaskSession(t.id, a.id, 'bob-s1', 1.25)
      assert.equal(s2.cumulative_cost_usd, 1.25)

      // Omitting cumulativeCostUsd for same session preserves existing value
      const s3 = db.upsertTaskSession(t.id, a.id, 'bob-s1')
      assert.equal(s3.cumulative_cost_usd, 1.25)

      // Direct cost update
      const s4 = db.updateTaskSessionCost(t.id, a.id, 'bob-s1', 2.4)
      assert.equal(s4.cumulative_cost_usd, 2.4)
      assert.equal(db.getTaskSession(t.id, a.id).cumulative_cost_usd, 2.4)

      // Replacing with a new session id without explicit cost resets to 0
      const s5 = db.upsertTaskSession(t.id, a.id, 'bob-s2')
      assert.equal(s5.bob_session_id, 'bob-s2')
      assert.equal(s5.cumulative_cost_usd, 0)
    })
  })

  it('supports nullable runs.agent_id, actor fields, overrides, startup failure reconciliation, and total cost', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'OrchRuns', path: '/tmp/orchruns' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const t = db.createTask({ project_id: p.id, title: 'Task with orch' })

      const orchRun = db.createRun({
        project_id: p.id,
        task_id: t.id,
        agent_id: null,
        actor_type: 'orchestrator',
        actor_name: 'orchestrator',
        status: 'completed',
        prompt: 'decide',
        output: '{"actions":[]}',
        cost_usd: 0.15,
      })
      assert.equal(orchRun.agent_id, null)
      assert.equal(orchRun.actor_type, 'orchestrator')
      assert.equal(orchRun.actor_name, 'orchestrator')

      const workerRun = db.createRun({
        project_id: p.id,
        task_id: t.id,
        agent_id: a.id,
        actor_type: 'agent',
        actor_name: 'builder',
        status: 'running',
        prompt: 'build',
        cost_usd: 0.85,
        max_turns_override: 15,
        max_cost_override_usd: 3.5,
      })
      assert.equal(workerRun.max_turns_override, 15)
      assert.equal(workerRun.max_cost_override_usd, 3.5)

      assert.equal(db.countOrchestratorRunsForTask(t.id), 1)
      assert.ok(Math.abs(db.getTaskTotalCostUsd(t.id) - 1.0) < 1e-9)

      // Deleting agent cascades worker run but leaves orchestrator run intact
      db.deleteAgent(a.id)
      assert.equal(db.getRun(workerRun.id), null)
      assert.ok(db.getRun(orchRun.id))

      // failRunningRunsOnStartup marks running runs as failed
      const stale = db.createRun({
        project_id: p.id,
        task_id: t.id,
        agent_id: null,
        actor_type: 'orchestrator',
        status: 'running',
        prompt: 'in-flight',
      })
      const failed = db.failRunningRunsOnStartup()
      assert.equal(failed.length, 1)
      assert.equal(failed[0].id, stale.id)
      assert.equal(failed[0].status, 'failed')
      assert.match(failed[0].error, /Server restarted/i)
      assert.equal(db.getRun(stale.id).status, 'failed')
      assert.equal(db.getRun(orchRun.id).status, 'completed')
    })
  })

  it('supports guardrail approval kinds and findPendingGuardrailApproval', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'GuardrailProj', path: '/tmp/guardrail' })
      const t = db.createTask({ project_id: p.id, title: 'Guarded task' })

      assert.equal(db.findPendingGuardrailApproval(t.id, 'guardrail_budget'), null)
      const budgetAp = db.createApproval({
        project_id: p.id,
        task_id: t.id,
        agent_id: null,
        agent_name: 'orchestrator',
        kind: 'guardrail_budget',
        title: 'Budget reached',
        brief: 'Raise cap',
      })
      const wakesAp = db.createApproval({
        project_id: p.id,
        task_id: t.id,
        agent_id: null,
        agent_name: 'orchestrator',
        kind: 'guardrail_wakes',
        title: 'Wake cap reached',
        brief: 'Reset wakes',
      })

      assert.equal(budgetAp.kind, 'guardrail_budget')
      assert.equal(budgetAp.agent_id, null)
      assert.equal(db.findPendingGuardrailApproval(t.id, 'guardrail_budget').id, budgetAp.id)
      assert.equal(db.findPendingGuardrailApproval(t.id, 'guardrail_wakes').id, wakesAp.id)

      db.decideApproval(budgetAp.id, { status: 'rejected', decision_note: 'Keep paused' })
      assert.equal(db.findPendingGuardrailApproval(t.id, 'guardrail_budget'), null)
      assert.equal(db.findPendingGuardrailApproval(t.id, 'guardrail_wakes').id, wakesAp.id)
    })
  })

  it('supports final_orchestrator_review, orchestrator gate, and waiting_orchestrator workflow status', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'WfOrch', path: '/tmp/wforch' })
      const t1 = db.createTask({ project_id: p.id, title: 'Task 1' })
      const t2 = db.createTask({ project_id: p.id, title: 'Task 2' })

      const wf = db.createWorkflow({
        project_id: p.id,
        name: 'Feature Flow',
        final_orchestrator_review: true,
        steps: [
          { agent: 'researcher', gate: 'auto' },
          { agent: 'reviewer', gate: 'orchestrator' },
        ],
      })
      assert.equal(wf.final_orchestrator_review, true)
      assert.equal(wf.steps[1].gate, 'orchestrator')

      // Legacy 'lead' gate is rejected
      assert.throws(
        () =>
          db.createWorkflow({
            project_id: p.id,
            name: 'Legacy Lead Flow',
            steps: [{ agent: 'reviewer', gate: 'lead' }],
          }),
        (err) => err.statusCode === 400,
      )

      const tw = db.createTaskWorkflow({
        project_id: p.id,
        task_id: t1.id,
        workflow_id: wf.id,
        name: wf.name,
        final_orchestrator_review: true,
        status: 'waiting_orchestrator',
        steps: [
          { agent: 'researcher', gate: 'auto', status: 'completed', attempts: 1 },
          { agent: 'reviewer', gate: 'orchestrator', status: 'waiting_orchestrator', attempts: 1 },
        ],
      })
      assert.equal(tw.status, 'waiting_orchestrator')
      assert.equal(tw.final_orchestrator_review, true)
      assert.deepEqual(
        db.listWaitingOrchestratorWorkflows().map((w) => w.id),
        [tw.id],
      )
      assert.equal(db.getTaskWorkflow(t1.id).id, tw.id)

      // Unique active index blocks a second active workflow while first is waiting_orchestrator
      assert.throws(
        () =>
          db.createTaskWorkflow({
            project_id: p.id,
            task_id: t1.id,
            name: 'Duplicate',
            steps: [{ agent: 'builder', gate: 'auto' }],
          }),
        (err) => err.statusCode === 409,
      )

      // Another task can have its own workflow cleanly
      const tw2 = db.createTaskWorkflow({
        project_id: p.id,
        task_id: t2.id,
        name: 'Other',
        final_orchestrator_review: false,
        steps: [{ agent: 'builder', gate: 'auto' }],
      })
      assert.equal(tw2.final_orchestrator_review, false)
    })
  })

  it('resetProjectData clears project records safely and isolates other projects', () => {
    withTempDb((db) => {
      assert.equal(db.resetProjectData('nonexistent'), null)

      const p1 = db.createProject({ name: 'ResetMe', path: '/tmp/reset-me' })
      const p2 = db.createProject({ name: 'KeepMe', path: '/tmp/keep-me' })

      const a1 = db.createAgent({
        project_id: p1.id,
        name: 'builder',
        role_prompt: 'Build',
        status: 'running',
        bob_session_id: 'bob-agent-1',
      })
      const a2 = db.createAgent({
        project_id: p2.id,
        name: 'builder',
        role_prompt: 'Build',
        status: 'running',
        bob_session_id: 'bob-agent-2',
      })

      const wf1 = db.createWorkflow({
        project_id: p1.id,
        name: 'Flow 1',
        steps: [{ agent: 'builder', gate: 'auto' }],
      })
      const wf2 = db.createWorkflow({
        project_id: p2.id,
        name: 'Flow 2',
        steps: [{ agent: 'builder', gate: 'auto' }],
      })

      const t1 = db.createTask({ project_id: p1.id, title: 'Task 1' })
      const t2 = db.createTask({ project_id: p2.id, title: 'Task 2' })

      db.createTaskWorkflow({
        project_id: p1.id,
        task_id: t1.id,
        workflow_id: wf1.id,
        name: wf1.name,
        steps: [{ agent: 'builder', gate: 'auto' }],
      })
      db.createTaskWorkflow({
        project_id: p2.id,
        task_id: t2.id,
        workflow_id: wf2.id,
        name: wf2.name,
        steps: [{ agent: 'builder', gate: 'auto' }],
      })

      db.upsertTaskSession(t1.id, a1.id, 'sess-1', 1.2)
      db.upsertTaskSession(t2.id, a2.id, 'sess-2', 2.3)

      db.upsertTaskMemory({ project_id: p1.id, task_id: t1.id, key: 'k1', content: 'v1' })
      db.upsertTaskMemory({ project_id: p2.id, task_id: t2.id, key: 'k2', content: 'v2' })

      db.enqueueOrchestratorNotice({ project_id: p1.id, task_id: t1.id, kind: 'user_message', payload: {} })
      db.enqueueOrchestratorNotice({ project_id: p2.id, task_id: t2.id, kind: 'user_message', payload: {} })

      db.createMessage({ project_id: p1.id, task_id: t1.id, author_type: 'user', author_name: 'you', body: 'hi' })
      db.createMessage({ project_id: p2.id, task_id: t2.id, author_type: 'user', author_name: 'you', body: 'keep' })

      db.createRun({ project_id: p1.id, task_id: t1.id, agent_id: a1.id, status: 'completed', prompt: 'p' })
      db.createRun({ project_id: p2.id, task_id: t2.id, agent_id: a2.id, status: 'completed', prompt: 'p' })

      db.createApproval({ project_id: p1.id, task_id: t1.id, agent_id: a1.id, agent_name: 'builder', title: 'A1', brief: 'b1' })
      db.createApproval({ project_id: p2.id, task_id: t2.id, agent_id: a2.id, agent_name: 'builder', title: 'A2', brief: 'b2' })

      db.createMemory({ project_id: p1.id, key: 'm1', content: 'c1' })
      db.createMemory({ project_id: p2.id, key: 'm2', content: 'c2' })

      // Default reset keeps project, agents, and workflows while clearing activity and sessions
      const res1 = db.resetProjectData(p1.id)
      assert.ok(res1)
      assert.equal(res1.project.id, p1.id)
      assert.deepEqual(res1.deleted, {
        tasks: 1,
        task_workflows: 1,
        task_sessions: 1,
        task_memories: 1,
        orchestrator_notices: 1,
        messages: 1,
        runs: 1,
        approvals: 1,
        memories: 1,
        agents: 0,
        workflows: 0,
      })

      assert.ok(db.getProject(p1.id))
      assert.deepEqual(db.listTasks(p1.id), [])
      assert.deepEqual(db.listMessages(p1.id), [])
      assert.deepEqual(db.listRuns(p1.id), [])
      assert.deepEqual(db.listApprovals(p1.id), [])
      assert.deepEqual(db.listMemories(p1.id), [])
      assert.deepEqual(db.listTaskSessions(t1.id), [])
      assert.deepEqual(db.listTaskMemories(t1.id), [])
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(t1.id), [])
      assert.equal(db.getTaskWorkflow(t1.id), null)

      const resetAgent = db.getAgent(a1.id)
      assert.ok(resetAgent)
      assert.equal(resetAgent.status, 'idle')
      assert.equal(resetAgent.bob_session_id, null)
      assert.equal(db.listWorkflows(p1.id).length, 1)

      // p2 is completely untouched
      assert.equal(db.listTasks(p2.id).length, 1)
      assert.equal(db.listMessages(p2.id).length, 1)
      assert.equal(db.listRuns(p2.id).length, 1)
      assert.equal(db.listApprovals(p2.id).length, 1)
      assert.equal(db.listMemories(p2.id).length, 1)
      assert.equal(db.listTaskSessions(t2.id).length, 1)
      assert.equal(db.listTaskMemories(t2.id).length, 1)
      assert.equal(db.listUnconsumedOrchestratorNotices(t2.id).length, 1)
      assert.ok(db.getTaskWorkflow(t2.id))
      assert.equal(db.getAgent(a2.id).status, 'running')
      assert.equal(db.getAgent(a2.id).bob_session_id, 'bob-agent-2')

      // Reset with includeAgentsAndWorkflows removes agents and workflows while keeping the project
      const res2 = db.resetProjectData(p1.id, { includeAgentsAndWorkflows: true })
      assert.ok(res2)
      assert.equal(res2.deleted.agents, 1)
      assert.equal(res2.deleted.workflows, 1)
      assert.ok(db.getProject(p1.id))
      assert.deepEqual(db.listAgents(p1.id), [])
      assert.deepEqual(db.listWorkflows(p1.id), [])

      // p2 agents and workflows remain intact
      assert.equal(db.listAgents(p2.id).length, 1)
      assert.equal(db.listWorkflows(p2.id).length, 1)
    })
  })

  it('reconcileStaleStateOnStartup atomically cleans up running/queued runs, running agents, and running workflows', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'ReconcileProj', path: '/tmp/reconcile' })
      const runningAgent = db.createAgent({
        project_id: p.id,
        name: 'builder',
        role_prompt: 'Build',
        status: 'running',
      })
      const pausedAgent = db.createAgent({
        project_id: p.id,
        name: 'reviewer',
        role_prompt: 'Review',
        status: 'paused',
      })
      const task = db.createTask({ project_id: p.id, title: 'In-flight task' })

      const runningRun = db.createRun({
        project_id: p.id,
        task_id: task.id,
        agent_id: runningAgent.id,
        status: 'running',
        prompt: 'r1',
      })
      const queuedRun = db.createRun({
        project_id: p.id,
        task_id: task.id,
        agent_id: runningAgent.id,
        status: 'queued',
        prompt: 'r2',
      })
      const completedRun = db.createRun({
        project_id: p.id,
        task_id: task.id,
        agent_id: runningAgent.id,
        status: 'completed',
        prompt: 'r3',
      })

      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Active Flow',
        status: 'running',
        current_step_index: 1,
        steps: [
          { agent: 'researcher', gate: 'auto', status: 'completed', attempts: 1 },
          { agent: 'builder', gate: 'auto', status: 'running', attempts: 1 },
          { agent: 'reviewer', gate: 'approval', status: 'pending', attempts: 0 },
        ],
      })

      const result = db.reconcileStaleStateOnStartup()

      assert.deepEqual(
        result.runs.map((r) => r.id).sort(),
        [runningRun.id, queuedRun.id].sort(),
      )
      for (const r of result.runs) {
        assert.equal(r.status, 'failed')
        assert.match(r.error, /Server restarted/i)
        assert.ok(r.finished_at)
        assert.equal(db.getRun(r.id).status, 'failed')
      }
      assert.equal(db.getRun(completedRun.id).status, 'completed')

      assert.deepEqual(
        result.agents.map((a) => a.id),
        [runningAgent.id],
      )
      assert.equal(result.agents[0].status, 'idle')
      assert.equal(db.getAgent(runningAgent.id).status, 'idle')
      assert.equal(db.getAgent(pausedAgent.id).status, 'paused')

      assert.deepEqual(
        result.workflows.map((w) => w.id),
        [wf.id],
      )
      assert.equal(result.workflows[0].status, 'paused')
      assert.match(result.workflows[0].last_error, /Server restarted/i)
      assert.equal(result.workflows[0].steps[0].status, 'completed')
      assert.equal(result.workflows[0].steps[1].status, 'failed')
      assert.equal(result.workflows[0].steps[2].status, 'pending')

      const persistedWf = db.getTaskWorkflowById(wf.id)
      assert.equal(persistedWf.status, 'paused')
      assert.equal(persistedWf.steps[1].status, 'failed')
    })
  })

  it('guards decideApproval against double-decide, supports linkApprovalToWorkflowStep, and deleteRunsForTask', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'ApprovalGuardProj', path: '/tmp/ap-guard' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const t1 = db.createTask({ project_id: p.id, title: 'Task 1' })
      const t2 = db.createTask({ project_id: p.id, title: 'Task 2' })

      const ap = db.createApproval({
        project_id: p.id,
        task_id: t1.id,
        agent_id: a.id,
        agent_name: 'builder',
        title: 'Needs review',
        brief: 'Brief',
      })
      assert.equal(ap.workflow_step_index, null)

      const linked = db.linkApprovalToWorkflowStep(ap.id, 2)
      assert.equal(linked.workflow_step_index, 2)
      assert.equal(db.getApproval(ap.id).workflow_step_index, 2)
      assert.equal(db.linkApprovalToWorkflowStep('missing-id', 0), null)
      assert.throws(
        () => db.linkApprovalToWorkflowStep(ap.id, -1),
        (err) => err.statusCode === 400,
      )

      const first = db.decideApproval(ap.id, { status: 'approved', decision_note: 'ok' })
      assert.equal(first.status, 'approved')
      assert.equal(first.decision_note, 'ok')

      const second = db.decideApproval(ap.id, { status: 'rejected', decision_note: 'too late' })
      assert.equal(second, null)
      assert.equal(db.getApproval(ap.id).status, 'approved')
      assert.equal(db.getApproval(ap.id).decision_note, 'ok')

      // deleteRunsForTask only removes runs belonging to that task
      const r1 = db.createRun({
        project_id: p.id,
        task_id: t1.id,
        agent_id: a.id,
        status: 'completed',
        prompt: 't1',
      })
      const r2 = db.createRun({
        project_id: p.id,
        task_id: t2.id,
        agent_id: a.id,
        status: 'completed',
        prompt: 't2',
      })
      const rProj = db.createRun({
        project_id: p.id,
        task_id: null,
        agent_id: a.id,
        status: 'completed',
        prompt: 'proj',
      })

      assert.equal(db.deleteRunsForTask(t1.id), 1)
      assert.equal(db.getRun(r1.id), null)
      assert.ok(db.getRun(r2.id))
      assert.ok(db.getRun(rProj.id))
    })
  })

  it('persists and validates projects.github_queue_limit (10..200 or null)', () => {
    withTempDb((db) => {
      const pDefault = db.createProject({ name: 'DefaultLimit', path: '/tmp/default-limit' })
      assert.equal(pDefault.github_queue_limit, null)
      assert.equal(db.getProject(pDefault.id).github_queue_limit, null)

      const pCustom = db.createProject({
        name: 'CustomLimit',
        path: '/tmp/custom-limit',
        github_queue_limit: 120,
      })
      assert.equal(pCustom.github_queue_limit, 120)
      assert.equal(db.getProject(pCustom.id).github_queue_limit, 120)

      const updated = db.updateProject(pCustom.id, { github_queue_limit: 200 })
      assert.equal(updated.github_queue_limit, 200)

      const reset = db.updateProject(pCustom.id, { github_queue_limit: null })
      assert.equal(reset.github_queue_limit, null)

      for (const bad of [9, 201, 0, -10, 50.5, Number.NaN]) {
        assert.throws(
          () => db.createProject({ name: 'Bad', path: '/tmp/bad', github_queue_limit: bad }),
          (err) => err.statusCode === 400,
        )
        assert.throws(
          () => db.updateProject(pDefault.id, { github_queue_limit: bad }),
          (err) => err.statusCode === 400,
        )
      }
    })
  })

  it('returns getLastOrchestratorRunStartedAt for latest completed orchestrator run when sessionId is set', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'OrchCutoff', path: '/tmp/orch-cutoff' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const t = db.createTask({ project_id: p.id, title: 'Cutoff task' })

      assert.equal(db.getLastOrchestratorRunStartedAt(t.id, null), null)
      assert.equal(db.getLastOrchestratorRunStartedAt(t.id, '   '), null)
      assert.equal(db.getLastOrchestratorRunStartedAt(t.id, 'sess-1'), null)

      db.createRun({
        project_id: p.id,
        task_id: t.id,
        agent_id: null,
        actor_type: 'orchestrator',
        actor_name: 'orchestrator',
        status: 'completed',
        prompt: 'turn 1',
        started_at: '2026-01-01T00:00:01.000Z',
        finished_at: '2026-01-01T00:00:05.000Z',
      })
      db.createRun({
        project_id: p.id,
        task_id: t.id,
        agent_id: null,
        actor_type: 'orchestrator',
        actor_name: 'orchestrator',
        status: 'completed',
        prompt: 'turn 2',
        started_at: '2026-01-01T00:01:01.000Z',
        finished_at: '2026-01-01T00:01:05.000Z',
      })
      // Newer failed/running orchestrator and worker runs must be ignored
      db.createRun({
        project_id: p.id,
        task_id: t.id,
        agent_id: null,
        actor_type: 'orchestrator',
        actor_name: 'orchestrator',
        status: 'failed',
        prompt: 'turn 3',
        started_at: '2026-01-01T00:02:01.000Z',
      })
      db.createRun({
        project_id: p.id,
        task_id: t.id,
        agent_id: a.id,
        actor_type: 'agent',
        actor_name: 'builder',
        status: 'completed',
        prompt: 'worker',
        started_at: '2026-01-01T00:03:01.000Z',
      })

      assert.equal(db.getLastOrchestratorRunStartedAt(t.id, null), null)
      assert.equal(db.getLastOrchestratorRunStartedAt(t.id, 'sess-1'), '2026-01-01T00:01:01.000Z')
    })
  })

  it('resolvePendingWorkflowApprovals only resolves pending workflow approvals on the target task', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'ResolveWfAp', path: '/tmp/resolve-wf-ap' })
      const t1 = db.createTask({ project_id: p.id, title: 'Task 1' })
      const t2 = db.createTask({ project_id: p.id, title: 'Task 2' })

      const wfPending = db.createApproval({
        project_id: p.id,
        task_id: t1.id,
        agent_name: 'reviewer',
        title: 'Step 1 approval',
        brief: 'Needs ok',
        workflow_step_index: 0,
      })
      const nonWfPending = db.createApproval({
        project_id: p.id,
        task_id: t1.id,
        agent_name: 'orchestrator',
        title: 'Question',
        brief: 'Should we?',
      })
      const alreadyDecided = db.createApproval({
        project_id: p.id,
        task_id: t1.id,
        agent_name: 'reviewer',
        title: 'Old step approval',
        brief: 'Done',
        workflow_step_index: 1,
      })
      db.decideApproval(alreadyDecided.id, { status: 'approved', decision_note: 'prior' })
      const otherTaskWf = db.createApproval({
        project_id: p.id,
        task_id: t2.id,
        agent_name: 'reviewer',
        title: 'Other task step approval',
        brief: 'Keep pending',
        workflow_step_index: 0,
      })

      const resolved = db.resolvePendingWorkflowApprovals(t1.id, 'rejected', 'Step skipped')
      assert.equal(resolved.length, 1)
      assert.equal(resolved[0].id, wfPending.id)
      assert.equal(resolved[0].status, 'rejected')
      assert.equal(resolved[0].decision_note, 'Step skipped')
      assert.ok(resolved[0].decided_at)

      assert.equal(db.getApproval(wfPending.id).status, 'rejected')
      assert.equal(db.getApproval(nonWfPending.id).status, 'pending')
      assert.equal(db.getApproval(alreadyDecided.id).status, 'approved')
      assert.equal(db.getApproval(alreadyDecided.id).decision_note, 'prior')
      assert.equal(db.getApproval(otherTaskWf.id).status, 'pending')
    })
  })

  it('persists, migrates, and validates projects.worktree_setup_command', () => {
    withTempDb((db) => {
      const pDefault = db.createProject({ name: 'NoSetup', path: '/tmp/no-setup' })
      assert.equal(pDefault.worktree_setup_command, null)
      assert.equal(db.getProject(pDefault.id).worktree_setup_command, null)

      const pWithSetup = db.createProject({
        name: 'WithSetup',
        path: '/tmp/with-setup',
        worktree_setup_command: '  uv sync --frozen  ',
      })
      assert.equal(pWithSetup.worktree_setup_command, 'uv sync --frozen')
      assert.equal(db.getProject(pWithSetup.id).worktree_setup_command, 'uv sync --frozen')

      const preserved = db.updateProject(pWithSetup.id, { description: 'Updated desc' })
      assert.equal(preserved.worktree_setup_command, 'uv sync --frozen')

      const updated = db.updateProject(pWithSetup.id, { worktree_setup_command: 'npm ci' })
      assert.equal(updated.worktree_setup_command, 'npm ci')

      const maxLen = 'x'.repeat(1000)
      const atMax = db.updateProject(pWithSetup.id, { worktree_setup_command: maxLen })
      assert.equal(atMax.worktree_setup_command, maxLen)

      const blankCleared = db.updateProject(pWithSetup.id, { worktree_setup_command: '   ' })
      assert.equal(blankCleared.worktree_setup_command, null)

      const nullCleared = db.updateProject(pWithSetup.id, { worktree_setup_command: null })
      assert.equal(nullCleared.worktree_setup_command, null)

      assert.equal(normalizeWorktreeSetupCommand(null), null)
      assert.equal(normalizeWorktreeSetupCommand(undefined), null)
      assert.equal(normalizeWorktreeSetupCommand('  '), null)
      assert.equal(normalizeWorktreeSetupCommand('  echo hi  '), 'echo hi')

      for (const bad of [123, true, false, {}, ['uv', 'sync'], 'a'.repeat(1001)]) {
        assert.throws(
          () => normalizeWorktreeSetupCommand(bad),
          (err) => err.statusCode === 400,
        )
        assert.throws(
          () => db.createProject({ name: 'Bad', path: '/tmp/bad', worktree_setup_command: bad }),
          (err) => err.statusCode === 400,
        )
        assert.throws(
          () => db.updateProject(pDefault.id, { worktree_setup_command: bad }),
          (err) => err.statusCode === 400,
        )
      }
    })

    // Migration: legacy projects table without worktree_setup_command column.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-db-mig-test-'))
    const legacyDbPath = path.join(dir, 'legacy.sqlite')
    try {
      const legacy = new DatabaseSync(legacyDbPath)
      legacy.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          path TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          github_issues_repo TEXT,
          github_queue_limit INTEGER,
          created_at TEXT NOT NULL
        );
      `)
      legacy
        .prepare(
          'INSERT INTO projects (id, name, path, description, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('legacy-1', 'Legacy', '/tmp/legacy', 'Old schema', new Date().toISOString())
      legacy.close()

      const migrated = createDb(legacyDbPath)
      try {
        const proj = migrated.getProject('legacy-1')
        assert.ok(proj)
        assert.equal(proj.worktree_setup_command, null)
        const updated = migrated.updateProject('legacy-1', { worktree_setup_command: 'uv sync' })
        assert.equal(updated.worktree_setup_command, 'uv sync')
      } finally {
        migrated.close()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports notifications CRUD, dedupe_key idempotency, read/dismiss, and project reset cleanup', () => {
    withTempDb((db) => {
      const p1 = db.createProject({ name: 'NotifP1', path: '/tmp/notif-p1' })
      const p2 = db.createProject({ name: 'NotifP2', path: '/tmp/notif-p2' })
      const t1 = db.createTask({ project_id: p1.id, title: 'Review PR #42' })

      const n1 = db.createNotification({
        project_id: p1.id,
        task_id: t1.id,
        kind: 'pr_merged',
        title: 'PR #42 merged',
        body: 'Ready to Complete & Offboard.',
        dedupe_key: `pr_merged:${t1.id}:42`,
      })
      assert.ok(n1)
      assert.equal(n1.read_at, null)
      assert.equal(n1.dismissed_at, null)

      // Duplicate dedupe_key returns null and does not insert a second row
      const dup = db.createNotification({
        project_id: p1.id,
        task_id: t1.id,
        kind: 'pr_merged',
        title: 'PR #42 merged',
        body: 'Duplicate',
        dedupe_key: `pr_merged:${t1.id}:42`,
      })
      assert.equal(dup, null)

      const n2 = db.createNotification({
        project_id: p1.id,
        task_id: t1.id,
        kind: 'pr_comment',
        title: 'New comment on PR #42',
        body: '@alice: Looks good!',
      })
      assert.ok(n2)

      const n3 = db.createNotification({
        project_id: p2.id,
        task_id: null,
        kind: 'approval_requested',
        title: 'Approve deploy',
        body: 'Need approval',
      })
      assert.ok(n3)

      assert.equal(db.getUnreadNotificationCount(), 3)
      assert.equal(db.getUnreadNotificationCount(p1.id), 2)
      assert.equal(db.getUnreadNotificationCount(p2.id), 1)
      assert.equal(db.listNotifications({ projectId: p1.id }).length, 2)
      assert.equal(db.listNotifications({ unreadOnly: true }).length, 3)

      // Mark single read / unread
      const read1 = db.markNotificationRead(n1.id, true)
      assert.ok(read1?.read_at)
      assert.equal(db.getUnreadNotificationCount(p1.id), 1)

      const unread1 = db.markNotificationRead(n1.id, false)
      assert.equal(unread1?.read_at, null)
      assert.equal(db.getUnreadNotificationCount(p1.id), 2)

      // markTaskNotificationsRead scoped to kinds
      assert.equal(db.markTaskNotificationsRead(t1.id, ['pr_merged', 'pr_closed']), 1)
      assert.ok(db.getNotification(n1.id)?.read_at)
      assert.equal(db.getNotification(n2.id)?.read_at, null)

      // markAllNotificationsRead scoped to p1
      assert.equal(db.markAllNotificationsRead(p1.id), 1)
      assert.equal(db.getUnreadNotificationCount(p1.id), 0)
      assert.equal(db.getUnreadNotificationCount(p2.id), 1)

      // dismissNotification hides from default list
      const dismissed = db.dismissNotification(n2.id)
      assert.ok(dismissed?.dismissed_at)
      assert.equal(db.listNotifications({ projectId: p1.id }).length, 1)
      assert.equal(db.listNotifications({ projectId: p1.id, includeDismissed: true }).length, 2)

      // resetProjectData deletes p1 notifications but leaves p2 intact
      db.resetProjectData(p1.id)
      assert.equal(db.listNotifications({ projectId: p1.id, includeDismissed: true }).length, 0)
      assert.equal(db.listNotifications({ projectId: p2.id }).length, 1)

      // clearNotifications clears remaining
      assert.equal(db.clearNotifications(p2.id), 1)
      assert.equal(db.listNotifications().length, 0)
    })
  })

  it('supports kinds filtering in listNotifications, markAllNotificationsRead, and clearNotifications', () => {
    withTempDb((db) => {
      const p1 = db.createProject({ name: 'KindsP1', path: '/tmp/kinds-p1' })
      const p2 = db.createProject({ name: 'KindsP2', path: '/tmp/kinds-p2' })

      const p1PrMerged = db.createNotification({
        project_id: p1.id,
        kind: 'pr_merged',
        title: 'PR merged in P1',
        body: 'Merged',
      })
      const p1Approval = db.createNotification({
        project_id: p1.id,
        kind: 'approval_requested',
        title: 'Approval in P1',
        body: 'Approve',
      })
      const p1RunDone = db.createNotification({
        project_id: p1.id,
        kind: 'run_completed',
        title: 'Run done in P1',
        body: 'Done',
      })
      const p2PrMerged = db.createNotification({
        project_id: p2.id,
        kind: 'pr_merged',
        title: 'PR merged in P2',
        body: 'Merged',
      })
      const p2RunFailed = db.createNotification({
        project_id: p2.id,
        kind: 'run_failed',
        title: 'Run failed in P2',
        body: 'Failed',
      })

      // listNotifications with kinds filter
      assert.deepEqual(
        db.listNotifications({ kinds: ['pr_merged'] }).map((n) => n.id).sort(),
        [p1PrMerged.id, p2PrMerged.id].sort(),
      )
      assert.deepEqual(
        db.listNotifications({ projectId: p1.id, kinds: ['run_completed', 'run_failed'] }).map((n) => n.id),
        [p1RunDone.id],
      )
      // Empty kinds array behaves like omitted
      assert.equal(db.listNotifications({ kinds: [] }).length, 5)

      // markAllNotificationsRead with projectId + kinds only touches matching project and kinds
      assert.equal(db.markAllNotificationsRead(p1.id, ['pr_merged', 'pr_closed']), 1)
      assert.ok(db.getNotification(p1PrMerged.id)?.read_at)
      assert.equal(db.getNotification(p1Approval.id)?.read_at, null)
      assert.equal(db.getNotification(p1RunDone.id)?.read_at, null)
      assert.equal(db.getNotification(p2PrMerged.id)?.read_at, null)
      assert.equal(db.getNotification(p2RunFailed.id)?.read_at, null)

      // markAllNotificationsRead without projectId + kinds touches all projects for those kinds
      assert.equal(db.markAllNotificationsRead(undefined, ['run_completed', 'run_failed']), 2)
      assert.ok(db.getNotification(p1RunDone.id)?.read_at)
      assert.ok(db.getNotification(p2RunFailed.id)?.read_at)
      assert.equal(db.getNotification(p1Approval.id)?.read_at, null)
      assert.equal(db.getNotification(p2PrMerged.id)?.read_at, null)

      // clearNotifications with projectId + kinds only dismisses matching project and kinds
      assert.equal(db.clearNotifications(p1.id, ['approval_requested']), 1)
      assert.ok(db.getNotification(p1Approval.id)?.dismissed_at)
      assert.ok(db.getNotification(p1Approval.id)?.read_at)
      assert.equal(db.getNotification(p1PrMerged.id)?.dismissed_at, null)
      assert.equal(db.getNotification(p1RunDone.id)?.dismissed_at, null)
      assert.equal(db.getNotification(p2PrMerged.id)?.dismissed_at, null)
      assert.equal(db.getNotification(p2RunFailed.id)?.dismissed_at, null)

      // clearNotifications without projectId + kinds dismisses matching kinds across all projects
      assert.equal(db.clearNotifications(undefined, ['pr_merged']), 2)
      assert.ok(db.getNotification(p1PrMerged.id)?.dismissed_at)
      assert.ok(db.getNotification(p2PrMerged.id)?.dismissed_at)
      assert.ok(db.getNotification(p2PrMerged.id)?.read_at)
      assert.equal(db.getNotification(p1RunDone.id)?.dismissed_at, null)
      assert.equal(db.getNotification(p2RunFailed.id)?.dismissed_at, null)

      // Empty kinds array clears all remaining
      assert.equal(db.clearNotifications(undefined, []), 2)
      assert.equal(db.listNotifications().length, 0)
    })
  })

  it('persists, preserves, resets, and migrates task_sessions.last_pr_head_sha', () => {
    withTempDb((db) => {
      const p = db.createProject({ name: 'SessSha', path: '/tmp/sesssha' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const t = db.createTask({ project_id: p.id, title: 'Track PR SHA' })

      const s1 = db.upsertTaskSession(t.id, a.id, 'bob-s1')
      assert.equal(s1.last_pr_head_sha, null)

      const s2 = db.upsertTaskSession(t.id, a.id, 'bob-s1', 1.25, '  deadbeef01  ')
      assert.equal(s2.last_pr_head_sha, 'deadbeef01')
      assert.equal(db.getTaskSession(t.id, a.id)?.last_pr_head_sha, 'deadbeef01')

      // Omitting lastPrHeadSha for same session preserves existing value
      const s3 = db.upsertTaskSession(t.id, a.id, 'bob-s1')
      assert.equal(s3.last_pr_head_sha, 'deadbeef01')
      assert.equal(s3.cumulative_cost_usd, 1.25)

      // updateTaskSessionCost preserves last_pr_head_sha
      const s4 = db.updateTaskSessionCost(t.id, a.id, 'bob-s1', 2.5)
      assert.equal(s4?.last_pr_head_sha, 'deadbeef01')
      assert.equal(db.getTaskSession(t.id, a.id)?.last_pr_head_sha, 'deadbeef01')

      // Blank string explicitly clears last_pr_head_sha to null
      const s5 = db.upsertTaskSession(t.id, a.id, 'bob-s1', undefined, '   ')
      assert.equal(s5.last_pr_head_sha, null)

      // Set again, then verify replacing bob_session_id resets last_pr_head_sha to null
      db.upsertTaskSession(t.id, a.id, 'bob-s1', undefined, 'cafebabe02')
      const s6 = db.upsertTaskSession(t.id, a.id, 'bob-s2')
      assert.equal(s6.bob_session_id, 'bob-s2')
      assert.equal(s6.last_pr_head_sha, null)
      assert.equal(db.getTaskSession(t.id, a.id)?.last_pr_head_sha, null)

      // Explicit lastPrHeadSha on a new session is written
      const s7 = db.upsertTaskSession(t.id, a.id, 'bob-s3', 0.5, 'newsha03')
      assert.equal(s7.last_pr_head_sha, 'newsha03')
    })

    // Migration: legacy task_sessions table without last_pr_head_sha column
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-db-sha-mig-test-'))
    const legacyDbPath = path.join(dir, 'legacy-sha.sqlite')
    try {
      const legacy = new DatabaseSync(legacyDbPath)
      const now = new Date().toISOString()
      legacy.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          path TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
        CREATE TABLE agents (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          name TEXT NOT NULL,
          role_prompt TEXT NOT NULL,
          subscriptions TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'idle',
          max_turns INTEGER,
          max_cost_usd REAL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          scope TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open',
          created_at TEXT NOT NULL,
          closed_at TEXT
        );
        CREATE TABLE task_sessions (
          task_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          bob_session_id TEXT NOT NULL,
          cumulative_cost_usd REAL NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (task_id, agent_id)
        );
      `)
      legacy.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
        'p-1',
        'Legacy',
        '/tmp/legacy',
        now,
      )
      legacy
        .prepare('INSERT INTO agents (id, project_id, name, role_prompt, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('a-1', 'p-1', 'builder', 'Build', now)
      legacy.prepare('INSERT INTO tasks (id, project_id, title, created_at) VALUES (?, ?, ?, ?)').run(
        't-1',
        'p-1',
        'Old Task',
        now,
      )
      legacy
        .prepare(
          'INSERT INTO task_sessions (task_id, agent_id, bob_session_id, cumulative_cost_usd, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('t-1', 'a-1', 'old-sess', 1.5, now)
      legacy.close()

      const migrated = createDb(legacyDbPath)
      try {
        const sess = migrated.getTaskSession('t-1', 'a-1')
        assert.ok(sess)
        assert.equal(sess.cumulative_cost_usd, 1.5)
        assert.equal(sess.last_pr_head_sha, null)
        const updated = migrated.upsertTaskSession('t-1', 'a-1', 'old-sess', undefined, 'migratedsha')
        assert.equal(updated.last_pr_head_sha, 'migratedsha')
        assert.equal(migrated.getTaskSession('t-1', 'a-1')?.last_pr_head_sha, 'migratedsha')
      } finally {
        migrated.close()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
