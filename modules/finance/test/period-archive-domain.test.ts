// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  taxFilingPeriodInYearRange,
  taxFilingPeriodsForMonth,
  vatPeriodEndedByMonth,
} from '../src/domain/period-archive.ts';

describe('period-archive domain helpers (#8733)', () => {
  it('computes vatPeriodEndedByMonth for monthly, null, and quarterly filers', () => {
    expect(vatPeriodEndedByMonth('2025-01', 'month')).toBe('2025-01');
    expect(vatPeriodEndedByMonth('2025-02', null)).toBe('2025-02');
    expect(vatPeriodEndedByMonth('2025-01', 'quarter')).toBeNull();
    expect(vatPeriodEndedByMonth('2025-02', 'quarter')).toBeNull();
    expect(vatPeriodEndedByMonth('2025-03', 'quarter')).toBe('2025-Q1');
    expect(vatPeriodEndedByMonth('2025-06', 'quarter')).toBe('2025-Q2');
    expect(vatPeriodEndedByMonth('2025-09', 'quarter')).toBe('2025-Q3');
    expect(vatPeriodEndedByMonth('2025-12', 'quarter')).toBe('2025-Q4');
    expect(vatPeriodEndedByMonth('invalid', 'month')).toBeNull();
  });

  it('computes taxFilingPeriodsForMonth with quarter period on quarter-end months', () => {
    expect(taxFilingPeriodsForMonth('2025-02')).toEqual(['2025-02']);
    expect(taxFilingPeriodsForMonth('2025-03')).toEqual(['2025-03', '2025-Q1']);
    expect(taxFilingPeriodsForMonth('2025-12')).toEqual(['2025-12', '2025-Q4']);
    expect(taxFilingPeriodsForMonth('bad')).toEqual([]);
  });

  it('checks taxFilingPeriodInYearRange for calendar and non-December fiscal years', () => {
    // Calendar year 2025
    expect(taxFilingPeriodInYearRange('2025-01', 2025, '2025-01-01', '2025-12-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2025-12', 2025, '2025-01-01', '2025-12-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2025-Q1', 2025, '2025-01-01', '2025-12-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2025-Q4', 2025, '2025-01-01', '2025-12-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2025', 2025, '2025-01-01', '2025-12-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2024-12', 2025, '2025-01-01', '2025-12-31')).toBe(false);
    expect(taxFilingPeriodInYearRange('2026-01', 2025, '2025-01-01', '2025-12-31')).toBe(false);
    expect(taxFilingPeriodInYearRange('2024-Q4', 2025, '2025-01-01', '2025-12-31')).toBe(false);
    expect(taxFilingPeriodInYearRange('2026', 2025, '2025-01-01', '2025-12-31')).toBe(false);

    // Non-December fiscal year 2026 (2025-04-01 .. 2026-03-31)
    expect(taxFilingPeriodInYearRange('2025-04', 2026, '2025-04-01', '2026-03-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2026-03', 2026, '2025-04-01', '2026-03-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2025-Q2', 2026, '2025-04-01', '2026-03-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2026-Q1', 2026, '2025-04-01', '2026-03-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2026', 2026, '2025-04-01', '2026-03-31')).toBe(true);
    expect(taxFilingPeriodInYearRange('2025-03', 2026, '2025-04-01', '2026-03-31')).toBe(false);
    expect(taxFilingPeriodInYearRange('2025-Q1', 2026, '2025-04-01', '2026-03-31')).toBe(false);
    expect(taxFilingPeriodInYearRange('2026-04', 2026, '2025-04-01', '2026-03-31')).toBe(false);
    expect(taxFilingPeriodInYearRange('2025', 2026, '2025-04-01', '2026-03-31')).toBe(false);
  });
});
