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
      computeItalicMatches(core).get(0) === core.length - 1
    );
  }
  if (core.length < len * 2 || !core.startsWith(marker) || !core.endsWith(marker)) {
    return false;
  }
  const ch = kind === 'bold' ? '*' : '~';
  return computeDoubleDelimiterMatches(core, ch).get(0) === core.length - len;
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

const FORMAT_MARKER_RUNS = ['***', '**', '~~', '*', '`'] as const;

function countTrailingChar(value: string, ch: string): number {
  let count = 0;
  while (value.length - count - 1 >= 0 && value[value.length - count - 1] === ch) count += 1;
  return count;
}

function countLeadingChar(value: string, ch: string): number {
  let count = 0;
  while (count < value.length && value[count] === ch) count += 1;
  return count;
}

function countStandaloneMarkerOnLine(lineBefore: string, marker: string): number {
  const ch = marker[0]!;
  const targetLen = marker.length;
  let count = 0;
  let i = 0;
  while (i < lineBefore.length) {
    if (ch !== '`' && lineBefore[i] === '`') {
      i = skipInlineCodeSpan(lineBefore, i, null, 0);
      continue;
    }
    if (lineBefore[i] === ch) {
      let runEnd = i + 1;
      while (runEnd < lineBefore.length && lineBefore[runEnd] === ch) runEnd += 1;
      const runLen = runEnd - i;
      if (runLen === targetLen) count += 1;
      i = runEnd;
      continue;
    }
    i += 1;
  }
  return count;
}

/**
 * Returns true when triggering the `@` button should insert a separating space before `@`.
 * Avoids inserting a leading space directly inside empty/paired inline format markers
 * (e.g. `**|**`, `*|*`, `~~|~~`, `` `|` ``, `***|***`) so Markdown formatting stays valid.
 */
export function needsSpaceBeforeMentionTrigger(before: string, after: string): boolean {
  if (before.length === 0 || /\s$/.test(before)) return false;
  const last = before[before.length - 1];
  const next = after[0];
  if (last === next && (last === '*' || last === '~' || last === '`')) {
    const trailLen = countTrailingChar(before, last);
    const leadLen = countLeadingChar(after, last);
    if (trailLen === leadLen) {
      if (last === '`') return false;
      if (last === '*' && trailLen >= 1 && trailLen <= 3) return false;
      if (last === '~' && trailLen === 2) return false;
    }
  }
  return true;
}

/**
 * Detects an immediately-following closing format marker (`***`, `**`, `~~`, `*`, or backtick run)
 * when the caret sits inside an unclosed matching opener on the current line.
 */
function detectClosingFormatMarkerWithSkip(
  lineBefore: string,
  after: string,
  consumed: ReadonlyMap<string, number>,
): string | null {
  if (after.length === 0) return null;

  if (after[0] === '`') {
    const leadLen = countLeadingChar(after, '`');
    const marker = '`'.repeat(leadLen);
    const remaining = countStandaloneMarkerOnLine(lineBefore, marker) - (consumed.get(marker) ?? 0);
    return remaining > 0 && remaining % 2 === 1 ? marker : null;
  }

  for (const marker of FORMAT_MARKER_RUNS) {
    if (marker === '`') continue;
    const ch = marker[0]!;
    if (after[0] !== ch) continue;
    if (countLeadingChar(after, ch) !== marker.length) continue;
    const remaining = countStandaloneMarkerOnLine(lineBefore, marker) - (consumed.get(marker) ?? 0);
    if (remaining > 0 && remaining % 2 === 1) {
      return marker;
    }
  }
  return null;
}

export function detectClosingFormatMarker(before: string, after: string): string | null {
  if (after.length === 0) return null;
  const lineStart = before.lastIndexOf('\n') + 1;
  // Strip any leading list/quote prefix so a `* ` bullet marker is never counted as an italic opener.
  const lineBefore = before.slice(lineStart).replace(INLINE_LINE_PREFIX_RE, '');
  return detectClosingFormatMarkerWithSkip(lineBefore, after, new Map());
}

/**
 * Inserts a picked `@mention` cleanly when sitting directly before one or more closing inline format
 * markers (e.g. `**@|**`, `** @|**`, `**~~@|~~**`, `` **`@|`** ``, `~~@|~~`, `*@|*`, `` `@|` ``) by
 * placing the trailing space outside all matched closing markers and trimming any stray space
 * immediately after an empty innermost opener.
 * Returns null if no closing marker applies so callers can fall back to standard `insertMentionToken`.
 */
export function insertMentionInsideFormatMarkers(
  text: string,
  start: number,
  end: number,
  displayName: string,
  maxLength = 10_000,
): { nextText: string; nextCursor: number; token: string } | null {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const lineStart = before.lastIndexOf('\n') + 1;
  const lineBefore = before.slice(lineStart).replace(INLINE_LINE_PREFIX_RE, '');
  const consumed = new Map<string, number>();
  const closingMarkers: string[] = [];
  let afterRest = after;

  while (afterRest.length > 0) {
    const marker = detectClosingFormatMarkerWithSkip(lineBefore, afterRest, consumed);
    if (!marker) break;
    closingMarkers.push(marker);
    consumed.set(marker, (consumed.get(marker) ?? 0) + 1);
    afterRest = afterRest.slice(marker.length);
  }
  if (closingMarkers.length === 0) return null;

  const firstMarker = closingMarkers[0]!;
  const closingSuffix = closingMarkers.join('');
  const cleanName = displayName.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (cleanName.length === 0) return null;
  const token = `@${cleanName}`;
  const safeBefore =
    lineBefore.endsWith(`${firstMarker} `) &&
    countStandaloneMarkerOnLine(lineBefore, firstMarker) % 2 === 1
      ? before.slice(0, -1)
      : before;
  const trailing = afterRest.length > 0 && /^\s/.test(afterRest) ? '' : ' ';
  const nextText = `${safeBefore}${token}${closingSuffix}${trailing}${afterRest}`;
  if (nextText.length > maxLength) return null;
  const cursorAdvance =
    trailing.length > 0 ? 1 : afterRest[0] === ' ' || afterRest[0] === '\t' ? 1 : 0;
  const nextCursor = safeBefore.length + token.length + closingSuffix.length + cursorAdvance;
  return { nextText, nextCursor, token };
}

function toggleBulletList(edit: MessengerTextEdit): MessengerTextEdit {
  const [from, to] = lineSpan(edit.value, edit.start, edit.end);
  const rawLines = edit.value.slice(from, to).split('\n');
  const nonEmptyLines = rawLines.filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length === 0 && rawLines.length > 1) return edit;
  const hasNonEmpty = nonEmptyLines.length > 0;
  const allBullets = hasNonEmpty && nonEmptyLines.every((l) => BULLET_PREFIX_RE.test(l));
  const nextLines = rawLines.map((l) => {
    if (hasNonEmpty && l.trim().length === 0) return l;
    return allBullets ? l.replace(BULLET_PREFIX_RE, '') : `- ${l.replace(ANY_LIST_PREFIX_RE, '')}`;
  });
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
  const nonEmptyLines = rawLines.filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length === 0 && rawLines.length > 1) return edit;
  const hasNonEmpty = nonEmptyLines.length > 0;
  const allNumbered = hasNonEmpty && nonEmptyLines.every((l) => NUMBERED_PREFIX_RE.test(l));
  let itemNumber = 0;
  const nextLines = rawLines.map((l) => {
    if (hasNonEmpty && l.trim().length === 0) return l;
    if (allNumbered) return l.replace(NUMBERED_PREFIX_RE, '');
    itemNumber += 1;
    return `${itemNumber}. ${l.replace(ANY_LIST_PREFIX_RE, '')}`;
  });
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

export interface MessengerMarkdownBlockWithMask {
  readonly block: MessengerMarkdownBlock;
  readonly masks: readonly string[];
}

export type MessengerInlineNode =
  | { readonly kind: 'text'; readonly text: string; readonly codeMasked?: boolean | undefined }
  | { readonly kind: 'code'; readonly code: string }
  | { readonly kind: 'bold'; readonly children: readonly MessengerInlineNode[] }
  | { readonly kind: 'italic'; readonly children: readonly MessengerInlineNode[] }
  | { readonly kind: 'strike'; readonly children: readonly MessengerInlineNode[] }
  | { readonly kind: 'link'; readonly label: string; readonly href: string };

const SAFE_LINK_RE = /^https?:\/\/[^\s<>()[\]"']+$/i;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const LETTER_CHAR_RE = /\p{L}/u;
const MAX_NESTED_DOUBLE_DEPTH = 2;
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

function parseBlocksInternal(
  cleaned: string,
  masked: string | null,
): MessengerMarkdownBlockWithMask[] {
  if (cleaned.length === 0) return [];
  const lines = cleaned.split('\n');
  const lineOffsets: number[] = [];
  let runningOffset = 0;
  for (const line of lines) {
    lineOffsets.push(runningOffset);
    runningOffset += line.length + 1;
  }

  const results: MessengerMarkdownBlockWithMask[] = [];

  let paragraphLines: string[] = [];
  let paragraphMasks: string[] = [];
  let quoteLines: string[] = [];
  let quoteMasks: string[] = [];
  let ulItems: string[] = [];
  let ulMasks: string[] = [];
  let olItems: MessengerOrderedListItem[] = [];
  let olMasks: string[] = [];
  let olStart = 1;

  const maskSlice = (start: number, end: number): string =>
    masked !== null ? masked.slice(start, end) : cleaned.slice(start, end);

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    results.push({
      block: { kind: 'paragraph', lines: paragraphLines },
      masks: masked !== null ? [paragraphMasks.join('\n')] : [],
    });
    paragraphLines = [];
    paragraphMasks = [];
  };
  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    results.push({
      block: { kind: 'quote', lines: quoteLines },
      masks: masked !== null ? [quoteMasks.join('\n')] : [],
    });
    quoteLines = [];
    quoteMasks = [];
  };
  const flushUl = () => {
    if (ulItems.length === 0) return;
    results.push({
      block: { kind: 'ul', items: ulItems },
      masks: masked !== null ? ulMasks : [],
    });
    ulItems = [];
    ulMasks = [];
  };
  const flushOl = () => {
    if (olItems.length === 0) return;
    results.push({
      block: { kind: 'ol', start: olStart, items: olItems },
      masks: masked !== null ? olMasks : [],
    });
    olItems = [];
    olMasks = [];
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
    const lineOffset = lineOffsets[idx]!;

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
      results.push({ block: { kind: 'codeBlock', code: codeLines.join('\n'), lang }, masks: [] });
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
      const content = quoteMatch[1] ?? '';
      quoteLines.push(content);
      if (masked !== null) {
        const contentStart = lineOffset + line.length - content.length;
        quoteMasks.push(maskSlice(contentStart, lineOffset + line.length));
      }
      idx += 1;
      continue;
    }

    const bulletMatch = BULLET_LINE_RE.exec(line);
    if (bulletMatch && bulletMatch[1] !== undefined) {
      flushParagraph();
      flushQuote();
      flushOl();
      const content = bulletMatch[1];
      ulItems.push(content);
      if (masked !== null) {
        const contentStart = lineOffset + line.length - content.length;
        ulMasks.push(maskSlice(contentStart, lineOffset + line.length));
      }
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
      const content = orderedMatch[2];
      olItems.push({ value: itemValue, text: content });
      if (masked !== null) {
        const contentStart = lineOffset + line.length - content.length;
        olMasks.push(maskSlice(contentStart, lineOffset + line.length));
      }
      idx += 1;
      continue;
    }

    flushQuote();
    flushUl();
    flushOl();
    paragraphLines.push(line);
    if (masked !== null) {
      paragraphMasks.push(maskSlice(lineOffset, lineOffset + line.length));
    }
    idx += 1;
  }

  flushAll();
  return results;
}

/** Parses a Messenger message body into safe structural blocks in linear O(N) time. */
export function parseMessengerMarkdownBlocks(rawText: string): MessengerMarkdownBlock[] {
  const cleaned = stripUnsafeControls(rawText).replace(/\r\n|\r/g, '\n');
  return parseBlocksInternal(cleaned, null).map((entry) => entry.block);
}

/**
 * Parses blocks while preserving whole-body code-mask slices so cross-block inline code spans
 * (e.g. `` - `a\n- @Vy b` ``) keep exact mention masking parity with `stripMarkdownCodePreservingOffsets`.
 */
export function parseMessengerMarkdownBlocksWithCodeMask(
  rawText: string,
  stripCode: (text: string) => string,
): MessengerMarkdownBlockWithMask[] {
  const cleaned = stripUnsafeControls(rawText.normalize('NFC')).replace(/\r\n|\r/g, '\n');
  if (cleaned.length === 0) return [];
  const candidateMask = stripCode(cleaned);
  const masked = candidateMask.length === cleaned.length ? candidateMask : null;
  return parseBlocksInternal(cleaned, masked);
}

function hasWordBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  return !WORD_CHAR_RE.test(text[index - 1] ?? '');
}

function hasWordBoundaryAfter(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  return !WORD_CHAR_RE.test(text[endIndex] ?? '');
}

function canAttemptInlineOpen(text: string, openIndex: number, runEnd: number): boolean {
  if (hasWordBoundaryBefore(text, openIndex)) return true;
  // Intraword openers require a preceding letter AND a following word character so footnote/required
  // markers (`Họ tên*, SĐT*, email*`) and math punctuation (`a*(b)*(c)`) never open emphasis.
  return LETTER_CHAR_RE.test(text[openIndex - 1] ?? '') && WORD_CHAR_RE.test(text[runEnd] ?? '');
}

function isInlineBoundaryPairAllowed(text: string, openIndex: number, closeRunEnd: number): boolean {
  const openBound = hasWordBoundaryBefore(text, openIndex);
  const closeBound = hasWordBoundaryAfter(text, closeRunEnd);
  if (openBound && closeBound) return true;
  if (!openBound && !closeBound) return false;
  if (!openBound) return LETTER_CHAR_RE.test(text[openIndex - 1] ?? '');
  return LETTER_CHAR_RE.test(text[closeRunEnd] ?? '');
}

function isRangeCodeMaskedInWholeBody(
  text: string,
  from: number,
  to: number,
  wholeMasked: string,
  maskBaseOffset: number,
): boolean {
  for (let k = from; k < to; k += 1) {
    const ch = text[k];
    if (ch !== ' ' && ch !== '\n' && wholeMasked[maskBaseOffset + k] === ch) {
      return false;
    }
  }
  return true;
}

function findMatchingBacktickClose(text: string, start: number, tickLen: number): number {
  const needle = '`'.repeat(tickLen);
  let close = text.indexOf(needle, start + tickLen);
  while (close !== -1) {
    const beforeTick = close > 0 && text[close - 1] === '`';
    const afterTick = close + tickLen < text.length && text[close + tickLen] === '`';
    if (!beforeTick && !afterTick) break;
    close = text.indexOf(needle, close + tickLen);
  }
  return close;
}

function skipInlineCodeSpan(
  text: string,
  start: number,
  wholeMasked: string | null,
  maskBaseOffset: number,
): number {
  let tickLen = 1;
  while (start + tickLen < text.length && text[start + tickLen] === '`') tickLen += 1;
  const close = findMatchingBacktickClose(text, start, tickLen);
  if (close === -1) return start + tickLen;
  if (
    wholeMasked !== null &&
    !isRangeCodeMaskedInWholeBody(text, start, close + tickLen, wholeMasked, maskBaseOffset)
  ) {
    // Backtick closed a span opened in an earlier block; skip only this run so later code/mentions stay aligned.
    return start + tickLen;
  }
  return close + tickLen;
}

/**
 * Precomputes balanced double-delimiter matches (`**` or `~~`) in a single O(N) pass using a stack
 * so nested spans (`****a** and **b****`), partial-word spans (`hel**lo**`), and unbalanced/intraword
 * noise (`**Lưu ý: **quan trọng** và **gấp**`, `foo**bar**baz and **x**`) never suppress later spans.
 */
function computeDoubleDelimiterMatches(
  text: string,
  ch: '*' | '~',
  wholeMasked: string | null = null,
  maskBaseOffset = 0,
): Map<number, number> {
  const matches = new Map<number, number>();
  const stack: number[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      i = skipInlineCodeSpan(text, i, wholeMasked, maskBaseOffset);
      continue;
    }
    if (text[i] === ch && text[i + 1] === ch) {
      let runEnd = i + 2;
      while (runEnd < text.length && text[runEnd] === ch) runEnd += 1;
      const runLen = runEnd - i;
      const pairs = Math.floor(runLen / 2);
      const canClose = i > 0 && !isSpace(text[i - 1]);
      const canOpen = runEnd < text.length && !isSpace(text[runEnd]);
      const offsetOdd = runLen % 2;

      let remainingPairs = pairs;
      let rejectedClose = false;

      if (canClose) {
        let closeIdx = i + offsetOdd;
        while (remainingPairs > 0 && stack.length > 0) {
          const openIndex = stack[stack.length - 1]!;
          if (isInlineBoundaryPairAllowed(text, openIndex, runEnd)) {
            stack.pop();
            matches.set(openIndex, closeIdx);
            closeIdx += 2;
            remainingPairs -= 1;
          } else {
            // Only discard an intraword opener that failed its closing boundary check (e.g. `foo**bar**baz`);
            // keep word-boundary openers (e.g. `**Size 2**3 cm**`) on the stack so valid later closes match.
            if (!hasWordBoundaryBefore(text, openIndex)) {
              stack.pop();
            }
            rejectedClose = true;
            break;
          }
        }
      }

      if (canOpen && !rejectedClose && remainingPairs > 0 && canAttemptInlineOpen(text, i, runEnd)) {
        const pushStart = runEnd - remainingPairs * 2 - offsetOdd;
        for (let p = 0; p < remainingPairs; p += 1) {
          stack.push(pushStart + p * 2);
        }
      }

      i = runEnd;
      continue;
    }
    i += 1;
  }

  return matches;
}

/**
 * Precomputes single-asterisk italic matches in a single O(N) pass using a stack.
 * Even `*` runs (`**`, `****`) are skipped as bold markers; odd runs contribute one italic `*`.
 * Guarantees strictly linear time even on repeated rejected candidates (e.g. ` *a*1`).
 */
function computeItalicMatches(
  text: string,
  wholeMasked: string | null = null,
  maskBaseOffset = 0,
): Map<number, number> {
  const matches = new Map<number, number>();
  const stack: number[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      i = skipInlineCodeSpan(text, i, wholeMasked, maskBaseOffset);
      continue;
    }
    if (text[i] === '*') {
      let runEnd = i + 1;
      while (runEnd < text.length && text[runEnd] === '*') runEnd += 1;
      const runLen = runEnd - i;
      if (runLen % 2 === 1) {
        const canClose = i > 0 && !isSpace(text[i - 1]);
        const canOpen = runEnd < text.length && !isSpace(text[runEnd]);
        let closed = false;
        let rejectedClose = false;

        if (canClose && stack.length > 0) {
          const openIndex = stack[stack.length - 1]!;
          if (isInlineBoundaryPairAllowed(text, openIndex, runEnd)) {
            stack.pop();
            matches.set(openIndex, runEnd - 1);
            closed = true;
          } else {
            if (!hasWordBoundaryBefore(text, openIndex)) {
              stack.pop();
            }
            rejectedClose = true;
          }
        }

        if (canOpen && !closed && !rejectedClose && canAttemptInlineOpen(text, i, runEnd)) {
          stack.push(i);
        }
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }

  return matches;
}

interface InlineParseOptions {
  readonly boldDepth: number;
  readonly allowItalic: boolean;
  readonly strikeDepth: number;
  readonly allowLink: boolean;
}

interface InlineMatchTables {
  boldMatches: Map<number, number> | null;
  strikeMatches: Map<number, number> | null;
}

function pushPlainWithMask(
  nodes: MessengerInlineNode[],
  text: string,
  from: number,
  to: number,
  wholeMasked: string | null,
  maskBaseOffset: number,
): void {
  if (to <= from) return;
  if (wholeMasked === null) {
    nodes.push({ kind: 'text', text: text.slice(from, to) });
    return;
  }
  let runStart = from;
  let runMasked = wholeMasked[maskBaseOffset + from] !== text[from];
  for (let k = from + 1; k < to; k += 1) {
    const curMasked = wholeMasked[maskBaseOffset + k] !== text[k];
    if (curMasked !== runMasked) {
      nodes.push({
        kind: 'text',
        text: text.slice(runStart, k),
        ...(runMasked ? { codeMasked: true } : {}),
      });
      runStart = k;
      runMasked = curMasked;
    }
  }
  nodes.push({
    kind: 'text',
    text: text.slice(runStart, to),
    ...(runMasked ? { codeMasked: true } : {}),
  });
}

function parseInlineWithOptions(
  text: string,
  options: InlineParseOptions,
  wholeMasked: string | null,
  maskBaseOffset: number,
  matchBaseOffset: number,
  rootText: string,
  tables: InlineMatchTables,
): MessengerInlineNode[] {
  const nodes: MessengerInlineNode[] = [];
  let plainStart = 0;
  let i = 0;
  let noMoreBacktick = false;
  let noMoreLink = !options.allowLink;
  // Compute italic matches per slice (not rootText) so trailing `*` inside a bold/strike slice
  // (e.g. `**bold *both***`) resolves cleanly. Bounded by MAX_NESTED_DOUBLE_DEPTH, so still O(N).
  let localItalicMatches: Map<number, number> | null = null;
  const allowBold = options.boldDepth < MAX_NESTED_DOUBLE_DEPTH;
  const allowStrike = options.strikeDepth < MAX_NESTED_DOUBLE_DEPTH;
  const allowItalic = options.allowItalic;

  const flushPlain = (to: number) => {
    pushPlainWithMask(nodes, text, plainStart, to, wholeMasked, maskBaseOffset);
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === '`' && !noMoreBacktick) {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen += 1;
      const close = findMatchingBacktickClose(text, i, tickLen);
      if (close === -1) {
        if (tickLen === 1) noMoreBacktick = true;
        i += tickLen;
        continue;
      }
      if (
        wholeMasked !== null &&
        !isRangeCodeMaskedInWholeBody(text, i, close + tickLen, wholeMasked, maskBaseOffset)
      ) {
        // Closing backtick from a cross-block code span: never pair it with a later backtick in this item
        // (e.g. `` - `a\n- b` @Ly `c` `` must keep `@Ly` outside code and render `c` as code).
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
      if (allowStrike && i + 2 < text.length && !isSpace(text[i + 2])) {
        if (tables.strikeMatches === null) {
          tables.strikeMatches = computeDoubleDelimiterMatches(
            rootText,
            '~',
            wholeMasked,
            maskBaseOffset - matchBaseOffset,
          );
        }
        const absClose = tables.strikeMatches.get(matchBaseOffset + i);
        if (absClose !== undefined) {
          const close = absClose - matchBaseOffset;
          if (close > i + 2 && close <= text.length - 2) {
            flushPlain(i);
            nodes.push({
              kind: 'strike',
              children: parseInlineWithOptions(
                text.slice(i + 2, close),
                {
                  ...options,
                  strikeDepth: options.strikeDepth + 1,
                },
                wholeMasked,
                maskBaseOffset + i + 2,
                matchBaseOffset + i + 2,
                rootText,
                tables,
              ),
            });
            i = close + 2;
            plainStart = i;
            continue;
          }
        }
      }
      i += 2;
      continue;
    }

    if (ch === '*' && text[i + 1] === '*') {
      if (allowBold && i + 2 < text.length && !isSpace(text[i + 2])) {
        if (tables.boldMatches === null) {
          tables.boldMatches = computeDoubleDelimiterMatches(
            rootText,
            '*',
            wholeMasked,
            maskBaseOffset - matchBaseOffset,
          );
        }
        const absClose = tables.boldMatches.get(matchBaseOffset + i);
        if (absClose !== undefined) {
          const close = absClose - matchBaseOffset;
          if (close > i + 2 && close <= text.length - 2) {
            flushPlain(i);
            nodes.push({
              kind: 'bold',
              children: parseInlineWithOptions(
                text.slice(i + 2, close),
                {
                  ...options,
                  boldDepth: options.boldDepth + 1,
                },
                wholeMasked,
                maskBaseOffset + i + 2,
                matchBaseOffset + i + 2,
                rootText,
                tables,
              ),
            });
            i = close + 2;
            plainStart = i;
            continue;
          }
        }
      }
      i += 2;
      continue;
    }

    if (ch === '*' && text[i + 1] !== '*') {
      if (allowItalic && i + 1 < text.length && !isSpace(text[i + 1])) {
        if (localItalicMatches === null) {
          localItalicMatches = computeItalicMatches(text, wholeMasked, maskBaseOffset);
        }
        const close = localItalicMatches.get(i);
        if (close !== undefined && close > i + 1 && close <= text.length - 1) {
          flushPlain(i);
          const childText = text.slice(i + 1, close);
          // Compute fresh match tables on the italic child slice so trailing bold inside italic
          // (e.g. `*italic **both***`) resolves relative to the child slice without losing its close.
          // Because italic cannot nest, child slices are disjoint and total work stays linear O(N).
          nodes.push({
            kind: 'italic',
            children: parseInlineWithOptions(
              childText,
              {
                ...options,
                allowItalic: false,
              },
              wholeMasked,
              maskBaseOffset + i + 1,
              0,
              childText,
              { boldMatches: null, strikeMatches: null },
            ),
          });
          i = close + 1;
          plainStart = i;
          continue;
        }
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
  return parseInlineWithOptions(
    text,
    {
      boldDepth: 0,
      allowItalic: true,
      strikeDepth: 0,
      allowLink: true,
    },
    null,
    0,
    0,
    text,
    { boldMatches: null, strikeMatches: null },
  );
}

/**
 * Parses inline Messenger Markdown while tagging text segments masked by whole-body code spans
 * so cross-block inline code (e.g. `` - `a\n- @Vy b` ``) never renders false `@mention` pills.
 */
export function parseMessengerInlineNodesWithCodeMask(
  text: string,
  maskedText: string | undefined,
): MessengerInlineNode[] {
  if (text.length === 0) return [];
  const useMask = maskedText !== undefined && maskedText.length === text.length && maskedText !== text;
  return parseInlineWithOptions(
    text,
    {
      boldDepth: 0,
      allowItalic: true,
      strikeDepth: 0,
      allowLink: true,
    },
    useMask ? maskedText : null,
    0,
    0,
    text,
    { boldMatches: null, strikeMatches: null },
  );
}
