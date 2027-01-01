// SPDX-License-Identifier: AGPL-3.0-only
// Exact launch headroom solver tests (#13505): verifies `maxDailyBudgetAllowedForLaunch`
// matches `manageCapsProblems` / `ownAround` / `committedProblems` across monthly water-filling,
// daily caps, pre-`from` commitments, overlapping own segments, cross-month flights, and USD decimals.
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { addDays } from '../src/domain.ts';
import { committedProblems, type Commitment, type CommittedCap } from '../src/launch-caps.ts';
import { ownAround } from '../src/manage-rules.ts';
import { maxDailyBudgetAllowedForLaunch } from '../src/optimization.ts';

const A = '0190c4a1-0000-7000-8000-000000000001';
const B = '0190c4a1-0000-7000-8000-000000000002';

const seg = (over: Partial<Commitment> = {}): Commitment => ({
  adAccountId: A,
  currency: 'VND',
  dailyBudget: '100000',
  startOn: '2026-12-10',
  endOn: '2026-12-16',
  ...over,
});

const daily = (amount: string, over: Partial<CommittedCap> = {}): CommittedCap => ({
  scope: 'org',
  adAccountId: null,
  period: 'daily',
  amount,
  currency: 'VND',
  ...over,
});

const monthly = (amount: string, over: Partial<CommittedCap> = {}): CommittedCap => ({
  scope: 'org',
  adAccountId: null,
  period: 'monthly',
  amount,
  currency: 'VND',
  ...over,
});

function problemsAt(
  budget: string,
  params: {
    adAccountId?: string;
    currency?: string;
    from: string;
    windowEnd: string;
    others: readonly Commitment[];
    ownSegs: readonly Commitment[];
    matchingCaps: readonly CommittedCap[];
  },
) {
  const adAccountId = params.adAccountId ?? A;
  const currency = params.currency ?? 'VND';
  const history = ownAround(params.ownSegs, params.from, params.windowEnd, budget);
  return committedProblems(
    { adAccountId, currency, dailyBudget: budget, startOn: params.from, endOn: params.windowEnd },
    [...params.others, ...history],
    params.matchingCaps,
  );
}

function lcg(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('maxDailyBudgetAllowedForLaunch (#13505)', () => {
  it('accounts for higher already-held own commitments on days >= from via monthly water-filling', () => {
    // 7-day flight (Dec 10..16), monthly cap 840,000 VND.
    // Two days (Dec 10..11) still hold 140,000 from before a budget cut today.
    // Remaining 5 days must fit inside 840,000 - 280,000 = 560,000 -> 112,000/day (NOT 840,000/7 = 120,000).
    const params = {
      adAccountId: A,
      currency: 'VND',
      from: '2026-12-10',
      windowEnd: '2026-12-16',
      others: [] as Commitment[],
      ownSegs: [seg({ dailyBudget: '140000', startOn: '2026-12-10', endOn: '2026-12-11' })],
      matchingCaps: [monthly('840000')],
    };

    const max = maxDailyBudgetAllowedForLaunch(params);
    expect(max).toBe('112000');
    expect(problemsAt('112000', params)).toEqual([]);
    expect(problemsAt('112001', params)).toHaveLength(1);
    expect(problemsAt('120000', params)).toHaveLength(1);
  });

  it('returns 0 when own held commitments already exceed a daily or monthly cap', () => {
    const dailyParams = {
      adAccountId: A,
      currency: 'VND',
      from: '2026-12-10',
      windowEnd: '2026-12-12',
      others: [seg({ dailyBudget: '800000', startOn: '2026-12-10', endOn: '2026-12-10' })],
      ownSegs: [seg({ dailyBudget: '250000', startOn: '2026-12-10', endOn: '2026-12-10' })],
      matchingCaps: [daily('1000000')],
    };
    expect(maxDailyBudgetAllowedForLaunch(dailyParams)).toBe('0');

    const monthlyParams = {
      adAccountId: A,
      currency: 'VND',
      from: '2026-12-10',
      windowEnd: '2026-12-12',
      others: [] as Commitment[],
      ownSegs: [
        seg({ dailyBudget: '100000', startOn: '2026-12-10', endOn: '2026-12-10' }),
        seg({ dailyBudget: '140000', startOn: '2026-12-11', endOn: '2026-12-12' }),
      ],
      matchingCaps: [monthly('379999')],
    };
    expect(maxDailyBudgetAllowedForLaunch(monthlyParams)).toBe('0');
  });

  it('handles exact boundary where remaining equals sum(ownHeld) and full flight above max(ownHeld)', () => {
    // Remaining = 380,000 = 100,000 + 140,000 + 140,000 -> max is 100,000.
    const exactParams = {
      adAccountId: A,
      currency: 'VND',
      from: '2026-12-10',
      windowEnd: '2026-12-12',
      others: [] as Commitment[],
      ownSegs: [
        seg({ dailyBudget: '100000', startOn: '2026-12-10', endOn: '2026-12-10' }),
        seg({ dailyBudget: '140000', startOn: '2026-12-11', endOn: '2026-12-12' }),
      ],
      matchingCaps: [monthly('380000')],
    };
    expect(maxDailyBudgetAllowedForLaunch(exactParams)).toBe('100000');
    expect(problemsAt('100000', exactParams)).toEqual([]);
    expect(problemsAt('100001', exactParams)).toHaveLength(1);

    // Remaining = 1,000,000 across 7 days with 2 days holding 140,000 -> floor(1,000,000 / 7) = 142,857.
    const fullParams = {
      adAccountId: A,
      currency: 'VND',
      from: '2026-12-10',
      windowEnd: '2026-12-16',
      others: [] as Commitment[],
      ownSegs: [seg({ dailyBudget: '140000', startOn: '2026-12-10', endOn: '2026-12-11' })],
      matchingCaps: [monthly('1000000')],
    };
    expect(maxDailyBudgetAllowedForLaunch(fullParams)).toBe('142857');
    expect(problemsAt('142857', fullParams)).toEqual([]);
    expect(problemsAt('142858', fullParams)).toHaveLength(1);
  });

  it('retains pre-from own commitments, takes max of overlapping own segments, and respects cross-month and USD caps', () => {
    // 2 pre-from days at 100,000 = 200,000 in Nov; 2 Nov days remaining (Nov 29..30) with overlapping 150,000 on Nov 29;
    // 2 Dec days (Dec 1..2). Monthly cap 600,000 -> Nov remaining = 400,000 -> B = 200,000 gives Nov total
    // 200,000 + max(200,000, 150,000) + max(200,000, 100,000) = 600,000; Dec = 400,000 <= 600,000.
    const crossMonthParams = {
      adAccountId: A,
      currency: 'VND',
      from: '2026-11-29',
      windowEnd: '2026-12-02',
      others: [] as Commitment[],
      ownSegs: [
        seg({ dailyBudget: '100000', startOn: '2026-11-27', endOn: '2026-11-30' }),
        seg({ dailyBudget: '150000', startOn: '2026-11-29', endOn: '2026-11-29' }),
      ],
      matchingCaps: [monthly('600000')],
    };
    const crossMax = maxDailyBudgetAllowedForLaunch(crossMonthParams);
    expect(crossMax).toBe('200000');
    expect(problemsAt('200000', crossMonthParams)).toEqual([]);
    expect(problemsAt('200001', crossMonthParams)).toHaveLength(1);

    // Cross-month water-filling: Nov 29 holds 250,000, Nov 30 holds 50,000, Nov pre-from = 200,000,
    // cap = 600,000 -> Nov remaining = 400,000 -> Nov 29 stays at 250,000 so Nov 30 max is 150,000.
    const crossWaterFillParams = {
      adAccountId: A,
      currency: 'VND',
      from: '2026-11-29',
      windowEnd: '2026-12-02',
      others: [] as Commitment[],
      ownSegs: [
        seg({ dailyBudget: '100000', startOn: '2026-11-27', endOn: '2026-11-28' }),
        seg({ dailyBudget: '250000', startOn: '2026-11-29', endOn: '2026-11-29' }),
        seg({ dailyBudget: '50000', startOn: '2026-11-30', endOn: '2026-11-30' }),
      ],
      matchingCaps: [monthly('600000')],
    };
    expect(maxDailyBudgetAllowedForLaunch(crossWaterFillParams)).toBe('150000');
    expect(problemsAt('150000', crossWaterFillParams)).toEqual([]);
    expect(problemsAt('150001', crossWaterFillParams)).toHaveLength(1);

    // USD decimal exactness (2 decimals): 0.30 daily cap - 0.10 other = 0.20.
    const usdParams = {
      adAccountId: A,
      currency: 'USD',
      from: '2026-12-10',
      windowEnd: '2026-12-12',
      others: [seg({ currency: 'USD', dailyBudget: '0.10', startOn: '2026-12-10', endOn: '2026-12-12' })],
      ownSegs: [seg({ currency: 'USD', dailyBudget: '0.15', startOn: '2026-12-10', endOn: '2026-12-10' })],
      matchingCaps: [daily('0.30', { currency: 'USD' })],
    };
    expect(maxDailyBudgetAllowedForLaunch(usdParams)).toBe('0.20');
    expect(problemsAt('0.20', usdParams)).toEqual([]);
    expect(problemsAt('0.21', usdParams)).toHaveLength(1);

    // Returns null when no caps apply to the account/currency.
    expect(
      maxDailyBudgetAllowedForLaunch({
        ...usdParams,
        matchingCaps: [daily('1.00', { scope: 'account', adAccountId: B, currency: 'USD' })],
      }),
    ).toBeNull();
  });

  it('always matches committedProblems/ownAround exactly across deterministic randomized cases', () => {
    const random = lcg(13505);
    for (let i = 0; i < 80; i++) {
      const from = addDays('2026-11-25', Math.floor(random() * 10));
      const windowEnd = addDays(from, Math.floor(random() * 14));
      const ownSegs: Commitment[] = [];
      const ownCount = Math.floor(random() * 4);
      for (let j = 0; j < ownCount; j++) {
        const s = addDays(from, Math.floor(random() * 10) - 3);
        const e = addDays(s, Math.floor(random() * 8));
        ownSegs.push(seg({ dailyBudget: String(Math.floor(random() * 150000)), startOn: s, endOn: e }));
      }
      const others: Commitment[] = [];
      const otherCount = Math.floor(random() * 4);
      for (let j = 0; j < otherCount; j++) {
        const s = addDays('2026-11-20', Math.floor(random() * 25));
        const e = addDays(s, Math.floor(random() * 12));
        others.push(
          seg({
            adAccountId: random() < 0.5 ? A : B,
            dailyBudget: String(Math.floor(random() * 200000)),
            startOn: s,
            endOn: e,
          }),
        );
      }
      const matchingCaps: CommittedCap[] = [
        daily(String(200000 + Math.floor(random() * 500000))),
        monthly(String(1000000 + Math.floor(random() * 4000000))),
      ];
      if (random() < 0.5) {
        matchingCaps.push(daily(String(150000 + Math.floor(random() * 400000)), { scope: 'account', adAccountId: A }));
      }
      if (random() < 0.5) {
        matchingCaps.push(monthly(String(800000 + Math.floor(random() * 3000000)), { scope: 'account', adAccountId: A }));
      }

      const params = { adAccountId: A, currency: 'VND', from, windowEnd, others, ownSegs, matchingCaps };
      const max = maxDailyBudgetAllowedForLaunch(params);
      expect(max).not.toBeNull();
      const maxDec = new Decimal(max!);
      // When max > 0, it must fit all caps and max + 1 must breach at least one cap.
      if (maxDec.gt(0)) {
        expect(problemsAt(max!, params)).toEqual([]);
        expect(problemsAt(maxDec.plus(1).toFixed(0), params).length).toBeGreaterThan(0);
      } else {
        // When max === 0, either 0 already breaches or 1 breaches.
        expect(problemsAt('1', params).length).toBeGreaterThan(0);
      }
    }
  });
});
