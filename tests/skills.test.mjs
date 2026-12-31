import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseSkillInvocations } from '../shared/routing.ts'
import { discoverSkills, resolveInvokedSkills } from '../server/skills.ts'
import { buildContinuationPrompt, buildPrompt } from '../server/bob.ts'
import { createDb } from '../server/db.ts'
import { createRouter } from '../server/http/router.ts'
import { registerProjectRoutes } from '../server/routes/projects.ts'

function writeSkill(rootDir, folderName, content) {
  const dir = path.join(rootDir, folderName)
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, 'SKILL.md')
  fs.writeFileSync(filePath, content, 'utf8')
  return path.resolve(filePath)
}

function makeBasePromptInput(overrides = {}) {
  return {
    project: {
      id: 'p1',
      name: 'Owlery',
      path: '/tmp/owlery',
      description: 'Agent board',
      github_issues_repo: null,
      github_queue_limit: 5,
      worktree_setup_command: null,
      created_at: '2026-01-01T00:00:00Z',
    },
    agent: {
      id: 'a1',
      project_id: 'p1',
      name: 'engineer',
      role_prompt: 'Implement features cleanly.',
      subscriptions: [],
      status: 'idle',
      max_turns: null,
      max_cost_usd: null,
      bob_session_id: null,
      bob_cumulative_cost_usd: 0,
      created_at: '2026-01-01T00:00:00Z',
    },
    projectMemories: [],
    agentMemories: [],
    recentMessages: [],
    task: null,
    triggerMessage: {
      id: 'm1',
      project_id: 'p1',
      task_id: null,
      run_id: null,
      thread_id: null,
      author_type: 'user',
      author_name: 'user',
      body: 'Please run /pr-review on this branch.',
      event_type: null,
      mentions: [],
      hop_count: 0,
      created_at: '2026-01-01T00:00:01Z',
    },
    ...overrides,
  }
}

describe('parseSkillInvocations', () => {
  it('extracts valid skill tokens with whitespace and punctuation boundaries', () => {
    assert.deepEqual(parseSkillInvocations('/pr-review'), ['pr-review'])
    assert.deepEqual(
      parseSkillInvocations('Please run /pr-review, then (/deploy) and "/lint_fix"!'),
      ['pr-review', 'deploy', 'lint_fix'],
    )
    assert.deepEqual(
      parseSkillInvocations('Try {/alpha} [/beta] \'/gamma\'; /delta: /epsilon?'),
      ['alpha', 'beta', 'gamma', 'delta', 'epsilon'],
    )
  })

  it('deduplicates and normalizes case while preserving order of appearance', () => {
    assert.deepEqual(
      parseSkillInvocations('Run /Zeta then /Alpha then /zeta and /ALPHA'),
      ['zeta', 'alpha'],
    )
  })

  it('ignores tokens inside fenced code blocks and inline backticks', () => {
    const body = [
      'Before `/inline-skill` and',
      '```bash',
      '/fenced-skill --flag',
      '```',
      'After /real-skill',
    ].join('\n')
    assert.deepEqual(parseSkillInvocations(body), ['real-skill'])
  })

  it('excludes file paths and URLs', () => {
    const body = [
      'Check /api/projects and /api/projects/:id/skills',
      'Edit src/foo/bar and ./local/path',
      'Visit https://example.com/foo/bar or http://localhost:3000/test',
      'Quoted "/api/projects" should also be ignored',
      'Only /actual-skill should match.',
    ].join('\n')
    assert.deepEqual(parseSkillInvocations(body), ['actual-skill'])
  })
})

describe('discoverSkills & resolveInvokedSkills', () => {
  it('parses frontmatter (single-line, quoted, folded >-, literal |-) and fallbacks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-skills-test-'))
    try {
      const workspace = path.join(tmpDir, 'workspace')
      const home = path.join(tmpDir, 'home')

      const bobSkills = path.join(workspace, '.bob', 'skills')
      const foldedPath = writeSkill(
        bobSkills,
        'pr-review',
        [
          '---',
          'name: "PR-Review"',
          'description: >-',
          '  Perform a thorough pull request',
          '  review with severity-tiered findings.',
          '---',
          '',
          '# PR Review',
          'Body text.',
        ].join('\n'),
      )

      const literalPath = writeSkill(
        bobSkills,
        'release-notes',
        [
          '---',
          "name: 'release-notes'",
          'description: |-',
          '  Generate release notes',
          '  from recent commits.',
          '---',
          '# Release Notes',
        ].join('\n'),
      )

      const longLine = 'A'.repeat(240)
      const fallbackPath = writeSkill(
        bobSkills,
        'Fallback-Skill',
        [
          '# Heading Should Be Skipped',
          '',
          '---',
          '',
          longLine,
          'Second line ignored.',
        ].join('\n'),
      )

      // Directory without SKILL.md should be skipped
      fs.mkdirSync(path.join(bobSkills, 'empty-dir'), { recursive: true })

      const skills = discoverSkills({ workspacePath: workspace, homeDir: home })
      assert.equal(skills.length, 3)

      // Sorted alphabetically by name
      assert.deepEqual(
        skills.map((s) => s.name),
        ['fallback-skill', 'pr-review', 'release-notes'],
      )

      const [fallback, prReview, releaseNotes] = skills
      assert.equal(fallback.path, fallbackPath)
      assert.equal(fallback.scope, 'project')
      assert.equal(fallback.source, '.bob/skills')
      assert.equal(fallback.description.length, 200)
      assert.ok(fallback.description.endsWith('…'))

      assert.equal(prReview.path, foldedPath)
      assert.equal(
        prReview.description,
        'Perform a thorough pull request review with severity-tiered findings.',
      )

      assert.equal(releaseNotes.path, literalPath)
      assert.equal(releaseNotes.description, 'Generate release notes from recent commits.')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('enforces project-over-global and source precedence order and skips missing dirs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-skills-prec-'))
    try {
      const workspace = path.join(tmpDir, 'workspace')
      const home = path.join(tmpDir, 'home')

      // Duplicate across project .bob, project .claude, and global ~/.bob
      const projectBobPath = writeSkill(
        path.join(workspace, '.bob', 'skills'),
        'shared',
        '---\nname: shared\ndescription: From project .bob\n---\n',
      )
      writeSkill(
        path.join(workspace, '.claude', 'skills'),
        'shared',
        '---\nname: shared\ndescription: From project .claude\n---\n',
      )
      writeSkill(
        path.join(home, '.bob', 'skills'),
        'shared',
        '---\nname: shared\ndescription: From global .bob\n---\n',
      )

      // Global-only skill
      const globalClaudePath = writeSkill(
        path.join(home, '.claude', 'skills'),
        'global-only',
        '---\nname: global-only\ndescription: Global skill\n---\n',
      )

      // Project .agents skill overriding global ~/.bob
      const projectAgentsPath = writeSkill(
        path.join(workspace, '.agents', 'skills'),
        'deploy',
        '---\nname: deploy\ndescription: Project agents deploy\n---\n',
      )
      writeSkill(
        path.join(home, '.bob', 'skills'),
        'deploy',
        '---\nname: deploy\ndescription: Global bob deploy\n---\n',
      )

      const skills = discoverSkills({ workspacePath: workspace, homeDir: home })
      assert.deepEqual(
        skills.map((s) => s.name),
        ['deploy', 'global-only', 'shared'],
      )

      const byName = new Map(skills.map((s) => [s.name, s]))
      assert.equal(byName.get('shared')?.path, projectBobPath)
      assert.equal(byName.get('shared')?.scope, 'project')
      assert.equal(byName.get('shared')?.source, '.bob/skills')

      assert.equal(byName.get('deploy')?.path, projectAgentsPath)
      assert.equal(byName.get('deploy')?.scope, 'project')
      assert.equal(byName.get('deploy')?.source, '.agents/skills')

      assert.equal(byName.get('global-only')?.path, globalClaudePath)
      assert.equal(byName.get('global-only')?.scope, 'global')
      assert.equal(byName.get('global-only')?.source, '~/.claude/skills')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('resolveInvokedSkills matches known tokens in invocation order and ignores unknown tokens', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-skills-resolve-'))
    try {
      const workspace = path.join(tmpDir, 'workspace')
      const home = path.join(tmpDir, 'home')

      writeSkill(
        path.join(workspace, '.bob', 'skills'),
        'alpha',
        '---\nname: alpha\ndescription: Alpha skill\n---\n',
      )
      writeSkill(
        path.join(home, '.bob', 'skills'),
        'zeta',
        '---\nname: zeta\ndescription: Zeta skill\n---\n',
      )

      const resolved = resolveInvokedSkills(
        'Please run /zeta, then /unknown-skill, and finally /alpha.',
        { workspacePath: workspace, homeDir: home },
      )
      assert.deepEqual(
        resolved.map((s) => s.name),
        ['zeta', 'alpha'],
      )

      assert.deepEqual(
        resolveInvokedSkills('No skills invoked here /api/projects', {
          workspacePath: workspace,
          homeDir: home,
        }),
        [],
      )
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('buildPrompt & buildContinuationPrompt invokedSkills section', () => {
  const sampleSkills = [
    {
      name: 'pr-review',
      description: 'Review pull requests thoroughly',
      path: '/repo/.bob/skills/pr-review/SKILL.md',
      scope: 'project',
      source: '.bob/skills',
    },
  ]

  it('includes ## Invoked Skills right before ## Trigger when skills are provided', () => {
    const freshPrompt = buildPrompt(makeBasePromptInput({ invokedSkills: sampleSkills }))
    assert.ok(freshPrompt.includes('## Invoked Skills'))
    assert.ok(
      freshPrompt.includes(
        '- `/pr-review` (project, .bob/skills): `/repo/.bob/skills/pr-review/SKILL.md` — Review pull requests thoroughly',
      ),
    )
    assert.ok(
      freshPrompt.indexOf('## Invoked Skills') < freshPrompt.indexOf('## Trigger'),
      'Expected ## Invoked Skills to appear before ## Trigger in buildPrompt',
    )

    const contPrompt = buildContinuationPrompt(makeBasePromptInput({ invokedSkills: sampleSkills }))
    assert.ok(contPrompt.includes('## Invoked Skills'))
    assert.ok(
      contPrompt.includes(
        '- `/pr-review` (project, .bob/skills): `/repo/.bob/skills/pr-review/SKILL.md` — Review pull requests thoroughly',
      ),
    )
    assert.ok(
      contPrompt.indexOf('## Invoked Skills') < contPrompt.indexOf('## Trigger'),
      'Expected ## Invoked Skills to appear before ## Trigger in buildContinuationPrompt',
    )
  })

  it('omits ## Invoked Skills when invokedSkills is empty or omitted', () => {
    const freshEmpty = buildPrompt(makeBasePromptInput({ invokedSkills: [] }))
    assert.ok(!freshEmpty.includes('## Invoked Skills'))

    const freshUndefined = buildPrompt(makeBasePromptInput())
    assert.ok(!freshUndefined.includes('## Invoked Skills'))

    const contEmpty = buildContinuationPrompt(makeBasePromptInput({ invokedSkills: [] }))
    assert.ok(!contEmpty.includes('## Invoked Skills'))
  })
})

describe('GET /api/projects/:id/skills', () => {
  async function invokeRoute(router, ctx, method, rawUrl) {
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1')
    const matched = router.match(method, parsedUrl.pathname)
    assert.ok(matched, `Expected route match for ${method} ${parsedUrl.pathname}`)
    const headers = {}
    let bodyText = ''
    const res = {
      statusCode: 200,
      setHeader(name, value) {
        headers[name.toLowerCase()] = value
      },
      writeHead(code) {
        this.statusCode = code
      },
      end(chunk = '') {
        bodyText += String(chunk)
      },
    }
    await matched.handler({ method, url: rawUrl }, res, ctx, matched.params, parsedUrl)
    return { status: res.statusCode, headers, json: bodyText ? JSON.parse(bodyText) : null }
  }

  it('returns project skills, supports taskId worktree override, and validates 404s', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-skills-route-'))
    const dbPath = path.join(tmpDir, 'test.sqlite')
    const projectDir = path.join(tmpDir, 'project')
    const worktreeDir = path.join(tmpDir, 'worktree')
    fs.mkdirSync(projectDir, { recursive: true })
    fs.mkdirSync(worktreeDir, { recursive: true })

    writeSkill(
      path.join(projectDir, '.bob', 'skills'),
      'proj-skill',
      '---\nname: proj-skill\ndescription: Project skill\n---\n',
    )
    writeSkill(
      path.join(worktreeDir, '.bob', 'skills'),
      'wt-skill',
      '---\nname: wt-skill\ndescription: Worktree skill\n---\n',
    )

    const db = createDb(dbPath)
    const router = createRouter()
    registerProjectRoutes(router)
    const ctx = { db }

    try {
      // 404 on unknown project
      const missingProjRes = await invokeRoute(router, ctx, 'GET', '/api/projects/nonexistent/skills')
      assert.equal(missingProjRes.status, 404)

      // Create project
      const project = db.createProject({ name: 'SkillsProj', path: projectDir })

      // List skills for project
      const projSkillsRes = await invokeRoute(router, ctx, 'GET', `/api/projects/${project.id}/skills`)
      assert.equal(projSkillsRes.status, 200)
      const projSkill = projSkillsRes.json.find((s) => s.name === 'proj-skill')
      assert.ok(projSkill, 'Expected proj-skill in project skills response')
      assert.equal(projSkill.scope, 'project')
      assert.equal(projSkill.source, '.bob/skills')

      // 404 on unknown taskId
      const missingTaskRes = await invokeRoute(
        router,
        ctx,
        'GET',
        `/api/projects/${project.id}/skills?taskId=no-such-task`,
      )
      assert.equal(missingTaskRes.status, 404)

      // Create task with worktree_path override
      const task = db.createTask({
        project_id: project.id,
        title: 'Task with worktree',
        description: '',
      })
      db.updateTask(task.id, { worktree_path: worktreeDir })

      const taskSkillsRes = await invokeRoute(
        router,
        ctx,
        'GET',
        `/api/projects/${project.id}/skills?taskId=${task.id}`,
      )
      assert.equal(taskSkillsRes.status, 200)
      const wtSkill = taskSkillsRes.json.find((s) => s.name === 'wt-skill')
      assert.ok(wtSkill, 'Expected wt-skill when taskId has worktree_path')
      assert.equal(
        taskSkillsRes.json.find((s) => s.name === 'proj-skill'),
        undefined,
        'Expected projectDir skill not to appear when worktreeDir is used',
      )

      // 404 when taskId belongs to a different project
      const otherProj = db.createProject({ name: 'OtherProj', path: projectDir })
      const wrongProjTaskRes = await invokeRoute(
        router,
        ctx,
        'GET',
        `/api/projects/${otherProj.id}/skills?taskId=${task.id}`,
      )
      assert.equal(wrongProjTaskRes.status, 404)
    } finally {
      db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
