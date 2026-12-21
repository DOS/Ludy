// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Recurring Sales Invoices pure domain helpers (Wave 5C-A1; Refs #10100, #10099).
import { describe, expect, it } from 'vitest';
import {
  addCalendarDays,
  advanceRunDate,
  billingPeriodForDate,
  billingPeriodMatchesCadence,
  clampDate,
  computeRecurringSalesLines,
  daysInMonthOf,
  firstRunDate,
  parseStoredRecurringSalesLines,
} from '../src/domain/recurring-sales.ts';

describe('recurring sales invoices domain helpers (#10100)', () => {
  it('clamps day_of_month safely across short months and leap years without drift', () => {
    expect(daysInMonthOf(2026, 2)).toBe(28);
    expect(daysInMonthOf(2028, 2)).toBe(29);
    expect(clampDate(2026, 2, 31)).toBe('2026-02-28');
    expect(clampDate(2028, 2, 31)).toBe('2028-02-29');
    expect(clampDate(2026, 4, 31)).toBe('2026-04-30');
    expect(clampDate(2026, 3, 31)).toBe('2026-03-31');
  });

  it('computes and validates canonical billing_period keys per cadence', () => {
    expect(billingPeriodForDate('2026-01-15', 'monthly')).toBe('2026-01');
    expect(billingPeriodForDate('2026-04-01', 'quarterly')).toBe('2026-Q2');
    expect(billingPeriodForDate('2026-12-31', 'quarterly')).toBe('2026-Q4');
    expect(billingPeriodForDate('2026-10-05', 'yearly')).toBe('2026');

    expect(billingPeriodMatchesCadence('2026-10', 'monthly')).toBe(true);
    expect(billingPeriodMatchesCadence('2026-Q4', 'monthly')).toBe(false);
    expect(billingPeriodMatchesCadence('2026-Q4', 'quarterly')).toBe(true);
    expect(billingPeriodMatchesCadence('2026-10', 'quarterly')).toBe(false);
    expect(billingPeriodMatchesCadence('2026', 'yearly')).toBe(true);
    expect(billingPeriodMatchesCadence('2026-01', 'yearly')).toBe(false);
  });

  it('computes firstRunDate and advances run dates while honoring day_of_month anchor and endDate', () => {
    expect(firstRunDate('2026-01-01', 15, 'monthly', null)).toBe('2026-01-15');
    expect(firstRunDate('2026-01-20', 15, 'monthly', null)).toBe('2026-02-15');
    expect(firstRunDate('2026-01-20', 15, 'monthly', '2026-01-31')).toBeNull();

    // Anchor 31: Jan 31 -> Feb 28 -> Mar 31 -> Apr 30
    expect(advanceRunDate('2026-01-31', 31, 'monthly', null)).toBe('2026-02-28');
    expect(advanceRunDate('2026-02-28', 31, 'monthly', null)).toBe('2026-03-31');
    expect(advanceRunDate('2026-03-31', 31, 'monthly', null)).toBe('2026-04-30');

    // Quarterly & yearly
    expect(advanceRunDate('2026-01-31', 31, 'quarterly', null)).toBe('2026-04-30');
    expect(advanceRunDate('2026-02-28', 29, 'yearly', null)).toBe('2027-02-28');
    expect(advanceRunDate('2027-02-28', 29, 'yearly', null)).toBe('2028-02-29');

    // End date cutoff
    expect(advanceRunDate('2026-10-15', 15, 'monthly', '2026-10-31')).toBeNull();
    expect(advanceRunDate('2026-10-15', 15, 'monthly', '2026-11-15')).toBe('2026-11-15');
  });

  it('adds calendar days accurately across month and year boundaries', () => {
    expect(addCalendarDays('2026-12-25', 14)).toBe('2027-01-08');
    expect(addCalendarDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('computes line totals using decimal.js via computeDraft and rejects invalid inputs', () => {
    const ok = computeRecurringSalesLines([
      { description: 'Dịch vụ kế toán trọn gói', unit: 'Tháng', quantity: '1', unitPrice: '5000000', vatRate: '8%' },
      { description: 'Lưu trữ hóa đơn', unit: 'Gói', quantity: '2', unitPrice: '500000', vatRate: '10%' },
    ]);
    expect(ok.error).toBeNull();
    expect(ok.computed.subtotal).toBe('6000000');
    expect(ok.computed.vatAmount).toBe('500000');
    expect(ok.computed.total).toBe('6500000');

    expect(
      computeRecurringSalesLines([{ description: 'Bad qty', unit: null, quantity: '0', unitPrice: '1000', vatRate: '10%' }]).error,
    ).toBe('QUANTITY_INVALID');
    expect(
      computeRecurringSalesLines([{ description: 'Bad vat', unit: null, quantity: '1', unitPrice: '1000', vatRate: '99%' }]).error,
    ).toBe('VAT_RATE_INVALID');
  });

  it('parses both camelCase and snake_case stored jsonb lines cleanly', () => {
    const parsed = parseStoredRecurringSalesLines([
      { description: 'Retainer', quantity: '1', unit_price: '1000000', vat_rate: '10%' },
      { description: 'Support', unit: 'Tháng', quantity: '2', unitPrice: '500000', vatRate: '8%' },
    ]);
    expect(parsed).toEqual([
      { description: 'Retainer', unit: null, quantity: '1', unitPrice: '1000000', vatRate: '10%' },
      { description: 'Support', unit: 'Tháng', quantity: '2', unitPrice: '500000', vatRate: '8%' },
    ]);
  });
});
