export type TableAlign = 'left' | 'center' | 'right';

export interface ParsedFileTarget {
  copyText: string;
  pathPart: string;
  line: number | null;
  col: number | null;
}

export type InlineNode =
  | { type: 'text'; value: string }
  | { type: 'mention'; raw: string; handle: string }
  | { type: 'code'; value: string }
  | { type: 'strong'; children: InlineNode[] }
  | { type: 'em'; children: InlineNode[] }
  | { type: 'del'; children: InlineNode[] }
  | { type: 'link'; url: string; children: InlineNode[] }
  | { type: 'file_link'; target: ParsedFileTarget; children: InlineNode[] };

export interface ListItemNode {
  isTask: boolean;
  checked: boolean;
  inline: InlineNode[];
  children: BlockNode[];
}

export type BlockNode =
  | { type: 'code_block'; lang: string; code: string }
  | { type: 'hr' }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: InlineNode[] }
  | { type: 'table'; headers: InlineNode[][]; aligns: TableAlign[]; rows: InlineNode[][][] }
  | { type: 'blockquote'; children: BlockNode[] }
  | { type: 'details'; summary: InlineNode[]; children: BlockNode[] }
  | { type: 'list'; ordered: boolean; items: ListItemNode[]; hasTasks: boolean; allTasks: boolean }
  | { type: 'paragraph'; lines: InlineNode[][] };

export type BlockquoteCalloutKind = 'tldr-success' | 'tldr-info' | 'attention' | null;

function extractInlineText(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      if (node.type === 'text' || node.type === 'code') return node.value;
      if (node.type === 'mention') return node.raw;
      if ('children' in node) return extractInlineText(node.children);
      return '';
    })
    .join('');
}

export function classifyBlockquoteCallout(blocks: BlockNode[]): BlockquoteCalloutKind {
  const first = blocks[0];
  if (!first || first.type !== 'paragraph' || first.lines.length === 0) {
    return null;
  }
  const text = first.lines.map(extractInlineText).join(' ').trim();
  if (!text) {
    return null;
  }

  const tldrMatch = /^(?:verdict|tl;?dr|status)\s*:\s*/i.exec(text);
  if (tldrMatch) {
    const body = text.slice(tldrMatch[0].length);
    const hasNegative =
      /\b(?:not\s+(?:approved|verified|green|ready|clean)|changes[\s-]+requested|fail(?:ed|ing|ure)?|blocked|rejected|error(?:s)?|broken)\b/i.test(
        body
      );
    const hasSuccess = /\b(?:approved|verified|green|ready|clean)\b/i.test(body);
    return hasSuccess && !hasNegative ? 'tldr-success' : 'tldr-info';
  }

  if (/^(?:needs\s+your\s+input|next\s+steps|action\s+needed)\b/i.test(text)) {
    return 'attention';
  }

  return null;
}

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function hasUnsafeControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export function parseFileTarget(raw: string): ParsedFileTarget | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#') || hasUnsafeControlChars(trimmed)) {
    return null;
  }

  // Reject protocol-relative URLs (e.g. //evil.com/path).
  if (trimmed.startsWith('//')) {
    return null;
  }

  let candidate = trimmed;

  // Reject explicit schemes (javascript:, data:, vbscript:, mailto:, etc.)
  // except local file:/// URIs and Windows drive paths (e.g. C:\ or C:/).
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/.exec(candidate);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    const isWindowsDrive = scheme.length === 1 && /^[\\/]/.test(schemeMatch[2]);
    if (!isWindowsDrive) {
      if (scheme === 'file' && schemeMatch[2].startsWith('///')) {
        // Strip file:// so ///abs/path becomes /abs/path.
        candidate = schemeMatch[2].slice(2);
      } else {
        return null;
      }
    }
  }

  if (!candidate || candidate.startsWith('//') || hasUnsafeControlChars(candidate)) {
    return null;
  }

  let pathPart = candidate;
  let line: number | null = null;
  let col: number | null = null;

  const hashIdx = candidate.indexOf('#');
  if (hashIdx >= 0) {
    pathPart = candidate.slice(0, hashIdx);
    const fragment = candidate.slice(hashIdx + 1);
    const lineMatch = /^L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i.exec(fragment);
    if (lineMatch) {
      line = Number(lineMatch[1]);
      if (lineMatch[2]) {
        col = Number(lineMatch[2]);
      }
    }
  } else {
    // Support path:line or path:line:col (without matching Windows drive colon).
    const colonLineMatch = /^(.+):(\d+)(?::(\d+))?$/.exec(candidate);
    if (colonLineMatch && !/^[a-zA-Z]$/.test(colonLineMatch[1])) {
      pathPart = colonLineMatch[1];
      line = Number(colonLineMatch[2]);
      if (colonLineMatch[3]) {
        col = Number(colonLineMatch[3]);
      }
    }
  }

  if (!pathPart) {
    return null;
  }

  return {
    copyText: candidate,
    pathPart,
    line,
    col,
  };
}

export function buildVscodeUrl(target: ParsedFileTarget, projectPath?: string): string | null {
  const normalizedTarget = target.pathPart.replace(/\\/g, '/');
  const isWindowsAbs = /^[a-zA-Z]:\//.test(normalizedTarget);
  const isPosixAbs = normalizedTarget.startsWith('/');

  let combined: string;
  if (isPosixAbs || isWindowsAbs) {
    combined = normalizedTarget;
  } else {
    const base = projectPath?.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!base) {
      return null;
    }
    const rel = normalizedTarget.replace(/^\.\//, '').replace(/^\/+/, '');
    combined = `${base}/${rel}`;
  }

  const rawSegments = combined.split('/');
  const resolved: string[] = [];
  let drivePrefix: string | null = null;

  for (let idx = 0; idx < rawSegments.length; idx += 1) {
    const seg = safeDecodeURIComponent(rawSegments[idx]);
    if (!seg || seg === '.') {
      continue;
    }
    if (hasUnsafeControlChars(seg)) {
      return null;
    }
    if (idx === 0 && /^[a-zA-Z]:$/.test(seg)) {
      drivePrefix = seg;
      continue;
    }
    if (seg === '..') {
      if (resolved.length > 0) {
        resolved.pop();
      }
      continue;
    }
    resolved.push(seg);
  }

  if (resolved.length === 0 && !drivePrefix) {
    return null;
  }

  const encodedPath = [
    ...(drivePrefix ? [drivePrefix] : []),
    ...resolved.map((seg) => encodeURIComponent(seg)),
  ].join('/');

  const lineSuffix =
    target.line !== null
      ? target.col !== null
        ? `:${target.line}:${target.col}`
        : `:${target.line}`
      : '';

  return `vscode://file/${encodedPath}${lineSuffix}`;
}

export function splitPlainWithMentions(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  const regex = /@[a-zA-Z0-9_-]+/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const idx = match.index;
    const prevChar = idx > 0 ? text[idx - 1] : '';
    // Skip email-like patterns (e.g. user@example.com)
    if (prevChar && /[a-zA-Z0-9._-]/.test(prevChar)) {
      continue;
    }

    if (idx > lastIndex) {
      nodes.push({ type: 'text', value: text.slice(lastIndex, idx) });
    }

    const token = match[0];
    nodes.push({
      type: 'mention',
      raw: token,
      handle: token.slice(1).toLowerCase(),
    });
    lastIndex = idx + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push({ type: 'text', value: text.slice(lastIndex) });
  }

  return nodes;
}

const WORD_CHAR_RE = /[a-zA-Z0-9_]/;

function isWordBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  return !WORD_CHAR_RE.test(text[index - 1]);
}

function isWordBoundaryAfter(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  return !WORD_CHAR_RE.test(text[endIndex]);
}

function matchUnderscoreEmphasis(
  text: string,
  start: number
): { kind: 'strong' | 'em'; inner: string; end: number } | null {
  if (text[start] !== '_') return null;
  // Opening underscore must be at a word boundary (prev char not alphanumeric).
  if (!isWordBoundaryBefore(text, start)) return null;

  // Try double underscore __bold__ first
  if (text[start + 1] === '_') {
    const innerStart = start + 2;
    if (innerStart >= text.length || /\s/.test(text[innerStart])) return null;
    let search = innerStart;
    while (search < text.length) {
      const closeIdx = text.indexOf('__', search);
      if (closeIdx === -1) break;
      const beforeClose = text[closeIdx - 1];
      const end = closeIdx + 2;
      if (
        closeIdx > innerStart &&
        beforeClose &&
        !/\s/.test(beforeClose) &&
        isWordBoundaryAfter(text, end)
      ) {
        return { kind: 'strong', inner: text.slice(innerStart, closeIdx), end };
      }
      search = closeIdx + 1;
    }
    return null;
  }

  // Single underscore _italic_
  const innerStart = start + 1;
  if (innerStart >= text.length || /\s/.test(text[innerStart])) return null;
  let search = innerStart;
  while (search < text.length) {
    const closeIdx = text.indexOf('_', search);
    if (closeIdx === -1) break;
    // Skip doubled underscores inside
    if (text[closeIdx + 1] === '_') {
      search = closeIdx + 2;
      continue;
    }
    const beforeClose = text[closeIdx - 1];
    const end = closeIdx + 1;
    if (
      closeIdx > innerStart &&
      beforeClose &&
      !/\s/.test(beforeClose) &&
      isWordBoundaryAfter(text, end)
    ) {
      return { kind: 'em', inner: text.slice(innerStart, closeIdx), end };
    }
    search = closeIdx + 1;
  }
  return null;
}

export function parseInline(text: string, inLink = false): InlineNode[] {
  const nodes: InlineNode[] = [];
  // Match links BEFORE inline code so [`index.ts`](server/index.ts) is parsed as a link.
  // Also handles word-boundary __bold__ and _italic_ via scanner below so snake_case stays intact.
  const tokenRegex =
    /(\[([^\]\n]+)\]\(([^)\s]+)\))|(`[^`\n]+`)|(\*\*([^*\n]+(?:\*(?!\*)[^*\n]+)*)\*\*)|(~~([^~\n]+(?:~(?!~)[^~\n]+)*)~~)|(\*([^*\n]+)\*)|(__|_)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushPlain = (plain: string) => {
    if (plain) {
      nodes.push(...splitPlainWithMentions(plain));
    }
  };

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match[11]) {
      const em = matchUnderscoreEmphasis(text, match.index);
      if (!em) {
        // Not a valid word-boundary emphasis; keep literal character and advance cleanly.
        if (match[11] === '__') {
          tokenRegex.lastIndex = match.index + 1;
        }
        continue;
      }
      if (match.index > lastIndex) {
        pushPlain(text.slice(lastIndex, match.index));
      }
      nodes.push({
        type: em.kind,
        children: parseInline(em.inner, inLink),
      });
      lastIndex = em.end;
      tokenRegex.lastIndex = em.end;
      continue;
    }

    if (match.index > lastIndex) {
      pushPlain(text.slice(lastIndex, match.index));
    }

    const full = match[0];

    if (match[1] && match[2] !== undefined && match[3] !== undefined) {
      const label = match[2];
      const url = match[3];
      const labelNodes = parseInline(label, true);
      if (inLink) {
        nodes.push(...labelNodes);
      } else if (isSafeHttpUrl(url)) {
        nodes.push({ type: 'link', url, children: labelNodes });
      } else {
        const fileTarget = parseFileTarget(url);
        if (fileTarget) {
          nodes.push({ type: 'file_link', target: fileTarget, children: labelNodes });
        } else {
          nodes.push(...labelNodes);
        }
      }
    } else if (match[4]) {
      nodes.push({ type: 'code', value: match[4].slice(1, -1) });
    } else if (match[5] && match[6] !== undefined) {
      nodes.push({ type: 'strong', children: parseInline(match[6], inLink) });
    } else if (match[7] && match[8] !== undefined) {
      nodes.push({ type: 'del', children: parseInline(match[8], inLink) });
    } else if (match[9] && match[10] !== undefined) {
      nodes.push({ type: 'em', children: parseInline(match[10], inLink) });
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    pushPlain(text.slice(lastIndex));
  }

  return nodes;
}

export function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

export function parseTableDelimiter(line: string): TableAlign[] | null {
  if (!line.includes('|')) {
    return null;
  }
  const cells = splitTableRow(line);
  if (cells.length === 0) {
    return null;
  }
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) {
      return null;
    }
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) {
      aligns.push('center');
    } else if (right) {
      aligns.push('right');
    } else {
      aligns.push('left');
    }
  }
  return aligns;
}

export function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) {
    return false;
  }
  const headerLine = lines[index];
  const delimLine = lines[index + 1];
  if (!headerLine.includes('|') || !delimLine.includes('|')) {
    return false;
  }
  const aligns = parseTableDelimiter(delimLine);
  if (!aligns) {
    return false;
  }
  const headers = splitTableRow(headerLine);
  return headers.length === aligns.length;
}

export function isHorizontalRule(line: string): boolean {
  return /^\s*(?:[-*_]\s*){3,}$/.test(line);
}

const UL_ITEM_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_ITEM_RE = /^(\s*)\d+\.\s+(.*)$/;

function getIndentWidth(rawIndent: string): number {
  let width = 0;
  for (const ch of rawIndent) {
    width += ch === '\t' ? 2 : 1;
  }
  return width;
}

function matchListItem(line: string): { ordered: boolean; indent: number; text: string } | null {
  const ul = UL_ITEM_RE.exec(line);
  if (ul) {
    return { ordered: false, indent: getIndentWidth(ul[1]), text: ul[3] };
  }
  const ol = OL_ITEM_RE.exec(line);
  if (ol) {
    return { ordered: true, indent: getIndentWidth(ol[1]), text: ol[2] };
  }
  return null;
}

const DETAILS_OPEN_LINE_RE = /^\s*<details(?:\s[^>]*)?>/i;
const DETAILS_TAG_RE = /<\/?details(?:\s[^>]*)?>/gi;
const SUMMARY_BLOCK_RE = /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/i;

function parseDetailsBlock(
  lines: string[],
  startIndex: number
): { block: BlockNode; nextIndex: number; trailing: string } | null {
  const firstLine = lines[startIndex];
  const openMatch = DETAILS_OPEN_LINE_RE.exec(firstLine);
  if (!openMatch) {
    return null;
  }

  const innerLines: string[] = [];
  let depth = 1;
  let inFence = false;
  let foundClose = false;
  let nextIndex = startIndex + 1;
  let trailing = '';

  const scanLineForTags = (segment: string, isFirstSegment: boolean): boolean => {
    DETAILS_TAG_RE.lastIndex = 0;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = DETAILS_TAG_RE.exec(segment)) !== null) {
      const isClose = tagMatch[0].startsWith('</');
      depth += isClose ? -1 : 1;
      if (depth === 0) {
        const beforeClose = segment.slice(0, tagMatch.index);
        if (beforeClose || !isFirstSegment) {
          innerLines.push(beforeClose);
        }
        trailing = segment.slice(tagMatch.index + tagMatch[0].length);
        foundClose = true;
        return true;
      }
    }
    if (segment || !isFirstSegment) {
      innerLines.push(segment);
    }
    return false;
  };

  const firstRest = firstLine.slice(openMatch[0].length);
  if (!scanLineForTags(firstRest, true)) {
    for (let j = startIndex + 1; j < lines.length; j += 1) {
      const current = lines[j];
      if (!inFence && /^```[^\s`]*\s*$/.test(current)) {
        inFence = true;
        innerLines.push(current);
        continue;
      }
      if (inFence && /^```\s*$/.test(current)) {
        inFence = false;
        innerLines.push(current);
        continue;
      }
      if (inFence) {
        innerLines.push(current);
        continue;
      }
      if (scanLineForTags(current, false)) {
        nextIndex = j + 1;
        break;
      }
    }
  }

  if (!foundClose) {
    return null;
  }

  const innerRaw = innerLines.join('\n');
  const summaryMatch = SUMMARY_BLOCK_RE.exec(innerRaw);
  const summaryText = summaryMatch
    ? summaryMatch[1].replace(/\n+/g, ' ').trim()
    : 'Details';
  const bodyRaw = summaryMatch ? innerRaw.slice(summaryMatch[0].length) : innerRaw;

  return {
    block: {
      type: 'details',
      summary: parseInline(summaryText || 'Details'),
      children: parseMarkdownBlocks(bodyRaw),
    },
    nextIndex,
    trailing,
  };
}

function isBlockStart(line: string): boolean {
  return (
    /^```/.test(line) ||
    /^#{1,6}\s+/.test(line) ||
    /^>\s?/.test(line) ||
    UL_ITEM_RE.test(line) ||
    OL_ITEM_RE.test(line) ||
    isHorizontalRule(line)
  );
}

function parseListBlock(
  lines: string[],
  startIndex: number,
  baseIndent: number,
  ordered: boolean
): { block: BlockNode; nextIndex: number } {
  const items: ListItemNode[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) break;

    const itemMatch = matchListItem(line);
    if (!itemMatch) break;

    // Item belongs to an outer list
    if (itemMatch.indent < baseIndent) break;

    // Same level, but switched between ul and ol -> end this list so the next list renders properly
    if (itemMatch.indent === baseIndent && itemMatch.ordered !== ordered) break;

    // Nested list starting unexpectedly before any item exists (safety guard)
    if (itemMatch.indent > baseIndent && items.length === 0) break;

    let text = itemMatch.text;
    let isTask = false;
    let checked = false;
    if (!ordered) {
      const taskMatch = /^\[([ xX])\](?:\s+(.*))?$/.exec(text);
      if (taskMatch) {
        isTask = true;
        checked = taskMatch[1].toLowerCase() === 'x';
        text = taskMatch[2] ?? '';
      }
    }

    const childBlocks: BlockNode[] = [];
    i += 1;

    // Collect nested list items indented by at least 2 spaces relative to baseIndent
    // (or any strictly greater indent if nested immediately under this item).
    while (i < lines.length) {
      const nextLine = lines[i];
      if (!nextLine.trim()) {
        // Peek ahead: if a nested list continues after a blank line, keep consuming; otherwise stop.
        let peek = i + 1;
        while (peek < lines.length && !lines[peek].trim()) peek += 1;
        const peekMatch = peek < lines.length ? matchListItem(lines[peek]) : null;
        if (peekMatch && peekMatch.indent >= baseIndent + 2) {
          i = peek;
          continue;
        }
        break;
      }

      const nextMatch = matchListItem(nextLine);
      if (nextMatch && nextMatch.indent > baseIndent) {
        const nested = parseListBlock(lines, i, nextMatch.indent, nextMatch.ordered);
        childBlocks.push(nested.block);
        i = nested.nextIndex;
        continue;
      }
      break;
    }

    items.push({
      isTask,
      checked,
      inline: parseInline(text),
      children: childBlocks,
    });
  }

  const hasTasks = !ordered && items.some((item) => item.isTask);
  const allTasks = hasTasks && items.every((item) => item.isTask);

  return {
    block: {
      type: 'list',
      ordered,
      items,
      hasTasks,
      allTasks,
    },
    nextIndex: i,
  };
}

export function parseMarkdownBlocks(raw: string): BlockNode[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([^\s`]*)\s*$/.exec(line);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && /^```\s*$/.test(lines[i])) {
        i += 1;
      }
      blocks.push({ type: 'code_block', lang, code: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Heading (# - ######)
    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({
        type: 'heading',
        level,
        children: parseInline(headingMatch[2]),
      });
      i += 1;
      continue;
    }

    // GFM Table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]).map((cell) => parseInline(cell));
      const aligns = parseTableDelimiter(lines[i + 1])!;
      i += 2;
      const rows: InlineNode[][][] = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !isBlockStart(lines[i]) &&
        lines[i].includes('|')
      ) {
        const parsedRow = splitTableRow(lines[i]);
        const normalizedRow: InlineNode[][] = [];
        for (let c = 0; c < headers.length; c += 1) {
          normalizedRow.push(parseInline(parsedRow[c] ?? ''));
        }
        rows.push(normalizedRow);
        i += 1;
      }
      blocks.push({ type: 'table', headers, aligns, rows });
      continue;
    }

    // Collapsible <details> block
    if (DETAILS_OPEN_LINE_RE.test(line)) {
      const parsedDetails = parseDetailsBlock(lines, i);
      if (parsedDetails) {
        blocks.push(parsedDetails.block);
        i = parsedDetails.nextIndex;
        if (parsedDetails.trailing.trim()) {
          blocks.push(...parseMarkdownBlocks(parsedDetails.trailing));
        }
        continue;
      }
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({
        type: 'blockquote',
        children: parseMarkdownBlocks(quoteLines.join('\n')),
      });
      continue;
    }

    // Lists (unordered, ordered, task lists, nested indented lists)
    const listMatch = matchListItem(line);
    if (listMatch) {
      const { block, nextIndex } = parseListBlock(lines, i, listMatch.indent, listMatch.ordered);
      blocks.push(block);
      i = nextIndex;
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !isBlockStart(lines[i]) &&
      !isTableStart(lines, i)
    ) {
      if (
        paraLines.length > 0 &&
        DETAILS_OPEN_LINE_RE.test(lines[i]) &&
        parseDetailsBlock(lines, i) !== null
      ) {
        break;
      }
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({
        type: 'paragraph',
        lines: paraLines.map((l) => parseInline(l)),
      });
    } else {
      i += 1;
    }
  }

  return blocks;
}
