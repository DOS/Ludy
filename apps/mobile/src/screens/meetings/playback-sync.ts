// SPDX-License-Identifier: AGPL-3.0-only
// Pure playback-to-transcript synchronization helpers for mobile MeetingDetailScreen (issue #9959, #10797):
// meeting-scoped audio snapshot isolation, auto-follow planning across transcript windows and active filters,
// consistent segment-0 layout preservation on filter-clearing jumps, and paused manual scrub/skip scrolling.

import {
  clampAudioSeconds,
  DEFAULT_PLAYBACK_RATE,
  MEETING_PLAYBACK_RATES,
  type MeetingAudioErrorReason,
  type MeetingAudioSnapshot,
  type MeetingAudioStatus,
  type MeetingPlaybackRate,
} from '../../platform/audio-player.ts';
import {
  findNearestTranscriptSegmentIndex,
  type MeetingTranscriptSegment,
} from './model.ts';

/** Upper bound for playback timestamps and durations (24 hours, matching recording/chapter limits). */
export const MAX_PLAYBACK_SYNC_SECONDS = 86_400;

const MAX_RETRY_AFTER_SECONDS = 86_400;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SegmentIdLike {
  readonly id: string;
}

export type AutoFollowTrigger = 'playback' | 'toggle-on';

export interface PlanAutoFollowScrollInput {
  readonly trigger: AutoFollowTrigger;
  readonly autoFollow: boolean;
  readonly audioStatus: MeetingAudioStatus;
  readonly activeSegmentId: string | null;
  readonly activeSegmentIndex: number;
  readonly isAnyTranscriptFilterActive: boolean;
  readonly filteredSegments: readonly SegmentIdLike[];
  readonly windowItems: readonly SegmentIdLike[];
  readonly lastAutoScrolledSegmentId: string | null;
  readonly pendingJumpSegmentId?: string | null;
  readonly windowAnchorSegmentId?: string | null;
}

export type AutoFollowScrollPlan =
  | { readonly kind: 'noop' }
  | {
      readonly kind: 'scroll-in-window';
      readonly segmentId: string;
    }
  | {
      readonly kind: 'shift-window';
      readonly segmentId: string;
      readonly targetIndex: number;
      readonly clearFilters: boolean;
      readonly resetExtraWindow: boolean;
    };

export interface ResolveManualSeekScrollTargetInput {
  readonly autoFollow: boolean;
  readonly isAnyTranscriptFilterActive: boolean;
  readonly targetSeconds: number;
  readonly durationSeconds: number | null | undefined;
  readonly segments: readonly Pick<MeetingTranscriptSegment, 'id' | 'startSeconds' | 'endSeconds'>[];
  readonly windowItems: readonly SegmentIdLike[];
}

export type ManualSeekScrollPlan =
  | { readonly kind: 'noop' }
  | {
      readonly kind: 'scroll-in-window';
      readonly segmentId: string;
      readonly targetIndex: number;
    }
  | {
      readonly kind: 'shift-window';
      readonly segmentId: string;
      readonly targetIndex: number;
      readonly resetExtraWindow: boolean;
    };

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
  // Musical Symbol format controls (U+1D173..U+1D17A), and Shorthand format controls (U+1BCA0..U+1BCA3).
  if (high === 0xdb40) {
    return (low >= 0xdc00 && low <= 0xdc7f) || (low >= 0xdd00 && low <= 0xddef);
  }
  if (high === 0xd834) {
    return low >= 0xdd73 && low <= 0xdd7a;
  }
  return high === 0xd82f && low >= 0xdca0 && low <= 0xdca3;
}

/**
 * Strips lone UTF-16 surrogates, Unicode tags, bidi/invisible/format chars, and C0/C1 controls
 * using a Hermes-safe UTF-16 code-unit loop (zero allocations on clean strings).
 */
function stripInvisibleChars(raw: string): string {
  let firstBad = -1;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (isStrippedSurrogatePair(code, next)) {
            firstBad = i;
            break;
          }
          i += 1;
          continue;
        }
      }
      firstBad = i;
      break;
    }
    if ((code >= 0xdc00 && code <= 0xdfff) || isStrippedInvisibleOrControl(code)) {
      firstBad = i;
      break;
    }
  }
  if (firstBad < 0) return raw;

  let out = raw.slice(0, firstBad);
  for (let i = firstBad; i < raw.length; i += 1) {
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
    if ((code >= 0xdc00 && code <= 0xdfff) || isStrippedInvisibleOrControl(code)) {
      continue;
    }
    out += raw.charAt(i);
  }
  return out;
}

function normalizeNonEmptyId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const cleaned = stripInvisibleChars(value).trim();
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeSegmentMatchKey(value: unknown): string | null {
  const cleaned = normalizeNonEmptyId(value);
  if (cleaned === null || isDangerousPrototypeKey(cleaned)) return null;
  return UUID_RE.test(cleaned) ? cleaned.toLowerCase() : cleaned;
}

function isDangerousPrototypeKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function isValidAudioStatus(status: unknown): status is MeetingAudioStatus {
  return (
    status === 'idle' ||
    status === 'loading' ||
    status === 'ready' ||
    status === 'playing' ||
    status === 'paused' ||
    status === 'error'
  );
}

function isValidAudioErrorReason(reason: unknown): reason is MeetingAudioErrorReason {
  return (
    reason === 'offline' ||
    reason === 'unavailable' ||
    reason === 'audio-expired' ||
    reason === 'meeting-not-found' ||
    reason === 'module-disabled' ||
    reason === 'auth' ||
    reason === 'kernel-step-up' ||
    reason === 'rate-limited' ||
    reason === 'playback-error'
  );
}

function sanitizePlaybackRate(rate: unknown): MeetingPlaybackRate {
  if (typeof rate === 'number' && Number.isFinite(rate)) {
    for (const allowed of MEETING_PLAYBACK_RATES) {
      if (allowed === rate) return allowed;
    }
  }
  return DEFAULT_PLAYBACK_RATE;
}

function sanitizeAudioSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(value, MAX_PLAYBACK_SYNC_SECONDS);
}

function sanitizeRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.min(Math.ceil(value), MAX_RETRY_AFTER_SECONDS);
}

function makeIdleSnapshot(
  meetingId: string | null,
  rate: MeetingPlaybackRate,
): MeetingAudioSnapshot {
  return {
    status: 'idle',
    meetingId,
    currentSeconds: 0,
    durationSeconds: 0,
    rate,
    isBuffering: false,
    didJustFinish: false,
    errorReason: null,
    retryAfterSeconds: null,
  };
}

function findSegmentIndexByKey(
  items: readonly SegmentIdLike[] | null | undefined,
  targetKey: string,
): number {
  if (!Array.isArray(items)) return -1;
  for (let i = 0; i < items.length; i += 1) {
    const entry: unknown = items[i];
    if (!entry || typeof entry !== 'object') continue;
    const candidateKey = normalizeSegmentMatchKey((entry as { id?: unknown }).id);
    if (candidateKey !== null && candidateKey === targetKey) {
      return i;
    }
  }
  return -1;
}

/**
 * Scopes the singleton `deviceAudioPlayer` snapshot to `meetingId`.
 * When the active snapshot belongs to another meeting (or no meeting yet) or `meetingId` is
 * empty/whitespace/invisible, returns an idle snapshot preserving valid `rate` so Meeting B never
 * renders Meeting A's progress bar or error banner. Preserves reference identity when `meetingId`
 * matches verbatim and all snapshot metrics are already valid.
 */
export function scopeAudioSnapshotForMeeting(
  snapshot: MeetingAudioSnapshot,
  meetingId: string,
): MeetingAudioSnapshot {
  const normalizedMeetingId = normalizeNonEmptyId(meetingId);
  const hasSnapshotObject = Boolean(snapshot && typeof snapshot === 'object');
  const safeRate = hasSnapshotObject ? sanitizePlaybackRate(snapshot.rate) : DEFAULT_PLAYBACK_RATE;

  if (normalizedMeetingId === null) {
    return makeIdleSnapshot(null, safeRate);
  }
  if (!hasSnapshotObject) {
    return makeIdleSnapshot(normalizedMeetingId, safeRate);
  }

  const normalizedSnapshotMeetingId = normalizeNonEmptyId(snapshot.meetingId);
  if (
    normalizedSnapshotMeetingId === null ||
    normalizedSnapshotMeetingId.toLowerCase() !== normalizedMeetingId.toLowerCase()
  ) {
    return makeIdleSnapshot(normalizedMeetingId, safeRate);
  }

  if (!isValidAudioStatus(snapshot.status)) {
    return makeIdleSnapshot(normalizedMeetingId, safeRate);
  }

  const safeDurationSeconds = sanitizeAudioSeconds(snapshot.durationSeconds);
  const rawSafeCurrentSeconds = sanitizeAudioSeconds(snapshot.currentSeconds);
  const safeCurrentSeconds =
    safeDurationSeconds > 0
      ? Math.min(rawSafeCurrentSeconds, safeDurationSeconds)
      : rawSafeCurrentSeconds;
  const safeRetryAfterSeconds = sanitizeRetryAfterSeconds(snapshot.retryAfterSeconds);
  const safeIsBuffering = typeof snapshot.isBuffering === 'boolean' ? snapshot.isBuffering : false;
  const safeDidJustFinish = typeof snapshot.didJustFinish === 'boolean' ? snapshot.didJustFinish : false;
  const safeErrorReason: MeetingAudioErrorReason | null =
    snapshot.errorReason === null
      ? null
      : isValidAudioErrorReason(snapshot.errorReason)
        ? snapshot.errorReason
        : null;

  if (
    snapshot.meetingId === meetingId &&
    meetingId === normalizedMeetingId &&
    snapshot.rate === safeRate &&
    Object.is(snapshot.currentSeconds, safeCurrentSeconds) &&
    Object.is(snapshot.durationSeconds, safeDurationSeconds) &&
    Object.is(snapshot.retryAfterSeconds, safeRetryAfterSeconds) &&
    snapshot.isBuffering === safeIsBuffering &&
    snapshot.didJustFinish === safeDidJustFinish &&
    snapshot.errorReason === safeErrorReason
  ) {
    return snapshot;
  }

  return {
    status: snapshot.status,
    meetingId: normalizedMeetingId,
    currentSeconds: safeCurrentSeconds,
    durationSeconds: safeDurationSeconds,
    rate: safeRate,
    isBuffering: safeIsBuffering,
    didJustFinish: safeDidJustFinish,
    errorReason: safeErrorReason,
    retryAfterSeconds: safeRetryAfterSeconds,
  };
}

/**
 * Plans auto-follow window anchoring and scrolling for both passive playback ticks and explicit
 * Follow toggle-on taps (including while paused/ready or when active filters hide the active line).
 * Never compares an unfiltered `activeSegmentIndex` against filtered window bounds.
 */
export function planAutoFollowScroll(input: PlanAutoFollowScrollInput): AutoFollowScrollPlan {
  if (!input || typeof input !== 'object') {
    return { kind: 'noop' };
  }

  const {
    trigger,
    autoFollow,
    audioStatus,
    activeSegmentId,
    activeSegmentIndex,
    isAnyTranscriptFilterActive,
    filteredSegments,
    windowItems,
    lastAutoScrolledSegmentId,
    pendingJumpSegmentId = null,
    windowAnchorSegmentId = null,
  } = input;

  if (trigger !== 'playback' && trigger !== 'toggle-on') {
    return { kind: 'noop' };
  }

  const activeKey = normalizeSegmentMatchKey(activeSegmentId);
  if (
    autoFollow !== true ||
    typeof isAnyTranscriptFilterActive !== 'boolean' ||
    activeKey === null ||
    !Number.isSafeInteger(activeSegmentIndex) ||
    activeSegmentIndex < 0
  ) {
    return { kind: 'noop' };
  }

  const safeActiveIndex = activeSegmentIndex === 0 ? 0 : activeSegmentIndex;
  const filtersActive = isAnyTranscriptFilterActive;

  if (trigger === 'playback') {
    if (filtersActive || audioStatus !== 'playing') {
      return { kind: 'noop' };
    }
    const pendingKey = normalizeSegmentMatchKey(pendingJumpSegmentId);
    const anchorKey = normalizeSegmentMatchKey(windowAnchorSegmentId);
    if (
      pendingKey !== null &&
      anchorKey !== null &&
      pendingKey === anchorKey &&
      pendingKey !== activeKey
    ) {
      return { kind: 'noop' };
    }
  }

  if (filtersActive) {
    const filteredIndex = findSegmentIndexByKey(filteredSegments, activeKey);
    if (filteredIndex < 0) {
      return {
        kind: 'shift-window',
        segmentId: activeKey,
        targetIndex: safeActiveIndex,
        clearFilters: true,
        resetExtraWindow: true,
      };
    }
    const inFilteredWindow = findSegmentIndexByKey(windowItems, activeKey) >= 0;
    if (!inFilteredWindow) {
      return {
        kind: 'shift-window',
        segmentId: activeKey,
        targetIndex: filteredIndex,
        clearFilters: false,
        resetExtraWindow: true,
      };
    }
    return {
      kind: 'scroll-in-window',
      segmentId: activeKey,
    };
  }

  const inWindow = findSegmentIndexByKey(windowItems, activeKey) >= 0;
  if (!inWindow) {
    return {
      kind: 'shift-window',
      segmentId: activeKey,
      targetIndex: safeActiveIndex,
      clearFilters: false,
      resetExtraWindow: true,
    };
  }

  const lastScrolledKey = normalizeSegmentMatchKey(lastAutoScrolledSegmentId);
  if (trigger === 'playback' && lastScrolledKey !== null && lastScrolledKey === activeKey) {
    return { kind: 'noop' };
  }

  return {
    kind: 'scroll-in-window',
    segmentId: activeKey,
  };
}

/**
 * Resets cached segment Y coordinates before a filter-clearing or window-shifting jump,
 * preserving `{ [targetSegmentId]: 0 }` only when jumping to index 0 that was already laid out
 * at `y = 0` (so React Native does not stall if `onLayout` does not re-fire for an unchanged 0).
 * Rejects blank/invisible IDs, dangerous prototype keys, and nullish/non-object maps safely.
 */
export function resetSegmentYMapForJump(
  currentMap: Readonly<Record<string, number>>,
  targetSegmentId: string | null | undefined,
  targetIndex: number,
): Record<string, number> {
  if (
    targetIndex !== 0 ||
    !currentMap ||
    typeof currentMap !== 'object' ||
    Array.isArray(currentMap)
  ) {
    return {};
  }

  const cleanedId = normalizeNonEmptyId(targetSegmentId);
  if (
    cleanedId === null ||
    isDangerousPrototypeKey(cleanedId) ||
    (typeof targetSegmentId === 'string' && isDangerousPrototypeKey(targetSegmentId))
  ) {
    return {};
  }

  let matchedKey: string | null = null;
  if (Object.hasOwn(currentMap, cleanedId) && Object.is(currentMap[cleanedId], 0)) {
    matchedKey = cleanedId;
  } else if (UUID_RE.test(cleanedId)) {
    const targetLower = cleanedId.toLowerCase();
    for (const key of Object.keys(currentMap)) {
      if (isDangerousPrototypeKey(key)) continue;
      if (key.toLowerCase() === targetLower && Object.is(currentMap[key], 0)) {
        matchedKey = targetLower;
        break;
      }
    }
  }

  if (matchedKey === null || isDangerousPrototypeKey(matchedKey)) {
    return {};
  }

  const next: Record<string, number> = {};
  Object.defineProperty(next, matchedKey, {
    value: 0,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return next;
}

/**
 * Determines whether jumping to `focusedSegmentId` will change the rendered transcript layout
 * above that segment (e.g., clearing active filters, shifting the window `startIndex`, or
 * mounting a segment that was outside the current rendered window). Fails safe (`true`) on
 * invalid start indices, empty/invisible `focusedSegmentId`, or non-array `currentWindowItems`.
 */
export function willFocusedSegmentLayoutChange(input: {
  readonly isAnyTranscriptFilterActive: boolean;
  readonly currentStartIndex: number;
  readonly nextStartIndex: number;
  readonly focusedSegmentId: string;
  readonly currentWindowItems: readonly SegmentIdLike[];
}): boolean {
  if (!input || typeof input !== 'object') {
    return true;
  }
  if (input.isAnyTranscriptFilterActive !== false) {
    return true;
  }
  if (
    !Number.isSafeInteger(input.currentStartIndex) ||
    input.currentStartIndex < 0 ||
    !Number.isSafeInteger(input.nextStartIndex) ||
    input.nextStartIndex < 0 ||
    input.nextStartIndex !== input.currentStartIndex
  ) {
    return true;
  }
  const focusedKey = normalizeSegmentMatchKey(input.focusedSegmentId);
  if (focusedKey === null || !Array.isArray(input.currentWindowItems)) {
    return true;
  }
  return findSegmentIndexByKey(input.currentWindowItems, focusedKey) < 0;
}

/**
 * Resets cached `focusedSegmentYRef` before jumping to the focused transcript segment.
 * Sanitizes corrupted coordinates (`NaN`, `Infinity`, `-Infinity`, negative, `-0`) even when
 * layout is not changing; otherwise clears stale pre-filter or pre-window measurements while
 * preserving `0` only for index 0 at `y = 0`.
 */
export function resetFocusedSegmentYForJump(
  currentY: number | null,
  targetIndex: number,
  willLayoutChange: boolean,
): number | null {
  if (typeof currentY !== 'number' || !Number.isFinite(currentY) || currentY < 0) {
    return null;
  }
  const safeY = currentY === 0 ? 0 : currentY;
  if (willLayoutChange === false) {
    return safeY;
  }
  return targetIndex === 0 && safeY === 0 ? 0 : null;
}

/**
 * Resolves the starting second for a relative `-15s`/`+15s` skip matching `audio-player.ts`:
 * fails closed to `0` on `idle`, `error`, or unrecognized `status`, and otherwise returns the
 * non-negative `currentSeconds` clamped to `durationSeconds` (when finite and positive) and
 * `MAX_PLAYBACK_SYNC_SECONDS`.
 */
export function resolveSkipBaseSeconds(snapshot: MeetingAudioSnapshot): number {
  if (!snapshot || typeof snapshot !== 'object') {
    return 0;
  }
  if (
    snapshot.status !== 'loading' &&
    snapshot.status !== 'ready' &&
    snapshot.status !== 'playing' &&
    snapshot.status !== 'paused'
  ) {
    return 0;
  }
  const cappedCurrent = sanitizeAudioSeconds(snapshot.currentSeconds);
  if (cappedCurrent === 0) {
    return 0;
  }
  const cappedDuration = sanitizeAudioSeconds(snapshot.durationSeconds);
  return cappedDuration > 0 ? Math.min(cappedCurrent, cappedDuration) : cappedCurrent;
}

/**
 * Resolves the transcript scroll plan for manual audio scrubbing (`handleSeekOnly`) or
 * `-15s`/`+15s` skipping (`handleSkipAudioBy`) when `autoFollow` is enabled (including while paused).
 */
export function resolveManualSeekScrollTarget(
  input: ResolveManualSeekScrollTargetInput,
): ManualSeekScrollPlan {
  if (!input || typeof input !== 'object') {
    return { kind: 'noop' };
  }

  const {
    autoFollow,
    isAnyTranscriptFilterActive,
    targetSeconds,
    durationSeconds,
    segments,
    windowItems,
  } = input;

  if (
    autoFollow !== true ||
    isAnyTranscriptFilterActive !== false ||
    typeof targetSeconds !== 'number' ||
    !Number.isFinite(targetSeconds) ||
    !Array.isArray(segments) ||
    segments.length === 0
  ) {
    return { kind: 'noop' };
  }

  const safeDuration =
    typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0
      ? Math.min(durationSeconds, MAX_PLAYBACK_SYNC_SECONDS)
      : null;
  const cappedTarget =
    targetSeconds <= 0 ? 0 : Math.min(targetSeconds, MAX_PLAYBACK_SYNC_SECONDS);
  const clamped = clampAudioSeconds(cappedTarget, safeDuration);

  let hasMalformedSegment = false;
  for (let i = 0; i < segments.length; i += 1) {
    const entry: unknown = segments[i];
    if (!entry || typeof entry !== 'object') {
      hasMalformedSegment = true;
      break;
    }
  }
  const safeSegments: readonly Pick<MeetingTranscriptSegment, 'startSeconds' | 'endSeconds'>[] =
    hasMalformedSegment
      ? Array.from({ length: segments.length }, (_, i) => {
          const entry: unknown = segments[i];
          return entry && typeof entry === 'object'
            ? (entry as Pick<MeetingTranscriptSegment, 'startSeconds' | 'endSeconds'>)
            : { startSeconds: Number.NaN, endSeconds: Number.NaN };
        })
      : segments;

  const targetIndex = findNearestTranscriptSegmentIndex(safeSegments, clamped);
  const targetSeg: unknown = targetIndex >= 0 ? segments[targetIndex] : undefined;
  if (!targetSeg || typeof targetSeg !== 'object') {
    return { kind: 'noop' };
  }

  const targetKey = normalizeSegmentMatchKey((targetSeg as { id?: unknown }).id);
  if (targetKey === null) {
    return { kind: 'noop' };
  }

  const inWindow = findSegmentIndexByKey(windowItems, targetKey) >= 0;
  if (!inWindow) {
    return {
      kind: 'shift-window',
      segmentId: targetKey,
      targetIndex,
      resetExtraWindow: true,
    };
  }

  return {
    kind: 'scroll-in-window',
    segmentId: targetKey,
    targetIndex,
  };
}
