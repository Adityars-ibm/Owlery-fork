import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import {
  buildContinuationPrompt,
  buildPrompt,
  createBobRunner,
  formatToolActivity,
  parseBobResult,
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
    assert.match(prompt, /Write long specs or research to files/i)
    assert.match(prompt, /wakeup discipline/i)
    assert.match(prompt, /ONLY `@mention` another agent when you genuinely need them to wake up/i)
    assert.match(prompt, /NEVER `@mention` a teammate just to refer to their role, say LGTM\/approved, or when replying to a standalone user request/i)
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
          channel: 'user',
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
          channel: 'agents',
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
    assert.match(prompt, /\[user-board\]/)
    assert.match(prompt, /\[agent-board\]/)
    assert.match(prompt, /## Tools/)
    assert.match(prompt, /--board user\|--board agents/)
    assert.match(prompt, /wakeup discipline/i)
    assert.match(prompt, /ONLY `@mention` another agent when you genuinely need them to wake up/i)
    assert.match(prompt, /NEVER `@mention` a teammate just to refer to their role, say LGTM\/approved, or when replying to a standalone user request/i)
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
        channel: 'user',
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
                stats: { session_costs: 0.01 },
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
      costUsd: 0.04,
      sessionId: 'task-new-99',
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
                stats: { session_costs: 0.01, task_id: 'stale-sess' },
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

    // 1. status: 'success' with session_costs >= max_cost must fail
    const maxCostRes = await runWithPayload({
      type: 'result',
      status: 'success',
      last_message: 'Looks done but hit cost cap',
      stats: { session_costs: 2.0, max_cost: 2.0 },
    })
    assert.equal(maxCostRes.status, 'failed')
    assert.equal(maxCostRes.output, '')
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

  it('createBobRunner emits accumulated onDelta text (even without onActivity) and resets on tool_use/tool_result', async () => {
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
      onDelta: (text) => deltas.push(text),
    })

    assert.equal(res.status, 'completed')
    assert.deepEqual(deltas, [
      'Let me ',
      'Let me check.',
      'Between tools',
      'Final ',
      'Final answer!',
    ])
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
})
