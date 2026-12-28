// SPDX-License-Identifier: AGPL-3.0-only
// The quarterly CIT estimate (#6710, slice 1), as pure functions: the dated rate table, the profit before tax read from account balances, and the estimate of the year to date and of the quarter. Ludy files nothing.
//
// The rate table is dated by the first tax period a row applies to and cites its legal source on every rate (verified against the text of the law, not from memory). The row in force from the 2025 tax period is
// Luật Thuế thu nhập doanh nghiệp số 67/2025/QH15 (passed 14 June 2025), Điều 10, which Điều 19 khoản 1 makes effective from 1 October 2025 and applicable "từ kỳ tính thuế thu nhập doanh nghiệp năm 2025":
// - khoản 1: "Thuế suất thuế thu nhập doanh nghiệp là 20%, trừ trường hợp quy định tại các khoản 2, 3 và 4 Điều này" (and the incentives of Điều 13, not counted here);
// - khoản 2: "Thuế suất 15% áp dụng đối với doanh nghiệp có tổng doanh thu năm không quá 03 tỷ đồng";
// - khoản 3: "Thuế suất 17% áp dụng đối với doanh nghiệp có tổng doanh thu năm từ trên 03 tỷ đồng đến không quá 50 tỷ đồng", and its last paragraph: the revenue that decides it "là tổng doanh thu của kỳ tính thuế
//   thu nhập doanh nghiệp trước liền kề", determined as the Government provides (Nghị định 320/2025/NĐ-CP Điều 11 khoản 4: the revenue from selling goods and providing services, "không bao gồm các khoản giảm
//   trừ doanh thu", on the business-results appendix of the prior year's return; a prior period under 12 months is scaled to 12 months by its actual months, which decideCitRate does from the founding date a person gives).
// The row from the 2026 period adds the exempt band: Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3 (added by Nghị định 141/2026/NĐ-CP Điều 2, in force from 1 January 2026; law basis Luật 67/2025/QH15 Điều 4 khoản 14a added by
// Luật 09/2026/QH16): an enterprise whose revenue is up to 1 billion dong pays no CIT, on the same prior-year revenue as the 15% and 17% rates. The 2025 row is unchanged.
// khoản 4 (oil and gas 25 to 50%, rare resources 50% or 40%) is not for a small business and is not in the table. Where Ludy does not know the prior year's revenue (its books do not cover the whole prior year)
// the standard rate is used and the worksheet says so. Not read at all, so named in CIT_NOT_COUNTED: non-deductible expenses, incentives (Điều 13), loss carry-forward, the related-company condition of Nghị định 320/2025/NĐ-CP
// Điều 11 khoản 4 điểm c (read only as a flag a person sets, which the worksheet cannot check: decideCitRate), and the income Điều 23 khoản 9 leaves out of the 15%, 17% and exempt rates (capital and real estate
// transfers, work abroad, oil and gas and the like). Amounts are decimal strings through decimal.js; the estimate is rounded to the dong, half up
// (the same rule as the reduced-rate appendix of #6647; the form fixes none, and the rounding is on the accountant's list on #61).
import type { CitRateBasis, CitRevenueSource } from '@ludy/kernel-contract';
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
export const CIT_RES_198 = 'Nghị quyết 198/2025/QH15';
export const CIT_RES_198_EFFECTIVE_FROM = '2025-05-17';
export const CIT_RES_198_FIRST_YEAR = 2025;
export const CIT_RES_198_EXEMPTION_YEARS = 3;

export interface CitProfileRes198Eligibility {
  /** Explicit opt-in flag confirming the enterprise meets SME criteria under Resolution 198/2025/QH15 Art. 10(4). Never assumed. */
  res198SmeExemptionOptIn: boolean;
  /** First Enterprise Registration Certificate (ERC) issuance date (YYYY-MM-DD, >= 2025-05-17) starting the 3-year window. */
  firstRegistrationDate: string | null;
  /** Set true when excluded (e.g. spin-off, restructuring, or legal rep previously running another enterprise). */
  excludedByRestructuring?: boolean | undefined;
}

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * Pure opt-in evaluator for the Resolution 198/2025/QH15 Art. 10(4) 3-year SME CIT exemption.
 * Never assumes exemption silently: requires explicit opt-in, a valid ERC registration date
 * on or after 2025-05-17 (effective date of Res 198/2025/QH15), non-related-company status,
 * no restructuring disqualification, and tax year in [firstYear, firstYear + 2] (year >= 2025).
 */
export function isRes198ThreeYearExempt(
  year: number,
  citProfile: CitProfileRes198Eligibility | null | undefined,
  relatedCompany: boolean,
): boolean {
  if (!citProfile || citProfile.res198SmeExemptionOptIn !== true) return false;
  if (relatedCompany || citProfile.excludedByRestructuring === true) return false;
  if (year < CIT_RES_198_FIRST_YEAR) return false;
  const regDate = citProfile.firstRegistrationDate?.trim() ?? '';
  if (!ISO_DATE_RE.test(regDate)) return false;
  const firstYear = Number(regDate.slice(0, 4));
  const [y, m, d] = regDate.split('-').map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return false;
  if (regDate < CIT_RES_198_EFFECTIVE_FROM) return false;
  return year >= firstYear && year < firstYear + CIT_RES_198_EXEMPTION_YEARS;
}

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

// The months a company set up on a date operated in that year, the start month counted in full (Nghị định 320/2025/NĐ-CP Điều 11 khoản 4 điểm a: "số tháng thực tế hoạt động"): 12 for a company set up in January,
// 1 for one set up in December.
export const monthsOperating = (foundedOn: string): number => 13 - Number(foundedOn.slice(5, 7));

// A revenue earned in a period of fewer than 12 months, scaled to 12: divided by the months actually operated and multiplied by 12, rounded to the dong half up.
export const scaleToTwelveMonths = (revenue: string, months: number): string => toMoney(money(revenue).times(12).dividedBy(months).toDecimalPlaces(0, Decimal.ROUND_HALF_UP));

// Does the ledger know the prior year's revenue? Only when the entity's books begin on or before the prior year's first day, so the whole year is in them. A company that began later is estimated at the standard
// rate, and the worksheet says so, rather than guessing a scaling to 12 months from the first entry.
export const priorYearKnown = (booksStart: string | null, year: number): boolean => booksStart !== null && booksStart <= `${year - 1}-01-01`;

// Whether the books hold the whole of the prior year's activity: they begin on or before the first day of the prior year, or, for a company a person says was set up in it, in the month it was set up or before (nothing
// earlier exists to be missing, and the start month is counted in full, as in the months of the scaling). Without a founding date this is priorYearKnown.
export const booksCoverPriorYear = (booksStart: string | null, year: number, priorFoundedOn: string | null): boolean =>
  priorFoundedOn === null ? priorYearKnown(booksStart, year) : booksStart !== null && booksStart.slice(0, 7) <= priorFoundedOn.slice(0, 7);

export interface CitRateFacts {
  year: number;
  // The company is a subsidiary or related company of an enterprise that does not qualify (the person's say): standard rate, no exemption.
  relatedCompany: boolean;
  // Set up in this tax year (a founding date in this year's row): a first period, whose rate rests on the revenue a person expects.
  firstPeriod: boolean;
  expectedRevenue: string | null;
  // Set up in the prior year (a founding date in the prior year's row): its revenue is for fewer than 12 months.
  priorFoundedOn: string | null;
  // The revenue of the prior year's filed return, when a person entered it.
  filedRevenue: string | null;
  // The prior year's revenue base from the books, null when the books do not hold the whole prior year.
  booksRevenue: string | null;
  // Optional explicit opt-in profile for Resolution 198/2025/QH15 Art. 10(4) 3-year SME CIT exemption. Never inferred silently.
  citProfile?: CitProfileRes198Eligibility | null | undefined;
}

export interface CitRateDecision extends CitRate {
  // The revenue that decided the band (scaled to 12 months when the prior year was shorter), null when none is known.
  revenue: string | null;
  revenueSource: CitRevenueSource | null;
  // The months actually operated and the revenue before scaling, for a prior year of fewer than 12 months.
  scaledMonths: number | null;
  unscaledRevenue: string | null;
  // Present and true only when Resolution 198/2025/QH15 explicit opt-in exemption triggered (pending accountant #61 confirmation).
  res198Applied?: boolean;
  requiresAccountantSignOff?: boolean;
}

// The rate of a tax period from what is known. A related company pays the standard rate and gets no exemption. A first period rests on the revenue a person expects (none known: the standard rate, as for an unknown prior
// year). Otherwise the prior year's revenue decides: the filed return's when a person entered it, else the books' when they hold the whole year, else not known; a prior year of fewer than 12 months (a founding date in
// it) is scaled to 12 months first. The band edges and the sources are the table's.
export function decideCitRate(facts: CitRateFacts): CitRateDecision | null {
  const row = citRateRow(facts.year);
  if (row === null) return null;
  const none = { revenue: null, revenueSource: null, scaledMonths: null, unscaledRevenue: null };
  if (facts.relatedCompany) {
    const exemption = row.bands.some((b) => b.basis === 'exempt') ? `; ${CIT_DECREE_320} Điều 4 khoản 15.3 điểm d` : '';
    return { percent: row.standard.percent, basis: 'standard_related_company', source: `${CIT_DECREE_320} Điều 11 khoản 4 điểm c${exemption}`, ...none };
  }
  let revenue: string | null = null;
  let revenueSource: CitRevenueSource | null = null;
  let scaledMonths: number | null = null;
  let unscaledRevenue: string | null = null;
  if (facts.firstPeriod) {
    if (facts.expectedRevenue !== null) {
      revenue = facts.expectedRevenue;
      revenueSource = 'expected';
    }
  } else {
    if (facts.filedRevenue !== null) {
      revenue = facts.filedRevenue;
      revenueSource = 'filed_return';
    } else if (facts.booksRevenue !== null) {
      revenue = facts.booksRevenue;
      revenueSource = 'books';
    }
    // A company set up in the prior year has no revenue before it was set up, whenever its books begin: whatever revenue the prior year holds was earned in the months since the founding date, so it is scaled
    // (Nghị định 320/2025/NĐ-CP Điều 11 khoản 4 điểm a: the actual revenue of the period divided by the months actually operated, times 12), also when the books begin earlier than the founding date.
    const months = facts.priorFoundedOn === null ? 12 : monthsOperating(facts.priorFoundedOn);
    if (revenue !== null && months < 12) {
      unscaledRevenue = toMoney(money(revenue));
      scaledMonths = months;
      revenue = scaleToTwelveMonths(revenue, months);
    }
  }
  const rate = citRateFor(facts.year, revenue);
  if (rate === null) return null;
  const canonicalRevenue = revenue === null ? null : toMoney(money(revenue));
  // Explicit opt-in Res 198/2025 3-year SME exemption applies on top of standard/reduced bands without altering Law 67/2025 or Decree 141/2026 bands.
  if (isRes198ThreeYearExempt(facts.year, facts.citProfile, facts.relatedCompany)) {
    return {
      percent: '0',
      basis: 'exempt',
      source: `${CIT_RES_198} Điều 10 khoản 4 (chờ kế toán #61 xác nhận)`,
      revenue: canonicalRevenue,
      revenueSource,
      scaledMonths,
      unscaledRevenue,
      res198Applied: true,
      requiresAccountantSignOff: true,
    };
  }
  return { ...rate, revenue: canonicalRevenue, revenueSource, scaledMonths, unscaledRevenue };
}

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
