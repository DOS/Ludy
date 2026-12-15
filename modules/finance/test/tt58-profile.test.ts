// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  earliestTt58EffectiveFrom,
  isTt58FiscalYearStart,
  resolveTt58AsOfDate,
  tt58Eligibility,
  tt58FiscalYearStartMonth,
  tt58SelectableFiscalYearStarts,
  tt58TaxMethodGroup,
} from '../src/domain/tt58-profile.ts';

describe('tt58-profile domain helpers (#8905)', () => {
  it('computes fiscal year start month from fiscal year end month', () => {
    expect(tt58FiscalYearStartMonth(12)).toBe(1);
    expect(tt58FiscalYearStartMonth(6)).toBe(7);
    expect(tt58FiscalYearStartMonth(9)).toBe(10);
    expect(tt58FiscalYearStartMonth(3)).toBe(4);
    expect(() => tt58FiscalYearStartMonth(0)).toThrow();
    expect(() => tt58FiscalYearStartMonth(13)).toThrow();
  });

  it('checks fiscal year start alignment', () => {
    expect(isTt58FiscalYearStart('2027-01-01', 12)).toBe(true);
    expect(isTt58FiscalYearStart('2026-07-01', 12)).toBe(false);
    expect(isTt58FiscalYearStart('2026-07-01', 6)).toBe(true);
    expect(isTt58FiscalYearStart('2026-07-02', 6)).toBe(false);
    expect(isTt58FiscalYearStart('2026-10-01', 9)).toBe(true);
    expect(isTt58FiscalYearStart('bad-date', 12)).toBe(false);
  });

  it('computes earliest effective date >= 2026-07-01 respecting latest row and period lock', () => {
    expect(
      earliestTt58EffectiveFrom({ fiscalYearEndMonth: 12, latestEffectiveFrom: null, lockedThrough: null }),
    ).toBe('2027-01-01');
    expect(
      earliestTt58EffectiveFrom({ fiscalYearEndMonth: 6, latestEffectiveFrom: null, lockedThrough: null }),
    ).toBe('2026-07-01');
    expect(
      earliestTt58EffectiveFrom({ fiscalYearEndMonth: 9, latestEffectiveFrom: null, lockedThrough: null }),
    ).toBe('2026-10-01');
    expect(
      earliestTt58EffectiveFrom({ fiscalYearEndMonth: 3, latestEffectiveFrom: null, lockedThrough: null }),
    ).toBe('2027-04-01');
    expect(
      earliestTt58EffectiveFrom({ fiscalYearEndMonth: 12, latestEffectiveFrom: '2027-01-01', lockedThrough: null }),
    ).toBe('2028-01-01');
    expect(
      earliestTt58EffectiveFrom({ fiscalYearEndMonth: 12, latestEffectiveFrom: null, lockedThrough: '2027-01-31' }),
    ).toBe('2028-01-01');
    expect(
      earliestTt58EffectiveFrom({ fiscalYearEndMonth: 6, latestEffectiveFrom: '2026-07-01', lockedThrough: '2027-06-30' }),
    ).toBe('2027-07-01');
  });

  it('generates selectable fiscal year starts', () => {
    expect(tt58SelectableFiscalYearStarts('2027-01-01', 3)).toEqual(['2027-01-01', '2028-01-01', '2029-01-01']);
    expect(tt58SelectableFiscalYearStarts('2026-07-01', 2)).toEqual(['2026-07-01', '2027-07-01']);
  });

  it('maps the 4 VAT/CIT tax-method groups', () => {
    expect(tt58TaxMethodGroup('deduction', 'income')).toBe(1);
    expect(tt58TaxMethodGroup('percentage', 'income')).toBe(2);
    expect(tt58TaxMethodGroup('deduction', 'percentage')).toBe(3);
    expect(tt58TaxMethodGroup('percentage', 'percentage')).toBe(4);
  });

  it('evaluates eligibility against entity kind and books regime', () => {
    expect(tt58Eligibility('company', 'tt133')).toEqual({ eligible: true, ineligibleReason: null });
    expect(tt58Eligibility('household', 'tt133')).toEqual({ eligible: false, ineligibleReason: 'HOUSEHOLD' });
    expect(tt58Eligibility('company', 'tt99')).toEqual({ eligible: false, ineligibleReason: 'TT99_ACTIVE' });
  });

  it('resolves as-of date from explicit date, year, or today', () => {
    expect(resolveTt58AsOfDate({ date: '2027-06-15', fiscalYearEndMonth: 12, today: '2026-12-15' })).toBe('2027-06-15');
    expect(resolveTt58AsOfDate({ year: 2027, fiscalYearEndMonth: 12, today: '2026-12-15' })).toBe('2027-01-01');
    expect(resolveTt58AsOfDate({ year: 2026, fiscalYearEndMonth: 6, today: '2026-12-15' })).toBe('2026-07-01');
    expect(resolveTt58AsOfDate({ fiscalYearEndMonth: 12, today: '2026-12-15' })).toBe('2026-12-15');
  });
});
