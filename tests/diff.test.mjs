import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_MAX_COMMITS,
  getTaskDiffAsync,
  parseUnifiedDiff,
} from '../server/diff.ts'
import { createApp } from '../server/index.ts'

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function initRepo(dir, branch = 'main') {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', branch])
  git(dir, ['config', 'user.name', 'Owlery Test'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  fs.writeFileSync(path.join(dir, 'README.md'), 'line 1\nline 2\nline 3\n', 'utf8')
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '--no-gpg-sign', '-m', 'Initial commit'])
}

async function requestJson(baseUrl, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  return { status: res.status, json }
}

describe('parseUnifiedDiff', () => {
  it('parses modified files with accurate old/new line numbers and counts', () => {
    const raw = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,4 @@ export function run() {',
      ' const a = 1',
      '-const b = 2',
      '+const b = 20',
      '+const c = 3',
      ' return a + b',
      '\\ No newline at end of file',
      '',
    ].join('\n')

    const files = parseUnifiedDiff(raw)
    assert.equal(files.length, 1)
    const file = files[0]
    assert.equal(file.path, 'src/app.ts')
    assert.equal(file.oldPath, null)
    assert.equal(file.status, 'modified')
    assert.equal(file.additions, 2)
    assert.equal(file.deletions, 1)
    assert.equal(file.isBinary, false)
    assert.equal(file.truncated, false)
    assert.equal(file.hunks.length, 1)

    const hunk = file.hunks[0]
    assert.equal(hunk.oldStart, 1)
    assert.equal(hunk.oldLines, 3)
    assert.equal(hunk.newStart, 1)
    assert.equal(hunk.newLines, 4)
    assert.deepEqual(hunk.lines, [
      { type: 'context', oldLine: 1, newLine: 1, content: 'const a = 1' },
      { type: 'del', oldLine: 2, newLine: null, content: 'const b = 2' },
      { type: 'add', oldLine: null, newLine: 2, content: 'const b = 20' },
      { type: 'add', oldLine: null, newLine: 3, content: 'const c = 3' },
      { type: 'context', oldLine: 3, newLine: 4, content: 'return a + b' },
    ])
  })

  it('parses added, deleted, pure rename, modified rename, and binary diffs', () => {
    const raw = [
      'diff --git a/added.txt b/added.txt',
      'new file mode 100644',
      'index 0000000..1111111',
      '--- /dev/null',
      '+++ b/added.txt',
      '@@ -0,0 +1 @@',
      '+only line',
      'diff --git a/removed.txt b/removed.txt',
      'deleted file mode 100644',
      'index 1111111..0000000',
      '--- a/removed.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      'diff --git a/old-name.txt b/new-name.txt',
      'similarity index 100%',
      'rename from old-name.txt',
      'rename to new-name.txt',
      'diff --git a/a.ts b/b.ts',
      'similarity index 80%',
      'rename from a.ts',
      'rename to b.ts',
      'index 1111111..2222222 100644',
      '--- a/a.ts',
      '+++ b/b.ts',
      '@@ -1,2 +1,2 @@',
      ' const x = 1',
      '-const y = 2',
      '+const y = 3',
      'diff --git a/logo.png b/logo.png',
      'new file mode 100644',
      'index 0000000..3333333',
      'Binary files /dev/null and b/logo.png differ',
      '',
    ].join('\n')

    const files = parseUnifiedDiff(raw)
    assert.equal(files.length, 5)

    assert.equal(files[0].status, 'added')
    assert.equal(files[0].path, 'added.txt')
    assert.equal(files[0].oldPath, null)
    assert.equal(files[0].additions, 1)
    assert.equal(files[0].deletions, 0)

    assert.equal(files[1].status, 'deleted')
    assert.equal(files[1].path, 'removed.txt')
    assert.equal(files[1].oldPath, null)
    assert.equal(files[1].additions, 0)
    assert.equal(files[1].deletions, 1)

    assert.equal(files[2].status, 'renamed')
    assert.equal(files[2].oldPath, 'old-name.txt')
    assert.equal(files[2].path, 'new-name.txt')
    assert.equal(files[2].hunks.length, 0)

    assert.equal(files[3].status, 'renamed')
    assert.equal(files[3].oldPath, 'a.ts')
    assert.equal(files[3].path, 'b.ts')
    assert.equal(files[3].additions, 1)
    assert.equal(files[3].deletions, 1)

    assert.equal(files[4].status, 'added')
    assert.equal(files[4].path, 'logo.png')
    assert.equal(files[4].isBinary, true)
    assert.equal(files[4].hunks.length, 0)
  })

  it('does not split hunks when file content contains diff --git or @@ lines', () => {
    const raw = [
      'diff --git a/sample.patch b/sample.patch',
      'index 1111111..2222222 100644',
      '--- a/sample.patch',
      '+++ b/sample.patch',
      '@@ -1,2 +1,4 @@',
      ' header',
      '+diff --git a/fake b/fake',
      '+@@ -1,1 +1,1 @@',
      ' footer',
      '',
    ].join('\n')

    const files = parseUnifiedDiff(raw)
    assert.equal(files.length, 1)
    assert.equal(files[0].hunks.length, 1)
    assert.equal(files[0].additions, 2)
    assert.equal(files[0].hunks[0].lines.length, 4)
  })
})

describe('getTaskDiffAsync', () => {
  it('returns unavailable for null, missing, and non-git directories', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-diff-unavail-'))
    const plainDir = path.join(tmpDir, 'plain')
    const missingDir = path.join(tmpDir, 'missing')
    fs.mkdirSync(plainDir, { recursive: true })

    try {
      for (const candidate of [null, undefined, missingDir]) {
        const res = await getTaskDiffAsync(candidate, { mode: 'branch' })
        assert.equal(res.available, false)
        assert.equal(res.reason, 'No worktree created for this task yet.')
        assert.equal(res.mode, 'branch')
        assert.equal(res.worktreePath, null)
        assert.equal(res.currentBranch, null)
        assert.equal(res.baseBranch, null)
        assert.equal(res.totalAdditions, 0)
        assert.equal(res.totalDeletions, 0)
        assert.equal(res.truncated, false)
        assert.deepEqual(res.files, [])
        assert.deepEqual(res.commits, [])
      }

      const nonGit = await getTaskDiffAsync(plainDir, { mode: 'working' })
      assert.equal(nonGit.available, false)
      assert.equal(nonGit.mode, 'working')
      assert.equal(nonGit.worktreePath, null)
      assert.ok(nonGit.reason)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('distinguishes working vs branch mode and includes commits, staged, unstaged, and untracked files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-diff-modes-'))
    try {
      initRepo(tmpDir, 'main')
      git(tmpDir, ['checkout', '-b', 'feature/test'])

      // Committed change on feature branch
      fs.writeFileSync(path.join(tmpDir, 'feature.ts'), 'export const x = 1\n', 'utf8')
      git(tmpDir, ['add', 'feature.ts'])
      git(tmpDir, ['commit', '--no-gpg-sign', '-m', 'Add feature module'])

      // Advance main after branch diverged to confirm merge-base is used
      git(tmpDir, ['checkout', 'main'])
      fs.writeFileSync(path.join(tmpDir, 'main-only.txt'), 'main work\n', 'utf8')
      git(tmpDir, ['add', 'main-only.txt'])
      git(tmpDir, ['commit', '--no-gpg-sign', '-m', 'Main commit'])

      git(tmpDir, ['checkout', 'feature/test'])

      // Commit .gitignore before creating staged/unstaged/untracked changes
      fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'ignored.log\n', 'utf8')
      git(tmpDir, ['add', '.gitignore'])
      git(tmpDir, ['commit', '--no-gpg-sign', '-m', 'Add gitignore'])

      // Staged change
      fs.writeFileSync(path.join(tmpDir, 'staged.txt'), 'staged line\n', 'utf8')
      git(tmpDir, ['add', 'staged.txt'])

      // Unstaged change
      fs.writeFileSync(path.join(tmpDir, 'README.md'), 'line 1\nline TWO\nline 3\n', 'utf8')

      // Untracked non-ignored file + ignored file
      fs.writeFileSync(path.join(tmpDir, 'notes.md'), 'hello\nworld\n', 'utf8')
      fs.writeFileSync(path.join(tmpDir, 'ignored.log'), 'should not appear\n', 'utf8')

      const working = await getTaskDiffAsync(tmpDir, { mode: 'working' })
      assert.equal(working.available, true)
      assert.equal(working.mode, 'working')
      assert.equal(working.currentBranch, 'feature/test')
      assert.equal(working.baseBranch, null)
      assert.deepEqual(working.commits, [])
      const workingPaths = working.files.map((f) => f.path).sort()
      assert.deepEqual(workingPaths, ['README.md', 'notes.md', 'staged.txt'])
      const untracked = working.files.find((f) => f.path === 'notes.md')
      assert.equal(untracked.status, 'untracked')
      assert.equal(untracked.additions, 2)
      assert.equal(untracked.hunks.length, 1)
      assert.deepEqual(untracked.hunks[0].lines, [
        { type: 'add', oldLine: null, newLine: 1, content: 'hello' },
        { type: 'add', oldLine: null, newLine: 2, content: 'world' },
      ])

      const branch = await getTaskDiffAsync(tmpDir, { mode: 'branch' })
      assert.equal(branch.available, true)
      assert.equal(branch.mode, 'branch')
      assert.equal(branch.currentBranch, 'feature/test')
      assert.equal(branch.baseBranch, 'main')
      const branchPaths = branch.files.map((f) => f.path).sort()
      assert.deepEqual(branchPaths, [
        '.gitignore',
        'README.md',
        'feature.ts',
        'notes.md',
        'staged.txt',
      ])
      assert.equal(branch.commits.length, 2)
      assert.deepEqual(
        branch.commits.map((c) => c.subject),
        ['Add gitignore', 'Add feature module'],
      )
      assert.ok(branch.commits[0].hash.length === 40)
      assert.ok(branch.commits[0].shortHash.length >= 7)
      assert.equal(branch.commits[0].author, 'Owlery Test')
      assert.ok(branch.commits[0].relativeDate.length > 0)
      assert.equal(branch.totalAdditions, 6)
      assert.equal(branch.totalDeletions, 1)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('handles renames, deletions, tracked binary files, and untracked binary files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-diff-kinds-'))
    try {
      initRepo(tmpDir, 'main')
      fs.writeFileSync(path.join(tmpDir, 'keep-old.txt'), 'rename me\nline 2\n', 'utf8')
      fs.writeFileSync(path.join(tmpDir, 'delete-me.txt'), 'gone soon\n', 'utf8')
      fs.writeFileSync(path.join(tmpDir, 'tracked.bin'), Buffer.from([1, 2, 0, 3, 4]))
      git(tmpDir, ['add', '.'])
      git(tmpDir, ['commit', '--no-gpg-sign', '-m', 'Add fixtures'])

      git(tmpDir, ['checkout', '-b', 'changes'])
      git(tmpDir, ['mv', 'keep-old.txt', 'keep-new.txt'])
      git(tmpDir, ['rm', 'delete-me.txt'])
      fs.writeFileSync(path.join(tmpDir, 'tracked.bin'), Buffer.from([9, 8, 0, 7, 6]))
      fs.writeFileSync(path.join(tmpDir, 'untracked.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))

      const res = await getTaskDiffAsync(tmpDir, { mode: 'working' })
      assert.equal(res.available, true)

      const renamed = res.files.find((f) => f.path === 'keep-new.txt')
      assert.ok(renamed)
      assert.equal(renamed.status, 'renamed')
      assert.equal(renamed.oldPath, 'keep-old.txt')

      const deleted = res.files.find((f) => f.path === 'delete-me.txt')
      assert.ok(deleted)
      assert.equal(deleted.status, 'deleted')
      assert.equal(deleted.deletions, 1)

      const trackedBin = res.files.find((f) => f.path === 'tracked.bin')
      assert.ok(trackedBin)
      assert.equal(trackedBin.isBinary, true)
      assert.equal(trackedBin.hunks.length, 0)

      const untrackedBin = res.files.find((f) => f.path === 'untracked.bin')
      assert.ok(untrackedBin)
      assert.equal(untrackedBin.status, 'untracked')
      assert.equal(untrackedBin.isBinary, true)
      assert.equal(untrackedBin.hunks.length, 0)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('gracefully falls back to working diff on detached HEAD with no base branch', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-diff-detached-'))
    try {
      initRepo(tmpDir, 'trunk-custom')
      const headSha = git(tmpDir, ['rev-parse', 'HEAD']).trim()
      git(tmpDir, ['checkout', '--detach', headSha])
      fs.writeFileSync(path.join(tmpDir, 'README.md'), 'line 1\nchanged\nline 3\n', 'utf8')

      const res = await getTaskDiffAsync(tmpDir, { mode: 'branch' })
      assert.equal(res.available, true)
      assert.equal(res.mode, 'branch')
      assert.equal(res.currentBranch, null)
      assert.equal(res.baseBranch, null)
      assert.deepEqual(res.commits, [])
      assert.equal(res.files.length, 1)
      assert.equal(res.files[0].path, 'README.md')
      assert.equal(res.files[0].additions, 1)
      assert.equal(res.files[0].deletions, 1)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('enforces defaultBranch option and caps commits at maxCommits (default DEFAULT_MAX_COMMITS = 50)', async () => {
    assert.equal(DEFAULT_MAX_COMMITS, 50)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-diff-default-branch-'))
    try {
      initRepo(tmpDir, 'develop')
      git(tmpDir, ['checkout', '-b', 'topic'])
      for (let i = 1; i <= 5; i++) {
        fs.writeFileSync(path.join(tmpDir, 'counter.txt'), `step ${i}\n`, 'utf8')
        git(tmpDir, ['add', 'counter.txt'])
        git(tmpDir, ['commit', '--no-gpg-sign', '-m', `Commit ${i}`])
      }

      const res = await getTaskDiffAsync(tmpDir, {
        mode: 'branch',
        defaultBranch: 'develop',
        maxCommits: 3,
      })
      assert.equal(res.available, true)
      assert.equal(res.baseBranch, 'develop')
      assert.equal(res.commits.length, 3)
      assert.equal(res.commits[0].subject, 'Commit 5')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('truncates oversized tracked and untracked files and respects total payload cap', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-diff-trunc-'))
    try {
      initRepo(tmpDir, 'main')
      const bigLine = 'x'.repeat(200)
      const bigContent = Array.from({ length: 1200 }, (_, i) => `${i}: ${bigLine}`).join('\n') + '\n'
      fs.writeFileSync(path.join(tmpDir, 'big-tracked.txt'), bigContent, 'utf8')
      git(tmpDir, ['add', 'big-tracked.txt'])
      git(tmpDir, ['commit', '--no-gpg-sign', '-m', 'Add big tracked'])

      fs.writeFileSync(path.join(tmpDir, 'big-tracked.txt'), `${bigContent}extra\n`, 'utf8')
      fs.writeFileSync(path.join(tmpDir, 'big-untracked.txt'), bigContent, 'utf8')

      const singleCapped = await getTaskDiffAsync(tmpDir, {
        mode: 'working',
        maxFileBytes: 150 * 1024,
        maxTotalBytes: 512 * 1024,
      })
      assert.equal(singleCapped.available, true)
      assert.equal(singleCapped.truncated, true)
      const bigUntracked = singleCapped.files.find((f) => f.path === 'big-untracked.txt')
      assert.ok(bigUntracked)
      assert.equal(bigUntracked.truncated, true)
      assert.ok(bigUntracked.hunks[0].lines.length < 1200)

      // Test total cap across multiple files
      fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'a'.repeat(1000) + '\n', 'utf8')
      fs.writeFileSync(path.join(tmpDir, 'b.txt'), 'b'.repeat(1000) + '\n', 'utf8')
      const totalCapped = await getTaskDiffAsync(tmpDir, {
        mode: 'working',
        maxFileBytes: 1500,
        maxTotalBytes: 1200,
      })
      assert.equal(totalCapped.truncated, true)
      assert.ok(totalCapped.files.some((f) => f.truncated))
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('GET /api/tasks/:taskId/diff', () => {
  it('handles 404, invalid mode, no-worktree, missing-worktree, and real worktree diffs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-diff-http-'))
    const repoDir = path.join(tmpDir, 'repo')
    const wtRoot = path.join(tmpDir, 'worktrees')
    const dbPath = path.join(tmpDir, 'owlery.sqlite')
    initRepo(repoDir, 'main')

    const app = createApp({
      dbPath,
      worktreeRoot: wtRoot,
      bobBin: 'owlery-nonexistent-bob-bin',
      ghBin: 'false',
      port: 0,
      host: '127.0.0.1',
    })
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const addr = app.server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const missingTask = await requestJson(baseUrl, 'GET', '/api/tasks/nonexistent/diff')
      assert.equal(missingTask.status, 404)

      const proj = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'Diff Project',
        path: repoDir,
      })
      assert.equal(proj.status, 201)

      // Task without worktree
      const noWtTask = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/${proj.json.id}/tasks`,
        { title: 'No worktree task', createWorktree: false },
      )
      assert.equal(noWtTask.status, 201)

      const badMode = await requestJson(
        baseUrl,
        'GET',
        `/api/tasks/${noWtTask.json.id}/diff?mode=invalid`,
      )
      assert.equal(badMode.status, 400)

      const noWtDiff = await requestJson(
        baseUrl,
        'GET',
        `/api/tasks/${noWtTask.json.id}/diff`,
      )
      assert.equal(noWtDiff.status, 200)
      assert.deepEqual(noWtDiff.json, {
        available: false,
        reason: 'No worktree created for this task yet.',
        mode: 'branch',
        worktreePath: null,
        currentBranch: null,
        baseBranch: null,
        totalAdditions: 0,
        totalDeletions: 0,
        truncated: false,
        files: [],
        commits: [],
      })

      // Task with worktree
      const wtTask = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/${proj.json.id}/tasks`,
        { title: 'Feature with diff' },
      )
      assert.equal(wtTask.status, 201)
      const wtPath = wtTask.json.worktree_path
      assert.ok(wtPath)

      fs.writeFileSync(path.join(wtPath, 'hello.ts'), 'export const hi = true\n', 'utf8')
      git(wtPath, ['add', 'hello.ts'])
      git(wtPath, ['commit', '--no-gpg-sign', '-m', 'Add hello.ts'])
      fs.writeFileSync(path.join(wtPath, 'README.md'), 'line 1\nline 2 updated\nline 3\n', 'utf8')

      const branchRes = await requestJson(
        baseUrl,
        'GET',
        `/api/tasks/${wtTask.json.id}/diff?mode=branch`,
      )
      assert.equal(branchRes.status, 200)
      assert.equal(branchRes.json.available, true)
      assert.equal(branchRes.json.mode, 'branch')
      assert.equal(branchRes.json.baseBranch, 'main')
      assert.equal(branchRes.json.commits.length, 1)
      assert.equal(branchRes.json.commits[0].subject, 'Add hello.ts')
      assert.deepEqual(
        branchRes.json.files.map((f) => f.path).sort(),
        ['README.md', 'hello.ts'],
      )

      const workingRes = await requestJson(
        baseUrl,
        'GET',
        `/api/tasks/${wtTask.json.id}/diff?mode=working`,
      )
      assert.equal(workingRes.status, 200)
      assert.equal(workingRes.json.available, true)
      assert.equal(workingRes.json.mode, 'working')
      assert.equal(workingRes.json.baseBranch, null)
      assert.deepEqual(workingRes.json.commits, [])
      assert.deepEqual(
        workingRes.json.files.map((f) => f.path),
        ['README.md'],
      )

      // Remove worktree from disk without updating DB -> graceful unavailable response
      fs.rmSync(wtPath, { recursive: true, force: true })
      const goneRes = await requestJson(
        baseUrl,
        'GET',
        `/api/tasks/${wtTask.json.id}/diff?mode=working`,
      )
      assert.equal(goneRes.status, 200)
      assert.equal(goneRes.json.available, false)
      assert.equal(goneRes.json.reason, 'No worktree created for this task yet.')
      assert.equal(goneRes.json.mode, 'working')
      assert.equal(goneRes.json.worktreePath, null)
    } finally {
      await app.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
