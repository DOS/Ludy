// SPDX-License-Identifier: AGPL-3.0-only
// Pure playback-to-transcript synchronization helpers for mobile MeetingDetailScreen (issue #9959):
// meeting-scoped audio snapshot isolation, auto-follow planning across transcript windows and active filters,
// consistent segment-0 layout preservation on filter-clearing jumps, and paused manual scrub/skip scrolling.

import {
  clampAudioSeconds,
  type MeetingAudioSnapshot,
  type MeetingAudioStatus,
} from '../../platform/audio-player.ts';
import {
  findNearestTranscriptSegmentIndex,
  type MeetingTranscriptSegment,
} from './model.ts';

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

/**
 * Scopes the singleton `deviceAudioPlayer` snapshot to `meetingId`.
 * When the active snapshot belongs to another meeting (or no meeting yet), returns an idle
 * snapshot for `meetingId` preserving `rate` so Meeting B never renders Meeting A's progress
 * bar or error banner.
 */
export function scopeAudioSnapshotForMeeting(
  snapshot: MeetingAudioSnapshot,
  meetingId: string,
): MeetingAudioSnapshot {
  if (snapshot.meetingId === meetingId) {
    return snapshot;
  }
  return {
    status: 'idle',
    meetingId,
    currentSeconds: 0,
    durationSeconds: 0,
    rate: snapshot.rate,
    isBuffering: false,
    didJustFinish: false,
    errorReason: null,
    retryAfterSeconds: null,
  };
}

/**
 * Plans auto-follow window anchoring and scrolling for both passive playback ticks and explicit
 * Follow toggle-on taps (including while paused/ready or when active filters hide the active line).
 * Never compares an unfiltered `activeSegmentIndex` against filtered window bounds.
 */
export function planAutoFollowScroll(input: PlanAutoFollowScrollInput): AutoFollowScrollPlan {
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

  if (!autoFollow || !activeSegmentId || !Number.isInteger(activeSegmentIndex) || activeSegmentIndex < 0) {
    return { kind: 'noop' };
  }

  if (trigger === 'playback') {
    if (isAnyTranscriptFilterActive || audioStatus !== 'playing') {
      return { kind: 'noop' };
    }
    if (
      pendingJumpSegmentId &&
      windowAnchorSegmentId &&
      pendingJumpSegmentId === windowAnchorSegmentId &&
      pendingJumpSegmentId !== activeSegmentId
    ) {
      return { kind: 'noop' };
    }
  }

  if (isAnyTranscriptFilterActive) {
    const filteredIndex = filteredSegments.findIndex((seg) => seg.id === activeSegmentId);
    if (filteredIndex < 0) {
      return {
        kind: 'shift-window',
        segmentId: activeSegmentId,
        targetIndex: activeSegmentIndex,
        clearFilters: true,
        resetExtraWindow: true,
      };
    }
    const inFilteredWindow = windowItems.some((seg) => seg.id === activeSegmentId);
    if (!inFilteredWindow) {
      return {
        kind: 'shift-window',
        segmentId: activeSegmentId,
        targetIndex: filteredIndex,
        clearFilters: false,
        resetExtraWindow: true,
      };
    }
    return {
      kind: 'scroll-in-window',
      segmentId: activeSegmentId,
    };
  }

  const inWindow = windowItems.some((seg) => seg.id === activeSegmentId);
  if (!inWindow) {
    return {
      kind: 'shift-window',
      segmentId: activeSegmentId,
      targetIndex: activeSegmentIndex,
      clearFilters: false,
      resetExtraWindow: true,
    };
  }

  if (trigger === 'playback' && lastAutoScrolledSegmentId === activeSegmentId) {
    return { kind: 'noop' };
  }

  return {
    kind: 'scroll-in-window',
    segmentId: activeSegmentId,
  };
}

/**
 * Resets cached segment Y coordinates before a filter-clearing or window-shifting jump,
 * preserving `{ [targetSegmentId]: 0 }` only when jumping to index 0 that was already laid out
 * at `y = 0` (so React Native does not stall if `onLayout` does not re-fire for an unchanged 0).
 */
export function resetSegmentYMapForJump(
  currentMap: Readonly<Record<string, number>>,
  targetSegmentId: string | null | undefined,
  targetIndex: number,
): Record<string, number> {
  if (
    targetIndex === 0 &&
    typeof targetSegmentId === 'string' &&
    targetSegmentId.length > 0 &&
    Object.hasOwn(currentMap, targetSegmentId) &&
    currentMap[targetSegmentId] === 0
  ) {
    return { [targetSegmentId]: 0 };
  }
  return {};
}

/**
 * Determines whether jumping to `focusedSegmentId` will change the rendered transcript layout
 * above that segment (e.g., clearing active filters, shifting the window `startIndex`, or
 * mounting a segment that was outside the current rendered window).
 */
export function willFocusedSegmentLayoutChange(input: {
  readonly isAnyTranscriptFilterActive: boolean;
  readonly currentStartIndex: number;
  readonly nextStartIndex: number;
  readonly focusedSegmentId: string;
  readonly currentWindowItems: readonly SegmentIdLike[];
}): boolean {
  return (
    input.isAnyTranscriptFilterActive ||
    input.nextStartIndex !== input.currentStartIndex ||
    !input.currentWindowItems.some((seg) => seg.id === input.focusedSegmentId)
  );
}

/**
 * Resets cached `focusedSegmentYRef` before jumping to the focused transcript segment.
 * Keeps `currentY` when the rendered transcript layout is not changing; otherwise clears stale
 * pre-filter or pre-window measurements while preserving `0` only for index 0 at `y = 0`.
 */
export function resetFocusedSegmentYForJump(
  currentY: number | null,
  targetIndex: number,
  willLayoutChange: boolean,
): number | null {
  if (!willLayoutChange) {
    return currentY;
  }
  return targetIndex === 0 && currentY === 0 ? 0 : null;
}

/**
 * Resolves the starting second for a relative `-15s`/`+15s` skip matching `audio-player.ts`:
 * returns `0` when the scoped snapshot is `idle` or `error`, otherwise the non-negative `currentSeconds`.
 */
export function resolveSkipBaseSeconds(snapshot: MeetingAudioSnapshot): number {
  if (snapshot.status === 'idle' || snapshot.status === 'error') {
    return 0;
  }
  return Number.isFinite(snapshot.currentSeconds) && snapshot.currentSeconds > 0
    ? snapshot.currentSeconds
    : 0;
}

/**
 * Resolves the transcript scroll plan for manual audio scrubbing (`handleSeekOnly`) or
 * `-15s`/`+15s` skipping (`handleSkipAudioBy`) when `autoFollow` is enabled (including while paused).
 */
export function resolveManualSeekScrollTarget(
  input: ResolveManualSeekScrollTargetInput,
): ManualSeekScrollPlan {
  const {
    autoFollow,
    isAnyTranscriptFilterActive,
    targetSeconds,
    durationSeconds,
    segments,
    windowItems,
  } = input;

  if (!autoFollow || isAnyTranscriptFilterActive || !Number.isFinite(targetSeconds) || segments.length === 0) {
    return { kind: 'noop' };
  }

  const clamped = clampAudioSeconds(targetSeconds, durationSeconds);
  const targetIndex = findNearestTranscriptSegmentIndex(segments, clamped);
  const targetSeg = targetIndex >= 0 ? segments[targetIndex] : undefined;
  if (!targetSeg) {
    return { kind: 'noop' };
  }

  const inWindow = windowItems.some((seg) => seg.id === targetSeg.id);
  if (!inWindow) {
    return {
      kind: 'shift-window',
      segmentId: targetSeg.id,
      targetIndex,
      resetExtraWindow: true,
    };
  }

  return {
    kind: 'scroll-in-window',
    segmentId: targetSeg.id,
    targetIndex,
  };
}
