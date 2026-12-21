// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Wave 8A-1 (issue #11093):
// 1. Per-invoice CIT deductible expense evidence checklist (finance.cit_evidence.period) with
//    Wave 6A Closed-Loop Document Request wiring and deterministic Vietnamese reminder drafts.
// 2. Metered, PII-free Ly executive summary (finance.cit_evidence_summary) with deterministic fallback.
import { z } from 'zod';
import { zMonth } from './journal-voucher.ts';
import { zId } from './schemas.ts';

const zIsoDateContract = z.string().regex(/^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/);

export const CIT_EVIDENCE_CATEGORY_VALUES = [
  'non_cash_over_threshold',
  'fixed_asset_or_tool',
  'services_consulting_marketing',
  'office_rent_individual_landlord',
  'import_goods',
  'cross_period_accrual',
] as const;
export const zCitEvidenceCategory = z.enum(CIT_EVIDENCE_CATEGORY_VALUES);
export type CitEvidenceCategoryContract = z.infer<typeof zCitEvidenceCategory>;

export const CIT_EVIDENCE_ITEM_KIND_VALUES = [
  'non_cash_payment',
  'contract_or_po',
  'handover_minutes',
  'acceptance_minutes',
  'commissioning_decision',
  'depreciation_schedule',
  'lease_contract',
  'landlord_tax_receipt',
  'customs_declaration',
  'commercial_invoice',
  'packing_list',
  'bill_of_lading',
  'import_tax_receipt',
  'fx_bank_transfer',
  'period_handover_minutes',
] as const;
export const zCitEvidenceItemKind = z.enum(CIT_EVIDENCE_ITEM_KIND_VALUES);
export type CitEvidenceItemKindContract = z.infer<typeof zCitEvidenceItemKind>;

export const CIT_EVIDENCE_ITEM_STATE_VALUES = [
  'uploaded',
  'received_pending_review',
  'waiting_client',
  'missing',
] as const;
export const zCitEvidenceItemState = z.enum(CIT_EVIDENCE_ITEM_STATE_VALUES);
export type CitEvidenceItemStateContract = z.infer<typeof zCitEvidenceItemState>;

export const CIT_EVIDENCE_SOURCE_VALUES = [
  'input_vat_check',
  'supplier_payment',
  'cash_voucher',
  'fixed_asset',
  'purchase_line_source',
  'document_request_item',
  'tax_risk_explanation',
  'intake_item',
  'tax_filing_receipt',
  'none',
] as const;
export const zCitEvidenceSource = z.enum(CIT_EVIDENCE_SOURCE_VALUES);
export type CitEvidenceSourceContract = z.infer<typeof zCitEvidenceSource>;

export const CIT_EVIDENCE_INVOICE_STATUS_VALUES = [
  'complete',
  'pending_review',
  'waiting_client',
  'incomplete',
] as const;
export const zCitEvidenceInvoiceStatus = z.enum(CIT_EVIDENCE_INVOICE_STATUS_VALUES);
export type CitEvidenceInvoiceStatusContract = z.infer<typeof zCitEvidenceInvoiceStatus>;

export const zCitEvidenceLinkedFile = z.object({
  fileId: zId,
  filename: z.string().min(1).max(512),
  source: z.enum([
    'document_request_item',
    'tax_risk_explanation',
    'intake_item',
    'tax_filing_receipt',
  ]),
});
export type CitEvidenceLinkedFileContract = z.infer<typeof zCitEvidenceLinkedFile>;

export const zCitEvidenceDocumentRequest = z.object({
  requestId: zId,
  itemId: zId,
  bankLineId: zId,
  requestStatus: z.enum(['draft', 'sent', 'partially_received', 'completed', 'cancelled']),
  itemStatus: z.enum(['pending', 'received', 'matched', 'waived']),
  dueDate: zIsoDateContract,
  receivedCount: z.number().int().nonnegative(),
  hasActiveLink: z.boolean(),
});
export type CitEvidenceDocumentRequestContract = z.infer<typeof zCitEvidenceDocumentRequest>;

export const zCitEvidenceItem = z.object({
  kind: zCitEvidenceItemKind,
  requiredByCategories: z.array(zCitEvidenceCategory).min(1),
  state: zCitEvidenceItemState,
  autoDetected: z.boolean(),
  source: zCitEvidenceSource,
  matchedFiles: z.array(zCitEvidenceLinkedFile),
  legalRefId: z.string().min(1),
});
export type CitEvidenceItemContract = z.infer<typeof zCitEvidenceItem>;

export const zCitEvidenceInvoiceRow = z.object({
  documentId: zId,
  partyId: zId.nullable(),
  sellerName: z.string(),
  sellerTaxCode: z.string().nullable(),
  invoiceSeries: z.string(),
  invoiceNumber: z.string(),
  invoiceDate: zIsoDateContract,
  entryDate: zIsoDateContract.nullable(),
  dueDate: zIsoDateContract.nullable(),
  currency: z.string().min(3).max(10),
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
  citExposure: z.string(),
  categories: z.array(zCitEvidenceCategory).min(1),
  legalRefIds: z.array(z.string().min(1)).min(1),
  sameDaySellerTotal: z.string(),
  sameDayAggregateTriggered: z.boolean(),
  status: zCitEvidenceInvoiceStatus,
  requiredCount: z.number().int().positive(),
  uploadedCount: z.number().int().nonnegative(),
  pendingReviewCount: z.number().int().nonnegative(),
  waitingClientCount: z.number().int().nonnegative(),
  missingCount: z.number().int().nonnegative(),
  items: z.array(zCitEvidenceItem).min(1),
  bankLineId: zId.nullable(),
  bankLineMatchKind: z.enum(['matched', 'candidate', 'none']),
  documentRequest: zCitEvidenceDocumentRequest.nullable(),
});
export type CitEvidenceInvoiceRowContract = z.infer<typeof zCitEvidenceInvoiceRow>;

export const zCitEvidenceReminderGroup = z.object({
  sellerKey: z.string().min(1),
  partyId: zId.nullable(),
  sellerName: z.string(),
  sellerTaxCode: z.string().nullable(),
  invoiceCount: z.number().int().positive(),
  missingItemCount: z.number().int().positive(),
  documentIds: z.array(zId).min(1),
  draftVi: z.string().min(1),
});
export type CitEvidenceReminderGroupContract = z.infer<typeof zCitEvidenceReminderGroup>;

export const zCitEvidenceSummaryStats = z.object({
  scannedDocumentCount: z.number().int().nonnegative(),
  flaggedInvoiceCount: z.number().int().nonnegative(),
  completeInvoiceCount: z.number().int().nonnegative(),
  pendingReviewInvoiceCount: z.number().int().nonnegative(),
  waitingClientInvoiceCount: z.number().int().nonnegative(),
  incompleteInvoiceCount: z.number().int().nonnegative(),
  totalRequiredItems: z.number().int().nonnegative(),
  uploadedItemCount: z.number().int().nonnegative(),
  receivedPendingReviewItemCount: z.number().int().nonnegative(),
  waitingClientItemCount: z.number().int().nonnegative(),
  missingItemCount: z.number().int().nonnegative(),
  byCategory: z.object({
    non_cash_over_threshold: z.number().int().nonnegative(),
    fixed_asset_or_tool: z.number().int().nonnegative(),
    services_consulting_marketing: z.number().int().nonnegative(),
    office_rent_individual_landlord: z.number().int().nonnegative(),
    import_goods: z.number().int().nonnegative(),
    cross_period_accrual: z.number().int().nonnegative(),
  }),
  totalCitExposureVnd: z.string(),
  citRate: z.string(),
  sourceTruncated: z.boolean(),
});
export type CitEvidenceSummaryStatsContract = z.infer<typeof zCitEvidenceSummaryStats>;

export const zCitEvidenceChecklistAsk = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  category: zCitEvidenceCategory.optional(),
  status: zCitEvidenceInvoiceStatus.optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});
export type CitEvidenceChecklistAsk = z.infer<typeof zCitEvidenceChecklistAsk>;

export const zCitEvidenceChecklistOut = z.object({
  month: zMonth,
  legalEntityId: zId,
  asOfDate: zIsoDateContract,
  summary: zCitEvidenceSummaryStats,
  invoices: z.array(zCitEvidenceInvoiceRow),
  reminderDrafts: z.array(zCitEvidenceReminderGroup),
  reminderDraftVi: z.string().nullable(),
  sourceTruncated: z.boolean(),
});
export type CitEvidenceChecklistOut = z.infer<typeof zCitEvidenceChecklistOut>;

export const zCitEvidenceSummaryAsk = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type CitEvidenceSummaryAsk = z.infer<typeof zCitEvidenceSummaryAsk>;

export const zCitEvidenceSummaryOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  summary: z.string().min(1).max(500),
  fallback: z.boolean(),
});
export type CitEvidenceSummaryOut = z.infer<typeof zCitEvidenceSummaryOut>;
