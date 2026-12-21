// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Target Accounts & Sales Revenue Target pure calculations (#9551 Slice 2).
import { describe, expect, it } from 'vitest';
import {
  computeSalesTargetProgress,
  computeTargetAttainment,
  resolveSalesTargetPeriod,
  salesTargetUtcWindow,
} from '../src/targets.ts';

describe('sales target period and attainment calculations (#9551 Slice 2)', () => {
  it('resolves monthly and quarterly ranges accurately including leap years', () => {
    expect(resolveSalesTargetPeriod('month', '2028-02-01')).toEqual({
      periodStart: '2028-02-01',
      periodEnd: '2028-02-29',
    });
    expect(resolveSalesTargetPeriod('month', '2027-02-01')).toEqual({
      periodStart: '2027-02-01',
      periodEnd: '2027-02-28',
    });
    expect(resolveSalesTargetPeriod('quarter', '2026-04-01')).toEqual({
      periodStart: '2026-04-01',
      periodEnd: '2026-06-30',
    });
    expect(resolveSalesTargetPeriod('quarter', '2026-10-01')).toEqual({
      periodStart: '2026-10-01',
      periodEnd: '2026-12-31',
    });
  });

  it('defaults to the current Vietnam month or quarter when periodStart is omitted', () => {
    // 2026-06-30T18:00:00Z is 2026-07-01T01:00:00+07:00 in Vietnam (Q3, July).
    const now = new Date('2026-06-30T18:00:00.000Z');
    expect(resolveSalesTargetPeriod('month', undefined, now)).toEqual({
      periodStart: '2026-07-01',
      periodEnd: '2026-07-31',
    });
    expect(resolveSalesTargetPeriod('quarter', undefined, now)).toEqual({
      periodStart: '2026-07-01',
      periodEnd: '2026-09-30',
    });
  });

  it('rejects non-canonical period start dates', () => {
    expect(() => resolveSalesTargetPeriod('month', '2026-05-15')).toThrow();
    expect(() => resolveSalesTargetPeriod('quarter', '2026-02-01')).toThrow();
    expect(() => resolveSalesTargetPeriod('month', '2026-02-30')).toThrow();
  });

  it('converts Vietnam local date bounds to exact +07:00 half-open windows across year boundaries', () => {
    expect(salesTargetUtcWindow('2026-12-01', '2026-12-31')).toEqual({
      fromIso: '2026-12-01T00:00:00+07:00',
      toExclusiveIso: '2027-01-01T00:00:00+07:00',
    });
  });

  it('computes remaining amount and attainment pct strictly with decimal.js precision', () => {
    expect(computeTargetAttainment(null, '1000000')).toEqual({
      remainingAmount: null,
      attainmentPct: null,
    });
    expect(computeTargetAttainment('0', '1000000')).toEqual({
      remainingAmount: '0',
      attainmentPct: null,
    });
    expect(computeTargetAttainment('300000000', '100000000')).toEqual({
      remainingAmount: '200000000',
      attainmentPct: '33.3',
    });
    // Over-attainment clamps remaining to '0' while preserving exact >100% attainment.
    expect(computeTargetAttainment('100000000', '125500000.50')).toEqual({
      remainingAmount: '0',
      attainmentPct: '125.5',
    });
    // Fractional VND arithmetic without JS binary float drift (0.1 + 0.2).
    expect(computeTargetAttainment('0.30', '0.10')).toEqual({
      remainingAmount: '0.2',
      attainmentPct: '33.3',
    });
  });

  it('aggregates org total (including unassigned deals) and per-member targets cleanly', () => {
    const u1 = '00000000-0000-4000-8000-000000000001';
    const u2 = '00000000-0000-4000-8000-000000000002';
    const progress = computeSalesTargetProgress({
      periodKind: 'month',
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      targets: [
        {
          id: '00000000-0000-4000-8000-000000000010',
          periodKind: 'month',
          periodStart: '2026-05-01',
          periodEnd: '2026-05-31',
          scopeKind: 'org',
          userId: null,
          targetAmount: '500000000',
          currency: 'VND',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000011',
          periodKind: 'month',
          periodStart: '2026-05-01',
          periodEnd: '2026-05-31',
          scopeKind: 'member',
          userId: u1,
          targetAmount: '200000000.50',
          currency: 'VND',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
        },
      ],
      wonByOwner: [
        { user_id: u1, deal_count: 2, amount: '150000000.20' },
        { user_id: null, deal_count: 1, amount: '50000000.10' },
      ],
      openByOwner: [
        { user_id: u1, deal_count: 3, amount: '90000000' },
        { user_id: u2, deal_count: 1, amount: '40000000' },
      ],
      memberOptions: [
        { userId: u1, name: 'An Nguyễn', role: 'member' },
        { userId: u2, name: 'Bình Trần', role: 'owner' },
      ],
    });

    expect(progress.org.actualWonAmount).toBe('200000000.3');
    expect(progress.org.wonCount).toBe(3);
    expect(progress.org.openPipelineAmount).toBe('130000000');
    expect(progress.org.remainingAmount).toBe('299999999.7');
    expect(progress.org.attainmentPct).toBe('40.0');

    expect(progress.members).toHaveLength(1);
    expect(progress.members[0]).toMatchObject({
      userId: u1,
      memberName: 'An Nguyễn',
      targetAmount: '200000000.5',
      actualWonAmount: '150000000.2',
      wonCount: 2,
      openPipelineAmount: '90000000',
      openCount: 3,
      remainingAmount: '50000000.3',
      attainmentPct: '75.0',
    });
  });

  it('uses org base currency and exposes other-currency metadata for USD global orgs (#11193)', () => {
    const u1 = '00000000-0000-4000-8000-000000000001';
    const progress = computeSalesTargetProgress({
      periodKind: 'month',
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      currency: 'USD',
      otherCurrencyCount: 2,
      otherCurrencies: ['EUR'],
      targets: [
        {
          id: '00000000-0000-4000-8000-000000000020',
          periodKind: 'month',
          periodStart: '2026-05-01',
          periodEnd: '2026-05-31',
          scopeKind: 'org',
          userId: null,
          targetAmount: '50000.00',
          currency: 'USD',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
        },
      ],
      wonByOwner: [{ user_id: u1, deal_count: 1, amount: '12500.50' }],
      openByOwner: [{ user_id: u1, deal_count: 2, amount: '8000.25' }],
      memberOptions: [{ userId: u1, name: 'Alex Morgan', role: 'member' }],
    });

    expect(progress.currency).toBe('USD');
    expect(progress.otherCurrencyCount).toBe(2);
    expect(progress.otherCurrencies).toEqual(['EUR']);
    expect(progress.org.currency).toBe('USD');
    expect(progress.org.targetAmount).toBe('50000');
    expect(progress.org.actualWonAmount).toBe('12500.5');
    expect(progress.org.openPipelineAmount).toBe('8000.25');
    expect(progress.org.remainingAmount).toBe('37499.5');
    expect(progress.org.attainmentPct).toBe('25.0');
  });
});
