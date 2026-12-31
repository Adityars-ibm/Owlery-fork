import './markdown.css';
import { Check, Copy, ExternalLink, FileCode2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ICON_SIZE, ICON_STROKE } from './icons';
import {
  buildVscodeUrl,
  classifyBlockquoteCallout,
  parseMarkdownBlocks,
  type BlockNode,
  type InlineNode,
  type ListItemNode,
} from './markdownParser';

interface MarkdownProps {
  content: string;
  knownAgentNames?: Set<string>;
  projectPath?: string;
}

const EMPTY_AGENTS = new Set<string>();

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
          {copied ? (
            <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          ) : (
            <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          )}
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
          <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="md-file-btn-icon" />
        ) : (
          <FileCode2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="md-file-btn-icon" />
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
          <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        </a>
      )}
    </span>
  );
}

function renderInlineNodes(
  nodes: InlineNode[],
  knownAgentNames: Set<string>,
  projectPath: string | undefined,
  keyPrefix: string
): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-i-${idx}`;
    switch (node.type) {
      case 'text':
        return node.value;
      case 'mention': {
        const known = knownAgentNames.has(node.handle);
        return (
          <span key={key} className={`message-inline-mention${known ? ' known' : ''}`}>
            {node.raw}
          </span>
        );
      }
      case 'code':
        return (
          <code key={key} className="md-inline-code">
            {node.value}
          </code>
        );
      case 'strong':
        return (
          <strong key={key}>
            {renderInlineNodes(node.children, knownAgentNames, projectPath, key)}
          </strong>
        );
      case 'em':
        return (
          <em key={key}>
            {renderInlineNodes(node.children, knownAgentNames, projectPath, key)}
          </em>
        );
      case 'del':
        return (
          <del key={key} className="md-del">
            {renderInlineNodes(node.children, knownAgentNames, projectPath, key)}
          </del>
        );
      case 'link':
        return (
          <a key={key} className="md-link" href={node.url} target="_blank" rel="noopener noreferrer">
            {renderInlineNodes(node.children, knownAgentNames, projectPath, key)}
          </a>
        );
      case 'file_link': {
        const vscodeUrl = projectPath?.trim() ? buildVscodeUrl(node.target, projectPath) : null;
        return (
          <FileLink key={key} target={node.target.copyText} vscodeUrl={vscodeUrl}>
            {renderInlineNodes(node.children, knownAgentNames, projectPath, key)}
          </FileLink>
        );
      }
    }
  });
}

function renderListItem(
  item: ListItemNode,
  knownAgentNames: Set<string>,
  projectPath: string | undefined,
  itemKey: string
): ReactNode {
  const inlineContent = renderInlineNodes(item.inline, knownAgentNames, projectPath, itemKey);
  const nestedContent =
    item.children.length > 0
      ? renderBlocks(item.children, knownAgentNames, projectPath, `${itemKey}-c`)
      : null;

  if (item.isTask) {
    return (
      <li key={itemKey} className={`md-task-item${item.checked ? ' is-checked' : ''}`}>
        <input
          type="checkbox"
          className="md-task-checkbox"
          checked={item.checked}
          disabled
          readOnly
          aria-label={item.checked ? 'Completed task' : 'Incomplete task'}
        />
        <span className="md-task-label">
          {inlineContent}
          {nestedContent}
        </span>
      </li>
    );
  }

  return (
    <li key={itemKey}>
      {inlineContent}
      {nestedContent}
    </li>
  );
}

function renderBlocks(
  blocks: BlockNode[],
  knownAgentNames: Set<string>,
  projectPath: string | undefined,
  keyPrefix: string
): ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-b-${idx}`;
    switch (block.type) {
      case 'code_block':
        return <CodeBlock key={key} lang={block.lang} code={block.code} />;
      case 'hr':
        return <hr key={key} className="md-hr" />;
      case 'heading': {
        const content = renderInlineNodes(block.children, knownAgentNames, projectPath, key);
        switch (block.level) {
          case 1:
            return (
              <h1 key={key} className="md-h1">
                {content}
              </h1>
            );
          case 2:
            return (
              <h2 key={key} className="md-h2">
                {content}
              </h2>
            );
          case 3:
            return (
              <h3 key={key} className="md-h3">
                {content}
              </h3>
            );
          case 4:
            return (
              <h4 key={key} className="md-h4">
                {content}
              </h4>
            );
          case 5:
            return (
              <h5 key={key} className="md-h5">
                {content}
              </h5>
            );
          case 6:
            return (
              <h6 key={key} className="md-h6">
                {content}
              </h6>
            );
        }
        return null;
      }
      case 'table':
        return (
          <div key={key} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {block.headers.map((header, colIdx) => (
                    <th key={`${key}-th-${colIdx}`} style={{ textAlign: block.aligns[colIdx] }}>
                      {renderInlineNodes(
                        header,
                        knownAgentNames,
                        projectPath,
                        `${key}-th-${colIdx}`
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              {block.rows.length > 0 && (
                <tbody>
                  {block.rows.map((row, rowIdx) => (
                    <tr key={`${key}-tr-${rowIdx}`}>
                      {row.map((cell, colIdx) => (
                        <td
                          key={`${key}-td-${rowIdx}-${colIdx}`}
                          style={{ textAlign: block.aligns[colIdx] }}
                        >
                          {renderInlineNodes(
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
      case 'blockquote': {
        const calloutKind = classifyBlockquoteCallout(block.children);
        const calloutClass =
          calloutKind === 'tldr-success'
            ? 'md-blockquote md-callout-tldr md-callout-success'
            : calloutKind === 'tldr-info'
              ? 'md-blockquote md-callout-tldr md-callout-info'
              : calloutKind === 'attention'
                ? 'md-blockquote md-callout-attention'
                : 'md-blockquote';
        return (
          <blockquote key={key} className={calloutClass}>
            {renderBlocks(block.children, knownAgentNames, projectPath, `${key}-q`)}
          </blockquote>
        );
      }
      case 'details':
        return (
          <details key={key} className="md-details">
            <summary className="md-details-summary">
              {renderInlineNodes(block.summary, knownAgentNames, projectPath, `${key}-s`)}
            </summary>
            <div className="md-details-body">
              {renderBlocks(block.children, knownAgentNames, projectPath, `${key}-d`)}
            </div>
          </details>
        );
      case 'list': {
        if (block.ordered) {
          return (
            <ol key={key} className="md-list md-ol">
              {block.items.map((item, itemIdx) =>
                renderListItem(item, knownAgentNames, projectPath, `${key}-ol-${itemIdx}`)
              )}
            </ol>
          );
        }
        const listClass = block.allTasks
          ? 'md-list md-task-list'
          : block.hasTasks
            ? 'md-list md-mixed-list'
            : 'md-list';
        return (
          <ul key={key} className={listClass}>
            {block.items.map((item, itemIdx) =>
              renderListItem(item, knownAgentNames, projectPath, `${key}-li-${itemIdx}`)
            )}
          </ul>
        );
      }
      case 'paragraph':
        return (
          <p key={key} className="md-p">
            {block.lines.flatMap((lineNodes, lineIdx) => {
              const rendered = renderInlineNodes(
                lineNodes,
                knownAgentNames,
                projectPath,
                `${key}-l-${lineIdx}`
              );
              return lineIdx > 0 ? [<br key={`${key}-br-${lineIdx}`} />, ...rendered] : rendered;
            })}
          </p>
        );
    }
  });
}

export function Markdown({ content, knownAgentNames = EMPTY_AGENTS, projectPath }: MarkdownProps) {
  const blocks = parseMarkdownBlocks(content);
  return <div className="md-content">{renderBlocks(blocks, knownAgentNames, projectPath, 'md')}</div>;
}
