import type { Agent, Message, MessageChannel, OwleryDb, Run, Task } from './db.ts'
import { buildContinuationPrompt, buildPrompt } from './bob.ts'
import type { BobRunner } from './bob.ts'
import { createTaskWorktree } from './worktree.ts'

const PR_URL_RE = /https:\/\/github\.com\/[^\s)\]>]+\/pull\/\d+/i

export interface SseEvent {
  type: string
  projectId: string | null
  payload?: unknown
}

export interface EventBusOptions {
  db: OwleryDb
  runner: BobRunner
  apiUrl: string | (() => string)
  maxHops?: number
  emit?: (event: SseEvent) => void
  worktreeRoot?: string
}

interface QueuedTask {
  runId: string
  agentId: string
  projectId: string
  taskId: string | null
  triggerMessage: Message | null
  promptOverride: string | null
  hopCount: number
}

interface HttpError extends Error {
  statusCode?: number
}

function makeHttpError(message: string, statusCode: number): HttpError {
  const err = new Error(message) as HttpError
  err.statusCode = statusCode
  return err
}

function makeLaneKey(agentId: string, taskId: string | null): string {
  return `${taskId ?? 'project'}:${agentId}`
}

export function parseMentions(body: string): string[] {
  const stripped = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
  const mentions: string[] = []
  const seen = new Set<string>()
  const regex = /(?:^|[\s([{"'.,;:!?])@([a-zA-Z0-9_-]+)/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(stripped)) !== null) {
    const name = match[1].toLowerCase()
    if (!seen.has(name)) {
      seen.add(name)
      mentions.push(name)
    }
  }
  return mentions
}

export function createEventBus(options: EventBusOptions) {
  const { db, runner } = options
  const maxHops = options.maxHops ?? 5
  const emit = options.emit ?? (() => {})
  const getApiUrl = () => (typeof options.apiUrl === 'function' ? options.apiUrl() : options.apiUrl)

  const queues = new Map<string, QueuedTask[]>()
  const runningKeys = new Set<string>()
  const activeRunIdByKey = new Map<string, string>()
  const activeCountByAgent = new Map<string, number>()
  const workerPromises = new Set<Promise<void>>()

  function enrichTask(task: Task) {
    return {
      ...task,
      sessions: db.listTaskSessions(task.id),
    }
  }

  function hasQueuedForAgent(agentId: string): boolean {
    for (const queue of queues.values()) {
      if (queue.some((item) => item.agentId === agentId)) {
        return true
      }
    }
    return false
  }

  function getRecentMessagesForRun(
    projectId: string,
    taskId: string | null,
    agentId: string,
    currentRunId: string | null,
    isResumed: boolean,
  ): Message[] {
    const messages = taskId
      ? db.listMessages(projectId, 15, undefined, taskId)
      : db.listMessages(projectId, 15)
    if (!isResumed) return messages

    const runs = db.listRuns(projectId, taskId)
    const lastRun = runs.find(
      (r) =>
        r.id !== currentRunId &&
        r.agent_id === agentId &&
        (r.status === 'completed' || r.status === 'failed'),
    )
    if (!lastRun) return messages
    const cutoff = lastRun.finished_at || lastRun.started_at
    if (!cutoff) return messages
    return messages.filter((m) => m.created_at > cutoff)
  }

  function enqueueTask(
    agent: Agent,
    triggerMessage: Message | null,
    promptOverride: string | null,
    hopCount: number,
    taskId: string | null,
  ): Run {
    const project = db.getProject(agent.project_id)
    if (!project) {
      throw makeHttpError(`Project ${agent.project_id} not found`, 404)
    }

    const task = taskId ? db.getTask(taskId) : null
    const sessionId = taskId
      ? (db.getTaskSession(taskId, agent.id)?.bob_session_id ?? null)
      : agent.bob_session_id

    const projectMemories = db.listProjectMemories(agent.project_id)
    const agentMemories = db.listAgentMemories(agent.project_id, agent.id)
    const recentMessages = getRecentMessagesForRun(
      agent.project_id,
      taskId,
      agent.id,
      null,
      Boolean(sessionId),
    )

    const promptInput = {
      project,
      agent,
      projectMemories,
      agentMemories,
      recentMessages,
      task,
      triggerMessage,
      promptOverride,
    }
    const prompt = sessionId
      ? buildContinuationPrompt(promptInput)
      : buildPrompt(promptInput)

    const run = db.createRun({
      project_id: agent.project_id,
      task_id: taskId,
      agent_id: agent.id,
      trigger_message_id: triggerMessage?.id ?? null,
      status: 'queued',
      prompt,
    })

    emit({ type: 'run.created', projectId: agent.project_id, payload: run })

    const laneKey = makeLaneKey(agent.id, taskId)
    const queue = queues.get(laneKey) ?? []
    queue.push({
      runId: run.id,
      agentId: agent.id,
      projectId: agent.project_id,
      taskId,
      triggerMessage,
      promptOverride,
      hopCount,
    })
    queues.set(laneKey, queue)

    startWorkerIfNeeded(laneKey)
    return run
  }

  function startWorkerIfNeeded(laneKey: string): void {
    if (runningKeys.has(laneKey)) return
    runningKeys.add(laneKey)

    const worker = drainLaneQueue(laneKey).finally(() => {
      runningKeys.delete(laneKey)
      activeRunIdByKey.delete(laneKey)
      workerPromises.delete(worker)

      const remaining = queues.get(laneKey)
      if (remaining && remaining.length > 0) {
        startWorkerIfNeeded(laneKey)
      }
    })
    workerPromises.add(worker)
  }

  async function drainLaneQueue(laneKey: string): Promise<void> {
    while (true) {
      const queue = queues.get(laneKey)
      if (!queue || queue.length === 0) break

      const item = queue.shift()!
      if (queue.length === 0) {
        queues.delete(laneKey)
      }

      const existingRun = db.getRun(item.runId)
      if (!existingRun || existingRun.status === 'cancelled') {
        continue
      }

      const agent = db.getAgent(item.agentId)
      const project = db.getProject(item.projectId)
      let task = item.taskId ? db.getTask(item.taskId) : null
      if (!agent || !project || (item.taskId && (!task || task.status === 'done'))) {
        const cancelled = db.updateRun(item.runId, {
          status: 'cancelled',
          error: item.taskId && (!task || task.status === 'done')
            ? 'Task was completed or deleted before execution'
            : 'Agent or project was deleted before execution',
          finished_at: new Date().toISOString(),
        })
        if (cancelled) {
          emit({ type: 'run.updated', projectId: item.projectId, payload: cancelled })
        }
        continue
      }

      if (task && task.worktree_path === null && agent.name.toLowerCase() === 'builder') {
        const { worktreePath, branchName } = createTaskWorktree(
          project.path,
          task.id,
          task.title,
          options.worktreeRoot,
        )
        if (worktreePath || branchName) {
          task =
            db.updateTask(task.id, {
              worktree_path: worktreePath,
              branch_name: branchName,
            }) ?? task
          emit({
            type: 'task.updated',
            projectId: project.id,
            payload: enrichTask(task),
          })
        }
      }

      const resumeSessionId = item.taskId
        ? (db.getTaskSession(item.taskId, agent.id)?.bob_session_id?.trim() || null)
        : (agent.bob_session_id?.trim() || null)

      // Rebuild prompt right before execution so the agent sees the latest board & memories.
      const promptInput = {
        project,
        agent,
        projectMemories: db.listProjectMemories(project.id),
        agentMemories: db.listAgentMemories(project.id, agent.id),
        recentMessages: getRecentMessagesForRun(
          project.id,
          item.taskId,
          agent.id,
          item.runId,
          Boolean(resumeSessionId),
        ),
        task,
        triggerMessage: item.triggerMessage,
        promptOverride: item.promptOverride,
      }
      const fallbackPrompt = buildPrompt({
        ...promptInput,
        recentMessages: item.taskId
          ? db.listMessages(project.id, 15, undefined, item.taskId)
          : db.listMessages(project.id, 15),
      })
      const freshPrompt = resumeSessionId ? buildContinuationPrompt(promptInput) : fallbackPrompt

      const taskLabel = task ? task.title : 'project'
      const startedAt = new Date().toISOString()
      activeRunIdByKey.set(laneKey, item.runId)
      const startedRun = db.updateRun(item.runId, {
        status: 'running',
        prompt: freshPrompt,
        started_at: startedAt,
      })
      if (startedRun) {
        emit({ type: 'run.updated', projectId: project.id, payload: startedRun })
      }
      console.log(
        `[run] start agent=${agent.name} task="${taskLabel}" resume=${Boolean(resumeSessionId)} run=${item.runId.slice(0, 8)}`,
      )

      const prevCount = activeCountByAgent.get(agent.id) ?? 0
      activeCountByAgent.set(agent.id, prevCount + 1)
      if (prevCount === 0 && agent.status !== 'paused') {
        const runningAgent = db.updateAgent(agent.id, { status: 'running' })
        if (runningAgent) {
          emit({ type: 'agent.updated', projectId: project.id, payload: runningAgent })
        }
      }

      let result
      try {
        result = await runner.run({
          runId: item.runId,
          project,
          agent,
          task,
          prompt: freshPrompt,
          fallbackPrompt,
          resumeSessionId,
          hopCount: item.hopCount,
          apiUrl: getApiUrl(),
          onActivity: (activity) => {
            emit({
              type: 'run.activity',
              projectId: project.id,
              payload: {
                runId: item.runId,
                taskId: item.taskId,
                agentId: agent.id,
                agentName: agent.name,
                activity,
              },
            })
          },
        })
      } finally {
        activeRunIdByKey.delete(laneKey)
        const nextCount = Math.max(0, (activeCountByAgent.get(agent.id) ?? 1) - 1)
        if (nextCount === 0) {
          activeCountByAgent.delete(agent.id)
        } else {
          activeCountByAgent.set(agent.id, nextCount)
        }
      }

      const finishedAt = new Date().toISOString()
      const durationSec = ((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000).toFixed(1)
      if (result.status === 'completed') {
        console.log(
          `[run] done agent=${agent.name} task="${taskLabel}" status=completed cost=$${result.costUsd.toFixed(4)} duration=${durationSec}s run=${item.runId.slice(0, 8)}`,
        )
      } else {
        console.error(
          `[run] done agent=${agent.name} task="${taskLabel}" status=${result.status} cost=$${result.costUsd.toFixed(4)} duration=${durationSec}s run=${item.runId.slice(0, 8)} error="${result.error ?? ''}"`,
        )
      }

      const finishedRun = db.updateRun(item.runId, {
        status: result.status,
        output: result.output,
        error: result.error,
        cost_usd: result.costUsd,
        finished_at: finishedAt,
      })
      if (finishedRun) {
        emit({ type: 'run.updated', projectId: project.id, payload: finishedRun })
      }

      const latestAgent = db.getAgent(agent.id)
      let taskUpdated = false

      if (item.taskId && result.sessionId) {
        const latestTask = db.getTask(item.taskId)
        if (latestTask && latestTask.status === 'open' && latestAgent) {
          const existingSession = db.getTaskSession(item.taskId, agent.id)
          if (existingSession?.bob_session_id !== result.sessionId) {
            db.upsertTaskSession(item.taskId, agent.id, result.sessionId)
            taskUpdated = true
          }
        }
      }

      if (latestAgent) {
        const agentPatch: { status?: 'idle'; bob_session_id?: string } = {}
        if (!item.taskId && result.sessionId && result.sessionId !== latestAgent.bob_session_id) {
          agentPatch.bob_session_id = result.sessionId
        }
        const stillRunning = (activeCountByAgent.get(agent.id) ?? 0) > 0
        if (latestAgent.status !== 'paused' && !stillRunning && !hasQueuedForAgent(agent.id)) {
          agentPatch.status = 'idle'
        }
        if (Object.keys(agentPatch).length > 0) {
          const updatedAgent = db.updateAgent(agent.id, agentPatch)
          if (updatedAgent) {
            emit({ type: 'agent.updated', projectId: project.id, payload: updatedAgent })
          }
        }
      }

      if (item.taskId && result.status === 'completed' && result.output) {
        const prMatch = result.output.match(PR_URL_RE)
        if (prMatch) {
          const latestTask = db.getTask(item.taskId)
          if (latestTask && latestTask.pr_url !== prMatch[0]) {
            db.updateTask(item.taskId, { pr_url: prMatch[0] })
            taskUpdated = true
          }
        }
      }

      if (taskUpdated && item.taskId) {
        const updatedTask = db.getTask(item.taskId)
        if (updatedTask) {
          emit({
            type: 'task.updated',
            projectId: project.id,
            payload: enrichTask(updatedTask),
          })
        }
      }

      if (result.status === 'failed' && db.getProject(project.id)) {
        const failMsg = db.createMessage({
          project_id: project.id,
          task_id: item.taskId,
          thread_id: item.triggerMessage?.thread_id ?? null,
          author_type: 'system',
          author_name: 'owlery',
          body: `Run failed for @${latestAgent?.name ?? agent.name}: ${result.error || 'Unknown error'} (see Runs tab for details)`,
          channel: item.triggerMessage?.channel ?? 'user',
          event_type: null,
          mentions: [],
          hop_count: item.hopCount,
        })
        emit({ type: 'message.created', projectId: project.id, payload: failMsg })
      } else if (result.status === 'completed' && result.output.trim() && db.getProject(project.id)) {
        const body = result.output.trim()
        const mentions = parseMentions(body)
        const projectAgents = db.listAgents(project.id)
        const selfLower = (latestAgent?.name ?? agent.name).toLowerCase()
        const hasOtherAgentMention = mentions.some(
          (m) => m !== selfLower && projectAgents.some((a) => a.name.toLowerCase() === m),
        )
        const replyChannel: MessageChannel =
          hasOtherAgentMention || item.triggerMessage?.channel === 'agents' ? 'agents' : 'user'

        const replyMsg = db.createMessage({
          project_id: project.id,
          task_id: item.taskId,
          thread_id: item.triggerMessage?.thread_id ?? null,
          author_type: 'agent',
          author_name: latestAgent?.name ?? agent.name,
          body,
          channel: replyChannel,
          event_type: null,
          mentions,
          hop_count: item.hopCount + 1,
        })
        emit({ type: 'message.created', projectId: project.id, payload: replyMsg })
        dispatchMessage(replyMsg)
      }
    }
  }

  function dispatchMessage(message: Message): Run[] {
    if (message.task_id) {
      const task = db.getTask(message.task_id)
      if (!task || task.status === 'done') return []
    }

    const agents = db.listAgents(message.project_id)
    const mentionSet = new Set(message.mentions.map((m) => m.toLowerCase()))

    const matching = agents.filter((agent) => {
      if (agent.status === 'paused') return false
      const lowerName = agent.name.toLowerCase()
      if (message.author_type === 'agent' && message.author_name.toLowerCase() === lowerName) {
        return false
      }
      const mentioned = mentionSet.has(lowerName)
      const subscribed =
        Boolean(message.event_type) && agent.subscriptions.includes(message.event_type!)
      return mentioned || subscribed
    })

    if (matching.length === 0) return []

    if (message.hop_count >= maxHops) {
      const sysMsg = db.createMessage({
        project_id: message.project_id,
        task_id: message.task_id,
        thread_id: message.thread_id,
        author_type: 'system',
        author_name: 'owlery',
        body: `Loop guard halted dispatch after ${maxHops} hops (triggered by ${message.author_type}:${message.author_name}).`,
        channel: message.channel,
        event_type: null,
        mentions: [],
        hop_count: message.hop_count,
      })
      emit({ type: 'message.created', projectId: message.project_id, payload: sysMsg })
      return []
    }

    const queuedRuns: Run[] = []
    for (const agent of matching) {
      const run = enqueueTask(agent, message, null, message.hop_count, message.task_id)
      queuedRuns.push(run)
    }
    return queuedRuns
  }

  function wakeAgent(
    agentId: string,
    promptOverride?: string | null,
    taskId?: string | null,
  ): Run {
    const agent = db.getAgent(agentId)
    if (!agent) {
      throw makeHttpError('Agent not found', 404)
    }
    if (agent.status === 'paused') {
      throw makeHttpError(`Agent "${agent.name}" is paused`, 409)
    }
    const normalizedTaskId = taskId ?? null
    if (normalizedTaskId) {
      const task = db.getTask(normalizedTaskId)
      if (!task || task.project_id !== agent.project_id) {
        throw makeHttpError('Task not found in this project', 404)
      }
      if (task.status === 'done') {
        throw makeHttpError(`Task "${task.title}" is already completed`, 409)
      }
    }
    return enqueueTask(agent, null, promptOverride ?? null, 0, normalizedTaskId)
  }

  function cancelRun(runId: string): Run | null {
    const existing = db.getRun(runId)
    if (!existing) return null

    if (existing.status === 'queued') {
      const laneKey = makeLaneKey(existing.agent_id, existing.task_id)
      const queue = queues.get(laneKey)
      if (queue) {
        const nextQueue = queue.filter((item) => item.runId !== runId)
        if (nextQueue.length === 0) {
          queues.delete(laneKey)
        } else {
          queues.set(laneKey, nextQueue)
        }
      }
      const updated = db.updateRun(runId, {
        status: 'cancelled',
        finished_at: new Date().toISOString(),
      })
      if (updated) {
        emit({ type: 'run.updated', projectId: updated.project_id, payload: updated })
      }
      return updated
    }

    if (existing.status === 'running') {
      runner.cancelRun(runId)
      return existing
    }

    return existing
  }

  async function waitForIdle(): Promise<void> {
    while (workerPromises.size > 0 || queues.size > 0) {
      const pending = Array.from(workerPromises)
      if (pending.length === 0) break
      await Promise.all(pending)
    }
  }

  return {
    emit,
    dispatchMessage,
    wakeAgent,
    cancelRun,
    waitForIdle,
    getActiveRunIdForAgent: (agentId: string, taskId: string | null = null) =>
      activeRunIdByKey.get(makeLaneKey(agentId, taskId)) ?? null,
  }
}

export type EventBus = ReturnType<typeof createEventBus>
