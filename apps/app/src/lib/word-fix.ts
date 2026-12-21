// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" (#6190): what word the recorder just fixed on a line. Two texts of one line that differ in exactly one whitespace-separated word (the rest of the line is the same, before and after) give the word as it was
// and as it is, with the punctuation around it set aside ("Crôp," is the word "Crôp"). Anything else (two words changed, a word added or taken out, nothing changed) offers nothing: the offer is for one misheard word.
import { TRANSCRIPT_WORD_MAX, hasDisallowedTranscriptWordChars } from '@ludy/kernel-contract';

const EDGE = /^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu;
const LEADING_NON_BASE = /^[^\p{L}\p{N}]+/u;
// Transcript lines in the contract are at most 4,000 NFC chars (TRANSCRIPT_TEXT_MAX). Leave headroom for decomposed NFD input
// while failing closed on pathological oversized lines or excessive token counts.
const MAX_LINE_CHARS = 16_384;
const MAX_LINE_TOKENS = 2_000;

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function words(text: string): string[] | null {
  const trimmed = text.normalize('NFC').trim();
  if (trimmed === '') return [];
  const tokens = trimmed.split(/\s+/u, MAX_LINE_TOKENS + 1);
  if (tokens.length > MAX_LINE_TOKENS) return null;
  return tokens;
}

const bare = (word: string): string => word.replace(EDGE, '').replace(LEADING_NON_BASE, '');

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function isReadableMap(value: unknown): value is ReadonlyMap<string, string> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as ReadonlyMap<string, string>).get === 'function' &&
    typeof (value as ReadonlyMap<string, string>).size === 'number' &&
    typeof (value as ReadonlyMap<string, string>)[Symbol.iterator] === 'function'
  );
}

export interface WordFix {
  from: string;
  to: string;
}

/** The one word that differs between a line before and after the recorder's fix, or null when it is not exactly one word. */
export function changedWord(before: string, after: string): WordFix | null {
  if (typeof before !== 'string' || typeof after !== 'string') return null;
  if (before.length > MAX_LINE_CHARS || after.length > MAX_LINE_CHARS) return null;
  if (hasLoneSurrogate(before) || hasLoneSurrogate(after)) return null;
  const a = words(before);
  const b = words(after);
  if (a === null || b === null) return null;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  if (endA - start !== 1 || endB - start !== 1) return null;
  const from = bare(a[start] as string);
  const to = bare(b[start] as string);
  if (from === '' || to === '' || from === to) return null;
  if (from.length > TRANSCRIPT_WORD_MAX || to.length > TRANSCRIPT_WORD_MAX) return null;
  // A word the server would refuse (a bracket inside it, a hidden character) is not offered (#7630): the offer would end in an error after the click.
  if (hasDisallowedTranscriptWordChars(from) || hasDisallowedTranscriptWordChars(to)) return null;
  return { from, to };
}

interface OfferedLine {
  segmentId: string;
  version: string;
}

/**
 * The offered lines whose version differs from the one the recorder last saw (#7570): a line that changed under a ticked box is unticked until the recorder looks at it again. The first look (nothing seen yet)
 * changes nothing, and a line that is new to the list counts as changed.
 */
export function driftedSegmentIds(seen: ReadonlyMap<string, string>, offered: readonly OfferedLine[]): string[] {
  if (!isReadableMap(seen) || !Array.isArray(offered) || seen.size === 0) return [];
  const validSeen = new Map<string, string>();
  for (const [id, version] of seen) {
    if (isNonEmptyString(id) && isNonEmptyString(version)) validSeen.set(id, version);
  }
  if (validSeen.size === 0) return [];
  const drifted = new Set<string>();
  for (const item of offered) {
    if (item === null || typeof item !== 'object') continue;
    const { segmentId, version } = item as { segmentId?: unknown; version?: unknown };
    if (!isNonEmptyString(segmentId)) continue;
    if (!isNonEmptyString(version)) {
      // Fail closed when a previously seen line arrives with a malformed version (consistent with tickedAtSameVersion).
      if (validSeen.has(segmentId)) drifted.add(segmentId);
      continue;
    }
    if (validSeen.get(segmentId) !== version) drifted.add(segmentId);
  }
  return [...drifted];
}

/** The ticked lines (a line id to the version it was ticked at) that are still offered at that very version; a line whose version moved on, or that is no longer offered, loses its tick. */
export function tickedAtSameVersion(ticked: ReadonlyMap<string, string>, offered: readonly OfferedLine[]): Map<string, string> {
  const next = new Map<string, string>();
  if (!isReadableMap(ticked) || !Array.isArray(offered) || ticked.size === 0) return next;
  const byId = new Map<string, string>();
  const conflicted = new Set<string>();
  for (const item of offered) {
    if (item === null || typeof item !== 'object') continue;
    const { segmentId, version } = item as { segmentId?: unknown; version?: unknown };
    if (!isNonEmptyString(segmentId)) continue;
    if (!isNonEmptyString(version)) {
      conflicted.add(segmentId);
      byId.delete(segmentId);
      continue;
    }
    if (conflicted.has(segmentId)) continue;
    const existing = byId.get(segmentId);
    if (existing === undefined) {
      byId.set(segmentId, version);
    } else if (existing !== version) {
      conflicted.add(segmentId);
      byId.delete(segmentId);
    }
  }
  for (const [id, version] of ticked) {
    if (!isNonEmptyString(id) || !isNonEmptyString(version)) continue;
    if (byId.get(id) === version) next.set(id, version);
  }
  return next;
}
