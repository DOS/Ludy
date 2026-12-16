// SPDX-License-Identifier: AGPL-3.0-only
// Multi-invoice bank reconciliation (#9176, Wave 3-1): one transfer paying several invoices of one party (1-N), or several
// partial transfers settling one invoice (N-1). finance.bank.multi_match_candidates reads the party's open invoices on the
// lines' side (131 for money in, 331 for money out), suggests an allocation, checks one a person edited, and returns one
// báo Có / báo Nợ request per bank line. Each request is asked for with inbox.request (finance.voucher.record), so a person
// approves every posting; nothing here writes.
import { z } from 'zod';
import { zCashVoucherRequest } from './cash-voucher.ts';
import { zId, zLocalDate, zVoucherAmount } from './schemas.ts';

// The most statement lines one read takes (N-1), and the most open invoices of the party it lists (oldest first).
export const BANK_MULTI_MATCH_LINES_MAX = 10;
export const BANK_MULTI_MATCH_INVOICES_MAX = 20;

// One amount of a statement line put on one open invoice, whole dong.
export const zBankMultiMatchAllocation = z.strictObject({
  bankLineId: zId,
  invoiceId: zId,
  amount: zVoucherAmount,
});
export type BankMultiMatchAllocation = z.infer<typeof zBankMultiMatchAllocation>;

export const zBankMultiMatchInput = z.strictObject({
  bankLineIds: z.array(zId).min(1).max(BANK_MULTI_MATCH_LINES_MAX),
  partyId: zId,
  // A person's own allocation, checked as given; without it the suggested one is used.
  allocations: z.array(zBankMultiMatchAllocation).max(BANK_MULTI_MATCH_LINES_MAX * BANK_MULTI_MATCH_INVOICES_MAX).optional(),
});
export type BankMultiMatchInput = z.infer<typeof zBankMultiMatchInput>;

export const zBankMultiMatchInvoice = z.object({
  id: zId,
  series: z.string(),
  number: z.string(),
  date: zLocalDate,
  total: z.string(),
  // What is still open of it on the lines' date: the party's balance laid over its invoices newest first.
  open: z.string(),
});
export type BankMultiMatchInvoice = z.infer<typeof zBankMultiMatchInvoice>;

// 1-N: one line over several invoices. N-1: several lines over one invoice.
export const BANK_MULTI_MATCH_MODES = ['one_to_many', 'many_to_one'] as const;
// exact: the allocation uses every dong of the lines and closes whole invoices; partial: an invoice stays partly open or some of a
// line is left unallocated (kept on the party's account as an advance); none: no allocation could be suggested.
export const BANK_MULTI_MATCH_FITS = ['exact', 'partial', 'none'] as const;
// Why an allocation a person gave is refused; the query answers 422 BANK_MULTI_MATCH_INVALID with these in details.
export const BANK_MULTI_MATCH_PROBLEMS = [
  'UNKNOWN_LINE',
  'UNKNOWN_INVOICE',
  'LINE_OVER_ALLOCATED',
  'INVOICE_OVER_ALLOCATED',
  'TOO_MANY_LINES_ON_VOUCHER',
  'DUPLICATE_ALLOCATION',
] as const;
export type BankMultiMatchProblem = (typeof BANK_MULTI_MATCH_PROBLEMS)[number];

export const zBankMultiMatch = z.object({
  mode: z.enum(BANK_MULTI_MATCH_MODES),
  fit: z.enum(BANK_MULTI_MATCH_FITS),
  partyId: zId,
  lines: z.array(z.object({ id: zId, date: zLocalDate, amount: zVoucherAmount, inflow: z.boolean() })),
  invoices: z.array(zBankMultiMatchInvoice),
  // More open invoices than BANK_MULTI_MATCH_INVOICES_MAX: the oldest are listed.
  truncated: z.boolean(),
  allocations: z.array(zBankMultiMatchAllocation),
  // What of each line no invoice takes, whole dong ("0" when none).
  unallocated: z.array(z.object({ bankLineId: zId, amount: z.string() })),
  // One voucher request per line, balanced (Dr 112 / Cr 131 or Dr 331 / Cr 112 per invoice); empty when fit is none.
  drafts: z.array(z.object({ bankLineId: zId, request: zCashVoucherRequest })),
});
export type BankMultiMatch = z.infer<typeof zBankMultiMatch>;
