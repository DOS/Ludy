// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for fixed assets and prepaid tools KPI summary and unregistered-line counters (#8105).
import { describe, expect, it } from 'vitest';
import {
  countUnregisteredByKind,
  summarizeFixedAssets,
  type FixedAssetSummaryItem,
} from '../src/domain/fixed-assets-summary.ts';

const makeItem = (over: Partial<FixedAssetSummaryItem> = {}): FixedAssetSummaryItem => ({
  kind: 'fixed_asset',
  cost: '36000000',
  posted: '6000000',
  remaining: '30000000',
  startMonth: '2026-01',
  months: 36,
  ended: null,
  ...over,
});

describe('summarizeFixedAssets (#8105)', () => {
  it('returns zero totals for an empty list across all filter kinds', () => {
    for (const filterKind of ['all', 'fixed_asset', 'prepaid'] as const) {
      expect(summarizeFixedAssets([], filterKind, '2026-10')).toEqual({
        count: 0,
        activeCount: 0,
        endedCount: 0,
        totalCost: '0',
        totalPosted: '0',
        totalRemaining: '0',
        estimatedMonthlyCharge: '0',
      });
    }
  });

  it('splits mixed fixed_asset and prepaid_cost registers accurately by filterKind', () => {
    const items: FixedAssetSummaryItem[] = [
      makeItem({
        kind: 'fixed_asset',
        cost: '36000000',
        posted: '6000000',
        remaining: '30000000',
        startMonth: '2026-01',
        months: 36,
      }),
      makeItem({
        kind: 'prepaid_cost',
        cost: '12000000',
        posted: '4000000',
        remaining: '8000000',
        startMonth: '2026-06',
        months: 12,
      }),
      makeItem({
        kind: 'prepaid_cost',
        cost: '6000000',
        posted: '1000000',
        remaining: '5000000',
        startMonth: '2026-08',
        months: 6,
      }),
    ];

    expect(summarizeFixedAssets(items, 'all', '2026-10')).toEqual({
      count: 3,
      activeCount: 3,
      endedCount: 0,
      totalCost: '54000000',
      totalPosted: '11000000',
      totalRemaining: '43000000',
      estimatedMonthlyCharge: '3000000',
    });

    expect(summarizeFixedAssets(items, 'fixed_asset', '2026-10')).toEqual({
      count: 1,
      activeCount: 1,
      endedCount: 0,
      totalCost: '36000000',
      totalPosted: '6000000',
      totalRemaining: '30000000',
      estimatedMonthlyCharge: '1000000',
    });

    expect(summarizeFixedAssets(items, 'prepaid', '2026-10')).toEqual({
      count: 2,
      activeCount: 2,
      endedCount: 0,
      totalCost: '18000000',
      totalPosted: '5000000',
      totalRemaining: '13000000',
      estimatedMonthlyCharge: '2000000',
    });
  });

  it('excludes ended/disposed and fully depreciated assets from estimatedMonthlyCharge', () => {
    const items: FixedAssetSummaryItem[] = [
      // Active fixed asset: 1,000,000 / month
      makeItem({ cost: '36000000', posted: '6000000', remaining: '30000000', months: 36 }),
      // Ended via FixedAsset contract shape (`ended`)
      makeItem({
        cost: '24000000',
        posted: '10000000',
        remaining: '14000000',
        months: 24,
        ended: { month: '2026-09' },
      }),
      // Ended via ScheduledAsset shape (`endedMonth`)
      makeItem({
        kind: 'prepaid_cost',
        cost: '12000000',
        posted: '6000000',
        remaining: '6000000',
        months: 12,
        endedMonth: '2026-08',
      }),
      // Active but fully depreciated (`remaining === '0'`)
      makeItem({
        cost: '10000000',
        posted: '10000000',
        remaining: '0',
        months: 10,
      }),
    ];

    const all = summarizeFixedAssets(items, 'all', '2026-10');
    expect(all).toEqual({
      count: 4,
      activeCount: 2,
      endedCount: 2,
      totalCost: '82000000',
      totalPosted: '32000000',
      totalRemaining: '50000000',
      estimatedMonthlyCharge: '1000000',
    });

    // Without referenceMonth, ended and fully depreciated assets are still excluded.
    expect(summarizeFixedAssets(items, 'all').estimatedMonthlyCharge).toBe('1000000');
  });

  it('uses monthAmount when referenceMonth is provided and handles last-month remainders and brought-forward schedules', () => {
    const uneven = makeItem({
      kind: 'prepaid_cost',
      cost: '10000000',
      posted: '6666666',
      remaining: '3333334',
      startMonth: '2026-10',
      months: 3,
    });
    // Regular month (2026-10) takes 3,333,333; last month (2026-12) takes remainder 3,333,334; outside schedule takes 0.
    expect(summarizeFixedAssets([uneven], 'prepaid', '2026-10').estimatedMonthlyCharge).toBe('3333333');
    expect(summarizeFixedAssets([uneven], 'prepaid', '2026-12').estimatedMonthlyCharge).toBe('3333334');
    expect(summarizeFixedAssets([uneven], 'prepaid', '2027-01').estimatedMonthlyCharge).toBe('0');

    // Brought-forward asset: 120,000,000 over 60 months, 48,000,000 / 24 months carried in -> 2,000,000 / month.
    const carried = makeItem({
      cost: '120000000',
      posted: '4000000',
      remaining: '68000000',
      startMonth: '2024-01',
      months: 60,
      broughtForward: { amount: '48000000', months: 24 },
    });
    expect(summarizeFixedAssets([carried], 'fixed_asset', '2026-03').estimatedMonthlyCharge).toBe('2000000');
    expect(summarizeFixedAssets([carried], 'fixed_asset').estimatedMonthlyCharge).toBe('2000000');
  });

  it('preserves decimal.js precision for huge numbers, fractions, and remaining cap', () => {
    const huge: FixedAssetSummaryItem[] = [
      makeItem({
        cost: '9007199254740993',
        posted: '0.1',
        remaining: '9007199254740992.9',
        months: 100,
      }),
      makeItem({
        cost: '9007199254740995',
        posted: '0.2',
        remaining: '9007199254740994.8',
        months: 100,
      }),
    ];
    const summary = summarizeFixedAssets(huge, 'all');
    expect(summary.totalCost).toBe('18014398509481988');
    expect(summary.totalPosted).toBe('0.3');
    expect(summary.totalRemaining).toBe('18014398509481987.7');

    // Non-divisible cost without referenceMonth rounds half-up via Decimal.ROUND_HALF_UP.
    const rounded = makeItem({
      kind: 'prepaid_cost',
      cost: '20000000',
      posted: '0',
      remaining: '20000000',
      months: 3,
    });
    expect(summarizeFixedAssets([rounded], 'prepaid').estimatedMonthlyCharge).toBe('6666667');

    // Capped at remaining when remaining is smaller than one regular monthly charge.
    const almostDone = makeItem({
      cost: '12000000',
      posted: '11500000',
      remaining: '500000',
      startMonth: '2026-01',
      months: 12,
    });
    expect(summarizeFixedAssets([almostDone], 'fixed_asset', '2026-06').estimatedMonthlyCharge).toBe('500000');
    expect(summarizeFixedAssets([almostDone], 'fixed_asset').estimatedMonthlyCharge).toBe('500000');
  });
});

describe('countUnregisteredByKind (#8105)', () => {
  it('returns zeroes for an empty list', () => {
    expect(countUnregisteredByKind([])).toEqual({
      total: 0,
      fixedAssetCount: 0,
      prepaidCount: 0,
    });
  });

  it('classifies TK 242 as prepaid and TK 211/213 as fixed_asset', () => {
    const result = countUnregisteredByKind([
      { account: '2111' },
      { account: '2112' },
      { account: '2131' },
      { account: '242' },
      { account: '2421' },
      { account: ' 2422 ' },
      { account: '1561' },
    ]);
    expect(result).toEqual({
      total: 7,
      fixedAssetCount: 3,
      prepaidCount: 3,
    });
  });
});
