// SPDX-License-Identifier: AGPL-3.0-only
// Expense variance of the Kế toán overview (#4392, #12384) as pure functions: which accounts are expense lines under the entity's books, how a month's net amounts compare with the month before and with the
// average of the three months before it, and which lines are flagged. Money is decimal strings and decimal.js throughout, never JS numbers. The query (../expense-variance.ts) reads the amounts;
// nothing here reads or writes.
// - Expense accounts: under VN TT133/TT99, class 6 and the expense accounts of class 8 (811, 821); under Global pack regimes (US GAAP, UK GAAP, IFRS for SMEs), COGS (5xxx), operating expenses (6xxx),
//   finance/FX/other expenses (7100, 7150, 7900), and income tax expense (8000). Revenue, finance income, and year-end closing entries (911 for VN, 8900 for Global) are excluded.
// - Line level, the key a line is compared under (an org's sub-account extends its parent's code, so it rolls up by prefix): Global COA keeps 4 digits (e.g. 5000, 6100, 6200, 6300, 7100, 7150, 7900, 8000);
//   TT133 keeps 4 digits for 64xx (its chart has 6421, selling expenses, and 6422, administration, under 642) and 3 for every other account; TT99 keeps 3 everywhere (641 and 642 are one line each).
// - Flagged: the change against the month before, or against the average, is at least the currency-aware amount threshold AND the percent threshold (exact decimals, never the rounded percent). A basis of 0 has
//   no percent: the line is flagged on the amount alone and is `new` when it rose. A comparison whose months are not all in the chart of the month, or not all after the entity's books begin (a month that ends
//   before the first entry is not 0, it is not there), is not made at all (no translation between charts).
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import {
  EXPENSE_VARIANCE_AVERAGE_MONTHS,
  EXPENSE_VARIANCE_MAX_LINES,
  EXPENSE_VARIANCE_MIN_AMOUNT,
  EXPENSE_VARIANCE_MIN_PERCENT,
  expenseVarianceMinAmount,
  isAccountingRegime,
  type AccountingRegime,
  type ExpenseVarianceCompare,
  type ExpenseVarianceRegime,
  type ExpenseVarianceSourceKind,
  type VnAccountingRegime,
} from '@ludy/kernel-contract';
import { accountFor, isInternationalRegime } from './account-map.ts';
import { minorUnits } from './money.ts';
import { CLOSING_ACCOUNT } from './tt133-reports.ts';

const VN_EXPENSE_PREFIXES = ['6', '811', '821'] as const;

/** Leakproof SQL account prefixes for expense variance under the active accounting regime. */
export function expenseAccountPrefixes(regime: ExpenseVarianceRegime = 'tt133'): readonly string[] {
  if (isInternationalRegime(regime)) {
    return [
      '5',
      '6',
      accountFor(regime, 'finance_expense'),
      accountFor(regime, 'fx_loss'),
      accountFor(regime, 'other_expense'),
      accountFor(regime, 'income_tax_expense'),
    ];
  }
  return VN_EXPENSE_PREFIXES;
}

/** Year-end P&L closing account excluded from expense variance (911 for VN, 8900 for Global). */
export function expenseVarianceClosingAccount(regime: ExpenseVarianceRegime = 'tt133'): string {
  return isInternationalRegime(regime) ? accountFor(regime, 'pnl_summary') : CLOSING_ACCOUNT;
}

/** An account the variance reads under the active regime (default TT133: class 6, 811, 821; Global: 5xxx, 6xxx, 7100, 7150, 7900, 8000). */
export function isExpenseAccount(code: string, regime: ExpenseVarianceRegime = 'tt133'): boolean {
  if (isInternationalRegime(regime)) {
    return (
      /^[56]\d/.test(code) ||
      code.startsWith(accountFor(regime, 'finance_expense')) ||
      code.startsWith(accountFor(regime, 'fx_loss')) ||
      code.startsWith(accountFor(regime, 'other_expense')) ||
      code.startsWith(accountFor(regime, 'income_tax_expense'))
    );
  }
  return /^6\d/.test(code) || /^(811|821)/.test(code);
}

/** The line an account code is compared under for the regime. */
export function varianceLineCode(code: string, regime: ExpenseVarianceRegime): string {
  if (isInternationalRegime(regime)) return code.slice(0, 4);
  if (regime === 'tt133' && /^64\d\d/.test(code)) return code.slice(0, 4);
  return code.slice(0, 3);
}

/** What a voucher is, from the source type the posting recorded: a closed list, never the typed memo. */
export function sourceKindOf(sourceType: string): ExpenseVarianceSourceKind {
  if (sourceType === 'finance.purchase_document') return 'invoice';
  if (sourceType === 'finance.cash_voucher') return 'cash_bank';
  if (sourceType.startsWith('hr.payroll')) return 'payroll';
  if (sourceType === 'finance.journal_voucher') return 'manual';
  return 'other';
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The month `delta` months from `month` ('YYYY-MM'; negative goes back). */
export function addMonths(month: string, delta: number): string {
  const [year, m] = month.split('-').map(Number) as [number, number];
  const index = year * 12 + (m - 1) + delta;
  return `${Math.floor(index / 12)}-${pad((index % 12) + 1)}`;
}

/** First and last day of a month. */
export function monthBounds(month: string): { from: string; to: string } {
  const [year, m] = month.split('-').map(Number) as [number, number];
  return { from: `${month}-01`, to: `${month}-${pad(new Date(Date.UTC(year, m, 0)).getUTCDate())}` };
}

/** The month before and the months of the average (oldest first), all before `month`. */
export function basisMonths(month: string): { previous: string; average: string[] } {
  const average = Array.from({ length: EXPENSE_VARIANCE_AVERAGE_MONTHS }, (_, i) => addMonths(month, i - EXPENSE_VARIANCE_AVERAGE_MONTHS));
  return { previous: addMonths(month, -1), average };
}

export interface BooksRow {
  regime: string;
  chartVersion: string;
  effectiveFrom: string;
}

/** Vietnam chart in force on a date (backwards-compatible for VN statement callers; coerces non-TT99 regimes to TT133). */
export function booksOnDate(rows: readonly BooksRow[], date: string): { regime: VnAccountingRegime; version: string } {
  let best: BooksRow | null = null;
  for (const row of rows) if (row.effectiveFrom <= date && (best === null || row.effectiveFrom > best.effectiveFrom)) best = row;
  if (!best) return { regime: 'tt133', version: '2026.1' };
  return { regime: best.regime === 'tt99' ? 'tt99' : 'tt133', version: best.chartVersion };
}

/** Full AccountingRegime an entity keeps its books under on a date (preserving us_gaap, uk_gaap, ifrs_sme alongside tt133/tt99; falls back to TT133 2026.1 when none). */
export function accountingBooksOnDate(rows: readonly BooksRow[], date: string): { regime: AccountingRegime; version: string } {
  let best: BooksRow | null = null;
  for (const row of rows) if (row.effectiveFrom <= date && (best === null || row.effectiveFrom > best.effectiveFrom)) best = row;
  if (!best) return { regime: 'tt133', version: '2026.1' };
  return { regime: isAccountingRegime(best.regime) ? best.regime : 'tt133', version: best.chartVersion };
}

const chartKey = (books: { regime: string; version: string }) => `${books.regime}@${books.version}`;

export interface MonthAmounts {
  month: string;
  // Net debit minus credit per account code of the month, as decimal strings (the query's rows; any account, the rule above picks the expense ones).
  rows: ReadonlyArray<{ accountCode: string; net: string }>;
}

export interface VarianceLine {
  code: string;
  amount: string;
  previous: ExpenseVarianceCompare;
  average: ExpenseVarianceCompare;
  direction: 'up' | 'down';
  against: 'previous' | 'average';
  isNew: boolean;
}

export interface VarianceResult {
  regime: ExpenseVarianceRegime;
  chartVersion: string;
  missing: { previous: boolean; average: boolean };
  lines: VarianceLine[];
  moreFlagged: number;
}

const ZERO = new Decimal(0);
// Whole dong text of an amount: canonical, no exponent, no negative zero.
const text = (value: DecimalValue): string => (value.isZero() ? '0' : value.toFixed());

/** The thresholds as decimals (one place, so the tests and the query read the same). */
export const THRESHOLD_AMOUNT = new Decimal(EXPENSE_VARIANCE_MIN_AMOUNT);
export const THRESHOLD_PERCENT = new Decimal(EXPENSE_VARIANCE_MIN_PERCENT);

/** Currency-aware minimum variance threshold as an exact Decimal (keeps 5,000,000 for VND). */
export function expenseVarianceThresholdAmount(bookCurrency = 'VND'): DecimalValue {
  return new Decimal(expenseVarianceMinAmount(bookCurrency));
}

/** The change of `amount` against `basis` and whether it crosses both thresholds. The test is exact: |change| * 100 >= percent * |basis|; the percent shown has one decimal. */
export function compareTo(
  amount: DecimalValue,
  basis: DecimalValue,
  minAmount: DecimalValue = THRESHOLD_AMOUNT,
): ExpenseVarianceCompare & { change: string; basis: string } {
  const diff = amount.minus(basis);
  const size = diff.abs();
  const baseSize = basis.abs();
  const crossesAmount = size.greaterThanOrEqualTo(minAmount);
  const crossesPercent = baseSize.isZero() ? !size.isZero() : size.times(100).greaterThanOrEqualTo(THRESHOLD_PERCENT.times(baseSize));
  return {
    basis: text(basis),
    change: text(diff),
    percent: baseSize.isZero() ? null : size.dividedBy(baseSize).times(100).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1),
    flagged: crossesAmount && crossesPercent,
  };
}

const NONE: ExpenseVarianceCompare = { basis: null, change: null, percent: null, flagged: false };

/** The average of the months' amounts, rounded half up to the book currency's minor units. */
export function averageOf(amounts: readonly DecimalValue[], bookCurrency = 'VND'): DecimalValue {
  const scale = minorUnits(bookCurrency.trim().toUpperCase());
  return amounts.reduce((sum, a) => sum.plus(a), ZERO).dividedBy(amounts.length).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
}

/**
 * The flagged lines of `month` from the amounts of the month and of the months before it, and the entity's books rows.
 * `months` holds the month itself and every basis month the caller read (a missing month counts as having no rows). `booksStart` is the first day the entity has an entry, null when it has none.
 */
export function buildExpenseVariance(
  month: string,
  months: readonly MonthAmounts[],
  books: readonly BooksRow[],
  booksStart: string | null = null,
  bookCurrency = 'VND',
): VarianceResult {
  const basis = basisMonths(month);
  const here = accountingBooksOnDate(books, monthBounds(month).to);
  const hereKey = chartKey(here);
  const sameChart = (m: string) => chartKey(accountingBooksOnDate(books, monthBounds(m).to)) === hereKey;
  // A basis month that ends before the first entry of the entity is not a month of 0: it is not there, so a comparison that needs it is not made.
  const usable = (m: string) => sameChart(m) && (booksStart === null || monthBounds(m).to >= booksStart);
  const missing = { previous: !usable(basis.previous), average: !basis.average.every(usable) };
  const minAmount = expenseVarianceThresholdAmount(bookCurrency);

  // Net amount per line and month.
  const perMonth = new Map<string, Map<string, DecimalValue>>();
  for (const m of months) {
    const lines = new Map<string, DecimalValue>();
    for (const row of m.rows) {
      if (!isExpenseAccount(row.accountCode, here.regime)) continue;
      const line = varianceLineCode(row.accountCode, here.regime);
      lines.set(line, (lines.get(line) ?? ZERO).plus(row.net));
    }
    perMonth.set(m.month, lines);
  }
  const amountOf = (m: string, line: string): DecimalValue => perMonth.get(m)?.get(line) ?? ZERO;
  const codes = new Set<string>();
  for (const m of [month, ...(missing.previous ? [] : [basis.previous]), ...(missing.average ? [] : basis.average)]) for (const code of perMonth.get(m)?.keys() ?? []) codes.add(code);

  const flagged: Array<VarianceLine & { size: DecimalValue }> = [];
  for (const code of codes) {
    const amount = amountOf(month, code);
    const previous = missing.previous ? NONE : compareTo(amount, amountOf(basis.previous, code), minAmount);
    const average = missing.average ? NONE : compareTo(amount, averageOf(basis.average.map((m) => amountOf(m, code)), bookCurrency), minAmount);
    if (!previous.flagged && !average.flagged) continue;
    // The basis whose change is larger decides the direction and what the contributors are measured against; the previous month wins a tie.
    const sizeOf = (c: ExpenseVarianceCompare) => (c.flagged && c.change !== null ? new Decimal(c.change).abs() : new Decimal(-1));
    const against = sizeOf(average).greaterThan(sizeOf(previous)) ? 'average' : 'previous';
    const chosen = against === 'average' ? average : previous;
    const change = new Decimal(chosen.change ?? '0');
    flagged.push({
      code,
      amount: text(amount),
      previous,
      average,
      direction: change.isNegative() ? 'down' : 'up',
      against,
      isNew: chosen.basis !== null && new Decimal(chosen.basis).isZero() && change.isPositive(),
      size: change.abs(),
    });
  }
  flagged.sort((a, b) => b.size.comparedTo(a.size) || a.code.localeCompare(b.code));
  return {
    regime: here.regime,
    chartVersion: here.version,
    missing,
    lines: flagged.slice(0, EXPENSE_VARIANCE_MAX_LINES).map(({ size: _size, ...line }) => line),
    moreFlagged: Math.max(0, flagged.length - EXPENSE_VARIANCE_MAX_LINES),
  };
}

// ---------------------------------------------------------------------------
// Cross-period recurring missing-supplier-bill flux check (#13400)
// Flags suppliers billed in 3 consecutive prior months ('medium') or 2 consecutive
// prior months ('low') that are absent in currentMonth, emitting explicit
// 'missing_source' when required prior period snapshots are absent.
// ---------------------------------------------------------------------------

export interface SupplierBillSummary {
  supplierKey: string;
  supplierName?: string | null | undefined;
  amount: string;
}

export interface SupplierBillPeriodSnapshot {
  month: string;
  bills: readonly SupplierBillSummary[];
}

export type MissingRecurringBillSeverity = 'medium' | 'low';

export interface MissingRecurringSupplierBill {
  supplierKey: string;
  supplierName: string | null;
  severity: MissingRecurringBillSeverity;
  consecutivePriorPeriods: 2 | 3;
  expectedAmount: string;
  priorTotals: Readonly<Record<string, string>>;
  missingMonth: string;
}

export interface MissingRecurringSupplierBillsResult {
  currentMonth: string;
  status: 'ok' | 'missing_source';
  checkedPriorMonths: readonly [string, string, string];
  missingSourceMonths: string[];
  findings: MissingRecurringSupplierBill[];
}

/**
 * Detects recurring supplier bills missing in `currentMonth` across up to 3 immediately preceding months:
 * - Missing in currentMonth after 3 consecutive prior months billed -> severity 'medium'.
 * - Missing in currentMonth after 2 consecutive prior months billed -> severity 'low'.
 * - Missing snapshot for prev1 or prev2 -> status 'missing_source' (with missingSourceMonths listed).
 * Uses exact decimal.js arithmetic throughout.
 */
export function detectMissingRecurringSupplierBills(input: {
  currentMonth: string;
  snapshots: readonly SupplierBillPeriodSnapshot[];
  minAmount?: string | undefined;
  bookCurrency?: string | undefined;
}): MissingRecurringSupplierBillsResult {
  const prev1 = addMonths(input.currentMonth, -1);
  const prev2 = addMonths(input.currentMonth, -2);
  const prev3 = addMonths(input.currentMonth, -3);
  const checkedPriorMonths: readonly [string, string, string] = [prev3, prev2, prev1];
  const bookCurrency = input.bookCurrency ?? 'VND';
  const minAmount = input.minAmount !== undefined ? new Decimal(input.minAmount).abs() : ZERO;

  const byMonth = new Map<string, Map<string, { total: DecimalValue; name: string | null }>>();
  for (const snap of input.snapshots) {
    const totals = byMonth.get(snap.month) ?? new Map<string, { total: DecimalValue; name: string | null }>();
    for (const bill of snap.bills) {
      const key = bill.supplierKey.trim();
      if (key.length === 0) continue;
      const amt = new Decimal(bill.amount);
      const prev = totals.get(key);
      const cleanedName = bill.supplierName?.trim() || null;
      if (prev) {
        prev.total = prev.total.plus(amt);
        if (prev.name === null && cleanedName !== null) prev.name = cleanedName;
      } else {
        totals.set(key, { total: amt, name: cleanedName });
      }
    }
    byMonth.set(snap.month, totals);
  }

  const missingSourceMonths = checkedPriorMonths.filter((m) => !byMonth.has(m));
  if (!byMonth.has(prev1) || !byMonth.has(prev2)) {
    return {
      currentMonth: input.currentMonth,
      status: 'missing_source',
      checkedPriorMonths,
      missingSourceMonths,
      findings: [],
    };
  }

  const currentMap = byMonth.get(input.currentMonth) ?? new Map<string, { total: DecimalValue; name: string | null }>();
  const m1 = byMonth.get(prev1)!;
  const m2 = byMonth.get(prev2)!;
  const m3 = byMonth.get(prev3) ?? null;

  const hasQualifyingBill = (entry: { total: DecimalValue } | undefined): boolean =>
    entry !== undefined && entry.total.greaterThan(ZERO) && entry.total.greaterThanOrEqualTo(minAmount);

  const findings: Array<MissingRecurringSupplierBill & { sortExpected: DecimalValue }> = [];
  for (const [supplierKey, e1] of m1.entries()) {
    if (!hasQualifyingBill(e1)) continue;
    const e2 = m2.get(supplierKey);
    if (!hasQualifyingBill(e2)) continue;
    // If the supplier already has a positive bill in currentMonth, it is not missing.
    const cur = currentMap.get(supplierKey);
    if (cur !== undefined && cur.total.greaterThan(ZERO)) continue;

    const e3 = m3?.get(supplierKey);
    const hasThird = hasQualifyingBill(e3);
    const consecutivePriorPeriods: 2 | 3 = hasThird ? 3 : 2;
    const severity: MissingRecurringBillSeverity = hasThird ? 'medium' : 'low';

    const priorAmounts: DecimalValue[] = hasThird ? [e3!.total, e2!.total, e1.total] : [e2!.total, e1.total];
    const expected = averageOf(priorAmounts, bookCurrency);
    const priorTotals: Record<string, string> = hasThird
      ? { [prev3]: text(e3!.total), [prev2]: text(e2!.total), [prev1]: text(e1.total) }
      : { [prev2]: text(e2!.total), [prev1]: text(e1.total) };

    const supplierName = e1.name ?? e2!.name ?? e3?.name ?? null;
    findings.push({
      supplierKey,
      supplierName,
      severity,
      consecutivePriorPeriods,
      expectedAmount: text(expected),
      priorTotals,
      missingMonth: input.currentMonth,
      sortExpected: expected,
    });
  }

  findings.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'medium' ? -1 : 1;
    const amtCmp = b.sortExpected.comparedTo(a.sortExpected);
    if (amtCmp !== 0) return amtCmp;
    return a.supplierKey.localeCompare(b.supplierKey);
  });

  return {
    currentMonth: input.currentMonth,
    status: 'ok',
    checkedPriorMonths,
    missingSourceMonths,
    findings: findings.map(({ sortExpected: _sortExpected, ...rest }) => rest),
  };
}
