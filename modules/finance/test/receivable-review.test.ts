// SPDX-License-Identifier: AGPL-3.0-only
// The year-end review of overdue receivables (#6881): every rule is decided by pure functions, so each is a test here (the read and the database are in finance-receivable-review.db.test.ts). The bands follow the whole
// calendar months past the due date (Circular 48/2019/TT-BTC Art. 6 cl. 2 pt. a: 6 months, 1, 2 and 3 years), a month end is clamped, the share of a band is a reference computed with decimals, and the list is the
// largest first with a fixed tie order and a bound.
import { describe, expect, it } from 'vitest';
import { RECEIVABLE_REVIEW_ROWS_MAX } from '@ludy/kernel-contract';
import { addMonthsClamped, bandOf, buildReceivableReview, monthsOverdue, REFERENCE_PERCENT, type ReviewInvoice } from '../src/domain/receivable-review.ts';

const invoice = (n: string, dueDate: string, amountDue: string, daysOverdue: number): ReviewInvoice => ({ documentId: `00000000-0000-0000-0000-${n.padStart(12, '0')}`, partyId: 'p', partyName: 'Khách', series: 'C26TAA', number: n, date: dueDate, dueDate, amountDue, daysOverdue });

describe('addMonthsClamped', () => {
  it.each([
    ['2026-01-15', 6, '2026-07-15'],
    ['2026-08-31', 6, '2027-02-28'],
    ['2023-08-31', 6, '2024-02-29'],
    ['2026-03-31', 1, '2026-04-30'],
    ['2026-11-30', 3, '2027-02-28'],
    ['2026-01-31', 36, '2029-01-31'],
  ])('%s plus %i months is %s', (date, months, expected) => {
    expect(addMonthsClamped(date, months)).toBe(expected);
  });
});

describe('monthsOverdue', () => {
  it('is 0 on the due date and before it', () => {
    expect(monthsOverdue('2026-06-30', '2026-06-30')).toBe(0);
    expect(monthsOverdue('2026-06-30', '2026-01-01')).toBe(0);
  });
  it('counts a whole month only once the same day of the next month is reached', () => {
    expect(monthsOverdue('2026-01-15', '2026-07-14')).toBe(5);
    expect(monthsOverdue('2026-01-15', '2026-07-15')).toBe(6);
    expect(monthsOverdue('2026-01-15', '2027-01-15')).toBe(12);
  });
  it('clamps a month end: the last day of February is six months after 31 August', () => {
    expect(monthsOverdue('2026-08-31', '2027-02-27')).toBe(5);
    expect(monthsOverdue('2026-08-31', '2027-02-28')).toBe(6);
  });
});

describe('bandOf', () => {
  it.each([
    [0, 0, 'not_due'],
    [-5, 0, 'not_due'],
    [1, 0, 'under_6_months'],
    [170, 5, 'under_6_months'],
    [183, 6, 'months_6_to_12'],
    [364, 11, 'months_6_to_12'],
    [365, 12, 'years_1_to_2'],
    [700, 23, 'years_1_to_2'],
    [731, 24, 'years_2_to_3'],
    [1090, 35, 'years_2_to_3'],
    [1096, 36, 'years_3_plus'],
    [4000, 130, 'years_3_plus'],
  ])('%i days and %i months is %s', (days, months, band) => {
    expect(bandOf(days, months)).toBe(band);
  });
});

describe('buildReceivableReview', () => {
  const asOf = '2026-12-31';
  it('totals each band and the reference share with decimals, never as JS numbers', () => {
    const built = buildReceivableReview(
      [invoice('1', '2026-12-30', '10.10', 1), invoice('2', '2026-05-01', '1000.30', 244), invoice('3', '2025-10-01', '2000', 456), invoice('4', '2024-05-01', '0.10', 974), invoice('5', '2022-01-01', '8000', 1825), invoice('6', '2027-02-01', '50', -32)],
      asOf,
    );
    const band = (name: string) => built.bands.find((b) => b.band === name);
    expect(band('not_due')?.amount).toBe('50');
    expect(band('under_6_months')?.amount).toBe('10.1');
    expect(band('months_6_to_12')).toMatchObject({ count: 1, amount: '1000.3', referencePercent: '30', referenceAmount: '300.09' });
    expect(band('years_1_to_2')).toMatchObject({ amount: '2000', referenceAmount: '1000' });
    expect(band('years_2_to_3')).toMatchObject({ amount: '0.1', referenceAmount: '0.07' });
    expect(band('years_3_plus')).toMatchObject({ amount: '8000', referenceAmount: '8000' });
    expect(built.overdueTotal).toBe('11010.5');
    expect(built.referenceTotal).toBe('9300.16');
    expect(built.listed).toBe(5);
  });

  it('lists only what is past due, the largest amount first, then the oldest, then by number', () => {
    const built = buildReceivableReview([invoice('1', '2026-01-01', '100', 364), invoice('2', '2025-01-01', '100', 729), invoice('3', '2025-01-01', '100', 729), invoice('4', '2026-12-30', '900', 1), invoice('5', '2027-01-31', '5000', -31)], asOf);
    expect(built.invoices.map((i) => i.number)).toEqual(['4', '2', '3', '1']);
    expect(built.invoices.find((i) => i.number === '2')).toMatchObject({ band: 'years_1_to_2', monthsOverdue: 23 });
  });

  it('keeps the share table to the circular: none under 6 months', () => {
    expect(REFERENCE_PERCENT).toEqual({ not_due: null, under_6_months: null, months_6_to_12: '30', years_1_to_2: '50', years_2_to_3: '70', years_3_plus: '100' });
  });

  it('bounds the list but counts every invoice in the bands', () => {
    const many = Array.from({ length: RECEIVABLE_REVIEW_ROWS_MAX + 5 }, (_, i) => invoice(String(i + 1), '2026-01-01', String(i + 1), 364));
    const built = buildReceivableReview(many, asOf);
    expect(built.invoices).toHaveLength(RECEIVABLE_REVIEW_ROWS_MAX);
    expect(built.listed).toBe(RECEIVABLE_REVIEW_ROWS_MAX + 5);
    expect(built.bands.find((b) => b.band === 'months_6_to_12')?.count).toBe(RECEIVABLE_REVIEW_ROWS_MAX + 5);
  });

  it('carries opening: true on opening-balance invoices and omits the flag on regular invoices (#6920)', () => {
    const built = buildReceivableReview(
      [
        { ...invoice('HD-1', '2025-10-01', '2000', 456), series: '', opening: true },
        { ...invoice('2', '2026-05-01', '1000', 244), opening: false },
        invoice('3', '2026-06-01', '500', 213),
      ],
      asOf,
    );
    const opening = built.invoices.find((i) => i.number === 'HD-1');
    const explicitFalse = built.invoices.find((i) => i.number === '2');
    const regular = built.invoices.find((i) => i.number === '3');
    expect(opening?.opening).toBe(true);
    expect(explicitFalse?.opening).toBeUndefined();
    expect(explicitFalse && 'opening' in explicitFalse).toBe(false);
    expect(regular?.opening).toBeUndefined();
    expect(regular && 'opening' in regular).toBe(false);
  });
});
