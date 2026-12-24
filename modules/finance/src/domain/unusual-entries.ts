// SPDX-License-Identifier: AGPL-3.0-only
// The pure parts of the monthly review of unusual posted entries (#5182): the windows each rule reads, the holiday dates of the month, the account patterns the rules share with the SQL, and how a row of the
// query becomes a hit. Money is decimal strings and decimal.js throughout, never JS numbers. The rules themselves run in SQL (../unusual-entries.ts), ranked and capped there; nothing here reads or writes.
//
// How this differs from the expense variance (#4392) on purpose: a hit asks "is this entry worth a second look", and a cancelled pair is not. So an entry that has a reversal and a reversal entry itself are
// both left out of the candidates AND of every history, whatever their dates, while #4392 only drops a pair when both sides fall inside its window (a reversal of an older entry still moved that month's
// balance, which is what a variance measures). Entries with a line on the closing account 911 are left out of both, as there.
import {
  UNUSUAL_AMOUNT_MIN_DIFF,
  UNUSUAL_HISTORY_MONTHS,
  UNUSUAL_NEW_ACCOUNT_MONTHS,
  UNUSUAL_OFF_DAY_MIN_AMOUNT,
  daysOffOfYear,
  isInternationalRegime,
  vietnamHolidays,
  type AccountingRegime,
  type UnusualControlGroup,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import { addMonths, monthBounds, type BooksRow } from './expense-variance.ts';

// The Vietnam control accounts (receivables 131, payables 331, input VAT 133, taxes payable 333, employee payables 334; the same numbers in TT133 and TT99), as a database pattern and as the group a prefix names.
export const CONTROL_ACCOUNT_PATTERN = '^(131|331|133|333|334)';
// The Vietnam accounts the amount and new-account rules leave out: the control accounts (a payable leg would repeat the cost leg), cash and bank (111, 112: every entry touches them) and the closing account.
export const NOT_GROUPED_PATTERN = '^(131|331|133|333|334|111|112|911)';
const CONTROL_GROUPS: Readonly<Record<string, UnusualControlGroup>> = { '131': 'receivable', '331': 'payable', '133': 'input_vat', '333': 'tax', '334': 'employee' };

// Deterministic scale divisors relative to the VND baseline (5,000,000 VND ~= 200 USD), every divisor dividing 5,000,000 cleanly via decimal.js.
const UNUSUAL_THRESHOLD_DIVISORS: Readonly<Record<string, string>> = {
  VND: '1',
  KRW: '20',
  JPY: '200',
  INR: '250',
  THB: '625',
  CNY: '3125',
  HKD: '3125',
  AED: '6250',
  AUD: '15625',
  NZD: '15625',
  SGD: '20000',
  CAD: '20000',
  USD: '25000',
  EUR: '25000',
  GBP: '31250',
  BHD: '62500',
  KWD: '100000',
  CLF: '1000000',
};
const DEFAULT_NON_VND_DIVISOR = '25000';

/** Deterministic currency-aware minimum amount difference for amount_outlier (keeps '5000000' for VND, scaled cleanly for USD/EUR/GBP/SGD etc. via decimal.js). */
export function unusualAmountMinDiffForCurrency(currency: string): string {
  const code = currency.trim().toUpperCase();
  const divisor = UNUSUAL_THRESHOLD_DIVISORS[code] ?? DEFAULT_NON_VND_DIVISOR;
  return new Decimal(UNUSUAL_AMOUNT_MIN_DIFF).dividedBy(divisor).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed();
}

/** Deterministic currency-aware minimum entry amount for off_day (keeps '5000000' for VND, scaled cleanly for international currencies via decimal.js). */
export function unusualOffDayMinAmountForCurrency(currency: string): string {
  const code = currency.trim().toUpperCase();
  const divisor = UNUSUAL_THRESHOLD_DIVISORS[code] ?? DEFAULT_NON_VND_DIVISOR;
  return new Decimal(UNUSUAL_OFF_DAY_MIN_AMOUNT).dividedBy(divisor).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed();
}

/** The P&L closing account prefix excluded from unusual-entry candidates and history for the given regime ('8900' for Global, '911' for VN). */
export function closingAccountFor(regime: AccountingRegime): string {
  return isInternationalRegime(regime) ? accountFor(regime, 'pnl_summary') : '911';
}

/** PostgreSQL regex matching control accounts for manual-voucher review by active regime. */
export function controlAccountPatternFor(regime: AccountingRegime): string {
  if (!isInternationalRegime(regime)) return CONTROL_ACCOUNT_PATTERN;
  const codes = [
    accountFor(regime, 'accounts_receivable'),
    accountFor(regime, 'accounts_payable'),
    accountFor(regime, 'vat_input'),
    accountFor(regime, 'vat_output'),
    accountFor(regime, 'income_tax_payable'),
    accountFor(regime, 'withholding_tax_payable'),
    accountFor(regime, 'payroll_payable'),
  ];
  return `^(${codes.join('|')})`;
}

/** PostgreSQL regex matching accounts left out of amount_outlier and new_account grouping by active regime (control accounts, cash/bank, and P&L closing). */
export function notGroupedPatternFor(regime: AccountingRegime): string {
  if (!isInternationalRegime(regime)) return NOT_GROUPED_PATTERN;
  const codes = [
    accountFor(regime, 'accounts_receivable'),
    accountFor(regime, 'accounts_payable'),
    accountFor(regime, 'vat_input'),
    accountFor(regime, 'vat_output'),
    accountFor(regime, 'income_tax_payable'),
    accountFor(regime, 'withholding_tax_payable'),
    accountFor(regime, 'payroll_payable'),
    accountFor(regime, 'cash_on_hand'),
    accountFor(regime, 'bank_account'),
    accountFor(regime, 'cash_in_transit'),
    accountFor(regime, 'pnl_summary'),
  ];
  return `^(${codes.join('|')})`;
}

/** The control group of an account code under the given regime (defaults to TT133), or null for any other account. */
export function controlGroupOf(code: string, regime: AccountingRegime = 'tt133'): UnusualControlGroup | null {
  if (!isInternationalRegime(regime)) return CONTROL_GROUPS[code.slice(0, 3)] ?? null;
  if (code.startsWith(accountFor(regime, 'accounts_receivable'))) return 'receivable';
  if (code.startsWith(accountFor(regime, 'accounts_payable'))) return 'payable';
  if (code.startsWith(accountFor(regime, 'vat_input'))) return 'input_vat';
  if (
    code.startsWith(accountFor(regime, 'vat_output')) ||
    code.startsWith(accountFor(regime, 'income_tax_payable')) ||
    code.startsWith(accountFor(regime, 'withholding_tax_payable'))
  ) {
    return 'tax';
  }
  if (code.startsWith(accountFor(regime, 'payroll_payable'))) return 'employee';
  return null;
}

const laterOf = (a: string, b: string): string => (a >= b ? a : b);

/** The day the entity's current chart began (the newest books row that starts on or before the date), or the earliest day when it has no row (TT133 from the start). TT133 and TT99 codes do not translate, so no history before it is read. */
export function chartStart(rows: readonly BooksRow[], date: string): string {
  let best: string | null = null;
  for (const row of rows) if (row.effectiveFrom <= date && (best === null || row.effectiveFrom > best)) best = row.effectiveFrom;
  return best ?? '1900-01-01';
}

export interface ReviewWindow {
  /** First and last day of the reviewed month. */
  from: string;
  to: string;
  /** First day the amount history is read from: the start of the 6 months before the month, or the chart's start when later. */
  historyFrom: string;
  /** First day the new-account history is read from: the start of the 24 months before the month, or the chart's start when later (it is also the first day the query reads at all). */
  newAccountFrom: string;
}

/** The days each part of the query reads, from the month and the day its chart began. */
export function reviewWindow(month: string, chartFrom: string): ReviewWindow {
  const bounds = monthBounds(month);
  return {
    from: bounds.from,
    to: bounds.to,
    historyFrom: laterOf(monthBounds(addMonths(month, -UNUSUAL_HISTORY_MONTHS)).from, chartFrom),
    newAccountFrom: laterOf(monthBounds(addMonths(month, -UNUSUAL_NEW_ACCOUNT_MONTHS)).from, chartFrom),
  };
}

/**
 * The days of the month a keyed entry counts as dated on a public holiday, as ISO dates (#4387, #6385): the WIDE list, every day of the shared calendar (the fixed holidays and the Tết and Hùng Kings table, which stays a
 * guess for a year with no file) and every day the year's days-off file lists, whatever its kind. This control only asks a person to look, so a day listed wrongly costs a flag and a day left out costs a missed one: it errs on
 * the side of flagging more. The tax deadline and the invoice cut-off read narrower lists (deadline-day.ts).
 * On Global pack orgs (`localizationPack === 'global'`), Vietnam-specific public holidays are skipped so Tet/Hung Kings are not flagged as off-day anomalies (weekend checks stay intact).
 */
export function holidaysIn(month: string, localizationPack: 'vn' | 'global' = 'vn'): string[] {
  if (localizationPack === 'global') return [];
  const year = Number(month.slice(0, 4));
  const file = daysOffOfYear(year);
  const fileDates = file ? file.days.map((d) => d.date) : [];
  const dates = new Set<string>([...vietnamHolidays(year).map((h) => h.date), ...fileDates]);
  return [...dates].filter((date) => date.startsWith(`${month}-`)).sort();
}

/** How many times `usual` an amount is, one decimal (half up). Null when there is no usual amount above 0. */
export function ratioText(amount: string, usual: string): string | null {
  const base = new Decimal(usual);
  if (!base.isFinite() || base.lessThanOrEqualTo(0)) return null;
  return new Decimal(amount).dividedBy(base).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
}

/** Whole dong text of an amount from the database: canonical, no exponent, no negative zero. */
export function moneyText(value: string | null): string | null {
  if (value === null) return null;
  const d = new Decimal(value);
  return d.isZero() ? '0' : d.toFixed();
}
