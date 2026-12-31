import { execFile, spawn, spawnSync } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Agent, Memory, Message, Project, Task } from './db.ts'
import type { PrCommentSummary, PrStatusSnapshot } from './github.ts'

const execFileAsync = promisify(execFile)

const MAX_BUFFER_BYTES = 5 * 1024 * 1024
const MAX_LINE_BUFFER_BYTES = 4 * 1024 * 1024
const SIGKILL_DELAY_MS = 3000
const EXIT_DRAIN_GRACE_MS = 1000
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000
const MAX_TOMBSTONES = 1000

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
  loopCount: number
  maxLoops: number
  stepsSummary: string
  reviewNote?: string | null
  status?: string
}

export interface PrWorktreeStatus {
  synced: boolean
  localHeadSha: string | null
  dirty: boolean
  error?: string
}

// Compatible both before and after `headRefOid: string | null` lands on PrStatusSnapshot.
export type PrStatusForPrompt = Omit<PrStatusSnapshot, 'headRefOid'> & {
  headRefOid?: string | null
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
  lastRunCutoff?: string | null
  prStatus?: PrStatusForPrompt | null
  lastPrHeadSha?: string | null
  prWorktreeStatus?: PrWorktreeStatus | null
}

export const DEFAULT_EPHEMERAL_STEP_ROLE_PROMPT =
  'You are a fresh, zero-context workflow step agent. You have no prior chat history or saved agent memory. Execute the assigned step directly in the workspace, verify your work, and reply concisely with your findings and results.'

export interface BuildEphemeralStepPromptInput {
  project: Project
  agentName: string
  rolePrompt?: string | null
  task: Task
  workflowContext: WorkflowContext
  promptOverride?: string | null
  prStatus?: PrStatusForPrompt | null
  prWorktreeStatus?: PrWorktreeStatus | null
}

export interface CapturedBobArtifact {
  artifactId: string | null
  title: string
  description: string
  mediaType: string
  content: string
}

export interface RunAgentInput {
  runId: string
  project: Project
  agent: Agent
  task?: Task | null
  prompt: string
  fallbackPrompt?: string | null
  resumeSessionId?: string | null
  resumeCumulativeCostUsd?: number
  maxTurnsOverride?: number | null
  effectiveRunCapUsd?: number | null
  hopCount: number
  apiUrl: string
  workflowContext?: WorkflowContext | null
  onActivity?: (activity: string) => void
  onDelta?: (text: string, delta: string, reset?: boolean) => void
  onArtifact?: (artifact: CapturedBobArtifact) => void
}

export interface RunAgentResult {
  status: 'completed' | 'failed' | 'cancelled'
  output: string
  error: string | null
  costUsd: number
  sessionCostUsd: number
  sessionId: string | null
  usedFreshFallback?: boolean
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface BobRunnerOptions {
  spawnFn?: SpawnFn
  bobBin?: string
  runTimeoutMs?: number
  idleTimeoutMs?: number
  deltaThrottleMs?: number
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

const BOB_AVAILABILITY_TTL_MS = 30_000
const bobAvailabilityCache = new Map<string, { value: boolean; expiresAt: number }>()

export function checkBobAvailable(bobBin?: string): boolean {
  const bin = bobBin || process.env.OWLERY_BOB_BIN || 'bob'
  const res = spawnSync(bin, ['--version'], {
    stdio: 'ignore',
    timeout: 3000,
  })
  return !res.error && res.status === 0
}

export async function checkBobAvailableAsync(bobBin?: string): Promise<boolean> {
  const bin = bobBin || process.env.OWLERY_BOB_BIN || 'bob'
  const now = Date.now()
  const cached = bobAvailabilityCache.get(bin)
  if (cached && cached.expiresAt > now) {
    return cached.value
  }
  let available = false
  try {
    await execFileAsync(bin, ['--version'], { timeout: 3000 })
    available = true
  } catch {
    available = false
  }
  bobAvailabilityCache.set(bin, { value: available, expiresAt: now + BOB_AVAILABILITY_TTL_MS })
  return available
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

const PROJECT_MEMORY_INDEX_MAX_ENTRIES = 25
const PROJECT_MEMORY_INDEX_PREVIEW_CHARS = 120
const PROJECT_MEMORY_INDEX_MAX_TOTAL_CHARS = 2500
const AGENT_MEMORY_MAX_ENTRY_CHARS = 600
const AGENT_MEMORY_MAX_TOTAL_CHARS = 2500
const TASK_SCOPE_MAX_CHARS = 2000

const PROJECT_MEMORY_PULL_HINT =
  'Fetch full entries on demand via `owlery memory get "<key>" --shared` or `owlery memory search "<query>"`.'

function formatProjectMemoryIndex(memories: Memory[]): string {
  const filtered = memories.filter((m) => !m.key.startsWith('task:'))
  if (filtered.length === 0) return ''
  const lines: string[] = []
  let totalChars = 0
  let omitted = 0
  for (let i = 0; i < filtered.length; i += 1) {
    if (lines.length >= PROJECT_MEMORY_INDEX_MAX_ENTRIES) {
      omitted = filtered.length - i
      break
    }
    const m = filtered[i]
    const collapsed = m.content.replace(/\s+/g, ' ').trim()
    const preview =
      collapsed.length > PROJECT_MEMORY_INDEX_PREVIEW_CHARS
        ? `${collapsed.slice(0, PROJECT_MEMORY_INDEX_PREVIEW_CHARS - 1)}…`
        : collapsed
    const line = `- ${m.key}: ${preview}`
    const addedLen = lines.length === 0 ? line.length : line.length + 1
    if (lines.length > 0 && totalChars + addedLen > PROJECT_MEMORY_INDEX_MAX_TOTAL_CHARS) {
      omitted = filtered.length - i
      break
    }
    lines.push(line)
    totalChars += addedLen
  }
  if (omitted > 0) {
    lines.push(`- ... (${omitted} more omitted)`)
  }
  lines.push(PROJECT_MEMORY_PULL_HINT)
  return lines.join('\n')
}

function formatAgentMemories(memories: Memory[]): string {
  if (memories.length === 0) return ''
  const lines: string[] = []
  let totalChars = 0
  let omitted = 0
  for (let i = 0; i < memories.length; i += 1) {
    const m = memories[i]
    const content = truncateText(m.content, AGENT_MEMORY_MAX_ENTRY_CHARS)
    const line = `- ${m.key}: ${content}`
    const addedLen = lines.length === 0 ? line.length : line.length + 1
    if (lines.length > 0 && totalChars + addedLen > AGENT_MEMORY_MAX_TOTAL_CHARS) {
      omitted = memories.length - i
      break
    }
    lines.push(line)
    totalChars += addedLen
  }
  if (omitted > 0) {
    lines.push(`- ... (${omitted} more omitted)`)
  }
  return lines.join('\n')
}

function isNoisyBoardMessage(m: Message): boolean {
  if (
    m.author_type === 'system' &&
    m.body.startsWith('Workflow "') &&
    m.body.includes(' → ')
  ) {
    return true
  }
  return false
}

interface FormatMessagesOptions {
  maxCount: number
  maxPerMessageChars: number
  maxTotalChars: number
  excludeMessageId?: string
  authorMaxChars?: Record<string, number>
}

function formatMessages(messages: Message[], options: FormatMessagesOptions): string {
  const { maxCount, maxPerMessageChars, maxTotalChars, excludeMessageId, authorMaxChars } = options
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
    const perMsgLimit =
      m.author_type === 'agent'
        ? (authorMaxChars?.[m.author_name] ??
            authorMaxChars?.[m.author_name.toLowerCase()] ??
            maxPerMessageChars)
        : maxPerMessageChars
    const body =
      m.body.length > perMsgLimit
        ? `${m.body.slice(0, perMsgLimit)}… [truncated]`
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

function formatActiveTask(
  task: Task | null | undefined,
  project: Project,
  opts?: { includeScope?: boolean },
): string[] {
  if (!task) return []
  const includeScope = opts?.includeScope ?? true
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
  if (includeScope && task.scope && task.scope.trim()) {
    lines.push(``, `## Task Scope`, truncateText(task.scope.trim(), TASK_SCOPE_MAX_CHARS))
  }
  return lines
}

function formatWorkflowContext(wf: WorkflowContext | null | undefined): string[] {
  if (!wf) return []
  const lines: string[] = [
    `## Active Workflow`,
    `Workflow: ${wf.workflowName}`,
    wf.status ? `Status: ${wf.status}` : '',
    `Step: ${wf.stepIndex + 1} of ${wf.totalSteps} (${wf.stepAgent}) | Gate: ${wf.gate}`,
    `Loops: ${wf.loopCount}/${wf.maxLoops}`,
  ].filter(Boolean)
  if (wf.stepsSummary) {
    lines.push(``, `Pipeline Status:`, wf.stepsSummary)
  }
  if (wf.stepInstruction && wf.stepInstruction.trim()) {
    lines.push(``, `Step Instruction: ${wf.stepInstruction.trim()}`)
  }
  if (wf.reviewNote && wf.reviewNote.trim()) {
    lines.push(``, `Review Note / Feedback: ${wf.reviewNote.trim()}`)
  }

  lines.push(
    ``,
    `**Automated pipeline**: Owlery advances the pipeline automatically when your run completes. Do NOT \`@mention\` other agents.`,
    `- **Direct reply**: Your output streams directly to the user in the Task Room chat.`,
    `- **Missing details guard**: If required details, context, or acceptance criteria are missing or ambiguous, do NOT guess — call \`owlery ask "<title>" "<what you need>"\` (Needs You) before proceeding.`,
  )
  return lines
}

function collaborationInstructions(): string[] {
  return [
    `## Owlery Tools`,
    `- **Direct reply**: Your reply streams directly to the user in this Task Room.`,
    `- **Needs You Approval Inbox**: \`owlery ask "<title>" "<brief>" [--brief-file <path>]\` — submits a decision or question brief to the user's **Needs You** inbox.`,
    `- **Artifacts**: Publish rich visual deliverables (HTML reports, diagrams, SVGs, screenshots, Markdown docs) to the Task Room's **Artifacts** tab via \`owlery artifact create "<title>" --file <path> [--description "<summary>"]\` — never write outside the workspace (e.g. \`~\`) or run \`open\`, remove temporary files afterward so \`git status\` stays clean, and keep HTML/SVG static/CSS-only (inline CSS & \`data:\` images work; \`<script>\` is blocked by sandbox CSP).`,
    `- Query memory on demand: \`owlery memory list [--shared|--mine|--all]\` | \`owlery memory get "<key>"\` | \`owlery memory search "<query>"\``,
    `- Save private agent memory: \`owlery remember "<key>" "<content>"\``,
    `- Save shared project memory: \`owlery remember "<key>" "<content>" --shared\``,
    `- **Workflows**: Inspect saved templates with \`owlery workflow list\`, check status with \`owlery workflow status\`, or propose a workflow for user approval with \`owlery workflow propose (--template <id-or-name> | --name "<name>" --steps '<json>') [--prompt "<msg>"]\`.`,
    `- **Status updates**: Optionally post short progress notes via \`owlery post "<msg>" --board user\`.`,
  ]
}

function continuationReminder(): string[] {
  return [
    `## Tools`,
    `- \`owlery post "<msg>" --board user\` | \`owlery remember "<key>" "<content>" [--shared]\` | \`owlery ask "<title>" "<brief>"\` | \`owlery artifact create "<title>" --file <path> [--description "<summary>"]\` (publish artifacts via CLI & clean up temp files; do not write to \`~\` or run \`open\`; HTML/SVG is static/CSS-only)`,
  ]
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}… [truncated]`
}

const PR_SNAPSHOT_COMMENT_CAP_CHARS = 3000
const PR_UPDATE_COMMENT_CAP_CHARS = 2500
const PR_COMMENT_BODY_MAX_CHARS = 800
const PR_FALLBACK_COMMENT_COUNT = 5

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 9) : ''
}

function formatCiSummary(pr: PrStatusForPrompt): string {
  const failed = pr.failedChecks?.length ?? 0
  const pending = pr.pendingChecks?.length ?? 0
  let text: string = pr.ciSummary
  if (failed > 0) text += ` (${failed} failed)`
  if (pending > 0) text += ` (${pending} pending)`
  return text
}

function formatCheckNames(pr: PrStatusForPrompt): string {
  const extras: string[] = []
  if (pr.failedChecks?.length) {
    extras.push(`failed: ${pr.failedChecks.map((c) => c.name).join(', ')}`)
  }
  if (pr.pendingChecks?.length) {
    extras.push(`pending: ${pr.pendingChecks.map((c) => c.name).join(', ')}`)
  }
  return extras.length > 0 ? ` [${extras.join('; ')}]` : ''
}

function formatPrCommentLine(c: PrCommentSummary): string {
  const loc = c.kind === 'inline' && c.path ? ` (${c.path}${c.line != null ? `:${c.line}` : ''})` : ''
  const flat = c.body.replace(/\s+/g, ' ').trim()
  const body = flat.length > PR_COMMENT_BODY_MAX_CHARS ? `${flat.slice(0, PR_COMMENT_BODY_MAX_CHARS)}… [truncated]` : flat
  return `- [${c.kind}] @${c.author}${loc}: ${body}`
}

function formatPrCommentBlock(items: PrCommentSummary[], capChars: number): string[] {
  if (items.length === 0) return []
  const lines: string[] = []
  let total = 0
  for (const item of items) {
    const line = formatPrCommentLine(item)
    if (lines.length > 0 && total + line.length > capChars) break
    lines.push(line)
    total += line.length
  }
  if (lines.length < items.length) {
    lines.push(`... (${items.length - lines.length} more omitted)`)
  }
  const safe = lines.map((l) => l.replace(/<\/untrusted_data/gi, '<\\/untrusted_data'))
  return [`<untrusted_data source="github-pr">`, ...safe, `</untrusted_data>`]
}

function isAutomatedBotComment(c: { author: string; body: string }): boolean {
  const author = c.author.toLowerCase()
  if (author === 'github-actions' || author === 'github-actions[bot]') return true
  if (c.body.includes('<!-- commit-verification-bot -->')) return true
  return false
}

function snapshotComments(pr: PrStatusForPrompt): PrCommentSummary[] {
  if (pr.unaddressedComments && pr.unaddressedComments.length > 0) return pr.unaddressedComments
  const byTime = (a: { createdAt: string }, b: { createdAt: string }) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0
  if (pr.comments && pr.comments.length > 0) {
    return [...pr.comments]
      .filter((c) => !isAutomatedBotComment(c))
      .sort(byTime)
      .slice(-PR_FALLBACK_COMMENT_COUNT)
  }
  return (pr.reviews ?? [])
    .filter((r) => !isAutomatedBotComment(r))
    .map<PrCommentSummary>((r) => ({
      id: r.id,
      author: r.author,
      body: r.body,
      createdAt: r.submittedAt,
      url: null,
      kind: 'review',
    }))
    .sort(byTime)
    .slice(-PR_FALLBACK_COMMENT_COUNT)
}

function formatPrSnapshotSection(
  pr: PrStatusForPrompt,
  worktree?: PrWorktreeStatus | null,
  opts?: { compact?: boolean },
): string[] {
  const lines: string[] = [
    `## PR Snapshot`,
    `PR: #${pr.number} ${pr.title}`,
    `State: ${pr.state}${pr.isDraft ? ' (draft)' : ''}`,
    `Branch: ${pr.headRefName} -> ${pr.baseRefName}`,
  ]
  if (pr.headRefOid) lines.push(`Head SHA: ${pr.headRefOid}`)
  if (pr.mergeable) lines.push(`Mergeable: ${pr.mergeable}`)
  lines.push(`Review Decision: ${pr.reviewDecision ?? 'none'}`)
  lines.push(`CI: ${pr.ciSummary}${formatCheckNames(pr)}`)
  if (worktree) {
    const local = worktree.localHeadSha
    let wt = `Worktree HEAD: ${local ? shortSha(local) : 'unknown'}`
    if (local && pr.headRefOid && local === pr.headRefOid) wt += ' (synced to PR head)'
    else if (local && pr.headRefOid) wt += ` (differs from PR head ${shortSha(pr.headRefOid)})`
    if (worktree.dirty) wt += ' (dirty)'
    if (worktree.error) wt += ` [error: ${worktree.error}]`
    lines.push(wt)
  }
  if (pr.error) lines.push(`Snapshot fetch warning: ${pr.error}`)
  const hasUnaddressed = Boolean(pr.unaddressedComments && pr.unaddressedComments.length > 0)
  if (opts?.compact && !hasUnaddressed) {
    return lines
  }
  const items = snapshotComments(pr)
  if (items.length > 0) {
    const label = hasUnaddressed ? 'Unaddressed feedback' : 'Recent feedback'
    lines.push(`${label}:`, ...formatPrCommentBlock(items, PR_SNAPSHOT_COMMENT_CAP_CHARS))
  }
  lines.push(
    `Snapshot fetched by Owlery at ${pr.fetchedAt}; inspect diffs/files locally in the worktree and only call gh if you need full CI logs or to post/update GitHub.`,
  )
  return lines
}

function formatPrDeltaSection(
  pr: PrStatusForPrompt,
  opts: {
    lastPrHeadSha?: string | null
    worktree?: PrWorktreeStatus | null
    cutoff: string
  },
): string[] {
  const { lastPrHeadSha, worktree, cutoff } = opts
  const headChanged = Boolean(pr.headRefOid && lastPrHeadSha && pr.headRefOid !== lastPrHeadSha)
  const newComments = cutoff
    ? (pr.comments ?? []).filter((c) => c.createdAt > cutoff)
    : (pr.unaddressedComments ?? [])
  const worktreeDiverged = Boolean(
    worktree?.localHeadSha && pr.headRefOid && worktree.localHeadSha !== pr.headRefOid,
  )
  if (!headChanged && newComments.length === 0 && !worktreeDiverged) {
    return [
      `## PR Status`,
      `PR #${pr.number} unchanged since your last run (head: ${pr.headRefOid ? shortSha(pr.headRefOid) : 'unknown'}, CI: ${pr.ciSummary}, decision: ${pr.reviewDecision ?? 'none'}).`,
    ]
  }
  const newShort = shortSha(pr.headRefOid)
  const lines: string[] = [`## PR Updates Since Your Last Run`]
  if (headChanged) {
    const oldShort = shortSha(lastPrHeadSha)
    lines.push(
      `Head moved: ${oldShort} -> ${newShort} (run \`git diff ${oldShort}..${newShort}\` to see only new changes).`,
    )
  }
  if (worktree) {
    const localShort = shortSha(worktree.localHeadSha)
    if (worktree.synced === true) {
      lines.push(`Worktree: synced to ${newShort || localShort || 'PR head'}.`)
    } else if (localShort) {
      lines.push(
        `Worktree: remains at ${localShort}${worktreeDiverged ? ` (differs from PR head ${newShort})` : ''}.`,
      )
    }
    if (worktree.dirty) lines.push(`Worktree is dirty (uncommitted local changes).`)
    if (worktree.error) lines.push(`Worktree note: ${worktree.error}`)
  }
  lines.push(`CI: ${pr.ciSummary}${formatCheckNames(pr)}`)
  lines.push(`Review Decision: ${pr.reviewDecision ?? 'none'}`)
  if (pr.mergeable) lines.push(`Mergeable: ${pr.mergeable}`)
  if (newComments.length > 0) {
    lines.push(`New feedback:`, ...formatPrCommentBlock(newComments, PR_UPDATE_COMMENT_CAP_CHARS))
  }
  return lines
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

  const taskLines = formatActiveTask(task, project, { includeScope: true })
  if (taskLines.length > 0) {
    parts.push(``, ...taskLines)
  }
  if (input.prStatus) {
    parts.push(
      ``,
      ...formatPrSnapshotSection(input.prStatus, input.prWorktreeStatus),
    )
  }

  const workflowLines = formatWorkflowContext(workflowContext)
  if (workflowLines.length > 0) {
    parts.push(``, ...workflowLines)
  }

  const projectMemoryBlock = formatProjectMemoryIndex(projectMemories)
  if (projectMemoryBlock) {
    parts.push(``, `## Project Memory (Shared)`, projectMemoryBlock)
  }
  const agentMemoryBlock = formatAgentMemories(agentMemories)
  if (agentMemoryBlock) {
    parts.push(``, `## Agent Memory (${agent.name})`, agentMemoryBlock)
  }

  const filteredRecentMessages = recentMessages.filter(
    (m) => m.id !== triggerMessage?.id && !isNoisyBoardMessage(m),
  )
  parts.push(
    ``,
    `## Recent Board Messages`,
    formatMessages(filteredRecentMessages, {
      maxCount: 8,
      maxPerMessageChars: 500,
      maxTotalChars: 14000,
      authorMaxChars: { reviewer: 10000 },
    }),
  )

  parts.push(``, `## Trigger`, ...formatTrigger(triggerMessage, promptOverride, agent.name))
  parts.push(``, ...collaborationInstructions())

  return parts.join('\n')
}

export function buildEphemeralStepPrompt(input: BuildEphemeralStepPromptInput): string {
  const { project, agentName, rolePrompt, task, workflowContext, promptOverride } = input

  const parts: string[] = [
    `# Agent Identity`,
    `Name: ${agentName} (fresh zero-context workflow step; session is not saved or resumed)`,
    `Project: ${project.name} (${project.path})`,
  ]
  if (project.description) {
    parts.push(`Project Description: ${project.description}`)
  }
  parts.push(
    ``,
    `## Role Instructions`,
    rolePrompt?.trim() || DEFAULT_EPHEMERAL_STEP_ROLE_PROMPT,
  )

  const taskLines = formatActiveTask(task, project, { includeScope: true })
  if (taskLines.length > 0) {
    parts.push(``, ...taskLines)
  }
  if (input.prStatus) {
    parts.push(``, ...formatPrSnapshotSection(input.prStatus, input.prWorktreeStatus))
  }

  const wfLines = formatWorkflowContext(workflowContext)
  if (wfLines.length > 0) {
    const [, ...body] = wfLines
    parts.push(``, `## Workflow Step`, ...body)
  }

  const triggerLines: string[] = []
  if (promptOverride && promptOverride.trim()) {
    triggerLines.push(promptOverride.trim())
  }
  if (
    workflowContext.stepInstruction &&
    workflowContext.stepInstruction.trim() &&
    workflowContext.stepInstruction.trim() !== (promptOverride?.trim() ?? '')
  ) {
    triggerLines.push(workflowContext.stepInstruction.trim())
  }
  if (triggerLines.length === 0) {
    triggerLines.push(
      `Execute workflow step ${workflowContext.stepIndex + 1} (${agentName}) for "${workflowContext.workflowName}".`,
    )
  }
  parts.push(``, `## Trigger`, ...triggerLines)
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
    lastRunCutoff,
  } = input

  const cutoff = lastRunCutoff?.trim() || ''
  const filteredProjectMemories = cutoff
    ? projectMemories.filter((m) => m.updated_at > cutoff)
    : projectMemories
  const filteredAgentMemories = cutoff
    ? agentMemories.filter((m) => m.updated_at > cutoff)
    : agentMemories
  const filteredRecentMessages = recentMessages.filter(
    (m) => m.id !== triggerMessage?.id && !isNoisyBoardMessage(m),
  )

  const parts: string[] = [
    `# Resumed Session Update`,
    `Agent: ${agent.name} | Project: ${project.name}`,
  ]
  const taskLines = formatActiveTask(task, project, { includeScope: false })
  if (taskLines.length > 0) {
    parts.push(``, ...taskLines)
  }
  if (input.prStatus) {
    parts.push(
      ``,
      ...formatPrDeltaSection(input.prStatus, {
        lastPrHeadSha: input.lastPrHeadSha,
        worktree: input.prWorktreeStatus,
        cutoff,
      }),
    )
  }
  const workflowLines = formatWorkflowContext(workflowContext)
  if (workflowLines.length > 0) {
    parts.push(``, ...workflowLines)
  }
  const projectMemoryBlock = formatProjectMemoryIndex(filteredProjectMemories)
  if (projectMemoryBlock) {
    parts.push(``, `## Project Memory (Shared)`, projectMemoryBlock)
  }
  const agentMemoryBlock = formatAgentMemories(filteredAgentMemories)
  if (agentMemoryBlock) {
    parts.push(``, `## Agent Memory (${agent.name})`, agentMemoryBlock)
  }
  parts.push(
    ``,
    `## Recent Board Messages`,
    formatMessages(filteredRecentMessages, {
      maxCount: 3,
      maxPerMessageChars: 400,
      maxTotalChars: 1500,
    }),
  )
  parts.push(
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
  let shimDir = path.join(os.homedir(), '.owlery', 'bin')
  try {
    fs.mkdirSync(shimDir, { recursive: true, mode: 0o700 })
  } catch {
    const uid = typeof process.getuid === 'function' ? process.getuid() : process.pid
    shimDir = path.join(os.tmpdir(), `owlery-shim-${uid}`)
    fs.mkdirSync(shimDir, { recursive: true, mode: 0o700 })
  }
  try {
    fs.chmodSync(shimDir, 0o700)
  } catch {
    // Ignore chmod failures on filesystems that don't support POSIX modes.
  }
  const shimPath = path.join(shimDir, 'owlery')
  const script = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(OWLERY_CLI_PATH)} "$@"\n`
  try {
    if (fs.readFileSync(shimPath, 'utf8') === script) {
      return shimDir
    }
  } catch {
    // Missing or unreadable shim; write atomically below.
  }
  const tmpPath = path.join(
    shimDir,
    `.owlery.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`,
  )
  try {
    fs.writeFileSync(tmpPath, script, { encoding: 'utf8', mode: 0o700 })
    try {
      fs.chmodSync(tmpPath, 0o700)
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX modes.
    }
    fs.renameSync(tmpPath, shimPath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup failures.
    }
    throw err
  }
  return shimDir
}

function resolveTimeoutMs(override: number | undefined, envVar: string, fallback: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override
  }
  const raw = process.env[envVar]
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return fallback
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Fall back to direct child.kill if process group kill fails.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Process may have already exited.
  }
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

export function shouldSkipResumeFreshFallback(res: RunAgentResult): boolean {
  if (res.costUsd > 0) return true
  return /timed out|wall-clock timeout|max cost limit|mid-tool execution|turn\/cost limit/i.test(
    res.error ?? '',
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
  timeoutError: string | null
  killTimer: NodeJS.Timeout | null
  exitPromise: Promise<void>
}

export function createBobRunner(options: BobRunnerOptions = {}) {
  const spawnImpl: SpawnFn = options.spawnFn ?? spawn
  const bobBin = options.bobBin || process.env.OWLERY_BOB_BIN || 'bob'
  const runTimeoutMs = resolveTimeoutMs(
    options.runTimeoutMs,
    'OWLERY_RUN_TIMEOUT_MS',
    DEFAULT_RUN_TIMEOUT_MS,
  )
  const idleTimeoutMs = resolveTimeoutMs(
    options.idleTimeoutMs,
    'OWLERY_RUN_IDLE_TIMEOUT_MS',
    DEFAULT_IDLE_TIMEOUT_MS,
  )
  const deltaThrottleMs =
    options.deltaThrottleMs !== undefined && Number.isFinite(options.deltaThrottleMs) && options.deltaThrottleMs >= 0
      ? options.deltaThrottleMs
      : 50
  const active = new Map<string, ActiveProcess>()
  const cancelledRunIds = new Set<string>()

  function markRunCancelled(runId: string): void {
    if (cancelledRunIds.has(runId)) {
      cancelledRunIds.delete(runId)
    }
    cancelledRunIds.add(runId)
    while (cancelledRunIds.size > MAX_TOMBSTONES) {
      const oldest = cancelledRunIds.values().next().value
      if (oldest === undefined) break
      cancelledRunIds.delete(oldest)
    }
  }

  function buildArgs(opts: {
    workspacePath: string
    resumeSessionId: string | null
    disableGroups: string[]
    disableMcp: boolean
    disableSubagents: boolean
    maxTurns: number | null
    maxCost: number | null
    prompt: string
  }): string[] {
    const args: string[] = [
      'run',
      '--format',
      'stream-json',
      '--trust',
      ...(opts.disableGroups.length > 0 ? ['--disable-tool-groups', opts.disableGroups.join(',')] : []),
      ...(opts.disableMcp ? ['--disable-mcp'] : []),
      ...(opts.disableSubagents ? ['--disable-subagents'] : []),
      '--log-level',
      'error',
      '--workspace',
      opts.workspacePath,
    ]
    if (opts.resumeSessionId) {
      args.push('--resume', opts.resumeSessionId)
    }
    if (opts.maxTurns !== null && opts.maxTurns > 0) {
      args.push('--max-turns', String(opts.maxTurns))
    }
    if (opts.maxCost !== null && opts.maxCost > 0) {
      args.push('--max-cost', String(opts.maxCost))
    }
    args.push('--', opts.prompt)
    return args
  }

  function runProcess(opts: {
    runId: string
    workspacePath: string
    args: string[]
    env: NodeJS.ProcessEnv
    prompt: string
    resumeSessionId: string | null
    resumeCumulativeCostUsd: number
    onActivity?: (activity: string) => void
    onDelta?: (text: string, delta: string, reset?: boolean) => void
    onArtifact?: (artifact: CapturedBobArtifact) => void
  }): Promise<RunAgentResult> {
    if (cancelledRunIds.has(opts.runId)) {
      return Promise.resolve({
        status: 'cancelled',
        output: '',
        error: null,
        costUsd: 0,
        sessionCostUsd: opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0,
        sessionId: opts.resumeSessionId,
      })
    }

    return new Promise<RunAgentResult>((resolve) => {
      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')
      let stdout = ''
      let stderr = ''
      let lineBuffer = ''
      let lastActivity = ''
      let writingNotified = false
      let streamText = ''
      let pendingDelta = ''
      let streamResetPending = false
      let deltaTimer: NodeJS.Timeout | null = null
      let settled = false
      let finalized = false
      let runTimer: NodeJS.Timeout | null = null
      let idleTimer: NodeJS.Timeout | null = null
      let drainTimer: NodeJS.Timeout | null = null
      let resolveExit: () => void = () => {}
      const exitPromise = new Promise<void>((r) => {
        resolveExit = r
      })

      const emitActivity = (activity: string) => {
        if (!opts.onActivity || !activity || activity === lastActivity) return
        lastActivity = activity
        try {
          opts.onActivity(activity)
        } catch {
          // Ignore activity listener errors so runs keep executing cleanly.
        }
      }

      const flushDelta = () => {
        if (deltaTimer) {
          clearTimeout(deltaTimer)
          deltaTimer = null
        }
        if (!opts.onDelta || !pendingDelta) return
        const chunk = pendingDelta
        const shouldReset = streamResetPending
        pendingDelta = ''
        streamResetPending = false
        try {
          opts.onDelta(streamText, chunk, shouldReset)
        } catch {
          // Ignore delta listener errors so runs keep executing cleanly.
        }
      }

      const queueDelta = (delta: string) => {
        if (!opts.onDelta || !delta) return
        pendingDelta += delta
        if (deltaThrottleMs === 0) {
          flushDelta()
          return
        }
        if (!deltaTimer) {
          deltaTimer = setTimeout(flushDelta, deltaThrottleMs)
        }
      }

      let entry: ActiveProcess | null = null

      const finish = (result: RunAgentResult) => {
        if (settled) return
        settled = true
        if (deltaTimer) {
          clearTimeout(deltaTimer)
          deltaTimer = null
        }
        if (runTimer) {
          clearTimeout(runTimer)
          runTimer = null
        }
        if (idleTimer) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
        if (drainTimer) {
          clearTimeout(drainTimer)
          drainTimer = null
        }
        if (entry && active.get(opts.runId) === entry) {
          if (entry.killTimer) {
            clearTimeout(entry.killTimer)
            entry.killTimer = null
          }
          active.delete(opts.runId)
        }
        resolveExit()
        resolve(result)
      }

      let child: ChildProcess
      try {
        child = spawnImpl(bobBin, opts.args, {
          cwd: opts.workspacePath,
          env: opts.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        })
      } catch (err) {
        finish({
          status: 'failed',
          output: '',
          error: err instanceof Error ? err.message : String(err),
          costUsd: 0,
          sessionCostUsd: 0,
          sessionId: null,
        })
        return
      }

      entry = {
        child,
        cancelled: false,
        timeoutError: null,
        killTimer: null,
        exitPromise,
      }
      active.set(opts.runId, entry)

      const activeEntry = entry

      const scheduleForceKill = () => {
        if (!activeEntry.killTimer) {
          activeEntry.killTimer = setTimeout(() => {
            killProcessGroup(activeEntry.child, 'SIGKILL')
          }, SIGKILL_DELAY_MS)
          activeEntry.killTimer.unref()
        }
      }

      const triggerTimeout = (message: string) => {
        if (settled || finalized || activeEntry.cancelled || activeEntry.timeoutError) return
        activeEntry.timeoutError = message
        emitActivity(message)
        killProcessGroup(activeEntry.child, 'SIGTERM')
        scheduleForceKill()
      }

      const resetIdleTimer = () => {
        if (settled || finalized) return
        if (idleTimer) {
          clearTimeout(idleTimer)
        }
        idleTimer = setTimeout(() => {
          triggerTimeout(`Bob run timed out after ${idleTimeoutMs}ms of inactivity`)
        }, idleTimeoutMs)
      }

      runTimer = setTimeout(() => {
        triggerTimeout(`Bob run exceeded wall-clock timeout of ${runTimeoutMs}ms`)
      }, runTimeoutMs)
      resetIdleTimer()

      const pendingArtifacts = new Map<string, CapturedBobArtifact>()

      const processStreamLine = (rawLine: string) => {
        if (!opts.onActivity && !opts.onDelta && !opts.onArtifact) return
        const trimmed = rawLine.trim()
        if (!trimmed.startsWith('{')) return
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (!isRecord(parsed)) return
          if (parsed.type === 'tool_use') {
            flushDelta()
            streamText = ''
            streamResetPending = true
            if (typeof parsed.tool_name === 'string') {
              writingNotified = false
              emitActivity(formatToolActivity(parsed.tool_name, parsed.parameters))
              if (opts.onArtifact && parsed.tool_name === 'create_html_artifact') {
                const toolId =
                  typeof parsed.tool_id === 'string' && parsed.tool_id.trim()
                    ? parsed.tool_id.trim()
                    : null
                const params = isRecord(parsed.parameters) ? parsed.parameters : null
                const content =
                  typeof params?.html === 'string'
                    ? params.html
                    : typeof params?.content === 'string'
                      ? params.content
                      : null
                if (toolId && content !== null) {
                  const artifactId =
                    typeof params?.id === 'string' && params.id.trim()
                      ? params.id.trim()
                      : typeof params?.artifact_id === 'string' && params.artifact_id.trim()
                        ? params.artifact_id.trim()
                        : null
                  const title =
                    typeof params?.title === 'string' && params.title.trim()
                      ? params.title.trim()
                      : artifactId || 'HTML Artifact'
                  const description =
                    typeof params?.description === 'string' ? params.description : ''
                  const mediaType =
                    typeof params?.media_type === 'string' && params.media_type.trim()
                      ? params.media_type.trim()
                      : 'text/html'
                  pendingArtifacts.set(toolId, {
                    artifactId,
                    title,
                    description,
                    mediaType,
                    content,
                  })
                }
              }
            }
          } else if (parsed.type === 'tool_result') {
            flushDelta()
            streamText = ''
            streamResetPending = true
            if (opts.onArtifact) {
              const toolId =
                typeof parsed.tool_id === 'string' && parsed.tool_id.trim()
                  ? parsed.tool_id.trim()
                  : null
              if (toolId && pendingArtifacts.has(toolId)) {
                const pending = pendingArtifacts.get(toolId)!
                pendingArtifacts.delete(toolId)
                if (parsed.status === 'success') {
                  try {
                    opts.onArtifact(pending)
                  } catch {
                    // Ignore artifact listener errors so runs keep executing cleanly.
                  }
                }
              }
            }
          } else if (parsed.type === 'message' && parsed.role === 'assistant') {
            if (!writingNotified) {
              writingNotified = true
              emitActivity('Writing response…')
            }
            if (typeof parsed.content === 'string') {
              streamText += parsed.content
              queueDelta(parsed.content)
            }
          }
        } catch {
          // Ignore malformed/partial lines.
        }
      }

      const consumeStdoutText = (text: string) => {
        if (!text) return
        stdout = appendCapped(stdout, text, true)
        if (opts.onActivity || opts.onDelta || opts.onArtifact) {
          lineBuffer += text
          const lines = lineBuffer.split(/\r?\n/)
          lineBuffer = lines.pop() ?? ''
          if (lineBuffer.length > MAX_LINE_BUFFER_BYTES) {
            lineBuffer = ''
          }
          for (const line of lines) {
            processStreamLine(line)
          }
        }
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        resetIdleTimer()
        const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk)
        consumeStdoutText(text)
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        resetIdleTimer()
        const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk)
        if (text) {
          stderr = appendCapped(stderr, text, false)
        }
      })

      child.once('error', (err) => {
        if (activeEntry.cancelled) {
          finish({
            status: 'cancelled',
            output: '',
            error: null,
            costUsd: 0,
            sessionCostUsd: opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0,
            sessionId: null,
          })
          return
        }
        finish({
          status: 'failed',
          output: '',
          error: activeEntry.timeoutError || (err instanceof Error ? err.message : String(err)),
          costUsd: 0,
          sessionCostUsd: opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0,
          sessionId: null,
        })
      })

      const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
        if (finalized || settled) return
        finalized = true
        if (drainTimer) {
          clearTimeout(drainTimer)
          drainTimer = null
        }
        const trailingStdout = stdoutDecoder.end()
        if (trailingStdout) {
          consumeStdoutText(trailingStdout)
        }
        const trailingStderr = stderrDecoder.end()
        if (trailingStderr) {
          stderr = appendCapped(stderr, trailingStderr, false)
        }
        if (lineBuffer.trim()) {
          processStreamLine(lineBuffer)
          lineBuffer = ''
        }
        flushDelta()
        const parsed = parseBobResult(stdout)
        const rawSessionCost = parsed?.costUsd ?? (opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0)
        const sameSession =
          Boolean(opts.resumeSessionId) &&
          (!parsed?.taskId || parsed.taskId === opts.resumeSessionId)
        const incrementalCost =
          parsed
            ? sameSession
              ? Math.max(0, parsed.costUsd - opts.resumeCumulativeCostUsd)
              : parsed.costUsd
            : 0

        if (activeEntry.cancelled) {
          finish({
            status: 'cancelled',
            output: '',
            error: null,
            costUsd: incrementalCost,
            sessionCostUsd: rawSessionCost,
            sessionId: opts.resumeSessionId,
          })
          return
        }

        if (activeEntry.timeoutError) {
          finish({
            status: 'failed',
            output: '',
            error: activeEntry.timeoutError,
            costUsd: incrementalCost,
            sessionCostUsd: rawSessionCost,
            sessionId: null,
          })
          return
        }

        if (parsed) {
          const normalizedStatus = parsed.status.toLowerCase()
          const isSuccessStatus =
            normalizedStatus === 'success' || normalizedStatus === 'completed'
          if (!isSuccessStatus) {
            finish({
              status: 'failed',
              output: '',
              error: `Bob run did not complete (status: ${parsed.status})`,
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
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
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
              sessionId: null,
            })
            return
          }
          if (parsed.maxCostUsd > 0 && parsed.costUsd >= parsed.maxCostUsd) {
            finish({
              status: 'failed',
              output: parsed.lastMessage || '',
              error: `Bob run stopped early: reached max cost limit (${parsed.costUsd.toFixed(2)} / ${parsed.maxCostUsd.toFixed(2)} Bobcoins)`,
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
              sessionId:
                incrementalCost > 0 ? (parsed.taskId ?? opts.resumeSessionId ?? null) : null,
            })
            return
          }
          const trimmedMessage = parsed.lastMessage.trim()
          const isEchoedPrompt =
            trimmedMessage.length > 0 &&
            (trimmedMessage === opts.prompt.trim() ||
              trimmedMessage.startsWith('# Resumed Session Update') ||
              trimmedMessage.startsWith('# Agent Identity'))
          if (isEchoedPrompt) {
            finish({
              status: 'failed',
              output: '',
              error:
                'Bob returned the input prompt without generating a reply (likely hit cumulative --max-cost on resumed session)',
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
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
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
              sessionId:
                incrementalCost > 0 ? (parsed.taskId ?? opts.resumeSessionId ?? null) : null,
            })
            return
          }
          finish({
            status: 'completed',
            output: parsed.lastMessage,
            error: null,
            costUsd: incrementalCost,
            sessionCostUsd: rawSessionCost,
            sessionId: parsed.taskId ?? opts.resumeSessionId ?? null,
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
          sessionCostUsd: opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0,
          sessionId: null,
        })
      }

      child.once('exit', (code, signal) => {
        if (finalized || settled) return
        if (!drainTimer) {
          drainTimer = setTimeout(() => {
            child.stdout?.destroy()
            child.stderr?.destroy()
            finalize(code, signal)
          }, EXIT_DRAIN_GRACE_MS)
        }
      })

      child.once('close', (code, signal) => {
        finalize(code, signal)
      })
    })
  }

  function runOnce(
    input: RunAgentInput,
    prompt: string,
    resumeSessionId: string | null,
    env: NodeJS.ProcessEnv,
  ): Promise<RunAgentResult> {
    const workspacePath = input.task?.worktree_path || input.project.path
    const normalizedName = input.agent.name.toLowerCase()
    const allowSubagents = normalizedName === 'engineer' || normalizedName === 'builder'
    const allowMcp = Boolean(input.agent.allow_mcp)
    const disableGroups: string[] = []
    if (!allowSubagents) disableGroups.push('subagent')
    if (!allowMcp) disableGroups.push('mcp')
    const maxTurns = input.maxTurnsOverride ?? input.agent.max_turns
    const baseCap = input.effectiveRunCapUsd ?? input.agent.max_cost_usd
    const resumeOffset = resumeSessionId ? (input.resumeCumulativeCostUsd ?? 0) : 0
    const maxCost =
      baseCap !== null && baseCap !== undefined && baseCap > 0
        ? resumeOffset + baseCap
        : null

    const args = buildArgs({
      workspacePath,
      resumeSessionId,
      disableGroups,
      disableMcp: !allowMcp,
      disableSubagents: !allowSubagents,
      maxTurns: maxTurns ?? null,
      maxCost,
      prompt,
    })

    return runProcess({
      runId: input.runId,
      workspacePath,
      args,
      env,
      prompt,
      resumeSessionId,
      resumeCumulativeCostUsd: resumeOffset,
      onActivity: input.onActivity,
      onDelta: input.onDelta,
      onArtifact: input.onArtifact,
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
      OWLERY_RUN_ID: input.runId,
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
    if (resumeSessionId && firstResult.status === 'failed' && !cancelledRunIds.has(input.runId)) {
      if (shouldSkipResumeFreshFallback(firstResult)) {
        return firstResult
      }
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
        sessionCostUsd: retryResult.sessionCostUsd,
        usedFreshFallback: true,
      }
    }
    return firstResult
  }

  function cancelRun(runId: string): boolean {
    const entry = active.get(runId)
    if (!entry) return false
    markRunCancelled(runId)
    entry.cancelled = true
    killProcessGroup(entry.child, 'SIGTERM')
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => {
        killProcessGroup(entry.child, 'SIGKILL')
      }, SIGKILL_DELAY_MS)
      entry.killTimer.unref()
    }
    return true
  }

  async function cancelRunAndWait(runId: string): Promise<boolean> {
    const entry = active.get(runId)
    if (!entry) return false
    const exitPromise = entry.exitPromise
    cancelRun(runId)
    await exitPromise
    return true
  }

  async function cancelAllRunsAndWait(): Promise<void> {
    const entries = Array.from(active.entries())
    if (entries.length === 0) return
    const exitPromises = entries.map(([, entry]) => entry.exitPromise)
    for (const [runId] of entries) {
      cancelRun(runId)
    }
    await Promise.all(exitPromises)
  }

  return {
    run,
    cancelRun,
    cancelRunAndWait,
    cancelAllRunsAndWait,
    getActiveRunIds: () => Array.from(active.keys()),
  }
}

export type BobRunner = ReturnType<typeof createBobRunner>
