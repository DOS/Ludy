// SPDX-License-Identifier: AGPL-3.0-only
// The print view of one posted cash voucher, a phiếu thu or a phiếu chi (#6814). Pure helpers, no React, so they are unit tested.
//
// The paper is Ludy's OWN layout, titled "Phiếu thu" or "Phiếu chi". It does not carry a form number (no "Mẫu số 01-TT" or "02-TT") and does not claim to follow a circular: the primary text of those forms has not been read, and a form is
// never laid out from memory (the question is on #61). The signature lines are chosen as the usual roles of a cash voucher and live in ONE list, VOUCHER_SIGNATURES below: when #61 answers, that list and its strings
// (`vouchers.print.signatures`) are the only places to change.
import type { CashVoucherPrintView, VoucherType } from '@ludy/kernel-contract';

// The vouchers that have a paper: money handed over in cash. A bank credit or debit (báo Có, báo Nợ) is the bank's notice and needs no signatures of ours.
export const PRINTABLE_VOUCHER_TYPES = ['cash_receipt', 'cash_payment'] as const;
export type PrintableVoucherType = (typeof PRINTABLE_VOUCHER_TYPES)[number];

export function isPrintableVoucherType(type: VoucherType): type is PrintableVoucherType {
  return (PRINTABLE_VOUCHER_TYPES as readonly string[]).includes(type);
}

// The names of the signature lines, in the order they print, left to right. Each is a key of `vouchers.print.signatures` in both languages.
export const SIGNATURE_KEYS = ['director', 'chiefAccountant', 'preparer', 'payer', 'payee', 'cashier'] as const;
export type SignatureKey = (typeof SIGNATURE_KEYS)[number];

// THE one list of signature lines of each paper (#6814): who the money comes from or goes to is the only difference between the two.
export const VOUCHER_SIGNATURES: Readonly<Record<PrintableVoucherType, readonly SignatureKey[]>> = {
  cash_receipt: ['director', 'chiefAccountant', 'preparer', 'payer', 'cashier'],
  cash_payment: ['director', 'chiefAccountant', 'preparer', 'payee', 'cashier'],
};

// What the page can show for a voucher the kernel answered with (or null for none): the paper, or the reason there is none. The entry is what posted the voucher; without it nothing was posted.
export type VoucherPrintState = 'missing' | 'not_cash' | 'not_posted' | 'ready';

export function voucherPrintState(voucher: Pick<CashVoucherPrintView, 'type' | 'journalEntryId'> | null | undefined): VoucherPrintState {
  if (!voucher) return 'missing';
  if (!isPrintableVoucherType(voucher.type)) return 'not_cash';
  if (!voucher.journalEntryId) return 'not_posted';
  return 'ready';
}

// The lines of the entry as the paper lists them: every line, in the order they were posted, with an empty side left blank rather than printed as a zero.
export interface PrintedLine {
  lineNo: number;
  account: string;
  debit: string | null;
  credit: string | null;
}

const isZero = (amount: string): boolean => !/[1-9]/.test(amount);

// The part of a journal entry (finance.journal.get) the paper reads: its lines.
export interface EntryLines {
  lines: ReadonlyArray<{ lineNo: number; accountCode: string; accountName: string; debit: string; credit: string }>;
}

export function printedLines(entry: EntryLines): PrintedLine[] {
  return [...entry.lines]
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((l) => ({
      lineNo: l.lineNo,
      account: l.accountName ? `${l.accountCode} · ${l.accountName}` : l.accountCode,
      debit: isZero(l.debit) ? null : l.debit,
      credit: isZero(l.credit) ? null : l.credit,
    }));
}
