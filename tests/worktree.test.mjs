import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createTaskWorktree,
  createTaskWorktreeAsync,
  getWorktreeGitStatus,
  getWorktreeGitStatusAsync,
  isGitRepo,
  removeTaskWorktree,
  removeTaskWorktreeAsync,
  runWorktreeSetupCommandAsync,
  slugifyTaskTitle,
  syncTaskWorktreeForPrAsync,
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
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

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

  it('creates a fallback owlery branch with targetBranch when existingBranchName is checked out in main repo', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-inuse-'))
    const repoDir = path.join(tmpDir, 'repo')
    const wtRoot = path.join(tmpDir, 'wt')

    try {
      fs.mkdirSync(repoDir, { recursive: true })
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# v1\n')
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

      // Branch is currently checked out in main repo
      execFileSync('git', ['checkout', '-b', 'feature/in-use'], { cwd: repoDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'from feature\n')
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'feature commit'], { cwd: repoDir, stdio: 'ignore' })
      const featureHead = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      const syncRes = createTaskWorktree(repoDir, 'inuse111-aaaa', 'Fix In Use', wtRoot, 'feature/in-use')
      assert.equal(syncRes.branchName, 'owlery/fix-in-use-inuse1')
      assert.equal(syncRes.targetBranch, 'feature/in-use')
      assert.ok(syncRes.worktreePath && fs.existsSync(syncRes.worktreePath))
      assert.equal(
        execFileSync('git', ['-C', syncRes.worktreePath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
        syncRes.branchName,
      )
      assert.equal(
        execFileSync('git', ['-C', syncRes.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        featureHead,
      )

      // Async path also detects branch checked out in another live worktree
      const asyncRes = await createTaskWorktreeAsync(repoDir, 'inuse222-bbbb', 'Fix Again', wtRoot, 'feature/in-use')
      assert.equal(asyncRes.branchName, 'owlery/fix-again-inuse2')
      assert.equal(asyncRes.targetBranch, 'feature/in-use')
      assert.ok(asyncRes.worktreePath && fs.existsSync(asyncRes.worktreePath))
      assert.equal(
        execFileSync('git', ['-C', asyncRes.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        featureHead,
      )

      removeTaskWorktree(repoDir, syncRes.worktreePath)
      await removeTaskWorktreeAsync(repoDir, asyncRes.worktreePath)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('tracks remote origin branch and prefers origin/HEAD over diverged dirty local HEAD', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-remote-'))
    const bareDir = path.join(tmpDir, 'origin.git')
    const seedDir = path.join(tmpDir, 'seed')
    const localDir = path.join(tmpDir, 'local')
    const wtRoot = path.join(tmpDir, 'wt')

    try {
      fs.mkdirSync(bareDir, { recursive: true })
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir, stdio: 'ignore' })

      // Seed origin with main + remote feature branch
      execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'README.md'), '# origin main\n')
      execFileSync('git', ['add', '.'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'main init'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, stdio: 'ignore' })
      const originMainSha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      // Clone into local repo before remote feature branch is pushed
      execFileSync('git', ['clone', bareDir, localDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['remote', 'set-head', 'origin', 'main'], { cwd: localDir, stdio: 'ignore' })

      // Push a new feature branch to origin from seed
      execFileSync('git', ['checkout', '-b', 'feat/remote-only'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'remote.txt'), 'remote work\n')
      execFileSync('git', ['add', '.'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'remote feature'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', '-u', 'origin', 'feat/remote-only'], { cwd: seedDir, stdio: 'ignore' })
      const remoteFeatSha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      // Diverge local HEAD with an unpushed commit and dirty file
      execFileSync('git', ['checkout', '-b', 'local-wip'], { cwd: localDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(localDir, 'wip.txt'), 'local wip\n')
      execFileSync('git', ['add', 'wip.txt'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'local wip commit'], { cwd: localDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(localDir, 'README.md'), '# dirty local\n')

      // New branch with no existingBranchName should base off origin/HEAD (main), not dirty local-wip
      const newWt = await createTaskWorktreeAsync(localDir, 'base1111-2222', 'New From Origin Head', wtRoot)
      assert.ok(newWt.worktreePath && newWt.branchName === 'owlery/new-from-origin-head-base11')
      assert.equal(
        execFileSync('git', ['-C', newWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        originMainSha,
      )
      assert.equal(fs.existsSync(path.join(newWt.worktreePath, 'wip.txt')), false)
      await removeTaskWorktreeAsync(localDir, newWt.worktreePath)

      // Existing remote-only branch should be fetched and tracked locally
      const tracked = await createTaskWorktreeAsync(
        localDir,
        'track111-2222',
        'Track Remote',
        wtRoot,
        'feat/remote-only',
      )
      assert.equal(tracked.branchName, 'feat/remote-only')
      assert.equal(tracked.targetBranch, undefined)
      assert.ok(tracked.worktreePath && fs.existsSync(tracked.worktreePath))
      assert.equal(
        execFileSync('git', ['-C', tracked.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        remoteFeatSha,
      )
      assert.equal(
        execFileSync('git', ['-C', tracked.worktreePath, 'rev-parse', '--abbrev-ref', '@{upstream}'], {
          encoding: 'utf8',
        }).trim(),
        'origin/feat/remote-only',
      )
      await removeTaskWorktreeAsync(localDir, tracked.worktreePath)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('creates detached worktrees in readOnlyPr mode for origin branches and pull/<num>/head refs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-pr-'))
    const bareDir = path.join(tmpDir, 'origin.git')
    const seedDir = path.join(tmpDir, 'seed')
    const localDir = path.join(tmpDir, 'local')
    const wtRoot = path.join(tmpDir, 'wt')

    try {
      fs.mkdirSync(bareDir, { recursive: true })
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir, stdio: 'ignore' })

      execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'README.md'), '# main\n')
      execFileSync('git', ['add', '.'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, stdio: 'ignore' })

      execFileSync('git', ['clone', bareDir, localDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localDir, stdio: 'ignore' })

      // Same-repo PR branch
      execFileSync('git', ['checkout', '-b', 'pr/branch-42'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'pr42.txt'), 'pr 42\n')
      execFileSync('git', ['add', '.'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'pr 42 commit'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'pr/branch-42'], { cwd: seedDir, stdio: 'ignore' })
      const pr42Sha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      // Fork-style PR ref exposed only as refs/pull/99/head
      execFileSync('git', ['checkout', '-b', 'fork/pr-99', 'main'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'pr99.txt'), 'fork pr 99\n')
      execFileSync('git', ['add', '.'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'fork pr 99 commit'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'HEAD:refs/pull/99/head'], { cwd: seedDir, stdio: 'ignore' })
      const pr99Sha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      // Read-only PR with branch on origin -> detached worktree at origin branch
      const roBranch = createTaskWorktree(
        localDir,
        'robranch-1111',
        'Review PR 42',
        wtRoot,
        'pr/branch-42',
        { readOnlyPr: true },
      )
      assert.equal(roBranch.branchName, 'pr/branch-42')
      assert.ok(roBranch.worktreePath && fs.existsSync(roBranch.worktreePath))
      assert.equal(
        execFileSync('git', ['-C', roBranch.worktreePath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
        '',
      )
      assert.equal(
        execFileSync('git', ['-C', roBranch.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        pr42Sha,
      )
      removeTaskWorktree(localDir, roBranch.worktreePath)

      // Read-only fork PR via pull/99/head -> detached worktree at FETCH_HEAD
      const roFork = await createTaskWorktreeAsync(
        localDir,
        'rofork99-2222',
        'Review Fork PR 99',
        wtRoot,
        'fork/pr-99',
        { readOnlyPr: true, prUrl: 'https://github.com/org/repo/pull/99' },
      )
      assert.equal(roFork.branchName, 'fork/pr-99')
      assert.ok(roFork.worktreePath && fs.existsSync(roFork.worktreePath))
      assert.equal(
        execFileSync('git', ['-C', roFork.worktreePath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
        '',
      )
      assert.equal(
        execFileSync('git', ['-C', roFork.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        pr99Sha,
      )
      await removeTaskWorktreeAsync(localDir, roFork.worktreePath)

      // Read-only PR with fetchRemote: false and pre-populated refs/remotes/origin/*
      const offlineRo = createTaskWorktree(
        localDir,
        'roofflin-3333',
        'Offline PR Review',
        wtRoot,
        'pr/branch-42',
        { readOnlyPr: true, fetchRemote: false },
      )
      assert.equal(offlineRo.branchName, 'pr/branch-42')
      assert.equal(
        execFileSync('git', ['-C', offlineRo.worktreePath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
        '',
      )
      assert.equal(
        execFileSync('git', ['-C', offlineRo.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        pr42Sha,
      )
      removeTaskWorktree(localDir, offlineRo.worktreePath)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('reports unpushedCommits and hasUncommittedChanges for local-only, upstream, and origin repos', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-unpushed-'))
    const localOnlyDir = path.join(tmpDir, 'local-only')
    const bareDir = path.join(tmpDir, 'origin.git')
    const cloneDir = path.join(tmpDir, 'clone')

    try {
      // 1. Local-only repo (no remote): unpushedCommits = 0
      initGitRepo(localOnlyDir, true)
      const localCleanSync = getWorktreeGitStatus(localOnlyDir)
      const localCleanAsync = await getWorktreeGitStatusAsync(localOnlyDir)
      assert.equal(localCleanSync.unpushedCommits, 0)
      assert.equal(localCleanSync.hasUncommittedChanges, false)
      assert.equal(localCleanAsync.unpushedCommits, 0)
      assert.equal(localCleanAsync.hasUncommittedChanges, false)

      fs.writeFileSync(path.join(localOnlyDir, 'dirty.txt'), 'dirty\n')
      assert.equal(getWorktreeGitStatus(localOnlyDir).hasUncommittedChanges, true)
      assert.equal((await getWorktreeGitStatusAsync(localOnlyDir)).hasUncommittedChanges, true)

      // 2. Repo with origin remote + upstream tracking branch
      fs.mkdirSync(bareDir, { recursive: true })
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir, stdio: 'ignore' })
      execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: cloneDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: cloneDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(cloneDir, 'README.md'), '# init\n')
      execFileSync('git', ['add', '.'], { cwd: cloneDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: cloneDir, stdio: 'ignore' })
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: cloneDir, stdio: 'ignore' })

      assert.equal(getWorktreeGitStatus(cloneDir).unpushedCommits, 0)
      assert.equal((await getWorktreeGitStatusAsync(cloneDir)).unpushedCommits, 0)

      // Add 2 unpushed commits on branch with upstream
      fs.writeFileSync(path.join(cloneDir, 'a.txt'), 'a\n')
      execFileSync('git', ['add', 'a.txt'], { cwd: cloneDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'commit a'], { cwd: cloneDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(cloneDir, 'b.txt'), 'b\n')
      execFileSync('git', ['add', 'b.txt'], { cwd: cloneDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'commit b'], { cwd: cloneDir, stdio: 'ignore' })

      assert.equal(getWorktreeGitStatus(cloneDir).unpushedCommits, 2)
      assert.equal((await getWorktreeGitStatusAsync(cloneDir)).unpushedCommits, 2)

      // 3. New branch with origin remote and NO upstream tracking branch
      execFileSync('git', ['checkout', '--no-track', '-b', 'no-upstream', 'origin/main'], { cwd: cloneDir, stdio: 'ignore' })
      assert.throws(() =>
        execFileSync('git', ['-C', cloneDir, 'rev-parse', '--verify', '--quiet', '@{upstream}'], {
          stdio: 'ignore',
        }),
      )
      assert.equal(getWorktreeGitStatus(cloneDir).unpushedCommits, 0)
      assert.equal((await getWorktreeGitStatusAsync(cloneDir)).unpushedCommits, 0)

      fs.writeFileSync(path.join(cloneDir, 'c.txt'), 'c\n')
      execFileSync('git', ['add', 'c.txt'], { cwd: cloneDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'commit c'], { cwd: cloneDir, stdio: 'ignore' })
      assert.equal(getWorktreeGitStatus(cloneDir).unpushedCommits, 1)
      assert.equal((await getWorktreeGitStatusAsync(cloneDir)).unpushedCommits, 1)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('auto-fetches origin default branch before creating worktree (and respects fetchRemote: false)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-autofetch-'))
    const bareDir = path.join(tmpDir, 'origin.git')
    const seedDir = path.join(tmpDir, 'seed')
    const localDir = path.join(tmpDir, 'local')
    const wtRoot = path.join(tmpDir, 'wt')

    try {
      fs.mkdirSync(bareDir, { recursive: true })
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir, stdio: 'ignore' })

      execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'README.md'), '# v1\n')
      execFileSync('git', ['add', '.'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'v1'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, stdio: 'ignore' })
      const v1Sha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      // Clone local repo at v1 and explicitly set origin/HEAD -> origin/main
      execFileSync('git', ['clone', bareDir, localDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['remote', 'set-head', 'origin', 'main'], { cwd: localDir, stdio: 'ignore' })

      // Push v2 to bare remote from seed (local origin/main is still stale at v1)
      fs.writeFileSync(path.join(seedDir, 'latest.txt'), 'v2\n')
      execFileSync('git', ['add', 'latest.txt'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'v2'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'main'], { cwd: seedDir, stdio: 'ignore' })
      const v2Sha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      // Confirm local origin/main is stale before createTaskWorktreeAsync
      assert.equal(
        execFileSync('git', ['-C', localDir, 'rev-parse', 'refs/remotes/origin/main'], { encoding: 'utf8' }).trim(),
        v1Sha,
      )

      // fetchRemote: false stays on stale local origin/main
      const noFetchWt = await createTaskWorktreeAsync(
        localDir,
        'nofetch1-1111',
        'No Fetch',
        wtRoot,
        null,
        { fetchRemote: false },
      )
      assert.ok(noFetchWt.worktreePath)
      assert.equal(
        execFileSync('git', ['-C', noFetchWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        v1Sha,
      )
      await removeTaskWorktreeAsync(localDir, noFetchWt.worktreePath)

      // Default auto-fetch (async) updates origin/main to v2 and bases new worktree on v2
      const asyncWt = await createTaskWorktreeAsync(localDir, 'autofet1-2222', 'Auto Fetch Async', wtRoot)
      assert.ok(asyncWt.worktreePath)
      assert.equal(
        execFileSync('git', ['-C', asyncWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        v2Sha,
      )
      assert.equal(fs.existsSync(path.join(asyncWt.worktreePath, 'latest.txt')), true)
      await removeTaskWorktreeAsync(localDir, asyncWt.worktreePath)

      // Push v3 and verify sync path + final baseRef fallback for nonexistent branch
      fs.writeFileSync(path.join(seedDir, 'v3.txt'), 'v3\n')
      execFileSync('git', ['add', 'v3.txt'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'v3'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'main'], { cwd: seedDir, stdio: 'ignore' })
      const v3Sha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      const syncWt = createTaskWorktree(localDir, 'autofet2-3333', 'Auto Fetch Sync', wtRoot, 'brand-new/missing')
      assert.ok(syncWt.worktreePath)
      assert.equal(syncWt.branchName, 'brand-new/missing')
      assert.equal(
        execFileSync('git', ['-C', syncWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        v3Sha,
      )
      removeTaskWorktree(localDir, syncWt.worktreePath)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('falls back gracefully when origin remote is broken or unreachable', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-broken-remote-'))
    const repoDir = path.join(tmpDir, 'repo')
    const wtRoot = path.join(tmpDir, 'wt')

    try {
      initGitRepo(repoDir, true)
      const localHead = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      // Point origin at a nonexistent local path so git fetch fails immediately without network
      execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', path.join(tmpDir, 'missing-remote.git')], {
        stdio: 'ignore',
      })

      const asyncWt = await createTaskWorktreeAsync(repoDir, 'broken01-aaaa', 'Offline Async', wtRoot)
      assert.ok(asyncWt.worktreePath && fs.existsSync(asyncWt.worktreePath))
      assert.equal(
        execFileSync('git', ['-C', asyncWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        localHead,
      )
      await removeTaskWorktreeAsync(repoDir, asyncWt.worktreePath)

      const syncWt = createTaskWorktree(repoDir, 'broken02-bbbb', 'Offline Sync', wtRoot)
      assert.ok(syncWt.worktreePath && fs.existsSync(syncWt.worktreePath))
      assert.equal(
        execFileSync('git', ['-C', syncWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        localHead,
      )
      removeTaskWorktree(repoDir, syncWt.worktreePath)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('executes setupCommand in worktreePath with OWLERY env vars and handles failures non-fatally', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-setup-'))
    const repoDir = path.join(tmpDir, 'repo')
    const wtRoot = path.join(tmpDir, 'wt')

    try {
      initGitRepo(repoDir, true)

      // Empty/whitespace setupCommand is a no-op
      assert.deepEqual(await runWorktreeSetupCommandAsync(repoDir, repoDir, '   '), {
        ok: true,
        error: null,
      })

      // Successful setupCommand runs in worktreePath with OWLERY_PROJECT_PATH and OWLERY_WORKTREE_PATH set
      const script =
        process.platform === 'win32'
          ? 'echo %CD%^|%OWLERY_PROJECT_PATH%^|%OWLERY_WORKTREE_PATH%> setup.log'
          : 'printf "%s|%s|%s" "$PWD" "$OWLERY_PROJECT_PATH" "$OWLERY_WORKTREE_PATH" > setup.log'
      const okWt = await createTaskWorktreeAsync(repoDir, 'setupok1-1111', 'Setup Success', wtRoot, null, {
        setupCommand: script,
      })
      assert.ok(okWt.worktreePath && fs.existsSync(okWt.worktreePath))
      assert.equal(okWt.setupError, undefined)

      const logContent = fs.readFileSync(path.join(okWt.worktreePath, 'setup.log'), 'utf8').trim()
      const [actualCwd, actualProjectPath, actualWorktreePath] = logContent.split('|')
      assert.equal(fs.realpathSync(actualCwd), fs.realpathSync(okWt.worktreePath))
      assert.equal(actualProjectPath, repoDir)
      assert.equal(actualWorktreePath, okWt.worktreePath)
      await removeTaskWorktreeAsync(repoDir, okWt.worktreePath)

      // Failing setupCommand is non-fatal: worktree is returned with setupError populated
      const failCmd =
        process.platform === 'win32'
          ? 'echo boom 1>&2 && exit /b 1'
          : 'echo "setup boom" >&2 && exit 1'
      const failWt = await createTaskWorktreeAsync(repoDir, 'setupfl1-2222', 'Setup Fail', wtRoot, null, {
        setupCommand: failCmd,
      })
      assert.ok(failWt.worktreePath && fs.existsSync(failWt.worktreePath))
      assert.equal(typeof failWt.setupError, 'string')
      assert.match(failWt.setupError, /setup boom|boom/)
      await removeTaskWorktreeAsync(repoDir, failWt.worktreePath)

      // Very long setup errors are capped to ~1000 characters
      const longCmd =
        process.platform === 'win32'
          ? 'node -e "process.stderr.write(\'x\'.repeat(1500)); process.exit(1)"'
          : 'node -e "process.stderr.write(\'x\'.repeat(1500)); process.exit(1)"'
      const longRes = await runWorktreeSetupCommandAsync(repoDir, repoDir, longCmd)
      assert.equal(longRes.ok, false)
      assert.ok(longRes.error && longRes.error.length <= 1000)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('syncTaskWorktreeForPrAsync advances clean read-only PR worktrees and skips already-current targets', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-pr-sync-'))
    const bareDir = path.join(tmpDir, 'origin.git')
    const seedDir = path.join(tmpDir, 'seed')
    const localDir = path.join(tmpDir, 'local')
    const wtRoot = path.join(tmpDir, 'wt')

    try {
      fs.mkdirSync(bareDir, { recursive: true })
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir, stdio: 'ignore' })

      execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'README.md'), '# main\n')
      execFileSync('git', ['add', '.'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, stdio: 'ignore' })

      execFileSync('git', ['clone', bareDir, localDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localDir, stdio: 'ignore' })

      // Push initial PR #77 commit to refs/pull/77/head
      execFileSync('git', ['checkout', '-b', 'pr/77', 'main'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'pr.txt'), 'v1\n')
      execFileSync('git', ['add', 'pr.txt'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'pr v1'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'HEAD:refs/pull/77/head'], { cwd: seedDir, stdio: 'ignore' })
      const v1Sha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      const prUrl = 'https://github.com/org/repo/pull/77'
      const roWt = await createTaskWorktreeAsync(localDir, 'syncro11-1111', 'Sync PR 77', wtRoot, 'pr/77', {
        readOnlyPr: true,
        prUrl,
      })
      assert.ok(roWt.worktreePath)
      assert.equal(
        execFileSync('git', ['-C', roWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        v1Sha,
      )

      // (d) Already at targetHeadSha is a fast no-op (even with a nonexistent/broken PR URL)
      const noopRes = await syncTaskWorktreeForPrAsync(roWt.worktreePath, {
        readOnlyPr: true,
        prUrl: 'https://github.com/org/repo/pull/99999',
        targetHeadSha: v1Sha,
      })
      assert.deepEqual(noopRes, {
        synced: false,
        localHeadSha: v1Sha,
        dirty: false,
      })

      // Advance refs/pull/77/head to v2 on origin
      fs.writeFileSync(path.join(seedDir, 'pr.txt'), 'v2\n')
      execFileSync('git', ['add', 'pr.txt'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'pr v2'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'HEAD:refs/pull/77/head'], { cwd: seedDir, stdio: 'ignore' })
      const v2Sha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      // (a) Clean read-only worktree advances to v2
      const syncRes = await syncTaskWorktreeForPrAsync(roWt.worktreePath, {
        readOnlyPr: true,
        prUrl,
        targetHeadSha: v2Sha,
      })
      assert.deepEqual(syncRes, {
        synced: true,
        localHeadSha: v2Sha,
        dirty: false,
      })
      assert.equal(
        execFileSync('git', ['-C', roWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        v2Sha,
      )
      assert.equal(fs.readFileSync(path.join(roWt.worktreePath, 'pr.txt'), 'utf8'), 'v2\n')

      // (b) Dirty read-only worktree is NOT clobbered when remote advances to v3
      fs.writeFileSync(path.join(seedDir, 'pr.txt'), 'v3\n')
      execFileSync('git', ['add', 'pr.txt'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'pr v3'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'HEAD:refs/pull/77/head'], { cwd: seedDir, stdio: 'ignore' })

      fs.writeFileSync(path.join(roWt.worktreePath, 'pr.txt'), 'local-dirty-edit\n')
      const dirtyRes = await syncTaskWorktreeForPrAsync(roWt.worktreePath, {
        readOnlyPr: true,
        prUrl,
      })
      assert.deepEqual(dirtyRes, {
        synced: false,
        localHeadSha: v2Sha,
        dirty: true,
      })
      assert.equal(
        execFileSync('git', ['-C', roWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        v2Sha,
      )
      assert.equal(fs.readFileSync(path.join(roWt.worktreePath, 'pr.txt'), 'utf8'), 'local-dirty-edit\n')

      // Non-existent path returns safely without throwing
      assert.deepEqual(
        await syncTaskWorktreeForPrAsync(path.join(tmpDir, 'missing-dir'), { readOnlyPr: true, prUrl }),
        { synced: false, localHeadSha: null, dirty: false },
      )

      await removeTaskWorktreeAsync(localDir, roWt.worktreePath)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('syncTaskWorktreeForPrAsync fetches writable worktrees without resetting commits or dirty edits', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-pr-write-'))
    const bareDir = path.join(tmpDir, 'origin.git')
    const seedDir = path.join(tmpDir, 'seed')
    const localDir = path.join(tmpDir, 'local')
    const wtRoot = path.join(tmpDir, 'wt')

    try {
      fs.mkdirSync(bareDir, { recursive: true })
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir, stdio: 'ignore' })

      execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'README.md'), '# init\n')
      execFileSync('git', ['add', '.'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, stdio: 'ignore' })

      execFileSync('git', ['checkout', '-b', 'feat/write-pr'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'shared.txt'), 'base\n')
      execFileSync('git', ['add', 'shared.txt'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'base'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', '-u', 'origin', 'feat/write-pr'], { cwd: seedDir, stdio: 'ignore' })

      execFileSync('git', ['clone', bareDir, localDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localDir, stdio: 'ignore' })

      const wt = await createTaskWorktreeAsync(localDir, 'writepr1-1111', 'Writable PR', wtRoot, 'feat/write-pr')
      assert.ok(wt.worktreePath)

      // Make a local commit and a dirty file inside writable worktree
      fs.writeFileSync(path.join(wt.worktreePath, 'local.txt'), 'my commit\n')
      execFileSync('git', ['add', 'local.txt'], { cwd: wt.worktreePath, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'local work'], { cwd: wt.worktreePath, stdio: 'ignore' })
      const localHeadSha = execFileSync('git', ['-C', wt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      fs.writeFileSync(path.join(wt.worktreePath, 'dirty.txt'), 'uncommitted\n')

      // Push a newer commit on origin/feat/write-pr
      fs.writeFileSync(path.join(seedDir, 'remote.txt'), 'from remote\n')
      execFileSync('git', ['add', 'remote.txt'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'remote update'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'feat/write-pr'], { cwd: seedDir, stdio: 'ignore' })
      const remoteHeadSha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      const res = await syncTaskWorktreeForPrAsync(wt.worktreePath, {
        readOnlyPr: false,
        prUrl: 'https://github.com/org/repo/pull/88',
        targetHeadSha: remoteHeadSha,
      })
      assert.deepEqual(res, {
        synced: false,
        localHeadSha,
        dirty: true,
      })

      // Local HEAD and dirty edit are untouched, while origin/feat/write-pr was fetched
      assert.equal(
        execFileSync('git', ['-C', wt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        localHeadSha,
      )
      assert.equal(fs.readFileSync(path.join(wt.worktreePath, 'dirty.txt'), 'utf8'), 'uncommitted\n')
      assert.equal(
        execFileSync('git', ['-C', wt.worktreePath, 'rev-parse', 'refs/remotes/origin/feat/write-pr'], {
          encoding: 'utf8',
        }).trim(),
        remoteHeadSha,
      )

      await removeTaskWorktreeAsync(localDir, wt.worktreePath)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('readOnlyPr createTaskWorktree and createTaskWorktreeAsync always fetch fresh pull/N/head even when a stale local branch exists', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-wt-pr-stale-local-'))
    const bareDir = path.join(tmpDir, 'origin.git')
    const seedDir = path.join(tmpDir, 'seed')
    const localDir = path.join(tmpDir, 'local')
    const wtRoot = path.join(tmpDir, 'wt')

    try {
      fs.mkdirSync(bareDir, { recursive: true })
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir, stdio: 'ignore' })

      execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'README.md'), '# init\n')
      execFileSync('git', ['add', '.'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, stdio: 'ignore' })

      // Create PR #55 branch at v1
      execFileSync('git', ['checkout', '-b', 'pr/stale-55'], { cwd: seedDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(seedDir, 'pr.txt'), 'v1\n')
      execFileSync('git', ['add', 'pr.txt'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'v1'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'pr/stale-55'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'HEAD:refs/pull/55/head'], { cwd: seedDir, stdio: 'ignore' })
      const v1Sha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      // Clone local repo and create a local branch at v1 (making localExists === true)
      execFileSync('git', ['clone', bareDir, localDir], { stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localDir, stdio: 'ignore' })
      execFileSync('git', ['branch', 'pr/stale-55', 'origin/pr/stale-55'], { cwd: localDir, stdio: 'ignore' })
      assert.equal(
        execFileSync('git', ['-C', localDir, 'rev-parse', 'refs/heads/pr/stale-55'], { encoding: 'utf8' }).trim(),
        v1Sha,
      )

      // Advance refs/pull/55/head to v2 on origin (stale local branch & origin/pr/stale-55 stay at v1)
      fs.writeFileSync(path.join(seedDir, 'pr.txt'), 'v2\n')
      execFileSync('git', ['add', 'pr.txt'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'v2'], { cwd: seedDir, stdio: 'ignore' })
      execFileSync('git', ['push', 'origin', 'HEAD:refs/pull/55/head'], { cwd: seedDir, stdio: 'ignore' })
      const v2Sha = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

      const prUrl = 'https://github.com/org/repo/pull/55'

      // Sync createTaskWorktree must still fetch fresh pull/55/head even though local branch exists
      const syncWt = createTaskWorktree(localDir, 'stalesyn-1111', 'Stale Sync PR 55', wtRoot, 'pr/stale-55', {
        readOnlyPr: true,
        prUrl,
      })
      assert.ok(syncWt.worktreePath)
      assert.equal(
        execFileSync('git', ['-C', syncWt.worktreePath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
        '',
      )
      assert.equal(
        execFileSync('git', ['-C', syncWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        v2Sha,
      )
      removeTaskWorktree(localDir, syncWt.worktreePath)

      // Async createTaskWorktreeAsync must also fetch fresh pull/55/head even though local branch exists
      const asyncWt = await createTaskWorktreeAsync(
        localDir,
        'staleasy-2222',
        'Stale Async PR 55',
        wtRoot,
        'pr/stale-55',
        { readOnlyPr: true, prUrl },
      )
      assert.ok(asyncWt.worktreePath)
      assert.equal(
        execFileSync('git', ['-C', asyncWt.worktreePath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
        '',
      )
      assert.equal(
        execFileSync('git', ['-C', asyncWt.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        v2Sha,
      )
      await removeTaskWorktreeAsync(localDir, asyncWt.worktreePath)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
