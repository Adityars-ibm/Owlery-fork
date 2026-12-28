import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createTaskWorktree,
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
})
