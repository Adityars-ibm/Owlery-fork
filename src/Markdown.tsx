import type { ReactNode } from 'react';

interface MarkdownProps {
  content: string;
  knownAgentNames?: Set<string>;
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
  keyPrefix: string
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Match links BEFORE inline code so [`index.ts`](server/index.ts) is parsed as a link.
  // Matches: [label](url) | `code` | **bold** | *italic*
  const tokenRegex = /(\[([^\]\n]+)\]\(([^)\s]+)\))|(`[^`\n]+`)|(\*\*([^*\n]+(?:\*(?!\*)[^*\n]+)*)\*\*)|(\*([^*\n]+)\*)/g;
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
      // Link: allow clickable <a> strictly for http/https; otherwise render label cleanly (handles [`file`](path))
      const label = match[2];
      const url = match[3];
      if (isSafeHttpUrl(url)) {
        nodes.push(
          <a key={key} className="md-link" href={url} target="_blank" rel="noopener noreferrer">
            {renderInline(label, knownAgentNames, key)}
          </a>
        );
      } else {
        nodes.push(...renderInline(label, knownAgentNames, key));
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
        <strong key={key}>{renderInline(match[6], knownAgentNames, key)}</strong>
      );
    } else if (match[7] && match[8] !== undefined) {
      // Italic
      nodes.push(
        <em key={key}>{renderInline(match[8], knownAgentNames, key)}</em>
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
  keyPrefix: string
): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      out.push(<br key={`${keyPrefix}-br-${i}`} />);
    }
    out.push(...renderInline(lines[i], knownAgentNames, `${keyPrefix}-l-${i}`));
  }
  return out;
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
      blocks.push(
        <div key={key} className="md-code-wrap">
          {lang && <span className="md-code-lang">{lang}</span>}
          <pre className="md-pre">
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>
      );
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
      const content = renderInline(headingMatch[2], knownAgentNames, key);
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

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={key} className="md-blockquote">
          {parseBlocks(quoteLines.join('\n'), knownAgentNames, `${key}-q`)}
        </blockquote>
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={key} className="md-list">
          {items.map((item, idx) => (
            <li key={`${key}-li-${idx}`}>{renderInline(item, knownAgentNames, `${key}-li-${idx}`)}</li>
          ))}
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
            <li key={`${key}-ol-${idx}`}>{renderInline(item, knownAgentNames, `${key}-ol-${idx}`)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push(
        <p key={key} className="md-p">
          {renderTextWithBreaks(paraLines, knownAgentNames, key)}
        </p>
      );
    } else {
      // Safety guard against non-progress
      i += 1;
    }
  }

  return blocks;
}

export function Markdown({ content, knownAgentNames = EMPTY_AGENTS }: MarkdownProps) {
  return <div className="md-content">{parseBlocks(content, knownAgentNames, 'md')}</div>;
}
