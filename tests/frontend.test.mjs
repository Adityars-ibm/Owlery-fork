import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { createProject, decideApproval, getLinkedPrForIssue, updateProject } from '../src/api.ts';
import {
  buildVscodeUrl,
  classifyBlockquoteCallout,
  isSafeHttpUrl,
  parseFileTarget,
  parseInline,
  parseMarkdownBlocks,
  parseTableDelimiter,
  splitTableRow,
} from '../src/markdownParser.ts';
import { getBudgetGuardrailStats, validateBudgetCeiling } from '../src/guardrailUtils.ts';
import {
  getPendingCiLabel,
  hasUnaddressedChangesRequested,
  isApprovalRequiredCheck,
} from '../src/prStatusUtils.ts';

function extractDefaultWorkflowForPr(relPath) {
  const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  let fnText = null;
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === 'defaultWorkflowForPr') {
      fnText = stmt.getText(sf).replace(/^export\s+/, '');
      break;
    }
  }
  assert.ok(fnText, `defaultWorkflowForPr not found in ${relPath}`);
  const js = ts.transpileModule(fnText, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return new Function(`${js}; return defaultWorkflowForPr;`)();
}

function inlineText(nodes) {
  return nodes
    .map((n) => {
      if (n.type === 'text' || n.type === 'code') return n.value;
      if (n.type === 'mention') return n.raw;
      if ('children' in n) return inlineText(n.children);
      return '';
    })
    .join('');
}

test('markdownParser: parses h1 through h6 headings', () => {
  const md = [
    '# Heading 1',
    '## Heading 2',
    '### Heading 3',
    '#### Heading 4',
    '##### Heading 5',
    '###### Heading 6',
    '####### Not a heading',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks.length, 7);
  for (let level = 1; level <= 6; level += 1) {
    assert.equal(blocks[level - 1].type, 'heading');
    assert.equal(blocks[level - 1].level, level);
    assert.equal(inlineText(blocks[level - 1].children), `Heading ${level}`);
  }
  assert.equal(blocks[6].type, 'paragraph');
});

test('markdownParser: parses nested indented lists (unordered, ordered, task, mixed)', () => {
  const md = [
    '- Top A',
    '  - Nested A1',
    '    - Deep A1a',
    '  - Nested A2',
    '- Top B',
    '  1. Ordered child 1',
    '  2. Ordered child 2',
    '1. First ordered',
    '2. Second ordered',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks.length, 2);

  const ul = blocks[0];
  assert.equal(ul.type, 'list');
  assert.equal(ul.ordered, false);
  assert.equal(ul.items.length, 2);
  assert.equal(inlineText(ul.items[0].inline), 'Top A');
  assert.equal(ul.items[0].children.length, 1);

  const nestedA = ul.items[0].children[0];
  assert.equal(nestedA.type, 'list');
  assert.equal(nestedA.ordered, false);
  assert.equal(nestedA.items.length, 2);
  assert.equal(inlineText(nestedA.items[0].inline), 'Nested A1');
  assert.equal(nestedA.items[0].children.length, 1);

  const deepA = nestedA.items[0].children[0];
  assert.equal(deepA.type, 'list');
  assert.equal(deepA.items.length, 1);
  assert.equal(inlineText(deepA.items[0].inline), 'Deep A1a');

  const nestedB = ul.items[1].children[0];
  assert.equal(nestedB.type, 'list');
  assert.equal(nestedB.ordered, true);
  assert.equal(nestedB.items.length, 2);
  assert.equal(inlineText(nestedB.items[0].inline), 'Ordered child 1');

  const ol = blocks[1];
  assert.equal(ol.type, 'list');
  assert.equal(ol.ordered, true);
  assert.equal(ol.items.length, 2);
});

test('markdownParser: parses task lists with nested sub-tasks', () => {
  const md = [
    '- [x] Done parent',
    '  - [ ] Pending child',
    '  - [X] Done child',
    '- [ ] Open parent',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks.length, 1);
  const list = blocks[0];
  assert.equal(list.type, 'list');
  assert.equal(list.allTasks, true);
  assert.equal(list.items[0].checked, true);
  assert.equal(list.items[0].children.length, 1);
  const sub = list.items[0].children[0];
  assert.equal(sub.allTasks, true);
  assert.equal(sub.items[0].checked, false);
  assert.equal(sub.items[1].checked, true);
  assert.equal(list.items[1].checked, false);
});

test('markdownParser: underscore emphasis respects word boundaries and preserves snake_case', () => {
  const nodes = parseInline(
    'Use snake_case_identifiers and foo_bar_baz plus my__var__name, not _italic_ or __bold__!'
  );

  const emNodes = nodes.filter((n) => n.type === 'em');
  const strongNodes = nodes.filter((n) => n.type === 'strong');
  assert.equal(emNodes.length, 1);
  assert.equal(inlineText(emNodes[0].children), 'italic');
  assert.equal(strongNodes.length, 1);
  assert.equal(inlineText(strongNodes[0].children), 'bold');

  const fullText = inlineText(nodes);
  assert.ok(fullText.includes('snake_case_identifiers'));
  assert.ok(fullText.includes('foo_bar_baz'));
  assert.ok(fullText.includes('my__var__name'));
});

test('markdownParser: inline code protects syntax and mentions skip emails', () => {
  const nodes = parseInline(
    'Contact user@example.com or `@builder` and run `foo_bar + *baz*` with @reviewer.'
  );

  const mentions = nodes.filter((n) => n.type === 'mention');
  assert.equal(mentions.length, 1);
  assert.equal(mentions[0].raw, '@reviewer');
  assert.equal(mentions[0].handle, 'reviewer');

  const codeNodes = nodes.filter((n) => n.type === 'code');
  assert.deepEqual(
    codeNodes.map((c) => c.value),
    ['@builder', 'foo_bar + *baz*']
  );
});

test('markdownParser: links, file links, safety checks, and vscode URL builder', () => {
  assert.equal(isSafeHttpUrl('https://example.com/path'), true);
  assert.equal(isSafeHttpUrl('http://127.0.0.1:4173'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<h1>hi</h1>'), false);

  assert.equal(parseFileTarget('javascript:alert(1)'), null);
  assert.equal(parseFileTarget('//evil.com/path'), null);
  assert.equal(parseFileTarget('data:text/plain,abc'), null);

  const posix = parseFileTarget('src/App.tsx#L42C5');
  assert.ok(posix);
  assert.equal(posix.pathPart, 'src/App.tsx');
  assert.equal(posix.line, 42);
  assert.equal(posix.col, 5);
  assert.equal(
    buildVscodeUrl(posix, '/home/user/Owlery'),
    'vscode://file/home/user/Owlery/src/App.tsx:42:5'
  );

  const inline = parseInline('See [`api.ts`](src/api.ts:10) and [Docs](https://example.com)');
  const fileLink = inline.find((n) => n.type === 'file_link');
  assert.ok(fileLink);
  assert.equal(fileLink.target.pathPart, 'src/api.ts');
  assert.equal(fileLink.target.line, 10);
  assert.equal(fileLink.children[0].type, 'code');

  const httpLink = inline.find((n) => n.type === 'link');
  assert.ok(httpLink);
  assert.equal(httpLink.url, 'https://example.com');
});

test('markdownParser: parses GFM tables with alignment and escaped pipes', () => {
  assert.deepEqual(splitTableRow('| a \\| b | c |'), ['a | b', 'c']);
  assert.deepEqual(parseTableDelimiter('|:---|:---:|---:|'), ['left', 'center', 'right']);

  const md = [
    '| Name | Status | Cost |',
    '|:---|:---:|---:|',
    '| `builder` | **ok** | $1.25 |',
    '| `reviewer` | _pending_ | $0.00 |',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks.length, 1);
  const table = blocks[0];
  assert.equal(table.type, 'table');
  assert.deepEqual(table.aligns, ['left', 'center', 'right']);
  assert.equal(table.headers.length, 3);
  assert.equal(table.rows.length, 2);
  assert.equal(inlineText(table.rows[0][0]), 'builder');
  assert.equal(table.rows[0][1][0].type, 'strong');
  assert.equal(table.rows[1][1][0].type, 'em');
});

test('markdownParser: parses <details> with inline/multi-line summary, body, nesting, and unclosed fallback', () => {
  const inlineMd =
    '<details><summary>2 **non-blocking** suggestions</summary>\n\n- Tighten `foo`\n- Add test\n</details>';
  const inlineBlocks = parseMarkdownBlocks(inlineMd);
  assert.equal(inlineBlocks.length, 1);
  assert.equal(inlineBlocks[0].type, 'details');
  assert.equal(inlineText(inlineBlocks[0].summary), '2 non-blocking suggestions');
  assert.equal(inlineBlocks[0].summary.some((n) => n.type === 'strong'), true);
  assert.equal(inlineBlocks[0].children.length, 1);
  assert.equal(inlineBlocks[0].children[0].type, 'list');
  assert.equal(inlineBlocks[0].children[0].items.length, 2);

  const multiSummaryMd = [
    '<details open>',
    '<summary>',
    'Detailed',
    'check matrix',
    '</summary>',
    '',
    '### Checks',
    'All green.',
    '',
    '<details><summary>Nested note</summary>Inner body</details>',
    '</details>',
    'After details',
  ].join('\n');
  const multiBlocks = parseMarkdownBlocks(multiSummaryMd);
  assert.equal(multiBlocks.length, 2);
  assert.equal(multiBlocks[0].type, 'details');
  assert.equal(inlineText(multiBlocks[0].summary), 'Detailed check matrix');
  assert.equal(multiBlocks[0].children[0].type, 'heading');
  assert.equal(multiBlocks[0].children[2].type, 'details');
  assert.equal(inlineText(multiBlocks[0].children[2].summary), 'Nested note');
  assert.equal(multiBlocks[1].type, 'paragraph');

  // Unclosed <details> must fall back to paragraph without eating outer text
  const unclosedMd = ['<details>', '<summary>Open only</summary>', 'Keep this text', '', 'Next paragraph'].join('\n');
  const unclosedBlocks = parseMarkdownBlocks(unclosedMd);
  assert.equal(unclosedBlocks.length, 2);
  assert.equal(unclosedBlocks[0].type, 'paragraph');
  assert.equal(unclosedBlocks[1].type, 'paragraph');
  assert.equal(inlineText(unclosedBlocks[1].lines[0]), 'Next paragraph');

  // Attributes with potential XSS are ignored and body/summary stay plain text nodes
  const xssMd = '<details onclick="alert(1)"><summary onclick="alert(2)"><script>alert(3)</script></summary>safe</details>';
  const xssBlocks = parseMarkdownBlocks(xssMd);
  assert.equal(xssBlocks.length, 1);
  assert.equal(xssBlocks[0].type, 'details');
  assert.deepEqual(xssBlocks[0].summary, [{ type: 'text', value: '<script>alert(3)</script>' }]);
});

test('markdownParser: classifies semantic blockquote callouts', () => {
  const classify = (md) => {
    const blocks = parseMarkdownBlocks(md);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'blockquote');
    return classifyBlockquoteCallout(blocks[0].children);
  };

  assert.equal(classify('> **Verdict:** Approved — all checks passed.'), 'tldr-success');
  assert.equal(classify('> Status: Verified and ready to merge'), 'tldr-success');
  assert.equal(classify('> **TL;DR:** Clean refactor across 3 files.'), 'tldr-success');
  assert.equal(classify('> **Verdict:** Not ready yet — waiting on CI.'), 'tldr-info');
  assert.equal(classify('> Status: Changes requested in auth handler.'), 'tldr-info');
  assert.equal(classify('> TL;DR: Root cause isolated to stale cache.'), 'tldr-info');
  assert.equal(classify('> **Needs your input:** Should we keep legacy fallback?'), 'attention');
  assert.equal(classify('> Next steps\n> - Merge PR #42'), 'attention');
  assert.equal(classify('> **Action needed:** Rotate token after deploy.'), 'attention');
  assert.equal(classify('> Just a regular quoted sentence.'), null);
});

test('guardrailUtils: parses spend/limit and computes valid default ceiling', () => {
  const stats = getBudgetGuardrailStats(
    'Task budget ceiling reached ($12.34 / $10.00)',
    'Total task spend (**$12.34**) reached the configured ceiling of **$10.00**.'
  );
  assert.equal(stats.currentSpend, 12.34);
  assert.equal(stats.currentLimit, 10);
  assert.equal(stats.defaultCeiling, '23');

  const liveStats = getBudgetGuardrailStats(
    'Task budget ceiling reached ($12.34 / $10.00)',
    '',
    5.2,
    20
  );
  assert.equal(liveStats.currentSpend, 5.2);
  assert.equal(liveStats.currentLimit, 20);
  assert.equal(liveStats.defaultCeiling, '30');

  const parallelStats = getBudgetGuardrailStats(
    'Insufficient budget for parallel delegations ($15.00 requested / $5.00 left)',
    'Requested parallel delegations require **$15.00**, exceeding remaining budget **$5.00**.',
    undefined,
    20
  );
  assert.equal(parallelStats.currentSpend, 15);
  assert.equal(parallelStats.currentLimit, 20);
  assert.equal(parallelStats.requestedAmount, 15);
  assert.equal(parallelStats.defaultCeiling, '30');
  assert.equal(validateBudgetCeiling(parallelStats.defaultCeiling, false, 15).valid, true);

  const parallelLive = getBudgetGuardrailStats(
    'Insufficient budget for parallel delegations ($15.00 requested / $5.00 left)',
    '',
    18,
    20
  );
  assert.equal(parallelLive.currentSpend, 18);
  assert.equal(parallelLive.requestedAmount, 15);
  assert.equal(parallelLive.defaultCeiling, '33');
  assert.equal(validateBudgetCeiling(parallelLive.defaultCeiling, false, 18).valid, true);
});

test('guardrailUtils: validates ceiling strictly above currentSpend or unlimited', () => {
  assert.equal(validateBudgetCeiling('', true, 12.34).valid, true);
  assert.equal(validateBudgetCeiling('', false, 12.34).valid, false);
  assert.equal(validateBudgetCeiling('12.34', false, 12.34).valid, false);
  assert.equal(validateBudgetCeiling('10', false, 12.34).valid, false);
  assert.equal(validateBudgetCeiling('abc', false, 12.34).valid, false);

  const ok = validateBudgetCeiling('25', false, 12.34);
  assert.equal(ok.valid, true);
  assert.equal(ok.parsed, 25);
  assert.equal(ok.error, null);
});

test('api: getLinkedPrForIssue calls encoded linked-pr endpoint and decideApproval forwards action', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ available: true, pr: { number: 42, headRefName: 'feat/x' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const linked = await getLinkedPrForIssue('proj/1', 42);
    assert.equal(linked.available, true);
    assert.equal(linked.pr?.number, 42);
    assert.equal(calls[0].url, '/api/projects/proj%2F1/github/issues/42/linked-pr');

    await decideApproval('appr/1', { decision: 'rejected', action: 'skip', note: 'move on' });
    assert.equal(calls[1].url, '/api/approvals/appr%2F1/decide');
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      decision: 'rejected',
      action: 'skip',
      note: 'move on',
    });

    await decideApproval('appr/2', { decision: 'rejected', action: 'dismiss' });
    assert.deepEqual(JSON.parse(calls[2].init.body), {
      decision: 'rejected',
      action: 'dismiss',
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('defaultWorkflowForPr: defaults to Address PR Comments / PR Review & Fix for own PRs', () => {
  const allWorkflows = [
    { id: 'wf-ro', name: 'PR Review' },
    { id: 'wf-fix', name: 'PR Review & Fix' },
    { id: 'wf-addr', name: 'Address PR Comments' },
  ];
  const fixOnly = [
    { id: 'wf-ro', name: 'PR Review' },
    { id: 'wf-fix', name: 'PR Review and Fix' },
  ];
  const readOnly = [{ id: 'wf-ro-alt', name: 'PR Review (read-only)' }];

  for (const relPath of ['../src/GitHubImportModal.tsx', '../src/ProjectBoard.tsx']) {
    const fn = extractDefaultWorkflowForPr(relPath);
    assert.equal(fn(allWorkflows, false), 'wf-ro', `${relPath} other PR`);
    assert.equal(fn(allWorkflows), 'wf-ro', `${relPath} default param`);
    assert.equal(fn(allWorkflows, true), 'wf-addr', `${relPath} own PR prefers Address PR Comments`);
    assert.equal(fn(fixOnly, true), 'wf-fix', `${relPath} own PR falls back to PR Review & Fix`);
    assert.equal(fn(readOnly, true), 'wf-ro-alt', `${relPath} own PR falls back to read-only`);
    assert.equal(fn(fixOnly, false), 'wf-ro', `${relPath} other PR skips fix workflow`);
  }
});

test('UI workflow contracts: linked PR auto-attach, explicit Inbox actions, batch approve, and offboard warning', () => {
  const modalSrc = readFileSync(new URL('../src/GitHubImportModal.tsx', import.meta.url), 'utf8');
  assert.match(modalSrc, /defaultWorkflowForPr\(workflows,\s*prFilter === 'mine'\)/);
  assert.match(modalSrc, /Address review comments and CI status on GitHub PR #/);
  assert.match(modalSrc, /getLinkedPrForIssue\(projectId,\s*issue\.number\)/);
  assert.match(modalSrc, /Linked PR #\{linkedPr\.number\} · \{linkedPr\.headRefName\}/);
  assert.match(modalSrc, /pr_url:\s*linkedPr\.url,\s*branch_name:\s*linkedPr\.headRefName/);

  const boardSrc = readFileSync(new URL('../src/ProjectBoard.tsx', import.meta.url), 'utf8');
  assert.match(boardSrc, /getLinkedPrForIssue\(project\.id,\s*entry\.issue\.number\)/);
  assert.match(boardSrc, /Linked PR #\{linkedPrEntry\.pr\.number\}/);
  assert.match(boardSrc, /pr_url:\s*activeLinkedPr\.url,\s*branch_name:\s*activeLinkedPr\.headRefName/);

  const inboxSrc = readFileSync(new URL('../src/Inbox.tsx', import.meta.url), 'utf8');
  assert.match(inboxSrc, /item\.workflow_step_index != null/);
  assert.match(inboxSrc, /handleDecision\(item,\s*'rejected',\s*'dismiss'\)/);
  assert.match(inboxSrc, /handleDecision\(item,\s*'rejected',\s*'skip'\)/);
  assert.match(inboxSrc, /Skip Step/);
  assert.match(inboxSrc, /Send Back to Revise/);
  assert.match(inboxSrc, /Enter revision feedback above to re-run this step/);
  assert.match(inboxSrc, /Request Changes/);
  assert.match(inboxSrc, /Approve All \(\{batchApprovable\.length\}\)/);
  assert.match(inboxSrc, /a\.kind !== 'guardrail_budget'/);

  const appSrc = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(appSrc, /if \(activeTask\?\.worktree_path\)\s*\{\s*void loadGitStatus\(activeTask\.id\);/);
  assert.match(appSrc, /gitStatus\.unpushedCommits \?\? 0\) > 0/);
  assert.match(appSrc, /will be removed with the local worktree/);
});

test('hasUnaddressedChangesRequested: compares latest CHANGES_REQUESTED review against seen cutoff', () => {
  const baseTask = {
    created_at: '2026-12-30T04:00:00.000Z',
    pr_comments_seen_at: '2026-12-30T05:00:00.000Z',
  };
  const makeStatus = (overrides = {}) => ({
    reviewDecision: 'CHANGES_REQUESTED',
    reviews: [],
    ...overrides,
  });

  // Newer than pr_comments_seen_at -> true
  assert.equal(
    hasUnaddressedChangesRequested(
      baseTask,
      makeStatus({
        reviews: [
          {
            id: 'r1',
            author: 'alice',
            state: 'CHANGES_REQUESTED',
            body: 'Fix this',
            submittedAt: '2026-12-30T06:00:00.000Z',
          },
        ],
      })
    ),
    true
  );

  // Older than pr_comments_seen_at -> false
  assert.equal(
    hasUnaddressedChangesRequested(
      baseTask,
      makeStatus({
        reviews: [
          {
            id: 'r1',
            author: 'alice',
            state: 'CHANGES_REQUESTED',
            body: 'Old',
            submittedAt: '2026-12-30T04:30:00.000Z',
          },
        ],
      })
    ),
    false
  );

  // Equal to pr_comments_seen_at -> false
  assert.equal(
    hasUnaddressedChangesRequested(
      baseTask,
      makeStatus({
        reviews: [
          {
            id: 'r1',
            author: 'alice',
            state: 'CHANGES_REQUESTED',
            body: 'Exact cutoff',
            submittedAt: '2026-12-30T05:00:00.000Z',
          },
        ],
      })
    ),
    false
  );

  // No review timestamps: true if pr_comments_seen_at is null, false if set
  assert.equal(
    hasUnaddressedChangesRequested(
      { created_at: '2026-12-30T04:00:00.000Z', pr_comments_seen_at: null },
      makeStatus({ reviews: [] })
    ),
    true
  );
  assert.equal(hasUnaddressedChangesRequested(baseTask, makeStatus({ reviews: [] })), false);

  // Non-CHANGES_REQUESTED reviewDecision or null prStatus -> false
  assert.equal(
    hasUnaddressedChangesRequested(baseTask, makeStatus({ reviewDecision: 'APPROVED' })),
    false
  );
  assert.equal(
    hasUnaddressedChangesRequested(baseTask, makeStatus({ reviewDecision: null })),
    false
  );
  assert.equal(hasUnaddressedChangesRequested(baseTask, null), false);

  // ProjectBoard hides cancelled workflows and uses hasUnaddressedChangesRequested
  const boardSrc = readFileSync(new URL('../src/ProjectBoard.tsx', import.meta.url), 'utf8');
  assert.match(boardSrc, /if \(!wf \|\| wf\.status === 'cancelled'\) return null;/);
  assert.match(boardSrc, /hasUnaddressedChangesRequested\(task,\s*prStatus\)/);
});

test('isApprovalRequiredCheck and getPendingCiLabel distinguish approval-gated CI', () => {
  assert.equal(isApprovalRequiredCheck({ status: 'ACTION_REQUIRED' }), true);
  assert.equal(isApprovalRequiredCheck({ status: 'action_required' }), true);
  assert.equal(isApprovalRequiredCheck({ status: 'IN_PROGRESS' }), false);
  assert.equal(isApprovalRequiredCheck({ status: null }), false);

  assert.equal(
    getPendingCiLabel({
      pendingChecks: [{ name: 'CI Pipeline', status: 'ACTION_REQUIRED', conclusion: null, detailsUrl: null }],
    }),
    'CI Needs Approval'
  );
  assert.equal(
    getPendingCiLabel({
      pendingChecks: [
        { name: 'CI Pipeline', status: 'ACTION_REQUIRED', conclusion: null, detailsUrl: null },
        { name: 'build', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null },
      ],
    }),
    'CI Pending'
  );
  assert.equal(
    getPendingCiLabel({
      pendingChecks: [{ name: 'build', status: 'QUEUED', conclusion: null, detailsUrl: null }],
    }),
    'CI Pending'
  );
  assert.equal(getPendingCiLabel({ pendingChecks: [] }), 'CI Pending');
  assert.equal(getPendingCiLabel(null), 'CI Pending');
});

test('api: createProject and updateProject forward worktree_setup_command', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ id: 'proj-1', worktree_setup_command: null }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    await createProject({
      name: 'Demo',
      path: '/tmp/demo',
      worktree_setup_command: 'uv sync',
    });
    assert.equal(calls[0].url, '/api/projects');
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      name: 'Demo',
      path: '/tmp/demo',
      worktree_setup_command: 'uv sync',
    });

    await updateProject('proj/1', { worktree_setup_command: null });
    assert.equal(calls[1].url, '/api/projects/proj%2F1');
    assert.deepEqual(JSON.parse(calls[1].init.body), { worktree_setup_command: null });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('ProjectSettings: Worktree & Environment section, validation, and payload wiring', () => {
  const settingsSrc = readFileSync(new URL('../src/ProjectSettings.tsx', import.meta.url), 'utf8');
  const generalIdx = settingsSrc.indexOf('>General</h2>');
  const worktreeIdx = settingsSrc.indexOf('>Worktree &amp; Environment</h2>');
  const githubIdx = settingsSrc.indexOf('>GitHub Issues Repository</h2>');
  assert.ok(generalIdx >= 0 && worktreeIdx > generalIdx && githubIdx > worktreeIdx);

  assert.match(settingsSrc, /id="settings-worktree-setup-command"/);
  assert.match(settingsSrc, /className="input input-mono"/);
  assert.match(settingsSrc, /placeholder="uv sync"/);
  assert.match(settingsSrc, /OWLERY_PROJECT_PATH/);
  assert.match(settingsSrc, /OWLERY_WORKTREE_PATH/);
  assert.match(settingsSrc, /origin/);
  assert.match(settingsSrc, /Leave blank to skip\./);
  assert.match(settingsSrc, /MAX_WORKTREE_SETUP_COMMAND_LENGTH\s*=\s*1000/);
  assert.match(settingsSrc, /trimmedWorktreeSetupCommand\.length > MAX_WORKTREE_SETUP_COMMAND_LENGTH/);
  assert.match(settingsSrc, /worktree_setup_command:\s*trimmedWorktreeSetupCommand \|\| null/);
  assert.match(settingsSrc, /worktreeSetupCommand\.trim\(\) !== \(project\.worktree_setup_command \?\? ''\)/);
  assert.match(settingsSrc, /project\.worktree_setup_command,/);
});

test('ProjectBoard: myPrs promotion, queue filters, deduplication, badges, and workflow defaults', () => {
  const boardSrc = readFileSync(new URL('../src/ProjectBoard.tsx', import.meta.url), 'utf8');
  const apiSrc = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8');

  // API contract extensions
  assert.match(apiSrc, /ciSummary\?:\s*CiSummary;/);
  assert.match(apiSrc, /failedCheckCount\?:\s*number;/);
  assert.match(apiSrc, /pendingCheckCount\?:\s*number;/);
  assert.match(apiSrc, /mergeable\?:\s*string \| null;/);
  assert.match(apiSrc, /myPrs\?:\s*GitHubPullRequest\[\];/);

  // Extract and execute shouldPromoteMyPr from ProjectBoard.tsx
  const sf = ts.createSourceFile(
    'ProjectBoard.tsx',
    boardSrc,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TSX
  );
  let fnText = null;
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === 'shouldPromoteMyPr') {
      fnText = stmt.getText(sf).replace(/^export\s+/, '');
      break;
    }
  }
  assert.ok(fnText, 'shouldPromoteMyPr not found in ProjectBoard.tsx');
  const js = ts.transpileModule(fnText, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const shouldPromoteMyPr = new Function(`${js}; return shouldPromoteMyPr;`)();

  assert.equal(shouldPromoteMyPr({ ciSummary: 'failing', reviewDecision: null }), true);
  assert.equal(shouldPromoteMyPr({ ciSummary: 'passing', reviewDecision: 'CHANGES_REQUESTED' }), true);
  assert.equal(shouldPromoteMyPr({ ciSummary: 'none', reviewDecision: 'changes_requested' }), true);
  assert.equal(shouldPromoteMyPr({ ciSummary: 'passing', reviewDecision: 'APPROVED' }), false);
  assert.equal(shouldPromoteMyPr({ ciSummary: 'pending', reviewDecision: 'REVIEW_REQUIRED' }), false);
  assert.equal(shouldPromoteMyPr({}), false);

  // Queue filter pills & union type
  assert.match(boardSrc, /type QueueFilter = 'all' \| 'my-prs' \| 'reviews' \| 'issues';/);
  assert.match(boardSrc, /My PRs \(\{queueMyPrCount\}\)/);
  assert.match(boardSrc, /Reviews \(\{queueReviewPrCount\}\)/);
  assert.match(boardSrc, /Issues \(\{queueIssueCount\}\)/);

  // Deduplication of prs against myPrs URLs & promotion exclusion
  assert.match(boardSrc, /for \(const pr of queue\.myPrs \?\? \[\]\)/);
  assert.match(boardSrc, /if \(!doneTask && shouldPromoteMyPr\(pr\)\)/);
  assert.match(boardSrc, /if \(norm && \(openTaskUrls\.has\(norm\) \|\| myPrUrls\.has\(norm\)\)\) continue;/);

  // Promoted My PR card in Needs You & count aggregation
  assert.match(boardSrc, /const needsYouCount = needsYouTasks\.length \+ promotedMyPrs\.length;/);
  assert.match(boardSrc, /My PR · No task room yet/);
  assert.match(boardSrc, /Fix in Task Room →/);
  assert.match(boardSrc, /defaultWorkflowForPr\(workflows,\s*true\)/);

  // Queue card labels, badges, and workflow defaults
  assert.match(boardSrc, /defaultWorkflowForPr\(workflows,\s*entry\.kind === 'my-pr'\)/);
  assert.match(boardSrc, /entry\.kind === 'my-pr' \? 'My PR' : 'Review'/);
  assert.match(boardSrc, /'Manage PR →'/);
  assert.match(boardSrc, /'Start Review →'/);
  assert.match(boardSrc, /Changes Requested/);
  assert.match(boardSrc, /Review Required/);
  assert.match(boardSrc, /Approved/);
});
