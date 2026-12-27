// SPDX-License-Identifier: AGPL-3.0-only
// Contract for AI-drafted opening invoice breakdown from a pasted debt statement (#6907, Refs #6898).
// The command reads the target party's in-force opening line, asks the finance coworker to extract candidate
// rows from the statement text, and validates every candidate deterministically against opening-invoice rules.
// It never writes to ludy_finance.opening_invoice: the human reviews, edits, and saves via finance.opening_invoice.replace.
import { z } from 'zod';
import { zOpeningInvoiceRow } from './opening-invoice.ts';
import { zBaseCurrency, zId, zLocalDate, zMoney } from './schemas.ts';

export const OPENING_INVOICE_STATEMENT_TEXT_MAX = 50_000;

export const zOpeningInvoiceDraftStatus = z.enum(['ok', 'off', 'budget_exceeded', 'failed']);
export type OpeningInvoiceDraftStatus = z.infer<typeof zOpeningInvoiceDraftStatus>;

export const zOpeningInvoiceDraftWarningCode = z.enum([
  'ai_off',
  'budget_exceeded',
  'ai_failed',
  'parse_failed',
  'invalid_row',
  'issue_date_after_opening',
  'duplicate_invoice_number',
  'sum_exceeds_line',
  'too_many_rows',
]);
export type OpeningInvoiceDraftWarningCode = z.infer<typeof zOpeningInvoiceDraftWarningCode>;

export const zOpeningInvoiceDraftWarning = z.object({
  code: zOpeningInvoiceDraftWarningCode,
  rowIndex: z.number().int().nonnegative().optional(),
  invoiceNumber: z.string().optional(),
  detail: z.string().optional(),
});
export type OpeningInvoiceDraftWarning = z.infer<typeof zOpeningInvoiceDraftWarning>;

export const zOpeningInvoiceDraftSourceInput = z.object({
  legalEntityId: zId.optional(),
  partyId: zId,
  accountCode: z.string().trim().min(1).max(50),
});
export type OpeningInvoiceDraftSourceInput = z.infer<typeof zOpeningInvoiceDraftSourceInput>;

export const zOpeningInvoiceDraftSource = z.object({
  legalEntityId: zId,
  entryId: zId,
  lineNo: z.number().int().positive(),
  partyId: zId,
  partyName: z.string(),
  accountCode: z.string(),
  openingDate: zLocalDate,
  lineAmount: zMoney,
  bookCurrency: zBaseCurrency.optional(),
  side: z.enum(['receivable', 'payable']).optional(),
});
export type OpeningInvoiceDraftSource = z.infer<typeof zOpeningInvoiceDraftSource>;

export const zOpeningInvoiceDraftFromStatement = z.object({
  legalEntityId: zId.optional(),
  partyId: zId,
  accountCode: z.string().trim().min(1).max(50),
  statementText: z.string().trim().min(1).max(OPENING_INVOICE_STATEMENT_TEXT_MAX),
});
export type OpeningInvoiceDraftFromStatement = z.infer<typeof zOpeningInvoiceDraftFromStatement>;

export const zOpeningInvoiceDraftFromStatementResult = z.object({
  legalEntityId: zId,
  entryId: zId,
  lineNo: z.number().int().positive(),
  partyId: zId,
  partyName: z.string(),
  accountCode: z.string(),
  openingDate: zLocalDate,
  lineAmount: zMoney,
  aiStatus: zOpeningInvoiceDraftStatus,
  draftRows: z.array(zOpeningInvoiceRow),
  draftTotal: zMoney,
  warnings: z.array(zOpeningInvoiceDraftWarning),
});
export type OpeningInvoiceDraftFromStatementResult = z.infer<typeof zOpeningInvoiceDraftFromStatementResult>;
