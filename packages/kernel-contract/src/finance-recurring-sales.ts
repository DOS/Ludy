// SPDX-License-Identifier: AGPL-3.0-only
// Recurring Sales Invoices contract schemas (Wave 5C-A1; Refs #10100, #10099).
// Schedules store recurring sales line items & buyer details and generate UNISSUED sales e-invoice drafts
// (source_kind = NULL) so accountants review and approve before issuing.
import { z } from 'zod';
import { BUYER_KINDS } from './einvoice.ts';
import { zBaseCurrency, zId, zLocalDate } from './schemas.ts';

export const RECURRING_SALES_INVOICE_STATUSES = ['active', 'paused', 'ended'] as const;
export type RecurringSalesInvoiceStatus = (typeof RECURRING_SALES_INVOICE_STATUSES)[number];
export const zRecurringSalesInvoiceStatus = z.enum(RECURRING_SALES_INVOICE_STATUSES);

export const RECURRING_SALES_INVOICE_CADENCES = ['monthly', 'quarterly', 'yearly'] as const;
export type RecurringSalesInvoiceCadence = (typeof RECURRING_SALES_INVOICE_CADENCES)[number];
export const zRecurringSalesInvoiceCadence = z.enum(RECURRING_SALES_INVOICE_CADENCES);

export const RECURRING_SALES_INVOICE_RUN_TRIGGERS = ['scheduled', 'manual'] as const;
export type RecurringSalesInvoiceRunTrigger = (typeof RECURRING_SALES_INVOICE_RUN_TRIGGERS)[number];
export const zRecurringSalesInvoiceRunTrigger = z.enum(RECURRING_SALES_INVOICE_RUN_TRIGGERS);

export const RECURRING_SALES_INVOICE_RUN_STATUSES = ['generated', 'failed'] as const;
export type RecurringSalesInvoiceRunStatus = (typeof RECURRING_SALES_INVOICE_RUN_STATUSES)[number];
export const zRecurringSalesInvoiceRunStatus = z.enum(RECURRING_SALES_INVOICE_RUN_STATUSES);

export const RECURRING_SALES_INVOICES_MAX = 200;
export const RECURRING_SALES_LINES_MAX = 100;

export const zRecurringSalesBillingPeriod = z
  .string()
  .regex(/^(\d{4}-(0[1-9]|1[0-2])|\d{4}-Q[1-4]|\d{4})$/);

const zDecimal = z.string().regex(/^\d{1,12}(\.\d{1,6})?$/);

export const zRecurringSalesLineInput = z.strictObject({
  description: z.string().trim().min(1).max(500),
  unit: z.string().trim().max(50).nullable().optional().default(null),
  quantity: zDecimal,
  unitPrice: zDecimal,
  vatRate: z.string().trim().min(1).max(16),
});
export type RecurringSalesLineInput = z.infer<typeof zRecurringSalesLineInput>;

export const zRecurringSalesLineComputed = z.object({
  lineNo: z.number().int().positive(),
  description: z.string(),
  unit: z.string().nullable(),
  quantity: z.string(),
  unitPrice: z.string(),
  amount: z.string(),
  vatRate: z.string(),
  vatAmount: z.string(),
});
export type RecurringSalesLineComputed = z.infer<typeof zRecurringSalesLineComputed>;

export const zRecurringSalesBuyerInput = z.strictObject({
  kind: z.enum(BUYER_KINDS),
  partyId: zId.nullable().optional().default(null),
  taxCode: z.string().trim().max(20).nullable().optional().default(null),
  name: z.string().trim().max(240).nullable().optional().default(null),
  address: z.string().trim().max(400).nullable().optional().default(null),
  email: z
    .string()
    .trim()
    .max(200)
    .refine((v) => v === '' || v.length >= 3, 'Email must be at least 3 characters')
    .nullable()
    .optional()
    .default(null),
});
export type RecurringSalesBuyerInput = z.infer<typeof zRecurringSalesBuyerInput>;

export const zRecurringSalesBuyer = z.object({
  kind: z.enum(BUYER_KINDS),
  partyId: zId.nullable(),
  taxCode: z.string().nullable(),
  name: z.string().nullable(),
  address: z.string().nullable(),
  email: z.string().nullable(),
});
export type RecurringSalesBuyer = z.infer<typeof zRecurringSalesBuyer>;

export const zRecurringSalesInvoiceCreateInput = z.strictObject({
  legalEntityId: zId.optional(),
  name: z.string().trim().min(1).max(200),
  cadence: zRecurringSalesInvoiceCadence,
  dayOfMonth: z.number().int().min(1).max(31),
  startDate: zLocalDate,
  endDate: zLocalDate.nullable().optional().default(null),
  seriesId: zId.nullable().optional().default(null),
  currency: zBaseCurrency.optional(),
  buyer: zRecurringSalesBuyerInput,
  lines: z.array(zRecurringSalesLineInput).min(1).max(RECURRING_SALES_LINES_MAX),
  note: z.string().trim().max(500).nullable().optional().default(null),
  attachPaymentLink: z.boolean().optional().default(false),
});
export type RecurringSalesInvoiceCreateInput = z.infer<typeof zRecurringSalesInvoiceCreateInput>;

export const zRecurringSalesInvoiceUpdateInput = z.strictObject({
  id: zId,
  legalEntityId: zId.optional(),
  name: z.string().trim().min(1).max(200),
  cadence: zRecurringSalesInvoiceCadence,
  dayOfMonth: z.number().int().min(1).max(31),
  startDate: zLocalDate,
  endDate: zLocalDate.nullable().optional().default(null),
  seriesId: zId.nullable().optional().default(null),
  currency: zBaseCurrency.optional(),
  buyer: zRecurringSalesBuyerInput,
  lines: z.array(zRecurringSalesLineInput).min(1).max(RECURRING_SALES_LINES_MAX),
  note: z.string().trim().max(500).nullable().optional().default(null),
  attachPaymentLink: z.boolean().optional().default(false),
});
export type RecurringSalesInvoiceUpdateInput = z.infer<typeof zRecurringSalesInvoiceUpdateInput>;

export const zRecurringSalesInvoiceSetStatusInput = z.strictObject({
  id: zId,
  legalEntityId: zId.optional(),
  status: zRecurringSalesInvoiceStatus,
});
export type RecurringSalesInvoiceSetStatusInput = z.infer<typeof zRecurringSalesInvoiceSetStatusInput>;

export const zRecurringSalesInvoiceDeleteInput = z.strictObject({
  id: zId,
  legalEntityId: zId.optional(),
});
export type RecurringSalesInvoiceDeleteInput = z.infer<typeof zRecurringSalesInvoiceDeleteInput>;

export const zRecurringSalesInvoiceRunPeriodInput = z.strictObject({
  id: zId,
  legalEntityId: zId.optional(),
  billingPeriod: zRecurringSalesBillingPeriod.optional(),
  runDate: zLocalDate.optional(),
});
export type RecurringSalesInvoiceRunPeriodInput = z.infer<typeof zRecurringSalesInvoiceRunPeriodInput>;

export const zRecurringSalesInvoiceRun = z.object({
  id: zId,
  legalEntityId: zId,
  scheduleId: zId,
  billingPeriod: z.string(),
  runDate: zLocalDate,
  triggerKind: zRecurringSalesInvoiceRunTrigger,
  status: zRecurringSalesInvoiceRunStatus,
  einvoiceDraftId: zId.nullable(),
  einvoiceDraftState: z.string().nullable(),
  paymentCollectionIntentId: zId.nullable().optional().default(null),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
});
export type RecurringSalesInvoiceRun = z.infer<typeof zRecurringSalesInvoiceRun>;

export const zRecurringSalesInvoice = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  status: zRecurringSalesInvoiceStatus,
  cadence: zRecurringSalesInvoiceCadence,
  dayOfMonth: z.number().int(),
  startDate: zLocalDate,
  endDate: zLocalDate.nullable(),
  nextRunOn: zLocalDate.nullable(),
  lastRunOn: zLocalDate.nullable(),
  seriesId: zId.nullable(),
  currency: z.string(),
  buyer: zRecurringSalesBuyer,
  lines: z.array(zRecurringSalesLineComputed),
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
  note: z.string().nullable(),
  attachPaymentLink: z.boolean().optional().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RecurringSalesInvoice = z.infer<typeof zRecurringSalesInvoice>;

export const zRecurringSalesInvoiceDetail = zRecurringSalesInvoice.extend({
  runs: z.array(zRecurringSalesInvoiceRun),
});
export type RecurringSalesInvoiceDetail = z.infer<typeof zRecurringSalesInvoiceDetail>;

export const zRecurringSalesInvoiceListInput = z.object({
  legalEntityId: zId.optional(),
  status: zRecurringSalesInvoiceStatus.optional(),
});
export type RecurringSalesInvoiceListInput = z.infer<typeof zRecurringSalesInvoiceListInput>;

export const zRecurringSalesInvoiceList = z.object({
  legalEntityId: zId,
  limit: z.number().int(),
  items: z.array(zRecurringSalesInvoice),
});
export type RecurringSalesInvoiceList = z.infer<typeof zRecurringSalesInvoiceList>;

export const zRecurringSalesInvoiceGetInput = z.object({
  id: zId,
  legalEntityId: zId.optional(),
});
export type RecurringSalesInvoiceGetInput = z.infer<typeof zRecurringSalesInvoiceGetInput>;

export const zRecurringSalesInvoiceRunResult = z.object({
  run: zRecurringSalesInvoiceRun,
  created: z.boolean(),
  einvoiceDraftId: zId.nullable(),
  paymentCollectionIntentId: zId.nullable().optional().default(null),
  nextRunOn: zLocalDate.nullable(),
  scheduleStatus: zRecurringSalesInvoiceStatus,
});
export type RecurringSalesInvoiceRunResult = z.infer<typeof zRecurringSalesInvoiceRunResult>;

export const zRecurringSalesInvoiceMonthYm = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'YYYY-MM period');

export const zRecurringSalesInvoiceGenerateForMonthInput = z.strictObject({
  legalEntityId: zId.optional(),
  month: zRecurringSalesInvoiceMonthYm,
  scheduleIds: z.array(zId).min(1).max(RECURRING_SALES_INVOICES_MAX).optional(),
});
export type RecurringSalesInvoiceGenerateForMonthInput = z.infer<typeof zRecurringSalesInvoiceGenerateForMonthInput>;

export const zRecurringSalesInvoiceGenerateForMonthCreatedItem = z.object({
  scheduleId: zId,
  billingPeriod: z.string(),
  einvoiceDraftId: zId,
  paymentCollectionIntentId: zId.nullable(),
  runDate: zLocalDate,
  total: z.string(),
  currency: z.string(),
});
export type RecurringSalesInvoiceGenerateForMonthCreatedItem = z.infer<
  typeof zRecurringSalesInvoiceGenerateForMonthCreatedItem
>;

export const zRecurringSalesInvoiceGenerateForMonthSkippedItem = z.object({
  scheduleId: zId,
  billingPeriod: z.string().nullable(),
  reason: z.enum(['already_generated', 'inactive', 'not_due_in_period', 'out_of_range']),
  einvoiceDraftId: zId.nullable(),
});
export type RecurringSalesInvoiceGenerateForMonthSkippedItem = z.infer<
  typeof zRecurringSalesInvoiceGenerateForMonthSkippedItem
>;

export const zRecurringSalesInvoiceGenerateForMonthFailedItem = z.object({
  scheduleId: zId,
  code: z.string(),
  message: z.string(),
});
export type RecurringSalesInvoiceGenerateForMonthFailedItem = z.infer<
  typeof zRecurringSalesInvoiceGenerateForMonthFailedItem
>;

export const zRecurringSalesInvoiceGenerateForMonthResult = z.object({
  legalEntityId: zId,
  month: zRecurringSalesInvoiceMonthYm,
  created: z.array(zRecurringSalesInvoiceGenerateForMonthCreatedItem),
  skipped: z.array(zRecurringSalesInvoiceGenerateForMonthSkippedItem),
  failed: z.array(zRecurringSalesInvoiceGenerateForMonthFailedItem),
});
export type RecurringSalesInvoiceGenerateForMonthResult = z.infer<
  typeof zRecurringSalesInvoiceGenerateForMonthResult
>;

export const zRecurringSalesInvoiceSummaryInput = z.object({
  legalEntityId: zId.optional(),
  horizonDays: z.number().int().min(1).max(90).optional(),
});
export type RecurringSalesInvoiceSummaryInput = z.infer<typeof zRecurringSalesInvoiceSummaryInput>;

export const zRecurringSalesInvoiceSummary = z.object({
  legalEntityId: zId,
  asOfDate: zLocalDate,
  horizonDays: z.number().int(),
  activeScheduleCount: z.number().int().nonnegative(),
  pausedScheduleCount: z.number().int().nonnegative(),
  endedScheduleCount: z.number().int().nonnegative(),
  dueTodayCount: z.number().int().nonnegative(),
  dueWithinHorizonCount: z.number().int().nonnegative(),
  dueWithinHorizonTotal: z.string(),
  unissuedDraftCount: z.number().int().nonnegative(),
  unissuedDraftTotal: z.string(),
  overdueUnissuedDraftCount: z.number().int().nonnegative(),
  failedRunCount: z.number().int().nonnegative(),
});
export type RecurringSalesInvoiceSummary = z.infer<typeof zRecurringSalesInvoiceSummary>;

export const zRecurringSalesBriefExplanation = z.object({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'failed', 'quiet']),
  text: z.string().nullable(),
  fallbackText: z.string().nullable(),
});
export type RecurringSalesBriefExplanation = z.infer<typeof zRecurringSalesBriefExplanation>;
