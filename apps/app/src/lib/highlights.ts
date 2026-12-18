// SPDX-License-Identifier: AGPL-3.0-only
// Highlights on a transcript line or range (#4819, #9701): pure helpers for anchors, range coverage,
// Mine/All scope filtering, chronological plain-text bullets, note-line formatting, and NOTES_BODY_MAX-safe appending.
// A highlight is an anchor in whole seconds (the start second of the first and of the last line of the mark) and holds
// no text; the lines it shows are looked up in the transcript the page already reads. No request, no state.
import { NOTES_BODY_MAX } from '@ludy/kernel-contract';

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

/** The whole second a line is marked at. */
export const secondOf = (startSeconds: number): number => Math.floor(startSeconds);

/** The range between two seconds, whichever comes first; each end is the start second of a line. */
export function rangeBetween(a: number, b: number): HighlightRange {
  const x = secondOf(a);
  const y = secondOf(b);
  return { startSeconds: Math.min(x, y), endSeconds: Math.max(x, y) };
}

/** True when a line that starts at `startSeconds` is inside the mark (both ends included). */
export function covers(range: HighlightRange, startSeconds: number): boolean {
  const second = secondOf(startSeconds);
  return second >= range.startSeconds && second <= range.endSeconds;
}

/** The lines of the transcript inside the mark, in the order of the transcript. A mark whose lines are gone (the recorder replaced the transcript) has none. */
export function linesOf<T extends { startSeconds: number }>(range: HighlightRange, lines: readonly T[]): T[] {
  return lines.filter((l) => covers(range, l.startSeconds)).sort((a, b) => a.startSeconds - b.startSeconds);
}

/** The caller's own mark on exactly this second (a single line), when there is one: the one a click on the line's button takes away. */
export function ownSingleAt<T extends HighlightRange & { mine: boolean }>(highlights: readonly T[], startSeconds: number): T | undefined {
  const second = secondOf(startSeconds);
  return highlights.find((h) => h.mine && h.startSeconds === second && h.endSeconds === second);
}

/** The text a copy puts on the clipboard: one line per transcript line, "time speaker: text". */
export function copyText(lines: readonly HighlightedLine[], clock: (seconds: number) => string): string {
  return lines.map((l) => `${clock(l.startSeconds)} ${l.speakerLabel}: ${l.text}`).join('\n');
}

/** Formats non-negative seconds as zero-padded mm:ss (or hh:mm:ss from 1 hour). */
export function formatHighlightTimestamp(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${two(h)}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/**
 * Formats one highlighted quote line for private meeting notes: "[mm:ss] Speaker: quote".
 * Gracefully omits timestamp or speaker when absent, collapses internal whitespace onto one line,
 * and returns empty string when there is no quote text.
 */
export function formatHighlightNoteLine(input: {
  startSeconds?: number | null | undefined;
  speakerLabel?: string | null | undefined;
  text?: string | null | undefined;
}): string {
  const quote = (input.text ?? '').replace(/\s+/g, ' ').trim();
  if (quote === '') return '';
  const speaker = (input.speakerLabel ?? '').replace(/\s+/g, ' ').trim();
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

/**
 * Appends formatted highlight lines to existing private notes while enforcing `max` Unicode code points
 * (matching server-side NOTES_BODY_MAX). Never truncates silently and skips lines already present.
 */
export function appendHighlightLinesToNotes(
  body: string,
  linesToAppend: readonly string[],
  max: number = NOTES_BODY_MAX,
): AppendHighlightNotesResult {
  const normalized = linesToAppend
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '');
  if (normalized.length === 0) return { ok: false, reason: 'empty' };

  const existing = new Set(body.split('\n').map((line) => line.trim()));
  const pending: string[] = [];
  for (const line of normalized) {
    if (!existing.has(line)) {
      existing.add(line);
      pending.push(line);
    }
  }
  if (pending.length === 0) {
    return { ok: true, body, addedCount: 0 };
  }

  const block = pending.join('\n');
  const next = body.trim() === '' ? block : `${body.trimEnd()}\n${block}`;
  if (Array.from(next).length > max) {
    return { ok: false, reason: 'too_long' };
  }
  return { ok: true, body: next, addedCount: pending.length };
}

/** Counts total highlights and highlights created by the current viewer. */
export function countHighlightsByScope<T extends { mine: boolean }>(
  highlights: readonly T[],
): { all: number; mine: number } {
  let mine = 0;
  for (const h of highlights) {
    if (h.mine) mine += 1;
  }
  return { all: highlights.length, mine };
}

/** Filters highlights by scope ("all" or "mine"), keeping the original reference for "all". */
export function filterHighlightsByScope<T extends { mine: boolean }>(
  highlights: readonly T[],
  scope: HighlightScope,
): T[] {
  if (scope === 'all') return highlights as T[];
  return highlights.filter((h) => h.mine);
}

/** Returns a shallow copy of highlights sorted chronologically by start second, then end second. */
export function sortHighlightsChronologically<T extends HighlightRange>(highlights: readonly T[]): T[] {
  return [...highlights].sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);
}

/**
 * Formats visible highlights in chronological order as plain-text bullets ("- [mm:ss] Speaker: quote"),
 * deduplicating identical formatted lines when highlight ranges overlap.
 */
export function formatHighlightBullets(
  highlights: readonly HighlightRange[],
  segments: readonly HighlightedLine[],
): string {
  if (highlights.length === 0 || segments.length === 0) return '';
  const ordered = sortHighlightsChronologically(highlights);
  const seen = new Set<string>();
  const bullets: string[] = [];
  for (const h of ordered) {
    const lines = linesOf(h, segments);
    for (const line of lines) {
      const formatted = formatHighlightNoteLine(line);
      if (formatted !== '' && !seen.has(formatted)) {
        seen.add(formatted);
        bullets.push(`- ${formatted}`);
      }
    }
  }
  return bullets.join('\n');
}

/** True when a transcript segment is covered by at least one highlight range (published segments only when stage is present). */
export function isHighlightedSegment(
  segment: { startSeconds: number; stage?: 'draft' | 'published' },
  highlights: readonly HighlightRange[],
): boolean {
  if (highlights.length === 0) return false;
  if (segment.stage !== undefined && segment.stage !== 'published') return false;
  return highlights.some((h) => covers(h, segment.startSeconds));
}

/** Counts transcript segments covered by the given highlight ranges. */
export function countHighlightedSegments(
  segments: readonly { startSeconds: number; stage?: 'draft' | 'published' }[],
  highlights: readonly HighlightRange[],
): number {
  if (highlights.length === 0 || segments.length === 0) return 0;
  let count = 0;
  for (const seg of segments) {
    if (isHighlightedSegment(seg, highlights)) count += 1;
  }
  return count;
}
