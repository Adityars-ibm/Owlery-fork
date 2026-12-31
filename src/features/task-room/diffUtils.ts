import type { TaskDiffFile, TaskDiffHunk, TaskDiffLine } from '../../api';

export type DiffCommentSide = 'old' | 'new';

export interface DiffLineComment {
  id: string;
  filePath: string;
  side: DiffCommentSide;
  lineNumber: number;
  endLineNumber?: number | null;
  lineType: TaskDiffLine['type'];
  snippet: string;
  body: string;
  createdAt: number;
}

export interface SplitDiffRow {
  left: TaskDiffLine | null;
  right: TaskDiffLine | null;
  key: string;
}

export interface FormatInlineDiffFeedbackInput {
  comments: DiffLineComment[];
  summary?: string;
  baseBranch?: string | null;
  mode: 'branch' | 'working';
}

export interface DiffStatusMeta {
  badge: string;
  label: string;
  className: string;
}

export function formatDiffFileStatus(status: TaskDiffFile['status']): DiffStatusMeta {
  switch (status) {
    case 'added':
      return { badge: 'A', label: 'Added', className: 'is-added' };
    case 'modified':
      return { badge: 'M', label: 'Modified', className: 'is-modified' };
    case 'deleted':
      return { badge: 'D', label: 'Deleted', className: 'is-deleted' };
    case 'renamed':
      return { badge: 'R', label: 'Renamed', className: 'is-renamed' };
    case 'untracked':
      return { badge: '?', label: 'Untracked', className: 'is-untracked' };
    default:
      return { badge: 'M', label: 'Modified', className: 'is-modified' };
  }
}

export function getDiffLineTarget(line: TaskDiffLine): {
  side: DiffCommentSide;
  lineNumber: number;
} {
  if (line.type === 'del') {
    return { side: 'old', lineNumber: line.oldLine ?? 0 };
  }
  return { side: 'new', lineNumber: line.newLine ?? line.oldLine ?? 0 };
}

export function makeDiffLineKey(
  filePath: string,
  side: DiffCommentSide,
  lineNumber: number
): string {
  return `${filePath}::${side}::${lineNumber}`;
}

/**
 * Transform a unified diff hunk into side-by-side split rows, pairing
 * contiguous deletion blocks with immediately following addition blocks.
 */
export function buildSplitRows(hunk: TaskDiffHunk, hunkIndex: number): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.type === 'context') {
      rows.push({
        left: line,
        right: line,
        key: `h${hunkIndex}-r${rows.length}-c-${line.oldLine ?? 'x'}-${line.newLine ?? 'x'}`,
      });
      i += 1;
      continue;
    }

    const dels: TaskDiffLine[] = [];
    while (i < lines.length && lines[i].type === 'del') {
      dels.push(lines[i]);
      i += 1;
    }

    const adds: TaskDiffLine[] = [];
    while (i < lines.length && lines[i].type === 'add') {
      adds.push(lines[i]);
      i += 1;
    }

    const maxLen = Math.max(dels.length, adds.length);
    for (let j = 0; j < maxLen; j += 1) {
      const left = dels[j] ?? null;
      const right = adds[j] ?? null;
      rows.push({
        left,
        right,
        key: `h${hunkIndex}-r${rows.length}-d${left?.oldLine ?? 'x'}-a${right?.newLine ?? 'x'}`,
      });
    }
  }

  return rows;
}

function chooseFence(text: string): string {
  const matches = text.match(/`+/g);
  if (!matches) return '```';
  let maxLen = 2;
  for (const m of matches) {
    if (m.length > maxLen) maxLen = m.length;
  }
  return '`'.repeat(maxLen + 1);
}

function formatLineReference(comment: DiffLineComment): string {
  const start = comment.lineNumber;
  const end = comment.endLineNumber;
  const hasRange = typeof end === 'number' && end > start;
  const rangeLabel = hasRange ? `Lines ${start}–${end}` : `Line ${start}`;
  if (comment.side === 'old') {
    return `${rangeLabel} (removed)`;
  }
  if (comment.lineType === 'add') {
    return `${rangeLabel} (added)`;
  }
  return rangeLabel;
}

function formatSnippet(raw: string): string {
  const trimmed = raw.replace(/\r?\n$/, '');
  if (!trimmed) return '';
  const maxChars = 220;
  const clipped =
    trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
  if (clipped.includes('\n')) {
    const fence = chooseFence(clipped);
    return `${fence}\n${clipped}\n${fence}`;
  }
  const fence = chooseFence(clipped);
  if (fence.length > 3) {
    return `${fence}\n${clipped}\n${fence}`;
  }
  const inlineTicks = clipped.includes('`') ? '``' : '`';
  const pad = clipped.startsWith('`') || clipped.endsWith('`') ? ' ' : '';
  return `${inlineTicks}${pad}${clipped}${pad}${inlineTicks}`;
}

/**
 * Compile queued inline diff comments and an optional summary note into
 * concise Markdown suitable for steering an agent inside Task Room Chat.
 */
export function formatInlineDiffFeedback({
  comments,
  summary,
  baseBranch,
  mode,
}: FormatInlineDiffFeedbackInput): string {
  const header =
    mode === 'branch'
      ? baseBranch
        ? `Review feedback on branch diff (vs \`${baseBranch}\`):`
        : 'Review feedback on branch diff:'
      : 'Review feedback on working tree changes:';

  const parts: string[] = [header];
  const cleanSummary = summary?.trim();
  if (cleanSummary) {
    parts.push('', cleanSummary);
  }

  const byFile = new Map<string, DiffLineComment[]>();
  for (const comment of comments) {
    const existing = byFile.get(comment.filePath);
    if (existing) {
      existing.push(comment);
    } else {
      byFile.set(comment.filePath, [comment]);
    }
  }

  for (const [filePath, fileComments] of byFile) {
    const sorted = [...fileComments].sort((a, b) => {
      if (a.lineNumber !== b.lineNumber) return a.lineNumber - b.lineNumber;
      if (a.side !== b.side) return a.side === 'old' ? -1 : 1;
      return a.createdAt - b.createdAt;
    });

    parts.push('', `### \`${filePath}\``);
    for (const comment of sorted) {
      const ref = formatLineReference(comment);
      const snippet = formatSnippet(comment.snippet);
      const body = comment.body.trim();
      if (snippet && !snippet.includes('\n')) {
        parts.push(`- **${ref}** (${snippet}): ${body}`);
      } else if (snippet) {
        parts.push(`- **${ref}**: ${body}`, snippet);
      } else {
        parts.push(`- **${ref}**: ${body}`);
      }
    }
  }

  return parts.join('\n').trim();
}
