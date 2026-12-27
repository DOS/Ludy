// SPDX-License-Identifier: AGPL-3.0-only
// The count of the cash box (kiểm quỹ, #8158 slice 1), pure: from what the books hold of a cash account (finance.cash_count.worksheet) and what a person counted it works out the difference and the one entry that
// books it. Nothing here reads or writes anything. Money is decimal.js (`money` of @ludy/l10n-vn), never a JS number.
// - The difference follows the count record's own line, "Chênh lệch (III = I - II)": the book balance (I) less the amount counted (II). A positive difference is a shortage (thiếu), a negative one a surplus (thừa).
//   The stock count (stock-count.ts) writes counted less book; the sign is not shared on purpose.
// - Circular 133/2016/TT-BTC Art. 12 khoản 2: a surplus found when counting is a debit of 111, a shortage a credit of 111. Art. 20 khoản 1.3 and 2: a shortage whose cause is not known waits on 1381
//   (Tài sản thiếu chờ xử lý); Art. 45: a surplus whose cause is not known waits on 3381 (Tài sản thừa chờ giải quyết). Both say that a gap whose cause is known, with a settlement record, goes to the related accounts
//   and not through 1381 or 3381: the entry here is only the start of that decision, and a person edits the lines on the voucher form. Circular 99 keeps the same two accounts (its chart); its Phụ lục II lines are a
//   question on #61, so the same entry is proposed under both and nothing here is specific to a regime.
// - A voucher holds no fraction of a dong, so the entry is the difference in whole dong.
import { CURRENCY_MINOR_UNITS } from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import type { Locale } from '../i18n/locale.ts';
import type { JournalCopy } from './journal-voucher.ts';
import { CSV_UTF8_BOM, sanitizeCsvCell } from './project-csv-export.ts';
import { normalizeAmount } from './vouchers.ts';

export const CASH_SHORTAGE_ACCOUNT = '1381';
export const CASH_SURPLUS_ACCOUNT = '3381';
export const GLOBAL_CASH_SHORTAGE_ACCOUNT = '1120';
export const GLOBAL_CASH_SURPLUS_ACCOUNT = '2390';

export interface CashGapAccounts {
  readonly shortage: string;
  readonly surplus: string;
}

export interface CashGapEntryOptions {
  readonly currency?: string | undefined;
  readonly isGlobalPack?: boolean | undefined;
  readonly shortageAccount?: string | undefined;
  readonly surplusAccount?: string | undefined;
}

export function isInternationalCashAccountCode(account: string): boolean {
  return account === '1000' || account.startsWith('1000.');
}

export function cashCountMinorUnits(currency?: string | null): number {
  const code = currency?.trim().toUpperCase();
  if (!code) return 0;
  return CURRENCY_MINOR_UNITS[code] ?? 2;
}

export function resolveCashGapAccounts(options?: {
  readonly account?: string | undefined;
  readonly isGlobalPack?: boolean | undefined;
  readonly shortageAccount?: string | undefined;
  readonly surplusAccount?: string | undefined;
}): CashGapAccounts {
  const useGlobal =
    options?.isGlobalPack === true ||
    (options?.isGlobalPack !== false && options?.account !== undefined && isInternationalCashAccountCode(options.account));
  return {
    shortage: options?.shortageAccount ?? (useGlobal ? GLOBAL_CASH_SHORTAGE_ACCOUNT : CASH_SHORTAGE_ACCOUNT),
    surplus: options?.surplusAccount ?? (useGlobal ? GLOBAL_CASH_SURPLUS_ACCOUNT : CASH_SURPLUS_ACCOUNT),
  };
}

export type CashGapKind = 'shortage' | 'surplus' | 'none';

// A row of the count: a denomination (mệnh giá) and the number of notes or coins (số tờ) the person typed. Both are text as typed; the person names the denominations, nothing is listed here.
export interface DenominationRow {
  denomination: string;
  count: string;
}

export interface CashCountEntryLine {
  account: string;
  debit: string;
  credit: string;
}

const DENOMINATION = /^\d{1,12}(?:\.(\d{1,4}))?$/;
const AMOUNT_DECIMAL = /^\d{1,15}(?:\.(\d{1,4}))?$/;
const COUNT = /^\d{1,9}$/;

const plain = (value: { toFixed(): string }): string => {
  const text = value.toFixed();
  return text === '-0' ? '0' : text;
};

function allowedCashCountDecimals(currency?: string | null): number {
  if (currency === undefined || currency === null || currency.trim() === '') return 2;
  return cashCountMinorUnits(currency);
}

// Parses a typed cash-count amount or denomination into a canonical dot-decimal string, respecting currency minor units and active UI locale (e.g. "12,50" in vi for USD).
export function parseCashCountAmount(value: string, currency?: string | null, locale?: Locale): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const maxDecimals = allowedCashCountDecimals(currency);
  const candidate =
    currency !== undefined && currency !== null && currency.trim() !== '' && maxDecimals > 0
      ? normalizeAmount(trimmed, currency, locale)
      : trimmed;
  const match = AMOUNT_DECIMAL.exec(candidate);
  if (!match) return null;
  const frac = match[1];
  if (frac && frac.length > maxDecimals) return null;
  return candidate;
}

export function isValidCashCountAmount(value: string, currency?: string | null, locale?: Locale): boolean {
  return parseCashCountAmount(value, currency, locale) !== null;
}

// The rows that can be added up: a denomination above zero and a whole count. Anything else is named by its index so the screen can point at the row.
export function denominationProblems(rows: readonly DenominationRow[], currency?: string | null, locale?: Locale): number[] {
  const maxDecimals = allowedCashCountDecimals(currency);
  const bad: number[] = [];
  rows.forEach((row, index) => {
    const rawDenomination = row.denomination.trim();
    const count = row.count.trim();
    const candidate =
      currency !== undefined && currency !== null && currency.trim() !== '' && maxDecimals > 0
        ? normalizeAmount(rawDenomination, currency, locale)
        : rawDenomination;
    const match = DENOMINATION.exec(candidate);
    const decimalsOk = match !== null && (!match[1] || match[1].length <= maxDecimals);
    if (!decimalsOk || money(candidate).lessThanOrEqualTo(0) || !COUNT.test(count)) bad.push(index);
  });
  return bad;
}

// The sum of denomination times count over the rows, or null when a row cannot be added up (the screen shows the problem first).
export function denominationTotal(rows: readonly DenominationRow[], currency?: string | null, locale?: Locale): string | null {
  if (denominationProblems(rows, currency, locale).length > 0) return null;
  const maxDecimals = allowedCashCountDecimals(currency);
  let sum = money(0);
  for (const row of rows) {
    const rawDenomination = row.denomination.trim();
    const parsed =
      currency !== undefined && currency !== null && currency.trim() !== '' && maxDecimals > 0
        ? normalizeAmount(rawDenomination, currency, locale)
        : rawDenomination;
    sum = sum.plus(money(parsed).times(row.count.trim()));
  }
  return plain(sum);
}

export interface CashGap {
  // Book balance less the amount counted, as typed on line III of the record: positive for a shortage.
  difference: string;
  kind: CashGapKind;
}

export function cashGap(bookBalance: string, counted: string): CashGap {
  const difference = money(bookBalance).minus(money(counted));
  return { difference: plain(difference), kind: difference.isZero() ? 'none' : difference.greaterThan(0) ? 'shortage' : 'surplus' };
}

// The entry that books the gap on `account`:
// - Vietnam TT133/TT99: shortage debits 1381 and credits the cash account; surplus debits the cash account and credits 3381, rounded to whole VND (0 decimals).
// - Global pack / international regimes (1000 / 1000.*): shortage debits 1120 (Other Receivables) and surplus credits 2390 (Other Payables), preserving the book currency's ISO 4217 minor units (e.g. 2 decimals for USD/EUR/SGD).
// A difference that rounds to nothing, or none, gives no lines.
export function cashGapEntry(account: string, difference: string, options?: CashGapEntryOptions): CashCountEntryLine[] {
  const diff = money(difference);
  const scale = cashCountMinorUnits(options?.currency);
  const amount = diff.abs().toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  if (diff.isZero() || amount.isZero()) return [];
  const text = scale > 0 ? amount.toFixed(scale) : plain(amount);
  const accounts = resolveCashGapAccounts({
    account,
    isGlobalPack: options?.isGlobalPack,
    shortageAccount: options?.shortageAccount,
    surplusAccount: options?.surplusAccount,
  });
  return diff.greaterThan(0)
    ? [
        { account: accounts.shortage, debit: text, credit: '0' },
        { account, debit: '0', credit: text },
      ]
    : [
        { account, debit: text, credit: '0' },
        { account: accounts.surplus, debit: '0', credit: text },
      ];
}

// The date of the count as the books write it, for the description of the voucher (yyyy-mm-dd in, dd/mm/yyyy out).
export function cashCountDateLabel(date: string): string {
  const [year, month, day] = date.split('-') as [string, string, string];
  return `${day}/${month}/${year}`;
}

// The general journal voucher the gap starts (the same pattern as the staff-advance settle pre-fill, #6916): two lines, dated the day of the count, with the words saying where the form came from. A person
// reviews it and asks for it through the voucher form; nothing is posted here. Null when there is no entry to propose.
export function cashGapVoucher(
  account: string,
  difference: string,
  date: string,
  text: { description: string; note: string },
  options?: CashGapEntryOptions,
): JournalCopy | null {
  const entry = cashGapEntry(account, difference, options);
  if (entry.length === 0) return null;
  const side = (value: string): string => (value === '0' ? '' : value);
  return { description: text.description, date, note: text.note, lines: entry.map((l) => ({ account: l.account, debit: side(l.debit), credit: side(l.credit) })) };
}

// What the record (biên bản kiểm kê quỹ) holds, as the screen, the print and the CSV all read it. `bookBalance` is null when the entity has no cash book to read it from.
export interface CashCountRecord {
  date: string;
  account: string;
  bookBalance: string | null;
  counted: string;
  rows: readonly DenominationRow[];
  reason: string;
  conclusion: string;
  accountantName: string;
  treasurerName: string;
}

export interface CashCountCsvLabels {
  title: string;
  date: string;
  account: string;
  book: string;
  counted: string;
  denomination: string;
  count: string;
  amount: string;
  gap: string;
  gapKind: Readonly<Record<CashGapKind, string>>;
  reason: string;
  conclusion: string;
  accountant: string;
  treasurer: string;
}

// The count record as a CSV (RFC 4180, UTF-8 with a byte order mark so a spreadsheet reads the Vietnamese). Every cell goes through the same neutraliser as the other exports (a cell starting with = + - @ tab or CR gets
// a leading apostrophe), so a reason or a name typed as a formula cannot run in the spreadsheet. The gap is written as an amount with its kind in words, never as a negative number, so no number is ever altered.
export function buildCashCountCsv(record: CashCountRecord, labels: CashCountCsvLabels): string {
  const gap = record.bookBalance === null ? null : cashGap(record.bookBalance, record.counted);
  const line = (...cells: string[]): string => cells.map(sanitizeCsvCell).join(',');
  const rows: string[] = [
    line(labels.title),
    line(labels.date, record.date),
    line(labels.account, record.account),
    line(labels.book, record.bookBalance ?? ''),
    line(labels.counted, record.counted),
  ];
  if (record.rows.length > 0) {
    rows.push(line(labels.denomination, labels.count, labels.amount));
    for (const row of record.rows) rows.push(line(row.denomination, row.count, plain(money(row.denomination.trim() || '0').times(row.count.trim() || '0'))));
  }
  if (gap) rows.push(line(labels.gap, plain(money(gap.difference).abs()), labels.gapKind[gap.kind]));
  rows.push(line(labels.reason, record.reason), line(labels.conclusion, record.conclusion), line(labels.accountant, record.accountantName), line(labels.treasurer, record.treasurerName));
  return `${CSV_UTF8_BOM}${rows.join('\r\n')}\r\n`;
}

export function cashCountCsvFilename(date: string, options?: { readonly isGlobalPack?: boolean | undefined }): string {
  return options?.isGlobalPack ? `cash-count-${date}.csv` : `kiem-quy-${date}.csv`;
}
