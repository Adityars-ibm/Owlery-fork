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

      // Direct user @mention dispatch works inside Task Rooms; agent non-user messages do not dispatch
      const agentMsgA = db.createMessage({
        project_id: p.id,
        task_id: tA.id,
        author_type: 'agent',
        author_name: 'reviewer',
        body: '@builder do task A',
        mentions: ['builder'],
        hop_count: 1,
      })
      assert.equal(bus.dispatchMessage(agentMsgA).length, 0)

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

      // Task Room outputs stream directly to User Chat
      assert.equal(db.listMessages(p.id, undefined, 'user', tA.id).filter((m) => m.author_name === 'builder').length, 1)
      assert.equal(db.listMessages(p.id, undefined, 'user', tB.id).filter((m) => m.author_name === 'builder').length, 1)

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

      const msgs = db.listMessages(p.id, undefined, 'user', task.id)
      const notice = msgs.find((m) => m.author_type === 'system')
      assert.ok(notice, 'expected system failure notice on user board')
      assert.match(notice.body, /Run failed for @researcher/)
      assert.match(notice.body, /max_cost_exceeded/)
      assert.deepEqual(notice.mentions, [])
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
        channel: 'user',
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
        channel: 'user',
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

      // Retry manual wake preserves original prompt override (not double-wrapped)
      const manualRun = bus.wakeAgent(a.id, 'CUSTOM_MANUAL_PROMPT', task.id)
      await bus.waitForIdle()
      const manualRetry = bus.retryRun(manualRun.id)
      assert.notEqual(manualRetry.id, manualRun.id)
      assert.equal(manualRetry.task_id, task.id)
      assert.equal(manualRetry.trigger_message_id, null)
      await bus.waitForIdle()
      const triggerSection = seenPrompts[1].slice(seenPrompts[1].indexOf('## Trigger'))
      assert.equal(triggerSection.match(/CUSTOM_MANUAL_PROMPT/g)?.length, 1)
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

  it('routes untagged Task Room messages to engineer -> builder -> first non-paused agent, and explicit @reviewer directly', async () => {
    await withTempEnv(async (db) => {
      const dispatched = []
      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async (input) => {
            dispatched.push({ projectId: input.project.id, taskId: input.task?.id ?? null, agent: input.agent.name })
            return {
              status: 'completed',
              output: `Handled by ${input.agent.name}`,
              error: null,
              costUsd: 0.01,
              sessionCostUsd: 0.01,
              sessionId: `sess-${input.agent.name}`,
            }
          },
        }),
      })

      // Project 1: engineer + reviewer -> untagged goes to engineer, explicit @reviewer goes to reviewer
      const p1 = db.createProject({ name: 'EngProj', path: '/tmp/engproj' })
      db.createAgent({ project_id: p1.id, name: 'reviewer', role_prompt: 'Review' })
      db.createAgent({ project_id: p1.id, name: 'engineer', role_prompt: 'Build' })
      const t1 = db.createTask({ project_id: p1.id, title: 'Task 1' })

      const m1 = db.createMessage({
        project_id: p1.id,
        task_id: t1.id,
        channel: 'user',
        author_type: 'user',
        author_name: 'user',
        body: 'Please implement caching',
        mentions: [],
        hop_count: 0,
      })
      bus.dispatchMessage(m1)
      await bus.waitForIdle()

      const m2 = db.createMessage({
        project_id: p1.id,
        task_id: t1.id,
        channel: 'user',
        author_type: 'user',
        author_name: 'user',
        body: 'Check this @reviewer please',
        mentions: parseMentions('Check this @reviewer please'),
        hop_count: 0,
      })
      bus.dispatchMessage(m2)
      await bus.waitForIdle()

      // Project 2: builder + reviewer (no engineer) -> fallback to builder
      const p2 = db.createProject({ name: 'BldProj', path: '/tmp/bldproj' })
      db.createAgent({ project_id: p2.id, name: 'reviewer', role_prompt: 'Review' })
      db.createAgent({ project_id: p2.id, name: 'builder', role_prompt: 'Build' })
      const t2 = db.createTask({ project_id: p2.id, title: 'Task 2' })
      const m3 = db.createMessage({
        project_id: p2.id,
        task_id: t2.id,
        channel: 'user',
        author_type: 'user',
        author_name: 'user',
        body: 'Fix bug',
        mentions: [],
        hop_count: 0,
      })
      bus.dispatchMessage(m3)
      await bus.waitForIdle()

      // Project 3: paused-first + qa -> fallback to first non-paused agent (qa)
      const p3 = db.createProject({ name: 'FallbackProj', path: '/tmp/fallbackproj' })
      db.createAgent({ project_id: p3.id, name: 'paused-lead', role_prompt: 'Paused', status: 'paused' })
      db.createAgent({ project_id: p3.id, name: 'qa', role_prompt: 'QA' })
      const t3 = db.createTask({ project_id: p3.id, title: 'Task 3' })
      const m4 = db.createMessage({
        project_id: p3.id,
        task_id: t3.id,
        channel: 'user',
        author_type: 'user',
        author_name: 'user',
        body: 'Run checks',
        mentions: [],
        hop_count: 0,
      })
      bus.dispatchMessage(m4)
      await bus.waitForIdle()

      assert.deepEqual(dispatched, [
        { projectId: p1.id, taskId: t1.id, agent: 'engineer' },
        { projectId: p1.id, taskId: t1.id, agent: 'reviewer' },
        { projectId: p2.id, taskId: t2.id, agent: 'builder' },
        { projectId: p3.id, taskId: t3.id, agent: 'qa' },
      ])

      // Replies land directly in channel='user'
      const userMsgs = db.listMessages(p1.id, 20, 'user', t1.id)
      assert.ok(userMsgs.some((m) => m.author_name === 'engineer' && m.body === 'Handled by engineer'))
      assert.ok(userMsgs.some((m) => m.author_name === 'reviewer' && m.body === 'Handled by reviewer'))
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

  it('reconciles stale running/queued runs, agents, and workflows on startup', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'FullStartupRec', path: '/tmp/fullstartuprec' })
      const a = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review', status: 'running' })
      const openTask = db.createTask({ project_id: p.id, title: 'Open task' })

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

  it('captures prose PR refs using source_url', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'ReviewerReport', path: '/tmp/reviewer-report' })
      const reviewer = db.createAgent({ project_id: p.id, name: 'reviewer', role_prompt: 'Review' })
      const task = db.createTask({
        project_id: p.id,
        title: 'Issue 12 review',
        source_url: 'https://github.com/acme/widget/issues/12',
      })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => ({
            status: 'completed',
            output: 'Reviewed PR #77.',
            error: null,
            costUsd: 0.03,
            sessionCostUsd: 0.03,
            sessionId: null,
          }),
        }),
      })

      bus.wakeAgent(reviewer.id, 'Review it', task.id)
      await bus.waitForIdle()

      assert.equal(db.getTask(task.id).pr_url, 'https://github.com/acme/widget/pull/77')
    })
  })

  it('creates lazy worktrees for non-builder agents (detached for read-only PR workflows)', async () => {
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

        let seenT1Worktree = null
        const bus = createEventBus({
          db,
          apiUrl: 'http://127.0.0.1:8787',
          worktreeRoot: wtRoot,
          runner: makeRunner({
            run: async (input) => {
              seenT1Worktree = input.task.worktree_path
              return { status: 'completed', output: 'looks good', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: null }
            },
          }),
        })

        bus.wakeAgent(reviewer.id, 'review PR', t1.id)
        await bus.waitForIdle()

        assert.ok(seenT1Worktree && fs.existsSync(seenT1Worktree))
        assert.equal(db.getTask(t1.id).worktree_path, seenT1Worktree)
      })
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true })
      fs.rmSync(wtRoot, { recursive: true, force: true })
    }
  })

  it('exposes hasActiveWorkersForTask and supports interrupt: true cancel-then-send', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'Interrupt', path: '/tmp/interrupt' })
      const engineer = db.createAgent({ project_id: p.id, name: 'engineer', role_prompt: 'Build' })
      const task = db.createTask({ project_id: p.id, title: 'Interrupt task' })

      let releaseWorker
      const workerGate = new Promise((r) => {
        releaseWorker = r
      })
      let workerStarted
      const workerStartedP = new Promise((r) => {
        workerStarted = r
      })
      let runs = 0
      const cancelled = []

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: makeRunner({
          run: async () => {
            runs += 1
            if (runs === 1) {
              workerStarted()
              await workerGate
              return { status: 'cancelled', output: '', error: null, costUsd: 0.01, sessionCostUsd: 0.01, sessionId: 'e1' }
            }
            return { status: 'completed', output: 'Interrupted ok', error: null, costUsd: 0.01, sessionCostUsd: 0.02, sessionId: 'e1' }
          },
          cancelRun: (runId) => {
            cancelled.push(runId)
            releaseWorker()
            return true
          },
          cancelRunAndWait: async (runId) => {
            cancelled.push(runId)
            releaseWorker()
            return true
          },
        }),
      })

      assert.equal(bus.hasActiveWorkersForTask(task.id), false)
      bus.wakeAgent(engineer.id, 'first', task.id)
      assert.equal(bus.hasActiveWorkersForTask(task.id), true)
      await workerStartedP
      assert.equal(bus.hasActiveWorkersForTask(task.id), true)

      const m = db.createMessage({
        project_id: p.id,
        task_id: task.id,
        channel: 'user',
        author_type: 'user',
        author_name: 'user',
        body: 'Switch course',
        mentions: [],
        hop_count: 0,
      })
      bus.dispatchMessage(m, undefined, { interrupt: true })
      await bus.waitForIdle()
      assert.equal(bus.hasActiveWorkersForTask(task.id), false)
      assert.equal(cancelled.length, 1)
      assert.equal(runs, 2)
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

  it('hydrates fresh worker PR snapshot, persists last_pr_head_sha, and emits unchanged 1-liner then delta', async () => {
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
            body: 'INLINE_COMMENT_BODY_FOR_REVIEWER',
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
            body: 'INLINE_COMMENT_BODY_FOR_REVIEWER',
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
        }),
      })

      // (a) Fresh worker run receives ## PR Snapshot and persists last_pr_head_sha
      bus.wakeAgent(reviewer.id, 'Please review PR #850', task.id)
      await bus.waitForIdle()

      assert.equal(providerCalls[0].taskId, task.id)
      assert.deepEqual(providerCalls[0].opts, { fresh: true, maxAgeMs: 30_000 })
      assert.match(workerPrompts[0], /## PR Snapshot/)
      assert.match(workerPrompts[0], new RegExp(`Head SHA: ${sha1}`))
      assert.match(workerPrompts[0], /INLINE_COMMENT_BODY_FOR_REVIEWER/)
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
