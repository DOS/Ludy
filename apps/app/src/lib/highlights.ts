// SPDX-License-Identifier: AGPL-3.0-only
// Highlights on a transcript line or range (#4819, #9701, hardened in #11132): pure helpers for anchors, range coverage,
// Mine/All scope filtering, chronological plain-text bullets, note-line formatting, and NOTES_BODY_MAX-safe appending.
// A highlight is an anchor in whole seconds (the start second of the first and of the last line of the mark) and holds
// no text; the lines it shows are looked up in the transcript the page already reads. No request, no state.
import { NOTES_BODY_MAX } from '@ludy/kernel-contract';

const FORMAT_CHARS_RE = /\p{Cf}/gu;
const WHITESPACE_RE = /\s+/gu;
const LINE_BREAK_RE = /\r\n|\r|\u2028|\u2029/g;

export interface HighlightRange {
  startSeconds: number;
  endSeconds: number;
}

export interface HighlightedLine {
  startSeconds: number;
  speakerLabel: string;
  text: string;
}

export type HighlightScope = 'all' | 'mine';

export type AppendHighlightNotesResult =
  | { ok: true; body: string; addedCount: number }
  | { ok: false; reason: 'empty' | 'too_long' };

function isWhitespaceControl(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isStrippedBmpChar(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0
  );
}

/**
 * Strips lone UTF-16 surrogates, Unicode Tags (U+E0000..U+E007F), C0/C1 controls, and invisible fillers,
 * turning whitespace controls and line separators into ASCII spaces so words stay separated on one line.
 */
function stripLoneSurrogatesAndControls(text: string): string {
  if (text.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (code === 0xdb40 && next >= 0xdc00 && next <= 0xdc7f) {
          out += text.slice(chunkStart, i);
          chunkStart = i + 2;
        }
        i += 1;
        continue;
      }
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isWhitespaceControl(code)) {
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (isStrippedBmpChar(code)) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

/**
 * Sanitizes text onto a single NFC-normalized line: strips lone surrogates, C0/C1 controls,
 * BiDi/format/zero-width marks (\p{Cf}), and collapses line breaks and whitespace.
 */
function sanitizeSingleLineText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  return stripLoneSurrogatesAndControls(value)
    .replace(FORMAT_CHARS_RE, '')
    .normalize('NFC')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

/** Returns the whole non-negative second for a finite non-negative number, or null otherwise. */
function finiteNonNegativeSecond(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const whole = Math.floor(value);
  return whole === 0 ? 0 : whole;
}

/**
 * Normalizes a highlight range to inclusive non-negative whole-second bounds [startSeconds, endSeconds].
 * Rejects non-objects, non-finite endpoints, inverted ranges (startSeconds > endSeconds),
 * and ranges that cover no non-negative whole second.
 */
function normalizeRange(range: HighlightRange | null | undefined): HighlightRange | null {
  if (!range || typeof range !== 'object') return null;
  const rawStart = range.startSeconds;
  const rawEnd = range.endSeconds;
  if (typeof rawStart !== 'number' || typeof rawEnd !== 'number') return null;
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return null;
  if (rawStart > rawEnd || rawEnd < 0) return null;
  const start = Math.max(0, Math.ceil(rawStart));
  const end = Math.floor(rawEnd);
  if (start > end) return null;
  return { startSeconds: start === 0 ? 0 : start, endSeconds: end === 0 ? 0 : end };
}

function isValidSortRange(range: HighlightRange | null | undefined): range is HighlightRange {
  return (
    range !== null &&
    range !== undefined &&
    typeof range === 'object' &&
    typeof range.startSeconds === 'number' &&
    typeof range.endSeconds === 'number' &&
    Number.isFinite(range.startSeconds) &&
    Number.isFinite(range.endSeconds) &&
    range.startSeconds >= 0 &&
    range.endSeconds >= range.startSeconds
  );
}

/** Normalizes valid highlight ranges into sorted, disjoint integer-second intervals. */
function mergeNormalizedRanges(highlights: readonly HighlightRange[]): HighlightRange[] {
  const valid: HighlightRange[] = [];
  for (const h of highlights) {
    const norm = normalizeRange(h);
    if (norm !== null) valid.push(norm);
  }
  if (valid.length <= 1) return valid;
  valid.sort((a, b) => {
    if (a.startSeconds !== b.startSeconds) return a.startSeconds < b.startSeconds ? -1 : 1;
    if (a.endSeconds !== b.endSeconds) return a.endSeconds < b.endSeconds ? -1 : 1;
    return 0;
  });
  const merged: HighlightRange[] = [valid[0]!];
  for (let i = 1; i < valid.length; i += 1) {
    const cur = valid[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.startSeconds <= last.endSeconds || cur.startSeconds - 1 <= last.endSeconds) {
      if (cur.endSeconds > last.endSeconds) {
        last.endSeconds = cur.endSeconds;
      }
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/** Binary search checking whether a non-negative integer second falls in any merged interval. */
function mergedIntervalsCoverSecond(merged: readonly HighlightRange[], second: number): boolean {
  let lo = 0;
  let hi = merged.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const interval = merged[mid]!;
    if (second < interval.startSeconds) {
      hi = mid - 1;
    } else if (second > interval.endSeconds) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function formatClockSafely(startSeconds: unknown, clock: unknown): string {
  const safeSeconds =
    typeof startSeconds === 'number' && Number.isFinite(startSeconds) && startSeconds >= 0
      ? startSeconds === 0
        ? 0
        : startSeconds
      : 0;
  if (typeof clock === 'function') {
    try {
      const raw = (clock as (seconds: number) => unknown)(safeSeconds);
      const clean = sanitizeSingleLineText(raw);
      if (clean !== '') return clean;
    } catch {
      // Fall back to deterministic built-in timestamp formatting when a custom clock throws.
    }
  }
  return formatHighlightTimestamp(safeSeconds);
}

/** The whole non-negative second a line is marked at (clamps negative or non-finite values to 0). */
export function secondOf(startSeconds: number): number {
  if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds <= 0) return 0;
  return Math.floor(startSeconds);
}

/** The range between two seconds, whichever comes first; each end is the whole non-negative start second of a line. */
export function rangeBetween(a: number, b: number): HighlightRange {
  const x = secondOf(a);
  const y = secondOf(b);
  return { startSeconds: Math.min(x, y), endSeconds: Math.max(x, y) };
}

/** True when a line that starts at `startSeconds` is inside a valid non-inverted mark (both ends included). */
export function covers(range: HighlightRange, startSeconds: number): boolean {
  const norm = normalizeRange(range);
  if (norm === null) return false;
  const second = finiteNonNegativeSecond(startSeconds);
  if (second === null) return false;
  return second >= norm.startSeconds && second <= norm.endSeconds;
}

/** The lines of the transcript inside the mark, in the order of the transcript. A mark whose lines are gone (the recorder replaced the transcript) has none. */
export function linesOf<T extends { startSeconds: number }>(range: HighlightRange, lines: readonly T[]): T[] {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const norm = normalizeRange(range);
  if (norm === null) return [];
  const matched: T[] = [];
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const second = finiteNonNegativeSecond(line.startSeconds);
    if (second !== null && second >= norm.startSeconds && second <= norm.endSeconds) {
      matched.push(line);
    }
  }
  return matched.sort((a, b) => a.startSeconds - b.startSeconds);
}

/** The caller's own mark on exactly this second (a single line), when there is one: the one a click on the line's button takes away. */
export function ownSingleAt<T extends HighlightRange & { mine: boolean }>(
  highlights: readonly T[],
  startSeconds: number,
): T | undefined {
  if (!Array.isArray(highlights)) return undefined;
  const second = finiteNonNegativeSecond(startSeconds);
  if (second === null) return undefined;
  return highlights.find(
    (h) =>
      h !== null &&
      h !== undefined &&
      typeof h === 'object' &&
      h.mine === true &&
      typeof h.startSeconds === 'number' &&
      typeof h.endSeconds === 'number' &&
      Number.isFinite(h.startSeconds) &&
      Number.isFinite(h.endSeconds) &&
      h.startSeconds === second &&
      h.endSeconds === second,
  );
}

/** The text a copy puts on the clipboard: one sanitized NFC line per non-empty transcript line, "time speaker: text". */
export function copyText(lines: readonly HighlightedLine[], clock: (seconds: number) => string): string {
  if (!Array.isArray(lines) || lines.length === 0) return '';
  const out: string[] = [];
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const quote = sanitizeSingleLineText(line.text);
    if (quote === '') continue;
    const speaker = sanitizeSingleLineText(line.speakerLabel);
    const time = formatClockSafely(line.startSeconds, clock);
    out.push(speaker !== '' ? `${time} ${speaker}: ${quote}` : `${time} ${quote}`);
  }
  return out.join('\n');
}

/** Formats non-negative seconds as zero-padded mm:ss (or hh:mm:ss from 1 hour). */
export function formatHighlightTimestamp(seconds: number): string {
  const whole = secondOf(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${two(h)}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/**
 * Formats one highlighted quote line for private meeting notes: "[mm:ss] Speaker: quote".
 * Strips BiDi/control/lone-surrogate chars, normalizes to NFC, collapses internal whitespace onto one line,
 * gracefully omits timestamp or speaker when absent, and returns empty string when the cleaned quote is empty.
 */
export function formatHighlightNoteLine(input: {
  startSeconds?: number | null | undefined;
  speakerLabel?: string | null | undefined;
  text?: string | null | undefined;
}): string {
  if (!input || typeof input !== 'object') return '';
  const quote = sanitizeSingleLineText(input.text);
  if (quote === '') return '';
  const speaker = sanitizeSingleLineText(input.speakerLabel);
  const hasTimestamp =
    typeof input.startSeconds === 'number' && Number.isFinite(input.startSeconds) && input.startSeconds >= 0;
  const prefix = hasTimestamp ? `[${formatHighlightTimestamp(input.startSeconds as number)}]` : '';
  const body = speaker !== '' ? `${speaker}: ${quote}` : quote;
  return prefix !== '' ? `${prefix} ${body}` : body;
}

/** Formats every transcript line covered by a highlight into note-ready "[mm:ss] Speaker: quote" lines. */
export function formatHighlightLinesForNotes(
  highlight: HighlightRange,
  segments: readonly HighlightedLine[],
): string[] {
  const lines = linesOf(highlight, segments);
  if (lines.length === 0) return [];
  const out: string[] = [];
  for (const line of lines) {
    const formatted = formatHighlightNoteLine(line);
    if (formatted !== '') out.push(formatted);
  }
  return out;
}

/** Returns true when `text` has strictly more than `max` Unicode code points without allocating an array. */
function exceedsCodePoints(text: string, max: number): boolean {
  if (text.length <= max) return false;
  if (text.length > max * 2) return true;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
    if (count > max) return true;
  }
  return false;
}

/**
 * Appends formatted highlight lines to existing private notes while enforcing `max` Unicode code points
 * (matching server-side NOTES_BODY_MAX). Normalizes CRLF/CR/Unicode line endings, deduplicates via NFC keys,
 * strips BiDi/control chars from appended lines, and never lets NaN or <= 0 bypass the cap.
 */
export function appendHighlightLinesToNotes(
  body: string,
  linesToAppend: readonly string[],
  max: number = NOTES_BODY_MAX,
): AppendHighlightNotesResult {
  if (!Array.isArray(linesToAppend)) return { ok: false, reason: 'empty' };
  const normalized: string[] = [];
  for (const rawLine of linesToAppend) {
    const clean = sanitizeSingleLineText(rawLine);
    if (clean !== '') normalized.push(clean);
  }
  if (normalized.length === 0) return { ok: false, reason: 'empty' };

  const effectiveMax = typeof max === 'number' && Number.isFinite(max) ? Math.floor(max) : NOTES_BODY_MAX;
  if (effectiveMax <= 0) {
    return { ok: false, reason: 'too_long' };
  }

  const safeBody = typeof body === 'string' ? body : '';
  const normalizedBody = safeBody.replace(LINE_BREAK_RE, '\n');
  const existing = new Set<string>();
  for (const existingLine of normalizedBody.split('\n')) {
    const key = sanitizeSingleLineText(existingLine);
    if (key !== '') existing.add(key);
  }

  const pending: string[] = [];
  for (const line of normalized) {
    if (!existing.has(line)) {
      existing.add(line);
      pending.push(line);
    }
  }
  if (pending.length === 0) {
    return { ok: true, body: safeBody, addedCount: 0 };
  }

  const block = pending.join('\n');
  const next = normalizedBody.trim() === '' ? block : `${normalizedBody.trimEnd()}\n${block}`;
  if (exceedsCodePoints(next, effectiveMax)) {
    return { ok: false, reason: 'too_long' };
  }
  return { ok: true, body: next, addedCount: pending.length };
}

/** Counts total highlights and highlights created by the current viewer. */
export function countHighlightsByScope<T extends { mine: boolean }>(
  highlights: readonly T[],
): { all: number; mine: number } {
  if (!Array.isArray(highlights)) return { all: 0, mine: 0 };
  let mine = 0;
  for (const h of highlights) {
    if (h && typeof h === 'object' && h.mine === true) mine += 1;
  }
  return { all: highlights.length, mine };
}

/** Filters highlights by scope ("all" or "mine"), keeping the original reference for "all". */
export function filterHighlightsByScope<T extends { mine: boolean }>(
  highlights: readonly T[],
  scope: HighlightScope,
): T[] {
  if (!Array.isArray(highlights)) return [];
  if (scope === 'all') return highlights as T[];
  return highlights.filter((h) => h && typeof h === 'object' && h.mine === true);
}

/** Returns a shallow copy of highlights sorted chronologically by start second, then end second. */
export function sortHighlightsChronologically<T extends HighlightRange>(highlights: readonly T[]): T[] {
  if (!Array.isArray(highlights)) return [];
  return highlights.toSorted((a, b) => {
    const aValid = isValidSortRange(a);
    const bValid = isValidSortRange(b);
    if (aValid !== bValid) return aValid ? -1 : 1;
    if (!aValid || !bValid) return 0;
    const aStart = a.startSeconds === 0 ? 0 : a.startSeconds;
    const bStart = b.startSeconds === 0 ? 0 : b.startSeconds;
    if (aStart !== bStart) return aStart < bStart ? -1 : 1;
    const aEnd = a.endSeconds === 0 ? 0 : a.endSeconds;
    const bEnd = b.endSeconds === 0 ? 0 : b.endSeconds;
    if (aEnd !== bEnd) return aEnd < bEnd ? -1 : 1;
    return 0;
  });
}

/**
 * Formats visible highlights in chronological order as plain-text bullets ("- [mm:ss] Speaker: quote"),
 * pre-sorting covered segments once and deduplicating overlapping or NFD/NFC-equivalent lines.
 */
export function formatHighlightBullets(
  highlights: readonly HighlightRange[],
  segments: readonly HighlightedLine[],
): string {
  if (!Array.isArray(highlights) || highlights.length === 0 || !Array.isArray(segments) || segments.length === 0) {
    return '';
  }
  const merged = mergeNormalizedRanges(highlights);
  if (merged.length === 0) return '';

  const covered: HighlightedLine[] = [];
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    const second = finiteNonNegativeSecond(seg.startSeconds);
    if (second !== null && mergedIntervalsCoverSecond(merged, second)) {
      covered.push(seg);
    }
  }
  if (covered.length === 0) return '';

  covered.sort((a, b) => a.startSeconds - b.startSeconds);
  const seen = new Set<string>();
  const bullets: string[] = [];
  for (const line of covered) {
    const formatted = formatHighlightNoteLine(line);
    if (formatted !== '' && !seen.has(formatted)) {
      seen.add(formatted);
      bullets.push(`- ${formatted}`);
    }
  }
  return bullets.join('\n');
}

/** True when a transcript segment is covered by at least one valid highlight range (published segments only when stage is present). */
export function isHighlightedSegment(
  segment: { startSeconds: number; stage?: 'draft' | 'published' },
  highlights: readonly HighlightRange[],
): boolean {
  if (!segment || typeof segment !== 'object') return false;
  if (!Array.isArray(highlights) || highlights.length === 0) return false;
  if (segment.stage !== undefined && segment.stage !== 'published') return false;
  const second = finiteNonNegativeSecond(segment.startSeconds);
  if (second === null) return false;
  for (const h of highlights) {
    const norm = normalizeRange(h);
    if (norm !== null && second >= norm.startSeconds && second <= norm.endSeconds) {
      return true;
    }
  }
  return false;
}

/** Counts transcript segments covered by the given highlight ranges using merged intervals. */
export function countHighlightedSegments(
  segments: readonly { startSeconds: number; stage?: 'draft' | 'published' }[],
  highlights: readonly HighlightRange[],
): number {
  if (!Array.isArray(highlights) || highlights.length === 0 || !Array.isArray(segments) || segments.length === 0) {
    return 0;
  }
  const merged = mergeNormalizedRanges(highlights);
  if (merged.length === 0) return 0;

  let count = 0;
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    if (seg.stage !== undefined && seg.stage !== 'published') continue;
    const second = finiteNonNegativeSecond(seg.startSeconds);
    if (second !== null && mergedIntervalsCoverSecond(merged, second)) {
      count += 1;
    }
  }
  return count;
}
