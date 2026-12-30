// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Analytics period-over-period KPI delta math, window calculation, timezone helpers, and alert contracts (#13848).
import { describe, expect, it } from 'vitest';
import {
  ANALYTICS_ALERT_MAX_LIMIT,
  zAnalyticsAlertAcknowledgeInput,
  zAnalyticsAlertListInput,
  zAnalyticsOverviewGetInput,
  zAnalyticsOverviewSeriesInput,
} from '@ludy/kernel-contract';
import {
  computeKpiDelta,
  dateInTimeZone,
  isFullCalendarMonthRange,
  monthToDateRanges,
  previousMonthKey,
  previousPeriodRange,
  resolveTimeZone,
} from '../src/overview.ts';

describe('computeKpiDelta (#13848)', () => {
  it('computes positive and negative percentage deltas with decimal precision', () => {
    expect(computeKpiDelta('125', '100')).toEqual({
      current: '125',
      previous: '100',
      delta: '25',
      deltaPct: '25',
    });
    expect(computeKpiDelta('75', '100')).toEqual({
      current: '75',
      previous: '100',
      delta: '-25',
      deltaPct: '-25',
    });
    expect(computeKpiDelta('0.3', '0.1')).toEqual({
      current: '0.3',
      previous: '0.1',
      delta: '0.2',
      deltaPct: '200',
    });
  });

  it('handles zero baseline gracefully with null deltaPct (never Infinity or NaN)', () => {
    expect(computeKpiDelta('50', '0')).toEqual({
      current: '50',
      previous: '0',
      delta: '50',
      deltaPct: null,
    });
    expect(computeKpiDelta('0', '0')).toEqual({
      current: '0',
      previous: '0',
      delta: '0',
      deltaPct: null,
    });
  });

  it('uses abs(previous) for negative baselines so direction matches improvement', () => {
    expect(computeKpiDelta('-50', '-100')).toEqual({
      current: '-50',
      previous: '-100',
      delta: '50',
      deltaPct: '50',
    });
    expect(computeKpiDelta('50', '-100')).toEqual({
      current: '50',
      previous: '-100',
      delta: '150',
      deltaPct: '150',
    });
    expect(computeKpiDelta('-100', '-50')).toEqual({
      current: '-100',
      previous: '-50',
      delta: '-50',
      deltaPct: '-100',
    });
  });

  it('normalizes negative zero after rounding and honors custom decimal scale', () => {
    expect(computeKpiDelta('99.999', '100', 2)).toEqual({
      current: '100',
      previous: '100',
      delta: '0',
      deltaPct: '0',
    });
    expect(computeKpiDelta('3', '1', 0)).toEqual({
      current: '3',
      previous: '1',
      delta: '2',
      deltaPct: '200',
    });
  });
});

describe('analytics window and timezone helpers (#13848)', () => {
  it('computes matching prior windows across month, year, and leap-year boundaries', () => {
    expect(previousPeriodRange('2026-12-01', '2026-12-07')).toEqual({
      from: '2026-11-24',
      to: '2026-11-30',
    });
    expect(previousPeriodRange('2026-12-01', '2026-12-30')).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
    });
    // Full calendar month selections compare against the full prior calendar month (even across unequal lengths).
    expect(isFullCalendarMonthRange('2026-12-01', '2026-12-31')).toBe(true);
    expect(isFullCalendarMonthRange('2026-12-01', '2026-12-30')).toBe(false);
    expect(previousPeriodRange('2026-12-01', '2026-12-31')).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
    });
    expect(previousPeriodRange('2026-03-01', '2026-03-31')).toEqual({
      from: '2026-02-01',
      to: '2026-02-28',
    });
    // Mid-month clamp keeps partial months aligned against matching prior month-to-date bounds.
    expect(monthToDateRanges('2026-12', '2026-12-05')).toEqual({
      range: { from: '2026-12-01', to: '2026-12-05' },
      prevRange: { from: '2026-11-01', to: '2026-11-05' },
      isIncompleteMonth: true,
    });
    expect(monthToDateRanges('2026-03', '2026-03-31')).toEqual({
      range: { from: '2026-03-01', to: '2026-03-31' },
      prevRange: { from: '2026-02-01', to: '2026-02-28' },
      isIncompleteMonth: false,
    });
    expect(monthToDateRanges('2026-11', '2026-12-05')).toEqual({
      range: { from: '2026-11-01', to: '2026-11-30' },
      prevRange: { from: '2026-10-01', to: '2026-10-31' },
      isIncompleteMonth: false,
    });
    expect(monthToDateRanges('2026-03', '2026-03-30')).toEqual({
      range: { from: '2026-03-01', to: '2026-03-30' },
      prevRange: { from: '2026-02-01', to: '2026-02-28' },
      isIncompleteMonth: true,
    });
    expect(previousPeriodRange('2024-03-01', '2024-03-01')).toEqual({
      from: '2024-02-29',
      to: '2024-02-29',
    });
    expect(previousMonthKey('2026-01')).toBe('2025-12');
    expect(previousMonthKey('2026-12')).toBe('2026-11');
  });

  it('resolves valid IANA time zones and rejects invalid ones with VALIDATION 400', () => {
    expect(resolveTimeZone(undefined)).toBe('Asia/Ho_Chi_Minh');
    expect(resolveTimeZone('UTC')).toBe('UTC');
    expect(resolveTimeZone('utc')).toBe('UTC');
    expect(resolveTimeZone('America/New_York')).toBe('America/New_York');
    expect(() => resolveTimeZone('Mars/Olympus_Mons')).toThrowError(/Invalid IANA time zone/);
    expect(() => resolveTimeZone('   ')).toThrowError(/Invalid IANA time zone/);

    const instant = Date.parse('2026-12-30T22:00:00Z');
    expect(dateInTimeZone('UTC', instant)).toBe('2026-12-30');
    expect(dateInTimeZone('Asia/Ho_Chi_Minh', instant)).toBe('2026-12-31');
    expect(dateInTimeZone('America/New_York', instant)).toBe('2026-12-30');
  });
});

describe('analytics alert and overview contract validation (#13848)', () => {
  it('enforces strict bounds on alert list and acknowledge inputs', () => {
    expect(
      zAnalyticsAlertListInput.safeParse({
        unacknowledgedOnly: true,
        severity: 'critical',
        limit: ANALYTICS_ALERT_MAX_LIMIT,
      }).success,
    ).toBe(true);
    expect(zAnalyticsAlertListInput.safeParse({ limit: ANALYTICS_ALERT_MAX_LIMIT + 1 }).success).toBe(false);
    expect(zAnalyticsAlertListInput.safeParse({ severity: 'urgent' }).success).toBe(false);
    expect(zAnalyticsAlertAcknowledgeInput.safeParse({ alertId: '01950000-0000-7000-8000-000000000001' }).success).toBe(true);
    expect(zAnalyticsAlertAcknowledgeInput.safeParse({ alertId: 'not-a-uuid' }).success).toBe(false);
    expect(zAnalyticsOverviewGetInput.safeParse({ month: '2026-12', timeZone: 'UTC' }).success).toBe(true);
    expect(zAnalyticsOverviewGetInput.safeParse({ month: '2026-00' }).success).toBe(false);
    expect(zAnalyticsOverviewGetInput.safeParse({ month: '2026-13' }).success).toBe(false);
    expect(zAnalyticsOverviewSeriesInput.safeParse({ from: '2026-12-01', to: '2026-12-07', timeZone: 'UTC' }).success).toBe(true);
    expect(zAnalyticsOverviewSeriesInput.safeParse({ from: '2026-12-01', to: '2026-12-07', includeKpis: false }).success).toBe(true);
    expect(zAnalyticsOverviewSeriesInput.safeParse({ from: '2026-12-01', to: '2026-12-07', includeKpis: true }).success).toBe(true);
    expect(zAnalyticsOverviewSeriesInput.safeParse({ from: '2026-12-01', to: '2026-12-07', includeKpis: 'false' }).success).toBe(false);
  });
});
