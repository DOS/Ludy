// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for Universal Multi-File Intake Dropzone, 3-Tier Classifier & Slide-Over XML Preview Drawer
// (Wave 66a, issue #7989, Refs #7895).
import { z } from 'zod';
import { zDocumentDirection, zId, zPeriodMonth } from './schemas.ts';

export const zIntakeBatchStatus = z.enum(['open', 'completed', 'archived']);
export type IntakeBatchStatusContract = z.infer<typeof zIntakeBatchStatus>;

export const zIntakeRuleMatchKind = z.enum(['tax_code', 'filename_keyword', 'header_keyword']);
export type IntakeRuleMatchKindContract = z.infer<typeof zIntakeRuleMatchKind>;

export const zIntakeRuleTargetKind = z.enum([
  'purchase_invoice',
  'sale_invoice',
  'bank_statement',
  'cash_voucher',
  'portal_list',
  'supporting_doc',
]);
export type IntakeRuleTargetKindContract = z.infer<typeof zIntakeRuleTargetKind>;

export const zIntakeItemTargetKind = z.enum([
  'purchase_invoice',
  'sale_invoice',
  'bank_statement',
  'cash_voucher',
  'portal_list',
  'supporting_doc',
  'unknown',
]);
export type IntakeItemTargetKindContract = z.infer<typeof zIntakeItemTargetKind>;

export const zIntakeItemStatus = z.enum(['pending', 'classified', 'approved', 'routed', 'rejected', 'failed']);
export type IntakeItemStatusContract = z.infer<typeof zIntakeItemStatus>;

export const zIntakeConfidenceTier = z.enum(['high', 'medium', 'low']);
export type IntakeConfidenceTierContract = z.infer<typeof zIntakeConfidenceTier>;

export const zIntakeClassifierTier = z.enum(['tier1_deterministic', 'tier1_5_memory', 'tier2_ai', 'manual']);
export type IntakeClassifierTierContract = z.infer<typeof zIntakeClassifierTier>;

export const zIntakeExtractedPreview = z.object({
  kind: z.enum(['einvoice_xml', 'portal_list', 'bank_statement', 'invoice_pdf', 'other']).optional(),
  series: z.string().max(64).optional(),
  number: z.string().max(64).optional(),
  issueDate: z.string().max(32).optional(),
  currency: z.string().max(16).optional(),
  taxAuthorityCode: z.string().max(128).optional(),
  sellerName: z.string().max(500).optional(),
  sellerTaxCode: z.string().max(32).optional(),
  buyerName: z.string().max(500).optional(),
  buyerTaxCode: z.string().max(32).optional(),
  subtotal: z.string().max(40).optional(),
  vatAmount: z.string().max(40).optional(),
  total: z.string().max(40).optional(),
  signatureVerified: z.boolean().optional(),
  bankTemplate: z.string().max(120).optional(),
  portalDirection: zDocumentDirection.optional(),
  lookupHintsCount: z.number().int().min(0).max(50).optional(),
  accountingPeriod: zPeriodMonth.optional(),
  detectedPeriods: z.array(zPeriodMonth).max(24).optional(),
  mismatchedPeriods: z.array(zPeriodMonth).max(24).optional(),
});
export type IntakeExtractedPreviewContract = z.infer<typeof zIntakeExtractedPreview>;

export const zIntakeBatch = z.object({
  id: zId,
  legalEntityId: zId,
  status: zIntakeBatchStatus,
  label: z.string().nullable(),
  createdBy: zId.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type IntakeBatchContract = z.infer<typeof zIntakeBatch>;

export const zIntakeItem = z.object({
  id: zId,
  batchId: zId,
  legalEntityId: zId,
  fileId: zId,
  filename: z.string(),
  contentType: z.string(),
  status: zIntakeItemStatus,
  targetKind: zIntakeItemTargetKind,
  direction: zDocumentDirection.nullable(),
  confidenceTier: zIntakeConfidenceTier,
  classifierTier: zIntakeClassifierTier,
  reason: z.string().nullable(),
  warnings: z.array(z.string()),
  extractedPreview: zIntakeExtractedPreview.nullable(),
  matchedRuleId: zId.nullable(),
  routedCommand: z.string().nullable(),
  routedEntityId: zId.nullable(),
  cleanHighConfidence: z.boolean(),
  reclassifiedBy: zId.nullable(),
  reclassifiedAt: z.string().nullable(),
  approvedBy: zId.nullable(),
  approvedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type IntakeItemContract = z.infer<typeof zIntakeItem>;

export const zIntakeBatchDetail = z.object({
  batch: zIntakeBatch,
  items: z.array(zIntakeItem),
  cleanHighCount: z.number().int().min(0),
});
export type IntakeBatchDetailContract = z.infer<typeof zIntakeBatchDetail>;

export const zIntakeRule = z.object({
  id: zId,
  legalEntityId: zId,
  matchKind: zIntakeRuleMatchKind,
  matchText: z.string(),
  targetKind: zIntakeRuleTargetKind,
  direction: zDocumentDirection.nullable(),
  confirmedBy: zId,
  confirmedAt: z.string(),
  sourceItemId: zId.nullable(),
});
export type IntakeRuleContract = z.infer<typeof zIntakeRule>;

export const zIntakeBatchCreateInput = z.object({
  label: z.string().trim().max(200).optional(),
  legalEntityId: zId.optional(),
});

export const zIntakeItemAddInput = z.object({
  batchId: zId,
  fileId: zId,
  extractedHeaders: z.array(z.string().max(120)).max(30).optional(),
  extractedSnippet: z.string().max(4000).optional(),
  extractedTaxCodes: z.array(z.string().max(32)).max(20).optional(),
  extractedPreview: zIntakeExtractedPreview.optional(),
  accountingPeriod: zPeriodMonth.optional(),
  language: z.enum(['vi', 'en']).optional(),
});

export const zIntakeItemAddOutput = z.object({
  item: zIntakeItem,
  aiStatus: z.enum(['not_needed', 'ok', 'off', 'budget_exceeded', 'failed']),
});

export const zIntakeReclassifyInput = z.object({
  itemId: zId,
  targetKind: zIntakeRuleTargetKind,
  direction: zDocumentDirection.nullable().optional(),
  reason: z.string().trim().max(300).optional(),
  teachRule: z
    .object({
      matchKind: zIntakeRuleMatchKind,
      matchText: z.string().trim().min(1).max(200),
    })
    .optional(),
});

export const zIntakeReclassifyOutput = z.object({
  item: zIntakeItem,
  learnedRuleId: zId.nullable(),
});

export const zIntakeMovePeriodInput = z.object({
  itemId: zId,
  targetPeriod: zPeriodMonth,
  reason: z.string().trim().max(300).optional(),
});
export type IntakeMovePeriodInputContract = z.infer<typeof zIntakeMovePeriodInput>;

export const zIntakeMovePeriodOutput = z.object({
  item: zIntakeItem,
  fromPeriod: zPeriodMonth.nullable(),
  toPeriod: zPeriodMonth,
  clearedWarnings: z.array(z.string()),
});
export type IntakeMovePeriodOutputContract = z.infer<typeof zIntakeMovePeriodOutput>;

export const zIntakeBatchSpotCheck = z.object({
  sampleItemIds: z.array(zId).min(1).max(100),
  verifiedItemIds: z.array(zId).min(1).max(100),
  sampleRate: z
    .string()
    .regex(/^(?:0\.\d{1,4}|1(?:\.0{1,4})?)$/, 'decimal rate string in (0, 1]')
    .refine((v) => /[1-9]/.test(v), 'decimal rate string in (0, 1]'),
  totalBatchCount: z.number().int().min(1).max(100),
});
export type IntakeBatchSpotCheckContract = z.infer<typeof zIntakeBatchSpotCheck>;

export const zIntakeApproveBatchInput = z
  .object({
    batchId: zId,
    itemIds: z.array(zId).min(1).max(100).optional(),
    spotCheck: zIntakeBatchSpotCheck.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.spotCheck && (!val.itemIds || val.itemIds.length === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['itemIds'],
        message: 'itemIds must be provided when spotCheck metadata is supplied so the approved set is pinned',
      });
    }
  });
export type IntakeApproveBatchInputContract = z.infer<typeof zIntakeApproveBatchInput>;

export const zIntakeApproveBatchOutput = z.object({
  batchId: zId,
  approvedIds: z.array(zId),
  routedCommands: z.record(z.string(), z.string()),
  batchCompleted: z.boolean(),
});

// ND123 purchase discount & return adjustment original-document matcher (Wave 68d, Refs #8068).
export const zInvoiceAdjustmentKind = z.enum([
  'trade_discount',
  'return_decrease',
  'adjustment_decrease',
  'adjustment_increase',
  'replacement',
]);
export type InvoiceAdjustmentKindContract = z.infer<typeof zInvoiceAdjustmentKind>;

export const zInvoiceAdjustmentMatchInput = z.object({
  legalEntityId: zId.optional(),
  relatedSeries: z.string().trim().max(40).optional(),
  relatedNumber: z.string().trim().min(1).max(40),
  sellerTaxCode: z.string().trim().max(32).optional(),
  adjustmentKind: zInvoiceAdjustmentKind,
  netSubtotal: z.string().trim().max(32).optional(),
  netVat: z.string().trim().max(32).optional(),
  netTotal: z.string().trim().max(32).optional(),
});
export type InvoiceAdjustmentMatchInputContract = z.infer<typeof zInvoiceAdjustmentMatchInput>;

export const zInvoiceAdjustmentMatchCandidate = z.object({
  documentId: zId,
  direction: zDocumentDirection,
  invoiceSeries: z.string(),
  invoiceNumber: z.string(),
  invoiceDate: z.string(),
  counterpartyName: z.string(),
  totalAmount: z.string(),
  status: z.enum(['posted', 'voided']),
});
export type InvoiceAdjustmentMatchCandidateContract = z.infer<typeof zInvoiceAdjustmentMatchCandidate>;

export const zInvoiceAdjustmentMatchOutput = z.object({
  matchStatus: z.enum(['matched', 'ambiguous', 'not_found']),
  candidates: z.array(zInvoiceAdjustmentMatchCandidate),
  recommendedActionVi: z.string(),
});
export type InvoiceAdjustmentMatchOutputContract = z.infer<typeof zInvoiceAdjustmentMatchOutput>;

// Ly AI Quality & Efficiency Metrics summary (Wave 68c, Issue #8067).
export const zAiEfficiencyWindowDays = z.union([z.literal(30), z.literal(60), z.literal(90)]);
export type AiEfficiencyWindowDaysContract = z.infer<typeof zAiEfficiencyWindowDays>;

export const zIntakeEfficiencySummaryInput = z.object({
  legalEntityId: zId.optional(),
  windowDays: zAiEfficiencyWindowDays.optional(),
});

export const zIntakeEfficiencySummary = z.object({
  legalEntityId: zId,
  windowDays: zAiEfficiencyWindowDays,
  totalItems: z.number().int().min(0),
  approvedCount: z.number().int().min(0),
  straightThroughCount: z.number().int().min(0),
  straightThroughRatePct: z.number().min(0).max(100).nullable(),
  zeroAiCount: z.number().int().min(0),
  zeroAiHitRatePct: z.number().min(0).max(100).nullable(),
  tier2AiCount: z.number().int().min(0),
  medianTriageSeconds: z.number().int().min(0).nullable(),
  estimatedMinutesSaved: z.number().int().min(0),
  learnedRulesCount: z.number().int().min(0),
  truncated: z.boolean(),
});
export type IntakeEfficiencySummaryContract = z.infer<typeof zIntakeEfficiencySummary>;
