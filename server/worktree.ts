import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

export function slugifyTaskTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/g, '')
  return slug || 'task'
}

export function createTaskWorktree(
  repoPath: string,
  taskId: string,
  title: string,
  worktreeRoot?: string,
): { worktreePath: string | null; branchName: string | null } {
  if (!isGitRepo(repoPath) || !hasHeadCommit(repoPath)) {
    return { worktreePath: null, branchName: null }
  }

  const slug = slugifyTaskTitle(title)
  const branchName = `owlery/${slug}-${taskId.slice(0, 6)}`
  const root =
    worktreeRoot ||
    process.env.OWLERY_WORKTREE_ROOT ||
    path.join(os.homedir(), '.owlery', 'worktrees')
  const worktreePath = path.join(root, path.basename(repoPath), `${slug}-${taskId.slice(0, 8)}`)

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true })
  execFileSync(
    'git',
    ['-C', repoPath, 'worktree', 'add', '-b', branchName, worktreePath, 'HEAD'],
    { stdio: 'pipe', ...GIT_EXEC_OPTIONS },
  )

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
    changedFiles = rawStatus
      .split(/\r?\n/)
      .filter((line) => line.length >= 4)
      .map((line) => ({
        status: line.slice(0, 2).trim() || line.slice(0, 2),
        path: line.slice(3).trim(),
      }))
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
