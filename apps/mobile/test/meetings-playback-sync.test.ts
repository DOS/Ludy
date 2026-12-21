// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for mobile meetings playback-to-transcript synchronization fixes (issue #9959):
// meeting-scoped audio snapshots, auto-follow across windows and active filters, segment-0 layout
// preservation on filter-clearing jumps, paused scrub/skip follow, and focused-segment Y reset.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MeetingAudioSnapshot } from '../src/platform/audio-player.ts';
import {
  planAutoFollowScroll,
  resetFocusedSegmentYForJump,
  resetSegmentYMapForJump,
  resolveManualSeekScrollTarget,
  resolveSkipBaseSeconds,
  scopeAudioSnapshotForMeeting,
  willFocusedSegmentLayoutChange,
} from '../src/screens/meetings/playback-sync.ts';

const MEETING_A = '00000000-0000-4000-8000-000000000a01';
const MEETING_B = '00000000-0000-4000-8000-000000000b02';

function makeSegments(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    startSeconds: idx * 10,
    endSeconds: idx * 10 + 8,
  }));
}

function makeSnapshot(overrides: Partial<MeetingAudioSnapshot> = {}): MeetingAudioSnapshot {
  return {
    status: 'playing',
    meetingId: MEETING_A,
    currentSeconds: 125,
    durationSeconds: 600,
    rate: 1.5,
    isBuffering: false,
    didJustFinish: false,
    errorReason: null,
    retryAfterSeconds: null,
    ...overrides,
  };
}

describe('scopeAudioSnapshotForMeeting (#9959)', () => {
  it('returns the same snapshot reference when meetingId matches', () => {
    const snap = makeSnapshot({ meetingId: MEETING_A, status: 'playing', currentSeconds: 42 });
    expect(scopeAudioSnapshotForMeeting(snap, MEETING_A)).toBe(snap);
  });

  it('returns an idle snapshot preserving rate when switching from playing Meeting A to Meeting B', () => {
    const playingA = makeSnapshot({
      meetingId: MEETING_A,
      status: 'playing',
      currentSeconds: 185,
      durationSeconds: 900,
      rate: 1.5,
      isBuffering: true,
      didJustFinish: true,
    });

    expect(scopeAudioSnapshotForMeeting(playingA, MEETING_B)).toEqual({
      status: 'idle',
      meetingId: MEETING_B,
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 1.5,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });
  });

  it('clears permanent or retryable errors from Meeting A when rendering Meeting B', () => {
    const expiredA = makeSnapshot({
      meetingId: MEETING_A,
      status: 'error',
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 1.25,
      errorReason: 'audio-expired',
      retryAfterSeconds: null,
    });
    const rateLimitedA = makeSnapshot({
      meetingId: MEETING_A,
      status: 'error',
      currentSeconds: 30,
      durationSeconds: 300,
      rate: 2,
      errorReason: 'rate-limited',
      retryAfterSeconds: 45,
    });

    expect(scopeAudioSnapshotForMeeting(expiredA, MEETING_B)).toEqual({
      status: 'idle',
      meetingId: MEETING_B,
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 1.25,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });
    expect(scopeAudioSnapshotForMeeting(rateLimitedA, MEETING_B)).toEqual({
      status: 'idle',
      meetingId: MEETING_B,
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 2,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });
  });

  it('scopes an initial null-meeting idle snapshot while preserving user-selected rate', () => {
    const initialIdle = makeSnapshot({
      meetingId: null,
      status: 'idle',
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 2,
    });
    expect(scopeAudioSnapshotForMeeting(initialIdle, MEETING_B)).toEqual({
      status: 'idle',
      meetingId: MEETING_B,
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 2,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });
  });
});

describe('planAutoFollowScroll (#9959)', () => {
  const allSegments = makeSegments(120);

  it('returns noop when autoFollow is off or active segment is missing', () => {
    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: false,
        audioStatus: 'playing',
        activeSegmentId: allSegments[5]?.id ?? null,
        activeSegmentIndex: 5,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: allSegments.slice(0, 60),
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({ kind: 'noop' });

    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'paused',
        activeSegmentId: null,
        activeSegmentIndex: -1,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: allSegments.slice(0, 60),
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({ kind: 'noop' });

    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'paused',
        activeSegmentId: allSegments[0]?.id ?? null,
        activeSegmentIndex: Number.NaN,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: allSegments.slice(0, 60),
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({ kind: 'noop' });
  });

  it('only auto-scrolls during passive playback when playing and unfiltered', () => {
    const seg10 = allSegments[10]!;
    const seg85 = allSegments[85]!;
    const initialWindow = allSegments.slice(0, 60);

    // Paused or filtered passive tick -> noop.
    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: true,
        audioStatus: 'paused',
        activeSegmentId: seg10.id,
        activeSegmentIndex: 10,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: initialWindow,
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({ kind: 'noop' });

    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: seg10.id,
        activeSegmentIndex: 10,
        isAnyTranscriptFilterActive: true,
        filteredSegments: allSegments.slice(20, 30),
        windowItems: allSegments.slice(20, 30),
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({ kind: 'noop' });

    // In-window playback scrolls once per active segment.
    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: seg10.id,
        activeSegmentIndex: 10,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: initialWindow,
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({ kind: 'scroll-in-window', segmentId: seg10.id });

    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: seg10.id,
        activeSegmentIndex: 10,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: initialWindow,
        lastAutoScrolledSegmentId: seg10.id,
      }),
    ).toEqual({ kind: 'noop' });

    // Crossing window boundary shifts anchor and resets extra window cleanly.
    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: seg85.id,
        activeSegmentIndex: 85,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: initialWindow,
        lastAutoScrolledSegmentId: seg10.id,
      }),
    ).toEqual({
      kind: 'shift-window',
      segmentId: seg85.id,
      targetIndex: 85,
      clearFilters: false,
      resetExtraWindow: true,
    });

    // While an explicit async seekAndPlay jump to seg85 is still pending flush, passive playback
    // still reporting the old activeSegmentId (seg10) does not snap the window back.
    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: seg10.id,
        activeSegmentIndex: 10,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: allSegments.slice(60, 120),
        lastAutoScrolledSegmentId: null,
        pendingJumpSegmentId: seg85.id,
        windowAnchorSegmentId: seg85.id,
      }),
    ).toEqual({ kind: 'noop' });

    // Explicit Follow toggle-on still overrides a pending jump anchor.
    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: seg10.id,
        activeSegmentIndex: 10,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: allSegments.slice(60, 120),
        lastAutoScrolledSegmentId: null,
        pendingJumpSegmentId: seg85.id,
        windowAnchorSegmentId: seg85.id,
      }),
    ).toEqual({
      kind: 'shift-window',
      segmentId: seg10.id,
      targetIndex: 10,
      clearFilters: false,
      resetExtraWindow: true,
    });
  });

  it('shifts window and queues scroll when toggling Follow on while paused or ready', () => {
    const seg90 = allSegments[90]!;
    const seg12 = allSegments[12]!;
    const initialWindow = allSegments.slice(0, 60);

    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'paused',
        activeSegmentId: seg90.id,
        activeSegmentIndex: 90,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: initialWindow,
        lastAutoScrolledSegmentId: seg90.id,
      }),
    ).toEqual({
      kind: 'shift-window',
      segmentId: seg90.id,
      targetIndex: 90,
      clearFilters: false,
      resetExtraWindow: true,
    });

    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'ready',
        activeSegmentId: seg12.id,
        activeSegmentIndex: 12,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: initialWindow,
        lastAutoScrolledSegmentId: seg12.id,
      }),
    ).toEqual({
      kind: 'scroll-in-window',
      segmentId: seg12.id,
    });
  });

  it('clears filters when Follow toggle-on targets a hidden segment without mixing unfiltered and filtered bounds', () => {
    const seg3 = allSegments[3]!;
    // Active filters return 10 later segments (indices 20..29); unfiltered index 3 is numerically < 10
    // but seg3 is actually hidden by the active filters!
    const filteredHidingSeg3 = allSegments.slice(20, 30);

    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'paused',
        activeSegmentId: seg3.id,
        activeSegmentIndex: 3,
        isAnyTranscriptFilterActive: true,
        filteredSegments: filteredHidingSeg3,
        windowItems: filteredHidingSeg3,
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({
      kind: 'shift-window',
      segmentId: seg3.id,
      targetIndex: 3,
      clearFilters: true,
      resetExtraWindow: true,
    });

    // Conversely, when seg95 IS visible in the filtered window (at filtered index 2),
    // do not clear filters or falsely shift just because unfiltered index 95 >= filtered window end.
    const seg95 = allSegments[95]!;
    const filteredContainingSeg95 = [allSegments[10]!, allSegments[50]!, seg95, allSegments[110]!];
    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'paused',
        activeSegmentId: seg95.id,
        activeSegmentIndex: 95,
        isAnyTranscriptFilterActive: true,
        filteredSegments: filteredContainingSeg95,
        windowItems: filteredContainingSeg95,
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({
      kind: 'scroll-in-window',
      segmentId: seg95.id,
    });

    // When activeSegmentId is in a large filtered list but outside its rendered window,
    // shift within the filtered list without clearing filters.
    const largeFiltered = allSegments.slice(20, 110);
    const seg105 = allSegments[105]!;
    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'paused',
        activeSegmentId: seg105.id,
        activeSegmentIndex: 105,
        isAnyTranscriptFilterActive: true,
        filteredSegments: largeFiltered,
        windowItems: largeFiltered.slice(0, 60),
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({
      kind: 'shift-window',
      segmentId: seg105.id,
      targetIndex: 85,
      clearFilters: false,
      resetExtraWindow: true,
    });
  });
});

describe('resetSegmentYMapForJump and resetFocusedSegmentYForJump (#9959)', () => {
  it('preserves segment 0 at y = 0 only for index 0 and strips all stale coordinates', () => {
    const seg0 = '00000000-0000-4000-8000-000000000001';
    const seg5 = '00000000-0000-4000-8000-000000000006';
    const current = { [seg0]: 0, [seg5]: 180 };

    // Index 0 already at y = 0 -> preserved without mutating original map.
    const preserved = resetSegmentYMapForJump(current, seg0, 0);
    expect(preserved).toEqual({ [seg0]: 0 });
    expect(current).toEqual({ [seg0]: 0, [seg5]: 180 });

    // Non-zero index even when laid out at y = 0 under a filter -> cleared.
    expect(resetSegmentYMapForJump({ [seg5]: 0 }, seg5, 5)).toEqual({});

    // Index 0 with non-zero y or missing y -> cleared.
    expect(resetSegmentYMapForJump({ [seg0]: 64 }, seg0, 0)).toEqual({});
    expect(resetSegmentYMapForJump({}, seg0, 0)).toEqual({});

    // Null/empty/prototype keys -> cleared.
    expect(resetSegmentYMapForJump({ [seg0]: 0 }, null, 0)).toEqual({});
    expect(resetSegmentYMapForJump({ [seg0]: 0 }, '', 0)).toEqual({});
    expect(resetSegmentYMapForJump({}, 'toString', 0)).toEqual({});
  });

  it('clears stale focusedSegmentYRef when layout changes while preserving 0 only for index 0 at y = 0', () => {
    expect(resetFocusedSegmentYForJump(240, 12, false)).toBe(240);
    expect(resetFocusedSegmentYForJump(0, 0, true)).toBe(0);
    expect(resetFocusedSegmentYForJump(0, 4, true)).toBeNull();
    expect(resetFocusedSegmentYForJump(120, 0, true)).toBeNull();
    expect(resetFocusedSegmentYForJump(null, 0, true)).toBeNull();
  });

  it('detects whether focused-segment jump actually changes rendered layout', () => {
    const shortSegments = makeSegments(12);
    const focused = shortSegments[3]!;

    // Short meeting where startIndex stays 0 and focused line is already rendered -> no layout change.
    expect(
      willFocusedSegmentLayoutChange({
        isAnyTranscriptFilterActive: false,
        currentStartIndex: 0,
        nextStartIndex: 0,
        focusedSegmentId: focused.id,
        currentWindowItems: shortSegments,
      }),
    ).toBe(false);

    // Clearing active transcript filters always changes layout.
    expect(
      willFocusedSegmentLayoutChange({
        isAnyTranscriptFilterActive: true,
        currentStartIndex: 0,
        nextStartIndex: 0,
        focusedSegmentId: focused.id,
        currentWindowItems: shortSegments,
      }),
    ).toBe(true);

    // Window startIndex shifting changes layout even if focused line was in both windows.
    expect(
      willFocusedSegmentLayoutChange({
        isAnyTranscriptFilterActive: false,
        currentStartIndex: 20,
        nextStartIndex: 0,
        focusedSegmentId: focused.id,
        currentWindowItems: shortSegments,
      }),
    ).toBe(true);

    // Focused line absent from current rendered window changes layout.
    expect(
      willFocusedSegmentLayoutChange({
        isAnyTranscriptFilterActive: false,
        currentStartIndex: 0,
        nextStartIndex: 0,
        focusedSegmentId: focused.id,
        currentWindowItems: shortSegments.slice(5),
      }),
    ).toBe(true);
  });
});

describe('resolveSkipBaseSeconds (#9959)', () => {
  it('returns 0 for idle or error snapshots and preserves non-negative currentSeconds for active states', () => {
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'idle', currentSeconds: 50 }))).toBe(0);
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'error', currentSeconds: 50, errorReason: 'playback-error' }))).toBe(0);
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'paused', currentSeconds: 42 }))).toBe(42);
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'ready', currentSeconds: 15 }))).toBe(15);
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'playing', currentSeconds: 90 }))).toBe(90);
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'paused', currentSeconds: -5 }))).toBe(0);
  });
});

describe('resolveManualSeekScrollTarget (#9959)', () => {
  const allSegments = makeSegments(120);

  it('returns noop when autoFollow is off, filters are active, target is non-finite, or transcript is empty', () => {
    const windowItems = allSegments.slice(0, 60);

    expect(
      resolveManualSeekScrollTarget({
        autoFollow: false,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 45,
        durationSeconds: 1200,
        segments: allSegments,
        windowItems,
      }),
    ).toEqual({ kind: 'noop' });

    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: true,
        targetSeconds: 45,
        durationSeconds: 1200,
        segments: allSegments,
        windowItems,
      }),
    ).toEqual({ kind: 'noop' });

    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: Number.NaN,
        durationSeconds: 1200,
        segments: allSegments,
        windowItems,
      }),
    ).toEqual({ kind: 'noop' });

    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 45,
        durationSeconds: 1200,
        segments: [],
        windowItems: [],
      }),
    ).toEqual({ kind: 'noop' });
  });

  it('resolves in-window scroll and cross-window shift for paused scrub and -15s/+15s skips', () => {
    const initialWindow = allSegments.slice(0, 60);

    // In-window scrub/skip (10s -> 25s hits segment index 2 at [20, 28]).
    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 25,
        durationSeconds: 1200,
        segments: allSegments,
        windowItems: initialWindow,
      }),
    ).toEqual({
      kind: 'scroll-in-window',
      segmentId: allSegments[2]!.id,
      targetIndex: 2,
    });

    // Negative skip clamps to 0s -> segment 0.
    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: -15,
        durationSeconds: 1200,
        segments: allSegments,
        windowItems: initialWindow,
      }),
    ).toEqual({
      kind: 'scroll-in-window',
      segmentId: allSegments[0]!.id,
      targetIndex: 0,
    });

    // Cross-window scrub to 905s (segment index 90, outside 0..59) shifts window cleanly.
    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 905,
        durationSeconds: 1200,
        segments: allSegments,
        windowItems: initialWindow,
      }),
    ).toEqual({
      kind: 'shift-window',
      segmentId: allSegments[90]!.id,
      targetIndex: 90,
      resetExtraWindow: true,
    });

    // Scrub beyond duration clamps to durationSeconds -> nearest segment in late window.
    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 9999,
        durationSeconds: 1195,
        segments: allSegments,
        windowItems: initialWindow,
      }),
    ).toEqual({
      kind: 'shift-window',
      segmentId: allSegments[119]!.id,
      targetIndex: 119,
      resetExtraWindow: true,
    });
  });
});

describe('Mobile meetings playback-sync wiring and hygiene (#9959)', () => {
  const mobileRoot = join(import.meta.dirname, '..');
  const meetingsDir = join(mobileRoot, 'src', 'screens', 'meetings');
  const playbackSyncSrc = readFileSync(join(meetingsDir, 'playback-sync.ts'), 'utf8');
  const detailSrc = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
  const miniPlayerSrc = readFileSync(join(meetingsDir, 'AudioMiniPlayerCard.tsx'), 'utf8');

  it('keeps playback-sync.ts, AudioMiniPlayerCard.tsx, and MeetingDetailScreen.tsx compliant with mobile hygiene rules', () => {
    expect(playbackSyncSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(playbackSyncSrc).not.toMatch(/[\u2014\u2013]/);
    expect(playbackSyncSrc).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    for (const [name, src] of [
      ['playback-sync.ts', playbackSyncSrc],
      ['AudioMiniPlayerCard.tsx', miniPlayerSrc],
      ['MeetingDetailScreen.tsx', detailSrc],
    ] as const) {
      expect(src, name).not.toContain('@ludy/kernel-contract');
    }
  });

  it('wires all four playback-sync helpers across MeetingDetailScreen and AudioMiniPlayerCard', () => {
    // 1. Meeting-scoped audio snapshot in both screen and mini-player.
    expect(detailSrc).toContain('scopeAudioSnapshotForMeeting(rawAudioSnapshot, meetingId)');
    expect(detailSrc).toContain('meetingId={meetingId}');
    expect(miniPlayerSrc).toContain('scopeAudioSnapshotForMeeting(snapshot, meetingId)');

    // 2. Auto-follow planner wired for both passive playback and Follow toggle-on.
    expect(detailSrc).toContain("trigger: 'playback'");
    expect(detailSrc).toContain("trigger: 'toggle-on'");
    expect(detailSrc).toContain('planAutoFollowScroll(');
    expect(detailSrc).toContain('pendingScrollSegmentIdRef.current = plan.segmentId');

    // 3. Consistent resetSegmentYMapForJump across all 4 jump paths + post-render pending flush effect.
    const jumpResetMatches = detailSrc.match(/resetSegmentYMapForJump\(/g) ?? [];
    expect(jumpResetMatches.length).toBeGreaterThanOrEqual(6);
    expect(detailSrc).toContain('const pendingId = pendingScrollSegmentIdRef.current;');
    expect(detailSrc).toContain('if (!transcriptWindow.items.some((seg) => seg.id === pendingId)) return;');

    // 4. Manual scrub/skip follow, pending-jump coordination, and focused-segment Y reset.
    expect(detailSrc).toContain('resolveManualSeekScrollTarget(');
    expect(detailSrc).toContain('applyManualSeekScroll(seconds, effectiveDuration)');
    expect(detailSrc).toContain('applyManualSeekScroll(resolveSkipBaseSeconds(latestSnapshot) + deltaSeconds, effectiveDuration)');
    expect(detailSrc).toContain('scrollOrQueueSegment(');
    expect(detailSrc).toContain('pendingJumpSegmentId: pendingScrollSegmentIdRef.current');
    expect(detailSrc).toContain('willFocusedSegmentLayoutChange(');
    expect(detailSrc).toContain('resetFocusedSegmentYForJump(');
  });
});
