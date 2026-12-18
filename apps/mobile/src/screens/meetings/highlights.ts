// SPDX-License-Identifier: AGPL-3.0-only
// Pure rules, contract constants, and permission/payload helpers for transcript highlights/bookmarks
// on Ludy Mobile (issue #9687, Refs #4889, matching Web `apps/app/src/lib/highlights.ts` and
// `packages/kernel-contract/src/meeting-highlights.ts`). A highlight stores only whole-second anchors
// and author metadata, never transcript text, so redacted lines stay redacted automatically.

import { isValidUuid, type OrgRole } from '../conversations/model.ts';
import { formatQuoteTimestamp } from './transcript-search.ts';

/** Max highlights one member may have in one meeting (matches `@ludy/kernel-contract` HIGHLIGHTS_PER_MEMBER_MAX). */
export const HIGHLIGHTS_PER_MEMBER_MAX = 50;
/** Max anchor second in a meeting: 24 hours (matches `@ludy/kernel-contract` HIGHLIGHT_SECOND_MAX). */
export const HIGHLIGHT_SECOND_MAX = 86_400;
/** Max lines previewed inside a single highlight card row before "and N more". */
export const HIGHLIGHT_PREVIEW_LINES_MAX = 3;

export interface HighlightRange {
  startSeconds: number;
  endSeconds: number;
}

export interface HighlightedLine {
  startSeconds: number;
  speakerLabel: string;
  text: string;
}

export interface MeetingHighlight {
  id: string;
  startSeconds: number;
  endSeconds: number;
  mine: boolean;
  markedBy: string | null;
}

export interface MeetingHighlights {
  meetingId: string;
  highlights: MeetingHighlight[];
}

export interface MeetingHighlightAdded {
  meetingId: string;
  highlightId: string;
  created: boolean;
}

export interface MeetingHighlightRemoved {
  meetingId: string;
  highlightId: string;
}

/** True when `value` is a valid highlight anchor second (integer in [0, HIGHLIGHT_SECOND_MAX]). */
export function isValidHighlightSecond(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= HIGHLIGHT_SECOND_MAX
  );
}

/** The whole second a line is marked at, clamped to >= 0 for invalid values. */
export function secondOf(startSeconds: number): number {
  if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds < 0) {
    return 0;
  }
  return Math.floor(startSeconds);
}

/** Ordered whole-second range between two line start seconds. */
export function rangeBetween(a: number, b: number): HighlightRange {
  const x = secondOf(a);
  const y = secondOf(b);
  return { startSeconds: Math.min(x, y), endSeconds: Math.max(x, y) };
}

/** True when a line starting at `startSeconds` falls inside `range` (both ends inclusive). */
export function covers(range: HighlightRange, startSeconds: number): boolean {
  if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds < 0) {
    return false;
  }
  const second = Math.floor(startSeconds);
  return second >= range.startSeconds && second <= range.endSeconds;
}

/** Lines of the transcript covered by `range`, ordered by `startSeconds` ascending. */
export function linesOf<T extends { startSeconds: number }>(
  range: HighlightRange,
  lines: readonly T[],
): T[] {
  return lines
    .filter((l) => Boolean(l) && typeof l.startSeconds === 'number' && covers(range, l.startSeconds))
    .sort((a, b) => a.startSeconds - b.startSeconds);
}

/** The caller's own single-line mark at this exact whole second, when present. */
export function ownSingleAt<T extends HighlightRange & { mine: boolean }>(
  highlights: readonly T[],
  startSeconds: number,
): T | undefined {
  if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds < 0) {
    return undefined;
  }
  const second = Math.floor(startSeconds);
  return highlights.find((h) => h.mine && h.startSeconds === second && h.endSeconds === second);
}

/** Formats a highlight anchor as "mm:ss" (single second) or "mm:ss - mm:ss" (range), using hh:mm:ss from 1 hour. */
export function formatHighlightRangeLabel(range: HighlightRange): string {
  const start = formatQuoteTimestamp(range.startSeconds);
  if (range.endSeconds > range.startSeconds) {
    return `${start} - ${formatQuoteTimestamp(range.endSeconds)}`;
  }
  return start;
}

/** Formats covered highlight lines as plain text "[mm:ss] Speaker: text", one line per segment. */
export function copyHighlightText(
  lines: readonly HighlightedLine[],
  clock: (seconds: number) => string = formatQuoteTimestamp,
): string {
  return lines
    .map((l) => {
      const time = clock(l.startSeconds);
      const speaker = typeof l.speakerLabel === 'string' ? l.speakerLabel.trim() : '';
      const text = typeof l.text === 'string' ? l.text.trim() : '';
      return speaker !== '' ? `[${time}] ${speaker}: ${text}` : `[${time}] ${text}`;
    })
    .join('\n');
}

/** Matches kernel `ROLES` (`['owner', 'admin', 'member']`): viewers cannot read or mutate highlights. */
export function canViewMeetingHighlights(input: { role: OrgRole }): boolean {
  return input.role !== 'viewer';
}

/**
 * Only published transcript lines within [0, HIGHLIGHT_SECOND_MAX] can be marked (matching kernel
 * `highlightAdd` published-stage check and Web `segment.stage === 'published'`).
 */
export function canMarkTranscriptLine(input: {
  role: OrgRole;
  segmentStage: 'draft' | 'published';
  startSeconds: number;
  isReadOnly: boolean;
  accessRevoked?: boolean;
}): boolean {
  if (input.role === 'viewer' || input.isReadOnly || input.accessRevoked) return false;
  if (input.segmentStage !== 'published') return false;
  if (typeof input.startSeconds !== 'number' || !Number.isFinite(input.startSeconds) || input.startSeconds < 0) {
    return false;
  }
  return Math.floor(input.startSeconds) <= HIGHLIGHT_SECOND_MAX;
}

/** Matches kernel `highlightRemove`: author may remove own mark, recorder may remove any mark; viewers never. */
export function canRemoveMeetingHighlight(input: {
  role: OrgRole;
  isRecorder: boolean;
  mine: boolean;
  isReadOnly?: boolean;
}): boolean {
  if (input.role === 'viewer' || input.isReadOnly) return false;
  return input.mine || input.isRecorder;
}

/** Counts how many highlights in the list belong to the current member (for 50/member cap feedback). */
export function countOwnHighlights(highlights: readonly Pick<MeetingHighlight, 'mine'>[]): number {
  let count = 0;
  for (const h of highlights) {
    if (h?.mine) count += 1;
  }
  return count;
}

export interface HighlightAddPayload {
  meetingId: string;
  startSeconds: number;
  endSeconds: number;
}

/** Validates and constructs a strict `meetings.highlight.add` payload (anchors only, zero text). */
export function buildHighlightAddPayload(input: {
  meetingId: string;
  startSeconds: number;
  endSeconds: number;
}): { ok: true; payload: HighlightAddPayload } | { ok: false; reason: 'invalid-input' } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (!isValidHighlightSecond(input.startSeconds) || !isValidHighlightSecond(input.endSeconds)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.endSeconds < input.startSeconds) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      startSeconds: input.startSeconds,
      endSeconds: input.endSeconds,
    },
  };
}

export interface HighlightRemovePayload {
  meetingId: string;
  highlightId: string;
}

/** Validates and constructs a strict `meetings.highlight.remove` payload. */
export function buildHighlightRemovePayload(input: {
  meetingId: string;
  highlightId: string;
}): { ok: true; payload: HighlightRemovePayload } | { ok: false; reason: 'invalid-input' } {
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.highlightId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      highlightId: input.highlightId,
    },
  };
}
