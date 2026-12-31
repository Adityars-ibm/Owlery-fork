import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDb } from '../server/db.ts'
import {
  normalizeTaskWorkflowSteps,
  normalizeWorkflowStepDefs,
  parseTaskWorkflowStepsJson,
  parseWorkflowStepDefsJson,
} from '../server/db/connection.ts'
import { createEventBus } from '../server/events.ts'
import { createApp } from '../server/index.ts'

function makeFakeRunner(onRun) {
  let active = new Map()
  return {
    async run(opts) {
      const controller = { cancelled: false }
      active.set(opts.runId, controller)
      try {
        return await onRun(opts, controller)
      } finally {
        active.delete(opts.runId)
      }
    },
    cancelRun(runId) {
      const c = active.get(runId)
      if (!c) return false
      c.cancelled = true
      return true
    },
    async cancelRunAndWait(runId) {
      return this.cancelRun(runId)
    },
    async cancelAllRunsAndWait() {
      for (const c of active.values()) c.cancelled = true
    },
    getActiveRunIds() {
      return [...active.keys()]
    },
  }
}

async function requestJson(baseUrl, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  return { status: res.status, json }
}

function makeTempEnv(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const dbPath = path.join(dir, 'test.sqlite')
  const db = createDb(dbPath)
  const events = []
  const project = db.createProject({ name: 'Cmd Test', path: dir })
  const task = db.createTask({ project_id: project.id, title: 'Verify command step' })
  return {
    dir,
    dbPath,
    db,
    events,
    project,
    task,
    cleanup: () => {
      db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('workflow command step schema normalization', () => {
  it('supports backward-compatible agent steps and validates command steps', () => {
    const legacy = normalizeWorkflowStepDefs([
      { agent: 'engineer', gate: 'auto', instruction: 'Build it' },
    ])
    assert.deepEqual(legacy, [
      { agent: 'engineer', gate: 'auto', instruction: 'Build it' },
    ])

    const cmd = normalizeWorkflowStepDefs([
      {
        type: 'command',
        command: '  npm test  ',
        timeout_sec: 120,
        on_fail: 'send_back',
        save_artifact: false,
        gate: 'approval',
      },
    ])
    assert.deepEqual(cmd, [
      {
        type: 'command',
        command: 'npm test',
        timeout_sec: 120,
        on_fail: 'send_back',
        save_artifact: false,
        agent: 'verify',
        gate: 'approval',
      },
    ])

    assert.throws(() => normalizeWorkflowStepDefs([{ type: 'bogus', agent: 'a', gate: 'auto' }]), /type/)
    assert.throws(() => normalizeWorkflowStepDefs([{ type: 'command', command: '   ', gate: 'auto' }]), /empty/)
    assert.throws(() => normalizeWorkflowStepDefs([{ type: 'command', gate: 'auto' }]), /command/)
    assert.throws(
      () => normalizeWorkflowStepDefs([{ type: 'command', command: 'x'.repeat(4001), gate: 'auto' }]),
      /4000/,
    )
    assert.throws(
      () => normalizeWorkflowStepDefs([{ type: 'command', command: 'echo hi', timeout_sec: 4, gate: 'auto' }]),
      /timeout_sec/,
    )
    assert.throws(
      () => normalizeWorkflowStepDefs([{ type: 'command', command: 'echo hi', timeout_sec: 3601, gate: 'auto' }]),
      /timeout_sec/,
    )
    assert.throws(
      () => normalizeWorkflowStepDefs([{ type: 'command', command: 'echo hi', on_fail: 'ignore', gate: 'auto' }]),
      /on_fail/,
    )
    assert.throws(
      () => normalizeWorkflowStepDefs([{ type: 'command', command: 'echo hi', save_artifact: 'yes', gate: 'auto' }]),
      /save_artifact/,
    )
  })

  it('round-trips command fields and execution metadata through task workflow JSON helpers', () => {
    const normalized = normalizeTaskWorkflowSteps([
      {
        type: 'command',
        agent: 'tests',
        command: 'echo ok',
        timeout_sec: 60,
        on_fail: 'pause',
        save_artifact: true,
        gate: 'auto',
        status: 'completed',
        attempts: 1,
        run_id: 'run-123',
        summary: 'exit 0',
        exit_code: 0,
        duration_ms: 42,
        artifact_id: 'art-456',
      },
    ])
    const json = JSON.stringify(normalized)
    const parsedState = parseTaskWorkflowStepsJson(json)
    assert.deepEqual(parsedState, normalized)

    const parsedDef = parseWorkflowStepDefsJson(JSON.stringify([{ type: 'command', command: 'pwd', gate: 'auto' }]))
    assert.equal(parsedDef[0].type, 'command')
    assert.equal(parsedDef[0].agent, 'verify')
    assert.equal(parsedDef[0].command, 'pwd')
  })
})

describe('workflow command step execution', () => {
  it('runs passing command step (gate: auto) with zero LLM cost and saves Proof-of-Work artifact', async () => {
    const env = makeTempEnv('owlery-cmd-pass-')
    const bus = createEventBus({
      db: env.db,
      runner: makeFakeRunner(async () => ({ output: 'unused', costUsd: 0, status: 'completed' })),
      apiUrl: 'http://127.0.0.1:0',
      emit: (e) => env.events.push(e),
    })

    try {
      const wf = env.db.createTaskWorkflow({
        project_id: env.project.id,
        task_id: env.task.id,
        name: 'Verify Only',
        steps: [
          {
            type: 'command',
            agent: 'smoke',
            command: "echo 'hello ```world```' && pwd",
            gate: 'auto',
          },
        ],
      })

      bus.startTaskWorkflow(env.task.id)
      await bus.waitForIdle()

      const finalWf = env.db.getTaskWorkflowById(wf.id)
      assert.equal(finalWf.status, 'completed')
      assert.equal(finalWf.steps[0].status, 'completed')
      assert.equal(finalWf.steps[0].exit_code, 0)
      assert.equal(typeof finalWf.steps[0].duration_ms, 'number')
      assert.ok(finalWf.steps[0].artifact_id)

      const run = env.db.getRun(finalWf.steps[0].run_id)
      assert.equal(run.agent_id, null)
      assert.equal(run.actor_name, 'smoke')
      assert.equal(run.status, 'completed')
      assert.equal(run.cost_usd, 0)
      assert.match(run.output, /hello ```world```/)

      const artifact = env.db.getTaskArtifact(env.task.id, finalWf.steps[0].artifact_id)
      assert.ok(artifact)
      assert.equal(artifact.title, 'Proof of Work: smoke (PASS)')
      assert.equal(artifact.media_type, 'text/markdown')
      assert.match(artifact.content, /````text/)
      assert.match(artifact.content, /hello ```world```/)

      assert.ok(env.events.some((e) => e.type === 'run.created'))
      assert.ok(env.events.some((e) => e.type === 'run.delta'))
      assert.ok(env.events.some((e) => e.type === 'run.updated'))
      assert.ok(env.events.some((e) => e.type === 'task_artifact_created'))
    } finally {
      await bus.shutdown()
      env.cleanup()
    }
  })

  it('pauses for approval when passing command step has gate: approval', async () => {
    const env = makeTempEnv('owlery-cmd-approval-')
    const bus = createEventBus({
      db: env.db,
      runner: makeFakeRunner(async () => ({ output: 'unused', costUsd: 0, status: 'completed' })),
      apiUrl: 'http://127.0.0.1:0',
      emit: (e) => env.events.push(e),
    })

    try {
      const wf = env.db.createTaskWorkflow({
        project_id: env.project.id,
        task_id: env.task.id,
        name: 'Gated Verify',
        steps: [
          { type: 'command', command: 'echo "checks passed"', gate: 'approval' },
        ],
      })

      bus.startTaskWorkflow(env.task.id)
      await bus.waitForIdle()

      const waiting = env.db.getTaskWorkflowById(wf.id)
      assert.equal(waiting.status, 'waiting_approval')
      assert.equal(waiting.steps[0].status, 'waiting_approval')
      assert.equal(waiting.steps[0].exit_code, 0)
      assert.ok(waiting.steps[0].artifact_id)

      const approvals = env.db.listApprovals(env.project.id, 'pending')
      assert.equal(approvals.length, 1)
      assert.equal(approvals[0].workflow_step_index, 0)
      assert.equal(approvals[0].agent_name, 'verify')
      assert.match(approvals[0].brief, /checks passed/)

      bus.advanceTaskWorkflow(env.task.id, 'Looks good')
      const completed = env.db.getTaskWorkflowById(wf.id)
      assert.equal(completed.status, 'completed')
    } finally {
      await bus.shutdown()
      env.cleanup()
    }
  })

  it('pauses workflow on failing command step when on_fail is pause and respects save_artifact: false', async () => {
    const env = makeTempEnv('owlery-cmd-fail-pause-')
    const bus = createEventBus({
      db: env.db,
      runner: makeFakeRunner(async () => ({ output: 'unused', costUsd: 0, status: 'completed' })),
      apiUrl: 'http://127.0.0.1:0',
      emit: (e) => env.events.push(e),
    })

    try {
      const wf = env.db.createTaskWorkflow({
        project_id: env.project.id,
        task_id: env.task.id,
        name: 'Pause On Fail',
        steps: [
          {
            type: 'command',
            command: 'echo "boom" >&2 && exit 3',
            on_fail: 'pause',
            save_artifact: false,
            gate: 'auto',
          },
        ],
      })

      bus.startTaskWorkflow(env.task.id)
      await bus.waitForIdle()

      const paused = env.db.getTaskWorkflowById(wf.id)
      assert.equal(paused.status, 'paused')
      assert.equal(paused.steps[0].status, 'failed')
      assert.equal(paused.steps[0].exit_code, 3)
      assert.equal(paused.steps[0].artifact_id, null)
      assert.match(paused.last_error, /code 3/)

      const run = env.db.getRun(paused.steps[0].run_id)
      assert.equal(run.status, 'failed')
      assert.match(run.output, /boom/)
      assert.equal(env.db.listTaskArtifacts(env.task.id).length, 0)
    } finally {
      await bus.shutdown()
      env.cleanup()
    }
  })

  it('loops back to prior agent step on failure with on_fail: send_back and enforces max_loops', async () => {
    const env = makeTempEnv('owlery-cmd-sendback-')
    env.db.createAgent({
      project_id: env.project.id,
      name: 'engineer',
      role_prompt: 'Fix failing checks.',
    })
    const seenPrompts = []
    const flagFile = path.join(env.dir, 'fixed.flag')

    const bus = createEventBus({
      db: env.db,
      runner: makeFakeRunner(async (opts) => {
        seenPrompts.push(opts.prompt)
        if (seenPrompts.length >= 2) {
          fs.writeFileSync(flagFile, 'ok', 'utf8')
        }
        return { output: 'Attempted fix', costUsd: 0.01, status: 'completed' }
      }),
      apiUrl: 'http://127.0.0.1:0',
      emit: (e) => env.events.push(e),
    })

    try {
      // First: succeeds on loop 1
      const wf = env.db.createTaskWorkflow({
        project_id: env.project.id,
        task_id: env.task.id,
        name: 'Verified Impl',
        max_loops: 2,
        steps: [
          { agent: 'engineer', gate: 'auto', instruction: 'Implement feature' },
          {
            type: 'command',
            agent: 'verify',
            command: `test -f "${flagFile}" || (echo "missing flag" >&2 && exit 1)`,
            on_fail: 'send_back',
            gate: 'auto',
          },
        ],
      })

      bus.startTaskWorkflow(env.task.id)
      await bus.waitForIdle()

      const done = env.db.getTaskWorkflowById(wf.id)
      assert.equal(done.status, 'completed')
      assert.equal(done.loop_count, 1)
      assert.equal(done.steps[1].exit_code, 0)
      assert.equal(seenPrompts.length, 2)
      assert.match(seenPrompts[1], /missing flag/)
      assert.match(seenPrompts[1], /loop 1\/2/)

      // Second: hits max_loops = 1 and pauses
      const task2 = env.db.createTask({ project_id: env.project.id, title: 'Always fails' })
      const wf2 = env.db.createTaskWorkflow({
        project_id: env.project.id,
        task_id: task2.id,
        name: 'Loop Limit',
        max_loops: 1,
        steps: [
          { agent: 'engineer', gate: 'auto' },
          { type: 'command', command: 'echo "still broken" && exit 2', on_fail: 'send_back', gate: 'auto' },
        ],
      })

      bus.startTaskWorkflow(task2.id)
      await bus.waitForIdle()

      const paused = env.db.getTaskWorkflowById(wf2.id)
      assert.equal(paused.status, 'paused')
      assert.equal(paused.loop_count, 1)
      assert.equal(paused.steps[1].status, 'failed')
      assert.equal(paused.steps[1].exit_code, 2)
      assert.match(paused.last_error, /max loops reached 1\/1/)
    } finally {
      await bus.shutdown()
      env.cleanup()
    }
  })

  it('handles command timeout (exit 124) and clean cancellation', async () => {
    const env = makeTempEnv('owlery-cmd-timeout-cancel-')
    const bus = createEventBus({
      db: env.db,
      runner: makeFakeRunner(async () => ({ output: 'unused', costUsd: 0, status: 'completed' })),
      apiUrl: 'http://127.0.0.1:0',
      emit: (e) => env.events.push(e),
    })

    try {
      // Cancellation test
      const wfCancel = env.db.createTaskWorkflow({
        project_id: env.project.id,
        task_id: env.task.id,
        name: 'Cancellable',
        steps: [{ type: 'command', command: 'sleep 30', gate: 'auto' }],
      })
      const started = bus.startTaskWorkflow(env.task.id)
      const runningRunId = started.steps[0].run_id
      assert.ok(runningRunId)
      await new Promise((r) => setTimeout(r, 100))
      bus.cancelRun(runningRunId)
      await bus.waitForIdle()

      const cancelledRun = env.db.getRun(runningRunId)
      assert.equal(cancelledRun.status, 'cancelled')
      const pausedAfterCancel = env.db.getTaskWorkflowById(wfCancel.id)
      assert.equal(pausedAfterCancel.status, 'paused')

      // Timeout test (minimum valid timeout_sec is 5s)
      const taskTimeout = env.db.createTask({ project_id: env.project.id, title: 'Timeout task' })
      const wfTimeout = env.db.createTaskWorkflow({
        project_id: env.project.id,
        task_id: taskTimeout.id,
        name: 'Timeout Check',
        steps: [
          { type: 'command', command: 'echo "starting" && sleep 30', timeout_sec: 5, gate: 'auto' },
        ],
      })
      bus.startTaskWorkflow(taskTimeout.id)
      await bus.waitForIdle()

      const timedOutWf = env.db.getTaskWorkflowById(wfTimeout.id)
      assert.equal(timedOutWf.status, 'paused')
      assert.equal(timedOutWf.steps[0].status, 'failed')
      assert.equal(timedOutWf.steps[0].exit_code, 124)
      assert.match(timedOutWf.last_error, /timed out after 5s/)
      const timeoutRun = env.db.getRun(timedOutWf.steps[0].run_id)
      assert.equal(timeoutRun.status, 'failed')
    } finally {
      await bus.shutdown()
      env.cleanup()
    }
  })

  it('accepts command steps via workflow HTTP routes without requiring an agents row', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-cmd-http-'))
    const dbPath = path.join(tmpDir, 'owlery.sqlite')
    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      ghBin: 'false',
      port: 0,
      host: '127.0.0.1',
    })
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`

    try {
      const proj = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'HTTP Cmd Project',
        path: tmpDir,
      })
      assert.equal(proj.status, 201)

      const createdWf = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/${proj.json.id}/workflows`,
        {
          name: 'Shell Checks',
          steps: [
            { type: 'command', command: 'echo ok', on_fail: 'pause', gate: 'auto' },
          ],
        },
      )
      assert.equal(createdWf.status, 201)
      assert.equal(createdWf.json.steps[0].type, 'command')
      assert.equal(createdWf.json.steps[0].agent, 'verify')

      const task = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/${proj.json.id}/tasks`,
        { title: 'Run shell check', createWorktree: false },
      )
      assert.equal(task.status, 201)

      const proposed = await requestJson(
        baseUrl,
        'POST',
        `/api/tasks/${task.json.id}/workflow/propose`,
        { workflow_id: createdWf.json.id },
      )
      assert.equal(proposed.status, 201)
      assert.match(proposed.json.approval.brief, /`\[CMD\]`/)
      assert.match(proposed.json.approval.brief, /echo ok/)
    } finally {
      await app.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
