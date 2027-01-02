import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSendLogsMessage,
  filterLogEntries,
  formatLogDuration,
  isSafeHttpUrl,
  parseAnsiSegments,
  stripAnsi,
} from '../src/features/task-room/ansiUtils.ts';

function makeEntry(seq, stream, text, ts = '2027-01-01T12:00:00.000Z') {
  return { seq, ts, stream, text };
}

function makeProcess(overrides = {}) {
  return {
    id: 'proc-1234',
    project_id: 'proj-1',
    task_id: 'task-1',
    config_id: 'cfg-1',
    name: 'api-server',
    kind: 'service',
    command: 'uvicorn app.main:app --port 8000',
    cwd: '/repo/worktree',
    started_by: 'user',
    status: 'failed',
    pid: null,
    exit_code: 1,
    signal: null,
    ports: { PORT: 8000 },
    urls: ['http://127.0.0.1:8000'],
    log_path: '/home/user/.owlery/logs/task-1/api-server-proc1234.log',
    log_truncated: false,
    started_at: '2027-01-01T12:00:00.000Z',
    ended_at: '2027-01-01T12:00:12.000Z',
    ...overrides,
  };
}

describe('stripAnsi', () => {
  it('returns plain text untouched', () => {
    assert.equal(stripAnsi('hello world'), 'hello world');
    assert.equal(stripAnsi(''), '');
  });

  it('strips SGR color and style sequences', () => {
    assert.equal(
      stripAnsi('\u001b[1;32mINFO\u001b[0m: Server started \u001b[2mdim\u001b[22m'),
      'INFO: Server started dim',
    );
  });

  it('strips non-SGR CSI cursor/erase sequences and OSC sequences', () => {
    const raw =
      '\u001b]0;Window Title\u0007\u001b[2K\u001b[1G\u001b]8;;https://example.com\u001b\\Link\u001b]8;;\u001b\\ \u001b[?25hready';
    assert.equal(stripAnsi(raw), 'Link ready');
  });
});

describe('parseAnsiSegments', () => {
  it('returns empty array for empty string and single plain segment without escapes', () => {
    assert.deepEqual(parseAnsiSegments(''), []);
    assert.deepEqual(parseAnsiSegments('plain line'), [{ text: 'plain line' }]);
  });

  it('parses standard colors (30-37), bright colors (90-97), bold, dim, 22, 39, and 0', () => {
    const input =
      '\u001b[1;32mOK\u001b[22m still-green \u001b[2;91mwarn\u001b[39m plain-dim\u001b[0m reset\u001b[34m blue\u001b[m end';
    assert.deepEqual(parseAnsiSegments(input), [
      { text: 'OK', fg: 'green', bold: true },
      { text: ' still-green ', fg: 'green' },
      { text: 'warn', fg: 'bright-red', dim: true },
      { text: ' plain-dim', dim: true },
      { text: ' reset' },
      { text: ' blue', fg: 'blue' },
      { text: ' end' },
    ]);
  });

  it('supports every standard and bright foreground SGR code', () => {
    const expectedStandard = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
    for (let i = 0; i < 8; i += 1) {
      assert.deepEqual(parseAnsiSegments(`\u001b[${30 + i}mX\u001b[0m`), [
        { text: 'X', fg: expectedStandard[i] },
      ]);
      assert.deepEqual(parseAnsiSegments(`\u001b[${90 + i}mY\u001b[0m`), [
        { text: 'Y', fg: `bright-${expectedStandard[i]}` },
      ]);
    }
  });

  it('skips extended 256/truecolor payloads without misreading params as bold or fg', () => {
    const input = '\u001b[38;5;1mA\u001b[38;2;31;32;33mB\u001b[1;33mC\u001b[0m';
    assert.deepEqual(parseAnsiSegments(input), [
      { text: 'AB' },
      { text: 'C', fg: 'yellow', bold: true },
    ]);
  });

  it('strips OSC and non-SGR CSI sequences while preserving active style state', () => {
    const input =
      '\u001b[31merr \u001b]0;title\u0007\u001b[Kcontinued\u001b]8;;https://localhost:3000\u001b\\!\u001b]8;;\u001b\\\u001b[0m';
    assert.deepEqual(parseAnsiSegments(input), [
      { text: 'err continued!', fg: 'red' },
    ]);
  });

  it('merges adjacent identical segments and drops empty text between escapes', () => {
    const input = '\u001b[32m\u001b[32mhello\u001b[32m world\u001b[0m\u001b[0m';
    assert.deepEqual(parseAnsiSegments(input), [{ text: 'hello world', fg: 'green' }]);
  });
});

describe('formatLogDuration', () => {
  it('formats milliseconds, seconds, minutes, and hours cleanly', () => {
    const base = '2027-01-01T12:00:00.000Z';
    assert.equal(formatLogDuration(base, '2027-01-01T12:00:00.420Z'), '420ms');
    assert.equal(formatLogDuration(base, '2027-01-01T12:00:12.900Z'), '12s');
    assert.equal(formatLogDuration(base, '2027-01-01T12:03:05.000Z'), '3m 05s');
    assert.equal(formatLogDuration(base, '2027-01-01T13:02:59.000Z'), '1h 02m');
  });

  it('uses nowMs for active processes and clamps negative skew to 0ms', () => {
    const base = '2027-01-01T12:00:00.000Z';
    const baseMs = Date.parse(base);
    assert.equal(formatLogDuration(base, null, baseMs + 15_000), '15s');
    assert.equal(formatLogDuration(base, null, baseMs - 5_000), '0ms');
    assert.equal(formatLogDuration('not-a-date', null, baseMs), '');
  });
});

describe('filterLogEntries', () => {
  const entries = [
    makeEntry(1, 'stdout', '\u001b[32mServer listening\u001b[0m on :8000'),
    makeEntry(2, 'stderr', '\u001b[31mERROR\u001b[0m: connection refused'),
    makeEntry(3, 'stdout', 'GET /api/health 200 OK'),
    makeEntry(4, 'system', 'Process exited with code 1'),
  ];

  it('filters by stream', () => {
    assert.equal(filterLogEntries(entries, { query: '', stream: 'all' }).length, 4);
    assert.deepEqual(
      filterLogEntries(entries, { query: '', stream: 'stdout' }).map((e) => e.seq),
      [1, 3],
    );
    assert.deepEqual(
      filterLogEntries(entries, { query: '', stream: 'stderr' }).map((e) => e.seq),
      [2],
    );
  });

  it('matches query case-insensitively against ANSI-stripped text', () => {
    assert.deepEqual(
      filterLogEntries(entries, { query: '  error: conn  ', stream: 'all' }).map((e) => e.seq),
      [2],
    );
    assert.deepEqual(
      filterLogEntries(entries, { query: 'server listening', stream: 'stdout' }).map((e) => e.seq),
      [1],
    );
    assert.deepEqual(
      filterLogEntries(entries, { query: 'server listening', stream: 'stderr' }),
      [],
    );
  });
});

describe('buildSendLogsMessage', () => {
  it('builds Markdown with metadata, optional note, and ANSI-stripped tail lines', () => {
    const proc = makeProcess();
    const entries = [
      makeEntry(1, 'stdout', '\u001b[32mstarting up\u001b[0m'),
      makeEntry(2, 'stderr', '\u001b[31mboom failed\u001b[0m'),
    ];
    const msg = buildSendLogsMessage(proc, entries, 'Please investigate this crash.');
    assert.match(msg, /\*\*api-server\*\*/);
    assert.match(msg, /failed/);
    assert.match(msg, /Exit code: `1`/);
    assert.match(msg, /http:\/\/127\.0\.0\.1:8000/);
    assert.match(msg, /api-server-proc1234\.log/);
    assert.match(msg, /Please investigate this crash\./);
    assert.match(msg, /```text\nstarting up\n\[stderr\] boom failed\n```/);
    assert.ok(!msg.includes('\u001b'));
  });

  it('caps output to maxLines (default 80) and widens fences when logs contain backticks', () => {
    const proc = makeProcess({ exit_code: null, urls: ['javascript:alert(1)', 'http://localhost:3000'] });
    const many = Array.from({ length: 100 }, (_, i) =>
      makeEntry(i + 1, 'stdout', i === 99 ? '```nested```' : `line ${i + 1}`),
    );
    const defaultMsg = buildSendLogsMessage(proc, many);
    assert.match(defaultMsg, /Last 80 of 100 lines:/);
    assert.ok(!defaultMsg.includes('line 20\n'));
    assert.ok(defaultMsg.includes('line 21\n'));
    assert.ok(defaultMsg.includes('````text\n'));
    assert.ok(!defaultMsg.includes('javascript:'));
    assert.ok(defaultMsg.includes('http://localhost:3000'));

    const smallMsg = buildSendLogsMessage(proc, many, undefined, 3);
    assert.match(smallMsg, /Last 3 of 100 lines:/);
    assert.ok(smallMsg.includes('line 98\nline 99\n```nested```'));
  });

  it('handles empty entries cleanly', () => {
    const msg = buildSendLogsMessage(makeProcess({ urls: [] }), []);
    assert.match(msg, /_No log output captured yet\._/);
  });

  it('escapes backticks in proc.command with a wider inline code span', () => {
    const msg = buildSendLogsMessage(makeProcess({ command: 'echo `uname`' }), []);
    assert.match(msg, /- Command: `` echo `uname` ``/);
  });
});

describe('isSafeHttpUrl', () => {
  it('allows only http and https URLs', () => {
    assert.equal(isSafeHttpUrl('http://127.0.0.1:8000'), true);
    assert.equal(isSafeHttpUrl('https://localhost:3000/app'), true);
    assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
    assert.equal(isSafeHttpUrl('data:text/html,hi'), false);
    assert.equal(isSafeHttpUrl('file:///etc/passwd'), false);
    assert.equal(isSafeHttpUrl('not a url'), false);
  });
});
