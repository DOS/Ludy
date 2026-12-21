// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for CRM pipeline funnel conversion calculations, decimal arithmetic, and lost-reason bucketing (#9084).
import { describe, expect, it } from 'vitest';
import {
  aggregateLostReasonCategories,
  classifyLostReason,
  collectDealAnalyticsFigures,
  computeDealAnalytics,
} from '../src/deal-analytics.ts';

describe('classifyLostReason', () => {
  it('maps empty and null values to unspecified and keywords across VI/EN into closed categories', () => {
    expect(classifyLostReason(null)).toBe('unspecified');
    expect(classifyLostReason('   ')).toBe('unspecified');
    expect(classifyLostReason('Giá cao quá so với dự kiến')).toBe('price');
    expect(classifyLostReason('Khach chon nha cung cap khac vi doi thu')).toBe('competitor');
    expect(classifyLostReason('Hết ngân sách năm nay')).toBe('budget');
    expect(classifyLostReason('Tạm hoãn triển khai sang quý sau')).toBe('timing');
    expect(classifyLostReason('Khách không nghe máy nhiều lần')).toBe('no_response');
    expect(classifyLostReason('Sản phẩm chưa phù hợp nhu cầu')).toBe('fit');
    expect(classifyLostReason('Đổi ban giám đốc')).toBe('other');
  });
});

describe('computeDealAnalytics', () => {
  const stages = [
    { id: 's1', name: 'Mới', kind: 'open', position: 1 },
    { id: 's2', name: 'Báo giá', kind: 'open', position: 2 },
    { id: 's3', name: 'Thương lượng', kind: 'open', position: 3 },
    { id: 's4', name: 'Thắng', kind: 'won', position: 4 },
    { id: 's5', name: 'Thua', kind: 'lost', position: 5 },
  ];

  it('computes monotonic stage conversion funnel, decimal totals, win rate, cycle days, and lost shares', () => {
    const result = computeDealAnalytics({
      days: 90,
      stages,
      stageTotals: [
        { stage_id: 's1', n: 2, amount: '1000000.25' },
        { stage_id: 's2', n: 3, amount: '3000000.50' },
        { stage_id: 's3', n: 1, amount: '1500000.25' },
        { stage_id: 's4', n: 2, amount: '4000000.00' },
        { stage_id: 's5', n: 2, amount: '2000000.00' },
      ],
      lostReasons: [
        { reason: 'Giá cao quá', n: 1, amount: '1500000.00' },
        { reason: null, n: 1, amount: '500000.00' },
      ],
      avgCycleDaysRaw: '12.46',
    });

    expect(result.days).toBe(90);
    expect(result.totalDeals).toBe(10);
    expect(result.totalAmount).toBe('11500001');
    expect(result.openCount).toBe(6);
    expect(result.openAmount).toBe('5500001');
    expect(result.wonCount).toBe(2);
    expect(result.wonAmount).toBe('4000000');
    expect(result.lostCount).toBe(2);
    expect(result.lostAmount).toBe('2000000');
    expect(result.winRatePct).toBe(50);
    expect(result.avgCycleDays).toBe(12.5);

    expect(result.funnel.map((f) => ({
      name: f.name,
      current: f.currentCount,
      reached: f.reachedCount,
      prev: f.conversionFromPrevPct,
      top: f.conversionFromTopPct,
    }))).toEqual([
      { name: 'Mới', current: 2, reached: 10, prev: 100, top: 100 },
      { name: 'Báo giá', current: 3, reached: 6, prev: 60, top: 60 },
      { name: 'Thương lượng', current: 1, reached: 3, prev: 50, top: 30 },
      { name: 'Thắng', current: 2, reached: 2, prev: 66.7, top: 20 },
      { name: 'Thua', current: 2, reached: 2, prev: null, top: 20 },
    ]);

    expect(result.lostReasons).toEqual([
      { reason: 'Giá cao quá', category: 'price', count: 1, amount: '1500000', sharePct: 50 },
      { reason: null, category: 'unspecified', count: 1, amount: '500000', sharePct: 50 },
    ]);

    const figs = collectDealAnalyticsFigures(result, [
      { category: 'price', count: 1, amount: '1500000', sharePct: 50 },
      { category: 'unspecified', count: 1, amount: '500000', sharePct: 50 },
    ]);
    expect(figs).toContain('11500001');
    expect(figs).toContain('12.5');
    expect(figs).toContain('66.7');
  });

  it('returns null rates and zero counts when an org has no deals', () => {
    const empty = computeDealAnalytics({
      days: 30,
      stages,
      stageTotals: [],
      lostReasons: [],
      avgCycleDaysRaw: null,
    });
    expect(empty.totalDeals).toBe(0);
    expect(empty.totalAmount).toBe('0');
    expect(empty.winRatePct).toBeNull();
    expect(empty.avgCycleDays).toBeNull();
    expect(empty.funnel.every((f) => f.reachedCount === 0 && f.conversionFromTopPct === null)).toBe(true);
    expect(empty.lostReasons).toEqual([]);
  });

  it('caps UI lostReasons at 50 entries while aggregateLostReasonCategories sums all distinct reasons (#9084)', () => {
    const manyReasons = Array.from({ length: 55 }, (_, i) => ({
      reason: `Giá cao mẫu ${i + 1}`,
      n: 1,
      amount: '100000',
    }));
    const analytics = computeDealAnalytics({
      days: 90,
      stages,
      stageTotals: [{ stage_id: 's5', n: 55, amount: '5500000' }],
      lostReasons: manyReasons,
      avgCycleDaysRaw: null,
    });
    expect(analytics.lostReasons).toHaveLength(50);
    expect(aggregateLostReasonCategories(manyReasons, analytics.lostCount)).toEqual([
      { category: 'price', count: 55, amount: '5500000', sharePct: 100 },
    ]);
  });

  it('credits lost deals up to their furthest open stage reached before Lost (#9188)', () => {
    const result = computeDealAnalytics({
      days: 90,
      stages,
      stageTotals: [
        { stage_id: 's1', n: 1, amount: '1000000' },
        { stage_id: 's2', n: 1, amount: '2000000' },
        { stage_id: 's3', n: 0, amount: '0' },
        { stage_id: 's4', n: 1, amount: '5000000' },
        { stage_id: 's5', n: 3, amount: '4500000' },
      ],
      // Of 3 lost deals ($4.5M total): 1 reached s3 ($2.5M), 1 reached s2 ($1.5M), 1 had no open history ($0.5M -> s1).
      lostFurthestOpenTotals: [
        { stage_id: 's3', n: 1, amount: '2500000' },
        { stage_id: 's2', n: 1, amount: '1500000' },
      ],
      lostReasons: [{ reason: 'Giá cao', n: 3, amount: '4500000' }],
      avgCycleDaysRaw: '8.0',
    });

    expect(
      result.funnel.map((f) => ({
        name: f.name,
        current: f.currentCount,
        reached: f.reachedCount,
        reachedAmount: f.reachedAmount,
        prev: f.conversionFromPrevPct,
      })),
    ).toEqual([
      { name: 'Mới', current: 1, reached: 6, reachedAmount: '12500000', prev: 100 },
      { name: 'Báo giá', current: 1, reached: 4, reachedAmount: '11000000', prev: 66.7 },
      { name: 'Thương lượng', current: 0, reached: 2, reachedAmount: '7500000', prev: 50 },
      { name: 'Thắng', current: 1, reached: 1, reachedAmount: '5000000', prev: 50 },
      { name: 'Thua', current: 3, reached: 3, reachedAmount: '4500000', prev: null },
    ]);
  });

  it('defaults to VND and propagates USD base currency with other-currency exclusion metadata (#11193)', () => {
    const defaultResult = computeDealAnalytics({
      days: 90,
      stages,
      stageTotals: [],
      lostReasons: [],
      avgCycleDaysRaw: null,
    });
    expect(defaultResult.currency).toBe('VND');
    expect(defaultResult.otherCurrencyCount).toBe(0);
    expect(defaultResult.otherCurrencies).toEqual([]);

    const usdResult = computeDealAnalytics({
      days: 90,
      currency: 'USD',
      otherCurrencyCount: 2,
      otherCurrencies: ['EUR', 'VND'],
      stages,
      stageTotals: [
        { stage_id: 's1', n: 1, amount: '1250.50' },
        { stage_id: 's4', n: 1, amount: '3500.25' },
      ],
      lostReasons: [],
      avgCycleDaysRaw: '5.5',
    });
    expect(usdResult.currency).toBe('USD');
    expect(usdResult.otherCurrencyCount).toBe(2);
    expect(usdResult.otherCurrencies).toEqual(['EUR', 'VND']);
    expect(usdResult.totalAmount).toBe('4750.75');
    expect(usdResult.openAmount).toBe('1250.5');
    expect(usdResult.wonAmount).toBe('3500.25');
  });
});
