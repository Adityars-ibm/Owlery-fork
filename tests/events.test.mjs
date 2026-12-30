import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDb } from '../server/db.ts'
import { createEventBus, parseMentions } from '../server/events.ts'

function withTempEnv(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-events-test-'))
  const db = createDb(path.join(dir, 'events.sqlite'))
  return Promise.resolve()
    .then(() => fn(db))
    .finally(() => {
      db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeRunner(overrides = {}) {
  return {
    run: async () => ({
      status: 'completed',
      output: 'ok',
      error: null,
      costUsd: 0.01,
      sessionCostUsd: 0.01,
      sessionId: null,
    }),
    runOrchestrator: async () => ({
      status: 'completed',
      output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Noted.' }] }),
      error: null,
      costUsd: 0.005,
      sessionCostUsd: 0.005,
      sessionId: 'orch-default',
    }),
    cancelRun: () => false,
    cancelRunAndWait: async () => false,
    cancelAllRunsAndWait: async () => {},
    getActiveRunIds: () => [],
    ...overrides,
  }
}

describe('server/events.ts', () => {
  it('parseMentions lowercases, deduplicates, and supports slugs', () => {
    assert.deepEqual(parseMentions('No mentions here'), [])
    assert.deepEqual(
      parseMentions('Hey @Builder, ask @qa_team and @builder plus @dev-2!'),
      ['builder', 'qa_team', 'dev-2'],
    )
  })

  it('parseMentions ignores fenced code blocks, inline code, and email addresses', () => {
    const body = [
      'Check `@builder` inline and email alice@builder.com.',
      '```python',
      '@register_source_adapter',
      'def load(): pass',
      '```',
      'Also ping @builder (@Reviewer), and @Lead, plus @BUILDER.',
    ].join('\n')

    assert.deepEqual(parseMentions(body), ['builder', 'reviewer', 'lead'])
    assert.deepEqual(parseMentions('```py\n@only_decorator\n``` `@ignored` bob@example.com'), [])
  })

  it('routes @mentions and event_type subscriptions while skipping paused agents and self-mentions', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Routing', path: '/tmp/routing' })
      const builder = db.createAgent({
        project_id: p.id,
        name: 'builder',
        role_prompt: 'Build',
        subscriptions: ['build-requested'],
      })
      const reviewer = db.createAgent({
        project_id: p.id,
        name: 'reviewer',
        role_prompt: 'Review',
        subscriptions: ['review-requested'],
      })
      db.createAgent({
        project_id: p.id,
        name: 'paused-bot',
        role_prompt: 'Paused',
        subscriptions: ['review-requested'],
        status: 'paused',
      })

      const calls = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        maxHops: 5,
        runner: {
          run: async (input) => {
            calls.push(input.agent.name)
            return { status: 'completed', output: 'ok', error: null, costUsd: 0.01 }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
      })

      // Mentions builder (twice via mention + event) and reviewer via event; skips paused-bot.
      const userMsg = db.createMessage({
        project_id: p.id,
        author_type: 'user',
        author_name: 'user',
        body: '@BUILDER please handle this and @paused-bot ignore',
        event_type: 'review-requested',
        mentions: parseMentions('@BUILDER please handle this and @paused-bot ignore'),
        hop_count: 0,
      })
      bus.dispatchMessage(userMsg)
      await bus.waitForIdle()
      assert.deepEqual(calls.sort(), ['builder', 'reviewer'])

      // Self-mention + self-subscription must not trigger builder.
      calls.length = 0
      const selfMsg = db.createMessage({
        project_id: p.id,
        author_type: 'agent',
        author_name: 'builder',
        body: 'Note to @builder',
        event_type: 'build-requested',
        mentions: ['builder'],
        hop_count: 0,
      })
      assert.equal(bus.dispatchMessage(selfMsg).length, 0)
      await bus.waitForIdle()
      assert.deepEqual(calls, [])

      // Paused agent cannot be woken manually (409).
      db.updateAgent(reviewer.id, { status: 'paused' })
      assert.throws(() => bus.wakeAgent(reviewer.id), (err) => err.statusCode === 409)
      assert.ok(builder.id)
    })
  })

  it('serializes runs per agent (FIFO) while running different agents concurrently', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Conc', path: '/tmp/conc' })
      const alpha = db.createAgent({ project_id: p.id, name: 'alpha', role_prompt: 'Alpha' })
      const beta = db.createAgent({ project_id: p.id, name: 'beta', role_prompt: 'Beta' })

      const alphaEvents = []
      let activeTotal = 0
      let maxActiveTotal = 0

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        maxHops: 5,
        runner: {
          run: async (input) => {
            activeTotal += 1
            maxActiveTotal = Math.max(maxActiveTotal, activeTotal)
            if (input.agent.name === 'alpha') {
              const label = input.prompt.includes('FIRST') ? '1' : '2'
              alphaEvents.push(`start-${label}`)
              await delay(40)
              alphaEvents.push(`end-${label}`)
            } else {
              await delay(40)
            }
            activeTotal -= 1
            return { status: 'completed', output: '', error: null, costUsd: 0 }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
      })

      bus.wakeAgent(alpha.id, 'FIRST task')
      bus.wakeAgent(beta.id, 'Parallel task')
      bus.wakeAgent(alpha.id, 'SECOND task')

      await bus.waitForIdle()

      // Alpha runs strictly FIFO.
      assert.deepEqual(alphaEvents, ['start-1', 'end-1', 'start-2', 'end-2'])
      // Alpha and Beta ran at the same time.
      assert.ok(maxActiveTotal >= 2, `expected concurrent runs across agents, got max ${maxActiveTotal}`)
    })
  })

  it('halts ping-pong loops at maxHops and posts a system notice', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Loop', path: '/tmp/loop' })
      db.createAgent({ project_id: p.id, name: 'ping', role_prompt: 'Ping' })
      db.createAgent({ project_id: p.id, name: 'pong', role_prompt: 'Pong' })

      const events = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        maxHops: 2,
        emit: (ev) => events.push(ev),
        runner: {
          run: async (input) => {
            const reply = input.agent.name === 'ping' ? 'over to @pong' : 'back to @ping'
            return { status: 'completed', output: reply, error: null, costUsd: 0.005 }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
      })

      const startMsg = db.createMessage({
        project_id: p.id,
        author_type: 'user',
        author_name: 'user',
        body: '@ping start',
        mentions: ['ping'],
        hop_count: 0,
      })
      bus.dispatchMessage(startMsg)
      await bus.waitForIdle()

      const runs = db.listRuns(p.id)
      assert.equal(runs.length, 2, 'should execute hop 0 (ping) and hop 1 (pong), then stop at maxHops=2')

      const messages = db.listMessages(p.id)
      const systemNotice = messages.find((m) => m.author_type === 'system')
      assert.ok(systemNotice, 'expected a system loop-guard notice message')
      assert.match(systemNotice.body, /loop guard/i)
      assert.match(systemNotice.body, /2/)
      assert.equal(systemNotice.hop_count, 2)
      assert.ok(events.some((e) => e.type === 'message.created'))
    })
  })

  it('cancels a queued run before it executes', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Cancel', path: '/tmp/cancel' })
      const a = db.createAgent({ project_id: p.id, name: 'worker', role_prompt: 'Work' })

      let releaseFirst
      const firstStarted = new Promise((resolve) => {
        releaseFirst = resolve
      })
      let finishFirst
      const gate = new Promise((resolve) => {
        finishFirst = resolve
      })
      const executed = []

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async (input) => {
            executed.push(input.runId)
            releaseFirst()
            await gate
            return { status: 'completed', output: '', error: null, costUsd: 0 }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
      })

      const r1 = bus.wakeAgent(a.id, 'first')
      const r2 = bus.wakeAgent(a.id, 'second')
      await firstStarted

      const cancelled = bus.cancelRun(r2.id)
      assert.equal(cancelled.status, 'cancelled')
      finishFirst()
      await bus.waitForIdle()

      assert.deepEqual(executed, [r1.id])
      assert.equal(db.getRun(r2.id).status, 'cancelled')
    })
  })

  it('routes @peer replies to agents board, final replies to user board, and resumes saved session', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Channels', path: '/tmp/channels' })
      const alpha = db.createAgent({ project_id: p.id, name: 'alpha', role_prompt: 'Alpha' })
      db.createAgent({ project_id: p.id, name: 'beta', role_prompt: 'Beta' })

      const seenCalls = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        maxHops: 5,
        runner: {
          run: async (input) => {
            seenCalls.push({
              agent: input.agent.name,
              resumeSessionId: input.resumeSessionId ?? null,
              prompt: input.prompt,
              fallbackPrompt: input.fallbackPrompt ?? null,
            })
            if (input.agent.name === 'alpha' && seenCalls.filter((c) => c.agent === 'alpha').length === 1) {
              return {
                status: 'completed',
                output: '@beta please review this diff',
                error: null,
                costUsd: 0.01,
                sessionId: 'sess-alpha-1',
              }
            }
            if (input.agent.name === 'beta') {
              return {
                status: 'completed',
                output: 'All checks pass, ready for user.',
                error: null,
                costUsd: 0.01,
                sessionId: 'sess-beta-1',
              }
            }
            return {
              status: 'completed',
              output: 'Second summary for user.',
              error: null,
              costUsd: 0.01,
              sessionId: 'sess-alpha-1',
            }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
      })

      const start = db.createMessage({
        project_id: p.id,
        author_type: 'user',
        author_name: 'user',
        body: '@alpha start work',
        mentions: ['alpha'],
        hop_count: 0,
      })
      bus.dispatchMessage(start)
      await bus.waitForIdle()

      const msgs = db.listMessages(p.id)
      const alphaReply = msgs.find((m) => m.author_name === 'alpha')
      const betaReply = msgs.find((m) => m.author_name === 'beta')
      assert.equal(alphaReply.channel, 'agents')
      // Triggered from the agents board, so beta's reply stays on the agents board
      assert.equal(betaReply.channel, 'agents')
      assert.equal(db.getAgent(alpha.id).bob_session_id, 'sess-alpha-1')

      // Triggered from the user board with no peer mention -> reply routes to user board
      const userDirect = db.createMessage({
        project_id: p.id,
        channel: 'user',
        author_type: 'user',
        author_name: 'user',
        body: '@beta give a quick user summary',
        mentions: ['beta'],
        hop_count: 0,
      })
      bus.dispatchMessage(userDirect)
      await bus.waitForIdle()
      const betaUserReply = db
        .listMessages(p.id)
        .filter((m) => m.author_name === 'beta')
        .at(-1)
      assert.equal(betaUserReply.channel, 'user')

      // Second run for alpha (manual wake, no trigger) resumes sess-alpha-1 and posts final reply to user board
      bus.wakeAgent(alpha.id, 'Follow-up check')
      await bus.waitForIdle()

      const alphaSecondReply = db
        .listMessages(p.id)
        .filter((m) => m.author_name === 'alpha')
        .at(-1)
      assert.equal(alphaSecondReply.channel, 'user')

      const alphaCalls = seenCalls.filter((c) => c.agent === 'alpha')
      assert.equal(alphaCalls.length, 2)
      assert.equal(alphaCalls[0].resumeSessionId, null)
      assert.equal(alphaCalls[1].resumeSessionId, 'sess-alpha-1')
      assert.match(alphaCalls[1].prompt, /Resumed Session Update/)
      assert.match(alphaCalls[1].fallbackPrompt, /# Agent Identity/)
    })
  })

  it('runs the same agent concurrently across tasks with separate sessions, captures PR URL, and skips done tasks', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'MultiTask', path: '/tmp/multitask' })
      const builder = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const tA = db.createTask({
        project_id: p.id,
        title: 'Task A',
        branch_name: 'owlery/task-a-111111',
        worktree_path: '/tmp/wt-a',
      })
      const tB = db.createTask({
        project_id: p.id,
        title: 'Task B',
        branch_name: 'owlery/task-b-222222',
        worktree_path: '/tmp/wt-b',
      })

      let active = 0
      let maxActive = 0
      const seenTasks = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        maxHops: 5,
        runner: makeRunner({
          run: async (input) => {
            active += 1
            maxActive = Math.max(maxActive, active)
            seenTasks.push({
              taskId: input.task?.id ?? null,
              worktreePath: input.task?.worktree_path ?? null,
            })
            await delay(40)
            active -= 1
            if (input.task?.id === tA.id) {
              return {
                status: 'completed',
                output: 'Opened PR https://github.com/org/repo/pull/42',
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'sess-task-a',
              }
            }
            return {
              status: 'completed',
              output: 'Finished task B',
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'sess-task-b',
            }
          },
        }),
      })

      // Direct @mention dispatch is disabled inside Task Rooms
      const taskMsgA = db.createMessage({
        project_id: p.id,
        task_id: tA.id,
        author_type: 'user',
        author_name: 'user',
        body: '@builder do task A',
        mentions: ['builder'],
        hop_count: 0,
      })
      assert.equal(bus.dispatchMessage(taskMsgA).length, 0)

      bus.wakeAgent(builder.id, 'do task A', tA.id)
      bus.wakeAgent(builder.id, 'do task B', tB.id)
      await bus.waitForIdle()

      // Same agent ran Task A and Task B concurrently
      assert.ok(maxActive >= 2, `expected concurrent task runs for same agent, got max ${maxActive}`)
      assert.deepEqual(
        seenTasks.sort((a, b) => a.worktreePath.localeCompare(b.worktreePath)),
        [
          { taskId: tA.id, worktreePath: '/tmp/wt-a' },
          { taskId: tB.id, worktreePath: '/tmp/wt-b' },
        ],
      )

      // Separate per-(task, agent) sessions persisted; agent-level session untouched
      assert.equal(db.getTaskSession(tA.id, builder.id).bob_session_id, 'sess-task-a')
      assert.equal(db.getTaskSession(tB.id, builder.id).bob_session_id, 'sess-task-b')
      assert.equal(db.getAgent(builder.id).bob_session_id, null)

      // PR URL auto-captured on Task A
      assert.equal(db.getTask(tA.id).pr_url, 'https://github.com/org/repo/pull/42')

      // Worker outputs in Task Rooms post to Agent Chat; Orchestrator reply posts to User Chat
      assert.equal(db.listMessages(p.id, undefined, 'agents', tA.id).length, 1)
      assert.equal(db.listMessages(p.id, undefined, 'agents', tB.id).length, 1)

      // Completed tasks reject wakeAgent and skip dispatch
      db.updateTask(tA.id, { status: 'done', closed_at: new Date().toISOString() })
      const callsBefore = seenTasks.length
      const closedMsg = db.createMessage({
        project_id: p.id,
        task_id: tA.id,
        author_type: 'user',
        author_name: 'user',
        body: '@builder one more thing',
        mentions: ['builder'],
        hop_count: 0,
      })
      assert.equal(bus.dispatchMessage(closedMsg).length, 0)
      assert.throws(() => bus.wakeAgent(builder.id, 'late', tA.id), (err) => err.statusCode === 409)
      await bus.waitForIdle()
      assert.equal(seenTasks.length, callsBefore)
    })
  })

  it('posts a non-dispatching system notice on the agents board when a Task Room run fails', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'FailNotice', path: '/tmp/failnotice' })
      const researcher = db.createAgent({ project_id: p.id, name: 'researcher', role_prompt: 'Research' })
      const task = db.createTask({ project_id: p.id, title: 'Investigate' })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => ({
            status: 'failed',
            output: '',
            error: 'Bob run did not complete (status: max_cost_exceeded)',
            costUsd: 1.0,
            sessionCostUsd: 1.0,
            sessionId: null,
          }),
        }),
      })

      bus.wakeAgent(researcher.id, 'check logs', task.id)
      await bus.waitForIdle()

      const msgs = db.listMessages(p.id, undefined, 'agents', task.id)
      const notice = msgs.find((m) => m.author_type === 'system')
      assert.ok(notice, 'expected system failure notice on agents board')
      assert.match(notice.body, /Run failed for @researcher/)
      assert.match(notice.body, /max_cost_exceeded/)
      assert.deepEqual(notice.mentions, [])
      // Worker failure is captured in task_memories
      const mem = db.getTaskMemoryByKey(task.id, 'worker:researcher:latest')
      assert.ok(mem)
      assert.match(mem.content, /Status: failed — Bob run did not complete/)
    })
  })

  it('filters resumed run recent messages to delta after prior completed run', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Delta', path: '/tmp/delta' })
      const a = db.createAgent({ project_id: p.id, name: 'researcher', role_prompt: 'Research' })

      const prompts = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async (input) => {
            prompts.push(input.prompt)
            return {
              status: 'completed',
              output: prompts.length === 1 ? 'First reply' : '',
              error: null,
              costUsd: 0.01,
              sessionId: 'sess-delta-1',
            }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
      })

      db.createMessage({
        project_id: p.id,
        author_type: 'user',
        author_name: 'user',
        body: 'Old message before first run',
        hop_count: 0,
      })

      bus.wakeAgent(a.id, 'Run 1')
      await bus.waitForIdle()
      await delay(10)

      db.createMessage({
        project_id: p.id,
        author_type: 'user',
        author_name: 'user',
        body: 'Fresh message after first run',
        hop_count: 0,
      })

      bus.wakeAgent(a.id, 'Run 2')
      await bus.waitForIdle()

      assert.equal(prompts.length, 2)
      assert.match(prompts[0], /Old message before first run/)
      assert.doesNotMatch(prompts[1], /Old message before first run/)
      assert.match(prompts[1], /Fresh message after first run/)
    })
  })

  it('emits run.activity SSE events forwarded from runner onActivity', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Activity', path: '/tmp/activity' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Stream activity' })

      const emitted = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => emitted.push(ev),
        runner: makeRunner({
          run: async (input) => {
            input.onActivity?.('Reading index.ts')
            return {
              status: 'completed',
              output: 'Done',
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'sess-act-1',
            }
          },
        }),
      })

      const run = bus.wakeAgent(a.id, 'Do something', task.id)
      await bus.waitForIdle()

      const actEvent = emitted.find((e) => e.type === 'run.activity')
      assert.ok(actEvent, 'expected run.activity SSE event')
      assert.equal(actEvent.projectId, p.id)
      assert.deepEqual(actEvent.payload, {
        runId: run.id,
        taskId: task.id,
        agentId: a.id,
        agentName: 'builder',
        activity: 'Reading index.ts',
      })
    })
  })

  it('emits run.delta SSE events forwarded from runner onDelta', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'DeltaSse', path: '/tmp/deltasse' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Stream delta' })

      const emitted = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => emitted.push(ev),
        runner: makeRunner({
          run: async (input) => {
            input.onDelta?.('Hello ')
            input.onDelta?.('Hello world')
            return {
              status: 'completed',
              output: 'Hello world',
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'sess-delta-sse',
            }
          },
        }),
      })

      const run = bus.wakeAgent(a.id, 'Say hi', task.id)
      await bus.waitForIdle()

      const deltaEvents = emitted.filter((e) => e.type === 'run.delta')
      assert.equal(deltaEvents.length, 2)
      assert.equal(deltaEvents[0].projectId, p.id)
      assert.deepEqual(deltaEvents[1].payload, {
        runId: run.id,
        taskId: task.id,
        agentId: a.id,
        agentName: 'builder',
        text: 'Hello world',
        delta: 'world',
      })
    })
  })

  it('skips duplicate final user post and excludes already-notified peers from double-wakeup', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Dedup', path: '/tmp/dedup' })
      const alpha = db.createAgent({ project_id: p.id, name: 'alpha', role_prompt: 'Alpha' })
      db.createAgent({ project_id: p.id, name: 'beta', role_prompt: 'Beta' })
      db.createAgent({ project_id: p.id, name: 'gamma', role_prompt: 'Gamma' })

      const wokenAgents = []
      let alphaRuns = 0
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        maxHops: 5,
        runner: {
          run: async (input) => {
            wokenAgents.push(input.agent.name)
            if (input.agent.name === 'alpha') {
              alphaRuns += 1
              if (alphaRuns === 1) {
                // Simulate `owlery post "Final summary\nline 2" --board user` during run
                db.createMessage({
                  project_id: p.id,
                  channel: 'user',
                  author_type: 'agent',
                  author_name: 'alpha',
                  body: 'Final summary\nline 2',
                  mentions: [],
                  hop_count: 1,
                })
                return {
                  status: 'completed',
                  output: '  Final   summary line 2  ',
                  error: null,
                  costUsd: 0.01,
                }
              }
              if (alphaRuns === 2) {
                // Simulate `owlery post "@beta check this" --board agents` during run
                const handoff = db.createMessage({
                  project_id: p.id,
                  channel: 'agents',
                  author_type: 'agent',
                  author_name: 'alpha',
                  body: '@beta check this',
                  mentions: parseMentions('@beta check this'),
                  hop_count: 1,
                })
                bus.dispatchMessage(handoff)
                // Final reply mentions both already-notified @beta and new @gamma
                return {
                  status: 'completed',
                  output: 'Handed off to @beta and also alerting @gamma',
                  error: null,
                  costUsd: 0.01,
                }
              }
              // Run 3: simulate `owlery ask` creating an approval with identical brief
              db.createApproval({
                project_id: p.id,
                agent_id: alpha.id,
                agent_name: 'alpha',
                title: 'Cache plan',
                brief: 'Use Redis with 5m TTL.',
              })
              return {
                status: 'completed',
                output: 'Use Redis with 5m TTL.',
                error: null,
                costUsd: 0.01,
              }
            }
            return { status: 'completed', output: 'done', error: null, costUsd: 0.01 }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
      })

      // 1. Duplicate user board post skipped
      bus.wakeAgent(alpha.id, 'Produce summary')
      await bus.waitForIdle()
      const userMsgsAfter1 = db.listMessages(p.id, undefined, 'user')
      assert.equal(userMsgsAfter1.length, 1, 'should not duplicate user message already posted during run')

      // 2. Already-notified @beta is excluded from second wakeup, while @gamma still wakes once
      wokenAgents.length = 0
      bus.wakeAgent(alpha.id, 'Hand off')
      await bus.waitForIdle()
      assert.equal(wokenAgents.filter((n) => n === 'beta').length, 1, 'beta should only wake once')
      assert.equal(wokenAgents.filter((n) => n === 'gamma').length, 1, 'gamma should still wake once')

      // 3. Final reply matching approval brief is skipped
      const userCountBefore3 = db.listMessages(p.id, undefined, 'user').length
      bus.wakeAgent(alpha.id, 'Submit approval')
      await bus.waitForIdle()
      assert.equal(db.listMessages(p.id, undefined, 'user').length, userCountBefore3)
    })
  })

  it('retryRun requeues triggered and manual runs and enforces 404/409 guards', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Retry', path: '/tmp/retry' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Retryable task' })

      const seenPrompts = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            seenPrompts.push(input.prompt)
            return {
              status: seenPrompts.length === 1 ? 'failed' : 'completed',
              output: seenPrompts.length === 1 ? '' : 'Retried OK',
              error: seenPrompts.length === 1 ? 'boom' : null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: null,
            }
          },
        }),
      })

      // 404 for unknown run
      assert.throws(() => bus.retryRun('nonexistent'), (err) => err.statusCode === 404)

      // Retrying a failed orchestrator run restores its notices and schedules a new orchestrator turn
      const notice = db.enqueueOrchestratorNotice({
        project_id: p.id,
        task_id: task.id,
        kind: 'user_message',
        payload: { body: 'retry me' },
      })
      db.markOrchestratorNoticesConsumed([notice.id])
      const orchRun = db.createRun({
        project_id: p.id,
        task_id: task.id,
        agent_id: null,
        actor_type: 'orchestrator',
        actor_name: 'orchestrator',
        status: 'failed',
        prompt: 'decide',
        notice_ids_json: JSON.stringify([notice.id]),
      })
      const retriedOrch = bus.retryRun(orchRun.id)
      await bus.waitForIdle()
      assert.equal(retriedOrch.actor_type, 'orchestrator')
      assert.equal(db.listUnconsumedOrchestratorNotices(task.id).length, 0)

      // Retry manual wake preserves original prompt override (not double-wrapped)
      const manualRun = bus.wakeAgent(a.id, 'CUSTOM_MANUAL_PROMPT', task.id)
      await bus.waitForIdle()
      const manualRetry = bus.retryRun(manualRun.id)
      assert.notEqual(manualRetry.id, manualRun.id)
      assert.equal(manualRetry.task_id, task.id)
      assert.equal(manualRetry.trigger_message_id, null)
      await bus.waitForIdle()
      assert.equal(seenPrompts[1].match(/CUSTOM_MANUAL_PROMPT/g)?.length, 1)
      assert.equal(seenPrompts[1].match(/# Agent Identity/g)?.length, 1)

      // Retry triggered Project Room run preserves trigger_message_id
      const trigger = db.createMessage({
        project_id: p.id,
        task_id: null,
        author_type: 'user',
        author_name: 'user',
        body: '@builder fix flaky test',
        mentions: ['builder'],
        hop_count: 0,
      })
      const [triggeredRun] = bus.dispatchMessage(trigger)
      await bus.waitForIdle()
      const triggeredRetry = bus.retryRun(triggeredRun.id)
      assert.equal(triggeredRetry.trigger_message_id, trigger.id)
      await bus.waitForIdle()

      // 409 when agent is paused
      db.updateAgent(a.id, { status: 'paused' })
      assert.throws(() => bus.retryRun(manualRun.id), (err) => err.statusCode === 409)

      // 409 when task is done
      db.updateAgent(a.id, { status: 'idle' })
      db.updateTask(task.id, { status: 'done', closed_at: new Date().toISOString() })
      assert.throws(() => bus.retryRun(manualRun.id), (err) => err.statusCode === 409)
    })
  })

  it('batch-drains FIFO orchestrator_notices, suppresses run.delta, and extracts ## Report into task_memories', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'BatchDrain', path: '/tmp/batch' })
      db.createAgent({ project_id: p.id, name: 'researcher', role_prompt: 'Research' })
      const task = db.createTask({ project_id: p.id, title: 'Batch test' })

      const emitted = []
      const orchPrompts = []
      let releaseFirstOrch
      const firstOrchStarted = new Promise((resolve) => {
        releaseFirstOrch = resolve
      })
      let allowFirstOrchFinish
      const firstOrchGate = new Promise((resolve) => {
        allowFirstOrchFinish = resolve
      })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => emitted.push(ev),
        runner: makeRunner({
          run: async () => ({
            status: 'completed',
            output: 'Lots of details\n\n## Report\nFound root cause in auth.ts\n\n## Notes\nExtra ignored',
            error: null,
            costUsd: 0.02,
            sessionCostUsd: 0.02,
            sessionId: 'r-sess',
          }),
          runOrchestrator: async (input) => {
            orchPrompts.push(input.prompt)
            input.onActivity?.('Thinking…')
            if (orchPrompts.length === 1) {
              releaseFirstOrch()
              await firstOrchGate
            }
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [
                  { type: 'update_task_memory', key: 'status', content: `turn-${orchPrompts.length}` },
                  { type: 'reply_user', message: `Ack ${orchPrompts.length}` },
                ],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'orch-batch',
            }
          },
        }),
      })

      // First notice starts Orchestrator turn 1
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'first-msg' }, { resetConsecutiveWakes: true })
      await firstOrchStarted

      // While turn 1 is in flight, enqueue two more notices (should batch-drain together on turn 2)
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'second-msg' })
      bus.enqueueTaskOrchestratorNotice(task.id, 'worker_finished', { agent: 'researcher', runId: 'r-123', summary: 'done' })
      allowFirstOrchFinish()
      await bus.waitForIdle()

      assert.equal(orchPrompts.length, 2)
      assert.match(orchPrompts[0], /first-msg/)
      const idx2 = orchPrompts[1].indexOf('second-msg')
      const idx3 = orchPrompts[1].indexOf('r-123')
      assert.ok(idx2 >= 0 && idx3 > idx2, 'expected chronological FIFO batch in turn 2')

      // All notices consumed
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(task.id), [])
      // No run.delta emitted for orchestrator; run.activity has agentId: null
      assert.equal(emitted.some((e) => e.type === 'run.delta'), false)
      const act = emitted.find((e) => e.type === 'run.activity')
      assert.ok(act)
      assert.equal(act.payload.agentId, null)
      assert.equal(act.payload.agentName, 'orchestrator')

      // Also verify ## Report extraction when worker runs
      const researcher = db.getAgentByName(p.id, 'researcher')
      bus.wakeAgent(researcher.id, 'Check auth', task.id)
      await bus.waitForIdle()
      const mem = db.getTaskMemoryByKey(task.id, 'worker:researcher:latest')
      assert.ok(mem)
      assert.match(mem.content, /Found root cause in auth\.ts/)
      assert.doesNotMatch(mem.content, /Extra ignored/)
      assert.equal(db.listMessages(p.id, undefined, 'agents', task.id).length, 1)
    })
  })

  it('handles parallel budget reservation and pauses with deduplicated guardrail_budget before side effects', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'BudgetRes', path: '/tmp/budgetres' })
      db.createAgent({ project_id: p.id, name: 'researcher', role_prompt: 'Research' })
      db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({ project_id: p.id, title: 'Parallel budget', max_cost_usd: 10.0 })

      const seenWorkerCaps = []
      let releaseWorkers
      const workersGate = new Promise((resolve) => {
        releaseWorkers = resolve
      })
      let startedCount = 0
      let bothStarted
      const bothReady = new Promise((resolve) => {
        bothStarted = resolve
      })
      let orchTurn = 0

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            seenWorkerCaps.push({ agent: input.agent.name, cap: input.effectiveRunCapUsd })
            startedCount += 1
            if (startedCount === 2) bothStarted()
            await workersGate
            return {
              status: 'completed',
              output: 'ok',
              error: null,
              costUsd: 1.0,
              sessionCostUsd: 1.0,
              sessionId: `sess-${input.agent.name}`,
            }
          },
          runOrchestrator: async () => {
            orchTurn += 1
            if (orchTurn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [
                    { type: 'delegate', agent: 'researcher', prompt: 'Investigate A' },
                    { type: 'delegate', agent: 'reviewer', prompt: 'Investigate B' },
                  ],
                }),
                error: null,
                costUsd: 0.0,
                sessionCostUsd: 0.0,
                sessionId: 'orch-b',
              }
            }
            if (orchTurn === 2) {
              // Request explicit total exceeding remaining budget alongside reply_user (side effect must be skipped)
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [
                    { type: 'reply_user', message: 'SHOULD_NOT_POST' },
                    { type: 'delegate', agent: 'researcher', prompt: 'Huge', max_cost_usd: 99 },
                  ],
                }),
                error: null,
                costUsd: 0.0,
                sessionCostUsd: 0.0,
                sessionId: 'orch-b',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Done.' }] }),
              error: null,
              costUsd: 0.0,
              sessionCostUsd: 0.0,
              sessionId: 'orch-b',
            }
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'fan out' })
      await bothReady

      // Unpriced parallel delegates split available ($10) as $5 each; total reserved is $10
      assert.equal(bus.getReservedTaskCost(task.id), 10)
      assert.deepEqual(
        seenWorkerCaps.sort((a, b) => a.agent.localeCompare(b.agent)),
        [
          { agent: 'researcher', cap: 5 },
          { agent: 'reviewer', cap: 5 },
        ],
      )

      releaseWorkers()
      await bus.waitForIdle()
      // Reservations released in finally
      assert.equal(bus.getReservedTaskCost(task.id), 0)

      // Oversized batch request executes non-delegating reply_user, triggers guardrail_budget, and saves deferred_delegations
      const approvals = db.listApprovals(p.id, 'pending')
      assert.equal(approvals.length, 1)
      assert.equal(approvals[0].kind, 'guardrail_budget')
      assert.equal(
        db.listMessages(p.id, undefined, 'user', task.id).some((m) => m.body.includes('SHOULD_NOT_POST')),
        true,
      )
      const savedPayload = JSON.parse(approvals[0].payload_json || '{}')
      assert.equal(savedPayload.deferred_delegations?.length, 1)
      assert.equal(savedPayload.deferred_delegations[0].agent, 'researcher')
      assert.equal(savedPayload.deferred_delegations[0].prompt, 'Huge')
    })
  })

  it('awaits async cancel before replacement delegate and skips worker_finished/memory overwrite for cancelled run', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'AsyncCancel', path: '/tmp/asynccancel' })
      const builder = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Steer mid-run' })

      const events = []
      let firstRunStarted
      const firstReady = new Promise((resolve) => {
        firstRunStarted = resolve
      })
      let releaseFirstCancel
      const cancelExitGate = new Promise((resolve) => {
        releaseFirstCancel = resolve
      })
      let runCount = 0

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            runCount += 1
            if (runCount === 1) {
              events.push('run1-start')
              firstRunStarted()
              await cancelExitGate
              events.push('run1-exit')
              return {
                status: 'cancelled',
                output: '',
                error: null,
                costUsd: 0.12,
                sessionCostUsd: 0.12,
                sessionId: 'b-1',
              }
            }
            events.push('run2-start')
            return {
              status: 'completed',
              output: 'Switched to Postgres\n\n## Report\nUsed Postgres',
              error: null,
              costUsd: 0.05,
              sessionCostUsd: 0.17,
              sessionId: 'b-1',
            }
          },
          cancelRunAndWait: async () => {
            events.push('cancel-wait-start')
            setTimeout(() => releaseFirstCancel(), 20)
            await cancelExitGate
            events.push('cancel-wait-done')
            return true
          },
          runOrchestrator: async (input) => {
            if (input.prompt.includes('Use Postgres')) {
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [
                    { type: 'cancel', agent: 'builder', reason: 'switch to Postgres' },
                    { type: 'delegate', agent: 'builder', prompt: 'Use Postgres instead' },
                  ],
                }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-c',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Switched!' }] }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.02,
              sessionId: 'orch-c',
            }
          },
        }),
      })

      const run1 = bus.wakeAgent(builder.id, 'Use SQLite', task.id)
      await firstReady

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'Use Postgres' })
      await bus.waitForIdle()

      // cancelRunAndWait completed before run2 started
      assert.ok(events.indexOf('cancel-wait-done') < events.indexOf('run2-start'))
      // Cancelled run still recorded incurred incremental cost
      assert.equal(db.getRun(run1.id).cost_usd, 0.12)
      assert.equal(db.getRun(run1.id).status, 'cancelled')
      // Only run2's report is in task_memories
      assert.match(db.getTaskMemoryByKey(task.id, 'worker:builder:latest').content, /Used Postgres/)
    })
  })

  it('repairs invalid orchestrator JSON in-session and falls back to fresh session without double-incrementing wakes', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'JsonRepair', path: '/tmp/jsonrepair' })
      const task = db.createTask({
        project_id: p.id,
        title: 'Repair test',
        orchestrator_session_id: 'orch-old',
      })

      const resumeIds = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async (input) => {
            resumeIds.push(input.resumeSessionId ?? null)
            if (resumeIds.length === 1) {
              return { status: 'completed', output: 'not json', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: 'orch-old' }
            }
            if (resumeIds.length === 2) {
              return { status: 'completed', output: '{"actions":[{"type":"bad"}]}', error: null, costUsd: 0.01, sessionCostUsd: 0.02, sessionId: 'orch-old' }
            }
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Fresh fallback worked' }] }),
              error: null,
              costUsd: 0.02,
              sessionCostUsd: 0.02,
              sessionId: 'orch-new',
            }
          },
        }),
      })

      // Automated wake should increment consecutive_wakes exactly once despite 3 attempts
      bus.enqueueTaskOrchestratorNotice(task.id, 'worker_finished', { agent: 'researcher', runId: 'r-x' })
      await bus.waitForIdle()

      assert.deepEqual(resumeIds, ['orch-old', 'orch-old', null])
      const orchRuns = db.listRuns(p.id, task.id).filter((r) => r.actor_type === 'orchestrator')
      assert.equal(orchRuns.length, 1)
      assert.equal(orchRuns[0].status, 'completed')
      assert.ok(Math.abs(orchRuns[0].cost_usd - 0.04) < 1e-9)
      assert.equal(db.getTask(task.id).orchestrator_session_id, 'orch-new')
      assert.equal(db.getTask(task.id).consecutive_wakes, 1)
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(task.id), [])
    })
  })

  it('deduplicates guardrail_wakes approvals, pauses without consuming notices, and stays paused when rejected', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'WakeGuard', path: '/tmp/wakeguard' })
      const task = db.createTask({
        project_id: p.id,
        title: 'Looping task',
        max_consecutive_wakes: 2,
        consecutive_wakes: 2,
      })

      let orchCalls = 0
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async () => {
            orchCalls += 1
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'resumed' }] }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'orch-wg',
            }
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'worker_finished', { agent: 'builder', runId: 'r1' })
      await bus.waitForIdle()
      bus.enqueueTaskOrchestratorNotice(task.id, 'worker_finished', { agent: 'builder', runId: 'r2' })
      await bus.waitForIdle()

      assert.equal(orchCalls, 0)
      const pending = db.listApprovals(p.id, 'pending')
      assert.equal(pending.length, 1)
      assert.equal(pending[0].kind, 'guardrail_wakes')
      assert.equal(db.listUnconsumedOrchestratorNotices(task.id).length, 2)

      // Rejecting keeps dispatch paused without waking Orchestrator
      db.decideApproval(pending[0].id, { status: 'rejected', decision_note: 'Stop looping' })
      await bus.waitForIdle()
      assert.equal(orchCalls, 0)

      // Approving/resetting wakes via user_message drains pending notices and resets counter
      bus.enqueueTaskOrchestratorNotice(task.id, 'approval_decided', { status: 'approved' }, { resetConsecutiveWakes: true })
      await bus.waitForIdle()
      assert.equal(orchCalls, 1)
      assert.equal(db.getTask(task.id).consecutive_wakes, 0)
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(task.id), [])
    })
  })

  it('tracks task_sessions.cumulative_cost_usd and rotates session on $0 max-cost abort', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'CostTrack', path: '/tmp/costtrack' })
      const builder = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Incremental cost' })

      let call = 0
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            call += 1
            if (call === 1) {
              return { status: 'completed', output: 'step 1', error: null, costUsd: 0.75, sessionCostUsd: 0.75, sessionId: 'b-sess' }
            }
            if (call === 2) {
              assert.equal(input.resumeCumulativeCostUsd, 0.75)
              return { status: 'completed', output: 'step 2', error: null, costUsd: 0.5, sessionCostUsd: 1.25, sessionId: 'b-sess' }
            }
            return {
              status: 'failed',
              output: '',
              error: 'likely hit cumulative --max-cost on resumed session',
              costUsd: 0,
              sessionCostUsd: 1.25,
              sessionId: null,
            }
          },
        }),
      })

      bus.wakeAgent(builder.id, 'step 1', task.id)
      await bus.waitForIdle()
      bus.wakeAgent(builder.id, 'step 2', task.id)
      await bus.waitForIdle()

      assert.equal(db.getTaskSession(task.id, builder.id).cumulative_cost_usd, 1.25)
      const workerRuns = db.listRuns(p.id, task.id).filter((r) => r.actor_type === 'agent')
      assert.ok(Math.abs(workerRuns.reduce((s, r) => s + r.cost_usd, 0) - 1.25) < 1e-9)

      // $0 max-cost abort rotates (deletes) the worker session
      bus.wakeAgent(builder.id, 'step 3', task.id)
      await bus.waitForIdle()
      assert.equal(db.getTaskSession(task.id, builder.id), null)
    })
  })

  it('reconciles stale running runs, waiting_orchestrator workflows, and pending notices on startup', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'StartupRec', path: '/tmp/startuprec' })
      const task = db.createTask({ project_id: p.id, title: 'Recovered task' })

      const staleRun = db.createRun({
        project_id: p.id,
        task_id: task.id,
        agent_id: null,
        actor_type: 'orchestrator',
        status: 'running',
        prompt: 'stale',
      })
      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Recover Flow',
        status: 'waiting_orchestrator',
        current_step_index: 0,
        steps: [{ agent: 'reviewer', gate: 'orchestrator', status: 'waiting_orchestrator', attempts: 1 }],
      })

      let orchPrompt = ''
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async (input) => {
            orchPrompt = input.prompt
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'workflow_complete', summary: 'Recovered and completed' }] }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'orch-rec',
            }
          },
        }),
      })

      await bus.waitForIdle()
      assert.equal(db.getRun(staleRun.id).status, 'failed')
      assert.match(orchPrompt, /workflow_gate/)
      assert.match(orchPrompt, /Recovered after server restart/)
      assert.equal(db.getTaskWorkflowById(wf.id).status, 'completed')
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(task.id), [])
    })
  })

  it('recovers cleanly when runner.run throws (fails run, releases budget, clears active state, resets agent, pauses workflow)', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'ThrowWorker', path: '/tmp/throwworker' })
      const builder = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({ project_id: p.id, title: 'Throwing step', max_cost_usd: 5.0 })
      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Throw Flow',
        steps: [{ agent: 'reviewer', gate: 'auto' }],
      })

      const emitted = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => emitted.push(ev),
        runner: makeRunner({
          run: async () => {
            throw new Error('spawn ENOENT boom')
          },
        }),
      })

      bus.startTaskWorkflow(task.id)
      await bus.waitForIdle()

      const runs = db.listRuns(p.id, task.id)
      assert.equal(runs.length, 1)
      assert.equal(runs[0].status, 'failed')
      assert.match(runs[0].error ?? '', /spawn ENOENT boom/)
      assert.equal(bus.getReservedTaskCost(task.id), 0)
      assert.equal(bus.getActiveRunIdForAgent(builder.id, task.id), null)
      assert.equal(db.getAgent(builder.id).status, 'idle')

      const afterWf = db.getTaskWorkflowById(wf.id)
      assert.equal(afterWf.status, 'paused')
      assert.equal(afterWf.steps[0].status, 'failed')
      assert.match(afterWf.last_error ?? '', /spawn ENOENT boom/)
      assert.ok(emitted.some((e) => e.type === 'task_workflow.updated' && e.payload?.status === 'paused'))
    })
  })

  it('resets agent.status to idle when a queued follow-up run is skipped after cancellation', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'SkipIdle', path: '/tmp/skipidle' })
      const agent = db.createAgent({ project_id: p.id, name: 'worker', role_prompt: 'Work' })

      let firstStarted
      const firstStartedPromise = new Promise((r) => { firstStarted = r })
      let releaseFirst
      const firstGate = new Promise((r) => { releaseFirst = r })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => {
            firstStarted()
            await firstGate
            return { status: 'completed', output: 'done', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
          },
        }),
      })

      bus.wakeAgent(agent.id, 'Run 1')
      const run2 = bus.wakeAgent(agent.id, 'Run 2')
      await firstStartedPromise
      assert.equal(db.getAgent(agent.id).status, 'running')

      // Simulate DB run cancelled without removing queue entry directly (tests drainLaneQueue skip path)
      db.updateRun(run2.id, { status: 'cancelled', finished_at: new Date().toISOString() })
      releaseFirst()
      await bus.waitForIdle()

      assert.equal(db.getAgent(agent.id).status, 'idle')
    })
  })

  it('handles orphan cancelRun on running and queued workflow step runs', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'OrphanCancel', path: '/tmp/orphancancel' })
      const agent = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({ project_id: p.id, title: 'Orphaned task' })
      const orphanRun = db.createRun({
        project_id: p.id,
        task_id: task.id,
        agent_id: agent.id,
        actor_type: 'agent',
        actor_name: 'reviewer',
        status: 'running',
        prompt: 'stuck',
      })
      db.updateAgent(agent.id, { status: 'running' })
      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Orphan Flow',
        status: 'running',
        current_step_index: 0,
        steps: [{ agent: 'reviewer', gate: 'auto', status: 'running', run_id: orphanRun.id, attempts: 1 }],
      })

      const emitted = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => emitted.push(ev),
        runner: makeRunner({ cancelRun: () => false }),
      })

      // Startup already reconciled orphanRun, so create a fresh orphan after bus creation to simulate in-flight orphan
      const liveOrphan = db.createRun({
        project_id: p.id,
        task_id: task.id,
        agent_id: agent.id,
        actor_type: 'agent',
        actor_name: 'reviewer',
        status: 'running',
        prompt: 'stuck-live',
      })
      db.updateAgent(agent.id, { status: 'running' })
      db.updateTaskWorkflow(wf.id, {
        status: 'running',
        current_step_index: 0,
        steps: [{ agent: 'reviewer', gate: 'auto', status: 'running', run_id: liveOrphan.id, attempts: 1 }],
      })

      const cancelled = bus.cancelRun(liveOrphan.id)
      assert.equal(cancelled.status, 'cancelled')
      assert.ok(cancelled.finished_at)
      assert.equal(db.getAgent(agent.id).status, 'idle')
      const afterWf = db.getTaskWorkflowById(wf.id)
      assert.equal(afterWf.status, 'paused')
      assert.equal(afterWf.last_error, 'Step run cancelled')
      assert.ok(emitted.some((e) => e.type === 'run.updated' && e.payload?.id === liveOrphan.id && e.payload?.status === 'cancelled'))
      assert.ok(emitted.some((e) => e.type === 'task_workflow.updated' && e.payload?.status === 'paused'))

      // Also verify cancelling a queued workflow step run pauses the workflow
      const queuedRun = db.createRun({
        project_id: p.id,
        task_id: task.id,
        agent_id: agent.id,
        actor_type: 'agent',
        actor_name: 'reviewer',
        status: 'queued',
        prompt: 'queued-step',
      })
      db.updateTaskWorkflow(wf.id, {
        status: 'running',
        current_step_index: 0,
        steps: [{ agent: 'reviewer', gate: 'auto', status: 'running', run_id: queuedRun.id, attempts: 2 }],
      })
      const cancelledQueued = bus.cancelRun(queuedRun.id)
      assert.equal(cancelledQueued.status, 'cancelled')
      const afterQueuedWf = db.getTaskWorkflowById(wf.id)
      assert.equal(afterQueuedWf.status, 'paused')
      assert.equal(afterQueuedWf.last_error, 'Step run cancelled')
    })
  })

  it('handles attempt2/attempt3 cancellation cleanly and skips actions when task completes during orchestrator turn', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'OrchCancel', path: '/tmp/orchcancel' })
      const task = db.createTask({ project_id: p.id, title: 'Repair cancel' })

      let attempt = 0
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async () => {
            attempt += 1
            if (attempt === 1) {
              return { status: 'completed', output: 'invalid json', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: 'o1' }
            }
            if (attempt === 2) {
              return { status: 'cancelled', output: '', error: null, costUsd: 0.01, sessionCostUsd: 0.02, sessionId: 'o1' }
            }
            // Task 2: mark task done mid-turn before returning reply_user
            db.updateTask(task.id, { status: 'done', closed_at: new Date().toISOString() })
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'SHOULD_NOT_POST_AFTER_DONE' }] }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'o1',
            }
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'hi' })
      await bus.waitForIdle()
      const runs1 = db.listRuns(p.id, task.id).filter((r) => r.actor_type === 'orchestrator')
      assert.equal(runs1.length, 1)
      assert.equal(runs1[0].status, 'cancelled')
      assert.equal(
        db.listMessages(p.id, undefined, 'user', task.id).some((m) => m.body.includes('Orchestrator paused due to error')),
        false,
      )

      // Now task transitions to done mid-turn
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'second' })
      await bus.waitForIdle()
      assert.equal(
        db.listMessages(p.id, undefined, 'user', task.id).some((m) => m.body.includes('SHOULD_NOT_POST_AFTER_DONE')),
        false,
      )
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(task.id), [])
    })
  })

  it('recovers when runner.runOrchestrator throws and marks run failed while consuming notices', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'OrchThrow', path: '/tmp/orchthrow' })
      const task = db.createTask({ project_id: p.id, title: 'Orch throw' })
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async () => {
            throw new Error('orchestrator exploded')
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'boom' })
      await bus.waitForIdle()

      const orchRuns = db.listRuns(p.id, task.id).filter((r) => r.actor_type === 'orchestrator')
      assert.equal(orchRuns.length, 1)
      assert.equal(orchRuns[0].status, 'failed')
      assert.match(orchRuns[0].error ?? '', /orchestrator exploded/)
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(task.id), [])
    })
  })

  it('supports cancelTaskRuns, cancelAgentRuns, and shutdown', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'LifecycleCancel', path: '/tmp/lifecyclecancel' })
      const alpha = db.createAgent({ project_id: p.id, name: 'alpha', role_prompt: 'Alpha' })
      const beta = db.createAgent({ project_id: p.id, name: 'beta', role_prompt: 'Beta' })
      const t1 = db.createTask({ project_id: p.id, title: 'Task 1', max_cost_usd: 10 })
      const t2 = db.createTask({ project_id: p.id, title: 'Task 2' })
      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: t1.id,
        name: 'T1 Flow',
        steps: [{ agent: 'alpha', gate: 'auto' }],
      })

      let allCancelledCalled = false
      const cancelledIds = []
      const resolvers = new Map()

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            await new Promise((resolve) => {
              resolvers.set(input.runId, resolve)
            })
            return { status: 'cancelled', output: '', error: 'cancelled', costUsd: 0, sessionCostUsd: 0, sessionId: null }
          },
          cancelRunAndWait: async (runId) => {
            cancelledIds.push(runId)
            const fn = resolvers.get(runId)
            if (fn) {
              resolvers.delete(runId)
              fn()
            }
            return true
          },
          cancelAllRunsAndWait: async () => {
            allCancelledCalled = true
            for (const fn of resolvers.values()) fn()
            resolvers.clear()
          },
        }),
      })

      // 1. cancelTaskRuns cancels active + queued runs and active workflow for t1
      bus.startTaskWorkflow(t1.id)
      const q1 = bus.wakeAgent(alpha.id, 'queued on t1', t1.id)
      await delay(20)
      await bus.cancelTaskRuns(t1.id)
      await bus.waitForIdle()
      assert.equal(db.getRun(q1.id).status, 'cancelled')
      assert.equal(db.getTaskWorkflowById(wf.id).status, 'cancelled')
      assert.equal(bus.getReservedTaskCost(t1.id), 0)
      assert.equal(db.getAgent(alpha.id).status, 'idle')

      // 2. cancelAgentRuns cancels active + queued runs for beta
      const b1 = bus.wakeAgent(beta.id, 'active beta', t2.id)
      const b2 = bus.wakeAgent(beta.id, 'queued beta', t2.id)
      await delay(20)
      await bus.cancelAgentRuns(beta.id)
      await bus.waitForIdle()
      assert.equal(db.getRun(b1.id).status, 'cancelled')
      assert.equal(db.getRun(b2.id).status, 'cancelled')
      assert.equal(db.getAgent(beta.id).status, 'idle')

      // 3. shutdown cancels queued runs and invokes cancelAllRunsAndWait
      const s1 = bus.wakeAgent(alpha.id, 'active shutdown', t2.id)
      const s2 = bus.wakeAgent(alpha.id, 'queued shutdown', t2.id)
      await delay(20)
      await bus.shutdown()
      assert.equal(allCancelledCalled, true)
      assert.equal(db.getRun(s1.id).status, 'cancelled')
      assert.equal(db.getRun(s2.id).status, 'cancelled')
      assert.equal(db.getAgent(alpha.id).status, 'idle')
    })
  })

  it('reconciles stale running/queued runs, agents, and workflows on startup and skips done tasks for workflow_gate', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'FullStartupRec', path: '/tmp/fullstartuprec' })
      const a = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review', status: 'running' })
      const openTask = db.createTask({ project_id: p.id, title: 'Open task' })
      const doneTask = db.createTask({ project_id: p.id, title: 'Done task', status: 'done' })

      const staleQueued = db.createRun({
        project_id: p.id,
        task_id: openTask.id,
        agent_id: a.id,
        actor_type: 'agent',
        status: 'queued',
        prompt: 'stale queued',
      })
      const runningWf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: openTask.id,
        name: 'Running Flow',
        status: 'running',
        current_step_index: 0,
        steps: [{ agent: 'reviewer', gate: 'auto', status: 'running', attempts: 1 }],
      })
      db.createTaskWorkflow({
        project_id: p.id,
        task_id: doneTask.id,
        name: 'Done Waiting Flow',
        status: 'waiting_orchestrator',
        current_step_index: 0,
        steps: [{ agent: 'reviewer', gate: 'orchestrator', status: 'waiting_orchestrator', attempts: 1 }],
      })

      const emitted = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => emitted.push(ev),
        runner: makeRunner(),
      })
      await bus.waitForIdle()

      assert.equal(db.getRun(staleQueued.id).status, 'failed')
      assert.equal(db.getAgent(a.id).status, 'idle')
      const afterRunningWf = db.getTaskWorkflowById(runningWf.id)
      assert.equal(afterRunningWf.status, 'paused')
      assert.equal(afterRunningWf.steps[0].status, 'failed')
      assert.ok(emitted.some((e) => e.type === 'run.updated' && e.payload?.id === staleQueued.id))
      assert.ok(emitted.some((e) => e.type === 'agent.updated' && e.payload?.id === a.id && e.payload?.status === 'idle'))
      assert.ok(emitted.some((e) => e.type === 'task_workflow.updated' && e.payload?.id === runningWf.id))
      assert.deepEqual(db.listUnconsumedOrchestratorNotices(doneTask.id), [])
    })
  })

  it('tracks cumulative orchestrator cost across resume and attempt2 repair without double counting, and resets on resetOrchestratorSession', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'OrchCost', path: '/tmp/orchcost' })
      const task = db.createTask({ project_id: p.id, title: 'Orch cost', max_cost_usd: 10 })
      const seenOffsets = []
      let call = 0
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async (input) => {
            call += 1
            seenOffsets.push({
              resumeSessionId: input.resumeSessionId,
              offset: input.resumeCumulativeCostUsd ?? 0,
            })
            if (call === 1) {
              // Turn 1: cumulative $0.20 (delta $0.20)
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'reply_user', message: 't1' }] }),
                error: null,
                costUsd: 0.2,
                sessionCostUsd: 0.2,
                sessionId: 'orch-cost-sess',
              }
            }
            if (call === 2) {
              // Turn 2 attempt1: invalid JSON, cumulative $0.50 (delta $0.30)
              return {
                status: 'completed',
                output: 'NOT_JSON',
                error: null,
                costUsd: 0.3,
                sessionCostUsd: 0.5,
                sessionId: 'orch-cost-sess',
              }
            }
            // Turn 2 attempt2 (repair): cumulative $0.65 (delta $0.15)
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 't2-fixed' }] }),
              error: null,
              costUsd: 0.15,
              sessionCostUsd: 0.65,
              sessionId: 'orch-cost-sess',
            }
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'turn 1' })
      await bus.waitForIdle()
      assert.equal(db.getTask(task.id).orchestrator_cumulative_cost_usd, 0.2)

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'turn 2' })
      await bus.waitForIdle()
      assert.deepEqual(seenOffsets, [
        { resumeSessionId: null, offset: 0 },
        { resumeSessionId: 'orch-cost-sess', offset: 0.2 },
        { resumeSessionId: 'orch-cost-sess', offset: 0.5 },
      ])
      assert.ok(Math.abs(db.getTask(task.id).orchestrator_cumulative_cost_usd - 0.65) < 1e-6)
      assert.ok(Math.abs(db.getTaskTotalCostUsd(task.id) - 0.65) < 1e-6)

      await bus.resetOrchestratorSession(task.id)
      assert.equal(db.getTask(task.id).orchestrator_session_id, null)
      assert.equal(db.getTask(task.id).orchestrator_cumulative_cost_usd, 0)
    })
  })

  it('tracks project-level agent bob_cumulative_cost_usd and resets on max-cost rotation', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'ProjCost', path: '/tmp/projcost' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const seenOffsets = []
      let call = 0
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            call += 1
            seenOffsets.push({
              resumeSessionId: input.resumeSessionId,
              offset: input.resumeCumulativeCostUsd ?? 0,
            })
            if (call === 1) {
              return { status: 'completed', output: 'one', error: null, costUsd: 0.4, sessionCostUsd: 0.4, sessionId: 'proj-s1' }
            }
            if (call === 2) {
              return { status: 'completed', output: 'two', error: null, costUsd: 0.3, sessionCostUsd: 0.7, sessionId: 'proj-s1' }
            }
            return {
              status: 'failed',
              output: '',
              error: 'Bob returned the input prompt (likely hit cumulative --max-cost)',
              costUsd: 0,
              sessionCostUsd: 0.7,
              sessionId: null,
            }
          },
        }),
      })

      bus.wakeAgent(a.id, 'first', null)
      await bus.waitForIdle()
      bus.wakeAgent(a.id, 'second', null)
      await bus.waitForIdle()
      assert.deepEqual(seenOffsets, [
        { resumeSessionId: null, offset: 0 },
        { resumeSessionId: 'proj-s1', offset: 0.4 },
      ])
      assert.ok(Math.abs(db.getAgent(a.id).bob_cumulative_cost_usd - 0.7) < 1e-6)

      bus.wakeAgent(a.id, 'third', null)
      await bus.waitForIdle()
      assert.equal(db.getAgent(a.id).bob_session_id, null)
      assert.equal(db.getAgent(a.id).bob_cumulative_cost_usd, 0)
    })
  })

  it('preserves orchestrator_notices when an orchestrator turn is cancelled', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'OrchCancel', path: '/tmp/orchcancel' })
      const task = db.createTask({ project_id: p.id, title: 'Cancel preserves notices' })
      let started
      const ready = new Promise((r) => {
        started = r
      })
      let resolveRun
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async () => {
            started()
            return new Promise((r) => {
              resolveRun = r
            })
          },
          cancelRunAndWait: async () => {
            resolveRun({
              status: 'cancelled',
              output: '',
              error: null,
              costUsd: 0,
              sessionCostUsd: 0,
              sessionId: null,
            })
            return true
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'keep me queued' })
      await ready
      await bus.resetOrchestratorSession(task.id)
      await bus.waitForIdle()

      const remaining = db.listUnconsumedOrchestratorNotices(task.id)
      assert.equal(remaining.length, 1)
      assert.equal(remaining[0].payload.body, 'keep me queued')
    })
  })

  it('blocks direct wakeAgent and queued drainLaneQueue runs when task budget is exhausted (remaining <= 0)', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'ZeroBudget', path: '/tmp/zerobudget' })
      const a = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Tight cap', max_cost_usd: 1.0 })
      db.createRun({
        project_id: p.id,
        task_id: task.id,
        agent_id: a.id,
        status: 'completed',
        prompt: 'prior',
        cost_usd: 1.0,
      })

      let spawned = false
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => {
            spawned = true
            return { status: 'completed', output: 'should not run', error: null, costUsd: 0.1, sessionCostUsd: 0.1, sessionId: null }
          },
        }),
      })

      assert.throws(() => bus.wakeAgent(a.id, 'do more', task.id), (err) => err.statusCode === 409)
      assert.equal(spawned, false)
      assert.equal(db.findPendingGuardrailApproval(task.id, 'guardrail_budget')?.status, 'pending')

      // Even if a run hits the budget while waiting in the queue, drainLaneQueue cancels before spawning
      const task2 = db.createTask({ project_id: p.id, title: 'Queued cap', max_cost_usd: 0.5 })
      let spawns2 = 0
      const bus2 = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => {
            spawns2 += 1
            return { status: 'completed', output: 'first', error: null, costUsd: 0.5, sessionCostUsd: 0.5, sessionId: null }
          },
        }),
      })
      bus2.wakeAgent(a.id, 'run 1', task2.id)
      bus2.wakeAgent(a.id, 'run 2', task2.id)
      await bus2.waitForIdle()
      assert.equal(spawns2, 1)
      assert.equal(db.findPendingGuardrailApproval(task2.id, 'guardrail_budget')?.status, 'pending')
    })
  })

  it('compares full normalized prompts (not 220-char prefix) in active-run duplicate delegation filter', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'FullPromptDup', path: '/tmp/fullpromptdup' })
      db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Dup check', max_cost_usd: null })

      const sharedPrefix = 'A'.repeat(250)
      const prompt1 = `${sharedPrefix} TAIL_ONE`
      const prompt2 = `${sharedPrefix} TAIL_TWO`
      const seenPrompts = []
      let releaseFirst
      const firstStarted = new Promise((resolve) => {
        releaseFirst = resolve
      })
      let finishFirst
      const firstGate = new Promise((resolve) => {
        finishFirst = resolve
      })
      let orchTurn = 0

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            seenPrompts.push(input.prompt)
            if (seenPrompts.length === 1) {
              releaseFirst()
              await firstGate
            }
            return { status: 'completed', output: 'done', error: null, costUsd: 0, sessionCostUsd: 0, sessionId: null }
          },
          runOrchestrator: async () => {
            orchTurn += 1
            if (orchTurn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'delegate', agent: 'builder', prompt: prompt1 }] }),
                error: null,
                costUsd: 0,
                sessionCostUsd: 0,
                sessionId: 'o1',
              }
            }
            if (orchTurn === 2) {
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'delegate', agent: 'builder', prompt: prompt2 }] }),
                error: null,
                costUsd: 0,
                sessionCostUsd: 0,
                sessionId: 'o1',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'all done' }] }),
              error: null,
              costUsd: 0,
              sessionCostUsd: 0,
              sessionId: 'o1',
            }
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'start 1' })
      await firstStarted
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'start 2' })
      await new Promise((r) => setTimeout(r, 30))
      finishFirst()
      await bus.waitForIdle()

      assert.equal(seenPrompts.length, 2)
      assert.match(seenPrompts[0], /TAIL_ONE/)
      assert.match(seenPrompts[1], /TAIL_TWO/)
    })
  })

  it('does not clobber resetOrchestratorSession when a resumed turn is cancelled with partial cost, clears session on "max cost" error, guards active retryRun with 409, and attaches run_id to failed orchestrator messages', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Round2Fixes', path: '/tmp/round2fixes' })
      const task = db.createTask({
        project_id: p.id,
        title: 'Reset race',
        orchestrator_session_id: 'old-orch-sess',
        orchestrator_cumulative_cost_usd: 0.4,
      })

      let started
      const ready = new Promise((r) => {
        started = r
      })
      let resolveTurn
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async () => {
            started()
            return new Promise((r) => {
              resolveTurn = r
            })
          },
          cancelRunAndWait: async () => {
            resolveTurn({
              status: 'cancelled',
              output: '',
              error: null,
              costUsd: 0.15,
              sessionCostUsd: 0.55,
              sessionId: 'old-orch-sess',
            })
            return true
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'in-flight notice' })
      await ready

      // Active orchestrator run cannot be retried directly while running (409)
      const activeRunId = bus.getActiveOrchestratorRunId(task.id)
      assert.ok(activeRunId)
      assert.throws(() => bus.retryRun(activeRunId), (err) => err.statusCode === 409)

      await bus.resetOrchestratorSession(task.id)
      await bus.waitForIdle()

      // Cancelled resumed turn must NOT overwrite the cleared session or cumulative cost
      const afterReset = db.getTask(task.id)
      assert.equal(afterReset.orchestrator_session_id, null)
      assert.equal(afterReset.orchestrator_cumulative_cost_usd, 0)
      assert.equal(db.listUnconsumedOrchestratorNotices(task.id).length, 1)

      // Failed orchestrator turn with space-separated "reached max cost limit" clears session and attaches run_id on error message
      const task2 = db.createTask({
        project_id: p.id,
        title: 'Max cost error',
        orchestrator_session_id: 'stale-sess',
        orchestrator_cumulative_cost_usd: 0.9,
      })
      const bus2 = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async () => ({
            status: 'failed',
            output: '',
            error: 'Bob run stopped early: reached max cost limit ($1.00 / $1.00)',
            costUsd: 0,
            sessionCostUsd: 1.0,
            sessionId: null,
          }),
        }),
      })
      bus2.enqueueTaskOrchestratorNotice(task2.id, 'user_message', { body: 'trigger fail' })
      await bus2.waitForIdle()

      const afterMaxCost = db.getTask(task2.id)
      assert.equal(afterMaxCost.orchestrator_session_id, null)
      assert.equal(afterMaxCost.orchestrator_cumulative_cost_usd, 0)
      const failedRun = db.listRuns(p.id, task2.id).find((r) => r.actor_type === 'orchestrator')
      assert.ok(failedRun)
      const errMsg = db
        .listMessages(p.id, undefined, 'user', task2.id)
        .find((m) => m.body.includes('Orchestrator paused due to error'))
      assert.ok(errMsg)
      assert.equal(errMsg.run_id, failedRun.id)
    })
  })

  it('preserves full reviewer structured findings in task_memories and captures prose PR refs using source_url', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'ReviewerReport', path: '/tmp/reviewer-report' })
      const reviewer = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({
        project_id: p.id,
        title: 'Issue 12 review',
        source_url: 'https://github.com/acme/widget/issues/12',
      })

      const fullOutput = [
        '## 1. Verdict',
        'Request Changes',
        '',
        '## 3. Findings',
        '- High `server/auth.ts:42`: Missing token validation.',
        '- Medium `server/db.ts:188`: Potential stale row.',
        '',
        '## Report',
        'Short summary only',
      ].join('\n')

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => ({
            status: 'completed',
            output: `${fullOutput}\n\nReviewed PR #77.`,
            error: null,
            costUsd: 0.03,
            sessionCostUsd: 0.03,
            sessionId: null,
          }),
        }),
      })

      bus.wakeAgent(reviewer.id, 'Review it', task.id)
      await bus.waitForIdle()

      const mem = db.getTaskMemoryByKey(task.id, 'worker:reviewer:latest')
      assert.ok(mem)
      assert.match(mem.content, /## 3\. Findings/)
      assert.match(mem.content, /server\/auth\.ts:42/)
      assert.match(mem.content, /Short summary only/)
      assert.equal(db.getTask(task.id).pr_url, 'https://github.com/acme/widget/pull/77')
    })
  })

  it('creates lazy worktrees for non-builder agents (detached for read-only PR workflows) and summarizes dirty files on max cost limit failure', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-ev-git-'))
    const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-ev-wt-'))
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
      fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n')
      execFileSync('git', ['add', '.'], { cwd: repoDir })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: repoDir })

      await withTempEnv(async (db) => {
        const p = db.createProject({ name: 'LazyWt', path: repoDir })
        const reviewer = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
        const builder = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })

        // Task 1: non-builder workflow agent gets a lazy worktree
        const t1 = db.createTask({
          project_id: p.id,
          title: 'PR review lazy wt',
          pr_url: 'https://github.com/acme/repo/pull/55',
        })
        db.createTaskWorkflow({
          project_id: p.id,
          task_id: t1.id,
          name: 'PR Review',
          steps: [{ agent: 'reviewer', gate: 'auto' }],
        })

        // Task 2: builder hits max cost limit with uncommitted file on disk
        const t2 = db.createTask({ project_id: p.id, title: 'Partial progress task' })

        let seenT1Worktree = null
        const bus = createEventBus({
          db,
          apiUrl: 'http://127.0.0.1:8787',
          worktreeRoot: wtRoot,
          runner: makeRunner({
            run: async (input) => {
              if (input.task?.id === t1.id) {
                seenT1Worktree = input.task.worktree_path
                return { status: 'completed', output: 'looks good', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
              }
              if (input.task?.id === t2.id && input.task.worktree_path) {
                fs.writeFileSync(path.join(input.task.worktree_path, 'partial.ts'), 'export const x = 1\n')
              }
              return {
                status: 'failed',
                output: '',
                error: 'Bob run stopped early: reached max cost limit ($1.00 / $1.00)',
                costUsd: 1.0,
                sessionCostUsd: 1.0,
                sessionId: 'b-partial',
              }
            },
          }),
        })

        bus.wakeAgent(reviewer.id, 'review PR', t1.id)
        bus.wakeAgent(builder.id, 'build it', t2.id)
        await bus.waitForIdle()

        assert.ok(seenT1Worktree && fs.existsSync(seenT1Worktree))
        assert.equal(db.getTask(t1.id).worktree_path, seenT1Worktree)

        const mem2 = db.getTaskMemoryByKey(t2.id, 'worker:builder:latest')
        assert.ok(mem2)
        assert.match(mem2.content, /Uncommitted changes on disk:/)
        assert.match(mem2.content, /partial\.ts/)
      })
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true })
      fs.rmSync(wtRoot, { recursive: true, force: true })
    }
  })

  it('coalesces rapid approval_decided notices via orchestratorDebounceMs and exposes hasActiveWorkersForTask', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Debounce', path: '/tmp/debounce' })
      const builder = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Debounce task' })

      let orchCalls = 0
      let releaseWorker
      const workerGate = new Promise((r) => {
        releaseWorker = r
      })
      let workerStarted
      const workerStartedP = new Promise((r) => {
        workerStarted = r
      })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        orchestratorDebounceMs: 60,
        runner: makeRunner({
          run: async () => {
            workerStarted()
            await workerGate
            return { status: 'completed', output: 'ok', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
          },
          runOrchestrator: async () => {
            orchCalls += 1
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Batched!' }] }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'orch-deb',
            }
          },
        }),
      })

      try {
        assert.equal(bus.hasActiveWorkersForTask(task.id), false)
        bus.wakeAgent(builder.id, 'work', task.id)
        assert.equal(bus.hasActiveWorkersForTask(task.id), true)
        await workerStartedP
        assert.equal(bus.hasActiveWorkersForTask(task.id), true)
      } finally {
        releaseWorker()
        await bus.waitForIdle()
      }
      assert.equal(bus.hasActiveWorkersForTask(task.id), false)

      orchCalls = 0
      bus.enqueueTaskOrchestratorNotice(task.id, 'approval_decided', { approvalId: 'a1', status: 'approved' })
      bus.enqueueTaskOrchestratorNotice(task.id, 'approval_decided', { approvalId: 'a2', status: 'approved' })
      await bus.waitForIdle()
      assert.equal(orchCalls, 1)
    })
  })

  it('auto-resolves pending workflow approvals and emits approval.updated on advance, skip, send-back, pause, cancel, and complete', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'AutoResolve', path: '/tmp/autoresolve' })
      db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const emitted = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => emitted.push(ev),
        runner: makeRunner(),
      })

      const cases = [
        { name: 'advance', expected: 'approved', fn: (tid) => bus.advanceTaskWorkflow(tid, 'go') },
        { name: 'skip', expected: 'rejected', fn: (tid) => bus.skipTaskWorkflowStep(tid) },
        { name: 'send-back', expected: 'rejected', fn: (tid) => bus.sendBackTaskWorkflow(tid, 0, 'redo') },
        { name: 'pause', expected: 'rejected', fn: (tid) => bus.pauseTaskWorkflow(tid, 'hold') },
        { name: 'cancel', expected: 'rejected', fn: (tid) => bus.cancelTaskWorkflow(tid) },
        { name: 'complete', expected: 'approved', fn: (tid) => bus.completeTaskWorkflow(tid, 'done') },
      ]

      for (const c of cases) {
        const task = db.createTask({ project_id: p.id, title: `Case ${c.name}` })
        db.createTaskWorkflow({
          project_id: p.id,
          task_id: task.id,
          name: `Flow ${c.name}`,
          status: 'waiting_approval',
          current_step_index: 0,
          steps: [
            { agent: 'builder', gate: 'approval', status: 'waiting_approval', attempts: 1 },
            { agent: 'builder', gate: 'auto', status: 'pending', attempts: 0 },
          ],
        })
        const ap = db.createApproval({
          project_id: p.id,
          task_id: task.id,
          agent_name: 'builder',
          title: `Ap ${c.name}`,
          brief: 'waiting',
          workflow_step_index: 0,
        })
        c.fn(task.id)
        await bus.waitForIdle()
        assert.equal(db.getApproval(ap.id).status, c.expected, `case ${c.name}`)
        assert.ok(
          emitted.some((e) => e.type === 'approval.updated' && e.payload?.id === ap.id && e.payload?.status === c.expected),
          `expected approval.updated for ${c.name}`,
        )
      }
    })
  })

  it('passes lastOrchestratorTurnAt on resumed turns and allowWaitingApprovalActions only for user triggers', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'OrchDelta', path: '/tmp/orch-delta' })
      db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Steer approval' })
      db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Approval Flow',
        status: 'waiting_approval',
        current_step_index: 0,
        steps: [
          { agent: 'builder', gate: 'approval', status: 'waiting_approval', attempts: 1 },
          { agent: 'builder', gate: 'auto', status: 'pending', attempts: 0 },
        ],
      })

      const seenPrompts = []
      let turn = 0
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async (input) => {
            turn += 1
            seenPrompts.push(input.prompt)
            if (turn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Waiting.' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-delta-sess',
              }
            }
            if (turn === 2) {
              // Automated trigger while waiting_approval must fail validation on workflow_advance
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'workflow_advance', note: 'auto' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.02,
                sessionId: 'orch-delta-sess',
              }
            }
            if (turn === 3) {
              // Repair retry after validation error keeps workflow in waiting_approval
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Still waiting.' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.03,
                sessionId: 'orch-delta-sess',
              }
            }
            if (turn === 4) {
              // Turn 4: user_message trigger allows workflow_advance
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'workflow_advance', note: 'user approved in chat' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.04,
                sessionId: 'orch-delta-sess',
              }
            }
            // Turn 5: workflow_completed summary
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'All done.' }] }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.05,
              sessionId: 'orch-delta-sess',
            }
          },
        }),
      })

      // Turn 1: initial session creates completed orchestrator run
      db.upsertTaskMemory({
        project_id: p.id,
        task_id: task.id,
        key: 'old_key',
        content: 'old memory content',
        source_type: 'orchestrator',
      })
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'first' })
      await bus.waitForIdle()
      assert.equal(db.getTaskWorkflow(task.id).status, 'waiting_approval')

      // Turn 2: automated trigger fails validation on workflow_advance -> triggers repair retry (turn 3)
      bus.enqueueTaskOrchestratorNotice(task.id, 'worker_finished', { agent: 'builder', runId: 'r-auto' })
      await bus.waitForIdle()
      assert.equal(turn, 3)
      assert.equal(db.getTaskWorkflow(task.id).status, 'waiting_approval')
      assert.match(seenPrompts[1], /old_key/)

      // Turn 4: user_message trigger has allowWaitingApprovalActions: true -> workflow_advance succeeds
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'go ahead and advance' })
      await bus.waitForIdle()
      assert.equal(turn, 5)
      assert.equal(db.getTaskWorkflow(task.id).status, 'completed')
    })
  })

  it('allows Orchestrator to attach and start a saved project workflow and complete it', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'wf-orch', path: '/tmp/wf-orch' })
      db.createAgent({ project_id: p.id, name: 'researcher', role_prompt: 'Research' })
      db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const template = db.createWorkflow({
        project_id: p.id,
        name: 'Quick Fix',
        description: 'Investigate and fix',
        final_orchestrator_review: false,
        max_loops: 1,
        steps: [
          { agent: 'researcher', instruction: 'Find root cause', gate: 'auto' },
          { agent: 'builder', instruction: 'Apply fix', gate: 'auto' },
        ],
      })
      const task = db.createTask({ project_id: p.id, title: 'Fix timeout bug' })

      const emitted = []
      const orchPrompts = []
      const workerPrompts = []
      let orchTurn = 0
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => emitted.push(ev),
        runner: makeRunner({
          run: async (input) => {
            workerPrompts.push({ agent: input.agent.name, prompt: input.prompt })
            return {
              status: 'completed',
              output: `## Report\n${input.agent.name} completed step.`,
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: `sess-${input.agent.name}`,
            }
          },
          runOrchestrator: async (input) => {
            orchTurn += 1
            orchPrompts.push(input.prompt)
            if (orchTurn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [
                    { type: 'reply_user', message: 'Starting Quick Fix workflow.' },
                    { type: 'workflow_start', workflow: 'Quick Fix', prompt: 'Investigate timeout in client' },
                  ],
                }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-wf-start',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [{ type: 'reply_user', message: 'Quick Fix workflow finished cleanly.' }],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.02,
              sessionId: 'orch-wf-start',
            }
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'Please run Quick Fix for the timeout bug' })
      await bus.waitForIdle()

      assert.match(orchPrompts[0], /## Available Workflows/)
      assert.match(orchPrompts[0], /Quick Fix/)
      assert.equal(workerPrompts.length, 2)
      assert.equal(workerPrompts[0].agent, 'researcher')
      assert.match(workerPrompts[0].prompt, /Investigate timeout in client/)
      assert.equal(workerPrompts[1].agent, 'builder')

      const wf = db.getTaskWorkflow(task.id)
      assert.ok(wf)
      assert.equal(wf.workflow_id, template.id)
      assert.equal(wf.status, 'completed')
      assert.ok(emitted.some((e) => e.type === 'task_workflow.updated' && e.payload?.workflow_id === template.id))
      assert.equal(orchTurn, 2)
    })
  })

  it('allows Orchestrator to start an idle workflow, resume a paused workflow, and start a new workflow after completion', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'wf-orch-life', path: '/tmp/wf-orch-life' })
      db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const secondTemplate = db.createWorkflow({
        project_id: p.id,
        name: 'Follow-up Review',
        description: 'Re-review after changes',
        final_orchestrator_review: false,
        max_loops: 1,
        steps: [{ agent: 'reviewer', instruction: 'Verify updates', gate: 'auto' }],
      })
      const task = db.createTask({ project_id: p.id, title: 'Review flow' })

      // Start with an attached idle workflow
      const idleWf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Initial Review',
        final_orchestrator_review: false,
        max_loops: 1,
        steps: [{ agent: 'reviewer', instruction: 'Initial pass', gate: 'auto' }],
      })
      assert.equal(idleWf.status, 'idle')

      let orchTurn = 0
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: () => {},
        runner: makeRunner({
          run: async () => ({
            status: 'completed',
            output: '## Report\nLooks good.',
            error: null,
            costUsd: 0.01,
            sessionCostUsd: 0.01,
            sessionId: 'sess-rev',
          }),
          runOrchestrator: async () => {
            orchTurn += 1
            if (orchTurn === 1) {
              // Start attached idle workflow (omitting workflow field)
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'workflow_start', prompt: 'Begin initial review' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-life',
              }
            }
            if (orchTurn === 2) {
              // After Initial Review finishes, leave summary
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Initial done.' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.02,
                sessionId: 'orch-life',
              }
            }
            if (orchTurn === 3) {
              // Start Follow-up Review after previous workflow completed
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'workflow_start', workflow: 'Follow-up Review' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.03,
                sessionId: 'orch-life',
              }
            }
            if (orchTurn === 4) {
              // After Follow-up Review completes
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Follow-up done.' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.04,
                sessionId: 'orch-life',
              }
            }
            if (orchTurn === 5) {
              // Resume a paused workflow
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'workflow_resume' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.05,
                sessionId: 'orch-life',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Resumed and finished.' }] }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.06,
              sessionId: 'orch-life',
            }
          },
        }),
      })

      // 1. Start attached idle workflow
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'start the attached workflow' })
      await bus.waitForIdle()
      assert.equal(db.getTaskWorkflowById(idleWf.id).status, 'completed')

      // 2. Start a second saved workflow after the first completed
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'run Follow-up Review' })
      await bus.waitForIdle()
      const followUp = db.getTaskWorkflow(task.id)
      assert.equal(followUp.workflow_id, secondTemplate.id)
      assert.equal(followUp.status, 'completed')

      // 3. Create a paused workflow and resume it via Orchestrator
      const pausedWf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Paused Review',
        status: 'paused',
        final_orchestrator_review: false,
        max_loops: 1,
        steps: [{ agent: 'reviewer', instruction: 'Finish review', gate: 'auto', status: 'pending', attempts: 0 }],
      })
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'resume the paused workflow' })
      await bus.waitForIdle()
      assert.equal(db.getTaskWorkflowById(pausedWf.id).status, 'completed')
      assert.equal(orchTurn, 6)
    })
  })

  it('allows side-channel delegate while workflow is waiting_approval without perturbing workflow or approval state', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'side-channel-wait', path: '/tmp/side-channel-wait' })
      db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({ project_id: p.id, title: 'Waiting approval task' })
      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Approval Pipeline',
        status: 'waiting_approval',
        current_step_index: 0,
        steps: [
          { agent: 'builder', gate: 'approval', status: 'waiting_approval', attempts: 1 },
          { agent: 'reviewer', gate: 'auto', status: 'pending', attempts: 0 },
        ],
      })
      const approval = db.createApproval({
        project_id: p.id,
        task_id: task.id,
        agent_name: 'builder',
        title: 'Step 1 approval',
        brief: 'Awaiting user sign-off',
        workflow_step_index: 0,
      })

      let orchTurn = 0
      const workerWorkflowContexts = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            workerWorkflowContexts.push(input.workflowContext ?? null)
            return {
              status: 'completed',
              output: 'Side-channel answer: no regressions found.',
              error: null,
              costUsd: 0.02,
              sessionCostUsd: 0.02,
              sessionId: 'side-reviewer-sess',
            }
          },
          runOrchestrator: async () => {
            orchTurn += 1
            if (orchTurn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [{ type: 'delegate', agent: 'reviewer', prompt: 'Quick off-pipeline check' }],
                }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-side-wait',
              }
            }
            if (orchTurn === 2) {
              // Automated worker_finished wake must still reject workflow_advance
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [{ type: 'workflow_advance', note: 'illegal auto advance' }],
                }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.02,
                sessionId: 'orch-side-wait',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [{ type: 'reply_user', message: 'Side-channel check complete: no regressions found.' }],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.03,
              sessionId: 'orch-side-wait',
            }
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'can reviewer quickly check something?' })
      await bus.waitForIdle()

      assert.equal(orchTurn, 3)
      assert.deepEqual(workerWorkflowContexts, [null])
      const mem = db.listTaskMemories(task.id).find((m) => m.key === 'worker:reviewer:latest')
      assert.ok(mem)
      assert.match(mem.content, /no regressions found/i)

      const wfAfter = db.getTaskWorkflowById(wf.id)
      assert.equal(wfAfter.status, 'waiting_approval')
      assert.equal(wfAfter.current_step_index, 0)
      assert.equal(wfAfter.steps[0].status, 'waiting_approval')
      assert.equal(wfAfter.steps[1].status, 'pending')

      const apAfter = db.getApproval(approval.id)
      assert.equal(apAfter.status, 'pending')

      const userMsgs = db.listMessages(p.id, 20, 'user', task.id)
      assert.ok(userMsgs.some((m) => /Side-channel check complete/.test(m.body)))
    })
  })

  it('allows side-channel delegate while workflow is paused and keeps workflow paused', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'side-channel-paused', path: '/tmp/side-channel-paused' })
      db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      db.createAgent({ project_id: p.id, name: 'researcher', role_prompt: 'Research' })
      const task = db.createTask({ project_id: p.id, title: 'Paused workflow task' })
      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Paused Pipeline',
        status: 'paused',
        current_step_index: 0,
        steps: [
          { agent: 'builder', gate: 'auto', status: 'failed', attempts: 1 },
        ],
      })

      let orchTurn = 0
      const workerWorkflowContexts = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            workerWorkflowContexts.push(input.workflowContext ?? null)
            return {
              status: 'completed',
              output: 'Root cause is a missing env var.',
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'side-researcher-sess',
            }
          },
          runOrchestrator: async () => {
            orchTurn += 1
            if (orchTurn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [{ type: 'delegate', agent: 'researcher', prompt: 'Investigate why it paused' }],
                }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-side-paused',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [{ type: 'reply_user', message: 'Root cause is a missing env var.' }],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.02,
              sessionId: 'orch-side-paused',
            }
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'investigate while paused' })
      await bus.waitForIdle()

      assert.equal(orchTurn, 2)
      assert.deepEqual(workerWorkflowContexts, [null])
      const mem = db.listTaskMemories(task.id).find((m) => m.key === 'worker:researcher:latest')
      assert.ok(mem)
      assert.match(mem.content, /missing env var/i)

      const wfAfter = db.getTaskWorkflowById(wf.id)
      assert.equal(wfAfter.status, 'paused')
      assert.equal(wfAfter.current_step_index, 0)
      assert.equal(wfAfter.steps[0].status, 'failed')

      const userMsgs = db.listMessages(p.id, 20, 'user', task.id)
      assert.ok(userMsgs.some((m) => /missing env var/.test(m.body)))
    })
  })

  it('hydrates fresh worker PR snapshot, persists last_pr_head_sha, emits unchanged 1-liner then delta, and keeps orchestrator cached-only', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'pr-hydration', path: '/tmp/pr-hydration' })
      const reviewer = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review PRs' })
      const task = db.createTask({
        project_id: p.id,
        title: 'Review PR #850',
        pr_url: 'https://github.com/org/repo/pull/850',
      })

      const sha1 = '3d14d58f901234567890abcdef1234567890abcd'
      const sha2 = '9a77c12b401234567890abcdef1234567890ef01'
      const baseSnapshot = {
        taskId: task.id,
        prUrl: task.pr_url,
        owner: 'org',
        repo: 'repo',
        number: 850,
        title: 'Fix PR hydration',
        state: 'OPEN',
        isDraft: false,
        mergeable: 'MERGEABLE',
        headRefName: 'feat/pr-hydration',
        baseRefName: 'main',
        headRefOid: sha1,
        reviewDecision: 'CHANGES_REQUESTED',
        ciSummary: 'failing',
        failedChecks: [{ name: 'unit-tests', state: 'FAILURE', link: null }],
        pendingChecks: [],
        totalChecks: 3,
        passingChecks: 2,
        comments: [
          {
            id: 'c1',
            author: 'alice',
            body: 'SECRET_COMMENT_BODY_SHOULD_NOT_BE_IN_ORCHESTRATOR',
            createdAt: '2026-01-01T00:00:00.000Z',
            url: null,
            kind: 'inline',
            path: 'server/events.ts',
            line: 42,
          },
        ],
        reviews: [],
        unaddressedComments: [
          {
            id: 'c1',
            author: 'alice',
            body: 'SECRET_COMMENT_BODY_SHOULD_NOT_BE_IN_ORCHESTRATOR',
            createdAt: '2026-01-01T00:00:00.000Z',
            url: null,
            kind: 'inline',
            path: 'server/events.ts',
            line: 42,
          },
        ],
        unaddressedCommentCount: 1,
        fetchedAt: '2026-01-01T00:01:00.000Z',
        error: null,
      }

      let currentSnapshot = baseSnapshot
      const providerCalls = []
      const workerPrompts = []
      const orchestratorPrompts = []
      let runCount = 0

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        getPrStatus: async (taskId, opts) => {
          providerCalls.push({ taskId, opts })
          return currentSnapshot
        },
        runner: makeRunner({
          run: async (input) => {
            runCount += 1
            workerPrompts.push(input.prompt)
            if (runCount === 4) {
              return {
                status: 'failed',
                output: '',
                error: 'transient failure',
                costUsd: 0.01,
                sessionCostUsd: 0.04,
                sessionId: 'rev-sess-1',
              }
            }
            if (runCount === 5) {
              return {
                status: 'completed',
                output: 'fresh fallback done',
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'rev-sess-fallback',
                usedFreshFallback: true,
              }
            }
            return {
              status: 'completed',
              output: 'Review pass complete.',
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01 * runCount,
              sessionId: 'rev-sess-1',
            }
          },
          runOrchestrator: async (input) => {
            orchestratorPrompts.push(input.prompt)
            return {
              status: 'completed',
              output: JSON.stringify({ actions: [{ type: 'reply_user', message: 'Noted.' }] }),
              error: null,
              costUsd: 0.005,
              sessionCostUsd: 0.005,
              sessionId: 'orch-pr-1',
            }
          },
        }),
      })

      // (a) Fresh worker run receives ## PR Snapshot and persists last_pr_head_sha
      bus.wakeAgent(reviewer.id, 'Please review PR #850', task.id)
      await bus.waitForIdle()

      assert.equal(providerCalls[0].taskId, task.id)
      assert.deepEqual(providerCalls[0].opts, { fresh: true, maxAgeMs: 30_000 })
      assert.match(workerPrompts[0], /## PR Snapshot/)
      assert.match(workerPrompts[0], new RegExp(`Head SHA: ${sha1}`))
      assert.match(workerPrompts[0], /SECRET_COMMENT_BODY_SHOULD_NOT_BE_IN_ORCHESTRATOR/)
      assert.equal(db.getTaskSession(task.id, reviewer.id)?.last_pr_head_sha, sha1)

      // (b) Second (resumed) worker run receives unchanged 1-liner when headRefOid & comments didn't change
      bus.wakeAgent(reviewer.id, 'Re-check PR #850', task.id)
      await bus.waitForIdle()

      assert.match(workerPrompts[1], /## PR Status/)
      assert.match(workerPrompts[1], /unchanged since your last run/)
      assert.doesNotMatch(workerPrompts[1], /## PR Snapshot/)
      assert.doesNotMatch(workerPrompts[1], /## PR Updates Since Your Last Run/)
      assert.equal(db.getTaskSession(task.id, reviewer.id)?.last_pr_head_sha, sha1)

      // (c) Resumed worker run receives ## PR Updates Since Your Last Run when headRefOid moves
      currentSnapshot = { ...baseSnapshot, headRefOid: sha2, ciSummary: 'passing', failedChecks: [] }
      bus.wakeAgent(reviewer.id, 'Check new commits on PR #850', task.id)
      await bus.waitForIdle()

      assert.match(workerPrompts[2], /## PR Updates Since Your Last Run/)
      assert.match(workerPrompts[2], new RegExp(`${sha1.slice(0, 9)} -> ${sha2.slice(0, 9)}`))
      assert.equal(db.getTaskSession(task.id, reviewer.id)?.last_pr_head_sha, sha2)

      // (d) Failed run does NOT advance last_pr_head_sha; fresh fallback with null prStatus clears stale cursor
      const sha3 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      currentSnapshot = { ...baseSnapshot, headRefOid: sha3 }
      bus.wakeAgent(reviewer.id, 'Try again', task.id)
      await bus.waitForIdle()
      assert.equal(db.getTaskSession(task.id, reviewer.id)?.last_pr_head_sha, sha2)

      currentSnapshot = null
      bus.wakeAgent(reviewer.id, 'Fresh fallback run', task.id)
      await bus.waitForIdle()
      assert.equal(db.getTaskSession(task.id, reviewer.id)?.bob_session_id, 'rev-sess-fallback')
      assert.equal(db.getTaskSession(task.id, reviewer.id)?.last_pr_head_sha, null)

      // (e) Orchestrator receives compact 1-line PR status summary and requests fresh: false (cached-only)
      currentSnapshot = baseSnapshot
      const callsBeforeOrch = providerCalls.length
      const orchPromptsBefore = orchestratorPrompts.length
      bus.enqueueTaskOrchestratorNotice(task.id, 'user_message', { body: 'what is the PR status?' })
      await bus.waitForIdle()

      const orchCalls = providerCalls.slice(callsBeforeOrch)
      assert.equal(orchCalls.length, 1)
      assert.deepEqual(orchCalls[0].opts, { fresh: false })
      const orchPrompt = orchestratorPrompts[orchPromptsBefore]
      assert.ok(orchPrompt)
      assert.match(
        orchPrompt,
        new RegExp(`PR #850 Status: OPEN \\| decision=CHANGES_REQUESTED \\| CI=failing \\(1 failed\\) \\| unaddressed_comments=1 \\| head=${sha1.slice(0, 9)}`),
      )
      assert.doesNotMatch(orchPrompt, /SECRET_COMMENT_BODY_SHOULD_NOT_BE_IN_ORCHESTRATOR/)
      assert.doesNotMatch(orchPrompt, /## PR Snapshot/)
      // Verify every single orchestrator PR status lookup in (a)-(e) was cached-only
      const totalWorkerRuns = 5
      assert.equal(providerCalls.length, totalWorkerRuns + orchestratorPrompts.length)
      for (const call of providerCalls) {
        if (call.opts?.fresh === true) {
          assert.deepEqual(call.opts, { fresh: true, maxAgeMs: 30_000 })
        } else {
          assert.deepEqual(call.opts, { fresh: false })
        }
      }
    })
  })

  it('does not overwrite an existing task pr_url when worker output mentions another PR', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'DocPipe', path: '/tmp/docpipe' })
      const reviewer = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review PRs' })
      const originalPrUrl = 'https://github.com/docling-project/docling-pipelines/pull/1066'
      const task = db.createTask({
        project_id: p.id,
        title: 'PR #1066: refactor logging',
        pr_url: originalPrUrl,
        source_url: originalPrUrl,
      })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => ({
            status: 'completed',
            output:
              'The triage bot notes closed PR #138 (https://github.com/docling-project/docling-pipelines/pull/138) touched the same files and does not block this one.',
            error: null,
            costUsd: 0.02,
            sessionCostUsd: 0.02,
            sessionId: null,
          }),
        }),
      })

      bus.wakeAgent(reviewer.id, 'Check review comments', task.id)
      await bus.waitForIdle()

      assert.equal(db.getTask(task.id).pr_url, originalPrUrl)
      const mem = db.getTaskMemoryByKey(task.id, 'worker:reviewer:latest')
      assert.ok(mem)
      assert.match(mem.content, /pull\/1066/)
      assert.doesNotMatch(mem.content, /^PR URL: .*pull\/138/m)
    })
  })

  it('auto-promotes queued workflows in FIFO order on completion, not on failure/cancel, and supports manual start', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'QueueProj', path: '/tmp/queueproj' })
      const builder = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Queued workflow test' })

      const wf1 = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'First WF',
        steps: [{ agent: 'builder', instruction: 'WF1', gate: 'auto' }],
      })
      const wf2 = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Second WF',
        status: 'queued',
        steps: [{ agent: 'builder', instruction: 'WF2', gate: 'auto' }],
      })
      const wf3 = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Third WF',
        status: 'queued',
        steps: [{ agent: 'builder', instruction: 'WF3', gate: 'auto' }],
      })

      const seen = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (opts) => {
            if (opts.prompt.includes('WF1')) {
              seen.push('WF1')
              return { status: 'completed', output: 'done 1', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
            }
            if (opts.prompt.includes('WF2')) {
              seen.push('WF2')
              return { status: 'failed', output: '', error: 'boom 2', costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
            }
            seen.push('WF3')
            return { status: 'completed', output: 'done 3', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
          },
        }),
      })

      bus.startTaskWorkflow(task.id)
      await bus.waitForIdle()

      // WF1 completed -> auto-promoted WF2; WF2 failed -> did NOT auto-promote WF3
      assert.deepEqual(seen, ['WF1', 'WF2'])
      assert.equal(db.getTaskWorkflowById(wf1.id)?.status, 'completed')
      assert.equal(db.getTaskWorkflowById(wf2.id)?.status, 'failed')
      assert.equal(db.getTaskWorkflowById(wf3.id)?.status, 'queued')

      // Manual start of queued WF3 succeeds once no workflow is active
      bus.startQueuedTaskWorkflow(task.id, wf3.id)
      await bus.waitForIdle()

      assert.deepEqual(seen, ['WF1', 'WF2', 'WF3'])
      assert.equal(db.getTaskWorkflowById(wf3.id)?.status, 'completed')
    })
  })

  it('spawns zero-context ephemeral agents, leaves no DB agent/session/memory, reports back, and handles cancel/retry/budget', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'EphProj', path: '/tmp/ephproj' })
      const builder = db.createAgent({ project_id: p.id, name: 'builder', role_prompt: 'Build' })
      db.createMemory({ project_id: p.id, agent_id: null, key: 'proj-secret', content: 'DO-NOT-LEAK-PROJ-MEM' })
      db.createMemory({ project_id: p.id, agent_id: builder.id, key: 'agent-secret', content: 'DO-NOT-LEAK-AGENT-MEM' })
      const task = db.createTask({
        project_id: p.id,
        title: 'Ephemeral test',
        worktree_path: '/tmp/eph-wt',
        max_cost_usd: 10,
      })
      db.createMessage({
        project_id: p.id,
        task_id: task.id,
        author_type: 'user',
        author_name: 'user',
        body: 'PRIOR-CHAT-SECRET run blind verification',
        channel: 'user',
        event_type: null,
        mentions: [],
        hop_count: 0,
      })

      let orchTurn = 0
      const capturedRuns = []
      const orchNotices = []
      const events = []

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => events.push(ev),
        runner: makeRunner({
          runOrchestrator: async (opts) => {
            orchTurn += 1
            orchNotices.push(opts.prompt)
            if (orchTurn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [
                    {
                      type: 'delegate_ephemeral',
                      name: 'blind-tester',
                      role_prompt: 'Blind QA runner.',
                      prompt: 'Run npm test independently and report pass/fail.',
                      max_turns: 12,
                    },
                  ],
                }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-eph-1',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [{ type: 'reply_user', message: 'Blind tester passed.' }],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'orch-eph-1',
            }
          },
          run: async (opts) => {
            capturedRuns.push(opts)
            return {
              status: 'completed',
              output: 'All checks ran.\n\n## Report\n12/12 tests passed.',
              error: null,
              costUsd: 0.05,
              sessionCostUsd: 0.05,
              sessionId: 'eph-temp-session',
            }
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(
        task.id,
        'user_message',
        { body: 'Run blind verification' },
        { resetConsecutiveWakes: true },
      )
      await bus.waitForIdle()

      // Ephemeral worker received zero injected context and no resume session
      assert.equal(capturedRuns.length, 1)
      const ephCall = capturedRuns[0]
      assert.equal(ephCall.resumeSessionId, null)
      assert.equal(ephCall.agent.name, 'blind-tester')
      assert.equal(ephCall.maxTurnsOverride, 12)
      assert.match(ephCall.prompt, /# Ephemeral One-Off Agent/)
      assert.match(ephCall.prompt, /Workspace: \/tmp\/eph-wt/)
      assert.match(ephCall.prompt, /Run npm test independently and report pass\/fail\./)
      assert.doesNotMatch(ephCall.prompt, /DO-NOT-LEAK-PROJ-MEM/)
      assert.doesNotMatch(ephCall.prompt, /DO-NOT-LEAK-AGENT-MEM/)
      assert.doesNotMatch(ephCall.prompt, /PRIOR-CHAT-SECRET/)

      // Nothing persisted to agents, task_sessions, or task_memories
      assert.equal(db.listAgents(p.id).length, 1)
      assert.equal(db.listTaskSessions(task.id).length, 0)
      assert.equal(
        db.listTaskMemories(task.id).find((m) => m.key === 'worker:blind-tester:latest'),
        undefined,
      )

      // Run row recorded with agent_id: null, actor_type: 'agent', actor_name: 'blind-tester'
      const ephRun = db.listRuns(p.id, task.id).find((r) => r.actor_name === 'blind-tester')
      assert.ok(ephRun)
      assert.equal(ephRun.agent_id, null)
      assert.equal(ephRun.actor_type, 'agent')
      assert.equal(ephRun.cost_usd, 0.05)

      // Direct retry is rejected with 400
      assert.throws(
        () => bus.retryRun(ephRun.id),
        (err) => err.statusCode === 400 && /Ephemeral/i.test(err.message),
      )

      // Orchestrator woke back up with worker_finished ephemeral=true notice
      assert.equal(orchTurn, 2)
      assert.match(orchNotices[1], /"ephemeral":true/)
      assert.match(orchNotices[1], /12\/12 tests passed/)

      // Worker output posted to Agent Chat
      const agentMsgs = db.listMessages(p.id, 20, 'agents', task.id)
      assert.ok(agentMsgs.some((m) => m.author_name === 'blind-tester' && m.body.includes('12/12 tests passed')))

      // Budget guardrail blocks ephemeral delegation cleanly and records deferred_delegations
      db.updateTask(task.id, { max_cost_usd: 0.1 })
      let budgetOrchTurn = 0
      const budgetBus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async () => {
            budgetOrchTurn += 1
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [
                  {
                    type: 'delegate_ephemeral',
                    name: 'blocked-tester',
                    prompt: 'Should be blocked by budget ceiling.',
                    max_cost_usd: 0.5,
                  },
                ],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'orch-eph-budget',
            }
          },
          run: async () => {
            throw new Error('Should not launch when budget exhausted')
          },
        }),
      })
      budgetBus.enqueueTaskOrchestratorNotice(
        task.id,
        'user_message',
        { body: 'Try again' },
        { resetConsecutiveWakes: true },
      )
      await budgetBus.waitForIdle()
      assert.equal(budgetOrchTurn, 1)
      const guardrail = db.listApprovals(p.id).find((a) => a.kind === 'guardrail_budget' && a.task_id === task.id)
      assert.ok(guardrail)
      assert.match(guardrail.payload_json ?? '', /"type":"delegate_ephemeral"/)
      assert.match(guardrail.payload_json ?? '', /blocked-tester/)
    })
  })

  it('cancels an active ephemeral run cleanly via Orchestrator cancel action and cancelRun', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'EphCancel', path: '/tmp/ephcancel' })
      const task = db.createTask({ project_id: p.id, title: 'Cancel eph', worktree_path: '/tmp/eph-cancel-wt' })
      let releaseWorker
      const workerStarted = new Promise((resolve) => {
        releaseWorker = resolve
      })
      let finishWorker
      const workerGate = new Promise((resolve) => {
        finishWorker = resolve
      })
      let cancelledRunId = null
      let orchTurn = 0

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          runOrchestrator: async () => {
            orchTurn += 1
            if (orchTurn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({
                  actions: [{ type: 'delegate_ephemeral', name: 'slow-qa', prompt: 'Hang until cancelled' }],
                }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-c1',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [
                  { type: 'cancel', agent: 'slow-qa', reason: 'no longer needed' },
                  { type: 'reply_user', message: 'Cancelled slow-qa.' },
                ],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: 'orch-c1',
            }
          },
          run: async (opts) => {
            releaseWorker(opts.runId)
            await workerGate
            return { status: 'cancelled', output: '', error: null, costUsd: 0, sessionCostUsd: 0, sessionId: null }
          },
          cancelRun: (runId) => {
            cancelledRunId = runId
            finishWorker()
            return true
          },
          cancelRunAndWait: async (runId) => {
            cancelledRunId = runId
            finishWorker()
            return true
          },
        }),
      })

      bus.enqueueTaskOrchestratorNotice(
        task.id,
        'user_message',
        { body: 'Start slow-qa' },
        { resetConsecutiveWakes: true },
      )
      const spawnedRunId = await workerStarted

      bus.enqueueTaskOrchestratorNotice(
        task.id,
        'user_message',
        { body: 'Cancel slow-qa' },
        { resetConsecutiveWakes: true },
      )
      await bus.waitForIdle()

      assert.equal(cancelledRunId, spawnedRunId)
      const finishedRun = db.getRun(spawnedRunId)
      assert.equal(finishedRun?.status, 'cancelled')
      assert.equal(db.listAgents(p.id).length, 0)
      const agentMsgs = db.listMessages(p.id, 20, 'agents', task.id)
      assert.ok(agentMsgs.some((m) => m.body.includes('Cancelled @slow-qa: no longer needed')))
    })
  })

  it('posts orchestrator summary in User Chat on workflow_complete with summary and no reply_user', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'WfCompleteSummary', path: '/tmp/wf-complete-summary' })
      db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({ project_id: p.id, title: 'Review PR #1055' })
      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Address PR Comments',
        steps: [{ agent: 'reviewer', gate: 'orchestrator' }],
      })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => ({
            status: 'completed',
            output: 'PR looks clean, CI green.',
            error: null,
            costUsd: 0.01,
            sessionCostUsd: 0.01,
            sessionId: null,
          }),
          runOrchestrator: async () => ({
            status: 'completed',
            output: JSON.stringify({
              actions: [{ type: 'workflow_complete', summary: 'All checks green.' }],
            }),
            error: null,
            costUsd: 0.01,
            sessionCostUsd: 0.01,
            sessionId: 'orch-wf-complete-1',
          }),
        }),
      })

      bus.startTaskWorkflow(task.id)
      await bus.waitForIdle()

      assert.equal(db.getTaskWorkflowById(wf.id)?.status, 'completed')
      const userMsgs = db.listMessages(p.id, 20, 'user', task.id)
      const orchMsg = userMsgs.find((m) => m.author_type === 'agent' && m.author_name === 'orchestrator')
      const sysMsg = userMsgs.find((m) => m.author_type === 'system' && m.body.includes('completed'))
      assert.ok(orchMsg, 'Expected orchestrator message in User Chat')
      assert.equal(orchMsg.body, 'All checks green.')
      assert.ok(sysMsg, 'Expected system completion message in User Chat')
      assert.equal(sysMsg.body, 'Workflow "Address PR Comments" completed')
    })
  })

  it('wakes orchestrator to summarize on workflow_complete without summary and no reply_user', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'WfCompleteEmpty', path: '/tmp/wf-complete-empty' })
      db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({ project_id: p.id, title: 'Review PR #200' })
      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Pr Review',
        steps: [{ agent: 'reviewer', gate: 'orchestrator' }],
      })

      let orchTurn = 0
      const sawPrompts = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => ({
            status: 'completed',
            output: 'Approved with nits.',
            error: null,
            costUsd: 0.01,
            sessionCostUsd: 0.01,
            sessionId: null,
          }),
          runOrchestrator: async (input) => {
            orchTurn += 1
            sawPrompts.push(input.prompt)
            if (orchTurn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'workflow_complete' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-wf-complete-2',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [{ type: 'reply_user', message: 'Summary: Approved with nits.' }],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.02,
              sessionId: 'orch-wf-complete-2',
            }
          },
        }),
      })

      bus.startTaskWorkflow(task.id)
      await bus.waitForIdle()

      assert.equal(db.getTaskWorkflowById(wf.id)?.status, 'completed')
      assert.equal(orchTurn, 2)
      assert.match(sawPrompts[1], /workflow_completed/)
      const userMsgs = db.listMessages(p.id, 20, 'user', task.id)
      const orchMsg = userMsgs.find((m) => m.author_type === 'agent' && m.author_name === 'orchestrator')
      assert.ok(orchMsg)
      assert.equal(orchMsg.body, 'Summary: Approved with nits.')
    })
  })

  it('wakes orchestrator to summarize on workflow_advance past final step with no reply_user', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'WfAdvanceFinal', path: '/tmp/wf-advance-final' })
      db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({ project_id: p.id, title: 'Review PR #300' })
      const wf = db.createTaskWorkflow({
        project_id: p.id,
        task_id: task.id,
        name: 'Pr Review',
        steps: [{ agent: 'reviewer', gate: 'orchestrator' }],
      })

      let orchTurn = 0
      const sawPrompts = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => ({
            status: 'completed',
            output: 'Final step clean.',
            error: null,
            costUsd: 0.01,
            sessionCostUsd: 0.01,
            sessionId: null,
          }),
          runOrchestrator: async (input) => {
            orchTurn += 1
            sawPrompts.push(input.prompt)
            if (orchTurn === 1) {
              return {
                status: 'completed',
                output: JSON.stringify({ actions: [{ type: 'workflow_advance', note: 'LGTM' }] }),
                error: null,
                costUsd: 0.01,
                sessionCostUsd: 0.01,
                sessionId: 'orch-wf-adv-1',
              }
            }
            return {
              status: 'completed',
              output: JSON.stringify({
                actions: [{ type: 'reply_user', message: 'Workflow summary: Final step clean.' }],
              }),
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.02,
              sessionId: 'orch-wf-adv-1',
            }
          },
        }),
      })

      bus.startTaskWorkflow(task.id)
      await bus.waitForIdle()

      assert.equal(db.getTaskWorkflowById(wf.id)?.status, 'completed')
      assert.equal(orchTurn, 2)
      assert.match(sawPrompts[1], /workflow_completed/)
      const userMsgs = db.listMessages(p.id, 20, 'user', task.id)
      const orchMsg = userMsgs.find((m) => m.author_type === 'agent' && m.author_name === 'orchestrator')
      assert.ok(orchMsg)
      assert.equal(orchMsg.body, 'Workflow summary: Final step clean.')
    })
  })

  it('persists task_artifacts CRUD, preserves duplicates as distinct rows, and cleans up on task/project delete & reset', async () => {
    await withTempEnv(async (db) => {
      const p1 = db.createProject({ name: 'ArtProj1', path: '/tmp/art1' })
      const p2 = db.createProject({ name: 'ArtProj2', path: '/tmp/art2' })
      const t1 = db.createTask({ project_id: p1.id, title: 'Task 1' })
      const t2 = db.createTask({ project_id: p1.id, title: 'Task 2' })
      const t3 = db.createTask({ project_id: p2.id, title: 'Task 3' })

      const a1 = db.createTaskArtifact({
        project_id: p1.id,
        task_id: t1.id,
        artifact_id: 'report',
        title: 'First Report',
        description: 'Initial version',
        content: '<h1>v1</h1>',
        agent_name: 'builder',
        run_id: 'run-1',
      })
      const a2 = db.createTaskArtifact({
        project_id: p1.id,
        task_id: t1.id,
        artifact_id: 'report',
        title: 'Second Report',
        media_type: 'image/png',
        content: Buffer.from([137, 80, 78, 71]).toString('base64'),
        is_base64: true,
        agent_name: 'builder',
        run_id: 'run-2',
      })
      db.createTaskArtifact({
        project_id: p1.id,
        task_id: t2.id,
        title: 'Task 2 Artifact',
        content: '<p>t2</p>',
      })
      db.createTaskArtifact({
        project_id: p2.id,
        task_id: t3.id,
        title: 'Project 2 Artifact',
        content: '<p>p2</p>',
      })

      assert.notEqual(a1.id, a2.id)
      assert.equal('content' in a1, false)
      assert.equal(a1.media_type, 'text/html')
      assert.equal(a1.is_base64, false)
      assert.equal(a1.size_bytes, Buffer.byteLength('<h1>v1</h1>', 'utf8'))
      assert.equal(a2.is_base64, true)
      assert.equal(a2.size_bytes, 4)

      const list = db.listTaskArtifacts(t1.id)
      assert.equal(list.length, 2)
      assert.equal(list[0].id, a2.id)
      assert.equal(list[1].id, a1.id)
      assert.equal('content' in list[0], false)

      const full = db.getTaskArtifact(t1.id, a1.id)
      assert.ok(full)
      assert.equal(full.content, '<h1>v1</h1>')
      assert.equal(full.is_base64, false)
      assert.equal(db.getTaskArtifact(t2.id, a1.id), null)

      assert.equal(db.deleteTaskArtifact(t1.id, a1.id), true)
      assert.equal(db.deleteTaskArtifact(t1.id, a1.id), false)
      assert.equal(db.listTaskArtifacts(t1.id).length, 1)

      // Deleting task cascades its artifacts
      db.deleteTask(t1.id)
      assert.deepEqual(db.listTaskArtifacts(t1.id), [])
      assert.equal(db.listTaskArtifacts(t2.id).length, 1)

      // resetProjectData clears p1 artifacts but keeps p2 intact
      db.resetProjectData(p1.id)
      assert.deepEqual(db.listTaskArtifacts(t2.id), [])
      assert.equal(db.listTaskArtifacts(t3.id).length, 1)

      // deleteProject cascades p2 artifacts
      db.deleteProject(p2.id)
      assert.deepEqual(db.listTaskArtifacts(t3.id), [])
    })
  })

  it('wires runner onArtifact in events.ts to persist task_artifacts and emit task_artifact_created', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'ArtEvents', path: '/tmp/art-events' })
      const builder = db.createAgent({
        project_id: p.id,
        name: 'builder',
        role_prompt: 'Build',
      })
      const task = db.createTask({ project_id: p.id, title: 'Build dashboard' })
      const events = []

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        emit: (ev) => events.push(ev),
        runner: makeRunner({
          run: async (input) => {
            input.onArtifact?.({
              artifactId: 'arch-diagram',
              title: 'Architecture Diagram',
              description: 'System overview',
              mediaType: 'text/html',
              content: '<div>diagram</div>',
            })
            return {
              status: 'completed',
              output: 'Created diagram.\n\n## Report\n- Built architecture diagram',
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: null,
            }
          },
        }),
      })

      bus.wakeAgent(builder.id, 'Draw architecture', task.id)
      await bus.waitForIdle()

      const stored = db.listTaskArtifacts(task.id)
      assert.equal(stored.length, 1)
      assert.equal(stored[0].artifact_id, 'arch-diagram')
      assert.equal(stored[0].title, 'Architecture Diagram')
      assert.equal(stored[0].agent_name, 'builder')
      assert.ok(stored[0].run_id)

      const sse = events.find((e) => e.type === 'task_artifact_created')
      assert.ok(sse)
      assert.equal(sse.projectId, p.id)
      assert.equal(sse.taskId, task.id)
      assert.equal(sse.artifact.id, stored[0].id)
      assert.equal('content' in sse.artifact, false)
    })
  })
})
