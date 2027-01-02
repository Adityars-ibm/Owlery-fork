import type { ResolvedRunConfig, TaskProcess } from '../../shared/types/processes.ts'
import type { DiscoveredSkill } from '../../shared/types/skills.ts'
import type { Memory, Message, Project, Task } from '../db.ts'
import type { PrCommentSummary } from '../github.ts'
import { DEFAULT_EPHEMERAL_STEP_ROLE_PROMPT } from './types.ts'
import type {
  BuildEphemeralStepPromptInput,
  BuildPromptInput,
  PrStatusForPrompt,
  PrWorktreeStatus,
  WorkflowContext,
} from './types.ts'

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
    const line = `[${m.created_at}] ${m.author_type}:${m.author_name}${eventSuffix}${hopSuffix}: ${body}`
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

function formatInvokedSkills(skills?: DiscoveredSkill[]): string[] {
  if (!skills || skills.length === 0) return []
  const lines: string[] = [
    `## Invoked Skills`,
    `The user invoked the following skill(s) for this turn. Read each skill's \`SKILL.md\` file before proceeding and follow its instructions:`,
  ]
  for (const skill of skills) {
    const desc = skill.description ? ` — ${skill.description}` : ''
    lines.push(`- \`/${skill.name}\` (${skill.scope}, ${skill.source}): \`${skill.path}\`${desc}`)
  }
  return lines
}

function formatTrigger(triggerMessage?: Message | null, promptOverride?: string | null, agentName?: string): string[] {
  if (promptOverride && promptOverride.trim()) {
    return [promptOverride.trim()]
  }
  if (triggerMessage) {
    const eventInfo = triggerMessage.event_type ? ` [event:${triggerMessage.event_type}]` : ''
    return [
      `Triggered by ${triggerMessage.author_type}:${triggerMessage.author_name}${eventInfo} (hop ${triggerMessage.hop_count}):`,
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

const RUN_CONFIGS_MAX_ENTRIES = 15
const TASK_PROCESSES_MAX_ENTRIES = 10
const RUN_CONFIG_CMD_PREVIEW_CHARS = 120

function isActiveProcessStatus(status: TaskProcess['status']): boolean {
  return status === 'starting' || status === 'running'
}

function sortProcessesActiveFirst(processes: TaskProcess[]): TaskProcess[] {
  return [...processes].sort((a, b) => {
    const aActive = isActiveProcessStatus(a.status) ? 0 : 1
    const bActive = isActiveProcessStatus(b.status) ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    return a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0
  })
}

function collapseOneLine(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function formatProcessLine(proc: TaskProcess): string {
  const details: string[] = [proc.status]
  if (proc.exit_code !== null && proc.exit_code !== undefined) {
    details.push(`exit ${proc.exit_code}`)
  }
  if (proc.started_by) {
    details.push(`by ${collapseOneLine(proc.started_by)}`)
  }
  const portEntries = Object.entries(proc.ports ?? {})
  if (portEntries.length > 0) {
    details.push(`ports: ${portEntries.map(([k, v]) => `${collapseOneLine(k)}=${v}`).join(', ')}`)
  }
  if (proc.urls && proc.urls.length > 0) {
    details.push(`urls: ${proc.urls.map(collapseOneLine).join(', ')}`)
  }
  details.push(`log: \`${collapseOneLine(proc.log_path)}\``)
  return `- **${collapseOneLine(proc.name)}** (\`${proc.id.slice(0, 8)}\`, ${proc.kind}) [${details.join(' | ')}]`
}

function formatRunConfigsAndProcesses(
  runConfigs?: ResolvedRunConfig[],
  taskProcesses?: TaskProcess[],
): string[] {
  const configs = runConfigs ?? []
  const processes = taskProcesses ?? []
  if (configs.length === 0 && processes.length === 0) return []

  const lines: string[] = [`## Local Run Configs & Worktree Processes`]
  if (configs.length > 0) {
    lines.push(`Available run configs (never inspect or print secret env values):`)
    const shown = configs.slice(0, RUN_CONFIGS_MAX_ENTRIES)
    for (const cfg of shown) {
      const cmdCollapsed = collapseOneLine(cfg.command)
      const cmdPreview =
        cmdCollapsed.length > RUN_CONFIG_CMD_PREVIEW_CHARS
          ? `${cmdCollapsed.slice(0, RUN_CONFIG_CMD_PREVIEW_CHARS - 1)}…`
          : cmdCollapsed
      const meta: string[] = [cfg.kind, cfg.source]
      if (cfg.cwd_rel) meta.push(`cwd: ${collapseOneLine(cfg.cwd_rel)}`)
      if (cfg.port_names.length > 0) meta.push(`ports: ${cfg.port_names.map(collapseOneLine).join(',')}`)
      if (cfg.url_template) meta.push(`url: ${collapseOneLine(cfg.url_template)}`)
      const envKeys = Object.keys(cfg.env ?? {}).map(collapseOneLine)
      if (envKeys.length > 0) meta.push(`env keys: ${envKeys.join(', ')}`)
      lines.push(`- **${collapseOneLine(cfg.name)}** [${meta.join(' | ')}]: \`${cmdPreview}\``)
    }
    if (configs.length > shown.length) {
      lines.push(`- ... (${configs.length - shown.length} more configs omitted; run \`owlery proc configs\`)`)
    }
  }
  if (processes.length > 0) {
    const sorted = sortProcessesActiveFirst(processes)
    const shown = sorted.slice(0, TASK_PROCESSES_MAX_ENTRIES)
    if (configs.length > 0) lines.push(``)
    lines.push(`Active & recent processes:`)
    for (const proc of shown) {
      lines.push(formatProcessLine(proc))
    }
    if (processes.length > shown.length) {
      lines.push(`- ... (${processes.length - shown.length} more processes omitted; run \`owlery proc list\`)`)
    }
  }
  return lines
}

function formatContinuationProcesses(
  taskProcesses?: TaskProcess[],
  cutoff?: string,
): string[] {
  const processes = taskProcesses ?? []
  if (processes.length === 0) return []
  const relevant = sortProcessesActiveFirst(
    processes.filter((proc) => {
      if (isActiveProcessStatus(proc.status)) return true
      if (proc.status !== 'failed') return false
      if (!cutoff) return true
      return (proc.ended_at || proc.started_at) > cutoff
    }),
  )
  if (relevant.length === 0) return []
  const shown = relevant.slice(0, TASK_PROCESSES_MAX_ENTRIES)
  const lines: string[] = [`## Worktree Processes`]
  for (const proc of shown) {
    lines.push(formatProcessLine(proc))
  }
  if (relevant.length > shown.length) {
    lines.push(`- ... (${relevant.length - shown.length} more; run \`owlery proc list\`)`)
  }
  return lines
}

function collaborationInstructions(): string[] {
  return [
    `## Owlery Tools`,
    `- **Direct reply**: Your reply streams directly to the user in this Task Room.`,
    `- **Needs You Approval Inbox**: \`owlery ask "<title>" "<brief>" [--brief-file <path>]\` — submits a decision or question brief to the user's **Needs You** inbox.`,
    `- **Artifacts**: Publish rich visual deliverables (HTML reports, diagrams, SVGs, screenshots, Markdown docs) to the Task Room's **Artifacts** tab via \`owlery artifact create "<title>" --file <path> [--description "<summary>"]\` — never write outside the workspace (e.g. \`~\`) or run \`open\`, remove temporary files afterward so \`git status\` stays clean, and keep HTML/SVG static/CSS-only (inline CSS & \`data:\` images work; \`<script>\` is blocked by sandbox CSP).`,
    `- **Managed Processes & Logs**: Use \`owlery proc configs\`, \`owlery proc list\`, \`owlery proc start [<config-name>] [--name <name>] [--cmd "<cmd>"] [--kind service|script] [--cwd <rel>] [--port <NAME>] [--env K=V] [--replace] [--wait-for "<re>"] [--wait-port] [--wait-exit] [--timeout <sec>]\`, \`owlery proc stop <name-or-id>\`, \`owlery proc restart <name-or-id>\`, and \`owlery proc logs <name-or-id> [--tail <n>] [--grep <pattern>] [--stream all|stdout|stderr] [--since <dur>] [--raw]\` to run servers/scripts with dynamic ports and inspect persisted logs.`,
    `- Query memory on demand: \`owlery memory list [--shared|--mine|--all]\` | \`owlery memory get "<key>"\` | \`owlery memory search "<query>"\``,
    `- Save private agent memory: \`owlery remember "<key>" "<content>"\``,
    `- Save shared project memory: \`owlery remember "<key>" "<content>" --shared\``,
    `- **Workflows**: Inspect saved templates with \`owlery workflow list\`, check status with \`owlery workflow status\`, or propose a workflow for user approval with \`owlery workflow propose (--template <id-or-name> | --name "<name>" --steps '<json>') [--prompt "<msg>"]\`.`,
    `- **Status updates**: Optionally post short progress notes via \`owlery post "<msg>"\`.`,
  ]
}

function continuationReminder(): string[] {
  return [
    `## Tools`,
    `- \`owlery post "<msg>"\` | \`owlery remember "<key>" "<content>" [--shared]\` | \`owlery ask "<title>" "<brief>"\` | \`owlery artifact create "<title>" --file <path> [--description "<summary>"]\` (publish artifacts via CLI & clean up temp files; do not write to \`~\` or run \`open\`; HTML/SVG is static/CSS-only)`,
    `- \`owlery proc configs|list|start|stop|restart|logs\` (manage worktree servers/scripts & inspect logs; do not hardcode ports or expose secret env values)`,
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
  const runConfigLines = formatRunConfigsAndProcesses(input.runConfigs, input.taskProcesses)
  if (runConfigLines.length > 0) {
    parts.push(``, ...runConfigLines)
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

  const invokedSkillLines = formatInvokedSkills(input.invokedSkills)
  if (invokedSkillLines.length > 0) {
    parts.push(``, ...invokedSkillLines)
  }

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
  const runConfigLines = formatRunConfigsAndProcesses(input.runConfigs, input.taskProcesses)
  if (runConfigLines.length > 0) {
    parts.push(``, ...runConfigLines)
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
  const contProcLines = formatContinuationProcesses(input.taskProcesses, cutoff)
  if (contProcLines.length > 0) {
    parts.push(``, ...contProcLines)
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
  const invokedSkillLines = formatInvokedSkills(input.invokedSkills)
  if (invokedSkillLines.length > 0) {
    parts.push(``, ...invokedSkillLines)
  }
  parts.push(
    ``,
    `## Trigger`,
    ...formatTrigger(triggerMessage, promptOverride, agent.name),
    ``,
    ...continuationReminder(),
  )

  return parts.join('\n')
}
