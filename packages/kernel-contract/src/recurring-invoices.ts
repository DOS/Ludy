// SPDX-License-Identifier: AGPL-3.0-only
// Recurring customer invoice templates and idempotent draft generation contract (Wave 25-5; Refs #12904).
// All monetary values are canonical decimal strings across VND and Global ISO 4217 currencies; JS numbers
// are never used for money or line totals. generate_drafts creates unissued sales invoice drafts (and
// optional pending payment-collection intent drafts) and NEVER auto-issues e-invoices or posts ledger entries.
import { z } from 'zod';
import { zId, zMoney } from './schemas.ts';

export const RECURRING_INVOICE_TEMPLATES_MAX = 100;
export const RECURRING_INVOICE_TEMPLATE_LABEL_MAX = 120;
export const RECURRING_INVOICE_MAX_LINES = 100;

export const RECURRING_INVOICE_FREQUENCIES = ['monthly', 'quarterly'] as const;
export const zRecurringInvoiceFrequency = z.enum(RECURRING_INVOICE_FREQUENCIES);
export type RecurringInvoiceFrequency = z.infer<typeof zRecurringInvoiceFrequency>;

export const RECURRING_INVOICE_GENERATION_STATUSES = [
  'not_generated',
  'draft',
  'pending_approval',
  'issued',
  'rejected',
] as const;
export const zRecurringInvoiceGenerationStatus = z.enum(RECURRING_INVOICE_GENERATION_STATUSES);
export type RecurringInvoiceGenerationStatus = z.infer<typeof zRecurringInvoiceGenerationStatus>;

export const zRecurringInvoicePeriodYm = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'YYYY-MM period');
export type RecurringInvoicePeriodYm = z.infer<typeof zRecurringInvoicePeriodYm>;

export const zRecurringInvoiceCurrency = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase())
  .pipe(z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code'));

const noControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
};

const zRecurringInvoiceLabel = z
  .string()
  .trim()
  .min(1)
  .max(RECURRING_INVOICE_TEMPLATE_LABEL_MAX)
  .refine(noControlChars, 'no control characters');

const zPositiveDecimalString = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/, 'positive decimal')
  .refine((v) => !/^0+(\.0+)?$/.test(v), 'must be greater than 0');

const zNonNegativeDecimalString = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/, 'non-negative decimal');

export const zRecurringInvoiceLineInput = z.object({
  description: z.string().trim().min(1).max(300).refine(noControlChars, 'no control characters'),
  unit: z.string().trim().max(40).refine(noControlChars, 'no control characters').nullable().optional(),
  quantity: zPositiveDecimalString,
  unitPrice: zNonNegativeDecimalString,
  vatRate: z.string().trim().min(1).max(16),
});
export type RecurringInvoiceLineInput = z.infer<typeof zRecurringInvoiceLineInput>;

export const zRecurringInvoiceLineView = z.object({
  lineNo: z.number().int().positive(),
  description: z.string(),
  unit: z.string().nullable(),
  quantity: z.string(),
  unitPrice: z.string(),
  amount: zMoney,
  vatRate: z.string(),
  vatAmount: zMoney,
});
export type RecurringInvoiceLineView = z.infer<typeof zRecurringInvoiceLineView>;

export const zFinanceRecurringInvoiceTemplatesListInput = z.object({
  month: zRecurringInvoicePeriodYm,
  legalEntityId: zId.optional(),
});
export type FinanceRecurringInvoiceTemplatesListInput = z.infer<typeof zFinanceRecurringInvoiceTemplatesListInput>;

export const zRecurringInvoiceTemplateView = z.object({
  id: zId,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().nullable(),
  label: z.string(),
  frequency: zRecurringInvoiceFrequency,
  dayOfMonth: z.number().int().min(1).max(31),
  currency: z.string(),
  lines: z.array(zRecurringInvoiceLineView),
  subtotal: zMoney,
  vatAmount: zMoney,
  total: zMoney,
  autoPaymentLink: z.boolean(),
  active: z.boolean(),
  dueInPeriod: z.boolean(),
  generationStatus: zRecurringInvoiceGenerationStatus,
  einvoiceDraftId: zId.nullable(),
  paymentCollectionIntentId: zId.nullable(),
  invoiceDate: z.string(),
});
export type RecurringInvoiceTemplateView = z.infer<typeof zRecurringInvoiceTemplateView>;

export const zFinanceRecurringInvoiceTemplatesList = z.object({
  legalEntityId: zId,
  month: zRecurringInvoicePeriodYm,
  templates: z.array(zRecurringInvoiceTemplateView),
  limit: z.number().int().positive(),
});
export type FinanceRecurringInvoiceTemplatesList = z.infer<typeof zFinanceRecurringInvoiceTemplatesList>;

export const zFinanceRecurringInvoiceTemplateSetInput = z.object({
  id: zId.optional(),
  legalEntityId: zId.optional(),
  partyId: zId,
  label: zRecurringInvoiceLabel,
  frequency: zRecurringInvoiceFrequency,
  dayOfMonth: z.number().int().min(1).max(31),
  currency: zRecurringInvoiceCurrency.default('VND'),
  lines: z.array(zRecurringInvoiceLineInput).min(1).max(RECURRING_INVOICE_MAX_LINES),
  autoPaymentLink: z.boolean().optional(),
  active: z.boolean().optional(),
});
export type FinanceRecurringInvoiceTemplateSetInput = z.infer<typeof zFinanceRecurringInvoiceTemplateSetInput>;

// Save returns id and legalEntityId only (never label, #5333 erasure safety).
export const zFinanceRecurringInvoiceTemplateSaved = z.object({
  id: zId,
  legalEntityId: zId,
});
export type FinanceRecurringInvoiceTemplateSaved = z.infer<typeof zFinanceRecurringInvoiceTemplateSaved>;

export const zFinanceRecurringInvoiceTemplateRemoveInput = z.object({
  id: zId,
  legalEntityId: zId.optional(),
});
export type FinanceRecurringInvoiceTemplateRemoveInput = z.infer<typeof zFinanceRecurringInvoiceTemplateRemoveInput>;

export const zFinanceRecurringInvoiceTemplateRemoved = z.object({
  id: zId,
});
export type FinanceRecurringInvoiceTemplateRemoved = z.infer<typeof zFinanceRecurringInvoiceTemplateRemoved>;

export const zFinanceRecurringInvoiceGenerateDraftsInput = z.object({
  legalEntityId: zId.optional(),
  month: zRecurringInvoicePeriodYm,
  templateIds: z.array(zId).min(1).max(RECURRING_INVOICE_TEMPLATES_MAX).optional(),
});
export type FinanceRecurringInvoiceGenerateDraftsInput = z.infer<typeof zFinanceRecurringInvoiceGenerateDraftsInput>;

export const zRecurringInvoiceGeneratedItem = z.object({
  templateId: zId,
  einvoiceDraftId: zId,
  paymentCollectionIntentId: zId.nullable(),
  invoiceDate: z.string(),
  total: zMoney,
  currency: z.string(),
});
export type RecurringInvoiceGeneratedItem = z.infer<typeof zRecurringInvoiceGeneratedItem>;

export const zRecurringInvoiceSkippedItem = z.object({
  templateId: zId,
  reason: z.enum(['already_generated', 'inactive', 'not_due_in_period']),
  einvoiceDraftId: zId.nullable(),
});
export type RecurringInvoiceSkippedItem = z.infer<typeof zRecurringInvoiceSkippedItem>;

export const zRecurringInvoiceFailedItem = z.object({
  templateId: zId,
  code: z.string(),
  message: z.string(),
});
export type RecurringInvoiceFailedItem = z.infer<typeof zRecurringInvoiceFailedItem>;

export const zFinanceRecurringInvoiceGenerateDraftsResult = z.object({
  legalEntityId: zId,
  month: zRecurringInvoicePeriodYm,
  created: z.array(zRecurringInvoiceGeneratedItem),
  skipped: z.array(zRecurringInvoiceSkippedItem),
  failed: z.array(zRecurringInvoiceFailedItem),
});
export type FinanceRecurringInvoiceGenerateDraftsResult = z.infer<typeof zFinanceRecurringInvoiceGenerateDraftsResult>;
