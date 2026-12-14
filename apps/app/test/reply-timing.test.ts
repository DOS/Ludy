// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for coarse draft edit-band classification, timing clamping, sample-size comparison gating,
// and idle-safe active handling time tracking (#7951).
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_DRAFT_OUTCOMES_MIN_SAMPLE,
  CONVERSATION_REPLY_ACTIVE_MS_MAX,
  CONVERSATION_REPLY_ELAPSED_MS_MAX,
  clampReplyTiming,
  classifyDraftEditBand,
  computeDraftOutcomeComparison,
  ratePct,
} from '@ludy/kernel-contract';
import { REPLY_IDLE_CUTOFF_MS, ReplyHandlingTimer, splitDurationMs } from '../src/lib/reply-timing.ts';

describe('classifyDraftEditBand', () => {
  it('classifies zero edits as unchanged, <= 25% as minor_edit, and > 25% as major_edit', () => {
    expect(classifyDraftEditBand(0, 100, 100)).toBe('unchanged');
    expect(classifyDraftEditBand(-5, 100, 100)).toBe('unchanged');
    expect(classifyDraftEditBand(1, 100, 100)).toBe('minor_edit');
    expect(classifyDraftEditBand(25, 100, 100)).toBe('minor_edit');
    expect(classifyDraftEditBand(26, 100, 100)).toBe('major_edit');
    // Uses the larger of draftLength and finalLength as denominator.
    expect(classifyDraftEditBand(25, 40, 100)).toBe('minor_edit');
    expect(classifyDraftEditBand(26, 40, 100)).toBe('major_edit');
    // Guard against zero-length degenerate input.
    expect(classifyDraftEditBand(1, 0, 0)).toBe('major_edit');
  });
});

describe('clampReplyTiming', () => {
  it('bounds activeMs and elapsedMs and enforces activeMs <= elapsedMs', () => {
    expect(clampReplyTiming({})).toEqual({ activeMs: null, elapsedMs: null });
    expect(clampReplyTiming({ activeMs: -10, elapsedMs: -5 })).toEqual({ activeMs: 0, elapsedMs: 0 });
    expect(clampReplyTiming({ activeMs: 90_000, elapsedMs: 30_000 })).toEqual({ activeMs: 30_000, elapsedMs: 30_000 });
    expect(clampReplyTiming({ activeMs: CONVERSATION_REPLY_ACTIVE_MS_MAX + 50_000, elapsedMs: CONVERSATION_REPLY_ELAPSED_MS_MAX + 999 })).toEqual({
      activeMs: CONVERSATION_REPLY_ACTIVE_MS_MAX,
      elapsedMs: CONVERSATION_REPLY_ELAPSED_MS_MAX,
    });
  });
});

describe('computeDraftOutcomeComparison and ratePct', () => {
  const stats = (count: number, medianActiveMs: number | null) => ({
    count,
    medianActiveMs,
    avgActiveMs: medianActiveMs,
    medianElapsedMs: medianActiveMs !== null ? medianActiveMs * 2 : null,
    avgElapsedMs: medianActiveMs !== null ? medianActiveMs * 2 : null,
  });

  it('flags low-sample windows and suppresses net active delta until both groups meet minSampleSize', () => {
    const low = computeDraftOutcomeComparison(stats(CONVERSATION_DRAFT_OUTCOMES_MIN_SAMPLE, 15_000), stats(CONVERSATION_DRAFT_OUTCOMES_MIN_SAMPLE - 1, 30_000));
    expect(low.comparable).toBe(false);
    expect(low.netActiveDeltaMs).toBeNull();
    expect(low.netActiveSavedPct).toBeNull();
  });

  it('computes net active handling time delta and percent saved once both groups meet the threshold', () => {
    const ok = computeDraftOutcomeComparison(stats(12, 18_000), stats(15, 24_000));
    expect(ok.comparable).toBe(true);
    expect(ok.netActiveDeltaMs).toBe(6_000);
    expect(ok.netActiveSavedPct).toBe(25);

    const slower = computeDraftOutcomeComparison(stats(10, 30_000), stats(10, 20_000));
    expect(slower.comparable).toBe(true);
    expect(slower.netActiveDeltaMs).toBe(-10_000);
    expect(slower.netActiveSavedPct).toBe(-50);

    const zeroManual = computeDraftOutcomeComparison(stats(10, 5_000), stats(10, 0));
    expect(zeroManual.comparable).toBe(true);
    expect(zeroManual.netActiveDeltaMs).toBe(-5_000);
    expect(zeroManual.netActiveSavedPct).toBeNull();
  });

  it('computes rounded percentages safely and returns null for zero denominators', () => {
    expect(ratePct(0, 0)).toBeNull();
    expect(ratePct(1, 3)).toBe(33.3);
    expect(ratePct(3, 4)).toBe(75);
  });
});

describe('ReplyHandlingTimer', () => {
  it('excludes hidden tabs, blurred windows, and >60s idle gaps from activeMs while keeping elapsedMs accurate', () => {
    const t0 = 1_000_000;
    const timer = new ReplyHandlingTimer(t0, { visible: true, focused: true });

    // 10s of active editing.
    timer.markActivity(t0 + 10_000);
    // User switches tab for 5 minutes (hidden).
    timer.setVisible(false, t0 + 12_000);
    timer.setVisible(true, t0 + 312_000);
    // User clicks away to another window for 2 minutes (blurred).
    timer.setFocused(false, t0 + 315_000);
    timer.setFocused(true, t0 + 435_000);
    // User leaves the tab open and focused without touching keyboard/mouse for 10 minutes.
    const snap = timer.snapshot(t0 + 1_035_000);

    // Active time = 10s + 2s + 3s + capped 60s before idle cutoff = 75s.
    expect(snap.activeMs).toBe(15_000 + REPLY_IDLE_CUTOFF_MS);
    // Elapsed wall-clock time is the full 1,035 seconds.
    expect(snap.elapsedMs).toBe(1_035_000);
    expect(snap.activeMs).toBeLessThanOrEqual(snap.elapsedMs);
  });

  it('caps activeMs at 30 minutes even across sustained long editing and resets cleanly', () => {
    const t0 = 5_000_000;
    const timer = new ReplyHandlingTimer(t0, { visible: true, focused: true });
    let now = t0;
    for (let i = 0; i < 45; i++) {
      now += 50_000;
      timer.markActivity(now);
    }
    const snap = timer.snapshot(now);
    expect(snap.activeMs).toBe(CONVERSATION_REPLY_ACTIVE_MS_MAX);
    expect(snap.elapsedMs).toBe(45 * 50_000);

    timer.reset(now + 1_000);
    expect(timer.snapshot(now + 1_000)).toEqual({ activeMs: 0, elapsedMs: 0 });
  });

  it('does not double-credit idle time when markActivity runs after a snapshot past the idle cutoff', () => {
    const t0 = 9_000_000;
    const timer = new ReplyHandlingTimer(t0, { visible: true, focused: true });
    // User stops typing, 90s later a snapshot occurs (e.g. failed send), then 5 minutes later user resumes typing.
    const first = timer.snapshot(t0 + 90_000);
    expect(first.activeMs).toBe(REPLY_IDLE_CUTOFF_MS);
    timer.markActivity(t0 + 390_000);
    const second = timer.snapshot(t0 + 395_000);
    // Only the 5s after resuming activity is added, not another 60s from the idle gap.
    expect(second.activeMs).toBe(REPLY_IDLE_CUTOFF_MS + 5_000);
    expect(second.elapsedMs).toBe(395_000);
  });

  it('formats compact durations into seconds, minutes, or minutes+seconds', () => {
    expect(splitDurationMs(0)).toEqual({ unit: 'seconds', minutes: 0, seconds: 0 });
    expect(splitDurationMs(18_400)).toEqual({ unit: 'seconds', minutes: 0, seconds: 18 });
    expect(splitDurationMs(120_000)).toEqual({ unit: 'minutes', minutes: 2, seconds: 0 });
    expect(splitDurationMs(95_000)).toEqual({ unit: 'minutesSeconds', minutes: 1, seconds: 35 });
  });
});
