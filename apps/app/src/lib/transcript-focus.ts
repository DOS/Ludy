// SPDX-License-Identifier: AGPL-3.0-only
// Which transcript line a jump marks (#3844 chapters, #3954 commitments, #3959 agenda check, hardened in #10935).
// A jump carries a second and, when the line it came from names a speaker (a commitment line does), that speaker:
// two people who start in the same second are two lines, and the jump must land on the one it came from. With no
// speaker, or none that matches, it is the first line at that second, as before.
export interface TranscriptFocus {
  second: number;
  speaker?: string | undefined;
  token: number;
}

const LINE_BREAK_RE = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const UNSAFE_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;
const WHITESPACE_RE = /\s+/gu;

function isArrayValue(value: unknown): boolean {
  return Array.isArray(value);
}

// A label as the transcript shows it: controls/format/bidi/line separators stripped, Vietnamese NFC normalized,
// spaces folded, and trimmed (the commitments run matches speakers the same way).
function folded(label: unknown): string {
  if (typeof label !== 'string' || label === '') return '';
  return label
    .replace(LINE_BREAK_RE, ' ')
    .replace(UNSAFE_UNICODE_RE, '')
    .normalize('NFC')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

function isValidStartSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidSegmentTiming(seg: { startSeconds: number; endSeconds?: number | undefined } | null | undefined): boolean {
  if (!seg || !isValidStartSeconds(seg.startSeconds)) return false;
  // Reject corrupt inverted windows (endSeconds < startSeconds) so they never turn into open-ended highlights,
  // while preserving intentional zero-width (endSeconds === startSeconds) and open-ended (endSeconds === undefined) rows.
  if (typeof seg.endSeconds === 'number' && seg.endSeconds < seg.startSeconds) return false;
  return true;
}

export function focusedSegment<T extends { startSeconds: number; speakerLabel: string }>(
  segments: readonly T[],
  focus: TranscriptFocus,
): T | undefined {
  if (!isArrayValue(segments) || segments.length === 0 || !focus || typeof focus !== 'object') return undefined;
  if (!isValidStartSeconds(focus.second)) return undefined;
  const targetSecond = Math.floor(focus.second);
  const who = folded(focus.speaker);
  let firstAtSecond: T | undefined;
  for (const s of segments) {
    if (!s || !isValidStartSeconds(s.startSeconds)) continue;
    if (Math.floor(s.startSeconds) !== targetSecond) continue;
    if (firstAtSecond === undefined) {
      firstAtSecond = s;
      if (who === '') return s;
    }
    if (folded(s.speakerLabel) === who) return s;
  }
  return firstAtSecond;
}

/**
 * Finds the active transcript segment for playback time `currentTimeSeconds` (the segment with the largest
 * `startSeconds <= currentTimeSeconds` whose window contains `currentTimeSeconds`).
 */
export function activeTranscriptSegment<T extends { id: string; startSeconds: number; endSeconds?: number | undefined }>(
  segments: readonly T[],
  currentTimeSeconds: number | null | undefined,
): T | undefined {
  if (!isArrayValue(segments) || segments.length === 0) return undefined;
  if (!isValidStartSeconds(currentTimeSeconds)) return undefined;

  let maxStarted = -Infinity;
  for (const seg of segments) {
    if (isValidSegmentTiming(seg) && seg.startSeconds <= currentTimeSeconds && seg.startSeconds > maxStarted) {
      maxStarted = seg.startSeconds;
    }
  }
  if (maxStarted === -Infinity) return undefined;

  let match: T | undefined;
  for (const seg of segments) {
    if (!isValidSegmentTiming(seg) || seg.startSeconds > currentTimeSeconds) continue;
    const endSeconds = seg.endSeconds;
    if (typeof endSeconds === 'number' && Number.isFinite(endSeconds) && endSeconds > seg.startSeconds) {
      if (currentTimeSeconds > endSeconds) continue;
    } else if (seg.startSeconds < maxStarted) {
      continue;
    }
    if (!match || seg.startSeconds >= match.startSeconds) {
      match = seg;
    }
  }
  return match;
}
