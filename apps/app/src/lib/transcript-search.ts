// SPDX-License-Identifier: AGPL-3.0-only
// Client-side Vietnamese diacritic-insensitive transcript search, speaker aggregation, combined filtering, and quote formatting (#9662, hardened in #10883).
// Operates strictly over already-loaded RLS-authorized transcript rows; zero extra RPCs and zero raw HTML.
import { formatHighlightTimestamp, isHighlightedSegment, type HighlightRange } from './highlights.ts';
import { foldWord, type MarkedPart } from './search-fold.ts';
import { lineMatches, type LineFilter } from './transcript-filters.ts';

const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const FORMAT_CHARS_RE = /\p{Cf}/gu;
const FORMAT_CHAR_SINGLE_RE = /^\p{Cf}$/u;
const WHITESPACE_RE = /\s+/gu;

export const TRANSCRIPT_SEARCH_MAX_TERMS = 8;
/** Maximum raw query characters inspected by parseSearchTerms to bound normalization and tokenization work. */
export const TRANSCRIPT_SEARCH_MAX_QUERY_CHARS = 1_024;

export interface SpeakerCount {
  label: string;
  count: number;
}

export interface TranscriptFilterCriteria {
  lineFilter: LineFilter | null;
  speaker: string | null;
  query: string;
  highlightsOnly?: boolean;
  highlights?: readonly HighlightRange[];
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
 * Strips lone UTF-16 surrogates, the Unicode Tags block (U+E0000..U+E007F), C0/C1 controls,
 * and invisible filler characters, converting whitespace controls to ASCII spaces so adjacent
 * words remain separated.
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

function normalizeForSearch(raw: string): string {
  if (raw.length === 0) return '';
  return stripLoneSurrogatesAndControls(raw).replace(FORMAT_CHARS_RE, '').normalize('NFC');
}

function scrubTextWithMap(raw: string): { text: string; rawIndices: number[] } {
  if (raw.length === 0) return { text: '', rawIndices: [] };
  let text = '';
  const rawIndices: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const isTag = code === 0xdb40 && next >= 0xdc00 && next <= 0xdc7f;
        const pair = raw.slice(i, i + 2);
        if (!isTag && !FORMAT_CHAR_SINGLE_RE.test(pair)) {
          text += pair;
          rawIndices.push(i, i + 1);
        }
        i += 1;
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
    if (isStrippedBmpChar(code)) {
      continue;
    }
    const ch = raw.charAt(i);
    if (code >= 0x00ad && FORMAT_CHAR_SINGLE_RE.test(ch)) {
      continue;
    }
    text += ch;
    rawIndices.push(i);
  }
  return { text, rawIndices };
}

function sanitizeInlineText(value: unknown): string {
  const raw = safeString(value);
  if (raw.length === 0) return '';
  return normalizeForSearch(raw).replace(WHITESPACE_RE, ' ').trim();
}

function canonicalSpeakerLabel(value: unknown): string {
  return sanitizeInlineText(value);
}

function isValidPreFoldedEntry(entry: unknown): entry is readonly string[] {
  if (!Array.isArray(entry)) return false;
  for (let i = 0; i < entry.length; i += 1) {
    if (typeof entry[i] !== 'string') return false;
  }
  return true;
}

/** Splits, NFC-normalizes, folds, deduplicates (preserving order), and caps up to 8 search terms. */
export function parseSearchTerms(query: string): string[] {
  const raw = safeString(query);
  if (raw.length === 0) return [];
  const bounded = raw.length > TRANSCRIPT_SEARCH_MAX_QUERY_CHARS ? raw.slice(0, TRANSCRIPT_SEARCH_MAX_QUERY_CHARS) : raw;
  const normalized = normalizeForSearch(bounded);
  if (normalized === '') return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const match of normalized.matchAll(WORD)) {
    const folded = foldWord(match[0]);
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
  for (const match of normalized.matchAll(WORD)) {
    const folded = foldWord(match[0]);
    if (folded !== '') words.push(folded);
  }
  return words;
}

/** True when every search term matches as a prefix of at least one folded word in the line (matching markMatches). */
function wordsMatchTerms(foldedWords: readonly string[], terms: readonly string[]): boolean {
  if (terms.length === 0) return true;
  if (foldedWords.length === 0) return false;
  for (const term of terms) {
    let matched = false;
    for (const word of foldedWords) {
      if (word.startsWith(term)) {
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

/**
 * Filters transcript segments by combined L30 rule filter, highlights chip, speaker chip, and folded keyword terms.
 * Preserves the #7712 zero-allocation reference-stability fast path when no filter is active.
 */
export function filterTranscriptSegments<
  T extends { speakerLabel: string; text: string; startSeconds?: number; stage?: 'draft' | 'published' },
>(
  segments: readonly T[],
  criteria: TranscriptFilterCriteria,
  preFoldedWords?: readonly (readonly string[])[] | null,
): T[] {
  if (!Array.isArray(segments)) return [];
  if (!criteria || typeof criteria !== 'object') {
    return segments as T[];
  }
  const terms = parseSearchTerms(criteria.query);
  const lineFilter = criteria.lineFilter ?? null;
  const speaker = typeof criteria.speaker === 'string' ? canonicalSpeakerLabel(criteria.speaker) : '';
  const highlightsOnly = criteria.highlightsOnly === true;
  const highlights = criteria.highlights;
  if (lineFilter === null && speaker === '' && terms.length === 0 && !highlightsOnly) {
    return segments as T[];
  }
  const activeHighlights = highlightsOnly && Array.isArray(highlights) && highlights.length > 0 ? highlights : null;
  if (highlightsOnly && activeHighlights === null) {
    return [];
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
    if (activeHighlights !== null) {
      if (
        typeof seg.startSeconds !== 'number' ||
        !Number.isFinite(seg.startSeconds) ||
        seg.startSeconds < 0 ||
        !isHighlightedSegment(
          { startSeconds: seg.startSeconds === 0 ? 0 : seg.startSeconds, ...(seg.stage !== undefined ? { stage: seg.stage } : {}) },
          activeHighlights,
        )
      ) {
        continue;
      }
    }
    const text = safeString(seg.text);
    if (lineFilter !== null && !lineMatches(lineFilter, text)) continue;
    if (terms.length > 0) {
      const candidate = validPreFolded !== null ? validPreFolded[i] : undefined;
      const words = isValidPreFoldedEntry(candidate) ? candidate : foldSegmentWords(text);
      if (!wordsMatchTerms(words, terms)) continue;
    }
    out.push(seg);
  }
  return out;
}

/** Wraps match navigation index across [0, Math.trunc(total) - 1], returning 0 when total is invalid or <= 0. */
export function stepMatchIndex(current: number, delta: -1 | 1, total: number): number {
  const count = typeof total === 'number' && Number.isFinite(total) ? Math.trunc(total) : 0;
  if (count <= 0) return 0;
  const base = typeof current === 'number' && Number.isFinite(current) ? Math.trunc(current) : 0;
  const baseRem = base % count;
  const normalized = baseRem < 0 ? baseRem + count : baseRem;
  const rawStep = typeof delta === 'number' && Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const stepRem = rawStep % count;
  const step = stepRem < 0 ? stepRem + count : stepRem;
  const next = step >= count - normalized ? normalized - (count - step) : normalized + step;
  return next === 0 || next >= count ? 0 : next;
}

/** Formats seconds as zero-padded mm:ss (or hh:mm:ss from 1 hour) for copied quotes. */
export function formatQuoteTimestamp(seconds: number): string {
  return formatHighlightTimestamp(seconds);
}

/** Formats one transcript line as safe single-line plain text "[mm:ss] Speaker: text". */
export function formatTranscriptQuote(segment: { startSeconds: number; speakerLabel: string; text: string }): string {
  if (!segment || typeof segment !== 'object') return '';
  const time = formatQuoteTimestamp(segment.startSeconds);
  const speaker = canonicalSpeakerLabel(segment.speakerLabel);
  const text = sanitizeInlineText(segment.text);
  if (text === '') return '';
  return speaker !== '' ? `[${time}] ${speaker}: ${text}` : `[${time}] ${text}`;
}

/** Copies plain text to the clipboard; returns false if empty, unavailable, or denied. */
export async function copyTranscriptQuote(
  text: string,
  clipboard: Pick<Clipboard, 'writeText'> | undefined,
): Promise<boolean> {
  if (typeof text !== 'string' || text === '' || !clipboard) return false;
  try {
    const writeText = clipboard.writeText;
    if (typeof writeText !== 'function') return false;
    await writeText.call(clipboard, text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Splits a transcript line into unmarked/marked runs whose words start with any parsed search term.
 * Aligns with parseSearchTerms and foldSegmentWords on NFD Vietnamese and invisible/control chars
 * while returning exact slices of the original line (zero raw HTML).
 */
export function markMatches(line: string, typed: string): MarkedPart[] {
  const rawLine = safeString(line);
  const wanted = parseSearchTerms(typed);
  if (wanted.length === 0 || rawLine.length === 0) return [{ text: rawLine, mark: false }];
  const { text: clean, rawIndices } = scrubTextWithMap(rawLine);
  const parts: MarkedPart[] = [];
  let at = 0;
  for (const match of clean.matchAll(WORD)) {
    const cleanStart = match.index ?? 0;
    const token = match[0];
    if (token.length === 0) continue;
    const folded = foldWord(token.normalize('NFC'));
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
