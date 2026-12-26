// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VN_LEAD_SCORE_RULES,
  LEAD_SCORE_HOT_THRESHOLD,
  LEAD_SCORE_MAX,
  LEAD_SCORE_MIN,
  LEAD_SCORE_TOP_FACTORS_MAX,
  LEAD_SCORE_WARM_THRESHOLD,
  tierForLeadScore,
} from '@ludy/kernel-contract';
import { computeLeadScoreFromSignals } from '../src/lead-scoring.ts';

describe('computeLeadScoreFromSignals (Wave J2)', () => {
  const NOW = new Date('2026-12-26T10:00:00.000Z');
  const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

  it('ships zero-setup Vietnamese SME default rules covering all 9 signals', () => {
    expect(DEFAULT_VN_LEAD_SCORE_RULES).toHaveLength(9);
    const signalTypes = new Set(DEFAULT_VN_LEAD_SCORE_RULES.map((r) => r.signalType));
    expect(signalTypes).toEqual(
      new Set([
        'inbox_reply',
        'catalog_checkout',
        'quote_requested',
        'quote_viewed',
        'booking_scheduled',
        'restock_waitlist',
        'repeat_paid_order',
        'email_engagement',
        'email_bounced',
      ]),
    );
    expect(DEFAULT_VN_LEAD_SCORE_RULES.find((r) => r.signalType === 'email_bounced')?.points).toBeLessThan(0);
  });

  it('computes deterministic 0..100 score and hot/warm/cold tiers with fresh signals', () => {
    const empty = computeLeadScoreFromSignals(DEFAULT_VN_LEAD_SCORE_RULES, [], NOW);
    expect(empty).toEqual({ score: 0, tier: 'cold', topFactors: [], lastSignalAt: null });

    const warm = computeLeadScoreFromSignals(
      DEFAULT_VN_LEAD_SCORE_RULES,
      [
        { signalType: 'inbox_reply', count: 1, lastOccurredAt: NOW },
        { signalType: 'email_engagement', count: 2, lastOccurredAt: NOW },
      ],
      NOW,
    );
    // 25 + 10 = 35 -> warm
    expect(warm.score).toBe(LEAD_SCORE_WARM_THRESHOLD);
    expect(warm.tier).toBe('warm');
    expect(warm.topFactors.map((f) => f.signalType)).toEqual(['inbox_reply', 'email_engagement']);

    const hot = computeLeadScoreFromSignals(
      DEFAULT_VN_LEAD_SCORE_RULES,
      [
        { signalType: 'inbox_reply', count: 3, lastOccurredAt: NOW },
        { signalType: 'catalog_checkout', count: 1, lastOccurredAt: NOW },
        { signalType: 'quote_viewed', count: 1, lastOccurredAt: NOW },
      ],
      NOW,
    );
    // 25 + 30 + 20 = 75 -> hot
    expect(hot.score).toBe(75);
    expect(hot.score).toBeGreaterThanOrEqual(LEAD_SCORE_HOT_THRESHOLD);
    expect(hot.tier).toBe('hot');
    expect(hot.lastSignalAt?.toISOString()).toBe(NOW.toISOString());
  });

  it('applies linear recency decay and drops fully expired signals', () => {
    // inbox_reply: 25 points, decayDays = 14 -> at 7 days old, decayFactor = 0.5, round(12.5) = 13
    const halfDecayed = computeLeadScoreFromSignals(
      DEFAULT_VN_LEAD_SCORE_RULES,
      [{ signalType: 'inbox_reply', count: 1, lastOccurredAt: daysAgo(7) }],
      NOW,
    );
    expect(halfDecayed.score).toBe(13);
    expect(halfDecayed.topFactors[0]?.decayFactor).toBeCloseTo(0.5, 4);
    expect(halfDecayed.topFactors[0]?.points).toBe(13);
    expect(halfDecayed.topFactors[0]?.rawPoints).toBe(25);

    // At 14 days old (at decay window), decays to 0 and drops from active factors
    const expired = computeLeadScoreFromSignals(
      DEFAULT_VN_LEAD_SCORE_RULES,
      [{ signalType: 'inbox_reply', count: 1, lastOccurredAt: daysAgo(14) }],
      NOW,
    );
    expect(expired.score).toBe(0);
    expect(expired.tier).toBe('cold');
    expect(expired.topFactors).toHaveLength(0);
    expect(expired.lastSignalAt?.toISOString()).toBe(daysAgo(14).toISOString());
  });

  it('clamps totals strictly to [0, 100] and applies negative bounce penalties', () => {
    const maxed = computeLeadScoreFromSignals(
      DEFAULT_VN_LEAD_SCORE_RULES,
      [
        { signalType: 'inbox_reply', count: 1, lastOccurredAt: NOW },
        { signalType: 'catalog_checkout', count: 1, lastOccurredAt: NOW },
        { signalType: 'quote_requested', count: 1, lastOccurredAt: NOW },
        { signalType: 'quote_viewed', count: 1, lastOccurredAt: NOW },
        { signalType: 'booking_scheduled', count: 1, lastOccurredAt: NOW },
        { signalType: 'repeat_paid_order', count: 2, lastOccurredAt: NOW },
      ],
      NOW,
    );
    expect(maxed.score).toBe(LEAD_SCORE_MAX);
    expect(maxed.tier).toBe('hot');
    expect(maxed.topFactors.length).toBeLessThanOrEqual(LEAD_SCORE_TOP_FACTORS_MAX);

    const bouncedOnly = computeLeadScoreFromSignals(
      DEFAULT_VN_LEAD_SCORE_RULES,
      [{ signalType: 'email_bounced', count: 1, lastOccurredAt: NOW }],
      NOW,
    );
    expect(bouncedOnly.score).toBe(LEAD_SCORE_MIN);
    expect(bouncedOnly.tier).toBe('cold');
    expect(bouncedOnly.topFactors[0]?.points).toBe(-25);

    const bouncedWithSignal = computeLeadScoreFromSignals(
      DEFAULT_VN_LEAD_SCORE_RULES,
      [
        { signalType: 'catalog_checkout', count: 1, lastOccurredAt: NOW },
        { signalType: 'email_bounced', count: 1, lastOccurredAt: NOW },
      ],
      NOW,
    );
    // 30 - 25 = 5
    expect(bouncedWithSignal.score).toBe(5);
    expect(bouncedWithSignal.tier).toBe('cold');
  });

  it('ignores inactive rules and maps boundary scores deterministically', () => {
    const rules = DEFAULT_VN_LEAD_SCORE_RULES.map((r) =>
      r.signalType === 'inbox_reply' ? { ...r, active: false } : r,
    );
    const result = computeLeadScoreFromSignals(
      rules,
      [
        { signalType: 'inbox_reply', count: 2, lastOccurredAt: NOW },
        { signalType: 'quote_viewed', count: 1, lastOccurredAt: NOW },
      ],
      NOW,
    );
    expect(result.score).toBe(20);
    expect(result.topFactors.map((f) => f.signalType)).toEqual(['quote_viewed']);

    expect(tierForLeadScore(0)).toBe('cold');
    expect(tierForLeadScore(34)).toBe('cold');
    expect(tierForLeadScore(35)).toBe('warm');
    expect(tierForLeadScore(69)).toBe('warm');
    expect(tierForLeadScore(70)).toBe('hot');
    expect(tierForLeadScore(100)).toBe('hot');
  });
});
