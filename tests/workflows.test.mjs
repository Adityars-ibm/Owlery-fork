import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { buildContinuationPrompt, buildPrompt, createBobRunner } from '../server/bob.ts'
import { createDb } from '../server/db.ts'
import { createEventBus } from '../server/events.ts'
import { startServer } from '../server/index.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.resolve(__dirname, '../server/owlery-cli.mjs')

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-workflows-test-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

async function apiJson(baseUrl, method, route, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  return { status: res.status, json }
}

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI_PATH, ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code ?? 1 : 0, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

function makeFakeSpawn(onSpawn) {
  return (cmd, args, options) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {
      setImmediate(() => child.emit('close', null, 'SIGTERM'))
      return true
    }
    setImmediate(async () => {
      const outcome = await onSpawn(cmd, args, options)
      if (outcome.stdout) child.stdout.emit('data', Buffer.from(outcome.stdout))
      if (outcome.stderr) child.stderr.emit('data', Buffer.from(outcome.stderr))
      child.emit('close', outcome.code ?? 0, null)
    })
    return child
  }
}

describe('Workflows DB & Migrations', () => {
  it('supports CRUD, validation, case-insensitive uniqueness, and cascades', async () => {
    await withTempDir((dir) => {
      const db = createDb(path.join(dir, 'test.sqlite'))
      try {
        const project = db.createProject({ name: 'P', path: dir })
        const task = db.createTask({
          project_id: project.id,
          title: 'T1',
          scope: 'Only edit server/',
        })
        assert.equal(task.scope, 'Only edit server/')
        const updatedTask = db.updateTask(task.id, { scope: 'Only edit server/db.ts' })
        assert.equal(updatedTask?.scope, 'Only edit server/db.ts')

        // Validation errors
        assert.throws(
          () => db.createWorkflow({ project_id: project.id, name: 'Empty', steps: [] }),
          (err) => err.statusCode === 400,
        )
        assert.throws(
          () =>
            db.createWorkflow({
              project_id: project.id,
              name: 'BadGate',
              steps: [{ agent: 'builder', gate: 'invalid' }],
            }),
          (err) => err.statusCode === 400,
        )
        assert.throws(
          () =>
            db.createWorkflow({
              project_id: project.id,
              name: 'BadGateLead',
              steps: [{ agent: 'builder', gate: 'lead' }],
            }),
          (err) => err.statusCode === 400,
        )
        assert.throws(
          () =>
            db.createWorkflow({
              project_id: project.id,
              name: 'BadAgent',
              steps: [{ agent: '   ', gate: 'auto' }],
            }),
          (err) => err.statusCode === 400,
        )
        assert.throws(
          () =>
            db.createWorkflow({
              project_id: project.id,
              name: 'BadLoops',
              max_loops: -1,
              steps: [{ agent: 'builder', gate: 'auto' }],
            }),
          (err) => err.statusCode === 400,
        )
        assert.throws(
          () =>
            db.createWorkflow({
              project_id: project.id,
              name: 'BadCost',
              max_cost_usd: -0.5,
              steps: [{ agent: 'builder', gate: 'auto' }],
            }),
          (err) => err.statusCode === 400,
        )

        const wf = db.createWorkflow({
          project_id: project.id,
          name: 'Feature Flow',
          description: 'Full pipeline',
          final_orchestrator_review: true,
          max_loops: 3,
          max_cost_usd: 2.5,
          steps: [
            { agent: 'researcher', instruction: 'Explore codebase', gate: 'auto' },
            { agent: '@builder', gate: 'orchestrator' },
          ],
        })
        assert.equal(wf.final_orchestrator_review, true)
        assert.equal(wf.steps[1].agent, 'builder')
        assert.equal(wf.steps[1].gate, 'orchestrator')
        assert.equal(wf.max_loops, 3)
        assert.equal(wf.max_cost_usd, 2.5)
        assert.equal(db.listWorkflows(project.id).length, 1)

        // Duplicate name (case-insensitive)
        assert.throws(
          () =>
            db.createWorkflow({
              project_id: project.id,
              name: 'feature flow',
              steps: [{ agent: 'builder', gate: 'auto' }],
            }),
          (err) => err.statusCode === 409,
        )

        const wfUpdated = db.updateWorkflow(wf.id, { max_loops: 4, description: 'Updated' })
        assert.equal(wfUpdated?.max_loops, 4)
        assert.equal(wfUpdated?.description, 'Updated')

        // Task workflow CRUD
        const tw = db.createTaskWorkflow({
          project_id: project.id,
          task_id: task.id,
          workflow_id: wf.id,
          name: wf.name,
          final_orchestrator_review: wf.final_orchestrator_review,
          max_loops: wf.max_loops,
          max_cost_usd: wf.max_cost_usd,
          steps: wf.steps,
        })
        assert.equal(tw.status, 'idle')
        assert.equal(tw.steps[0].status, 'pending')
        assert.equal(tw.steps[0].attempts, 0)
        assert.deepEqual(db.getTaskWorkflow(task.id), tw)
        assert.deepEqual(db.getTaskWorkflowById(tw.id), tw)

        // Approval workflow_step_index
        const approval = db.createApproval({
          project_id: project.id,
          task_id: task.id,
          agent_name: 'builder',
          title: 'Step 1',
          brief: 'Please review',
          workflow_step_index: 1,
        })
        assert.equal(approval.workflow_step_index, 1)
        assert.equal(db.getApproval(approval.id)?.workflow_step_index, 1)

        // Deleting template sets workflow_id = NULL on task_workflow
        assert.equal(db.deleteWorkflow(wf.id), true)
        assert.equal(db.getWorkflow(wf.id), null)
        assert.equal(db.getTaskWorkflow(task.id)?.workflow_id, null)

        // Deleting task cascades task_workflow
        assert.equal(db.deleteTask(task.id), true)
        assert.equal(db.getTaskWorkflow(task.id), null)
      } finally {
        db.close()
      }
    })
  })

  it('migrates legacy DBs missing tasks.scope and approvals.workflow_step_index', async () => {
    await withTempDir((dir) => {
      const dbPath = path.join(dir, 'legacy.sqlite')
      const raw = new DatabaseSync(dbPath)
      raw.exec(`
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
        CREATE TABLE agents (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, role_prompt TEXT NOT NULL, subscriptions TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'idle', max_turns INTEGER, max_cost_usd REAL, created_at TEXT NOT NULL);
        CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', branch_name TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, closed_at TEXT);
        CREATE TABLE messages (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT, author_type TEXT NOT NULL, author_name TEXT NOT NULL, body TEXT NOT NULL, event_type TEXT, mentions TEXT NOT NULL DEFAULT '[]', hop_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
        CREATE TABLE runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, agent_id TEXT NOT NULL, trigger_message_id TEXT, status TEXT NOT NULL, prompt TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', error TEXT, cost_usd REAL NOT NULL DEFAULT 0, started_at TEXT NOT NULL, finished_at TEXT);
        CREATE TABLE approvals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT, agent_id TEXT, agent_name TEXT NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL, next_agent TEXT, next_prompt TEXT, next_event TEXT, status TEXT NOT NULL DEFAULT 'pending', decision_note TEXT, created_at TEXT NOT NULL, decided_at TEXT);
      `)
      raw.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('p1', 'Legacy', dir, '', '2026-01-01T00:00:00Z')
      raw.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)').run('t1', 'p1', 'Old Task', '', 'open', '2026-01-01T00:00:00Z')
      raw.prepare('INSERT INTO approvals VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?, NULL)').run('a1', 'p1', 't1', 'builder', 'Old Appr', 'Brief', 'pending', '2026-01-01T00:00:00Z')
      raw.close()

      const db = createDb(dbPath)
      try {
        assert.equal(db.getTask('t1')?.scope, '')
        assert.equal(db.getTask('t1')?.source_url, null)
        assert.equal(db.getApproval('a1')?.workflow_step_index, null)
        assert.equal(db.listWorkflows('p1').length, 0)
        assert.equal(db.getTaskWorkflow('t1'), null)
      } finally {
        db.close()
      }
    })
  })

  it('migrates existing DB with UNIQUE(task_id) on task_workflows while preserving rows and enforcing single active workflow', async () => {
    await withTempDir((dir) => {
      const dbPath = path.join(dir, 'unique-task-workflows.sqlite')
      const raw = new DatabaseSync(dbPath)
      raw.exec(`
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
        CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', branch_name TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, closed_at TEXT);
        CREATE TABLE workflows (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', lead_agent TEXT, max_loops INTEGER NOT NULL DEFAULT 2, max_cost_usd REAL, steps TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE task_workflows (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
          workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,
          name TEXT NOT NULL,
          lead_agent TEXT,
          status TEXT NOT NULL DEFAULT 'idle',
          current_step_index INTEGER NOT NULL DEFAULT 0,
          loop_count INTEGER NOT NULL DEFAULT 0,
          max_loops INTEGER NOT NULL DEFAULT 2,
          max_cost_usd REAL,
          steps TEXT NOT NULL DEFAULT '[]',
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
      `)
      raw.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('p1', 'Proj', dir, '', '2026-01-01T00:00:00Z')
      raw.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)').run('t1', 'p1', 'Task 1', '', '', 'open', '2026-01-01T00:00:00Z')
      raw.prepare(
        `INSERT INTO task_workflows
          (id, project_id, task_id, workflow_id, name, lead_agent, status, current_step_index, loop_count, max_loops, max_cost_usd, steps, last_error, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, NULL, ?, NULL, ?, 0, 0, 2, NULL, ?, NULL, ?, ?, ?)`,
      ).run(
        'wf-legacy-1',
        'p1',
        't1',
        'Build Feature',
        'completed',
        JSON.stringify([{ agent: 'builder', gate: 'auto', status: 'completed', attempts: 1 }]),
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:05:00Z',
        '2026-01-01T00:05:00Z',
      )
      raw.close()

      // First open migrates table and preserves existing row
      const db = createDb(dbPath)
      try {
        assert.equal(db.getTask('t1')?.source_url, null)
        const legacyWf = db.getTaskWorkflow('t1')
        assert.equal(legacyWf?.id, 'wf-legacy-1')
        assert.equal(legacyWf?.status, 'completed')

        // Now creating a second workflow on the same task succeeds!
        const second = db.createTaskWorkflow({
          project_id: 'p1',
          task_id: 't1',
          name: 'PR Review & Fix',
          steps: [{ agent: 'reviewer', gate: 'auto' }],
        })
        assert.equal(second.status, 'idle')
        assert.equal(db.getTaskWorkflow('t1')?.id, second.id)
        assert.deepEqual(
          db.listTaskWorkflows('t1').map((w) => w.id),
          [second.id, 'wf-legacy-1'],
        )

        // Rejects a second simultaneous active workflow with 409
        assert.throws(
          () =>
            db.createTaskWorkflow({
              project_id: 'p1',
              task_id: 't1',
              name: 'Concurrent Active',
              steps: [{ agent: 'builder', gate: 'auto' }],
            }),
          (err) => err.statusCode === 409,
        )
      } finally {
        db.close()
      }

      // Re-opening is idempotent
      const db2 = createDb(dbPath)
      try {
        assert.equal(db2.listTaskWorkflows('t1').length, 2)
      } finally {
        db2.close()
      }
    })
  })

  it('enforces single active workflow per task across active statuses and preserves history on delete', async () => {
    await withTempDir((dir) => {
      const db = createDb(path.join(dir, 'multi-wf.sqlite'))
      try {
        const project = db.createProject({ name: 'Multi', path: dir })
        const task = db.createTask({ project_id: project.id, title: 'Lifecycle Task' })

        const wf1 = db.createTaskWorkflow({
          project_id: project.id,
          task_id: task.id,
          name: 'Run 1',
          steps: [{ agent: 'builder', gate: 'auto' }],
        })

        // Every active status blocks creating another workflow with 409
        for (const activeStatus of ['idle', 'running', 'paused', 'waiting_approval', 'waiting_orchestrator']) {
          db.updateTaskWorkflow(wf1.id, { status: activeStatus })
          assert.throws(
            () =>
              db.createTaskWorkflow({
                project_id: project.id,
                task_id: task.id,
                name: 'Blocked',
                steps: [{ agent: 'reviewer', gate: 'auto' }],
              }),
            (err) => err.statusCode === 409,
            `expected 409 when existing workflow is ${activeStatus}`,
          )
        }

        // Terminal statuses (completed, failed, cancelled) allow creating a new workflow
        db.updateTaskWorkflow(wf1.id, { status: 'failed', last_error: 'boom' })
        const wf2 = db.createTaskWorkflow({
          project_id: project.id,
          task_id: task.id,
          name: 'Run 2',
          steps: [{ agent: 'builder', gate: 'auto' }],
        })
        assert.equal(db.getTaskWorkflow(task.id)?.id, wf2.id)

        db.updateTaskWorkflow(wf2.id, { status: 'cancelled' })
        const wf3 = db.createTaskWorkflow({
          project_id: project.id,
          task_id: task.id,
          name: 'Run 3',
          steps: [{ agent: 'reviewer', gate: 'auto' }],
        })
        assert.equal(db.getTaskWorkflow(task.id)?.id, wf3.id)
        assert.deepEqual(
          db.listTaskWorkflows(task.id).map((w) => w.id),
          [wf3.id, wf2.id, wf1.id],
        )

        // deleteTaskWorkflow deletes only the active/latest workflow without nuking history
        assert.equal(db.deleteTaskWorkflow(task.id), true)
        assert.deepEqual(
          db.listTaskWorkflows(task.id).map((w) => w.id),
          [wf2.id, wf1.id],
        )
        assert.equal(db.getTaskWorkflow(task.id)?.id, wf2.id)

        // deleteTaskWorkflowById deletes a specific historical workflow
        assert.equal(db.deleteTaskWorkflowById(wf1.id), true)
        assert.equal(db.deleteTaskWorkflowById('missing-id'), false)
        assert.deepEqual(
          db.listTaskWorkflows(task.id).map((w) => w.id),
          [wf2.id],
        )
      } finally {
        db.close()
      }
    })
  })
})

describe('Prompt Injection & Runner Env', () => {
  it('injects ## Task Scope and ## Active Workflow into buildPrompt & buildContinuationPrompt', () => {
    const project = { id: 'p1', name: 'Demo', path: '/repo', description: '', created_at: '' }
    const agent = {
      id: 'a1',
      project_id: 'p1',
      name: 'builder',
      role_prompt: 'Build',
      subscriptions: [],
      status: 'idle',
      max_turns: null,
      max_cost_usd: null,
      bob_session_id: null,
      created_at: '',
    }
    const task = {
      id: 't1',
      project_id: 'p1',
      title: 'Add auth',
      description: 'Auth endpoints',
      scope: 'Touch only server/auth.ts and tests/auth.test.mjs',
      status: 'open',
      branch_name: null,
      worktree_path: null,
      pr_url: null,
      created_at: '',
      closed_at: null,
    }
    const wfCtx = {
      workflowId: 'wf-123',
      workflowName: 'Feature E2E',
      stepIndex: 1,
      totalSteps: 3,
      stepAgent: 'builder',
      gate: 'orchestrator',
      finalOrchestratorReview: true,
      isFinalReview: false,
      loopCount: 1,
      maxLoops: 2,
      stepsSummary: '0. researcher [auto] (completed)\n1. builder [orchestrator] (waiting_orchestrator)',
      status: 'running',
    }

    const full = buildPrompt({
      project,
      agent,
      projectMemories: [],
      agentMemories: [],
      recentMessages: [],
      task,
      workflowContext: wfCtx,
    })
    assert.match(full, /## Task Scope\nTouch only server\/auth\.ts/)
    assert.match(full, /## Active Workflow/)
    assert.match(full, /Final Orchestrator Review: yes/)
    assert.match(full, /Do NOT `@mention` other agents/)
    assert.match(full, /Output posts to \*\*Agent Chat\*\*/)
    assert.match(full, /## Report/)
    assert.match(full, /Missing details guard/)
    assert.doesNotMatch(full, /owlery workflow advance/)
    assert.doesNotMatch(full, /owlery workflow send-back/)
    assert.doesNotMatch(full, /owlery workflow complete/)
    assert.doesNotMatch(full, /owlery workflow pause/)

    const cont = buildContinuationPrompt({
      project,
      agent,
      projectMemories: [],
      agentMemories: [],
      recentMessages: [],
      task,
      workflowContext: { ...wfCtx, stepInstruction: 'Write unit tests' },
    })
    assert.doesNotMatch(cont, /## Task Scope/)
    assert.match(cont, /## Active Workflow/)
    assert.match(cont, /Write unit tests/)
    assert.match(cont, /Do NOT `@mention` other agents/)
    assert.match(cont, /Output posts to \*\*Agent Chat\*\*/)

    const finalNoOrchPrompt = buildContinuationPrompt({
      project,
      agent,
      projectMemories: [],
      agentMemories: [],
      recentMessages: [],
      task,
      workflowContext: {
        ...wfCtx,
        finalOrchestratorReview: false,
        stepIndex: wfCtx.totalSteps - 1,
      },
    })
    assert.match(finalNoOrchPrompt, /Final Orchestrator Review: no/)
  })

  it('passes OWLERY_WORKFLOW_ID and OWLERY_WORKFLOW_STEP env vars when workflowContext is set', async () => {
    let capturedEnv = null
    const runner = createBobRunner({
      spawnFn: makeFakeSpawn((_cmd, _args, options) => {
        capturedEnv = options.env
        return {
          stdout: JSON.stringify({ type: 'result', status: 'success', last_message: 'ok' }) + '\n',
          code: 0,
        }
      }),
    })
    const res = await runner.run({
      runId: 'r1',
      project: { id: 'p1', name: 'P', path: process.cwd(), description: '', created_at: '' },
      agent: {
        id: 'a1',
        project_id: 'p1',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'idle',
        max_turns: null,
        max_cost_usd: null,
        bob_session_id: null,
        created_at: '',
      },
      prompt: 'hi',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
      workflowContext: {
        workflowId: 'wf-99',
        workflowName: 'Pipeline',
        stepIndex: 2,
        totalSteps: 4,
        stepAgent: 'builder',
        gate: 'auto',
        finalOrchestratorReview: false,
        loopCount: 0,
        maxLoops: 2,
        stepsSummary: '',
      },
    })
    assert.equal(res.status, 'completed')
    assert.equal(capturedEnv.OWLERY_WORKFLOW_ID, 'wf-99')
    assert.equal(capturedEnv.OWLERY_WORKFLOW_STEP, '2')
  })
})

describe('Workflow Engine & REST API', () => {
  it('auto-advances a 6-step pipeline (> maxHops=5) without double-wakeup from @mentions', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'bus.sqlite'))
      const events = []
      const executed = []
      const stepAgents = ['s0', 's1', 's2', 's3', 's4', 's5']
      const project = db.createProject({ name: 'Big', path: dir })
      for (const name of stepAgents) {
        db.createAgent({ project_id: project.id, name, role_prompt: `Role ${name}` })
      }
      const task = db.createTask({ project_id: project.id, title: '6-step task', scope: 'Stay focused' })
      db.createTaskWorkflow({
        project_id: project.id,
        task_id: task.id,
        name: 'Six Step',
        final_orchestrator_review: false,
        max_loops: 1,
        steps: stepAgents.map((agent) => ({ agent, gate: 'auto' })),
      })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        maxHops: 2,
        emit: (ev) => events.push(ev),
        runner: {
          run: async (input) => {
            executed.push(input.agent.name)
            // Even if output @mentions the next agent, workflow engine must NOT double-wake it!
            const idx = stepAgents.indexOf(input.agent.name)
            const next = stepAgents[idx + 1]
            return {
              status: 'completed',
              output: next ? `Done ${input.agent.name}, handing off to @${next}` : 'All done!',
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: null,
            }
          },
          runOrchestrator: async () => ({
            status: 'completed',
            output: '{"actions":[]}',
            error: null,
            costUsd: 0,
            sessionCostUsd: 0,
            sessionId: null,
          }),
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          getActiveRunIds: () => [],
        },
      })

      try {
        bus.startTaskWorkflow(task.id, 'Begin 6-step run')
        await bus.waitForIdle()

        assert.deepEqual(executed, stepAgents)
        const wf = db.getTaskWorkflow(task.id)
        assert.equal(wf?.status, 'completed')
        assert.ok(wf?.completed_at)
        assert.ok(wf?.steps.every((s) => s.status === 'completed' && s.attempts === 1))
        assert.ok(events.some((e) => e.type === 'task_workflow.updated'))

        // All Task Room worker outputs & handoff notices go to 'agents'; User Chat gets concise completion notice.
        const agentMsgs = db.listMessages(project.id, undefined, 'agents', task.id)
        const userMsgs = db.listMessages(project.id, undefined, 'user', task.id)
        for (const stepName of stepAgents) {
          assert.ok(
            agentMsgs.some((m) => m.author_type === 'agent' && m.author_name === stepName),
            `expected ${stepName} output on agents board`,
          )
          assert.ok(
            !userMsgs.some((m) => m.author_type === 'agent' && m.author_name === stepName),
            `expected ${stepName} output NOT on user board`,
          )
        }
        assert.ok(userMsgs.some((m) => m.author_type === 'system' && m.body.includes('Workflow "Six Step" completed')))
        const handoffsOnAgents = agentMsgs.filter((m) => m.author_type === 'system' && m.body.includes('→ Step'))
        assert.equal(handoffsOnAgents.length, 5)
        assert.ok(!userMsgs.some((m) => m.author_type === 'system' && m.body.includes('→ Step')))
      } finally {
        db.close()
      }
    })
  })

  it('pauses workflow when max_cost_usd budget cap is reached', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'cost.sqlite'))
      const project = db.createProject({ name: 'Cost', path: dir })
      db.createAgent({ project_id: project.id, name: 'a', role_prompt: 'A' })
      db.createAgent({ project_id: project.id, name: 'b', role_prompt: 'B' })
      const task = db.createTask({ project_id: project.id, title: 'Budgeted' })
      db.createTaskWorkflow({
        project_id: project.id,
        task_id: task.id,
        name: 'Budgeted Flow',
        max_cost_usd: 0.5,
        steps: [
          { agent: 'a', gate: 'auto' },
          { agent: 'b', gate: 'auto' },
        ],
      })

      const calls = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async (input) => {
            calls.push(input.agent.name)
            return { status: 'completed', output: 'done A', error: null, costUsd: 0.55, sessionCostUsd: 0.55, sessionId: null }
          },
          runOrchestrator: async () => ({
            status: 'completed',
            output: '{"actions":[]}',
            error: null,
            costUsd: 0,
            sessionCostUsd: 0,
            sessionId: null,
          }),
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          getActiveRunIds: () => [],
        },
      })

      try {
        bus.startTaskWorkflow(task.id)
        await bus.waitForIdle()
        assert.deepEqual(calls, ['a'])
        const wf = db.getTaskWorkflow(task.id)
        assert.equal(wf?.status, 'paused')
        assert.match(wf?.last_error ?? '', /budget cap/i)
        assert.equal(wf?.steps[0].status, 'completed')
        assert.equal(wf?.steps[1].status, 'pending')
      } finally {
        db.close()
      }
    })
  })

  it('pauses workflow gracefully when a step agent is missing', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'missing.sqlite'))
      const project = db.createProject({ name: 'Miss', path: dir })
      const task = db.createTask({ project_id: project.id, title: 'Missing Agent' })
      db.createTaskWorkflow({
        project_id: project.id,
        task_id: task.id,
        name: 'NeedsGhost',
        steps: [{ agent: 'ghost', gate: 'auto' }],
      })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async () => ({ status: 'completed', output: 'nope', error: null, costUsd: 0, sessionCostUsd: 0, sessionId: null }),
          runOrchestrator: async () => ({ status: 'completed', output: '{"actions":[]}', error: null, costUsd: 0, sessionCostUsd: 0, sessionId: null }),
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          getActiveRunIds: () => [],
        },
      })

      try {
        const wf = bus.startTaskWorkflow(task.id)
        assert.equal(wf.status, 'paused')
        assert.match(wf.last_error ?? '', /ghost/i)
      } finally {
        db.close()
      }
    })
  })

  it('handles approval gate, send-back loop, max_loops, save_as_template, auto_start, Orchestrator typed actions, and read-only workflow CLI', async () => {
    await withTempDir(async (dir) => {
      const runLog = []
      let orchestratorCallCount = 0
      let appUrl = ''
      let capturedProjectId = ''
      let capturedTaskId = ''
      const app = await startServer({
        dbPath: path.join(dir, 'e2e.sqlite'),
        port: 0,
        worktreeRoot: path.join(dir, 'wt'),
        spawnFn: makeFakeSpawn(async (_cmd, args, options) => {
          const prompt = args[args.length - 1]
          const isOrch = prompt.startsWith('# Task Orchestrator')
          const agentName = isOrch ? 'orchestrator' : options.env.OWLERY_AGENT_NAME
          runLog.push({
            agentName,
            isOrch,
            args,
            wfId: options.env.OWLERY_WORKFLOW_ID || null,
            wfStep: options.env.OWLERY_WORKFLOW_STEP || null,
            prompt,
          })

          if (isOrch) {
            orchestratorCallCount += 1
            const cliEnv = {
              OWLERY_API_URL: appUrl,
              OWLERY_PROJECT_ID: capturedProjectId,
              OWLERY_TASK_ID: capturedTaskId,
              OWLERY_AGENT_NAME: 'reviewer',
            }
            if (orchestratorCallCount === 1) {
              // Verify read-only `owlery workflow status` succeeds and mutation subcommands are removed
              const statusRes = await runCli(['workflow', 'status'], cliEnv)
              assert.equal(statusRes.code, 0)
              assert.equal(JSON.parse(statusRes.stdout).status, 'waiting_orchestrator')

              for (const removed of [
                ['workflow', 'advance'],
                ['workflow', 'send-back', 'builder', 'nope'],
                ['workflow', 'complete', 'nope'],
                ['workflow', 'pause', 'nope'],
              ]) {
                const blockedRes = await runCli(removed, cliEnv)
                assert.notEqual(blockedRes.code, 0, `expected ${removed.join(' ')} to fail`)
                assert.match(blockedRes.stderr, /Task Orchestrator/)
              }

              return {
                stdout:
                  JSON.stringify({
                    type: 'result',
                    status: 'success',
                    last_message: JSON.stringify({
                      actions: [
                        { type: 'workflow_send_back', target: 'builder', feedback: 'Add error handling' },
                      ],
                    }),
                    stats: { session_costs: 0.01 },
                  }) + '\n',
                code: 0,
              }
            }
            // Second Orchestrator review (after builder retry): complete workflow
            return {
              stdout:
                JSON.stringify({
                  type: 'result',
                  status: 'success',
                  last_message: JSON.stringify({
                    actions: [{ type: 'workflow_complete', summary: 'All checks passed' }],
                  }),
                  stats: { session_costs: 0.01 },
                }) + '\n',
              code: 0,
            }
          }

          return {
            stdout:
              JSON.stringify({
                type: 'result',
                status: 'success',
                last_message: `${agentName} completed step (mentioning @reviewer should not double-wake)`,
                stats: { session_costs: 0.02 },
              }) + '\n',
            code: 0,
          }
        }),
      })
      const addr = app.server.address()
      appUrl = `http://127.0.0.1:${addr.port}`

      try {
        // Setup project + agents (no lead agent needed)
        const pRes = await apiJson(appUrl, 'POST', '/api/projects', { name: 'E2E', path: dir })
        assert.equal(pRes.status, 201)
        const projectId = pRes.json.id
        capturedProjectId = projectId

        for (const name of ['builder', 'reviewer']) {
          const aRes = await apiJson(appUrl, 'POST', `/api/projects/${projectId}/agents`, {
            name,
            role_prompt: `You are ${name}`,
          })
          assert.equal(aRes.status, 201)
        }

        // Create task with scope
        const tRes = await apiJson(appUrl, 'POST', `/api/projects/${projectId}/tasks`, {
          title: 'Workflow task',
          scope: 'Only modify src/widget.ts',
          createWorktree: false,
        })
        assert.equal(tRes.status, 201)
        const taskId = tRes.json.id
        capturedTaskId = taskId
        assert.equal(tRes.json.scope, 'Only modify src/widget.ts')
        assert.equal(tRes.json.workflow, null)

        // Attach workflow with save_as_template: true and auto_start: true
        const attachRes = await apiJson(appUrl, 'POST', `/api/tasks/${taskId}/workflow`, {
          name: 'Review Pipeline',
          description: 'Build, approve, review',
          final_orchestrator_review: true,
          max_loops: 1,
          save_as_template: true,
          auto_start: true,
          initial_prompt: 'Build the widget',
          steps: [
            { agent: 'builder', gate: 'approval' },
            { agent: 'reviewer', gate: 'orchestrator' },
          ],
        })
        assert.equal(attachRes.status, 201)
        assert.ok(attachRes.json.workflow_id)
        assert.equal(attachRes.json.final_orchestrator_review, true)

        // Template was saved
        const templatesRes = await apiJson(appUrl, 'GET', `/api/projects/${projectId}/workflows`)
        assert.equal(templatesRes.status, 200)
        assert.equal(templatesRes.json.length, 1)
        assert.equal(templatesRes.json[0].name, 'Review Pipeline')
        assert.equal(templatesRes.json[0].final_orchestrator_review, true)

        await app.bus.waitForIdle()

        // Step 0 (builder) finished and created an approval with workflow_step_index=0
        let wfRes = await apiJson(appUrl, 'GET', `/api/tasks/${taskId}/workflow`)
        assert.equal(wfRes.json.status, 'waiting_approval')
        assert.equal(wfRes.json.steps[0].status, 'waiting_approval')

        const approvalsRes = await apiJson(appUrl, 'GET', `/api/projects/${projectId}/approvals?status=pending`)
        assert.equal(approvalsRes.json.length, 1)
        assert.equal(approvalsRes.json[0].workflow_step_index, 0)

        // Reject with note -> sends back to builder (loop 1/1)
        const rejectRes = await apiJson(appUrl, 'POST', `/api/approvals/${approvalsRes.json[0].id}/decide`, {
          decision: 'rejected',
          note: 'Handle empty array',
        })
        assert.equal(rejectRes.status, 200)
        await app.bus.waitForIdle()

        wfRes = await apiJson(appUrl, 'GET', `/api/tasks/${taskId}/workflow`)
        assert.equal(wfRes.json.loop_count, 1)
        assert.equal(wfRes.json.status, 'waiting_approval')
        assert.equal(wfRes.json.steps[0].attempts, 2)

        // Reject again -> max_loops (1) reached -> workflow pauses!
        const approvals2 = await apiJson(appUrl, 'GET', `/api/projects/${projectId}/approvals?status=pending`)
        assert.equal(approvals2.json.length, 1)
        const reject2 = await apiJson(appUrl, 'POST', `/api/approvals/${approvals2.json[0].id}/decide`, {
          decision: 'rejected',
          note: 'Still broken',
        })
        assert.equal(reject2.status, 200)
        wfRes = await apiJson(appUrl, 'GET', `/api/tasks/${taskId}/workflow`)
        assert.equal(wfRes.json.status, 'paused')
        assert.match(wfRes.json.last_error, /max loops/i)

        // Increase max_loops, advance past step 0 -> reviewer -> Orchestrator gate -> send-back -> builder
        app.db.updateTaskWorkflow(wfRes.json.id, { max_loops: 3 })
        const advRes = await apiJson(appUrl, 'POST', `/api/tasks/${taskId}/workflow/advance`, { note: 'Proceed' })
        assert.equal(advRes.status, 200)
        await app.bus.waitForIdle()

        wfRes = await apiJson(appUrl, 'GET', `/api/tasks/${taskId}/workflow`)
        assert.equal(wfRes.json.status, 'waiting_approval')
        assert.equal(wfRes.json.loop_count, 2)

        // Approve step 0 -> advances to reviewer -> Orchestrator runs 2nd time -> workflow_complete!
        const approvals3 = await apiJson(appUrl, 'GET', `/api/projects/${projectId}/approvals?status=pending`)
        assert.equal(approvals3.json.length, 1)
        const approveRes = await apiJson(appUrl, 'POST', `/api/approvals/${approvals3.json[0].id}/decide`, {
          decision: 'approved',
          note: 'Looks good',
        })
        assert.equal(approveRes.status, 200)
        await app.bus.waitForIdle()

        wfRes = await apiJson(appUrl, 'GET', `/api/tasks/${taskId}/workflow`)
        assert.equal(wfRes.json.status, 'completed')
        assert.ok(wfRes.json.completed_at)

        // Verify reviewer was NOT double-woken by builder's @reviewer mention
        const reviewerRuns = runLog.filter((r) => r.agentName === 'reviewer')
        assert.equal(reviewerRuns.length, 2)

        // Verify worker prompts include Task Scope and Orchestrator runs have zero-tool flags
        const workerRuns = runLog.filter((r) => !r.isOrch)
        assert.ok(workerRuns.every((r) => r.prompt.includes('## Task Scope')))
        assert.ok(workerRuns.every((r) => r.prompt.includes('Only modify src/widget.ts')))
        const orchRuns = runLog.filter((r) => r.isOrch)
        assert.equal(orchRuns.length, 2)
        assert.ok(orchRuns.every((r) => r.args.includes('--disable-tool-groups')))
        assert.ok(orchRuns.every((r) => r.args.includes('--disable-mcp')))
        assert.ok(orchRuns.every((r) => r.args.includes('--disable-subagents')))

        // Verify message routing: handoffs, send-backs, and Orchestrator review notices stay on 'agents'; User Chat gets concise completion notice.
        const agentMsgs = (await apiJson(appUrl, 'GET', `/api/projects/${projectId}/messages?channel=agents&taskId=${taskId}`)).json
        const userMsgs = (await apiJson(appUrl, 'GET', `/api/projects/${projectId}/messages?channel=user&taskId=${taskId}`)).json
        assert.ok(agentMsgs.some((m) => m.author_type === 'system' && m.body.includes('sent back to step')))
        assert.ok(!userMsgs.some((m) => m.author_type === 'system' && m.body.includes('sent back to step')))
        assert.ok(agentMsgs.some((m) => m.author_type === 'system' && m.body.includes('→ Orchestrator review')))
        assert.ok(!userMsgs.some((m) => m.author_type === 'system' && m.body.includes('→ Orchestrator review')))
        assert.ok(!userMsgs.some((m) => m.author_type === 'agent'), 'expected no raw step agent replies in user chat')
        const completionMsgs = userMsgs.filter((m) => m.author_type === 'system' && m.body.includes('Workflow "Review Pipeline" completed'))
        assert.equal(completionMsgs.length, 1)
        assert.ok(completionMsgs[0].body.includes('All checks passed'))

        // Detach workflow
        const delRes = await apiJson(appUrl, 'DELETE', `/api/tasks/${taskId}/workflow`)
        assert.equal(delRes.status, 200)
        assert.deepEqual(delRes.json, { ok: true })
        const afterDel = await apiJson(appUrl, 'GET', `/api/tasks/${taskId}/workflow`)
        assert.equal(afterDel.json, null)
      } finally {
        await app.close()
      }
    })
  })

  it('supports Orchestrator workflow_advance, workflow_pause, and mid-workflow user steering', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'orch-actions.sqlite'))
      const project = db.createProject({ name: 'OrchActions', path: dir })
      db.createAgent({ project_id: project.id, name: 'researcher', role_prompt: 'Research' })
      db.createAgent({ project_id: project.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: project.id, title: 'Orch Steering Task' })
      db.createTaskWorkflow({
        project_id: project.id,
        task_id: task.id,
        name: 'Gated Flow',
        final_orchestrator_review: true,
        steps: [
          { agent: 'researcher', gate: 'orchestrator' },
          { agent: 'builder', gate: 'orchestrator' },
        ],
      })

      let orchCalls = 0
      const orchPrompts = []
      const workerCalls = []
      let releaseBuilder = null

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async (input) => {
            workerCalls.push(input.agent.name)
            if (input.agent.name === 'builder') {
              await new Promise((resolve) => {
                releaseBuilder = resolve
              })
              return { status: 'cancelled', output: '', error: 'Cancelled', costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
            }
            return {
              status: 'completed',
              output: 'Findings ready.\n\n## Report\nFound root cause.',
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: null,
            }
          },
          runOrchestrator: async (input) => {
            orchCalls += 1
            orchPrompts.push(input.prompt)
            if (orchCalls === 1) {
              // Step 0 orchestrator gate -> advance to step 1 (builder)
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [{ type: 'workflow_advance', note: 'Proceed to build' }],
                }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-s1',
              }
            }
            // Mid-workflow user steering while builder is running -> pause workflow & reply to user
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [
                  { type: 'reply_user', message: 'Pausing workflow as requested.' },
                  { type: 'workflow_pause', reason: 'User steering requested pause' },
                ],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'orch-s1',
            }
          },
          cancelRun: () => {
            if (releaseBuilder) {
              const fn = releaseBuilder
              releaseBuilder = null
              fn()
            }
            return true
          },
          cancelRunAndWait: async () => {
            if (releaseBuilder) {
              const fn = releaseBuilder
              releaseBuilder = null
              fn()
            }
            return true
          },
          getActiveRunIds: () => [],
        },
      })

      try {
        bus.startTaskWorkflow(task.id)
        // Wait until researcher finished, Orchestrator called workflow_advance, and builder is running
        const deadline = Date.now() + 2000
        while (!releaseBuilder && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10))
        }
        assert.ok(releaseBuilder, 'expected builder step to be actively running')
        assert.equal(db.getTaskWorkflow(task.id)?.status, 'running')
        assert.equal(db.getTaskWorkflow(task.id)?.current_step_index, 1)

        // Mid-workflow user steering message wakes Orchestrator without waiting for builder to finish
        bus.enqueueTaskOrchestratorNotice(
          task.id,
          'user_message',
          { messageId: 'm1', body: 'Hold on — pause the workflow and wait for new requirements' },
          { resetConsecutiveWakes: true },
        )
        await bus.waitForIdle()

        assert.equal(orchCalls, 2)
        assert.match(orchPrompts[1], /## Active Workflow/)
        assert.match(orchPrompts[1], /builder/)
        assert.deepEqual(workerCalls, ['researcher', 'builder'])
        const wfAfter = db.getTaskWorkflow(task.id)
        assert.equal(wfAfter?.status, 'paused')
        assert.match(wfAfter?.last_error ?? '', /User steering requested pause/)

        const userMsgs = db.listMessages(project.id, undefined, 'user', task.id)
        assert.ok(
          userMsgs.some((m) => m.author_type === 'agent' && m.author_name === 'orchestrator' && m.body === 'Pausing workflow as requested.'),
        )
        const runs = db.listRuns(project.id, task.id)
        const orchRuns = runs.filter((r) => r.actor_type === 'orchestrator')
        assert.equal(orchRuns.length, 2)
        assert.ok(orchRuns.every((r) => r.agent_id === null))
      } finally {
        if (releaseBuilder) {
          const fn = releaseBuilder
          releaseBuilder = null
          fn()
        }
        db.close()
      }
    })
  })

  it('guards completed/cancelled workflows and done tasks before mutating state', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'guards.sqlite'))
      const project = db.createProject({ name: 'Guards', path: dir })
      db.createAgent({ project_id: project.id, name: 'builder', role_prompt: 'Build' })
      db.createAgent({ project_id: project.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({ project_id: project.id, title: 'Guarded' })
      const wf = db.createTaskWorkflow({
        project_id: project.id,
        task_id: task.id,
        name: 'GuardFlow',
        max_loops: 2,
        steps: [
          { agent: 'builder', gate: 'auto' },
          { agent: 'reviewer', gate: 'auto' },
        ],
      })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async () => ({ status: 'completed', output: 'ok', error: null, costUsd: 0, sessionCostUsd: 0, sessionId: null }),
          runOrchestrator: async () => ({ status: 'completed', output: '{"actions":[]}', error: null, costUsd: 0, sessionCostUsd: 0, sessionId: null }),
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          getActiveRunIds: () => [],
        },
      })

      try {
        // completed workflow rejects send-back
        db.updateTaskWorkflow(wf.id, { status: 'completed', completed_at: new Date().toISOString() })
        assert.throws(
          () => bus.sendBackTaskWorkflow(task.id, 0, 'Nope'),
          (err) => err.statusCode === 409,
        )
        assert.equal(db.getTaskWorkflow(task.id)?.loop_count, 0)

        // cancelled workflow rejects send-back
        db.updateTaskWorkflow(wf.id, { status: 'cancelled', completed_at: null })
        assert.throws(
          () => bus.sendBackTaskWorkflow(task.id, 0, 'Nope'),
          (err) => err.statusCode === 409,
        )

        // done task rejects advance, skip, and send-back WITHOUT mutating steps/loop_count or posting messages
        db.updateTaskWorkflow(wf.id, { status: 'paused', current_step_index: 0 })
        db.updateTask(task.id, { status: 'done' })
        const beforeWf = db.getTaskWorkflow(task.id)
        const beforeMsgs = db.listMessages(project.id, undefined, undefined, task.id).length

        assert.throws(() => bus.advanceTaskWorkflow(task.id, 'note'), (err) => err.statusCode === 409)
        assert.throws(() => bus.skipTaskWorkflowStep(task.id), (err) => err.statusCode === 409)
        assert.throws(() => bus.sendBackTaskWorkflow(task.id, 0, 'fix'), (err) => err.statusCode === 409)

        assert.deepEqual(db.getTaskWorkflow(task.id), beforeWf)
        assert.equal(db.listMessages(project.id, undefined, undefined, task.id).length, beforeMsgs)
      } finally {
        db.close()
      }
    })
  })

  it('rejects stale workflow approvals, done-task attach, invalid max_loops, and silent DELETE', async () => {
    await withTempDir(async (dir) => {
      const app = await startServer({
        dbPath: path.join(dir, 'edges.sqlite'),
        port: 0,
        worktreeRoot: path.join(dir, 'wt'),
        spawnFn: makeFakeSpawn(async () => ({
          stdout: JSON.stringify({ type: 'result', status: 'success', last_message: 'step done' }) + '\n',
          code: 0,
        })),
      })
      const addr = app.server.address()
      const appUrl = `http://127.0.0.1:${addr.port}`

      try {
        const pRes = await apiJson(appUrl, 'POST', '/api/projects', { name: 'Edges', path: dir })
        const projectId = pRes.json.id
        await apiJson(appUrl, 'POST', `/api/projects/${projectId}/agents`, {
          name: 'builder',
          role_prompt: 'Build',
        })
        await apiJson(appUrl, 'POST', `/api/projects/${projectId}/agents`, {
          name: 'reviewer',
          role_prompt: 'Review',
        })

        // Invalid max_loops rejected (not coerced to 0)
        for (const badLoops of [null, '', 1.5, -1, 'abc']) {
          const badRes = await apiJson(appUrl, 'POST', `/api/projects/${projectId}/workflows`, {
            name: `Bad-${String(badLoops)}`,
            max_loops: badLoops,
            steps: [{ agent: 'builder', gate: 'auto' }],
          })
          assert.equal(badRes.status, 400)
        }

        // Done task rejects POST /api/tasks/:taskId/workflow with auto_start & save_as_template before creating anything
        const doneTask = await apiJson(appUrl, 'POST', `/api/projects/${projectId}/tasks`, {
          title: 'Already Done',
          createWorktree: false,
        })
        await apiJson(appUrl, 'PATCH', `/api/tasks/${doneTask.json.id}`, { status: 'done' })
        const doneAttach = await apiJson(appUrl, 'POST', `/api/tasks/${doneTask.json.id}/workflow`, {
          name: 'ShouldNotExist',
          save_as_template: true,
          auto_start: true,
          steps: [{ agent: 'builder', gate: 'auto' }],
        })
        assert.equal(doneAttach.status, 409)
        assert.equal(app.db.getTaskWorkflow(doneTask.json.id), null)
        assert.equal(app.db.listWorkflows(projectId).length, 0)

        // Stale approval guard: create workflow hitting approval at step 0, manually advance to step 1, then try deciding approval
        const openTask = await apiJson(appUrl, 'POST', `/api/projects/${projectId}/tasks`, {
          title: 'Stale Approval Task',
          createWorktree: false,
        })
        const taskId = openTask.json.id
        const attachRes = await apiJson(appUrl, 'POST', `/api/tasks/${taskId}/workflow`, {
          name: 'Approval Test',
          auto_start: true,
          steps: [
            { agent: 'builder', gate: 'approval' },
            { agent: 'reviewer', gate: 'approval' },
          ],
        })
        assert.equal(attachRes.status, 201)
        await app.bus.waitForIdle()

        const approvals = await apiJson(appUrl, 'GET', `/api/projects/${projectId}/approvals?status=pending`)
        const step0Approval = approvals.json.find((a) => a.task_id === taskId && a.workflow_step_index === 0)
        assert.ok(step0Approval)

        // Manually advance past step 0 -> step 1 runs and pauses at approval 1
        await apiJson(appUrl, 'POST', `/api/tasks/${taskId}/workflow/advance`, { note: 'Manual advance' })
        await app.bus.waitForIdle()

        const staleDecide = await apiJson(appUrl, 'POST', `/api/approvals/${step0Approval.id}/decide`, {
          decision: 'approved',
        })
        assert.equal(staleDecide.status, 409)
        // Advancing manually auto-resolved the superseded step 0 approval
        assert.equal(app.db.getApproval(step0Approval.id)?.status, 'approved')
        assert.equal(app.db.getTaskWorkflow(taskId)?.current_step_index, 1)

        // Synthetic stale pending approval (e.g. created out-of-band) is still rejected with 409 without committing
        const syntheticStale = app.db.createApproval({
          project_id: projectId,
          task_id: taskId,
          agent_name: 'builder',
          title: 'Synthetic stale step 0',
          brief: 'Stale',
          workflow_step_index: 0,
        })
        const syntheticDecide = await apiJson(appUrl, 'POST', `/api/approvals/${syntheticStale.id}/decide`, {
          decision: 'approved',
        })
        assert.equal(syntheticDecide.status, 409)
        assert.equal(app.db.getApproval(syntheticStale.id)?.status, 'pending')

        // Silent DELETE does not emit transient status='cancelled' SSE event
        const sseEvents = []
        // Check via real SSE stream
        const abort = new AbortController()
        const sseRes = await fetch(`${appUrl}/api/events`, { signal: abort.signal })
        const reader = sseRes.body.getReader()
        const readPromise = (async () => {
          const decoder = new TextDecoder()
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            const chunk = decoder.decode(value)
            for (const line of chunk.split('\n')) {
              if (line.startsWith('data: ')) {
                sseEvents.push(JSON.parse(line.slice(6)))
              }
            }
          }
        })().catch(() => {})

        // Let SSE connect
        await new Promise((r) => setTimeout(r, 30))
        const delRes = await apiJson(appUrl, 'DELETE', `/api/tasks/${taskId}/workflow`)
        assert.equal(delRes.status, 200)
        await new Promise((r) => setTimeout(r, 30))
        abort.abort()
        await readPromise

        const wfEvents = sseEvents.filter((e) => e.type === 'task_workflow.updated')
        assert.equal(wfEvents.length, 1)
        assert.deepEqual(wfEvents[0].payload, { task_id: taskId, workflow: null })
      } finally {
        await app.close()
      }
    })
  })

  it('pauses auto-gated workflow step in waiting_approval when agent asks for missing details', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(':memory:')
      const runner = createBobRunner({
        spawnFn: makeFakeSpawn((_cmd, args, options) => {
          const promptText = String(args[args.length - 1] ?? '')
          assert.ok(promptText.includes('Missing details guard'))
          db.createApproval({
            project_id: options.env.OWLERY_PROJECT_ID,
            task_id: options.env.OWLERY_TASK_ID,
            agent_id: options.env.OWLERY_AGENT_ID,
            agent_name: options.env.OWLERY_AGENT_NAME,
            title: 'Need clarification',
            brief: 'Which API endpoint and response shape should we use?',
          })
          return {
            code: 0,
            stdout: `${JSON.stringify({
              type: 'result',
              status: 'success',
              last_message: 'Asked user for missing details.',
              stats: { session_costs: 0.01, task_id: 'sess-ask' },
            })}\n`,
          }
        }),
      })
      const emitted = []
      const bus = createEventBus({
        db,
        runner,
        apiUrl: 'http://127.0.0.1:0',
        maxHops: 5,
        emit: (ev) => emitted.push(ev),
      })
      try {
        const project = db.createProject({ name: 'Missing Details Test', path: dir })
        db.createAgent({ project_id: project.id, name: 'researcher', role_prompt: 'Research' })
        db.createAgent({ project_id: project.id, name: 'builder', role_prompt: 'Build' })
        const task = db.createTask({ project_id: project.id, title: 'Ambiguous task' })
        db.createTaskWorkflow({
          project_id: project.id,
          task_id: task.id,
          name: 'Auto Pipeline',
          steps: [
            { agent: 'researcher', gate: 'auto' },
            { agent: 'builder', gate: 'auto' },
          ],
        })

        bus.startTaskWorkflow(task.id)
        await bus.waitForIdle()

        const wfAfter = db.getTaskWorkflow(task.id)
        assert.equal(wfAfter?.status, 'waiting_approval')
        assert.equal(wfAfter?.current_step_index, 0)
        assert.equal(wfAfter?.steps[0].status, 'waiting_approval')
        assert.equal(wfAfter?.steps[1].status, 'pending')
        assert.equal(db.listRuns(project.id, task.id).length, 1)
        assert.ok(emitted.some((e) => e.type === 'task_workflow.updated' && e.payload?.status === 'waiting_approval'))
      } finally {
        db.close()
      }
    })
  })

  it('runs final_orchestrator_review via Task Orchestrator workflow_complete and keeps worker outputs on agents', async () => {
    await withTempDir(async (dir) => {
      const app = await startServer({
        dbPath: path.join(dir, 'orch-final-complete.sqlite'),
        port: 0,
        worktreeRoot: path.join(dir, 'wt1'),
        spawnFn: makeFakeSpawn(async (_cmd, args, options) => {
          const prompt = args[args.length - 1]
          const isOrch = prompt.startsWith('# Task Orchestrator')
          if (isOrch) {
            assert.match(prompt, /Final Review:\s*yes/i)
            return {
              stdout:
                JSON.stringify({
                  type: 'result',
                  status: 'success',
                  last_message: JSON.stringify({
                    actions: [{ type: 'workflow_complete', summary: 'Shipped cleanly' }],
                  }),
                  stats: { session_costs: 0.01 },
                }) + '\n',
              code: 0,
            }
          }
          const agentName = options.env.OWLERY_AGENT_NAME
          return {
            stdout:
              JSON.stringify({
                type: 'result',
                status: 'success',
                last_message: `${agentName} internal step output`,
                stats: { session_costs: 0.01 },
              }) + '\n',
            code: 0,
          }
        }),
      })
      const appUrl = `http://127.0.0.1:${app.server.address().port}`
      try {
        const pRes = await apiJson(appUrl, 'POST', '/api/projects', { name: 'Routing', path: dir })
        const projectId = pRes.json.id
        await apiJson(appUrl, 'POST', `/api/projects/${projectId}/agents`, {
          name: 'builder',
          role_prompt: 'You are builder',
        })
        const tRes = await apiJson(appUrl, 'POST', `/api/projects/${projectId}/tasks`, {
          title: 'Final Orchestrator Complete',
          createWorktree: false,
        })
        const taskId = tRes.json.id
        await apiJson(appUrl, 'POST', `/api/tasks/${taskId}/workflow`, {
          name: 'Final Review Flow',
          final_orchestrator_review: true,
          auto_start: true,
          steps: [{ agent: 'builder', gate: 'auto' }],
        })
        await app.bus.waitForIdle()

        const wf = app.db.getTaskWorkflow(taskId)
        assert.equal(wf?.status, 'completed')

        const userMsgs = app.db.listMessages(projectId, undefined, 'user', taskId)
        const agentMsgs = app.db.listMessages(projectId, undefined, 'agents', taskId)
        const completions = userMsgs.filter(
          (m) => m.author_type === 'system' && m.body === 'Workflow "Final Review Flow" completed — Shipped cleanly',
        )
        assert.equal(completions.length, 1)
        assert.ok(!userMsgs.some((m) => m.author_type === 'agent'))
        assert.ok(agentMsgs.some((m) => m.author_name === 'builder' && m.body.includes('internal step output')))
        assert.ok(agentMsgs.some((m) => m.author_type === 'system' && m.body.includes('→ Orchestrator final review')))
        assert.ok(!userMsgs.some((m) => m.author_type === 'system' && m.body.includes('→ Orchestrator final review')))

        const runs = app.db.listRuns(projectId, taskId)
        assert.ok(runs.some((r) => r.actor_type === 'orchestrator' && r.agent_id === null))
      } finally {
        await app.close()
      }

      // Case 2: Orchestrator gate pauses workflow cleanly when Orchestrator returns workflow_pause
      const db = createDb(path.join(dir, 'orch-final-pause.sqlite'))
      try {
        const project = db.createProject({ name: 'Final Pause', path: dir })
        db.createAgent({ project_id: project.id, name: 'builder', role_prompt: 'Build' })
        const task = db.createTask({ project_id: project.id, title: 'Final pause task' })
        db.createTaskWorkflow({
          project_id: project.id,
          task_id: task.id,
          name: 'Final Pause Flow',
          final_orchestrator_review: true,
          steps: [{ agent: 'builder', gate: 'auto' }],
        })
        const bus = createEventBus({
          db,
          apiUrl: 'http://127.0.0.1:8787',
          runner: {
            run: async () => ({
              status: 'completed',
              output: 'Builder intermediate output',
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: null,
            }),
            runOrchestrator: async () => ({
              status: 'completed',
              output: JSON.stringify({
                actions: [
                  { type: 'reply_user', message: 'Holding release for verification.' },
                  { type: 'workflow_pause', reason: 'Awaiting manual check' },
                ],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: null,
            }),
            cancelRun: () => false,
            cancelRunAndWait: async () => false,
            getActiveRunIds: () => [],
          },
        })
        bus.startTaskWorkflow(task.id)
        await bus.waitForIdle()

        assert.equal(db.getTaskWorkflow(task.id)?.status, 'paused')
        const userMsgs = db.listMessages(project.id, undefined, 'user', task.id)
        const agentMsgs = db.listMessages(project.id, undefined, 'agents', task.id)
        assert.ok(userMsgs.some((m) => m.author_name === 'orchestrator' && m.body === 'Holding release for verification.'))
        assert.ok(!userMsgs.some((m) => m.author_name === 'builder'))
        assert.ok(agentMsgs.some((m) => m.author_name === 'builder' && m.body === 'Builder intermediate output'))
      } finally {
        db.close()
      }
    })
  })

  it('runs a second workflow (PR Review & Fix) after the first completes while preserving history', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'sequential-wf.sqlite'))
      const executed = []
      const project = db.createProject({ name: 'Lifecycle', path: dir })
      for (const name of ['builder', 'reviewer']) {
        db.createAgent({ project_id: project.id, name, role_prompt: `Role ${name}` })
      }
      const task = db.createTask({
        project_id: project.id,
        title: 'Full Lifecycle Task',
        source_url: 'https://github.com/acme/repo/issues/7',
      })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async (input) => {
            executed.push({
              agent: input.agent.name,
              workflowId: input.workflowContext?.workflowId ?? null,
              stepIndex: input.workflowContext?.stepIndex ?? null,
            })
            return {
              status: 'completed',
              output: `${input.agent.name} finished ${input.workflowContext?.workflowName}`,
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: null,
            }
          },
          runOrchestrator: async () => ({
            status: 'completed',
            output: '{"actions":[]}',
            error: null,
            costUsd: 0,
            sessionCostUsd: 0,
            sessionId: null,
          }),
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          getActiveRunIds: () => [],
        },
      })

      try {
        // 1st workflow: Feature Build
        const wf1 = db.createTaskWorkflow({
          project_id: project.id,
          task_id: task.id,
          name: 'Feature Build',
          steps: [{ agent: 'builder', gate: 'auto' }],
        })
        bus.startTaskWorkflow(task.id, 'Implement feature')
        await bus.waitForIdle()

        assert.equal(db.getTaskWorkflow(task.id)?.id, wf1.id)
        assert.equal(db.getTaskWorkflow(task.id)?.status, 'completed')

        // Guards: pause/complete on completed workflow throw 409; cancel is a no-op preserving 'completed'
        assert.throws(() => bus.pauseTaskWorkflow(task.id, 'no'), (err) => err.statusCode === 409)
        assert.throws(() => bus.completeTaskWorkflow(task.id, 'no'), (err) => err.statusCode === 409)
        assert.equal(bus.cancelTaskWorkflow(task.id)?.status, 'completed')
        assert.equal(db.getTaskWorkflowById(wf1.id)?.status, 'completed')

        // 2nd workflow: PR Review & Fix with approval gate + send-back + advance + pause/resume
        const wf2 = db.createTaskWorkflow({
          project_id: project.id,
          task_id: task.id,
          name: 'PR Review & Fix',
          max_loops: 2,
          steps: [
            { agent: 'reviewer', gate: 'approval' },
            { agent: 'builder', gate: 'auto' },
          ],
        })
        assert.equal(db.getTaskWorkflow(task.id)?.id, wf2.id)

        bus.startTaskWorkflow(task.id, 'Address PR review comments')
        await bus.waitForIdle()

        // Stopped at approval gate for wf2 step 0
        assert.equal(db.getTaskWorkflow(task.id)?.id, wf2.id)
        assert.equal(db.getTaskWorkflow(task.id)?.status, 'waiting_approval')

        // Send-back on wf2
        bus.sendBackTaskWorkflow(task.id, 'reviewer', 'Check edge case')
        await bus.waitForIdle()
        assert.equal(db.getTaskWorkflow(task.id)?.loop_count, 1)
        assert.equal(db.getTaskWorkflow(task.id)?.status, 'waiting_approval')

        // Pause & resume on wf2
        bus.pauseTaskWorkflow(task.id, 'Hold on')
        assert.equal(db.getTaskWorkflow(task.id)?.status, 'paused')

        // Advance wf2 -> runs builder -> completes wf2
        bus.advanceTaskWorkflow(task.id, 'Approved review findings')
        await bus.waitForIdle()

        const wf2Final = db.getTaskWorkflow(task.id)
        assert.equal(wf2Final?.id, wf2.id)
        assert.equal(wf2Final?.status, 'completed')
        assert.ok(wf2Final?.completed_at)

        // History preserves both workflows newest-first, and wf1 was never mutated
        const history = db.listTaskWorkflows(task.id)
        assert.deepEqual(
          history.map((w) => ({ id: w.id, name: w.name, status: w.status })),
          [
            { id: wf2.id, name: 'PR Review & Fix', status: 'completed' },
            { id: wf1.id, name: 'Feature Build', status: 'completed' },
          ],
        )
        assert.equal(history[1].steps[0].attempts, 1)
        assert.equal(history[0].steps[0].attempts, 2)
        assert.equal(history[0].steps[1].attempts, 1)

        // Verify executions targeted the right workflow IDs
        assert.deepEqual(executed, [
          { agent: 'builder', workflowId: wf1.id, stepIndex: 0 },
          { agent: 'reviewer', workflowId: wf2.id, stepIndex: 0 },
          { agent: 'reviewer', workflowId: wf2.id, stepIndex: 0 },
          { agent: 'builder', workflowId: wf2.id, stepIndex: 1 },
        ])
      } finally {
        db.close()
      }
    })
  })

  it('links unlinked worker pending approvals to the active workflow step and emits approval.updated', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'link-approval.sqlite'))
      const emitted = []
      const project = db.createProject({ name: 'LinkAppr', path: dir })
      const builder = db.createAgent({ project_id: project.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: project.id, title: 'Link approval task' })
      db.createTaskWorkflow({
        project_id: project.id,
        task_id: task.id,
        name: 'Link Flow',
        steps: [{ agent: 'builder', gate: 'auto' }],
      })

      let createdApprovalId = null
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => emitted.push(ev),
        runner: {
          run: async () => {
            const appr = db.createApproval({
              project_id: project.id,
              task_id: task.id,
              agent_id: builder.id,
              agent_name: 'builder',
              title: 'Clarify API',
              brief: 'Which response code?',
              workflow_step_index: null,
            })
            createdApprovalId = appr.id
            return { status: 'completed', output: 'Asked user', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
          },
          runOrchestrator: async () => ({ status: 'completed', output: '{"actions":[]}', error: null, costUsd: 0, sessionCostUsd: 0, sessionId: null }),
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          cancelAllRunsAndWait: async () => {},
          getActiveRunIds: () => [],
        },
      })

      try {
        bus.startTaskWorkflow(task.id)
        await bus.waitForIdle()

        assert.ok(createdApprovalId)
        assert.equal(db.getApproval(createdApprovalId)?.workflow_step_index, 0)
        assert.equal(db.getTaskWorkflow(task.id)?.status, 'waiting_approval')
        assert.ok(
          emitted.some(
            (e) =>
              e.type === 'approval.updated' &&
              e.payload?.id === createdApprovalId &&
              e.payload?.workflow_step_index === 0,
          ),
        )
      } finally {
        db.close()
      }
    })
  })

  it('pauses workflow when orchestrator gate fails, is cancelled, or returns non-transitioning actions', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'gate-deadlock.sqlite'))
      const project = db.createProject({ name: 'GateDeadlock', path: dir })
      db.createAgent({ project_id: project.id, name: 'builder', role_prompt: 'Build' })

      const modes = ['noop', 'failed', 'cancelled']
      try {
        for (const mode of modes) {
          const task = db.createTask({ project_id: project.id, title: `Gate ${mode}` })
          const wf = db.createTaskWorkflow({
            project_id: project.id,
            task_id: task.id,
            name: `Flow ${mode}`,
            steps: [{ agent: 'builder', gate: 'orchestrator' }],
          })
          const emitted = []
          const bus = createEventBus({
            db,
            apiUrl: 'http://127.0.0.1:8787',
            emit: (ev) => emitted.push(ev),
            runner: {
              run: async () => ({
                status: 'completed',
                output: 'step done',
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: null,
              }),
              runOrchestrator: async () => {
                if (mode === 'noop') {
                  return {
                    status: 'completed',
                    output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Still thinking' }] }),
                    error: null,
                    costUsd: 0.01,
                    sessionCostUsd: 0.01,
                    sessionId: 'o1',
                  }
                }
                if (mode === 'failed') {
                  return {
                    status: 'failed',
                    output: '',
                    error: 'rate limited',
                    costUsd: 0,
                    sessionCostUsd: 0,
                    sessionId: null,
                  }
                }
                return {
                  status: 'cancelled',
                  output: '',
                  error: null,
                  costUsd: 0,
                  sessionCostUsd: 0,
                  sessionId: null,
                }
              },
              cancelRun: () => false,
              cancelRunAndWait: async () => false,
              cancelAllRunsAndWait: async () => {},
              getActiveRunIds: () => [],
            },
          })

          bus.startTaskWorkflow(task.id)
          await bus.waitForIdle()

          const afterWf = db.getTaskWorkflowById(wf.id)
          assert.equal(afterWf?.status, 'paused', `expected paused for mode=${mode}`)
          assert.ok(afterWf?.last_error, `expected last_error for mode=${mode}`)
          assert.ok(
            emitted.some((e) => e.type === 'task_workflow.updated' && e.payload?.id === wf.id && e.payload?.status === 'paused'),
          )
        }
      } finally {
        db.close()
      }
    })
  })

  it('resumeTaskWorkflow rejects waiting_approval with 409 and advances past a completed step instead of re-running it', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'resume-guard.sqlite'))
      const project = db.createProject({ name: 'ResumeGuard', path: dir })
      db.createAgent({ project_id: project.id, name: 'a', role_prompt: 'A' })
      db.createAgent({ project_id: project.id, name: 'b', role_prompt: 'B' })
      const task = db.createTask({ project_id: project.id, title: 'Resume test' })
      const wf = db.createTaskWorkflow({
        project_id: project.id,
        task_id: task.id,
        name: 'Resume Flow',
        status: 'waiting_approval',
        current_step_index: 0,
        steps: [
          { agent: 'a', gate: 'approval', status: 'waiting_approval', attempts: 1 },
          { agent: 'b', gate: 'auto', status: 'pending', attempts: 0 },
        ],
      })

      const executed = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async (input) => {
            executed.push(input.agent.name)
            return { status: 'completed', output: 'done B', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
          },
          runOrchestrator: async () => ({ status: 'completed', output: '{"actions":[]}', error: null, costUsd: 0, sessionCostUsd: 0, sessionId: null }),
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          cancelAllRunsAndWait: async () => {},
          getActiveRunIds: () => [],
        },
      })

      try {
        // waiting_approval must reject with 409
        assert.throws(
          () => bus.resumeTaskWorkflow(task.id),
          (err) => err.statusCode === 409,
        )
        assert.deepEqual(executed, [])

        // paused with current step already completed advances to step 1 instead of re-running step 0
        db.updateTaskWorkflow(wf.id, {
          status: 'paused',
          current_step_index: 0,
          steps: [
            { agent: 'a', gate: 'auto', status: 'completed', summary: 'A finished', attempts: 1 },
            { agent: 'b', gate: 'auto', status: 'pending', attempts: 0 },
          ],
          last_error: 'Paused: reached budget cap ($1.00 / $1.00)',
        })

        bus.resumeTaskWorkflow(task.id)
        await bus.waitForIdle()

        assert.deepEqual(executed, ['b'])
        assert.equal(db.getTaskWorkflowById(wf.id)?.status, 'completed')
      } finally {
        db.close()
      }
    })
  })

  it('rejects forward workflow_send_back, resolves repeated agents backwards, clears target summary, and enters final_orchestrator_review from paused/running', async () => {
    await withTempDir(async (dir) => {
      const db = createDb(path.join(dir, 'sendback-safety.sqlite'))
      const project = db.createProject({ name: 'SendBackSafety', path: dir })
      db.createAgent({ project_id: project.id, name: 'dev', role_prompt: 'Dev' })
      db.createAgent({ project_id: project.id, name: 'qa', role_prompt: 'QA' })
      const task = db.createTask({ project_id: project.id, title: 'Send-back safety' })
      const wf = db.createTaskWorkflow({
        project_id: project.id,
        task_id: task.id,
        name: 'Repeated dev',
        final_orchestrator_review: true,
        max_loops: 3,
        steps: [
          { agent: 'dev', gate: 'auto' },
          { agent: 'qa', gate: 'auto' },
          { agent: 'dev', gate: 'approval' },
        ],
      })
      const executed = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async (input) => {
            executed.push(input.agent.name)
            return { status: 'completed', output: 'done dev', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
          },
          runOrchestrator: async () => ({
            status: 'completed',
            output: '{"actions":[{"type":"workflow_complete","summary":"Final OK"}]}',
            error: null,
            costUsd: 0,
            sessionCostUsd: 0,
            sessionId: null,
          }),
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          cancelAllRunsAndWait: async () => {},
          getActiveRunIds: () => [],
        },
      })

      try {
        db.updateTaskWorkflow(wf.id, {
          status: 'waiting_approval',
          current_step_index: 2,
          steps: [
            { agent: 'dev', gate: 'auto', status: 'completed', summary: 'old dev 0', attempts: 1 },
            { agent: 'qa', gate: 'auto', status: 'completed', summary: 'qa summary', attempts: 1 },
            { agent: 'dev', gate: 'approval', status: 'waiting_approval', summary: 'old dev 2', attempts: 1 },
          ],
        })

        // Forward jump from step 1 to step 2 must be rejected with 400
        db.updateTaskWorkflow(wf.id, { current_step_index: 1, status: 'paused' })
        assert.throws(
          () => bus.sendBackTaskWorkflow(task.id, 2, 'cannot skip ahead'),
          (err) => err.statusCode === 400,
        )

        // Repeated agent name resolves backwards from current_step_index=2 -> step 2 (not step 0), clearing stale summary on targetIdx
        db.updateTaskWorkflow(wf.id, { current_step_index: 2, status: 'waiting_approval' })
        bus.sendBackTaskWorkflow(task.id, 'dev', 'fix latest dev step')
        const afterSendBack = db.getTaskWorkflowById(wf.id)
        assert.equal(afterSendBack.current_step_index, 2)
        assert.equal(afterSendBack.steps[0].summary, 'old dev 0')
        assert.equal(afterSendBack.steps[2].summary, null)
        await bus.waitForIdle()

        // Advancing final step from paused with final_orchestrator_review enters waiting_orchestrator
        db.updateTaskWorkflow(wf.id, { status: 'paused', current_step_index: 2 })
        bus.advanceTaskWorkflow(task.id, 'Manual advance from paused')
        const afterAdvance = db.getTaskWorkflowById(wf.id)
        assert.equal(afterAdvance.status, 'waiting_orchestrator')
        assert.ok(executed.length >= 1)
        await bus.waitForIdle()
        assert.equal(db.getTaskWorkflowById(wf.id)?.status, 'completed')
      } finally {
        await bus.shutdown()
        db.close()
      }
    })
  })

  it('wakes Task Orchestrator to post a User Chat summary when an auto workflow (final_orchestrator_review=false) completes, without double-waking final_orchestrator_review=true', async () => {
    await withTempDir(async (dir) => {
      // Case 1: final_orchestrator_review = false (e.g., 1-step PR Review workflow)
      const db1 = createDb(path.join(dir, 'auto-complete-summary.sqlite'))
      const project1 = db1.createProject({ name: 'PRReviewProj', path: dir })
      db1.createAgent({ project_id: project1.id, name: 'reviewer', role_prompt: 'Review PRs' })
      const task1 = db1.createTask({ project_id: project1.id, title: 'Review PR #42' })
      db1.createTaskWorkflow({
        project_id: project1.id,
        task_id: task1.id,
        name: 'PR Review',
        final_orchestrator_review: false,
        steps: [{ agent: 'reviewer', instruction: 'Review PR diff', gate: 'auto' }],
      })

      const orchPrompts1 = []
      const bus1 = createEventBus({
        db: db1,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async () => ({
            status: 'completed',
            output: '## Report\nVerdict: Request Changes\n- High: Missing auth check on PATCH /api/projects',
            error: null,
            costUsd: 0.02,
            sessionCostUsd: 0.02,
            sessionId: null,
          }),
          runOrchestrator: async (input) => {
            orchPrompts1.push(input.prompt)
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [
                  {
                    type: 'reply_user',
                    message: 'PR #42 Review Summary — Verdict: Request Changes. High: missing auth check.',
                  },
                ],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: null,
            }
          },
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          cancelAllRunsAndWait: async () => {},
          getActiveRunIds: () => [],
        },
      })

      try {
        bus1.startTaskWorkflow(task1.id)
        await bus1.waitForIdle()

        assert.equal(db1.getTaskWorkflow(task1.id)?.status, 'completed')
        assert.equal(orchPrompts1.length, 1)
        assert.match(orchPrompts1[0], /workflow_completed/)
        assert.match(orchPrompts1[0], /PR Review/)
        assert.match(orchPrompts1[0], /reply_user/)
        assert.match(orchPrompts1[0], /worker:reviewer:latest/)

        const userMsgs = db1.listMessages(project1.id, undefined, 'user', task1.id)
        assert.ok(
          userMsgs.some(
            (m) =>
              m.author_type === 'agent' &&
              m.author_name === 'orchestrator' &&
              m.body.includes('PR #42 Review Summary'),
          ),
        )
      } finally {
        await bus1.shutdown()
        db1.close()
      }

      // Case 2: final_orchestrator_review = true must NOT double-wake after workflow_complete
      const db2 = createDb(path.join(dir, 'final-review-no-double-wake.sqlite'))
      const project2 = db2.createProject({ name: 'FinalReviewProj', path: dir })
      db2.createAgent({ project_id: project2.id, name: 'builder', role_prompt: 'Build' })
      const task2 = db2.createTask({ project_id: project2.id, title: 'Feature work' })
      db2.createTaskWorkflow({
        project_id: project2.id,
        task_id: task2.id,
        name: 'Build & Review',
        final_orchestrator_review: true,
        steps: [{ agent: 'builder', gate: 'auto' }],
      })

      let orchWakeCount2 = 0
      const bus2 = createEventBus({
        db: db2,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async () => ({
            status: 'completed',
            output: 'Implemented feature',
            error: null,
            costUsd: 0.01,
            sessionCostUsd: 0.01,
            sessionId: null,
          }),
          runOrchestrator: async () => {
            orchWakeCount2 += 1
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [
                  { type: 'reply_user', message: 'Feature shipped cleanly.' },
                  { type: 'workflow_complete', summary: 'Shipped' },
                ],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: null,
            }
          },
          cancelRun: () => false,
          cancelRunAndWait: async () => false,
          cancelAllRunsAndWait: async () => {},
          getActiveRunIds: () => [],
        },
      })

      try {
        bus2.startTaskWorkflow(task2.id)
        await bus2.waitForIdle()

        assert.equal(db2.getTaskWorkflow(task2.id)?.status, 'completed')
        assert.equal(orchWakeCount2, 1)
      } finally {
        await bus2.shutdown()
        db2.close()
      }
    })
  })

  it('cleans up worktree/sessions/notices on PATCH status=done, serves linked-pr & auto-links on create, and supports action=skip|dismiss on approvals', async () => {
    await withTempDir(async (dir) => {
      const repoDir = path.join(dir, 'repo')
      const wtRoot = path.join(dir, 'wt')
      fs.mkdirSync(repoDir, { recursive: true })
      fs.mkdirSync(wtRoot, { recursive: true })

      let orchCalls = 0
      const ghExecFn = async (_bin, args) => {
        if (args[0] === 'pr' && args[1] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                number: 448,
                title: 'Fix issue #447',
                url: 'https://github.com/acme/repo/pull/448',
                headRefName: '447-fix-bug',
                body: 'Closes #447',
                state: 'OPEN',
                isDraft: false,
                updatedAt: '2026-12-30T00:00:00Z',
                author: { login: 'alice' },
                repository: { nameWithOwner: 'acme/repo' },
              },
            ]),
            stderr: '',
          }
        }
        return { stdout: '[]', stderr: '' }
      }

      const app = await startServer({
        dbPath: path.join(dir, 'http.sqlite'),
        port: 0,
        worktreeRoot: wtRoot,
        enablePrWatcher: false,
        ghExecFn,
        spawnFn: makeFakeSpawn(() => {
          orchCalls += 1
          return {
            stdout: JSON.stringify({ type: 'result', status: 'success', last_message: 'ok' }) + '\n',
            code: 0,
          }
        }),
      })
      const addr = app.server.address()
      const baseUrl = `http://127.0.0.1:${addr.port}`

      try {
        const { json: project } = await apiJson(baseUrl, 'POST', '/api/projects', {
          name: 'HttpFlow',
          path: repoDir,
        })
        await apiJson(baseUrl, 'POST', `/api/projects/${project.id}/agents`, {
          name: 'builder',
          role_prompt: 'Build',
        })

        // Linked PR endpoint validation & hit
        const badNum = await apiJson(baseUrl, 'GET', `/api/projects/${project.id}/github/issues/abc/linked-pr`)
        assert.equal(badNum.status, 400)
        const linked = await apiJson(baseUrl, 'GET', `/api/projects/${project.id}/github/issues/447/linked-pr`)
        assert.equal(linked.status, 200)
        assert.equal(linked.json.available, true)
        assert.equal(linked.json.pr?.number, 448)

        // Task creation auto-links PR from source_url when autoLinkPr=true
        const { status: createStatus, json: linkedTask } = await apiJson(
          baseUrl,
          'POST',
          `/api/projects/${project.id}/tasks`,
          {
            title: 'Issue 447',
            source_url: 'https://github.com/acme/repo/issues/447',
            createWorktree: false,
            autoLinkPr: true,
          },
        )
        assert.equal(createStatus, 201)
        assert.equal(linkedTask.pr_url, 'https://github.com/acme/repo/pull/448')

        // PATCH status=done cleans up sessions, notices, and orchestrator state
        const builderAgent = app.db.getAgentByName(project.id, 'builder')
        app.db.upsertTaskSession(linkedTask.id, builderAgent.id, 'sess-cleanup', 0.5)
        app.db.updateTask(linkedTask.id, {
          orchestrator_session_id: 'orch-cleanup',
          orchestrator_cumulative_cost_usd: 0.25,
        })
        app.db.enqueueOrchestratorNotice({
          project_id: project.id,
          task_id: linkedTask.id,
          kind: 'worker_finished',
          payload: { agent: 'builder' },
        })
        const { status: patchStatus, json: doneTask } = await apiJson(
          baseUrl,
          'PATCH',
          `/api/tasks/${linkedTask.id}`,
          { status: 'done' },
        )
        assert.equal(patchStatus, 200)
        assert.equal(doneTask.status, 'done')
        assert.equal(doneTask.worktree_path, null)
        assert.equal(doneTask.orchestrator_session_id, null)
        assert.equal(doneTask.orchestrator_cumulative_cost_usd, 0)
        assert.ok(doneTask.closed_at)
        assert.deepEqual(app.db.listTaskSessions(linkedTask.id), [])
        assert.deepEqual(app.db.listUnconsumedOrchestratorNotices(linkedTask.id), [])

        // Workflow approval action: 'skip'
        const { json: skipTask } = await apiJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Skip approval task',
          createWorktree: false,
        })
        app.db.createTaskWorkflow({
          project_id: project.id,
          task_id: skipTask.id,
          name: 'Skip Flow',
          status: 'waiting_approval',
          current_step_index: 0,
          steps: [
            { agent: 'builder', gate: 'approval', status: 'waiting_approval', attempts: 1 },
            { agent: 'builder', gate: 'auto', status: 'pending', attempts: 0 },
          ],
        })
        const skipAp = app.db.createApproval({
          project_id: project.id,
          task_id: skipTask.id,
          agent_name: 'builder',
          title: 'Approve step 1',
          brief: 'Proceed?',
          workflow_step_index: 0,
        })
        const skipRes = await apiJson(baseUrl, 'POST', `/api/approvals/${skipAp.id}/decide`, {
          decision: 'rejected',
          action: 'skip',
          note: 'not needed',
        })
        assert.equal(skipRes.status, 200)
        assert.match(skipRes.json.message.body, /Skipped step on "Approve step 1"/)
        assert.equal(app.db.getTaskWorkflow(skipTask.id).steps[0].status, 'skipped')
        await app.bus.waitForIdle()

        // Workflow approval action: 'dismiss' pauses without re-running agent
        const { json: dismissWfTask } = await apiJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Dismiss wf task',
          createWorktree: false,
        })
        app.db.createTaskWorkflow({
          project_id: project.id,
          task_id: dismissWfTask.id,
          name: 'Dismiss Flow',
          status: 'waiting_approval',
          current_step_index: 0,
          steps: [{ agent: 'builder', gate: 'approval', status: 'waiting_approval', attempts: 1 }],
        })
        const dismissWfAp = app.db.createApproval({
          project_id: project.id,
          task_id: dismissWfTask.id,
          agent_name: 'builder',
          title: 'Hold step 1',
          brief: 'Wait',
          workflow_step_index: 0,
        })
        const runsBeforeDismiss = app.db.listRuns(project.id, dismissWfTask.id).length
        const dismissWfRes = await apiJson(baseUrl, 'POST', `/api/approvals/${dismissWfAp.id}/decide`, {
          decision: 'rejected',
          action: 'dismiss',
          note: 'later',
        })
        assert.equal(dismissWfRes.status, 200)
        assert.match(dismissWfRes.json.message.body, /Dismissed "Hold step 1"/)
        assert.equal(app.db.getTaskWorkflow(dismissWfTask.id).status, 'paused')
        assert.equal(app.db.listRuns(project.id, dismissWfTask.id).length, runsBeforeDismiss)

        // Non-workflow task approval action: 'dismiss' marks rejected without waking orchestrator
        const orchBefore = orchCalls
        const taskAp = app.db.createApproval({
          project_id: project.id,
          task_id: dismissWfTask.id,
          agent_name: 'orchestrator',
          title: 'Optional question',
          brief: 'Ignore me',
        })
        const dismissTaskApRes = await apiJson(baseUrl, 'POST', `/api/approvals/${taskAp.id}/decide`, {
          decision: 'approved',
          action: 'dismiss',
          note: 'dismissed note',
        })
        assert.equal(dismissTaskApRes.status, 200)
        assert.equal(dismissTaskApRes.json.approval.status, 'rejected')
        assert.equal(dismissTaskApRes.json.approval.decision_note, 'dismissed note')
        assert.match(dismissTaskApRes.json.message.body, /Dismissed "Optional question"/)
        await app.bus.waitForIdle()
        assert.equal(orchCalls, orchBefore)
        assert.deepEqual(app.db.listUnconsumedOrchestratorNotices(dismissWfTask.id), [])
      } finally {
        await app.close()
      }
    })
  })
})
