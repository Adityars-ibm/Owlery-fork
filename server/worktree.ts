import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const GIT_EXEC_OPTIONS = {
  timeout: 30_000,
  maxBuffer: 10 * 1024 * 1024,
} as const

const GIT_FETCH_OPTIONS = {
  timeout: 15_000,
  maxBuffer: 10 * 1024 * 1024,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
} as const

export interface CreateWorktreeOptions {
  prUrl?: string | null
  readOnlyPr?: boolean
  fetchRemote?: boolean
  setupCommand?: string | null
}

export interface CreateWorktreeResult {
  worktreePath: string | null
  branchName: string | null
  targetBranch?: string | null
  setupError?: string | null
}

export interface SyncPrWorktreeOptions {
  prUrl?: string | null
  readOnlyPr?: boolean
  targetHeadSha?: string | null
  fetchRemote?: boolean
}

export interface SyncPrWorktreeResult {
  synced: boolean
  localHeadSha: string | null
  dirty: boolean
  error?: string
}

export function isGitRepo(repoPath: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'rev-parse', '--is-inside-work-tree'], {
      stdio: 'ignore',
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

async function isGitRepoAsync(repoPath: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'rev-parse', '--is-inside-work-tree'], {
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

function hasHeadCommit(repoPath: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'rev-parse', '--verify', 'HEAD'], {
      stdio: 'ignore',
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

async function hasHeadCommitAsync(repoPath: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'rev-parse', '--verify', 'HEAD'], {
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

function refExists(repoPath: string, ref: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'show-ref', '--verify', '--quiet', ref], {
      stdio: 'ignore',
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

async function refExistsAsync(repoPath: string, ref: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'show-ref', '--verify', '--quiet', ref], {
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

function revExists(repoPath: string, rev: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'rev-parse', '--verify', '--quiet', rev], {
      stdio: 'ignore',
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

async function revExistsAsync(repoPath: string, rev: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'rev-parse', '--verify', '--quiet', rev], {
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

function hasOriginRemote(repoPath: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'remote', 'get-url', 'origin'], {
      stdio: 'ignore',
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

async function hasOriginRemoteAsync(repoPath: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'remote', 'get-url', 'origin'], {
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

function getOriginDefaultBranchRef(repoPath: string): string | null {
  try {
    const raw = execFileSync(
      'git',
      ['-C', repoPath, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        ...GIT_EXEC_OPTIONS,
      },
    ).trim()
    if (raw && refExists(repoPath, raw)) return raw
    return null
  } catch {
    return null
  }
}

async function getOriginDefaultBranchRefAsync(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', repoPath, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
      {
        encoding: 'utf8',
        ...GIT_EXEC_OPTIONS,
      },
    )
    const raw = String(stdout ?? '').trim()
    if (raw && (await refExistsAsync(repoPath, raw))) return raw
    return null
  } catch {
    return null
  }
}

function pruneWorktrees(repoPath: string): void {
  try {
    execFileSync('git', ['-C', repoPath, 'worktree', 'prune'], {
      stdio: 'ignore',
      ...GIT_EXEC_OPTIONS,
    })
  } catch {
    // Best-effort prune before inspecting/adding worktrees.
  }
}

async function pruneWorktreesAsync(repoPath: string): Promise<void> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'worktree', 'prune'], {
      ...GIT_EXEC_OPTIONS,
    })
  } catch {
    // Best-effort prune before inspecting/adding worktrees.
  }
}

function parsePorcelainWorktrees(raw: string): Set<string> {
  const checkedOut = new Set<string>()
  const prefix = 'branch refs/heads/'
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith(prefix)) {
      const name = line.slice(prefix.length).trim()
      if (name) checkedOut.add(name)
    }
  }
  return checkedOut
}

function getCheckedOutBranches(repoPath: string): Set<string> {
  try {
    const raw = execFileSync('git', ['-C', repoPath, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      ...GIT_EXEC_OPTIONS,
    })
    return parsePorcelainWorktrees(raw)
  } catch {
    return new Set()
  }
}

async function getCheckedOutBranchesAsync(repoPath: string): Promise<Set<string>> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', repoPath, 'worktree', 'list', '--porcelain'],
      {
        encoding: 'utf8',
        ...GIT_EXEC_OPTIONS,
      },
    )
    return parsePorcelainWorktrees(String(stdout ?? ''))
  } catch {
    return new Set()
  }
}

const PR_URL_PATTERN = /\/pull\/(\d+)(?:[/?#]|$)/

function parsePrNumber(prUrl?: string | null): string | null {
  if (!prUrl) return null
  const match = PR_URL_PATTERN.exec(prUrl.trim())
  return match ? match[1] : null
}

function fetchOriginRef(repoPath: string, refspec: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'fetch', '--quiet', 'origin', refspec], {
      stdio: 'ignore',
      ...GIT_FETCH_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

async function fetchOriginRefAsync(repoPath: string, refspec: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'fetch', '--quiet', 'origin', refspec], {
      ...GIT_FETCH_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

const ORIGIN_REMOTE_PREFIX = 'refs/remotes/origin/'

function fetchOriginDefaultBranch(repoPath: string): void {
  const defaultRef = getOriginDefaultBranchRef(repoPath)
  try {
    if (defaultRef && defaultRef.startsWith(ORIGIN_REMOTE_PREFIX)) {
      const branchName = defaultRef.slice(ORIGIN_REMOTE_PREFIX.length)
      if (branchName) {
        execFileSync('git', ['-C', repoPath, 'fetch', '--quiet', 'origin', branchName], {
          stdio: 'ignore',
          ...GIT_FETCH_OPTIONS,
        })
        return
      }
    }
    execFileSync('git', ['-C', repoPath, 'fetch', '--quiet', 'origin'], {
      stdio: 'ignore',
      ...GIT_FETCH_OPTIONS,
    })
  } catch {
    // Best-effort fetch; fall back to local origin/HEAD or HEAD when offline or remote is broken.
  }
}

async function fetchOriginDefaultBranchAsync(repoPath: string): Promise<void> {
  const defaultRef = await getOriginDefaultBranchRefAsync(repoPath)
  try {
    if (defaultRef && defaultRef.startsWith(ORIGIN_REMOTE_PREFIX)) {
      const branchName = defaultRef.slice(ORIGIN_REMOTE_PREFIX.length)
      if (branchName) {
        await execFileAsync('git', ['-C', repoPath, 'fetch', '--quiet', 'origin', branchName], {
          ...GIT_FETCH_OPTIONS,
        })
        return
      }
    }
    await execFileAsync('git', ['-C', repoPath, 'fetch', '--quiet', 'origin'], {
      ...GIT_FETCH_OPTIONS,
    })
  } catch {
    // Best-effort fetch; fall back to local origin/HEAD or HEAD when offline or remote is broken.
  }
}

const SETUP_COMMAND_TIMEOUT_MS = 120_000
const SETUP_ERROR_MAX_CHARS = 1000

function formatSetupCommandError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as {
      stderr?: unknown
      stdout?: unknown
      message?: unknown
      killed?: boolean
      signal?: string
    }
    const readOutput = (val: unknown): string => {
      if (typeof val === 'string') return val.trim()
      if (Buffer.isBuffer(val)) return val.toString('utf8').trim()
      return ''
    }
    const raw = readOutput(e.stderr) || readOutput(e.stdout) || readOutput(e.message)
    const fallback = e.killed
      ? `Setup command timed out${e.signal ? ` (${e.signal})` : ''}`
      : 'Setup command failed'
    const text = raw || fallback
    return text.length > SETUP_ERROR_MAX_CHARS
      ? `${text.slice(0, SETUP_ERROR_MAX_CHARS - 3)}...`
      : text
  }
  const text = String(err ?? '').trim() || 'Setup command failed'
  return text.length > SETUP_ERROR_MAX_CHARS
    ? `${text.slice(0, SETUP_ERROR_MAX_CHARS - 3)}...`
    : text
}

export async function runWorktreeSetupCommandAsync(
  repoPath: string,
  worktreePath: string,
  setupCommand: string,
): Promise<{ ok: boolean; error: string | null }> {
  const trimmed = setupCommand.trim()
  if (!trimmed) {
    return { ok: true, error: null }
  }
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', trimmed] : ['-c', trimmed]
  try {
    await execFileAsync(shell, args, {
      cwd: worktreePath,
      timeout: SETUP_COMMAND_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        OWLERY_PROJECT_PATH: repoPath,
        OWLERY_WORKTREE_PATH: worktreePath,
      },
    })
    return { ok: true, error: null }
  } catch (err) {
    return { ok: false, error: formatSetupCommandError(err) }
  }
}

function parseCommitCount(raw: string): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return 0
  const count = Number.parseInt(trimmed, 10)
  return Number.isFinite(count) && count >= 0 ? count : 0
}

function getUnpushedCommits(worktreePath: string): number {
  if (revExists(worktreePath, '@{upstream}')) {
    try {
      const raw = execFileSync(
        'git',
        ['-C', worktreePath, 'rev-list', '--count', '@{upstream}..HEAD'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          ...GIT_EXEC_OPTIONS,
        },
      )
      return parseCommitCount(raw)
    } catch {
      return 0
    }
  }
  if (hasOriginRemote(worktreePath)) {
    try {
      const raw = execFileSync(
        'git',
        ['-C', worktreePath, 'rev-list', '--count', 'HEAD', '--not', '--remotes=origin'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          ...GIT_EXEC_OPTIONS,
        },
      )
      return parseCommitCount(raw)
    } catch {
      return 0
    }
  }
  return 0
}

async function getUnpushedCommitsAsync(worktreePath: string): Promise<number> {
  if (await revExistsAsync(worktreePath, '@{upstream}')) {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', worktreePath, 'rev-list', '--count', '@{upstream}..HEAD'],
        {
          encoding: 'utf8',
          ...GIT_EXEC_OPTIONS,
        },
      )
      return parseCommitCount(String(stdout ?? ''))
    } catch {
      return 0
    }
  }
  if (await hasOriginRemoteAsync(worktreePath)) {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', worktreePath, 'rev-list', '--count', 'HEAD', '--not', '--remotes=origin'],
        {
          encoding: 'utf8',
          ...GIT_EXEC_OPTIONS,
        },
      )
      return parseCommitCount(String(stdout ?? ''))
    } catch {
      return 0
    }
  }
  return 0
}

export function slugifyTaskTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/g, '')
  return slug || 'task'
}

function resolveWorktreeTarget(
  repoPath: string,
  taskId: string,
  title: string,
  worktreeRoot?: string,
  existingBranchName?: string | null,
): { worktreePath: string; fallbackBranch: string; trimmedExisting: string | null } {
  const slug = slugifyTaskTitle(title)
  const fallbackBranch = `owlery/${slug}-${taskId.slice(0, 6)}`
  const trimmedExisting = existingBranchName?.trim() || null
  const root =
    worktreeRoot ||
    process.env.OWLERY_WORKTREE_ROOT ||
    path.join(os.homedir(), '.owlery', 'worktrees')
  const worktreePath = path.join(root, path.basename(repoPath), `${slug}-${taskId.slice(0, 8)}`)
  return { worktreePath, fallbackBranch, trimmedExisting }
}

async function readHeadShaAsync(worktreePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      ...GIT_EXEC_OPTIONS,
    })
    return String(stdout ?? '').trim() || null
  } catch {
    return null
  }
}

async function isWorktreeDirtyAsync(worktreePath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', worktreePath, 'status', '--porcelain'], {
      encoding: 'utf8',
      ...GIT_EXEC_OPTIONS,
    })
    return String(stdout ?? '').trim().length > 0
  } catch {
    return false
  }
}

function formatGitError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { stderr?: unknown; message?: unknown }
    const readText = (val: unknown): string => {
      if (typeof val === 'string') return val.trim()
      if (Buffer.isBuffer(val)) return val.toString('utf8').trim()
      return ''
    }
    return readText(e.stderr) || readText(e.message) || 'Git command failed'
  }
  return String(err ?? '').trim() || 'Git command failed'
}

export async function syncTaskWorktreeForPrAsync(
  worktreePath: string,
  opts: SyncPrWorktreeOptions,
): Promise<SyncPrWorktreeResult> {
  try {
    if (!worktreePath || !fs.existsSync(worktreePath) || !(await isGitRepoAsync(worktreePath))) {
      return { synced: false, localHeadSha: null, dirty: false }
    }

    const [localHeadSha, dirty] = await Promise.all([
      readHeadShaAsync(worktreePath),
      isWorktreeDirtyAsync(worktreePath),
    ])

    const targetHeadSha = opts.targetHeadSha?.trim() || null

    if (opts.readOnlyPr) {
      if (targetHeadSha && localHeadSha && localHeadSha === targetHeadSha) {
        return { synced: false, localHeadSha, dirty }
      }
      if (dirty) {
        return { synced: false, localHeadSha, dirty }
      }
      if (opts.fetchRemote !== false && (await hasOriginRemoteAsync(worktreePath))) {
        const prNum = parsePrNumber(opts.prUrl)
        if (prNum) {
          try {
            await execFileAsync(
              'git',
              ['-C', worktreePath, 'fetch', '--quiet', 'origin', `pull/${prNum}/head`],
              { ...GIT_FETCH_OPTIONS },
            )
            await execFileAsync(
              'git',
              ['-C', worktreePath, 'checkout', '--detach', '--quiet', 'FETCH_HEAD'],
              { ...GIT_EXEC_OPTIONS },
            )
            const newHeadSha = await readHeadShaAsync(worktreePath)
            return {
              synced: Boolean(newHeadSha && newHeadSha !== localHeadSha),
              localHeadSha: newHeadSha ?? localHeadSha,
              dirty: false,
            }
          } catch (err) {
            return {
              synced: false,
              localHeadSha,
              dirty,
              error: formatGitError(err),
            }
          }
        }
      }
      return { synced: false, localHeadSha, dirty }
    }

    if (opts.fetchRemote !== false && (await hasOriginRemoteAsync(worktreePath))) {
      try {
        await execFileAsync('git', ['-C', worktreePath, 'fetch', '--quiet', 'origin'], {
          ...GIT_FETCH_OPTIONS,
        })
      } catch (err) {
        return {
          synced: false,
          localHeadSha,
          dirty,
          error: formatGitError(err),
        }
      }
    }

    return { synced: false, localHeadSha, dirty }
  } catch (err) {
    return {
      synced: false,
      localHeadSha: null,
      dirty: false,
      error: formatGitError(err),
    }
  }
}

export function createTaskWorktree(
  repoPath: string,
  taskId: string,
  title: string,
  worktreeRoot?: string,
  existingBranchName?: string | null,
  opts?: CreateWorktreeOptions,
): CreateWorktreeResult {
  if (!isGitRepo(repoPath) || !hasHeadCommit(repoPath)) {
    return { worktreePath: null, branchName: null }
  }

  const { worktreePath, fallbackBranch, trimmedExisting } = resolveWorktreeTarget(
    repoPath,
    taskId,
    title,
    worktreeRoot,
    existingBranchName,
  )

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true })
  const prNum = parsePrNumber(opts?.prUrl)
  const shouldFetch = opts?.fetchRemote !== false
  const originExists = (trimmedExisting || shouldFetch) ? hasOriginRemote(repoPath) : false

  // No existing branch specified: optional read-only PR detach, otherwise branch off origin/HEAD or HEAD.
  if (!trimmedExisting) {
    if (opts?.readOnlyPr && prNum && shouldFetch && originExists) {
      const fetched = fetchOriginRef(repoPath, `pull/${prNum}/head`)
      if (fetched && revExists(repoPath, 'FETCH_HEAD')) {
        execFileSync('git', ['-C', repoPath, 'worktree', 'add', '--detach', worktreePath, 'FETCH_HEAD'], {
          stdio: 'pipe',
          ...GIT_EXEC_OPTIONS,
        })
        return { worktreePath, branchName: null }
      }
    }
    if (shouldFetch && originExists) {
      fetchOriginDefaultBranch(repoPath)
    }
    const baseRef = getOriginDefaultBranchRef(repoPath) ?? 'HEAD'
    execFileSync(
      'git',
      ['-C', repoPath, 'worktree', 'add', '-b', fallbackBranch, worktreePath, baseRef],
      { stdio: 'pipe', ...GIT_EXEC_OPTIONS },
    )
    return { worktreePath, branchName: fallbackBranch }
  }

  const localRef = `refs/heads/${trimmedExisting}`
  const remoteRef = `refs/remotes/origin/${trimmedExisting}`
  const localExists = refExists(repoPath, localRef)
  let fetchedPullHead = false

  if (originExists && shouldFetch) {
    if (opts?.readOnlyPr && prNum) {
      fetchedPullHead = fetchOriginRef(repoPath, `pull/${prNum}/head`)
      if (!fetchedPullHead && !localExists) {
        fetchOriginRef(repoPath, trimmedExisting)
      }
    } else if (!localExists) {
      const fetchedBranch = fetchOriginRef(repoPath, trimmedExisting)
      if (!fetchedBranch && prNum) {
        fetchedPullHead = fetchOriginRef(repoPath, `pull/${prNum}/head`)
      }
    }
  }

  const remoteExists = refExists(repoPath, remoteRef)

  if (opts?.readOnlyPr) {
    let detachRef: string | null = null
    if (fetchedPullHead && revExists(repoPath, 'FETCH_HEAD')) {
      detachRef = 'FETCH_HEAD'
    } else if (remoteExists) {
      detachRef = remoteRef
    } else if (!shouldFetch && revExists(repoPath, 'FETCH_HEAD')) {
      detachRef = 'FETCH_HEAD'
    }
    if (detachRef) {
      execFileSync('git', ['-C', repoPath, 'worktree', 'add', '--detach', worktreePath, detachRef], {
        stdio: 'pipe',
        ...GIT_EXEC_OPTIONS,
      })
      return { worktreePath, branchName: trimmedExisting }
    }
  }

  pruneWorktrees(repoPath)
  const inUse = getCheckedOutBranches(repoPath).has(trimmedExisting)

  if (inUse) {
    const startPoint = localExists
      ? localRef
      : remoteExists
        ? remoteRef
        : fetchedPullHead && revExists(repoPath, 'FETCH_HEAD')
          ? 'FETCH_HEAD'
          : getOriginDefaultBranchRef(repoPath) ?? 'HEAD'
    execFileSync(
      'git',
      ['-C', repoPath, 'worktree', 'add', '-b', fallbackBranch, worktreePath, startPoint],
      { stdio: 'pipe', ...GIT_EXEC_OPTIONS },
    )
    return { worktreePath, branchName: fallbackBranch, targetBranch: trimmedExisting }
  }

  if (localExists) {
    execFileSync('git', ['-C', repoPath, 'worktree', 'add', worktreePath, trimmedExisting], {
      stdio: 'pipe',
      ...GIT_EXEC_OPTIONS,
    })
    return { worktreePath, branchName: trimmedExisting }
  }

  if (remoteExists) {
    execFileSync(
      'git',
      ['-C', repoPath, 'worktree', 'add', '-b', trimmedExisting, '--track', worktreePath, remoteRef],
      { stdio: 'pipe', ...GIT_EXEC_OPTIONS },
    )
    return { worktreePath, branchName: trimmedExisting }
  }

  if (fetchedPullHead && revExists(repoPath, 'FETCH_HEAD')) {
    execFileSync(
      'git',
      ['-C', repoPath, 'worktree', 'add', '-b', trimmedExisting, worktreePath, 'FETCH_HEAD'],
      { stdio: 'pipe', ...GIT_EXEC_OPTIONS },
    )
    return { worktreePath, branchName: trimmedExisting }
  }

  if (shouldFetch && originExists) {
    fetchOriginDefaultBranch(repoPath)
  }
  const baseRef = getOriginDefaultBranchRef(repoPath) ?? 'HEAD'
  execFileSync(
    'git',
    ['-C', repoPath, 'worktree', 'add', '-b', trimmedExisting, worktreePath, baseRef],
    { stdio: 'pipe', ...GIT_EXEC_OPTIONS },
  )
  return { worktreePath, branchName: trimmedExisting }
}

export async function createTaskWorktreeAsync(
  repoPath: string,
  taskId: string,
  title: string,
  worktreeRoot?: string,
  existingBranchName?: string | null,
  opts?: CreateWorktreeOptions,
): Promise<CreateWorktreeResult> {
  if (!(await isGitRepoAsync(repoPath)) || !(await hasHeadCommitAsync(repoPath))) {
    return { worktreePath: null, branchName: null }
  }

  const { worktreePath, fallbackBranch, trimmedExisting } = resolveWorktreeTarget(
    repoPath,
    taskId,
    title,
    worktreeRoot,
    existingBranchName,
  )

  await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true })
  const prNum = parsePrNumber(opts?.prUrl)
  const shouldFetch = opts?.fetchRemote !== false
  const setupCommand = opts?.setupCommand?.trim() || ''
  const finalizeResult = async (result: CreateWorktreeResult): Promise<CreateWorktreeResult> => {
    if (!result.worktreePath || !setupCommand) return result
    const setupResult = await runWorktreeSetupCommandAsync(repoPath, result.worktreePath, setupCommand)
    return setupResult.ok ? result : { ...result, setupError: setupResult.error }
  }
  const originExists = (trimmedExisting || shouldFetch)
    ? await hasOriginRemoteAsync(repoPath)
    : false

  // No existing branch specified: optional read-only PR detach, otherwise branch off origin/HEAD or HEAD.
  if (!trimmedExisting) {
    if (opts?.readOnlyPr && prNum && shouldFetch && originExists) {
      const fetched = await fetchOriginRefAsync(repoPath, `pull/${prNum}/head`)
      if (fetched && (await revExistsAsync(repoPath, 'FETCH_HEAD'))) {
        await execFileAsync(
          'git',
          ['-C', repoPath, 'worktree', 'add', '--detach', worktreePath, 'FETCH_HEAD'],
          { ...GIT_EXEC_OPTIONS },
        )
        return finalizeResult({ worktreePath, branchName: null })
      }
    }
    if (shouldFetch && originExists) {
      await fetchOriginDefaultBranchAsync(repoPath)
    }
    const baseRef = (await getOriginDefaultBranchRefAsync(repoPath)) ?? 'HEAD'
    await execFileAsync(
      'git',
      ['-C', repoPath, 'worktree', 'add', '-b', fallbackBranch, worktreePath, baseRef],
      { ...GIT_EXEC_OPTIONS },
    )
    return finalizeResult({ worktreePath, branchName: fallbackBranch })
  }

  const localRef = `refs/heads/${trimmedExisting}`
  const remoteRef = `refs/remotes/origin/${trimmedExisting}`
  const localExists = await refExistsAsync(repoPath, localRef)
  let fetchedPullHead = false

  if (originExists && shouldFetch) {
    if (opts?.readOnlyPr && prNum) {
      fetchedPullHead = await fetchOriginRefAsync(repoPath, `pull/${prNum}/head`)
      if (!fetchedPullHead && !localExists) {
        await fetchOriginRefAsync(repoPath, trimmedExisting)
      }
    } else if (!localExists) {
      const fetchedBranch = await fetchOriginRefAsync(repoPath, trimmedExisting)
      if (!fetchedBranch && prNum) {
        fetchedPullHead = await fetchOriginRefAsync(repoPath, `pull/${prNum}/head`)
      }
    }
  }

  const remoteExists = await refExistsAsync(repoPath, remoteRef)

  if (opts?.readOnlyPr) {
    let detachRef: string | null = null
    if (fetchedPullHead && (await revExistsAsync(repoPath, 'FETCH_HEAD'))) {
      detachRef = 'FETCH_HEAD'
    } else if (remoteExists) {
      detachRef = remoteRef
    } else if (!shouldFetch && (await revExistsAsync(repoPath, 'FETCH_HEAD'))) {
      detachRef = 'FETCH_HEAD'
    }
    if (detachRef) {
      await execFileAsync(
        'git',
        ['-C', repoPath, 'worktree', 'add', '--detach', worktreePath, detachRef],
        { ...GIT_EXEC_OPTIONS },
      )
      return finalizeResult({ worktreePath, branchName: trimmedExisting })
    }
  }

  await pruneWorktreesAsync(repoPath)
  const inUse = (await getCheckedOutBranchesAsync(repoPath)).has(trimmedExisting)

  if (inUse) {
    const startPoint = localExists
      ? localRef
      : remoteExists
        ? remoteRef
        : fetchedPullHead && (await revExistsAsync(repoPath, 'FETCH_HEAD'))
          ? 'FETCH_HEAD'
          : (await getOriginDefaultBranchRefAsync(repoPath)) ?? 'HEAD'
    await execFileAsync(
      'git',
      ['-C', repoPath, 'worktree', 'add', '-b', fallbackBranch, worktreePath, startPoint],
      { ...GIT_EXEC_OPTIONS },
    )
    return finalizeResult({ worktreePath, branchName: fallbackBranch, targetBranch: trimmedExisting })
  }

  if (localExists) {
    await execFileAsync('git', ['-C', repoPath, 'worktree', 'add', worktreePath, trimmedExisting], {
      ...GIT_EXEC_OPTIONS,
    })
    return finalizeResult({ worktreePath, branchName: trimmedExisting })
  }

  if (remoteExists) {
    await execFileAsync(
      'git',
      ['-C', repoPath, 'worktree', 'add', '-b', trimmedExisting, '--track', worktreePath, remoteRef],
      { ...GIT_EXEC_OPTIONS },
    )
    return finalizeResult({ worktreePath, branchName: trimmedExisting })
  }

  if (fetchedPullHead && (await revExistsAsync(repoPath, 'FETCH_HEAD'))) {
    await execFileAsync(
      'git',
      ['-C', repoPath, 'worktree', 'add', '-b', trimmedExisting, worktreePath, 'FETCH_HEAD'],
      { ...GIT_EXEC_OPTIONS },
    )
    return finalizeResult({ worktreePath, branchName: trimmedExisting })
  }

  if (shouldFetch && originExists) {
    await fetchOriginDefaultBranchAsync(repoPath)
  }
  const baseRef = (await getOriginDefaultBranchRefAsync(repoPath)) ?? 'HEAD'
  await execFileAsync(
    'git',
    ['-C', repoPath, 'worktree', 'add', '-b', trimmedExisting, worktreePath, baseRef],
    { ...GIT_EXEC_OPTIONS },
  )
  return finalizeResult({ worktreePath, branchName: trimmedExisting })
}

export function removeTaskWorktree(repoPath: string, worktreePath: string | null): void {
  if (!worktreePath) return

  try {
    execFileSync('git', ['-C', repoPath, 'worktree', 'remove', '--force', worktreePath], {
      stdio: 'ignore',
      ...GIT_EXEC_OPTIONS,
    })
    return
  } catch {
    // Fall back to direct removal + prune below.
  }

  try {
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true })
    }
  } catch {
    // Ignore best-effort cleanup errors.
  }

  try {
    execFileSync('git', ['-C', repoPath, 'worktree', 'prune'], {
      stdio: 'ignore',
      ...GIT_EXEC_OPTIONS,
    })
  } catch {
    // Ignore prune errors if repo was already moved/deleted.
  }
}

export async function removeTaskWorktreeAsync(
  repoPath: string,
  worktreePath: string | null,
): Promise<void> {
  if (!worktreePath) return

  try {
    await execFileAsync('git', ['-C', repoPath, 'worktree', 'remove', '--force', worktreePath], {
      ...GIT_EXEC_OPTIONS,
    })
    return
  } catch {
    // Fall back to direct removal + prune below.
  }

  try {
    await fs.promises.rm(worktreePath, { recursive: true, force: true })
  } catch {
    // Ignore best-effort cleanup errors.
  }

  try {
    await execFileAsync('git', ['-C', repoPath, 'worktree', 'prune'], {
      ...GIT_EXEC_OPTIONS,
    })
  } catch {
    // Ignore prune errors if repo was already moved/deleted.
  }
}

export interface TaskGitFile {
  status: string
  path: string
}

export interface TaskGitStatus {
  isGitRepo: boolean
  branch: string | null
  worktreePath: string | null
  changedFiles: TaskGitFile[]
  diffStat: string
  unpushedCommits?: number
  hasUncommittedChanges?: boolean
}

function parsePorcelainStatus(rawStatus: string): TaskGitFile[] {
  return rawStatus
    .split(/\r?\n/)
    .filter((line) => line.length >= 4)
    .map((line) => ({
      status: line.slice(0, 2).trim() || line.slice(0, 2),
      path: line.slice(3).trim(),
    }))
}

export function getWorktreeGitStatus(worktreePath: string | null): TaskGitStatus {
  if (!worktreePath || !fs.existsSync(worktreePath) || !isGitRepo(worktreePath)) {
    return {
      isGitRepo: false,
      branch: null,
      worktreePath: worktreePath ?? null,
      changedFiles: [],
      diffStat: '',
    }
  }

  let branch: string | null = null
  try {
    const rawBranch = execFileSync('git', ['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      ...GIT_EXEC_OPTIONS,
    }).trim()
    branch = rawBranch || null
  } catch {
    branch = null
  }

  let changedFiles: TaskGitFile[] = []
  try {
    const rawStatus = execFileSync('git', ['-C', worktreePath, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      ...GIT_EXEC_OPTIONS,
    })
    changedFiles = parsePorcelainStatus(rawStatus)
  } catch {
    changedFiles = []
  }

  let diffStat = ''
  try {
    diffStat = execFileSync('git', ['-C', worktreePath, 'diff', '--stat'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      ...GIT_EXEC_OPTIONS,
    }).trim()
  } catch {
    diffStat = ''
  }

  const unpushedCommits = getUnpushedCommits(worktreePath)

  return {
    isGitRepo: true,
    branch,
    worktreePath,
    changedFiles,
    diffStat,
    unpushedCommits,
    hasUncommittedChanges: changedFiles.length > 0,
  }
}

export async function getWorktreeGitStatusAsync(
  worktreePath: string | null,
): Promise<TaskGitStatus> {
  if (!worktreePath) {
    return {
      isGitRepo: false,
      branch: null,
      worktreePath: null,
      changedFiles: [],
      diffStat: '',
    }
  }
  try {
    await fs.promises.access(worktreePath)
  } catch {
    return {
      isGitRepo: false,
      branch: null,
      worktreePath,
      changedFiles: [],
      diffStat: '',
    }
  }
  if (!(await isGitRepoAsync(worktreePath))) {
    return {
      isGitRepo: false,
      branch: null,
      worktreePath,
      changedFiles: [],
      diffStat: '',
    }
  }

  const [branchRes, statusRes, diffRes, unpushedCommits] = await Promise.all([
    execFileAsync('git', ['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      ...GIT_EXEC_OPTIONS,
    }).catch(() => ({ stdout: '' })),
    execFileAsync('git', ['-C', worktreePath, 'status', '--porcelain'], {
      encoding: 'utf8',
      ...GIT_EXEC_OPTIONS,
    }).catch(() => ({ stdout: '' })),
    execFileAsync('git', ['-C', worktreePath, 'diff', '--stat'], {
      encoding: 'utf8',
      ...GIT_EXEC_OPTIONS,
    }).catch(() => ({ stdout: '' })),
    getUnpushedCommitsAsync(worktreePath),
  ])

  const branch = String(branchRes.stdout ?? '').trim() || null
  const changedFiles = parsePorcelainStatus(String(statusRes.stdout ?? ''))
  const diffStat = String(diffRes.stdout ?? '').trim()

  return {
    isGitRepo: true,
    branch,
    worktreePath,
    changedFiles,
    diffStat,
    unpushedCommits,
    hasUncommittedChanges: changedFiles.length > 0,
  }
}
