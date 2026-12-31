import type { OwleryDb } from '../db.ts'
import type { SseEvent } from '../events.ts'
import type {
  GitHubIssue,
  GitHubPullRequest,
  GitHubQueueSnapshot,
} from '../../shared/types/github.ts'
import {
  DEFAULT_GITHUB_QUEUE_LIMIT,
  checkGhAvailableAsync,
  formatError,
  listGitHubIssues,
  listGitHubPrs,
  type ExecFileFn,
} from './client.ts'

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

const DEFAULT_QUEUE_POLL_INTERVAL_MS = 120_000
const DEFAULT_QUEUE_CACHE_TTL_MS = 60_000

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
