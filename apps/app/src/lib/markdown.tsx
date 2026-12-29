// SPDX-License-Identifier: AGPL-3.0-only
// A note's Markdown (issue #1671, #3559, #13800, notes plan §3.6, notes-v2.md V2-4): headings (h1-h6), paragraphs,
// fenced code blocks, tables, horizontal dividers, blockquotes, callouts, lists, interactive checklists, [[Note]]
// wiki-links, bold, italics, inline code, safe external links, and safe note-attachment inline images, rendered as
// React elements. Nothing is parsed as HTML, so raw HTML in a note shows as its text (trusted-types.test.ts).
import { Fragment, useRef, type ReactNode } from 'react';
import { Button } from '@ludy/ui/components/button';
import {
  INLINE_MARKDOWN,
  cleanNoteLineText,
  fenceMarkerOfLine,
  isClosingFenceLine,
  parseNoteEmbedLine,
  parseWikiLinkToken,
  type NoteEmbedType,
} from './notes.ts';

const SAFE_URL = /^(https?:\/\/|mailto:)/i;
const NOTE_ATTACHMENT_IMAGE_URL_RE = /^\/api\/notes\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const NOTE_IMAGE_ALT_MAX = 120;
const NOTE_IMAGE_URL_SCAN_MAX = 256;

export interface ResolvedWikiLink {
  href?: string;
  onClick?: () => void;
  label?: string;
  available: boolean;
}

export type WikiLinkResolver = (target: { noteId?: string; title: string }) => ResolvedWikiLink | null;

export interface MarkdownImage {
  attachmentId: string;
  alt: string;
}

export type MarkdownImageRenderer = (image: MarkdownImage) => ReactNode;

export interface NoteImageInsertRange {
  start: number;
  end: number;
  sourceBody?: string | undefined;
}

/**
 * Resolves a safe insertion range for an image Markdown snippet.
 * For async paste completions, never replaces text that changed or was selected after paste.
 */
export function resolveNoteImageInsertRange(
  currentBody: string,
  preferred?: NoteImageInsertRange,
  liveSelection?: { start: number; end: number } | null,
): { start: number; end: number } {
  const len = currentBody.length;
  const clamp = (n: number) => Math.max(0, Math.min(n, len));
  if (!preferred) {
    const start = clamp(liveSelection?.start ?? len);
    const end = clamp(liveSelection?.end ?? start);
    return { start: Math.min(start, end), end: Math.max(start, end) };
  }
  const sameBody = preferred.sourceBody === undefined || preferred.sourceBody === currentBody;
  const pStart = clamp(Math.min(preferred.start, preferred.end));
  const pEnd = clamp(Math.max(preferred.start, preferred.end));
  const sameSelection =
    !liveSelection ||
    (clamp(Math.min(liveSelection.start, liveSelection.end)) === pStart &&
      clamp(Math.max(liveSelection.start, liveSelection.end)) === pEnd);
  if (sameBody && sameSelection) {
    return { start: pStart, end: pEnd };
  }
  // Body or selection changed while upload was in flight: insert at collapsed caret to avoid deleting text.
  const caret = liveSelection ? clamp(Math.max(liveSelection.start, liveSelection.end)) : pEnd;
  return { start: caret, end: caret };
}

/** Accepts only canonical same-origin note attachment URLs (`/api/notes/attachments/<uuid>`). */
export function parseSafeNoteImageUrl(raw: string): { attachmentId: string } | null {
  const match = NOTE_ATTACHMENT_IMAGE_URL_RE.exec(raw.trim());
  if (!match?.[1]) return null;
  return { attachmentId: match[1].toLowerCase() };
}

/** Strips line breaks and bracket characters so alt text stays inside a single Markdown image token. */
export function sanitizeNoteImageAlt(raw: string): string {
  return raw
    .replace(/[\r\n[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NOTE_IMAGE_ALT_MAX);
}

/** Formats a Markdown image reference pointing at an org-scoped note attachment. */
export function formatNoteImageMarkdown(attachment: { id: string; filename: string }): string {
  const alt = sanitizeNoteImageAlt(attachment.filename);
  return `![${alt}](/api/notes/attachments/${attachment.id.toLowerCase()})`;
}

/** Inserts one or more Markdown image lines at `[start, end]`, separating inline neighbors with newlines. */
export function insertNoteImageMarkdown(
  body: string,
  start: number,
  end: number,
  imageMarkdown: string,
): { value: string; caret: number } {
  const len = body.length;
  const from = Math.max(0, Math.min(start, end, len));
  const to = Math.max(from, Math.min(Math.max(start, end), len));
  const needsLeadingNewline = from > 0 && body[from - 1] !== '\n';
  const needsTrailingNewline = to < len && body[to] !== '\n';
  const snippet = `${needsLeadingNewline ? '\n' : ''}${imageMarkdown}${needsTrailingNewline ? '\n' : ''}`;
  const nextValue = `${body.slice(0, from)}${snippet}${body.slice(to)}`;
  return { value: nextValue, caret: from + snippet.length };
}

export interface PendingNoteImageInsert {
  markdown: string;
  range?: NoteImageInsertRange | undefined;
}

export type NoteImageFocusAction = 'focus-and-select' | 'select-only' | 'skip';

/**
 * Determines whether focus and caret should be updated after inserting image Markdown.
 * Async paste completions never steal focus back if the user moved to another field mid-upload.
 */
export function resolveNoteImageFocusAction(fromPaste: boolean, editorFocused: boolean): NoteImageFocusAction {
  if (!fromPaste) return 'focus-and-select';
  return editorFocused ? 'select-only' : 'skip';
}

/**
 * Chooses the live selection for image insertion.
 * In Preview mode (`hasEditorElement === false`), returns `null` so manual inserts append safely.
 * Manual inserts in Write mode read the textarea's DOM selection directly (never stale React state).
 * Async pastes only use the DOM selection when the textarea is focused.
 */
export function resolveManualImageSelection(
  hasEditorElement: boolean,
  hasLiveDomSelection: boolean,
  domSelection: { start: number; end: number } | null,
  fromPaste: boolean,
): { start: number; end: number } | null {
  if (!hasEditorElement || !domSelection) return null;
  if (!fromPaste || hasLiveDomSelection) return domSelection;
  return null;
}

export interface AppliedNoteImageEdit {
  origStart: number;
  origEnd: number;
  curStart: number;
  curEnd: number;
  removed: number;
}

export interface NoteImageInsertHistory {
  baseBody: string;
  resultBody: string;
  applied: AppliedNoteImageEdit[];
  lastAppliedIdx: number;
  lastCaret: number;
  selectionChanged: boolean;
}

function shiftRangePastAppliedEdits(
  range: { start: number; end: number },
  origLen: number,
  currentLen: number,
  applied: readonly AppliedNoteImageEdit[],
): { start: number; end: number; trackedOrig: { start: number; end: number } } {
  const clampOrig = (n: number) => Math.max(0, Math.min(n, origLen));
  const rStart = clampOrig(Math.min(range.start, range.end));
  const rEnd = clampOrig(Math.max(range.start, range.end));
  let chainedEnd: number | null = null;
  let shift = 0;
  for (let j = applied.length - 1; j >= 0; j--) {
    const prev = applied[j]!;
    const overlaps = !(rEnd < prev.origStart || rStart > prev.origEnd);
    if (overlaps) {
      chainedEnd = prev.curEnd;
      break;
    }
    if (rStart > prev.origEnd) {
      shift += prev.curEnd - prev.curStart - prev.removed;
    }
  }
  if (chainedEnd !== null) {
    return { start: chainedEnd, end: chainedEnd, trackedOrig: { start: rStart, end: rEnd } };
  }
  const atStart = Math.max(0, Math.min(rStart + shift, currentLen));
  const atEnd = Math.max(atStart, Math.min(rEnd + shift, currentLen));
  return { start: atStart, end: atEnd, trackedOrig: { start: rStart, end: rEnd } };
}

/**
 * Inserts one or more queued image Markdown snippets atomically in FIFO order.
 * Tracks the actual removed length per edit so coinciding non-collapsed selections never double-subtract text.
 * Passing `priorHistory` lets sequential unfocused paste completions shift cleanly past earlier image inserts.
 */
export function insertNoteImageMarkdownBatch(
  body: string,
  items: readonly PendingNoteImageInsert[],
  liveSelection: { start: number; end: number } | null,
  maxLength?: number,
  priorHistory?: NoteImageInsertHistory | null,
): {
  value: string;
  caret: number;
  inserted: boolean;
  overflowed: boolean;
  history: NoteImageInsertHistory | null;
} {
  if (items.length === 0) {
    return {
      value: body,
      caret: liveSelection?.end ?? body.length,
      inserted: false,
      overflowed: false,
      history: priorHistory ?? null,
    };
  }
  const selectionMatchesPriorCaret =
    liveSelection === null ||
    (liveSelection.start === priorHistory?.lastCaret && liveSelection.end === priorHistory?.lastCaret);
  const usePrior =
    priorHistory != null &&
    priorHistory.resultBody === body &&
    items[0]?.range?.sourceBody !== body &&
    selectionMatchesPriorCaret;
  const baseBody = usePrior ? priorHistory.baseBody : body;
  const applied: AppliedNoteImageEdit[] = usePrior ? priorHistory.applied.map((e) => ({ ...e })) : [];
  let lastAppliedIdx = usePrior ? priorHistory.lastAppliedIdx : -1;
  let selectionChanged = usePrior ? priorHistory.selectionChanged : false;
  let currentValue = body;
  let caret = usePrior ? priorHistory.lastCaret : (liveSelection?.end ?? body.length);
  let inserted = false;
  let overflowed = false;

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]!;
    let atStart: number;
    let atEnd: number;
    let trackedOrig: { start: number; end: number } | null = null;

    if (!usePrior && idx === 0) {
      const resolved = resolveNoteImageInsertRange(currentValue, item.range, liveSelection);
      if (item.range) {
        const len = currentValue.length;
        const pStart = Math.max(0, Math.min(Math.min(item.range.start, item.range.end), len));
        const pEnd = Math.max(0, Math.min(Math.max(item.range.start, item.range.end), len));
        if (resolved.start !== pStart || resolved.end !== pEnd) {
          selectionChanged = true;
        }
      }
      atStart = resolved.start;
      atEnd = resolved.end;
      trackedOrig = resolved;
    } else if (
      !selectionChanged &&
      item.range &&
      (item.range.sourceBody === undefined || item.range.sourceBody === baseBody)
    ) {
      const shifted = shiftRangePastAppliedEdits(item.range, baseBody.length, currentValue.length, applied);
      atStart = shifted.start;
      atEnd = shifted.end;
      trackedOrig = shifted.trackedOrig;
    } else {
      atStart = caret;
      atEnd = caret;
    }

    const next = insertNoteImageMarkdown(currentValue, atStart, atEnd, item.markdown);
    if (maxLength !== undefined && next.value.length > maxLength) {
      overflowed = true;
      break;
    }
    const delta = next.value.length - currentValue.length;
    const removed = atEnd - atStart;
    for (let j = 0; j < applied.length; j++) {
      if (trackedOrig === null && j === lastAppliedIdx) continue;
      const prev = applied[j]!;
      if (prev.curStart >= atEnd && !(trackedOrig !== null && prev.curEnd <= atStart)) {
        prev.curStart += delta;
        prev.curEnd += delta;
      }
    }
    if (trackedOrig !== null) {
      applied.push({
        origStart: trackedOrig.start,
        origEnd: trackedOrig.end,
        curStart: atStart,
        curEnd: next.caret,
        removed,
      });
      lastAppliedIdx = applied.length - 1;
    } else if (lastAppliedIdx >= 0) {
      applied[lastAppliedIdx]!.curEnd = next.caret;
    }
    currentValue = next.value;
    caret = next.caret;
    inserted = true;
  }
  const history: NoteImageInsertHistory | null = inserted
    ? { baseBody, resultBody: currentValue, applied, lastAppliedIdx, lastCaret: caret, selectionChanged }
    : (priorHistory ?? null);
  return { value: currentValue, caret, inserted, overflowed, history };
}

function renderFormattedSpan(text: string, keyPrefix: string, startIndex: number): { nodes: ReactNode[]; nextIndex: number } {
  const nodes: ReactNode[] = [];
  let last = 0;
  let n = startIndex;
  for (const m of text.matchAll(INLINE_MARKDOWN)) {
    const at = m.index ?? 0;
    if (at > last) nodes.push(text.slice(last, at));
    const key = `${keyPrefix}-${n++}`;
    if (m[1] !== undefined) nodes.push(<strong key={key}>{m[1]}</strong>);
    else if (m[2] !== undefined) nodes.push(<code key={key} className="rounded bg-muted px-1 font-mono text-[0.9em]">{m[2]}</code>);
    else if (m[3] !== undefined && m[4] !== undefined) {
      if (at > 0 && text[at - 1] === '!') {
        // Oversized or rejected image syntax must never degrade into a clickable link.
        nodes.push(m[0]);
      } else {
        nodes.push(
          SAFE_URL.test(m[4]) ? (
            <a
              key={key}
              href={m[4]}
              target="_blank"
              rel="noopener noreferrer nofollow"
              referrerPolicy="no-referrer"
              onClick={(e) => e.stopPropagation()}
              className="text-link underline"
            >
              {m[3]}
            </a>
          ) : (
            m[0]
          ),
        );
      }
    } else nodes.push(<em key={key}>{m[5] ?? m[6]}</em>);
    last = at + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return { nodes, nextIndex: n };
}

export function renderInline(
  text: string,
  keyPrefix = 'i',
  resolveWikiLink?: WikiLinkResolver,
  renderImage?: MarkdownImageRenderer,
): ReactNode[] {
  if (!text.includes('[[') && !text.includes('`') && !text.includes('![')) {
    return renderFormattedSpan(text, keyPrefix, 0).nodes;
  }
  const out: ReactNode[] = [];
  let plainStart = 0;
  let i = 0;
  let n = 0;
  // Monotonic lookahead caches plus bounded URL scan keep repeated `![` scanning strictly O(n).
  let nextNl = -2;
  let nextOpen = -2;
  let nextClose = -2;
  let nextCloseParen = -2;

  const flushPlain = (to: number) => {
    if (to <= plainStart) return;
    const chunk = text.slice(plainStart, to);
    const rendered = renderFormattedSpan(chunk, keyPrefix, n);
    out.push(...rendered.nodes);
    n = rendered.nextIndex;
  };

  while (i < text.length) {
    const ch = text[i];
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const delim = '`'.repeat(ticks);
      const close = text.indexOf(delim, i + ticks);
      if (close !== -1) {
        flushPlain(i);
        const codeText = text.slice(i + ticks, close);
        out.push(
          <code key={`${keyPrefix}-${n++}`} className="rounded bg-muted px-1 font-mono text-[0.9em]">
            {codeText}
          </code>,
        );
        i = close + ticks;
        plainStart = i;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === '!' && text[i + 1] === '[') {
      const from = i + 2;
      if (nextNl !== -1 && nextNl < from) nextNl = text.indexOf('\n', from);
      if (nextOpen !== -1 && nextOpen < from) nextOpen = text.indexOf('[', from);
      if (nextClose !== -1 && nextClose < from) nextClose = text.indexOf(']', from);
      if (
        nextClose !== -1 &&
        (nextNl === -1 || nextClose < nextNl) &&
        (nextOpen === -1 || nextClose < nextOpen) &&
        text[nextClose + 1] === '('
      ) {
        const alt = text.slice(from, nextClose);
        const urlStart = nextClose + 2;
        if (nextCloseParen !== -1 && nextCloseParen < urlStart) {
          nextCloseParen = text.indexOf(')', urlStart);
        }
        if (nextCloseParen !== -1 && nextCloseParen - urlStart <= NOTE_IMAGE_URL_SCAN_MAX) {
          let urlEnd = urlStart;
          const maxUrlEnd = Math.min(text.length, urlStart + NOTE_IMAGE_URL_SCAN_MAX);
          let depth = 0;
          while (urlEnd < maxUrlEnd && text[urlEnd] !== '\n') {
            const c = text[urlEnd];
            if (c === '(') depth++;
            else if (c === ')') {
              if (depth === 0) break;
              depth--;
            } else if (c === ' ' || c === '\t') {
              break;
            }
            urlEnd++;
          }
          if (urlEnd < text.length && text[urlEnd] === ')') {
            const rawUrl = text.slice(urlStart, urlEnd);
            const fullToken = text.slice(i, urlEnd + 1);
            flushPlain(i);
            const parsed = parseSafeNoteImageUrl(rawUrl);
            const key = `${keyPrefix}-${n++}`;
            if (parsed === null) {
              // Fail closed: reject javascript:, data:, SVG, external URLs, and path traversal.
              out.push(fullToken);
            } else if (renderImage) {
              out.push(<Fragment key={key}>{renderImage({ attachmentId: parsed.attachmentId, alt })}</Fragment>);
            } else {
              out.push(
                <span
                  key={key}
                  data-testid="note-image-fallback"
                  className="rounded bg-muted px-1 text-muted-foreground"
                >
                  {alt || parsed.attachmentId}
                </span>,
              );
            }
            i = urlEnd + 1;
            plainStart = i;
            continue;
          }
        }
      }
    }
    if (ch === '[' && text[i + 1] === '[') {
      const nl = text.indexOf('\n', i + 2);
      const close = text.indexOf(']]', i + 2);
      if (close !== -1 && (nl === -1 || close < nl) && close - (i + 2) <= 260) {
        const inner = text.slice(i + 2, close);
        const parsed = parseWikiLinkToken(inner);
        if (parsed !== null) {
          flushPlain(i);
          const resolved = resolveWikiLink ? resolveWikiLink(parsed) : null;
          const display = resolved?.label || parsed.title || parsed.noteId || inner;
          const key = `${keyPrefix}-${n++}`;
          if (resolved && resolved.available) {
            out.push(
              <a
                key={key}
                href={resolved.href ?? '#'}
                onClick={(e) => {
                  e.stopPropagation();
                  if (resolved.onClick) {
                    e.preventDefault();
                    resolved.onClick();
                  }
                }}
                data-testid="note-wiki-link"
                className="rounded bg-muted/60 px-1 font-medium text-link underline"
              >
                {display}
              </a>,
            );
          } else {
            out.push(
              <span key={key} data-testid="note-wiki-unresolved" className="rounded bg-muted px-1 text-muted-foreground">
                [[{display}]]
              </span>,
            );
          }
          i = close + 2;
          plainStart = i;
          continue;
        }
      }
    }
    i++;
  }
  flushPlain(text.length);
  return out;
}

export type CalloutVariant = 'note' | 'tip' | 'important' | 'warning';

export interface MarkdownEmbedBlock {
  embedType: NoteEmbedType;
  id: string;
}

export type TableAlignment = 'left' | 'center' | 'right';

export type Block =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'code'; code: string; lang: string }
  | { kind: 'hr' }
  | { kind: 'blockquote'; lines: string[] }
  | { kind: 'callout'; variant: CalloutVariant; lines: string[] }
  | { kind: 'table'; headers: string[]; alignments: TableAlignment[]; rows: string[][] }
  | { kind: 'embed'; embedType: NoteEmbedType; id: string }
  | { kind: 'list'; ordered: boolean; items: Array<{ text: string; checked: boolean | null; lineIndex: number }> };

const HEADING = /^(#{1,6})\s+(.*)$/;
const HR = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const TASK = /^\[( |x|X)\]\s+(.*)$/;
const CALLOUT_START = /^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING)\]\s*(.*)$/i;
const BLOCKQUOTE_LINE = /^\s*>\s?(.*)$/;
const TABLE_SEP_CELL = /^:?-{1,}:?$/;
const MAX_TABLE_COLUMNS = 64;
const MAX_TOTAL_TABLE_CELLS = 10_000;

function hasClosingBacktickRun(text: string, from: number, len: number): boolean {
  let p = from;
  while (p < text.length) {
    if (text[p] === '`') {
      let run = 1;
      while (p + run < text.length && text[p + run] === '`') run++;
      if (run === len) return true;
      p += run;
      continue;
    }
    p++;
  }
  return false;
}

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return null;

  const cells: string[] = [];
  let current = '';
  let inCodeTicks = 0;
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '\\') {
      current += '\\\\';
      i += 2;
      continue;
    }
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < trimmed.length && trimmed[i + ticks] === '`') ticks++;
      if (inCodeTicks === 0) {
        if (hasClosingBacktickRun(trimmed, i + ticks, ticks)) {
          inCodeTicks = ticks;
        }
      } else if (inCodeTicks === ticks) {
        inCodeTicks = 0;
      }
      current += trimmed.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    if (ch === '[' && trimmed[i + 1] === '[' && inCodeTicks === 0) {
      // Keep `|` inside `[[id|Title]]` wiki-links intact within the cell.
      const closeOffset = trimmed.slice(i + 2, i + 2 + 262).indexOf(']]');
      if (closeOffset !== -1) {
        const close = i + 2 + closeOffset;
        const inner = trimmed.slice(i + 2, close);
        if (!inner.includes('[')) {
          current += trimmed.slice(i, close + 2);
          i = close + 2;
          continue;
        }
      }
    }
    if (ch === '|' && inCodeTicks === 0) {
      cells.push(current);
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  cells.push(current);

  if (trimmed.startsWith('|') && cells.length > 0 && cells[0]!.trim() === '') {
    cells.shift();
  }
  const hasTrailingUnescapedPipe = (() => {
    if (!trimmed.endsWith('|')) return false;
    let backslashes = 0;
    for (let k = trimmed.length - 2; k >= 0 && trimmed[k] === '\\'; k--) backslashes++;
    return backslashes % 2 === 0;
  })();
  if (hasTrailingUnescapedPipe && cells.length > 0 && cells[cells.length - 1]!.trim() === '') {
    cells.pop();
  }
  if (cells.length === 0) return null;
  return cells.map((cell) => cell.trim());
}

function parseTableSeparator(line: string): TableAlignment[] | null {
  const trimmed = line.trim();
  const cells = splitTableRow(trimmed);
  if (!cells || cells.length === 0) return null;
  if (cells.length === 1 && !trimmed.startsWith('|') && !trimmed.endsWith('|')) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!TABLE_SEP_CELL.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':') && cell.length >= 3) alignments.push('center');
    else if (cell.endsWith(':')) alignments.push('right');
    else alignments.push('left');
  }
  return alignments;
}

// Deterministic O(n) toggle of a single task-list line in Markdown source, ignoring fenced code blocks.
export function toggleMarkdownTaskLine(body: string, lineIndex: number, nextChecked: boolean): string | null {
  if (!Number.isInteger(lineIndex) || lineIndex < 0) return null;
  // Normalize standalone \r consistently with parseBlocks while keeping \r\n pairs intact.
  const lines = body.replace(/\r\n|\r/g, (m) => (m === '\r\n' ? '\r\n' : '\n')).split('\n');
  if (lineIndex >= lines.length) return null;

  let activeFence: { char: '`' | '~'; len: number } | null = null;
  for (let idx = 0; idx < lineIndex; idx++) {
    const raw = lines[idx]!;
    const clean = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (activeFence !== null) {
      if (isClosingFenceLine(clean, activeFence)) activeFence = null;
    } else {
      activeFence = fenceMarkerOfLine(clean);
    }
  }
  if (activeFence !== null) return null;

  const targetRaw = lines[lineIndex]!;
  const hasCr = targetRaw.endsWith('\r');
  const line = hasCr ? targetRaw.slice(0, -1) : targetRaw;
  if (fenceMarkerOfLine(line) !== null) return null;

  let p = 0;
  while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p++;
  const bullet = line[p];
  if (bullet !== '-' && bullet !== '*' && bullet !== '+') return null;
  p++;
  const spaceStart = p;
  while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p++;
  if (p === spaceStart) return null;
  if (line[p] !== '[' || line[p + 2] !== ']') return null;
  const mark = line[p + 1];
  if (mark !== ' ' && mark !== 'x' && mark !== 'X') return null;
  if (line[p + 3] !== ' ' && line[p + 3] !== '\t') return null;

  const updated = `${line.slice(0, p)}[${nextChecked ? 'x' : ' '}]${line.slice(p + 3)}${hasCr ? '\r' : ''}`;
  const nextLines = [...lines];
  nextLines[lineIndex] = updated;
  return nextLines.join('\n');
}

export function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let activeFence: { char: '`' | '~'; len: number; lang: string; codeLines: string[] } | null = null;
  let totalTableCells = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    if (activeFence !== null) {
      if (isClosingFenceLine(line, activeFence)) {
        blocks.push({ kind: 'code', code: activeFence.codeLines.join('\n'), lang: activeFence.lang });
        activeFence = null;
      } else {
        activeFence.codeLines.push(line);
      }
      continue;
    }
    const opened = fenceMarkerOfLine(line);
    if (opened !== null) {
      const lang = line.trim().slice(opened.len).trim();
      activeFence = { ...opened, lang, codeLines: [] };
      continue;
    }

    const last = blocks.at(-1);
    const calloutStart = CALLOUT_START.exec(line);
    if (calloutStart?.[1]) {
      const variant = calloutStart[1].toLowerCase() as CalloutVariant;
      const firstLine = (calloutStart[2] ?? '').trim();
      const calloutLines: string[] = firstLine !== '' ? [firstLine] : [];
      while (lineIndex + 1 < lines.length) {
        const nextLine = lines[lineIndex + 1]!;
        if (CALLOUT_START.test(nextLine)) break;
        const quote = BLOCKQUOTE_LINE.exec(nextLine);
        if (!quote) break;
        calloutLines.push(quote[1] ?? '');
        lineIndex++;
      }
      blocks.push({ kind: 'callout', variant, lines: calloutLines });
      continue;
    }
    const blockquoteStart = BLOCKQUOTE_LINE.exec(line);
    if (blockquoteStart) {
      const quoteLines: string[] = [blockquoteStart[1] ?? ''];
      while (lineIndex + 1 < lines.length) {
        const nextLine = lines[lineIndex + 1]!;
        if (CALLOUT_START.test(nextLine)) break;
        const quote = BLOCKQUOTE_LINE.exec(nextLine);
        if (!quote) break;
        quoteLines.push(quote[1] ?? '');
        lineIndex++;
      }
      blocks.push({ kind: 'blockquote', lines: quoteLines });
      continue;
    }
    const embed = parseNoteEmbedLine(line);
    if (embed !== null) {
      blocks.push({ kind: 'embed', embedType: embed.embedType, id: embed.id });
      continue;
    }
    if (HR.test(line)) {
      blocks.push({ kind: 'hr' });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading?.[1] && heading[2] !== undefined) {
      blocks.push({ kind: 'heading', level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6, text: heading[2] });
      continue;
    }
    if (lineIndex + 1 < lines.length && line.includes('|') && lines[lineIndex + 1]!.includes('|')) {
      const headerCells = splitTableRow(line);
      const alignments = headerCells ? parseTableSeparator(lines[lineIndex + 1]!) : null;
      const trimmedHeader = line.trim();
      const validSingleCol =
        headerCells !== null && (headerCells.length > 1 || trimmedHeader.startsWith('|') || trimmedHeader.endsWith('|'));
      if (
        headerCells &&
        alignments &&
        validSingleCol &&
        headerCells.length === alignments.length &&
        headerCells.length <= MAX_TABLE_COLUMNS &&
        totalTableCells + headerCells.length <= MAX_TOTAL_TABLE_CELLS
      ) {
        const colCount = headerCells.length;
        totalTableCells += colCount;
        const rows: string[][] = [];
        lineIndex++;
        while (lineIndex + 1 < lines.length && totalTableCells + colCount <= MAX_TOTAL_TABLE_CELLS) {
          const nextLine = lines[lineIndex + 1]!;
          if (
            nextLine.trim() === '' ||
            fenceMarkerOfLine(nextLine) !== null ||
            CALLOUT_START.test(nextLine) ||
            BLOCKQUOTE_LINE.test(nextLine) ||
            parseNoteEmbedLine(nextLine) !== null ||
            HR.test(nextLine) ||
            HEADING.test(nextLine) ||
            (!nextLine.trim().startsWith('|') && (BULLET.test(nextLine) || NUMBERED.test(nextLine)))
          ) {
            break;
          }
          const rawRow = splitTableRow(nextLine);
          if (!rawRow) break;
          rows.push(Array.from({ length: colCount }, (_, colIdx) => rawRow[colIdx] ?? ''));
          totalTableCells += colCount;
          lineIndex++;
        }
        blocks.push({ kind: 'table', headers: headerCells, alignments, rows });
        continue;
      }
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (line.trim() === '') {
      blocks.push({ kind: 'paragraph', lines: [] });
    } else if (bullet || numbered) {
      const ordered = numbered !== null;
      const raw = (bullet ?? numbered)?.[1] ?? '';
      const task = ordered ? null : TASK.exec(raw);
      const item = { text: task?.[2] ?? raw, checked: task ? task[1] !== ' ' : null, lineIndex };
      if (last?.kind === 'list' && last.ordered === ordered) last.items.push(item);
      else blocks.push({ kind: 'list', ordered, items: [item] });
    } else if (last?.kind === 'paragraph') {
      last.lines.push(line);
    } else {
      blocks.push({ kind: 'paragraph', lines: [line] });
    }
  }
  if (activeFence !== null) {
    blocks.push({ kind: 'code', code: activeFence.codeLines.join('\n'), lang: activeFence.lang });
  }
  return blocks.filter((b) => b.kind !== 'paragraph' || b.lines.length > 0);
}

const HEADING_CLASS = {
  1: 'text-lg font-semibold',
  2: 'text-base font-semibold',
  3: 'text-sm font-semibold',
  4: 'text-sm font-medium text-foreground',
  5: 'text-xs font-semibold tracking-wide text-foreground uppercase',
  6: 'text-xs font-medium text-muted-foreground',
} as const;

const TABLE_ALIGN_CLASS: Record<TableAlignment, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

const CALLOUT_CLASS: Record<CalloutVariant, string> = {
  note: 'rounded-md border border-border border-l-4 border-l-primary bg-muted/40 px-3 py-2 text-foreground',
  tip: 'rounded-md border border-border border-l-4 border-l-success bg-success/10 px-3 py-2 text-foreground',
  important: 'rounded-md border border-border border-l-4 border-l-proposal bg-proposal/10 px-3 py-2 text-foreground',
  warning: 'rounded-md border border-border border-l-4 border-l-warning bg-warning/10 px-3 py-2 text-foreground',
};

const DEFAULT_CALLOUT_LABELS: Record<CalloutVariant, string> = {
  note: 'NOTE',
  tip: 'TIP',
  important: 'IMPORTANT',
  warning: 'WARNING',
};

interface MarkdownProps {
  text: string;
  onMakeTodo?: ((title: string) => void) | undefined;
  makeTodoLabel?: string | undefined;
  makeTodoAriaLabel?: ((title: string) => string) | undefined;
  makeTodoDisabled?: boolean | undefined;
  onToggleTask?: ((lineIndex: number, nextChecked: boolean) => void) | undefined;
  toggleTaskDisabled?: boolean | undefined;
  resolveWikiLink?: WikiLinkResolver | undefined;
  calloutLabels?: Partial<Record<CalloutVariant, string>> | undefined;
  isTaskSynced?: ((rawLine: string) => boolean) | undefined;
  syncedTaskLabel?: string | undefined;
  headingIdPrefix?: string | undefined;
  renderEmbed?: ((embed: MarkdownEmbedBlock) => ReactNode) | undefined;
  embedFallbackLabel?: string | undefined;
  renderImage?: MarkdownImageRenderer | undefined;
}

function MakeTodoButton({
  raw,
  onMakeTodo,
  label,
  ariaLabel,
  disabled,
}: {
  raw: string;
  onMakeTodo: (title: string) => void;
  label: string;
  ariaLabel?: ((title: string) => string) | undefined;
  disabled?: boolean | undefined;
}) {
  const title = cleanNoteLineText(raw);
  if (!title) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      disabled={disabled}
      onClick={() => onMakeTodo(title)}
      aria-label={ariaLabel ? ariaLabel(title) : label}
      data-testid="note-line-make-todo"
      className="shrink-0 text-subtle-foreground hover:text-foreground"
    >
      {label}
    </Button>
  );
}

function isAnchorEventTarget(target: EventTarget | null): boolean {
  const closest = (target as { closest?: (selector: string) => unknown } | null)?.closest;
  return typeof closest === 'function' && closest.call(target, 'a') != null;
}

function TaskCheckboxItem({
  checked,
  lineIndex,
  disabled,
  onToggleTask,
  children,
}: {
  checked: boolean;
  lineIndex: number;
  disabled?: boolean | undefined;
  onToggleTask: (lineIndex: number, nextChecked: boolean) => void;
  children: ReactNode;
}) {
  const suppressToggleRef = useRef(false);
  const clearIfOutsideLink = (target: EventTarget | null) => {
    if (!isAnchorEventTarget(target)) {
      suppressToggleRef.current = false;
    }
  };

  return (
    <label
      onPointerDownCapture={(e) => clearIfOutsideLink(e.target)}
      onKeyDownCapture={(e) => clearIfOutsideLink(e.target)}
      className="flex cursor-pointer items-start gap-2 max-md:min-h-11 max-md:items-center"
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => {
          if (suppressToggleRef.current) {
            suppressToggleRef.current = false;
            e.currentTarget.checked = checked;
            return;
          }
          onToggleTask(lineIndex, e.target.checked);
        }}
        data-testid="note-task-checkbox"
        data-line-index={lineIndex}
        className="mt-1 accent-primary max-md:mt-0 max-md:size-5"
      />
      <span
        className={checked ? 'text-muted-foreground line-through' : undefined}
        onClickCapture={(e) => {
          if (isAnchorEventTarget(e.target)) {
            suppressToggleRef.current = true;
            setTimeout(() => {
              suppressToggleRef.current = false;
            }, 0);
          }
        }}
      >
        {children}
      </span>
    </label>
  );
}

export function Markdown({
  text,
  onMakeTodo,
  makeTodoLabel = '',
  makeTodoAriaLabel,
  makeTodoDisabled,
  onToggleTask,
  toggleTaskDisabled,
  resolveWikiLink,
  calloutLabels,
  isTaskSynced,
  syncedTaskLabel,
  headingIdPrefix,
  renderEmbed,
  embedFallbackLabel,
  renderImage,
}: MarkdownProps) {
  let headingCounter = 0;
  return (
    <div className="space-y-3 text-sm leading-relaxed break-words text-foreground">
      {parseBlocks(text).map((block, i) => {
        if (block.kind === 'embed') {
          if (renderEmbed) {
            return <Fragment key={i}>{renderEmbed({ embedType: block.embedType, id: block.id })}</Fragment>;
          }
          return (
            <div
              key={i}
              role="note"
              data-testid="note-embed-fallback"
              className="rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs text-muted-foreground"
            >
              {embedFallbackLabel ?? 'Mục nội bộ (ẩn trên liên kết công khai)'}
            </div>
          );
        }
        if (block.kind === 'hr') {
          return <hr key={i} data-testid="note-divider" className="my-4 border-0 border-t border-border" />;
        }
        if (block.kind === 'blockquote') {
          if (!onMakeTodo) {
            return (
              <blockquote
                key={i}
                data-testid="note-blockquote"
                className="whitespace-pre-line border-l-4 border-border py-1 pl-4 text-muted-foreground"
              >
                {renderInline(block.lines.join('\n'), `bq${i}`, resolveWikiLink, renderImage)}
              </blockquote>
            );
          }
          return (
            <blockquote
              key={i}
              data-testid="note-blockquote"
              className="space-y-1 border-l-4 border-border py-1 pl-4 text-muted-foreground"
            >
              {block.lines.map((line, j) => (
                <div key={j} className="flex flex-wrap items-start justify-between gap-2">
                  <p className="min-w-0 flex-1">
                    {line.trim() === '' ? '\u00a0' : renderInline(line, `bq${i}-${j}`, resolveWikiLink, renderImage)}
                  </p>
                  <MakeTodoButton raw={line} onMakeTodo={onMakeTodo} label={makeTodoLabel} ariaLabel={makeTodoAriaLabel} disabled={makeTodoDisabled} />
                </div>
              ))}
            </blockquote>
          );
        }
        if (block.kind === 'table') {
          return (
            <div key={i} data-testid="note-table-wrapper" className="w-full overflow-x-auto rounded-md border border-border">
              <table data-testid="note-table" className="w-full border-collapse text-left text-sm">
                <thead className="bg-muted/60">
                  <tr>
                    {block.headers.map((cell, c) => (
                      <th
                        key={c}
                        scope="col"
                        className={`min-w-24 border-b border-border px-3 py-2 align-top font-semibold text-foreground ${TABLE_ALIGN_CLASS[block.alignments[c] ?? 'left']}`}
                      >
                        {renderInline(cell, `th${i}-${c}`, resolveWikiLink, renderImage)}
                      </th>
                    ))}
                  </tr>
                </thead>
                {block.rows.length > 0 && (
                  <tbody>
                    {block.rows.map((row, r) => (
                      <tr key={r} className="border-b border-border last:border-b-0">
                        {row.map((cell, c) => (
                          <td
                            key={c}
                            className={`min-w-24 px-3 py-2 align-top text-foreground ${TABLE_ALIGN_CLASS[block.alignments[c] ?? 'left']}`}
                          >
                            {renderInline(cell, `td${i}-${r}-${c}`, resolveWikiLink, renderImage)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                )}
              </table>
            </div>
          );
        }
        if (block.kind === 'callout') {
          const title = calloutLabels?.[block.variant] ?? DEFAULT_CALLOUT_LABELS[block.variant];
          return (
            <aside
              key={i}
              role="note"
              data-testid="note-callout"
              data-callout-variant={block.variant}
              className={CALLOUT_CLASS[block.variant]}
            >
              <p className="text-xs font-semibold tracking-wide text-foreground uppercase">{title}</p>
              {block.lines.length > 0 && (
                <p className="mt-1 whitespace-pre-line text-sm text-foreground">
                  {renderInline(block.lines.join('\n'), `c${i}`, resolveWikiLink, renderImage)}
                </p>
              )}
            </aside>
          );
        }
        if (block.kind === 'code') {
          return (
            <pre key={i} data-testid="note-code-block" className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs text-foreground">
              <code>{block.code}</code>
            </pre>
          );
        }
        if (block.kind === 'heading') {
          // Inside a note, below the page's own headings: shown as headings, not outline levels of the page.
          // Only H1-H3 are indexed by extractMarkdownHeadings so anchor ids stay aligned with NoteTocPanel.
          const hasLabel = cleanNoteLineText(block.text).length > 0;
          const headingIdx = block.level <= 3 && hasLabel ? headingCounter++ : -1;
          const anchorId = headingIdPrefix && headingIdx >= 0 ? `${headingIdPrefix}-${headingIdx}` : undefined;
          const heading = (
            <p
              key={onMakeTodo ? undefined : i}
              id={anchorId}
              tabIndex={anchorId ? -1 : undefined}
              data-heading-level={block.level}
              data-heading-index={headingIdx >= 0 ? headingIdx : undefined}
              className={HEADING_CLASS[block.level]}
            >
              {renderInline(block.text, `h${i}`, resolveWikiLink, renderImage)}
            </p>
          );
          if (!onMakeTodo) return heading;
          return (
            <div key={i} className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">{heading}</div>
              <MakeTodoButton raw={block.text} onMakeTodo={onMakeTodo} label={makeTodoLabel} ariaLabel={makeTodoAriaLabel} disabled={makeTodoDisabled} />
            </div>
          );
        }
        if (block.kind === 'list') {
          const items = block.items.map((item, j) => {
            const content =
              item.checked === null ? (
                renderInline(item.text, `l${i}-${j}`, resolveWikiLink, renderImage)
              ) : onToggleTask ? (
                <TaskCheckboxItem
                  checked={item.checked}
                  lineIndex={item.lineIndex}
                  disabled={toggleTaskDisabled}
                  onToggleTask={onToggleTask}
                >
                  {renderInline(item.text, `l${i}-${j}`, resolveWikiLink, renderImage)}
                </TaskCheckboxItem>
              ) : (
                // A labelled, read-only checkbox: a screen reader hears the step and whether it is done.
                <label className="flex items-start gap-2 max-md:min-h-11 max-md:items-center">
                  <input type="checkbox" checked={item.checked} readOnly disabled className="mt-1 max-md:mt-0" />
                  <span className={item.checked ? 'text-muted-foreground line-through' : undefined}>
                    {renderInline(item.text, `l${i}-${j}`, resolveWikiLink, renderImage)}
                  </span>
                </label>
              );
            const synced = item.checked !== null && Boolean(isTaskSynced?.(item.text));
            return (
              <li key={j} className={item.checked === null ? undefined : 'list-none'}>
                {onMakeTodo || synced ? (
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">{content}</div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {synced && syncedTaskLabel && (
                        <span
                          data-testid="note-task-synced-badge"
                          className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground"
                        >
                          {syncedTaskLabel}
                        </span>
                      )}
                      {onMakeTodo && (
                        <MakeTodoButton raw={item.text} onMakeTodo={onMakeTodo} label={makeTodoLabel} ariaLabel={makeTodoAriaLabel} disabled={makeTodoDisabled} />
                      )}
                    </div>
                  </div>
                ) : (
                  content
                )}
              </li>
            );
          });
          return block.ordered ? (
            <ol key={i} className="list-decimal space-y-1 pl-5">
              {items}
            </ol>
          ) : (
            <ul key={i} className="list-disc space-y-1 pl-5">
              {items}
            </ul>
          );
        }
        if (!onMakeTodo) {
          return (
            <p key={i} className="whitespace-pre-line">
              {renderInline(block.lines.join('\n'), `p${i}`, resolveWikiLink, renderImage)}
            </p>
          );
        }
        return (
          <div key={i} className="space-y-1">
            {block.lines.map((line, j) => (
              <div key={j} className="flex flex-wrap items-start justify-between gap-2">
                <p className="min-w-0 flex-1">{renderInline(line, `p${i}-${j}`, resolveWikiLink, renderImage)}</p>
                <MakeTodoButton raw={line} onMakeTodo={onMakeTodo} label={makeTodoLabel} ariaLabel={makeTodoAriaLabel} disabled={makeTodoDisabled} />
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}
