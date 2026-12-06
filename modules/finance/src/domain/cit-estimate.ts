// SPDX-License-Identifier: AGPL-3.0-only
// The quarterly CIT estimate (#6710, slice 1), as pure functions: the dated rate table, the profit before tax read from account balances, and the estimate of the year to date and of the quarter. Ludy files nothing.
//
// The rate table is dated by the first tax period a row applies to and cites its legal source on every rate (verified against the text of the law, not from memory). The row in force from the 2025 tax period is
// Luật Thuế thu nhập doanh nghiệp số 67/2025/QH15 (passed 14 June 2025), Điều 10, which Điều 19 khoản 1 makes effective from 1 October 2025 and applicable "từ kỳ tính thuế thu nhập doanh nghiệp năm 2025":
// - khoản 1: "Thuế suất thuế thu nhập doanh nghiệp là 20%, trừ trường hợp quy định tại các khoản 2, 3 và 4 Điều này" (and the incentives of Điều 13, not counted here);
// - khoản 2: "Thuế suất 15% áp dụng đối với doanh nghiệp có tổng doanh thu năm không quá 03 tỷ đồng";
// - khoản 3: "Thuế suất 17% áp dụng đối với doanh nghiệp có tổng doanh thu năm từ trên 03 tỷ đồng đến không quá 50 tỷ đồng", and its last paragraph: the revenue that decides it "là tổng doanh thu của kỳ tính thuế
//   thu nhập doanh nghiệp trước liền kề", determined as the Government provides (Nghị định 320/2025/NĐ-CP Điều 11 khoản 4: the revenue from selling goods and providing services, "không bao gồm các khoản giảm
//   trừ doanh thu", on the business-results appendix of the prior year's return; a prior period under 12 months is scaled to 12 months by its actual months, which slice 2 of #6774 does not read yet).
// The row from the 2026 period adds the exempt band: Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3 (added by Nghị định 141/2026/NĐ-CP Điều 2, in force from 1 January 2026; law basis Luật 67/2025/QH15 Điều 4 khoản 14a added by
// Luật 09/2026/QH16): an enterprise whose revenue is up to 1 billion dong pays no CIT, on the same prior-year revenue as the 15% and 17% rates. The 2025 row is unchanged.
// khoản 4 (oil and gas 25 to 50%, rare resources 50% or 40%) is not for a small business and is not in the table. Where Ludy does not know the prior year's revenue (its books do not cover the whole prior year)
// the standard rate is used and the worksheet says so. Not read at all, so named in CIT_NOT_COUNTED: non-deductible expenses, incentives (Điều 13), loss carry-forward, the condition of Nghị định 320/2025/NĐ-CP
// Điều 11 khoản 4 điểm c that a subsidiary or related company of an enterprise that does not qualify gets no reduced rate, and the income Điều 23 khoản 9 leaves out of the 15%, 17% and exempt rates (capital and real estate
// transfers, work abroad, oil and gas and the like). Amounts are decimal strings through decimal.js; the estimate is rounded to the dong, half up
// (the same rule as the reduced-rate appendix of #6647; the form fixes none, and the rounding is on the accountant's list on #61).
import type { CitRateBasis } from '@ludy/kernel-contract';
import { Decimal, money, sum, toMoney, type DecimalValue, type Money } from '@ludy/l10n-vn';

export interface CitRateBand {
  // The band holds a prior-year revenue up to and including this amount (dong).
  revenueUpTo: string;
  percent: string;
  basis: Exclude<CitRateBasis, 'standard_over_ceiling' | 'standard_unknown_revenue'>;
  source: string;
}

export interface CitRateRow {
  // The first tax period (calendar year) the row applies to.
  fromYear: number;
  standard: { percent: string; source: string };
  // Ascending by revenueUpTo.
  bands: readonly CitRateBand[];
}

export const CIT_LAW_67 = 'Luật 67/2025/QH15';
export const CIT_DECREE_320 = 'Nghị định 320/2025/NĐ-CP';

export const CIT_RATE_TABLE: readonly CitRateRow[] = [
  {
    fromYear: 2025,
    standard: { percent: '20', source: `${CIT_LAW_67} Điều 10 khoản 1` },
    bands: [
      { revenueUpTo: '3000000000', percent: '15', basis: 'reduced_15', source: `${CIT_LAW_67} Điều 10 khoản 2` },
      { revenueUpTo: '50000000000', percent: '17', basis: 'reduced_17', source: `${CIT_LAW_67} Điều 10 khoản 3` },
    ],
  },
  {
    fromYear: 2026,
    standard: { percent: '20', source: `${CIT_LAW_67} Điều 10 khoản 1` },
    bands: [
      { revenueUpTo: '1000000000', percent: '0', basis: 'exempt', source: `${CIT_DECREE_320} Điều 4 khoản 15.3 (thêm bởi Nghị định 141/2026/NĐ-CP Điều 2)` },
      { revenueUpTo: '3000000000', percent: '15', basis: 'reduced_15', source: `${CIT_LAW_67} Điều 10 khoản 2` },
      { revenueUpTo: '50000000000', percent: '17', basis: 'reduced_17', source: `${CIT_LAW_67} Điều 10 khoản 3` },
    ],
  },
];

// The row in force for a tax period: the latest one that starts by that year; null before the table begins.
export function citRateRow(year: number): CitRateRow | null {
  let found: CitRateRow | null = null;
  for (const row of CIT_RATE_TABLE) if (row.fromYear <= year && (found === null || row.fromYear > found.fromYear)) found = row;
  return found;
}

export interface CitRate {
  percent: string;
  basis: CitRateBasis;
  source: string;
}

// The rate of a tax period from the prior year's revenue (null: not known). Standard when it is not known or above the top band; else the band that holds it (the exempt band of the 2026 row is a 0% band).
export function citRateFor(year: number, priorYearRevenue: string | null): CitRate | null {
  const row = citRateRow(year);
  if (row === null) return null;
  if (priorYearRevenue === null) return { percent: row.standard.percent, basis: 'standard_unknown_revenue', source: row.standard.source };
  const revenue = money(priorYearRevenue);
  const band = row.bands.find((b) => revenue.lessThanOrEqualTo(b.revenueUpTo));
  if (!band) return { percent: row.standard.percent, basis: 'standard_over_ceiling', source: row.standard.source };
  return { percent: band.percent, basis: band.basis, source: band.source };
}

export interface AccountBalance {
  accountCode: string;
  debit: string;
  credit: string;
}

const net = (rows: readonly AccountBalance[], keep: (code: string) => boolean): DecimalValue =>
  sum(rows.filter((r) => keep(r.accountCode)).map((r) => money(r.credit).minus(money(r.debit))));

// Profit before tax of the balances, as the year closing reads them (classes 5 to 8 moved to 911): credits minus debits of the revenue, income, cost and expense accounts, without 821 (the CIT expense itself,
// which is what is being estimated) and without 911. Closing entries are left out by the read, so a closed year reads as it did before the closing.
export const profitBeforeTax = (rows: readonly AccountBalance[]): Money => toMoney(net(rows, (code) => /^[5-8]/.test(code) && !code.startsWith('821') && !code.startsWith('911')));

export interface RevenueBase {
  // Account 511, 515 and 711 as credit balances, and the revenue deductions of 521 as a positive amount to subtract.
  sales: Money;
  deductions: Money;
  financial: Money;
  other: Money;
  // sales - deductions + financial + other.
  total: Money;
}

// The revenue that decides the rate: Nghị định 320/2025/NĐ-CP Điều 11 khoản 4 takes the revenue of the prior year's return, the sales and services revenue net of the deductions (511 less 521 under Circular 99), plus the
// financial income (515) and the other income (711). The parts are kept apart so the worksheet can show them; the books' own figure can be overridden by the one on the filed return (slice 2 of #6774).
export function revenueBase(rows: readonly AccountBalance[]): RevenueBase {
  const sales = toMoney(net(rows, (code) => code.startsWith('511')));
  // The deductions are the debit balance of 521 (worked as debits less credits, so an empty 521 is 0 and not a negative zero).
  const deductions = toMoney(sum(rows.filter((r) => r.accountCode.startsWith('521')).map((r) => money(r.debit).minus(money(r.credit)))));
  const financial = toMoney(net(rows, (code) => code.startsWith('515')));
  const other = toMoney(net(rows, (code) => code.startsWith('711')));
  return { sales, deductions, financial, other, total: toMoney(money(sales).minus(money(deductions)).plus(money(financial)).plus(money(other))) };
}

// Does the ledger know the prior year's revenue? Only when the entity's books begin on or before the prior year's first day, so the whole year is in them. A company that began later is estimated at the standard
// rate, and the worksheet says so, rather than guessing a scaling to 12 months from the first entry.
export const priorYearKnown = (booksStart: string | null, year: number): boolean => booksStart !== null && booksStart <= `${year - 1}-01-01`;

// CIT on a profit at a rate in percent: 0 when the profit is not above 0, else rounded to the dong, half up.
export const citOn = (profit: string, percent: string): Money => {
  const p = money(profit);
  if (!p.greaterThan(0)) return '0';
  return toMoney(p.times(money(percent)).dividedBy(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP));
};

export interface CitFigures {
  profitQuarter: Money;
  estimateYtd: Money;
  estimateQuarter: Money;
}

// The profit of the quarter and the estimates, from the profit of the year to date at the quarter's end and at the previous quarter's end (null for the first quarter: 0). The quarter's estimate is the change in the
// year-to-date estimate, so the quarters add up to the year's estimate and a loss quarter lowers it (below 0).
export function citFigures(profitYtd: string, profitBefore: string | null, percent: string): CitFigures {
  const before = profitBefore ?? '0';
  const estimateYtd = citOn(profitYtd, percent);
  return {
    profitQuarter: toMoney(money(profitYtd).minus(money(before))),
    estimateYtd,
    estimateQuarter: toMoney(money(estimateYtd).minus(money(citOn(before, percent)))),
  };
}

export interface BookedOn3334 {
  debit: Money;
  credit: Money;
  balance: Money;
}

// What the books hold on 3334: the year's debits and credits (movement from the year's first day) and the balance at the last day (all entries to it; credit positive: owed).
export function bookedOn3334(yearRows: readonly AccountBalance[], allRows: readonly AccountBalance[]): BookedOn3334 {
  const on = (rows: readonly AccountBalance[]) => rows.filter((r) => r.accountCode.startsWith('3334'));
  return {
    debit: toMoney(sum(on(yearRows).map((r) => r.debit))),
    credit: toMoney(sum(on(yearRows).map((r) => r.credit))),
    balance: toMoney(sum(on(allRows).map((r) => money(r.credit).minus(money(r.debit))))),
  };
}
