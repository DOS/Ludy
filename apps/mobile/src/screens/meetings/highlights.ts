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

function isAllowedHighlightRole(role: unknown): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const canonical = value.trim().toLowerCase();
  return isValidUuid(canonical) ? canonical : null;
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
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x2028 ||
    code === 0x2029 ||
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

function isStrippedSupplementaryCodePoint(cp: number): boolean {
  // Supplementary Cf format controls (Kaithi U+110BD/U+110CD, Egyptian Hieroglyph U+13430..U+1343F,
  // Shorthand U+1BCA0..U+1BCA3, Musical Symbol U+1D173..U+1D17A), Unicode Tags (U+E0000..U+E007F),
  // and Variation Selectors Supplement (U+E0100..U+E01EF).
  return (
    cp === 0x110bd ||
    cp === 0x110cd ||
    (cp >= 0x13430 && cp <= 0x1343f) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

/**
 * Strips lone UTF-16 surrogates, Unicode tags, bidi/invisible/format chars, variation selectors,
 * and C0/C1 controls using a Hermes-safe UTF-16 code-unit loop (no Unicode property escapes or
 * lookbehind regexes), then NFC-normalizes and collapses all whitespace/newlines into single spaces.
 */
function sanitizeInlineText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isStrippedSupplementaryCodePoint(cp)) {
            out += value.slice(i, i + 2);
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
      out += ' ';
      continue;
    }
    if (isStrippedInvisibleOrControl(code)) {
      continue;
    }
    out += value.charAt(i);
  }
  return out
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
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

/** The whole second a line is marked at, clamped to [0, HIGHLIGHT_SECOND_MAX] (0 for non-finite/negative). */
export function secondOf(startSeconds: number): number {
  if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds <= 0) {
    return 0;
  }
  return Math.min(HIGHLIGHT_SECOND_MAX, Math.floor(startSeconds));
}

/** Ordered whole-second range between two line start seconds, bounded to [0, HIGHLIGHT_SECOND_MAX]. */
export function rangeBetween(a: number, b: number): HighlightRange {
  const x = secondOf(a);
  const y = secondOf(b);
  return { startSeconds: Math.min(x, y), endSeconds: Math.max(x, y) };
}

/** True when a line starting at `startSeconds` falls inside a valid bounded `range` (both ends inclusive). */
export function covers(range: HighlightRange, startSeconds: number): boolean {
  if (!range || typeof range !== 'object') {
    return false;
  }
  if (
    typeof range.startSeconds !== 'number' ||
    !Number.isFinite(range.startSeconds) ||
    range.startSeconds < 0 ||
    range.startSeconds > HIGHLIGHT_SECOND_MAX ||
    typeof range.endSeconds !== 'number' ||
    !Number.isFinite(range.endSeconds) ||
    range.endSeconds < 0 ||
    range.endSeconds > HIGHLIGHT_SECOND_MAX ||
    range.startSeconds > range.endSeconds
  ) {
    return false;
  }
  if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds < 0) {
    return false;
  }
  const second = Math.floor(startSeconds);
  if (second > HIGHLIGHT_SECOND_MAX) {
    return false;
  }
  const rangeStart = Math.floor(range.startSeconds);
  const rangeEnd = Math.floor(range.endSeconds);
  return second >= rangeStart && second <= rangeEnd;
}

/** Lines of the transcript covered by `range`, ordered by `startSeconds` ascending. */
export function linesOf<T extends { startSeconds: number }>(
  range: HighlightRange,
  lines: readonly T[],
): T[] {
  if (!Array.isArray(lines)) return [];
  return lines
    .filter(
      (l) =>
        Boolean(l) &&
        typeof l === 'object' &&
        typeof l.startSeconds === 'number' &&
        covers(range, l.startSeconds),
    )
    .sort((a, b) => a.startSeconds - b.startSeconds);
}

/** The caller's own single-line mark at this exact whole second, when present. */
export function ownSingleAt<T extends HighlightRange & { mine: boolean }>(
  highlights: readonly T[],
  startSeconds: number,
): T | undefined {
  if (!Array.isArray(highlights)) return undefined;
  if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds < 0) {
    return undefined;
  }
  const second = startSeconds === 0 ? 0 : Math.floor(startSeconds);
  if (second > HIGHLIGHT_SECOND_MAX) return undefined;
  return highlights.find(
    (h) =>
      Boolean(h) &&
      typeof h === 'object' &&
      h.mine === true &&
      isValidHighlightSecond(h.startSeconds) &&
      isValidHighlightSecond(h.endSeconds) &&
      h.startSeconds === second &&
      h.endSeconds === second,
  );
}

/** Formats a highlight anchor as "mm:ss" (single second) or "mm:ss - mm:ss" (range), using hh:mm:ss from 1 hour. */
export function formatHighlightRangeLabel(range: HighlightRange): string {
  if (!range || typeof range !== 'object') {
    return formatQuoteTimestamp(0);
  }
  const startFinite = typeof range.startSeconds === 'number' && Number.isFinite(range.startSeconds);
  const endFinite = typeof range.endSeconds === 'number' && Number.isFinite(range.endSeconds);
  if (!startFinite && !endFinite) {
    return formatQuoteTimestamp(0);
  }
  if (!startFinite) {
    return formatQuoteTimestamp(secondOf(range.endSeconds));
  }
  if (!endFinite) {
    return formatQuoteTimestamp(secondOf(range.startSeconds));
  }
  const a = secondOf(range.startSeconds);
  const b = secondOf(range.endSeconds);
  const startSec = Math.min(a, b);
  const endSec = Math.max(a, b);
  const start = formatQuoteTimestamp(startSec);
  if (endSec > startSec) {
    return `${start} - ${formatQuoteTimestamp(endSec)}`;
  }
  return start;
}

/** Formats covered highlight lines as safe plain text "[mm:ss] Speaker: text", one line per non-empty segment. */
export function copyHighlightText(
  lines: readonly HighlightedLine[],
  clock: (seconds: number) => string = formatQuoteTimestamp,
): string {
  if (!Array.isArray(lines)) return '';
  const formatClock = typeof clock === 'function' ? clock : formatQuoteTimestamp;
  const rows: string[] = [];
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const text = sanitizeInlineText(line.text);
    if (text === '') continue;
    const speaker = sanitizeInlineText(line.speakerLabel);
    const sec = secondOf(line.startSeconds);
    const time = sanitizeInlineText(formatClock(sec)) || formatQuoteTimestamp(sec);
    rows.push(speaker !== '' ? `[${time}] ${speaker}: ${text}` : `[${time}] ${text}`);
  }
  return rows.join('\n');
}

/** Matches kernel `ROLES` (`['owner', 'admin', 'member']`): fail-closed for viewers and unknown/missing roles. */
export function canViewMeetingHighlights(input: { role: OrgRole }): boolean {
  if (!input || typeof input !== 'object') return false;
  return isAllowedHighlightRole(input.role);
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
  if (!input || typeof input !== 'object') return false;
  if (!isAllowedHighlightRole(input.role)) return false;
  if (input.isReadOnly !== false) return false;
  if (input.accessRevoked !== undefined && input.accessRevoked !== false) return false;
  if (input.segmentStage !== 'published') return false;
  if (typeof input.startSeconds !== 'number' || !Number.isFinite(input.startSeconds) || input.startSeconds < 0) {
    return false;
  }
  return Math.floor(input.startSeconds) <= HIGHLIGHT_SECOND_MAX;
}

/** Matches kernel `highlightRemove`: author may remove own mark, recorder may remove any mark; viewers/revoked never. */
export function canRemoveMeetingHighlight(input: {
  role: OrgRole;
  isRecorder: boolean;
  mine: boolean;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  if (!input || typeof input !== 'object') return false;
  if (!isAllowedHighlightRole(input.role)) return false;
  if (input.isReadOnly !== undefined && input.isReadOnly !== false) return false;
  if (input.accessRevoked !== undefined && input.accessRevoked !== false) return false;
  return input.mine === true || input.isRecorder === true;
}

/** Counts distinct highlights in the list belonging to the current member (for 50/member cap feedback). */
export function countOwnHighlights(
  highlights: readonly (Pick<MeetingHighlight, 'mine'> & { id?: string })[],
): number {
  if (!Array.isArray(highlights)) return 0;
  const seenIds = new Set<string>();
  let count = 0;
  for (const h of highlights) {
    if (!h || typeof h !== 'object' || h.mine !== true) continue;
    if (typeof h.id === 'string') {
      const trimmed = h.id.trim();
      if (trimmed !== '') {
        const key = isValidUuid(trimmed) ? trimmed.toLowerCase() : trimmed;
        if (seenIds.has(key)) continue;
        seenIds.add(key);
      }
    }
    count += 1;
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
  if (!input || typeof input !== 'object') {
    return { ok: false, reason: 'invalid-input' };
  }
  const meetingId = normalizeUuid(input.meetingId);
  if (meetingId === null) {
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
      meetingId,
      startSeconds: input.startSeconds === 0 ? 0 : input.startSeconds,
      endSeconds: input.endSeconds === 0 ? 0 : input.endSeconds,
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
  if (!input || typeof input !== 'object') {
    return { ok: false, reason: 'invalid-input' };
  }
  const meetingId = normalizeUuid(input.meetingId);
  const highlightId = normalizeUuid(input.highlightId);
  if (meetingId === null || highlightId === null) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId,
      highlightId,
    },
  };
}
