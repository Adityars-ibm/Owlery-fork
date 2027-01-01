import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { createDb } from '../server/db.ts'
import {
  SENSITIVE_ENV_KEY_RE,
  discoverRepoRunConfigs,
  redactEnvForDisplay,
  resolveProjectRunConfigs,
} from '../server/runConfigs.ts'
import { createPortAllocator } from '../server/runtime/portAllocator.ts'

function makeTempDir(prefix = 'owlery-run-configs-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(root, relPath, content) {
  const fullPath = path.join(root, relPath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, content, 'utf8')
  return fullPath
}

describe('redactEnvForDisplay', () => {
  it('redacts sensitive environment keys matching SENSITIVE_ENV_KEY_RE and keeps others intact', () => {
    assert.ok(SENSITIVE_ENV_KEY_RE.test('API_TOKEN'))
    assert.ok(SENSITIVE_ENV_KEY_RE.test('my_secret_val'))
    assert.ok(SENSITIVE_ENV_KEY_RE.test('DB_PASSWORD'))
    assert.ok(SENSITIVE_ENV_KEY_RE.test('PASSWD'))
    assert.ok(SENSITIVE_ENV_KEY_RE.test('OPENAI_API_KEY'))
    assert.ok(SENSITIVE_ENV_KEY_RE.test('RSA_PRIVATE_KEY'))
    assert.ok(SENSITIVE_ENV_KEY_RE.test('GITHUB_AUTH'))

    const input = {
      PORT: '8000',
      DEBUG: 'true',
      API_TOKEN: 'tok_live_123',
      client_secret: 's3cr3t',
      DB_PASSWORD: 'pw',
      PGPASSWD: 'pw2',
      OPENAI_API_KEY: 'sk-abc',
      SSH_PRIVATE_KEY: '-----BEGIN-----',
      AUTH_HEADER: 'Bearer xyz',
      LOG_LEVEL: 'info',
    }

    const out = redactEnvForDisplay(input)
    assert.deepEqual(out, {
      PORT: '8000',
      DEBUG: 'true',
      API_TOKEN: '***',
      client_secret: '***',
      DB_PASSWORD: '***',
      PGPASSWD: '***',
      OPENAI_API_KEY: '***',
      SSH_PRIVATE_KEY: '***',
      AUTH_HEADER: '***',
      LOG_LEVEL: 'info',
    })
    // Ensure input object was not mutated.
    assert.equal(input.API_TOKEN, 'tok_live_123')
  })
})

describe('discoverRepoRunConfigs & resolveProjectRunConfigs', () => {
  it('discovers .owlery/run-configs.json (object and array forms), normalizes aliases, and clamps unsafe cwd_rel', () => {
    const dir = makeTempDir()
    try {
      writeFile(
        dir,
        '.owlery/run-configs.json',
        JSON.stringify({
          configs: [
            {
              name: 'API',
              kind: 'service',
              command: 'uvicorn app:app --port {{PORT}}',
              cwd: 'backend',
              env: { MODE: 'dev', API_KEY: 'secret' },
              envFile: '.env.local',
              ports: ['API_PORT', 'METRICS_PORT'],
              url: 'http://127.0.0.1:{{PORT}}',
              readyPattern: 'Uvicorn running',
            },
            {
              name: 'UnsafeCwd',
              command: 'echo hi',
              cwd_rel: '../../etc',
            },
            {
              name: 'AbsCwd',
              command: 'echo hi',
              cwd: '/etc/passwd',
            },
            {
              name: 'MissingCommand',
            },
          ],
        }),
      )

      const configs = discoverRepoRunConfigs(dir, 'proj-1')
      assert.equal(configs.length, 3)
      const api = configs.find((c) => c.name === 'API')
      assert.ok(api)
      assert.equal(api.source, 'owlery_json')
      assert.equal(api.source_path, '.owlery/run-configs.json')
      assert.equal(api.editable, false)
      assert.equal(api.id, null)
      assert.equal(api.project_id, 'proj-1')
      assert.equal(api.cwd_rel, 'backend')
      assert.equal(api.env_file, '.env.local')
      assert.deepEqual(api.port_names, ['API_PORT', 'METRICS_PORT'])
      assert.equal(api.url_template, 'http://127.0.0.1:{{PORT}}')
      assert.equal(api.ready_pattern, 'Uvicorn running')
      assert.deepEqual(api.env, { MODE: 'dev', API_KEY: 'secret' })

      const unsafe = configs.find((c) => c.name === 'UnsafeCwd')
      assert.equal(unsafe.cwd_rel, '')
      const abs = configs.find((c) => c.name === 'AbsCwd')
      assert.equal(abs.cwd_rel, '')

      // Also test bare array form
      writeFile(
        dir,
        '.owlery/run-configs.json',
        JSON.stringify([{ name: 'Worker', command: 'node worker.js' }]),
      )
      const arrayConfigs = discoverRepoRunConfigs(dir, 'proj-1')
      assert.equal(arrayConfigs.length, 1)
      assert.equal(arrayConfigs[0].name, 'Worker')
      assert.equal(arrayConfigs[0].kind, 'script')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('parses PyCharm XML from .run/*.run.xml, .idea/runConfigurations/*.xml, and .idea/workspace.xml with .venv detection and entity decoding', () => {
    const dir = makeTempDir()
    try {
      // Create a fake worktree .venv/bin/python
      writeFile(dir, '.venv/bin/python', '#!/bin/sh\n')

      writeFile(
        dir,
        '.run/FastAPI.run.xml',
        `<component name="ProjectRunConfigurationManager">
          <configuration default="false" name="FastAPI Server" type="PythonConfigurationType" factoryName="Python">
            <option name="MODULE_MODE" value="true" />
            <option name="MODULE_NAME" value="uvicorn" />
            <option name="PARAMETERS" value="app.main:app --port 8000 --tag &quot;a&amp;b&quot;" />
            <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/services/api" />
            <envs>
              <env name="ENV" value="dev&amp;local" />
              <env name="SECRET_TOKEN" value="shh&lt;1&gt;" />
            </envs>
          </configuration>
          <configuration default="true" name="Default Python" type="PythonConfigurationType" factoryName="Python">
            <option name="SCRIPT_NAME" value="ignored.py" />
          </configuration>
          <configuration default="false" temporary="true" name="Temp Run" type="PythonConfigurationType" factoryName="Python">
            <option name="SCRIPT_NAME" value="ignored_temp.py" />
          </configuration>
          <configuration default="false" name="Escape Dir" type="PythonConfigurationType" factoryName="Python">
            <option name="SCRIPT_NAME" value="run.py" />
            <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/../../outside" />
          </configuration>
        </component>`,
      )

      writeFile(
        dir,
        '.idea/runConfigurations/Tests.xml',
        `<component name="ProjectRunConfigurationManager">
          <configuration default="false" name="Unit Tests" type="tests" factoryName="py.test">
            <option name="_new_target" value="$PROJECT_DIR$/tests/unit" />
            <option name="_new_additionalArguments" value="-v -k &quot;smoke&quot;" />
            <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$" />
          </configuration>
          <configuration default="false" name="Flask Dev" type="Python.FlaskServer" factoryName="Flask server">
            <option name="target" value="$PROJECT_DIR$/web/app.py" />
            <option name="targetType" value="PATH" />
            <envs>
              <env name="FLASK_DEBUG" value="1" />
            </envs>
          </configuration>
        </component>`,
      )

      writeFile(
        dir,
        '.idea/workspace.xml',
        `<?xml version="1.0" encoding="UTF-8"?>
        <project version="4">
          <component name="OtherComponent">
            <configuration default="false" name="ShouldIgnore" type="ShConfigurationType">
              <option name="SCRIPT_TEXT" value="echo no" />
            </configuration>
          </component>
          <component name="RunManager" selected="Shell Script.Build">
            <configuration default="false" name="Build Shell" type="ShConfigurationType">
              <option name="SCRIPT_TEXT" value="echo building &amp;&amp; true" />
            </configuration>
            <configuration default="false" name="Script File" type="ShConfigurationType">
              <option name="EXECUTE_SCRIPT_FILE" value="true" />
              <option name="SCRIPT_PATH" value="$PROJECT_DIR$/scripts/run.sh" />
              <option name="SCRIPT_OPTIONS" value="--fast" />
            </configuration>
            <configuration default="false" name="Node Worker" type="NodeJSConfigurationType" path-to-js-file="src/worker.js" application-parameters="--once">
              <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$" />
            </configuration>
            <configuration default="false" name="Frontend Dev" type="js.build_tools.npm">
              <package-json value="$PROJECT_DIR$/package.json" />
              <command value="run" />
              <scripts>
                <script value="dev" />
              </scripts>
              <arguments value="--host 127.0.0.1" />
            </configuration>
          </component>
        </project>`,
      )

      writeFile(dir, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n')

      const configs = discoverRepoRunConfigs(dir, 'p1')
      const byName = new Map(configs.map((c) => [c.name, c]))

      assert.equal(byName.has('Default Python'), false)
      assert.equal(byName.has('Temp Run'), false)
      assert.equal(byName.has('ShouldIgnore'), false)

      const fastapi = byName.get('FastAPI Server')
      assert.ok(fastapi)
      assert.equal(fastapi.source, 'pycharm')
      assert.equal(fastapi.source_path, '.run/FastAPI.run.xml')
      assert.equal(fastapi.kind, 'service')
      assert.equal(fastapi.cwd_rel, 'services/api')
      assert.ok(fastapi.command.includes('.venv/bin/python'))
      assert.ok(fastapi.command.includes('-m uvicorn app.main:app --port 8000 --tag "a&b"'))
      assert.deepEqual(fastapi.env, { ENV: 'dev&local', SECRET_TOKEN: 'shh<1>' })

      const escapeDir = byName.get('Escape Dir')
      assert.ok(escapeDir)
      assert.equal(escapeDir.cwd_rel, '')

      const unitTests = byName.get('Unit Tests')
      assert.ok(unitTests)
      assert.equal(unitTests.source_path, '.idea/runConfigurations/Tests.xml')
      assert.equal(unitTests.kind, 'script')
      assert.ok(unitTests.command.includes('.venv/bin/python -m pytest tests/unit -v -k "smoke"'))

      const flask = byName.get('Flask Dev')
      assert.ok(flask)
      assert.equal(flask.kind, 'service')
      assert.ok(flask.command.includes('-m flask --app web/app.py run'))

      const buildSh = byName.get('Build Shell')
      assert.ok(buildSh)
      assert.equal(buildSh.source_path, '.idea/workspace.xml')
      assert.equal(buildSh.command, 'echo building && true')
      assert.equal(buildSh.kind, 'script')

      const scriptFile = byName.get('Script File')
      assert.ok(scriptFile)
      assert.equal(scriptFile.command, 'scripts/run.sh --fast')

      const nodeWorker = byName.get('Node Worker')
      assert.ok(nodeWorker)
      assert.equal(nodeWorker.command, 'node src/worker.js --once')
      assert.equal(nodeWorker.kind, 'script')

      const frontendDev = byName.get('Frontend Dev')
      assert.ok(frontendDev)
      assert.equal(frontendDev.kind, 'service')
      assert.equal(frontendDev.command, 'pnpm run dev --host 127.0.0.1')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects package.json scripts with pnpm/yarn/npm and skips malformed files gracefully', () => {
    const dir = makeTempDir()
    try {
      writeFile(dir, '.owlery/run-configs.json', '{not valid json')
      writeFile(dir, '.idea/workspace.xml', '<broken xml')
      writeFile(
        dir,
        'package.json',
        JSON.stringify({
          scripts: {
            dev: 'vite',
            'start:api': 'node api.js',
            build: 'vite build',
            test: 'node --test',
            serve: 'vite preview',
          },
        }),
      )

      const npmConfigs = discoverRepoRunConfigs(dir)
      assert.equal(npmConfigs.find((c) => c.name === 'dev')?.command, 'npm run dev')
      assert.equal(npmConfigs.find((c) => c.name === 'dev')?.kind, 'service')
      assert.equal(npmConfigs.find((c) => c.name === 'start:api')?.kind, 'service')
      assert.equal(npmConfigs.find((c) => c.name === 'serve')?.kind, 'service')
      assert.equal(npmConfigs.find((c) => c.name === 'build')?.kind, 'script')
      assert.equal(npmConfigs.find((c) => c.name === 'test')?.kind, 'script')

      writeFile(dir, 'yarn.lock', '')
      const yarnConfigs = discoverRepoRunConfigs(dir)
      assert.equal(yarnConfigs.find((c) => c.name === 'dev')?.command, 'yarn dev')

      writeFile(dir, 'pnpm-lock.yaml', '')
      const pnpmConfigs = discoverRepoRunConfigs(dir)
      assert.equal(pnpmConfigs.find((c) => c.name === 'dev')?.command, 'pnpm run dev')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces precedence SQLite > .owlery/run-configs.json > PyCharm > package.json (case-insensitive) while keeping all discovered items', () => {
    const dir = makeTempDir()
    const db = createDb(':memory:')
    try {
      const project = db.createProject({ name: 'Demo', path: dir })

      writeFile(
        dir,
        '.owlery/run-configs.json',
        JSON.stringify({
          configs: [
            { name: 'dev', command: 'echo from-owlery-json', kind: 'service' },
            { name: 'api', command: 'echo api-from-json', kind: 'service' },
          ],
        }),
      )
      writeFile(
        dir,
        '.run/shared.run.xml',
        `<component name="ProjectRunConfigurationManager">
          <configuration default="false" name="DEV" type="ShConfigurationType">
            <option name="SCRIPT_TEXT" value="echo from-pycharm" />
          </configuration>
          <configuration default="false" name="API" type="ShConfigurationType">
            <option name="SCRIPT_TEXT" value="echo api-from-pycharm" />
          </configuration>
          <configuration default="false" name="test" type="ShConfigurationType">
            <option name="SCRIPT_TEXT" value="echo test-from-pycharm" />
          </configuration>
        </component>`,
      )
      writeFile(
        dir,
        'package.json',
        JSON.stringify({
          scripts: {
            dev: 'vite',
            test: 'vitest',
            lint: 'eslint .',
          },
        }),
      )

      const savedDev = db.createProjectRunConfig({
        project_id: project.id,
        name: 'Dev',
        kind: 'service',
        command: 'echo from-sqlite',
      })

      const resp = resolveProjectRunConfigs(db, project, dir)
      assert.equal(resp.saved.length, 1)
      assert.equal(resp.saved[0].id, savedDev.id)

      // Discovered retains all non-SQLite configs so Project Settings can display them.
      assert.ok(resp.discovered.some((c) => c.source === 'owlery_json' && c.name === 'dev'))
      assert.ok(resp.discovered.some((c) => c.source === 'pycharm' && c.name === 'DEV'))
      assert.ok(resp.discovered.some((c) => c.source === 'package_json' && c.name === 'dev'))

      // Resolved deduplicates case-insensitively keeping highest precedence source.
      const resolvedByKey = new Map(resp.resolved.map((c) => [c.name.toLowerCase(), c]))
      assert.equal(resolvedByKey.size, 4)
      assert.equal(resolvedByKey.get('dev')?.source, 'project')
      assert.equal(resolvedByKey.get('dev')?.editable, true)
      assert.equal(resolvedByKey.get('dev')?.command, 'echo from-sqlite')
      assert.equal(resolvedByKey.get('api')?.source, 'owlery_json')
      assert.equal(resolvedByKey.get('api')?.command, 'echo api-from-json')
      assert.equal(resolvedByKey.get('test')?.source, 'pycharm')
      assert.equal(resolvedByKey.get('test')?.command, 'echo test-from-pycharm')
      assert.equal(resolvedByKey.get('lint')?.source, 'package_json')
      assert.equal(resolvedByKey.get('lint')?.command, 'npm run lint')
    } finally {
      db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns empty array gracefully for non-existent workspace path', () => {
    assert.deepEqual(discoverRepoRunConfigs('/path/that/does/not/exist-owlery-xyz'), [])
  })

  it('falls back to python3 when no virtualenv python exists', () => {
    const dir = makeTempDir()
    try {
      writeFile(
        dir,
        '.run/App.run.xml',
        `<component name="ProjectRunConfigurationManager">
          <configuration default="false" name="Run App" type="PythonConfigurationType" factoryName="Python">
            <option name="SCRIPT_NAME" value="$PROJECT_DIR$/app.py" />
          </configuration>
        </component>`,
      )
      const [cfg] = discoverRepoRunConfigs(dir)
      assert.equal(cfg.command, 'python3 app.py')
      assert.equal(cfg.kind, 'script')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('createPortAllocator', () => {
  it('allocates unique ports concurrently without collision and releases them cleanly', async () => {
    const allocator = createPortAllocator()
    const batches = await Promise.all(
      Array.from({ length: 6 }, () => allocator.allocate(['PORT', 'API_PORT', 'METRICS_PORT'])),
    )

    const allPorts = new Set()
    for (const batch of batches) {
      for (const port of Object.values(batch)) {
        assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
        assert.equal(allPorts.has(port), false, `duplicate port allocated: ${port}`)
        allPorts.add(port)
      }
    }
    assert.equal(allPorts.size, 18)

    for (const batch of batches) {
      allocator.release(batch)
    }
  })

  it('respects configured port range and skips already-bound ports', async () => {
    const probe = net.createServer()
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const basePort = probe.address().port
    try {
      const rangeEnd = Math.min(65535, basePort + 20)
      const allocator = createPortAllocator({ range: `${basePort}-${rangeEnd}` })
      const allocated = await allocator.allocate(['A', 'B'])
      assert.notEqual(allocated.A, basePort)
      assert.notEqual(allocated.B, basePort)
      assert.notEqual(allocated.A, allocated.B)
      assert.ok(allocated.A >= basePort && allocated.A <= rangeEnd)
      assert.ok(allocated.B >= basePort && allocated.B <= rangeEnd)
      allocator.release(allocated)
    } finally {
      await new Promise((resolve) => probe.close(resolve))
    }
  })

  it('expands {{PORT}}, {{PORT:NAME}} case-insensitively, {{WORKTREE}}, and {{PROJECT}}', () => {
    const allocator = createPortAllocator()
    const expanded = allocator.expandTemplate(
      'run --port {{PORT}} --api {{PORT:api_port}} --metrics {{PORT:METRICS_PORT}} --missing {{PORT:NOPE}} --wt {{WORKTREE}} --proj {{PROJECT}}',
      {
        ports: { PORT: 4100, API_PORT: 4200, METRICS_PORT: 4300 },
        worktreePath: '/tmp/wt-1',
        projectPath: '/tmp/proj-1',
      },
    )
    assert.equal(
      expanded,
      'run --port 4100 --api 4200 --metrics 4300 --missing {{PORT:NOPE}} --wt /tmp/wt-1 --proj /tmp/proj-1',
    )

    // Falls back to first allocated port when PORT is absent.
    const fallback = allocator.expandTemplate('http://127.0.0.1:{{PORT}}', {
      ports: { WEB_PORT: 5173 },
      worktreePath: '/wt',
      projectPath: '/proj',
    })
    assert.equal(fallback, 'http://127.0.0.1:5173')
  })
})
