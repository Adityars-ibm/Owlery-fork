import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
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
        runner: {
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
                sessionId: 'sess-task-a',
              }
            }
            return {
              status: 'completed',
              output: 'Finished task B',
              error: null,
              costUsd: 0.01,
              sessionId: 'sess-task-b',
            }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
      })

      const msgA = db.createMessage({
        project_id: p.id,
        task_id: tA.id,
        author_type: 'user',
        author_name: 'user',
        body: '@builder do task A',
        mentions: ['builder'],
        hop_count: 0,
      })
      const msgB = db.createMessage({
        project_id: p.id,
        task_id: tB.id,
        author_type: 'user',
        author_name: 'user',
        body: '@builder do task B',
        mentions: ['builder'],
        hop_count: 0,
      })

      bus.dispatchMessage(msgA)
      bus.dispatchMessage(msgB)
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

      // Replies stayed scoped to their tasks
      assert.equal(db.listMessages(p.id, undefined, undefined, tA.id).length, 2)
      assert.equal(db.listMessages(p.id, undefined, undefined, tB.id).length, 2)

      // Completed tasks skip dispatch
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
      await bus.waitForIdle()
      assert.equal(seenTasks.length, callsBefore)
    })
  })

  it('posts a non-dispatching system notice on the triggering board when a run fails', async () => {
    await withTempEnv(async (db) => {
      const p = db.createProject({ name: 'FailNotice', path: '/tmp/failnotice' })
      db.createAgent({ project_id: p.id, name: 'researcher', role_prompt: 'Research' })
      const task = db.createTask({ project_id: p.id, title: 'Investigate' })

      const bus = createEventBus({
        db,
        apiUrl: 'http://127.0.0.1:8787',
        runner: {
          run: async () => ({
            status: 'failed',
            output: '',
            error: 'Bob run did not complete (status: max_cost_exceeded)',
            costUsd: 1.0,
            sessionId: null,
          }),
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
      })

      const trigger = db.createMessage({
        project_id: p.id,
        task_id: task.id,
        channel: 'agents',
        author_type: 'user',
        author_name: 'user',
        body: '@researcher check logs',
        mentions: ['researcher'],
        hop_count: 0,
      })
      bus.dispatchMessage(trigger)
      await bus.waitForIdle()

      const msgs = db.listMessages(p.id, undefined, 'agents', task.id)
      const notice = msgs.find((m) => m.author_type === 'system')
      assert.ok(notice, 'expected system failure notice on triggering board')
      assert.match(notice.body, /Run failed for @researcher/)
      assert.match(notice.body, /max_cost_exceeded/)
      assert.deepEqual(notice.mentions, [])
      assert.equal(db.listRuns(p.id).length, 1)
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
        runner: {
          run: async (input) => {
            input.onActivity?.('Reading index.ts')
            return {
              status: 'completed',
              output: 'Done',
              error: null,
              costUsd: 0.01,
              sessionId: 'sess-act-1',
            }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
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
        runner: {
          run: async (input) => {
            input.onDelta?.('Hello ')
            input.onDelta?.('Hello world')
            return {
              status: 'completed',
              output: 'Hello world',
              error: null,
              costUsd: 0.01,
              sessionId: 'sess-delta-sse',
            }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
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
        runner: {
          run: async (input) => {
            seenPrompts.push(input.prompt)
            return {
              status: seenPrompts.length === 1 ? 'failed' : 'completed',
              output: seenPrompts.length === 1 ? '' : 'Retried OK',
              error: seenPrompts.length === 1 ? 'boom' : null,
              costUsd: 0.01,
            }
          },
          cancelRun: () => false,
          getActiveRunIds: () => [],
        },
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
      assert.equal(seenPrompts[1].match(/CUSTOM_MANUAL_PROMPT/g)?.length, 1)
      assert.equal(seenPrompts[1].match(/# Agent Identity/g)?.length, 1)

      // Retry triggered run preserves trigger_message_id
      const trigger = db.createMessage({
        project_id: p.id,
        task_id: task.id,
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
})
