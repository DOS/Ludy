// SPDX-License-Identifier: AGPL-3.0-only
// Client-side Vietnamese diacritic-insensitive transcript search, speaker aggregation,
// combined filtering, match stepping, and 1-tap quote formatting/copying (issue #9687, Refs #4889).
// Operates strictly over already-loaded RLS-authorized transcript rows; zero extra RPCs, zero raw HTML, AI-off safe.

import type { SharePort } from '../../platform/share.ts';
import { foldSearchWord, splitMatchedSnippetParts, type HighlightedTextPart } from './model.ts';
import { lineMatches, type LineFilter } from './transcript-filters.ts';

const WORD_RE = /[\p{L}\p{N}]+/gu;
export const TRANSCRIPT_SEARCH_MAX_TERMS = 8;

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

/** Vietnamese diacritic-insensitive lowercase fold (mirrors server `ludy_kernel.search_fold` and Web `foldWord`). */
export function foldWord(word: string): string {
  const raw = safeString(word);
  if (raw === '') return '';
  return foldSearchWord(raw);
}

/** Splits and folds up to 8 search terms using the Vietnamese-aware folder. */
export function parseSearchTerms(query: string): string[] {
  const raw = safeString(query);
  if (raw === '') return [];
  const matches = raw.match(WORD_RE);
  if (!matches) return [];
  return matches
    .slice(0, TRANSCRIPT_SEARCH_MAX_TERMS)
    .map(foldWord)
    .filter((w) => w !== '');
}

/** Extracts folded words for one transcript line so repeated keystrokes avoid re-normalizing all lines. */
export function foldSegmentWords(text: string): string[] {
  const raw = safeString(text);
  if (raw === '') return [];
  const matches = raw.match(WORD_RE);
  if (!matches) return [];
  return matches.map(foldWord).filter((w) => w !== '');
}

/** True when every search term matches as a prefix of at least one folded word in the line. */
export function wordsMatchTerms(foldedWords: readonly string[], terms: readonly string[]): boolean {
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

/** Aggregates distinct speaker display labels and line counts in first-appearance order. */
export function aggregateSpeakers(segments: readonly { speakerLabel: string }[]): SpeakerCount[] {
  const counts = new Map<string, number>();
  for (const seg of segments) {
    if (!seg || typeof seg.speakerLabel !== 'string') continue;
    counts.set(seg.speakerLabel, (counts.get(seg.speakerLabel) ?? 0) + 1);
  }
  return [...counts.entries()].map(([label, count]) => ({ label, count }));
}

/** True when any L30 chip, speaker chip, or folded keyword search term is active. */
export function hasActiveTranscriptFilters(criteria: TranscriptFilterCriteria): boolean {
  return (
    criteria.lineFilter !== null ||
    criteria.speaker !== null ||
    parseSearchTerms(criteria.query).length > 0
  );
}

/** Filters transcript segments by combined L30 rule filter, speaker chip, and folded keyword terms. */
export function filterTranscriptSegmentsCombined<T extends { speakerLabel: string; text: string }>(
  segments: readonly T[],
  criteria: TranscriptFilterCriteria,
  preFoldedWords?: readonly (readonly string[])[] | null,
): T[] {
  const terms = parseSearchTerms(criteria.query);
  const { lineFilter, speaker } = criteria;
  if (lineFilter === null && speaker === null && terms.length === 0) {
    return [...segments];
  }
  const out: T[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    if (speaker !== null && seg.speakerLabel !== speaker) continue;
    const text = safeString(seg.text);
    if (lineFilter !== null && !lineMatches(lineFilter, text)) continue;
    if (terms.length > 0) {
      const words =
        preFoldedWords && i < preFoldedWords.length && preFoldedWords[i]
          ? preFoldedWords[i]!
          : foldSegmentWords(text);
      if (!wordsMatchTerms(words, terms)) continue;
    }
    out.push(seg);
  }
  return out;
}

/** Wraps match navigation index across [0, total - 1], returning 0 when total <= 0. */
export function stepMatchIndex(current: number, delta: -1 | 1, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  const count = Math.trunc(total);
  const base = Number.isFinite(current) ? Math.trunc(current) : 0;
  const normalized = ((base % count) + count) % count;
  return (normalized + delta + count) % count;
}

/** Clamps a match index into [0, total - 1], returning 0 when total <= 0. */
export function clampMatchIndex(current: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  const count = Math.trunc(total);
  if (!Number.isFinite(current) || current < 0) return 0;
  return Math.min(Math.trunc(current), count - 1);
}

/** Formats seconds as zero-padded mm:ss (or hh:mm:ss from 1 hour) for copied quotes. */
export function formatQuoteTimestamp(seconds: number): string {
  const whole = typeof seconds === 'number' && Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${two(h)}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/** Formats one transcript line as plain text "[mm:ss] Speaker: text" (or "[hh:mm:ss] Speaker: text" from 1 hour). */
export function formatTranscriptQuote(segment: {
  startSeconds: number;
  speakerLabel: string;
  text: string;
}): string {
  const time = formatQuoteTimestamp(segment.startSeconds);
  const speaker = safeString(segment.speakerLabel).trim();
  const text = safeString(segment.text).trim();
  return speaker !== '' ? `[${time}] ${speaker}: ${text}` : `[${time}] ${text}`;
}

/** Safe inline highlight split for React Native Text spans (zero HTML). */
export function markTranscriptMatches(line: string, typed: string): HighlightedTextPart[] {
  return splitMatchedSnippetParts(safeString(line), safeString(typed));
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
  const clean = safeString(text).trim();
  if (clean === '') return 'unavailable';
  try {
    const copied = await sharePort.copyText(clean);
    if (copied) return 'copied';
  } catch {
    // Fall through to native share sheet fallback.
  }
  try {
    return await sharePort.shareText({
      message: clean,
      ...(typeof title === 'string' && title.trim() !== '' ? { title: title.trim() } : {}),
    });
  } catch {
    return 'unavailable';
  }
}
