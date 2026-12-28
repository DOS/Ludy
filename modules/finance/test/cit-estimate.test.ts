// SPDX-License-Identifier: AGPL-3.0-only
// The quarterly CIT estimate (#6710, #6774) as pure functions: the dated rate table and the band edges of the prior year's revenue (1 billion from 2026, 3 and 50 billion, edges included in the lower band), the standard rate where the revenue is
// not known, the profit before tax read from balances (the CIT expense 821 and 911 left out), the prior year's revenue base (511 less 521 plus 515 and 711), when the prior year counts as known, the rounding of the estimate, the quarter's share as the
// change of the year-to-date estimate, and what is booked on 3334. The query that reads the books is tested on PostgreSQL in apps/kernel/test/finance-cit-estimate.db.test.ts.
import { describe, expect, it } from 'vitest';
import { CIT_NOT_COUNTED, CIT_RATE_FIRST_YEAR } from '@ludy/kernel-contract';
import { CIT_RATE_TABLE, CIT_RES_198, bookedOn3334, citFigures, citOn, booksCoverPriorYear, decideCitRate, isRes198ThreeYearExempt, monthsOperating, scaleToTwelveMonths, citRateFor, citRateRow, priorYearKnown, profitBeforeTax, revenueBase, type CitRateFacts } from '../src/domain/cit-estimate.ts';

const row = (accountCode: string, debit: string, credit: string) => ({ accountCode, debit, credit });

describe('the dated rate table', () => {
  const EXEMPT = 'Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3 (thêm bởi Nghị định 141/2026/NĐ-CP Điều 2)';
  it('starts with the 2025 tax period and cites the law article on every rate', () => {
    expect(CIT_RATE_FIRST_YEAR).toBe(2025);
    expect(CIT_RATE_TABLE.map((r) => r.fromYear)).toEqual([2025, 2026]);
    const [first, second] = CIT_RATE_TABLE;
    expect(first?.standard).toEqual({ percent: '20', source: 'Luật 67/2025/QH15 Điều 10 khoản 1' });
    expect(first?.bands).toEqual([
      { revenueUpTo: '3000000000', percent: '15', basis: 'reduced_15', source: 'Luật 67/2025/QH15 Điều 10 khoản 2' },
      { revenueUpTo: '50000000000', percent: '17', basis: 'reduced_17', source: 'Luật 67/2025/QH15 Điều 10 khoản 3' },
    ]);
    // Ascending, so the first band that holds the revenue is the right one.
    expect(first?.bands.map((b) => Number(b.revenueUpTo))).toEqual([3e9, 50e9]);
    // The 2026 row adds the exempt band (up to 1 billion) and keeps the other rates and their sources.
    expect(second?.standard).toEqual(first?.standard);
    expect(second?.bands).toEqual([{ revenueUpTo: '1000000000', percent: '0', basis: 'exempt', source: EXEMPT }, ...(first?.bands ?? [])]);
    expect(second?.bands.map((b) => Number(b.revenueUpTo))).toEqual([1e9, 3e9, 50e9]);
  });

  it('carries a legal citation on every rate of every row', () => {
    for (const r of CIT_RATE_TABLE) {
      expect(r.standard.source).toMatch(/(Luật|Nghị định) \d+\/\d{4}\/.+ Điều \d+ khoản \d+/);
      for (const b of r.bands) expect(b.source).toMatch(/(Luật|Nghị định) \d+\/\d{4}\/.+ Điều \d+ khoản \d+/);
    }
  });

  it('has no row before 2025, the 2025 row for 2025 and the 2026 row from 2026', () => {
    expect(citRateRow(2024)).toBeNull();
    expect(citRateFor(2024, '1')).toBeNull();
    expect(citRateRow(2025)?.fromYear).toBe(2025);
    expect(citRateRow(2026)?.fromYear).toBe(2026);
    expect(citRateRow(2030)?.fromYear).toBe(2026);
  });
});

describe('citRateFor: the band of the prior year\'s revenue', () => {
  it('uses 15% up to and including 3 billion dong in the 2025 period (no exempt band yet)', () => {
    expect(citRateFor(2025, '0')).toMatchObject({ percent: '15', basis: 'reduced_15', source: 'Luật 67/2025/QH15 Điều 10 khoản 2' });
    expect(citRateFor(2025, '1000000000')).toMatchObject({ percent: '15', basis: 'reduced_15' });
    expect(citRateFor(2025, '3000000000')).toMatchObject({ percent: '15', basis: 'reduced_15' });
  });

  it('is exempt (0%) up to and including 1 billion dong from the 2026 period, then 15% up to 3 billion', () => {
    const exempt = { percent: '0', basis: 'exempt', source: 'Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3 (thêm bởi Nghị định 141/2026/NĐ-CP Điều 2)' };
    expect(citRateFor(2026, '0')).toEqual(exempt);
    expect(citRateFor(2026, '999999999.99')).toEqual(exempt);
    expect(citRateFor(2026, '1000000000')).toEqual(exempt);
    expect(citRateFor(2027, '1000000000')).toEqual(exempt);
    expect(citRateFor(2026, '1000000000.01')).toMatchObject({ percent: '15', basis: 'reduced_15', source: 'Luật 67/2025/QH15 Điều 10 khoản 2' });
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

describe('profitBeforeTax and revenueBase', () => {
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

  it('reads the revenue base as 511 less the deductions of 521, plus 515 and 711, and keeps the parts', () => {
    const rows = [row('5111', '0', '1000'), row('5113', '0', '500'), row('5118', '100', '0'), row('521', '200', '0'), row('5211', '0', '0'), row('515', '0', '70'), row('711', '0', '30'), row('632', '300', '0')];
    expect(revenueBase(rows)).toEqual({ sales: '1400', deductions: '200', financial: '70', other: '30', total: '1300' });
    expect(revenueBase([])).toEqual({ sales: '0', deductions: '0', financial: '0', other: '0', total: '0' });
  });

  it('puts a base with 521, 515 and 711 on the right side of the 1 billion edge', () => {
    // 1.2 billion of sales less 300 million of deductions, plus 80 million and 20 million of other income: exactly 1 billion, which is exempt; one dong more is not.
    const rows = (extra: string) => [row('5111', '0', '1200000000'), row('521', '300000000', '0'), row('515', '0', '80000000'), row('711', '0', extra)];
    expect(revenueBase(rows('20000000')).total).toBe('1000000000');
    expect(citRateFor(2026, revenueBase(rows('20000000')).total)).toMatchObject({ basis: 'exempt' });
    expect(citRateFor(2026, revenueBase(rows('20000001')).total)).toMatchObject({ basis: 'reduced_15' });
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
  it('names the five things it never reads (the income of Điều 23 khoản 9 included)', () => {
    expect(CIT_NOT_COUNTED).toEqual(['non_deductible', 'incentives', 'loss_carry_forward', 'related_party', 'excluded_income']);
  });
});

describe('monthsOperating and scaleToTwelveMonths: a prior year of fewer than 12 months', () => {
  it('counts the start month in full, 12 for January and 1 for December', () => {
    expect(monthsOperating('2025-01-01')).toBe(12);
    expect(monthsOperating('2025-01-31')).toBe(12);
    expect(monthsOperating('2025-06-15')).toBe(7);
    expect(monthsOperating('2025-06-30')).toBe(7);
    expect(monthsOperating('2025-12-31')).toBe(1);
  });

  it('divides by the months actually operated, multiplies by 12 and rounds to the dong half up', () => {
    expect(scaleToTwelveMonths('400000000', 7)).toBe('685714286');
    expect(scaleToTwelveMonths('100000000', 6)).toBe('200000000');
    expect(scaleToTwelveMonths('1', 8)).toBe('2');
    expect(scaleToTwelveMonths('1', 12)).toBe('1');
    // 5 over 8 months is 7.5 dong: half up.
    expect(scaleToTwelveMonths('5', 8)).toBe('8');
  });
});

describe('booksCoverPriorYear', () => {
  it('without a founding date it is priorYearKnown', () => {
    expect(booksCoverPriorYear('2025-01-01', 2026, null)).toBe(true);
    expect(booksCoverPriorYear('2025-01-02', 2026, null)).toBe(false);
    expect(booksCoverPriorYear(null, 2026, null)).toBe(false);
  });

  it('with a founding date the books must begin in the founding month or before it', () => {
    expect(booksCoverPriorYear('2025-06-20', 2026, '2025-06-15')).toBe(true);
    expect(booksCoverPriorYear('2025-06-01', 2026, '2025-06-15')).toBe(true);
    expect(booksCoverPriorYear('2025-07-01', 2026, '2025-06-15')).toBe(false);
    expect(booksCoverPriorYear(null, 2026, '2025-06-15')).toBe(false);
  });
});

describe('decideCitRate: what is known decides the rate', () => {
  const base: CitRateFacts = { year: 2026, relatedCompany: false, firstPeriod: false, expectedRevenue: null, priorFoundedOn: null, filedRevenue: null, booksRevenue: null };
  const SRC_RELATED = 'Nghị định 320/2025/NĐ-CP Điều 11 khoản 4 điểm c; Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3 điểm d';

  it('is the table\'s rate by the books\' revenue, with nothing scaled, as before', () => {
    expect(decideCitRate({ ...base, booksRevenue: '2000000000' })).toMatchObject({ percent: '15', basis: 'reduced_15', revenue: '2000000000', revenueSource: 'books', scaledMonths: null, unscaledRevenue: null });
    expect(decideCitRate({ ...base, booksRevenue: '1000000000' })).toMatchObject({ percent: '0', basis: 'exempt' });
    expect(decideCitRate({ ...base, booksRevenue: '50000000000' })).toMatchObject({ percent: '17', basis: 'reduced_17' });
    expect(decideCitRate({ ...base, booksRevenue: '50000000001' })).toMatchObject({ percent: '20', basis: 'standard_over_ceiling' });
    expect(decideCitRate(base)).toMatchObject({ percent: '20', basis: 'standard_unknown_revenue', revenue: null, revenueSource: null });
    expect(decideCitRate({ ...base, year: 2024 })).toBeNull();
  });

  it('takes the filed return\'s revenue over the books\' when a person entered it, and over an unknown prior year', () => {
    expect(decideCitRate({ ...base, filedRevenue: '900000000', booksRevenue: '5000000000' })).toMatchObject({ percent: '0', basis: 'exempt', revenue: '900000000', revenueSource: 'filed_return' });
    expect(decideCitRate({ ...base, filedRevenue: '2000000000' })).toMatchObject({ percent: '15', revenueSource: 'filed_return' });
  });

  it('scales a prior year of fewer than 12 months before the band is chosen, whichever figure it is', () => {
    // 7 months with 600,000,000: scaled to 1,028,571,429, just above the exemption, so 15%; the same 7 months with 580,000,000 scales to 994,285,714: exempt.
    const young = { ...base, priorFoundedOn: '2025-06-15' };
    expect(decideCitRate({ ...young, booksRevenue: '600000000' })).toMatchObject({ percent: '15', revenue: '1028571429', revenueSource: 'books', scaledMonths: 7, unscaledRevenue: '600000000' });
    expect(decideCitRate({ ...young, booksRevenue: '580000000' })).toMatchObject({ percent: '0', basis: 'exempt', revenue: '994285714', scaledMonths: 7 });
    expect(decideCitRate({ ...young, filedRevenue: '400000000' })).toMatchObject({ basis: 'exempt', revenue: '685714286', revenueSource: 'filed_return', unscaledRevenue: '400000000' });
    // The books beginning before the founding date change nothing: revenue cannot precede the company, so what the prior year holds was earned in its 7 months and is scaled (900,000,000 is 1,542,857,143 a year).
    expect(decideCitRate({ ...young, booksRevenue: '900000000' })).toMatchObject({ percent: '15', revenue: '1542857143', scaledMonths: 7, unscaledRevenue: '900000000' });
    // Set up in January: a whole year, nothing to scale. Nothing known: no scaling either.
    expect(decideCitRate({ ...base, priorFoundedOn: '2025-01-10', booksRevenue: '600000000' })).toMatchObject({ revenue: '600000000', scaledMonths: null, unscaledRevenue: null });
    expect(decideCitRate({ ...young })).toMatchObject({ basis: 'standard_unknown_revenue', scaledMonths: null });
  });

  it('rests a first period on the revenue a person expects, and on none known uses the standard rate', () => {
    const first = { ...base, firstPeriod: true };
    expect(decideCitRate({ ...first, expectedRevenue: '800000000' })).toMatchObject({ percent: '0', basis: 'exempt', revenue: '800000000', revenueSource: 'expected', scaledMonths: null });
    expect(decideCitRate({ ...first, expectedRevenue: '2500000000' })).toMatchObject({ percent: '15', basis: 'reduced_15', revenueSource: 'expected' });
    expect(decideCitRate({ ...first, expectedRevenue: '30000000000' })).toMatchObject({ percent: '17', basis: 'reduced_17' });
    expect(decideCitRate({ ...first, expectedRevenue: '60000000000' })).toMatchObject({ percent: '20', basis: 'standard_over_ceiling' });
    expect(decideCitRate(first)).toMatchObject({ percent: '20', basis: 'standard_unknown_revenue', revenue: null, revenueSource: null });
    // A first period never reads the prior year, whatever the books or a filed return say.
    expect(decideCitRate({ ...first, filedRevenue: '5000000000', booksRevenue: '5000000000', expectedRevenue: '800000000' })).toMatchObject({ basis: 'exempt', revenueSource: 'expected' });
  });

  it('forces the standard rate on a related company, with no exemption, and names the clauses it rests on', () => {
    expect(decideCitRate({ ...base, relatedCompany: true, booksRevenue: '500000000' })).toEqual({
      percent: '20',
      basis: 'standard_related_company',
      source: SRC_RELATED,
      revenue: null,
      revenueSource: null,
      scaledMonths: null,
      unscaledRevenue: null,
    });
    expect(decideCitRate({ ...base, year: 2025, relatedCompany: true })).toMatchObject({ percent: '20', basis: 'standard_related_company', source: 'Nghị định 320/2025/NĐ-CP Điều 11 khoản 4 điểm c' });
    expect(decideCitRate({ ...base, relatedCompany: true, firstPeriod: true, expectedRevenue: '800000000' })).toMatchObject({ percent: '20', basis: 'standard_related_company' });
  });

  it('applies Res 198/2025 3-year SME exemption strictly on explicit opt-in without altering Law 67 / Decree 141 bands (#13400)', () => {
    const profile = { res198SmeExemptionOptIn: true, firstRegistrationDate: '2025-05-20' };
    // Never assumed silently when citProfile is missing or opt-in is false
    expect(isRes198ThreeYearExempt(2026, undefined, false)).toBe(false);
    expect(isRes198ThreeYearExempt(2026, { ...profile, res198SmeExemptionOptIn: false }, false)).toBe(false);
    expect(decideCitRate({ ...base, booksRevenue: '5000000000' })).toMatchObject({ percent: '17', basis: 'reduced_17' });

    // 3-year window: 2025, 2026, 2027 exempt; 2028 reverts to normal Law 67 / Decree 141 bands
    for (const yr of [2025, 2026, 2027]) {
      expect(isRes198ThreeYearExempt(yr, profile, false)).toBe(true);
      expect(decideCitRate({ ...base, year: yr, booksRevenue: '5000000000', citProfile: profile })).toMatchObject({
        percent: '0',
        basis: 'exempt',
        source: `${CIT_RES_198} Điều 10 khoản 4 (chờ kế toán #61 xác nhận)`,
        res198Applied: true,
        requiresAccountantSignOff: true,
      });
    }
    expect(isRes198ThreeYearExempt(2028, profile, false)).toBe(false);
    expect(decideCitRate({ ...base, year: 2028, booksRevenue: '5000000000', citProfile: profile })).toMatchObject({
      percent: '17',
      basis: 'reduced_17',
    });

    // Disqualifiers: restructuring, related company, invalid date, pre-2025-05-17 enactment
    expect(isRes198ThreeYearExempt(2026, { ...profile, excludedByRestructuring: true }, false)).toBe(false);
    expect(isRes198ThreeYearExempt(2026, profile, true)).toBe(false);
    expect(decideCitRate({ ...base, relatedCompany: true, booksRevenue: '5000000000', citProfile: profile })).toMatchObject({
      percent: '20',
      basis: 'standard_related_company',
    });
    expect(isRes198ThreeYearExempt(2026, { ...profile, firstRegistrationDate: '2026-02-30' }, false)).toBe(false);
    expect(isRes198ThreeYearExempt(2025, { ...profile, firstRegistrationDate: '2025-05-16' }, false)).toBe(false);
    expect(isRes198ThreeYearExempt(2024, { ...profile, firstRegistrationDate: '2024-01-01' }, false)).toBe(false);

    // Decree 141/2026 <=1B exempt band remains intact even without Res 198 opt-in
    expect(decideCitRate({ ...base, year: 2026, booksRevenue: '900000000' })).toMatchObject({
      percent: '0',
      basis: 'exempt',
      source: 'Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3 (thêm bởi Nghị định 141/2026/NĐ-CP Điều 2)',
    });
  });
});
