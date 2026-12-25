// SPDX-License-Identifier: AGPL-3.0-only
// Strictly XSS-safe, dependency-free, O(N) Markdown-to-React renderer for Vy chat bubbles (#12954, ADR-0018).
// Never injects raw HTML strings, never parses raw HTML, and never turns AI output into clickable links.
import { Fragment, type ReactNode } from 'react';

function stripUnsafeControls(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code > 0x1f && code !== 0x7f) || code === 0x09 || code === 0x0a || code === 0x0d) {
      out += text[i];
    }
  }
  return out;
}

function isSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

function findClosingBold(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '`') {
      const closeCode = text.indexOf('`', i + 1);
      if (closeCode !== -1) {
        i = closeCode + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '*' && text[i + 1] === '*') {
      let runEnd = i + 2;
      while (runEnd < text.length && text[runEnd] === '*') runEnd += 1;
      const closeAt = runEnd - 2;
      if (closeAt > start && !isSpace(text[closeAt - 1])) {
        return closeAt;
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findClosingItalic(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '`') {
      const closeCode = text.indexOf('`', i + 1);
      if (closeCode !== -1) {
        i = closeCode + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '*' && text[i + 1] === '*') {
      i += 2;
      continue;
    }
    if (ch === '*') {
      if (i > start && !isSpace(text[i - 1])) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

interface InlineOptions {
  allowBold: boolean;
  allowItalic: boolean;
}

function renderInlineNodes(text: string, keyPrefix: string, options: InlineOptions): ReactNode[] {
  const nodes: ReactNode[] = [];
  let plainStart = 0;
  let i = 0;
  let keyIdx = 0;
  let noMoreBacktick = false;
  let noMoreBold = !options.allowBold;
  let noMoreItalic = !options.allowItalic;

  const flushPlain = (to: number) => {
    if (to <= plainStart) return;
    nodes.push(<Fragment key={`${keyPrefix}-t-${keyIdx++}`}>{text.slice(plainStart, to)}</Fragment>);
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === '`' && !noMoreBacktick) {
      const close = text.indexOf('`', i + 1);
      if (close === -1) {
        noMoreBacktick = true;
        i += 1;
        continue;
      }
      if (close === i + 1) {
        i += 2;
        continue;
      }
      flushPlain(i);
      nodes.push(
        <code
          key={`${keyPrefix}-c-${keyIdx++}`}
          className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em] text-foreground"
        >
          {text.slice(i + 1, close)}
        </code>,
      );
      i = close + 1;
      plainStart = i;
      continue;
    }

    if (ch === '*' && text[i + 1] === '*') {
      if (!noMoreBold && i + 2 < text.length && !isSpace(text[i + 2])) {
        const close = findClosingBold(text, i + 2);
        if (close !== -1) {
          flushPlain(i);
          const inner = text.slice(i + 2, close);
          const idx = keyIdx++;
          const childNodes = renderInlineNodes(inner, `${keyPrefix}-b${idx}`, {
            allowBold: false,
            allowItalic: options.allowItalic,
          });
          nodes.push(
            <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-foreground">
              {childNodes}
            </strong>,
          );
          i = close + 2;
          plainStart = i;
          continue;
        }
        noMoreBold = true;
      }
      i += 2;
      continue;
    }

    if (ch === '*' && text[i + 1] !== '*') {
      if (!noMoreItalic && i + 1 < text.length && !isSpace(text[i + 1])) {
        const close = findClosingItalic(text, i + 1);
        if (close !== -1) {
          flushPlain(i);
          const inner = text.slice(i + 1, close);
          const idx = keyIdx++;
          const childNodes = renderInlineNodes(inner, `${keyPrefix}-e${idx}`, {
            allowBold: options.allowBold,
            allowItalic: false,
          });
          nodes.push(
            <em key={`${keyPrefix}-e-${idx}`} className="italic">
              {childNodes}
            </em>,
          );
          i = close + 1;
          plainStart = i;
          continue;
        }
        noMoreItalic = true;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  flushPlain(text.length);
  return nodes;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,})[^`]*$/;
const HEADING_RE = /^ {0,3}(#{1,3})\s+(.+)$/;
const BULLET_RE = /^ {0,3}[-*]\s+(.+)$/;
const ORDERED_RE = /^ {0,3}(\d+)\.\s+(.+)$/;

export function SafeChatMarkdown({ text }: { text: string }) {
  const cleaned = stripUnsafeControls(text).replace(/\r\n|\r/g, '\n');
  const lines = cleaned.split('\n');
  const blocks: ReactNode[] = [];
  let paragraphLines: string[] = [];
  let ulItems: string[] = [];
  let olItems: string[] = [];
  let olStart = 1;
  let keyIdx = 0;

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const currentLines = paragraphLines;
    paragraphLines = [];
    const blockKey = `p-${keyIdx++}`;
    blocks.push(
      <p key={blockKey} className="text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]">
        {currentLines.map((line, lineIdx) => (
          <Fragment key={`${blockKey}-l-${lineIdx}`}>
            {lineIdx > 0 ? <br /> : null}
            {renderInlineNodes(line, `${blockKey}-${lineIdx}`, { allowBold: true, allowItalic: true })}
          </Fragment>
        ))}
      </p>,
    );
  };

  const flushLists = () => {
    if (ulItems.length > 0) {
      const currentItems = ulItems;
      ulItems = [];
      const blockKey = `ul-${keyIdx++}`;
      blocks.push(
        <ul
          key={blockKey}
          className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]"
        >
          {currentItems.map((item, itemIdx) => (
            <li key={`${blockKey}-i-${itemIdx}`}>
              {renderInlineNodes(item, `${blockKey}-${itemIdx}`, { allowBold: true, allowItalic: true })}
            </li>
          ))}
        </ul>,
      );
    }
    if (olItems.length > 0) {
      const currentItems = olItems;
      const startNum = olStart;
      olItems = [];
      olStart = 1;
      const blockKey = `ol-${keyIdx++}`;
      blocks.push(
        <ol
          key={blockKey}
          start={startNum !== 1 ? startNum : undefined}
          className="list-decimal space-y-1 pl-5 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]"
        >
          {currentItems.map((item, itemIdx) => (
            <li key={`${blockKey}-i-${itemIdx}`}>
              {renderInlineNodes(item, `${blockKey}-${itemIdx}`, { allowBold: true, allowItalic: true })}
            </li>
          ))}
        </ol>,
      );
    }
  };

  const flushAll = () => {
    flushParagraph();
    flushLists();
  };

  let idx = 0;
  while (idx < lines.length) {
    const rawLine = lines[idx]!;
    const fenceOpen = FENCE_OPEN_RE.exec(rawLine);
    if (fenceOpen) {
      flushAll();
      const fenceLen = fenceOpen[1]!.length;
      const codeLines: string[] = [];
      idx += 1;
      while (idx < lines.length) {
        const candidate = lines[idx]!;
        const trimmedCandidate = candidate.trim();
        if (
          trimmedCandidate.length >= fenceLen &&
          trimmedCandidate.startsWith('`'.repeat(fenceLen)) &&
          trimmedCandidate.replace(/`/g, '') === ''
        ) {
          idx += 1;
          break;
        }
        codeLines.push(candidate);
        idx += 1;
      }
      blocks.push(
        <pre
          key={`code-${keyIdx++}`}
          className="overflow-x-auto rounded-lg bg-muted/70 px-3 py-2 font-mono text-xs leading-relaxed text-foreground"
        >
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    if (rawLine.trim() === '') {
      flushAll();
      idx += 1;
      continue;
    }

    const heading = HEADING_RE.exec(rawLine);
    if (heading) {
      flushAll();
      const blockKey = `h-${keyIdx++}`;
      blocks.push(
        <p key={blockKey} className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
          {renderInlineNodes(heading[2]!.trim(), blockKey, { allowBold: true, allowItalic: true })}
        </p>,
      );
      idx += 1;
      continue;
    }

    const bullet = BULLET_RE.exec(rawLine);
    if (bullet) {
      flushParagraph();
      if (olItems.length > 0) flushLists();
      ulItems.push(bullet[1]!);
      idx += 1;
      continue;
    }

    const ordered = ORDERED_RE.exec(rawLine);
    if (ordered) {
      flushParagraph();
      if (ulItems.length > 0) flushLists();
      if (olItems.length === 0) {
        const parsed = Number.parseInt(ordered[1]!, 10);
        olStart = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
      }
      olItems.push(ordered[2]!);
      idx += 1;
      continue;
    }

    flushLists();
    paragraphLines.push(rawLine);
    idx += 1;
  }

  flushAll();

  return (
    <div data-testid="safe-chat-markdown" className="space-y-2">
      {blocks}
    </div>
  );
}
