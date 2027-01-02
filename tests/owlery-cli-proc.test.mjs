import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startServer } from '../server/index.ts'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.resolve(__dirname, '../server/owlery-cli.mjs')

async function reqJson(baseUrl, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  return { status: res.status, json, headers: res.headers }
}

async function runCli(env, args) {
  const result = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
    env: { ...process.env, ...env },
    timeout: 20_000,
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

async function runCliExpectFail(env, args) {
  try {
    await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      timeout: 20_000,
    })
    assert.fail(`Expected CLI to fail for args: ${args.join(' ')}`)
  } catch (err) {
    return { code: err.code, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(fn, timeoutMs = 4000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error('Timed out waiting for condition')
}

async function createTempApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-proc-cli-test-'))
  const repoDir = path.join(dir, 'repo')
  const worktreeRoot = path.join(dir, 'worktrees')
  const logRoot = path.join(dir, 'logs')
  const dbPath = path.join(dir, 'test.sqlite')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(worktreeRoot, { recursive: true })
  fs.mkdirSync(logRoot, { recursive: true })

  const app = await startServer({
    dbPath,
    worktreeRoot,
    logRoot,
    host: '127.0.0.1',
    port: 0,
    enablePrWatcher: false,
  })
  const addr = app.server.address()
  const baseUrl = `http://127.0.0.1:${addr.port}`

  const cleanup = async () => {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }

  return { app, baseUrl, dir, repoDir, worktreeRoot, logRoot, cleanup }
}

describe('Process HTTP routes & owlery proc CLI', () => {
  it('supports run-config CRUD, ?forAgent=1 redaction, save_as_config, and taskId validation', async () => {
    const { app, baseUrl, repoDir, cleanup } = await createTempApp()
    const events = []
    const origEmit = app.emit
    // Track emitted events by intercepting SSE stream.
    const sseController = new AbortController()
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: sseController.signal })
    const reader = sseRes.body.getReader()
    const decoder = new TextDecoder()
    let sseBuf = ''
    const readLoop = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          sseBuf += decoder.decode(value, { stream: true })
          let idx
          while ((idx = sseBuf.indexOf('\n\n')) !== -1) {
            const chunk = sseBuf.slice(0, idx)
            sseBuf = sseBuf.slice(idx + 2)
            for (const line of chunk.split('\n')) {
              if (line.startsWith('data: ')) {
                events.push(JSON.parse(line.slice(6)))
              }
            }
          }
        }
      } catch {
        // Aborted during cleanup.
      }
    })()

    try {
      assert.ok(origEmit)
      const p1 = (await reqJson(baseUrl, 'POST', '/api/projects', { name: 'P1', path: repoDir })).json
      const p2 = (await reqJson(baseUrl, 'POST', '/api/projects', { name: 'P2', path: repoDir })).json
      const t1 = (
        await reqJson(baseUrl, 'POST', `/api/projects/${p1.id}/tasks`, {
          title: 'Task 1',
          createWorktree: false,
        })
      ).json
      const t2 = (
        await reqJson(baseUrl, 'POST', `/api/projects/${p2.id}/tasks`, {
          title: 'Task 2',
          createWorktree: false,
        })
      ).json

      // Create run config with sensitive env value
      const created = await reqJson(baseUrl, 'POST', `/api/projects/${p1.id}/run-configs`, {
        name: 'api-server',
        kind: 'service',
        command: `${process.execPath} -e "console.log('ready'); setTimeout(()=>{}, 10000)"`,
        env: { API_TOKEN: 'secret-token-123', PUBLIC_MODE: 'dev' },
        port_names: ['PORT'],
        url_template: 'http://127.0.0.1:{{PORT}}',
        ready_pattern: 'ready',
      })
      assert.equal(created.status, 201)
      assert.equal(created.json.env.API_TOKEN, 'secret-token-123')

      // Settings read (no forAgent) stays unredacted
      const settingsRes = await reqJson(
        baseUrl,
        'GET',
        `/api/projects/${p1.id}/run-configs?taskId=${t1.id}`,
      )
      assert.equal(settingsRes.status, 200)
      assert.equal(settingsRes.json.saved[0].env.API_TOKEN, 'secret-token-123')

      // ?forAgent=1 redacts sensitive env in saved, discovered, and resolved
      const agentRes = await reqJson(
        baseUrl,
        'GET',
        `/api/projects/${p1.id}/run-configs?taskId=${t1.id}&forAgent=1`,
      )
      assert.equal(agentRes.status, 200)
      assert.equal(agentRes.json.saved[0].env.API_TOKEN, '***')
      assert.equal(agentRes.json.saved[0].env.PUBLIC_MODE, 'dev')
      const resolvedCfg = agentRes.json.resolved.find((c) => c.name === 'api-server')
      assert.equal(resolvedCfg.env.API_TOKEN, '***')
      assert.equal(resolvedCfg.env.PUBLIC_MODE, 'dev')

      // Wrong project's taskId returns 404
      const wrongTask = await reqJson(
        baseUrl,
        'GET',
        `/api/projects/${p1.id}/run-configs?taskId=${t2.id}`,
      )
      assert.equal(wrongTask.status, 404)

      // Patch & delete run config
      const patched = await reqJson(
        baseUrl,
        'PATCH',
        `/api/projects/${p1.id}/run-configs/${created.json.id}`,
        { env: { API_TOKEN: 'updated-token-456', PUBLIC_MODE: 'prod' } },
      )
      assert.equal(patched.status, 200)
      assert.equal(patched.json.env.API_TOKEN, 'updated-token-456')

      // save_as_config stores original unexpanded command/env/url_template
      const started = await reqJson(baseUrl, 'POST', `/api/tasks/${t1.id}/processes`, {
        name: 'saved-svc',
        kind: 'service',
        command: `${process.execPath} -e "console.log('PORT=' + process.env.PORT); setTimeout(()=>{}, 10000)"`,
        env: { DB_PASSWORD: 'pw-value', PORT_LABEL: '{{PORT}}' },
        port_names: ['PORT'],
        url_template: 'http://127.0.0.1:{{PORT}}/health',
        wait_for: 'PORT=',
        timeout_sec: 5,
        save_as_config: true,
      })
      assert.equal(started.status, 201)
      assert.equal(started.json.ready, true)

      const afterSave = await reqJson(baseUrl, 'GET', `/api/projects/${p1.id}/run-configs`)
      const savedEntry = afterSave.json.saved.find((c) => c.name === 'saved-svc')
      assert.ok(savedEntry, 'save_as_config should persist project run config')
      assert.equal(savedEntry.url_template, 'http://127.0.0.1:{{PORT}}/health')
      assert.equal(savedEntry.env.PORT_LABEL, '{{PORT}}')
      assert.equal(savedEntry.env.DB_PASSWORD, 'pw-value')

      await reqJson(baseUrl, 'POST', `/api/tasks/${t1.id}/processes/${started.json.id}/stop`)

      const delCfg = await reqJson(
        baseUrl,
        'DELETE',
        `/api/projects/${p1.id}/run-configs/${created.json.id}`,
      )
      assert.equal(delCfg.status, 200)
      assert.deepEqual(delCfg.json, { ok: true, id: created.json.id })

      await waitFor(() =>
        events.some((e) => e.type === 'run_config.updated' && e.payload?.deleted === true),
      )

      const createdEvt = events.find(
        (e) =>
          e.type === 'run_config.updated' &&
          e.runConfig?.id === created.json.id &&
          e.runConfig?.env?.PUBLIC_MODE === 'dev',
      )
      assert.ok(createdEvt, 'expected run_config.updated event for POST')
      assert.equal(createdEvt.runConfig.env.API_TOKEN, '***')
      assert.equal(createdEvt.payload.env.API_TOKEN, '***')

      const patchedEvt = events.find(
        (e) =>
          e.type === 'run_config.updated' &&
          e.runConfig?.id === created.json.id &&
          e.runConfig?.env?.PUBLIC_MODE === 'prod',
      )
      assert.ok(patchedEvt, 'expected run_config.updated event for PATCH')
      assert.equal(patchedEvt.runConfig.env.API_TOKEN, '***')
      assert.equal(patchedEvt.payload.env.API_TOKEN, '***')

      const savedSvcEvt = events.find(
        (e) => e.type === 'run_config.updated' && e.runConfig?.name === 'saved-svc',
      )
      assert.ok(savedSvcEvt, 'expected run_config.updated event for save_as_config')
      assert.equal(savedSvcEvt.runConfig.env.DB_PASSWORD, '***')
      assert.equal(savedSvcEvt.payload.env.DB_PASSWORD, '***')
      assert.equal(savedSvcEvt.runConfig.env.PORT_LABEL, '{{PORT}}')
    } finally {
      sseController.abort()
      await readLoop
      await cleanup()
    }
  })

  it('runs owlery proc configs|list|start|logs|restart|stop and handles SSE /logs/stream + downloads', async () => {
    const { baseUrl, repoDir, cleanup } = await createTempApp()
    try {
      const project = (await reqJson(baseUrl, 'POST', '/api/projects', { name: 'CLI', path: repoDir })).json
      const task = (
        await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'CLI Task',
          createWorktree: false,
        })
      ).json
      await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/run-configs`, {
        name: 'worker',
        kind: 'service',
        command: `${process.execPath} -e "console.log('BOOT_OK ' + (process.env.MY_FLAG || 'none') + ' ' + process.env.PORT); console.error('WARN_LINE'); setInterval(() => console.log('TICK'), 80)"`,
        env: { SECRET_KEY: 'top-secret-never-shown' },
        port_names: ['PORT'],
        ready_pattern: 'BOOT_OK',
      })

      const cliEnv = {
        OWLERY_API_URL: baseUrl,
        OWLERY_PROJECT_ID: project.id,
        OWLERY_TASK_ID: task.id,
        OWLERY_AGENT_NAME: 'engineer',
      }

      // owlery proc configs uses ?forAgent=1
      const configsOut = JSON.parse((await runCli(cliEnv, ['proc', 'configs'])).stdout)
      assert.equal(configsOut.saved[0].env.SECRET_KEY, '***')

      // owlery proc start by config name + --env override + --wait-for
      const started = JSON.parse(
        (
          await runCli(cliEnv, [
            'proc',
            'start',
            'worker',
            '--env',
            'MY_FLAG=alpha=1',
            '--port',
            'PORT',
            '--wait-for',
            'BOOT_OK',
            '--timeout',
            '10',
          ])
        ).stdout,
      )
      assert.equal(started.name, 'worker')
      assert.equal(started.started_by, 'engineer')
      assert.equal(started.ready, true)
      assert.ok(started.ports.PORT > 0)

      // owlery proc list
      const listOut = JSON.parse((await runCli(cliEnv, ['process', 'list'])).stdout)
      assert.equal(listOut.length, 1)
      assert.equal(listOut[0].id, started.id)

      // Dedicated SSE log stream delivers snapshot and live log frames
      const sseAbort = new AbortController()
      const streamRes = await fetch(
        `${baseUrl}/api/tasks/${task.id}/processes/${started.id}/logs/stream?afterSeq=0`,
        { signal: sseAbort.signal },
      )
      assert.equal(streamRes.status, 200)
      assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/)
      const sReader = streamRes.body.getReader()
      const sDec = new TextDecoder()
      let sBuf = ''
      const frames = []
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const { done, value } = await sReader.read()
        if (done) break
        sBuf += sDec.decode(value, { stream: true })
        let idx
        while ((idx = sBuf.indexOf('\n\n')) !== -1) {
          const chunk = sBuf.slice(0, idx)
          sBuf = sBuf.slice(idx + 2)
          for (const line of chunk.split('\n')) {
            if (line.startsWith('data: ')) {
              frames.push(JSON.parse(line.slice(6)))
            }
          }
        }
        if (frames.some((f) => f.type === 'snapshot') && frames.some((f) => f.type === 'log')) {
          break
        }
      }
      sseAbort.abort()
      assert.equal(frames[0].type, 'snapshot')
      assert.ok(frames.some((f) => f.type === 'log' && f.entries.some((e) => e.text.includes('TICK'))))

      // owlery proc logs JSON + grep + stream + --raw
      const logsJson = JSON.parse(
        (await runCli(cliEnv, ['proc', 'logs', 'worker', '--grep', 'BOOT_OK', '--tail', '10'])).stdout,
      )
      assert.ok(logsJson.entries.some((e) => e.text.includes('BOOT_OK alpha=1')))

      const errRaw = (
        await runCli(cliEnv, ['proc', 'logs', started.id.slice(0, 8), '--stream', 'stderr', '--raw'])
      ).stdout
      assert.match(errRaw, /\[stderr\] WARN_LINE/)

      // text format & download=1 headers
      const textRes = await fetch(
        `${baseUrl}/api/tasks/${task.id}/processes/${started.id}/logs?format=text`,
      )
      assert.equal(textRes.status, 200)
      assert.match(textRes.headers.get('content-type') || '', /text\/plain/)
      assert.equal(textRes.headers.get('x-content-type-options'), 'nosniff')
      assert.match(await textRes.text(), /BOOT_OK/)

      const dlRes = await fetch(
        `${baseUrl}/api/tasks/${task.id}/processes/${started.id}/logs?download=1`,
      )
      assert.equal(dlRes.status, 200)
      assert.match(dlRes.headers.get('content-disposition') || '', /attachment; filename=".*\.log"/)

      // owlery proc restart
      const restarted = JSON.parse(
        (await runCli(cliEnv, ['proc', 'restart', 'WORKER', '--wait-for', 'BOOT_OK', '--timeout', '5'])).stdout,
      )
      assert.notEqual(restarted.id, started.id)
      assert.equal(restarted.ready, true)

      // owlery proc stop
      const stopped = JSON.parse((await runCli(cliEnv, ['proc', 'stop', 'worker'])).stdout)
      assert.equal(stopped.status, 'stopped')

      // Not-found error on unknown name
      const missing = await runCliExpectFail(cliEnv, ['proc', 'stop', 'does-not-exist'])
      assert.match(missing.stderr, /not found/i)

      // Run a script with --wait-exit
      const scriptRes = JSON.parse(
        (
          await runCli(cliEnv, [
            'proc',
            'start',
            '--name',
            'oneshot',
            '--kind',
            'script',
            '--cmd',
            `${process.execPath} -e "console.log('DONE_ONE')"`,
            '--wait-exit',
            '--timeout',
            '5',
          ])
        ).stdout,
      )
      assert.equal(scriptRes.status, 'exited')
      assert.equal(scriptRes.exit_code, 0)
    } finally {
      await cleanup()
    }
  })

  it('stops processes on task complete/PATCH done and deletes logs on task delete, project reset, and project delete', async () => {
    const { baseUrl, repoDir, cleanup } = await createTempApp()
    const spawnSleep = async (taskId, name) => {
      const res = await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/processes`, {
        name,
        kind: 'service',
        command: `${process.execPath} -e "console.log('ALIVE'); setTimeout(()=>{}, 60000)"`,
        wait_for: 'ALIVE',
        timeout_sec: 5,
      })
      assert.equal(res.status, 201)
      assert.ok(isPidAlive(res.json.pid))
      assert.ok(fs.existsSync(res.json.log_path))
      return res.json
    }

    try {
      const project = (
        await reqJson(baseUrl, 'POST', '/api/projects', { name: 'Cleanup', path: repoDir })
      ).json
      await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/run-configs`, {
        name: 'keep-cfg',
        kind: 'script',
        command: 'echo ok',
      })

      // 1. POST /complete stops process and keeps log
      const tComplete = (
        await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Complete me',
          createWorktree: false,
        })
      ).json
      const pComplete = await spawnSleep(tComplete.id, 'svc-complete')
      const compRes = await reqJson(baseUrl, 'POST', `/api/tasks/${tComplete.id}/complete`, {})
      assert.equal(compRes.status, 200)
      await waitFor(() => !isPidAlive(pComplete.pid))
      assert.ok(fs.existsSync(pComplete.log_path))

      // 2. PATCH status='done' stops process
      const tPatch = (
        await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Patch done me',
          createWorktree: false,
        })
      ).json
      const pPatch = await spawnSleep(tPatch.id, 'svc-patch')
      const patchRes = await reqJson(baseUrl, 'PATCH', `/api/tasks/${tPatch.id}`, { status: 'done' })
      assert.equal(patchRes.status, 200)
      await waitFor(() => !isPidAlive(pPatch.pid))

      // 3. DELETE /api/tasks/:taskId stops process and deletes logs
      const tDel = (
        await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Delete me',
          createWorktree: false,
        })
      ).json
      const pDel = await spawnSleep(tDel.id, 'svc-delete')
      const delRes = await reqJson(baseUrl, 'DELETE', `/api/tasks/${tDel.id}`)
      assert.equal(delRes.status, 200)
      await waitFor(() => !isPidAlive(pDel.pid))
      assert.equal(fs.existsSync(pDel.log_path), false)

      // 4. POST /api/projects/:id/reset stops process, deletes logs, preserves run config when includeAgentsAndWorkflows=false
      const tReset = (
        await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Reset me',
          createWorktree: false,
        })
      ).json
      const pReset = await spawnSleep(tReset.id, 'svc-reset')
      const resetRes = await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/reset`, {
        includeAgentsAndWorkflows: false,
      })
      assert.equal(resetRes.status, 200)
      await waitFor(() => !isPidAlive(pReset.pid))
      assert.equal(fs.existsSync(pReset.log_path), false)
      const cfgsAfterReset = await reqJson(baseUrl, 'GET', `/api/projects/${project.id}/run-configs`)
      assert.equal(cfgsAfterReset.json.saved.length, 1)

      // 5. DELETE /api/projects/:id stops process and deletes logs
      const tProjDel = (
        await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Proj delete me',
          createWorktree: false,
        })
      ).json
      const pProjDel = await spawnSleep(tProjDel.id, 'svc-proj-delete')
      const projDelRes = await reqJson(baseUrl, 'DELETE', `/api/projects/${project.id}`)
      assert.equal(projDelRes.status, 200)
      await waitFor(() => !isPidAlive(pProjDel.pid))
      assert.equal(fs.existsSync(pProjDel.log_path), false)
    } finally {
      await cleanup()
    }
  })

  it('guards process start/restart against cross-origin/non-JSON requests and closes /logs/stream on terminal processes', async () => {
    const { baseUrl, repoDir, cleanup } = await createTempApp()
    try {
      const project = (
        await reqJson(baseUrl, 'POST', '/api/projects', { name: 'Sec', path: repoDir })
      ).json
      const task = (
        await reqJson(baseUrl, 'POST', `/api/projects/${project.id}/tasks`, {
          title: 'Sec Task',
          createWorktree: false,
        })
      ).json

      const crossSiteRes = await fetch(`${baseUrl}/api/tasks/${task.id}/processes`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'same-site',
        },
        body: JSON.stringify({ name: 'bad', command: 'echo hi' }),
      })
      assert.equal(crossSiteRes.status, 403)

      const nonJsonRes = await fetch(`${baseUrl}/api/tasks/${task.id}/processes`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ name: 'bad', command: 'echo hi' }),
      })
      assert.equal(nonJsonRes.status, 415)

      const done = await reqJson(baseUrl, 'POST', `/api/tasks/${task.id}/processes`, {
        name: 'short',
        kind: 'script',
        command: `${process.execPath} -e "console.log('BYE')"`,
        wait_exit: true,
        timeout_sec: 5,
      })
      assert.equal(done.status, 201)
      assert.equal(done.json.status, 'exited')

      // Stream for already-exited process should deliver snapshot and end immediately.
      const streamRes = await fetch(
        `${baseUrl}/api/tasks/${task.id}/processes/${done.json.id}/logs/stream`,
      )
      assert.equal(streamRes.status, 200)
      const bodyText = await streamRes.text()
      assert.match(bodyText, /"type":"snapshot"/)
      assert.match(bodyText, /BYE/)
    } finally {
      await cleanup()
    }
  })
})
