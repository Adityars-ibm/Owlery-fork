import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import type {
  CiSummary,
  GitHubIssue,
  GitHubPullRequest,
  PrCheck,
  PrComment,
  PrCommentSummary,
  PrReview,
  PrStatusSnapshot,
} from '../../shared/types/github.ts'

const execFileAsync = promisify(execFile)

export type ExecFileFn = (
  file: string,
  args: string[],
  options?: { cwd?: string; timeout?: number },
) => Promise<{ stdout: string; stderr?: string }>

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

export const DEFAULT_GITHUB_QUEUE_LIMIT = 50
const DEFAULT_TIMEOUT_MS = 20_000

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

export function truncateText(text: string, maxLen = 500): string {
  const cleaned = text.trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1)}…`
}

export function formatError(err: unknown): string {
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

export function extractPrNumberFromUrl(prUrlOrNumber: string): number {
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
    const description = normalizeNullableString(raw.description)
    const descField = description ? { description } : {}

    if (rawState === 'PENDING' || rawState === 'EXPECTED') {
      return { name, status: 'PENDING', conclusion: null, detailsUrl, ...descField }
    }
    if (rawState === 'SUCCESS') {
      return { name, status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl, ...descField }
    }
    if (rawState === 'FAILURE' || rawState === 'ERROR') {
      return { name, status: 'COMPLETED', conclusion: rawState, detailsUrl, ...descField }
    }
    return { name, status: rawState || 'UNKNOWN', conclusion: null, detailsUrl, ...descField }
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

export function findLatestChangesRequestedReview(reviews: PrReview[]): PrReview | null {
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

export function computeUnaddressedComments(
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

export interface ParsedGitHubRepoRef {
  host: string
  owner: string
  repo: string
  fullRepo: string
}

export function parseGitHubRepoFromUrl(url: string): ParsedGitHubRepoRef | null {
  if (!url) return null
  const match = url
    .trim()
    .match(
      /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/(?:pull|issues|actions|runs|commit|commits)\b|$|[/?#])/i,
    )
  if (!match) return null
  const host = match[1].toLowerCase()
  const owner = match[2]
  const repo = match[3]
  if (!host || !owner || !repo) return null
  return { host, owner, repo, fullRepo: `${host}/${owner}/${repo}` }
}

export interface FetchCiFailureContextOptions {
  ghBin?: string
  execFn?: ExecFileFn
  ciLogCommand?: string | null
  worktreePath?: string | null
  maxTotalBytes?: number
  commandTimeoutMs?: number
}

const DEFAULT_CI_CONTEXT_MAX_BYTES = 8 * 1024
const CI_COMMAND_TIMEOUT_MS = 30_000
const CI_BOT_AUTHOR_RE =
  /(?:bot|\[bot\]|ci|tekton|sps|actions|jenkins|sonar|codecov|travis|circle|buildkite|netlify|vercel)/i

function tailChars(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `…${trimmed.slice(trimmed.length - (maxChars - 1))}`
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '\n… [CI context truncated]'
  const target = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let out = text
  while (out.length > 0 && Buffer.byteLength(out, 'utf8') > target) {
    out = out.slice(0, Math.floor(out.length * 0.9))
  }
  return `${out.trimEnd()}${suffix}`
}

export async function fetchCiFailureContext(
  repoPath: string,
  snapshot: PrStatusSnapshot,
  opts: FetchCiFailureContextOptions = {},
): Promise<string> {
  const ghBin = opts.ghBin ?? 'gh'
  const execFn = opts.execFn ?? defaultExecFn
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_CI_CONTEXT_MAX_BYTES
  const commandTimeoutMs = opts.commandTimeoutMs ?? CI_COMMAND_TIMEOUT_MS
  const failedChecks = snapshot.failedChecks ?? []
  const sections: string[] = []
  let gotDetailedLogs = false

  // Always start with failing checks list (including StatusContext descriptions & links)
  if (failedChecks.length > 0) {
    const checkLines = failedChecks.map((c) => {
      const desc = c.description ? ` — ${c.description}` : ''
      const link = c.detailsUrl ? ` (${c.detailsUrl})` : ''
      return `- **${c.name}**${desc}${link}`
    })
    sections.push(`### Failing checks\n${checkLines.join('\n')}`)
  }

  const repoRef = parseGitHubRepoFromUrl(snapshot.url)

  // Tier 1: GitHub Actions failed logs
  const seenRunIds = new Set<string>()
  for (const check of failedChecks) {
    if (seenRunIds.size >= 3) break
    const url = check.detailsUrl ?? ''
    const runMatch = url.match(/\/actions\/runs\/(\d+)/i)
    if (!runMatch) continue
    const runId = runMatch[1]
    if (seenRunIds.has(runId)) continue
    seenRunIds.add(runId)

    const runRepoRef = parseGitHubRepoFromUrl(url) ?? repoRef
    const repoArg = runRepoRef
      ? runRepoRef.host === 'github.com'
        ? `${runRepoRef.owner}/${runRepoRef.repo}`
        : runRepoRef.fullRepo
      : null
    const args = ['run', 'view', runId, ...(repoArg ? ['--repo', repoArg] : []), '--log-failed']
    try {
      const { stdout } = await execFn(ghBin, args, { cwd: repoPath, timeout: DEFAULT_TIMEOUT_MS })
      const logText = (stdout ?? '').trim()
      if (logText) {
        gotDetailedLogs = true
        sections.push(
          `### GitHub Actions log (run ${runId})\n\`\`\`text\n${tailChars(logText, 2800)}\n\`\`\``,
        )
      }
    } catch {
      // Gracefully ignore missing permissions / SSO / non-Actions logs.
    }
  }

  // Tier 2: GitHub CheckRuns output (any provider: Tekton / SPS / Sonar / CodeQL)
  if (snapshot.headRefOid && repoRef) {
    try {
      const endpoint = `repos/${repoRef.owner}/${repoRef.repo}/commits/${encodeURIComponent(snapshot.headRefOid)}/check-runs`
      const { stdout } = await execFn(
        ghBin,
        ['api', '--hostname', repoRef.host, endpoint],
        { cwd: repoPath, timeout: DEFAULT_TIMEOUT_MS },
      )
      const parsed: unknown = stdout.trim() ? JSON.parse(stdout) : {}
      const rawRuns =
        parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).check_runs)
          ? ((parsed as Record<string, unknown>).check_runs as unknown[])
          : []
      const failingNames = new Set(failedChecks.map((c) => c.name.trim().toLowerCase()))
      const checkRunBlocks: string[] = []
      for (const item of rawRuns) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const name = typeof rec.name === 'string' ? rec.name.trim() : ''
        const conclusion = typeof rec.conclusion === 'string' ? rec.conclusion.trim().toUpperCase() : ''
        if (!failingNames.has(name.toLowerCase()) && !FAILED_CONCLUSIONS.has(conclusion)) continue
        const output =
          rec.output && typeof rec.output === 'object'
            ? (rec.output as Record<string, unknown>)
            : null
        if (!output) continue
        const title = normalizeNullableString(output.title)
        const summary = normalizeNullableString(output.summary)
        const text = normalizeNullableString(output.text)
        const parts = [title && `**${title}**`, summary, text && tailChars(text, 1200)].filter(Boolean)
        if (parts.length > 0) {
          checkRunBlocks.push(`#### ${name || 'Check run'}\n${parts.join('\n\n')}`)
        }
      }
      if (checkRunBlocks.length > 0) {
        gotDetailedLogs = true
        sections.push(`### Check run details\n${checkRunBlocks.slice(0, 4).join('\n\n')}`)
      }
    } catch {
      // Gracefully fall back if CheckRuns API is unavailable or restricted.
    }
  }

  // Tier 3: StatusContext descriptions (if any)
  const descLines = failedChecks
    .filter((c) => Boolean(c.description && c.description.trim()))
    .map((c) => `- **${c.name}**: ${c.description!.trim()}`)
  if (descLines.length > 0) {
    sections.push(`### Status check descriptions\n${descLines.join('\n')}`)
  }

  // Tier 4: Optional project.ci_log_command hook
  const ciLogCommand = opts.ciLogCommand?.trim() || ''
  if (ciLogCommand) {
    const primaryCheck = failedChecks[0] ?? null
    const cwd =
      opts.worktreePath && fs.existsSync(opts.worktreePath) ? opts.worktreePath : repoPath
    try {
      const hookResult = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
        execFile(
          '/bin/sh',
          ['-lc', ciLogCommand],
          {
            cwd,
            timeout: commandTimeoutMs,
            maxBuffer: 1024 * 1024,
            encoding: 'utf8',
            env: {
              ...process.env,
              OWLERY_CI_CHECK_NAME: primaryCheck?.name ?? '',
              OWLERY_CI_DETAILS_URL: primaryCheck?.detailsUrl ?? '',
              OWLERY_PR_NUMBER: snapshot.number > 0 ? String(snapshot.number) : '',
              OWLERY_PR_URL: snapshot.url ?? '',
              OWLERY_HEAD_SHA: snapshot.headRefOid ?? '',
            },
          },
          (_err, stdout, stderr) => {
            resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
          },
        )
      })
      const combined = `${hookResult.stdout}\n${hookResult.stderr}`.trim()
      if (combined) {
        gotDetailedLogs = true
        sections.push(
          `### Custom CI log hook output\n\`\`\`text\n${tailChars(combined, 2800)}\n\`\`\``,
        )
      }
    } catch {
      // Never break CI notification flow if custom hook fails.
    }
  }

  // Tier 5: Relevant recent CI / bot comments
  const failingLower = failedChecks.map((c) => c.name.trim().toLowerCase()).filter(Boolean)
  const relevantComments = (snapshot.comments ?? [])
    .filter((c) => {
      if (!c.body || !c.body.trim()) return false
      if (CI_BOT_AUTHOR_RE.test(c.author ?? '')) return true
      const lowerBody = c.body.toLowerCase()
      return failingLower.some((name) => name.length >= 3 && lowerBody.includes(name))
    })
    .slice(0, 3)
  if (relevantComments.length > 0) {
    const commentLines = relevantComments.map((c) => {
      const who = c.author ? `@${c.author}` : 'CI bot'
      return `- **${who}**: ${truncateText(c.body.replace(/\s+/g, ' '), 500)}`
    })
    sections.push(`### Related CI comments\n${commentLines.join('\n')}`)
  }

  // Fallback notice when external logs could not be fetched (e.g., behind SSO)
  if (!gotDetailedLogs) {
    sections.push(
      'External CI logs could not be retrieved automatically (they may be behind SSO or require additional permissions). Check the failing check links above and reproduce locally with the project test/build commands before pushing a fix.',
    )
  }

  return truncateUtf8Bytes(sections.join('\n\n'), maxTotalBytes)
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
