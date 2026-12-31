import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDb } from '../server/db.ts'
import {
  createPrWatcher,
  fetchCiFailureContext,
  fetchPrStatus,
  parseGitHubRepoFromUrl,
} from '../server/github.ts'
import { createApp } from '../server/index.ts'

function makeSnapshot(overrides = {}) {
  return {
    url: 'https://github.com/acme/owlery/pull/101',
    number: 101,
    title: 'Fix CI',
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    headRefName: 'fix/ci',
    baseRefName: 'main',
    headRefOid: 'sha-aaa-111',
    author: 'dev',
    isOwnPr: true,
    ciSummary: 'failing',
    checks: [],
    failedChecks: [
      {
        name: 'unit-tests',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        detailsUrl: 'https://github.com/acme/owlery/actions/runs/999',
      },
    ],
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
  }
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

describe('parseGitHubRepoFromUrl and StatusContext.description', () => {
  it('parses github.com and GitHub Enterprise hosts cleanly', () => {
    assert.deepEqual(parseGitHubRepoFromUrl('https://github.com/acme/owlery/pull/42'), {
      host: 'github.com',
      owner: 'acme',
      repo: 'owlery',
      fullRepo: 'github.com/acme/owlery',
    })
    assert.deepEqual(
      parseGitHubRepoFromUrl('https://github.ibm.com/platform/service/pull/123'),
      {
        host: 'github.ibm.com',
        owner: 'platform',
        repo: 'service',
        fullRepo: 'github.ibm.com/platform/service',
      },
    )
    assert.deepEqual(
      parseGitHubRepoFromUrl('https://github.ibm.com/platform/service/actions/runs/555'),
      {
        host: 'github.ibm.com',
        owner: 'platform',
        repo: 'service',
        fullRepo: 'github.ibm.com/platform/service',
      },
    )
    assert.equal(parseGitHubRepoFromUrl('not-a-url'), null)
  })

  it('captures StatusContext.description on PrCheck in fetchPrStatus', async () => {
    const fakeExec = async (_bin, args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 12,
            title: 'GHE PR',
            url: 'https://github.ibm.com/org/repo/pull/12',
            state: 'OPEN',
            isDraft: false,
            mergeable: 'MERGEABLE',
            headRefName: 'feat',
            baseRefName: 'main',
            headRefOid: 'abc1234',
            statusCheckRollup: [
              {
                __typename: 'StatusContext',
                context: 'ibm-sps/tekton-build',
                state: 'FAILURE',
                description: 'Step unit-test exited with status 1',
                targetUrl: 'https://sps.example.ibm.com/pipeline/123',
              },
            ],
            reviews: [],
            comments: [],
          }),
        }
      }
      return { stdout: '[]' }
    }

    const snap = await fetchPrStatus('/tmp', 'https://github.ibm.com/org/repo/pull/12', {
      execFn: fakeExec,
    })
    assert.equal(snap.failedChecks.length, 1)
    assert.equal(snap.failedChecks[0].name, 'ibm-sps/tekton-build')
    assert.equal(snap.failedChecks[0].description, 'Step unit-test exited with status 1')
  })
})

describe('fetchCiFailureContext', () => {
  it('extracts GitHub Actions logs, GHE CheckRuns output, descriptions, custom hook, and bot comments', async () => {
    const calls = []
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-ci-ctx-'))
    try {
      const execFn = async (_bin, args) => {
        calls.push(args)
        if (args[0] === 'run' && args[1] === 'view') {
          return { stdout: 'AssertionError: expected 1 to equal 2' }
        }
        if (args[0] === 'api' && args[1] === '--hostname') {
          return {
            stdout: JSON.stringify({
              check_runs: [
                {
                  name: 'tekton/verify',
                  conclusion: 'failure',
                  output: {
                    title: 'Tekton verify failed',
                    summary: 'Coverage dropped below 80%',
                    text: 'Missing tests in auth.ts',
                  },
                },
              ],
            }),
          }
        }
        return { stdout: '' }
      }

      const snapshot = makeSnapshot({
        url: 'https://github.ibm.com/acme/svc/pull/88',
        number: 88,
        headRefOid: 'deadbeef1234',
        failedChecks: [
          {
            name: 'ci-actions',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            detailsUrl: 'https://github.ibm.com/acme/svc/actions/runs/777',
          },
          {
            name: 'tekton/verify',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            detailsUrl: 'https://sps.ibm.com/runs/42',
            description: 'Tekton pipeline failed at step 3',
          },
        ],
        comments: [
          {
            id: 'c1',
            author: 'sps-ci[bot]',
            body: 'Pipeline failed on lint check',
            createdAt: '2026-12-30T10:00:00Z',
            url: null,
            kind: 'comment',
          },
        ],
      })

      const ctx = await fetchCiFailureContext(tmpDir, snapshot, {
        execFn,
        ciLogCommand:
          'echo "HOOK:$OWLERY_CI_CHECK_NAME|$OWLERY_PR_NUMBER|$OWLERY_HEAD_SHA|$OWLERY_PR_URL|$OWLERY_CI_DETAILS_URL"',
      })

      assert.ok(calls.some((a) => a[0] === 'run' && a.includes('github.ibm.com/acme/svc')))
      assert.ok(calls.some((a) => a[0] === 'api' && a[1] === '--hostname' && a[2] === 'github.ibm.com'))
      assert.match(ctx, /AssertionError: expected 1 to equal 2/)
      assert.match(ctx, /Tekton verify failed/)
      assert.match(ctx, /Coverage dropped below 80%/)
      assert.match(ctx, /Tekton pipeline failed at step 3/)
      assert.match(ctx, /HOOK:ci-actions\|88\|deadbeef1234\|https:\/\/github\.ibm\.com\/acme\/svc\/pull\/88/)
      assert.match(ctx, /@sps-ci\[bot\]/)
      assert.doesNotMatch(ctx, /behind SSO/)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('falls back gracefully on SSO/auth errors and caps output at 8 KB', async () => {
    const snapshot = makeSnapshot({
      failedChecks: [
        {
          name: 'ibm-sps/build',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          detailsUrl: 'https://sps.example.ibm.com/build/9',
          description: 'Build failed in SSO portal',
        },
      ],
    })

    const fallbackCtx = await fetchCiFailureContext('/tmp', snapshot, {
      execFn: async () => {
        throw new Error('HTTP 403 SSO required')
      },
    })
    assert.match(fallbackCtx, /ibm-sps\/build/)
    assert.match(fallbackCtx, /Build failed in SSO portal/)
    assert.match(fallbackCtx, /behind SSO/)

    const hugeCtx = await fetchCiFailureContext('/tmp', snapshot, {
      execFn: async (_bin, args) => {
        if (args[0] === 'api') {
          return {
            stdout: JSON.stringify({
              check_runs: [
                {
                  name: 'ibm-sps/build',
                  conclusion: 'failure',
                  output: { title: 'Big', summary: 'x'.repeat(20_000) },
                },
              ],
            }),
          }
        }
        return { stdout: '' }
      },
      maxTotalBytes: 2048,
    })
    assert.ok(Buffer.byteLength(hugeCtx, 'utf8') <= 2048)
  })
})

describe('bounded CI auto-remediation in prWatcher', () => {
  it('resolves primary agent name dynamically and enforces opt-in, attempt cap, new-head retry, dedupe, and reset', async () => {
    const db = createDb(':memory:')
    const dispatches = []
    const events = []
    try {
      const project = db.createProject({
        name: 'AutoFixRepo',
        path: '/tmp/autofix',
        ci_auto_fix_enabled: true,
        ci_auto_fix_max_attempts: 2,
      })
      db.createAgent({
        project_id: project.id,
        name: 'coder',
        role_prompt: 'Fix bugs',
      })
      const task = db.createTask({
        project_id: project.id,
        title: 'PR task',
        pr_url: 'https://github.com/acme/owlery/pull/101',
      })

      let currentSnapshot = makeSnapshot({ headRefOid: 'sha-1' })
      const watcher = createPrWatcher({
        db,
        emit: (e) => events.push(e),
        getCurrentUserFn: async () => 'dev',
        fetchPrStatusFn: async () => currentSnapshot,
        fetchCiFailureContextFn: async () => '### Failing checks\n- **unit-tests**: boom',
        dispatchCiAutoFixFn: async (input) => {
          dispatches.push(input)
        },
      })

      // Attempt 1 on sha-1
      const s1 = await watcher.refreshTask(task.id)
      assert.equal(dispatches.length, 1)
      assert.equal(dispatches[0].agentName, 'coder')
      assert.match(dispatches[0].prompt, /attempt 1\/2/)
      assert.match(dispatches[0].prompt, /boom/)
      assert.deepEqual(s1.ciAutoFix, {
        enabled: true,
        attempts: 1,
        maxAttempts: 2,
        lastHeadSha: 'sha-1',
        exhausted: false,
      })
      assert.equal(db.listApprovals(project.id, 'pending').length, 0)

      // Duplicate poll on same sha-1 + same failedKey -> no new dispatch or approval
      await watcher.refreshTask(task.id)
      assert.equal(dispatches.length, 1)
      assert.equal(db.listApprovals(project.id, 'pending').length, 0)

      // New head sha-2 with SAME failing check name -> Attempt 2!
      currentSnapshot = makeSnapshot({ headRefOid: 'sha-2' })
      const s2 = await watcher.refreshTask(task.id)
      assert.equal(dispatches.length, 2)
      assert.match(dispatches[1].prompt, /attempt 2\/2/)
      assert.equal(s2.ciAutoFix.attempts, 2)
      assert.equal(s2.ciAutoFix.exhausted, true)

      // Third failure on sha-3 -> exhausted, escalates to Needs You approval targeting 'coder'
      currentSnapshot = makeSnapshot({ headRefOid: 'sha-3' })
      await watcher.refreshTask(task.id)
      assert.equal(dispatches.length, 2)
      const approvals = db.listApprovals(project.id, 'pending')
      assert.equal(approvals.length, 1)
      assert.equal(approvals[0].next_agent, 'coder')
      assert.match(approvals[0].brief, /Auto-fix attempts exhausted \(2\/2\)/)

      // Dismiss/reject exhausted approval on sha-3, re-poll sha-3 -> must NOT re-escalate
      const msgsBeforeDismissRepoll = db.listMessages(project.id, 50, task.id).length
      db.decideApproval(approvals[0].id, { status: 'rejected', decision_note: 'Ack' })
      const s3Again = await watcher.refreshTask(task.id)
      assert.equal(s3Again.ciAutoFix.lastHeadSha, 'sha-2')
      assert.equal(db.listApprovals(project.id, 'pending').length, 0)
      assert.equal(db.listMessages(project.id, 50, task.id).length, msgsBeforeDismissRepoll)

      // New head sha-4 with failing check -> still escalates once
      currentSnapshot = makeSnapshot({ headRefOid: 'sha-4' })
      await watcher.refreshTask(task.id)
      assert.equal(dispatches.length, 2)
      const sha4Approvals = db.listApprovals(project.id, 'pending')
      assert.equal(sha4Approvals.length, 1)
      assert.match(sha4Approvals[0].brief, /Auto-fix attempts exhausted \(2\/2\)/)

      // CI passes -> resets attempts to 0
      currentSnapshot = makeSnapshot({
        headRefOid: 'sha-5',
        ciSummary: 'passing',
        failedChecks: [],
      })
      const sPass = await watcher.refreshTask(task.id)
      assert.equal(sPass.ciAutoFix.attempts, 0)
      assert.equal(sPass.ciAutoFix.lastHeadSha, null)
      assert.equal(sPass.ciAutoFix.exhausted, false)
    } finally {
      db.close()
    }
  })

  it('respects active workflow, budget ceiling, paused agent, external PR, and deferred pending CI guardrails', async () => {
    const db = createDb(':memory:')
    const dispatches = []
    try {
      const project = db.createProject({
        name: 'Guardrails',
        path: '/tmp/guard',
        ci_auto_fix_enabled: true,
        ci_auto_fix_max_attempts: 2,
      })
      const eng = db.createAgent({ project_id: project.id, name: 'engineer', role_prompt: 'Build' })

      // 1. Active workflow blocks auto-fix -> approval instead
      const wfTask = db.createTask({
        project_id: project.id,
        title: 'WF task',
        pr_url: 'https://github.com/acme/owlery/pull/201',
      })
      db.createTaskWorkflow({
        project_id: project.id,
        task_id: wfTask.id,
        name: 'Active WF',
        status: 'running',
        steps: [{ agent: 'engineer', gate: 'auto' }],
      })

      // 2. Budget ceiling reached blocks auto-fix -> approval instead
      const budgetTask = db.createTask({
        project_id: project.id,
        title: 'Budget task',
        pr_url: 'https://github.com/acme/owlery/pull/202',
        max_cost_usd: 1.0,
      })
      db.createRun({
        project_id: project.id,
        task_id: budgetTask.id,
        agent_id: eng.id,
        status: 'completed',
        prompt: 'work',
        cost_usd: 1.5,
      })

      // 3. Pending checks defer auto-fix (no dispatch, no approval)
      const pendingTask = db.createTask({
        project_id: project.id,
        title: 'Pending task',
        pr_url: 'https://github.com/acme/owlery/pull/203',
      })

      // 4. External PR blocks auto-fix & approval
      const extTask = db.createTask({
        project_id: project.id,
        title: 'External PR',
        pr_url: 'https://github.com/acme/owlery/pull/204',
        scope: 'Review Mode: External PR review (read-only)',
      })

      const snapshots = {
        [wfTask.id]: makeSnapshot({ url: wfTask.pr_url, number: 201 }),
        [budgetTask.id]: makeSnapshot({ url: budgetTask.pr_url, number: 202 }),
        [pendingTask.id]: makeSnapshot({
          url: pendingTask.pr_url,
          number: 203,
          pendingChecks: [{ name: 'build', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null }],
        }),
        [extTask.id]: makeSnapshot({ url: extTask.pr_url, number: 204, isOwnPr: false }),
      }

      const watcher = createPrWatcher({
        db,
        emit: () => {},
        getCurrentUserFn: async () => 'dev',
        fetchPrStatusFn: async (_p, url) => Object.values(snapshots).find((s) => s.url === url),
        fetchCiFailureContextFn: async () => 'ci context',
        dispatchCiAutoFixFn: async (input) => dispatches.push(input),
      })

      await watcher.pollAll()
      assert.equal(dispatches.length, 0)

      const approvals = db.listApprovals(project.id, 'pending')
      assert.ok(approvals.some((a) => a.task_id === wfTask.id && a.next_agent === 'engineer'))
      assert.ok(approvals.some((a) => a.task_id === budgetTask.id && /budget ceiling/i.test(a.brief)))
      assert.ok(!approvals.some((a) => a.task_id === pendingTask.id))
      assert.ok(!approvals.some((a) => a.task_id === extTask.id))

      // 5. Paused primary agent blocks auto-fix -> approval instead
      db.updateAgent(eng.id, { status: 'paused' })
      const pausedTask = db.createTask({
        project_id: project.id,
        title: 'Paused agent task',
        pr_url: 'https://github.com/acme/owlery/pull/205',
      })
      snapshots[pausedTask.id] = makeSnapshot({ url: pausedTask.pr_url, number: 205 })
      await watcher.refreshTask(pausedTask.id)
      assert.equal(dispatches.length, 0)
      assert.ok(db.listApprovals(project.id, 'pending').some((a) => a.task_id === pausedTask.id))
    } finally {
      db.close()
    }
  })

  it('persists and validates ci_auto_fix settings via HTTP project routes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-ci-proj-'))
    const dbPath = path.join(tmpDir, 'owlery.sqlite')
    const app = createApp({
      dbPath,
      bobBin: 'owlery-nonexistent-bob-bin',
      ghBin: 'false',
      port: 0,
      host: '127.0.0.1',
    })
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`

    try {
      const created = await requestJson(baseUrl, 'POST', '/api/projects', {
        name: 'CI Settings Proj',
        path: tmpDir,
      })
      assert.equal(created.status, 201)
      assert.equal(created.json.ci_auto_fix_enabled, false)
      assert.equal(created.json.ci_auto_fix_max_attempts, 2)
      assert.equal(created.json.ci_log_command, null)

      const updated = await requestJson(baseUrl, 'PATCH', `/api/projects/${created.json.id}`, {
        ci_auto_fix_enabled: true,
        ci_auto_fix_max_attempts: 4,
        ci_log_command: '  ./scripts/fetch-ci-log.sh  ',
      })
      assert.equal(updated.status, 200)
      assert.equal(updated.json.ci_auto_fix_enabled, true)
      assert.equal(updated.json.ci_auto_fix_max_attempts, 4)
      assert.equal(updated.json.ci_log_command, './scripts/fetch-ci-log.sh')

      const badAttempts = await requestJson(baseUrl, 'PATCH', `/api/projects/${created.json.id}`, {
        ci_auto_fix_max_attempts: 9,
      })
      assert.equal(badAttempts.status, 400)

      const badFlag = await requestJson(baseUrl, 'PATCH', `/api/projects/${created.json.id}`, {
        ci_auto_fix_enabled: 'yes',
      })
      assert.equal(badFlag.status, 400)

      const badCmd = await requestJson(baseUrl, 'PATCH', `/api/projects/${created.json.id}`, {
        ci_log_command: 'x'.repeat(1001),
      })
      assert.equal(badCmd.status, 400)
    } finally {
      await app.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
