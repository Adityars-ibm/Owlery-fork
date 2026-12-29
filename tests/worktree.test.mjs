import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createTaskWorktree,
  getWorktreeGitStatus,
  isGitRepo,
  removeTaskWorktree,
  slugifyTaskTitle,
} from '../server/worktree.ts'

function initGitRepo(repoDir, withCommit = true) {
  fs.mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['-C', repoDir, 'init'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Owlery Test'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
  if (withCommit) {
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Test Repo\n', 'utf8')
    execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'commit', '--no-gpg-sign', '-m', 'Initial commit'], {
      stdio: 'ignore',
    })
  }
}

describe('server/worktree.ts', () => {
  it('slugifyTaskTitle normalizes, truncates, and falls back to task', () => {
    assert.equal(slugifyTaskTitle('Add /health Endpoint!'), 'add-health-endpoint')
    assert.equal(slugifyTaskTitle('!!!'), 'task')
    const longSlug = slugifyTaskTitle('a very long task title that definitely exceeds thirty six characters')
    assert.ok(longSlug.length <= 36)
    assert.ok(!longSlug.endsWith('-'))
  })

  it('returns nulls for non-git directories and git repos without HEAD commit', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-edge-'))
    const plainDir = path.join(tmpDir, 'plain')
    const emptyGitDir = path.join(tmpDir, 'empty-git')
    const wtRoot = path.join(tmpDir, 'worktrees')

    try {
      fs.mkdirSync(plainDir, { recursive: true })
      initGitRepo(emptyGitDir, false)

      assert.equal(isGitRepo(plainDir), false)
      assert.equal(isGitRepo(emptyGitDir), true)

      assert.deepEqual(createTaskWorktree(plainDir, '12345678-aaaa', 'No git', wtRoot), {
        worktreePath: null,
        branchName: null,
      })
      assert.deepEqual(createTaskWorktree(emptyGitDir, '12345678-bbbb', 'No head', wtRoot), {
        worktreePath: null,
        branchName: null,
      })

      // null worktree removal is a safe no-op
      assert.doesNotThrow(() => removeTaskWorktree(plainDir, null))
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('creates an isolated branch + worktree under worktreeRoot and removes it cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-real-'))
    const repoDir = path.join(tmpDir, 'demo-repo')
    const wtRoot = path.join(tmpDir, 'worktrees')

    try {
      initGitRepo(repoDir, true)
      const taskId = 'abcdef12-3456-7890-abcd-ef1234567890'
      const { worktreePath, branchName } = createTaskWorktree(
        repoDir,
        taskId,
        'Add Health Endpoint',
        wtRoot,
      )

      assert.ok(branchName)
      assert.ok(worktreePath)
      assert.equal(branchName, 'owlery/add-health-endpoint-abcdef')
      assert.ok(worktreePath.startsWith(wtRoot))
      assert.ok(fs.existsSync(worktreePath))
      assert.ok(fs.existsSync(path.join(worktreePath, 'README.md')))

      const checkedOutBranch = execFileSync(
        'git',
        ['-C', worktreePath, 'branch', '--show-current'],
        { encoding: 'utf8' },
      ).trim()
      assert.equal(checkedOutBranch, branchName)

      removeTaskWorktree(repoDir, worktreePath)
      assert.equal(fs.existsSync(worktreePath), false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('getWorktreeGitStatus reports non-git safely and returns branch, changedFiles, and diffStat for git repos', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-status-'))
    const plainDir = path.join(tmpDir, 'plain')
    const missingDir = path.join(tmpDir, 'does-not-exist')
    const repoDir = path.join(tmpDir, 'repo')

    try {
      fs.mkdirSync(plainDir, { recursive: true })
      initGitRepo(repoDir, true)

      assert.deepEqual(getWorktreeGitStatus(null), {
        isGitRepo: false,
        branch: null,
        worktreePath: null,
        changedFiles: [],
        diffStat: '',
      })
      assert.deepEqual(getWorktreeGitStatus(missingDir), {
        isGitRepo: false,
        branch: null,
        worktreePath: missingDir,
        changedFiles: [],
        diffStat: '',
      })
      assert.deepEqual(getWorktreeGitStatus(plainDir), {
        isGitRepo: false,
        branch: null,
        worktreePath: plainDir,
        changedFiles: [],
        diffStat: '',
      })

      const cleanStatus = getWorktreeGitStatus(repoDir)
      assert.equal(cleanStatus.isGitRepo, true)
      assert.ok(cleanStatus.branch)
      assert.equal(cleanStatus.worktreePath, repoDir)
      assert.deepEqual(cleanStatus.changedFiles, [])
      assert.equal(cleanStatus.diffStat, '')

      // Modify tracked file and add untracked file
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Test Repo\nUpdated line\n', 'utf8')
      fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'hello\n', 'utf8')

      const dirtyStatus = getWorktreeGitStatus(repoDir)
      assert.equal(dirtyStatus.isGitRepo, true)
      assert.equal(dirtyStatus.branch, cleanStatus.branch)
      assert.deepEqual(dirtyStatus.changedFiles, [
        { status: 'M', path: 'README.md' },
        { status: '??', path: 'notes.txt' },
      ])
      assert.match(dirtyStatus.diffStat, /README\.md/)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('removeTaskWorktree fallback removes directory before pruning stale worktree metadata', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-prune-'))
    const repoDir = path.join(tmpDir, 'repo')
    const wtRoot = path.join(tmpDir, 'worktrees')

    try {
      initGitRepo(repoDir, true)
      const { worktreePath } = createTaskWorktree(
        repoDir,
        'prune123-4567',
        'Fallback Prune Test',
        wtRoot,
      )
      assert.ok(worktreePath && fs.existsSync(worktreePath))

      // Break the worktree's .git link so `git worktree remove --force` fails and triggers fallback
      fs.rmSync(path.join(worktreePath, '.git'), { force: true })

      removeTaskWorktree(repoDir, worktreePath)
      assert.equal(fs.existsSync(worktreePath), false)

      const worktreeList = execFileSync('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], {
        encoding: 'utf8',
      })
      assert.equal(worktreeList.includes(worktreePath), false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('reuses existing local branch when reopening a completed task worktree (sync and async)', async () => {
    const { createTaskWorktreeAsync, removeTaskWorktreeAsync, getWorktreeGitStatusAsync } =
      await import('../server/worktree.ts')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-reopen-'))
    try {
      const repoDir = path.join(tmpDir, 'repo')
      const wtRoot = path.join(tmpDir, 'wt')
      fs.mkdirSync(repoDir, { recursive: true })
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# hello\n')
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

      const first = createTaskWorktree(repoDir, 'task-reopen-1234', 'Reopen Me', wtRoot)
      assert.ok(first.worktreePath && first.branchName)
      removeTaskWorktree(repoDir, first.worktreePath)

      // Recreating with the same existing branch name must succeed without `-b` collision
      const reopened = await createTaskWorktreeAsync(
        repoDir,
        'task-reopen-1234',
        'Reopen Me',
        wtRoot,
        first.branchName,
      )
      assert.equal(reopened.branchName, first.branchName)
      assert.ok(reopened.worktreePath && fs.existsSync(reopened.worktreePath))

      const status = await getWorktreeGitStatusAsync(reopened.worktreePath)
      assert.equal(status.isGitRepo, true)
      assert.equal(status.branch, first.branchName)

      await removeTaskWorktreeAsync(repoDir, reopened.worktreePath)
      assert.equal(fs.existsSync(reopened.worktreePath), false)

      // Now test stale worktree metadata (dir removed externally without git worktree remove)
      const stale = await createTaskWorktreeAsync(
        repoDir,
        'task-reopen-1234',
        'Reopen Me',
        wtRoot,
        first.branchName,
      )
      fs.rmSync(stale.worktreePath, { recursive: true, force: true })
      const prunedReopen = await createTaskWorktreeAsync(
        repoDir,
        'task-reopen-1234',
        'Reopen Me',
        wtRoot,
        first.branchName,
      )
      assert.equal(prunedReopen.branchName, first.branchName)
      assert.ok(fs.existsSync(prunedReopen.worktreePath))
      await removeTaskWorktreeAsync(repoDir, prunedReopen.worktreePath)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
