import type { ProcessLogEntry, TaskProcess } from '../../../shared/types/processes.ts';

export interface AnsiSegment {
  text: string;
  fg?: string;
  bold?: boolean;
  dim?: boolean;
}

const STANDARD_FG_COLORS: Record<number, string> = {
  30: 'black',
  31: 'red',
  32: 'green',
  33: 'yellow',
  34: 'blue',
  35: 'magenta',
  36: 'cyan',
  37: 'white',
};

const BRIGHT_FG_COLORS: Record<number, string> = {
  90: 'bright-black',
  91: 'bright-red',
  92: 'bright-green',
  93: 'bright-yellow',
  94: 'bright-blue',
  95: 'bright-magenta',
  96: 'bright-cyan',
  97: 'bright-white',
};

// Matches OSC sequences (terminated by BEL or ST), CSI sequences (SGR and non-SGR),
// and single-character ESC control sequences.
const ANSI_TOKEN_RE =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[([0-?]*)([ -/]*)([@-~])|\u001b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  if (!text || !text.includes('\u001b')) {
    return text;
  }
  ANSI_TOKEN_RE.lastIndex = 0;
  return text.replace(ANSI_TOKEN_RE, '');
}

interface AnsiStyleState {
  fg?: string;
  bold: boolean;
  dim: boolean;
}

function applySgrParams(paramsText: string, state: AnsiStyleState): void {
  const rawParts = paramsText === '' ? ['0'] : paramsText.split(';');
  const codes = rawParts.map((part) => (part === '' ? 0 : Number.parseInt(part, 10)));

  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    if (Number.isNaN(code)) continue;

    if (code === 0) {
      state.fg = undefined;
      state.bold = false;
      state.dim = false;
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 39) {
      state.fg = undefined;
    } else if (code >= 30 && code <= 37) {
      state.fg = STANDARD_FG_COLORS[code];
    } else if (code >= 90 && code <= 97) {
      state.fg = BRIGHT_FG_COLORS[code];
    } else if (code === 38 || code === 48 || code === 58) {
      // Skip 256-color (n;5;idx) and truecolor (n;2;r;g;b) parameter payloads so they
      // are never misread as standalone SGR attributes (e.g. 1 = bold or 31 = red).
      const mode = codes[i + 1];
      if (mode === 5) {
        i += 2;
      } else if (mode === 2) {
        i += 4;
      }
    }
  }
}

function pushSegment(segments: AnsiSegment[], text: string, state: AnsiStyleState): void {
  if (!text) return;
  const fg = state.fg;
  const bold = state.bold ? true : undefined;
  const dim = state.dim ? true : undefined;

  const prev = segments[segments.length - 1];
  if (prev && prev.fg === fg && prev.bold === bold && prev.dim === dim) {
    prev.text += text;
    return;
  }

  const seg: AnsiSegment = { text };
  if (fg !== undefined) seg.fg = fg;
  if (bold) seg.bold = true;
  if (dim) seg.dim = true;
  segments.push(seg);
}

export function parseAnsiSegments(text: string): AnsiSegment[] {
  if (!text) return [];
  if (!text.includes('\u001b')) {
    return [{ text }];
  }

  const segments: AnsiSegment[] = [];
  const state: AnsiStyleState = { fg: undefined, bold: false, dim: false };

  ANSI_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = ANSI_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      pushSegment(segments, text.slice(lastIndex, match.index), state);
    }

    const params = match[1];
    const intermediates = match[2];
    const finalByte = match[3];
    if (
      finalByte === 'm' &&
      intermediates === '' &&
      params !== undefined &&
      /^[0-9;]*$/.test(params)
    ) {
      applySgrParams(params, state);
    }

    lastIndex = ANSI_TOKEN_RE.lastIndex;
  }

  if (lastIndex < text.length) {
    pushSegment(segments, text.slice(lastIndex), state);
  }

  return segments;
}

export function formatLogDuration(
  startedAt: string,
  endedAt: string | null,
  nowMs: number = Date.now(),
): string {
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return '';

  const parsedEnd = endedAt !== null ? Date.parse(endedAt) : Number.NaN;
  const endMs = Number.isNaN(parsedEnd) ? nowMs : parsedEnd;
  const elapsedMs = Math.max(0, endMs - startMs);

  if (elapsedMs < 1000) {
    return `${Math.round(elapsedMs)}ms`;
  }

  const totalSeconds = Math.floor(elapsedMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(seconds).padStart(2, '0')}s`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

export function filterLogEntries(
  entries: ProcessLogEntry[],
  opts: { query: string; stream: 'all' | 'stdout' | 'stderr' },
): ProcessLogEntry[] {
  const query = opts.query.trim().toLowerCase();
  const stream = opts.stream;
  if (stream === 'all' && query === '') {
    return entries;
  }

  return entries.filter((entry) => {
    if (stream !== 'all' && entry.stream !== stream) {
      return false;
    }
    if (query === '') {
      return true;
    }
    return stripAnsi(entry.text).toLowerCase().includes(query);
  });
}

export function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function makeCodeFence(content: string): string {
  const matches = content.match(/`+/g);
  let longest = 2;
  if (matches) {
    for (const run of matches) {
      if (run.length > longest) longest = run.length;
    }
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function makeInlineCode(value: string): string {
  const matches = value.match(/`+/g);
  let longest = 0;
  if (matches) {
    for (const run of matches) {
      if (run.length > longest) longest = run.length;
    }
  }
  const delim = '`'.repeat(longest + 1);
  const needsPad = value.startsWith('`') || value.endsWith('`');
  return needsPad ? `${delim} ${value} ${delim}` : `${delim}${value}${delim}`;
}

export function buildSendLogsMessage(
  proc: TaskProcess,
  entries: ProcessLogEntry[],
  note?: string,
  maxLines: number = 80,
): string {
  const limit = Number.isFinite(maxLines) ? Math.max(1, Math.floor(maxLines)) : 80;
  const tail = entries.slice(-limit);

  const statusExtras: string[] = [];
  if (proc.exit_code !== null && proc.exit_code !== undefined) {
    statusExtras.push(`exit code ${proc.exit_code}`);
  }
  if (proc.signal) {
    statusExtras.push(`signal ${proc.signal}`);
  }
  const statusSummary =
    statusExtras.length > 0 ? `${proc.status} (${statusExtras.join(', ')})` : proc.status;

  const lines: string[] = [
    `Process logs from **${proc.name}** (${statusSummary}):`,
    '',
    `- Command: ${makeInlineCode(proc.command)}`,
    `- Status: \`${proc.status}\``,
  ];

  if (proc.exit_code !== null && proc.exit_code !== undefined) {
    lines.push(`- Exit code: \`${proc.exit_code}\``);
  }
  if (proc.signal) {
    lines.push(`- Signal: \`${proc.signal}\``);
  }
  const safeUrls = proc.urls.filter((url) => isSafeHttpUrl(url));
  if (safeUrls.length > 0) {
    lines.push(`- URLs: ${safeUrls.join(', ')}`);
  }
  if (proc.log_path) {
    lines.push(`- Log path: \`${proc.log_path}\``);
  }

  const trimmedNote = note?.trim();
  if (trimmedNote) {
    lines.push('', trimmedNote);
  }

  if (tail.length === 0) {
    lines.push('', '_No log output captured yet._');
    return lines.join('\n');
  }

  const body = tail
    .map((entry) => {
      const clean = stripAnsi(entry.text);
      if (entry.stream === 'stderr') return `[stderr] ${clean}`;
      if (entry.stream === 'system') return `[system] ${clean}`;
      return clean;
    })
    .join('\n');
  const fence = makeCodeFence(body);
  const label =
    entries.length > tail.length
      ? `Last ${tail.length} of ${entries.length} lines:`
      : `Log output (${tail.length} line${tail.length === 1 ? '' : 's'}):`;

  lines.push('', label, `${fence}text`, body, fence);
  return lines.join('\n');
}
