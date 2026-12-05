// SPDX-License-Identifier: AGPL-3.0-only
// The quarterly CIT estimate (#6710) as pure functions: the dated rate table and the band edges of the prior year's revenue (3 and 50 billion, edges included in the lower band), the standard rate where the revenue is
// not known, the profit before tax read from balances (the CIT expense 821 and 911 left out), the prior year's sales revenue, when the prior year counts as known, the rounding of the estimate, the quarter's share as the
// change of the year-to-date estimate, and what is booked on 3334. The query that reads the books is tested on PostgreSQL in apps/kernel/test/finance-cit-estimate.db.test.ts.
import { describe, expect, it } from 'vitest';
import { CIT_NOT_COUNTED, CIT_RATE_FIRST_YEAR } from '@ludy/kernel-contract';
import { CIT_RATE_TABLE, bookedOn3334, citFigures, citOn, citRateFor, citRateRow, priorYearKnown, profitBeforeTax, salesRevenue } from '../src/domain/cit-estimate.ts';

const row = (accountCode: string, debit: string, credit: string) => ({ accountCode, debit, credit });

describe('the dated rate table', () => {
  it('starts with the 2025 tax period and cites the law article on every rate', () => {
    expect(CIT_RATE_FIRST_YEAR).toBe(2025);
    expect(CIT_RATE_TABLE.map((r) => r.fromYear)).toEqual([2025]);
    const [first] = CIT_RATE_TABLE;
    expect(first?.standard).toEqual({ percent: '20', source: 'Luật 67/2025/QH15 Điều 10 khoản 1' });
    expect(first?.bands).toEqual([
      { revenueUpTo: '3000000000', percent: '15', source: 'Luật 67/2025/QH15 Điều 10 khoản 2' },
      { revenueUpTo: '50000000000', percent: '17', source: 'Luật 67/2025/QH15 Điều 10 khoản 3' },
    ]);
    // Ascending, so the first band that holds the revenue is the right one.
    expect(first?.bands.map((b) => Number(b.revenueUpTo))).toEqual([3e9, 50e9]);
  });

  it('has no row before 2025, and the 2025 row for every later year', () => {
    expect(citRateRow(2024)).toBeNull();
    expect(citRateFor(2024, '1')).toBeNull();
    expect(citRateRow(2025)?.fromYear).toBe(2025);
    expect(citRateRow(2030)?.fromYear).toBe(2025);
  });
});

describe('citRateFor: the band of the prior year\'s revenue', () => {
  it('uses 15% up to and including 3 billion dong', () => {
    expect(citRateFor(2026, '0')).toMatchObject({ percent: '15', basis: 'reduced_15', source: 'Luật 67/2025/QH15 Điều 10 khoản 2' });
    expect(citRateFor(2026, '2999999999.99')).toMatchObject({ percent: '15', basis: 'reduced_15' });
    expect(citRateFor(2026, '3000000000')).toMatchObject({ percent: '15', basis: 'reduced_15' });
  });

  it('uses 17% above 3 billion and up to and including 50 billion dong', () => {
    expect(citRateFor(2026, '3000000000.01')).toMatchObject({ percent: '17', basis: 'reduced_17', source: 'Luật 67/2025/QH15 Điều 10 khoản 3' });
    expect(citRateFor(2026, '3000000001')).toMatchObject({ percent: '17', basis: 'reduced_17' });
    expect(citRateFor(2026, '50000000000')).toMatchObject({ percent: '17', basis: 'reduced_17' });
  });

  it('uses the standard 20% above 50 billion dong', () => {
    expect(citRateFor(2026, '50000000000.01')).toEqual({ percent: '20', basis: 'standard_over_ceiling', source: 'Luật 67/2025/QH15 Điều 10 khoản 1' });
    expect(citRateFor(2026, '60000000000')).toMatchObject({ percent: '20', basis: 'standard_over_ceiling' });
  });

  it('uses the standard rate, and says the revenue is not known, when it is not', () => {
    expect(citRateFor(2026, null)).toEqual({ percent: '20', basis: 'standard_unknown_revenue', source: 'Luật 67/2025/QH15 Điều 10 khoản 1' });
  });
});

describe('profitBeforeTax and salesRevenue', () => {
  it('is revenue and income against costs and expenses, without 821 and 911', () => {
    const rows = [
      row('5111', '0', '1000'),
      row('515', '0', '50'),
      row('632', '300', '0'),
      row('6422', '100', '0'),
      row('711', '0', '20'),
      row('811', '10', '0'),
      // The CIT expense itself is what is estimated, so it is not part of the profit before tax; 911 and the balance sheet are not read.
      row('8211', '400', '0'),
      row('821', '5', '0'),
      row('911', '0', '9999'),
      row('1121', '500', '0'),
      row('3334', '0', '400'),
    ];
    // 1000 + 50 + 20 - 300 - 100 - 10
    expect(profitBeforeTax(rows)).toBe('660');
  });

  it('is negative for a loss and 0 for nothing', () => {
    expect(profitBeforeTax([row('5111', '0', '100'), row('6422', '250', '0')])).toBe('-150');
    expect(profitBeforeTax([])).toBe('0');
  });

  it('keeps the four decimals of the ledger exact', () => {
    expect(profitBeforeTax([row('5111', '0', '0.1000'), row('6422', '0.0300', '0')])).toBe('0.07');
  });

  it('reads the sales revenue from account 511 only, before the deductions of 521', () => {
    const rows = [row('5111', '0', '1000'), row('5113', '0', '500'), row('5118', '100', '0'), row('521', '200', '0'), row('515', '0', '70'), row('711', '0', '30')];
    expect(salesRevenue(rows)).toBe('1400');
  });
});

describe('priorYearKnown', () => {
  it('is known only when the books begin on or before the first day of the prior year', () => {
    expect(priorYearKnown('2025-01-01', 2026)).toBe(true);
    expect(priorYearKnown('2020-06-30', 2026)).toBe(true);
    expect(priorYearKnown('2025-01-02', 2026)).toBe(false);
    expect(priorYearKnown('2026-01-10', 2026)).toBe(false);
    expect(priorYearKnown(null, 2026)).toBe(false);
    // Books that begin earlier still cover a later prior year.
    expect(priorYearKnown('2025-01-01', 2027)).toBe(true);
    expect(priorYearKnown('2026-01-02', 2027)).toBe(false);
  });
});

describe('citOn: the tax on a profit', () => {
  it('is 0 when the profit is not above 0', () => {
    expect(citOn('0', '20')).toBe('0');
    expect(citOn('-100', '20')).toBe('0');
  });

  it('is the profit at the rate, rounded to the dong half up', () => {
    expect(citOn('600000000', '15')).toBe('90000000');
    expect(citOn('800000000', '17')).toBe('136000000');
    expect(citOn('10', '15')).toBe('2');
    expect(citOn('3', '17')).toBe('1');
    expect(citOn('1', '17')).toBe('0');
    expect(citOn('5', '15')).toBe('1');
    expect(citOn('0.4', '100')).toBe('0');
    expect(citOn('0.5', '100')).toBe('1');
  });
});

describe('citFigures: the quarter\'s share', () => {
  it('is the year-to-date estimate for the first quarter', () => {
    expect(citFigures('600000000', null, '15')).toEqual({ profitQuarter: '600000000', estimateYtd: '90000000', estimateQuarter: '90000000' });
  });

  it('is the change of the year-to-date estimate, so the quarters add up to the year', () => {
    const q1 = citFigures('600000000', null, '15');
    const q2 = citFigures('300000000', '600000000', '15');
    const q3 = citFigures('900000000', '300000000', '15');
    expect(q2).toEqual({ profitQuarter: '-300000000', estimateYtd: '45000000', estimateQuarter: '-45000000' });
    expect(q3).toEqual({ profitQuarter: '600000000', estimateYtd: '135000000', estimateQuarter: '90000000' });
    expect(Number(q1.estimateQuarter) + Number(q2.estimateQuarter) + Number(q3.estimateQuarter)).toBe(Number(q3.estimateYtd));
  });

  it('takes nothing from an estimate that was 0 when the year is a loss, and adds nothing for a loss that goes deeper', () => {
    expect(citFigures('-100', '-50', '20')).toEqual({ profitQuarter: '-50', estimateYtd: '0', estimateQuarter: '0' });
    expect(citFigures('50', '-100', '20')).toEqual({ profitQuarter: '150', estimateYtd: '10', estimateQuarter: '10' });
  });
});

describe('bookedOn3334', () => {
  it('gives the year\'s debits and credits and the balance to date (credit positive)', () => {
    const year = [row('3334', '50', '0'), row('3334', '0', '120'), row('1121', '0', '50')];
    const all = [row('3334', '50', '130'), row('8211', '130', '0')];
    expect(bookedOn3334(year, all)).toEqual({ debit: '50', credit: '120', balance: '80' });
    expect(bookedOn3334([], [])).toEqual({ debit: '0', credit: '0', balance: '0' });
    expect(bookedOn3334([], [row('3334', '90', '10')]).balance).toBe('-80');
  });
});

describe('what the estimate does not count', () => {
  it('names the four things it never reads', () => {
    expect(CIT_NOT_COUNTED).toEqual(['non_deductible', 'incentives', 'loss_carry_forward', 'related_party']);
  });
});
