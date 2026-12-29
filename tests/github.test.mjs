import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createDb } from '../server/db.ts'
import {
  checkGhAvailable,
  createPrWatcher,
  fetchPrStatus,
  listGitHubIssues,
  listGitHubPrs,
} from '../server/github.ts'

function makeSnapshot(overrides = {}) {
  return {
    url: 'https://github.com/acme/owlery/pull/42',
    number: 42,
    title: 'Add GitHub integration',
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    headRefName: 'feat/github',
    baseRefName: 'main',
    ciSummary: 'passing',
    checks: [
      {
        name: 'unit-tests',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        detailsUrl: 'https://github.com/acme/owlery/runs/1',
      },
    ],
    failedChecks: [],
    pendingChecks: [],
    reviews: [],
    latestFeedback: null,
    fetchedAt: '2026-12-28T20:00:00.000Z',
    error: null,
    ...overrides,
  }
}

describe('server/github.ts', () => {
  describe('checkGhAvailable', () => {
    it('returns false for a non-existent binary and true for a valid executable', () => {
      assert.equal(checkGhAvailable('/nonexistent/path/to/gh-missing-bin'), false)
      assert.equal(checkGhAvailable(process.execPath), true)
    })
  })

  describe('listGitHubIssues', () => {
    it('invokes gh issue list with default flags (--assignee @me) and parses output', async () => {
      const calls = []
      const execFn = async (file, args, options) => {
        calls.push({ file, args, options })
        return {
          stdout: JSON.stringify([
            {
              number: 101,
              title: 'Fix flaky SSE reconnect',
              body: 'Reconnect drops events after 30s',
              url: 'https://github.com/acme/owlery/issues/101',
              state: 'OPEN',
              author: { login: 'alice' },
              labels: [{ name: 'bug' }, { name: 'priority:high' }],
              updatedAt: '2026-12-28T10:00:00Z',
            },
          ]),
          stderr: '',
        }
      }

      const issues = await listGitHubIssues('/tmp/repo', { execFn })
      assert.equal(calls.length, 1)
      assert.equal(calls[0].file, 'gh')
      assert.equal(calls[0].options.cwd, '/tmp/repo')
      assert.deepEqual(calls[0].args, [
        'issue',
        'list',
        '--state',
        'open',
        '--limit',
        '30',
        '--json',
        'number,title,body,url,state,author,labels,updatedAt',
        '--assignee',
        '@me',
      ])

      assert.deepEqual(issues, [
        {
          number: 101,
          title: 'Fix flaky SSE reconnect',
          body: 'Reconnect drops events after 30s',
          url: 'https://github.com/acme/owlery/issues/101',
          state: 'OPEN',
          author: 'alice',
          labels: ['bug', 'priority:high'],
          updatedAt: '2026-12-28T10:00:00Z',
        },
      ])
    })

    it('supports custom state, limit, ghBin, and omitting assignee when empty', async () => {
      const calls = []
      const execFn = async (file, args) => {
        calls.push({ file, args })
        return { stdout: '[]', stderr: '' }
      }

      await listGitHubIssues('/tmp/repo', {
        assignee: 'all',
        state: 'all',
        limit: 15,
        ghBin: '/opt/bin/gh',
        execFn,
      })

      assert.equal(calls[0].file, '/opt/bin/gh')
      assert.deepEqual(calls[0].args, [
        'issue',
        'list',
        '--state',
        'all',
        '--limit',
        '15',
        '--json',
        'number,title,body,url,state,author,labels,updatedAt',
      ])

      await listGitHubIssues('/tmp/repo', { assignee: '', execFn })
      assert.ok(!calls[1].args.includes('--assignee'))
      assert.ok(!calls[1].args.includes('--repo'))
    })

    it('passes --repo when opts.repo is provided', async () => {
      const calls = []
      const execFn = async (file, args) => {
        calls.push({ file, args })
        return { stdout: '[]', stderr: '' }
      }

      await listGitHubIssues('/tmp/repo', {
        repo: ' acme/central-issues ',
        execFn,
      })

      assert.deepEqual(calls[0].args, [
        'issue',
        'list',
        '--state',
        'open',
        '--limit',
        '30',
        '--json',
        'number,title,body,url,state,author,labels,updatedAt',
        '--assignee',
        '@me',
        '--repo',
        'acme/central-issues',
      ])
    })
  })

  describe('listGitHubPrs', () => {
    it('applies review-requested, mine, and all filters accurately and parses PR fields', async () => {
      const calls = []
      const execFn = async (file, args, options) => {
        calls.push({ file, args, options })
        return {
          stdout: JSON.stringify([
            {
              number: 42,
              title: 'Add PR watcher',
              body: 'Watches PR status in background',
              url: 'https://github.com/acme/owlery/pull/42',
              state: 'OPEN',
              isDraft: true,
              headRefName: 'feat/pr-watcher',
              baseRefName: 'main',
              author: { login: 'bob' },
              reviewDecision: '',
              updatedAt: '2026-12-28T12:00:00Z',
            },
          ]),
          stderr: '',
        }
      }

      const reviewPrs = await listGitHubPrs('/tmp/repo', {
        filter: 'review-requested',
        state: 'open',
        limit: 20,
        execFn,
      })
      assert.deepEqual(calls[0].args, [
        'pr',
        'list',
        '--state',
        'open',
        '--limit',
        '20',
        '--json',
        'number,title,body,url,state,isDraft,headRefName,baseRefName,author,reviewDecision,updatedAt',
        '--search',
        'review-requested:@me',
      ])
      assert.deepEqual(reviewPrs, [
        {
          number: 42,
          title: 'Add PR watcher',
          body: 'Watches PR status in background',
          url: 'https://github.com/acme/owlery/pull/42',
          state: 'OPEN',
          isDraft: true,
          headRefName: 'feat/pr-watcher',
          baseRefName: 'main',
          author: 'bob',
          reviewDecision: null,
          updatedAt: '2026-12-28T12:00:00Z',
        },
      ])

      await listGitHubPrs('/tmp/repo', { filter: 'mine', execFn })
      assert.ok(calls[1].args.includes('--author'))
      assert.ok(calls[1].args.includes('@me'))

      await listGitHubPrs('/tmp/repo', { filter: 'all', execFn })
      assert.ok(!calls[2].args.includes('--author'))
      assert.ok(!calls[2].args.includes('--search'))
    })
  })

  describe('fetchPrStatus', () => {
    it('parses mixed CheckRun and StatusContext items for failing, pending, passing, and none states', async () => {
      const makeExec = (payload) => async () => ({
        stdout: JSON.stringify(payload),
        stderr: '',
      })

      // 1. Failing (CheckRun FAILURE + StatusContext ERROR + StatusContext PENDING + CheckRun SUCCESS)
      const failingSnap = await fetchPrStatus('/tmp/repo', 'https://github.com/acme/owlery/pull/42', {
        execFn: makeExec({
          number: 42,
          title: 'Fix auth',
          url: 'https://github.com/acme/owlery/pull/42',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: 'CHANGES_REQUESTED',
          headRefName: 'fix/auth',
          baseRefName: 'main',
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              name: 'typecheck',
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
              detailsUrl: 'https://github.com/acme/owlery/runs/1',
            },
            {
              __typename: 'CheckRun',
              name: 'unit-tests',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              detailsUrl: 'https://github.com/acme/owlery/runs/2',
            },
            {
              __typename: 'StatusContext',
              context: 'ci/lint',
              state: 'ERROR',
              targetUrl: 'https://ci.example.com/lint/9',
            },
            {
              __typename: 'StatusContext',
              context: 'ci/deploy-preview',
              state: 'PENDING',
              targetUrl: 'https://ci.example.com/preview/9',
            },
          ],
          reviews: [
            {
              id: 'rev-1',
              author: { login: 'carol' },
              state: 'CHANGES_REQUESTED',
              body: 'Please add null check on token refresh.',
              submittedAt: '2026-12-28T15:00:00Z',
            },
          ],
          comments: [
            {
              id: 'c-1',
              author: { login: 'dave' },
              body: 'Looks mostly good!',
              createdAt: '2026-12-28T16:00:00Z',
              url: 'https://github.com/acme/owlery/pull/42#issuecomment-1',
            },
          ],
        }),
      })

      assert.equal(failingSnap.ciSummary, 'failing')
      assert.equal(failingSnap.checks.length, 4)
      assert.deepEqual(
        failingSnap.failedChecks.map((c) => c.name),
        ['unit-tests', 'ci/lint'],
      )
      assert.equal(failingSnap.failedChecks[1].detailsUrl, 'https://ci.example.com/lint/9')
      assert.deepEqual(
        failingSnap.pendingChecks.map((c) => c.name),
        ['ci/deploy-preview'],
      )
      assert.equal(failingSnap.reviews.length, 1)
      assert.match(failingSnap.latestFeedback, /@carol requested changes: Please add null check/)
      assert.equal(failingSnap.error, null)

      // 2. Pending (CheckRun IN_PROGRESS + StatusContext SUCCESS)
      const pendingSnap = await fetchPrStatus('/tmp/repo', '42', {
        execFn: makeExec({
          number: 42,
          title: 'Fix auth',
          url: 'https://github.com/acme/owlery/pull/42',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: null,
          headRefName: 'fix/auth',
          baseRefName: 'main',
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              name: 'build',
              status: 'IN_PROGRESS',
              conclusion: null,
              detailsUrl: 'https://github.com/acme/owlery/runs/3',
            },
            {
              __typename: 'StatusContext',
              context: 'ci/security',
              state: 'SUCCESS',
              targetUrl: 'https://ci.example.com/sec/1',
            },
          ],
          reviews: [],
          comments: [
            {
              id: 'c-2',
              author: { login: 'eve' },
              body: 'Checking preview now',
              createdAt: '2026-12-28T16:30:00Z',
              url: null,
            },
          ],
        }),
      })
      assert.equal(pendingSnap.ciSummary, 'pending')
      assert.equal(pendingSnap.failedChecks.length, 0)
      assert.equal(pendingSnap.pendingChecks.length, 1)
      assert.equal(pendingSnap.latestFeedback, '@eve: Checking preview now')

      // 3. Passing (CheckRun SUCCESS + CheckRun SKIPPED + StatusContext SUCCESS)
      const passingSnap = await fetchPrStatus('/tmp/repo', '42', {
        execFn: makeExec({
          number: 42,
          title: 'Fix auth',
          url: 'https://github.com/acme/owlery/pull/42',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: 'APPROVED',
          headRefName: 'fix/auth',
          baseRefName: 'main',
          statusCheckRollup: [
            { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SKIPPED' },
            { __typename: 'StatusContext', context: 'ci/lint', state: 'SUCCESS' },
          ],
          reviews: [],
          comments: [],
        }),
      })
      assert.equal(passingSnap.ciSummary, 'passing')
      assert.equal(passingSnap.latestFeedback, null)

      // 4. None (empty rollup)
      const noneSnap = await fetchPrStatus('/tmp/repo', '42', {
        execFn: makeExec({
          number: 42,
          title: 'Fix auth',
          url: 'https://github.com/acme/owlery/pull/42',
          state: 'OPEN',
          isDraft: false,
          mergeable: null,
          reviewDecision: null,
          headRefName: 'fix/auth',
          baseRefName: 'main',
          statusCheckRollup: [],
          reviews: [],
          comments: [],
        }),
      })
      assert.equal(noneSnap.ciSummary, 'none')
      assert.deepEqual(noneSnap.checks, [])
    })
  })

  describe('createPrWatcher', () => {
    it('polls only open tasks with pr_url, caches status, emits events, and deduplicates notifications', async () => {
      const db = createDb(':memory:')
      const events = []
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })

      const openPrTask = db.createTask({
        project_id: project.id,
        title: 'Add GitHub integration',
        pr_url: 'https://github.com/acme/owlery/pull/42',
      })
      const noPrTask = db.createTask({
        project_id: project.id,
        title: 'Local task without PR',
      })
      const closedPrTask = db.createTask({
        project_id: project.id,
        title: 'Done PR task',
        status: 'done',
        pr_url: 'https://github.com/acme/owlery/pull/99',
      })

      let currentSnapshot = makeSnapshot({
        ciSummary: 'failing',
        checks: [
          {
            name: 'unit-tests',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            detailsUrl: 'https://github.com/acme/owlery/runs/55',
          },
        ],
        failedChecks: [
          {
            name: 'unit-tests',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            detailsUrl: 'https://github.com/acme/owlery/runs/55',
          },
        ],
      })

      const polledUrls = []
      const watcher = createPrWatcher({
        db,
        emit: (ev) => events.push(ev),
        pollIntervalMs: 60_000,
        fetchPrStatusFn: async (_repoPath, prUrl) => {
          polledUrls.push(prUrl)
          return currentSnapshot
        },
      })

      try {
        // Poll 1: detects CI failure -> posts system message + creates Needs You approval
        await watcher.pollAll()
        assert.deepEqual(polledUrls, ['https://github.com/acme/owlery/pull/42'])
        assert.equal(watcher.getCachedStatus(noPrTask.id), null)
        assert.equal(watcher.getCachedStatus(closedPrTask.id), null)
        assert.equal(watcher.getCachedStatus(openPrTask.id)?.ciSummary, 'failing')

        const prStatusEvents = events.filter((e) => e.type === 'task.pr_status')
        assert.equal(prStatusEvents.length, 1)
        assert.equal(prStatusEvents[0].projectId, project.id)
        assert.equal(prStatusEvents[0].payload.task_id, openPrTask.id)

        const messages1 = db.listMessages(project.id, 20, undefined, openPrTask.id)
        assert.equal(messages1.length, 2)
        assert.equal(messages1[0].author_type, 'system')
        assert.equal(messages1[0].channel, 'user')
        assert.match(messages1[0].body, /CI failed on PR #42.*unit-tests/)
        assert.match(messages1[1].body, /Needs your approval: \*\*CI failed on PR #42\*\*/)

        const approvals1 = db.listApprovals(project.id, 'pending')
        assert.equal(approvals1.length, 1)
        assert.equal(approvals1[0].task_id, openPrTask.id)
        assert.equal(approvals1[0].title, 'CI failed on PR #42')
        assert.equal(approvals1[0].next_agent, 'builder')
        assert.match(approvals1[0].next_prompt, /unit-tests/)
        assert.match(approvals1[0].next_prompt, /https:\/\/github\.com\/acme\/owlery\/runs\/55/)

        // Poll 2 with identical snapshot: must NOT create duplicate message or approval
        await watcher.pollAll()
        assert.equal(db.listMessages(project.id, 20, undefined, openPrTask.id).length, 2)
        assert.equal(db.listApprovals(project.id, 'pending').length, 1)

        // Poll 3 with a second failing check added: new system message, still no duplicate pending approval with same title
        currentSnapshot = makeSnapshot({
          ciSummary: 'failing',
          failedChecks: [
            {
              name: 'unit-tests',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              detailsUrl: 'https://github.com/acme/owlery/runs/55',
            },
            {
              name: 'lint',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              detailsUrl: 'https://github.com/acme/owlery/runs/56',
            },
          ],
        })
        await watcher.pollAll()
        assert.equal(db.listMessages(project.id, 20, undefined, openPrTask.id).length, 3)
        assert.equal(db.listApprovals(project.id, 'pending').length, 1)
      } finally {
        watcher.stop()
        db.close()
      }
    })

    it('creates Needs You approval on CHANGES_REQUESTED and posts merged notice on MERGED', async () => {
      const db = createDb(':memory:')
      const events = []
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'Refactor auth',
        pr_url: 'https://github.com/acme/owlery/pull/77',
      })

      let currentSnapshot = makeSnapshot({
        url: 'https://github.com/acme/owlery/pull/77',
        number: 77,
        reviewDecision: 'CHANGES_REQUESTED',
        reviews: [
          {
            id: 'rev-100',
            author: 'reviewer1',
            state: 'CHANGES_REQUESTED',
            body: 'Handle expired JWT gracefully.',
            submittedAt: '2026-12-28T18:00:00Z',
          },
        ],
        latestFeedback: '@reviewer1 requested changes: Handle expired JWT gracefully.',
      })

      const watcher = createPrWatcher({
        db,
        emit: (ev) => events.push(ev),
        fetchPrStatusFn: async () => currentSnapshot,
      })

      try {
        await watcher.refreshTask(task.id)

        const approvals = db.listApprovals(project.id, 'pending')
        assert.equal(approvals.length, 1)
        assert.equal(approvals[0].title, 'Changes requested on PR #77')
        assert.equal(approvals[0].next_agent, 'builder')
        assert.match(approvals[0].next_prompt, /Handle expired JWT gracefully\./)

        const msgsAfterCr = db.listMessages(project.id, 20, undefined, task.id)
        assert.equal(msgsAfterCr.length, 2)
        assert.match(msgsAfterCr[0].body, /Changes requested on PR #77/)
        assert.match(msgsAfterCr[1].body, /Needs your approval: \*\*Changes requested on PR #77\*\*/)

        // Re-poll same CHANGES_REQUESTED -> no duplicate
        await watcher.refreshTask(task.id)
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 2)
        assert.equal(db.listApprovals(project.id, 'pending').length, 1)

        // Now PR is merged
        currentSnapshot = makeSnapshot({
          url: 'https://github.com/acme/owlery/pull/77',
          number: 77,
          state: 'MERGED',
          reviewDecision: 'APPROVED',
          reviews: currentSnapshot.reviews,
        })
        await watcher.refreshTask(task.id)

        const msgsAfterMerge = db.listMessages(project.id, 20, undefined, task.id)
        assert.equal(msgsAfterMerge.length, 3)
        assert.equal(
          msgsAfterMerge[2].body,
          'PR #77 was merged! You can now Complete & Offboard this task.',
        )

        // Re-poll merged -> no duplicate merged notice
        await watcher.refreshTask(task.id)
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 3)
      } finally {
        watcher.stop()
        db.close()
      }
    })

    it('does not crash on gh errors or offline failures and captures error cleanly', async () => {
      const db = createDb(':memory:')
      const events = []
      const project = db.createProject({ name: 'Owlery', path: '/tmp/not-a-git-repo' })
      const task = db.createTask({
        project_id: project.id,
        title: 'Offline test',
        pr_url: 'https://github.com/acme/owlery/pull/12',
      })

      const watcher = createPrWatcher({
        db,
        emit: (ev) => events.push(ev),
        fetchPrStatusFn: async () => {
          const err = new Error('Command failed')
          err.stderr = 'gh: not a git repository'
          throw err
        },
      })

      try {
        watcher.start()
        watcher.start() // idempotent
        await assert.doesNotReject(() => watcher.pollAll())

        const cached = watcher.getCachedStatus(task.id)
        assert.ok(cached)
        assert.equal(cached.number, 12)
        assert.equal(cached.error, 'gh: not a git repository')
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 0)
        assert.equal(db.listApprovals(project.id, 'pending').length, 0)
        assert.equal(events.filter((e) => e.type === 'task.pr_status').length, 1)
      } finally {
        watcher.stop()
        watcher.stop() // idempotent
        db.close()
      }
    })

    it('pollAll catches db listing errors cleanly and honors stopped flag', async () => {
      let listProjectsCalls = 0
      const fakeDb = {
        listProjects: () => {
          listProjectsCalls += 1
          throw new Error('database is closed')
        },
        listTasks: () => [],
      }

      const watcher = createPrWatcher({
        db: fakeDb,
        emit: () => {},
        fetchPrStatusFn: async () => makeSnapshot(),
      })

      await assert.doesNotReject(() => watcher.pollAll())
      assert.equal(listProjectsCalls, 1)

      watcher.stop()
      await assert.doesNotReject(() => watcher.pollAll())
      assert.equal(listProjectsCalls, 1, 'stopped watcher must not iterate db')
    })

    it('ignores in-flight fetch results if task is closed or watcher is stopped', async () => {
      const db = createDb(':memory:')
      const events = []
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task1 = db.createTask({
        project_id: project.id,
        title: 'Closed while polling',
        pr_url: 'https://github.com/acme/owlery/pull/101',
      })
      const task2 = db.createTask({
        project_id: project.id,
        title: 'Stopped while polling',
        pr_url: 'https://github.com/acme/owlery/pull/102',
      })

      let resolveFetch = null
      const watcher = createPrWatcher({
        db,
        emit: (ev) => events.push(ev),
        fetchPrStatusFn: async (_repoPath, prUrl) =>
          new Promise((resolve) => {
            resolveFetch = () =>
              resolve(
                makeSnapshot({
                  url: prUrl,
                  number: prUrl.endsWith('/101') ? 101 : 102,
                  ciSummary: 'failing',
                  failedChecks: [
                    { name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null },
                  ],
                }),
              )
          }),
      })

      try {
        const refresh1 = watcher.refreshTask(task1.id)
        db.updateTask(task1.id, { status: 'done' })
        resolveFetch()
        assert.equal(await refresh1, null)
        assert.equal(watcher.getCachedStatus(task1.id), null)
        assert.equal(events.length, 0)
        assert.equal(db.listMessages(project.id, 20, undefined, task1.id).length, 0)
        assert.equal(db.listApprovals(project.id, 'pending').length, 0)

        const refresh2 = watcher.refreshTask(task2.id)
        watcher.stop()
        resolveFetch()
        assert.equal(await refresh2, null)
        assert.equal(watcher.getCachedStatus(task2.id), null)
        assert.equal(events.length, 0)
      } finally {
        watcher.stop()
        db.close()
      }
    })
  })
})
