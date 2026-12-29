// SPDX-License-Identifier: AGPL-3.0-only
// Pure formatting, emoji catalog, and O(N) XSS-safe Markdown parser helpers for Ludy Messenger
// composer and message rendering (Refs #13701).
// Zero HTML parsing, zero regex backtracking, preserves @mention segments outside code spans.

export type MessengerFormatAction =
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'codeBlock'
  | 'bulletList'
  | 'numberedList'
  | 'quote';

export interface MessengerTextEdit {
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

export interface MessengerEmojiCategory {
  readonly id: 'smileys' | 'gestures' | 'status' | 'objects';
  readonly emojis: readonly string[];
}

/** Curated lightweight Unicode emoji catalog for Vietnamese SME workplace chat. */
export const MESSENGER_EMOJI_CATEGORIES: readonly MessengerEmojiCategory[] = [
  {
    id: 'smileys',
    emojis: [
      '😊', '😄', '😂', '🤣', '😍', '🥰', '😎', '🤔',
      '😅', '😢', '🙏', '🎉', '🥳', '🔥', '✨', '💯',
    ],
  },
  {
    id: 'gestures',
    emojis: [
      '👍', '👎', '👏', '🙌', '🤝', '💪', '👀', '❤️',
      '💙', '💚', '⭐', '🌟', '👌', '✌️', '🫡', '🫶',
    ],
  },
  {
    id: 'status',
    emojis: [
      '✅', '❌', '⚠️', '❗', '❓', '⏳', '🚀', '📌',
      '💡', '🎯', '📣', '🔔', '🛠️', '📊', '📈', '💬',
    ],
  },
  {
    id: 'objects',
    emojis: [
      '📄', '📁', '📅', '⏰', '💰', '💳', '🧾', '📦',
      '☕', '🍵', '🍜', '🏆', '🔗', '✏️', '🔒', '🇻🇳',
    ],
  },
] as const;

const BULLET_PREFIX_RE = /^[-*]\s+/;
const NUMBERED_PREFIX_RE = /^\d+\.\s+/;
const ANY_LIST_PREFIX_RE = /^(?:[-*]|\d+\.)\s+/;
const QUOTE_PREFIX = '> ';

function lineSpan(value: string, start: number, end: number): [number, number] {
  const safeStart = Math.max(0, Math.min(start, value.length));
  const safeEnd = Math.max(safeStart, Math.min(end, value.length));
  const from = safeStart === 0 ? 0 : value.lastIndexOf('\n', safeStart - 1) + 1;
  const searchFrom = safeEnd > safeStart && value[safeEnd - 1] === '\n' ? safeEnd - 1 : safeEnd;
  const next = value.indexOf('\n', searchFrom);
  return [from, next === -1 ? value.length : next];
}

function countCharBefore(value: string, index: number, ch: string): number {
  let count = 0;
  while (index - count - 1 >= 0 && value[index - count - 1] === ch) count += 1;
  return count;
}

function countCharAfter(value: string, index: number, ch: string): number {
  let count = 0;
  while (index + count < value.length && value[index + count] === ch) count += 1;
  return count;
}

function guardMaxLength(original: MessengerTextEdit, next: MessengerTextEdit, maxLength: number): MessengerTextEdit {
  return next.value.length <= maxLength ? next : original;
}

const INLINE_LINE_PREFIX_RE = /^(?: {0,3}>\s+| {0,3}(?:[-*]|(?:0|[1-9]\d{0,8})\.)\s+)/;

function isOuterWrapped(
  core: string,
  marker: string,
  kind: 'bold' | 'italic' | 'strike' | 'code',
): boolean {
  const len = marker.length;
  if (kind === 'code') {
    return (
      core.length >= 2 &&
      core.startsWith('`') &&
      core.endsWith('`') &&
      core.indexOf('`', 1) === core.length - 1
    );
  }
  if (kind === 'italic') {
    const leadStars = countCharAfter(core, 0, '*');
    const trailStars = countCharBefore(core, core.length, '*');
    return (
      core.length >= 2 &&
      leadStars % 2 === 1 &&
      trailStars % 2 === 1 &&
      findInlineCloseItalic(core, 1) === core.length - 1
    );
  }
  if (core.length < len * 2 || !core.startsWith(marker) || !core.endsWith(marker)) {
    return false;
  }
  const ch = kind === 'bold' ? '*' : '~';
  return findInlineCloseDouble(core, len, ch) === core.length - len;
}

function wrapSingleSegment(
  segment: string,
  marker: string,
  kind: 'bold' | 'italic' | 'strike' | 'code',
): string {
  const leadLen = segment.match(/^\s*/)?.[0].length ?? 0;
  const trailLen = segment.match(/\s*$/)?.[0].length ?? 0;
  const coreEnd = segment.length - trailLen;
  if (leadLen >= coreEnd) return segment;
  const lead = segment.slice(0, leadLen);
  const core = segment.slice(leadLen, coreEnd);
  const trail = segment.slice(coreEnd);
  const len = marker.length;

  return isOuterWrapped(core, marker, kind)
    ? `${lead}${core.slice(len, -len)}${trail}`
    : `${lead}${marker}${core}${marker}${trail}`;
}

function isLineSegmentWrapped(
  segment: string,
  marker: string,
  kind: 'bold' | 'italic' | 'strike' | 'code',
): boolean {
  const core = segment.trim();
  if (core.length === 0) return true;
  return isOuterWrapped(core, marker, kind);
}

function toggleInlineWrap(
  edit: MessengerTextEdit,
  marker: string,
  kind: 'bold' | 'italic' | 'strike' | 'code',
): MessengerTextEdit {
  const { value } = edit;
  let start = Math.max(0, Math.min(edit.start, value.length));
  let end = Math.max(start, Math.min(edit.end, value.length));
  while (start < end && /\s/.test(value[start] ?? '')) start += 1;
  while (end > start && /\s/.test(value[end - 1] ?? '')) end -= 1;
  let selected = value.slice(start, end);
  const len = marker.length;

  // Multi-line selection: wrap or unwrap each non-empty line independently (preserving list/quote prefixes)
  // so inline markers never span across line breaks where block parsing would split them.
  if (selected.includes('\n')) {
    const rawLines = selected.split('\n');
    const parts = rawLines.map((line) => {
      const prefix = line.match(INLINE_LINE_PREFIX_RE)?.[0] ?? '';
      return { prefix, rest: line.slice(prefix.length) };
    });
    const hasContent = parts.some((p) => p.rest.trim().length > 0);
    if (!hasContent) return edit;
    const allWrapped = parts.every((p) => isLineSegmentWrapped(p.rest, marker, kind));
    const nextLines = parts.map(({ prefix, rest }) => {
      if (rest.trim().length === 0) return `${prefix}${rest}`;
      if (allWrapped) return `${prefix}${wrapSingleSegment(rest, marker, kind)}`;
      if (isLineSegmentWrapped(rest, marker, kind)) return `${prefix}${rest}`;
      return `${prefix}${wrapSingleSegment(rest, marker, kind)}`;
    });
    const nextBlock = nextLines.join('\n');
    return {
      value: `${value.slice(0, start)}${nextBlock}${value.slice(end)}`,
      start,
      end: start + nextBlock.length,
    };
  }

  // Single-line selection starting at a line start: keep any list/quote prefix outside the inline markers
  // (e.g. selecting "- item" and clicking Bold yields "- **item**", never "**- item**").
  if (start === 0 || value[start - 1] === '\n') {
    const linePrefix = selected.match(INLINE_LINE_PREFIX_RE)?.[0] ?? '';
    if (linePrefix.length > 0) {
      start += linePrefix.length;
      while (start < end && /\s/.test(value[start] ?? '')) start += 1;
      selected = value.slice(start, end);
    }
  }

  if (kind === 'italic') {
    const before = countCharBefore(value, start, '*');
    const after = countCharAfter(value, end, '*');
    if (before % 2 === 1 && after % 2 === 1) {
      return {
        value: value.slice(0, start - 1) + selected + value.slice(end + 1),
        start: start - 1,
        end: end - 1,
      };
    }
    if (isOuterWrapped(selected, marker, kind)) {
      return {
        value: value.slice(0, start) + selected.slice(1, -1) + value.slice(end),
        start,
        end: end - 2,
      };
    }
  } else {
    if (start >= len && value.slice(start - len, start) === marker && value.slice(end, end + len) === marker) {
      return {
        value: value.slice(0, start - len) + selected + value.slice(end + len),
        start: start - len,
        end: end - len,
      };
    }
    if (isOuterWrapped(selected, marker, kind)) {
      return {
        value: value.slice(0, start) + selected.slice(len, -len) + value.slice(end),
        start,
        end: end - len * 2,
      };
    }
  }

  return {
    value: `${value.slice(0, start)}${marker}${selected}${marker}${value.slice(end)}`,
    start: start + len,
    end: end + len,
  };
}

function toggleCodeBlock(edit: MessengerTextEdit): MessengerTextEdit {
  const { value } = edit;
  const start = Math.max(0, Math.min(edit.start, value.length));
  const end = Math.max(start, Math.min(edit.end, value.length));
  const selected = value.slice(start, end);

  if (
    start >= 4 &&
    value.slice(start - 4, start) === '```\n' &&
    value.slice(end, end + 4) === '\n```'
  ) {
    return {
      value: value.slice(0, start - 4) + selected + value.slice(end + 4),
      start: start - 4,
      end: end - 4,
    };
  }
  if (selected.startsWith('```\n') && selected.endsWith('\n```') && selected.length >= 8) {
    const inner = selected.slice(4, -4);
    return {
      value: value.slice(0, start) + inner + value.slice(end),
      start,
      end: start + inner.length,
    };
  }

  const before = value.slice(0, start);
  const after = value.slice(end);
  const leadNl = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
  const trailNl = after.length > 0 && !after.startsWith('\n') ? '\n' : '';
  const open = `${leadNl}\`\`\`\n`;
  const close = `\n\`\`\`${trailNl}`;
  return {
    value: `${before}${open}${selected}${close}${after}`,
    start: start + open.length,
    end: start + open.length + selected.length,
  };
}

function toggleBulletList(edit: MessengerTextEdit): MessengerTextEdit {
  const [from, to] = lineSpan(edit.value, edit.start, edit.end);
  const rawLines = edit.value.slice(from, to).split('\n');
  const allBullets = rawLines.every((l) => BULLET_PREFIX_RE.test(l));
  const nextLines = rawLines.map((l) =>
    allBullets ? l.replace(BULLET_PREFIX_RE, '') : `- ${l.replace(ANY_LIST_PREFIX_RE, '')}`,
  );
  const nextBlock = nextLines.join('\n');
  const value = edit.value.slice(0, from) + nextBlock + edit.value.slice(to);
  if (edit.start === edit.end) {
    const first = rawLines[0] ?? '';
    const oldLen = first.match(allBullets ? BULLET_PREFIX_RE : ANY_LIST_PREFIX_RE)?.[0].length ?? 0;
    const newLen = allBullets ? 0 : 2;
    const at = from + newLen + Math.max(0, edit.start - from - oldLen);
    return { value, start: at, end: at };
  }
  return { value, start: from, end: from + nextBlock.length };
}

function toggleNumberedList(edit: MessengerTextEdit): MessengerTextEdit {
  const [from, to] = lineSpan(edit.value, edit.start, edit.end);
  const rawLines = edit.value.slice(from, to).split('\n');
  const allNumbered = rawLines.every((l) => NUMBERED_PREFIX_RE.test(l));
  const nextLines = rawLines.map((l, idx) =>
    allNumbered ? l.replace(NUMBERED_PREFIX_RE, '') : `${idx + 1}. ${l.replace(ANY_LIST_PREFIX_RE, '')}`,
  );
  const nextBlock = nextLines.join('\n');
  const value = edit.value.slice(0, from) + nextBlock + edit.value.slice(to);
  if (edit.start === edit.end) {
    const first = rawLines[0] ?? '';
    const oldLen = first.match(allNumbered ? NUMBERED_PREFIX_RE : ANY_LIST_PREFIX_RE)?.[0].length ?? 0;
    const newLen = allNumbered ? 0 : '1. '.length;
    const at = from + newLen + Math.max(0, edit.start - from - oldLen);
    return { value, start: at, end: at };
  }
  return { value, start: from, end: from + nextBlock.length };
}

function toggleQuoteLines(edit: MessengerTextEdit): MessengerTextEdit {
  const [from, to] = lineSpan(edit.value, edit.start, edit.end);
  const rawLines = edit.value.slice(from, to).split('\n');
  const allQuoted = rawLines.every((l) => l.startsWith(QUOTE_PREFIX));
  const nextLines = rawLines.map((l) => (allQuoted ? l.slice(QUOTE_PREFIX.length) : `${QUOTE_PREFIX}${l}`));
  const nextBlock = nextLines.join('\n');
  const value = edit.value.slice(0, from) + nextBlock + edit.value.slice(to);
  if (edit.start === edit.end) {
    const oldLen = allQuoted ? QUOTE_PREFIX.length : 0;
    const newLen = allQuoted ? 0 : QUOTE_PREFIX.length;
    const at = from + newLen + Math.max(0, edit.start - from - oldLen);
    return { value, start: at, end: at };
  }
  return { value, start: from, end: from + nextBlock.length };
}

/** Applies a Messenger formatting action cleanly around the selection and keeps caret stable. */
export function applyMessengerFormat(
  edit: MessengerTextEdit,
  format: MessengerFormatAction,
  maxLength = 10_000,
): MessengerTextEdit {
  let next: MessengerTextEdit;
  switch (format) {
    case 'bold':
      next = toggleInlineWrap(edit, '**', 'bold');
      break;
    case 'italic':
      next = toggleInlineWrap(edit, '*', 'italic');
      break;
    case 'strike':
      next = toggleInlineWrap(edit, '~~', 'strike');
      break;
    case 'code':
      next = toggleInlineWrap(edit, '`', 'code');
      break;
    case 'codeBlock':
      next = toggleCodeBlock(edit);
      break;
    case 'bulletList':
      next = toggleBulletList(edit);
      break;
    case 'numberedList':
      next = toggleNumberedList(edit);
      break;
    case 'quote':
      next = toggleQuoteLines(edit);
      break;
  }
  return guardMaxLength(edit, next, maxLength);
}

/** Inserts plain text (such as an emoji) at the current textarea selection without exceeding maxLength. */
export function insertTextAtCaret(
  edit: MessengerTextEdit,
  insertion: string,
  maxLength = 10_000,
): MessengerTextEdit {
  if (insertion.length === 0) return edit;
  const start = Math.max(0, Math.min(edit.start, edit.value.length));
  const end = Math.max(start, Math.min(edit.end, edit.value.length));
  const next: MessengerTextEdit = {
    value: `${edit.value.slice(0, start)}${insertion}${edit.value.slice(end)}`,
    start: start + insertion.length,
    end: start + insertion.length,
  };
  return guardMaxLength(edit, next, maxLength);
}

// ---------------------------------------------------------------------------
// O(N) XSS-safe Markdown AST parser for Messenger messages
// ---------------------------------------------------------------------------

export interface MessengerOrderedListItem {
  readonly value: number;
  readonly text: string;
}

export type MessengerMarkdownBlock =
  | { readonly kind: 'paragraph'; readonly lines: readonly string[] }
  | { readonly kind: 'codeBlock'; readonly code: string; readonly lang: string }
  | { readonly kind: 'quote'; readonly lines: readonly string[] }
  | { readonly kind: 'ul'; readonly items: readonly string[] }
  | { readonly kind: 'ol'; readonly start: number; readonly items: readonly MessengerOrderedListItem[] };

export type MessengerInlineNode =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'code'; readonly code: string }
  | { readonly kind: 'bold'; readonly children: readonly MessengerInlineNode[] }
  | { readonly kind: 'italic'; readonly children: readonly MessengerInlineNode[] }
  | { readonly kind: 'strike'; readonly children: readonly MessengerInlineNode[] }
  | { readonly kind: 'link'; readonly label: string; readonly href: string };

const SAFE_LINK_RE = /^https?:\/\/[^\s<>()[\]"']+$/i;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
// Match stripMarkdownCodePreservingOffsets (client + backend) so mention detection and rendering always agree on fences.
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`+|~+)\s*$/;
const PLAIN_LANG_RE = /^[\w+#.-]+$/;
const QUOTE_LINE_RE = /^ {0,3}>(?:\s(.*))?$/;
const BULLET_LINE_RE = /^ {0,3}[-*]\s+(.+)$/;
const ORDERED_LINE_RE = /^ {0,3}(0|[1-9]\d{0,8})\.\s+(.+)$/;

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

function isClosingFence(line: string, markerChar: '`' | '~', markerLen: number): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  if (!match || !match[1]) return false;
  return match[1][0] === markerChar && match[1].length >= markerLen;
}

/** Parses a Messenger message body into safe structural blocks in linear O(N) time. */
export function parseMessengerMarkdownBlocks(rawText: string): MessengerMarkdownBlock[] {
  const cleaned = stripUnsafeControls(rawText).replace(/\r\n|\r/g, '\n');
  if (cleaned.length === 0) return [];
  const lines = cleaned.split('\n');
  const blocks: MessengerMarkdownBlock[] = [];

  let paragraphLines: string[] = [];
  let quoteLines: string[] = [];
  let ulItems: string[] = [];
  let olItems: MessengerOrderedListItem[] = [];
  let olStart = 1;

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    blocks.push({ kind: 'paragraph', lines: paragraphLines });
    paragraphLines = [];
  };
  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    blocks.push({ kind: 'quote', lines: quoteLines });
    quoteLines = [];
  };
  const flushUl = () => {
    if (ulItems.length === 0) return;
    blocks.push({ kind: 'ul', items: ulItems });
    ulItems = [];
  };
  const flushOl = () => {
    if (olItems.length === 0) return;
    blocks.push({ kind: 'ol', start: olStart, items: olItems });
    olItems = [];
    olStart = 1;
  };
  const flushAll = () => {
    flushParagraph();
    flushQuote();
    flushUl();
    flushOl();
  };

  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx]!;

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen && fenceOpen[1]) {
      flushAll();
      const marker = fenceOpen[1];
      const markerChar = marker[0] as '`' | '~';
      const markerLen = marker.length;
      const rawInfo = (fenceOpen[2] ?? '').trim();
      const isPlainLang = rawInfo.length > 0 && PLAIN_LANG_RE.test(rawInfo);
      const lang = isPlainLang ? rawInfo : '';
      const codeLines: string[] = [];
      if (rawInfo.length > 0 && !isPlainLang) {
        // Never hide non-language text placed on the fence opener line (e.g. ```npm install``` or ~~~note).
        const strippedClosing = rawInfo.endsWith(marker)
          ? rawInfo.slice(0, -markerLen).trimEnd()
          : rawInfo;
        if (strippedClosing.length > 0) codeLines.push(strippedClosing);
      }
      idx += 1;
      while (idx < lines.length) {
        const candidate = lines[idx]!;
        if (isClosingFence(candidate, markerChar, markerLen)) {
          idx += 1;
          break;
        }
        codeLines.push(candidate);
        idx += 1;
      }
      blocks.push({ kind: 'codeBlock', code: codeLines.join('\n'), lang });
      continue;
    }

    if (line.trim() === '') {
      flushAll();
      idx += 1;
      continue;
    }

    const quoteMatch = QUOTE_LINE_RE.exec(line);
    if (quoteMatch) {
      flushParagraph();
      flushUl();
      flushOl();
      quoteLines.push(quoteMatch[1] ?? '');
      idx += 1;
      continue;
    }

    const bulletMatch = BULLET_LINE_RE.exec(line);
    if (bulletMatch && bulletMatch[1] !== undefined) {
      flushParagraph();
      flushQuote();
      flushOl();
      ulItems.push(bulletMatch[1]);
      idx += 1;
      continue;
    }

    const orderedMatch = ORDERED_LINE_RE.exec(line);
    if (orderedMatch && orderedMatch[1] !== undefined && orderedMatch[2] !== undefined) {
      flushParagraph();
      flushQuote();
      flushUl();
      const parsed = Number.parseInt(orderedMatch[1], 10);
      const itemValue = Number.isFinite(parsed) && parsed >= 0 ? parsed : olItems.length + 1;
      if (olItems.length === 0) {
        olStart = itemValue;
      }
      olItems.push({ value: itemValue, text: orderedMatch[2] });
      idx += 1;
      continue;
    }

    flushQuote();
    flushUl();
    flushOl();
    paragraphLines.push(line);
    idx += 1;
  }

  flushAll();
  return blocks;
}

function hasWordBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  return !WORD_CHAR_RE.test(text[index - 1] ?? '');
}

function hasWordBoundaryAfter(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  return !WORD_CHAR_RE.test(text[endIndex] ?? '');
}

function skipInlineCodeSpan(text: string, start: number): number {
  let tickLen = 1;
  while (start + tickLen < text.length && text[start + tickLen] === '`') tickLen += 1;
  const needle = '`'.repeat(tickLen);
  let close = text.indexOf(needle, start + tickLen);
  while (close !== -1) {
    const beforeTick = close > 0 && text[close - 1] === '`';
    const afterTick = close + tickLen < text.length && text[close + tickLen] === '`';
    if (!beforeTick && !afterTick) break;
    close = text.indexOf(needle, close + tickLen);
  }
  return close !== -1 ? close + tickLen : start + tickLen;
}

function findInlineCloseDouble(text: string, start: number, ch: '*' | '~'): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === '`') {
      i = skipInlineCodeSpan(text, i);
      continue;
    }
    if (text[i] === ch && text[i + 1] === ch) {
      let runEnd = i + 2;
      while (runEnd < text.length && text[runEnd] === ch) runEnd += 1;
      const closeAt = runEnd - 2;
      if (closeAt > start && !isSpace(text[closeAt - 1]) && hasWordBoundaryAfter(text, runEnd)) {
        return closeAt;
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findInlineCloseItalic(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === '`') {
      i = skipInlineCodeSpan(text, i);
      continue;
    }
    if (text[i] === '*' && text[i + 1] === '*') {
      i += 2;
      continue;
    }
    if (text[i] === '*' && i > start && !isSpace(text[i - 1]) && hasWordBoundaryAfter(text, i + 1)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

interface InlineParseOptions {
  readonly allowBold: boolean;
  readonly allowItalic: boolean;
  readonly allowStrike: boolean;
  readonly allowLink: boolean;
}

function parseInlineWithOptions(text: string, options: InlineParseOptions): MessengerInlineNode[] {
  const nodes: MessengerInlineNode[] = [];
  let plainStart = 0;
  let i = 0;
  let noMoreBacktick = false;
  let noMoreBold = !options.allowBold;
  let noMoreItalic = !options.allowItalic;
  let noMoreStrike = !options.allowStrike;
  let noMoreLink = !options.allowLink;

  const flushPlain = (to: number) => {
    if (to <= plainStart) return;
    nodes.push({ kind: 'text', text: text.slice(plainStart, to) });
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === '`' && !noMoreBacktick) {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen += 1;
      const needle = '`'.repeat(tickLen);
      let close = text.indexOf(needle, i + tickLen);
      while (close !== -1) {
        const beforeTick = close > 0 && text[close - 1] === '`';
        const afterTick = close + tickLen < text.length && text[close + tickLen] === '`';
        if (!beforeTick && !afterTick) break;
        close = text.indexOf(needle, close + tickLen);
      }
      if (close === -1) {
        if (tickLen === 1) noMoreBacktick = true;
        i += tickLen;
        continue;
      }
      if (close === i + tickLen) {
        i += tickLen * 2;
        continue;
      }
      flushPlain(i);
      nodes.push({ kind: 'code', code: text.slice(i + tickLen, close) });
      i = close + tickLen;
      plainStart = i;
      continue;
    }

    if (ch === '~' && text[i + 1] === '~') {
      if (
        !noMoreStrike &&
        hasWordBoundaryBefore(text, i) &&
        i + 2 < text.length &&
        !isSpace(text[i + 2])
      ) {
        const close = findInlineCloseDouble(text, i + 2, '~');
        if (close !== -1) {
          flushPlain(i);
          nodes.push({
            kind: 'strike',
            children: parseInlineWithOptions(text.slice(i + 2, close), {
              ...options,
              allowStrike: false,
            }),
          });
          i = close + 2;
          plainStart = i;
          continue;
        }
        noMoreStrike = true;
      }
      i += 2;
      continue;
    }

    if (ch === '*' && text[i + 1] === '*') {
      if (
        !noMoreBold &&
        hasWordBoundaryBefore(text, i) &&
        i + 2 < text.length &&
        !isSpace(text[i + 2])
      ) {
        const close = findInlineCloseDouble(text, i + 2, '*');
        if (close !== -1) {
          flushPlain(i);
          nodes.push({
            kind: 'bold',
            children: parseInlineWithOptions(text.slice(i + 2, close), {
              ...options,
              allowBold: false,
            }),
          });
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
      if (
        !noMoreItalic &&
        hasWordBoundaryBefore(text, i) &&
        i + 1 < text.length &&
        !isSpace(text[i + 1])
      ) {
        const close = findInlineCloseItalic(text, i + 1);
        if (close !== -1) {
          flushPlain(i);
          nodes.push({
            kind: 'italic',
            children: parseInlineWithOptions(text.slice(i + 1, close), {
              ...options,
              allowItalic: false,
            }),
          });
          i = close + 1;
          plainStart = i;
          continue;
        }
        noMoreItalic = true;
      }
      i += 1;
      continue;
    }

    if (ch === '[' && !noMoreLink) {
      const labelClose = text.indexOf(']', i + 1);
      if (labelClose === -1) {
        noMoreLink = true;
        i += 1;
        continue;
      }
      if (labelClose > i + 1 && text[labelClose + 1] === '(') {
        const urlClose = text.indexOf(')', labelClose + 2);
        if (urlClose !== -1) {
          const label = text.slice(i + 1, labelClose);
          const href = text.slice(labelClose + 2, urlClose).trim();
          if (SAFE_LINK_RE.test(href)) {
            flushPlain(i);
            nodes.push({ kind: 'link', label, href });
            i = urlClose + 1;
            plainStart = i;
            continue;
          }
          i = urlClose + 1;
          continue;
        }
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  flushPlain(text.length);
  return nodes;
}

/** Parses inline Messenger Markdown (bold, italic, strike, code, safe http(s) links) in O(N) time. */
export function parseMessengerInlineNodes(text: string): MessengerInlineNode[] {
  if (text.length === 0) return [];
  return parseInlineWithOptions(text, {
    allowBold: true,
    allowItalic: true,
    allowStrike: true,
    allowLink: true,
  });
}
