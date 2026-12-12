// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Email marketing warm-up scaling rules (#8208):
// cap doubles only when yesterday's Vietnam calendar day sent at least half of yesterday's cap
// and both hard-bounce and complaint rates stayed strictly under the pause thresholds.
import { describe, expect, it } from 'vitest';
import { evaluateWarmupScale, warmupYesterdayWindow } from '../src/domain/campaigns.ts';

describe('evaluateWarmupScale (#8208)', () => {
  it('does not scale after a day with zero or single test send or any volume under half the cap', () => {
    for (const sent of [0, 1, 10, 24]) {
      const decision = evaluateWarmupScale({
        currentWarmupCap: 50,
        maxDailyCap: 10_000,
        yesterdaySentCount: sent,
        yesterdayHardBounceCount: 0,
        yesterdayComplaintCount: 0,
      });
      expect(decision.shouldScale, `sent=${sent}`).toBe(false);
      expect(decision.nextCap, `sent=${sent}`).toBe(50);
      expect(decision.minRequiredSent).toBe(25);
    }

    // Odd cap rounds required threshold up so sent must be >= half (26 >= 25.5, 25 < 25.5).
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 51,
        maxDailyCap: 10_000,
        yesterdaySentCount: 25,
        yesterdayHardBounceCount: 0,
        yesterdayComplaintCount: 0,
      }).shouldScale,
    ).toBe(false);
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 51,
        maxDailyCap: 10_000,
        yesterdaySentCount: 26,
        yesterdayHardBounceCount: 0,
        yesterdayComplaintCount: 0,
      }),
    ).toMatchObject({ shouldScale: true, nextCap: 102, minRequiredSent: 26 });
  });

  it('scales cleanly after a day reaching half or full cap with clean bounce and complaint rates', () => {
    // Exactly half cap (25 / 50) with zero bounces/complaints -> doubles to 100.
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 50,
        maxDailyCap: 10_000,
        yesterdaySentCount: 25,
        yesterdayHardBounceCount: 0,
        yesterdayComplaintCount: 0,
      }),
    ).toMatchObject({ shouldScale: true, nextCap: 100, minRequiredSent: 25 });

    // Full clean day (50 / 50) with 2 hard bounces (4% < 5%) and 0 complaints -> doubles to 100.
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 50,
        maxDailyCap: 10_000,
        yesterdaySentCount: 50,
        yesterdayHardBounceCount: 2,
        yesterdayComplaintCount: 0,
      }),
    ).toMatchObject({ shouldScale: true, nextCap: 100 });

    // 1000 sent with 2 complaints (0.2% < 0.3%) -> doubles.
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 1000,
        maxDailyCap: 10_000,
        yesterdaySentCount: 1000,
        yesterdayHardBounceCount: 10,
        yesterdayComplaintCount: 2,
      }),
    ).toMatchObject({ shouldScale: true, nextCap: 2000 });
  });

  it('does not scale when yesterday hard-bounce or complaint rate hits or exceeds pause thresholds', () => {
    // 5% hard-bounce rate (at threshold 0.05) -> does not scale.
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 100,
        maxDailyCap: 10_000,
        yesterdaySentCount: 100,
        yesterdayHardBounceCount: 5,
        yesterdayComplaintCount: 0,
      }),
    ).toMatchObject({ shouldScale: false, nextCap: 100 });

    // 6% hard-bounce rate (above threshold 0.05) -> does not scale.
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 50,
        maxDailyCap: 10_000,
        yesterdaySentCount: 50,
        yesterdayHardBounceCount: 3,
        yesterdayComplaintCount: 0,
      }),
    ).toMatchObject({ shouldScale: false, nextCap: 50 });

    // 0.3% complaint rate (at threshold 0.003) -> does not scale.
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 1000,
        maxDailyCap: 10_000,
        yesterdaySentCount: 1000,
        yesterdayHardBounceCount: 0,
        yesterdayComplaintCount: 3,
      }),
    ).toMatchObject({ shouldScale: false, nextCap: 1000 });

    // 2% complaint rate (1 / 50 > 0.003) -> does not scale.
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 50,
        maxDailyCap: 10_000,
        yesterdaySentCount: 50,
        yesterdayHardBounceCount: 0,
        yesterdayComplaintCount: 1,
      }),
    ).toMatchObject({ shouldScale: false, nextCap: 50 });
  });

  it('clamps to maxDailyCap and stops scaling once at maxDailyCap', () => {
    expect(
      evaluateWarmupScale({
        currentWarmupCap: 8000,
        maxDailyCap: 10_000,
        yesterdaySentCount: 6000,
        yesterdayHardBounceCount: 0,
        yesterdayComplaintCount: 0,
      }),
    ).toMatchObject({ shouldScale: true, nextCap: 10_000 });

    expect(
      evaluateWarmupScale({
        currentWarmupCap: 10_000,
        maxDailyCap: 10_000,
        yesterdaySentCount: 10_000,
        yesterdayHardBounceCount: 0,
        yesterdayComplaintCount: 0,
      }),
    ).toMatchObject({ shouldScale: false, nextCap: 10_000 });
  });
});

describe('warmupYesterdayWindow (#8208)', () => {
  it('uses the Vietnam calendar day at 06:00 Vietnam time (when UTC is still the previous day)', () => {
    // 2026-12-12T23:00:00Z = 2026-12-13 06:00:00+07 -> yesterday in Vietnam is 2026-12-12.
    const w = warmupYesterdayWindow(new Date('2026-12-12T23:00:00Z'));
    expect(w.yesterday).toBe('2026-12-12');
    expect(w.start.toISOString()).toBe('2026-12-11T17:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-12-12T17:00:00.000Z');
  });
});
