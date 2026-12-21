// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for mobile meetings playback-sync helpers (issue #10797):
// 1. scopeAudioSnapshotForMeeting: empty/invisible ID fail-closed isolation, mixed-case UUID matching,
//    valid-reference preservation, playback rate validation, and corrupted numeric/status sanitization.
// 2. planAutoFollowScroll: runtime trigger whitelist, blank/invisible activeSegmentId & unsafe index rejection,
//    nullish/malformed array resilience, and trimmed/case-normalized UUID matching.
// 3. resetSegmentYMapForJump: nullish/non-object map resilience, prototype-key rejection without pollution,
//    blank/invisible ID rejection, and -0/corrupted coordinate filtering.
// 4. resetFocusedSegmentYForJump & willFocusedSegmentLayoutChange: non-finite/negative/-0 Y coordinate sanitization
//    even when layout is unchanged, and fail-safe true on invalid indices/IDs/arrays.
// 5. resolveSkipBaseSeconds & resolveManualSeekScrollTarget: duration/overshoot clamping, fail-closed unknown status,
//    blank/invisible segment ID rejection, and malformed segments/windowItems resilience.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PLAYBACK_RATE,
  type MeetingAudioErrorReason,
  type MeetingAudioSnapshot,
  type MeetingAudioStatus,
  type MeetingPlaybackRate,
} from '../src/platform/audio-player.ts';
import {
  MAX_PLAYBACK_SYNC_SECONDS,
  planAutoFollowScroll,
  resetFocusedSegmentYForJump,
  resetSegmentYMapForJump,
  resolveManualSeekScrollTarget,
  resolveSkipBaseSeconds,
  scopeAudioSnapshotForMeeting,
  willFocusedSegmentLayoutChange,
  type AutoFollowTrigger,
  type SegmentIdLike,
} from '../src/screens/meetings/playback-sync.ts';

const MEETING_A_LOWER = '00000000-0000-4000-8000-000000000a01';
const MEETING_A_UPPER = '00000000-0000-4000-8000-000000000A01';
const MEETING_B_LOWER = '00000000-0000-4000-8000-000000000b02';

const INVISIBLE_IDS = [
  '',
  '   ',
  '\t\n\r',
  '\u200b',
  '\ufeff',
  '\u200b \u200c \u200d \u2060',
  '\u3164',
  '\u2800',
  '\u202e\u202c',
  '\u0000\u001f',
  '\ud800',
  '\udc00',
  '\udb40\udc01',
] as const;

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
    meetingId: MEETING_A_LOWER,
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

describe('Requirement 1: scopeAudioSnapshotForMeeting hardening (#10797)', () => {
  it('fails closed to idle when meetingId is empty, whitespace, invisible, or non-string, even if snapshot.meetingId is also blank', () => {
    for (const blankId of INVISIBLE_IDS) {
      const leakingSnapshot = makeSnapshot({
        meetingId: blankId,
        status: 'playing',
        currentSeconds: 240,
        durationSeconds: 600,
        rate: 1.25,
        isBuffering: true,
        didJustFinish: true,
        errorReason: 'rate-limited',
        retryAfterSeconds: 30,
      });

      expect(scopeAudioSnapshotForMeeting(leakingSnapshot, blankId), `blankId=${JSON.stringify(blankId)}`).toEqual({
        status: 'idle',
        meetingId: null,
        currentSeconds: 0,
        durationSeconds: 0,
        rate: 1.25,
        isBuffering: false,
        didJustFinish: false,
        errorReason: null,
        retryAfterSeconds: null,
      });
    }

    const activeA = makeSnapshot({ status: 'playing', currentSeconds: 99, rate: 2 });
    expect(scopeAudioSnapshotForMeeting(activeA, null as unknown as string)).toEqual({
      status: 'idle',
      meetingId: null,
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 2,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });

    // Nullish snapshot fails closed cleanly without throwing.
    expect(scopeAudioSnapshotForMeeting(null as unknown as MeetingAudioSnapshot, MEETING_B_LOWER)).toEqual({
      status: 'idle',
      meetingId: MEETING_B_LOWER,
      currentSeconds: 0,
      durationSeconds: 0,
      rate: DEFAULT_PLAYBACK_RATE,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });
  });

  it('matches mixed-case and trimmed meeting IDs while preserving reference identity for already-valid verbatim snapshots', () => {
    const validSnap = makeSnapshot({
      meetingId: MEETING_A_LOWER,
      status: 'playing',
      currentSeconds: 42,
      durationSeconds: 600,
      rate: 1.5,
    });
    expect(scopeAudioSnapshotForMeeting(validSnap, MEETING_A_LOWER)).toBe(validSnap);

    // Mixed-case UUID matches without dropping active playback and normalizes meetingId.
    const upperSnap = makeSnapshot({
      meetingId: `  ${MEETING_A_UPPER}\u200b `,
      status: 'playing',
      currentSeconds: 75,
      durationSeconds: 600,
      rate: 1.25,
    });
    const scoped = scopeAudioSnapshotForMeeting(upperSnap, MEETING_A_LOWER);
    expect(scoped).toEqual({
      status: 'playing',
      meetingId: MEETING_A_LOWER,
      currentSeconds: 75,
      durationSeconds: 600,
      rate: 1.25,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });

    // Different meeting still isolates cleanly and trims meetingId.
    const isolated = scopeAudioSnapshotForMeeting(validSnap, `  ${MEETING_B_LOWER}  `);
    expect(isolated.status).toBe('idle');
    expect(isolated.meetingId).toBe(MEETING_B_LOWER);
    expect(isolated.currentSeconds).toBe(0);
    expect(isolated.rate).toBe(1.5);

    // Non-UUID meeting IDs stay case-sensitive so distinct non-UUID IDs never alias.
    const customIdSnap = makeSnapshot({
      meetingId: 'Meeting-Alpha',
      status: 'playing',
      currentSeconds: 30,
      durationSeconds: 300,
    });
    const caseMismatchNonUuid = scopeAudioSnapshotForMeeting(customIdSnap, 'meeting-alpha');
    expect(caseMismatchNonUuid.status).toBe('idle');
    expect(caseMismatchNonUuid.meetingId).toBe('meeting-alpha');
    expect(caseMismatchNonUuid.currentSeconds).toBe(0);
  });

  it('validates rate against MEETING_PLAYBACK_RATES and sanitizes corrupted timestamps, retryAfterSeconds, and status', () => {
    for (const badRate of [0, -1, 0.5, 3, Number.NaN, Number.POSITIVE_INFINITY, '1.5' as unknown as number]) {
      const badMatch = makeSnapshot({
        meetingId: MEETING_A_LOWER,
        rate: badRate as MeetingPlaybackRate,
      });
      const scopedMatch = scopeAudioSnapshotForMeeting(badMatch, MEETING_A_LOWER);
      expect(scopedMatch.rate, `match badRate=${String(badRate)}`).toBe(DEFAULT_PLAYBACK_RATE);

      const scopedMismatch = scopeAudioSnapshotForMeeting(badMatch, MEETING_B_LOWER);
      expect(scopedMismatch.rate, `mismatch badRate=${String(badRate)}`).toBe(DEFAULT_PLAYBACK_RATE);
    }

    const corruptedMetrics = makeSnapshot({
      meetingId: MEETING_A_LOWER,
      status: 'playing',
      currentSeconds: Number.NaN,
      durationSeconds: Number.NEGATIVE_INFINITY,
      retryAfterSeconds: -12,
      isBuffering: 'yes' as unknown as boolean,
      didJustFinish: 1 as unknown as boolean,
      errorReason: 'unknown-error' as unknown as MeetingAudioErrorReason,
    });
    expect(scopeAudioSnapshotForMeeting(corruptedMetrics, MEETING_A_LOWER)).toEqual({
      status: 'playing',
      meetingId: MEETING_A_LOWER,
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 1.5,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });

    // Negative zero is normalized to +0 and does not return the corrupted reference.
    const negZeroSnap = makeSnapshot({
      meetingId: MEETING_A_LOWER,
      currentSeconds: -0,
      durationSeconds: -0,
      retryAfterSeconds: 0,
    });
    const sanitizedNegZero = scopeAudioSnapshotForMeeting(negZeroSnap, MEETING_A_LOWER);
    expect(sanitizedNegZero).not.toBe(negZeroSnap);
    expect(Object.is(sanitizedNegZero.currentSeconds, 0)).toBe(true);
    expect(Object.is(sanitizedNegZero.durationSeconds, 0)).toBe(true);
    expect(sanitizedNegZero.retryAfterSeconds).toBeNull();

    // Overshoot currentSeconds clamps to durationSeconds and caps absurd finite durations.
    const overshootSnap = makeSnapshot({
      meetingId: MEETING_A_LOWER,
      currentSeconds: 950,
      durationSeconds: 600,
      retryAfterSeconds: Number.POSITIVE_INFINITY,
    });
    const sanitizedOvershoot = scopeAudioSnapshotForMeeting(overshootSnap, MEETING_A_LOWER);
    expect(sanitizedOvershoot.currentSeconds).toBe(600);
    expect(sanitizedOvershoot.durationSeconds).toBe(600);
    expect(sanitizedOvershoot.retryAfterSeconds).toBeNull();

    const absurdSnap = makeSnapshot({
      meetingId: MEETING_A_LOWER,
      currentSeconds: 1e12,
      durationSeconds: 1e12,
      retryAfterSeconds: 1e9,
    });
    const sanitizedAbsurd = scopeAudioSnapshotForMeeting(absurdSnap, MEETING_A_LOWER);
    expect(sanitizedAbsurd.currentSeconds).toBe(MAX_PLAYBACK_SYNC_SECONDS);
    expect(sanitizedAbsurd.durationSeconds).toBe(MAX_PLAYBACK_SYNC_SECONDS);
    expect(sanitizedAbsurd.retryAfterSeconds).toBe(MAX_PLAYBACK_SYNC_SECONDS);

    // Unrecognized runtime status fails closed to idle.
    const badStatusSnap = makeSnapshot({
      meetingId: MEETING_A_LOWER,
      status: 'corrupted-status' as unknown as MeetingAudioStatus,
      currentSeconds: 50,
      durationSeconds: 200,
    });
    expect(scopeAudioSnapshotForMeeting(badStatusSnap, MEETING_A_LOWER)).toEqual({
      status: 'idle',
      meetingId: MEETING_A_LOWER,
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 1.5,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });
  });
});

describe('Requirement 2: planAutoFollowScroll hardening (#10797)', () => {
  const allSegments = makeSegments(20);

  it('rejects unknown triggers, nullish input, invisible activeSegmentId, and unsafe activeSegmentIndex', () => {
    expect(planAutoFollowScroll(null as unknown as Parameters<typeof planAutoFollowScroll>[0])).toEqual({
      kind: 'noop',
    });

    for (const badTrigger of ['scroll', 'manual', '', null, undefined, 123]) {
      expect(
        planAutoFollowScroll({
          trigger: badTrigger as unknown as AutoFollowTrigger,
          autoFollow: true,
          audioStatus: 'playing',
          activeSegmentId: allSegments[2]!.id,
          activeSegmentIndex: 2,
          isAnyTranscriptFilterActive: false,
          filteredSegments: allSegments,
          windowItems: allSegments,
          lastAutoScrolledSegmentId: null,
        }),
        `trigger=${String(badTrigger)}`,
      ).toEqual({ kind: 'noop' });
    }

    for (const blankId of INVISIBLE_IDS) {
      expect(
        planAutoFollowScroll({
          trigger: 'toggle-on',
          autoFollow: true,
          audioStatus: 'playing',
          activeSegmentId: blankId,
          activeSegmentIndex: 0,
          isAnyTranscriptFilterActive: false,
          filteredSegments: allSegments,
          windowItems: allSegments,
          lastAutoScrolledSegmentId: null,
        }),
        `activeSegmentId=${JSON.stringify(blankId)}`,
      ).toEqual({ kind: 'noop' });
    }

    for (const badIndex of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER - 1,
      '2' as unknown as number,
    ]) {
      expect(
        planAutoFollowScroll({
          trigger: 'toggle-on',
          autoFollow: true,
          audioStatus: 'playing',
          activeSegmentId: allSegments[2]!.id,
          activeSegmentIndex: badIndex,
          isAnyTranscriptFilterActive: false,
          filteredSegments: allSegments,
          windowItems: allSegments,
          lastAutoScrolledSegmentId: null,
        }),
        `activeSegmentIndex=${String(badIndex)}`,
      ).toEqual({ kind: 'noop' });
    }

    // Non-boolean isAnyTranscriptFilterActive and prototype keys fail closed to noop.
    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: allSegments[2]!.id,
        activeSegmentIndex: 2,
        isAnyTranscriptFilterActive: undefined as unknown as boolean,
        filteredSegments: allSegments,
        windowItems: allSegments,
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({ kind: 'noop' });

    for (const protoKey of ['__proto__', 'constructor', 'prototype', ' __proto__ ', '\u200bconstructor']) {
      expect(
        planAutoFollowScroll({
          trigger: 'toggle-on',
          autoFollow: true,
          audioStatus: 'playing',
          activeSegmentId: protoKey,
          activeSegmentIndex: 0,
          isAnyTranscriptFilterActive: false,
          filteredSegments: allSegments,
          windowItems: allSegments,
          lastAutoScrolledSegmentId: null,
        }),
        `protoKey=${JSON.stringify(protoKey)}`,
      ).toEqual({ kind: 'noop' });
    }

    // -0 activeSegmentIndex normalizes cleanly to +0 in shift-window plan.
    const negZeroPlan = planAutoFollowScroll({
      trigger: 'toggle-on',
      autoFollow: true,
      audioStatus: 'paused',
      activeSegmentId: allSegments[0]!.id,
      activeSegmentIndex: -0,
      isAnyTranscriptFilterActive: false,
      filteredSegments: allSegments,
      windowItems: [],
      lastAutoScrolledSegmentId: null,
    });
    expect(negZeroPlan).toEqual({
      kind: 'shift-window',
      segmentId: allSegments[0]!.id,
      targetIndex: 0,
      clearFilters: false,
      resetExtraWindow: true,
    });
    if (negZeroPlan.kind === 'shift-window') {
      expect(Object.is(negZeroPlan.targetIndex, 0)).toBe(true);
    }
  });

  it('guards nullish/non-array lists and malformed entries while matching mixed-case UUIDs cleanly', () => {
    const seg5 = allSegments[5]!;
    const seg10 = allSegments[10]!;
    const seg5Upper = seg5.id.toUpperCase();
    const seg10Upper = seg10.id.toUpperCase();

    // Nullish filteredSegments / windowItems never throw and preserve caller's raw activeSegmentId.
    const paddedSeg5Upper = `  ${seg5Upper}  `;
    expect(
      planAutoFollowScroll({
        trigger: 'toggle-on',
        autoFollow: true,
        audioStatus: 'paused',
        activeSegmentId: paddedSeg5Upper,
        activeSegmentIndex: 5,
        isAnyTranscriptFilterActive: true,
        filteredSegments: null as unknown as readonly SegmentIdLike[],
        windowItems: undefined as unknown as readonly SegmentIdLike[],
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({
      kind: 'shift-window',
      segmentId: paddedSeg5Upper,
      targetIndex: 5,
      clearFilters: true,
      resetExtraWindow: true,
    });

    // Malformed entries in windowItems / filteredSegments are skipped safely, mixed-case UUIDs match,
    // and the matched window entry's raw id is returned so segmentYMapRef lookups always hit.
    const rawWindowSeg5Id = `  ${seg5Upper}\u200b`;
    const messyWindow = [
      null,
      undefined,
      'bad',
      { id: '' },
      { id: '\u200b' },
      { id: rawWindowSeg5Id },
    ] as unknown as readonly SegmentIdLike[];

    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: seg5.id,
        activeSegmentIndex: 5,
        isAnyTranscriptFilterActive: false,
        filteredSegments: messyWindow,
        windowItems: messyWindow,
        lastAutoScrolledSegmentId: null,
      }),
    ).toEqual({
      kind: 'scroll-in-window',
      segmentId: rawWindowSeg5Id,
    });

    // Mixed-case lastAutoScrolledSegmentId prevents duplicate playback scroll.
    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: seg5.id,
        activeSegmentIndex: 5,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: messyWindow,
        lastAutoScrolledSegmentId: ` ${seg5Upper} `,
      }),
    ).toEqual({ kind: 'noop' });

    // Mixed-case pendingJumpSegmentId / windowAnchorSegmentId suppresses stale passive playback tick.
    expect(
      planAutoFollowScroll({
        trigger: 'playback',
        autoFollow: true,
        audioStatus: 'playing',
        activeSegmentId: seg5.id,
        activeSegmentIndex: 5,
        isAnyTranscriptFilterActive: false,
        filteredSegments: allSegments,
        windowItems: allSegments.slice(10),
        lastAutoScrolledSegmentId: null,
        pendingJumpSegmentId: seg10Upper,
        windowAnchorSegmentId: ` ${seg10.id} `,
      }),
    ).toEqual({ kind: 'noop' });
  });
});

describe('Requirement 3: resetSegmentYMapForJump hardening (#10797)', () => {
  const seg0Lower = '00000000-0000-4000-8000-00000000000a';
  const seg0Upper = '00000000-0000-4000-8000-00000000000A';

  it('guards nullish, primitive, and array currentMap without throwing TypeError', () => {
    for (const badMap of [null, undefined, 'not-an-object', 42, [0]]) {
      expect(
        resetSegmentYMapForJump(badMap as unknown as Record<string, number>, seg0Lower, 0),
        `badMap=${String(badMap)}`,
      ).toEqual({});
    }
  });

  it('rejects invisible IDs and dangerous prototype keys without prototype pollution', () => {
    const poisonedOwnMap: Record<string, number> = Object.create(null) as Record<string, number>;
    poisonedOwnMap['__proto__'] = 0;
    poisonedOwnMap['constructor'] = 0;
    poisonedOwnMap['prototype'] = 0;
    poisonedOwnMap[seg0Lower] = 0;

    for (const dangerousKey of [
      '__proto__',
      ' __proto__ ',
      '\u200b__proto__',
      'constructor',
      ' constructor ',
      'prototype',
      '\ufeffprototype',
    ]) {
      const result = resetSegmentYMapForJump(poisonedOwnMap, dangerousKey, 0);
      expect(result, `dangerousKey=${JSON.stringify(dangerousKey)}`).toEqual({});
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(Object.keys(result)).toEqual([]);
      expect(Object.hasOwn(result, dangerousKey)).toBe(false);
    }

    for (const blankId of INVISIBLE_IDS) {
      expect(resetSegmentYMapForJump(poisonedOwnMap, blankId, 0)).toEqual({});
    }

    // Valid key inside null-prototype map is preserved cleanly under its original map key.
    const preservedFromNullProto = resetSegmentYMapForJump(poisonedOwnMap, seg0Upper, 0);
    expect(preservedFromNullProto).toEqual({ [seg0Lower]: 0 });
    expect(Object.getPrototypeOf(preservedFromNullProto)).toBe(Object.prototype);
    expect(Object.hasOwn(preservedFromNullProto, seg0Lower)).toBe(true);
    expect(Object.is(preservedFromNullProto[seg0Lower], 0)).toBe(true);

    // Uppercase or padded key stored by onLayout keeps its exact original key (never rewritten).
    const upperStoredMap: Record<string, number> = { [seg0Upper]: 0 };
    expect(resetSegmentYMapForJump(upperStoredMap, seg0Lower, 0)).toEqual({ [seg0Upper]: 0 });
    const paddedKey = `  ${seg0Upper}  `;
    const paddedStoredMap: Record<string, number> = { [paddedKey]: 0 };
    expect(resetSegmentYMapForJump(paddedStoredMap, seg0Lower, 0)).toEqual({ [paddedKey]: 0 });
    expect(resetSegmentYMapForJump(paddedStoredMap, paddedKey, 0)).toEqual({ [paddedKey]: 0 });
  });

  it('rejects -0 and non-zero/non-finite cached Y values at index 0', () => {
    for (const badY of [-0, -1, Number.NaN, Number.POSITIVE_INFINITY, 12]) {
      expect(resetSegmentYMapForJump({ [seg0Lower]: badY }, seg0Lower, 0)).toEqual({});
    }
  });
});

describe('Requirement 4: resetFocusedSegmentYForJump & willFocusedSegmentLayoutChange hardening (#10797)', () => {
  const shortSegments = makeSegments(8);

  it('sanitizes NaN, Infinity, -Infinity, negative, and -0 currentY even when willLayoutChange is false', () => {
    for (const badY of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0.001,
      -120,
      null,
      undefined as unknown as number | null,
      '100' as unknown as number | null,
    ]) {
      expect(resetFocusedSegmentYForJump(badY, 0, false), `badY=${String(badY)}`).toBeNull();
      expect(resetFocusedSegmentYForJump(badY, 0, true), `badY layoutChange=${String(badY)}`).toBeNull();
    }

    // -0 is normalized to +0 when valid, and cleared when layout changes for non-zero index.
    const unchangedNegZero = resetFocusedSegmentYForJump(-0, 5, false);
    expect(Object.is(unchangedNegZero, 0)).toBe(true);

    const changedIndex0NegZero = resetFocusedSegmentYForJump(-0, 0, true);
    expect(Object.is(changedIndex0NegZero, 0)).toBe(true);

    expect(resetFocusedSegmentYForJump(-0, 5, true)).toBeNull();

    // Non-boolean willLayoutChange fails safe (treats layout as changing).
    expect(resetFocusedSegmentYForJump(240, 3, undefined as unknown as boolean)).toBeNull();
    expect(resetFocusedSegmentYForJump(0, 0, undefined as unknown as boolean)).toBe(0);
  });

  it('fails safe (true) in willFocusedSegmentLayoutChange on invalid indices, blank IDs, or non-array window items', () => {
    const validId = shortSegments[2]!.id;

    expect(
      willFocusedSegmentLayoutChange(null as unknown as Parameters<typeof willFocusedSegmentLayoutChange>[0]),
    ).toBe(true);

    for (const badIndex of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '0' as unknown as number,
    ]) {
      expect(
        willFocusedSegmentLayoutChange({
          isAnyTranscriptFilterActive: false,
          currentStartIndex: badIndex,
          nextStartIndex: badIndex,
          focusedSegmentId: validId,
          currentWindowItems: shortSegments,
        }),
        `badIndex=${String(badIndex)}`,
      ).toBe(true);
    }

    for (const blankId of INVISIBLE_IDS) {
      expect(
        willFocusedSegmentLayoutChange({
          isAnyTranscriptFilterActive: false,
          currentStartIndex: 0,
          nextStartIndex: 0,
          focusedSegmentId: blankId,
          currentWindowItems: shortSegments,
        }),
        `focusedSegmentId=${JSON.stringify(blankId)}`,
      ).toBe(true);
    }

    expect(
      willFocusedSegmentLayoutChange({
        isAnyTranscriptFilterActive: false,
        currentStartIndex: 0,
        nextStartIndex: 0,
        focusedSegmentId: validId,
        currentWindowItems: null as unknown as readonly SegmentIdLike[],
      }),
    ).toBe(true);

    // Mixed-case UUID with malformed sibling entries matches cleanly -> false (no layout change).
    const messyWindow = [null, undefined, { id: '' }, { id: ` ${validId.toUpperCase()} ` }] as unknown as readonly SegmentIdLike[];
    expect(
      willFocusedSegmentLayoutChange({
        isAnyTranscriptFilterActive: false,
        currentStartIndex: 0,
        nextStartIndex: 0,
        focusedSegmentId: validId,
        currentWindowItems: messyWindow,
      }),
    ).toBe(false);
  });
});

describe('Requirement 5: resolveSkipBaseSeconds & resolveManualSeekScrollTarget hardening (#10797)', () => {
  const allSegments = makeSegments(30);

  it('clamps resolveSkipBaseSeconds to durationSeconds, caps absurd finite overshoot, and fails closed on unknown status', () => {
    expect(resolveSkipBaseSeconds(null as unknown as MeetingAudioSnapshot)).toBe(0);

    // Clamps currentSeconds to positive finite durationSeconds.
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'playing', currentSeconds: 900, durationSeconds: 600 }))).toBe(
      600,
    );

    // Caps absurd finite overshoot even when durationSeconds is 0, missing, or absurdly large.
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'playing', currentSeconds: 1e12, durationSeconds: 0 }))).toBe(
      MAX_PLAYBACK_SYNC_SECONDS,
    );
    expect(
      resolveSkipBaseSeconds(makeSnapshot({ status: 'paused', currentSeconds: Number.MAX_VALUE, durationSeconds: 1e9 })),
    ).toBe(MAX_PLAYBACK_SYNC_SECONDS);

    // Supports 'loading' active state and sanitizes NaN / Infinity / -0 to +0.
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'loading', currentSeconds: 30, durationSeconds: 120 }))).toBe(
      30,
    );
    expect(Object.is(resolveSkipBaseSeconds(makeSnapshot({ status: 'playing', currentSeconds: -0 })), 0)).toBe(true);
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'playing', currentSeconds: Number.NaN }))).toBe(0);
    expect(resolveSkipBaseSeconds(makeSnapshot({ status: 'playing', currentSeconds: Number.POSITIVE_INFINITY }))).toBe(0);

    // Unrecognized runtime statuses fail closed to 0.
    for (const unknownStatus of ['stopped', 'buffering', '', null, undefined]) {
      expect(
        resolveSkipBaseSeconds(
          makeSnapshot({
            status: unknownStatus as unknown as MeetingAudioStatus,
            currentSeconds: 120,
            durationSeconds: 600,
          }),
        ),
        `status=${String(unknownStatus)}`,
      ).toBe(0);
    }
  });

  it('caps absurd targetSeconds without duration, rejects blank/invisible segment IDs, and guards malformed arrays', () => {
    expect(
      resolveManualSeekScrollTarget(null as unknown as Parameters<typeof resolveManualSeekScrollTarget>[0]),
    ).toEqual({ kind: 'noop' });

    // Absurd finite targetSeconds with missing/0/invalid/absurd durationSeconds is capped at
    // MAX_PLAYBACK_SYNC_SECONDS (86_400), so seeking to 1_000_005 lands on the in-bounds segment at
    // [86_390, 86_400] instead of an out-of-bounds segment at [1_000_000, 1_000_010].
    const segmentsWithBound = [
      { id: allSegments[0]!.id, startSeconds: 86_390, endSeconds: 86_400 },
      { id: allSegments[1]!.id, startSeconds: 1_000_000, endSeconds: 1_000_010 },
    ];
    for (const badOrMissingDuration of [0, null, undefined, -10, Number.NaN, Number.POSITIVE_INFINITY, 1e9]) {
      const plan = resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 1_000_005,
        durationSeconds: badOrMissingDuration,
        segments: segmentsWithBound,
        windowItems: segmentsWithBound,
      });
      expect(plan, `duration=${String(badOrMissingDuration)}`).toEqual({
        kind: 'scroll-in-window',
        segmentId: allSegments[0]!.id,
        targetIndex: 0,
      });
    }

    // Rejects blank / invisible targetSeg.id.
    for (const blankId of INVISIBLE_IDS) {
      expect(
        resolveManualSeekScrollTarget({
          autoFollow: true,
          isAnyTranscriptFilterActive: false,
          targetSeconds: 5,
          durationSeconds: 100,
          segments: [{ id: blankId, startSeconds: 0, endSeconds: 10 }],
          windowItems: [{ id: blankId }],
        }),
        `blankId=${JSON.stringify(blankId)}`,
      ).toEqual({ kind: 'noop' });
    }

    // Guards non-array segments and malformed entries in both segments and windowItems without throwing,
    // preserving the original index in segments and matching mixed-case UUIDs.
    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 25,
        durationSeconds: 300,
        segments: null as unknown as typeof allSegments,
        windowItems: [],
      }),
    ).toEqual({ kind: 'noop' });

    const seg2 = allSegments[2]!;
    const rawPaddedSeg2Upper = `  ${seg2.id.toUpperCase()}  `;
    const messySegments = [
      null,
      undefined,
      { id: rawPaddedSeg2Upper, startSeconds: 20, endSeconds: 28 },
      'corrupted',
    ] as unknown as typeof allSegments;
    const messyWindow = [null, { id: '' }, { id: seg2.id }] as unknown as readonly SegmentIdLike[];

    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 25,
        durationSeconds: 300,
        segments: messySegments,
        windowItems: messyWindow,
      }),
    ).toEqual({
      kind: 'scroll-in-window',
      segmentId: seg2.id,
      targetIndex: 2,
    });

    // Non-array windowItems falls back safely to shift-window preserving the raw segment id.
    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 25,
        durationSeconds: 300,
        segments: messySegments,
        windowItems: null as unknown as readonly SegmentIdLike[],
      }),
    ).toEqual({
      kind: 'shift-window',
      segmentId: rawPaddedSeg2Upper,
      targetIndex: 2,
      resetExtraWindow: true,
    });

    // Sparse segments array with holes never throws and preserves original index.
    const sparseSegments: Array<typeof seg2> = [];
    sparseSegments[2] = seg2;
    expect(
      resolveManualSeekScrollTarget({
        autoFollow: true,
        isAnyTranscriptFilterActive: false,
        targetSeconds: 25,
        durationSeconds: 300,
        segments: sparseSegments,
        windowItems: [seg2],
      }),
    ).toEqual({
      kind: 'scroll-in-window',
      segmentId: seg2.id,
      targetIndex: 2,
    });

    // Prototype keys as targetSeg.id are rejected cleanly.
    for (const protoKey of ['__proto__', 'constructor', 'prototype']) {
      expect(
        resolveManualSeekScrollTarget({
          autoFollow: true,
          isAnyTranscriptFilterActive: false,
          targetSeconds: 5,
          durationSeconds: 100,
          segments: [{ id: protoKey, startSeconds: 0, endSeconds: 10 }],
          windowItems: [{ id: protoKey }],
        }),
        `seek protoKey=${protoKey}`,
      ).toEqual({ kind: 'noop' });
    }
  });
});

describe('Mobile hygiene and SPDX compliance (#10797)', () => {
  it('keeps playback-sync.ts and its hardening test file free of em/en dashes, console calls, and kernel-contract imports', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const src = readFileSync(join(mobileRoot, 'src', 'screens', 'meetings', 'playback-sync.ts'), 'utf8');
    const testSrc = readFileSync(join(mobileRoot, 'test', 'meetings-playback-sync-hardening.test.ts'), 'utf8');

    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(testSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/[\u2014\u2013]/);
    expect(testSrc).not.toMatch(/[\u2014\u2013]/);
    expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(src).not.toContain('@ludy/kernel-contract');
  });
});
