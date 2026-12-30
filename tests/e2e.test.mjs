import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { createApp } from '../server/index.ts'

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

function makeFakeChild(stdoutJson, delayMs = 10) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => true
  setTimeout(() => {
    child.stdout.write(`${JSON.stringify(stdoutJson)}\n`)
    child.stdout.end()
    child.emit('close', 0, null)
  }, delayMs)
  return child
}

describe('Owlery HTTP E2E flow', () => {
  it('runs user -> builder -> reviewer handoff, saves memory, wakes manually, and cascades delete', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-e2e-test-'))
    const dbPath = path.join(dir, 'e2e.sqlite')

    const seenPrompts = []
    let app

    let builderCalls = 0
    const builderArgsLog = []
    const spawnFn = (_cmd, args, options) => {
      const prompt = args[args.length - 1]
      const agentName = options.env.OWLERY_AGENT_NAME
      const projectId = options.env.OWLERY_PROJECT_ID
      const agentId = options.env.OWLERY_AGENT_ID
      const apiUrl = options.env.OWLERY_API_URL
      seenPrompts.push({ agentName, prompt })

      if (agentName === 'builder') {
        builderArgsLog.push(args)
        builderCalls += 1
        if (builderCalls === 1) {
          assert.match(prompt, /Always return JSON from \/api routes/)
          assert.match(prompt, /Add \/health endpoint/)
          return makeFakeChild({
            type: 'result',
            status: 'completed',
            last_message: '@reviewer Done adding /health, please check',
            stats: { session_costs: 0.02, task_id: 'bob-task-builder-1' },
          })
        }
        return makeFakeChild({
          type: 'result',
          status: 'completed',
          last_message: 'Manual check complete',
          stats: { session_costs: 0.005, task_id: 'bob-task-builder-1' },
        })
      }

      if (agentName === 'reviewer') {
        assert.match(prompt, /Done adding \/health, please check/)
        const child = new EventEmitter()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => true

        // Simulate `owlery remember` saving an agent-scoped memory via HTTP API.
        fetch(`${apiUrl}/api/projects/${projectId}/memories`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            key: 'review-notes',
            content: '/health endpoint verified OK',
            agent_id: agentId,
          }),
        })
          .then((res) => {
            assert.equal(res.status, 201)
            child.stdout.write(
              `${JSON.stringify({
                type: 'result',
                status: 'completed',
                last_message: 'LGTM on /health',
                stats: { session_costs: 0.015 },
              })}\n`,
            )
            child.stdout.end()
            child.emit('close', 0, null)
          })
          .catch((err) => {
            child.emit('error', err)
          })

        return child
      }

      // Manual wake call for builder
      return makeFakeChild({
        type: 'result',
        status: 'completed',
        last_message: 'Manual check complete',
        stats: { session_costs: 0.005 },
      })
    }

    app = createApp({
      dbPath,
      spawnFn,
      bobBin: 'owlery-nonexistent-bob-bin',
      maxHops: 5,
      port: 0,
      host: '127.0.0.1',
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      // 1. Health check
      const health = await requestJson(baseUrl, 'GET', '/api/health')
      assert.equal(health.status, 200)
      assert.equal(health.json.ok, true)
      assert.equal(health.json.bobAvailable, false)

      // 2. Create project
      const projectRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'Owlery E2E',
        path: dir,
        description: 'End-to-end test repo',
      })
      assert.equal(projectRes.status, 201)
      const projectId = projectRes.json.id

      // 3. Create builder and reviewer agents
      const builderRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'builder',
        role_prompt: 'Build requested features.',
      })
      assert.equal(builderRes.status, 201)
      const builderId = builderRes.json.id

      const reviewerRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'reviewer',
        role_prompt: 'Review completed changes.',
        subscriptions: ['review-requested'],
      })
      assert.equal(reviewerRes.status, 201)
      const reviewerId = reviewerRes.json.id

      // 4. Add shared project memory
      const seedMemRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/memories`, {
        key: 'api-conventions',
        content: 'Always return JSON from /api routes',
        agent_id: null,
      })
      assert.equal(seedMemRes.status, 201)

      // 5. Post user message mentioning @builder (no auto-task creation)
      const postRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/messages`, {
        body: '@builder Add /health endpoint and hand off for review',
      })
      assert.equal(postRes.status, 201)
      assert.deepEqual(postRes.json.mentions, ['builder'])
      assert.equal(postRes.json.task_id, null)

      // Wait for builder + reviewer chain to finish.
      await app.bus.waitForIdle()

      // 8. Verify messages chain, hop counts, runs, costs, and memories
      const msgsRes = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/messages`)
      assert.equal(msgsRes.status, 200)
      const byAuthor = msgsRes.json.map((m) => ({
        author_type: m.author_type,
        author_name: m.author_name,
        body: m.body,
        hop_count: m.hop_count,
      }))
      assert.deepEqual(byAuthor, [
        {
          author_type: 'user',
          author_name: 'user',
          body: '@builder Add /health endpoint and hand off for review',
          hop_count: 0,
        },
        {
          author_type: 'agent',
          author_name: 'builder',
          body: '@reviewer Done adding /health, please check',
          hop_count: 1,
        },
        {
          author_type: 'agent',
          author_name: 'reviewer',
          body: 'LGTM on /health',
          hop_count: 2,
        },
      ])

      // Verify channel routing: user prompt -> user, builder handoff -> agents, reviewer reply (triggered from agents) -> agents
      assert.deepEqual(
        msgsRes.json.map((m) => m.channel),
        ['user', 'agents', 'agents'],
      )
      const userBoardRes = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/messages?channel=user`)
      assert.equal(userBoardRes.status, 200)
      assert.deepEqual(userBoardRes.json.map((m) => m.author_name), ['user'])

      const agentBoardRes = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/messages?channel=agents`)
      assert.equal(agentBoardRes.status, 200)
      assert.deepEqual(agentBoardRes.json.map((m) => m.author_name), ['builder', 'reviewer'])

      const badChannelRes = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/messages?channel=invalid`)
      assert.equal(badChannelRes.status, 400)

      const runsRes = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/runs`)
      assert.equal(runsRes.status, 200)
      assert.equal(runsRes.json.length, 2)
      assert.ok(runsRes.json.every((r) => r.status === 'completed'))
      const builderRun = runsRes.json.find((r) => r.agent_id === builderId)
      const reviewerRun = runsRes.json.find((r) => r.agent_id === reviewerId)
      assert.equal(builderRun.cost_usd, 0.02)
      assert.equal(reviewerRun.cost_usd, 0.015)

      const memsRes = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/memories`)
      assert.equal(memsRes.status, 200)
      assert.equal(memsRes.json.length, 2)
      assert.ok(
        memsRes.json.some(
          (m) => m.agent_id === null && m.key === 'api-conventions' && m.content === 'Always return JSON from /api routes',
        ),
      )
      assert.ok(
        memsRes.json.some(
          (m) => m.agent_id === reviewerId && m.key === 'review-notes' && m.content === '/health endpoint verified OK',
        ),
      )

      // 9. Verify manual wake resumes the saved session for builder
      const wakeRes = await requestJson(baseUrl, 'POST', `/api/agents/${builderId}/wake`, {
        prompt: 'Run a quick manual check',
      })
      assert.equal(wakeRes.status, 201)
      await app.bus.waitForIdle()

      assert.equal(builderArgsLog.length, 2)
      assert.ok(!builderArgsLog[0].includes('--resume'))
      assert.ok(builderArgsLog[1].includes('--resume'))
      assert.equal(
        builderArgsLog[1][builderArgsLog[1].indexOf('--resume') + 1],
        'bob-task-builder-1',
      )

      // Verify PATCH /api/agents/:id resets bob_session_id to null
      const resetSessRes = await requestJson(baseUrl, 'PATCH', `/api/agents/${builderId}`, {
        bob_session_id: null,
      })
      assert.equal(resetSessRes.status, 200)
      assert.equal(resetSessRes.json.bob_session_id, null)

      const runsAfterWake = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/runs`)
      assert.equal(runsAfterWake.json.length, 3)

      // 10. Delete project and verify cleanup
      const delRes = await requestJson(baseUrl, 'DELETE', `/api/projects/${projectId}`)
      assert.equal(delRes.status, 200)
      assert.equal(delRes.json.ok, true)

      const agentsAfterDel = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/agents`)
      assert.equal(agentsAfterDel.status, 404)

      assert.ok(seenPrompts.length >= 2)
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports GET /api/fs/browse and POST /api/fs/pick-folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-fs-test-'))
    const dbPath = path.join(dir, 'fs.sqlite')
    const rootDir = path.join(dir, 'browse-root')
    const plainDir = path.join(rootDir, 'plain-app')
    const gitDir = path.join(rootDir, 'GitRepo')
    const hiddenDir = path.join(rootDir, '.secret')

    fs.mkdirSync(plainDir, { recursive: true })
    fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true })
    fs.mkdirSync(hiddenDir, { recursive: true })
    fs.writeFileSync(path.join(rootDir, 'not-a-dir.txt'), 'hello', 'utf8')

    let nextPick = `${gitDir}/`
    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      pickFolderFn: async () => nextPick,
      port: 0,
      host: '127.0.0.1',
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      // 1. Browse root excludes hidden dirs by default and flags .git repos
      const browseAll = await requestJson(
        baseUrl,
        'GET',
        `/api/fs/browse?path=${encodeURIComponent(rootDir)}`,
      )
      assert.equal(browseAll.status, 200)
      assert.equal(browseAll.json.path, path.resolve(rootDir))
      assert.equal(browseAll.json.parent, path.dirname(path.resolve(rootDir)))
      assert.deepEqual(browseAll.json.dirs, [
        { name: 'GitRepo', path: path.resolve(gitDir), isGitRepo: true },
        { name: 'plain-app', path: path.resolve(plainDir), isGitRepo: false },
      ])

      // 2. Hidden dir is included when query starts with '.'
      const browseHidden = await requestJson(
        baseUrl,
        'GET',
        `/api/fs/browse?path=${encodeURIComponent(rootDir)}&query=.s`,
      )
      assert.equal(browseHidden.status, 200)
      assert.deepEqual(browseHidden.json.dirs, [
        { name: '.secret', path: path.resolve(hiddenDir), isGitRepo: false },
      ])

      // 3. Case-insensitive query filtering
      const browseFiltered = await requestJson(
        baseUrl,
        'GET',
        `/api/fs/browse?path=${encodeURIComponent(rootDir)}&query=git`,
      )
      assert.equal(browseFiltered.status, 200)
      assert.deepEqual(browseFiltered.json.dirs, [
        { name: 'GitRepo', path: path.resolve(gitDir), isGitRepo: true },
      ])

      // 4. pick-folder trims trailing slash on selected path
      const picked = await requestJson(baseUrl, 'POST', '/api/fs/pick-folder')
      assert.equal(picked.status, 200)
      assert.deepEqual(picked.json, { path: gitDir, cancelled: false })

      // 5. pick-folder reports cancellation when pickFolderFn returns null
      nextPick = null
      const cancelled = await requestJson(baseUrl, 'POST', '/api/fs/pick-folder')
      assert.equal(cancelled.status, 200)
      assert.deepEqual(cancelled.json, { path: null, cancelled: true })
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports task lifecycle with real git worktree, per-task session resume, PR capture, and offboarding', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-task-e2e-'))
    const repoDir = path.join(dir, 'repo')
    const wtRoot = path.join(dir, 'worktrees')
    const dbPath = path.join(dir, 'tasks.sqlite')

    fs.mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['-C', repoDir, 'init'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Owlery Test'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8')
    execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'commit', '--no-gpg-sign', '-m', 'init'], { stdio: 'ignore' })

    let builderCalls = 0
    let orchCalls = 0
    const builderArgsLog = []
    const spawnFn = (_cmd, args) => {
      const prompt = args[args.length - 1]
      const isOrch = prompt.startsWith('# Task Orchestrator')
      if (isOrch) {
        orchCalls += 1
        if (orchCalls === 1) {
          return makeFakeChild({
            type: 'result',
            status: 'completed',
            last_message: JSON.stringify({
              actions: [{ type: 'delegate', agent: 'builder', prompt: 'Please implement /health' }],
            }),
            stats: { session_costs: 0.005, task_id: 'bob-orch-sess-1' },
          })
        }
        if (orchCalls === 2) {
          return makeFakeChild({
            type: 'result',
            status: 'completed',
            last_message: JSON.stringify({
              actions: [{ type: 'reply_user', message: 'Draft PR opened for /health.' }],
            }),
            stats: { session_costs: 0.005, task_id: 'bob-orch-sess-1' },
          })
        }
        if (orchCalls === 3) {
          return makeFakeChild({
            type: 'result',
            status: 'completed',
            last_message: JSON.stringify({
              actions: [{ type: 'delegate', agent: 'builder', prompt: 'Double-check status codes' }],
            }),
            stats: { session_costs: 0.005, task_id: 'bob-orch-sess-1' },
          })
        }
        return makeFakeChild({
          type: 'result',
          status: 'completed',
          last_message: JSON.stringify({
            actions: [{ type: 'reply_user', message: 'Status codes double-checked.' }],
          }),
          stats: { session_costs: 0.005, task_id: 'bob-orch-sess-1' },
        })
      }
      builderArgsLog.push(args)
      builderCalls += 1
      if (builderCalls === 1) {
        return makeFakeChild({
          type: 'result',
          status: 'completed',
          last_message: 'Opened draft PR https://github.com/acme/owlery/pull/7',
          stats: { session_costs: 0.02, task_id: 'bob-task-sess-1' },
        })
      }
      return makeFakeChild({
        type: 'result',
        status: 'completed',
        last_message: 'Follow-up complete',
        stats: { session_costs: 0.03, task_id: 'bob-task-sess-1' },
      })
    }

    const app = createApp({
      dbPath,
      spawnFn,
      bobBin: 'owlery-nonexistent-bob-bin',
      worktreeRoot: wtRoot,
      port: 0,
      host: '127.0.0.1',
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const projectRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'TaskRepo',
        path: repoDir,
      })
      assert.equal(projectRes.status, 201)
      const projectId = projectRes.json.id

      const builderRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'builder',
        role_prompt: 'Build features in isolated worktrees.',
      })
      assert.equal(builderRes.status, 201)
      const builderId = builderRes.json.id

      // 1. Create task -> creates real git worktree
      const taskRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/tasks`, {
        title: 'Add health check',
        description: 'Return ok JSON',
      })
      assert.equal(taskRes.status, 201)
      const taskId = taskRes.json.id
      const originalWorktreePath = taskRes.json.worktree_path
      const branchName = taskRes.json.branch_name
      assert.ok(branchName?.startsWith('owlery/'))
      assert.ok(originalWorktreePath && fs.existsSync(originalWorktreePath))

      // 2. Post first message scoped to task_id (no @mention required; Orchestrator routes to builder)
      const msg1 = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/messages`, {
        body: 'Please implement /health',
        task_id: taskId,
      })
      assert.equal(msg1.status, 201)
      await app.bus.waitForIdle()

      assert.equal(builderArgsLog.length, 1)
      assert.equal(builderArgsLog[0][builderArgsLog[0].indexOf('--workspace') + 1], originalWorktreePath)
      assert.ok(!builderArgsLog[0].includes('--resume'))

      // Verify PR URL captured + task session persisted + orchestrator session persisted
      const tasksAfterRun1 = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/tasks`)
      assert.equal(tasksAfterRun1.status, 200)
      assert.equal(tasksAfterRun1.json[0].pr_url, 'https://github.com/acme/owlery/pull/7')
      assert.equal(tasksAfterRun1.json[0].orchestrator_session_id, 'bob-orch-sess-1')
      assert.equal(tasksAfterRun1.json[0].sessions.length, 1)
      assert.equal(tasksAfterRun1.json[0].sessions[0].bob_session_id, 'bob-task-sess-1')
      assert.equal(tasksAfterRun1.json[0].sessions[0].cumulative_cost_usd, 0.02)

      // 3. Post follow-up message on same task -> Orchestrator delegates -> builder resumes task session
      const msg2 = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/messages`, {
        body: 'Double-check status codes',
        task_id: taskId,
      })
      assert.equal(msg2.status, 201)
      await app.bus.waitForIdle()

      assert.equal(builderArgsLog.length, 2)
      assert.ok(builderArgsLog[1].includes('--resume'))
      assert.equal(builderArgsLog[1][builderArgsLog[1].indexOf('--resume') + 1], 'bob-task-sess-1')

      // 4. Verify taskId message filtering
      await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/messages`, {
        body: 'General project note',
      })
      const taskMsgsRes = await requestJson(
        baseUrl,
        'GET',
        `/api/projects/${projectId}/messages?taskId=${encodeURIComponent(taskId)}`,
      )
      assert.equal(taskMsgsRes.status, 200)
      assert.ok(taskMsgsRes.json.length >= 4)
      assert.ok(taskMsgsRes.json.every((m) => m.task_id === taskId))

      // 5. Reset single (task, agent) session
      const delSessRes = await requestJson(
        baseUrl,
        'DELETE',
        `/api/tasks/${taskId}/sessions/${builderId}`,
      )
      assert.equal(delSessRes.status, 200)
      const tasksAfterReset = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/tasks`)
      assert.equal(tasksAfterReset.json[0].sessions.length, 0)

      // Re-create a session before completing so offboarding retirement is verified
      app.db.upsertTaskSession(taskId, builderId, 'bob-task-sess-2')

      // 6. Complete & offboard task
      const completeRes = await requestJson(baseUrl, 'POST', `/api/tasks/${taskId}/complete`, {
        summary: 'Shipped /health endpoint',
        saveToMemory: true,
      })
      assert.equal(completeRes.status, 200)
      assert.equal(completeRes.json.status, 'done')
      assert.ok(completeRes.json.closed_at)
      assert.equal(completeRes.json.worktree_path, null)
      assert.equal(completeRes.json.branch_name, branchName)
      assert.equal(completeRes.json.pr_url, 'https://github.com/acme/owlery/pull/7')
      assert.equal(fs.existsSync(originalWorktreePath), false)

      const tasksAfterComplete = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/tasks`)
      assert.equal(tasksAfterComplete.json[0].sessions.length, 0)
      assert.equal(tasksAfterComplete.json[0].orchestrator_session_id, null)

      const memsRes = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/memories`)
      assert.equal(memsRes.status, 200)
      assert.ok(
        memsRes.json.some(
          (m) => m.agent_id === null && m.content === 'Shipped /health endpoint',
        ),
      )
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('streams SSE events, uses explicit tasks with lazy per-task worktree, skips auto-task, and enforces cross-project isolation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-sse-explicit-'))
    const repoDir = path.join(dir, 'repo')
    const wtRoot = path.join(dir, 'worktrees')
    const dbPath = path.join(dir, 'sse.sqlite')

    fs.mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['-C', repoDir, 'init'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Owlery Test'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# SSE Repo\n', 'utf8')
    execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'commit', '--no-gpg-sign', '-m', 'init'], { stdio: 'ignore' })

    const workerArgs = []
    let orchTurn = 0
    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      worktreeRoot: wtRoot,
      port: 0,
      host: '127.0.0.1',
      spawnFn: (_cmd, args) => {
        const prompt = args[args.length - 1]
        const isOrch = prompt.startsWith('# Task Orchestrator')
        if (isOrch) {
          orchTurn += 1
          if (orchTurn === 1) {
            return makeFakeChild({
              type: 'result',
              status: 'completed',
              last_message: JSON.stringify({
                actions: [{ type: 'delegate', agent: 'researcher', prompt: 'Investigate caching' }],
              }),
              stats: { session_costs: 0.005 },
            })
          }
          if (orchTurn === 2) {
            return makeFakeChild({
              type: 'result',
              status: 'completed',
              last_message: JSON.stringify({
                actions: [{ type: 'reply_user', message: 'Caching research done.' }],
              }),
              stats: { session_costs: 0.005 },
            })
          }
          if (orchTurn === 3) {
            return makeFakeChild({
              type: 'result',
              status: 'completed',
              last_message: JSON.stringify({
                actions: [{ type: 'delegate', agent: 'builder', prompt: 'Implement caching layer' }],
              }),
              stats: { session_costs: 0.005 },
            })
          }
          return makeFakeChild({
            type: 'result',
            status: 'completed',
            last_message: JSON.stringify({
              actions: [{ type: 'reply_user', message: 'Caching layer implemented.' }],
            }),
            stats: { session_costs: 0.005 },
          })
        }
        workerArgs.push(args)
        return makeFakeChild({
          type: 'result',
          status: 'completed',
          last_message: 'Caching findings summary',
          stats: { session_costs: 0.01 },
        })
      },
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const sseAbort = new AbortController()

    try {
      const sseRes = await fetch(`${baseUrl}/api/events`, { signal: sseAbort.signal })
      assert.equal(sseRes.status, 200)
      const reader = sseRes.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      const readUntil = async (predicate) => {
        while (!predicate(buffer)) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
        }
        return buffer
      }

      // 1. Immediate connected SSE event
      await readUntil((buf) => buf.includes('"type":"connected"'))
      assert.match(buffer, /data: \{"type":"connected","projectId":null\}/)

      // 2. Setup project A + researcher & builder agents + explicit task (createWorktree: false)
      const projectRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'ProjectA',
        path: repoDir,
      })
      const projectAId = projectRes.json.id
      await requestJson(baseUrl, 'POST', `/api/projects/${projectAId}/agents`, {
        name: 'researcher',
        role_prompt: 'Research technical questions.',
      })
      await requestJson(baseUrl, 'POST', `/api/projects/${projectAId}/agents`, {
        name: 'builder',
        role_prompt: 'Build approved changes.',
      })

      const taskRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectAId}/tasks`, {
        title: 'investigate caching',
        createWorktree: false,
      })
      assert.equal(taskRes.status, 201)
      const taskAId = taskRes.json.id
      assert.equal(taskRes.json.worktree_path, null)

      // 3. Message on explicit task routes via Orchestrator -> researcher lazily creates & runs in task worktree and emits message.created + task.updated
      const resMsg = await requestJson(baseUrl, 'POST', `/api/projects/${projectAId}/messages`, {
        body: 'investigate caching',
        task_id: taskAId,
      })
      assert.equal(resMsg.status, 201)
      assert.equal(resMsg.json.task_id, taskAId)
      await readUntil((buf) => buf.includes('"type":"message.created"'))
      await readUntil((buf) => buf.includes('"type":"task.updated"'))
      assert.match(buffer, /"type":"message\.created"/)
      assert.match(buffer, /"type":"task\.updated"/)
      await app.bus.waitForIdle()

      const tasksAfterResearcher = await requestJson(baseUrl, 'GET', `/api/projects/${projectAId}/tasks`)
      const updatedTask = tasksAfterResearcher.json[0]
      assert.ok(updatedTask.worktree_path && fs.existsSync(updatedTask.worktree_path))
      assert.ok(updatedTask.branch_name?.startsWith('owlery/'))
      assert.equal(
        workerArgs[0][workerArgs[0].indexOf('--workspace') + 1],
        updatedTask.worktree_path,
      )

      // 3b. Follow-up message delegates to builder and reuses the same task git worktree
      const builderMsgRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectAId}/messages`, {
        body: 'implement caching layer',
        task_id: taskAId,
      })
      assert.equal(builderMsgRes.status, 201)
      await app.bus.waitForIdle()

      const tasksAfterBuilder = await requestJson(baseUrl, 'GET', `/api/projects/${projectAId}/tasks`)
      assert.equal(tasksAfterBuilder.json[0].worktree_path, updatedTask.worktree_path)
      assert.equal(
        workerArgs[1][workerArgs[1].indexOf('--workspace') + 1],
        updatedTask.worktree_path,
      )

      // 4. Posting a user message with no task_id does NOT auto-create a task
      const noTaskRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectAId}/messages`, {
        body: '@researcher quick question',
      })
      assert.equal(noTaskRes.status, 201)
      assert.equal(noTaskRes.json.task_id, null)
      await app.bus.waitForIdle()

      const tasksAfterNoTask = await requestJson(baseUrl, 'GET', `/api/projects/${projectAId}/tasks`)
      assert.equal(tasksAfterNoTask.json.length, 1)

      // 5. Cross-project isolation: projectB routes reject projectA task_id with 404
      const projectBRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'ProjectB',
        path: dir,
      })
      const projectBId = projectBRes.json.id
      const agentBRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectBId}/agents`, {
        name: 'builder',
        role_prompt: 'Build ProjectB.',
      })
      const agentBId = agentBRes.json.id

      const crossMsg = await requestJson(baseUrl, 'POST', `/api/projects/${projectBId}/messages`, {
        body: '@builder sneak into taskA',
        task_id: taskAId,
      })
      assert.equal(crossMsg.status, 404)

      const crossApproval = await requestJson(baseUrl, 'POST', `/api/projects/${projectBId}/approvals`, {
        title: 'Cross-project brief',
        brief: 'Should fail',
        task_id: taskAId,
      })
      assert.equal(crossApproval.status, 404)

      const crossWake = await requestJson(baseUrl, 'POST', `/api/agents/${agentBId}/wake`, {
        prompt: 'Sneak wake',
        task_id: taskAId,
      })
      assert.equal(crossWake.status, 404)
    } finally {
      sseAbort.abort()
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports Needs You approval inbox routing via Task Orchestrator, 409 double-decide, and reject with feedback', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-approval-e2e-'))
    const dbPath = path.join(dir, 'approvals.sqlite')

    const seenRuns = []
    let orchTurn = 0
    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      port: 0,
      host: '127.0.0.1',
      spawnFn: (_cmd, args, options) => {
        const prompt = args[args.length - 1]
        const isOrch = prompt.startsWith('# Task Orchestrator')
        if (isOrch) {
          orchTurn += 1
          seenRuns.push({ agent: 'orchestrator', taskId: options.env.OWLERY_TASK_ID || null, prompt })
          if (orchTurn === 1) {
            // Approved notice -> delegate to architect with brief + user note
            return makeFakeChild({
              type: 'result',
              status: 'completed',
              last_message: JSON.stringify({
                actions: [
                  {
                    type: 'delegate',
                    agent: 'architect',
                    prompt: 'Approved brief: Redis read-through cache with 5m TTL. User note: Go ahead',
                  },
                ],
              }),
              stats: { session_costs: 0.005 },
            })
          }
          if (orchTurn === 2) {
            return makeFakeChild({
              type: 'result',
              status: 'completed',
              last_message: JSON.stringify({
                actions: [{ type: 'reply_user', message: 'Architect completed the spec.' }],
              }),
              stats: { session_costs: 0.005 },
            })
          }
          if (orchTurn === 3) {
            // Rejected notice with feedback -> delegate to researcher to revise
            return makeFakeChild({
              type: 'result',
              status: 'completed',
              last_message: JSON.stringify({
                actions: [
                  {
                    type: 'delegate',
                    agent: 'researcher',
                    prompt: 'Revise eviction policy brief. User feedback: Also check caching tradeoffs',
                  },
                ],
              }),
              stats: { session_costs: 0.005 },
            })
          }
          return makeFakeChild({
            type: 'result',
            status: 'completed',
            last_message: JSON.stringify({
              actions: [{ type: 'reply_user', message: 'Researcher updated the brief.' }],
            }),
            stats: { session_costs: 0.005 },
          })
        }
        seenRuns.push({
          agent: options.env.OWLERY_AGENT_NAME,
          taskId: options.env.OWLERY_TASK_ID || null,
          prompt,
        })
        return makeFakeChild({
          type: 'result',
          status: 'completed',
          last_message: `Handled by ${options.env.OWLERY_AGENT_NAME}`,
          stats: { session_costs: 0.01 },
        })
      },
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const projectRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'ApprovalRepo',
        path: dir,
      })
      const projectId = projectRes.json.id

      await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'researcher',
        role_prompt: 'Research and submit briefs.',
      })
      const architectRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'architect',
        role_prompt: 'Write OpenSpec from approved briefs.',
        subscriptions: ['spec'],
      })
      const architectId = architectRes.json.id

      const taskRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/tasks`, {
        title: 'Caching research',
        createWorktree: false,
      })
      const taskId = taskRes.json.id

      // 1. Researcher submits approval brief
      const createApRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/approvals`, {
        agent_name: 'researcher',
        task_id: taskId,
        title: 'Cache architecture brief',
        brief: 'Recommend Redis read-through cache with 5m TTL.',
        next_agent: 'architect',
        next_prompt: 'Write the OpenSpec based on the approved brief.',
        next_event: 'spec',
      })
      assert.equal(createApRes.status, 201)
      const approvalId = createApRes.json.id
      assert.equal(createApRes.json.status, 'pending')

      await app.bus.waitForIdle()

      // Non-dispatching system notice posted on user board; architect has 0 runs
      const msgsAfterSubmit = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/messages?channel=user`)
      assert.equal(msgsAfterSubmit.json.length, 1)
      assert.equal(msgsAfterSubmit.json[0].author_type, 'system')
      assert.match(msgsAfterSubmit.json[0].body, /Cache architecture brief/)
      assert.equal(
        (await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/runs`)).json.filter(
          (r) => r.agent_id === architectId,
        ).length,
        0,
      )

      // 2. Filtering ?status=pending and invalid status 400
      const pendingRes = await requestJson(
        baseUrl,
        'GET',
        `/api/projects/${projectId}/approvals?status=pending`,
      )
      assert.equal(pendingRes.status, 200)
      assert.equal(pendingRes.json.length, 1)
      assert.equal(pendingRes.json[0].id, approvalId)

      const invalidStatusRes = await requestJson(
        baseUrl,
        'GET',
        `/api/projects/${projectId}/approvals?status=bogus`,
      )
      assert.equal(invalidStatusRes.status, 400)

      // 3. Approve -> wakes architect in same task with approved brief + user note
      const approveRes = await requestJson(baseUrl, 'POST', `/api/approvals/${approvalId}/decide`, {
        decision: 'approved',
        note: 'Go ahead',
      })
      assert.equal(approveRes.status, 200)
      assert.equal(approveRes.json.approval.status, 'approved')
      await app.bus.waitForIdle()

      const archRun = seenRuns.find((r) => r.agent === 'architect')
      assert.ok(archRun, 'expected architect to wake on approval')
      assert.equal(archRun.taskId, taskId)
      assert.match(archRun.prompt, /Redis read-through cache with 5m TTL/)
      assert.match(archRun.prompt, /Go ahead/)

      // 4. Double decide returns 409
      const doubleRes = await requestJson(baseUrl, 'POST', `/api/approvals/${approvalId}/decide`, {
        decision: 'rejected',
      })
      assert.equal(doubleRes.status, 409)

      // 5. Reject second approval with feedback note -> wakes researcher
      const ap2Res = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/approvals`, {
        agent_name: 'researcher',
        task_id: taskId,
        title: 'Eviction policy brief',
        brief: 'Use simple LRU.',
        next_agent: 'architect',
      })
      const rejectRes = await requestJson(baseUrl, 'POST', `/api/approvals/${ap2Res.json.id}/decide`, {
        decision: 'rejected',
        note: 'Also check caching tradeoffs',
      })
      assert.equal(rejectRes.status, 200)
      assert.equal(rejectRes.json.approval.status, 'rejected')
      await app.bus.waitForIdle()

      const researcherRun = seenRuns.find((r) => r.agent === 'researcher')
      assert.ok(researcherRun, 'expected researcher to wake on rejection with note')
      assert.equal(researcherRun.taskId, taskId)
      assert.match(researcherRun.prompt, /Also check caching tradeoffs/)
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports POST /api/runs/:runId/retry and GET /api/tasks/:taskId/git', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-retry-git-e2e-'))
    const repoDir = path.join(dir, 'repo')
    const wtRoot = path.join(dir, 'worktrees')
    const dbPath = path.join(dir, 'retry-git.sqlite')

    fs.mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['-C', repoDir, 'init'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Owlery Test'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Retry Repo\n', 'utf8')
    execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'commit', '--no-gpg-sign', '-m', 'init'], { stdio: 'ignore' })

    let callCount = 0
    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      worktreeRoot: wtRoot,
      port: 0,
      host: '127.0.0.1',
      spawnFn: () => {
        callCount += 1
        return makeFakeChild({
          type: 'result',
          status: callCount === 1 ? 'failed' : 'completed',
          last_message: callCount === 1 ? '' : 'Recovered on retry',
          stats: { session_costs: 0.01 },
        })
      },
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const projectRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'RetryGit',
        path: repoDir,
      })
      const projectId = projectRes.json.id
      const builderRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'builder',
        role_prompt: 'Build stuff.',
      })
      const builderId = builderRes.json.id

      const taskRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/tasks`, {
        title: 'Retry git status',
      })
      const taskId = taskRes.json.id
      const wtPath = taskRes.json.worktree_path

      // Modify a file inside the task worktree and verify GET /api/tasks/:taskId/git
      fs.writeFileSync(path.join(wtPath, 'README.md'), '# Retry Repo\nChanged\n', 'utf8')
      const gitRes = await requestJson(baseUrl, 'GET', `/api/tasks/${taskId}/git`)
      assert.equal(gitRes.status, 200)
      assert.equal(gitRes.json.isGitRepo, true)
      assert.equal(gitRes.json.branch, taskRes.json.branch_name)
      assert.equal(gitRes.json.worktreePath, wtPath)
      assert.deepEqual(gitRes.json.changedFiles, [{ status: 'M', path: 'README.md' }])
      assert.match(gitRes.json.diffStat, /README\.md/)

      const missingGitRes = await requestJson(baseUrl, 'GET', '/api/tasks/missing-id/git')
      assert.equal(missingGitRes.status, 404)

      // Initial wake fails -> retry succeeds with 201
      const wakeRes = await requestJson(baseUrl, 'POST', `/api/agents/${builderId}/wake`, {
        prompt: 'Do task',
        task_id: taskId,
      })
      assert.equal(wakeRes.status, 201)
      await app.bus.waitForIdle()

      const retryRes = await requestJson(baseUrl, 'POST', `/api/runs/${wakeRes.json.id}/retry`)
      assert.equal(retryRes.status, 201)
      assert.notEqual(retryRes.json.id, wakeRes.json.id)
      await app.bus.waitForIdle()
      assert.equal(app.db.getRun(retryRes.json.id).status, 'completed')

      // 404 for unknown run
      const missingRetryRes = await requestJson(baseUrl, 'POST', '/api/runs/missing-run/retry')
      assert.equal(missingRetryRes.status, 404)

      // 409 when agent paused
      await requestJson(baseUrl, 'PATCH', `/api/agents/${builderId}`, { status: 'paused' })
      const pausedRetryRes = await requestJson(baseUrl, 'POST', `/api/runs/${wakeRes.json.id}/retry`)
      assert.equal(pausedRetryRes.status, 409)

      // 409 when task done
      await requestJson(baseUrl, 'PATCH', `/api/agents/${builderId}`, { status: 'idle' })
      await requestJson(baseUrl, 'POST', `/api/tasks/${taskId}/complete`, { saveToMemory: false })
      const doneRetryRes = await requestJson(baseUrl, 'POST', `/api/runs/${wakeRes.json.id}/retry`)
      assert.equal(doneRetryRes.status, 409)
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports multi-workflow runs per task, source_url, GitHub import endpoints, and PR status refresh', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-multi-gh-e2e-'))
    const dbPath = path.join(dir, 'multi-gh.sqlite')

    const ghExecFn = async (_bin, args) => {
      if (args[0] === 'issue') {
        return {
          stdout: JSON.stringify([
            {
              number: 42,
              title: 'Fix login race condition',
              body: 'Details of the bug',
              url: 'https://github.com/acme/owlery/issues/42',
              state: 'OPEN',
              author: { login: 'octocat' },
              labels: [{ name: 'bug' }],
              updatedAt: '2026-01-01T00:00:00Z',
            },
          ]),
        }
      }
      if (args[0] === 'pr' && args[1] === 'list') {
        return {
          stdout: JSON.stringify([
            {
              number: 99,
              title: 'Add webhook retries',
              body: 'Implements exponential backoff',
              url: 'https://github.com/acme/owlery/pull/99',
              state: 'OPEN',
              isDraft: false,
              headRefName: 'feat/webhook-retries',
              baseRefName: 'main',
              author: { login: 'alice' },
              reviewDecision: 'REVIEW_REQUIRED',
              updatedAt: '2026-01-02T00:00:00Z',
            },
          ]),
        }
      }
      return { stdout: '[]' }
    }

    const fetchPrStatusFn = async (_repoPath, prUrl) => ({
      url: prUrl,
      number: 99,
      title: 'Add webhook retries',
      state: 'OPEN',
      isDraft: false,
      mergeable: 'MERGEABLE',
      reviewDecision: 'CHANGES_REQUESTED',
      headRefName: 'feat/webhook-retries',
      baseRefName: 'main',
      ciSummary: 'failing',
      checks: [
        { name: 'unit-tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://ci.example/1' },
      ],
      failedChecks: [
        { name: 'unit-tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://ci.example/1' },
      ],
      pendingChecks: [],
      reviews: [
        { id: 'rev-1', author: 'bob', state: 'CHANGES_REQUESTED', body: 'Please add timeout test', submittedAt: '2026-01-02T01:00:00Z' },
      ],
      latestFeedback: 'Please add timeout test',
      fetchedAt: '2026-01-02T01:05:00Z',
    })

    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      ghBin: 'owlery-nonexistent-gh-bin',
      ghExecFn,
      fetchPrStatusFn,
      enablePrWatcher: false,
      port: 0,
      host: '127.0.0.1',
      spawnFn: () =>
        makeFakeChild({
          type: 'result',
          status: 'completed',
          last_message: 'Step completed cleanly',
          stats: { session_costs: 0.01 },
        }),
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const projectRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'GitHubTest',
        path: dir,
      })
      const projectId = projectRes.json.id

      await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'builder',
        role_prompt: 'Build.',
      })
      await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'reviewer',
        role_prompt: 'Review.',
      })

      // 1. GitHub Issues & PRs endpoints
      const issuesRes = await requestJson(
        baseUrl,
        'GET',
        `/api/projects/${projectId}/github/issues?assignee=@me&state=open`,
      )
      assert.equal(issuesRes.status, 200)
      assert.equal(issuesRes.json.available, true)
      assert.equal(issuesRes.json.items.length, 1)
      assert.equal(issuesRes.json.items[0].number, 42)

      const prsRes = await requestJson(
        baseUrl,
        'GET',
        `/api/projects/${projectId}/github/prs?filter=review-requested&state=open`,
      )
      assert.equal(prsRes.status, 200)
      assert.equal(prsRes.json.available, true)
      assert.equal(prsRes.json.items.length, 1)
      assert.equal(prsRes.json.items[0].number, 99)

      // 2. Create task with source_url, pr_url, branch_name
      const taskRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/tasks`, {
        title: 'PR #99: Add webhook retries',
        source_url: 'https://github.com/acme/owlery/issues/42',
        pr_url: 'https://github.com/acme/owlery/pull/99',
        branch_name: 'feat/webhook-retries',
        createWorktree: false,
      })
      assert.equal(taskRes.status, 201)
      assert.equal(taskRes.json.source_url, 'https://github.com/acme/owlery/issues/42')
      assert.equal(taskRes.json.pr_url, 'https://github.com/acme/owlery/pull/99')
      assert.equal(taskRes.json.branch_name, 'feat/webhook-retries')
      const taskId = taskRes.json.id

      // 3. PR status cached (null) -> refresh -> cached populated
      const initialStatus = await requestJson(baseUrl, 'GET', `/api/tasks/${taskId}/pr-status`)
      assert.equal(initialStatus.status, 200)
      assert.equal(initialStatus.json, null)

      const refreshed = await requestJson(baseUrl, 'POST', `/api/tasks/${taskId}/pr-status/refresh`)
      assert.equal(refreshed.status, 200)
      assert.equal(refreshed.json.number, 99)
      assert.equal(refreshed.json.ciSummary, 'failing')
      assert.equal(refreshed.json.reviewDecision, 'CHANGES_REQUESTED')

      const cachedAfter = await requestJson(baseUrl, 'GET', `/api/tasks/${taskId}/pr-status`)
      assert.equal(cachedAfter.status, 200)
      assert.equal(cachedAfter.json.number, 99)

      // 4. Multi-workflow lifecycle: attach 1st workflow -> reject 2nd active with 409 -> complete 1st -> attach 2nd -> list returns both newest-first
      const wf1Res = await requestJson(baseUrl, 'POST', `/api/tasks/${taskId}/workflow`, {
        name: 'Feature Build',
        steps: [{ agent: 'builder', gate: 'auto' }],
      })
      assert.equal(wf1Res.status, 201)

      const conflictRes = await requestJson(baseUrl, 'POST', `/api/tasks/${taskId}/workflow`, {
        name: 'Duplicate Active',
        steps: [{ agent: 'reviewer', gate: 'auto' }],
      })
      assert.equal(conflictRes.status, 409)

      const startRes = await requestJson(baseUrl, 'POST', `/api/tasks/${taskId}/workflow/start`, {
        prompt: 'Implement it',
      })
      assert.equal(startRes.status, 200)
      await app.bus.waitForIdle()

      const wf1Done = await requestJson(baseUrl, 'GET', `/api/tasks/${taskId}/workflow`)
      assert.equal(wf1Done.status, 200)
      assert.equal(wf1Done.json.status, 'completed')

      const wf2Res = await requestJson(baseUrl, 'POST', `/api/tasks/${taskId}/workflow`, {
        name: 'PR Review & Fix',
        steps: [{ agent: 'reviewer', gate: 'auto' }],
      })
      assert.equal(wf2Res.status, 201)
      assert.equal(wf2Res.json.name, 'PR Review & Fix')

      const historyRes = await requestJson(baseUrl, 'GET', `/api/tasks/${taskId}/workflows`)
      assert.equal(historyRes.status, 200)
      assert.equal(historyRes.json.length, 2)
      assert.equal(historyRes.json[0].id, wf2Res.json.id)
      assert.equal(historyRes.json[1].id, wf1Res.json.id)
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('routes untagged Task Room message -> parallel delegation -> task_memories REST/SSE -> guardrail approval -> completion', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-orch-e2e-'))
    const dbPath = path.join(dir, 'orch-e2e.sqlite')

    let orchTurn = 0
    const orchArgsLog = []
    const workerStartOrder = []
    let releaseWorkers = null
    let workersArrived = 0
    const bothWorkersStarted = new Promise((resolve) => {
      releaseWorkers = resolve
    })

    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      port: 0,
      host: '127.0.0.1',
      spawnFn: (_cmd, args, options) => {
        const prompt = args[args.length - 1]
        const isOrch = prompt.startsWith('# Task Orchestrator')
        if (isOrch) {
          orchTurn += 1
          orchArgsLog.push(args)
          if (orchTurn === 1) {
            return makeFakeChild({
              type: 'result',
              status: 'completed',
              last_message: JSON.stringify({
                actions: [
                  {
                    type: 'update_task_memory',
                    key: 'goal',
                    content: 'Investigate Safari OAuth failure and inspect PR #14',
                  },
                  {
                    type: 'reply_user',
                    message: 'On it — dispatching researcher and reviewer in parallel.',
                  },
                  {
                    type: 'delegate',
                    agent: 'researcher',
                    prompt: 'Investigate Safari OAuth failure',
                    max_turns: 15,
                  },
                  {
                    type: 'delegate',
                    agent: 'reviewer',
                    prompt: 'Check if PR #14 touched auth middleware',
                    max_turns: 10,
                  },
                ],
              }),
              stats: { session_costs: 0.02, task_id: 'orch-sess-e2e' },
            })
          }
          // Wait if only one parallel worker has reported back before guardrail trips
          if (!prompt.includes('worker:researcher:latest') || !prompt.includes('worker:reviewer:latest')) {
            return makeFakeChild({
              type: 'result',
              status: 'completed',
              last_message: JSON.stringify({
                actions: [{ type: 'wait', reason: 'Waiting for remaining worker' }],
              }),
              stats: { session_costs: 0.01, task_id: 'orch-sess-e2e' },
            })
          }
          // After budget guardrail approved with unlimited: true and both reports present
          return makeFakeChild({
            type: 'result',
            status: 'completed',
            last_message: JSON.stringify({
              actions: [
                {
                  type: 'complete',
                  summary: 'Both checks complete: Safari SameSite cookie bug confirmed and PR #14 modified auth middleware.',
                },
              ],
            }),
            stats: { session_costs: 0.02, task_id: 'orch-sess-e2e' },
          })
        }

        const agentName = options.env.OWLERY_AGENT_NAME
        workerStartOrder.push(agentName)
        workersArrived += 1
        const child = new EventEmitter()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => true

        if (workersArrived === 2) {
          releaseWorkers()
        }

        bothWorkersStarted.then(() => {
          const msg =
            agentName === 'researcher'
              ? 'Found issue.\n\n## Report\nSafari rejects SameSite=None without Secure.'
              : 'Reviewed PR.\n\n## Report\nPR #14 touched server/auth.ts line 42.'
          child.stdout.write(
            `${JSON.stringify({
              type: 'result',
              status: 'completed',
              last_message: msg,
              stats: { session_costs: 0.30, task_id: `sess-${agentName}` },
            })}\n`,
          )
          child.stdout.end()
          child.emit('close', 0, null)
        })

        return child
      },
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const sseAbort = new AbortController()
    const sseEvents = []

    try {
      const sseRes = await fetch(`${baseUrl}/api/events`, { signal: sseAbort.signal })
      const reader = sseRes.body.getReader()
      const ssePump = (async () => {
        const decoder = new TextDecoder()
        let buf = ''
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const parts = buf.split('\n\n')
          buf = parts.pop() || ''
          for (const part of parts) {
            const line = part.split('\n').find((l) => l.startsWith('data: '))
            if (line) {
              try {
                sseEvents.push(JSON.parse(line.slice(6)))
              } catch {
                // Ignore malformed chunks.
              }
            }
          }
        }
      })().catch(() => {})

      const projectRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'OrchE2E',
        path: dir,
      })
      const projectId = projectRes.json.id
      await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'researcher',
        role_prompt: 'Research bugs.',
      })
      await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/agents`, {
        name: 'reviewer',
        role_prompt: 'Review PRs.',
      })

      // Create task with tight $0.50 ceiling so two $0.30 workers trigger guardrail_budget
      const taskRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/tasks`, {
        title: 'Safari OAuth & PR #14',
        max_cost_usd: 0.5,
        createWorktree: false,
      })
      assert.equal(taskRes.status, 201)
      assert.equal(taskRes.json.max_cost_usd, 0.5)
      const taskId = taskRes.json.id

      // 1. Untagged message routes directly to zero-tool Task Orchestrator
      const msgRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/messages`, {
        body: 'Investigate why OAuth login fails on Safari and check if PR #14 touched auth middleware',
        task_id: taskId,
      })
      assert.equal(msgRes.status, 201)
      assert.deepEqual(msgRes.json.mentions, [])
      await app.bus.waitForIdle()

      // Verify zero-tool Orchestrator flags & parallel worker execution
      assert.ok(orchArgsLog.length >= 1)
      assert.ok(orchArgsLog[0].includes('--disable-tool-groups'))
      assert.ok(orchArgsLog[0].includes('--disable-mcp'))
      assert.ok(orchArgsLog[0].includes('--disable-subagents'))
      assert.equal(orchArgsLog[0][orchArgsLog[0].indexOf('--max-turns') + 1], '1')
      assert.deepEqual([...workerStartOrder].sort(), ['researcher', 'reviewer'])

      // 2. Verify task_memories captured via REST + SSE
      const memsRes = await requestJson(baseUrl, 'GET', `/api/tasks/${taskId}/memories`)
      assert.equal(memsRes.status, 200)
      assert.ok(memsRes.json.some((m) => m.key === 'goal' && m.source_type === 'orchestrator'))
      assert.ok(
        memsRes.json.some(
          (m) => m.key === 'worker:researcher:latest' && m.content.includes('SameSite=None'),
        ),
      )
      assert.ok(
        memsRes.json.some(
          (m) => m.key === 'worker:reviewer:latest' && m.content.includes('server/auth.ts line 42'),
        ),
      )

      // Test user upsert & delete REST + SSE
      const upsertRes = await requestJson(baseUrl, 'POST', `/api/tasks/${taskId}/memories`, {
        key: 'user.note',
        content: 'Check Safari 17 specifically',
      })
      assert.equal(upsertRes.status, 201)
      assert.equal(upsertRes.json.source_type, 'user')

      const delMemRes = await requestJson(baseUrl, 'DELETE', `/api/tasks/${taskId}/memories/user.note`)
      assert.equal(delMemRes.status, 200)
      const delMissing = await requestJson(baseUrl, 'DELETE', `/api/tasks/${taskId}/memories/nonexistent`)
      assert.equal(delMissing.status, 404)

      await new Promise((r) => setTimeout(r, 30))
      assert.ok(sseEvents.some((e) => e.type === 'task_memory.updated' && e.payload?.key === 'goal'))
      assert.ok(sseEvents.some((e) => e.type === 'task_memory.updated' && e.payload?.key === 'worker:researcher:latest'))
      assert.ok(sseEvents.some((e) => e.type === 'task_memory.deleted' && e.payload?.key === 'user.note'))

      // 3. Verify deduplicated guardrail_budget approval paused Orchestrator wake
      const approvalsRes = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/approvals?status=pending`)
      assert.equal(approvalsRes.status, 200)
      const budgetApprovals = approvalsRes.json.filter(
        (a) => a.task_id === taskId && a.kind === 'guardrail_budget',
      )
      assert.equal(budgetApprovals.length, 1)
      const guardrailId = budgetApprovals[0].id

      // Approving without unlimited or sufficient ceiling returns 400
      const badApprove = await requestJson(baseUrl, 'POST', `/api/approvals/${guardrailId}/decide`, {
        decision: 'approved',
        new_max_cost_usd: 0.4,
      })
      assert.equal(badApprove.status, 400)

      // Approve with unlimited: true -> Orchestrator wakes and emits complete summary
      const goodApprove = await requestJson(baseUrl, 'POST', `/api/approvals/${guardrailId}/decide`, {
        decision: 'approved',
        unlimited: true,
      })
      assert.equal(goodApprove.status, 200)
      await app.bus.waitForIdle()

      // 4. Verify User Chat vs Agent Chat separation, Runs metadata, and Orchestrator session reset
      const userMsgs = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/messages?channel=user&taskId=${taskId}`)
      const agentMsgs = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/messages?channel=agents&taskId=${taskId}`)
      assert.ok(userMsgs.json.some((m) => m.author_name === 'orchestrator' && m.body.includes('parallel')))
      assert.ok(userMsgs.json.some((m) => m.author_name === 'orchestrator' && m.body.includes('Both checks complete')))
      assert.ok(!userMsgs.json.some((m) => m.author_name === 'researcher' || m.author_name === 'reviewer'))
      assert.ok(agentMsgs.json.some((m) => m.author_name === 'researcher'))
      assert.ok(agentMsgs.json.some((m) => m.author_name === 'reviewer'))

      const runsRes = await requestJson(baseUrl, 'GET', `/api/projects/${projectId}/runs?taskId=${taskId}`)
      const orchRuns = runsRes.json.filter((r) => r.actor_type === 'orchestrator')
      assert.ok(orchRuns.length >= 2)
      assert.ok(orchRuns.every((r) => r.agent_id === null))
      const researcherRun = runsRes.json.find((r) => r.actor_name === 'researcher')
      assert.equal(researcherRun.max_turns_override, 15)

      const resetRes = await requestJson(baseUrl, 'DELETE', `/api/tasks/${taskId}/orchestrator-session`)
      assert.equal(resetRes.status, 200)
      assert.equal(resetRes.json.ok, true)
      assert.equal(resetRes.json.task.orchestrator_session_id, null)
      assert.equal(resetRes.json.task.max_cost_usd, null)

      sseAbort.abort()
      await ssePump
    } finally {
      sseAbort.abort()
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('POST /api/projects/:id/reset clears project SQLite data, emits project.reset, and isolates other projects', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-reset-e2e-'))
    const dbPath = path.join(dir, 'test.sqlite')
    const app = createApp({ dbPath, port: 0, enablePrWatcher: false })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const sseAbort = new AbortController()
    const sseEvents = []

    try {
      const sseRes = await fetch(`${baseUrl}/api/events`, { signal: sseAbort.signal })
      const reader = sseRes.body.getReader()
      const ssePump = (async () => {
        const decoder = new TextDecoder()
        let buf = ''
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const parts = buf.split('\n\n')
          buf = parts.pop() || ''
          for (const part of parts) {
            const line = part.split('\n').find((l) => l.startsWith('data: '))
            if (line) {
              try {
                sseEvents.push(JSON.parse(line.slice(6)))
              } catch {
                // Ignore malformed chunks.
              }
            }
          }
        }
      })().catch(() => {})

      const missingRes = await requestJson(baseUrl, 'POST', '/api/projects/nonexistent/reset', {})
      assert.equal(missingRes.status, 404)

      const p1 = (await requestJson(baseUrl, 'POST', '/api/projects', { name: 'P1', path: dir })).json
      const p2 = (await requestJson(baseUrl, 'POST', '/api/projects', { name: 'P2', path: dir })).json

      const a1 = (
        await requestJson(baseUrl, 'POST', `/api/projects/${p1.id}/agents`, {
          name: 'builder',
          role_prompt: 'Build',
        })
      ).json
      app.db.updateAgent(a1.id, { bob_session_id: 'bob-old-session', status: 'running' })

      await requestJson(baseUrl, 'POST', `/api/projects/${p1.id}/workflows`, {
        name: 'Default Flow',
        steps: [{ agent: 'builder', gate: 'auto' }],
      })

      const t1 = (
        await requestJson(baseUrl, 'POST', `/api/projects/${p1.id}/tasks`, {
          title: 'Task 1',
          createWorktree: false,
        })
      ).json
      const t2 = (
        await requestJson(baseUrl, 'POST', `/api/projects/${p2.id}/tasks`, {
          title: 'Task 2',
          createWorktree: false,
        })
      ).json

      app.db.createMessage({ project_id: p1.id, task_id: t1.id, author_type: 'user', author_name: 'you', body: 'hi' })
      app.db.createRun({ project_id: p1.id, task_id: t1.id, agent_id: a1.id, status: 'completed', prompt: 'run' })
      app.db.createApproval({ project_id: p1.id, task_id: t1.id, agent_id: a1.id, agent_name: 'builder', title: 'Ap', brief: 'b' })
      app.db.createMemory({ project_id: p1.id, key: 'note', content: 'old' })

      app.db.createMessage({ project_id: p2.id, task_id: t2.id, author_type: 'user', author_name: 'you', body: 'keep' })
      app.db.createMemory({ project_id: p2.id, key: 'keep', content: 'stay' })

      const resetRes = await requestJson(baseUrl, 'POST', `/api/projects/${p1.id}/reset`, {})
      assert.equal(resetRes.status, 200)
      assert.equal(resetRes.json.ok, true)
      assert.equal(resetRes.json.deleted.tasks, 1)
      assert.equal(resetRes.json.deleted.messages, 1)
      assert.equal(resetRes.json.deleted.runs, 1)
      assert.equal(resetRes.json.deleted.approvals, 1)
      assert.equal(resetRes.json.deleted.memories, 1)
      assert.equal(resetRes.json.deleted.agents, 0)
      assert.equal(resetRes.json.deleted.workflows, 0)

      await new Promise((r) => setTimeout(r, 30))
      assert.ok(sseEvents.some((e) => e.type === 'project.reset' && e.projectId === p1.id))

      assert.deepEqual((await requestJson(baseUrl, 'GET', `/api/projects/${p1.id}/tasks`)).json, [])
      assert.deepEqual((await requestJson(baseUrl, 'GET', `/api/projects/${p1.id}/messages`)).json, [])
      assert.deepEqual((await requestJson(baseUrl, 'GET', `/api/projects/${p1.id}/runs`)).json, [])
      assert.deepEqual((await requestJson(baseUrl, 'GET', `/api/projects/${p1.id}/approvals`)).json, [])
      assert.deepEqual((await requestJson(baseUrl, 'GET', `/api/projects/${p1.id}/memories`)).json, [])

      const p1Agents = (await requestJson(baseUrl, 'GET', `/api/projects/${p1.id}/agents`)).json
      assert.equal(p1Agents.length, 1)
      assert.equal(p1Agents[0].bob_session_id, null)
      assert.equal(p1Agents[0].status, 'idle')
      assert.equal((await requestJson(baseUrl, 'GET', `/api/projects/${p1.id}/workflows`)).json.length, 1)

      // p2 untouched
      assert.equal((await requestJson(baseUrl, 'GET', `/api/projects/${p2.id}/tasks`)).json.length, 1)
      assert.equal((await requestJson(baseUrl, 'GET', `/api/projects/${p2.id}/messages`)).json.length, 1)
      assert.equal((await requestJson(baseUrl, 'GET', `/api/projects/${p2.id}/memories`)).json.length, 1)

      // Full reset including agents and workflows
      const fullResetRes = await requestJson(baseUrl, 'POST', `/api/projects/${p1.id}/reset`, {
        includeAgentsAndWorkflows: true,
      })
      assert.equal(fullResetRes.status, 200)
      assert.equal(fullResetRes.json.deleted.agents, 1)
      assert.equal(fullResetRes.json.deleted.workflows, 1)
      assert.deepEqual((await requestJson(baseUrl, 'GET', `/api/projects/${p1.id}/agents`)).json, [])
      assert.deepEqual((await requestJson(baseUrl, 'GET', `/api/projects/${p1.id}/workflows`)).json, [])
      assert.equal((await requestJson(baseUrl, 'GET', `/api/projects/${p2.id}/tasks`)).json.length, 1)

      sseAbort.abort()
      await ssePump
    } finally {
      sseAbort.abort()
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects manual agent running status, cancels workflows, avoids orphaned task runs on delete, dismisses stale workflow approvals on reject, and resumes budget-paused workflows', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-hardening-e2e-'))
    const dbPath = path.join(dir, 'hardening.sqlite')
    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      enablePrWatcher: false,
      port: 0,
      host: '127.0.0.1',
      spawnFn: () =>
        makeFakeChild({
          type: 'result',
          status: 'completed',
          last_message: 'Step finished',
          stats: { session_costs: 0.05 },
        }),
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const project = (
        await requestJson(baseUrl, 'POST', '/api/projects', { name: 'Harden', path: dir })
      ).json
      const agent = (
        await requestJson(baseUrl, 'POST', `/api/projects/${project.id}/agents`, {
          name: 'builder',
          role_prompt: 'Build.',
        })
      ).json

      // 1. Reject manual PATCH status: 'running', allow Force Idle ('idle') and 'paused'
      const manualRunning = await requestJson(baseUrl, 'PATCH', `/api/agents/${agent.id}`, {
        status: 'running',
      })
      assert.equal(manualRunning.status, 400)
      assert.match(manualRunning.json.error, /cannot be set to running/i)

      app.db.updateAgent(agent.id, { status: 'running' })
      const forceIdle = await requestJson(baseUrl, 'PATCH', `/api/agents/${agent.id}`, {
        status: 'idle',
      })
      assert.equal(forceIdle.status, 200)
      assert.equal(forceIdle.json.status, 'idle')

      // 2. POST /api/tasks/:taskId/workflow/cancel returns 404 when missing, 200 when active
      const missingTaskCancel = await requestJson(
        baseUrl,
        'POST',
        '/api/tasks/missing-task/workflow/cancel',
      )
      assert.equal(missingTaskCancel.status, 404)

      const task1 = (
        await requestJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Cancel flow task',
          createWorktree: false,
        })
      ).json
      const missingWfCancel = await requestJson(
        baseUrl,
        'POST',
        `/api/tasks/${task1.id}/workflow/cancel`,
      )
      assert.equal(missingWfCancel.status, 404)

      const wf1 = (
        await requestJson(baseUrl, 'POST', `/api/tasks/${task1.id}/workflow`, {
          name: 'Cancellable Flow',
          steps: [{ agent: 'builder', gate: 'approval' }],
        })
      ).json
      assert.equal(wf1.status, 'idle')

      const cancelRes = await requestJson(
        baseUrl,
        'POST',
        `/api/tasks/${task1.id}/workflow/cancel`,
      )
      assert.equal(cancelRes.status, 200)
      assert.equal(cancelRes.json.status, 'cancelled')

      // 3. Stale workflow approval: approving returns 409, rejecting dismisses cleanly (200)
      const staleAp = app.db.createApproval({
        project_id: project.id,
        task_id: task1.id,
        agent_id: agent.id,
        agent_name: 'builder',
        title: 'Stale gate',
        brief: 'Already cancelled',
        workflow_step_index: 0,
      })
      const approveStale = await requestJson(
        baseUrl,
        'POST',
        `/api/approvals/${staleAp.id}/decide`,
        { decision: 'approved' },
      )
      assert.equal(approveStale.status, 409)

      const rejectStale = await requestJson(
        baseUrl,
        'POST',
        `/api/approvals/${staleAp.id}/decide`,
        { decision: 'rejected', note: 'Dismissing stale' },
      )
      assert.equal(rejectStale.status, 200)
      assert.equal(rejectStale.json.approval.status, 'rejected')
      assert.match(rejectStale.json.message.body, /Dismissed stale approval/i)

      // 4. DELETE /api/tasks/:taskId deletes task runs so they do not leak into Project Room
      app.db.createRun({
        project_id: project.id,
        task_id: task1.id,
        agent_id: agent.id,
        status: 'completed',
        prompt: 'task-scoped run',
      })
      const projRun = app.db.createRun({
        project_id: project.id,
        task_id: null,
        agent_id: agent.id,
        status: 'completed',
        prompt: 'project-scoped run',
      })
      const delTaskRes = await requestJson(baseUrl, 'DELETE', `/api/tasks/${task1.id}`)
      assert.equal(delTaskRes.status, 200)

      const projRuns = (
        await requestJson(baseUrl, 'GET', `/api/projects/${project.id}/runs?taskId=none`)
      ).json
      assert.deepEqual(
        projRuns.map((r) => r.id),
        [projRun.id],
      )

      // 5. Approving guardrail_budget on a task whose workflow paused due to budget cap resumes it
      const task2 = (
        await requestJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Budget paused wf task',
          max_cost_usd: 0.1,
          createWorktree: false,
        })
      ).json
      app.db.createRun({
        project_id: project.id,
        task_id: task2.id,
        agent_id: agent.id,
        status: 'completed',
        prompt: 'expensive run',
        cost_usd: 0.25,
      })
      const pausedWf = app.db.createTaskWorkflow({
        project_id: project.id,
        task_id: task2.id,
        name: 'Budget Paused Flow',
        status: 'paused',
        current_step_index: 0,
        last_error: 'Paused: reached budget cap ($0.25 / $0.10)',
        steps: [{ agent: 'builder', gate: 'auto', status: 'pending', attempts: 0 }],
      })
      const budgetAp = app.db.createApproval({
        project_id: project.id,
        task_id: task2.id,
        agent_id: null,
        agent_name: 'orchestrator',
        kind: 'guardrail_budget',
        title: 'Task budget ceiling reached',
        brief: 'Raise cap to resume workflow',
      })

      const approveBudget = await requestJson(
        baseUrl,
        'POST',
        `/api/approvals/${budgetAp.id}/decide`,
        { decision: 'approved', new_max_cost_usd: 2.0 },
      )
      assert.equal(approveBudget.status, 200)
      await app.bus.waitForIdle()

      const updatedTask2 = app.db.getTask(task2.id)
      assert.equal(updatedTask2.max_cost_usd, 2.0)
      const resumedWf = app.db.getTaskWorkflowById(pausedWf.id)
      assert.equal(resumedWf.status, 'completed')

      // 6. app.close() is re-entrancy safe
      await Promise.all([app.close(), app.close()])
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('advances task.pr_comments_seen_at when approving or rejecting a github Changes requested approval', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-cr-seen-e2e-'))
    const repoDir = path.join(dir, 'repo')
    const dbPath = path.join(dir, 'cr-seen.sqlite')
    fs.mkdirSync(repoDir, { recursive: true })

    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      enablePrWatcher: false,
      port: 0,
      host: '127.0.0.1',
      spawnFn: () =>
        makeFakeChild({
          type: 'result',
          status: 'completed',
          last_message: 'ok',
          stats: { session_costs: 0.01 },
        }),
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const project = app.db.createProject({ name: 'CrSeen', path: repoDir })
      const task1 = app.db.createTask({
        project_id: project.id,
        title: 'Task approve CR',
        pr_url: 'https://github.com/acme/owlery/pull/447',
      })
      const task2 = app.db.createTask({
        project_id: project.id,
        title: 'Task reject CR',
        pr_url: 'https://github.com/acme/owlery/pull/448',
      })
      const task3 = app.db.createTask({
        project_id: project.id,
        title: 'Task CI approval',
        pr_url: 'https://github.com/acme/owlery/pull/449',
      })
      assert.equal(task1.pr_comments_seen_at, null)
      assert.equal(task2.pr_comments_seen_at, null)
      assert.equal(task3.pr_comments_seen_at, null)

      const apApprove = app.db.createApproval({
        project_id: project.id,
        task_id: task1.id,
        agent_name: 'github',
        title: 'Changes requested on PR #447',
        brief: 'Please fix lint.',
      })
      const apReject = app.db.createApproval({
        project_id: project.id,
        task_id: task2.id,
        agent_name: 'github',
        title: 'Changes requested on PR #448',
        brief: 'Please fix types.',
      })
      const apCi = app.db.createApproval({
        project_id: project.id,
        task_id: task3.id,
        agent_name: 'github',
        title: 'CI failed on PR #449',
        brief: 'Build failed.',
      })

      const res1 = await requestJson(baseUrl, 'POST', `/api/approvals/${apApprove.id}/decide`, {
        decision: 'approved',
      })
      assert.equal(res1.status, 200)
      const updated1 = app.db.getTask(task1.id)
      assert.ok(updated1?.pr_comments_seen_at)
      assert.ok(Number.isFinite(Date.parse(updated1.pr_comments_seen_at)))

      const res2 = await requestJson(baseUrl, 'POST', `/api/approvals/${apReject.id}/decide`, {
        decision: 'rejected',
        note: 'Dismissed',
      })
      assert.equal(res2.status, 200)
      const updated2 = app.db.getTask(task2.id)
      assert.ok(updated2?.pr_comments_seen_at)
      assert.ok(Number.isFinite(Date.parse(updated2.pr_comments_seen_at)))

      const res3 = await requestJson(baseUrl, 'POST', `/api/approvals/${apCi.id}/decide`, {
        decision: 'rejected',
      })
      assert.equal(res3.status, 200)
      assert.equal(app.db.getTask(task3.id)?.pr_comments_seen_at, null)
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('POST /api/projects and PATCH /api/projects/:id persist and validate worktree_setup_command', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-setup-cmd-e2e-'))
    const repoDir = path.join(dir, 'repo')
    const dbPath = path.join(dir, 'setup-cmd.sqlite')
    fs.mkdirSync(repoDir, { recursive: true })

    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      enablePrWatcher: false,
      port: 0,
      host: '127.0.0.1',
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const defaultRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'DefaultProj',
        path: repoDir,
      })
      assert.equal(defaultRes.status, 201)
      assert.equal(defaultRes.json.worktree_setup_command, null)

      const withSetupRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'SetupProj',
        path: repoDir,
        worktree_setup_command: '  uv sync  ',
      })
      assert.equal(withSetupRes.status, 201)
      assert.equal(withSetupRes.json.worktree_setup_command, 'uv sync')
      const projectId = withSetupRes.json.id

      for (const bad of [123, true, ['uv'], 'a'.repeat(1001)]) {
        const badCreate = await requestJson(baseUrl, 'POST', '/api/projects', {
          name: 'BadProj',
          path: repoDir,
          worktree_setup_command: bad,
        })
        assert.equal(badCreate.status, 400)
      }

      const preserveRes = await requestJson(baseUrl, 'PATCH', `/api/projects/${projectId}`, {
        description: 'Keep setup command',
      })
      assert.equal(preserveRes.status, 200)
      assert.equal(preserveRes.json.worktree_setup_command, 'uv sync')

      const updateRes = await requestJson(baseUrl, 'PATCH', `/api/projects/${projectId}`, {
        worktree_setup_command: 'npm ci',
      })
      assert.equal(updateRes.status, 200)
      assert.equal(updateRes.json.worktree_setup_command, 'npm ci')

      for (const bad of [42, {}, 'b'.repeat(1001)]) {
        const badPatch = await requestJson(baseUrl, 'PATCH', `/api/projects/${projectId}`, {
          worktree_setup_command: bad,
        })
        assert.equal(badPatch.status, 400)
      }

      const clearRes = await requestJson(baseUrl, 'PATCH', `/api/projects/${projectId}`, {
        worktree_setup_command: '   ',
      })
      assert.equal(clearRes.status, 200)
      assert.equal(clearRes.json.worktree_setup_command, null)
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('serves notification REST API and auto-records notifications for approvals', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-e2e-notif-'))
    const repoDir = path.join(dir, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })

    const app = createApp({
      dbPath: path.join(dir, 'owlery.sqlite'),
      port: 0,
      host: '127.0.0.1',
    })

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const projRes = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'NotifE2E',
        path: repoDir,
      })
      assert.equal(projRes.status, 201)
      const projectId = projRes.json.id

      const taskRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/tasks`, {
        title: 'Ship PR #7',
      })
      assert.equal(taskRes.status, 201)
      const taskId = taskRes.json.id

      // Creating an approval automatically creates an approval_requested notification
      const approvalRes = await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/approvals`, {
        task_id: taskId,
        agent_name: 'reviewer',
        title: 'Approve PR #7',
        brief: 'Looks clean, ready to ship.',
      })
      assert.equal(approvalRes.status, 201)

      const listRes = await requestJson(baseUrl, 'GET', `/api/notifications?projectId=${projectId}`)
      assert.equal(listRes.status, 200)
      assert.equal(listRes.json.unreadCount, 1)
      assert.equal(listRes.json.notifications.length, 1)
      const notifId = listRes.json.notifications[0].id
      assert.equal(listRes.json.notifications[0].kind, 'approval_requested')

      // Mark read & unread
      const readRes = await requestJson(baseUrl, 'POST', `/api/notifications/${notifId}/read`, {
        read: true,
      })
      assert.equal(readRes.status, 200)
      assert.ok(readRes.json.read_at)

      const unreadRes = await requestJson(baseUrl, 'POST', `/api/notifications/${notifId}/read`, {
        read: false,
      })
      assert.equal(unreadRes.status, 200)
      assert.equal(unreadRes.json.read_at, null)

      // Mark all read
      const readAllRes = await requestJson(baseUrl, 'POST', '/api/notifications/read-all', {
        projectId,
      })
      assert.equal(readAllRes.status, 200)
      assert.equal(readAllRes.json.updated, 1)

      const afterReadAll = await requestJson(baseUrl, 'GET', `/api/notifications?projectId=${projectId}`)
      assert.equal(afterReadAll.json.unreadCount, 0)

      // Dismiss single notification
      const dismissRes = await requestJson(baseUrl, 'POST', `/api/notifications/${notifId}/dismiss`, {})
      assert.equal(dismissRes.status, 200)
      assert.equal(dismissRes.json.ok, true)

      const afterDismiss = await requestJson(baseUrl, 'GET', `/api/notifications?projectId=${projectId}`)
      assert.equal(afterDismiss.json.notifications.length, 0)

      // 404 on unknown notification
      const missingRes = await requestJson(baseUrl, 'POST', '/api/notifications/nonexistent/read', {
        read: true,
      })
      assert.equal(missingRes.status, 404)

      // Create another approval and verify clear endpoint
      await requestJson(baseUrl, 'POST', `/api/projects/${projectId}/approvals`, {
        task_id: taskId,
        agent_name: 'reviewer',
        title: 'Second check',
        brief: 'Verify clear.',
      })
      const clearRes = await requestJson(baseUrl, 'POST', '/api/notifications/clear', {
        projectId,
      })
      assert.equal(clearRes.status, 200)
      assert.equal(clearRes.json.cleared, 1)
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
