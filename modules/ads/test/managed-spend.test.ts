// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for monthly Ludy-managed vs external ad spend aggregation (#7749, ADR-0027):
// decimal precision, multi-currency separation, deterministic ordering, empty month,
// external-only vs managed-only vs mixed months, and strict YYYY-MM validation.
import { describe, expect, it } from 'vitest';
import { aggregateManagedSpend, managedSpendMonthRange, resolveManagedSpendMonth } from '../src/managed-spend.ts';

describe('resolveManagedSpendMonth', () => {
  it('defaults to the current Vietnam calendar month (UTC+7) when omitted', () => {
    expect(resolveManagedSpendMonth(undefined, new Date('2026-12-09T23:59:59Z'))).toBe('2026-12');
    expect(resolveManagedSpendMonth(undefined, new Date('2026-01-01T00:00:00Z'))).toBe('2026-01');
    // 06:00 Vietnam time on the 1st of a month (23:00 UTC on the last day of the prior month).
    expect(resolveManagedSpendMonth(undefined, new Date('2026-11-30T23:00:00Z'))).toBe('2026-12');
    // 06:00 Vietnam time on Jan 1 (23:00 UTC on Dec 31 of the prior year).
    expect(resolveManagedSpendMonth(undefined, new Date('2026-12-31T23:00:00Z'))).toBe('2027-01');
    // 23:59:59 Vietnam time on Nov 30 (16:59:59 UTC) is still Nov.
    expect(resolveManagedSpendMonth(undefined, new Date('2026-11-30T16:59:59Z'))).toBe('2026-11');
  });

  it('accepts valid YYYY-MM strings', () => {
    expect(resolveManagedSpendMonth('2026-01')).toBe('2026-01');
    expect(resolveManagedSpendMonth('2026-12')).toBe('2026-12');
  });

  it('rejects malformed months with ADS_MONTH_INVALID', () => {
    for (const bad of ['', '2026-00', '2026-13', '2026-1', '26-12', '2026-12-01', '2026/12', 'invalid']) {
      expect(() => resolveManagedSpendMonth(bad)).toThrowError(/Tháng không hợp lệ/);
    }
  });
});

describe('managedSpendMonthRange', () => {
  it('computes exact first and last calendar days including leap years', () => {
    expect(managedSpendMonthRange('2026-04')).toEqual({ from: '2026-04-01', to: '2026-04-30' });
    expect(managedSpendMonthRange('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(managedSpendMonthRange('2024-02')).toEqual({ from: '2024-02-01', to: '2024-02-29' });
    expect(managedSpendMonthRange('2026-12')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });
});

describe('aggregateManagedSpend', () => {
  it('returns an empty currency list for a month with no spend rows', () => {
    expect(aggregateManagedSpend('2026-12', [])).toEqual({
      month: '2026-12',
      currencies: [],
    });
  });

  it('preserves exact decimal precision without JS floating-point drift', () => {
    const result = aggregateManagedSpend('2026-12', [
      { adAccountId: 'acc-1', externalCampaignId: 'cmp-1', currency: 'USD', spend: '0.10', isLudyManaged: true },
      { adAccountId: 'acc-1', externalCampaignId: 'cmp-1', currency: 'USD', spend: '0.20', isLudyManaged: true },
      { adAccountId: 'acc-1', externalCampaignId: 'cmp-2', currency: 'USD', spend: '19.99', isLudyManaged: false },
      { adAccountId: 'acc-1', externalCampaignId: 'cmp-2', currency: 'USD', spend: '0.01', isLudyManaged: false },
    ]);

    expect(result).toEqual({
      month: '2026-12',
      currencies: [
        {
          currency: 'USD',
          ludyManagedSpend: '0.30',
          externalSpend: '20.00',
          totalSpend: '20.30',
          managedCampaignCount: 1,
          externalCampaignCount: 1,
        },
      ],
    });
  });

  it('separates multiple currencies deterministically in alphabetical order', () => {
    const result = aggregateManagedSpend('2026-11', [
      { adAccountId: 'acc-vnd', externalCampaignId: 'cmp-v1', currency: 'VND', spend: '15000000', isLudyManaged: true },
      { adAccountId: 'acc-vnd', externalCampaignId: 'cmp-v2', currency: 'VND', spend: '25500000', isLudyManaged: false },
      { adAccountId: 'acc-usd', externalCampaignId: 'cmp-u1', currency: 'USD', spend: '125.50', isLudyManaged: true },
      { adAccountId: 'acc-usd', externalCampaignId: 'cmp-u2', currency: 'USD', spend: '74.50', isLudyManaged: true },
    ]);

    expect(result).toEqual({
      month: '2026-11',
      currencies: [
        {
          currency: 'USD',
          ludyManagedSpend: '200.00',
          externalSpend: '0.00',
          totalSpend: '200.00',
          managedCampaignCount: 2,
          externalCampaignCount: 0,
        },
        {
          currency: 'VND',
          ludyManagedSpend: '15000000',
          externalSpend: '25500000',
          totalSpend: '40500000',
          managedCampaignCount: 1,
          externalCampaignCount: 1,
        },
      ],
    });
  });

  it('handles external-only months accurately', () => {
    const result = aggregateManagedSpend('2026-10', [
      { adAccountId: 'acc-1', externalCampaignId: 'ext-1', currency: 'VND', spend: '1200000', isLudyManaged: false },
      { adAccountId: 'acc-1', externalCampaignId: 'ext-2', currency: 'VND', spend: '800000', isLudyManaged: false },
    ]);

    expect(result).toEqual({
      month: '2026-10',
      currencies: [
        {
          currency: 'VND',
          ludyManagedSpend: '0',
          externalSpend: '2000000',
          totalSpend: '2000000',
          managedCampaignCount: 0,
          externalCampaignCount: 2,
        },
      ],
    });
  });

  it('handles managed-only months and deduplicates multi-day rows per campaign', () => {
    const result = aggregateManagedSpend('2026-10', [
      { adAccountId: 'acc-1', externalCampaignId: 'man-1', currency: 'VND', spend: '500000', isLudyManaged: true },
      { adAccountId: 'acc-1', externalCampaignId: 'man-1', currency: 'VND', spend: '700000', isLudyManaged: true },
      { adAccountId: 'acc-2', externalCampaignId: 'man-1', currency: 'VND', spend: '300000', isLudyManaged: true },
    ]);

    expect(result).toEqual({
      month: '2026-10',
      currencies: [
        {
          currency: 'VND',
          ludyManagedSpend: '1500000',
          externalSpend: '0',
          totalSpend: '1500000',
          managedCampaignCount: 2,
          externalCampaignCount: 0,
        },
      ],
    });
  });
});
