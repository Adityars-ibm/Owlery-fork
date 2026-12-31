import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createDb } from '../server/db.ts'
import {
  checkGhAvailable,
  createGitHubQueueWatcher,
  createPrWatcher,
  extractPrRefFromText,
  fetchPrStatus,
  findLinkedPrForIssue,
  listGitHubIssues,
  listGitHubPrs,
  resolveCurrentGitHubUser,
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
    comments: [],
    unaddressedCommentCount: 0,
    unaddressedComments: [],
    latestUnaddressedComment: null,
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
        '50',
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
        '50',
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
        'number,title,body,url,state,isDraft,headRefName,baseRefName,author,reviewDecision,updatedAt,statusCheckRollup,mergeable',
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
          ciSummary: 'none',
          failedCheckCount: 0,
          pendingCheckCount: 0,
          mergeable: null,
        },
      ])

      await listGitHubPrs('/tmp/repo', { filter: 'mine', execFn })
      assert.ok(calls[1].args.includes('--author'))
      assert.ok(calls[1].args.includes('@me'))

      await listGitHubPrs('/tmp/repo', { filter: 'all', execFn })
      assert.ok(!calls[2].args.includes('--author'))
      assert.ok(!calls[2].args.includes('--search'))
    })

    it('parses statusCheckRollup (passing, failing with count, pending, empty/missing) and mergeable', async () => {
      const execFn = async () => ({
        stdout: JSON.stringify([
          {
            number: 1,
            title: 'Passing PR',
            body: '',
            url: 'https://github.com/acme/owlery/pull/1',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'feat/pass',
            baseRefName: 'main',
            author: { login: 'me' },
            reviewDecision: 'APPROVED',
            updatedAt: '2026-12-28T12:00:00Z',
            mergeable: 'MERGEABLE',
            statusCheckRollup: [
              {
                __typename: 'CheckRun',
                workflowName: 'CI',
                name: 'tests',
                status: 'COMPLETED',
                conclusion: 'FAILURE',
                startedAt: '2026-12-28T11:00:00Z',
                completedAt: '2026-12-28T11:02:00Z',
              },
              {
                __typename: 'CheckRun',
                workflowName: 'CI',
                name: 'tests',
                status: 'COMPLETED',
                conclusion: 'SUCCESS',
                startedAt: '2026-12-28T11:10:00Z',
                completedAt: '2026-12-28T11:12:00Z',
              },
              {
                __typename: 'StatusContext',
                context: 'ci/lint',
                state: 'SUCCESS',
              },
            ],
          },
          {
            number: 2,
            title: 'Failing PR',
            body: '',
            url: 'https://github.com/acme/owlery/pull/2',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'feat/fail',
            baseRefName: 'main',
            author: { login: 'me' },
            reviewDecision: 'CHANGES_REQUESTED',
            updatedAt: '2026-12-28T12:05:00Z',
            mergeable: 'CONFLICTING',
            statusCheckRollup: [
              {
                __typename: 'CheckRun',
                name: 'unit-tests',
                status: 'COMPLETED',
                conclusion: 'FAILURE',
              },
              {
                __typename: 'StatusContext',
                context: 'ci/typecheck',
                state: 'ERROR',
              },
              {
                __typename: 'CheckRun',
                name: 'build',
                status: 'IN_PROGRESS',
                conclusion: null,
              },
            ],
          },
          {
            number: 3,
            title: 'Pending PR',
            body: '',
            url: 'https://github.com/acme/owlery/pull/3',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'feat/pending',
            baseRefName: 'main',
            author: { login: 'me' },
            reviewDecision: null,
            updatedAt: '2026-12-28T12:10:00Z',
            mergeable: 'UNKNOWN',
            statusCheckRollup: [
              {
                __typename: 'CheckRun',
                name: 'build',
                status: 'QUEUED',
                conclusion: null,
              },
              {
                __typename: 'StatusContext',
                context: 'ci/deploy',
                state: 'PENDING',
              },
              {
                __typename: 'CheckRun',
                name: 'lint',
                status: 'COMPLETED',
                conclusion: 'SUCCESS',
              },
            ],
          },
          {
            number: 4,
            title: 'Empty rollup PR',
            body: '',
            url: 'https://github.com/acme/owlery/pull/4',
            state: 'OPEN',
            isDraft: true,
            headRefName: 'feat/empty',
            baseRefName: 'main',
            author: { login: 'me' },
            reviewDecision: null,
            updatedAt: '2026-12-28T12:15:00Z',
            mergeable: '',
            statusCheckRollup: [],
          },
          {
            number: 5,
            title: 'Missing rollup PR',
            body: '',
            url: 'https://github.com/acme/owlery/pull/5',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'feat/missing',
            baseRefName: 'main',
            author: { login: 'me' },
            reviewDecision: null,
            updatedAt: '2026-12-28T12:20:00Z',
          },
        ]),
        stderr: '',
      })

      const prs = await listGitHubPrs('/tmp/repo', { filter: 'mine', execFn })
      assert.equal(prs.length, 5)

      assert.equal(prs[0].ciSummary, 'passing')
      assert.equal(prs[0].failedCheckCount, 0)
      assert.equal(prs[0].pendingCheckCount, 0)
      assert.equal(prs[0].mergeable, 'MERGEABLE')

      assert.equal(prs[1].ciSummary, 'failing')
      assert.equal(prs[1].failedCheckCount, 2)
      assert.equal(prs[1].pendingCheckCount, 1)
      assert.equal(prs[1].mergeable, 'CONFLICTING')

      assert.equal(prs[2].ciSummary, 'pending')
      assert.equal(prs[2].failedCheckCount, 0)
      assert.equal(prs[2].pendingCheckCount, 2)
      assert.equal(prs[2].mergeable, 'UNKNOWN')

      assert.equal(prs[3].ciSummary, 'none')
      assert.equal(prs[3].failedCheckCount, 0)
      assert.equal(prs[3].pendingCheckCount, 0)
      assert.equal(prs[3].mergeable, null)

      assert.equal(prs[4].ciSummary, 'none')
      assert.equal(prs[4].failedCheckCount, 0)
      assert.equal(prs[4].pendingCheckCount, 0)
      assert.equal(prs[4].mergeable, null)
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

    it('deduplicates re-run checks, ignores CANCELLED runs, and handles Go zero-time timestamps', async () => {
      const makeExec = (statusCheckRollup) => async () => ({
        stdout: JSON.stringify({
          number: 1033,
          title: 'feat(vectordb): add Chroma provider',
          url: 'https://github.com/acme/owlery/pull/1033',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: null,
          headRefName: 'feat/chroma',
          baseRefName: 'main',
          statusCheckRollup,
          reviews: [],
          comments: [],
        }),
        stderr: '',
      })

      // 1. Superseded FAILURE and CANCELLED CheckRuns replaced by newer SUCCESS regardless of order
      const dedupedPassSnap = await fetchPrStatus('/tmp/repo', '1033', {
        execFn: makeExec([
          {
            __typename: 'CheckRun',
            workflowName: 'CI Pipeline',
            name: 'unit-tests',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            startedAt: '2026-12-30T03:00:00Z',
            completedAt: '2026-12-30T03:05:00Z',
            detailsUrl: 'https://github.com/acme/owlery/runs/2',
          },
          {
            __typename: 'CheckRun',
            workflowName: 'CI Pipeline',
            name: 'unit-tests',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            startedAt: '2026-12-30T02:50:00Z',
            completedAt: '2026-12-30T02:54:00Z',
            detailsUrl: 'https://github.com/acme/owlery/runs/1',
          },
          {
            __typename: 'CheckRun',
            workflowName: 'AI PR Triage',
            name: 'context',
            status: 'COMPLETED',
            conclusion: 'CANCELLED',
            startedAt: '2026-12-30T02:55:45Z',
            completedAt: '2026-12-30T02:55:46Z',
            detailsUrl: 'https://github.com/acme/owlery/runs/3',
          },
          {
            __typename: 'CheckRun',
            workflowName: 'AI PR Triage',
            name: 'context',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            startedAt: '2026-12-30T02:55:53Z',
            completedAt: '2026-12-30T02:55:57Z',
            detailsUrl: 'https://github.com/acme/owlery/runs/4',
          },
        ]),
      })
      assert.equal(dedupedPassSnap.ciSummary, 'passing')
      assert.equal(dedupedPassSnap.failedChecks.length, 0)
      assert.equal(dedupedPassSnap.checks.length, 2)
      assert.equal(dedupedPassSnap.checks[0].detailsUrl, 'https://github.com/acme/owlery/runs/2')
      assert.equal(dedupedPassSnap.checks[1].detailsUrl, 'https://github.com/acme/owlery/runs/4')

      // 2. Newer IN_PROGRESS run with Go zero-time completedAt supersedes older SUCCESS even when earlier in array
      const inProgressSnap = await fetchPrStatus('/tmp/repo', '1033', {
        execFn: makeExec([
          {
            __typename: 'CheckRun',
            workflowName: 'CI Pipeline',
            name: 'Test Suite (Python 3.12)',
            status: 'IN_PROGRESS',
            conclusion: '',
            startedAt: '2026-12-30T05:52:49Z',
            completedAt: '0001-01-01T00:00:00Z',
            detailsUrl: 'https://github.com/acme/owlery/runs/20',
          },
          {
            __typename: 'CheckRun',
            workflowName: 'CI Pipeline',
            name: 'Test Suite (Python 3.12)',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            startedAt: '2026-12-30T05:19:24Z',
            completedAt: '2026-12-30T05:39:12Z',
            detailsUrl: 'https://github.com/acme/owlery/runs/10',
          },
        ]),
      })
      assert.equal(inProgressSnap.ciSummary, 'pending')
      assert.equal(inProgressSnap.checks.length, 1)
      assert.equal(inProgressSnap.pendingChecks.length, 1)
      assert.equal(inProgressSnap.pendingChecks[0].detailsUrl, 'https://github.com/acme/owlery/runs/20')

      // 3. Newer QUEUED run with Go zero-time startedAt/completedAt supersedes older FAILURE
      const queuedSnap = await fetchPrStatus('/tmp/repo', '1033', {
        execFn: makeExec([
          {
            __typename: 'CheckRun',
            workflowName: 'CI Pipeline',
            name: 'build',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            startedAt: '2026-12-30T05:00:00Z',
            completedAt: '2026-12-30T05:02:00Z',
            detailsUrl: 'https://github.com/acme/owlery/runs/30',
          },
          {
            __typename: 'CheckRun',
            workflowName: 'CI Pipeline',
            name: 'build',
            status: 'QUEUED',
            conclusion: '',
            startedAt: '0001-01-01T00:00:00Z',
            completedAt: '0001-01-01T00:00:00Z',
            detailsUrl: 'https://github.com/acme/owlery/runs/31',
          },
        ]),
      })
      assert.equal(queuedSnap.ciSummary, 'pending')
      assert.equal(queuedSnap.failedChecks.length, 0)
      assert.equal(queuedSnap.pendingChecks.length, 1)
      assert.equal(queuedSnap.pendingChecks[0].detailsUrl, 'https://github.com/acme/owlery/runs/31')

      // 4. Same check name in different workflows is NOT collapsed
      const distinctWorkflowSnap = await fetchPrStatus('/tmp/repo', '1033', {
        execFn: makeExec([
          {
            __typename: 'CheckRun',
            workflowName: 'Workflow A',
            name: 'lint',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            startedAt: '2026-12-30T05:00:00Z',
            completedAt: '2026-12-30T05:01:00Z',
          },
          {
            __typename: 'CheckRun',
            workflowName: 'Workflow B',
            name: 'lint',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            startedAt: '2026-12-30T05:05:00Z',
            completedAt: '2026-12-30T05:06:00Z',
          },
        ]),
      })
      assert.equal(distinctWorkflowSnap.checks.length, 2)
      assert.equal(distinctWorkflowSnap.ciSummary, 'failing')
      assert.equal(distinctWorkflowSnap.failedChecks.length, 1)

      // 5. Standalone CANCELLED CheckRun (e.g. unexpanded matrix placeholder) does not fail CI
      const cancelledOnlySnap = await fetchPrStatus('/tmp/repo', '1033', {
        execFn: makeExec([
          {
            __typename: 'CheckRun',
            workflowName: 'CI Pipeline',
            name: 'Test Suite (Python ${{ matrix.python-version }})',
            status: 'COMPLETED',
            conclusion: 'CANCELLED',
            startedAt: '2026-12-30T05:10:00Z',
            completedAt: '2026-12-30T05:10:01Z',
          },
          {
            __typename: 'CheckRun',
            workflowName: 'CI Pipeline',
            name: 'Test Suite (Python 3.12)',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            startedAt: '2026-12-30T05:11:00Z',
            completedAt: '2026-12-30T05:20:00Z',
          },
        ]),
      })
      assert.equal(cancelledOnlySnap.ciSummary, 'passing')
      assert.equal(cancelledOnlySnap.failedChecks.length, 0)

      // 6. Duplicate StatusContext entries deduplicate to the latest run
      const statusContextSnap = await fetchPrStatus('/tmp/repo', '1033', {
        execFn: makeExec([
          {
            __typename: 'StatusContext',
            context: 'ci/external',
            state: 'FAILURE',
            startedAt: '2026-12-30T05:00:00Z',
            targetUrl: 'https://ci.example.com/1',
          },
          {
            __typename: 'StatusContext',
            context: 'ci/external',
            state: 'SUCCESS',
            startedAt: '2026-12-30T05:10:00Z',
            targetUrl: 'https://ci.example.com/2',
          },
        ]),
      })
      assert.equal(statusContextSnap.ciSummary, 'passing')
      assert.equal(statusContextSnap.checks.length, 1)
      assert.equal(statusContextSnap.checks[0].detailsUrl, 'https://ci.example.com/2')
    })

    it('detects workflow runs awaiting maintainer approval (action_required) without treating them as passing or failing', async () => {
      const prUrl = 'https://github.com/docling-project/docling-pipelines/pull/1066'
      const headSha = '3e784ff142d1bd40fff85f54d02b966ab8267975'
      const makePrPayload = () => ({
        number: 1066,
        title: 'refactor(logging): replace print with logger in production paths',
        url: prUrl,
        state: 'OPEN',
        isDraft: false,
        mergeable: 'MERGEABLE',
        reviewDecision: 'REVIEW_REQUIRED',
        headRefName: 'refactor/f-string-logger-replacement',
        baseRefName: 'main',
        headRefOid: headSha,
        statusCheckRollup: [
          {
            __typename: 'CheckRun',
            workflowName: 'AI PR Triage',
            name: 'context',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            detailsUrl: 'https://github.com/docling-project/docling-pipelines/actions/runs/52523686592/job/1',
          },
          {
            __typename: 'CheckRun',
            workflowName: '',
            name: 'DCO',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            detailsUrl: 'https://probot.github.io/apps/dco/',
          },
          {
            __typename: 'CheckRun',
            workflowName: '',
            name: 'Mergify Merge Queue',
            status: 'COMPLETED',
            conclusion: 'NEUTRAL',
            detailsUrl: 'https://dashboard.mergify.com/queues/1066',
          },
        ],
        reviews: [],
        comments: [],
      })

      // 1. action_required workflow run turns ciSummary into pending (not passing, not failing)
      const calls = []
      const approvalSnap = await fetchPrStatus('/tmp/repo', prUrl, {
        execFn: async (_file, args) => {
          calls.push(args)
          if (args[0] === 'pr' && args[1] === 'view') {
            return { stdout: JSON.stringify(makePrPayload()), stderr: '' }
          }
          if (args[0] === 'api' && args[1].includes('/actions/runs?head_sha=')) {
            assert.equal(
              args[1],
              `repos/docling-project/docling-pipelines/actions/runs?head_sha=${headSha}&per_page=100`,
            )
            return {
              stdout: JSON.stringify({
                workflow_runs: [
                  {
                    id: 52523686592,
                    workflow_id: 101,
                    name: 'AI PR Triage',
                    event: 'pull_request_target',
                    status: 'completed',
                    conclusion: 'success',
                    html_url: 'https://github.com/docling-project/docling-pipelines/actions/runs/52523686592',
                    created_at: '2026-12-29T12:46:45Z',
                    updated_at: '2026-12-29T12:49:09Z',
                  },
                  {
                    id: 52523687092,
                    workflow_id: 202,
                    name: 'CI Pipeline',
                    event: 'pull_request',
                    status: 'completed',
                    conclusion: 'action_required',
                    html_url: 'https://github.com/docling-project/docling-pipelines/actions/runs/52523687092',
                    created_at: '2026-12-29T12:46:45Z',
                    updated_at: '2026-12-29T12:46:45Z',
                  },
                ],
              }),
              stderr: '',
            }
          }
          return { stdout: '[]', stderr: '' }
        },
      })

      assert.equal(approvalSnap.ciSummary, 'pending')
      assert.equal(approvalSnap.failedChecks.length, 0)
      assert.equal(approvalSnap.pendingChecks.length, 1)
      assert.deepEqual(approvalSnap.pendingChecks[0], {
        name: 'CI Pipeline',
        status: 'ACTION_REQUIRED',
        conclusion: null,
        detailsUrl: 'https://github.com/docling-project/docling-pipelines/actions/runs/52523687092',
      })

      // 2. Older action_required superseded by newer success run of the same workflow
      const supersededSnap = await fetchPrStatus('/tmp/repo', prUrl, {
        execFn: async (_file, args) => {
          if (args[0] === 'pr' && args[1] === 'view') {
            return { stdout: JSON.stringify(makePrPayload()), stderr: '' }
          }
          if (args[0] === 'api' && args[1].includes('/actions/runs?head_sha=')) {
            return {
              stdout: JSON.stringify({
                workflow_runs: [
                  {
                    id: 1,
                    workflow_id: 202,
                    name: 'CI Pipeline',
                    event: 'pull_request',
                    status: 'completed',
                    conclusion: 'action_required',
                    html_url: 'https://github.com/docling-project/docling-pipelines/actions/runs/1',
                    created_at: '2026-12-29T12:46:45Z',
                    updated_at: '2026-12-29T12:46:45Z',
                  },
                  {
                    id: 2,
                    workflow_id: 202,
                    name: 'CI Pipeline',
                    event: 'pull_request',
                    status: 'completed',
                    conclusion: 'success',
                    html_url: 'https://github.com/docling-project/docling-pipelines/actions/runs/2',
                    created_at: '2026-12-29T13:00:00Z',
                    updated_at: '2026-12-29T13:05:00Z',
                  },
                ],
              }),
              stderr: '',
            }
          }
          return { stdout: '[]', stderr: '' }
        },
      })
      assert.equal(supersededSnap.ciSummary, 'passing')
      assert.equal(supersededSnap.pendingChecks.length, 0)

      // 3. Non-PR event (e.g. push) with action_required is ignored
      const pushEventSnap = await fetchPrStatus('/tmp/repo', prUrl, {
        execFn: async (_file, args) => {
          if (args[0] === 'pr' && args[1] === 'view') {
            return { stdout: JSON.stringify(makePrPayload()), stderr: '' }
          }
          if (args[0] === 'api' && args[1].includes('/actions/runs?head_sha=')) {
            return {
              stdout: JSON.stringify({
                workflow_runs: [
                  {
                    id: 3,
                    workflow_id: 303,
                    name: 'Deploy',
                    event: 'push',
                    status: 'completed',
                    conclusion: 'action_required',
                    html_url: 'https://github.com/docling-project/docling-pipelines/actions/runs/3',
                    created_at: '2026-12-29T12:46:45Z',
                    updated_at: '2026-12-29T12:46:45Z',
                  },
                ],
              }),
              stderr: '',
            }
          }
          return { stdout: '[]', stderr: '' }
        },
      })
      assert.equal(pushEventSnap.ciSummary, 'passing')
      assert.equal(pushEventSnap.pendingChecks.length, 0)

      // 4. Graceful fallback when actions/runs API call fails
      const fallbackSnap = await fetchPrStatus('/tmp/repo', prUrl, {
        execFn: async (_file, args) => {
          if (args[0] === 'pr' && args[1] === 'view') {
            return { stdout: JSON.stringify(makePrPayload()), stderr: '' }
          }
          if (args[0] === 'api' && args[1].includes('/actions/runs?head_sha=')) {
            throw new Error('rate limit exceeded')
          }
          return { stdout: '[]', stderr: '' }
        },
      })
      assert.equal(fallbackSnap.ciSummary, 'passing')
      assert.equal(fallbackSnap.failedChecks.length, 0)
      assert.equal(fallbackSnap.pendingChecks.length, 0)
      assert.equal(fallbackSnap.error, null)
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

        // Poll 3 with a second failing check added while approval is still pending:
        // must NOT post duplicate system message or duplicate pending approval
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
        assert.equal(db.listMessages(project.id, 20, undefined, openPrTask.id).length, 2)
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

    it('detects unaddressed PR comments, filters out current user, and clears via markCommentsSeen', async () => {
      const db = createDb(':memory:')
      const events = []
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'PR with review comments',
        pr_url: 'https://github.com/acme/owlery/pull/205',
      })

      const taskCreatedMs = Date.parse(task.created_at)
      const beforeTaskIso = new Date(taskCreatedMs - 60_000).toISOString()
      const after1Iso = new Date(taskCreatedMs + 60_000).toISOString()
      const after2Iso = new Date(taskCreatedMs + 120_000).toISOString()
      const after3Iso = new Date(taskCreatedMs + 180_000).toISOString()

      let currentComments = [
        {
          id: 'c-old',
          author: 'alice',
          body: 'Comment before task existed',
          createdAt: beforeTaskIso,
          url: 'https://github.com/acme/owlery/pull/205#issuecomment-1',
          kind: 'comment',
        },
        {
          id: 'c-self',
          author: 'MeUser',
          body: 'My own reply',
          createdAt: after2Iso,
          url: 'https://github.com/acme/owlery/pull/205#issuecomment-2',
          kind: 'comment',
        },
        {
          id: 'inline:10',
          author: 'bob',
          body: 'Nit: rename this variable',
          createdAt: after1Iso,
          url: 'https://github.com/acme/owlery/pull/205#discussion_r10',
          kind: 'inline',
        },
        {
          id: 'review:20',
          author: 'carol',
          body: 'Please add a test for edge cases',
          createdAt: after2Iso,
          url: 'https://github.com/acme/owlery/pull/205',
          kind: 'review',
        },
      ]

      const watcher = createPrWatcher({
        db,
        emit: (ev) => events.push(ev),
        getCurrentUserFn: async () => 'meuser',
        fetchPrStatusFn: async () =>
          makeSnapshot({
            url: 'https://github.com/acme/owlery/pull/205',
            number: 205,
            comments: currentComments,
          }),
      })

      try {
        const snap1 = await watcher.refreshTask(task.id)
        assert.ok(snap1)
        assert.equal(snap1.unaddressedCommentCount, 2)
        assert.deepEqual(
          snap1.unaddressedComments.map((c) => c.id),
          ['review:20', 'inline:10'],
        )
        assert.equal(snap1.latestUnaddressedComment?.id, 'review:20')
        assert.equal(snap1.latestUnaddressedComment?.author, 'carol')

        // Mark seen up to after2Iso -> clears both unaddressed comments and emits task.pr_status
        const updatedTask = db.markTaskPrCommentsSeen(task.id, after2Iso)
        assert.equal(updatedTask?.pr_comments_seen_at, after2Iso)

        const eventsBeforeMark = events.length
        const seenSnap = watcher.markCommentsSeen(task.id, after2Iso)
        assert.ok(seenSnap)
        assert.equal(seenSnap.unaddressedCommentCount, 0)
        assert.deepEqual(seenSnap.unaddressedComments, [])
        assert.equal(seenSnap.latestUnaddressedComment, null)
        assert.equal(events.length, eventsBeforeMark + 1)
        assert.equal(events[events.length - 1].type, 'task.pr_status')
        assert.equal(events[events.length - 1].payload.status.unaddressedCommentCount, 0)

        // New comment arrives after seenAt -> detected on next refresh
        currentComments = [
          ...currentComments,
          {
            id: 'c-new',
            author: 'dave',
            body: 'One more thing to check',
            createdAt: after3Iso,
            url: 'https://github.com/acme/owlery/pull/205#issuecomment-3',
            kind: 'comment',
          },
        ]
        const snap2 = await watcher.refreshTask(task.id)
        assert.ok(snap2)
        assert.equal(snap2.unaddressedCommentCount, 1)
        assert.equal(snap2.latestUnaddressedComment?.id, 'c-new')
        assert.equal(snap2.latestUnaddressedComment?.author, 'dave')
      } finally {
        watcher.stop()
        db.close()
      }
    })
  })

  describe('fetchPrStatus combined comments & resolveCurrentGitHubUser', () => {
    it('combines conversation comments, non-empty reviews, and inline review comments sorted newest first', async () => {
      const execFn = async (_file, args) => {
        if (args[0] === 'pr' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              number: 55,
              title: 'Add queue',
              url: 'https://github.com/acme/owlery/pull/55',
              state: 'OPEN',
              isDraft: false,
              mergeable: 'MERGEABLE',
              reviewDecision: null,
              headRefName: 'feat/queue',
              baseRefName: 'main',
              statusCheckRollup: [],
              reviews: [
                {
                  id: 'r1',
                  author: { login: 'alice' },
                  state: 'COMMENTED',
                  body: '',
                  submittedAt: '2026-12-28T10:00:00Z',
                },
                {
                  id: 'r2',
                  author: { login: 'bob' },
                  state: 'CHANGES_REQUESTED',
                  body: 'Fix race condition',
                  submittedAt: '2026-12-28T12:00:00Z',
                },
              ],
              comments: [
                {
                  id: 'c1',
                  author: { login: 'carol' },
                  body: 'Looks promising',
                  createdAt: '2026-12-28T11:00:00Z',
                  url: 'https://github.com/acme/owlery/pull/55#issuecomment-1',
                },
              ],
            }),
            stderr: '',
          }
        }
        if (args[0] === 'api' && args[1] === 'repos/acme/owlery/pulls/55/comments') {
          return {
            stdout: JSON.stringify([
              {
                id: 9001,
                user: { login: 'dave' },
                body: 'Should we guard against null here?',
                created_at: '2026-12-28T13:00:00Z',
                html_url: 'https://github.com/acme/owlery/pull/55#discussion_r9001',
                path: 'server/auth.ts',
                line: 42,
              },
              {
                id: 9002,
                user: { login: 'eve' },
                body: 'Fallback to original_line.',
                created_at: '2026-12-28T12:30:00Z',
                html_url: 'https://github.com/acme/owlery/pull/55#discussion_r9002',
                path: 'server/db.ts',
                line: null,
                original_line: 17,
              },
            ]),
            stderr: '',
          }
        }
        throw new Error(`Unexpected gh args: ${args.join(' ')}`)
      }

      const snap = await fetchPrStatus('/tmp/repo', 'https://github.com/acme/owlery/pull/55', {
        execFn,
      })

      assert.equal(snap.comments.length, 4)
      assert.deepEqual(
        snap.comments.map((c) => ({
          id: c.id,
          kind: c.kind,
          author: c.author,
          path: c.path ?? null,
          line: c.line ?? null,
        })),
        [
          { id: 'inline:9001', kind: 'inline', author: 'dave', path: 'server/auth.ts', line: 42 },
          { id: 'inline:9002', kind: 'inline', author: 'eve', path: 'server/db.ts', line: 17 },
          { id: 'review:r2', kind: 'review', author: 'bob', path: null, line: null },
          { id: 'c1', kind: 'comment', author: 'carol', path: null, line: null },
        ],
      )
    })

    it('falls back cleanly when inline comments gh api fails and resolves current user gracefully', async () => {
      const execFn = async (_file, args) => {
        if (args[0] === 'pr' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              number: 56,
              title: 'Fallback test',
              url: 'https://github.com/acme/owlery/pull/56',
              state: 'OPEN',
              isDraft: false,
              mergeable: null,
              reviewDecision: null,
              headRefName: 'feat/fallback',
              baseRefName: 'main',
              statusCheckRollup: [],
              reviews: [],
              comments: [
                {
                  id: 'c1',
                  author: { login: 'alice' },
                  body: 'Hello',
                  createdAt: '2026-12-28T11:00:00Z',
                  url: null,
                },
              ],
            }),
            stderr: '',
          }
        }
        throw new Error('gh api failed')
      }

      const snap = await fetchPrStatus('/tmp/repo', 'https://github.com/acme/owlery/pull/56', {
        execFn,
      })
      assert.equal(snap.comments.length, 1)
      assert.equal(snap.comments[0].kind, 'comment')

      const okUser = await resolveCurrentGitHubUser({
        execFn: async () => ({ stdout: 'octocat\n', stderr: '' }),
      })
      assert.equal(okUser, 'octocat')

      const failedUser = await resolveCurrentGitHubUser({
        execFn: async () => {
          throw new Error('not logged in')
        },
      })
      assert.equal(failedUser, null)
    })
  })

  describe('createGitHubQueueWatcher', () => {
    it('caches fresh snapshots, supports force refresh, deduplicates concurrent fetches, and emits on change', async () => {
      const db = createDb(':memory:')
      const events = []
      const project = db.createProject({
        name: 'Owlery',
        path: '/tmp/owlery',
        github_issues_repo: 'acme/central-issues',
      })

      let issueCalls = 0
      let prCalls = 0
      let lastIssueOpts = null
      const seenPrFilters = []
      let currentIssues = [
        {
          number: 10,
          title: 'Fix bug',
          body: 'Details',
          url: 'https://github.com/acme/central-issues/issues/10',
          state: 'OPEN',
          author: 'alice',
          labels: ['bug'],
          updatedAt: '2026-12-28T10:00:00Z',
        },
      ]
      let currentPrs = [
        {
          number: 20,
          title: 'Review me',
          body: 'PR details',
          url: 'https://github.com/acme/owlery/pull/20',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/x',
          baseRefName: 'main',
          author: 'bob',
          reviewDecision: null,
          updatedAt: '2026-12-28T11:00:00Z',
        },
      ]
      let currentMyPrs = [
        {
          number: 30,
          title: 'My own PR',
          body: 'Own PR details',
          url: 'https://github.com/acme/owlery/pull/30',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/mine',
          baseRefName: 'main',
          author: 'me',
          reviewDecision: null,
          updatedAt: '2026-12-28T11:30:00Z',
          ciSummary: 'passing',
          failedCheckCount: 0,
          pendingCheckCount: 0,
          mergeable: 'MERGEABLE',
        },
      ]

      const watcher = createGitHubQueueWatcher({
        db,
        emit: (ev) => events.push(ev),
        pollIntervalMs: 120_000,
        isGhAvailableFn: async () => true,
        listIssuesFn: async (_repoPath, opts) => {
          issueCalls += 1
          lastIssueOpts = opts
          return currentIssues
        },
        listPrsFn: async (_repoPath, opts) => {
          prCalls += 1
          seenPrFilters.push(opts.filter)
          return opts.filter === 'mine' ? currentMyPrs : currentPrs
        },
      })

      try {
        // Concurrent getQueue calls deduplicate into 1 fetch
        const [q1, q2] = await Promise.all([
          watcher.getQueue(project.id),
          watcher.getQueue(project.id),
        ])
        assert.ok(q1)
        assert.deepEqual(q1, q2)
        assert.equal(issueCalls, 1)
        assert.equal(prCalls, 2)
        assert.equal(lastIssueOpts?.assignee, '@me')
        assert.equal(lastIssueOpts?.repo, 'acme/central-issues')
        assert.deepEqual(seenPrFilters.slice(0, 2), ['review-requested', 'mine'])
        assert.equal(q1.available, true)
        assert.equal(q1.issues.length, 1)
        assert.equal(q1.prs.length, 1)
        assert.equal(q1.myPrs.length, 1)
        assert.equal(q1.myPrs[0].number, 30)
        assert.equal(q1.repo, 'acme/central-issues')
        assert.equal(events.filter((e) => e.type === 'github.queue_updated').length, 1)

        // Fresh cache hit: no new fetch or SSE event
        const qCached = await watcher.getQueue(project.id)
        assert.equal(qCached?.syncedAt, q1.syncedAt)
        assert.equal(issueCalls, 1)
        assert.equal(prCalls, 2)
        assert.equal(events.filter((e) => e.type === 'github.queue_updated').length, 1)

        // Force refresh: refetches and emits even when unchanged
        const qForced = await watcher.getQueue(project.id, { force: true })
        assert.ok(qForced)
        assert.equal(issueCalls, 2)
        assert.equal(prCalls, 4)
        assert.equal(events.filter((e) => e.type === 'github.queue_updated').length, 2)

        // pollAll with unchanged items: fetches, does NOT emit
        await watcher.pollAll()
        assert.equal(issueCalls, 3)
        assert.equal(prCalls, 6)
        assert.equal(events.filter((e) => e.type === 'github.queue_updated').length, 2)

        // pollAll with changed items: emits github.queue_updated
        currentIssues = [
          ...currentIssues,
          {
            number: 11,
            title: 'Second issue',
            body: '',
            url: 'https://github.com/acme/central-issues/issues/11',
            state: 'OPEN',
            author: 'carol',
            labels: [],
            updatedAt: '2026-12-28T12:00:00Z',
          },
        ]
        await watcher.pollAll()
        assert.equal(issueCalls, 4)
        assert.equal(events.filter((e) => e.type === 'github.queue_updated').length, 3)
        assert.equal(watcher.getCachedQueue(project.id)?.issues.length, 2)
      } finally {
        watcher.stop()
        db.close()
      }
    })

    it('surfaces errors if myPrs fails while issues and review-requested PRs succeed, and fingerprints myPrs changes', async () => {
      const db = createDb(':memory:')
      const events = []
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })

      let failMyPrs = true
      let currentMyPrs = [
        {
          number: 51,
          title: 'Initial my PR',
          body: '',
          url: 'https://github.com/acme/owlery/pull/51',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/my-pr',
          baseRefName: 'main',
          author: 'me',
          reviewDecision: null,
          updatedAt: '2026-12-28T11:00:00Z',
          ciSummary: 'pending',
          failedCheckCount: 0,
          pendingCheckCount: 1,
          mergeable: 'MERGEABLE',
        },
      ]

      const watcher = createGitHubQueueWatcher({
        db,
        emit: (ev) => events.push(ev),
        isGhAvailableFn: async () => true,
        listIssuesFn: async () => [
          {
            number: 1,
            title: 'Issue 1',
            body: '',
            url: 'https://github.com/acme/owlery/issues/1',
            state: 'OPEN',
            author: 'alice',
            labels: [],
            updatedAt: '2026-12-28T10:00:00Z',
          },
        ],
        listPrsFn: async (_path, opts) => {
          if (opts.filter === 'mine') {
            if (failMyPrs) {
              const err = new Error('my PRs fetch failed')
              err.stderr = 'gh: rate limit exceeded for mine'
              throw err
            }
            return currentMyPrs
          }
          return [
            {
              number: 2,
              title: 'Review PR',
              body: '',
              url: 'https://github.com/acme/owlery/pull/2',
              state: 'OPEN',
              isDraft: false,
              headRefName: 'feat/review',
              baseRefName: 'main',
              author: 'bob',
              reviewDecision: null,
              updatedAt: '2026-12-28T10:30:00Z',
            },
          ]
        },
      })

      try {
        // 1. myPrs fails while issues & review-requested PRs succeed
        const q1 = await watcher.getQueue(project.id)
        assert.ok(q1)
        assert.equal(q1.available, true)
        assert.equal(q1.issues.length, 1)
        assert.equal(q1.prs.length, 1)
        assert.deepEqual(q1.myPrs, [])
        assert.equal(q1.error, 'gh: rate limit exceeded for mine')
        assert.equal(events.filter((e) => e.type === 'github.queue_updated').length, 1)

        // 2. myPrs recovers -> fingerprint changes -> emits update
        failMyPrs = false
        await watcher.pollAll()
        assert.equal(events.filter((e) => e.type === 'github.queue_updated').length, 2)
        const q2 = watcher.getCachedQueue(project.id)
        assert.equal(q2?.error, null)
        assert.equal(q2?.myPrs.length, 1)
        assert.equal(q2?.myPrs[0].ciSummary, 'pending')

        // 3. Unchanged myPrs -> pollAll does NOT emit
        await watcher.pollAll()
        assert.equal(events.filter((e) => e.type === 'github.queue_updated').length, 2)

        // 4. myPrs CI summary changes -> fingerprint detects change and emits
        currentMyPrs = [
          {
            ...currentMyPrs[0],
            ciSummary: 'failing',
            failedCheckCount: 1,
            pendingCheckCount: 0,
          },
        ]
        await watcher.pollAll()
        assert.equal(events.filter((e) => e.type === 'github.queue_updated').length, 3)
        assert.equal(watcher.getCachedQueue(project.id)?.myPrs[0].ciSummary, 'failing')
        assert.equal(watcher.getCachedQueue(project.id)?.myPrs[0].failedCheckCount, 1)
      } finally {
        watcher.stop()
        db.close()
      }
    })

    it('handles unavailable gh gracefully and skips unavailable projects during background pollAll', async () => {
      const db = createDb(':memory:')
      const events = []
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })

      let availCalls = 0
      let listCalls = 0
      const watcher = createGitHubQueueWatcher({
        db,
        emit: (ev) => events.push(ev),
        isGhAvailableFn: async () => {
          availCalls += 1
          return false
        },
        listIssuesFn: async () => {
          listCalls += 1
          return []
        },
        listPrsFn: async () => {
          listCalls += 1
          return []
        },
      })

      try {
        const snap = await watcher.getQueue(project.id)
        assert.ok(snap)
        assert.equal(snap.available, false)
        assert.deepEqual(snap.issues, [])
        assert.deepEqual(snap.prs, [])
        assert.deepEqual(snap.myPrs, [])
        assert.equal(snap.syncedAt, null)
        assert.equal(snap.error, null)
        assert.equal(availCalls, 1)
        assert.equal(listCalls, 0)

        // Background pollAll should skip projects cached as available: false
        await watcher.pollAll()
        assert.equal(availCalls, 1)
        assert.equal(listCalls, 0)
      } finally {
        watcher.stop()
        db.close()
      }
    })

    it('passes project.github_queue_limit (default 50) to issue/PR fetchers and invalidates cache on change', async () => {
      const db = createDb(':memory:')
      const events = []
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })

      const seenIssueLimits = []
      const seenPrLimits = []
      const watcher = createGitHubQueueWatcher({
        db,
        emit: (ev) => events.push(ev),
        cacheTtlMs: 60_000,
        isGhAvailableFn: async () => true,
        listIssuesFn: async (_path, opts) => {
          seenIssueLimits.push(opts.limit)
          return []
        },
        listPrsFn: async (_path, opts) => {
          seenPrLimits.push(opts.limit)
          return []
        },
      })

      try {
        // Default limit when github_queue_limit is null -> 50
        await watcher.getQueue(project.id)
        assert.deepEqual(seenIssueLimits, [50])
        assert.deepEqual(seenPrLimits, [50, 50])

        // Update project limit to 125 -> cache miss automatically refetches with 125
        db.updateProject(project.id, { github_queue_limit: 125 })
        await watcher.getQueue(project.id)
        assert.deepEqual(seenIssueLimits, [50, 125])
        assert.deepEqual(seenPrLimits, [50, 50, 125, 125])

        // invalidateProject clears cache so next getQueue refetches even with same limit
        watcher.invalidateProject(project.id)
        assert.equal(watcher.getCachedQueue(project.id), null)
        await watcher.getQueue(project.id)
        assert.deepEqual(seenIssueLimits, [50, 125, 125])
        assert.deepEqual(seenPrLimits, [50, 50, 125, 125, 125, 125])
      } finally {
        watcher.stop()
        db.close()
      }
    })
  })

  describe('inline review comments in Changes requested briefs', () => {
    it('includes path:line inline comments in brief and nextPrompt and caps at 15 items', async () => {
      const db = createDb(':memory:')
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'PR with inline threads',
        pr_url: 'https://github.com/acme/owlery/pull/88',
      })
      const afterIso = new Date(Date.parse(task.created_at) + 60_000).toISOString()

      const inlineItems = Array.from({ length: 17 }, (_, i) => ({
        id: `inline:${i + 1}`,
        author: `rev${i + 1}`,
        body: `Inline fix ${i + 1}`,
        createdAt: afterIso,
        url: `https://github.com/acme/owlery/pull/88#discussion_r${i + 1}`,
        kind: 'inline',
        path: i === 1 ? 'src/only-path.ts' : i === 2 ? null : `src/file${i + 1}.ts`,
        line: i === 1 ? null : i === 2 ? 99 : i + 10,
      }))

      const watcher = createPrWatcher({
        db,
        emit: () => {},
        getCurrentUserFn: async () => 'meuser',
        fetchPrStatusFn: async () =>
          makeSnapshot({
            url: 'https://github.com/acme/owlery/pull/88',
            number: 88,
            reviewDecision: 'CHANGES_REQUESTED',
            reviews: [
              {
                id: 'rev-88',
                author: 'lead',
                state: 'CHANGES_REQUESTED',
                body: 'Please address inline comments.',
                submittedAt: afterIso,
              },
            ],
            comments: inlineItems,
          }),
      })

      try {
        await watcher.refreshTask(task.id)
        const approvals = db.listApprovals(project.id, 'pending')
        assert.equal(approvals.length, 1)
        const { brief, next_prompt } = approvals[0]

        for (const text of [brief, next_prompt]) {
          assert.match(text, /Inline review comments:/)
          assert.match(text, /- `src\/file1\.ts:10` \(@rev1\): Inline fix 1/)
          assert.match(text, /- `src\/only-path\.ts` \(@rev2\): Inline fix 2/)
          assert.match(text, /- `line 99` \(@rev3\): Inline fix 3/)
          assert.match(text, /Inline fix 15/)
          assert.doesNotMatch(text, /Inline fix 16/)
          assert.doesNotMatch(text, /Inline fix 17/)
        }
      } finally {
        watcher.stop()
        db.close()
      }
    })
  })

  describe('settled CI failure deferral', () => {
    it('defers CI failure alerts while checks are pending and emits one consolidated alert once settled, without blocking CHANGES_REQUESTED', async () => {
      const db = createDb(':memory:')
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'Deferred CI test',
        pr_url: 'https://github.com/acme/owlery/pull/91',
      })

      let currentSnapshot = makeSnapshot({
        url: 'https://github.com/acme/owlery/pull/91',
        number: 91,
        ciSummary: 'failing',
        failedChecks: [
          {
            name: 'lint',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            detailsUrl: 'https://github.com/acme/owlery/runs/1',
          },
        ],
        pendingChecks: [
          { name: 'build', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null },
        ],
      })

      const watcher = createPrWatcher({
        db,
        emit: () => {},
        fetchPrStatusFn: async () => currentSnapshot,
      })

      try {
        // Poll 1: lint failed, build still pending -> no CI alert yet
        await watcher.refreshTask(task.id)
        assert.equal(db.listApprovals(project.id, 'pending').length, 0)
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 0)

        // Poll 2: unit-tests also fails, build still pending, AND CHANGES_REQUESTED arrives -> CR fires, CI still deferred
        currentSnapshot = makeSnapshot({
          url: 'https://github.com/acme/owlery/pull/91',
          number: 91,
          ciSummary: 'failing',
          reviewDecision: 'CHANGES_REQUESTED',
          reviews: [
            {
              id: 'r-91',
              author: 'alice',
              state: 'CHANGES_REQUESTED',
              body: 'Fix naming.',
              submittedAt: '2026-12-28T18:00:00Z',
            },
          ],
          failedChecks: [
            {
              name: 'lint',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              detailsUrl: 'https://github.com/acme/owlery/runs/1',
            },
            {
              name: 'unit-tests',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              detailsUrl: 'https://github.com/acme/owlery/runs/2',
            },
          ],
          pendingChecks: [
            { name: 'build', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null },
          ],
        })
        await watcher.refreshTask(task.id)
        const midApprovals = db.listApprovals(project.id, 'pending')
        assert.equal(midApprovals.length, 1)
        assert.equal(midApprovals[0].title, 'Changes requested on PR #91')

        // Poll 3: build finishes -> ONE consolidated CI failure alert covering lint and unit-tests (and CR not duplicated)
        currentSnapshot = makeSnapshot({
          ...currentSnapshot,
          pendingChecks: [],
        })
        await watcher.refreshTask(task.id)
        const finalApprovals = db.listApprovals(project.id, 'pending')
        assert.equal(finalApprovals.length, 2)
        const ciApproval = finalApprovals.find((a) => a.title === 'CI failed on PR #91')
        assert.ok(ciApproval)
        assert.match(ciApproval.next_prompt, /lint/)
        assert.match(ciApproval.next_prompt, /unit-tests/)

        const ciMsgs = db
          .listMessages(project.id, 20, undefined, task.id)
          .filter((m) => m.body.startsWith('CI failed on PR #91:'))
        assert.equal(ciMsgs.length, 1)
        assert.match(ciMsgs[0].body, /lint, unit-tests/)
      } finally {
        watcher.stop()
        db.close()
      }
    })

    it('does not defer real CI failure alerts when the only pending check is ACTION_REQUIRED', async () => {
      const db = createDb(':memory:')
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'Fork PR DCO failure test',
        pr_url: 'https://github.com/acme/owlery/pull/1066',
      })

      const watcher = createPrWatcher({
        db,
        emit: () => {},
        fetchPrStatusFn: async () =>
          makeSnapshot({
            url: 'https://github.com/acme/owlery/pull/1066',
            number: 1066,
            ciSummary: 'failing',
            failedChecks: [
              { name: 'DCO', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null },
            ],
            pendingChecks: [
              {
                name: 'CI Pipeline',
                status: 'ACTION_REQUIRED',
                conclusion: null,
                detailsUrl: 'https://github.com/acme/owlery/actions/runs/52523687092',
              },
            ],
          }),
      })

      try {
        await watcher.refreshTask(task.id)
        const approvals = db.listApprovals(project.id, 'pending')
        assert.equal(approvals.length, 1)
        assert.equal(approvals[0].title, 'CI failed on PR #1066')
        assert.match(approvals[0].next_prompt, /DCO/)
      } finally {
        watcher.stop()
        db.close()
      }
    })

    it('defers CI failure alerts while isTaskWorkerActiveFn returns true and fires once idle', async () => {
      const db = createDb(':memory:')
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'Worker active CI test',
        pr_url: 'https://github.com/acme/owlery/pull/92',
      })

      let workerActive = true
      const snap = makeSnapshot({
        url: 'https://github.com/acme/owlery/pull/92',
        number: 92,
        ciSummary: 'failing',
        failedChecks: [
          { name: 'typecheck', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null },
        ],
        pendingChecks: [],
      })

      const watcher = createPrWatcher({
        db,
        emit: () => {},
        isTaskWorkerActiveFn: (id) => id === task.id && workerActive,
        fetchPrStatusFn: async () => snap,
      })

      try {
        await watcher.refreshTask(task.id)
        assert.equal(db.listApprovals(project.id, 'pending').length, 0)

        // Calling markCommentsSeen while deferred must not swallow the pending CI alert
        watcher.markCommentsSeen(task.id, new Date().toISOString())
        assert.equal(db.listApprovals(project.id, 'pending').length, 0)

        workerActive = false
        await watcher.refreshTask(task.id)
        const approvals = db.listApprovals(project.id, 'pending')
        assert.equal(approvals.length, 1)
        assert.equal(approvals[0].title, 'CI failed on PR #92')
      } finally {
        watcher.stop()
        db.close()
      }
    })
  })

  describe('PrWatcher restart persistence & deduplication', () => {
    it('does not re-notify CHANGES_REQUESTED across restart after approval/rejection, but notifies for a newer review', async () => {
      const db = createDb(':memory:')
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'PR #448 restart test',
        pr_url: 'https://github.com/acme/owlery/pull/448',
      })

      let currentSnapshot = makeSnapshot({
        url: 'https://github.com/acme/owlery/pull/448',
        number: 448,
        reviewDecision: 'CHANGES_REQUESTED',
        reviews: [
          {
            id: 'rev-1',
            author: 'alice',
            state: 'CHANGES_REQUESTED',
            body: 'Initial requested change.',
            submittedAt: '2026-12-30T05:00:00.000Z',
          },
        ],
      })

      const watcher1 = createPrWatcher({
        db,
        emit: () => {},
        fetchPrStatusFn: async () => currentSnapshot,
      })

      const watcher2 = createPrWatcher({
        db,
        emit: () => {},
        fetchPrStatusFn: async () => currentSnapshot,
      })

      try {
        await watcher1.refreshTask(task.id)
        const persisted1 = JSON.parse(db.getTask(task.id)?.pr_watcher_state_json ?? 'null')
        assert.equal(persisted1?.latestChangesRequestedReviewId, 'rev-1')
        assert.equal(persisted1?.reviewDecision, 'CHANGES_REQUESTED')

        const approvals1 = db.listApprovals(project.id, 'pending')
        assert.equal(approvals1.length, 1)
        assert.equal(approvals1[0].title, 'Changes requested on PR #448')
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 2)

        // User rejects/approves the approval before server restart
        db.decideApproval(approvals1[0].id, {
          status: 'rejected',
          decision_note: 'Handled manually',
        })
        assert.equal(db.listApprovals(project.id, 'pending').length, 0)

        // Simulate restart: new watcher with empty in-memory fingerprints polls same PR & review ID
        watcher1.stop()
        await watcher2.refreshTask(task.id)
        assert.equal(db.listApprovals(project.id).length, 1)
        assert.equal(db.listApprovals(project.id, 'pending').length, 0)
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 2)

        // A genuinely newer CHANGES_REQUESTED review DOES trigger a new approval and system message
        currentSnapshot = makeSnapshot({
          url: 'https://github.com/acme/owlery/pull/448',
          number: 448,
          reviewDecision: 'CHANGES_REQUESTED',
          reviews: [
            ...currentSnapshot.reviews,
            {
              id: 'rev-2',
              author: 'alice',
              state: 'CHANGES_REQUESTED',
              body: 'One more fix needed.',
              submittedAt: '2026-12-30T06:00:00.000Z',
            },
          ],
        })
        await watcher2.refreshTask(task.id)
        assert.equal(db.listApprovals(project.id, 'pending').length, 1)
        assert.equal(db.listApprovals(project.id).length, 2)
        const msgsAfterRev2 = db.listMessages(project.id, 20, undefined, task.id)
        assert.equal(msgsAfterRev2.length, 4)
        assert.match(msgsAfterRev2[2].body, /Changes requested on PR #448.*One more fix needed/)
        assert.match(
          msgsAfterRev2[3].body,
          /Needs your approval: \*\*Changes requested on PR #448\*\*/,
        )
        const persisted2 = JSON.parse(db.getTask(task.id)?.pr_watcher_state_json ?? 'null')
        assert.equal(persisted2?.latestChangesRequestedReviewId, 'rev-2')
      } finally {
        watcher1.stop()
        watcher2.stop()
        db.close()
      }
    })

    it('does not re-notify CI failure across restart after approval/dismissal', async () => {
      const db = createDb(':memory:')
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'PR CI restart test',
        pr_url: 'https://github.com/acme/owlery/pull/449',
      })

      const failingSnapshot = makeSnapshot({
        url: 'https://github.com/acme/owlery/pull/449',
        number: 449,
        ciSummary: 'failing',
        failedChecks: [
          {
            name: 'unit-tests',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            detailsUrl: 'https://github.com/acme/owlery/runs/449',
          },
        ],
      })

      const watcher1 = createPrWatcher({
        db,
        emit: () => {},
        fetchPrStatusFn: async () => failingSnapshot,
      })
      const watcher2 = createPrWatcher({
        db,
        emit: () => {},
        fetchPrStatusFn: async () => failingSnapshot,
      })

      try {
        await watcher1.refreshTask(task.id)
        const approvals1 = db.listApprovals(project.id, 'pending')
        assert.equal(approvals1.length, 1)
        assert.equal(approvals1[0].title, 'CI failed on PR #449')
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 2)

        const persisted = JSON.parse(db.getTask(task.id)?.pr_watcher_state_json ?? 'null')
        assert.equal(persisted?.failedKey, 'unit-tests')

        db.decideApproval(approvals1[0].id, {
          status: 'approved',
          decision_note: 'Fixing now',
        })
        watcher1.stop()

        await watcher2.refreshTask(task.id)
        assert.equal(db.listApprovals(project.id).length, 1)
        assert.equal(db.listApprovals(project.id, 'pending').length, 0)
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 2)
      } finally {
        watcher1.stop()
        watcher2.stop()
        db.close()
      }
    })

    it('suppresses re-notification on legacy DB upgrade when existing CHANGES_REQUESTED approval post-dates review.submittedAt and persists fingerprint', async () => {
      const db = createDb(':memory:')
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'Legacy upgrade PR task',
        pr_url: 'https://github.com/acme/owlery/pull/450',
      })
      assert.equal(task.pr_watcher_state_json, null)

      // Existing decided approval created AFTER review.submittedAt (2020 is safely before now)
      const oldApproval = db.createApproval({
        project_id: project.id,
        task_id: task.id,
        agent_id: null,
        agent_name: 'github',
        title: 'Changes requested on PR #450',
        brief: 'Already handled before upgrade',
        next_agent: 'builder',
        next_prompt: 'Already handled',
      })
      db.decideApproval(oldApproval.id, {
        status: 'rejected',
        decision_note: 'Already handled',
      })

      let currentSnapshot = makeSnapshot({
        url: 'https://github.com/acme/owlery/pull/450',
        number: 450,
        reviewDecision: 'CHANGES_REQUESTED',
        reviews: [
          {
            id: 'rev-legacy',
            author: 'reviewer',
            state: 'CHANGES_REQUESTED',
            body: 'Old review already handled.',
            submittedAt: '2020-01-01T00:00:00.000Z',
          },
        ],
      })

      const watcher = createPrWatcher({
        db,
        emit: () => {},
        fetchPrStatusFn: async () => currentSnapshot,
      })

      try {
        await watcher.refreshTask(task.id)
        assert.equal(db.listApprovals(project.id).length, 1)
        assert.equal(db.listApprovals(project.id, 'pending').length, 0)
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 0)

        // Fingerprint must now be persisted so future new reviews DO trigger
        const persisted = JSON.parse(db.getTask(task.id)?.pr_watcher_state_json ?? 'null')
        assert.equal(persisted?.latestChangesRequestedReviewId, 'rev-legacy')

        // Newer review arriving after upgrade triggers normally
        currentSnapshot = makeSnapshot({
          url: 'https://github.com/acme/owlery/pull/450',
          number: 450,
          reviewDecision: 'CHANGES_REQUESTED',
          reviews: [
            ...currentSnapshot.reviews,
            {
              id: 'rev-after-upgrade',
              author: 'reviewer',
              state: 'CHANGES_REQUESTED',
              body: 'New review after upgrade.',
              submittedAt: '2099-01-01T00:00:00.000Z',
            },
          ],
        })
        await watcher.refreshTask(task.id)
        assert.equal(db.listApprovals(project.id, 'pending').length, 1)
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 2)
      } finally {
        watcher.stop()
        db.close()
      }
    })

    it('does not post duplicate system messages when a pending approval already exists for CI failed or CHANGES_REQUESTED', async () => {
      const db = createDb(':memory:')
      const project = db.createProject({ name: 'Owlery', path: '/tmp/owlery' })
      const task = db.createTask({
        project_id: project.id,
        title: 'Pending approval dedupe test',
        pr_url: 'https://github.com/acme/owlery/pull/451',
      })

      // Pre-seed pending approvals for both titles with null pr_watcher_state_json
      db.createApproval({
        project_id: project.id,
        task_id: task.id,
        agent_id: null,
        agent_name: 'github',
        title: 'CI failed on PR #451',
        brief: 'Existing pending CI approval',
        next_agent: 'builder',
        next_prompt: 'Fix CI',
      })
      db.createApproval({
        project_id: project.id,
        task_id: task.id,
        agent_id: null,
        agent_name: 'github',
        title: 'Changes requested on PR #451',
        brief: 'Existing pending CR approval',
        next_agent: 'builder',
        next_prompt: 'Fix review',
      })

      const watcher = createPrWatcher({
        db,
        emit: () => {},
        fetchPrStatusFn: async () =>
          makeSnapshot({
            url: 'https://github.com/acme/owlery/pull/451',
            number: 451,
            ciSummary: 'failing',
            failedChecks: [
              { name: 'build', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null },
            ],
            reviewDecision: 'CHANGES_REQUESTED',
            reviews: [
              {
                id: 'rev-451',
                author: 'bob',
                state: 'CHANGES_REQUESTED',
                body: 'Please revise.',
                submittedAt: '2099-01-01T00:00:00.000Z',
              },
            ],
          }),
      })

      try {
        await watcher.refreshTask(task.id)
        assert.equal(db.listApprovals(project.id, 'pending').length, 2)
        assert.equal(db.listMessages(project.id, 20, undefined, task.id).length, 0)
      } finally {
        watcher.stop()
        db.close()
      }
    })
  })

  describe('findLinkedPrForIssue', () => {
    it('returns null for invalid issue numbers and finds most recently updated matching PR', async () => {
      const calls = []
      const prs = [
        {
          number: 10,
          title: 'Unrelated #4470',
          body: 'See https://github.com/acme/owlery/issues/4471',
          url: 'https://github.com/acme/owlery/pull/10',
          state: 'OPEN',
          isDraft: false,
          headRefName: '1447-other',
          baseRefName: 'main',
          author: { login: 'a' },
          reviewDecision: null,
          updatedAt: '2026-12-29T12:00:00Z',
        },
        {
          number: 11,
          title: 'Older fix for #447',
          body: '',
          url: 'https://github.com/acme/owlery/pull/11',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/older',
          baseRefName: 'main',
          author: { login: 'b' },
          reviewDecision: null,
          updatedAt: '2026-12-28T10:00:00Z',
        },
        {
          number: 12,
          title: 'Branch match PR',
          body: '',
          url: 'https://github.com/acme/owlery/pull/12',
          state: 'OPEN',
          isDraft: false,
          headRefName: '447-feat-linked-pr',
          baseRefName: 'main',
          author: { login: 'c' },
          reviewDecision: null,
          updatedAt: '2026-12-29T10:00:00Z',
        },
        {
          number: 13,
          title: 'URL match PR',
          body: 'Closes https://github.com/acme/owlery/issues/447',
          url: 'https://github.com/acme/owlery/pull/13',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/url-ref',
          baseRefName: 'main',
          author: { login: 'd' },
          reviewDecision: null,
          updatedAt: '2026-12-29T11:00:00Z',
        },
      ]

      const execFn = async (_file, args) => {
        calls.push(args)
        return { stdout: JSON.stringify(prs), stderr: '' }
      }

      assert.equal(await findLinkedPrForIssue('/tmp/repo', 0, { execFn }), null)
      assert.equal(await findLinkedPrForIssue('/tmp/repo', -5, { execFn }), null)
      assert.equal(calls.length, 0)

      const found = await findLinkedPrForIssue('/tmp/repo', 447, { execFn })
      assert.equal(found?.number, 13)
      assert.ok(calls[0].includes('--state'))
      assert.ok(calls[0].includes('open'))
      assert.ok(!calls[0].includes('--author'))
      assert.ok(!calls[0].includes('--search'))

      const notFound = await findLinkedPrForIssue('/tmp/repo', 999, { execFn })
      assert.equal(notFound, null)
    })
  })

  describe('extractPrRefFromText', () => {
    it('extracts direct PR URLs and falls back to repoUrlHint for prose PR references', () => {
      assert.equal(
        extractPrRefFromText('See https://github.com/acme/owlery/pull/123.'),
        'https://github.com/acme/owlery/pull/123',
      )
      assert.equal(
        extractPrRefFromText('Check (https://ghe.internal/org/repo/pull/77) for details'),
        'https://ghe.internal/org/repo/pull/77',
      )
      assert.equal(
        extractPrRefFromText(
          'Fixed in PR #456 earlier.',
          'https://github.com/acme/owlery/issues/10',
        ),
        'https://github.com/acme/owlery/pull/456',
      )
      assert.equal(
        extractPrRefFromText(
          'Follow-up to pull request #789',
          'https://github.com/acme/owlery/pull/12',
        ),
        'https://github.com/acme/owlery/pull/789',
      )
      assert.equal(extractPrRefFromText('Fixed in PR #456 earlier.'), null)
      assert.equal(
        extractPrRefFromText('No PR mentioned here', 'https://github.com/acme/owlery/issues/10'),
        null,
      )
    })
  })

  describe('createPrWatcher notifications', () => {
    it('emits deduplicated notifications for merged, closed, CI failed, changes requested, and new comments', async () => {
      const db = createDb(':memory:')
      try {
        const project = db.createProject({ name: 'NotifRepo', path: '/tmp/notif-repo' })
        const taskMerged = db.createTask({
          project_id: project.id,
          title: 'PR Merged Task',
          pr_url: 'https://github.com/acme/repo/pull/10',
          created_at: '2026-01-01T00:00:00Z',
        })
        const taskClosed = db.createTask({
          project_id: project.id,
          title: 'PR Closed Task',
          pr_url: 'https://github.com/acme/repo/pull/11',
          created_at: '2026-01-01T00:00:00Z',
        })
        const taskActive = db.createTask({
          project_id: project.id,
          title: 'PR Active Task',
          pr_url: 'https://github.com/acme/repo/pull/12',
          created_at: '2026-01-01T00:00:00Z',
        })

        const emitted = []
        const snapshots = new Map()
        const baseSnap = (overrides) => ({
          url: 'https://github.com/acme/repo/pull/10',
          number: 10,
          title: 'Test PR',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: null,
          headRefName: 'feat/test',
          baseRefName: 'main',
          ciSummary: 'passing',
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
          error: null,
          ...overrides,
        })

        snapshots.set(
          taskMerged.pr_url,
          baseSnap({ url: taskMerged.pr_url, number: 10, state: 'MERGED' }),
        )
        snapshots.set(
          taskClosed.pr_url,
          baseSnap({ url: taskClosed.pr_url, number: 11, state: 'CLOSED' }),
        )
        snapshots.set(
          taskActive.pr_url,
          baseSnap({
            url: taskActive.pr_url,
            number: 12,
            state: 'OPEN',
            ciSummary: 'failing',
            failedChecks: [{ name: 'ci/tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null }],
            reviewDecision: 'CHANGES_REQUESTED',
            reviews: [
              {
                id: 'rev-1',
                author: 'reviewer1',
                state: 'CHANGES_REQUESTED',
                body: 'Please add error handling',
                submittedAt: '2026-12-29T10:00:00Z',
                url: null,
              },
            ],
            comments: [
              {
                id: 'c-1',
                kind: 'issue',
                author: 'reviewer1',
                body: 'Can you clarify this?',
                createdAt: new Date(Date.now() + 60_000).toISOString(),
                url: null,
              },
            ],
          }),
        )

        const watcher = createPrWatcher({
          db,
          emit: (ev) => emitted.push(ev),
          getCurrentUserFn: async () => 'me',
          fetchPrStatusFn: async (_repoPath, prUrl) => snapshots.get(prUrl),
        })

        await watcher.pollAll()
        // Poll a second time with identical state — must not duplicate notifications
        await watcher.pollAll()

        const notifs = db.listNotifications()
        const kinds = new Set(notifs.map((n) => n.kind))
        assert.ok(kinds.has('pr_merged'))
        assert.ok(kinds.has('pr_closed'))
        assert.ok(kinds.has('pr_ci_failed'))
        assert.ok(kinds.has('pr_changes_requested'))
        assert.ok(kinds.has('pr_comment'))
        assert.equal(notifs.length, 5)

        const notifEvents = emitted.filter((e) => e.type === 'notification.created')
        assert.equal(notifEvents.length, 5)
      } finally {
        db.close()
      }
    })
  })

  describe('external PR read-only handling', () => {
    it('fetchPrStatus requests author field and parses snapshot.author', async () => {
      const prUrl = 'https://github.com/acme/repo/pull/850'
      let capturedArgs = null
      const snap = await fetchPrStatus('/tmp/repo', prUrl, {
        execFn: async (_file, args) => {
          if (args[0] === 'pr' && args[1] === 'view') {
            capturedArgs = args
            return {
              stdout: JSON.stringify({
                number: 850,
                title: 'External PR',
                url: prUrl,
                state: 'OPEN',
                isDraft: false,
                mergeable: 'MERGEABLE',
                reviewDecision: 'CHANGES_REQUESTED',
                headRefName: 'fix/ext',
                baseRefName: 'main',
                author: { login: 'contributor' },
                statusCheckRollup: [],
                reviews: [],
                comments: [],
              }),
              stderr: '',
            }
          }
          return { stdout: '[]', stderr: '' }
        },
      })

      assert.ok(capturedArgs)
      const jsonArgIndex = capturedArgs.indexOf('--json')
      assert.ok(jsonArgIndex >= 0)
      assert.match(capturedArgs[jsonArgIndex + 1], /\bauthor\b/)
      assert.equal(snap.author, 'contributor')
    })

    it('suppresses CI/review/comment builder approvals on external PRs while still notifying on merge', async () => {
      const db = createDb(':memory:')
      try {
        const project = db.createProject({ name: 'ExtRepo', path: '/tmp/ext-repo' })
        const extTask = db.createTask({
          project_id: project.id,
          title: 'PR #850: External PR',
          pr_url: 'https://github.com/acme/repo/pull/850',
          created_at: '2026-01-01T00:00:00Z',
        })

        let snapshot = {
          url: extTask.pr_url,
          number: 850,
          title: 'External PR',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: 'CHANGES_REQUESTED',
          headRefName: 'fix/ext',
          baseRefName: 'main',
          author: 'contributor',
          ciSummary: 'failing',
          checks: [],
          failedChecks: [{ name: 'ci/tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null }],
          pendingChecks: [],
          reviews: [
            {
              id: 'rev-ext-1',
              author: 'nsbayas',
              state: 'CHANGES_REQUESTED',
              body: 'Please remove unrelated changes',
              submittedAt: '2026-12-30T08:00:00Z',
              url: null,
            },
          ],
          comments: [
            {
              id: 'c-ext-1',
              kind: 'comment',
              author: 'nsbayas',
              body: 'Unaddressed comment',
              createdAt: new Date(Date.now() + 60_000).toISOString(),
              url: null,
            },
          ],
          unaddressedCommentCount: 0,
          unaddressedComments: [],
          latestUnaddressedComment: null,
          latestFeedback: 'Please remove unrelated changes',
          fetchedAt: new Date().toISOString(),
          error: null,
        }

        const watcher = createPrWatcher({
          db,
          emit: () => {},
          getCurrentUserFn: async () => 'reviewer-me',
          fetchPrStatusFn: async () => snapshot,
        })

        await watcher.pollAll()
        assert.equal(watcher.getCachedStatus(extTask.id)?.isOwnPr, false)
        assert.equal(db.listApprovals(project.id).length, 0)
        assert.equal(db.listMessages(project.id, 20, undefined, extTask.id).length, 0)
        assert.equal(db.listNotifications().length, 0)

        // Merged transition must still notify
        snapshot = { ...snapshot, state: 'MERGED' }
        await watcher.pollAll()
        const msgs = db.listMessages(project.id, 20, undefined, extTask.id)
        assert.equal(msgs.length, 1)
        assert.match(msgs[0].body, /PR #850 was merged/)
        const notifs = db.listNotifications()
        assert.equal(notifs.length, 1)
        assert.equal(notifs[0].kind, 'pr_merged')
      } finally {
        db.close()
      }
    })

    it('keeps CI/review builder approvals active on own PRs', async () => {
      const db = createDb(':memory:')
      try {
        const project = db.createProject({ name: 'OwnRepo', path: '/tmp/own-repo' })
        const ownTask = db.createTask({
          project_id: project.id,
          title: 'PR #851: Own PR',
          pr_url: 'https://github.com/acme/repo/pull/851',
          created_at: '2026-01-01T00:00:00Z',
        })

        const snapshot = {
          url: ownTask.pr_url,
          number: 851,
          title: 'Own PR',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: 'CHANGES_REQUESTED',
          headRefName: 'feat/own',
          baseRefName: 'main',
          author: 'Reviewer-Me',
          ciSummary: 'failing',
          checks: [],
          failedChecks: [{ name: 'ci/tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null }],
          pendingChecks: [],
          reviews: [
            {
              id: 'rev-own-1',
              author: 'teammate',
              state: 'CHANGES_REQUESTED',
              body: 'Fix this bug',
              submittedAt: '2026-12-30T08:00:00Z',
              url: null,
            },
          ],
          comments: [],
          unaddressedCommentCount: 0,
          unaddressedComments: [],
          latestUnaddressedComment: null,
          latestFeedback: 'Fix this bug',
          fetchedAt: new Date().toISOString(),
          error: null,
        }

        const watcher = createPrWatcher({
          db,
          emit: () => {},
          getCurrentUserFn: async () => 'reviewer-me',
          fetchPrStatusFn: async () => snapshot,
        })

        await watcher.pollAll()
        assert.equal(watcher.getCachedStatus(ownTask.id)?.isOwnPr, true)
        const approvals = db.listApprovals(project.id, 'pending')
        assert.equal(approvals.length, 2)
        assert.ok(approvals.some((a) => a.title === 'CI failed on PR #851' && a.next_agent === 'builder'))
        assert.ok(
          approvals.some((a) => a.title === 'Changes requested on PR #851' && a.next_agent === 'builder'),
        )
      } finally {
        db.close()
      }
    })

    it('falls back to task.scope external PR marker when current user is unavailable', async () => {
      const db = createDb(':memory:')
      try {
        const project = db.createProject({ name: 'ScopeExtRepo', path: '/tmp/scope-ext-repo' })
        const extTask = db.createTask({
          project_id: project.id,
          title: 'PR #852: Scoped External PR',
          scope:
            'GitHub PR: https://github.com/acme/repo/pull/852\nReview Mode: External PR review (read-only) — do NOT edit files, commit, push, or delegate builder to modify this PR.',
          pr_url: 'https://github.com/acme/repo/pull/852',
          created_at: '2026-01-01T00:00:00Z',
        })

        const snapshot = {
          url: extTask.pr_url,
          number: 852,
          title: 'Scoped External PR',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: 'CHANGES_REQUESTED',
          headRefName: 'fix/ext',
          baseRefName: 'main',
          author: 'contributor',
          ciSummary: 'failing',
          checks: [],
          failedChecks: [{ name: 'ci/tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null }],
          pendingChecks: [],
          reviews: [
            {
              id: 'rev-scope-1',
              author: 'nsbayas',
              state: 'CHANGES_REQUESTED',
              body: 'Keep PR focused',
              submittedAt: '2026-12-30T08:00:00Z',
              url: null,
            },
          ],
          comments: [],
          unaddressedCommentCount: 0,
          unaddressedComments: [],
          latestUnaddressedComment: null,
          latestFeedback: 'Keep PR focused',
          fetchedAt: new Date().toISOString(),
          error: null,
        }

        const watcher = createPrWatcher({
          db,
          emit: () => {},
          getCurrentUserFn: async () => null,
          fetchPrStatusFn: async () => snapshot,
        })

        await watcher.pollAll()
        assert.equal(watcher.getCachedStatus(extTask.id)?.isOwnPr, null)
        assert.equal(db.listApprovals(project.id).length, 0)
        assert.equal(db.listMessages(project.id, 20, undefined, extTask.id).length, 0)
        assert.equal(db.listNotifications().length, 0)
      } finally {
        db.close()
      }
    })
  })

  describe('headRefOid and getFreshStatus', () => {
    it('populates headRefOid from fetchPrStatus and normalizes missing values to null', async () => {
      const withSha = await fetchPrStatus('/tmp/repo', 'https://github.com/acme/owlery/pull/77', {
        execFn: async (_file, args) => {
          if (args[0] === 'api') return { stdout: '[]', stderr: '' }
          return {
            stdout: JSON.stringify({
              number: 77,
              title: 'With SHA',
              url: 'https://github.com/acme/owlery/pull/77',
              state: 'OPEN',
              isDraft: false,
              mergeable: 'MERGEABLE',
              reviewDecision: null,
              headRefName: 'feat/sha',
              baseRefName: 'main',
              headRefOid: '  abc123def456  ',
              statusCheckRollup: [],
              reviews: [],
              comments: [],
            }),
            stderr: '',
          }
        },
      })
      assert.equal(withSha.headRefOid, 'abc123def456')

      const withoutSha = await fetchPrStatus('/tmp/repo', 'https://github.com/acme/owlery/pull/78', {
        execFn: async (_file, args) => {
          if (args[0] === 'api') return { stdout: '[]', stderr: '' }
          return {
            stdout: JSON.stringify({
              number: 78,
              title: 'Without SHA',
              url: 'https://github.com/acme/owlery/pull/78',
              state: 'OPEN',
              isDraft: false,
              mergeable: 'MERGEABLE',
              reviewDecision: null,
              headRefName: 'feat/no-sha',
              baseRefName: 'main',
              headRefOid: '   ',
              statusCheckRollup: [],
              reviews: [],
              comments: [],
            }),
            stderr: '',
          }
        },
      })
      assert.equal(withoutSha.headRefOid, null)
    })

    it('getFreshStatus returns cached snapshot within maxAgeMs, refreshes when stale, and falls back to cached on error', async () => {
      const db = createDb(':memory:')
      try {
        const project = db.createProject({ name: 'FreshRepo', path: '/tmp/fresh-repo' })
        const task = db.createTask({
          project_id: project.id,
          title: 'PR #99: Freshness',
          pr_url: 'https://github.com/acme/repo/pull/99',
          created_at: '2026-01-01T00:00:00Z',
        })

        let fetchCalls = 0
        let mode = 'ok-1'
        const watcher = createPrWatcher({
          db,
          emit: () => {},
          getCurrentUserFn: async () => 'me',
          fetchPrStatusFn: async () => {
            fetchCalls += 1
            if (mode === 'ok-1') {
              return makeSnapshot({
                url: task.pr_url,
                number: 99,
                headRefOid: 'sha-1',
                fetchedAt: new Date().toISOString(),
              })
            }
            if (mode === 'ok-stale') {
              return makeSnapshot({
                url: task.pr_url,
                number: 99,
                headRefOid: 'sha-stale',
                fetchedAt: new Date(Date.now() - 60_000).toISOString(),
              })
            }
            if (mode === 'ok-2') {
              return makeSnapshot({
                url: task.pr_url,
                number: 99,
                headRefOid: 'sha-2',
                fetchedAt: new Date().toISOString(),
              })
            }
            throw new Error('gh network failure')
          },
        })

        // Empty cache triggers refresh
        const first = await watcher.getFreshStatus(task.id, 30_000)
        assert.equal(fetchCalls, 1)
        assert.equal(first?.headRefOid, 'sha-1')

        // Fresh cache hit does not trigger refresh
        const second = await watcher.getFreshStatus(task.id, 30_000)
        assert.equal(fetchCalls, 1)
        assert.equal(second?.headRefOid, 'sha-1')

        // Seed a stale cached entry, then verify getFreshStatus refreshes it
        mode = 'ok-stale'
        await watcher.refreshTask(task.id)
        assert.equal(fetchCalls, 2)

        mode = 'ok-2'
        const refreshed = await watcher.getFreshStatus(task.id, 30_000)
        assert.equal(fetchCalls, 3)
        assert.equal(refreshed?.headRefOid, 'sha-2')

        // Error during stale refresh falls back to last cached snapshot
        mode = 'error'
        const fallback = await watcher.getFreshStatus(task.id, -1)
        assert.equal(fetchCalls, 4)
        assert.equal(fallback?.headRefOid, 'sha-2')
        assert.equal(fallback?.error, null)

        // Error when cache has never been populated still returns error snapshot with headRefOid: null
        const task2 = db.createTask({
          project_id: project.id,
          title: 'PR #100: Missing cache',
          pr_url: 'https://github.com/acme/repo/pull/100',
          created_at: '2026-01-01T00:00:00Z',
        })
        const missingCacheErr = await watcher.getFreshStatus(task2.id, 30_000)
        assert.equal(fetchCalls, 5)
        assert.equal(missingCacheErr?.headRefOid, null)
        assert.match(missingCacheErr?.error ?? '', /gh network failure/)
      } finally {
        db.close()
      }
    })

    it('parses reviewRequests user logins and ignores team entries without login', async () => {
      const execFn = async (_cmd, args) => {
        if (args[0] === 'pr' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              number: 99,
              title: 'External PR',
              url: 'https://github.com/acme/repo/pull/99',
              state: 'OPEN',
              isDraft: false,
              mergeable: 'MERGEABLE',
              reviewDecision: 'CHANGES_REQUESTED',
              headRefName: 'feat/ext',
              baseRefName: 'main',
              headRefOid: 'abc1234',
              author: { login: 'author-user' },
              reviewRequests: [
                { login: 'reviewer-me' },
                { login: 'Reviewer-Me' },
                { requestedReviewer: { login: 'second-reviewer' } },
                { name: 'core-team', slug: 'core-team' },
              ],
              statusCheckRollup: [],
              reviews: [],
              comments: [],
            }),
            stderr: '',
          }
        }
        return { stdout: '[]', stderr: '' }
      }

      const snap = await fetchPrStatus('/tmp/repo', 'https://github.com/acme/repo/pull/99', {
        execFn,
      })
      assert.deepEqual(snap.requestedReviewers, ['reviewer-me', 'second-reviewer'])
    })

    it('notifies once when an external PR transitions to re-review requested', async () => {
      const db = createDb(':memory:')
      try {
        const project = db.createProject({ name: 'ExtReReview', path: '/tmp/ext-rereview' })
        const extTask = db.createTask({
          project_id: project.id,
          title: 'PR #1058: External PR',
          pr_url: 'https://github.com/acme/repo/pull/1058',
          scope: 'Review Mode: External PR review (read-only)',
          created_at: '2026-12-31T06:00:00Z',
        })

        let snapshot = makeSnapshot({
          url: extTask.pr_url,
          number: 1058,
          title: 'External PR',
          state: 'OPEN',
          author: 'pr-author',
          headRefOid: '1111111aaaa',
          requestedReviewers: ['reviewer-me'],
          reviews: [],
        })

        const watcher = createPrWatcher({
          db,
          emit: () => {},
          getCurrentUserFn: async () => 'reviewer-me',
          fetchPrStatusFn: async () => snapshot,
        })

        // 1. Initial review request (no prior review by reviewer-me)
        await watcher.pollAll()
        assert.equal(watcher.getCachedStatus(extTask.id)?.reviewRequestedFromMe, true)
        assert.equal(watcher.getCachedStatus(extTask.id)?.reReviewRequested, false)
        assert.equal(db.listNotifications().length, 0)
        assert.equal(db.listMessages(project.id, 20, undefined, extTask.id).length, 0)

        // 2. Reviewer submits CHANGES_REQUESTED (removed from reviewRequests)
        snapshot = makeSnapshot({
          url: extTask.pr_url,
          number: 1058,
          title: 'External PR',
          state: 'OPEN',
          author: 'pr-author',
          headRefOid: '1111111aaaa',
          reviewDecision: 'CHANGES_REQUESTED',
          requestedReviewers: [],
          reviews: [
            {
              id: 'rev-1',
              author: 'Reviewer-Me',
              state: 'CHANGES_REQUESTED',
              body: 'Please fix edge case',
              submittedAt: '2026-12-31T06:30:00Z',
              url: null,
            },
          ],
        })
        await watcher.pollAll()
        assert.equal(watcher.getCachedStatus(extTask.id)?.reviewRequestedFromMe, false)
        assert.equal(watcher.getCachedStatus(extTask.id)?.reReviewRequested, false)
        assert.equal(db.listNotifications().length, 0)
        assert.equal(db.listMessages(project.id, 20, undefined, extTask.id).length, 0)

        // 3. Author pushes and re-requests reviewer-me
        snapshot = makeSnapshot({
          url: extTask.pr_url,
          number: 1058,
          title: 'External PR',
          state: 'OPEN',
          author: 'pr-author',
          headRefOid: '2222222bbbb',
          reviewDecision: 'CHANGES_REQUESTED',
          requestedReviewers: ['reviewer-me'],
          reviews: snapshot.reviews,
        })
        await watcher.pollAll()
        assert.equal(watcher.getCachedStatus(extTask.id)?.reviewRequestedFromMe, true)
        assert.equal(watcher.getCachedStatus(extTask.id)?.reReviewRequested, true)
        const notifs = db.listNotifications()
        assert.equal(notifs.length, 1)
        assert.equal(notifs[0].kind, 'pr_review_requested')
        const msgs = db.listMessages(project.id, 20, undefined, extTask.id)
        assert.equal(msgs.length, 1)
        assert.match(msgs[0].body, /requested your re-review on PR #1058/)
        assert.match(msgs[0].body, /2222222/)

        // 4. Re-polling the same state emits no duplicates
        await watcher.pollAll()
        assert.equal(db.listNotifications().length, 1)
        assert.equal(db.listMessages(project.id, 20, undefined, extTask.id).length, 1)
      } finally {
        db.close()
      }
    })
  })
})
