// SPDX-License-Identifier: AGPL-3.0-only
// Client-side Vietnamese diacritic-insensitive transcript search, speaker aggregation,
// combined filtering, match stepping, and 1-tap quote formatting/copying (issue #9687, Refs #4889).
// Operates strictly over already-loaded RLS-authorized transcript rows; zero extra RPCs, zero raw HTML, AI-off safe.

import type { SharePort } from '../../platform/share.ts';
import { foldSearchWord, type HighlightedTextPart } from './model.ts';
import { lineMatches, type LineFilter } from './transcript-filters.ts';

const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
export const TRANSCRIPT_SEARCH_MAX_TERMS = 8;
/** Maximum timestamp formatted in copied quotes: 99:59:59 (359,999 seconds). */
export const MAX_QUOTE_SECONDS = 359_999;

export interface SpeakerCount {
  label: string;
  count: number;
}

export interface TranscriptFilterCriteria {
  lineFilter: LineFilter | null;
  speaker: string | null;
  query: string;
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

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

function isStrippedInvisibleOrControl(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  );
}

function isStrippedSurrogatePair(high: number, low: number): boolean {
  // Unicode Tags (U+E0000..U+E007F), Variation Selectors Supplement (U+E0100..U+E01EF),
  // and Musical Symbol format controls (U+1D173..U+1D17A).
  if (high === 0xdb40) {
    return (low >= 0xdc00 && low <= 0xdc7f) || (low >= 0xdd00 && low <= 0xddef);
  }
  return high === 0xd834 && low >= 0xdd73 && low <= 0xdd7a;
}

/**
 * Strips lone UTF-16 surrogates, Unicode tags, bidi/invisible/format chars, and C0/C1 controls
 * using a Hermes-safe UTF-16 code-unit loop (no lookbehind regexes).
 */
function scrubText(raw: string, preserveNewlines: boolean): string {
  if (raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (!isStrippedSurrogatePair(code, next)) {
            out += raw.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (preserveNewlines) {
      if (code === 0x0a) {
        out += '\n';
        continue;
      }
      if (code === 0x0d && i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) {
        out += '\n';
        i += 1;
        continue;
      }
    }
    if (isWhitespaceControl(code)) {
      out += ' ';
      continue;
    }
    if (isStrippedInvisibleOrControl(code)) {
      continue;
    }
    out += raw.charAt(i);
  }
  return out;
}

function scrubTextWithMap(raw: string): { text: string; rawIndices: number[] } {
  if (raw.length === 0) return { text: '', rawIndices: [] };
  let text = '';
  const rawIndices: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (!isStrippedSurrogatePair(code, next)) {
            text += raw.slice(i, i + 2);
            rawIndices.push(i, i + 1);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (isWhitespaceControl(code)) {
      text += ' ';
      rawIndices.push(i);
      continue;
    }
    if (isStrippedInvisibleOrControl(code)) {
      continue;
    }
    text += raw.charAt(i);
    rawIndices.push(i);
  }
  return { text, rawIndices };
}

function normalizeForSearch(raw: string): string {
  if (raw === '') return '';
  return scrubText(raw, false).normalize('NFC');
}

function sanitizeInlineText(value: unknown): string {
  const raw = safeString(value);
  if (raw === '') return '';
  return scrubText(raw, false).normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function sanitizeShareText(value: unknown): string {
  const raw = safeString(value);
  if (raw === '') return '';
  return scrubText(raw, true).normalize('NFC').trim();
}

function canonicalSpeakerLabel(value: unknown): string {
  return sanitizeInlineText(value);
}

function normalizeLineFilter(filter: unknown): LineFilter | null {
  return filter === 'question' || filter === 'figure' || filter === 'date' ? filter : null;
}

function isValidPreFoldedEntry(entry: unknown): entry is readonly string[] {
  if (!Array.isArray(entry)) return false;
  for (let i = 0; i < entry.length; i += 1) {
    if (typeof entry[i] !== 'string') return false;
  }
  return true;
}

function isShareTextOutcome(value: unknown): value is 'shared' | 'dismissed' | 'unavailable' {
  return value === 'shared' || value === 'dismissed' || value === 'unavailable';
}

/** Vietnamese diacritic-insensitive lowercase fold (mirrors server `ludy_kernel.search_fold` and Web `foldWord`). */
export function foldWord(word: string): string {
  const raw = normalizeForSearch(safeString(word));
  if (raw === '') return '';
  return foldSearchWord(raw);
}

/** Splits, NFC-normalizes, folds, deduplicates (preserving order), and caps up to 8 search terms. */
export function parseSearchTerms(query: string): string[] {
  const normalized = normalizeForSearch(safeString(query));
  if (normalized === '') return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const match of normalized.matchAll(WORD_RE)) {
    const folded = foldSearchWord(match[0]);
    if (folded === '' || seen.has(folded)) continue;
    seen.add(folded);
    terms.push(folded);
    if (terms.length >= TRANSCRIPT_SEARCH_MAX_TERMS) break;
  }
  return terms;
}

/** Extracts folded words for one transcript line so repeated keystrokes avoid re-normalizing all lines. */
export function foldSegmentWords(text: string): string[] {
  const normalized = normalizeForSearch(safeString(text));
  if (normalized === '') return [];
  const words: string[] = [];
  for (const match of normalized.matchAll(WORD_RE)) {
    const folded = foldSearchWord(match[0]);
    if (folded !== '') words.push(folded);
  }
  return words;
}

/** True when every search term matches as a prefix of at least one folded word in the line. */
export function wordsMatchTerms(foldedWords: readonly string[], terms: readonly string[]): boolean {
  if (!Array.isArray(terms) || terms.length === 0) return true;
  const words = Array.isArray(foldedWords) ? foldedWords : [];
  for (const term of terms) {
    if (typeof term !== 'string' || term === '') continue;
    if (words.length === 0) return false;
    let matched = false;
    for (const word of words) {
      if (typeof word === 'string' && word.startsWith(term)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

/** True when a line matches a raw query string (Vietnamese diacritic-insensitive, word-prefix AND semantics). */
export function textMatchesQuery(text: string, query: string): boolean {
  const terms = parseSearchTerms(query);
  if (terms.length === 0) return true;
  return wordsMatchTerms(foldSegmentWords(text), terms);
}

/** Aggregates distinct canonical speaker display labels and line counts in first-appearance order. */
export function aggregateSpeakers(segments: readonly { speakerLabel: string }[]): SpeakerCount[] {
  if (!Array.isArray(segments)) return [];
  const counts = new Map<string, number>();
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    const label = canonicalSpeakerLabel(seg.speakerLabel);
    if (label === '') continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()].map(([label, count]) => ({ label, count }));
}

/** True when any L30 chip, speaker chip, or folded keyword search term is active. */
export function hasActiveTranscriptFilters(criteria: TranscriptFilterCriteria): boolean {
  if (!criteria || typeof criteria !== 'object') return false;
  return (
    normalizeLineFilter(criteria.lineFilter) !== null ||
    canonicalSpeakerLabel(criteria.speaker) !== '' ||
    parseSearchTerms(criteria.query).length > 0
  );
}

/** Filters transcript segments by combined L30 rule filter, speaker chip, and folded keyword terms. */
export function filterTranscriptSegmentsCombined<T extends { speakerLabel: string; text: string }>(
  segments: readonly T[],
  criteria: TranscriptFilterCriteria,
  preFoldedWords?: readonly (readonly string[])[] | null,
): T[] {
  if (!Array.isArray(segments)) return [];
  const hasCriteria = Boolean(criteria && typeof criteria === 'object');
  const lineFilter = hasCriteria ? normalizeLineFilter(criteria.lineFilter) : null;
  const speaker = hasCriteria ? canonicalSpeakerLabel(criteria.speaker) : '';
  const terms = hasCriteria ? parseSearchTerms(criteria.query) : [];
  if (lineFilter === null && speaker === '' && terms.length === 0) {
    return segments.filter((seg): seg is T => Boolean(seg && typeof seg === 'object'));
  }
  const validPreFolded =
    Array.isArray(preFoldedWords) && preFoldedWords.length === segments.length
      ? preFoldedWords
      : null;
  const out: T[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg || typeof seg !== 'object') continue;
    if (speaker !== '' && canonicalSpeakerLabel(seg.speakerLabel) !== speaker) continue;
    const text = safeString(seg.text);
    if (lineFilter !== null && !lineMatches(lineFilter, text)) continue;
    if (terms.length > 0) {
      const candidate = validPreFolded ? validPreFolded[i] : undefined;
      const words = isValidPreFoldedEntry(candidate) ? candidate : foldSegmentWords(text);
      if (!wordsMatchTerms(words, terms)) continue;
    }
    out.push(seg);
  }
  return out;
}

/** Wraps match navigation index across [0, count - 1], returning 0 when truncated total <= 0. */
export function stepMatchIndex(current: number, delta: number, total: number): number {
  const count = typeof total === 'number' && Number.isFinite(total) ? Math.trunc(total) : 0;
  if (count <= 0) return 0;
  const base = typeof current === 'number' && Number.isFinite(current) ? Math.trunc(current) : 0;
  const baseRem = base % count;
  const normalized = baseRem < 0 ? baseRem + count : baseRem;
  const rawStep = typeof delta === 'number' && Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const stepRem = rawStep % count;
  const step = stepRem < 0 ? stepRem + count : stepRem;
  const next = step >= count - normalized ? normalized - (count - step) : normalized + step;
  return next === 0 ? 0 : next;
}

/** Clamps a match index into [0, count - 1], returning 0 when truncated total <= 0. */
export function clampMatchIndex(current: number, total: number): number {
  const count = typeof total === 'number' && Number.isFinite(total) ? Math.trunc(total) : 0;
  if (count <= 0) return 0;
  if (typeof current !== 'number' || !Number.isFinite(current) || current <= 0) return 0;
  return Math.min(Math.trunc(current), count - 1);
}

/** Formats seconds as zero-padded mm:ss (or hh:mm:ss from 1 hour, capped at 99:59:59) for copied quotes. */
export function formatQuoteTimestamp(seconds: number): string {
  const whole =
    typeof seconds === 'number' && Number.isFinite(seconds)
      ? Math.min(MAX_QUOTE_SECONDS, Math.max(0, Math.floor(seconds)))
      : 0;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${two(h)}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/** Formats one transcript line as safe single-line plain text "[mm:ss] Speaker: text" (or "[hh:mm:ss] Speaker: text" from 1 hour). */
export function formatTranscriptQuote(segment: {
  startSeconds: number;
  speakerLabel: string;
  text: string;
}): string {
  if (!segment || typeof segment !== 'object') return '';
  const time = formatQuoteTimestamp(segment.startSeconds);
  const speaker = canonicalSpeakerLabel(segment.speakerLabel);
  const text = sanitizeInlineText(segment.text);
  if (text === '') return '';
  return speaker !== '' ? `[${time}] ${speaker}: ${text}` : `[${time}] ${text}`;
}

/** Safe inline highlight split for React Native Text spans (zero HTML). */
export function markTranscriptMatches(line: string, typed: string): HighlightedTextPart[] {
  const rawLine = safeString(line);
  const wanted = parseSearchTerms(typed);
  if (wanted.length === 0 || rawLine.length === 0) return [{ text: rawLine, mark: false }];
  const { text: clean, rawIndices } = scrubTextWithMap(rawLine);
  const parts: HighlightedTextPart[] = [];
  let at = 0;
  for (const match of clean.matchAll(WORD_RE)) {
    const cleanStart = match.index ?? 0;
    const token = match[0];
    if (token.length === 0) continue;
    const folded = foldSearchWord(token.normalize('NFC'));
    if (folded === '' || !wanted.some((w) => folded.startsWith(w))) continue;
    const rawStart = rawIndices[cleanStart];
    const rawLast = rawIndices[cleanStart + token.length - 1];
    if (rawStart === undefined || rawLast === undefined || rawStart < at) continue;
    const rawEnd = rawLast + 1;
    if (rawStart > at) parts.push({ text: rawLine.slice(at, rawStart), mark: false });
    parts.push({ text: rawLine.slice(rawStart, rawEnd), mark: true });
    at = rawEnd;
  }
  if (at < rawLine.length) parts.push({ text: rawLine.slice(at), mark: false });
  return parts;
}

export type CopyOrShareOutcome = 'copied' | 'shared' | 'dismissed' | 'unavailable';

/**
 * Copies plain text to clipboard via the existing SharePort; falls back to the native share sheet
 * when clipboard copy is unavailable so 1-tap quote copy remains usable without new dependencies.
 */
export async function copyOrShareQuoteText(
  text: string,
  sharePort: SharePort,
  title?: string,
): Promise<CopyOrShareOutcome> {
  const clean = sanitizeShareText(text);
  if (clean === '') return 'unavailable';
  if (!sharePort || typeof sharePort !== 'object') return 'unavailable';
  if (typeof sharePort.copyText === 'function') {
    try {
      const copied = await sharePort.copyText(clean);
      if (copied === true) return 'copied';
    } catch {
      // Fall through to native share sheet fallback.
    }
  }
  if (typeof sharePort.shareText !== 'function') {
    return 'unavailable';
  }
  const cleanTitle = sanitizeInlineText(title);
  try {
    const result = await sharePort.shareText({
      message: clean,
      ...(cleanTitle !== '' ? { title: cleanTitle } : {}),
    });
    return isShareTextOutcome(result) ? result : 'unavailable';
  } catch {
    return 'unavailable';
  }
}
