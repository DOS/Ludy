// SPDX-License-Identifier: AGPL-3.0-only
// The entry the year-end bad-debt provision worksheet turns into (#8159, slice 1): the lines of a general journal voucher pre-filled from the worksheet, dated the reporting date. Pure: nothing is posted here. The person
// opens the existing journal voucher form with these lines, and it goes out as a proposal like any other (finance.journal_voucher.record, approved in the Inbox): no new write path.
// The description opens with the key (badDebtKey in the contract) so the server can refuse a second entry for the entity and date. Entries (docs/plan/bad-debt-provision.md; Circular 48/2019/TT-BTC Art. 6 cl. 3 for
// the rule, the chart of accounts of TT133 and TT99 for 642 and 2293 as the secondary sources give them, to be confirmed by the accountant, #61):
//  - top-up (the required provision is above the 2293 balance): Dr 642 / Cr 2293 for the difference;
//  - release (it is below): Dr 2293 / Cr 642 for the difference, which reduces the expense;
//  - equal: no entry.
// A worksheet that hit a bound of the read, an unlisted balance that is not whole dong, or a 2293 balance on the debit side offers no entry: the reason is returned, never a cut or rounded entry.
import { badDebtKey, parseBadDebtKey, type BadDebtProvision } from '@ludy/kernel-contract';
import type { JournalCopy } from './journal-voucher.ts';

export const BAD_DEBT_SOURCE_TYPE = 'finance.journal_voucher';
export const BAD_DEBT_DESCRIPTION_MAX = 300;
const MEMO_MAX = 300;

// The accounts of the entry: the expense (chi phí quản lý doanh nghiệp) and the provision (dự phòng phải thu khó đòi).
export const BAD_DEBT_ACCOUNTS = { expense: '642', provision: '2293' } as const;
const PROVISION_ACCOUNT = /^2293/;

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

const WHOLE = /^-?\d+$/;

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

// `body` is the words of the description, `memo` the words of each line (the caller puts the number of invoices and of typed rates in them), `expiredNote` the warning for a reporting date after the circular's validity, put in the memo as well as on the card.
export function badDebtVoucher(view: BadDebtProvision, options: { body: string; memo: string; expiredNote: string }): BadDebtVoucherResult {
  if (view.truncated) return { ok: false, block: 'truncated' };
  if (view.kind === 'none') return { ok: false, block: 'nothing_to_post' };
  if (!WHOLE.test(view.difference) || !WHOLE.test(view.existing)) return { ok: false, block: 'not_whole' };
  if (BigInt(view.existing) < 0n) return { ok: false, block: 'negative_balance' };
  const amount = BigInt(view.difference);
  const abs = (amount < 0n ? -amount : amount).toString();
  const memo = clip([options.memo, view.rule.source, ...(view.rule.expired ? [options.expiredNote] : [])].join('; '), MEMO_MAX);
  const topUp = amount > 0n;
  const lines: BadDebtVoucherLine[] = [
    { account: topUp ? BAD_DEBT_ACCOUNTS.expense : BAD_DEBT_ACCOUNTS.provision, debit: abs, credit: '', memo },
    { account: topUp ? BAD_DEBT_ACCOUNTS.provision : BAD_DEBT_ACCOUNTS.expense, debit: '', credit: abs, memo },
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

export function postedBadDebtProvision<T extends BadDebtEntryLike>(entries: readonly T[], asOf: string): T | null {
  // As the server counts it: a journal voucher with the key and a line on 2293 (or a sub-account), not a reversal and not reversed on or before `asOf`.
  const provision = (e: BadDebtEntryLike) => e.lines.some((l) => PROVISION_ACCOUNT.test(l.accountCode));
  return entries.find((e) => e.sourceType === BAD_DEBT_SOURCE_TYPE && !e.reverses && !reversedAsOf(e.reversedBy, asOf) && parseBadDebtKey(e.description) === asOf && provision(e)) ?? null;
}
