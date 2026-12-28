import './markdown.css';
import { Check, Copy, ExternalLink, FileCode2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

interface MarkdownProps {
  content: string;
  knownAgentNames?: Set<string>;
  projectPath?: string;
}

type TableAlign = 'left' | 'center' | 'right';

interface ParsedFileTarget {
  copyText: string;
  pathPart: string;
  line: number | null;
  col: number | null;
}

const EMPTY_AGENTS = new Set<string>();

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hasUnsafeControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function parseFileTarget(raw: string): ParsedFileTarget | null {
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

function buildVscodeUrl(target: ParsedFileTarget, projectPath?: string): string | null {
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

async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand fallback.
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  textarea.style.top = '-9999px';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

function useCopyFeedback(timeoutMs = 1600) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copy = async (text: string) => {
    const ok = await copyToClipboard(text);
    if (!ok) {
      return;
    }
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, timeoutMs);
  };

  return { copied, copy };
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const { copied, copy } = useCopyFeedback();

  return (
    <div className="md-code-wrap">
      <div className="md-code-header">
        <span className={`md-code-lang${lang ? '' : ' is-empty'}`}>{lang || 'code'}</span>
        <button
          type="button"
          className={`md-copy-btn${copied ? ' is-copied' : ''}`}
          onClick={() => void copy(code)}
          title={copied ? 'Copied to clipboard' : 'Copy code'}
          aria-label={copied ? 'Copied code to clipboard' : 'Copy code'}
        >
          {copied ? <Check size={12} strokeWidth={2.25} /> : <Copy size={12} strokeWidth={2} />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function FileLink({
  target,
  vscodeUrl,
  children,
}: {
  target: string;
  vscodeUrl: string | null;
  children: ReactNode;
}) {
  const { copied, copy } = useCopyFeedback();

  return (
    <span className="md-file-ref">
      <button
        type="button"
        className={`md-file-btn${copied ? ' is-copied' : ''}`}
        onClick={() => void copy(target)}
        title={copied ? `Copied ${target}` : `Copy path: ${target}`}
        aria-label={copied ? `Copied path ${target}` : `Copy path ${target}`}
      >
        {copied ? (
          <Check size={12} strokeWidth={2.25} className="md-file-btn-icon" />
        ) : (
          <FileCode2 size={12} strokeWidth={1.9} className="md-file-btn-icon" />
        )}
        <span>{children}</span>
        {copied && <span className="md-file-copied">Copied</span>}
      </button>
      {vscodeUrl && (
        <a
          className="md-file-vscode"
          href={vscodeUrl}
          title={`Open in VS Code: ${target}`}
          aria-label={`Open ${target} in VS Code`}
        >
          <ExternalLink size={11} strokeWidth={2} />
        </a>
      )}
    </span>
  );
}

function renderPlainWithMentions(
  text: string,
  knownAgentNames: Set<string>,
  keyPrefix: string
): ReactNode[] {
  const nodes: ReactNode[] = [];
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
      nodes.push(text.slice(lastIndex, idx));
    }

    const token = match[0];
    const handle = token.slice(1).toLowerCase();
    const known = knownAgentNames.has(handle);
    nodes.push(
      <span key={`${keyPrefix}-m-${idx}`} className={`message-inline-mention${known ? ' known' : ''}`}>
        {token}
      </span>
    );
    lastIndex = idx + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function renderInline(
  text: string,
  knownAgentNames: Set<string>,
  projectPath: string | undefined,
  keyPrefix: string,
  inLink = false
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Match links BEFORE inline code so [`index.ts`](server/index.ts) is parsed as a link.
  // Matches: [label](url) | `code` | **bold** | ~~strikethrough~~ | *italic*
  const tokenRegex =
    /(\[([^\]\n]+)\]\(([^)\s]+)\))|(`[^`\n]+`)|(\*\*([^*\n]+(?:\*(?!\*)[^*\n]+)*)\*\*)|(~~([^~\n]+(?:~(?!~)[^~\n]+)*)~~)|(\*([^*\n]+)\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const plain = text.slice(lastIndex, match.index);
      nodes.push(...renderPlainWithMentions(plain, knownAgentNames, `${keyPrefix}-p-${partIdx++}`));
    }

    const full = match[0];
    const key = `${keyPrefix}-t-${partIdx++}`;

    if (match[1] && match[2] !== undefined && match[3] !== undefined) {
      const label = match[2];
      const url = match[3];
      const labelNodes = renderInline(label, knownAgentNames, projectPath, key, true);
      if (inLink) {
        nodes.push(...labelNodes);
      } else if (isSafeHttpUrl(url)) {
        nodes.push(
          <a key={key} className="md-link" href={url} target="_blank" rel="noopener noreferrer">
            {labelNodes}
          </a>
        );
      } else {
        const fileTarget = parseFileTarget(url);
        if (fileTarget) {
          const vscodeUrl = projectPath?.trim() ? buildVscodeUrl(fileTarget, projectPath) : null;
          nodes.push(
            <FileLink key={key} target={fileTarget.copyText} vscodeUrl={vscodeUrl}>
              {labelNodes}
            </FileLink>
          );
        } else {
          nodes.push(...labelNodes);
        }
      }
    } else if (match[4]) {
      // Inline code
      nodes.push(
        <code key={key} className="md-inline-code">
          {match[4].slice(1, -1)}
        </code>
      );
    } else if (match[5] && match[6] !== undefined) {
      // Bold
      nodes.push(
        <strong key={key}>
          {renderInline(match[6], knownAgentNames, projectPath, key, inLink)}
        </strong>
      );
    } else if (match[7] && match[8] !== undefined) {
      // Strikethrough
      nodes.push(
        <del key={key} className="md-del">
          {renderInline(match[8], knownAgentNames, projectPath, key, inLink)}
        </del>
      );
    } else if (match[9] && match[10] !== undefined) {
      // Italic
      nodes.push(
        <em key={key}>
          {renderInline(match[10], knownAgentNames, projectPath, key, inLink)}
        </em>
      );
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    nodes.push(
      ...renderPlainWithMentions(text.slice(lastIndex), knownAgentNames, `${keyPrefix}-tail`)
    );
  }

  return nodes;
}

function renderTextWithBreaks(
  lines: string[],
  knownAgentNames: Set<string>,
  projectPath: string | undefined,
  keyPrefix: string
): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      out.push(<br key={`${keyPrefix}-br-${i}`} />);
    }
    out.push(...renderInline(lines[i], knownAgentNames, projectPath, `${keyPrefix}-l-${i}`));
  }
  return out;
}

function splitTableRow(line: string): string[] {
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

function parseTableDelimiter(line: string): TableAlign[] | null {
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

function isTableStart(lines: string[], index: number): boolean {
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

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:[-*_]\s*){3,}$/.test(line);
}

function isBlockStart(line: string): boolean {
  return (
    /^```/.test(line) ||
    /^#{1,4}\s+/.test(line) ||
    /^>\s?/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line) ||
    isHorizontalRule(line)
  );
}

function parseBlocks(
  raw: string,
  knownAgentNames: Set<string>,
  projectPath: string | undefined,
  keyPrefix: string
): ReactNode[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const key = `${keyPrefix}-b-${blockIdx++}`;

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
      blocks.push(<CodeBlock key={key} lang={lang} code={codeLines.join('\n')} />);
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push(<hr key={key} className="md-hr" />);
      i += 1;
      continue;
    }

    // Heading (# - ####)
    const headingMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = renderInline(headingMatch[2], knownAgentNames, projectPath, key);
      if (level === 1) {
        blocks.push(<h1 key={key} className="md-h1">{content}</h1>);
      } else if (level === 2) {
        blocks.push(<h2 key={key} className="md-h2">{content}</h2>);
      } else if (level === 3) {
        blocks.push(<h3 key={key} className="md-h3">{content}</h3>);
      } else {
        blocks.push(<h4 key={key} className="md-h4">{content}</h4>);
      }
      i += 1;
      continue;
    }

    // GFM Table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      const aligns = parseTableDelimiter(lines[i + 1])!;
      i += 2;
      const bodyRows: string[][] = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !isBlockStart(lines[i]) &&
        lines[i].includes('|')
      ) {
        const parsedRow = splitTableRow(lines[i]);
        const normalizedRow: string[] = [];
        for (let c = 0; c < headers.length; c += 1) {
          normalizedRow.push(parsedRow[c] ?? '');
        }
        bodyRows.push(normalizedRow);
        i += 1;
      }
      blocks.push(
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((header, colIdx) => (
                  <th
                    key={`${key}-th-${colIdx}`}
                    style={{ textAlign: aligns[colIdx] }}
                  >
                    {renderInline(header, knownAgentNames, projectPath, `${key}-th-${colIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            {bodyRows.length > 0 && (
              <tbody>
                {bodyRows.map((row, rowIdx) => (
                  <tr key={`${key}-tr-${rowIdx}`}>
                    {row.map((cell, colIdx) => (
                      <td
                        key={`${key}-td-${rowIdx}-${colIdx}`}
                        style={{ textAlign: aligns[colIdx] }}
                      >
                        {renderInline(
                          cell,
                          knownAgentNames,
                          projectPath,
                          `${key}-td-${rowIdx}-${colIdx}`
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      );
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={key} className="md-blockquote">
          {parseBlocks(quoteLines.join('\n'), knownAgentNames, projectPath, `${key}-q`)}
        </blockquote>
      );
      continue;
    }

    // Unordered list (including GFM task list items)
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i += 1;
      }
      const parsedItems = items.map((item) => {
        const taskMatch = /^\[([ xX])\](?:\s+(.*))?$/.exec(item);
        if (taskMatch) {
          return {
            isTask: true,
            checked: taskMatch[1].toLowerCase() === 'x',
            text: taskMatch[2] ?? '',
          };
        }
        return { isTask: false, checked: false, text: item };
      });
      const hasTasks = parsedItems.some((item) => item.isTask);
      const allTasks = hasTasks && parsedItems.every((item) => item.isTask);
      const listClass = allTasks
        ? 'md-list md-task-list'
        : hasTasks
          ? 'md-list md-mixed-list'
          : 'md-list';
      blocks.push(
        <ul key={key} className={listClass}>
          {parsedItems.map((item, idx) => {
            const itemKey = `${key}-li-${idx}`;
            if (item.isTask) {
              return (
                <li
                  key={itemKey}
                  className={`md-task-item${item.checked ? ' is-checked' : ''}`}
                >
                  <input
                    type="checkbox"
                    className="md-task-checkbox"
                    checked={item.checked}
                    disabled
                    readOnly
                    aria-label={item.checked ? 'Completed task' : 'Incomplete task'}
                  />
                  <span className="md-task-label">
                    {renderInline(item.text, knownAgentNames, projectPath, itemKey)}
                  </span>
                </li>
              );
            }
            return (
              <li key={itemKey}>
                {renderInline(item.text, knownAgentNames, projectPath, itemKey)}
              </li>
            );
          })}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={key} className="md-list md-ol">
          {items.map((item, idx) => (
            <li key={`${key}-ol-${idx}`}>
              {renderInline(item, knownAgentNames, projectPath, `${key}-ol-${idx}`)}
            </li>
          ))}
        </ol>
      );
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
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push(
        <p key={key} className="md-p">
          {renderTextWithBreaks(paraLines, knownAgentNames, projectPath, key)}
        </p>
      );
    } else {
      // Safety guard against non-progress
      i += 1;
    }
  }

  return blocks;
}

export function Markdown({ content, knownAgentNames = EMPTY_AGENTS, projectPath }: MarkdownProps) {
  return (
    <div className="md-content">
      {parseBlocks(content, knownAgentNames, projectPath, 'md')}
    </div>
  );
}
