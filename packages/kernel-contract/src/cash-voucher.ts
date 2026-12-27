// Cash and bank vouchers (issue #327): phiếu thu, phiếu chi, giấy báo Có and giấy báo Nợ. A user enters one by hand
// (or, later, a matched bank statement line proposes one, #326); it becomes a proposal that an owner or admin approves
// like any posting (R3, four-eyes, fresh MFA), and approving it numbers the voucher and posts its journal entry. The
// finance module decides every rule; the shapes here are shared with the SPA.
import { z } from 'zod';
import {
  VOUCHER_MAX_LINES,
  zAccountCode,
  zBankMatchedBy,
  zCostObjectTag,
  zExchangeRate,
  zId,
  zLocalDate,
  zMoney,
  zVoucherFxSettlement,
  zVoucherInvoiceAllocation,
  zVoucherBankFeeSettlement,
  zVoucherLineRequest,
  zVoucherType,
  type VoucherType,
} from './schemas.ts';

// The proposal kind and the command its approval runs.
export const VOUCHER_KIND = 'finance.cash_voucher';
export const VOUCHER_COMMAND = 'finance.voucher.record';

// What a user enters (kernel.proposal.request with command finance.voucher.record).
export const zCashVoucherRequest = z.object({
  type: zVoucherType,
  // Ngày chứng từ: the voucher and its journal entry are dated on it.
  date: zLocalDate,
  // The cash box (111, 1111 or a sub-account) or bank account (112, 1121, 1121.VCB ...) the money moves through.
  cashAccount: zAccountCode,
  // The customer, vendor or other party; required when a line settles 131 or 331.
  partyId: zId.nullable().optional(),
  // Người nộp tiền / người nhận tiền as written on the voucher.
  personName: z.string().trim().max(200).optional(),
  // Lý do thu / lý do chi.
  description: z.string().trim().min(1).max(300),
  lines: z.array(zVoucherLineRequest).min(1).max(VOUCHER_MAX_LINES),
  // Optional per-invoice VND allocations (e.g. from multi-invoice bank reconciliation, #9193), persisted on the proposal
  // and re-checked under the party and document locks when approved.
  invoiceAllocations: z.array(zVoucherInvoiceAllocation).min(1).max(VOUCHER_MAX_LINES).optional(),
  // Optional net-of-fee bank settlement split (#10432, Wave 6B-1): posts a balanced 3-line entry on approval.
  feeSettlement: zVoucherBankFeeSettlement.optional(),
  // The bank statement line a báo Có or báo Nợ settles (#326), when it is made from one: the voucher then has the
  // line's bank account, date, direction and amount.
  bankLineId: zId.optional(),
  // Optional paired statement line on another bank account of the same legal entity for an internal transfer (#6764):
  // one voucher settles both bank lines, and reversing the voucher reopens both.
  counterBankLineId: zId.optional(),
  // How the party of a voucher made from a bank line was found (#2385). The server checks a claimed `vy` against the
  // matcher and keeps `manual` otherwise.
  matchedBy: zBankMatchedBy.optional(),
  // Optional voucher-level costing dimension tag (#13187), inherited by lines without their own tag.
  costObject: zCostObjectTag.nullable().optional(),
  // The legal entity whose books the voucher goes to (#1280), as in zLegalEntityChoice; a voucher made from a bank line
  // is in the line's entity.
  legalEntityId: zId.optional(),
});
export type CashVoucherRequest = z.infer<typeof zCashVoucherRequest>;

// Prefixes of the voucher numbers, as Vietnamese firms write them: PT00001, PC00001, BC00001, BN00001.
export const VOUCHER_PREFIXES: Record<VoucherType, string> = { cash_receipt: 'PT', cash_payment: 'PC', bank_credit: 'BC', bank_debit: 'BN' };

export function voucherCode(type: VoucherType, number: number): string {
  return `${VOUCHER_PREFIXES[type]}${String(number).padStart(5, '0')}`;
}

// A code voucherCode or journalVoucherCode (NVK, #888) writes: a prefix and at least five digits.
export const zVoucherCode = z.string().regex(/^(PT|PC|BC|BN|NVK)\d{5,}$/);

// Money in (receipts and bank credits: the cash or bank account is debited) or out (payments and bank debits).
export function isInflow(type: VoucherType): boolean {
  return type === 'cash_receipt' || type === 'bank_credit';
}

const isIntlRegime = (regime?: string): boolean => regime === 'us_gaap' || regime === 'uk_gaap' || regime === 'ifrs_sme';

// The chart account the voucher's cash account must be or roll up to: 111/112 for Vietnam, 1000/1010 for international regimes.
export function cashRootOf(type: VoucherType, regime?: string): '111' | '112' | '1000' | '1010' {
  if (isIntlRegime(regime)) {
    return type === 'cash_receipt' || type === 'cash_payment' ? '1000' : '1010';
  }
  return type === 'cash_receipt' || type === 'cash_payment' ? '111' : '112';
}

// The line account proposed first: a receipt usually collects a customer's debt (131 or 1100), a payment settles a vendor's
// (331 or 2000).
export function defaultCounterAccount(type: VoucherType, regime?: string): '131' | '331' | '1100' | '2000' {
  if (isIntlRegime(regime)) {
    return isInflow(type) ? '1100' : '2000';
  }
  return isInflow(type) ? '131' : '331';
}

// Accounts whose lines must name the party: receivables and payables are kept per party (TT133 sổ chi tiết 131, 331;
// international 1100, 2000).
export const PARTY_ACCOUNTS: readonly string[] = ['131', '331'];
export const INTL_PARTY_ACCOUNTS: readonly string[] = ['1100', '2000'];

// Every account code starts with its TT133 level-1 account (sub-account codes extend their parent's), so the first
// three characters tell which one it rolls up to.
export function levelOneAccount(code: string): string {
  return code.slice(0, 3);
}

export function needsParty(account: string, regime?: string): boolean {
  if (isIntlRegime(regime)) {
    return INTL_PARTY_ACCOUNTS.some((root) => account === root || account.startsWith(`${root}.`));
  }
  return PARTY_ACCOUNTS.includes(levelOneAccount(account));
}

// One voucher as the vouchers screen lists it.
export const zCashVoucherView = z.object({
  id: zId,
  type: zVoucherType,
  number: z.number().int().positive(),
  // PT00001 and the like.
  code: z.string(),
  date: zLocalDate,
  cashAccount: z.string(),
  party: z.object({ id: zId, name: z.string(), taxCode: z.string().nullable() }).nullable(),
  personName: z.string().nullable(),
  description: z.string(),
  amount: z.string(),
  journalEntryId: zId.nullable(),
  // The reversal of the voucher's entry, once it is reversed: the voucher no longer counts, its number stays used.
  reversal: z.object({ id: zId, entryDate: zLocalDate }).nullable(),
  proposalId: zId.nullable(),
  fxSettlements: z.array(zVoucherFxSettlement).optional(),
});
export type CashVoucherView = z.infer<typeof zCashVoucherView>;

// One voucher for its print view (#6814): the row the list shows and the legal entity it belongs to, whose name and tax code head the paper.
export const zCashVoucherPrintView = zCashVoucherView.extend({ legalEntityId: zId });
export type CashVoucherPrintView = z.infer<typeof zCashVoucherPrintView>;

// An open foreign-currency invoice available to settle with a cash/bank voucher (#963).
export const zOpenForeignInvoice = z.object({
  documentId: zId,
  series: z.string(),
  number: z.string(),
  issueDate: zLocalDate,
  partyId: zId,
  partyName: z.string(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  bookRate: zExchangeRate,
  foreignTotal: zMoney,
  bookTotal: zMoney,
  settledForeign: zMoney,
  settledBookVnd: zMoney,
  remainingForeign: zMoney,
  remainingBookVnd: zMoney,
});
export type OpenForeignInvoice = z.infer<typeof zOpenForeignInvoice>;

// The most vouchers one page of finance.vouchers.list holds; the next page starts after the last one shown.
export const VOUCHER_PAGE_SIZE = 100;

// Where a page starts: after this voucher, in the list's order (newest date first, then newest voucher first).
export const zVoucherCursor = z.object({ date: zLocalDate, id: zId });
export type VoucherCursor = z.infer<typeof zVoucherCursor>;

// One page of the vouchers screen: more says whether older vouchers follow.
export const zCashVoucherPage = z.object({ items: z.array(zCashVoucherView), more: z.boolean() });
export type CashVoucherPage = z.infer<typeof zCashVoucherPage>;
