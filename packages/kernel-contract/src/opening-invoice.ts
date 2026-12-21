// SPDX-License-Identifier: AGPL-3.0-only
// The open invoices behind the opening balance of one customer (131) or supplier (331) (issue #6898, Refs #689). The opening entry carries ONE amount per party with no invoice behind it, so an invoice still open on
// the switch date could not age. The owner or the accountant breaks a party's opening balance into the invoices behind it (number, issue date, optional due date, amount still owed); the aging readers then treat
// them like any other open invoice. The finance module decides every rule (the invoices of a line add up to at most the line, the issue date is on or before the opening date); the SPA only shows the answer.
// What is not broken down stays "no due date", never guessed. Amounts are whole VND decimal strings (the opening import takes whole VND only).
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';

// A customer rarely has more open invoices than this on the switch date; the cap keeps a request small and the readers bounded.
export const OPENING_INVOICES_MAX_PER_LINE = 200;

// A non-negative book-currency amount as text (up to 4 decimals); the command enforces the org's minor-unit scale and refuses zero.
const zBookAmount = z.string().regex(/^\d{1,16}(?:\.\d{1,4})?$/, 'book-currency amount');

export const zOpeningInvoiceRow = z.object({
  // As printed on the invoice; 1 to 50 characters after trimming.
  invoiceNumber: z.string().trim().min(1).max(50),
  issueDate: zLocalDate,
  // Null: the due date is the issue date plus the terms the readers use for an invoice with no due date.
  dueDate: zLocalDate.nullable(),
  amount: zBookAmount,
});
export type OpeningInvoiceRow = z.infer<typeof zOpeningInvoiceRow>;

// Replaces the whole breakdown of one party's opening line on one account (an empty list clears it). The line is the party's receivable (131, a debit) or payable (331, a credit) line of the opening entry in
// force of the entity; legalEntityId as in zLegalEntityChoice.
export const zOpeningInvoiceReplace = z.object({
  legalEntityId: zId.optional(),
  partyId: zId,
  accountCode: z.string().trim().min(1).max(50),
  invoices: z.array(zOpeningInvoiceRow).max(OPENING_INVOICES_MAX_PER_LINE),
});
export type OpeningInvoiceReplace = z.infer<typeof zOpeningInvoiceReplace>;

export const zOpeningInvoiceReplaceResult = z.object({
  legalEntityId: zId,
  entryId: zId,
  lineNo: z.number().int().positive(),
  partyId: zId,
  accountCode: z.string(),
  count: z.number().int().nonnegative(),
  // What the invoices add up to, and what of the opening line they leave (decimal strings): the rest has no due date.
  invoicedAmount: zMoney,
  remainingAmount: zMoney,
});
export type OpeningInvoiceReplaceResult = z.infer<typeof zOpeningInvoiceReplaceResult>;

export const zOpeningInvoiceList = z.object({ legalEntityId: zId.optional() });
export type OpeningInvoiceList = z.infer<typeof zOpeningInvoiceList>;

export const zOpeningInvoiceListed = z.object({
  id: zId,
  invoiceNumber: z.string(),
  issueDate: zLocalDate,
  dueDate: zLocalDate.nullable(),
  amount: zMoney,
});
export type OpeningInvoiceListed = z.infer<typeof zOpeningInvoiceListed>;

// One line of the opening entry that may take invoices: a receivable (131, debit) or a payable (331, credit) with a party.
export const zOpeningInvoiceLine = z.object({
  entryId: zId,
  lineNo: z.number().int().positive(),
  partyId: zId,
  partyName: z.string(),
  accountCode: z.string(),
  side: z.enum(['receivable', 'payable']),
  amount: zMoney,
  invoicedAmount: zMoney,
  remainingAmount: zMoney,
  invoices: z.array(zOpeningInvoiceListed),
});
export type OpeningInvoiceLine = z.infer<typeof zOpeningInvoiceLine>;

export const zOpeningInvoiceListResult = z.object({
  legalEntityId: zId,
  // The opening entry in force of the entity; null when it has none (nothing to break down).
  openingEntry: z.object({ id: zId, entryDate: zLocalDate }).nullable(),
  lines: z.array(zOpeningInvoiceLine),
  // Rows that hang on a reversed opening entry: they count for nothing and are shown so the person knows to enter the breakdown again.
  inertInvoices: z.number().int().nonnegative(),
  // A bound of the read was hit (1000 lines, 5000 invoices): the lists are the first of them.
  truncated: z.boolean(),
});
export type OpeningInvoiceListResult = z.infer<typeof zOpeningInvoiceListResult>;

// Carry-over of an opening invoice breakdown after the opening entry is reversed and re-imported (#6906, slice 2 of #6898).
export const zOpeningInvoiceCarryOverInput = z.object({ legalEntityId: zId.optional() });
export type OpeningInvoiceCarryOverInput = z.infer<typeof zOpeningInvoiceCarryOverInput>;

export const zOpeningInvoiceCarryOverSkipReason = z.enum([
  'already_has_invoices',
  'party_missing',
  'issue_date_after_opening',
  'exceeds_line',
]);
export type OpeningInvoiceCarryOverSkipReason = z.infer<typeof zOpeningInvoiceCarryOverSkipReason>;

export const zOpeningInvoiceCarryOverFittingItem = z.object({
  accountCode: z.string(),
  partyId: zId,
  partyName: z.string(),
  side: z.enum(['receivable', 'payable']),
  targetLineNo: z.number().int().positive(),
  invoiceNumber: z.string(),
  issueDate: zLocalDate,
  dueDate: zLocalDate.nullable(),
  amount: zMoney,
});
export type OpeningInvoiceCarryOverFittingItem = z.infer<typeof zOpeningInvoiceCarryOverFittingItem>;

export const zOpeningInvoiceCarryOverSkippedItem = z.object({
  accountCode: z.string(),
  partyId: zId,
  partyName: z.string(),
  invoiceNumber: z.string(),
  issueDate: zLocalDate,
  dueDate: zLocalDate.nullable(),
  amount: zMoney,
  reason: zOpeningInvoiceCarryOverSkipReason,
});
export type OpeningInvoiceCarryOverSkippedItem = z.infer<typeof zOpeningInvoiceCarryOverSkippedItem>;

export const zOpeningInvoiceCarryOverPreviewResult = z.object({
  legalEntityId: zId,
  sourceEntryId: zId.nullable(),
  targetEntryId: zId,
  targetOpeningDate: zLocalDate,
  fitting: z.array(zOpeningInvoiceCarryOverFittingItem),
  skipped: z.array(zOpeningInvoiceCarryOverSkippedItem),
});
export type OpeningInvoiceCarryOverPreviewResult = z.infer<typeof zOpeningInvoiceCarryOverPreviewResult>;

export const zOpeningInvoiceCarryOverResult = z.object({
  legalEntityId: zId,
  sourceEntryId: zId.nullable(),
  targetEntryId: zId,
  carriedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  skipped: z.array(zOpeningInvoiceCarryOverSkippedItem),
});
export type OpeningInvoiceCarryOverResult = z.infer<typeof zOpeningInvoiceCarryOverResult>;
