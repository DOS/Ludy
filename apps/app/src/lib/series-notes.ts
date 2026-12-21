// SPDX-License-Identifier: AGPL-3.0-only
// Carrying an open item of the previous meeting of a series into the recorder's own notes of this one (#3542, hardened in #10949): one plain line, appended to what they have written. Pure text: nothing here
// reads or writes anything, and the notes are saved by the existing command.
import { NOTES_BODY_MAX } from '@ludy/kernel-contract';

const INLINE_BREAK_RE = /(?:\r\n|[\t\n\r\v\f\u0085\u2028\u2029])+/g;
const INVISIBLE_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]/gu;
const WHITESPACE_RE = /\s+/gu;

function cleanInline(text: unknown): string {
  if (typeof text !== 'string' || text === '') return '';
  return text
    .replace(INLINE_BREAK_RE, ' ')
    .replace(INVISIBLE_UNICODE_RE, '')
    .normalize('NFC')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

function resolveMax(max: number): number {
  if (typeof max !== 'number' || !Number.isFinite(max)) return NOTES_BODY_MAX;
  return Math.floor(max);
}

function exceedsCodePoints(text: string, limit: number): boolean {
  if (text.length <= limit) return false;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
    if (count > limit) return true;
  }
  return false;
}

/** The line an item becomes in the notes: "- title (who)", on one line, with no marks a note box would read as more lines. Returns "" when title has no visible text. */
export function noteLineFor(title: string, who: string): string {
  const cleanTitle = cleanInline(title);
  if (cleanTitle === '') return '';
  const name = cleanInline(who);
  return name === '' ? `- ${cleanTitle}` : `- ${cleanTitle} (${name})`;
}

/** The notes with the line added at the end, or null when the notes would pass the limit a note may have (the recorder frees room first; nothing is cut). A line already there is not added twice. */
export function appendNoteLine(body: string, line: string, max: number = NOTES_BODY_MAX): string | null {
  const limit = resolveMax(max);
  if (limit <= 0) return null;
  const safeBody = typeof body === 'string' ? body : '';
  const cleanLine = cleanInline(line);
  if (cleanLine === '') return safeBody;

  let hasVisibleExistingLine = false;
  const len = safeBody.length;
  let start = 0;
  while (start <= len) {
    let end = start;
    while (end < len) {
      const code = safeBody.charCodeAt(end);
      if (code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) break;
      end += 1;
    }
    if (end > start) {
      const normalizedExisting = cleanInline(safeBody.slice(start, end));
      if (normalizedExisting !== '') {
        hasVisibleExistingLine = true;
        if (normalizedExisting === cleanLine) return safeBody;
      }
    }
    if (end >= len) break;
    if (safeBody.charCodeAt(end) === 0x0d && end + 1 < len && safeBody.charCodeAt(end + 1) === 0x0a) {
      start = end + 2;
    } else {
      start = end + 1;
    }
  }

  const next = hasVisibleExistingLine ? `${safeBody.trimEnd()}\n${cleanLine}` : cleanLine;
  // Code points, as the server counts the notes (#5881): an emoji is one character, not two.
  return exceedsCodePoints(next, limit) ? null : next;
}
