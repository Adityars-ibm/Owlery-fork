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

function branchExists(repoPath: string, branchName: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
      stdio: 'ignore',
      ...GIT_EXEC_OPTIONS,
    })
    return true
  } catch {
    return false
  }
}

async function branchExistsAsync(repoPath: string, branchName: string): Promise<boolean> {
  try {
    await execFileAsync(
      'git',
      ['-C', repoPath, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
      { ...GIT_EXEC_OPTIONS },
    )
    return true
  } catch {
    return false
  }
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
): { worktreePath: string; branchName: string } {
  const slug = slugifyTaskTitle(title)
  const branchName = existingBranchName?.trim() || `owlery/${slug}-${taskId.slice(0, 6)}`
  const root =
    worktreeRoot ||
    process.env.OWLERY_WORKTREE_ROOT ||
    path.join(os.homedir(), '.owlery', 'worktrees')
  const worktreePath = path.join(root, path.basename(repoPath), `${slug}-${taskId.slice(0, 8)}`)
  return { worktreePath, branchName }
}

export function createTaskWorktree(
  repoPath: string,
  taskId: string,
  title: string,
  worktreeRoot?: string,
  existingBranchName?: string | null,
): { worktreePath: string | null; branchName: string | null } {
  if (!isGitRepo(repoPath) || !hasHeadCommit(repoPath)) {
    return { worktreePath: null, branchName: null }
  }

  const { worktreePath, branchName } = resolveWorktreeTarget(
    repoPath,
    taskId,
    title,
    worktreeRoot,
    existingBranchName,
  )

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true })
  const exists = branchExists(repoPath, branchName)
  if (exists) {
    try {
      execFileSync('git', ['-C', repoPath, 'worktree', 'prune'], {
        stdio: 'ignore',
        ...GIT_EXEC_OPTIONS,
      })
    } catch {
      // Best-effort prune before reusing branch.
    }
  }
  const args = exists
    ? ['-C', repoPath, 'worktree', 'add', worktreePath, branchName]
    : ['-C', repoPath, 'worktree', 'add', '-b', branchName, worktreePath, 'HEAD']
  execFileSync('git', args, { stdio: 'pipe', ...GIT_EXEC_OPTIONS })

  return { worktreePath, branchName }
}

export async function createTaskWorktreeAsync(
  repoPath: string,
  taskId: string,
  title: string,
  worktreeRoot?: string,
  existingBranchName?: string | null,
): Promise<{ worktreePath: string | null; branchName: string | null }> {
  if (!(await isGitRepoAsync(repoPath)) || !(await hasHeadCommitAsync(repoPath))) {
    return { worktreePath: null, branchName: null }
  }

  const { worktreePath, branchName } = resolveWorktreeTarget(
    repoPath,
    taskId,
    title,
    worktreeRoot,
    existingBranchName,
  )

  await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true })
  const exists = await branchExistsAsync(repoPath, branchName)
  if (exists) {
    try {
      await execFileAsync('git', ['-C', repoPath, 'worktree', 'prune'], {
        ...GIT_EXEC_OPTIONS,
      })
    } catch {
      // Best-effort prune before reusing branch.
    }
  }
  const args = exists
    ? ['-C', repoPath, 'worktree', 'add', worktreePath, branchName]
    : ['-C', repoPath, 'worktree', 'add', '-b', branchName, worktreePath, 'HEAD']
  await execFileAsync('git', args, { ...GIT_EXEC_OPTIONS })

  return { worktreePath, branchName }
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

  return {
    isGitRepo: true,
    branch,
    worktreePath,
    changedFiles,
    diffStat,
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

  const [branchRes, statusRes, diffRes] = await Promise.all([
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
  }
}
