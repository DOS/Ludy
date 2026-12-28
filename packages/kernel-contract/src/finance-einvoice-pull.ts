// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for Wave 33-3 (Refs #13540): read-only VN e-invoice provider pull preview,
// export lifecycle guard check, and supplier MST status badge canonical values.
import { z } from 'zod';
import { zId } from './schemas.ts';

// Mirrors @ludy/einvoice EINVOICE_PULL_PROVIDERS (pull-port.ts): zero write/sign/cancel operations.
export const EINVOICE_PULL_PREVIEW_PROVIDER_IDS = [
  'viettel_sinvoice',
  'vnpt_invoice',
  'bkav_ehoadon',
  'easyinvoice',
] as const;
export type EInvoicePullPreviewProviderId = (typeof EINVOICE_PULL_PREVIEW_PROVIDER_IDS)[number];
export const zEInvoicePullPreviewProviderId = z.enum(EINVOICE_PULL_PREVIEW_PROVIDER_IDS);

export const EINVOICE_PULL_PREVIEW_LIFECYCLE_STATUSES = [
  'active',
  'adjusted_original',
  'adjusted',
  'replaced',
  'cancelled',
] as const;
export type EInvoicePullPreviewLifecycleStatus = (typeof EINVOICE_PULL_PREVIEW_LIFECYCLE_STATUSES)[number];
export const zEInvoicePullPreviewLifecycleStatus = z.enum(EINVOICE_PULL_PREVIEW_LIFECYCLE_STATUSES);

export const EINVOICE_PULL_CONNECTION_STATES = [
  'active',
  'expired',
  'revoked',
  'error',
  'unconfigured',
] as const;
export const zEInvoicePullProviderState = z.object({
  id: zEInvoicePullPreviewProviderId,
  configured: z.boolean(),
  connectionStatus: z.enum(EINVOICE_PULL_CONNECTION_STATES),
  lastTestedAt: z.string().nullable(),
});
export type EInvoicePullProviderState = z.infer<typeof zEInvoicePullProviderState>;

export const EINVOICE_PULL_PREVIEW_DIRECTIONS = ['purchase', 'sale'] as const;
export type EInvoicePullPreviewDirection = (typeof EINVOICE_PULL_PREVIEW_DIRECTIONS)[number];

function isValidIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const zIsoDateStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
  .refine(isValidIsoCalendarDate, 'Invalid calendar date');

export const zEInvoicePullPreviewInput = z.object({
  legalEntityId: zId.optional(),
  provider: zEInvoicePullPreviewProviderId.optional(),
  direction: z.enum(EINVOICE_PULL_PREVIEW_DIRECTIONS).default('purchase'),
  fromDate: zIsoDateStr,
  toDate: zIsoDateStr,
  pageSize: z.number().int().min(1).max(50).optional(),
  maxPages: z.number().int().min(1).max(5).optional(),
});
export type EInvoicePullPreviewInput = z.infer<typeof zEInvoicePullPreviewInput>;

export const zEInvoicePullPreviewItem = z.object({
  provider: zEInvoicePullPreviewProviderId,
  providerRef: z.string(),
  sellerTaxCode: z.string(),
  buyerTaxCode: z.string().nullable(),
  templateNo: z.string().nullable(),
  symbol: z.string(),
  number: z.string(),
  issueDate: z.string(),
  currency: z.string(),
  // Decimal strings strictly (never JS numbers for money).
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
  status: zEInvoicePullPreviewLifecycleStatus,
  rawStatus: z.string().nullable(),
});
export type EInvoicePullPreviewItem = z.infer<typeof zEInvoicePullPreviewItem>;

export const EINVOICE_PULL_PREVIEW_STATES = ['ok', 'unconfigured', 'unavailable', 'error'] as const;
export const zEInvoicePullPreviewResult = z.object({
  state: z.enum(EINVOICE_PULL_PREVIEW_STATES),
  provider: zEInvoicePullPreviewProviderId.nullable(),
  providers: z.array(zEInvoicePullProviderState),
  direction: z.enum(EINVOICE_PULL_PREVIEW_DIRECTIONS),
  fromDate: zIsoDateStr,
  toDate: zIsoDateStr,
  items: z.array(zEInvoicePullPreviewItem),
  pagesFetched: z.number().int().nonnegative(),
  truncated: z.boolean(),
  readOnly: z.literal(true),
  autoWrite: z.literal(false),
  errorCode: z.string().nullable(),
});
export type EInvoicePullPreviewResult = z.infer<typeof zEInvoicePullPreviewResult>;

export const EINVOICE_LIFECYCLE_CHECK_MAX_DOCS = 20_000;

export const zEInvoiceLifecycleCheckExportInput = z
  .object({
    legalEntityId: zId.optional(),
    direction: z.enum(EINVOICE_PULL_PREVIEW_DIRECTIONS),
    documentIds: z.array(zId).max(EINVOICE_LIFECYCLE_CHECK_MAX_DOCS).optional(),
    from: zIsoDateStr.optional(),
    to: zIsoDateStr.optional(),
    useRange: z.boolean().optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, 'Expected from <= to');
export type EInvoiceLifecycleCheckExportInput = z.infer<typeof zEInvoiceLifecycleCheckExportInput>;

export const zEInvoiceLifecycleBlockedItem = z.object({
  documentId: z.string(),
  voucherNo: z.string().nullable(),
  invoiceSeries: z.string().nullable(),
  invoiceNumber: z.string().nullable(),
  lifecycleStatus: z.enum(['cancelled', 'replaced']),
  amount: z.string().nullable(),
});
export type EInvoiceLifecycleBlockedItem = z.infer<typeof zEInvoiceLifecycleBlockedItem>;

export const zEInvoiceLifecycleCheckExportResult = z.object({
  blocked: z.boolean(),
  checkedVoucherCount: z.number().int().nonnegative(),
  blockedTotalAmount: z.string(),
  code: z.literal('EINVOICE_LIFECYCLE_EXPORT_BLOCKED').nullable(),
  findingsCount: z.number().int().nonnegative(),
  statuses: z.array(z.enum(['cancelled', 'replaced'])),
  documentIds: z.array(z.string()),
  blockedItems: z.array(zEInvoiceLifecycleBlockedItem),
  truncated: z.boolean(),
  message: z.string().nullable(),
});
export type EInvoiceLifecycleCheckExportResult = z.infer<typeof zEInvoiceLifecycleCheckExportResult>;
