import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Agent, Memory, Message, Project, Task } from './db.ts'

const MAX_BUFFER_BYTES = 5 * 1024 * 1024
const SIGKILL_DELAY_MS = 3000

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url))
const OWLERY_CLI_PATH = path.join(SERVER_DIR, 'owlery-cli.mjs')

export interface ParsedBobResult {
  status: string
  lastMessage: string
  costUsd: number
  maxCostUsd: number
  taskId: string | null
  raw: Record<string, unknown>
}

export interface WorkflowContext {
  workflowId: string
  workflowName: string
  stepIndex: number
  totalSteps: number
  stepAgent: string
  stepInstruction?: string
  gate: string
  leadAgent: string | null
  isLeadReview: boolean
  isFinalReview?: boolean
  loopCount: number
  maxLoops: number
  stepsSummary: string
  reviewNote?: string | null
}

export interface BuildPromptInput {
  project: Project
  agent: Agent
  projectMemories: Memory[]
  agentMemories: Memory[]
  recentMessages: Message[]
  task?: Task | null
  triggerMessage?: Message | null
  promptOverride?: string | null
  workflowContext?: WorkflowContext | null
}

export interface RunAgentInput {
  runId: string
  project: Project
  agent: Agent
  task?: Task | null
  prompt: string
  fallbackPrompt?: string | null
  resumeSessionId?: string | null
  hopCount: number
  apiUrl: string
  workflowContext?: WorkflowContext | null
  onActivity?: (activity: string) => void
  onDelta?: (text: string) => void
}

export interface RunAgentResult {
  status: 'completed' | 'failed' | 'cancelled'
  output: string
  error: string | null
  costUsd: number
  sessionId: string | null
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface BobRunnerOptions {
  spawnFn?: SpawnFn
  bobBin?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readNonNegativeNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null
  }
  return value
}

export function checkBobAvailable(bobBin?: string): boolean {
  const bin = bobBin || process.env.OWLERY_BOB_BIN || 'bob'
  const res = spawnSync(bin, ['--version'], {
    stdio: 'ignore',
    timeout: 3000,
  })
  return !res.error && res.status === 0
}

export function formatToolActivity(toolName: string, parameters?: unknown): string {
  const rawName = toolName.trim()
  const name = rawName.toLowerCase()
  const params = isRecord(parameters) ? parameters : null

  if ((name === 'execute_command' || name === 'run_command') && params) {
    if (typeof params.command === 'string' && params.command.trim()) {
      const firstLine = params.command.trim().split(/\r?\n/)[0].trim()
      const truncated = firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine
      return `Running: ${truncated}`
    }
  }

  if ((name === 'read_file' || name === 'view_file') && params) {
    if (typeof params.path === 'string' && params.path.trim()) {
      return `Reading ${path.basename(params.path.trim())}`
    }
  }

  if (
    (name === 'edit_file' ||
      name === 'replace_in_file' ||
      name === 'write_file' ||
      name === 'write_to_file') &&
    params
  ) {
    if (typeof params.path === 'string' && params.path.trim()) {
      return `Editing ${path.basename(params.path.trim())}`
    }
  }

  if ((name === 'search_files' || name === 'grep' || name === 'list_files') && params) {
    if (typeof params.pattern === 'string' && params.pattern.trim()) {
      return `Searching ${params.pattern.trim()}`
    }
    if (typeof params.path === 'string' && params.path.trim()) {
      return `Searching ${path.basename(params.path.trim())}`
    }
  }

  return `Using ${rawName || 'tool'}`
}

export function parseBobResult(stdout: string): ParsedBobResult | null {
  const lines = stdout.split(/\r?\n/)
  let assistantTurnText = ''
  let lastNonEmptyAssistantText = ''
  let lastResult: Record<string, unknown> | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!isRecord(parsed)) continue

      if (parsed.type === 'tool_use' || parsed.type === 'tool_result') {
        if (assistantTurnText.trim()) {
          lastNonEmptyAssistantText = assistantTurnText.trim()
        }
        assistantTurnText = ''
      } else if (
        parsed.type === 'message' &&
        parsed.role === 'assistant' &&
        typeof parsed.content === 'string'
      ) {
        assistantTurnText += parsed.content
        if (assistantTurnText.trim()) {
          lastNonEmptyAssistantText = assistantTurnText.trim()
        }
      } else if (parsed.type === 'result') {
        lastResult = parsed
      }
    } catch {
      // Ignore malformed/non-result lines while scanning.
    }
  }

  if (!lastResult) return null

  const stats = isRecord(lastResult.stats) ? lastResult.stats : null
  const costUsd = (stats ? readNonNegativeNumber(stats.session_costs) : null) ?? 0
  const maxCostUsd = (stats ? readNonNegativeNumber(stats.max_cost) : null) ?? 0
  const streamedMessage = assistantTurnText.trim() || lastNonEmptyAssistantText.trim()
  const lastMessage =
    typeof lastResult.last_message === 'string' && lastResult.last_message.trim()
      ? lastResult.last_message
      : typeof lastResult.output === 'string' && lastResult.output.trim()
        ? lastResult.output
        : streamedMessage
  const status =
    typeof lastResult.status === 'string' && lastResult.status.trim()
      ? lastResult.status.trim()
      : 'success'
  const rawTaskId =
    (stats && typeof stats.task_id === 'string' && stats.task_id.trim()) ||
    (typeof lastResult.task_id === 'string' && lastResult.task_id.trim()) ||
    (typeof lastResult.session_id === 'string' && lastResult.session_id.trim()) ||
    null

  return {
    status,
    lastMessage,
    costUsd,
    maxCostUsd,
    taskId: rawTaskId,
    raw: lastResult,
  }
}

function formatMemories(memories: Memory[]): string {
  if (memories.length === 0) return '(none)'
  return memories.map((m) => `- ${m.key}: ${m.content}`).join('\n')
}

interface FormatMessagesOptions {
  maxCount: number
  maxPerMessageChars: number
  maxTotalChars: number
  excludeMessageId?: string
}

function formatMessages(messages: Message[], options: FormatMessagesOptions): string {
  const { maxCount, maxPerMessageChars, maxTotalChars, excludeMessageId } = options
  const filtered = excludeMessageId
    ? messages.filter((m) => m.id !== excludeMessageId)
    : messages
  const candidates = filtered.slice(-maxCount)
  if (candidates.length === 0) return '(no prior messages)'

  const selected: string[] = []
  let totalChars = 0
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const m = candidates[i]
    const boardLabel = m.channel === 'agents' ? '[agent-board]' : '[user-board]'
    const eventSuffix = m.event_type ? ` [event:${m.event_type}]` : ''
    const hopSuffix = m.hop_count > 0 ? ` (hop ${m.hop_count})` : ''
    const body =
      m.body.length > maxPerMessageChars
        ? `${m.body.slice(0, maxPerMessageChars)}… [truncated]`
        : m.body
    const line = `[${m.created_at}] ${boardLabel} ${m.author_type}:${m.author_name}${eventSuffix}${hopSuffix}: ${body}`
    const addedLen = selected.length === 0 ? line.length : line.length + 1
    if (selected.length > 0 && totalChars + addedLen > maxTotalChars) {
      break
    }
    selected.push(line)
    totalChars += addedLen
  }
  selected.reverse()
  return selected.join('\n')
}

function formatTrigger(triggerMessage?: Message | null, promptOverride?: string | null, agentName?: string): string[] {
  if (promptOverride && promptOverride.trim()) {
    return [promptOverride.trim()]
  }
  if (triggerMessage) {
    const boardLabel = triggerMessage.channel === 'agents' ? '[agent-board]' : '[user-board]'
    const eventInfo = triggerMessage.event_type ? ` [event:${triggerMessage.event_type}]` : ''
    return [
      `Triggered by ${boardLabel} ${triggerMessage.author_type}:${triggerMessage.author_name}${eventInfo} (hop ${triggerMessage.hop_count}):`,
      triggerMessage.body,
    ]
  }
  return [`Manual wake requested for @${agentName ?? 'agent'}. Review the project board and continue your responsibilities.`]
}

function formatActiveTask(task: Task | null | undefined, project: Project): string[] {
  if (!task) return []
  const lines: string[] = [`## Active Task`, `Title: ${task.title}`]
  if (task.description) {
    lines.push(`Description: ${task.description}`)
  }
  if (task.branch_name) {
    lines.push(`Branch: ${task.branch_name}`)
  }
  lines.push(`Workspace: ${task.worktree_path || project.path}`)
  if (task.pr_url) {
    lines.push(`PR URL: ${task.pr_url}`)
  }
  lines.push(`Messages posted via \`owlery post\` automatically stay scoped to this task.`)
  if (task.scope && task.scope.trim()) {
    lines.push(``, `## Task Scope`, task.scope.trim())
  }
  return lines
}

function formatWorkflowContext(wf: WorkflowContext | null | undefined): string[] {
  if (!wf) return []
  const lines: string[] = [
    `## Active Workflow`,
    `Workflow: ${wf.workflowName}`,
    wf.isLeadReview
      ? wf.isFinalReview
        ? `Role: Lead Final End-to-End Review (all ${wf.totalSteps} steps finished)`
        : `Role: Lead Review after Step ${wf.stepIndex + 1} of ${wf.totalSteps} (${wf.stepAgent})`
      : `Step: ${wf.stepIndex + 1} of ${wf.totalSteps} (${wf.stepAgent}) | Gate: ${wf.gate}`,
    `Loops: ${wf.loopCount}/${wf.maxLoops}`,
  ]
  if (wf.leadAgent) {
    lines.push(`Lead Agent: ${wf.leadAgent}`)
  }
  if (wf.stepsSummary) {
    lines.push(``, `Pipeline Status:`, wf.stepsSummary)
  }
  if (!wf.isLeadReview && wf.stepInstruction && wf.stepInstruction.trim()) {
    lines.push(``, `Step Instruction: ${wf.stepInstruction.trim()}`)
  }
  if (wf.reviewNote && wf.reviewNote.trim()) {
    lines.push(``, `Review Note / Feedback: ${wf.reviewNote.trim()}`)
  }

  if (wf.isLeadReview) {
    lines.push(
      ``,
      `### Lead Supervision Instructions`,
      wf.isFinalReview
        ? `All pipeline steps have finished. Verify the overall task output against the task scope and decide whether to complete the workflow, send a step back for fixes, or pause/escalate.`
        : `Review the output of Step ${wf.stepIndex + 1} (${wf.stepAgent}) against the task scope and decide how to proceed.`,
      `You MUST control the workflow using one of these CLI commands:`,
      `- \`owlery workflow status\` — inspect current workflow state`,
      `- \`owlery workflow advance ["note"]\` — approve this step and advance to the next step`,
      `- \`owlery workflow send-back <stepIndexOrAgentName> "<feedback>"\` — send work back for revisions (counts toward loop limit)`,
      `- \`owlery workflow complete "<summary>"\` — mark the entire workflow complete (posts \`<summary>\` to **User Chat** for the user)`,
      `- \`owlery workflow pause "<reason>"\` — pause the workflow for human review`,
      `- \`owlery ask "<title>" "<brief>"\` — escalate a decision to the user's Needs You inbox`,
      `- **Board routing**: Internal review output posts to **Agent Chat**. Calling \`owlery workflow complete "<summary>"\` posts \`<summary>\` to **User Chat** for the user.`,
    )
  } else {
    const isFinalNoLead = !wf.leadAgent && wf.stepIndex === wf.totalSteps - 1
    lines.push(
      ``,
      `**Automated pipeline**: Owlery handles pipeline advancement automatically when your run completes. Do NOT \`@mention\` the next step agent unless asking for help outside the pipeline.`,
      isFinalNoLead
        ? `- **Board routing**: This is the final step with no Lead, so your output posts to **User Chat**.`
        : `- **Board routing**: Your default output posts to **Agent Chat** for handoff to the next agent/Lead. Use \`owlery post "<brief update>" --board user\` only for concise user-facing updates.`,
      `- **Missing details guard**: If required details, context, or acceptance criteria are missing or ambiguous, do NOT guess or start making changes — ask the user via \`owlery ask "<title>" "<what you need>"\` (Needs You) before proceeding.`,
    )
  }
  return lines
}

function collaborationInstructions(): string[] {
  return [
    `## Owlery Collaboration Tools`,
    `Owlery has two separate boards (messages above are tagged [user-board] or [agent-board]):`,
    `- **Agent Board**: Post detailed working notes, investigation findings, technical artifacts, or \`@peer\` handoffs via \`owlery post "..." --board agents [--event <type>] [--thread <id>]\`.`,
    `- **User Board**: Post concise, user-readable summaries and decisions via \`owlery post "<message>" --board user\`.`,
    `- **Needs You Approval Inbox**: \`owlery ask "<title>" "<brief>" [--brief-file <path>] [--next <agent>] [--next-prompt "<msg>"] [--event <type>]\` — submits a brief to the user's **Needs You** inbox; when the user approves, Owlery automatically wakes \`--next <agent>\` (or you if omitted). Format briefs as clean Markdown bullets (one option per line, \`**bold**\` names, plus a clear \`**Recommendation:**\` line) rather than a single dense paragraph; supports \`\\n\` or \`--brief-file <path>\`. Do NOT \`@mention\` the next agent directly when waiting for user approval.`,
    `- Save agent memory: \`owlery remember "<key>" "<content>"\``,
    `- Save shared project memory: \`owlery remember "<key>" "<content>" --shared\``,
    `- Write long specs or research to files in the repo and post concise summaries + file paths to the board; save only durable facts (1–3 sentences) to memory.`,
    `- **\`@mention\` wakeup discipline**: \`@mention\` is a wakeup trigger. ONLY \`@mention\` another agent when you genuinely need them to wake up and execute the next step. NEVER \`@mention\` a teammate just to refer to their role, say LGTM/approved, or when replying to a standalone user request (use plain names without \`@\`, e.g. \`builder\`, when just referencing a role).`,
    `Keep your final reply (when not handing off to another @agent) concise and user-readable (summary + decisions) — it posts to the **User Board** (or **Agent Board** if triggered from there).`,
  ]
}

function continuationReminder(): string[] {
  return [
    `## Tools`,
    `- \`owlery post "<msg>" --board user|--board agents [--event <type>]\` | \`owlery remember "<key>" "<content>" [--shared]\` | \`owlery ask "<title>" "<brief>" [--next <agent>]\``,
    `- **\`@mention\` wakeup discipline**: ONLY \`@mention\` another agent when you genuinely need them to wake up; NEVER \`@mention\` a teammate just to refer to their role, say LGTM/approved, or when replying to a standalone user request.`,
    `- Final replies without another @agent post to the User Board (or Agent Board if triggered there).`,
  ]
}

export function buildPrompt(input: BuildPromptInput): string {
  const {
    project,
    agent,
    projectMemories,
    agentMemories,
    recentMessages,
    task,
    triggerMessage,
    promptOverride,
    workflowContext,
  } = input

  const parts: string[] = [
    `# Agent Identity`,
    `Name: ${agent.name}`,
    `Project: ${project.name} (${project.path})`,
  ]
  if (project.description) {
    parts.push(`Project Description: ${project.description}`)
  }
  parts.push(``, `## Role Instructions`, agent.role_prompt)

  const taskLines = formatActiveTask(task, project)
  if (taskLines.length > 0) {
    parts.push(``, ...taskLines)
  }

  const workflowLines = formatWorkflowContext(workflowContext)
  if (workflowLines.length > 0) {
    parts.push(``, ...workflowLines)
  }

  parts.push(``, `## Project Memory (Shared)`, formatMemories(projectMemories))
  parts.push(``, `## Agent Memory (${agent.name})`, formatMemories(agentMemories))
  parts.push(
    ``,
    `## Recent Board Messages`,
    formatMessages(recentMessages, {
      maxCount: 8,
      maxPerMessageChars: 500,
      maxTotalChars: 4000,
      excludeMessageId: triggerMessage?.id,
    }),
  )

  parts.push(``, `## Trigger`, ...formatTrigger(triggerMessage, promptOverride, agent.name))
  parts.push(``, ...collaborationInstructions())

  return parts.join('\n')
}

export function buildContinuationPrompt(input: BuildPromptInput): string {
  const {
    project,
    agent,
    projectMemories,
    agentMemories,
    recentMessages,
    task,
    triggerMessage,
    promptOverride,
    workflowContext,
  } = input

  const parts: string[] = [
    `# Resumed Session Update`,
    `Agent: ${agent.name} | Project: ${project.name}`,
  ]
  const taskLines = formatActiveTask(task, project)
  if (taskLines.length > 0) {
    parts.push(``, ...taskLines)
  }
  const workflowLines = formatWorkflowContext(workflowContext)
  if (workflowLines.length > 0) {
    parts.push(``, ...workflowLines)
  }
  parts.push(
    ``,
    `## Project Memory (Shared)`,
    formatMemories(projectMemories),
    ``,
    `## Agent Memory (${agent.name})`,
    formatMemories(agentMemories),
    ``,
    `## Recent Board Messages`,
    formatMessages(recentMessages, {
      maxCount: 3,
      maxPerMessageChars: 400,
      maxTotalChars: 1500,
      excludeMessageId: triggerMessage?.id,
    }),
    ``,
    `## Trigger`,
    ...formatTrigger(triggerMessage, promptOverride, agent.name),
    ``,
    ...continuationReminder(),
  )

  return parts.join('\n')
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function ensureShimDir(): string {
  const shimDir = path.join(os.tmpdir(), 'owlery-shim')
  fs.mkdirSync(shimDir, { recursive: true })
  const shimPath = path.join(shimDir, 'owlery')
  const script = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(OWLERY_CLI_PATH)} "$@"\n`
  fs.writeFileSync(shimPath, script, { encoding: 'utf8', mode: 0o755 })
  try {
    fs.chmodSync(shimPath, 0o755)
  } catch {
    // Ignore chmod failures on filesystems that don't support POSIX modes.
  }
  return shimDir
}

function isRawToolOutputOnly(trimmed: string): boolean {
  if (/^Successfully replaced \d+ occurrence\(s\)/i.test(trimmed)) return true
  if (/^Found \d+ matches\b/i.test(trimmed)) return true
  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (nonEmptyLines.length === 0) return false
  return nonEmptyLines.every(
    (line) =>
      /^\S+\s+\|\s+\d+\s*[+-]*$/.test(line) ||
      /^\d+ files? changed\b/i.test(line),
  )
}

function appendCapped(current: string, chunk: Buffer | string, keepTail: boolean): string {
  const next = current + chunk.toString()
  if (next.length <= MAX_BUFFER_BYTES) return next
  return keepTail ? next.slice(next.length - MAX_BUFFER_BYTES) : next.slice(0, MAX_BUFFER_BYTES)
}

interface ActiveProcess {
  child: ChildProcess
  cancelled: boolean
  killTimer: NodeJS.Timeout | null
}

export function createBobRunner(options: BobRunnerOptions = {}) {
  const spawnImpl: SpawnFn = options.spawnFn ?? spawn
  const bobBin = options.bobBin || process.env.OWLERY_BOB_BIN || 'bob'
  const active = new Map<string, ActiveProcess>()

  function runOnce(
    input: RunAgentInput,
    prompt: string,
    resumeSessionId: string | null,
    env: NodeJS.ProcessEnv,
  ): Promise<RunAgentResult> {
    const workspacePath = input.task?.worktree_path || input.project.path
    const allowSubagents = input.agent.name.toLowerCase() === 'builder'
    const allowMcp = Boolean(input.agent.allow_mcp)
    const disabledGroups: string[] = []
    if (!allowSubagents) disabledGroups.push('subagent')
    if (!allowMcp) disabledGroups.push('mcp')
    const args: string[] = [
      'run',
      '--format',
      'stream-json',
      '--trust',
      ...(disabledGroups.length > 0 ? ['--disable-tool-groups', disabledGroups.join(',')] : []),
      ...(allowMcp ? [] : ['--disable-mcp']),
      ...(allowSubagents ? [] : ['--disable-subagents']),
      '--log-level',
      'error',
      '--workspace',
      workspacePath,
    ]
    if (resumeSessionId) {
      args.push('--resume', resumeSessionId)
    }
    if (input.agent.max_turns !== null && input.agent.max_turns > 0) {
      args.push('--max-turns', String(input.agent.max_turns))
    }
    if (input.agent.max_cost_usd !== null && input.agent.max_cost_usd > 0) {
      args.push('--max-cost', String(input.agent.max_cost_usd))
    }
    args.push('--', prompt)

    return new Promise<RunAgentResult>((resolve) => {
      let stdout = ''
      let stderr = ''
      let lineBuffer = ''
      let lastActivity = ''
      let writingNotified = false
      let streamText = ''
      let settled = false

      const emitActivity = (activity: string) => {
        if (!input.onActivity || !activity || activity === lastActivity) return
        lastActivity = activity
        try {
          input.onActivity(activity)
        } catch {
          // Ignore activity listener errors so runs keep executing cleanly.
        }
      }

      const emitDelta = (text: string) => {
        if (!input.onDelta) return
        try {
          input.onDelta(text)
        } catch {
          // Ignore delta listener errors so runs keep executing cleanly.
        }
      }

      const processStreamLine = (rawLine: string) => {
        if (!input.onActivity && !input.onDelta) return
        const trimmed = rawLine.trim()
        if (!trimmed.startsWith('{')) return
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (!isRecord(parsed)) return
          if (parsed.type === 'tool_use') {
            streamText = ''
            if (typeof parsed.tool_name === 'string') {
              writingNotified = false
              emitActivity(formatToolActivity(parsed.tool_name, parsed.parameters))
            }
          } else if (parsed.type === 'tool_result') {
            streamText = ''
          } else if (parsed.type === 'message' && parsed.role === 'assistant') {
            if (!writingNotified) {
              writingNotified = true
              emitActivity('Writing response…')
            }
            if (typeof parsed.content === 'string') {
              streamText += parsed.content
              emitDelta(streamText)
            }
          }
        } catch {
          // Ignore malformed/partial lines.
        }
      }

      const finish = (result: RunAgentResult) => {
        if (settled) return
        settled = true
        const entry = active.get(input.runId)
        if (entry?.killTimer) {
          clearTimeout(entry.killTimer)
        }
        active.delete(input.runId)
        resolve(result)
      }

      let child: ChildProcess
      try {
        child = spawnImpl(bobBin, args, {
          cwd: workspacePath,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (err) {
        finish({
          status: 'failed',
          output: '',
          error: err instanceof Error ? err.message : String(err),
          costUsd: 0,
          sessionId: null,
        })
        return
      }

      const entry: ActiveProcess = {
        child,
        cancelled: false,
        killTimer: null,
      }
      active.set(input.runId, entry)

      child.stdout?.on('data', (chunk: Buffer | string) => {
        const text = chunk.toString()
        stdout = appendCapped(stdout, text, true)
        if (input.onActivity || input.onDelta) {
          lineBuffer += text
          const lines = lineBuffer.split(/\r?\n/)
          lineBuffer = lines.pop() ?? ''
          for (const line of lines) {
            processStreamLine(line)
          }
        }
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderr = appendCapped(stderr, chunk, false)
      })

      child.once('error', (err) => {
        if (entry.cancelled) {
          finish({ status: 'cancelled', output: '', error: null, costUsd: 0, sessionId: null })
          return
        }
        finish({
          status: 'failed',
          output: '',
          error: err instanceof Error ? err.message : String(err),
          costUsd: 0,
          sessionId: null,
        })
      })

      child.once('close', (code, signal) => {
        if (lineBuffer.trim()) {
          processStreamLine(lineBuffer)
          lineBuffer = ''
        }
        if (entry.cancelled) {
          finish({ status: 'cancelled', output: '', error: null, costUsd: 0, sessionId: null })
          return
        }

        const parsed = parseBobResult(stdout)
        if (parsed) {
          const normalizedStatus = parsed.status.toLowerCase()
          const isSuccessStatus =
            normalizedStatus === 'success' || normalizedStatus === 'completed'
          if (!isSuccessStatus) {
            finish({
              status: 'failed',
              output: '',
              error: `Bob run did not complete (status: ${parsed.status})`,
              costUsd: parsed.costUsd,
              sessionId: null,
            })
            return
          }
          if (code !== 0) {
            finish({
              status: 'failed',
              output: '',
              error:
                stderr.trim() ||
                (typeof parsed.raw.error === 'string' ? parsed.raw.error : null) ||
                `Bob exited with status ${parsed.status} (code=${code}, signal=${signal})`,
              costUsd: parsed.costUsd,
              sessionId: null,
            })
            return
          }
          if (parsed.maxCostUsd > 0 && parsed.costUsd >= parsed.maxCostUsd) {
            finish({
              status: 'failed',
              output: '',
              error: `Bob run stopped early: reached max cost limit ($${parsed.costUsd.toFixed(2)} / $${parsed.maxCostUsd.toFixed(2)})`,
              costUsd: parsed.costUsd,
              sessionId: null,
            })
            return
          }
          const trimmedMessage = parsed.lastMessage.trim()
          const isEchoedPrompt =
            trimmedMessage.length > 0 &&
            (trimmedMessage === prompt.trim() ||
              trimmedMessage.startsWith('# Resumed Session Update') ||
              trimmedMessage.startsWith('# Agent Identity'))
          if (isEchoedPrompt) {
            finish({
              status: 'failed',
              output: '',
              error:
                'Bob returned the input prompt without generating a reply (likely hit cumulative --max-cost on resumed session)',
              costUsd: parsed.costUsd,
              sessionId: null,
            })
            return
          }
          if (trimmedMessage.length > 0 && isRawToolOutputOnly(trimmedMessage)) {
            finish({
              status: 'failed',
              output: '',
              error:
                'Bob run stopped mid-tool execution without a final response (likely hit turn/cost limit)',
              costUsd: parsed.costUsd,
              sessionId: null,
            })
            return
          }
          finish({
            status: 'completed',
            output: parsed.lastMessage,
            error: null,
            costUsd: parsed.costUsd,
            sessionId: parsed.taskId ?? resumeSessionId ?? null,
          })
          return
        }

        finish({
          status: 'failed',
          output: '',
          error:
            stderr.trim() ||
            (code === 0
              ? 'Bob exited without emitting a JSON result'
              : `Bob exited with code=${code} signal=${signal}`),
          costUsd: 0,
          sessionId: null,
        })
      })
    })
  }

  async function run(input: RunAgentInput): Promise<RunAgentResult> {
    const shimDir = ensureShimDir()
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH'
    const existingPath = process.env[pathKey] || ''
    const nextPath = existingPath ? `${shimDir}${path.delimiter}${existingPath}` : shimDir

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [pathKey]: nextPath,
      OWLERY_API_URL: input.apiUrl,
      OWLERY_PROJECT_ID: input.project.id,
      OWLERY_TASK_ID: input.task?.id || '',
      OWLERY_AGENT_ID: input.agent.id,
      OWLERY_AGENT_NAME: input.agent.name,
      OWLERY_HOP_COUNT: String(input.hopCount),
      ...(input.workflowContext
        ? {
            OWLERY_WORKFLOW_ID: input.workflowContext.workflowId,
            OWLERY_WORKFLOW_STEP: String(input.workflowContext.stepIndex),
          }
        : {}),
    }

    const resumeSessionId = input.resumeSessionId?.trim() || null
    const firstResult = await runOnce(input, input.prompt, resumeSessionId, env)
    if (resumeSessionId && firstResult.status === 'failed') {
      try {
        input.onActivity?.('Resumed session failed — retrying fresh…')
      } catch {
        // Ignore activity listener errors so fallback retry still runs.
      }
      const retryPrompt = input.fallbackPrompt || input.prompt
      const retryResult = await runOnce(input, retryPrompt, null, env)
      return {
        ...retryResult,
        costUsd: firstResult.costUsd + retryResult.costUsd,
      }
    }
    return firstResult
  }

  function cancelRun(runId: string): boolean {
    const entry = active.get(runId)
    if (!entry) return false
    entry.cancelled = true
    try {
      entry.child.kill('SIGTERM')
    } catch {
      // Process may have already exited.
    }
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => {
        try {
          entry.child.kill('SIGKILL')
        } catch {
          // Process may have already exited.
        }
      }, SIGKILL_DELAY_MS)
      entry.killTimer.unref()
    }
    return true
  }

  return {
    run,
    cancelRun,
    getActiveRunIds: () => Array.from(active.keys()),
  }
}

export type BobRunner = ReturnType<typeof createBobRunner>
