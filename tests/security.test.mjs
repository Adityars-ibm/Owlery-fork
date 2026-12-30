import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import { startServer } from '../server/index.ts'

function createFakeChild(onSpawn) {
  const child = new EventEmitter()
  child.pid = 4242
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => {
    child.emit('close', null, 'SIGTERM')
    return true
  }
  setImmediate(() => {
    const out = onSpawn()
    child.stdout.write(
      JSON.stringify({
        type: 'result',
        status: 'success',
        last_message: out,
        stats: { task_id: 'sec-sess', session_costs: 0.05 },
      }) + '\n',
    )
    child.stdout.end()
    child.emit('close', 0, null)
  })
  return child
}

function rawRequest(port, { method = 'GET', path = '/api/health', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers,
      },
      (res) => {
        let data = ''
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => {
          let json = null
          try {
            json = data ? JSON.parse(data) : null
          } catch {
            json = null
          }
          resolve({ status: res.statusCode, headers: res.headers, text: data, json })
        })
      },
    )
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

async function withApp(fn, extraOpts = {}) {
  const app = await startServer({
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 0,
    enablePrWatcher: false,
    ...extraOpts,
  })
  const addr = app.server.address()
  try {
    await fn({ app, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` })
  } finally {
    await app.close()
  }
}

describe('Security, Contracts & API optimizations', () => {
  it('blocks unauthorized Host, Origin, null Origin, and cross-site Sec-Fetch-Site with 403 and removes wildcard CORS', async () => {
    await withApp(async ({ port }) => {
      const badHost = await rawRequest(port, { headers: { Host: 'evil.example:8787' } })
      assert.equal(badHost.status, 403)

      const badOrigin = await rawRequest(port, { headers: { Origin: 'https://evil.example' } })
      assert.equal(badOrigin.status, 403)

      const nullOrigin = await rawRequest(port, { headers: { Origin: 'null' } })
      assert.equal(nullOrigin.status, 403)

      const crossSite = await rawRequest(port, { headers: { 'Sec-Fetch-Site': 'cross-site' } })
      assert.equal(crossSite.status, 403)

      const crossSitePadded = await rawRequest(port, { headers: { 'Sec-Fetch-Site': ' Cross-Site ' } })
      assert.equal(crossSitePadded.status, 403)

      // Loopback Origin allowed and echoed with Vary: Origin (never '*')
      const goodOrigin = await rawRequest(port, { headers: { Origin: 'http://127.0.0.1:5173' } })
      assert.equal(goodOrigin.status, 200)
      assert.equal(goodOrigin.headers['access-control-allow-origin'], 'http://127.0.0.1:5173')
      assert.equal(goodOrigin.headers['vary'], 'Origin')

      // CLI / non-browser request without Origin works and does NOT get wildcard ACAO
      const cliReq = await rawRequest(port)
      assert.equal(cliReq.status, 200)
      assert.equal(cliReq.headers['access-control-allow-origin'], undefined)
      assert.equal(cliReq.headers['vary'], 'Origin')
      assert.equal(cliReq.json.ok, true)
      assert.equal(cliReq.json.platform, process.platform)
      assert.equal(cliReq.json.native_folder_picker, process.platform === 'darwin')
    })
  })

  it('supports GET /api/projects/:id/runs?summary=1, GET /api/runs/:id, and messages.run_id', async () => {
    await withApp(async ({ app, port }) => {
      const proj = await rawRequest(port, {
        method: 'POST',
        path: '/api/projects',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Contracts', path: '/tmp/contracts' }),
      })
      assert.equal(proj.status, 201)

      const task = await rawRequest(port, {
        method: 'POST',
        path: `/api/projects/${proj.json.id}/tasks`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'T1', createWorktree: false }),
      })
      assert.equal(task.status, 201)

      const createdRun = app.db.createRun({
        project_id: proj.json.id,
        task_id: task.json.id,
        actor_type: 'orchestrator',
        actor_name: 'orchestrator',
        status: 'completed',
        prompt: 'VERY_LONG_PROMPT_PAYLOAD',
        output: 'VERY_LONG_OUTPUT_PAYLOAD',
      })

      // Default list returns full fields
      const fullRuns = await rawRequest(port, { path: `/api/projects/${proj.json.id}/runs` })
      assert.equal(fullRuns.status, 200)
      assert.equal(fullRuns.json[0].prompt, 'VERY_LONG_PROMPT_PAYLOAD')
      assert.equal(fullRuns.json[0].output, 'VERY_LONG_OUTPUT_PAYLOAD')

      // ?summary=1 omits large prompt and output blobs
      const summaryRuns = await rawRequest(port, {
        path: `/api/projects/${proj.json.id}/runs?summary=1`,
      })
      assert.equal(summaryRuns.status, 200)
      assert.equal(summaryRuns.json[0].id, createdRun.id)
      assert.equal(summaryRuns.json[0].prompt, '')
      assert.equal(summaryRuns.json[0].output, '')

      // GET /api/runs/:runId returns full single Run
      const singleRun = await rawRequest(port, { path: `/api/runs/${createdRun.id}` })
      assert.equal(singleRun.status, 200)
      assert.equal(singleRun.json.prompt, 'VERY_LONG_PROMPT_PAYLOAD')
      assert.equal(singleRun.json.output, 'VERY_LONG_OUTPUT_PAYLOAD')

      // Missing run returns 404
      const missingRun = await rawRequest(port, { path: '/api/runs/does-not-exist' })
      assert.equal(missingRun.status, 404)

      // Batch-enriched task listing
      const listTasks = await rawRequest(port, { path: `/api/projects/${proj.json.id}/tasks` })
      assert.equal(listTasks.status, 200)
      assert.equal(listTasks.json.length, 1)
      assert.deepEqual(listTasks.json[0].sessions, [])
      assert.equal(listTasks.json[0].workflow, null)

      const msg = await rawRequest(port, {
        method: 'POST',
        path: `/api/projects/${proj.json.id}/messages`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          author_type: 'agent',
          author_name: 'builder',
          body: 'Linked message',
          channel: 'agents',
          task_id: task.json.id,
          run_id: createdRun.id,
        }),
      })
      assert.equal(msg.status, 201)
      assert.equal(msg.json.run_id, createdRun.id)
    })
  })

  it('wakes builder directly when approving a PR-watcher approval during an active workflow and forwards deferred_delegations on guardrail_budget approve', async () => {
    const prompts = []
    await withApp(
      async ({ app, port }) => {
        const proj = app.db.createProject({ name: 'PrWf', path: '/tmp/prwf' })
        app.db.createAgent({ project_id: proj.id, name: 'builder', role_prompt: 'Build' })
        const task = app.db.createTask({ project_id: proj.id, title: 'PR fix', max_cost_usd: 1.0 })
        app.db.createTaskWorkflow({
          project_id: proj.id,
          task_id: task.id,
          name: 'CI pipeline',
          status: 'waiting_orchestrator',
          steps: [{ agent: 'builder', gate: 'orchestrator', status: 'waiting_orchestrator', attempts: 1 }],
        })
        const prApproval = app.db.createApproval({
          project_id: proj.id,
          task_id: task.id,
          agent_name: 'github',
          title: 'CI failed on PR #9',
          brief: 'unit-tests failed',
          next_agent: 'builder',
          next_prompt: 'Fix unit-tests on PR #9',
        })
        const decidePr = await rawRequest(port, {
          method: 'POST',
          path: `/api/approvals/${prApproval.id}/decide`,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'approved' }),
        })
        assert.equal(decidePr.status, 200)
        await app.bus.waitForIdle()
        assert.ok(prompts.some((p) => p.includes('Fix unit-tests on PR #9')))

        // deferred_delegations forwarded on guardrail_budget approval notice
        const task2 = app.db.createTask({ project_id: proj.id, title: 'Deferred', max_cost_usd: 0.5 })
        const budgetAp = app.db.createApproval({
          project_id: proj.id,
          task_id: task2.id,
          agent_name: 'orchestrator',
          kind: 'guardrail_budget',
          title: 'Budget reached',
          brief: 'Raise cap',
          payload_json: JSON.stringify({
            deferred_delegations: [{ type: 'delegate', agent: 'builder', prompt: 'Deferred work payload' }],
          }),
        })
        const decideBudget = await rawRequest(port, {
          method: 'POST',
          path: `/api/approvals/${budgetAp.id}/decide`,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'approved', new_max_cost_usd: 5.0 }),
        })
        assert.equal(decideBudget.status, 200)
        await app.bus.waitForIdle()
        assert.ok(prompts.some((p) => p.includes('Deferred work payload')))

        // PR-watcher approval with active workflow and exhausted budget still returns 200 + system notice
        const task3 = app.db.createTask({ project_id: proj.id, title: 'PR exhausted', max_cost_usd: 0.1 })
        app.db.createRun({
          project_id: proj.id,
          task_id: task3.id,
          actor_type: 'orchestrator',
          actor_name: 'orchestrator',
          status: 'completed',
          prompt: 'prior',
          cost_usd: 0.5,
        })
        app.db.createTaskWorkflow({
          project_id: proj.id,
          task_id: task3.id,
          name: 'Active wf',
          status: 'waiting_orchestrator',
          steps: [{ agent: 'builder', gate: 'orchestrator', status: 'waiting_orchestrator', attempts: 1 }],
        })
        const prApExhausted = app.db.createApproval({
          project_id: proj.id,
          task_id: task3.id,
          agent_name: 'github',
          title: 'CI failed on PR #10',
          brief: 'lint failed',
          next_agent: 'builder',
          next_prompt: 'Fix lint on PR #10',
        })
        const decideExhausted = await rawRequest(port, {
          method: 'POST',
          path: `/api/approvals/${prApExhausted.id}/decide`,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'approved' }),
        })
        assert.equal(decideExhausted.status, 200)
        assert.equal(decideExhausted.json.approval.status, 'approved')
        const msgs3 = app.db.listMessages(proj.id, 20, undefined, task3.id)
        assert.ok(msgs3.some((m) => m.body.includes('Could not wake @builder')))
      },
      {
        spawnFn: (_cmd, args) => {
          const prompt = String(args[args.length - 1] ?? '')
          prompts.push(prompt)
          return createFakeChild(() =>
            prompt.includes('# Task Orchestrator')
              ? JSON.stringify({ actions: [{ type: 'reply_user', message: 'Noted deferred.' }] })
              : 'Fixed PR #9',
          )
        },
      },
    )
  })
})
