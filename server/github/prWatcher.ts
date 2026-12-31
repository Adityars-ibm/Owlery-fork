import { selectPrimaryTaskAgent } from '../../shared/routing.ts'
import type { CreateNotificationInput, OwleryDb, Project } from '../db.ts'
import type { SseEvent } from '../events.ts'
import type { PrCiAutoFixState, PrStatusSnapshot } from '../../shared/types/github.ts'
import {
  computeUnaddressedComments,
  extractPrNumberFromUrl,
  fetchCiFailureContext,
  fetchPrStatus,
  findLatestChangesRequestedReview,
  formatError,
  resolveCurrentGitHubUser,
  truncateText,
} from './client.ts'

export interface CiAutoFixDispatchInput {
  projectId: string
  taskId: string
  agentName: string
  body: string
  prompt: string
}

export interface PrWatcherOptions {
  db: OwleryDb
  emit: (event: SseEvent) => void
  pollIntervalMs?: number
  ghBin?: string
  fetchPrStatusFn?: typeof fetchPrStatus
  fetchCiFailureContextFn?: typeof fetchCiFailureContext
  getCurrentUserFn?: () => Promise<string | null>
  isTaskWorkerActiveFn?: (taskId: string) => boolean
  dispatchCiAutoFixFn?: (input: CiAutoFixDispatchInput) => void | Promise<void>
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

const DEFAULT_POLL_INTERVAL_MS = 60_000
const EXTERNAL_PR_SCOPE_RE = /Review Mode:\s*External PR review/i
const ACTIVE_WORKFLOW_STATUSES = new Set(['idle', 'running', 'paused', 'waiting_approval'])

interface PrFingerprint {
  key: string
  state: string
  failedKey: string
  reviewDecision: string | null
  latestChangesRequestedReviewId: string | null
  unaddressedKey: string
  reviewRequestedFromMe: boolean
  ciAutoFixAttempts: number
  ciAutoFixLastHeadSha: string | null
  ciAutoFixLastKey: string | null
  ciLastEscalatedKey: string | null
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
    const ciAutoFixAttempts =
      typeof rec.ciAutoFixAttempts === 'number' &&
      Number.isInteger(rec.ciAutoFixAttempts) &&
      rec.ciAutoFixAttempts >= 0
        ? rec.ciAutoFixAttempts
        : 0
    const ciAutoFixLastHeadSha =
      typeof rec.ciAutoFixLastHeadSha === 'string' && rec.ciAutoFixLastHeadSha.trim()
        ? rec.ciAutoFixLastHeadSha.trim()
        : null
    const ciAutoFixLastKey =
      typeof rec.ciAutoFixLastKey === 'string' && rec.ciAutoFixLastKey.trim()
        ? rec.ciAutoFixLastKey.trim()
        : null
    const ciLastEscalatedKey =
      typeof rec.ciLastEscalatedKey === 'string' && rec.ciLastEscalatedKey.trim()
        ? rec.ciLastEscalatedKey.trim()
        : null
    const base: Omit<PrFingerprint, 'key'> = {
      state,
      failedKey,
      reviewDecision,
      latestChangesRequestedReviewId,
      unaddressedKey,
      reviewRequestedFromMe: reviewRequestedFromMe === true,
      ciAutoFixAttempts,
      ciAutoFixLastHeadSha,
      ciAutoFixLastKey,
      ciLastEscalatedKey,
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
    ciAutoFixAttempts: fp.ciAutoFixAttempts,
    ciAutoFixLastHeadSha: fp.ciAutoFixLastHeadSha,
    ciAutoFixLastKey: fp.ciAutoFixLastKey,
    ciLastEscalatedKey: fp.ciLastEscalatedKey,
  })
}

function buildFingerprint(
  snapshot: PrStatusSnapshot,
  prev?: PrFingerprint,
): PrFingerprint {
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
    ciAutoFixAttempts: prev?.ciAutoFixAttempts ?? 0,
    ciAutoFixLastHeadSha: prev?.ciAutoFixLastHeadSha ?? null,
    ciAutoFixLastKey: prev?.ciAutoFixLastKey ?? null,
    ciLastEscalatedKey: prev?.ciLastEscalatedKey ?? null,
  }
  return {
    ...base,
    key: buildFingerprintKey(base),
  }
}

function buildCiAutoFixState(
  project: Project | null | undefined,
  fp: PrFingerprint | undefined,
): PrCiAutoFixState {
  const enabled = Boolean(project?.ci_auto_fix_enabled)
  const maxAttempts = project?.ci_auto_fix_max_attempts ?? 2
  const attempts = fp?.ciAutoFixAttempts ?? 0
  const lastHeadSha = fp?.ciAutoFixLastHeadSha ?? null
  return {
    enabled,
    attempts,
    maxAttempts,
    lastHeadSha,
    exhausted: enabled && attempts >= maxAttempts,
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

export function createPrWatcher(options: PrWatcherOptions): PrWatcher {
  const { db, emit } = options
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const ghBin = options.ghBin ?? 'gh'
  const fetchFn = options.fetchPrStatusFn ?? fetchPrStatus
  const fetchCiContextFn = options.fetchCiFailureContextFn ?? fetchCiFailureContext
  const getCurrentUserFn =
    options.getCurrentUserFn ?? (() => resolveCurrentGitHubUser({ ghBin }))

  function resolvePrimaryAgent(projectId: string) {
    try {
      const agents = db.listAgents?.(projectId) ?? []
      return selectPrimaryTaskAgent(agents)
    } catch {
      return null
    }
  }

  function resolvePrimaryAgentName(projectId: string): string {
    return resolvePrimaryAgent(projectId)?.name ?? 'engineer'
  }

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

  async function handleTransitions(
    project: Project,
    taskId: string,
    snapshot: PrStatusSnapshot,
    persistedStateJson?: string | null,
  ): Promise<PrCiAutoFixState> {
    const projectId = project.id
    const prev =
      fingerprints.get(taskId) ?? parsePersistedFingerprint(persistedStateJson) ?? undefined
    const next = buildFingerprint(snapshot, prev)

    const shouldResetAttempts =
      snapshot.ciSummary === 'passing' && (prev?.ciAutoFixAttempts ?? 0) > 0
    if (shouldResetAttempts) {
      next.ciAutoFixAttempts = 0
      next.ciAutoFixLastHeadSha = null
      next.ciAutoFixLastKey = null
      next.ciLastEscalatedKey = null
    }

    const isOpenPr = next.state !== 'MERGED' && next.state !== 'CLOSED'
    const isExternalPr = isExternalPrTask(taskId, snapshot)
    const prLabel = snapshot.number > 0 ? `PR #${snapshot.number}` : 'PR'
    let task = null
    try {
      task = db.getTask?.(taskId) ?? null
    } catch {
      task = null
    }
    const taskTitle: string | null = task?.title ?? null

    const headSha = snapshot.headRefOid ?? null
    const ciAttemptKey = headSha ? `${headSha}:${next.failedKey}` : null
    const isNewHeadFailure =
      isOpenPr &&
      Boolean(project.ci_auto_fix_enabled) &&
      next.failedKey !== '' &&
      Boolean(headSha) &&
      headSha !== (prev?.ciAutoFixLastHeadSha ?? null) &&
      ciAttemptKey !== (prev?.ciAutoFixLastKey ?? null) &&
      ciAttemptKey !== (prev?.ciLastEscalatedKey ?? null)

    if (prev && prev.key === next.key && !shouldResetAttempts && !isNewHeadFailure) {
      fingerprints.set(taskId, prev)
      return buildCiAutoFixState(project, prev)
    }

    const hasNewCiFailure =
      isOpenPr &&
      next.failedKey !== '' &&
      (next.failedKey !== (prev?.failedKey ?? '') || isNewHeadFailure)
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
      const checkNames = snapshot.failedChecks.map((c) => c.name)
      const checkDetails = snapshot.failedChecks
        .map((c) => {
          const desc = c.description ? ` — ${c.description}` : ''
          return c.detailsUrl ? `- ${c.name}${desc}: ${c.detailsUrl}` : `- ${c.name}${desc}`
        })
        .join('\n')

      const primaryAgent = resolvePrimaryAgent(projectId)
      const targetAgentName = primaryAgent?.name ?? 'engineer'

      const isDuplicateAttempt = Boolean(ciAttemptKey && prev?.ciAutoFixLastKey === ciAttemptKey)
      const maxAttempts = project.ci_auto_fix_max_attempts ?? 2
      const currentAttempts = nextToStore.ciAutoFixAttempts
      let hasActiveWorkflow = false
      try {
        const wf = db.getTaskWorkflow?.(taskId)
        hasActiveWorkflow = Boolean(wf && ACTIVE_WORKFLOW_STATUSES.has(wf.status))
      } catch {
        hasActiveWorkflow = false
      }
      let withinBudget = true
      if (task && task.max_cost_usd !== null && task.max_cost_usd !== undefined) {
        try {
          withinBudget = (db.getTaskTotalCostUsd?.(taskId) ?? 0) < task.max_cost_usd
        } catch {
          withinBudget = true
        }
      }

      const canAutoFix =
        Boolean(project.ci_auto_fix_enabled) &&
        Boolean(options.dispatchCiAutoFixFn) &&
        (!task || task.status === 'open') &&
        !hasActiveWorkflow &&
        Boolean(primaryAgent) &&
        withinBudget &&
        !isDuplicateAttempt &&
        currentAttempts < maxAttempts

      if (canAutoFix && primaryAgent && options.dispatchCiAutoFixFn) {
        let ciContext = ''
        try {
          ciContext = await fetchCiContextFn(project.path, snapshot, {
            ghBin,
            ciLogCommand: project.ci_log_command,
            worktreePath: task?.worktree_path ?? null,
          })
        } catch {
          ciContext = ''
        }

        const nextAttempts = currentAttempts + 1
        nextToStore = {
          ...nextToStore,
          ciAutoFixAttempts: nextAttempts,
          ciAutoFixLastHeadSha: headSha,
          ciAutoFixLastKey: ciAttemptKey ?? `${headSha ?? 'no-sha'}:${next.failedKey}`,
        }
        fingerprints.set(taskId, nextToStore)
        persistFingerprint(taskId, nextToStore)

        postTaskSystemMessage(
          projectId,
          taskId,
          `Auto-fixing CI failure on ${prLabel} (attempt ${nextAttempts}/${maxAttempts}): ${checkNames.join(', ')}.`,
        )

        emitNotification({
          project_id: projectId,
          task_id: taskId,
          kind: 'pr_ci_failed',
          title,
          body: `Auto-fixing (${nextAttempts}/${maxAttempts}): ${checkNames.join(', ')}`,
          dedupe_key: `pr_ci_failed:${taskId}:${headSha ?? 'no-sha'}:${next.failedKey}`,
          metadata_json: JSON.stringify({
            pr_number: snapshot.number,
            pr_url: snapshot.url,
            task_title: taskTitle,
            auto_fix_attempt: nextAttempts,
            auto_fix_max_attempts: maxAttempts,
          }),
        })

        const prompt = [
          `CI failed on ${prLabel} (${snapshot.url}) — auto-remediation attempt ${nextAttempts}/${maxAttempts}.`,
          ciContext || `Failing checks:\n${checkDetails}`,
          'Investigate the failures, fix the root cause, verify tests/build locally, and push updates to the branch.',
        ].join('\n\n')

        await options.dispatchCiAutoFixFn({
          projectId,
          taskId,
          agentName: targetAgentName,
          body: prompt,
          prompt,
        })
      } else if (
        !isDuplicateAttempt &&
        !(ciAttemptKey && prev?.ciLastEscalatedKey === ciAttemptKey) &&
        !hasPendingApproval(projectId, taskId, title)
      ) {
        let ciContext = ''
        if (project.ci_auto_fix_enabled || project.ci_log_command || snapshot.headRefOid) {
          try {
            ciContext = await fetchCiContextFn(project.path, snapshot, {
              ghBin,
              ciLogCommand: project.ci_log_command,
              worktreePath: task?.worktree_path ?? null,
            })
          } catch {
            ciContext = ''
          }
        }

        const escalatedKey = ciAttemptKey ?? `${headSha ?? 'no-sha'}:${next.failedKey}`
        nextToStore = {
          ...nextToStore,
          ciLastEscalatedKey: escalatedKey,
        }
        fingerprints.set(taskId, nextToStore)
        persistFingerprint(taskId, nextToStore)

        const isExhausted = Boolean(project.ci_auto_fix_enabled && currentAttempts >= maxAttempts)
        const exhaustedNotice = isExhausted
          ? `Auto-fix attempts exhausted (${currentAttempts}/${maxAttempts}).`
          : !withinBudget && project.ci_auto_fix_enabled
            ? 'Auto-fix skipped: task budget ceiling reached.'
            : ''

        postTaskSystemMessage(
          projectId,
          taskId,
          exhaustedNotice
            ? `CI failed on ${prLabel}: ${checkNames.join(', ')}. ${exhaustedNotice}`
            : `CI failed on ${prLabel}: ${checkNames.join(', ')}.`,
        )

        emitNotification({
          project_id: projectId,
          task_id: taskId,
          kind: 'pr_ci_failed',
          title,
          body: exhaustedNotice
            ? `${checkNames.join(', ')} (${exhaustedNotice})`
            : checkNames.join(', '),
          dedupe_key: `pr_ci_failed:${taskId}:${next.failedKey}`,
          metadata_json: JSON.stringify({
            pr_number: snapshot.number,
            pr_url: snapshot.url,
            task_title: taskTitle,
          }),
        })

        const brief = [
          exhaustedNotice,
          `Failing checks on ${prLabel} (${snapshot.url}):\n${checkDetails}`,
          ciContext,
        ]
          .filter(Boolean)
          .join('\n\n')
        const nextPrompt = [
          `Fix the failing CI checks on ${prLabel} (${snapshot.url}).`,
          ciContext || `Failing checks:\n${checkDetails}`,
          'Investigate the failures, push fixes to the branch, and verify tests pass.',
        ].join('\n\n')

        createApprovalIfMissing({
          projectId,
          taskId,
          title,
          brief,
          nextAgent: targetAgentName,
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
          nextAgent: resolvePrimaryAgentName(projectId),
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

    return buildCiAutoFixState(project, nextToStore)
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
      const currentFp =
        fingerprints.get(task.id) ??
        parsePersistedFingerprint(currentTask.pr_watcher_state_json) ??
        undefined
      const snapshot: PrStatusSnapshot = {
        ...applyUnaddressedToSnapshot(rawSnapshot, seenCutoff, currentUser),
        isOwnPr,
        reviewRequestedFromMe,
        reReviewRequested,
        ciAutoFix: buildCiAutoFixState(project, currentFp),
      }
      cache.set(task.id, snapshot)
      const updatedCiAutoFix = await handleTransitions(
        project,
        task.id,
        snapshot,
        currentTask.pr_watcher_state_json,
      )
      const finalSnapshot: PrStatusSnapshot = {
        ...snapshot,
        ciAutoFix: updatedCiAutoFix,
      }
      cache.set(task.id, finalSnapshot)
      emit({
        type: 'task.pr_status',
        projectId: task.project_id,
        payload: { task_id: task.id, status: finalSnapshot },
      })
      return finalSnapshot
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
    const next = buildFingerprint(updated, prev)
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
