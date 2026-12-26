// SPDX-License-Identifier: AGPL-3.0-only
// The entry the year-end bad-debt provision worksheet turns into (#8159, slice 1; Global pack & decimal currency parity #12439): the lines of a general journal voucher pre-filled from the worksheet, dated the reporting date. Pure: nothing is posted here. The person
// opens the existing journal voucher form with these lines, and it goes out as a proposal like any other (finance.journal_voucher.record, approved in the Inbox): no new write path.
// The description opens with the key (badDebtKey in the contract) so the server can refuse a second entry for the entity and date. Accounts follow the active books regime (Global: 6200 / 1110; Vietnam TT133/TT99: 642 / 2293):
//  - top-up (the required provision is above the allowance balance): Dr expense / Cr provision for the difference;
//  - release (it is below): Dr provision / Cr expense for the difference, which reduces the expense;
//  - equal: no entry.
// A worksheet that hit a bound of the read, an amount exceeding the book currency's ISO 4217 minor units (e.g. fractional VND or >2 decimals in USD), or a provision balance on the debit side offers no entry: the reason is returned, never a cut or rounded entry.
import {
  CURRENCY_MINOR_UNITS,
  badDebtKey,
  isInternationalRegime,
  parseBadDebtKey,
  type AccountingRegime,
  type BadDebtAccounts,
  type BadDebtProvision,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { JournalCopy } from './journal-voucher.ts';

export const BAD_DEBT_SOURCE_TYPE = 'finance.journal_voucher';
export const BAD_DEBT_DESCRIPTION_MAX = 300;
const MEMO_MAX = 300;

// Default Vietnam accounts (expense 642, provision 2293) and Global pack accounts (expense 6200, allowance 1110).
export const BAD_DEBT_ACCOUNTS = { expense: '642', provision: '2293' } as const;
export const GLOBAL_BAD_DEBT_ACCOUNTS = { expense: '6200', provision: '1110' } as const;

export interface BadDebtVoucherLine {
  account: string;
  debit: string;
  credit: string;
  memo: string;
}

export interface BadDebtVoucherStart {
  date: string;
  description: string;
  lines: BadDebtVoucherLine[];
}

export type BadDebtVoucherBlock = 'truncated' | 'nothing_to_post' | 'not_whole' | 'negative_balance';
export type BadDebtVoucherResult = { ok: true; voucher: BadDebtVoucherStart } | { ok: false; block: BadDebtVoucherBlock };

export interface BadDebtVoucherOptions {
  body: string;
  memo: string;
  expiredNote: string;
  bookCurrency?: string | undefined;
  accounts?: BadDebtAccounts | undefined;
  isGlobalPack?: boolean | undefined;
}

const DECIMAL_AMOUNT = /^-?\d+(?:\.\d+)?$/;

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export function badDebtMinorUnits(currency?: string | null): number {
  const code = currency?.trim().toUpperCase();
  if (!code) return 0;
  return CURRENCY_MINOR_UNITS[code] ?? 2;
}

export function resolveBadDebtAccounts(
  view?: Pick<BadDebtProvision, 'regime' | 'accounts'> | null,
  fallback?: { readonly isGlobalPack?: boolean | undefined; readonly regime?: AccountingRegime | undefined },
): BadDebtAccounts {
  if (view?.accounts?.expense && view?.accounts?.provision) {
    return view.accounts;
  }
  const regime = view?.regime ?? fallback?.regime;
  if (regime !== undefined) {
    return isInternationalRegime(regime) ? GLOBAL_BAD_DEBT_ACCOUNTS : BAD_DEBT_ACCOUNTS;
  }
  return fallback?.isGlobalPack ? GLOBAL_BAD_DEBT_ACCOUNTS : BAD_DEBT_ACCOUNTS;
}

function parseScaleCheckedDecimal(value: string, maxDecimals: number): InstanceType<typeof Decimal> | null {
  const trimmed = value.trim();
  if (!DECIMAL_AMOUNT.test(trimmed)) return null;
  const parsed = new Decimal(trimmed);
  if (!parsed.isFinite()) return null;
  if (parsed.decimalPlaces() > maxDecimals) return null;
  return parsed;
}

// `body` is the words of the description, `memo` the words of each line (the caller puts the number of invoices and of typed rates in them), `expiredNote` the warning for a reporting date after the circular's validity, put in the memo as well as on the card.
export function badDebtVoucher(view: BadDebtProvision, options: BadDebtVoucherOptions): BadDebtVoucherResult {
  if (view.truncated) return { ok: false, block: 'truncated' };
  if (view.kind === 'none') return { ok: false, block: 'nothing_to_post' };
  const bookCurrency = options.bookCurrency ?? view.bookCurrency ?? 'VND';
  const scale = badDebtMinorUnits(bookCurrency);
  const difference = parseScaleCheckedDecimal(view.difference, scale);
  const existing = parseScaleCheckedDecimal(view.existing, scale);
  if (difference === null || existing === null) return { ok: false, block: 'not_whole' };
  if (existing.lessThan(0)) return { ok: false, block: 'negative_balance' };
  if (difference.isZero()) return { ok: false, block: 'nothing_to_post' };
  const accounts = options.accounts ?? resolveBadDebtAccounts(view, { isGlobalPack: options.isGlobalPack });
  const abs = difference.abs().toFixed(scale);
  const memoParts = [options.memo, view.rule.source, ...(view.rule.expired && options.expiredNote ? [options.expiredNote] : [])].filter(Boolean);
  const memo = clip(memoParts.join('; '), MEMO_MAX);
  const topUp = difference.greaterThan(0);
  const lines: BadDebtVoucherLine[] = [
    { account: topUp ? accounts.expense : accounts.provision, debit: abs, credit: '', memo },
    { account: topUp ? accounts.provision : accounts.expense, debit: '', credit: abs, memo },
  ];
  const head = `${badDebtKey(view.asOf)} ${options.body.trim()}`;
  return { ok: true, voucher: { date: view.asOf, description: clip(head, BAD_DEBT_DESCRIPTION_MAX), lines } };
}

export function badDebtVoucherToJournalCopy(voucher: BadDebtVoucherStart, note: string): JournalCopy {
  return {
    date: voucher.date,
    description: voucher.description,
    note,
    lines: voucher.lines.map((l) => ({ account: l.account, debit: l.debit, credit: l.credit, ...(l.memo ? { memo: l.memo } : {}) })),
  };
}

// The card's state, not the guard: the posted entry made from the worksheet for the date, to show a link instead of the button. The guard is the server's (refuseSecondBadDebtProvision: a second entry, or a second
// proposal, for the entity and date is refused at the request and at the approval). This looks at the entries the caller read (finance.journal.list for the entity and date), keeps the journal vouchers that are not
// reversals and were not reversed, and matches the key anywhere in the description, as the server does. A reversed entry no longer counts, so the entry can be made again.
export interface BadDebtEntryLike {
  id: string;
  description: string;
  sourceType: string;
  lines: ReadonlyArray<{ accountCode: string }>;
  reverses: unknown;
  reversedBy: { id: string; entryDate?: string } | null;
}

function reversedAsOf(reversedBy: BadDebtEntryLike['reversedBy'], asOf: string): boolean {
  if (!reversedBy) return false;
  // Match server standingBadDebtEntries: only a reversal dated on or before `asOf` takes the entry out of the books of that date.
  if (typeof reversedBy.entryDate !== 'string') return true;
  return reversedBy.entryDate.slice(0, 10) <= asOf;
}

export function postedBadDebtProvision<T extends BadDebtEntryLike>(
  entries: readonly T[],
  asOf: string,
  provisionAccount: string = BAD_DEBT_ACCOUNTS.provision,
): T | null {
  // As the server counts it: a journal voucher with the key and a line on the resolved provision account (1110 Global or 2293 VN, or a sub-account), not a reversal and not reversed on or before `asOf`.
  const prefix = provisionAccount.trim();
  if (!prefix) return null;
  const provision = (e: BadDebtEntryLike) => e.lines.some((l) => l.accountCode.startsWith(prefix));
  return entries.find((e) => e.sourceType === BAD_DEBT_SOURCE_TYPE && !e.reverses && !reversedAsOf(e.reversedBy, asOf) && parseBadDebtKey(e.description) === asOf && provision(e)) ?? null;
}
