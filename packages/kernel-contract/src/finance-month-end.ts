// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Wave 64b (#7930; Refs #7891):
// 1. Archived electronic tax filing receipts (record, list, verified download).
// 2. Ly's 1-page Month-End Executive Summary (finance.month_end_summary) with deterministic fallback.
import { z } from 'zod';
import { zMonth } from './journal-voucher.ts';
import { zId } from './schemas.ts';

export const TAX_FILING_RETURN_KIND_VALUES = [
  'vat_01_gtgt',
  'vat_01_cnkd',
  'pit_05_kk',
  'pit_05_qtt',
  'cit_03_tndn',
  'fs_annual',
  'fct_01_ntnn',
] as const;
export const zTaxFilingReturnKind = z.enum(TAX_FILING_RETURN_KIND_VALUES);

export const TAX_FILING_RECEIPT_CONTENT_TYPE_VALUES = [
  'application/pdf',
  'application/xml',
  'text/xml',
] as const;
export const zTaxFilingReceiptContentType = z.enum(TAX_FILING_RECEIPT_CONTENT_TYPE_VALUES);

export const TAX_FILING_LIFECYCLE_VALUES = ['not_filed', 'filed', 'receipt_stored'] as const;
export const zTaxFilingLifecycleState = z.enum(TAX_FILING_LIFECYCLE_VALUES);
export type TaxFilingLifecycleState = z.infer<typeof zTaxFilingLifecycleState>;

const zTaxFilingPeriodContract = z.string().regex(/^(20[0-9]{2}|2100)(-(0[1-9]|1[0-2]|Q[1-4]))?$/);
const zSha256HexContract = z.string().regex(/^[0-9a-fA-F]{64}$/);
const zIsoDateContract = z.string().regex(/^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/);

export const zTaxFilingReceiptRecordAsk = z.object({
  legalEntityId: zId.optional(),
  period: zTaxFilingPeriodContract,
  returnKind: zTaxFilingReturnKind,
  fileId: zId,
  fileSha256: zSha256HexContract,
  fileName: z.string().trim().min(1).max(255),
  contentType: zTaxFilingReceiptContentType,
  receiptNumber: z.string().trim().max(120).optional().nullable(),
  submittedOn: zIsoDateContract,
  supersedesReceiptId: zId.optional().nullable(),
});
export type TaxFilingReceiptRecordAsk = z.infer<typeof zTaxFilingReceiptRecordAsk>;

export const zTaxFilingReceiptRecordOut = z.object({
  receiptId: zId,
  legalEntityId: zId,
  period: zTaxFilingPeriodContract,
  returnKind: zTaxFilingReturnKind,
  fileId: zId,
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  fileName: z.string().min(1).max(255),
  contentType: zTaxFilingReceiptContentType,
  receiptNumber: z.string().max(120).nullable(),
  submittedOn: zIsoDateContract,
  supersedesReceiptId: zId.nullable(),
  createdAt: z.string(),
});
export type TaxFilingReceiptRecordOut = z.infer<typeof zTaxFilingReceiptRecordOut>;

export const zTaxFilingReceiptListAsk = z.object({
  legalEntityId: zId.optional(),
  period: zTaxFilingPeriodContract.optional(),
  returnKind: zTaxFilingReturnKind.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type TaxFilingReceiptListAsk = z.infer<typeof zTaxFilingReceiptListAsk>;

export const zTaxFilingReceiptRow = z.object({
  id: zId,
  legalEntityId: zId,
  period: zTaxFilingPeriodContract,
  returnKind: zTaxFilingReturnKind,
  fileId: zId,
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  fileName: z.string().min(1).max(255),
  contentType: zTaxFilingReceiptContentType,
  receiptNumber: z.string().max(120).nullable(),
  submittedOn: zIsoDateContract,
  supersedesReceiptId: zId.nullable(),
  supersededByReceiptId: zId.nullable(),
  recordedBy: zId,
  createdAt: z.string(),
});

export const zTaxFilingReceiptListOut = z.object({
  legalEntityId: zId,
  period: zTaxFilingPeriodContract.nullable(),
  filingStatus: zTaxFilingLifecycleState.nullable(),
  receipts: z.array(zTaxFilingReceiptRow),
});
export type TaxFilingReceiptListOut = z.infer<typeof zTaxFilingReceiptListOut>;

export const zTaxFilingReceiptDownloadAsk = z.object({
  receiptId: zId,
});
export type TaxFilingReceiptDownloadAsk = z.infer<typeof zTaxFilingReceiptDownloadAsk>;

export const zTaxFilingReceiptDownloadOut = z.object({
  receiptId: zId,
  fileName: z.string().min(1).max(255),
  contentType: zTaxFilingReceiptContentType,
  sizeBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  contentBase64: z.string().min(1),
});
export type TaxFilingReceiptDownloadOut = z.infer<typeof zTaxFilingReceiptDownloadOut>;

// Deterministic GNT (Giay nop tien vao NSNN) tax receipt auto-parse contract (Wave 7B-2A, #10904).
// Read-only: returns prefilled fields, confidence, and warnings for human verification; never auto-saves.
export const GNT_TAX_TYPE_VALUES = [
  'vat',
  'pit',
  'cit',
  'business_license',
  'late_interest',
  'other',
] as const;
export const zGntTaxType = z.enum(GNT_TAX_TYPE_VALUES);

export const zGntParseConfidence = z.enum(['high', 'medium', 'low']);

export const zGntSubcodeItem = z.object({
  subcode: z.string().max(20),
  taxType: zGntTaxType,
  taxTypeLabel: z.string().max(200),
  suggestedReturnKind: zTaxFilingReturnKind.nullable(),
  chapterCode: z.string().max(10).nullable(),
  taxPeriod: zTaxFilingPeriodContract.nullable(),
  amount: z.string().max(50),
  description: z.string().max(300).nullable(),
});

export const zGntReceiptParsed = z.object({
  recognized: z.boolean(),
  sourceFormat: z.enum(['xml', 'pdf_text']),
  receiptNumber: z.string().max(120).nullable(),
  paymentDate: zIsoDateContract.nullable(),
  amount: z.string().max(50).nullable(),
  currency: z.string().min(3).max(10),
  taxpayerTaxCode: z.string().max(20).nullable(),
  taxpayerName: z.string().max(200).nullable(),
  treasuryName: z.string().max(200).nullable(),
  bankName: z.string().max(200).nullable(),
  subcode: z.string().max(20).nullable(),
  taxType: zGntTaxType.nullable(),
  taxTypeLabel: z.string().max(200).nullable(),
  suggestedReturnKind: zTaxFilingReturnKind.nullable(),
  taxPeriod: zTaxFilingPeriodContract.nullable(),
  items: z.array(zGntSubcodeItem).max(100),
  confidence: zGntParseConfidence,
  warnings: z.array(z.string().max(500)).max(120),
});

export const zTaxFilingReceiptParseAsk = z.object({
  fileId: zId,
  legalEntityId: zId.optional(),
});
export type TaxFilingReceiptParseAsk = z.infer<typeof zTaxFilingReceiptParseAsk>;

export const zTaxFilingReceiptParseOut = z.object({
  legalEntityId: zId,
  fileId: zId,
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  fileName: z.string().min(1).max(255),
  contentType: zTaxFilingReceiptContentType,
  parsed: zGntReceiptParsed,
});
export type TaxFilingReceiptParseOut = z.infer<typeof zTaxFilingReceiptParseOut>;

export const MONTH_END_ACTION_KEY_VALUES = [
  'invoices_vat',
  'vat_ledger',
  'bank_cash_arap',
  'payroll_ledger',
  'stock_ledger',
  'cash_threshold_unusual',
  'cit_deductibility_provisional',
  'file_vat_return',
  'upload_filing_receipt',
  'lock_period',
] as const;
export const zMonthEndActionKey = z.enum(MONTH_END_ACTION_KEY_VALUES);

export const zFinanceMonthEndSummaryAsk = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type FinanceMonthEndSummaryAsk = z.infer<typeof zFinanceMonthEndSummaryAsk>;

export const zMonthEndTopAction = z.object({
  actionKey: zMonthEndActionKey,
  reason: z.string().max(220),
});

export const zFinanceMonthEndSummaryOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'quiet']),
  summary: z.string().max(600),
  topActions: z.array(zMonthEndTopAction).min(1).max(3),
  fallback: z.boolean(),
});
export type FinanceMonthEndSummaryOut = z.infer<typeof zFinanceMonthEndSummaryOut>;

// Wave 64c + Upgrade 2 (#8644): oRPC schemas for deterministic 7-pair cross-audit and Managerial P&L queries.
export const TAX_RISK_PAIR_KEY_VALUES = [
  'invoices_vat',
  'vat_ledger',
  'bank_cash_arap',
  'payroll_ledger',
  'stock_ledger',
  'cash_threshold_unusual',
  'cit_deductibility_provisional',
] as const;
export const zTaxRiskPairKey = z.enum(TAX_RISK_PAIR_KEY_VALUES);
export type TaxRiskPairKeyContract = z.infer<typeof zTaxRiskPairKey>;

export const TAX_RISK_SEVERITY_VALUES = ['high', 'medium', 'low'] as const;
export const zTaxRiskSeverity = z.enum(TAX_RISK_SEVERITY_VALUES);
export type TaxRiskSeverityContract = z.infer<typeof zTaxRiskSeverity>;

export const TAX_RISK_BAND_VALUES = ['low_risk', 'needs_review', 'high_risk', 'no_data'] as const;
export const zTaxRiskBand = z.enum(TAX_RISK_BAND_VALUES);
export type TaxRiskBandContract = z.infer<typeof zTaxRiskBand>;

export const TAX_RISK_PAIR_STATUS_VALUES = ['clean', 'finding', 'not_applicable'] as const;
export const zTaxRiskPairStatus = z.enum(TAX_RISK_PAIR_STATUS_VALUES);

export const TAX_RISK_EXPLANATION_DISPOSITION_VALUES = [
  'explained',
  'accepted_risk',
  'remediation_planned',
] as const;
export const zTaxRiskExplanationDisposition = z.enum(TAX_RISK_EXPLANATION_DISPOSITION_VALUES);
export type TaxRiskExplanationDispositionContract = z.infer<typeof zTaxRiskExplanationDisposition>;

export const TAX_RISK_EXPLANATION_STATE_VALUES = ['unexplained', 'explained', 'reopened'] as const;
export const zTaxRiskExplanationState = z.enum(TAX_RISK_EXPLANATION_STATE_VALUES);
export type TaxRiskExplanationStateContract = z.infer<typeof zTaxRiskExplanationState>;

export const zTaxRiskEvidenceSnapshot = z.object({
  code: z.string(),
  count: z.number().int().nonnegative(),
  amount: z.string().nullable(),
  metrics: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});
export type TaxRiskEvidenceSnapshotContract = z.infer<typeof zTaxRiskEvidenceSnapshot>;

export const zTaxRiskFinding = z.object({
  pair: zTaxRiskPairKey,
  code: z.string(),
  severity: zTaxRiskSeverity,
  hardBlocker: z.boolean(),
  count: z.number().int().nonnegative(),
  amount: z.string().nullable(),
  legalRefId: z.string().optional(),
  asOfDate: z.string().optional(),
  findingKey: z.string().optional(),
  explanationState: zTaxRiskExplanationState.optional(),
  latestDisposition: zTaxRiskExplanationDisposition.nullable().optional(),
  latestVersion: z.number().int().positive().nullable().optional(),
  latestRecordedAt: z.string().nullable().optional(),
  previousSnapshot: zTaxRiskEvidenceSnapshot.nullable().optional(),
  currentSnapshot: zTaxRiskEvidenceSnapshot.optional(),
  currentFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type TaxRiskFindingContract = z.infer<typeof zTaxRiskFinding>;

// Wave 7A-1A (#10814): Supplier Risk & 5M Split-Invoice Scanner + Ly PII-free summary contracts.
export const SUPPLIER_RISK_CODE_VALUES = [
  'split_5m_cluster',
  'round_service_undocumented',
  'deferred_5m_overdue_or_no_contract',
  'risky_seller_mst',
] as const;
export const zSupplierRiskCode = z.enum(SUPPLIER_RISK_CODE_VALUES);
export type SupplierRiskCodeContract = z.infer<typeof zSupplierRiskCode>;

export const zSupplierRiskFinding = z.object({
  code: zSupplierRiskCode,
  severity: zTaxRiskSeverity,
  legalRefId: z.string().min(1),
  asOfDate: zIsoDateContract,
  vatExposure: z.string(),
  citExposure: z.string(),
  totalExposure: z.string(),
  affectedDocumentIds: z.array(z.string()),
  sellerKey: z.string(),
  sellerTaxCode: z.string().nullable(),
  partyId: z.string().nullable(),
  remediationVi: z.string(),
  remediationEn: z.string(),
  metrics: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});
export type SupplierRiskFindingContract = z.infer<typeof zSupplierRiskFinding>;

export const zSupplierRiskScanSummary = z.object({
  totalFindings: z.number().int().nonnegative(),
  highCount: z.number().int().nonnegative(),
  mediumCount: z.number().int().nonnegative(),
  lowCount: z.number().int().nonnegative(),
  byCode: z.object({
    split_5m_cluster: z.number().int().nonnegative(),
    round_service_undocumented: z.number().int().nonnegative(),
    deferred_5m_overdue_or_no_contract: z.number().int().nonnegative(),
    risky_seller_mst: z.number().int().nonnegative(),
  }),
  totalVatExposure: z.string(),
  totalCitExposure: z.string(),
  totalExposure: z.string(),
  affectedDocumentCount: z.number().int().nonnegative(),
  scannedDocumentCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type SupplierRiskScanSummaryContract = z.infer<typeof zSupplierRiskScanSummary>;

export const zSupplierRiskScanAsk = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type SupplierRiskScanAsk = z.infer<typeof zSupplierRiskScanAsk>;

export const zUnverifiedSupplierMstWarning = z.object({
  code: z.literal('SUPPLIER_MST_STATUS_UNVERIFIED'),
  status: z.literal('missing_source'),
  documentId: z.string(),
  sellerTaxCode: z.string().nullable(),
});
export type UnverifiedSupplierMstWarningContract = z.infer<typeof zUnverifiedSupplierMstWarning>;

export const zSupplierRiskScanOut = z.object({
  asOfDate: zIsoDateContract,
  findings: z.array(zSupplierRiskFinding),
  summary: zSupplierRiskScanSummary,
  unverifiedMstWarnings: z.array(zUnverifiedSupplierMstWarning).optional(),
});
export type SupplierRiskScanOut = z.infer<typeof zSupplierRiskScanOut>;

export const zSupplierRiskSummaryAsk = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type SupplierRiskSummaryAsk = z.infer<typeof zSupplierRiskSummaryAsk>;

export const zSupplierRiskSummaryOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  summary: z.string().min(1).max(500),
  fallback: z.boolean(),
});
export type SupplierRiskSummaryOut = z.infer<typeof zSupplierRiskSummaryOut>;

export const zTaxRiskPairSummary = z.object({
  key: zTaxRiskPairKey,
  status: zTaxRiskPairStatus,
  highestSeverity: zTaxRiskSeverity.nullable(),
  findings: z.array(zTaxRiskFinding),
});
export type TaxRiskPairSummaryContract = z.infer<typeof zTaxRiskPairSummary>;

export const zTaxRiskAuditAsk = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
});
export type TaxRiskAuditAsk = z.infer<typeof zTaxRiskAuditAsk>;

export const DECREE_441_FINDING_CODE_VALUES = [
  'cit_decree441_cash_purchase_review',
  'cit_decree441_cash_payroll_review',
] as const;
export const zDecree441FindingCode = z.enum(DECREE_441_FINDING_CODE_VALUES);
export type Decree441FindingCodeContract = z.infer<typeof zDecree441FindingCode>;

export const DECREE_441_CATEGORY_VALUES = [
  'agricultural_or_01_tndn_cash_purchase',
  'difficult_area_cash_payroll_bonus',
] as const;
export const zDecree441Category = z.enum(DECREE_441_CATEGORY_VALUES);
export type Decree441CategoryContract = z.infer<typeof zDecree441Category>;

export const DECREE_441_TRIGGER_REASON_VALUES = [
  'single',
  'same_day_total',
  'cash_payroll_bonus',
] as const;
export const zDecree441TriggerReason = z.enum(DECREE_441_TRIGGER_REASON_VALUES);
export type Decree441TriggerReasonContract = z.infer<typeof zDecree441TriggerReason>;

export const zTaxRiskDecree441Candidate = z.object({
  id: z.string().min(1),
  findingCode: zDecree441FindingCode,
  sourceKind: z.enum(['cash_voucher', 'purchase_document']),
  reference: z.string(),
  transactionDate: zIsoDateContract,
  counterparty: z.string().nullable(),
  amount: z.string(),
  groupDayTotal: z.string(),
  category: zDecree441Category,
  triggerReason: zDecree441TriggerReason,
  legalRefId: z.string().min(1),
});
export type TaxRiskDecree441CandidateContract = z.infer<typeof zTaxRiskDecree441Candidate>;

export const zTaxRiskDecree441ScanStatus = z.object({
  vouchersScanned: z.number().int().nonnegative(),
  purchaseDocumentsScanned: z.number().int().nonnegative(),
  vouchersTruncated: z.boolean(),
  purchaseDocumentsTruncated: z.boolean(),
  truncated: z.boolean(),
});
export type TaxRiskDecree441ScanStatusContract = z.infer<typeof zTaxRiskDecree441ScanStatus>;

// The end of the 8% VAT rate (#14427): sales invoices a person should check, never a conclusion about them.
export const VAT_CUT_FINDING_CODE_VALUES = [
  'vat_cut_late_spike',
  'vat_cut_rate_after_end',
  'vat_cut_timing_mismatch',
  'vat_cut_missing_evidence',
] as const;
export const zVatCutFindingCode = z.enum(VAT_CUT_FINDING_CODE_VALUES);
export type VatCutFindingCodeContract = z.infer<typeof zVatCutFindingCode>;

export const zTaxRiskVatCutInvoice = z.object({
  id: zId,
  findingCode: zVatCutFindingCode.exclude(['vat_cut_late_spike']),
  reference: z.string(),
  invoiceDate: zIsoDateContract,
  relatedDate: zIsoDateContract.nullable(),
  counterparty: z.string().nullable(),
  amount: z.string(),
});
export type TaxRiskVatCutInvoiceContract = z.infer<typeof zTaxRiskVatCutInvoice>;

export const zTaxRiskVatCutTransition = z.object({
  stage: z.enum(['before', 'after', 'later']),
  endDate: zIsoDateContract,
  // The late half of the last month next to the same half of the months before it (averages).
  spike: z
    .object({
      lateCount: z.number().int().nonnegative(),
      lateValue: z.string(),
      baselineMonths: z.number().int().positive(),
      baselineCount: z.string(),
      baselineValue: z.string(),
    })
    .nullable(),
  // The largest invoices of each finding; the finding's count covers all of them.
  invoices: z.array(zTaxRiskVatCutInvoice),
  truncated: z.boolean(),
});
export type TaxRiskVatCutTransitionContract = z.infer<typeof zTaxRiskVatCutTransition>;

export const zTaxRiskAuditOut = z.object({
  month: zMonth,
  legalEntityId: zId,
  regime: z.enum(['tt133', 'tt99']),
  hasData: z.boolean().optional(),
  score: z.number().int().min(0).max(100),
  riskBand: zTaxRiskBand,
  counts: z.object({
    high: z.number().int().nonnegative(),
    medium: z.number().int().nonnegative(),
    low: z.number().int().nonnegative(),
    hardBlockers: z.number().int().nonnegative(),
  }),
  pairs: z.array(zTaxRiskPairSummary),
  findings: z.array(zTaxRiskFinding),
  supplierRisk: zSupplierRiskScanOut.optional(),
  decree441Candidates: z.array(zTaxRiskDecree441Candidate).optional(),
  decree441Truncated: z.boolean().optional(),
  decree441Scan: zTaxRiskDecree441ScanStatus.optional(),
  vatCutTransition: zTaxRiskVatCutTransition.optional(),
  explainedCount: z.number().int().nonnegative().optional(),
  reopenedCount: z.number().int().nonnegative().optional(),
});
export type TaxRiskAuditOut = z.infer<typeof zTaxRiskAuditOut>;

// Upgrade 2 RISK-2 (#8645; Refs #8572): append-only versioned tax risk explanations.
export const zTaxRiskExplanationRecordAsk = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
  findingKey: z.string().trim().min(1).max(160),
  disposition: zTaxRiskExplanationDisposition,
  explanation: z.string().trim().min(1).max(2000),
  attachmentFileId: zId.optional().nullable(),
});
export type TaxRiskExplanationRecordAsk = z.infer<typeof zTaxRiskExplanationRecordAsk>;

export const zTaxRiskExplanationRecordOut = z.object({
  id: zId,
  legalEntityId: zId,
  period: zMonth,
  findingKey: z.string().min(1).max(160),
  findingCode: z.string().min(1).max(80),
  version: z.number().int().positive(),
  supersedesId: zId.nullable(),
  disposition: zTaxRiskExplanationDisposition,
  evidenceFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  evidenceSnapshot: zTaxRiskEvidenceSnapshot,
  explanation: z.string().min(1).max(2000),
  attachmentFileId: zId.nullable(),
  recordedBy: zId,
  createdAt: z.string(),
});
export type TaxRiskExplanationRecordOut = z.infer<typeof zTaxRiskExplanationRecordOut>;

export const zTaxRiskExplanationHistoryAsk = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
  findingKey: z.string().trim().min(1).max(160),
});
export type TaxRiskExplanationHistoryAsk = z.infer<typeof zTaxRiskExplanationHistoryAsk>;

export const zTaxRiskExplanationHistoryItem = zTaxRiskExplanationRecordOut.extend({
  recordedByName: z.string().nullable(),
});
export type TaxRiskExplanationHistoryItemContract = z.infer<typeof zTaxRiskExplanationHistoryItem>;

export const zTaxRiskExplanationHistoryOut = z.object({
  legalEntityId: zId,
  period: zMonth,
  findingKey: z.string().min(1).max(160),
  items: z.array(zTaxRiskExplanationHistoryItem),
});
export type TaxRiskExplanationHistoryOut = z.infer<typeof zTaxRiskExplanationHistoryOut>;

// Upgrade 2 RISK-3 (#8646; Refs #8572): Ly in-screen tax-risk explanation drafter & checklist (no chat, deterministic fallback).
export const zTaxRiskExplanationDraftAsk = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
  findingKey: z.string().trim().min(1).max(160),
  lang: z.enum(['vi', 'en']).optional(),
});
export type TaxRiskExplanationDraftAsk = z.infer<typeof zTaxRiskExplanationDraftAsk>;

export const zTaxRiskExplanationDraftOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  draft: z.string().min(1).max(1200),
  checklist: z.array(z.string().min(1).max(220)).min(2).max(4),
  fallback: z.boolean(),
});
export type TaxRiskExplanationDraftOut = z.infer<typeof zTaxRiskExplanationDraftOut>;

export const MANAGERIAL_PNL_CHANNEL_VALUES = ['shopee', 'tiktok', 'lazada', 'direct', 'unattributed'] as const;
export const zManagerialPnlChannel = z.enum(MANAGERIAL_PNL_CHANNEL_VALUES);
export type ManagerialPnlChannelContract = z.infer<typeof zManagerialPnlChannel>;

export const zManagerialPnlAsk = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  topLimit: z.number().int().min(5).max(25).optional(),
});
export type ManagerialPnlAsk = z.infer<typeof zManagerialPnlAsk>;

export const zManagerialPnlSummary = z.object({
  grossRevenue: z.string(),
  revenueDeductions: z.string(),
  netRevenue: z.string(),
  cogs: z.string(),
  grossProfit: z.string(),
  grossMarginPct: z.string().nullable(),
  sellingExpenses: z.string(),
  adminExpenses: z.string(),
  operatingExpenses: z.string(),
  operatingContribution: z.string(),
  operatingContributionLabel: z.string(),
  operatingContributionMarginPct: z.string().nullable(),
});

export const zManagerialPnlComparison = z.object({
  previousNetRevenue: z.string(),
  netRevenueDelta: z.string(),
  netRevenueChangePct: z.string().nullable(),
  previousGrossMarginPct: z.string().nullable(),
  grossMarginDeltaBps: z.string().nullable(),
  previousOperatingContribution: z.string(),
  operatingContributionDelta: z.string(),
});

export const zManagerialPnlChannelRow = z.object({
  channel: zManagerialPnlChannel,
  netRevenue: z.string(),
  cogs: z.string(),
  grossProfit: z.string(),
  grossMarginPct: z.string().nullable(),
  platformFees: z.string(),
  contributionAfterFees: z.string(),
  revenueSharePct: z.string().nullable(),
});
export type ManagerialPnlChannelRow = z.infer<typeof zManagerialPnlChannelRow>;

export const zManagerialPnlSkuRow = z.object({
  itemId: z.string().nullable(),
  skuCode: z.string().nullable(),
  itemName: z.string(),
  kind: z.enum(['item', 'other_items', 'unattributed']),
  netRevenue: z.string(),
  cogs: z.string(),
  grossProfit: z.string(),
  grossMarginPct: z.string().nullable(),
  revenueSharePct: z.string().nullable(),
});
export type ManagerialPnlSkuRow = z.infer<typeof zManagerialPnlSkuRow>;

export const zManagerialPnlCustomerRow = z.object({
  partyId: z.string().nullable(),
  customerName: z.string(),
  kind: z.enum(['customer', 'other_customers', 'unattributed']),
  netRevenue: z.string(),
  cogs: z.string(),
  grossProfit: z.string(),
  grossMarginPct: z.string().nullable(),
  revenueSharePct: z.string().nullable(),
});
export type ManagerialPnlCustomerRow = z.infer<typeof zManagerialPnlCustomerRow>;

export const zManagerialPnlOut = z.object({
  month: zMonth,
  legalEntityId: zId,
  regime: z.enum(['tt133', 'tt99']),
  stockClosePending: z.boolean(),
  summary: zManagerialPnlSummary,
  comparison: zManagerialPnlComparison.nullable(),
  byChannel: z.array(zManagerialPnlChannelRow),
  bySku: z.array(zManagerialPnlSkuRow),
  byCustomer: z.array(zManagerialPnlCustomerRow),
  skuOverflowCount: z.number().int().nonnegative().optional(),
  customerOverflowCount: z.number().int().nonnegative().optional(),
});
export type ManagerialPnlOut = z.infer<typeof zManagerialPnlOut>;

// Upgrade 3 BRIEF-1 (#8732; Refs #8572): 1-Page Owner Tax Confirmation Brief (auto-invalidating R2/R3 sign-off)
// and Month-End Open-Item Carry-Forward.
export const OWNER_TAX_BRIEF_CONFIRMATION_STATUS_VALUES = ['unconfirmed', 'confirmed', 'invalidated'] as const;
export const zOwnerTaxBriefConfirmationStatus = z.enum(OWNER_TAX_BRIEF_CONFIRMATION_STATUS_VALUES);

export const OWNER_TAX_BRIEF_RISK_LEVEL_VALUES = ['R2', 'R3'] as const;
export const zOwnerTaxBriefRiskLevel = z.enum(OWNER_TAX_BRIEF_RISK_LEVEL_VALUES);

export const zOwnerTaxBriefAsk = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
});
export type OwnerTaxBriefAsk = z.infer<typeof zOwnerTaxBriefAsk>;

export const zOwnerTaxBriefOut = z.object({
  period: zMonth,
  legalEntityId: zId,
  entityKind: z.enum(['company', 'household']),
  regime: z.enum(['tt133', 'tt99']),
  vat: z.object({
    taxableBase: z.string().nullable().optional(),
    outputVat: z.string(),
    inputVat: z.string(),
    carriedIn: z.string(),
    deductible: z.string(),
    ledger3331Balance: z.string(),
    ledger133Balance: z.string(),
    payable: z.string(),
  }),
  cit: z.object({
    householdExempt: z.boolean(),
    tt58PercentageMethod: z.literal(true).optional(),
    quarter: z.string().nullable(),
    ratePercent: z.string().nullable(),
    taxableBase: z.string().nullable().optional(),
    estimatedQuarter: z.string(),
    ledger3334Balance: z.string(),
    payable: z.string(),
  }),
  pit: z.object({
    ledger3335Balance: z.string(),
    payable: z.string(),
  }),
  fct: z.object({
    ledger33382Balance: z.string(),
    payable: z.string(),
  }),
  totalTaxPayable: z.string(),
  risk: z.object({
    score: z.number().int().min(0).max(100),
    riskBand: zTaxRiskBand,
    hardBlockers: z.number().int().nonnegative(),
    highCount: z.number().int().nonnegative(),
    mediumCount: z.number().int().nonnegative(),
    lowCount: z.number().int().nonnegative(),
    requiredRiskLevel: zOwnerTaxBriefRiskLevel,
  }),
  ledgerFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  ledgerEntriesFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  briefSha256: z.string().regex(/^[0-9a-f]{64}$/),
  confirmationStatus: zOwnerTaxBriefConfirmationStatus,
  invalidatedReason: z.enum(['new_entries_posted', 'filing_receipts_changed', 'brief_changed']).nullable(),
  latestConfirmation: z
    .object({
      id: zId,
      confirmedBy: zId,
      confirmedByName: z.string().nullable(),
      confirmedAt: z.string(),
      riskLevel: zOwnerTaxBriefRiskLevel,
      ledgerFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      briefSha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .nullable(),
});
export type OwnerTaxBriefOut = z.infer<typeof zOwnerTaxBriefOut>;

export const zOwnerTaxBriefConfirmAsk = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
  ledgerFingerprint: z.string().trim().toLowerCase().regex(/^[0-9a-f]{64}$/),
  briefSha256: z.string().trim().toLowerCase().regex(/^[0-9a-f]{64}$/),
});
export type OwnerTaxBriefConfirmAsk = z.infer<typeof zOwnerTaxBriefConfirmAsk>;

export const zOwnerTaxBriefConfirmOut = z.object({
  id: zId,
  legalEntityId: zId,
  period: zMonth,
  ledgerFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  briefSha256: z.string().regex(/^[0-9a-f]{64}$/),
  riskLevel: zOwnerTaxBriefRiskLevel,
  confirmedBy: zId,
  confirmedAt: z.string(),
  confirmationStatus: z.literal('confirmed'),
});
export type OwnerTaxBriefConfirmOut = z.infer<typeof zOwnerTaxBriefConfirmOut>;

// Upgrade 3 BRIEF-3 (#8734; Refs #8572): Ly in-screen Owner Tax Confirmation Brief readiness note
// (PII-free booleans/bands/counts only, <= 350 chars, deterministic AI-off fallback, zero chat).
export const zOwnerTaxBriefNoteAsk = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type OwnerTaxBriefNoteAsk = z.infer<typeof zOwnerTaxBriefNoteAsk>;

export const zOwnerTaxBriefNoteOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  note: z.string().min(1).max(350),
  fallback: z.boolean(),
});
export type OwnerTaxBriefNoteOut = z.infer<typeof zOwnerTaxBriefNoteOut>;

export const CARRY_FORWARD_ITEM_KIND_VALUES = ['missing_invoice', 'unresolved_finding', 'unlinked_bank_line'] as const;
export const zCarryForwardItemKind = z.enum(CARRY_FORWARD_ITEM_KIND_VALUES);

export const CARRY_FORWARD_STATUS_VALUES = ['open', 'resolved', 'dismissed'] as const;
export const zCarryForwardStatus = z.enum(CARRY_FORWARD_STATUS_VALUES);

export const zCarryForwardListAsk = z.object({
  toMonth: zMonth,
  legalEntityId: zId.optional(),
  status: zCarryForwardStatus.optional(),
  after: zId.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type CarryForwardListAsk = z.infer<typeof zCarryForwardListAsk>;

export const zCarryForwardItem = z.object({
  id: zId,
  legalEntityId: zId,
  fromMonth: zMonth,
  toMonth: zMonth,
  itemKind: zCarryForwardItemKind,
  sourceRef: z.string().min(1).max(160),
  summaryCode: z.string().min(1).max(80),
  metadata: z.record(z.string(), z.unknown()),
  status: zCarryForwardStatus,
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  resolvedBy: zId.nullable(),
  resolvedByName: z.string().nullable(),
});
export type CarryForwardItemContract = z.infer<typeof zCarryForwardItem>;

export const zCarryForwardListOut = z.object({
  legalEntityId: zId,
  toMonth: zMonth,
  counts: z.object({
    open: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    dismissed: z.number().int().nonnegative(),
  }),
  items: z.array(zCarryForwardItem),
  truncated: z.boolean(),
  nextCursor: zId.nullable(),
});
export type CarryForwardListOut = z.infer<typeof zCarryForwardListOut>;

export const zCarryForwardResolveAsk = z.object({
  id: zId,
  legalEntityId: zId.optional(),
  status: z.enum(['resolved', 'dismissed']).optional(),
});
export type CarryForwardResolveAsk = z.infer<typeof zCarryForwardResolveAsk>;

export const zCarryForwardResolveOut = z.object({
  id: zId,
  legalEntityId: zId,
  fromMonth: zMonth,
  toMonth: zMonth,
  itemKind: zCarryForwardItemKind,
  sourceRef: z.string().min(1).max(160),
  summaryCode: z.string().min(1).max(80),
  status: z.enum(['resolved', 'dismissed']),
  resolvedAt: z.string(),
  resolvedBy: zId,
});
export type CarryForwardResolveOut = z.infer<typeof zCarryForwardResolveOut>;
