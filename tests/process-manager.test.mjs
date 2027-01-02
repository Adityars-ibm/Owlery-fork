import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createDb } from '../server/db.ts'
import { createProcessManager } from '../server/runtime/processManager.ts'

function makeFixture(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-pm-test-'))
  const repoDir = path.join(root, 'repo')
  const worktreeRoot = path.join(root, 'worktrees')
  const logRoot = path.join(root, 'logs')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(worktreeRoot, { recursive: true })
  fs.mkdirSync(logRoot, { recursive: true })

  if (opts.gitRepo) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' })
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' })
  }

  const db = createDb(':memory:')
  const events = []
  const pm = createProcessManager({
    db,
    emit: (event) => events.push(event),
    worktreeRoot,
    logRoot,
    maxProcessesPerTask: opts.maxProcessesPerTask,
    maxLogBytes: opts.maxLogBytes,
    portRange: opts.portRange,
  })

  const project = db.createProject({ name: 'TestProj', path: repoDir })
  const task = db.createTask({ project_id: project.id, title: 'Run task' })

  const cleanup = async () => {
    await pm.shutdown()
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  }

  return { root, repoDir, worktreeRoot, logRoot, db, events, pm, project, task, cleanup }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

async function waitUntil(predicate, timeoutMs = 4000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

describe('ProcessManager', () => {
  it('starts, restarts, stops processes and cleans up child + grandchild process tree', async () => {
    const fx = makeFixture()
    try {
      const pidFile = path.join(fx.root, 'grandchild.pid')
      const cmd = `node -e "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn('sleep', ['30'], { stdio: 'ignore' }); fs.writeFileSync('${pidFile}', String(child.pid)); console.log('READY'); setInterval(() => {}, 1000);"`

      const started = await fx.pm.startProcess(fx.task.id, {
        name: 'tree-svc',
        kind: 'service',
        command: cmd,
        wait_for: 'READY',
        timeout_sec: 10,
      })

      assert.equal(started.ready, true)
      assert.equal(started.timed_out, false)
      assert.equal(started.status, 'running')
      assert.ok(started.pid && started.pid > 0)
      assert.ok(started.ports.PORT > 0)

      const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10)
      assert.ok(grandchildPid > 0)
      assert.equal(isPidAlive(grandchildPid), true)

      const restarted = await fx.pm.restartProcess(fx.task.id, started.id, {
        wait_for: 'READY',
        timeout_sec: 10,
      })
      assert.equal(restarted.ready, true)
      assert.notEqual(restarted.id, started.id)
      // Previous grandchild should be dead after replace stop.
      const prevDead = await waitUntil(() => !isPidAlive(grandchildPid), 2000)
      assert.equal(prevDead, true)

      const newGrandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10)
      assert.ok(newGrandchildPid > 0)
      const stopped = await fx.pm.stopProcess(fx.task.id, restarted.id)
      assert.equal(stopped.status, 'stopped')
      assert.equal(stopped.pid, null)

      const newDead = await waitUntil(() => !isPidAlive(newGrandchildPid), 2000)
      assert.equal(newDead, true)

      // Deleting stopped process removes log file and DB row, emitting deleted event.
      assert.equal(fs.existsSync(stopped.log_path), true)
      const deleted = await fx.pm.deleteProcess(fx.task.id, stopped.id)
      assert.equal(deleted, true)
      assert.equal(fs.existsSync(stopped.log_path), false)
      assert.equal(fx.pm.getTaskProcess(fx.task.id, stopped.id), null)
      assert.ok(
        fx.events.some(
          (e) => e.type === 'task_process.deleted' && e.processId === stopped.id,
        ),
      )
    } finally {
      await fx.cleanup()
    }
  })

  it('lazily creates a git worktree when starting a process on a git repo task and blocks done tasks', async () => {
    const fx = makeFixture({ gitRepo: true })
    try {
      const res = await fx.pm.startProcess(fx.task.id, {
        name: 'pwd-check',
        kind: 'script',
        command: 'pwd && echo $OWLERY_WORKTREE_PATH',
        wait_exit: true,
        timeout_sec: 10,
      })
      assert.equal(res.ready, true)
      assert.equal(res.status, 'exited')

      const updatedTask = fx.db.getTask(fx.task.id)
      assert.ok(updatedTask.worktree_path)
      assert.notEqual(path.resolve(updatedTask.worktree_path), path.resolve(fx.repoDir))
      assert.equal(path.resolve(res.cwd), path.resolve(updatedTask.worktree_path))
      assert.ok(fx.events.some((e) => e.type === 'task.updated' && e.taskId === fx.task.id))

      fx.db.updateTask(fx.task.id, { status: 'done' })
      await assert.rejects(
        () => fx.pm.startProcess(fx.task.id, { name: 'nope', command: 'echo hi' }),
        (err) => err.statusCode === 409,
      )
    } finally {
      await fx.cleanup()
    }
  })

  it('allocates distinct dynamic ports concurrently and auto-detects + normalizes localhost URLs', async () => {
    const fx = makeFixture()
    try {
      const serverScript =
        `node -e "const http = require('node:http'); const port = Number(process.env.PORT); const srv = http.createServer((q, s) => s.end('ok')); srv.listen(port, '127.0.0.1', () => { console.log('\\x1b[32mListening at http://0.0.0.0:' + port + '/api\\x1b[0m'); console.log('Also http://[::1]:' + port + '/health'); console.log('DUP http://127.0.0.1:' + port + '/api'); });"`

      const [p1, p2] = await Promise.all([
        fx.pm.startProcess(fx.task.id, {
          name: 'svc-1',
          kind: 'service',
          command: serverScript,
          wait_port: true,
          wait_for: 'Listening at',
          timeout_sec: 10,
        }),
        fx.pm.startProcess(fx.task.id, {
          name: 'svc-2',
          kind: 'service',
          command: serverScript,
          wait_port: true,
          wait_for: 'Listening at',
          timeout_sec: 10,
        }),
      ])

      assert.equal(p1.ready, true)
      assert.equal(p2.ready, true)
      assert.ok(p1.ports.PORT > 0)
      assert.ok(p2.ports.PORT > 0)
      assert.notEqual(p1.ports.PORT, p2.ports.PORT)

      assert.deepEqual(p1.urls, [
        `http://127.0.0.1:${p1.ports.PORT}/api`,
        `http://127.0.0.1:${p1.ports.PORT}/health`,
      ])
      assert.deepEqual(p2.urls, [
        `http://127.0.0.1:${p2.ports.PORT}/api`,
        `http://127.0.0.1:${p2.ports.PORT}/health`,
      ])
    } finally {
      await fx.cleanup()
    }
  })

  it('supports .env fallback from project root, config env overrides, and OWLERY_* env injection', async () => {
    const fx = makeFixture({ gitRepo: true })
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, '.env'),
        'FROM_ENV_FILE=from_project_root\nOVERRIDE_ME=old\n# comment\nQUOTED="hello world"\n',
        'utf8',
      )
      const cfg = fx.db.createProjectRunConfig({
        project_id: fx.project.id,
        name: 'env-dump',
        kind: 'script',
        command:
          'node -e "console.log(JSON.stringify({ f: process.env.FROM_ENV_FILE, o: process.env.OVERRIDE_ME, q: process.env.QUOTED, apiPort: process.env.API_PORT, owlApiPort: process.env.OWLERY_PORT_API_PORT, py: process.env.PYTHONUNBUFFERED, wt: process.env.OWLERY_WORKTREE_PATH, proj: process.env.OWLERY_PROJECT_PATH, tid: process.env.OWLERY_TASK_ID, pid: process.env.OWLERY_PROCESS_ID, pname: process.env.OWLERY_PROCESS_NAME, log: process.env.OWLERY_LOG_PATH }))"',
        env: { OVERRIDE_ME: 'new' },
        env_file: '.env',
        port_names: ['API_PORT'],
      })

      const res = await fx.pm.startProcess(fx.task.id, {
        config_id: cfg.id,
        wait_exit: true,
        timeout_sec: 10,
      })
      assert.equal(res.ready, true)
      assert.equal(res.config_id, cfg.id)

      const logs = await fx.pm.queryLogs(fx.task.id, res.id)
      const parsed = JSON.parse(logs.entries[0].text)
      assert.equal(parsed.f, 'from_project_root')
      assert.equal(parsed.o, 'new')
      assert.equal(parsed.q, 'hello world')
      assert.equal(parsed.apiPort, String(res.ports.API_PORT))
      assert.equal(parsed.owlApiPort, String(res.ports.API_PORT))
      assert.equal(parsed.py, '1')
      assert.equal(parsed.proj, fx.repoDir)
      assert.equal(parsed.tid, fx.task.id)
      assert.equal(parsed.pid, res.id)
      assert.equal(parsed.pname, 'env-dump')
      assert.equal(parsed.log, res.log_path)
    } finally {
      await fx.cleanup()
    }
  })

  it('fast-fails immediately when process exits before wait_for or wait_port succeeds', async () => {
    const fx = makeFixture()
    try {
      const startMs = Date.now()
      const res = await fx.pm.startProcess(fx.task.id, {
        name: 'crasher',
        kind: 'service',
        command: 'echo boot-1 && echo boom >&2 && exit 42',
        wait_for: 'NEVER_PRINTED',
        timeout_sec: 20,
      })
      const elapsed = Date.now() - startMs

      assert.ok(elapsed < 5000, `expected fast-fail, took ${elapsed}ms`)
      assert.equal(res.ready, false)
      assert.equal(res.timed_out, false)
      assert.equal(res.status, 'failed')
      assert.equal(res.exit_code, 42)
      assert.ok(res.tail_lines.some((l) => l.text.includes('boot-1')))
      assert.ok(res.tail_lines.some((l) => l.stream === 'stderr' && l.text.includes('boom')))

      const portCrashStart = Date.now()
      const portRes = await fx.pm.startProcess(fx.task.id, {
        name: 'port-crasher',
        kind: 'service',
        command: 'echo dying >&2 && exit 7',
        wait_port: true,
        timeout_sec: 20,
      })
      assert.ok(Date.now() - portCrashStart < 5000)
      assert.equal(portRes.ready, false)
      assert.equal(portRes.timed_out, false)
      assert.equal(portRes.status, 'failed')
      assert.equal(portRes.exit_code, 7)
    } finally {
      await fx.cleanup()
    }
  })

  it('flips status from starting to running when ready_pattern matches', async () => {
    const fx = makeFixture()
    try {
      const res = await fx.pm.startProcess(fx.task.id, {
        name: 'ready-pat',
        kind: 'service',
        command: 'node -e "setTimeout(() => console.log(\'BOOT_OK\'), 120); setInterval(() => {}, 1000);"',
        ready_pattern: 'BOOT_OK',
      })
      assert.equal(res.status, 'starting')

      const becameRunning = await waitUntil(
        () => fx.pm.getTaskProcess(fx.task.id, res.id)?.status === 'running',
        3000,
      )
      assert.equal(becameRunning, true)
    } finally {
      await fx.cleanup()
    }
  })

  it('persists logs, enforces maxLogBytes truncation, and supports tail/head/afterSeq/grep/stream/since filters', async () => {
    const fx = makeFixture({ maxLogBytes: 350 })
    try {
      const res = await fx.pm.startProcess(fx.task.id, {
        name: 'noisy',
        kind: 'script',
        command:
          'node -e "console.log(\'alpha-one\'); console.error(\'beta-err\'); console.log(\'alpha-two\'); for (let i = 0; i < 30; i++) console.log(\'filler-line-\' + i + \'-xxxxxxxxxxxxxxxx\');"',
        wait_exit: true,
        timeout_sec: 10,
      })

      assert.equal(res.status, 'exited')
      assert.equal(res.log_truncated, true)

      const raw = await fx.pm.readLogFileRaw(fx.task.id, res.id)
      assert.ok(raw.filename.endsWith('.log'))
      assert.ok(raw.text.includes('[log truncated:'))

      // Latest symlink exists
      const latestLink = path.join(path.dirname(res.log_path), 'noisy.latest.log')
      assert.equal(fs.lstatSync(latestLink).isSymbolicLink(), true)

      const allLogs = await fx.pm.queryLogs(fx.task.id, res.id)
      assert.equal(allLogs.truncated, true)
      assert.ok(allLogs.total_lines >= 4)

      const headLogs = await fx.pm.queryLogs(fx.task.id, res.id, { head: 2 })
      assert.equal(headLogs.entries.length, 2)
      assert.equal(headLogs.entries[0].text, 'alpha-one')

      const tailLogs = await fx.pm.queryLogs(fx.task.id, res.id, { tail: 2 })
      assert.equal(tailLogs.entries.length, 2)
      assert.ok(tailLogs.entries[1].text.includes('[log truncated:'))

      const afterLogs = await fx.pm.queryLogs(fx.task.id, res.id, { afterSeq: 2 })
      assert.ok(afterLogs.entries.every((e) => e.seq > 2))

      const grepLogs = await fx.pm.queryLogs(fx.task.id, res.id, { grep: 'ALPHA' })
      assert.equal(grepLogs.entries.length, 2)

      // Malformed regex falls back safely to substring match
      const badRegexLogs = await fx.pm.queryLogs(fx.task.id, res.id, { grep: '[unclosed' })
      assert.equal(badRegexLogs.entries.length, 0)

      const stderrLogs = await fx.pm.queryLogs(fx.task.id, res.id, { stream: 'stderr' })
      assert.equal(stderrLogs.entries.length, 1)
      assert.equal(stderrLogs.entries[0].text, 'beta-err')

      const sysLogs = await fx.pm.queryLogs(fx.task.id, res.id, { stream: 'system' })
      assert.ok(sysLogs.entries.some((e) => e.text.includes('[log truncated:')))

      const recentLogs = await fx.pm.queryLogs(fx.task.id, res.id, { since: '60s' })
      assert.equal(recentLogs.entries.length, allLogs.entries.length)

      const futureIso = new Date(Date.now() + 60_000).toISOString()
      const futureLogs = await fx.pm.queryLogs(fx.task.id, res.id, { since: futureIso })
      assert.equal(futureLogs.entries.length, 0)
    } finally {
      await fx.cleanup()
    }
  })

  it('streams batched live log frames and final status frame via subscribeLogs without duplicates', async () => {
    const fx = makeFixture()
    try {
      const started = await fx.pm.startProcess(fx.task.id, {
        name: 'streamer',
        kind: 'service',
        command:
          'node -e "console.log(\'line-1\'); setTimeout(() => console.log(\'line-2\'), 100); setTimeout(() => { console.log(\'line-3\'); process.exit(0); }, 250);"',
        wait_for: 'line-1',
        timeout_sec: 10,
      })

      const frames = []
      const sub = fx.pm.subscribeLogs(fx.task.id, started.id, 0, (frame) => {
        frames.push(frame)
      })
      assert.equal(sub.snapshot.type, 'snapshot')

      const exited = await waitUntil(
        () => fx.pm.getTaskProcess(fx.task.id, started.id)?.status === 'exited',
        3000,
      )
      assert.equal(exited, true)
      sub.unsubscribe()

      const seenTexts = [
        ...sub.snapshot.entries.map((e) => e.text),
        ...frames.flatMap((f) => (f.type === 'log' ? f.entries.map((e) => e.text) : [])),
      ]
      assert.deepEqual(seenTexts, ['line-1', 'line-2', 'line-3'])
      assert.ok(
        frames.some((f) => f.type === 'status' && f.process.status === 'exited'),
      )
    } finally {
      await fx.cleanup()
    }
  })

  it('rejects duplicate running names with 409 unless replace=true, rejects running delete without force, rejects traversal cwd_rel, and enforces concurrency cap 429', async () => {
    const fx = makeFixture({ maxProcessesPerTask: 2 })
    try {
      await assert.rejects(
        () =>
          fx.pm.startProcess(fx.task.id, {
            name: 'escape',
            command: 'echo no',
            cwd_rel: '../outside',
          }),
        (err) => err.statusCode === 400,
      )

      await assert.rejects(
        () =>
          fx.pm.startProcess(fx.task.id, {
            name: 'bad-env',
            command: 'echo no',
            env_file: '../../etc/passwd',
          }),
        (err) => err.statusCode === 400,
      )

      const first = await fx.pm.startProcess(fx.task.id, {
        name: 'Dup',
        kind: 'script',
        command: 'sleep 30',
      })

      await assert.rejects(
        () =>
          fx.pm.startProcess(fx.task.id, {
            name: 'dup',
            kind: 'script',
            command: 'sleep 30',
          }),
        (err) => err.statusCode === 409,
      )

      await assert.rejects(
        () => fx.pm.deleteProcess(fx.task.id, first.id),
        (err) => err.statusCode === 409,
      )

      const replaced = await fx.pm.startProcess(fx.task.id, {
        name: 'DUP',
        kind: 'script',
        command: 'sleep 30',
        replace: true,
      })
      assert.notEqual(replaced.id, first.id)
      assert.equal(fx.pm.getTaskProcess(fx.task.id, first.id).status, 'stopped')

      await fx.pm.startProcess(fx.task.id, {
        name: 'second',
        kind: 'script',
        command: 'sleep 30',
      })

      await assert.rejects(
        () =>
          fx.pm.startProcess(fx.task.id, {
            name: 'third',
            kind: 'script',
            command: 'sleep 30',
          }),
        (err) => err.statusCode === 429,
      )

      // stopTaskProcesses with deleteLogs removes active processes and task log directory.
      const taskLogDir = path.dirname(replaced.log_path)
      await fx.pm.stopTaskProcesses(fx.task.id, { deleteLogs: true })
      assert.equal(fx.pm.getTaskProcess(fx.task.id, replaced.id).status, 'stopped')
      assert.equal(fs.existsSync(taskLogDir), false)
    } finally {
      await fx.cleanup()
    }
  })

  it('reconciles stale starting/running rows on startup and emits task_process.updated', async () => {
    const fx = makeFixture()
    try {
      const stale = fx.db.createTaskProcess({
        project_id: fx.project.id,
        task_id: fx.task.id,
        name: 'stale-proc',
        kind: 'service',
        command: 'sleep 999',
        cwd: fx.repoDir,
        status: 'running',
        pid: 99999,
        log_path: path.join(fx.logRoot, fx.task.id, 'stale.log'),
      })

      fx.pm.reconcileOnStartup()

      const after = fx.pm.getTaskProcess(fx.task.id, stale.id)
      assert.equal(after.status, 'stopped')
      assert.equal(after.pid, null)
      assert.ok(after.ended_at)
      assert.ok(
        fx.events.some(
          (e) =>
            e.type === 'task_process.updated' &&
            e.process?.id === stale.id &&
            e.process?.status === 'stopped',
        ),
      )
    } finally {
      await fx.cleanup()
    }
  })

  it('blocks symlink escapes for log_path reads, deletes, and startProcess log directory creation', async () => {
    const fx = makeFixture()
    try {
      const secretFile = path.join(fx.root, 'outside-secret.log')
      fs.writeFileSync(secretFile, '2026-01-01T00:00:00.000Z [stdout] TOP_SECRET\n', 'utf8')

      const taskLogDir = path.join(fx.logRoot, fx.task.id)
      fs.mkdirSync(taskLogDir, { recursive: true })
      const symlinkLog = path.join(taskLogDir, 'escape.log')
      fs.symlinkSync(secretFile, symlinkLog)

      const fakeProc = fx.db.createTaskProcess({
        project_id: fx.project.id,
        task_id: fx.task.id,
        name: 'symlink-proc',
        kind: 'script',
        command: 'echo hi',
        cwd: fx.repoDir,
        status: 'exited',
        log_path: symlinkLog,
      })

      await assert.rejects(
        () => fx.pm.readLogFileRaw(fx.task.id, fakeProc.id),
        (err) => err.statusCode === 400,
      )

      const queried = await fx.pm.queryLogs(fx.task.id, fakeProc.id)
      assert.deepEqual(queried.entries, [])
      assert.equal(queried.total_lines, 0)

      const sub = fx.pm.subscribeLogs(fx.task.id, fakeProc.id, 0, () => {})
      assert.deepEqual(sub.snapshot.entries, [])
      sub.unsubscribe()

      await fx.pm.deleteProcess(fx.task.id, fakeProc.id)
      assert.equal(fs.existsSync(secretFile), true)
      assert.equal(fs.readFileSync(secretFile, 'utf8').includes('TOP_SECRET'), true)

      // Symlinked taskLogDir pointing outside logRoot must fail on startProcess.
      const outsideDir = path.join(fx.root, 'outside-dir')
      fs.mkdirSync(outsideDir, { recursive: true })
      const symlinkTask = fx.db.createTask({ project_id: fx.project.id, title: 'Symlink task' })
      fs.symlinkSync(outsideDir, path.join(fx.logRoot, symlinkTask.id))
      await assert.rejects(
        () => fx.pm.startProcess(symlinkTask.id, { name: 'bad-dir', command: 'echo hi' }),
        (err) => err.statusCode === 400,
      )
    } finally {
      await fx.cleanup()
    }
  })

  it('restartProcess preserves unexpanded {{PORT}} template, env, env_file, url_template, and ready_pattern for non-SQLite processes', async () => {
    const fx = makeFixture()
    try {
      fs.writeFileSync(path.join(fx.repoDir, '.env'), 'FROM_FILE=yes_env\n', 'utf8')
      fs.writeFileSync(
        path.join(fx.repoDir, 'probe.cjs'),
        "console.log('BOOT ' + JSON.stringify({ arg: process.argv[2], port: process.env.PORT, custom: process.env.MY_VAR, fromFile: process.env.FROM_FILE })); setInterval(() => {}, 1000);\n",
        'utf8',
      )
      const cmd = 'node probe.cjs --port={{PORT}}'

      const first = await fx.pm.startProcess(fx.task.id, {
        name: 'templated-adhoc',
        kind: 'service',
        command: cmd,
        env: { MY_VAR: 'kept_val' },
        env_file: '.env',
        url_template: 'http://127.0.0.1:{{PORT}}/app',
        ready_pattern: '^BOOT ',
        wait_for: '^BOOT ',
        timeout_sec: 10,
      })
      assert.equal(first.ready, true)
      assert.equal(first.status, 'running')
      const firstLogs = await fx.pm.queryLogs(fx.task.id, first.id)
      const firstPayload = JSON.parse(firstLogs.entries.find((e) => e.text.startsWith('BOOT ')).text.slice(5))
      assert.equal(firstPayload.arg, `--port=${first.ports.PORT}`)
      assert.equal(firstPayload.port, String(first.ports.PORT))
      assert.equal(firstPayload.custom, 'kept_val')
      assert.equal(firstPayload.fromFile, 'yes_env')
      assert.deepEqual(first.urls, [`http://127.0.0.1:${first.ports.PORT}/app`])

      const second = await fx.pm.restartProcess(fx.task.id, first.id, {
        wait_for: '^BOOT ',
        timeout_sec: 10,
      })
      assert.equal(second.ready, true)
      assert.equal(second.status, 'running')
      const secondLogs = await fx.pm.queryLogs(fx.task.id, second.id)
      const secondPayload = JSON.parse(secondLogs.entries.find((e) => e.text.startsWith('BOOT ')).text.slice(5))
      assert.equal(secondPayload.arg, `--port=${second.ports.PORT}`)
      assert.equal(secondPayload.port, String(second.ports.PORT))
      assert.equal(secondPayload.custom, 'kept_val')
      assert.equal(secondPayload.fromFile, 'yes_env')
      assert.deepEqual(second.urls, [`http://127.0.0.1:${second.ports.PORT}/app`])

      // Discovered config started via config_name re-expands and falls back if removed from repo.
      const cfgDir = path.join(fx.repoDir, '.owlery')
      fs.mkdirSync(cfgDir, { recursive: true })
      fs.writeFileSync(
        path.join(cfgDir, 'run-configs.json'),
        JSON.stringify([
          {
            name: 'disc-svc',
            kind: 'service',
            command: 'echo DISC_PORT={{PORT}} && sleep 30',
            url_template: 'http://127.0.0.1:{{PORT}}/disc',
          },
        ]),
        'utf8',
      )
      const d1 = await fx.pm.startProcess(fx.task.id, {
        config_name: 'disc-svc',
        wait_for: 'DISC_PORT=',
        timeout_sec: 10,
      })
      assert.equal(d1.ready, true)
      assert.deepEqual(d1.urls, [`http://127.0.0.1:${d1.ports.PORT}/disc`])

      // Delete repo file; restart should fall back to saved unexpanded spec.
      fs.unlinkSync(path.join(cfgDir, 'run-configs.json'))
      const d2 = await fx.pm.restartProcess(fx.task.id, d1.id, {
        wait_for: 'DISC_PORT=',
        timeout_sec: 10,
      })
      assert.equal(d2.ready, true)
      assert.equal(d2.command, `echo DISC_PORT=${d2.ports.PORT} && sleep 30`)
      assert.deepEqual(d2.urls, [`http://127.0.0.1:${d2.ports.PORT}/disc`])
    } finally {
      await fx.cleanup()
    }
  })

  it('fails closed on missing worktree, expands {{PORT}} with static .env PORT, preserves config_id overrides on restart, handles tail=0, rejects non-string config_name, and caps urls', async () => {
    const fx = makeFixture()
    try {
      // 1. Missing worktree_path throws 409 instead of falling back to project.path.
      const missingWtTask = fx.db.createTask({ project_id: fx.project.id, title: 'Missing WT' })
      fx.db.updateTask(missingWtTask.id, { worktree_path: path.join(fx.root, 'does-not-exist-wt') })
      await assert.rejects(
        () => fx.pm.startProcess(missingWtTask.id, { name: 'no-fallback', command: 'echo hi' }),
        (err) => err.statusCode === 409,
      )

      // 2. Non-string config_name / config_id / wait_port return 400.
      await assert.rejects(
        () => fx.pm.startProcess(fx.task.id, { name: 'bad', command: 'echo hi', config_name: 123 }),
        (err) => err.statusCode === 400,
      )
      await assert.rejects(
        () => fx.pm.startProcess(fx.task.id, { name: 'bad', command: 'echo hi', config_id: {} }),
        (err) => err.statusCode === 400,
      )
      await assert.rejects(
        () => fx.pm.startProcess(fx.task.id, { name: 'bad', command: 'echo hi', wait_port: 'yes' }),
        (err) => err.statusCode === 400,
      )

      // 3. {{PORT}} expands even when .env defines a static PORT.
      fs.writeFileSync(path.join(fx.repoDir, '.env'), 'PORT=45678\n', 'utf8')
      const staticPortProc = await fx.pm.startProcess(fx.task.id, {
        name: 'static-port',
        kind: 'service',
        command: 'echo PORT_ARG={{PORT}}',
        env_file: '.env',
        wait_exit: true,
        timeout_sec: 10,
      })
      assert.equal(staticPortProc.command, 'echo PORT_ARG=45678')
      const zeroTail = await fx.pm.queryLogs(fx.task.id, staticPortProc.id, { tail: 0 })
      assert.deepEqual(zeroTail.entries, [])
      const zeroHead = await fx.pm.queryLogs(fx.task.id, staticPortProc.id, { head: 0 })
      assert.deepEqual(zeroHead.entries, [])

      // 4. restartProcess preserves config_id overrides and stops the previous process.
      const savedCfg = fx.db.createProjectRunConfig({
        project_id: fx.project.id,
        name: 'base-svc',
        kind: 'service',
        command: 'node -e "console.log(\'OVR=\' + (process.env.EXTRA_FLAG || \'missing\')); setInterval(() => {}, 1000);"',
      })
      const ovr1 = await fx.pm.startProcess(fx.task.id, {
        config_id: savedCfg.id,
        name: 'custom-override-name',
        env: { EXTRA_FLAG: 'preserved' },
        wait_for: 'OVR=',
        timeout_sec: 10,
      })
      assert.equal(ovr1.ready, true)
      const ovr1Pid = ovr1.pid
      const ovr2 = await fx.pm.restartProcess(fx.task.id, ovr1.id, {
        wait_for: 'OVR=',
        timeout_sec: 10,
      })
      assert.equal(ovr2.ready, true)
      assert.equal(ovr2.name, 'custom-override-name')
      const prevDead = await waitUntil(() => !isPidAlive(ovr1Pid), 2000)
      assert.equal(prevDead, true)
      const ovr2Logs = await fx.pm.queryLogs(fx.task.id, ovr2.id)
      assert.ok(ovr2Logs.entries.some((e) => e.text.includes('OVR=preserved')))
      await fx.pm.stopProcess(fx.task.id, ovr2.id)

      // 5. urlsSet caps at 16 detected URLs.
      const urlSpam = await fx.pm.startProcess(fx.task.id, {
        name: 'url-cap',
        kind: 'script',
        command: 'node -e "for (let i = 0; i < 25; i++) console.log(\'http://127.0.0.1:8000/p/\' + i);"',
        wait_exit: true,
        timeout_sec: 10,
      })
      assert.equal(urlSpam.urls.length, 16)
    } finally {
      await fx.cleanup()
    }
  })

  it('rejects expanded commands exceeding 2000 chars before spawning and kills orphaned child if DB insert fails', async () => {
    const fx = makeFixture()
    try {
      const longCmd = `echo ${'x'.repeat(1980)} {{PROJECT}}`
      assert.ok(longCmd.length <= 2000)
      await assert.rejects(
        () => fx.pm.startProcess(fx.task.id, { name: 'too-long', kind: 'script', command: longCmd }),
        (err) => err.statusCode === 400,
      )
      assert.equal(fx.pm.listTaskProcesses(fx.task.id).length, 0)

      // Verify a child spawned before a DB insert failure is SIGKILLed instead of orphaned.
      const origCreate = fx.db.createTaskProcess
      let capturedPid = null
      fx.db.createTaskProcess = (input) => {
        capturedPid = input.pid
        throw new Error('simulated DB failure')
      }
      try {
        await assert.rejects(
          () => fx.pm.startProcess(fx.task.id, { name: 'db-fail', kind: 'script', command: 'sleep 30' }),
          /simulated DB failure/,
        )
      } finally {
        fx.db.createTaskProcess = origCreate
      }
      assert.ok(capturedPid && capturedPid > 0)
      const killed = await waitUntil(() => !isPidAlive(capturedPid), 2000)
      assert.equal(killed, true)
    } finally {
      await fx.cleanup()
    }
  })
})
