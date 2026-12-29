import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import type { OwleryDb } from './db.ts'
import type { SseEvent } from './events.ts'

const execFileAsync = promisify(execFile)

export type ExecFileFn = (
  file: string,
  args: string[],
  options?: { cwd?: string; timeout?: number },
) => Promise<{ stdout: string; stderr?: string }>

export interface GitHubIssue {
  number: number
  title: string
  body: string
  url: string
  state: string
  author: string
  labels: string[]
  updatedAt: string
}

export interface GitHubPullRequest {
  number: number
  title: string
  body: string
  url: string
  state: string
  isDraft: boolean
  headRefName: string
  baseRefName: string
  author: string
  reviewDecision: string | null
  updatedAt: string
}

export interface PrCheck {
  name: string
  status: string
  conclusion: string | null
  detailsUrl: string | null
}

export interface PrReview {
  id: string
  author: string
  state: string
  body: string
  submittedAt: string
}

export interface PrComment {
  id: string
  author: string
  body: string
  createdAt: string
  url: string | null
}

export type CiSummary = 'passing' | 'failing' | 'pending' | 'none'

export interface PrStatusSnapshot {
  url: string
  number: number
  title: string
  state: string
  isDraft: boolean
  mergeable: string | null
  reviewDecision: string | null
  headRefName: string
  baseRefName: string
  ciSummary: CiSummary
  checks: PrCheck[]
  failedChecks: PrCheck[]
  pendingChecks: PrCheck[]
  reviews: PrReview[]
  latestFeedback: string | null
  fetchedAt: string
  error?: string | null
}

export interface ListGitHubIssuesOptions {
  assignee?: string
  state?: 'open' | 'closed' | 'all'
  limit?: number
  repo?: string | null
  ghBin?: string
  execFn?: ExecFileFn
}

export interface ListGitHubPrsOptions {
  filter?: 'review-requested' | 'mine' | 'all'
  state?: 'open' | 'closed' | 'all'
  limit?: number
  ghBin?: string
  execFn?: ExecFileFn
}

export interface FetchPrStatusOptions {
  ghBin?: string
  execFn?: ExecFileFn
}

export interface PrWatcherOptions {
  db: OwleryDb
  emit: (event: SseEvent) => void
  pollIntervalMs?: number
  ghBin?: string
  fetchPrStatusFn?: typeof fetchPrStatus
}

export interface PrWatcher {
  start(): void
  stop(): void
  getCachedStatus(taskId: string): PrStatusSnapshot | null
  refreshTask(taskId: string): Promise<PrStatusSnapshot | null>
  pollAll(): Promise<void>
}

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_POLL_INTERVAL_MS = 60_000

const FAILED_CONCLUSIONS = new Set([
  'FAILURE',
  'ERROR',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
])

const PENDING_STATUSES = new Set([
  'QUEUED',
  'IN_PROGRESS',
  'PENDING',
  'WAITING',
  'REQUESTED',
  'EXPECTED',
])

const defaultExecFn: ExecFileFn = async (file, args, options) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd: options?.cwd,
    timeout: options?.timeout ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
    encoding: 'utf8',
  })
  return {
    stdout: String(stdout ?? ''),
    stderr: String(stderr ?? ''),
  }
}

function extractAuthor(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (typeof obj.login === 'string' && obj.login.trim()) return obj.login.trim()
    if (typeof obj.name === 'string' && obj.name.trim()) return obj.name.trim()
  }
  return ''
}

function extractLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const labels: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      labels.push(item.trim())
    } else if (item && typeof item === 'object') {
      const name = (item as Record<string, unknown>).name
      if (typeof name === 'string' && name.trim()) {
        labels.push(name.trim())
      }
    }
  }
  return labels
}

function normalizeNullableString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

function truncateText(text: string, maxLen = 500): string {
  const cleaned = text.trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1)}…`
}

function formatError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>
    if (typeof rec.stderr === 'string' && rec.stderr.trim()) {
      return rec.stderr.trim()
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message.trim()
    }
  }
  return String(err || 'Unknown error')
}

function extractPrNumberFromUrl(prUrlOrNumber: string): number {
  const trimmed = prUrlOrNumber.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const match = trimmed.match(/\/pull\/(\d+)/i)
  return match ? Number(match[1]) : 0
}

function parseCheckItem(raw: Record<string, unknown>): PrCheck {
  const typename = typeof raw.__typename === 'string' ? raw.__typename : ''
  const isStatusContext =
    typename === 'StatusContext' ||
    (raw.context !== undefined && raw.status === undefined && raw.conclusion === undefined)

  if (isStatusContext) {
    const name =
      (typeof raw.context === 'string' && raw.context.trim()) ||
      (typeof raw.name === 'string' && raw.name.trim()) ||
      'status'
    const rawState = typeof raw.state === 'string' ? raw.state.trim().toUpperCase() : 'UNKNOWN'
    const detailsUrl =
      normalizeNullableString(raw.targetUrl) ?? normalizeNullableString(raw.detailsUrl)

    if (rawState === 'PENDING' || rawState === 'EXPECTED') {
      return { name, status: 'PENDING', conclusion: null, detailsUrl }
    }
    if (rawState === 'SUCCESS') {
      return { name, status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl }
    }
    if (rawState === 'FAILURE' || rawState === 'ERROR') {
      return { name, status: 'COMPLETED', conclusion: rawState, detailsUrl }
    }
    return { name, status: rawState || 'UNKNOWN', conclusion: null, detailsUrl }
  }

  // CheckRun
  const name =
    (typeof raw.name === 'string' && raw.name.trim()) ||
    (typeof raw.workflowName === 'string' && raw.workflowName.trim()) ||
    'check'
  const status =
    typeof raw.status === 'string' && raw.status.trim()
      ? raw.status.trim().toUpperCase()
      : 'UNKNOWN'
  const rawConclusion = normalizeNullableString(raw.conclusion)
  const conclusion = rawConclusion ? rawConclusion.toUpperCase() : null
  const detailsUrl =
    normalizeNullableString(raw.detailsUrl) ?? normalizeNullableString(raw.targetUrl)

  return { name, status, conclusion, detailsUrl }
}

function isFailedCheck(check: PrCheck): boolean {
  if (check.conclusion && FAILED_CONCLUSIONS.has(check.conclusion.toUpperCase())) {
    return true
  }
  const st = check.status.toUpperCase()
  return st === 'FAILURE' || st === 'ERROR'
}

function isPendingCheck(check: PrCheck): boolean {
  if (isFailedCheck(check)) return false
  const st = check.status.toUpperCase()
  if (PENDING_STATUSES.has(st)) return true
  return st !== 'COMPLETED' && check.conclusion === null
}

function computeCiSummary(
  checks: PrCheck[],
  failedChecks: PrCheck[],
  pendingChecks: PrCheck[],
): CiSummary {
  if (checks.length === 0) return 'none'
  if (failedChecks.length > 0) return 'failing'
  if (pendingChecks.length > 0) return 'pending'
  return 'passing'
}

function parseReviews(raw: unknown): PrReview[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id : String(item.id ?? ''),
      author: extractAuthor(item.author),
      state: typeof item.state === 'string' ? item.state.trim().toUpperCase() : '',
      body: typeof item.body === 'string' ? item.body.trim() : '',
      submittedAt: typeof item.submittedAt === 'string' ? item.submittedAt : '',
    }))
}

function parseComments(raw: unknown): PrComment[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id : String(item.id ?? ''),
      author: extractAuthor(item.author),
      body: typeof item.body === 'string' ? item.body.trim() : '',
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
      url: normalizeNullableString(item.url),
    }))
}

function findLatestChangesRequestedReview(reviews: PrReview[]): PrReview | null {
  const matches = reviews.filter((r) => r.state.toUpperCase() === 'CHANGES_REQUESTED')
  if (matches.length === 0) return null
  return matches.reduce((latest, cur) => {
    if (!latest.submittedAt) return cur
    if (!cur.submittedAt) return latest
    return cur.submittedAt >= latest.submittedAt ? cur : latest
  })
}

function computeLatestFeedback(reviews: PrReview[], comments: PrComment[]): string | null {
  const latestCr = findLatestChangesRequestedReview(reviews)
  if (latestCr) {
    const who = latestCr.author ? `@${latestCr.author}` : 'Reviewer'
    if (latestCr.body) {
      return truncateText(`${who} requested changes: ${latestCr.body}`)
    }
    return `${who} requested changes`
  }

  const candidates: Array<{ timestamp: string; text: string }> = []
  for (const r of reviews) {
    if (!r.body) continue
    const who = r.author ? `@${r.author}` : 'Reviewer'
    candidates.push({
      timestamp: r.submittedAt || '',
      text: `${who} (${r.state || 'REVIEW'}): ${r.body}`,
    })
  }
  for (const c of comments) {
    if (!c.body) continue
    const who = c.author ? `@${c.author}` : 'Commenter'
    candidates.push({
      timestamp: c.createdAt || '',
      text: `${who}: ${c.body}`,
    })
  }

  if (candidates.length === 0) return null
  const latest = candidates.reduce((best, cur) =>
    cur.timestamp >= best.timestamp ? cur : best,
  )
  return truncateText(latest.text)
}

const GH_AVAILABILITY_TTL_MS = 30_000
const ghAvailabilityCache = new Map<string, { value: boolean; expiresAt: number }>()

export function checkGhAvailable(ghBin = 'gh'): boolean {
  try {
    execFileSync(ghBin, ['--version'], {
      stdio: 'ignore',
      timeout: 5_000,
    })
    return true
  } catch {
    return false
  }
}

export async function checkGhAvailableAsync(ghBin = 'gh'): Promise<boolean> {
  const now = Date.now()
  const cached = ghAvailabilityCache.get(ghBin)
  if (cached && cached.expiresAt > now) {
    return cached.value
  }
  let available = false
  try {
    await execFileAsync(ghBin, ['--version'], { timeout: 5_000 })
    available = true
  } catch {
    available = false
  }
  ghAvailabilityCache.set(ghBin, { value: available, expiresAt: now + GH_AVAILABILITY_TTL_MS })
  return available
}

export async function listGitHubIssues(
  repoPath: string,
  opts: ListGitHubIssuesOptions = {},
): Promise<GitHubIssue[]> {
  const ghBin = opts.ghBin ?? 'gh'
  const execFn = opts.execFn ?? defaultExecFn
  const state = opts.state ?? 'open'
  const limit = opts.limit ?? 30
  const assignee = opts.assignee === undefined ? '@me' : opts.assignee

  const args = [
    'issue',
    'list',
    '--state',
    state,
    '--limit',
    String(limit),
    '--json',
    'number,title,body,url,state,author,labels,updatedAt',
  ]
  if (assignee && assignee !== 'all') {
    args.push('--assignee', assignee)
  }
  if (opts.repo && opts.repo.trim()) {
    args.push('--repo', opts.repo.trim())
  }

  const { stdout } = await execFn(ghBin, args, { cwd: repoPath, timeout: DEFAULT_TIMEOUT_MS })
  const parsed: unknown = stdout.trim() ? JSON.parse(stdout) : []
  if (!Array.isArray(parsed)) return []

  return parsed
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      number: Number(item.number ?? 0),
      title: typeof item.title === 'string' ? item.title : '',
      body: typeof item.body === 'string' ? item.body : '',
      url: typeof item.url === 'string' ? item.url : '',
      state: typeof item.state === 'string' ? item.state : '',
      author: extractAuthor(item.author),
      labels: extractLabels(item.labels),
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
    }))
}

export async function listGitHubPrs(
  repoPath: string,
  opts: ListGitHubPrsOptions = {},
): Promise<GitHubPullRequest[]> {
  const ghBin = opts.ghBin ?? 'gh'
  const execFn = opts.execFn ?? defaultExecFn
  const filter = opts.filter ?? 'all'
  const state = opts.state ?? 'open'
  const limit = opts.limit ?? 30

  const args = [
    'pr',
    'list',
    '--state',
    state,
    '--limit',
    String(limit),
    '--json',
    'number,title,body,url,state,isDraft,headRefName,baseRefName,author,reviewDecision,updatedAt',
  ]
  if (filter === 'review-requested') {
    args.push('--search', 'review-requested:@me')
  } else if (filter === 'mine') {
    args.push('--author', '@me')
  }

  const { stdout } = await execFn(ghBin, args, { cwd: repoPath, timeout: DEFAULT_TIMEOUT_MS })
  const parsed: unknown = stdout.trim() ? JSON.parse(stdout) : []
  if (!Array.isArray(parsed)) return []

  return parsed
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      number: Number(item.number ?? 0),
      title: typeof item.title === 'string' ? item.title : '',
      body: typeof item.body === 'string' ? item.body : '',
      url: typeof item.url === 'string' ? item.url : '',
      state: typeof item.state === 'string' ? item.state : '',
      isDraft: Boolean(item.isDraft),
      headRefName: typeof item.headRefName === 'string' ? item.headRefName : '',
      baseRefName: typeof item.baseRefName === 'string' ? item.baseRefName : '',
      author: extractAuthor(item.author),
      reviewDecision: normalizeNullableString(item.reviewDecision),
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
    }))
}

export async function fetchPrStatus(
  repoPath: string,
  prUrlOrNumber: string,
  opts: FetchPrStatusOptions = {},
): Promise<PrStatusSnapshot> {
  const ghBin = opts.ghBin ?? 'gh'
  const execFn = opts.execFn ?? defaultExecFn

  const args = [
    'pr',
    'view',
    prUrlOrNumber,
    '--json',
    'number,title,url,state,isDraft,mergeable,reviewDecision,headRefName,baseRefName,statusCheckRollup,reviews,comments',
  ]

  const { stdout } = await execFn(ghBin, args, { cwd: repoPath, timeout: DEFAULT_TIMEOUT_MS })
  const raw = (stdout.trim() ? JSON.parse(stdout) : {}) as Record<string, unknown>

  const rollupRaw = Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : []
  const checks: PrCheck[] = rollupRaw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map(parseCheckItem)

  const failedChecks = checks.filter(isFailedCheck)
  const pendingChecks = checks.filter(isPendingCheck)
  const ciSummary = computeCiSummary(checks, failedChecks, pendingChecks)

  const reviews = parseReviews(raw.reviews)
  const comments = parseComments(raw.comments)
  const latestFeedback = computeLatestFeedback(reviews, comments)

  return {
    url: typeof raw.url === 'string' && raw.url ? raw.url : prUrlOrNumber,
    number: Number(raw.number ?? extractPrNumberFromUrl(prUrlOrNumber)),
    title: typeof raw.title === 'string' ? raw.title : '',
    state: typeof raw.state === 'string' ? raw.state : 'OPEN',
    isDraft: Boolean(raw.isDraft),
    mergeable: normalizeNullableString(raw.mergeable),
    reviewDecision: normalizeNullableString(raw.reviewDecision),
    headRefName: typeof raw.headRefName === 'string' ? raw.headRefName : '',
    baseRefName: typeof raw.baseRefName === 'string' ? raw.baseRefName : '',
    ciSummary,
    checks,
    failedChecks,
    pendingChecks,
    reviews,
    latestFeedback,
    fetchedAt: new Date().toISOString(),
    error: null,
  }
}

interface PrFingerprint {
  key: string
  state: string
  failedKey: string
  reviewDecision: string | null
  latestChangesRequestedReviewId: string | null
}

function buildFingerprint(snapshot: PrStatusSnapshot): PrFingerprint {
  const state = snapshot.state.trim().toUpperCase()
  const failedKey = snapshot.failedChecks
    .map((c) => c.name)
    .sort()
    .join(',')
  const reviewDecision = snapshot.reviewDecision
    ? snapshot.reviewDecision.trim().toUpperCase()
    : null
  const latestCr = findLatestChangesRequestedReview(snapshot.reviews)
  const latestChangesRequestedReviewId = latestCr
    ? latestCr.id || `${latestCr.author}:${latestCr.submittedAt}`
    : null
  const key = `${state}|${failedKey}|${reviewDecision ?? ''}|${latestChangesRequestedReviewId ?? ''}`
  return { key, state, failedKey, reviewDecision, latestChangesRequestedReviewId }
}

export function createPrWatcher(options: PrWatcherOptions): PrWatcher {
  const { db, emit } = options
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const ghBin = options.ghBin ?? 'gh'
  const fetchFn = options.fetchPrStatusFn ?? fetchPrStatus

  const cache = new Map<string, PrStatusSnapshot>()
  const fingerprints = new Map<string, PrFingerprint>()
  let timer: ReturnType<typeof setInterval> | null = null
  let polling = false
  let stopped = false

  function postTaskSystemMessage(projectId: string, taskId: string, body: string): void {
    const msg = db.createMessage({
      project_id: projectId,
      task_id: taskId,
      author_type: 'system',
      author_name: 'owlery',
      body,
      channel: 'user',
      event_type: null,
      mentions: [],
      hop_count: 0,
    })
    emit({ type: 'message.created', projectId, payload: msg })
  }

  function createApprovalIfMissing(input: {
    projectId: string
    taskId: string
    title: string
    brief: string
    nextAgent: string
    nextPrompt: string
  }): void {
    const pending = db.listApprovals(input.projectId, 'pending')
    const exists = pending.some(
      (a) => a.task_id === input.taskId && a.title === input.title,
    )
    if (exists) return

    const approval = db.createApproval({
      project_id: input.projectId,
      task_id: input.taskId,
      agent_id: null,
      agent_name: 'github',
      title: input.title,
      brief: input.brief,
      next_agent: input.nextAgent,
      next_prompt: input.nextPrompt,
    })
    emit({ type: 'approval.created', projectId: input.projectId, payload: approval })
    postTaskSystemMessage(
      input.projectId,
      input.taskId,
      `Needs your approval: **${approval.title}** (from github). Review in the Needs You inbox.`,
    )
  }

  function handleTransitions(
    projectId: string,
    taskId: string,
    snapshot: PrStatusSnapshot,
  ): void {
    const prev = fingerprints.get(taskId)
    const next = buildFingerprint(snapshot)
    if (prev && prev.key === next.key) return
    fingerprints.set(taskId, next)

    const isOpenPr = next.state !== 'MERGED' && next.state !== 'CLOSED'
    const prLabel = snapshot.number > 0 ? `PR #${snapshot.number}` : 'PR'

    // 1. PR merged
    if (next.state === 'MERGED' && prev?.state !== 'MERGED') {
      postTaskSystemMessage(
        projectId,
        taskId,
        `${prLabel} was merged! You can now Complete & Offboard this task.`,
      )
    }

    // 2. New CI failure
    if (isOpenPr && next.failedKey !== '' && next.failedKey !== (prev?.failedKey ?? '')) {
      const checkNames = snapshot.failedChecks.map((c) => c.name)
      const checkDetails = snapshot.failedChecks
        .map((c) => (c.detailsUrl ? `- ${c.name}: ${c.detailsUrl}` : `- ${c.name}`))
        .join('\n')

      postTaskSystemMessage(
        projectId,
        taskId,
        `CI failed on ${prLabel}: ${checkNames.join(', ')}.`,
      )

      const title = `CI failed on ${prLabel}`
      const brief = `Failing checks on ${prLabel} (${snapshot.url}):\n${checkDetails}`
      const nextPrompt = [
        `Fix the failing CI checks on ${prLabel} (${snapshot.url}).`,
        `Failing checks:\n${checkDetails}`,
        'Investigate the failures, push fixes to the branch, and verify tests pass.',
      ].join('\n\n')

      createApprovalIfMissing({
        projectId,
        taskId,
        title,
        brief,
        nextAgent: 'builder',
        nextPrompt,
      })
    }

    // 3. New CHANGES_REQUESTED review
    const isChangesRequested =
      next.reviewDecision === 'CHANGES_REQUESTED' ||
      (next.reviewDecision === null && next.latestChangesRequestedReviewId !== null)
    const isNewChangesRequested =
      isOpenPr &&
      isChangesRequested &&
      ((next.latestChangesRequestedReviewId !== null &&
        next.latestChangesRequestedReviewId !== (prev?.latestChangesRequestedReviewId ?? null)) ||
        (next.reviewDecision === 'CHANGES_REQUESTED' &&
          prev?.reviewDecision !== 'CHANGES_REQUESTED'))

    if (isNewChangesRequested) {
      const latestCr = findLatestChangesRequestedReview(snapshot.reviews)
      const reviewer = latestCr?.author ? `@${latestCr.author}` : 'A reviewer'
      const feedback =
        latestCr?.body || snapshot.latestFeedback || 'Reviewer requested changes on the PR.'

      postTaskSystemMessage(
        projectId,
        taskId,
        `Changes requested on ${prLabel} by ${reviewer}: ${truncateText(feedback, 240)}`,
      )

      const title = `Changes requested on ${prLabel}`
      const brief = `${reviewer} requested changes on ${prLabel} (${snapshot.url}):\n${feedback}`
      const nextPrompt = [
        `Address the review feedback on ${prLabel} (${snapshot.url}).`,
        `Reviewer: ${reviewer}`,
        `Feedback:\n${feedback}`,
        'Make the requested changes, push updates, and report back.',
      ].join('\n\n')

      createApprovalIfMissing({
        projectId,
        taskId,
        title,
        brief,
        nextAgent: 'builder',
        nextPrompt,
      })
    }
  }

  async function refreshTask(taskId: string): Promise<PrStatusSnapshot | null> {
    const task = db.getTask(taskId)
    if (!task || !task.pr_url || !task.pr_url.trim()) {
      return null
    }
    const project = db.getProject(task.project_id)
    if (!project) {
      return null
    }

    const prUrl = task.pr_url.trim()
    try {
      const snapshot = await fetchFn(project.path, prUrl, { ghBin })
      if (stopped) return null
      const currentTask = db.getTask(task.id)
      if (!currentTask || currentTask.status !== 'open') {
        return null
      }
      cache.set(task.id, snapshot)
      emit({
        type: 'task.pr_status',
        projectId: task.project_id,
        payload: { task_id: task.id, status: snapshot },
      })
      handleTransitions(task.project_id, task.id, snapshot)
      return snapshot
    } catch (err) {
      if (stopped) return null
      const currentTask = db.getTask(task.id)
      if (!currentTask || currentTask.status !== 'open') {
        return null
      }
      const errMsg = formatError(err)
      const existing = cache.get(task.id)
      const errorSnapshot: PrStatusSnapshot = existing
        ? {
            ...existing,
            fetchedAt: new Date().toISOString(),
            error: errMsg,
          }
        : {
            url: prUrl,
            number: extractPrNumberFromUrl(prUrl),
            title: task.title,
            state: 'UNKNOWN',
            isDraft: false,
            mergeable: null,
            reviewDecision: null,
            headRefName: task.branch_name ?? '',
            baseRefName: '',
            ciSummary: 'none',
            checks: [],
            failedChecks: [],
            pendingChecks: [],
            reviews: [],
            latestFeedback: null,
            fetchedAt: new Date().toISOString(),
            error: errMsg,
          }

      cache.set(task.id, errorSnapshot)
      emit({
        type: 'task.pr_status',
        projectId: task.project_id,
        payload: { task_id: task.id, status: errorSnapshot },
      })
      return errorSnapshot
    }
  }

  async function pollAll(): Promise<void> {
    if (polling || stopped) return
    polling = true
    try {
      let projects
      try {
        projects = db.listProjects()
      } catch {
        return
      }
      for (const project of projects) {
        if (stopped) return
        let openTasks
        try {
          openTasks = db.listTasks(project.id, 'open')
        } catch {
          continue
        }
        for (const task of openTasks) {
          if (stopped) return
          if (!task.pr_url || !task.pr_url.trim()) continue
          try {
            await refreshTask(task.id)
          } catch {
            // Never crash poll loop on unexpected per-task errors
          }
        }
      }
    } finally {
      polling = false
    }
  }

  function start(): void {
    if (timer) return
    stopped = false
    timer = setInterval(() => {
      void pollAll().catch(() => {
        // Never allow unhandled rejections from background poll ticks.
      })
    }, pollIntervalMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
  }

  function stop(): void {
    stopped = true
    if (!timer) return
    clearInterval(timer)
    timer = null
  }

  function getCachedStatus(taskId: string): PrStatusSnapshot | null {
    return cache.get(taskId) ?? null
  }

  return {
    start,
    stop,
    getCachedStatus,
    refreshTask,
    pollAll,
  }
}
