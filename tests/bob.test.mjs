import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import {
  DEFAULT_EPHEMERAL_STEP_ROLE_PROMPT,
  buildContinuationPrompt,
  buildEphemeralStepPrompt,
  buildPrompt,
  createBobRunner,
  formatToolActivity,
  parseBobResult,
  shouldSkipResumeFreshFallback,
} from '../server/bob.ts'

function createFakeChild() {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.signals = []
  child.kill = (signal = 'SIGTERM') => {
    child.signals.push(signal)
    return true
  }
  return child
}

describe('server/bob.ts', () => {
  it('parseBobResult scans bottom-to-top and ignores non-result or malformed lines', () => {
    const stdout = [
      'starting bob...',
      JSON.stringify({ type: 'result', status: 'completed', last_message: 'old', stats: { session_costs: 0.01 } }),
      '{not valid json',
      JSON.stringify({ type: 'progress', text: 'working' }),
      JSON.stringify({
        type: 'result',
        status: 'completed',
        last_message: 'final answer',
        stats: { session_costs: 0.0375, task_id: 'bob-task-42' },
      }),
      'trailing non-json log line',
      '{"type":"log","msg":"still not a result"}',
    ].join('\n')

    const parsed = parseBobResult(stdout)
    assert.ok(parsed)
    assert.equal(parsed.status, 'completed')
    assert.equal(parsed.lastMessage, 'final answer')
    assert.equal(parsed.costUsd, 0.0375)
    assert.equal(parsed.taskId, 'bob-task-42')
  })

  it('parseBobResult handles missing stats, output fallback, and no result line', () => {
    const fallback = parseBobResult(
      JSON.stringify({ type: 'result', status: 'ok', output: 'from output field' }),
    )
    assert.ok(fallback)
    assert.equal(fallback.lastMessage, 'from output field')
    assert.equal(fallback.costUsd, 0)
    assert.equal(fallback.taskId, null)

    const topLevelTaskId = parseBobResult(
      JSON.stringify({ type: 'result', status: 'ok', last_message: 'hi', task_id: 'top-task-1' }),
    )
    assert.equal(topLevelTaskId.taskId, 'top-task-1')

    assert.equal(parseBobResult('plain text only\n{"type":"info"}'), null)
  })

  it('buildPrompt includes identity, role, shared & agent memories, recent messages, trigger, and CLI hint', () => {
    const recentMessages = Array.from({ length: 18 }, (_, i) => ({
      id: `m-${i}`,
      project_id: 'p1',
      thread_id: null,
      author_type: 'user',
      author_name: 'user',
      body: `msg-${i}`,
      event_type: i === 17 ? 'review-requested' : null,
      mentions: [],
      hop_count: i === 17 ? 1 : 0,
      created_at: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
    }))

    const prompt = buildPrompt({
      project: {
        id: 'p1',
        name: 'Owlery',
        path: '/tmp/owlery',
        description: 'Agent board',
        created_at: '2026-01-01T00:00:00Z',
      },
      agent: {
        id: 'a1',
        project_id: 'p1',
        name: 'builder',
        role_prompt: 'Implement requested endpoints carefully.',
        subscriptions: ['build'],
        status: 'idle',
        max_turns: null,
        max_cost_usd: null,
        created_at: '2026-01-01T00:00:00Z',
      },
      projectMemories: [
        {
          id: 'pm1',
          project_id: 'p1',
          agent_id: null,
          key: 'conventions',
          content: 'Use node:http',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
      agentMemories: [
        {
          id: 'am1',
          project_id: 'p1',
          agent_id: 'a1',
          key: 'prefs',
          content: 'Write small functions',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
      recentMessages,
      triggerMessage: recentMessages[17],
    })

    assert.match(prompt, /Name: builder/)
    assert.match(prompt, /Owlery \(\/tmp\/owlery\)/)
    assert.match(prompt, /Implement requested endpoints carefully\./)
    assert.match(prompt, /conventions: Use node:http/)
    assert.match(prompt, /prefs: Write small functions/)
    assert.doesNotMatch(prompt, /msg-0/)
    assert.doesNotMatch(prompt, /msg-8/)
    assert.match(prompt, /msg-9/)
    assert.match(prompt, /msg-16/)
    assert.equal(prompt.match(/msg-17/g)?.length, 1, 'trigger message should not be duplicated')
    assert.match(prompt, /owlery post/)
    assert.match(prompt, /owlery remember/)
    assert.doesNotMatch(prompt, /--task-memory/)
    assert.doesNotMatch(prompt, /Task Orchestrator/i)
    assert.doesNotMatch(prompt, /## Report/)
  })

  it('createBobRunner invokes bob with exact flags, OWLERY_* env, PATH shim, and extracts cost', async () => {
    let capturedCommand = null
    let capturedArgs = null
    let capturedOptions = null

    const spawnFn = (command, args, options) => {
      capturedCommand = command
      capturedArgs = args
      capturedOptions = options
      const child = createFakeChild()
      setImmediate(() => {
        child.stdout.write('debug log\n')
        child.stdout.write(
          JSON.stringify({
            type: 'result',
            status: 'completed',
            last_message: '@reviewer Done!',
            stats: { session_costs: 0.025 },
          }) + '\n',
        )
        child.stdout.end()
        child.emit('close', 0, null)
      })
      return child
    }

    const runner = createBobRunner({ spawnFn, bobBin: 'bob-custom' })
    const result = await runner.run({
      runId: 'run-1',
      project: {
        id: 'proj-1',
        name: 'Demo',
        path: '/tmp/demo-project',
        description: '',
        created_at: '2026-01-01T00:00:00Z',
      },
      agent: {
        id: 'agent-1',
        project_id: 'proj-1',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: 6,
        max_cost_usd: 0.5,
        created_at: '2026-01-01T00:00:00Z',
      },
      prompt: 'Do the thing',
      hopCount: 2,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.equal(capturedCommand, 'bob-custom')
    assert.deepEqual(capturedArgs, [
      'run',
      '--format',
      'stream-json',
      '--trust',
      '--disable-tool-groups',
      'mcp',
      '--disable-mcp',
      '--log-level',
      'error',
      '--workspace',
      '/tmp/demo-project',
      '--max-turns',
      '6',
      '--max-cost',
      '0.5',
      '--',
      'Do the thing',
    ])

    assert.equal(capturedOptions.cwd, '/tmp/demo-project')
    assert.equal(capturedOptions.env.OWLERY_API_URL, 'http://127.0.0.1:8787')
    assert.equal(capturedOptions.env.OWLERY_PROJECT_ID, 'proj-1')
    assert.equal(capturedOptions.env.OWLERY_AGENT_ID, 'agent-1')
    assert.equal(capturedOptions.env.OWLERY_AGENT_NAME, 'builder')
    assert.equal(capturedOptions.env.OWLERY_HOP_COUNT, '2')

    const pathKey = Object.keys(capturedOptions.env).find((k) => k.toLowerCase() === 'path')
    const firstPathEntry = capturedOptions.env[pathKey].split(path.delimiter)[0]
    const shimFile = path.join(firstPathEntry, 'owlery')
    assert.ok(fs.existsSync(shimFile), 'owlery PATH shim should exist')
    assert.match(fs.readFileSync(shimFile, 'utf8'), /owlery-cli\.mjs/)

    assert.deepEqual(result, {
      status: 'completed',
      output: '@reviewer Done!',
      error: null,
      costUsd: 0.025,
      sessionCostUsd: 0.025,
      sessionId: null,
    })
  })

  it('buildContinuationPrompt tags user/agent boards and explains --board routing', () => {
    const prompt = buildContinuationPrompt({
      project: { id: 'p1', name: 'Owlery', path: '/tmp/owlery', description: '', created_at: '' },
      agent: {
        id: 'a1',
        project_id: 'p1',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'idle',
        bob_session_id: 'sess-1',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      projectMemories: [],
      agentMemories: [],
      recentMessages: [
        {
          id: 'm1',
          project_id: 'p1',
          thread_id: null,
          author_type: 'user',
          author_name: 'user',
          body: 'Ship it',
          event_type: null,
          mentions: [],
          hop_count: 0,
          created_at: '2026-01-01T00:00:00Z',
        },
        {
          id: 'm2',
          project_id: 'p1',
          thread_id: null,
          author_type: 'agent',
          author_name: 'reviewer',
          body: '@builder LGTM',
          event_type: null,
          mentions: ['builder'],
          hop_count: 1,
          created_at: '2026-01-01T00:00:01Z',
        },
      ],
      promptOverride: 'Continue',
    })

    assert.match(prompt, /Resumed Session Update/)
    assert.match(prompt, /user:user: Ship it/)
    assert.match(prompt, /agent:reviewer \(hop 1\): @builder LGTM/)
    assert.doesNotMatch(prompt, /\[user-board\]/)
    assert.doesNotMatch(prompt, /\[agent-board\]/)
    assert.match(prompt, /## Tools/)
    assert.match(prompt, /owlery post "<msg>"/)
    assert.doesNotMatch(prompt, /--board user/)
    assert.doesNotMatch(prompt, /--task-memory/)
    assert.doesNotMatch(prompt, /Task Orchestrator/i)
    assert.doesNotMatch(prompt, /## Report/)
  })

  it('disables subagents for non-builder agents and truncates oversized message history', async () => {
    let capturedArgs = null
    const runner = createBobRunner({
      spawnFn: (_cmd, args) => {
        capturedArgs = args
        const child = createFakeChild()
        setImmediate(() => {
          child.stdout.write(
            JSON.stringify({ type: 'result', status: 'success', last_message: 'ok' }) + '\n',
          )
          child.stdout.end()
          child.emit('close', 0, null)
        })
        return child
      },
    })

    await runner.run({
      runId: 'run-researcher',
      project: { id: 'p1', name: 'P', path: '/tmp/p', description: '', created_at: '' },
      agent: {
        id: 'a2',
        project_id: 'p1',
        name: 'researcher',
        role_prompt: 'Research',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'research it',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.ok(capturedArgs.includes('--disable-subagents'))
    assert.equal(capturedArgs[capturedArgs.indexOf('--disable-tool-groups') + 1], 'subagent,mcp')

    const longBody = 'x'.repeat(700)
    const truncated = buildContinuationPrompt({
      project: { id: 'p1', name: 'P', path: '/tmp/p', description: '', created_at: '' },
      agent: {
        id: 'a2',
        project_id: 'p1',
        name: 'researcher',
        role_prompt: 'Research',
        subscriptions: [],
        status: 'idle',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      projectMemories: [],
      agentMemories: [],
      recentMessages: Array.from({ length: 5 }, (_, i) => ({
        id: `rm-${i}`,
        project_id: 'p1',
        thread_id: null,
        author_type: 'user',
        author_name: 'user',
        body: i === 4 ? `latest-${longBody}` : `old-${i}`,
        event_type: null,
        mentions: [],
        hop_count: 0,
        created_at: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
      })),
      promptOverride: 'delta check',
    })
    assert.doesNotMatch(truncated, /old-0/)
    assert.doesNotMatch(truncated, /old-1/)
    assert.match(truncated, /\[truncated\]/)
  })

  it('createBobRunner passes --resume and returns sessionId, retrying with fallbackPrompt if resume fails', async () => {
    const calls = []
    const runner = createBobRunner({
      spawnFn: (_cmd, args) => {
        calls.push(args)
        const child = createFakeChild()
        setImmediate(() => {
          if (calls.length === 1) {
            child.stderr.write('session expired')
            child.stdout.write(
              JSON.stringify({
                type: 'result',
                status: 'failed',
                last_message: '',
                stats: { session_costs: 0 },
              }) + '\n',
            )
            child.stdout.end()
            child.emit('close', 1, null)
          } else {
            child.stdout.write(
              JSON.stringify({
                type: 'result',
                status: 'completed',
                last_message: 'Fresh success',
                stats: { session_costs: 0.03, task_id: 'task-new-99' },
              }) + '\n',
            )
            child.stdout.end()
            child.emit('close', 0, null)
          }
        })
        return child
      },
    })

    const result = await runner.run({
      runId: 'run-resume-fallback',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        bob_session_id: 'task-stale-1',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'continuation prompt',
      fallbackPrompt: 'full bootstrap prompt',
      resumeSessionId: 'task-stale-1',
      hopCount: 1,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.equal(calls.length, 2)
    assert.ok(calls[0].includes('--resume'))
    assert.equal(calls[0][calls[0].indexOf('--resume') + 1], 'task-stale-1')
    assert.equal(calls[0][calls[0].length - 1], 'continuation prompt')

    assert.ok(!calls[1].includes('--resume'))
    assert.equal(calls[1][calls[1].length - 1], 'full bootstrap prompt')

    assert.deepEqual(result, {
      status: 'completed',
      output: 'Fresh success',
      error: null,
      costUsd: 0.03,
      sessionCostUsd: 0.03,
      sessionId: 'task-new-99',
      usedFreshFallback: true,
    })
  })

  it('createBobRunner reports failure on failed result status or non-zero exit', async () => {
    const runner = createBobRunner({
      spawnFn: () => {
        const child = createFakeChild()
        setImmediate(() => {
          child.stderr.write('boom stderr')
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              status: 'failed',
              last_message: 'partial',
              stats: { session_costs: 0.01 },
            }) + '\n',
          )
          child.emit('close', 1, null)
        })
        return child
      },
    })

    const result = await runner.run({
      runId: 'run-fail',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'fail',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.equal(result.status, 'failed')
    assert.equal(result.output, '')
    assert.equal(result.error, 'Bob run did not complete (status: failed)')
    assert.equal(result.costUsd, 0.01)
  })

  it('createBobRunner fails on non-success status (e.g. max_cost_exceeded) and recovers from echoed resumed prompt', async () => {
    // 1. max_cost_exceeded with exit code 0 must be marked failed with empty output
    const strictRunner = createBobRunner({
      spawnFn: () => {
        const child = createFakeChild()
        setImmediate(() => {
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              status: 'max_cost_exceeded',
              last_message: 'Found 46 matches...',
              stats: { session_costs: 1.01 },
            }) + '\n',
          )
          child.stdout.end()
          child.emit('close', 0, null)
        })
        return child
      },
    })

    const strictRes = await strictRunner.run({
      runId: 'run-cost',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: 1,
        created_at: '',
      },
      prompt: 'go',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })
    assert.equal(strictRes.status, 'failed')
    assert.equal(strictRes.output, '')
    assert.match(strictRes.error, /max_cost_exceeded/)

    // 2. Echoed prompt on resumed run retries without --resume using fallbackPrompt
    const calls = []
    const echoRunner = createBobRunner({
      spawnFn: (_cmd, args) => {
        calls.push(args)
        const child = createFakeChild()
        setImmediate(() => {
          if (calls.length === 1) {
            child.stdout.write(
              JSON.stringify({
                type: 'result',
                status: 'success',
                last_message: '# Resumed Session Update\nAgent: builder',
                stats: { session_costs: 0, task_id: 'stale-sess' },
              }) + '\n',
            )
          } else {
            child.stdout.write(
              JSON.stringify({
                type: 'result',
                status: 'success',
                last_message: 'Real recovered reply',
                stats: { session_costs: 0.02, task_id: 'fresh-sess' },
              }) + '\n',
            )
          }
          child.stdout.end()
          child.emit('close', 0, null)
        })
        return child
      },
    })

    const recovered = await echoRunner.run({
      runId: 'run-echo',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        bob_session_id: 'stale-sess',
        max_turns: null,
        max_cost_usd: 5,
        created_at: '',
      },
      prompt: '# Resumed Session Update\nAgent: builder',
      fallbackPrompt: 'full fresh bootstrap',
      resumeSessionId: 'stale-sess',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })
    assert.equal(calls.length, 2)
    assert.ok(calls[0].includes('--resume'))
    assert.ok(!calls[1].includes('--resume'))
    assert.equal(recovered.status, 'completed')
    assert.equal(recovered.output, 'Real recovered reply')
    assert.equal(recovered.sessionId, 'fresh-sess')
  })

  it('createBobRunner rejects max_cost-hit runs and raw tool-output leaks while allowing Markdown tables', async () => {
    const runWithPayload = (resultJson) =>
      createBobRunner({
        spawnFn: () => {
          const child = createFakeChild()
          setImmediate(() => {
            child.stdout.write(`${JSON.stringify(resultJson)}\n`)
            child.stdout.end()
            child.emit('close', 0, null)
          })
          return child
        },
      }).run({
        runId: 'run-guard',
        project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
        agent: {
          id: 'a',
          project_id: 'p',
          name: 'builder',
          role_prompt: 'Build',
          subscriptions: [],
          status: 'running',
          max_turns: null,
          max_cost_usd: null,
          created_at: '',
        },
        prompt: 'go',
        hopCount: 0,
        apiUrl: 'http://127.0.0.1:8787',
      })

    // 1. status: 'success' with session_costs >= max_cost must fail while preserving partial output & sessionId when cost > 0
    const maxCostRes = await runWithPayload({
      type: 'result',
      status: 'success',
      last_message: 'Looks done but hit cost cap',
      stats: { session_costs: 2.0, max_cost: 2.0, task_id: 'cost-sess-1' },
    })
    assert.equal(maxCostRes.status, 'failed')
    assert.equal(maxCostRes.output, 'Looks done but hit cost cap')
    assert.equal(maxCostRes.sessionId, 'cost-sess-1')
    assert.match(maxCostRes.error, /max cost limit/i)

    // 2. Raw tool-output leaks must fail with empty output
    for (const leak of [
      'Successfully replaced 1 occurrence(s) in server/index.ts',
      'Found 46 matches in 12 files',
      ' server/index.ts | 12 +++---\n 1 file changed, 6 insertions(+), 6 deletions(-)',
    ]) {
      const leakRes = await runWithPayload({
        type: 'result',
        status: 'success',
        last_message: leak,
        stats: { session_costs: 0.1 },
      })
      assert.equal(leakRes.status, 'failed', `expected leak to fail: ${leak}`)
      assert.equal(leakRes.output, '')
      assert.match(leakRes.error, /mid-tool execution/i)
    }

    // 3. Normal Markdown table response must still pass cleanly
    const mdTable = [
      'Summary of changes:',
      '| File | Change |',
      '| --- | --- |',
      '| `server/bob.ts` | Added cost guard |',
    ].join('\n')
    const okRes = await runWithPayload({
      type: 'result',
      status: 'success',
      last_message: mdTable,
      stats: { session_costs: 0.25, max_cost: 5.0 },
    })
    assert.equal(okRes.status, 'completed')
    assert.equal(okRes.output, mdTable)
  })

  it('formatToolActivity formats common tools and falls back cleanly', () => {
    assert.equal(
      formatToolActivity('execute_command', { command: 'ls -la /tmp\necho ignored' }),
      'Running: ls -la /tmp',
    )
    assert.equal(formatToolActivity('read_file', { path: '/repo/src/index.ts' }), 'Reading index.ts')
    assert.equal(formatToolActivity('edit_file', { path: '/repo/server/bob.ts' }), 'Editing bob.ts')
    assert.equal(
      formatToolActivity('search_files', { pattern: 'parseMentions' }),
      'Searching parseMentions',
    )
    assert.equal(formatToolActivity('custom_tool', {}), 'Using custom_tool')
  })

  it('parseBobResult handles stream-json output without last_message and keeps only final assistant turn', () => {
    const stdout = [
      JSON.stringify({ type: 'message', role: 'user', content: 'check /tmp' }),
      JSON.stringify({ type: 'message', role: 'assistant', content: 'Running ls...' }),
      JSON.stringify({
        type: 'tool_use',
        tool_name: 'execute_command',
        parameters: { command: 'ls -la /tmp' },
      }),
      JSON.stringify({ type: 'tool_result', status: 'success', output: 'lrwxr-xr-x /tmp' }),
      JSON.stringify({ type: 'message', role: 'assistant', content: 'OK\n\n' }),
      JSON.stringify({ type: 'message', role: 'assistant', content: '/tmp is a symlink.' }),
      JSON.stringify({
        type: 'result',
        status: 'success',
        stats: { task_id: 'stream-task-1', session_costs: 0.09, max_cost: 0, tool_calls: 1 },
      }),
    ].join('\n')

    const parsed = parseBobResult(stdout)
    assert.ok(parsed)
    assert.equal(parsed.status, 'success')
    assert.equal(parsed.lastMessage, 'OK\n\n/tmp is a symlink.')
    assert.equal(parsed.taskId, 'stream-task-1')
    assert.equal(parsed.costUsd, 0.09)
  })

  it('createBobRunner emits deduped live onActivity updates across chunk-split stream-json frames', async () => {
    const activities = []
    const stream = [
      JSON.stringify({ type: 'message', role: 'assistant', content: 'Checking...' }),
      JSON.stringify({ type: 'message', role: 'assistant', content: ' still checking' }),
      JSON.stringify({
        type: 'tool_use',
        tool_name: 'execute_command',
        parameters: { command: 'ls -la /tmp' },
      }),
      JSON.stringify({ type: 'tool_result', status: 'success', output: 'done' }),
      JSON.stringify({ type: 'message', role: 'assistant', content: 'All good.' }),
      JSON.stringify({
        type: 'result',
        status: 'success',
        stats: { task_id: 'stream-task-2', session_costs: 0.02, max_cost: 0 },
      }),
    ].join('\n') + '\n'

    const runner = createBobRunner({
      spawnFn: () => {
        const child = createFakeChild()
        setImmediate(() => {
          // Split arbitrarily across chunk boundaries
          const mid = Math.floor(stream.length / 2)
          child.stdout.write(stream.slice(0, mid))
          setTimeout(() => {
            child.stdout.write(stream.slice(mid))
            child.stdout.end()
            child.emit('close', 0, null)
          }, 5)
        })
        return child
      },
    })

    const res = await runner.run({
      runId: 'run-stream-act',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'researcher',
        role_prompt: 'Research',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'check',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
      onActivity: (label) => activities.push(label),
    })

    assert.equal(res.status, 'completed')
    assert.equal(res.output, 'All good.')
    assert.equal(res.sessionId, 'stream-task-2')
    assert.deepEqual(activities, [
      'Writing response…',
      'Running: ls -la /tmp',
      'Writing response…',
    ])
  })

  it('cancelRun sends SIGTERM and marks run cancelled', async () => {
    let spawnedChild = null
    const runner = createBobRunner({
      spawnFn: () => {
        spawnedChild = createFakeChild()
        return spawnedChild
      },
    })

    assert.equal(runner.cancelRun('unknown'), false)

    const runPromise = runner.run({
      runId: 'run-cancel',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'wait forever',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.deepEqual(runner.getActiveRunIds(), ['run-cancel'])
    assert.equal(runner.cancelRun('run-cancel'), true)
    assert.deepEqual(spawnedChild.signals, ['SIGTERM'])

    spawnedChild.emit('close', null, 'SIGTERM')
    const result = await runPromise
    assert.equal(result.status, 'cancelled')
    assert.deepEqual(runner.getActiveRunIds(), [])
  })

  it('createBobRunner batches onDelta with 50ms throttle, passes incremental delta, and flushes on tool_use/tool_result/finalize', async () => {
    const deltas = []
    const stream = [
      JSON.stringify({ type: 'message', role: 'assistant', content: 'Let me ' }),
      JSON.stringify({ type: 'message', role: 'assistant', content: 'check.' }),
      JSON.stringify({
        type: 'tool_use',
        tool_name: 'read_file',
        parameters: { path: '/repo/a.ts' },
      }),
      JSON.stringify({ type: 'message', role: 'assistant', content: 'Between tools' }),
      JSON.stringify({ type: 'tool_result', status: 'success', output: 'ok' }),
      JSON.stringify({ type: 'message', role: 'assistant', content: 'Final ' }),
      JSON.stringify({ type: 'message', role: 'assistant', content: 'answer!' }),
      JSON.stringify({
        type: 'result',
        status: 'success',
        stats: { task_id: 'delta-task-1', session_costs: 0.01 },
      }),
    ].join('\n') + '\n'

    const runner = createBobRunner({
      spawnFn: () => {
        const child = createFakeChild()
        setImmediate(() => {
          const mid = Math.floor(stream.length / 2)
          child.stdout.write(stream.slice(0, mid))
          setTimeout(() => {
            child.stdout.write(stream.slice(mid))
            child.stdout.end()
            child.emit('close', 0, null)
          }, 5)
        })
        return child
      },
    })

    const res = await runner.run({
      runId: 'run-delta-only',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'go',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
      onDelta: (text, delta, reset) => deltas.push({ text, delta, reset: Boolean(reset) }),
    })

    assert.equal(res.status, 'completed')
    assert.deepEqual(deltas, [
      { text: 'Let me check.', delta: 'Let me check.', reset: false },
      { text: 'Between tools', delta: 'Between tools', reset: true },
      { text: 'Final answer!', delta: 'Final answer!', reset: true },
    ])
  })

  it('createBobRunner decodes multi-byte UTF-8 safely across split pipe chunks and sets OWLERY_RUN_ID in a private 0o700 shim dir', async () => {
    const fsMod = await import('node:fs')
    const pathMod = await import('node:path')
    const payload =
      JSON.stringify({ type: 'message', role: 'assistant', content: 'Hello 🌍 — café 日本語' }) +
      '\n' +
      JSON.stringify({
        type: 'result',
        status: 'success',
        last_message: 'Hello 🌍 — café 日本語',
        stats: { task_id: 'utf8-task', session_costs: 0.02 },
      }) +
      '\n'
    const buf = Buffer.from(payload, 'utf8')
    const emojiIdx = buf.indexOf(Buffer.from('🌍', 'utf8'))
    assert.ok(emojiIdx > 0)

    let seenEnv = null
    const runner = createBobRunner({
      deltaThrottleMs: 0,
      spawnFn: (_cmd, _args, opts) => {
        seenEnv = opts.env
        const child = createFakeChild()
        setImmediate(() => {
          // Split directly inside the 4-byte emoji UTF-8 sequence
          child.stdout.write(buf.subarray(0, emojiIdx + 2))
          setImmediate(() => {
            child.stdout.write(buf.subarray(emojiIdx + 2))
            child.stdout.end()
            child.emit('close', 0, null)
          })
        })
        return child
      },
    })

    const deltas = []
    const res = await runner.run({
      runId: 'run-utf8-123',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'go',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
      onDelta: (text, delta) => deltas.push({ text, delta }),
    })

    assert.equal(res.status, 'completed')
    assert.equal(res.output, 'Hello 🌍 — café 日本語')
    assert.deepEqual(deltas, [{ text: 'Hello 🌍 — café 日本語', delta: 'Hello 🌍 — café 日本語' }])
    assert.equal(seenEnv.OWLERY_RUN_ID, 'run-utf8-123')
    const firstPath = String(seenEnv.PATH || '').split(pathMod.delimiter)[0]
    assert.ok(!firstPath.endsWith('/owlery-shim'), `shim dir must not be shared /tmp/owlery-shim (got ${firstPath})`)
    const stat = fsMod.statSync(firstPath)
    assert.equal(stat.mode & 0o777, 0o700)
  })

  it('enables native Bob subagents for engineer and builder and disables them for reviewer', async () => {
    const calls = []
    const runner = createBobRunner({
      spawnFn: (_cmd, args) => {
        calls.push([...args])
        const child = createFakeChild()
        setImmediate(() => {
          child.stdout.write(
            JSON.stringify({ type: 'result', status: 'success', last_message: 'ok' }) + '\n',
          )
          child.stdout.end()
          child.emit('close', 0, null)
        })
        return child
      },
    })
    const project = { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' }
    for (const [name, allowMcp] of [
      ['engineer', true],
      ['builder', false],
      ['reviewer', false],
    ]) {
      await runner.run({
        runId: `run-subagent-${name}`,
        project,
        agent: {
          id: `a-${name}`,
          project_id: 'p',
          name,
          role_prompt: `${name} role`,
          subscriptions: [],
          status: 'running',
          max_turns: null,
          max_cost_usd: null,
          allow_mcp: allowMcp,
          created_at: '',
        },
        prompt: 'go',
        hopCount: 0,
        apiUrl: 'http://127.0.0.1:8787',
      })
    }

    const [engArgs, bldArgs, revArgs] = calls
    assert.equal(engArgs.includes('--disable-subagents'), false)
    assert.equal(engArgs.includes('--disable-tool-groups'), false)
    assert.equal(engArgs.includes('--disable-mcp'), false)

    assert.equal(bldArgs.includes('--disable-subagents'), false)
    assert.equal(bldArgs[bldArgs.indexOf('--disable-tool-groups') + 1], 'mcp')

    assert.equal(revArgs.includes('--disable-subagents'), true)
    assert.equal(revArgs[revArgs.indexOf('--disable-tool-groups') + 1], 'subagent,mcp')
  })

  it('createBobRunner emits fallback activity message before retrying a failed resumed session', async () => {
    const activities = []
    let attempt = 0
    const runner = createBobRunner({
      spawnFn: () => {
        attempt += 1
        const child = createFakeChild()
        setImmediate(() => {
          if (attempt === 1) {
            child.stderr.write('resume failed')
            child.emit('close', 1, null)
          } else {
            child.stdout.write(
              JSON.stringify({
                type: 'result',
                status: 'completed',
                last_message: 'Fresh retry ok',
                stats: { session_costs: 0.02, task_id: 'fresh-session-1' },
              }) + '\n',
            )
            child.stdout.end()
            child.emit('close', 0, null)
          }
        })
        return child
      },
    })

    const res = await runner.run({
      runId: 'run-resume-act',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        bob_session_id: 'stale-sess',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'resume prompt',
      fallbackPrompt: 'fresh prompt',
      resumeSessionId: 'stale-sess',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
      onActivity: (label) => activities.push(label),
    })

    assert.equal(res.status, 'completed')
    assert.equal(attempt, 2)
    assert.ok(activities.includes('Resumed session failed — retrying fresh…'))
  })

  it('omits --disable-mcp and removes mcp from --disable-tool-groups when allow_mcp is true', async () => {
    let researcherArgs = []
    let builderArgs = []
    let call = 0
    const runner = createBobRunner({
      spawnFn: (_cmd, args) => {
        call += 1
        if (call === 1) researcherArgs = args
        else builderArgs = args
        const child = createFakeChild()
        setImmediate(() => {
          child.stdout.emit(
            'data',
            JSON.stringify({
              type: 'result',
              status: 'success',
              last_message: 'ok',
              stats: { session_costs: 0.01, task_id: `mcp-sess-${call}` },
            }) + '\n',
          )
          child.stdout.end()
          child.emit('close', 0, null)
        })
        return child
      },
    })

    await runner.run({
      runId: 'run-mcp-researcher',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a1',
        project_id: 'p',
        name: 'researcher',
        role_prompt: 'Research',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        allow_mcp: true,
        bob_session_id: null,
        created_at: '',
      },
      prompt: 'check docs',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.equal(researcherArgs.includes('--disable-mcp'), false)
    assert.ok(researcherArgs.includes('--disable-subagents'))
    assert.equal(researcherArgs[researcherArgs.indexOf('--disable-tool-groups') + 1], 'subagent')

    await runner.run({
      runId: 'run-mcp-builder',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a2',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        allow_mcp: true,
        bob_session_id: null,
        created_at: '',
      },
      prompt: 'build with mcp',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.equal(builderArgs.includes('--disable-mcp'), false)
    assert.equal(builderArgs.includes('--disable-subagents'), false)
    assert.equal(builderArgs.includes('--disable-tool-groups'), false)
  })

  it('applies cost-offset --max-cost only on resume and returns incremental costUsd vs raw sessionCostUsd', async () => {
    const calls = []
    let callIdx = 0
    const runner = createBobRunner({
      spawnFn: (_cmd, args) => {
        callIdx += 1
        calls.push(args)
        const child = createFakeChild()
        setImmediate(() => {
          if (callIdx === 1) {
            // Resumed run returns cumulative session_costs 1.85 (prior was 1.25 -> incremental 0.60)
            child.stdout.write(
              JSON.stringify({
                type: 'result',
                status: 'success',
                last_message: 'Resumed ok',
                stats: { session_costs: 1.85, max_cost: 3.25, task_id: 'sess-1' },
              }) + '\n',
            )
            child.stdout.end()
            child.emit('close', 0, null)
          } else if (callIdx === 2) {
            // Resumed run fails to trigger fresh fallback
            child.stderr.write('stale session')
            child.stdout.write(
              JSON.stringify({
                type: 'result',
                status: 'failed',
                last_message: '',
                stats: { session_costs: 1.85, task_id: 'sess-1' },
              }) + '\n',
            )
            child.stdout.end()
            child.emit('close', 1, null)
          } else {
            // Fresh fallback returns new session_costs 0.45 with no offset
            child.stdout.write(
              JSON.stringify({
                type: 'result',
                status: 'success',
                last_message: 'Fresh ok',
                stats: { session_costs: 0.45, max_cost: 2.0, task_id: 'sess-2' },
              }) + '\n',
            )
            child.stdout.end()
            child.emit('close', 0, null)
          }
        })
        return child
      },
    })

    const resumed = await runner.run({
      runId: 'run-offset-1',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: 5,
        max_cost_usd: 1.0,
        created_at: '',
      },
      prompt: 'continue',
      resumeSessionId: 'sess-1',
      resumeCumulativeCostUsd: 1.25,
      effectiveRunCapUsd: 2.0,
      maxTurnsOverride: 12,
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.equal(calls[0][calls[0].indexOf('--max-cost') + 1], '3.25')
    assert.equal(calls[0][calls[0].indexOf('--max-turns') + 1], '12')
    assert.equal(resumed.status, 'completed')
    assert.ok(Math.abs(resumed.costUsd - 0.6) < 1e-9)
    assert.equal(resumed.sessionCostUsd, 1.85)
    assert.equal(resumed.sessionId, 'sess-1')

    // Now test resumed failure -> fresh fallback drops offset from --max-cost
    const fallback = await runner.run({
      runId: 'run-offset-2',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: 5,
        max_cost_usd: 1.0,
        created_at: '',
      },
      prompt: 'continue 2',
      fallbackPrompt: 'fresh bootstrap',
      resumeSessionId: 'sess-1',
      resumeCumulativeCostUsd: 1.85,
      effectiveRunCapUsd: 2.0,
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.equal(calls[1][calls[1].indexOf('--max-cost') + 1], '3.85')
    assert.ok(!calls[2].includes('--resume'))
    assert.equal(calls[2][calls[2].indexOf('--max-cost') + 1], '2')
    assert.equal(fallback.status, 'completed')
    assert.ok(Math.abs(fallback.costUsd - 0.45) < 1e-9)
    assert.equal(fallback.sessionCostUsd, 0.45)
    assert.equal(fallback.sessionId, 'sess-2')
    assert.equal(fallback.usedFreshFallback, true)
  })

  it('cancelRunAndWait waits for child close event before resolving', async () => {
    let child = null
    let resolved = false
    const runner = createBobRunner({
      spawnFn: () => {
        child = createFakeChild()
        return child
      },
    })
    const runPromise = runner.run({
      runId: 'run-wait-cancel',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'busy',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    const waitPromise = runner.cancelRunAndWait('run-wait-cancel').then((ok) => {
      resolved = true
      return ok
    })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(resolved, false)
    assert.deepEqual(child.signals, ['SIGTERM'])

    child.emit('close', null, 'SIGTERM')
    assert.equal(await waitPromise, true)
    assert.equal((await runPromise).status, 'cancelled')
  })

  it('spawns detached on non-win32 and uses process-group kill with fallback to child.kill', async () => {
    let capturedOptions = null
    let child = null
    const killCalls = []
    const origProcessKill = process.kill
    process.kill = (pid, sig) => {
      killCalls.push({ pid, sig })
      if (pid === -424242) {
        const err = new Error('ESRCH')
        err.code = 'ESRCH'
        throw err
      }
      return true
    }

    try {
      const runner = createBobRunner({
        spawnFn: (_cmd, _args, options) => {
          capturedOptions = options
          child = createFakeChild()
          child.pid = 424242
          return child
        },
      })

      const p1 = runner.run({
        runId: 'run-pg-fallback',
        project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
        agent: {
          id: 'a',
          project_id: 'p',
          name: 'builder',
          role_prompt: 'Build',
          subscriptions: [],
          status: 'running',
          max_turns: null,
          max_cost_usd: null,
          created_at: '',
        },
        prompt: 'work',
        hopCount: 0,
        apiUrl: 'http://127.0.0.1:8787',
      })

      assert.equal(capturedOptions.detached, process.platform !== 'win32')
      runner.cancelRun('run-pg-fallback')

      if (process.platform !== 'win32') {
        assert.deepEqual(killCalls, [{ pid: -424242, sig: 'SIGTERM' }])
      }
      assert.deepEqual(child.signals, ['SIGTERM'])
      child.emit('close', null, 'SIGTERM')
      assert.equal((await p1).status, 'cancelled')
    } finally {
      process.kill = origProcessKill
    }
  })

  it('resolves after exit drain grace timer even if close never fires', async () => {
    const start = Date.now()
    const runner = createBobRunner({
      spawnFn: () => {
        const child = createFakeChild()
        setImmediate(() => {
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              status: 'completed',
              last_message: 'Exited with lingering stdout',
              stats: { session_costs: 0.01 },
            }) + '\n',
          )
          // Emit exit without closing stdout/stderr or emitting close
          child.emit('exit', 0, null)
        })
        return child
      },
    })

    const res = await runner.run({
      runId: 'run-drain-grace',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'go',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    const elapsed = Date.now() - start
    assert.equal(res.status, 'completed')
    assert.equal(res.output, 'Exited with lingering stdout')
    assert.ok(elapsed >= 900, `expected drain grace delay >= 900ms, got ${elapsed}ms`)
    assert.deepEqual(runner.getActiveRunIds(), [])
  })

  it('enforces wall-clock runTimeoutMs without retrying resumed fallback', async () => {
    let calls = 0
    let child = null
    const runner = createBobRunner({
      runTimeoutMs: 60,
      idleTimeoutMs: 5000,
      spawnFn: () => {
        calls += 1
        child = createFakeChild()
        child.kill = (sig = 'SIGTERM') => {
          child.signals.push(sig)
          setImmediate(() => child.emit('close', null, sig))
          return true
        }
        return child
      },
    })

    const res = await runner.run({
      runId: 'run-wall-timeout',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'hang',
      fallbackPrompt: 'hang fresh',
      resumeSessionId: 'sess-1',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    assert.equal(calls, 1)
    assert.equal(res.status, 'failed')
    assert.match(res.error, /wall-clock timeout/i)
    assert.deepEqual(child.signals, ['SIGTERM'])
  })

  it('resets idleTimeoutMs on stdout/stderr data and fails when inactive', async () => {
    let child = null
    const runner = createBobRunner({
      runTimeoutMs: 5000,
      idleTimeoutMs: 80,
      spawnFn: () => {
        child = createFakeChild()
        child.kill = (sig = 'SIGTERM') => {
          child.signals.push(sig)
          setImmediate(() => child.emit('close', null, sig))
          return true
        }
        return child
      },
    })

    const runPromise = runner.run({
      runId: 'run-idle-timeout',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'chatty then quiet',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    // Keep alive past 80ms via stdout then stderr heartbeats
    await new Promise((r) => setTimeout(r, 45))
    child.stdout.write('tick\n')
    await new Promise((r) => setTimeout(r, 45))
    child.stderr.write('tock\n')
    assert.deepEqual(child.signals, [])

    // Now go silent until idle timeout triggers
    const res = await runPromise
    assert.equal(res.status, 'failed')
    assert.match(res.error, /inactivity/i)
    assert.deepEqual(child.signals, ['SIGTERM'])
  })

  it('uses cancelledRunIds tombstone to prevent fallback/reused runId spawns', async () => {
    let spawnCount = 0
    let firstChild = null
    const runner = createBobRunner({
      spawnFn: () => {
        spawnCount += 1
        const c = createFakeChild()
        if (spawnCount === 1) firstChild = c
        return c
      },
    })

    const project = { id: 'p1', name: 'P', path: '/tmp', description: '', created_at: '' }
    const agent = {
      id: 'a1',
      project_id: 'p1',
      name: 'engineer',
      role_prompt: 'Build',
      subscriptions: [],
      status: 'running',
      max_turns: null,
      max_cost_usd: null,
      created_at: '',
    }

    const runPromise = runner.run({
      runId: 'run-cancel-race',
      project,
      agent,
      prompt: 'do work',
      fallbackPrompt: 'do work fresh',
      resumeSessionId: 'sess-s1',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    runner.cancelRun('run-cancel-race')
    firstChild.stdout.end()
    firstChild.emit('close', null, 'SIGTERM')

    const res1 = await runPromise
    assert.equal(res1.status, 'cancelled')
    assert.equal(spawnCount, 1)

    // Reusing the same cancelled runId must NOT spawn again
    const res2 = await runner.run({
      runId: 'run-cancel-race',
      project,
      agent,
      prompt: 'do work again',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })
    assert.equal(res2.status, 'cancelled')
    assert.equal(spawnCount, 1)
  })

  it('caps lineBuffer on newline-free stdout bursts and still parses subsequent JSON lines', async () => {
    const activities = []
    const runner = createBobRunner({
      spawnFn: () => {
        const child = createFakeChild()
        setImmediate(() => {
          child.stdout.write('x'.repeat(300 * 1024))
          child.stdout.write('\n')
          child.stdout.write(
            JSON.stringify({
              type: 'tool_use',
              tool_name: 'read_file',
              parameters: { path: '/repo/README.md' },
            }) + '\n',
          )
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              status: 'completed',
              last_message: 'ok after burst',
              stats: { session_costs: 0.01 },
            }) + '\n',
          )
          child.stdout.end()
          child.emit('close', 0, null)
        })
        return child
      },
    })

    const res = await runner.run({
      runId: 'run-burst',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'burst',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
      onActivity: (a) => activities.push(a),
    })

    assert.equal(res.status, 'completed')
    assert.equal(res.output, 'ok after burst')
    assert.deepEqual(activities, ['Reading README.md'])
  })

  it('cancelAllRunsAndWait cancels every active run and waits for all to exit', async () => {
    const children = []
    const runner = createBobRunner({
      spawnFn: () => {
        const child = createFakeChild()
        children.push(child)
        return child
      },
    })

    const mkInput = (runId) => ({
      runId,
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: {
        id: 'a',
        project_id: 'p',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'running',
        max_turns: null,
        max_cost_usd: null,
        created_at: '',
      },
      prompt: 'busy',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })

    const p1 = runner.run(mkInput('all-1'))
    const p2 = runner.run(mkInput('all-2'))
    assert.equal(runner.getActiveRunIds().length, 2)

    let done = false
    const cancelAllPromise = runner.cancelAllRunsAndWait().then(() => {
      done = true
    })

    await new Promise((r) => setTimeout(r, 10))
    assert.equal(done, false)
    assert.deepEqual(children[0].signals, ['SIGTERM'])
    assert.deepEqual(children[1].signals, ['SIGTERM'])

    children[0].emit('close', null, 'SIGTERM')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(done, false)

    children[1].emit('close', null, 'SIGTERM')
    await cancelAllPromise
    assert.equal(done, true)
    assert.equal((await p1).status, 'cancelled')
    assert.equal((await p2).status, 'cancelled')
    assert.deepEqual(runner.getActiveRunIds(), [])
  })

  it('buildContinuationPrompt is delta-only: omits Task Scope and filters memories by lastRunCutoff', () => {
    const baseTask = {
      id: 't1',
      project_id: 'p1',
      title: 'Fix auth',
      description: 'OAuth fix',
      scope: 'Only touch auth/',
      status: 'open',
      branch_name: 'owlery/fix-auth',
      worktree_path: '/tmp/wt',
      pr_url: null,
      source_url: null,
      max_cost_usd: 10,
      created_at: '2026-01-01T00:00:00Z',
      closed_at: null,
    }
    const baseProject = { id: 'p1', name: 'Owlery', path: '/tmp/owlery', description: '', created_at: '' }
    const baseAgent = {
      id: 'a1',
      project_id: 'p1',
      name: 'builder',
      role_prompt: 'Build',
      subscriptions: [],
      status: 'idle',
      max_turns: null,
      max_cost_usd: null,
      created_at: '',
    }

    const full = buildPrompt({
      project: baseProject,
      agent: baseAgent,
      task: baseTask,
      projectMemories: [],
      agentMemories: [],
      recentMessages: [],
      promptOverride: 'Start',
    })
    assert.match(full, /## Task Scope/)
    assert.match(full, /Only touch auth\//)

    const contAllFiltered = buildContinuationPrompt({
      project: baseProject,
      agent: baseAgent,
      task: baseTask,
      projectMemories: [
        { id: 'pm1', project_id: 'p1', agent_id: null, key: 'old-pm', content: 'old', updated_at: '2026-01-01T00:00:00Z' },
      ],
      agentMemories: [
        { id: 'am1', project_id: 'p1', agent_id: 'a1', key: 'old-am', content: 'old', updated_at: '2026-01-01T01:00:00Z' },
      ],
      recentMessages: [],
      lastRunCutoff: '2026-01-01T01:00:00Z',
      promptOverride: 'Run tests',
    })
    assert.doesNotMatch(contAllFiltered, /## Task Scope/)
    assert.doesNotMatch(contAllFiltered, /Only touch auth\//)
    assert.doesNotMatch(contAllFiltered, /## Project Memory \(Shared\)/)
    assert.doesNotMatch(contAllFiltered, /## Agent Memory \(builder\)/)
    assert.match(contAllFiltered, /## Recent Board Messages\n\(no prior messages\)/)

    const contWithUpdates = buildContinuationPrompt({
      project: baseProject,
      agent: baseAgent,
      task: baseTask,
      projectMemories: [
        { id: 'pm1', project_id: 'p1', agent_id: null, key: 'old-pm', content: 'old', updated_at: '2026-01-01T00:00:00Z' },
        { id: 'pm2', project_id: 'p1', agent_id: null, key: 'new-pm', content: 'fresh shared', updated_at: '2026-01-01T02:00:00Z' },
      ],
      agentMemories: [
        { id: 'am1', project_id: 'p1', agent_id: 'a1', key: 'old-am', content: 'old', updated_at: '2026-01-01T00:00:00Z' },
        { id: 'am2', project_id: 'p1', agent_id: 'a1', key: 'new-am', content: 'fresh private', updated_at: '2026-01-01T02:00:00Z' },
      ],
      recentMessages: [
        {
          id: 'real-1',
          project_id: 'p1',
          thread_id: null,
          author_type: 'user',
          author_name: 'user',
          body: 'Please also check edge case',
          event_type: null,
          mentions: [],
          hop_count: 0,
          created_at: '2026-01-01T02:02:00Z',
        },
      ],
      lastRunCutoff: '2026-01-01T01:00:00Z',
      promptOverride: 'Run tests',
    })
    assert.match(contWithUpdates, /## Project Memory \(Shared\)/)
    assert.match(contWithUpdates, /new-pm: fresh shared/)
    assert.doesNotMatch(contWithUpdates, /old-pm/)
    assert.match(contWithUpdates, /## Agent Memory \(builder\)/)
    assert.match(contWithUpdates, /new-am: fresh private/)
    assert.doesNotMatch(contWithUpdates, /old-am/)
    assert.match(contWithUpdates, /## Recent Board Messages/)
    assert.match(contWithUpdates, /Please also check edge case/)
  })

  it('keeps long agent:reviewer findings untruncated in agent prompts', () => {
    const reviewerBody = `Blocking findings:\n${'server/app.ts:42 fix null check\n'.repeat(180)}END_MARKER`
    assert.ok(reviewerBody.length > 5000 && reviewerBody.length < 10000)
    const builderBody = `B${'x'.repeat(1000)}BUILDER_END`
    const userReviewerBody = `U${'y'.repeat(1000)}USER_END`
    const msgs = [
      {
        id: 'm1',
        project_id: 'p1',
        thread_id: null,
        author_type: 'agent',
        author_name: 'reviewer',
        body: reviewerBody,
        event_type: null,
        mentions: [],
        hop_count: 1,
        created_at: '2026-01-01T00:00:01Z',
      },
      {
        id: 'm2',
        project_id: 'p1',
        thread_id: null,
        author_type: 'agent',
        author_name: 'builder',
        body: builderBody,
        event_type: null,
        mentions: [],
        hop_count: 1,
        created_at: '2026-01-01T00:00:02Z',
      },
      {
        id: 'm3',
        project_id: 'p1',
        thread_id: null,
        author_type: 'user',
        author_name: 'reviewer',
        body: userReviewerBody,
        event_type: null,
        mentions: [],
        hop_count: 0,
        created_at: '2026-01-01T00:00:03Z',
      },
    ]

    const agentPrompt = buildPrompt({
      project: { id: 'p1', name: 'Owlery', path: '/tmp/owl', description: '', created_at: '' },
      agent: { id: 'a1', project_id: 'p1', name: 'builder', role_prompt: 'Build', subscriptions: [], status: 'idle', max_turns: null, max_cost_usd: null, created_at: '' },
      projectMemories: [],
      agentMemories: [],
      recentMessages: msgs,
      promptOverride: 'Fix findings',
    })
    assert.match(agentPrompt, /END_MARKER/)
    assert.doesNotMatch(agentPrompt, /BUILDER_END/)
    assert.doesNotMatch(agentPrompt, /USER_END/)
  })

  it('shouldSkipResumeFreshFallback and --max-cost / raw-tool-output preserve active sessionId without double-budget fallback', async () => {
    const baseRes = { status: 'failed', output: '', error: 'stale session', costUsd: 0, sessionCostUsd: 0, sessionId: null }
    assert.equal(shouldSkipResumeFreshFallback(baseRes), false)
    assert.equal(shouldSkipResumeFreshFallback({ ...baseRes, costUsd: 0.01 }), true)
    for (const err of [
      'Bob run timed out after 100ms',
      'Bob run exceeded wall-clock timeout of 100ms',
      'Bob run stopped early: reached max cost limit (2.00 / 2.00 Bobcoins)',
      'Bob run stopped mid-tool execution without a final response',
      'likely hit turn/cost limit',
    ]) {
      assert.equal(shouldSkipResumeFreshFallback({ ...baseRes, error: err }), true, `expected skip for: ${err}`)
    }

    // run() hitting --max-cost with incrementalCost > 0 preserves output & sessionId and does NOT retry fresh
    let runSpawns = 0
    const runner = createBobRunner({
      spawnFn: () => {
        runSpawns += 1
        const child = createFakeChild()
        setImmediate(() => {
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              status: 'success',
              last_message: 'Partial progress saved',
              stats: { session_costs: 2.5, max_cost: 2.5, task_id: 'active-sess' },
            }) + '\n',
          )
          child.stdout.end()
          child.emit('close', 0, null)
        })
        return child
      },
    })
    const maxCostRes = await runner.run({
      runId: 'run-maxcost-no-fallback',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: { id: 'a', project_id: 'p', name: 'builder', role_prompt: 'Build', subscriptions: [], status: 'running', max_turns: null, max_cost_usd: 2.0, created_at: '' },
      prompt: 'continue',
      fallbackPrompt: 'fresh should not run',
      resumeSessionId: 'active-sess',
      resumeCumulativeCostUsd: 0.5,
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })
    assert.equal(runSpawns, 1)
    assert.equal(maxCostRes.status, 'failed')
    assert.equal(maxCostRes.output, 'Partial progress saved')
    assert.equal(maxCostRes.sessionId, 'active-sess')
    assert.equal(maxCostRes.costUsd, 2.0)

    // --max-cost with $0 incremental cost rotates sessionId to null and still skips fresh fallback
    let zeroSpawns = 0
    const zeroRunner = createBobRunner({
      spawnFn: () => {
        zeroSpawns += 1
        const child = createFakeChild()
        setImmediate(() => {
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              status: 'success',
              last_message: 'Nothing ran',
              stats: { session_costs: 2.0, max_cost: 2.0, task_id: 'stale-sess' },
            }) + '\n',
          )
          child.stdout.end()
          child.emit('close', 0, null)
        })
        return child
      },
    })
    const zeroRes = await zeroRunner.run({
      runId: 'run-maxcost-zero',
      project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
      agent: { id: 'a', project_id: 'p', name: 'engineer', role_prompt: 'Build', subscriptions: [], status: 'running', max_turns: null, max_cost_usd: 0.5, created_at: '' },
      prompt: 'continue',
      fallbackPrompt: 'fresh should not run',
      resumeSessionId: 'stale-sess',
      resumeCumulativeCostUsd: 2.0,
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
    })
    assert.equal(zeroSpawns, 1)
    assert.equal(zeroRes.status, 'failed')
    assert.equal(zeroRes.sessionId, null)

    // isRawToolOutputOnly preserves sessionId when incrementalCost > 0 and clears when 0
    const rawRunner = (cost) =>
      createBobRunner({
        spawnFn: () => {
          const child = createFakeChild()
          setImmediate(() => {
            child.stdout.write(
              JSON.stringify({
                type: 'result',
                status: 'success',
                last_message: 'Found 3 matches in server/bob.ts',
                stats: { session_costs: cost, task_id: 'raw-sess' },
              }) + '\n',
            )
            child.stdout.end()
            child.emit('close', 0, null)
          })
          return child
        },
      }).run({
        runId: `run-raw-${cost}`,
        project: { id: 'p', name: 'P', path: '/tmp', description: '', created_at: '' },
        agent: { id: 'a', project_id: 'p', name: 'builder', role_prompt: 'Build', subscriptions: [], status: 'running', max_turns: null, max_cost_usd: null, created_at: '' },
        prompt: 'go',
        fallbackPrompt: 'fresh',
        resumeSessionId: 'raw-sess',
        resumeCumulativeCostUsd: 0,
        hopCount: 0,
        apiUrl: 'http://127.0.0.1:8787',
      })
    const rawSpent = await rawRunner(0.25)
    assert.equal(rawSpent.sessionId, 'raw-sess')
    const rawZero = await rawRunner(0)
    assert.equal(rawZero.sessionId, null)
  })

  describe('PR status hydration', () => {
    const project = { id: 'p1', name: 'Owlery', path: '/tmp/owlery', description: '', created_at: '' }
    const task = {
      id: 't1',
      project_id: 'p1',
      title: 'Fix PR',
      description: '',
      status: 'open',
      branch_name: 'feat/x',
      worktree_path: '/tmp/wt',
      pr_url: 'https://github.com/o/r/pull/850',
      scope: null,
      max_cost_usd: 10,
      created_at: '',
      updated_at: '',
    }
    const agent = {
      id: 'a1',
      project_id: 'p1',
      name: 'builder',
      role_prompt: 'Build',
      subscriptions: [],
      status: 'idle',
      max_turns: null,
      max_cost_usd: null,
      created_at: '',
    }
    const HEAD = '3d14d58f9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const OLD_HEAD = '1111111110bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const mkComment = (id, createdAt, body, extra = {}) => ({
      id,
      author: 'alice',
      body,
      createdAt,
      url: null,
      kind: 'comment',
      ...extra,
    })
    const mkPr = (over = {}) => ({
      url: 'https://github.com/o/r/pull/850',
      number: 850,
      title: 'Add thing',
      state: 'OPEN',
      isDraft: false,
      mergeable: 'MERGEABLE',
      reviewDecision: 'CHANGES_REQUESTED',
      headRefName: 'feat/x',
      baseRefName: 'main',
      headRefOid: HEAD,
      ciSummary: 'failing',
      checks: [],
      failedChecks: [
        { name: 'unit-tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null },
        { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null },
      ],
      pendingChecks: [{ name: 'e2e', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null }],
      reviews: [],
      comments: [],
      unaddressedCommentCount: 0,
      unaddressedComments: [],
      latestUnaddressedComment: null,
      latestFeedback: null,
      fetchedAt: '2026-01-02T00:00:00Z',
      ...over,
    })

    it('buildPrompt adds ## PR Snapshot with metadata, checks, worktree, wrapped and capped comments', () => {
      const comments = Array.from({ length: 10 }, (_, i) =>
        mkComment(`c${i}`, `2026-01-02T00:00:0${i}Z`, `body-${i} ${'z'.repeat(600)}`),
      )
      comments[0] = mkComment('c0', '2026-01-02T00:00:00Z', 'inline note', {
        kind: 'inline',
        path: 'server/x.ts',
        line: 42,
      })
      const prompt = buildPrompt({
        project,
        agent,
        projectMemories: [],
        agentMemories: [],
        recentMessages: [],
        task,
        prStatus: mkPr({ isDraft: true, unaddressedCommentCount: 10, unaddressedComments: comments }),
        prWorktreeStatus: { synced: false, localHeadSha: OLD_HEAD, dirty: true },
      })
      const snap = prompt.slice(prompt.indexOf('## PR Snapshot'))
      assert.match(snap, /PR: #850 Add thing/)
      assert.match(snap, /State: OPEN \(draft\)/)
      assert.match(snap, /Branch: feat\/x -> main/)
      assert.ok(snap.includes(`Head SHA: ${HEAD}`))
      assert.match(snap, /Mergeable: MERGEABLE/)
      assert.match(snap, /Review Decision: CHANGES_REQUESTED/)
      assert.match(snap, /CI: failing \[failed: unit-tests, lint; pending: e2e\]/)
      assert.match(snap, /Worktree HEAD: 111111111 \(differs from PR head 3d14d58f9\) \(dirty\)/)
      assert.match(snap, /<untrusted_data source="github-pr">\n- \[inline\] @alice \(server\/x\.ts:42\): inline note/)
      assert.match(snap, /\.\.\. \(\d+ more omitted\)\n<\/untrusted_data>/)
      assert.match(snap, /Snapshot fetched by Owlery at 2026-01-02T00:00:00Z; inspect diffs\/files locally/)
      const block = snap.slice(snap.indexOf('<untrusted_data'), snap.indexOf('</untrusted_data>'))
      assert.ok(block.length < 3600, `comment block too large: ${block.length}`)
      assert.doesNotMatch(block, /body-9/)

      const synced = buildPrompt({
        project,
        agent,
        projectMemories: [],
        agentMemories: [],
        recentMessages: [],
        prStatus: mkPr({ comments: [mkComment('c1', '2026-01-02T00:00:00Z', 'fallback recent')] }),
        prWorktreeStatus: { synced: true, localHeadSha: HEAD, dirty: false },
      })
      assert.match(synced, /Worktree HEAD: 3d14d58f9 \(synced to PR head\)/)
      assert.match(synced, /fallback recent/)
      assert.doesNotMatch(buildPrompt({ project, agent, projectMemories: [], agentMemories: [], recentMessages: [] }), /## PR Snapshot/)
    })

    it('buildContinuationPrompt emits unchanged 1-liner when head, comments, and worktree match', () => {
      const prompt = buildContinuationPrompt({
        project,
        agent,
        projectMemories: [],
        agentMemories: [],
        recentMessages: [],
        task,
        promptOverride: 'Continue',
        lastRunCutoff: '2026-01-02T00:00:00Z',
        lastPrHeadSha: HEAD,
        prStatus: mkPr({
          comments: [mkComment('c1', '2026-01-01T00:00:00Z', 'OLD-COMMENT-BODY')],
        }),
        prWorktreeStatus: { synced: true, localHeadSha: HEAD, dirty: false },
      })
      assert.match(
        prompt,
        /## PR Status\nPR #850 unchanged since your last run \(head: 3d14d58f9, CI: failing, decision: CHANGES_REQUESTED\)\./,
      )
      assert.doesNotMatch(prompt, /PR Updates Since Your Last Run/)
      assert.doesNotMatch(prompt, /OLD-COMMENT-BODY/)
    })

    it('buildContinuationPrompt emits ## PR Updates when head moved, new comments arrived, and worktree diverged', () => {
      const cutoff = '2026-01-02T00:00:00Z'
      const prompt = buildContinuationPrompt({
        project,
        agent,
        projectMemories: [],
        agentMemories: [],
        recentMessages: [],
        task,
        promptOverride: 'Continue',
        lastRunCutoff: cutoff,
        lastPrHeadSha: OLD_HEAD,
        prStatus: mkPr({
          comments: [
            mkComment('c-old', '2026-01-01T00:00:00Z', 'OLD-COMMENT-BODY'),
            mkComment('c-new', '2026-01-03T00:00:00Z', 'NEW-COMMENT-BODY'),
          ],
        }),
        prWorktreeStatus: { synced: false, localHeadSha: OLD_HEAD, dirty: false },
      })
      assert.match(prompt, /## PR Updates Since Your Last Run/)
      assert.doesNotMatch(prompt, /unchanged since your last run/)
      assert.match(prompt, /Head moved: 111111111 -> 3d14d58f9 \(run `git diff 111111111\.\.3d14d58f9` to see only new changes\)\./)
      assert.match(prompt, /Worktree: remains at 111111111 \(differs from PR head 3d14d58f9\)\./)
      assert.match(prompt, /CI: failing \[failed: unit-tests, lint; pending: e2e\]/)
      assert.match(prompt, /Review Decision: CHANGES_REQUESTED/)
      assert.match(prompt, /Mergeable: MERGEABLE/)
      assert.match(prompt, /<untrusted_data source="github-pr">\n- \[comment\] @alice: NEW-COMMENT-BODY\n<\/untrusted_data>/)
      assert.doesNotMatch(prompt, /OLD-COMMENT-BODY/)

      // Synced worktree + head move, no new comments
      const synced = buildContinuationPrompt({
        project,
        agent,
        projectMemories: [],
        agentMemories: [],
        recentMessages: [],
        promptOverride: 'Continue',
        lastPrHeadSha: OLD_HEAD,
        prStatus: mkPr(),
        prWorktreeStatus: { synced: true, localHeadSha: HEAD, dirty: false },
      })
      assert.match(synced, /Worktree: synced to 3d14d58f9\./)
    })
  })

  describe('prompt slimming and indexed shared memory', () => {
    const project = { id: 'p1', name: 'Owlery', path: '/tmp/owlery', description: '', created_at: '' }
    const agent = {
      id: 'a1',
      project_id: 'p1',
      name: 'builder',
      role_prompt: 'Build things.',
      subscriptions: [],
      status: 'idle',
      max_turns: null,
      max_cost_usd: null,
      created_at: '',
    }
    const baseTask = {
      id: 't1',
      project_id: 'p1',
      title: 'Slim prompts',
      description: 'Reduce prompt bloat',
      scope: 'Keep changes focused.',
      status: 'open',
      branch_name: 'feat/slim',
      worktree_path: '/tmp/wt/slim',
      pr_url: 'https://github.com/org/repo/pull/99',
      source_url: null,
      source_type: null,
      source_number: null,
      max_cost_usd: 5,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      completed_at: null,
    }
    const mkMem = (key, content, opts = {}) => ({
      id: opts.id ?? `m-${key}`,
      project_id: 'p1',
      agent_id: opts.agent_id ?? null,
      key,
      content,
      updated_at: opts.updated_at ?? '2026-01-01T02:00:00Z',
    })
    const mkMsg = (id, author_type, author_name, body, created_at = '2026-01-01T00:00:00Z') => ({
      id,
      project_id: 'p1',
      thread_id: null,
      author_type,
      author_name,
      body,
      event_type: null,
      mentions: [],
      hop_count: 0,
      created_at,
    })
    const mkPr = (overrides = {}) => ({
      number: 99,
      title: 'Slim worker prompts',
      state: 'OPEN',
      isDraft: false,
      headRefName: 'feat/slim',
      baseRefName: 'main',
      headRefOid: 'abcdef1234567890',
      mergeable: 'MERGEABLE',
      reviewDecision: 'APPROVED',
      ciSummary: 'passing',
      failedChecks: [],
      pendingChecks: [],
      comments: [],
      reviews: [],
      unaddressedComments: [],
      unaddressedCommentCount: 0,
      fetchedAt: '2026-01-02T00:00:00Z',
      ...overrides,
    })

    it('indexes shared project memory, filters task: keys, caps entries/chars, and omits empty sections', () => {
      const onlyLegacy = buildPrompt({
        project,
        agent,
        projectMemories: [mkMem('task:closed-1', 'old task summary')],
        agentMemories: [],
        recentMessages: [],
      })
      assert.doesNotMatch(onlyLegacy, /## Project Memory \(Shared\)/)
      assert.doesNotMatch(onlyLegacy, /## Agent Memory \(builder\)/)
      assert.doesNotMatch(onlyLegacy, /\(none\)/)

      const multiline = 'line1\n   line2\t\t' + 'x'.repeat(200)
      const indexed = buildPrompt({
        project,
        agent,
        projectMemories: [
          mkMem('task:legacy', 'SHOULD_NOT_APPEAR'),
          mkMem('arch', multiline),
          ...Array.from({ length: 30 }, (_, i) => mkMem(`k${i}`, `val-${i}`)),
        ],
        agentMemories: [
          mkMem('big-agent', `A${'b'.repeat(900)}AGENT_TAIL`, { agent_id: 'a1' }),
          ...Array.from({ length: 8 }, (_, i) => mkMem(`am-${i}`, 'y'.repeat(500), { agent_id: 'a1' })),
        ],
        recentMessages: [],
      })
      assert.doesNotMatch(indexed, /task:legacy/)
      assert.doesNotMatch(indexed, /SHOULD_NOT_APPEAR/)
      assert.match(indexed, /- arch: line1 line2 x+…/)
      assert.doesNotMatch(indexed, /line1\n\s+line2/)
      assert.match(indexed, /Fetch full entries on demand via `owlery memory get "<key>" --shared` or `owlery memory search "<query>"`\./)
      const archLine = indexed.split('\n').find((line) => line.startsWith('- arch: '))
      assert.ok(archLine)
      const archPreview = archLine.slice('- arch: '.length)
      assert.equal(archPreview.length, 120, `expected preview capped at 120 chars including ellipsis, got ${archPreview.length}`)
      assert.match(indexed, /- \.\.\. \(\d+ more omitted\)/)

      const sharedSection = indexed.slice(
        indexed.indexOf('## Project Memory (Shared)'),
        indexed.indexOf('## Agent Memory (builder)'),
      )
      const sharedBulletCount = sharedSection.match(/^- k\d+: /gm)?.length ?? 0
      assert.ok(sharedBulletCount <= 24, `expected <= 25 total indexed entries, got k bullets=${sharedBulletCount}`)

      const agentSection = indexed.slice(
        indexed.indexOf('## Agent Memory (builder)'),
        indexed.indexOf('## Recent Board Messages'),
      )
      assert.doesNotMatch(agentSection, /AGENT_TAIL/)
      assert.match(agentSection, /… \[truncated\]/)
      assert.match(agentSection, /- \.\.\. \(\d+ more omitted\)/)
      assert.ok(agentSection.length < 3000, `agent memory section too large: ${agentSection.length}`)
    })

    it('applies task: filtering and caps in buildContinuationPrompt and omits sections when empty after filtering', () => {
      const omitted = buildContinuationPrompt({
        project,
        agent,
        projectMemories: [mkMem('task:new-closed', 'closed task summary', { updated_at: '2026-01-01T05:00:00Z' })],
        agentMemories: [],
        recentMessages: [
          mkMsg('wf-1', 'system', 'owlery', 'Workflow "PR Review" step 1 → step 2', '2026-01-01T05:00:00Z'),
        ],
        lastRunCutoff: '2026-01-01T01:00:00Z',
        promptOverride: 'Check status',
      })
      assert.doesNotMatch(omitted, /## Project Memory \(Shared\)/)
      assert.doesNotMatch(omitted, /task:new-closed/)
      assert.doesNotMatch(omitted, /## Agent Memory \(builder\)/)
      assert.match(omitted, /## Recent Board Messages\n\(no prior messages\)/)
      assert.doesNotMatch(omitted, /Workflow "PR Review"/)

      const capped = buildContinuationPrompt({
        project,
        agent,
        projectMemories: [mkMem('fresh', 'a\nb ' + 'z'.repeat(200), { updated_at: '2026-01-01T05:00:00Z' })],
        agentMemories: [mkMem('note', 'w'.repeat(900) + 'TAIL_DROP', { agent_id: 'a1', updated_at: '2026-01-01T05:00:00Z' })],
        recentMessages: [],
        lastRunCutoff: '2026-01-01T01:00:00Z',
        promptOverride: 'Check status',
      })
      assert.match(capped, /- fresh: a b z+…/)
      assert.match(capped, /owlery memory get "<key>" --shared/)
      assert.doesNotMatch(capped, /TAIL_DROP/)
      assert.match(capped, /… \[truncated\]/)
    })

    it('caps Task Scope at 2000 chars', () => {
      const longScope = `START_SCOPE ${'s'.repeat(2500)} END_SCOPE`
      const taskWithLongScope = { ...baseTask, scope: longScope }

      const workflowRun = buildPrompt({
        project,
        agent,
        task: taskWithLongScope,
        projectMemories: [],
        agentMemories: [],
        recentMessages: [],
      })
      assert.match(workflowRun, /## Task Scope/)
      assert.match(workflowRun, /START_SCOPE/)
      assert.doesNotMatch(workflowRun, /END_SCOPE/)
      assert.match(workflowRun, /… \[truncated\]/)
    })

    it('filters noisy workflow messages while preserving reviewer cap', () => {
      const longReviewer = `REV_START ${'r'.repeat(1200)} REV_END`
      const richMessages = [
        mkMsg('m2', 'system', 'owlery', 'Workflow "Ship" builder → reviewer', '2026-01-01T00:00:02Z'),
        mkMsg('m3', 'user', 'user', 'msg-3', '2026-01-01T00:00:03Z'),
        mkMsg('m4', 'user', 'user', 'msg-4', '2026-01-01T00:00:04Z'),
        mkMsg('m5', 'user', 'user', 'msg-5', '2026-01-01T00:00:05Z'),
        mkMsg('m6', 'agent', 'reviewer', longReviewer, '2026-01-01T00:00:06Z'),
      ]

      const fullWorkflow = buildPrompt({
        project,
        agent,
        projectMemories: [],
        agentMemories: [],
        recentMessages: richMessages,
      })
      assert.doesNotMatch(fullWorkflow, /Workflow "Ship"/)
      assert.match(fullWorkflow, /REV_END/)
    })

    it('filters bot verification comments from fallback PR snapshot', () => {
      const botComments = [
        {
          id: 'b1',
          author: 'github-actions',
          body: 'Build passed',
          createdAt: '2026-01-02T00:00:01Z',
          url: null,
          kind: 'comment',
        },
        {
          id: 'b2',
          author: 'github-actions[bot]',
          body: 'Checks passed',
          createdAt: '2026-01-02T00:00:02Z',
          url: null,
          kind: 'comment',
        },
        {
          id: 'b3',
          author: 'ci-helper',
          body: '<!-- commit-verification-bot -->\nAll commits signed',
          createdAt: '2026-01-02T00:00:03Z',
          url: null,
          kind: 'comment',
        },
        {
          id: 'h1',
          author: 'alice',
          body: 'Looks clean overall',
          createdAt: '2026-01-02T00:00:04Z',
          url: null,
          kind: 'comment',
        },
      ]

      const snapshotPrompt = buildPrompt({
        project,
        agent,
        projectMemories: [],
        agentMemories: [],
        recentMessages: [],
        prStatus: mkPr({ comments: botComments }),
        prWorktreeStatus: { synced: true, localHeadSha: 'abcdef1234567890', dirty: false },
      })
      assert.doesNotMatch(snapshotPrompt, /Build passed/)
      assert.doesNotMatch(snapshotPrompt, /Checks passed/)
      assert.doesNotMatch(snapshotPrompt, /All commits signed/)
      assert.match(snapshotPrompt, /Looks clean overall/)
      assert.match(snapshotPrompt, /Snapshot fetched by Owlery at/)
    })

    it('adds owlery memory list|get|search to collaborationInstructions', () => {
      const fullToolsPrompt = buildPrompt({
        project,
        agent,
        projectMemories: [],
        agentMemories: [],
        recentMessages: [],
      })
      assert.match(fullToolsPrompt, /## Owlery Tools/)
      assert.match(fullToolsPrompt, /owlery memory list/)
      assert.match(fullToolsPrompt, /owlery memory get/)
      assert.match(fullToolsPrompt, /owlery memory search/)
      assert.doesNotMatch(fullToolsPrompt, /--task-memory/)
    })
  })

  it('captures create_html_artifact tool_use/tool_result events (including >300KB payloads) and ignores failed tool_results', async () => {
    const captured = []
    const largeHtml = `<!doctype html><html><body>${'A'.repeat(320 * 1024)}</body></html>`
    const runner = createBobRunner({
      spawnFn: () => {
        const child = createFakeChild()
        setImmediate(() => {
          // Successful large HTML artifact (using Bob's `id` parameter)
          child.stdout.write(
            JSON.stringify({
              type: 'tool_use',
              tool_id: 'call-html-1',
              tool_name: 'create_html_artifact',
              parameters: {
                id: 'perf-report',
                title: 'Performance Report',
                description: 'Benchmark breakdown',
                html: largeHtml,
              },
            }) + '\n',
          )
          child.stdout.write(
            JSON.stringify({
              type: 'tool_result',
              tool_id: 'call-html-1',
              status: 'success',
            }) + '\n',
          )
          // Fallback to `artifact_id` when `id` is absent
          child.stdout.write(
            JSON.stringify({
              type: 'tool_use',
              tool_id: 'call-html-fallback',
              tool_name: 'create_html_artifact',
              parameters: {
                artifact_id: 'legacy-report',
                title: 'Legacy Report',
                html: '<p>legacy</p>',
              },
            }) + '\n',
          )
          child.stdout.write(
            JSON.stringify({
              type: 'tool_result',
              tool_id: 'call-html-fallback',
              status: 'success',
            }) + '\n',
          )
          // Failed artifact call should NOT invoke onArtifact
          child.stdout.write(
            JSON.stringify({
              type: 'tool_use',
              tool_id: 'call-html-2',
              tool_name: 'create_html_artifact',
              parameters: {
                title: 'Failed Artifact',
                html: '<p>should not persist</p>',
              },
            }) + '\n',
          )
          child.stdout.write(
            JSON.stringify({
              type: 'tool_result',
              tool_id: 'call-html-2',
              status: 'error',
            }) + '\n',
          )
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              status: 'completed',
              last_message: 'Artifact created.',
              stats: { session_costs: 0.01 },
            }) + '\n',
          )
          child.stdout.end()
          child.emit('close', 0, null)
        })
        return child
      },
    })

    const result = await runner.run({
      runId: 'run-artifact-capture',
      project: { id: 'p1', name: 'Owlery', path: '/tmp/owlery', description: '', created_at: '2026-01-01T00:00:00Z' },
      agent: {
        id: 'a1',
        project_id: 'p1',
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: [],
        status: 'idle',
        max_turns: null,
        max_cost_usd: null,
        created_at: '2026-01-01T00:00:00Z',
      },
      prompt: 'Generate a report',
      hopCount: 0,
      apiUrl: 'http://127.0.0.1:8787',
      onArtifact: (artifact) => captured.push(artifact),
    })

    assert.equal(result.status, 'completed')
    assert.equal(captured.length, 2)
    assert.equal(captured[0].artifactId, 'perf-report')
    assert.equal(captured[0].title, 'Performance Report')
    assert.equal(captured[0].description, 'Benchmark breakdown')
    assert.equal(captured[0].mediaType, 'text/html')
    assert.equal(captured[0].content, largeHtml)
    assert.equal(captured[1].artifactId, 'legacy-report')
    assert.equal(captured[1].title, 'Legacy Report')
  })

  it('documents artifact publishing via owlery artifact create (no open/~, static CSS-only) in fresh and resumed agent prompts', () => {
    const project = {
      id: 'p1',
      name: 'Owlery',
      path: '/tmp/owlery',
      description: '',
      created_at: '2026-01-01T00:00:00Z',
    }
    const task = {
      id: 't1',
      project_id: 'p1',
      title: 'Create summary',
      description: '',
      scope: '',
      status: 'open',
      branch_name: null,
      worktree_path: null,
      pr_url: null,
      pr_comments_seen_at: null,
      pr_watcher_state_json: null,
      source_url: null,
      max_cost_usd: null,
      created_at: '2026-01-01T00:00:00Z',
      closed_at: null,
    }
    const agent = {
      id: 'a1',
      project_id: 'p1',
      name: 'builder',
      role_prompt: 'Build things',
      subscriptions: [],
      status: 'idle',
      max_turns: null,
      max_cost_usd: null,
      allow_mcp: false,
      bob_session_id: null,
      bob_cumulative_cost_usd: 0,
      created_at: '2026-01-01T00:00:00Z',
    }

    const freshWorker = buildPrompt({
      project,
      agent,
      task,
      projectMemories: [],
      agentMemories: [],
      recentMessages: [],
    })
    const resumedWorker = buildContinuationPrompt({
      project,
      agent,
      task,
      projectMemories: [],
      agentMemories: [],
      recentMessages: [],
    })
    for (const prompt of [freshWorker, resumedWorker]) {
      assert.match(prompt, /owlery artifact create/)
      assert.match(prompt, /open/)
      assert.match(prompt, /static\/CSS-only/)
    }
    assert.match(freshWorker, /owlery workflow list/)
    assert.match(freshWorker, /owlery workflow propose/)
  })

  it('buildEphemeralStepPrompt builds a zero-context prompt without chat history or memories', () => {
    const project = {
      id: 'p1',
      name: 'Owlery',
      path: '/tmp/owlery',
      description: '',
      created_at: '2026-01-01T00:00:00Z',
    }
    const task = {
      id: 't1',
      project_id: 'p1',
      title: 'Audit auth endpoints',
      description: 'Check JWT validation',
      scope: 'Only inspect server/auth.ts',
      status: 'open',
      branch_name: 'feat/auth',
      worktree_path: '/tmp/wt/auth',
      pr_url: null,
      source_url: null,
      max_cost_usd: 10,
      created_at: '2026-01-01T00:00:00Z',
      closed_at: null,
    }
    const workflowContext = {
      workflowId: 'wf-1',
      workflowName: 'Security Audit',
      stepIndex: 0,
      totalSteps: 2,
      stepAgent: 'security-audit',
      stepInstruction: 'Check for token bypasses',
      gate: 'auto',
      loopCount: 0,
      maxLoops: 1,
      stepsSummary: '0. security-audit [auto] (running)\n1. engineer [approval] (pending)',
    }

    const withCustomRole = buildEphemeralStepPrompt({
      project,
      agentName: 'security-audit',
      rolePrompt: 'Strict security reviewer.',
      task,
      workflowContext,
      promptOverride: 'Focus on login routes',
    })
    assert.match(withCustomRole, /# Agent Identity/)
    assert.match(withCustomRole, /Name: security-audit/)
    assert.match(withCustomRole, /## Role Instructions\nStrict security reviewer\./)
    assert.match(withCustomRole, /## Active Task/)
    assert.match(withCustomRole, /Audit auth endpoints/)
    assert.match(withCustomRole, /## Workflow Step/)
    assert.match(withCustomRole, /## Trigger/)
    assert.match(withCustomRole, /Focus on login routes/)
    assert.match(withCustomRole, /Check for token bypasses/)
    assert.match(withCustomRole, /## Owlery Tools/)
    assert.doesNotMatch(withCustomRole, /## Recent Board Messages/)
    assert.doesNotMatch(withCustomRole, /## Agent Memory/)
    assert.doesNotMatch(withCustomRole, /## Project Memory/)

    const withDefaultRole = buildEphemeralStepPrompt({
      project,
      agentName: 'fresh-pass',
      task,
      workflowContext,
    })
    assert.ok(withDefaultRole.includes(DEFAULT_EPHEMERAL_STEP_ROLE_PROMPT))
    assert.doesNotMatch(withDefaultRole, /## Recent Board Messages/)
    assert.doesNotMatch(withDefaultRole, /## Agent Memory/)
  })

  it('prompts include Local Run Configs & Worktree Processes, owlery proc docs, and never leak secret env values', () => {
    const project = {
      id: 'p1',
      name: 'Owlery',
      path: '/tmp/owlery',
      description: '',
      created_at: '2026-01-01T00:00:00Z',
    }
    const agent = {
      id: 'a1',
      project_id: 'p1',
      name: 'builder',
      role_prompt: 'Build.',
      subscriptions: [],
      status: 'idle',
      max_turns: null,
      max_cost_usd: null,
      allow_mcp: false,
      bob_session_id: null,
      bob_cumulative_cost_usd: 0,
      created_at: '2026-01-01T00:00:00Z',
    }
    const task = {
      id: 't1',
      project_id: 'p1',
      title: 'Add preview console',
      description: '',
      scope: '',
      status: 'open',
      branch_name: 'feat/proc',
      worktree_path: '/tmp/wt/proc',
      pr_url: null,
      source_url: null,
      max_cost_usd: null,
      created_at: '2026-01-01T00:00:00Z',
      closed_at: null,
    }
    const runConfigs = Array.from({ length: 18 }, (_, i) => ({
      id: i === 0 ? 'cfg-0' : null,
      project_id: 'p1',
      name: i === 0 ? 'api' : `cfg-${i}`,
      kind: i % 2 === 0 ? 'service' : 'script',
      command: `uvicorn app:main --port {{PORT}} --num ${i}`,
      cwd_rel: i === 0 ? 'backend' : '',
      env: i === 0 ? { API_SECRET: 'super-secret-value-xyz', APP_ENV: 'dev' } : {},
      env_file: null,
      port_names: i === 0 ? ['PORT'] : [],
      url_template: i === 0 ? 'http://127.0.0.1:{{PORT}}' : null,
      ready_pattern: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      source: i === 0 ? 'project' : 'package_json',
      source_path: i === 0 ? null : 'package.json',
      editable: i === 0,
    }))
    const taskProcesses = [
      {
        id: 'proc-running-123456',
        project_id: 'p1',
        task_id: 't1',
        config_id: 'cfg-0',
        name: 'api',
        kind: 'service',
        command: 'uvicorn app:main --port 41234',
        cwd: '/tmp/wt/proc/backend',
        started_by: 'engineer',
        status: 'running',
        pid: 1234,
        exit_code: null,
        signal: null,
        ports: { PORT: 41234 },
        urls: ['http://127.0.0.1:41234'],
        log_path: '/tmp/logs/t1/api-proc-run.log',
        log_truncated: false,
        started_at: '2026-01-02T00:00:00Z',
        ended_at: null,
      },
      {
        id: 'proc-old-failed-123456',
        project_id: 'p1',
        task_id: 't1',
        config_id: null,
        name: 'old-fail',
        kind: 'script',
        command: 'exit 1',
        cwd: '/tmp/wt/proc',
        started_by: 'user',
        status: 'failed',
        pid: null,
        exit_code: 1,
        signal: null,
        ports: {},
        urls: [],
        log_path: '/tmp/logs/t1/old-fail.log',
        log_truncated: false,
        started_at: '2026-01-01T00:00:00Z',
        ended_at: '2026-01-01T01:00:00Z',
      },
      {
        id: 'proc-new-failed-123456',
        project_id: 'p1',
        task_id: 't1',
        config_id: null,
        name: 'new-fail',
        kind: 'script',
        command: 'npm test',
        cwd: '/tmp/wt/proc',
        started_by: 'builder',
        status: 'failed',
        pid: null,
        exit_code: 2,
        signal: null,
        ports: {},
        urls: [],
        log_path: '/tmp/logs/t1/new-fail.log',
        log_truncated: false,
        started_at: '2026-01-02T02:00:00Z',
        ended_at: '2026-01-02T02:05:00Z',
      },
    ]

    const freshPrompt = buildPrompt({
      project,
      agent,
      task,
      projectMemories: [],
      agentMemories: [],
      recentMessages: [],
      runConfigs,
      taskProcesses,
    })
    assert.match(freshPrompt, /## Local Run Configs & Worktree Processes/)
    assert.match(freshPrompt, /\*\*api\*\* \[service \| project \| cwd: backend \| ports: PORT/)
    assert.match(freshPrompt, /env keys: API_SECRET, APP_ENV/)
    assert.doesNotMatch(freshPrompt, /super-secret-value-xyz/)
    assert.match(freshPrompt, /3 more configs omitted/)
    assert.match(freshPrompt, /http:\/\/127\.0\.0\.1:41234/)
    assert.match(freshPrompt, /\/tmp\/logs\/t1\/api-proc-run\.log/)
    assert.match(freshPrompt, /owlery proc configs/)
    assert.match(freshPrompt, /owlery proc start/)
    assert.match(freshPrompt, /owlery proc logs/)

    const ephemeralPrompt = buildEphemeralStepPrompt({
      project,
      agentName: 'verify',
      task,
      workflowContext: {
        workflowId: 'wf-1',
        workflowName: 'Check',
        stepIndex: 0,
        totalSteps: 1,
        stepAgent: 'verify',
        gate: 'auto',
        loopCount: 0,
        maxLoops: 0,
        stepsSummary: '0. verify [auto] (running)',
      },
      runConfigs,
      taskProcesses,
    })
    assert.match(ephemeralPrompt, /## Local Run Configs & Worktree Processes/)
    assert.doesNotMatch(ephemeralPrompt, /super-secret-value-xyz/)
    assert.match(ephemeralPrompt, /owlery proc logs/)

    const contPrompt = buildContinuationPrompt({
      project,
      agent,
      task,
      projectMemories: [],
      agentMemories: [],
      recentMessages: [],
      lastRunCutoff: '2026-01-02T01:00:00Z',
      runConfigs,
      taskProcesses,
    })
    assert.match(contPrompt, /## Worktree Processes/)
    assert.match(contPrompt, /\*\*api\*\*/)
    assert.match(contPrompt, /\*\*new-fail\*\*/)
    assert.doesNotMatch(contPrompt, /\*\*old-fail\*\*/)
    assert.doesNotMatch(contPrompt, /super-secret-value-xyz/)
    assert.match(contPrompt, /owlery proc configs\|list\|start\|stop\|restart\|logs/)
  })
})
