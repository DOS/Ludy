// The tax calendar rules (issue #921): each obligation's periods and due dates across year boundaries, the weekend
// rule, a fiscal year that is not the calendar year, the periods a rule covers, and what the profile turns on.
import { describe, expect, it } from 'vitest';
import { TAX_OBLIGATIONS, TAX_RULES, addCalendarDays, archiveLockEnd, fiscalYearBounds, fiscalYearMonths, fiscalYearOfDate, taxDues, type TaxProfileSettings } from '../src/tax-calendar.ts';

const profile = (over: Partial<TaxProfileSettings> = {}): TaxProfileSettings => ({
  obligations: [],
  vatFilingPeriod: null,
  pitFilingPeriod: null,
  fiscalYearEndMonth: 12,
  ...over,
});
const dues = (p: TaxProfileSettings, from: string, to: string) => taxDues(p, from, to).map((d) => [d.obligation, d.period, d.dueDate]);

describe('tax calendar rules', () => {
  it('moves a due date on a public holiday to the next working day (Decree 252/2026/NĐ-CP, Art. 3(7))', () => {
    const p = profile({ vatFilingPeriod: 'month' });
    // 20 February 2026 is a Friday and the last day of Tết: the January return is due on Monday 23 February.
    expect(dues(p, '2026-02-01', '2026-02-28')).toEqual([['vat_return', '2026-01', '2026-02-23']]);
    // 30 April 2027 is a Friday and a holiday, 1 May a Saturday holiday: the first quarter is due on Monday 3 May. The make-up Monday for the Saturday
    // 1 May is not a day off until the Ministry's notice for 30/4 and 1/5 exists (around March 2027), so the date shown is the earlier one (issue #2143).
    expect(dues(profile({ vatFilingPeriod: 'quarter' }), '2027-04-01', '2027-05-31')).toEqual([['vat_return', '2027-Q1', '2027-05-03']]);
  });

  it('dues the monthly VAT and PIT returns on the 20th of the next month, across the year end and the weekend', () => {
    const p = profile({ vatFilingPeriod: 'month', obligations: ['pit_withholding'], pitFilingPeriod: 'month' });
    expect(dues(p, '2026-09-01', '2026-09-30')).toEqual([
      // 20 September 2026 is a Sunday.
      ['vat_return', '2026-08', '2026-09-21'],
      ['pit_withholding', '2026-08', '2026-09-21'],
    ]);
    expect(dues(p, '2026-12-21', '2027-01-31')).toEqual([
      ['vat_return', '2026-11', '2026-12-21'],
      ['pit_withholding', '2026-11', '2026-12-21'],
      ['vat_return', '2026-12', '2027-01-20'],
      ['pit_withholding', '2026-12', '2027-01-20'],
    ]);
  });

  it('dues a quarterly return on the last day of the next quarter first month', () => {
    const p = profile({ vatFilingPeriod: 'quarter', obligations: ['pit_withholding'], pitFilingPeriod: 'quarter' });
    // 31 October 2026 is a Saturday: the third quarter is due on Monday 2 November.
    expect(dues(p, '2026-10-01', '2026-11-30')).toEqual([
      ['vat_return', '2026-Q3', '2026-11-02'],
      ['pit_withholding', '2026-Q3', '2026-11-02'],
    ]);
    // 31 January 2027 is a Sunday.
    expect(dues(p, '2027-01-01', '2027-02-28')).toEqual([
      ['vat_return', '2026-Q4', '2027-02-01'],
      ['pit_withholding', '2026-Q4', '2027-02-01'],
    ]);
  });

  it('dues the provisional CIT on the last day of the month after each quarter from 2026-07-01, and the year-end filings after it', () => {
    const calendar = profile({ obligations: ['cit_provisional', 'cit_finalization', 'pit_finalization', 'financial_statements'] });
    // Decree 252/2026/NĐ-CP Article 24(2): the last day, 31 October 2026, a Saturday, so Monday 2 November.
    expect(dues(calendar, '2026-10-01', '2026-11-30')).toEqual([['cit_provisional', '2026-Q3', '2026-11-02']]);
    expect(dues(calendar, '2027-01-01', '2027-05-31')).toEqual([
      // 31 January 2027 is a Sunday.
      ['cit_provisional', '2026-Q4', '2027-02-01'],
      ['cit_finalization', '2026', '2027-03-31'],
      ['pit_finalization', '2026', '2027-03-31'],
      ['financial_statements', '2026', '2027-03-31'],
      // 30 April 2027 is a Friday and a holiday, then the weekend (1 May is a Saturday holiday): Monday 3 May, the make-up day not given yet.
      ['cit_provisional', '2027-Q1', '2027-05-03'],
    ]);
    // 90 days after 31 December 2027 is 30 March 2028, a leap year.
    expect(dues(calendar, '2028-03-01', '2028-03-31').filter(([o]) => o === 'financial_statements')).toEqual([['financial_statements', '2027', '2028-03-30']]);
  });

  it('keeps Monday 31 January 2028 as a working day: no Tết 2028 notice exists yet, so nothing is guessed (issue #2143)', () => {
    const p = profile({ vatFilingPeriod: 'quarter', obligations: ['pit_withholding', 'cit_provisional'], pitFilingPeriod: 'quarter' });
    // The fourth quarter of 2027: the last day of January 2028, due the same day. The earlier table guessed Tết 2028 as 25 to 29 January and a make-up Monday
    // 31 January, which showed 1 February: one day later than the real date if the 2028 notice gives the days as 2027's does.
    expect(dues(p, '2028-01-01', '2028-02-29')).toEqual([
      ['vat_return', '2027-Q4', '2028-01-31'],
      ['pit_withholding', '2027-Q4', '2028-01-31'],
      ['cit_provisional', '2027-Q4', '2028-01-31'],
    ]);
    // The same quarter a year before: 31 January 2027 is a Sunday, Tết is 4 to 10 February (dispatch 10065/VPCP-KGVX), so Monday 1 February.
    expect(dues(p, '2027-01-01', '2027-02-28')).toEqual([
      ['vat_return', '2026-Q4', '2027-02-01'],
      ['pit_withholding', '2026-Q4', '2027-02-01'],
      ['cit_provisional', '2026-Q4', '2027-02-01'],
    ]);
  });

  it('keeps the 30th for a quarter that began before 2026-07-01 and uses the last day from the next quarter', () => {
    const calendar = profile({ obligations: ['cit_provisional'] });
    // The first quarter of 2026 keeps the 30th, 30 April 2026, a holiday (1 May is a holiday and the weekend follows): Monday 4 May.
    expect(dues(calendar, '2026-04-01', '2026-05-31')).toEqual([['cit_provisional', '2026-Q1', '2026-05-04']]);
    // The second quarter of 2026 began on 1 April: still the 30th, Thursday 30 July (the last day, 31 July, is a Friday).
    expect(dues(calendar, '2026-07-01', '2026-07-31')).toEqual([['cit_provisional', '2026-Q2', '2026-07-30']]);
    // The third quarter of 2027: the last day, 31 October, is a Sunday, so Monday 1 November.
    expect(dues(calendar, '2027-10-01', '2027-11-30')).toEqual([['cit_provisional', '2027-Q3', '2027-11-01']]);
  });

  it('has no two rules of one obligation and frequency that cover the same first day', () => {
    for (const a of TAX_RULES) {
      for (const b of TAX_RULES) {
        if (a === b || a.obligation !== b.obligation || a.frequency !== b.frequency) continue;
        const aEnd = a.effectiveTo ?? '9999-12-31';
        const bEnd = b.effectiveTo ?? '9999-12-31';
        expect(a.effectiveFrom <= bEnd && b.effectiveFrom <= aEnd, `${a.obligation} ${a.frequency}`).toBe(false);
      }
    }
  });

  it('counts a fiscal year ending in March by its own quarters, and names it by the year it ends in', () => {
    const march = profile({ obligations: ['cit_provisional', 'cit_finalization', 'pit_finalization'], fiscalYearEndMonth: 3 });
    // Fiscal year 2027 runs from April 2026 to March 2027: its first quarter ends in June 2026.
    const july = taxDues(march, '2026-07-01', '2026-07-31');
    expect(july.map((d) => [d.obligation, d.period, d.periodStart, d.periodEnd, d.dueDate])).toEqual([['cit_provisional', '2027-Q1', '2026-04-01', '2026-06-30', '2026-07-30']]);
    // Its finalization is due at the end of June 2027; the PIT finalization stays on the calendar year.
    expect(dues(march, '2027-03-01', '2027-06-30')).toEqual([
      ['pit_finalization', '2026', '2027-03-31'],
      // 30 April 2027, a Friday and a holiday, then 1 May (a Saturday holiday) and the weekend: Monday 3 May.
      ['cit_provisional', '2027-Q4', '2027-05-03'],
      ['cit_finalization', '2027', '2027-06-30'],
    ]);
  });

  it('lists the license fee for the years it was due, and not from 2026', () => {
    const p = profile({ obligations: ['license_fee'] });
    expect(dues(p, '2025-01-01', '2025-12-31')).toEqual([['license_fee', '2025', '2025-01-30']]);
    // A window in January, before the year it covers has ended, still finds it.
    expect(dues(p, '2025-01-15', '2025-02-14')).toEqual([['license_fee', '2025', '2025-01-30']]);
    expect(dues(p, '2024-12-20', '2025-01-19')).toEqual([]);
    expect(dues(p, '2026-01-01', '2027-12-31')).toEqual([]);
  });

  it('lists only what the profile turns on', () => {
    expect(dues(profile(), '2026-01-01', '2026-12-31')).toEqual([]);
    // PIT withholding needs its frequency; the VAT return follows the org's VAT filing period.
    expect(dues(profile({ obligations: ['pit_withholding', 'vat_return'] }), '2026-01-01', '2026-12-31')).toEqual([]);
    expect(() => taxDues(profile({ fiscalYearEndMonth: 13 }), '2026-01-01', '2026-01-31')).toThrow(/not a month/);
  });

  it('gives every obligation a rule with its legal basis, none confirmed yet', () => {
    for (const obligation of TAX_OBLIGATIONS) expect(TAX_RULES.some((r) => r.obligation === obligation), obligation).toBe(true);
    for (const rule of TAX_RULES) {
      expect(rule.legalBasis.length).toBeGreaterThan(10);
      expect(rule.confirmed).toBe(false);
    }
  });
});

describe('fiscal year bounds and numbering', () => {
  it('matches the calendar year when ending in December, and spans two calendar years otherwise', () => {
    expect(fiscalYearBounds(2026)).toEqual({ from: '2026-01-01', to: '2026-12-31' });
    expect(fiscalYearBounds(2026, 3)).toEqual({ from: '2025-04-01', to: '2026-03-31' });
    expect(fiscalYearBounds(2026, 6)).toEqual({ from: '2025-07-01', to: '2026-06-30' });
    expect(fiscalYearBounds(2026, 9)).toEqual({ from: '2025-10-01', to: '2026-09-30' });
    expect(fiscalYearBounds(2026, 1)).toEqual({ from: '2025-02-01', to: '2026-01-31' });
    // Leap-year February end month.
    expect(fiscalYearBounds(2024, 2)).toEqual({ from: '2023-03-01', to: '2024-02-29' });
    expect(fiscalYearBounds(2025, 2)).toEqual({ from: '2024-03-01', to: '2025-02-28' });
  });

  it('names the fiscal year by the calendar year it ends in', () => {
    expect(fiscalYearOfDate('2025-03-31', 3)).toBe(2025);
    expect(fiscalYearOfDate('2025-04-01', 3)).toBe(2026);
    expect(fiscalYearOfDate('2026-03-31', 3)).toBe(2026);
    expect(fiscalYearOfDate('2026-04-01', 3)).toBe(2027);
    expect(fiscalYearOfDate('2026-12-31', 12)).toBe(2026);
  });

  it('lists the twelve YYYY-MM months of a fiscal year in order', () => {
    expect(fiscalYearMonths(2026, 3)).toEqual([
      '2025-04', '2025-05', '2025-06', '2025-07', '2025-08', '2025-09',
      '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03',
    ]);
    expect(fiscalYearMonths(2026, 12)).toHaveLength(12);
    expect(fiscalYearMonths(2026, 12)[0]).toBe('2026-01');
    expect(fiscalYearMonths(2026, 12)[11]).toBe('2026-12');
  });

  it('rejects invalid months, years, or dates', () => {
    expect(() => fiscalYearBounds(2026, 0)).toThrow(/not a month/);
    expect(() => fiscalYearBounds(2026, 13)).toThrow(/not a month/);
    expect(() => fiscalYearOfDate('2026-02-30', 3)).toThrow(/not a calendar date/);
  });

  it('requires locking through the final calendar VAT quarter when filing quarterly', () => {
    expect(archiveLockEnd(2026, 2, 'month')).toBe('2026-02-28');
    expect(archiveLockEnd(2026, 2, null)).toBe('2026-02-28');
    expect(archiveLockEnd(2026, 2, 'quarter')).toBe('2026-03-31');
    expect(archiveLockEnd(2024, 2, 'quarter')).toBe('2024-03-31');
    expect(archiveLockEnd(2026, 3, 'quarter')).toBe('2026-03-31');
    expect(archiveLockEnd(2026, 4, 'quarter')).toBe('2026-06-30');
    expect(archiveLockEnd(2026, 12, 'quarter')).toBe('2026-12-31');
  });

  it('shifts calendar days cleanly', () => {
    expect(addCalendarDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addCalendarDays('2024-02-29', 1)).toBe('2024-03-01');
  });
});
