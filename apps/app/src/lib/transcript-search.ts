// SPDX-License-Identifier: AGPL-3.0-only
// Client-side Vietnamese diacritic-insensitive transcript search, speaker aggregation, combined filtering, and quote formatting (#9662).
// Operates strictly over already-loaded RLS-authorized transcript rows; zero extra RPCs and zero raw HTML.
import { formatHighlightTimestamp, isHighlightedSegment, type HighlightRange } from './highlights.ts';
import { foldWord, markMatches } from './search-fold.ts';
import { lineMatches, type LineFilter } from './transcript-filters.ts';

const WORD = /[\p{L}\p{N}]+/gu;
const TRANSCRIPT_SEARCH_MAX_TERMS = 8;

interface SpeakerCount {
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

/** Splits and folds up to 8 search terms using the Vietnamese-aware folder. */
export function parseSearchTerms(query: string): string[] {
  const matches = query.match(WORD);
  if (!matches) return [];
  return matches
    .slice(0, TRANSCRIPT_SEARCH_MAX_TERMS)
    .map(foldWord)
    .filter((w) => w !== '');
}

/** Extracts folded words for one transcript line so repeated keystrokes avoid re-normalizing all lines. */
export function foldSegmentWords(text: string): string[] {
  const matches = text.match(WORD);
  if (!matches) return [];
  return matches.map(foldWord);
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

/** Aggregates distinct speaker display labels and line counts in first-appearance order. */
export function aggregateSpeakers(segments: readonly { speakerLabel: string }[]): SpeakerCount[] {
  const counts = new Map<string, number>();
  for (const seg of segments) {
    counts.set(seg.speakerLabel, (counts.get(seg.speakerLabel) ?? 0) + 1);
  }
  return [...counts.entries()].map(([label, count]) => ({ label, count }));
}

/** Filters transcript segments by combined L30 rule filter, highlights chip, speaker chip, and folded keyword terms. */
export function filterTranscriptSegments<
  T extends { speakerLabel: string; text: string; startSeconds?: number; stage?: 'draft' | 'published' },
>(
  segments: readonly T[],
  criteria: TranscriptFilterCriteria,
  preFoldedWords?: readonly (readonly string[])[] | null,
): T[] {
  const terms = parseSearchTerms(criteria.query);
  const { lineFilter, speaker, highlightsOnly = false, highlights } = criteria;
  if (lineFilter === null && speaker === null && terms.length === 0 && !highlightsOnly) {
    return segments as T[];
  }
  const out: T[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (speaker !== null && seg.speakerLabel !== speaker) continue;
    if (highlightsOnly) {
      if (
        !highlights ||
        highlights.length === 0 ||
        typeof seg.startSeconds !== 'number' ||
        !isHighlightedSegment(
          { startSeconds: seg.startSeconds, ...(seg.stage !== undefined ? { stage: seg.stage } : {}) },
          highlights,
        )
      ) {
        continue;
      }
    }
    if (lineFilter !== null && !lineMatches(lineFilter, seg.text)) continue;
    if (terms.length > 0) {
      const words = preFoldedWords && i < preFoldedWords.length ? preFoldedWords[i]! : foldSegmentWords(seg.text);
      if (!wordsMatchTerms(words, terms)) continue;
    }
    out.push(seg);
  }
  return out;
}

/** Wraps match navigation index across [0, total - 1], returning 0 when total <= 0. */
export function stepMatchIndex(current: number, delta: -1 | 1, total: number): number {
  if (total <= 0) return 0;
  const normalized = ((current % total) + total) % total;
  return (normalized + delta + total) % total;
}

/** Formats seconds as zero-padded mm:ss (or hh:mm:ss from 1 hour) for copied quotes. */
export function formatQuoteTimestamp(seconds: number): string {
  return formatHighlightTimestamp(seconds);
}

/** Formats one transcript line as plain text "[mm:ss] Speaker: text". */
export function formatTranscriptQuote(segment: { startSeconds: number; speakerLabel: string; text: string }): string {
  const time = formatQuoteTimestamp(segment.startSeconds);
  const speaker = segment.speakerLabel.trim();
  const text = segment.text.trim();
  return speaker !== '' ? `[${time}] ${speaker}: ${text}` : `[${time}] ${text}`;
}

/** Copies plain text to the clipboard; returns false if unavailable or denied. */
export async function copyTranscriptQuote(
  text: string,
  clipboard: Pick<Clipboard, 'writeText'> | undefined,
): Promise<boolean> {
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export { markMatches };
