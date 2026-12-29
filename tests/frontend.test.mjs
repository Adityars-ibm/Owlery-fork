import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildVscodeUrl,
  isSafeHttpUrl,
  parseFileTarget,
  parseInline,
  parseMarkdownBlocks,
  parseTableDelimiter,
  splitTableRow,
} from '../src/markdownParser.ts';
import { getBudgetGuardrailStats, validateBudgetCeiling } from '../src/guardrailUtils.ts';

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
