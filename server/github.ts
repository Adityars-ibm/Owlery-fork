import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import type { CreateNotificationInput, OwleryDb } from './db.ts'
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
  ciSummary?: CiSummary
  failedCheckCount?: number
  pendingCheckCount?: number
  mergeable?: string | null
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

export interface PrCommentSummary {
  id: string
  author: string
  body: string
  createdAt: string
  url: string | null
  kind: 'comment' | 'review' | 'inline'
  path?: string | null
  line?: number | null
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
  headRefOid: string | null
  author?: string
  isOwnPr?: boolean | null
  requestedReviewers?: string[]
  reviewRequestedFromMe?: boolean
  reReviewRequested?: boolean
  ciSummary: CiSummary
  checks: PrCheck[]
  failedChecks: PrCheck[]
  pendingChecks: PrCheck[]
  reviews: PrReview[]
  comments: PrCommentSummary[]
  unaddressedCommentCount: number
  unaddressedComments: PrCommentSummary[]
  latestUnaddressedComment: PrCommentSummary | null
  latestFeedback: string | null
  fetchedAt: string
  error?: string | null
}

export interface GitHubQueueSnapshot {
  projectId: string
  available: boolean
  issues: GitHubIssue[]
  prs: GitHubPullRequest[]
  myPrs: GitHubPullRequest[]
  syncedAt: string | null
  error: string | null
  repo: string | null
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
  getCurrentUserFn?: () => Promise<string | null>
  isTaskWorkerActiveFn?: (taskId: string) => boolean
}

export interface PrWatcher {
  start(): void
  stop(): void
  getCachedStatus(taskId: string): PrStatusSnapshot | null
  getFreshStatus(taskId: string, maxAgeMs?: number): Promise<PrStatusSnapshot | null>
  refreshTask(taskId: string): Promise<PrStatusSnapshot | null>
  markCommentsSeen(taskId: string, seenAt: string): PrStatusSnapshot | null
  pollAll(): Promise<void>
}

export interface GitHubQueueWatcherOptions {
  db: OwleryDb
  emit: (event: SseEvent) => void
  pollIntervalMs?: number
  cacheTtlMs?: number
  ghBin?: string
  execFn?: ExecFileFn
  listIssuesFn?: typeof listGitHubIssues
  listPrsFn?: typeof listGitHubPrs
  isGhAvailableFn?: (ghBin?: string) => Promise<boolean>
}

export interface GitHubQueueWatcher {
  start(): void
  stop(): void
  getCachedQueue(projectId: string): GitHubQueueSnapshot | null
  getQueue(projectId: string, opts?: { force?: boolean }): Promise<GitHubQueueSnapshot | null>
  invalidateProject(projectId: string, opts?: { refresh?: boolean }): void
  pollAll(): Promise<void>
}

export const DEFAULT_GITHUB_QUEUE_LIMIT = 50
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_POLL_INTERVAL_MS = 60_000
const DEFAULT_QUEUE_POLL_INTERVAL_MS = 120_000
const DEFAULT_QUEUE_CACHE_TTL_MS = 60_000

const FAILED_CONCLUSIONS = new Set([
  'FAILURE',
  'ERROR',
  'TIMED_OUT',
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
  'ACTION_REQUIRED',
])

const PR_WORKFLOW_EVENTS = new Set(['pull_request', 'pull_request_target', 'merge_group'])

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

function isRawStatusContext(raw: Record<string, unknown>): boolean {
  const typename = typeof raw.__typename === 'string' ? raw.__typename : ''
  return (
    typename === 'StatusContext' ||
    (raw.context !== undefined && raw.status === undefined && raw.conclusion === undefined)
  )
}

function parseCheckTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const ms = Date.parse(trimmed)
  // Filter out invalid dates and Go zero-time ("0001-01-01T00:00:00Z") emitted by gh
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

function parseCheckItem(raw: Record<string, unknown>): PrCheck {
  if (isRawStatusContext(raw)) {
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

interface IndexedCheckEntry {
  check: PrCheck
  primaryTs: number | null
  completedAtMs: number | null
}

function shouldReplaceCheck(existing: IndexedCheckEntry, candidate: IndexedCheckEntry): boolean {
  // Newly queued/unstarted re-run supersedes an older completed run
  if (
    isPendingCheck(candidate.check) &&
    candidate.primaryTs === null &&
    !isPendingCheck(existing.check)
  ) {
    return true
  }
  if (
    isPendingCheck(existing.check) &&
    existing.primaryTs === null &&
    !isPendingCheck(candidate.check)
  ) {
    return false
  }
  if (candidate.primaryTs !== null && existing.primaryTs !== null) {
    if (candidate.primaryTs !== existing.primaryTs) {
      return candidate.primaryTs > existing.primaryTs
    }
    if (candidate.completedAtMs !== null && existing.completedAtMs !== null) {
      if (candidate.completedAtMs !== existing.completedAtMs) {
        return candidate.completedAtMs > existing.completedAtMs
      }
      return true
    }
    if (candidate.completedAtMs !== null) return true
    if (existing.completedAtMs !== null) return false
    return true
  }
  if (candidate.primaryTs !== null) return true
  if (existing.primaryTs !== null) return false
  return true
}

function dedupeCheckItems(rawItems: Record<string, unknown>[]): PrCheck[] {
  const byKey = new Map<string, IndexedCheckEntry>()
  for (const raw of rawItems) {
    const check = parseCheckItem(raw)
    const key = isRawStatusContext(raw)
      ? `statuscontext:${check.name.toLowerCase()}`
      : `checkrun:${(typeof raw.workflowName === 'string' ? raw.workflowName.trim() : '').toLowerCase()}\0${check.name.toLowerCase()}`
    const startedAtMs = parseCheckTimestampMs(raw.startedAt ?? raw.createdAt)
    const completedAtMs = parseCheckTimestampMs(raw.completedAt)
    const candidate: IndexedCheckEntry = {
      check,
      primaryTs: startedAtMs ?? completedAtMs,
      completedAtMs,
    }
    const existing = byKey.get(key)
    if (!existing || shouldReplaceCheck(existing, candidate)) {
      byKey.set(key, candidate)
    }
  }
  return Array.from(byKey.values(), (entry) => entry.check)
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

function buildPrWorkflowRunsEndpoint(prUrl: string, headSha: string | null): string | null {
  if (!headSha || !/^[0-9a-f]{7,64}$/i.test(headSha)) return null
  const match = prUrl.match(/https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/\d+/i)
  const encodedSha = encodeURIComponent(headSha)
  if (match) {
    return `repos/${match[1]}/${match[2]}/actions/runs?head_sha=${encodedSha}&per_page=100`
  }
  return `repos/{owner}/{repo}/actions/runs?head_sha=${encodedSha}&per_page=100`
}

function extractPendingWorkflowRunChecks(
  rawPayload: unknown,
  existingRawChecks: Record<string, unknown>[],
): PrCheck[] {
  let rawRuns: unknown[] = []
  if (Array.isArray(rawPayload)) {
    rawRuns = rawPayload
  } else if (rawPayload && typeof rawPayload === 'object') {
    const wfRuns = (rawPayload as Record<string, unknown>).workflow_runs
    if (Array.isArray(wfRuns)) rawRuns = wfRuns
  }
  if (rawRuns.length === 0) return []

  const existingWorkflowNames = new Set<string>()
  for (const raw of existingRawChecks) {
    if (typeof raw.workflowName === 'string' && raw.workflowName.trim()) {
      existingWorkflowNames.add(raw.workflowName.trim().toLowerCase())
    }
  }

  interface IndexedWorkflowRun {
    run: Record<string, unknown>
    name: string
    ts: number | null
    id: number
  }
  const latestByWorkflow = new Map<string, IndexedWorkflowRun>()

  for (const item of rawRuns) {
    if (!item || typeof item !== 'object') continue
    const run = item as Record<string, unknown>
    const event = typeof run.event === 'string' ? run.event.trim().toLowerCase() : ''
    if (event && !PR_WORKFLOW_EVENTS.has(event)) continue

    const name = (typeof run.name === 'string' && run.name.trim()) || 'workflow'
    const key =
      typeof run.workflow_id === 'number' && Number.isFinite(run.workflow_id)
        ? `id:${run.workflow_id}`
        : `name:${name.toLowerCase()}\0${event}`
    const ts = parseCheckTimestampMs(run.updated_at ?? run.created_at)
    const id = typeof run.id === 'number' && Number.isFinite(run.id) ? run.id : -1
    const candidate: IndexedWorkflowRun = { run, name, ts, id }

    const existing = latestByWorkflow.get(key)
    if (!existing) {
      latestByWorkflow.set(key, candidate)
      continue
    }
    const replace =
      candidate.ts !== null && existing.ts !== null
        ? candidate.ts !== existing.ts
          ? candidate.ts > existing.ts
          : candidate.id > existing.id
        : candidate.ts !== null
          ? true
          : existing.ts !== null
            ? false
            : candidate.id > existing.id
    if (replace) {
      latestByWorkflow.set(key, candidate)
    }
  }

  const pending: PrCheck[] = []
  for (const entry of latestByWorkflow.values()) {
    const status =
      typeof entry.run.status === 'string' ? entry.run.status.trim().toUpperCase() : ''
    const conclusion =
      typeof entry.run.conclusion === 'string' ? entry.run.conclusion.trim().toUpperCase() : ''
    const detailsUrl = normalizeNullableString(entry.run.html_url)

    if (status === 'ACTION_REQUIRED' || conclusion === 'ACTION_REQUIRED') {
      pending.push({
        name: entry.name,
        status: 'ACTION_REQUIRED',
        conclusion: null,
        detailsUrl,
      })
    } else if (PENDING_STATUSES.has(status) && !existingWorkflowNames.has(entry.name.toLowerCase())) {
      pending.push({
        name: entry.name,
        status,
        conclusion: null,
        detailsUrl,
      })
    }
  }
  return pending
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

function parseReviewRequestLogins(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const logins: string[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const nested =
      rec.requestedReviewer && typeof rec.requestedReviewer === 'object'
        ? (rec.requestedReviewer as Record<string, unknown>)
        : null
    const rawLogin =
      typeof rec.login === 'string'
        ? rec.login
        : typeof nested?.login === 'string'
          ? nested.login
          : ''
    const login = rawLogin.trim()
    if (!login) continue
    const key = login.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    logins.push(login)
  }
  return logins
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
const ghCurrentUserCache = new Map<string, string | null>()

export async function resolveCurrentGitHubUser(
  opts: { ghBin?: string; execFn?: ExecFileFn } = {},
): Promise<string | null> {
  const ghBin = opts.ghBin ?? 'gh'
  const useCache = !opts.execFn
  if (useCache && ghCurrentUserCache.has(ghBin)) {
    return ghCurrentUserCache.get(ghBin) ?? null
  }
  const execFn = opts.execFn ?? defaultExecFn
  let login: string | null = null
  try {
    const { stdout } = await execFn(ghBin, ['api', 'user', '--jq', '.login'], {
      timeout: 10_000,
    })
    const trimmed = stdout.trim()
    login = trimmed && !trimmed.includes('\n') && !trimmed.startsWith('{') ? trimmed : null
  } catch {
    login = null
  }
  if (useCache) {
    ghCurrentUserCache.set(ghBin, login)
  }
  return login
}

function buildPrInlineCommentsEndpoint(prUrl: string, prNumber: number): string | null {
  const match = prUrl.match(/https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)/i)
  if (match) {
    return `repos/${match[1]}/${match[2]}/pulls/${match[3]}/comments`
  }
  if (prNumber > 0) {
    return `repos/{owner}/{repo}/pulls/${prNumber}/comments`
  }
  return null
}

function parseInlineComments(raw: unknown): PrCommentSummary[] {
  if (!Array.isArray(raw)) return []
  const items: PrCommentSummary[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const body = typeof rec.body === 'string' ? rec.body.trim() : ''
    if (!body) continue
    const id =
      rec.id !== undefined && rec.id !== null ? `inline:${String(rec.id)}` : ''
    const author = extractAuthor(rec.user ?? rec.author)
    const createdAt =
      typeof rec.created_at === 'string'
        ? rec.created_at
        : typeof rec.createdAt === 'string'
          ? rec.createdAt
          : ''
    const url = normalizeNullableString(rec.html_url) ?? normalizeNullableString(rec.url)
    const path = normalizeNullableString(rec.path)
    const line =
      typeof rec.line === 'number'
        ? rec.line
        : typeof rec.original_line === 'number'
          ? rec.original_line
          : null
    items.push({
      id,
      author,
      body,
      createdAt,
      url,
      kind: 'inline',
      path,
      line,
    })
  }
  return items
}

function compareCommentsNewestFirst(a: PrCommentSummary, b: PrCommentSummary): number {
  const ta = Date.parse(a.createdAt)
  const tb = Date.parse(b.createdAt)
  const aValid = Number.isFinite(ta)
  const bValid = Number.isFinite(tb)
  if (aValid && bValid && ta !== tb) return tb - ta
  if (aValid && !bValid) return -1
  if (!aValid && bValid) return 1
  return b.createdAt.localeCompare(a.createdAt)
}

function combinePrComments(
  conversationComments: PrComment[],
  reviews: PrReview[],
  inlineComments: PrCommentSummary[],
  fallbackPrUrl: string | null,
): PrCommentSummary[] {
  const combined: PrCommentSummary[] = []
  for (const c of conversationComments) {
    if (!c.body) continue
    combined.push({
      id: c.id || `comment:${c.author}:${c.createdAt}`,
      author: c.author,
      body: c.body,
      createdAt: c.createdAt,
      url: c.url ?? fallbackPrUrl,
      kind: 'comment',
    })
  }
  for (const r of reviews) {
    if (!r.body) continue
    combined.push({
      id: r.id ? `review:${r.id}` : `review:${r.author}:${r.submittedAt}`,
      author: r.author,
      body: r.body,
      createdAt: r.submittedAt,
      url: fallbackPrUrl,
      kind: 'review',
    })
  }
  for (const ic of inlineComments) {
    if (!ic.body) continue
    combined.push(ic)
  }
  combined.sort(compareCommentsNewestFirst)
  return combined
}

function computeUnaddressedComments(
  comments: PrCommentSummary[],
  seenCutoffIso: string,
  currentUser: string | null,
): PrCommentSummary[] {
  const cutoffMs = Date.parse(seenCutoffIso)
  const normalizedUser = currentUser ? currentUser.trim().toLowerCase() : null
  const unaddressed = comments.filter((c) => {
    if (normalizedUser && c.author.trim().toLowerCase() === normalizedUser) {
      return false
    }
    const ts = Date.parse(c.createdAt)
    if (!Number.isFinite(ts)) return false
    if (Number.isFinite(cutoffMs) && ts <= cutoffMs) return false
    return true
  })
  unaddressed.sort(compareCommentsNewestFirst)
  return unaddressed
}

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
  const limit = opts.limit ?? DEFAULT_GITHUB_QUEUE_LIMIT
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
  const limit = opts.limit ?? DEFAULT_GITHUB_QUEUE_LIMIT

  const args = [
    'pr',
    'list',
    '--state',
    state,
    '--limit',
    String(limit),
    '--json',
    'number,title,body,url,state,isDraft,headRefName,baseRefName,author,reviewDecision,updatedAt,statusCheckRollup,mergeable',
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
    .map((item) => {
      const rollupRaw = Array.isArray(item.statusCheckRollup) ? item.statusCheckRollup : []
      const rawCheckItems = rollupRaw.filter(
        (entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'),
      )
      const checks = dedupeCheckItems(rawCheckItems)
      const failedChecks = checks.filter(isFailedCheck)
      const pendingChecks = checks.filter(isPendingCheck)
      const ciSummary = computeCiSummary(checks, failedChecks, pendingChecks)

      return {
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
        ciSummary,
        failedCheckCount: failedChecks.length,
        pendingCheckCount: pendingChecks.length,
        mergeable: normalizeNullableString(item.mergeable),
      }
    })
}

export async function findLinkedPrForIssue(
  repoPath: string,
  issueNumber: number,
  opts: ListGitHubPrsOptions = {},
): Promise<GitHubPullRequest | null> {
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    return null
  }
  const prs = await listGitHubPrs(repoPath, {
    ...opts,
    filter: 'all',
    state: 'open',
  })
  const issueHashRe = new RegExp(`(?:^|\\W)#${issueNumber}\\b`)
  const issueUrlRe = new RegExp(`/issues/${issueNumber}(?!\\d)`)
  const branchIssueRe = new RegExp(`(?:^|[/-])${issueNumber}(?:[/-]|$)`)

  const matches = prs.filter((pr) => {
    const title = pr.title ?? ''
    const body = pr.body ?? ''
    const headRef = pr.headRefName ?? ''
    return (
      issueHashRe.test(title) ||
      issueUrlRe.test(title) ||
      issueHashRe.test(body) ||
      issueUrlRe.test(body) ||
      branchIssueRe.test(headRef)
    )
  })
  if (matches.length === 0) return null

  matches.sort((a, b) => {
    const ta = Date.parse(a.updatedAt)
    const tb = Date.parse(b.updatedAt)
    const aValid = Number.isFinite(ta)
    const bValid = Number.isFinite(tb)
    if (aValid && bValid && ta !== tb) return tb - ta
    if (aValid && !bValid) return -1
    if (!aValid && bValid) return 1
    return b.updatedAt.localeCompare(a.updatedAt)
  })

  return matches[0]
}

export function extractPrRefFromText(
  text: string,
  repoUrlHint?: string | null,
): string | null {
  if (!text) return null
  const urlMatch = text.match(/https?:\/\/[^\s)\]>]+\/pull\/\d+/i)
  if (urlMatch) {
    return urlMatch[0]
  }
  if (!repoUrlHint) return null
  const repoMatch = repoUrlHint.match(/https?:\/\/([^/]+\/[^/]+\/[^/]+)\/(?:issues|pull)\/\d+/i)
  if (!repoMatch) return null
  const prNumMatch = text.match(/\b(?:PR|pull request)\s+#(\d+)\b/i)
  if (!prNumMatch) return null
  return `https://${repoMatch[1]}/pull/${prNumMatch[1]}`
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
    'number,title,url,state,isDraft,mergeable,reviewDecision,headRefName,baseRefName,headRefOid,author,reviewRequests,statusCheckRollup,reviews,comments',
  ]

  const { stdout } = await execFn(ghBin, args, { cwd: repoPath, timeout: DEFAULT_TIMEOUT_MS })
  const raw = (stdout.trim() ? JSON.parse(stdout) : {}) as Record<string, unknown>

  const rollupRaw = Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : []
  const rawCheckItems = rollupRaw.filter(
    (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
  )
  const checks: PrCheck[] = dedupeCheckItems(rawCheckItems)

  const reviews = parseReviews(raw.reviews)
  const conversationComments = parseComments(raw.comments)
  const latestFeedback = computeLatestFeedback(reviews, conversationComments)

  const resolvedUrl = typeof raw.url === 'string' && raw.url ? raw.url : prUrlOrNumber
  const resolvedNumber = Number(raw.number ?? extractPrNumberFromUrl(prUrlOrNumber))
  const headSha = normalizeNullableString(raw.headRefOid)

  const inlineEndpoint = buildPrInlineCommentsEndpoint(resolvedUrl, resolvedNumber)
  const workflowRunsEndpoint = buildPrWorkflowRunsEndpoint(resolvedUrl, headSha)

  const [inlineComments, pendingWorkflowChecks] = await Promise.all([
    inlineEndpoint
      ? execFn(ghBin, ['api', inlineEndpoint], {
          cwd: repoPath,
          timeout: DEFAULT_TIMEOUT_MS,
        })
          .then(({ stdout: inlineStdout }) => {
            const inlineParsed: unknown = inlineStdout.trim() ? JSON.parse(inlineStdout) : []
            return parseInlineComments(inlineParsed)
          })
          .catch(() => [] as PrCommentSummary[])
      : Promise.resolve([] as PrCommentSummary[]),
    workflowRunsEndpoint
      ? execFn(ghBin, ['api', workflowRunsEndpoint], {
          cwd: repoPath,
          timeout: DEFAULT_TIMEOUT_MS,
        })
          .then(({ stdout: runsStdout }) => {
            const runsParsed: unknown = runsStdout.trim() ? JSON.parse(runsStdout) : {}
            return extractPendingWorkflowRunChecks(runsParsed, rawCheckItems)
          })
          .catch(() => [] as PrCheck[])
      : Promise.resolve([] as PrCheck[]),
  ])

  for (const wfCheck of pendingWorkflowChecks) {
    const wfNameLower = wfCheck.name.toLowerCase()
    const duplicate = checks.some(
      (c) => c.name.toLowerCase() === wfNameLower && c.status.toUpperCase() === wfCheck.status.toUpperCase(),
    )
    if (!duplicate) {
      checks.push(wfCheck)
    }
  }

  const failedChecks = checks.filter(isFailedCheck)
  const pendingChecks = checks.filter(isPendingCheck)
  const ciSummary = computeCiSummary(checks, failedChecks, pendingChecks)

  const comments = combinePrComments(
    conversationComments,
    reviews,
    inlineComments,
    normalizeNullableString(resolvedUrl),
  )

  return {
    url: resolvedUrl,
    number: resolvedNumber,
    title: typeof raw.title === 'string' ? raw.title : '',
    state: typeof raw.state === 'string' ? raw.state : 'OPEN',
    isDraft: Boolean(raw.isDraft),
    mergeable: normalizeNullableString(raw.mergeable),
    reviewDecision: normalizeNullableString(raw.reviewDecision),
    headRefName: typeof raw.headRefName === 'string' ? raw.headRefName : '',
    baseRefName: typeof raw.baseRefName === 'string' ? raw.baseRefName : '',
    headRefOid: headSha,
    author: extractAuthor(raw.author),
    requestedReviewers: parseReviewRequestLogins(raw.reviewRequests),
    ciSummary,
    checks,
    failedChecks,
    pendingChecks,
    reviews,
    comments,
    unaddressedCommentCount: 0,
    unaddressedComments: [],
    latestUnaddressedComment: null,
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
  unaddressedKey: string
  reviewRequestedFromMe: boolean
}

function buildFingerprintKey(
  fp: Omit<PrFingerprint, 'key'>,
): string {
  return `${fp.state}|${fp.failedKey}|${fp.reviewDecision ?? ''}|${fp.latestChangesRequestedReviewId ?? ''}|${fp.unaddressedKey}|${fp.reviewRequestedFromMe ? '1' : '0'}`
}

function parsePersistedFingerprint(raw: string | null | undefined): PrFingerprint | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const {
      state,
      failedKey,
      reviewDecision,
      latestChangesRequestedReviewId,
      unaddressedKey,
      reviewRequestedFromMe,
    } = rec
    if (typeof state !== 'string') return null
    if (typeof failedKey !== 'string') return null
    if (reviewDecision !== null && typeof reviewDecision !== 'string') return null
    if (
      latestChangesRequestedReviewId !== null &&
      typeof latestChangesRequestedReviewId !== 'string'
    ) {
      return null
    }
    if (typeof unaddressedKey !== 'string') return null
    const base: Omit<PrFingerprint, 'key'> = {
      state,
      failedKey,
      reviewDecision,
      latestChangesRequestedReviewId,
      unaddressedKey,
      reviewRequestedFromMe: reviewRequestedFromMe === true,
    }
    return {
      ...base,
      key: buildFingerprintKey(base),
    }
  } catch {
    return null
  }
}

function serializeFingerprint(fp: PrFingerprint): string {
  return JSON.stringify({
    state: fp.state,
    failedKey: fp.failedKey,
    reviewDecision: fp.reviewDecision,
    latestChangesRequestedReviewId: fp.latestChangesRequestedReviewId,
    unaddressedKey: fp.unaddressedKey,
    reviewRequestedFromMe: fp.reviewRequestedFromMe,
  })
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
  const unaddressedKey = (snapshot.unaddressedComments ?? [])
    .map((c) => `${c.kind}:${c.id || c.createdAt}`)
    .sort()
    .join(',')
  const reviewRequestedFromMe = Boolean(snapshot.reviewRequestedFromMe)
  const base = {
    state,
    failedKey,
    reviewDecision,
    latestChangesRequestedReviewId,
    unaddressedKey,
    reviewRequestedFromMe,
  }
  return {
    ...base,
    key: buildFingerprintKey(base),
  }
}

function resolveReviewRequestFlags(
  snapshot: PrStatusSnapshot,
  currentUser: string | null,
): { reviewRequestedFromMe: boolean; reReviewRequested: boolean } {
  const userNorm = typeof currentUser === 'string' ? currentUser.trim().toLowerCase() : ''
  const reviewRequestedFromMe = Array.isArray(snapshot.requestedReviewers)
    ? userNorm !== '' && snapshot.requestedReviewers.some((l) => l.trim().toLowerCase() === userNorm)
    : Boolean(snapshot.reviewRequestedFromMe)
  const hasMyPriorReview =
    userNorm !== '' &&
    (snapshot.reviews ?? []).some((r) => r.author.trim().toLowerCase() === userNorm)
  const reReviewRequested =
    typeof snapshot.reReviewRequested === 'boolean'
      ? snapshot.reReviewRequested
      : reviewRequestedFromMe && hasMyPriorReview
  return { reviewRequestedFromMe, reReviewRequested }
}

function resolveIsOwnPr(
  snapshotAuthor: string | undefined,
  currentUser: string | null,
): boolean | null {
  const authorNorm = typeof snapshotAuthor === 'string' ? snapshotAuthor.trim().toLowerCase() : ''
  const userNorm = typeof currentUser === 'string' ? currentUser.trim().toLowerCase() : ''
  if (!authorNorm || !userNorm) return null
  return authorNorm === userNorm
}

const EXTERNAL_PR_SCOPE_RE = /Review Mode:\s*External PR review/i

export function createPrWatcher(options: PrWatcherOptions): PrWatcher {
  const { db, emit } = options
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const ghBin = options.ghBin ?? 'gh'
  const fetchFn = options.fetchPrStatusFn ?? fetchPrStatus
  const getCurrentUserFn =
    options.getCurrentUserFn ?? (() => resolveCurrentGitHubUser({ ghBin }))

  const cache = new Map<string, PrStatusSnapshot>()
  const fingerprints = new Map<string, PrFingerprint>()
  let currentUserResolved = false
  let currentUserPromise: Promise<string | null> | null = null
  let cachedCurrentUser: string | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let polling = false
  let stopped = false

  async function ensureCurrentUser(): Promise<string | null> {
    if (currentUserResolved) return cachedCurrentUser
    if (!currentUserPromise) {
      currentUserPromise = Promise.resolve()
        .then(() => getCurrentUserFn())
        .then((login) => {
          cachedCurrentUser = login && login.trim() ? login.trim() : null
          currentUserResolved = true
          return cachedCurrentUser
        })
        .catch(() => {
          cachedCurrentUser = null
          currentUserResolved = true
          return null
        })
    }
    return currentUserPromise
  }

  function applyUnaddressedToSnapshot(
    snapshot: PrStatusSnapshot,
    seenCutoffIso: string,
    currentUser: string | null,
  ): PrStatusSnapshot {
    const comments = Array.isArray(snapshot.comments) ? snapshot.comments : []
    const unaddressedComments = computeUnaddressedComments(comments, seenCutoffIso, currentUser)
    return {
      ...snapshot,
      comments,
      unaddressedComments,
      unaddressedCommentCount: unaddressedComments.length,
      latestUnaddressedComment: unaddressedComments[0] ?? null,
    }
  }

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

  function emitNotification(input: CreateNotificationInput): void {
    try {
      const notif = db.createNotification?.(input)
      if (notif) {
        emit({ type: 'notification.created', projectId: input.project_id, payload: notif })
      }
    } catch {
      // Partial or mock db objects may omit createNotification.
    }
  }

  function persistFingerprint(taskId: string, fp: PrFingerprint): void {
    try {
      db.updateTaskPrWatcherState?.(taskId, serializeFingerprint(fp))
    } catch {
      // Partial or mock db objects may omit updateTaskPrWatcherState.
    }
  }

  function hasPendingApproval(projectId: string, taskId: string, title: string): boolean {
    return db
      .listApprovals(projectId, 'pending')
      .some((a) => a.task_id === taskId && a.title === title)
  }

  function hasExistingChangesRequestedApprovalForReview(
    projectId: string,
    taskId: string,
    title: string,
    reviewSubmittedAt: string | null,
  ): boolean {
    const reviewMs =
      reviewSubmittedAt && reviewSubmittedAt.trim() ? Date.parse(reviewSubmittedAt) : Number.NaN
    return db.listApprovals(projectId).some((a) => {
      if (a.task_id !== taskId || a.title !== title) return false
      if (!Number.isFinite(reviewMs)) return true
      const createdMs = Date.parse(a.created_at)
      return Number.isFinite(createdMs) && createdMs >= reviewMs
    })
  }

  function createApprovalIfMissing(input: {
    projectId: string
    taskId: string
    title: string
    brief: string
    nextAgent: string
    nextPrompt: string
  }): void {
    if (hasPendingApproval(input.projectId, input.taskId, input.title)) return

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

  function isExternalPrTask(taskId: string, snapshot: PrStatusSnapshot): boolean {
    if (snapshot.isOwnPr === false) return true
    try {
      const scope = db.getTask?.(taskId)?.scope
      if (typeof scope === 'string' && EXTERNAL_PR_SCOPE_RE.test(scope)) {
        return true
      }
    } catch {
      // Partial or mock db objects may omit getTask.
    }
    return false
  }

  function handleTransitions(
    projectId: string,
    taskId: string,
    snapshot: PrStatusSnapshot,
    persistedStateJson?: string | null,
  ): void {
    const prev =
      fingerprints.get(taskId) ?? parsePersistedFingerprint(persistedStateJson) ?? undefined
    const next = buildFingerprint(snapshot)
    if (prev && prev.key === next.key) {
      fingerprints.set(taskId, prev)
      return
    }

    const isOpenPr = next.state !== 'MERGED' && next.state !== 'CLOSED'
    const isExternalPr = isExternalPrTask(taskId, snapshot)
    const prLabel = snapshot.number > 0 ? `PR #${snapshot.number}` : 'PR'
    let taskTitle: string | null = null
    try {
      taskTitle = db.getTask?.(taskId)?.title ?? null
    } catch {
      taskTitle = null
    }

    const hasNewCiFailure =
      isOpenPr && next.failedKey !== '' && next.failedKey !== (prev?.failedKey ?? '')
    const deferCiFailure =
      hasNewCiFailure &&
      (snapshot.pendingChecks.some((c) => c.status.toUpperCase() !== 'ACTION_REQUIRED') ||
        options.isTaskWorkerActiveFn?.(taskId) === true)

    let nextToStore: PrFingerprint
    if (deferCiFailure) {
      const deferredFailedKey = prev?.failedKey ?? ''
      const deferredBase = { ...next, failedKey: deferredFailedKey }
      nextToStore = {
        ...deferredBase,
        key: buildFingerprintKey(deferredBase),
      }
    } else {
      nextToStore = next
    }
    fingerprints.set(taskId, nextToStore)
    persistFingerprint(taskId, nextToStore)

    // 1. PR merged
    if (next.state === 'MERGED' && prev?.state !== 'MERGED') {
      postTaskSystemMessage(
        projectId,
        taskId,
        `${prLabel} was merged! You can now Complete & Offboard this task.`,
      )
      emitNotification({
        project_id: projectId,
        task_id: taskId,
        kind: 'pr_merged',
        title: `${prLabel} merged`,
        body: `${prLabel} was merged! Ready to Complete & Offboard.`,
        dedupe_key: `pr_merged:${taskId}:${snapshot.number || snapshot.url}`,
        metadata_json: JSON.stringify({
          pr_number: snapshot.number,
          pr_url: snapshot.url,
          task_title: taskTitle,
        }),
      })
    }

    // 1b. PR closed without merging
    if (next.state === 'CLOSED' && prev?.state !== 'CLOSED') {
      emitNotification({
        project_id: projectId,
        task_id: taskId,
        kind: 'pr_closed',
        title: `${prLabel} closed`,
        body: `${prLabel} was closed without merging.`,
        dedupe_key: `pr_closed:${taskId}:${snapshot.number || snapshot.url}`,
        metadata_json: JSON.stringify({
          pr_number: snapshot.number,
          pr_url: snapshot.url,
          task_title: taskTitle,
        }),
      })
    }

    // 2. New CI failure (deferred while checks are pending or task worker is active)
    if (!isExternalPr && hasNewCiFailure && !deferCiFailure) {
      const title = `CI failed on ${prLabel}`
      if (!hasPendingApproval(projectId, taskId, title)) {
        const checkNames = snapshot.failedChecks.map((c) => c.name)
        const checkDetails = snapshot.failedChecks
          .map((c) => (c.detailsUrl ? `- ${c.name}: ${c.detailsUrl}` : `- ${c.name}`))
          .join('\n')

        postTaskSystemMessage(
          projectId,
          taskId,
          `CI failed on ${prLabel}: ${checkNames.join(', ')}.`,
        )

        emitNotification({
          project_id: projectId,
          task_id: taskId,
          kind: 'pr_ci_failed',
          title,
          body: checkNames.join(', '),
          dedupe_key: `pr_ci_failed:${taskId}:${next.failedKey}`,
          metadata_json: JSON.stringify({
            pr_number: snapshot.number,
            pr_url: snapshot.url,
            task_title: taskTitle,
          }),
        })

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

    if (!isExternalPr && isNewChangesRequested) {
      const latestCr = findLatestChangesRequestedReview(snapshot.reviews)
      const title = `Changes requested on ${prLabel}`
      const skipForLegacyUpgrade =
        prev === undefined &&
        hasExistingChangesRequestedApprovalForReview(
          projectId,
          taskId,
          title,
          latestCr?.submittedAt ?? null,
        )

      if (!skipForLegacyUpgrade && !hasPendingApproval(projectId, taskId, title)) {
        const reviewer = latestCr?.author ? `@${latestCr.author}` : 'A reviewer'
        const feedback =
          latestCr?.body || snapshot.latestFeedback || 'Reviewer requested changes on the PR.'

        const unaddressedInline = (snapshot.unaddressedComments ?? []).filter(
          (c) => c.kind === 'inline',
        )
        const inlineComments =
          unaddressedInline.length > 0
            ? unaddressedInline
            : (snapshot.comments ?? []).filter((c) => c.kind === 'inline')
        const inlineBlock =
          inlineComments.length > 0
            ? [
                'Inline review comments:',
                ...inlineComments.slice(0, 15).map((c) => {
                  const loc =
                    c.path && typeof c.line === 'number'
                      ? `\`${c.path}:${c.line}\` `
                      : c.path
                        ? `\`${c.path}\` `
                        : typeof c.line === 'number'
                          ? `\`line ${c.line}\` `
                          : ''
                  const who = c.author ? `@${c.author}` : 'reviewer'
                  return `- ${loc}(${who}): ${c.body.trim()}`
                }),
              ].join('\n')
            : ''

        postTaskSystemMessage(
          projectId,
          taskId,
          `Changes requested on ${prLabel} by ${reviewer}: ${truncateText(feedback, 240)}`,
        )

        emitNotification({
          project_id: projectId,
          task_id: taskId,
          kind: 'pr_changes_requested',
          title,
          body: `${reviewer}: ${truncateText(feedback, 180)}`,
          dedupe_key: `pr_changes_requested:${taskId}:${next.latestChangesRequestedReviewId ?? next.reviewDecision}`,
          metadata_json: JSON.stringify({
            pr_number: snapshot.number,
            pr_url: snapshot.url,
            task_title: taskTitle,
          }),
        })

        const brief = [
          `${reviewer} requested changes on ${prLabel} (${snapshot.url}):\n${feedback}`,
          inlineBlock,
        ]
          .filter(Boolean)
          .join('\n\n')
        const nextPrompt = [
          `Address the review feedback on ${prLabel} (${snapshot.url}).`,
          `Reviewer: ${reviewer}`,
          `Feedback:\n${feedback}`,
          inlineBlock,
          'Make the requested changes, push updates, and report back.',
        ]
          .filter(Boolean)
          .join('\n\n')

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

    // 4. New unaddressed PR comments
    const hasNewUnaddressedComments =
      isOpenPr &&
      next.unaddressedKey !== '' &&
      next.unaddressedKey !== (prev?.unaddressedKey ?? '') &&
      (snapshot.unaddressedComments?.length ?? 0) > 0
    if (!isExternalPr && hasNewUnaddressedComments) {
      const latest = snapshot.unaddressedComments[0]
      const count = snapshot.unaddressedComments.length
      emitNotification({
        project_id: projectId,
        task_id: taskId,
        kind: 'pr_comment',
        title: count === 1 ? `New comment on ${prLabel}` : `${count} new comments on ${prLabel}`,
        body: `${latest.author ? `@${latest.author}` : 'Reviewer'}: ${truncateText(latest.body, 180)}`,
        dedupe_key: `pr_comment:${taskId}:${latest.kind}:${latest.id || latest.createdAt}`,
        metadata_json: JSON.stringify({
          pr_number: snapshot.number,
          pr_url: snapshot.url,
          task_title: taskTitle,
          count,
        }),
      })
    }

    // 5. Re-review requested on external PR
    const isNewReReviewRequested =
      isExternalPr &&
      isOpenPr &&
      Boolean(snapshot.reReviewRequested) &&
      !(prev?.reviewRequestedFromMe ?? false)
    if (isNewReReviewRequested) {
      const title = `Re-review requested on ${prLabel}`
      const authorLabel = snapshot.author ? `@${snapshot.author}` : 'PR author'
      postTaskSystemMessage(
        projectId,
        taskId,
        `${authorLabel} requested your re-review on ${prLabel}${snapshot.headRefOid ? ` (head \`${snapshot.headRefOid.slice(0, 7)}\`)` : ''}.`,
      )
      emitNotification({
        project_id: projectId,
        task_id: taskId,
        kind: 'pr_review_requested',
        title,
        body: `${authorLabel} asked you to re-review ${prLabel}.`,
        dedupe_key: `pr_review_requested:${taskId}:${snapshot.headRefOid ?? snapshot.reviews.length}`,
        metadata_json: JSON.stringify({
          pr_number: snapshot.number,
          pr_url: snapshot.url,
          task_title: taskTitle,
        }),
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
      const [rawSnapshot, currentUser] = await Promise.all([
        fetchFn(project.path, prUrl, { ghBin }),
        ensureCurrentUser(),
      ])
      if (stopped) return null
      const currentTask = db.getTask(task.id)
      if (!currentTask || currentTask.status !== 'open') {
        return null
      }
      const seenCutoff = currentTask.pr_comments_seen_at ?? currentTask.created_at
      const isOwnPr = resolveIsOwnPr(rawSnapshot.author, currentUser)
      const { reviewRequestedFromMe, reReviewRequested } = resolveReviewRequestFlags(
        rawSnapshot,
        currentUser,
      )
      const snapshot: PrStatusSnapshot = {
        ...applyUnaddressedToSnapshot(rawSnapshot, seenCutoff, currentUser),
        isOwnPr,
        reviewRequestedFromMe,
        reReviewRequested,
      }
      cache.set(task.id, snapshot)
      emit({
        type: 'task.pr_status',
        projectId: task.project_id,
        payload: { task_id: task.id, status: snapshot },
      })
      handleTransitions(task.project_id, task.id, snapshot, currentTask.pr_watcher_state_json)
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
            headRefOid: null,
            ciSummary: 'none',
            checks: [],
            failedChecks: [],
            pendingChecks: [],
            reviews: [],
            comments: [],
            unaddressedCommentCount: 0,
            unaddressedComments: [],
            latestUnaddressedComment: null,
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

  function markCommentsSeen(taskId: string, seenAt: string): PrStatusSnapshot | null {
    const existing = cache.get(taskId)
    if (!existing) return null
    const task = db.getTask(taskId)
    if (!task) return null
    const updated = applyUnaddressedToSnapshot(existing, seenAt, cachedCurrentUser)
    cache.set(taskId, updated)
    const prev =
      fingerprints.get(taskId) ?? parsePersistedFingerprint(task.pr_watcher_state_json) ?? undefined
    const next = buildFingerprint(updated)
    let nextFp: PrFingerprint
    if (prev && prev.failedKey !== next.failedKey) {
      const preserved = { ...next, failedKey: prev.failedKey }
      nextFp = {
        ...preserved,
        key: buildFingerprintKey(preserved),
      }
    } else {
      nextFp = next
    }
    fingerprints.set(taskId, nextFp)
    persistFingerprint(taskId, nextFp)
    emit({
      type: 'task.pr_status',
      projectId: task.project_id,
      payload: { task_id: task.id, status: updated },
    })
    return updated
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

  async function getFreshStatus(
    taskId: string,
    maxAgeMs = 30_000,
  ): Promise<PrStatusSnapshot | null> {
    const cached = cache.get(taskId)
    if (cached && !cached.error) {
      const fetchedMs = Date.parse(cached.fetchedAt)
      if (Number.isFinite(fetchedMs) && Date.now() - fetchedMs <= maxAgeMs) {
        return cached
      }
    }
    try {
      const refreshed = await refreshTask(taskId)
      if (refreshed && refreshed.error && cached && !cached.error) {
        return cached
      }
      return refreshed ?? cached ?? null
    } catch {
      return cached ?? null
    }
  }

  return {
    start,
    stop,
    getCachedStatus,
    getFreshStatus,
    refreshTask,
    markCommentsSeen,
    pollAll,
  }
}

interface QueueCacheEntry {
  snapshot: GitHubQueueSnapshot
  fetchedAtMs: number
  fingerprint: string
  limit: number
}

function buildQueueFingerprint(snapshot: GitHubQueueSnapshot): string {
  return JSON.stringify({
    available: snapshot.available,
    repo: snapshot.repo,
    error: snapshot.error,
    issues: snapshot.issues,
    prs: snapshot.prs,
    myPrs: snapshot.myPrs,
  })
}

export function createGitHubQueueWatcher(
  options: GitHubQueueWatcherOptions,
): GitHubQueueWatcher {
  const { db, emit } = options
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_QUEUE_POLL_INTERVAL_MS
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_QUEUE_CACHE_TTL_MS
  const ghBin = options.ghBin ?? 'gh'
  const execFn = options.execFn
  const listIssuesFn = options.listIssuesFn ?? listGitHubIssues
  const listPrsFn = options.listPrsFn ?? listGitHubPrs
  const isGhAvailableFn =
    options.isGhAvailableFn ??
    (execFn || options.listIssuesFn || options.listPrsFn
      ? async () => true
      : checkGhAvailableAsync)

  const cache = new Map<string, QueueCacheEntry>()
  const accessedProjects = new Set<string>()
  const inFlight = new Map<string, Promise<GitHubQueueSnapshot | null>>()
  let timer: ReturnType<typeof setInterval> | null = null
  let polling = false
  let stopped = false

  async function fetchAndCache(
    projectId: string,
    emitEvenIfUnchanged: boolean,
  ): Promise<GitHubQueueSnapshot | null> {
    const existingInFlight = inFlight.get(projectId)
    if (existingInFlight) {
      return existingInFlight
    }

    const run = (async (): Promise<GitHubQueueSnapshot | null> => {
      const project = db.getProject(projectId)
      if (!project) {
        accessedProjects.delete(projectId)
        cache.delete(projectId)
        return null
      }

      const prev = cache.get(projectId)
      let available = false
      try {
        available = await isGhAvailableFn(ghBin)
      } catch {
        available = false
      }

      const queueLimit = project.github_queue_limit ?? DEFAULT_GITHUB_QUEUE_LIMIT
      let snapshot: GitHubQueueSnapshot
      if (!available) {
        snapshot = {
          projectId,
          available: false,
          issues: [],
          prs: [],
          myPrs: [],
          syncedAt: null,
          error: null,
          repo: project.github_issues_repo,
        }
      } else {
        const [issuesRes, prsRes, myPrsRes] = await Promise.allSettled([
          listIssuesFn(project.path, {
            assignee: '@me',
            state: 'open',
            limit: queueLimit,
            repo: project.github_issues_repo,
            ghBin,
            execFn,
          }),
          listPrsFn(project.path, {
            filter: 'review-requested',
            state: 'open',
            limit: queueLimit,
            ghBin,
            execFn,
          }),
          listPrsFn(project.path, {
            filter: 'mine',
            state: 'open',
            limit: queueLimit,
            ghBin,
            execFn,
          }),
        ])

        const errors: string[] = []
        let issues: GitHubIssue[] = []
        if (issuesRes.status === 'fulfilled') {
          issues = issuesRes.value
        } else {
          errors.push(formatError(issuesRes.reason))
        }

        let prs: GitHubPullRequest[] = []
        if (prsRes.status === 'fulfilled') {
          prs = prsRes.value
        } else {
          errors.push(formatError(prsRes.reason))
        }

        let myPrs: GitHubPullRequest[] = []
        if (myPrsRes.status === 'fulfilled') {
          myPrs = myPrsRes.value
        } else {
          errors.push(formatError(myPrsRes.reason))
        }

        snapshot = {
          projectId,
          available: true,
          issues,
          prs,
          myPrs,
          syncedAt: new Date().toISOString(),
          error: errors.length > 0 ? errors.join('; ') : null,
          repo: project.github_issues_repo,
        }
      }

      const fingerprint = buildQueueFingerprint(snapshot)
      const changed = !prev || prev.fingerprint !== fingerprint
      cache.set(projectId, {
        snapshot,
        fetchedAtMs: Date.now(),
        fingerprint,
        limit: queueLimit,
      })

      if (changed || emitEvenIfUnchanged) {
        emit({
          type: 'github.queue_updated',
          projectId,
          payload: snapshot,
        })
      }

      return snapshot
    })()

    inFlight.set(projectId, run)
    try {
      return await run
    } finally {
      if (inFlight.get(projectId) === run) {
        inFlight.delete(projectId)
      }
    }
  }

  async function getQueue(
    projectId: string,
    opts: { force?: boolean } = {},
  ): Promise<GitHubQueueSnapshot | null> {
    const project = db.getProject(projectId)
    if (!project) {
      accessedProjects.delete(projectId)
      cache.delete(projectId)
      return null
    }
    accessedProjects.add(projectId)

    const force = Boolean(opts.force)
    const cached = cache.get(projectId)
    const queueLimit = project.github_queue_limit ?? DEFAULT_GITHUB_QUEUE_LIMIT
    if (
      !force &&
      cached &&
      Date.now() - cached.fetchedAtMs < cacheTtlMs &&
      cached.snapshot.repo === project.github_issues_repo &&
      cached.limit === queueLimit
    ) {
      return cached.snapshot
    }

    return fetchAndCache(projectId, force)
  }

  function invalidateProject(projectId: string, opts: { refresh?: boolean } = {}): void {
    cache.delete(projectId)
    if (opts.refresh && accessedProjects.has(projectId) && !stopped) {
      void fetchAndCache(projectId, true).catch(() => {
        // Best-effort background refresh after settings change.
      })
    }
  }

  async function pollAll(): Promise<void> {
    if (polling || stopped) return
    polling = true
    try {
      const projectIds = Array.from(accessedProjects)
      for (const projectId of projectIds) {
        if (stopped) return
        const cached = cache.get(projectId)
        if (cached && !cached.snapshot.available) {
          continue
        }
        try {
          await fetchAndCache(projectId, false)
        } catch {
          // Never crash poll loop on unexpected per-project errors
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

  function getCachedQueue(projectId: string): GitHubQueueSnapshot | null {
    return cache.get(projectId)?.snapshot ?? null
  }

  return {
    start,
    stop,
    getCachedQueue,
    getQueue,
    invalidateProject,
    pollAll,
  }
}
