// SPDX-License-Identifier: AGPL-3.0-only
// The Tổng quan of the Kế toán app (#2631) as pure functions. The four cards read the lines the financial statements read (B01-DNN's 110 cash on 111 and 112,
// 131 receivables and 311 payables at the period's end; B02-DNN's 50 profit before tax for the period), so each card equals its statement line for the same
// entity and dates. The comparison is like with like (see overviewPeriods), and the balance cards the same balance at that period's last day.
// Money is decimal strings and decimal.js throughout.
import { money, type DecimalValue } from '@ludy/l10n-vn';
import {
  OVERVIEW_EXPENSE_GROUPS,
  OVERVIEW_MONTHS,
  fiscalYearBounds,
  fiscalYearOfDate,
  isInternationalRegime,
  type AccountingRegime,
  type FinanceOverview,
  type InternationalAccountingRegime,
  type OverviewComparison,
  type OverviewExpense,
  type OverviewFigure,
  type OverviewMonth,
  type OverviewRange,
} from '@ludy/kernel-contract';
import { accountFor } from './account-map.ts';
import {
  buildInternationalBalanceSheet,
  buildInternationalIncomeStatement,
  trialBalanceFromEntries,
  type IntlReportLine,
} from './intl-reports.ts';
import { canonical } from './money.ts';
import { buildB01, buildB02, type Report, type ReportEntry } from './tt133-reports.ts';
import { B01_ROLES, B02_ROLES, b01For, b02LinesFor, type StatementsRegime } from './tt99-reports.ts';

export interface OverviewPeriods {
  from: string;
  to: string;
  previousFrom: string;
  previousTo: string;
  comparison: OverviewComparison;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const pad = (n: number) => String(n).padStart(2, '0');
const parse = (date: string): number => {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
};
const format = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};
const addDays = (date: string, days: number): string => format(parse(date) + days * DAY_MS);
const daysBetween = (from: string, to: string): number => Math.round((parse(to) - parse(from)) / DAY_MS) + 1;
const lastDayOf = (year: number, month: number): string => format(Date.UTC(year, month, 0));

// The first day of the month `delta` months from the one of `date`, and the same day number there, kept inside that month (31 March is 28 or 29 February).
function monthsBack(date: string, delta: number): { first: string; sameDay: string } {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const index = year * 12 + (month - 1) - delta;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  const last = Number(lastDayOf(y, m).slice(8));
  return { first: `${y}-${pad(m)}-01`, sameDay: `${y}-${pad(m)}-${pad(Math.min(day, last))}` };
}

// The period a picker choice stands for on `today` (YYYY-MM-DD, Vietnam), both days included, and the one it is compared with: like with like, up to the same
// day. The last 30 days are compared with the 30 days before; this month so far with last month up to the same day number (kept inside its last day); last
// month with the month before it; this quarter so far with the previous quarter for the same number of days (kept inside it); this year so far with the same
// dates of last year (29 February is 28 February there).
export function overviewPeriods(range: OverviewRange, today: string, fiscalYearEndMonth = 12): OverviewPeriods {
  const [year, month, day] = today.split('-').map(Number) as [number, number, number];
  if (range === 'last_30_days') {
    const from = addDays(today, -29);
    const previousTo = addDays(from, -1);
    return { from, to: today, previousFrom: addDays(previousTo, -29), previousTo, comparison: 'days' };
  }
  if (range === 'this_month') {
    const before = monthsBack(today, 1);
    return { from: `${year}-${pad(month)}-01`, to: today, previousFrom: before.first, previousTo: before.sameDay, comparison: 'month' };
  }
  if (range === 'last_month') {
    const [y, m] = month === 1 ? [year - 1, 12] : [year, month - 1];
    const before = monthsBack(`${y}-${pad(m)}-01`, 1);
    return { from: `${y}-${pad(m)}-01`, to: lastDayOf(y, m), previousFrom: before.first, previousTo: lastDayOf(Number(before.first.slice(0, 4)), Number(before.first.slice(5, 7))), comparison: 'month' };
  }
  if (range === 'this_quarter') {
    const first = Math.floor((month - 1) / 3) * 3 + 1;
    const from = `${year}-${pad(first)}-01`;
    const before = monthsBack(from, 3);
    const beforeLast = Number(before.first.slice(5, 7)) + 2;
    const quarterEnd = lastDayOf(Number(before.first.slice(0, 4)), beforeLast);
    const sameDays = addDays(before.first, daysBetween(from, today) - 1);
    return { from, to: today, previousFrom: before.first, previousTo: sameDays > quarterEnd ? quarterEnd : sameDays, comparison: 'quarter' };
  }
  const fy = fiscalYearOfDate(today, fiscalYearEndMonth);
  const { from } = fiscalYearBounds(fy, fiscalYearEndMonth);
  const { from: previousFrom } = fiscalYearBounds(fy - 1, fiscalYearEndMonth);
  const sameDate = `${year - 1}-${pad(month)}-${pad(Math.min(day, Number(lastDayOf(year - 1, month).slice(8))))}`;
  return { from, to: today, previousFrom, previousTo: sameDate, comparison: 'year' };
}

// The months the results chart shows: the OVERVIEW_MONTHS ending with the month of `to`, oldest first, each with its first and last day.
export function overviewMonths(to: string): Array<{ month: string; from: string; to: string }> {
  const [year, month] = to.split('-').map(Number) as [number, number];
  const out: Array<{ month: string; from: string; to: string }> = [];
  for (let back = OVERVIEW_MONTHS - 1; back >= 0; back--) {
    const index = year * 12 + (month - 1) - back;
    const y = Math.floor(index / 12);
    const m = (index % 12) + 1;
    out.push({ month: `${y}-${pad(m)}`, from: `${y}-${pad(m)}-01`, to: lastDayOf(y, m) });
  }
  return out;
}

// Every period the overview reads (this period, the period before and each of the six months), so the books check can flag a span under another chart (#5214).
export function overviewSpans(periods: OverviewPeriods, months: ReadonlyArray<{ from: string; to: string }>): Array<{ from: string; to: string }> {
  return [{ from: periods.from, to: periods.to }, { from: periods.previousFrom, to: periods.previousTo }, ...months.map((m) => ({ from: m.from, to: m.to }))];
}

// A figure against the one before: the difference and, when the earlier figure is not 0, the difference in percent of its size, to one decimal.
export function overviewFigure(current: string, previous: string): OverviewFigure {
  const now = money(current);
  const before = money(previous);
  const change = now.minus(before);
  return {
    amount: canonical(now),
    previous: canonical(before),
    change: canonical(change),
    changePercent: before.isZero() ? null : change.dividedBy(before.abs()).times(100).toFixed(1).replace(/^-0\.0$/, '0.0'),
  };
}

const line = (report: Report, code: string): DecimalValue => money(report.lines.find((l) => l.code === code)?.amount ?? '0');

// The cost of one account group in a period: its debits less its credits, over the entries the period holds. A reversal counts the same net, so a cancelled
// cost lowers it.
function groupCost(entries: ReadonlyArray<ReportEntry>, prefix: string): DecimalValue {
  let net = money(0);
  for (const entry of entries) {
    for (const l of entry.lines) if (l.accountCode.startsWith(prefix)) net = net.plus(money(l.debit)).minus(money(l.credit));
  }
  return net;
}

// The costs of the five groups in the period and the period before; a group with neither is left out, the rest largest first. The percent is the group's
// share of the period's positive costs.
export function expenseMix(now: ReadonlyArray<ReportEntry>, before: ReadonlyArray<ReportEntry>): OverviewExpense[] {
  const rows = OVERVIEW_EXPENSE_GROUPS.map((group) => ({ group, amount: groupCost(now, group), previous: groupCost(before, group) })).filter((r) => !r.amount.isZero() || !r.previous.isZero());
  const total = rows.reduce((sum, r) => (r.amount.greaterThan(0) ? sum.plus(r.amount) : sum), money(0));
  return rows
    .map((r) => ({
      group: r.group,
      amount: canonical(r.amount),
      previous: canonical(r.previous),
      percent: total.isZero() || !r.amount.greaterThan(0) ? '0.0' : r.amount.dividedBy(total).times(100).toFixed(1),
    }))
    .sort((a, b) => money(b.amount).comparedTo(money(a.amount)));
}

// A month's results from its B02: revenue is net sales, financial income and other income; the profit is B02's profit before tax, and the costs what is left
// of the revenue after it.
export function overviewMonth(month: string, report: Report, regime: StatementsRegime = 'tt133'): OverviewMonth {
  // The lines by what they mean: financial revenue is 21 under TT133 and 22 under TT99 (where 21 is the investment-property line, also revenue here).
  const roles = B02_ROLES[regime];
  const revenue = roles.financeRevenue.reduce((sum, code) => sum.plus(line(report, code)), line(report, roles.netRevenue)).plus(line(report, roles.otherIncome));
  const profit = line(report, roles.profit);
  return { month, revenue: canonical(revenue), costs: canonical(revenue.minus(profit)), profit: canonical(profit) };
}

export interface OverviewSource {
  range: OverviewRange;
  periods: OverviewPeriods;
  legalEntityId: string;
  // The entity's entries on cash, receivable and payable accounts up to the period's last day, and up to the earlier period's: B01 reads them.
  balancesNow: ReportEntry[];
  balancesBefore: ReportEntry[];
  // The entries of the revenue, income and expense accounts of the period and of the one before (B02 reads them; closing entries are left out by the caller).
  resultsNow: ReportEntry[];
  resultsBefore: ReportEntry[];
  // The same for each month of overviewMonths(periods.to).
  monthly: Array<{ month: string; from: string; to: string; entries: ReportEntry[] }>;
  empty: boolean;
  // The chart the income statement is read under (the entity's books on the period's last day); TT133 when left out.
  regime?: AccountingRegime;
  // True when the period, the comparison period or the six-month chart spans a change of chart of accounts (#5214).
  mixedCharts?: boolean;
  // The organization's book currency (defaults to 'VND').
  bookCurrency?: string;
}

function intlExpenseMix(
  regime: InternationalAccountingRegime,
  now: ReadonlyArray<ReportEntry>,
  before: ReadonlyArray<ReportEntry>,
): OverviewExpense[] {
  const prefixMap: Record<(typeof OVERVIEW_EXPENSE_GROUPS)[number], readonly string[]> = {
    '632': [accountFor(regime, 'cost_of_goods_sold')],
    '641': [accountFor(regime, 'selling_expense')],
    '642': [accountFor(regime, 'admin_expense'), accountFor(regime, 'operating_expense')],
    '635': [accountFor(regime, 'finance_expense'), accountFor(regime, 'fx_loss')],
    '811': [accountFor(regime, 'other_expense')],
  };
  const sumPrefixes = (entries: ReadonlyArray<ReportEntry>, prefixes: readonly string[]): DecimalValue => {
    let net = money(0);
    for (const entry of entries) {
      for (const l of entry.lines) {
        if (prefixes.some((p) => l.accountCode.startsWith(p))) {
          net = net.plus(money(l.debit)).minus(money(l.credit));
        }
      }
    }
    return net;
  };
  const rows = OVERVIEW_EXPENSE_GROUPS.map((group) => ({
    group,
    amount: sumPrefixes(now, prefixMap[group]),
    previous: sumPrefixes(before, prefixMap[group]),
  })).filter((r) => !r.amount.isZero() || !r.previous.isZero());
  const total = rows.reduce((sum, r) => (r.amount.greaterThan(0) ? sum.plus(r.amount) : sum), money(0));
  return rows
    .map((r) => ({
      group: r.group,
      amount: canonical(r.amount),
      previous: canonical(r.previous),
      percent: total.isZero() || !r.amount.greaterThan(0) ? '0.0' : r.amount.dividedBy(total).times(100).toFixed(1),
    }))
    .sort((a, b) => money(b.amount).comparedTo(money(a.amount)));
}

function intlLineAmount(lines: ReadonlyArray<IntlReportLine>, key: string): string {
  return lines.find((l) => l.key === key)?.amount ?? '0';
}

export function buildOverview(source: OverviewSource): FinanceOverview {
  const { periods, legalEntityId } = source;
  const bookCurrency = source.bookCurrency ?? 'VND';
  const regime = source.regime ?? 'tt133';
  const inPeriod = (entries: ReportEntry[], from: string, to: string) => entries.filter((e) => e.entryDate >= from && e.entryDate <= to);

  if (isInternationalRegime(regime)) {
    const closingCode = accountFor(regime, 'pnl_summary');
    const bsNow = buildInternationalBalanceSheet(
      regime,
      trialBalanceFromEntries(source.balancesNow, { legalEntityId, asOf: periods.to, bookCurrency }),
      { currency: bookCurrency },
    );
    const bsBefore = buildInternationalBalanceSheet(
      regime,
      trialBalanceFromEntries(source.balancesBefore, { legalEntityId, asOf: periods.previousTo, bookCurrency }),
      { currency: bookCurrency },
    );
    const isNow = buildInternationalIncomeStatement(
      regime,
      trialBalanceFromEntries(source.resultsNow, {
        legalEntityId,
        from: periods.from,
        to: periods.to,
        bookCurrency,
        excludeAccountPrefixes: [closingCode],
      }),
      { currency: bookCurrency },
    );
    const isBefore = buildInternationalIncomeStatement(
      regime,
      trialBalanceFromEntries(source.resultsBefore, {
        legalEntityId,
        from: periods.previousFrom,
        to: periods.previousTo,
        bookCurrency,
        excludeAccountPrefixes: [closingCode],
      }),
      { currency: bookCurrency },
    );
    return {
      range: source.range,
      ...periods,
      empty: source.empty,
      mixedCharts: source.mixedCharts ?? false,
      cash: overviewFigure(
        intlLineAmount(bsNow.currentAssets.lines, 'cash_and_equivalents'),
        intlLineAmount(bsBefore.currentAssets.lines, 'cash_and_equivalents'),
      ),
      profit: overviewFigure(isNow.profitBeforeTax, isBefore.profitBeforeTax),
      receivables: overviewFigure(
        intlLineAmount(bsNow.currentAssets.lines, 'accounts_receivable'),
        intlLineAmount(bsBefore.currentAssets.lines, 'accounts_receivable'),
      ),
      payables: overviewFigure(
        intlLineAmount(bsNow.currentLiabilities.lines, 'accounts_payable'),
        intlLineAmount(bsBefore.currentLiabilities.lines, 'accounts_payable'),
      ),
      months: source.monthly.map((m) => {
        const mIs = buildInternationalIncomeStatement(
          regime,
          trialBalanceFromEntries(inPeriod(m.entries, m.from, m.to), {
            legalEntityId,
            from: m.from,
            to: m.to,
            bookCurrency,
            excludeAccountPrefixes: [closingCode],
          }),
          { currency: bookCurrency },
        );
        const rev = money(mIs.netRevenue)
          .plus(money(mIs.financeIncome))
          .plus(money(mIs.fxGain))
          .plus(money(mIs.otherIncome));
        const prof = money(mIs.profitBeforeTax);
        return {
          month: m.month,
          revenue: canonical(rev),
          costs: canonical(rev.minus(prof)),
          profit: canonical(prof),
        };
      }),
      expenses: intlExpenseMix(
        regime,
        inPeriod(source.resultsNow, periods.from, periods.to),
        inPeriod(source.resultsBefore, periods.previousFrom, periods.previousTo),
      ),
      unmapped: isNow.unmapped.length,
    };
  }

  const defs = b02LinesFor(regime);
  const roles = B02_ROLES[regime];
  const setup = b01For(regime);
  const balanceRoles = B01_ROLES[regime];
  // Only the lines the overview reads: if a statement mapping changes a code, this fails loudly rather than reading 0.
  for (const code of Object.values(balanceRoles)) if (!setup.defs.some((d) => d.code === code)) throw new Error(`B01 has no line ${code}`);
  for (const code of [roles.netRevenue, ...roles.financeRevenue, roles.otherIncome, roles.profit]) if (!defs.some((d) => d.code === code)) throw new Error(`B02 has no line ${code}`);
  const b01Now = buildB01(source.balancesNow, legalEntityId, periods.to, bookCurrency, setup);
  const b01Before = buildB01(source.balancesBefore, legalEntityId, periods.previousTo, bookCurrency, setup);
  const b02Now = buildB02(source.resultsNow, legalEntityId, periods.from, periods.to, bookCurrency, defs);
  const b02Before = buildB02(source.resultsBefore, legalEntityId, periods.previousFrom, periods.previousTo, bookCurrency, defs);
  return {
    range: source.range,
    ...periods,
    empty: source.empty,
    mixedCharts: source.mixedCharts ?? false,
    cash: overviewFigure(line(b01Now, balanceRoles.cash).toFixed(), line(b01Before, balanceRoles.cash).toFixed()),
    profit: overviewFigure(line(b02Now, roles.profit).toFixed(), line(b02Before, roles.profit).toFixed()),
    receivables: overviewFigure(line(b01Now, balanceRoles.receivables).toFixed(), line(b01Before, balanceRoles.receivables).toFixed()),
    payables: overviewFigure(line(b01Now, balanceRoles.payables).toFixed(), line(b01Before, balanceRoles.payables).toFixed()),
    months: source.monthly.map((m) => overviewMonth(m.month, buildB02(inPeriod(m.entries, m.from, m.to), legalEntityId, m.from, m.to, bookCurrency, defs), regime)),
    expenses: expenseMix(inPeriod(source.resultsNow, periods.from, periods.to), inPeriod(source.resultsBefore, periods.previousFrom, periods.previousTo)),
    unmapped: b02Now.unmapped.length,
  };
}
