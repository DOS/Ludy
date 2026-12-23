// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 37C Slice 3 (#11969): Metered @Vy (gm) Warranty Coverage, Dispatch &
// Out-of-Warranty Quote Advisor contract schemas.
// Strict closed enums, decimal-string money and quantities, tainted=true, humanApprovalRequired=true.
import { z } from 'zod';
import { zProjectWarrantyCurrency } from './projects-snags-warranty.ts';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_WARRANTY_ADVISOR_WARRANTIES_SCAN_MAX = 50;
export const PROJECT_WARRANTY_ADVISOR_MEMBERS_SCAN_MAX = 20;
export const PROJECT_WARRANTY_ADVISOR_SUBCONTRACTORS_SCAN_MAX = 20;
export const PROJECT_WARRANTY_ADVISOR_DISPATCH_MAX = 5;
export const PROJECT_WARRANTY_ADVISOR_QUOTE_LINES_MAX = 6;
export const PROJECT_WARRANTY_ADVISOR_HIGHLIGHTS_MAX = 5;

export const PROJECT_WARRANTY_ADVISOR_VERDICTS = [
  'in_warranty',
  'out_of_warranty',
  'needs_inspection',
] as const;
export type ProjectWarrantyAdvisorVerdict = (typeof PROJECT_WARRANTY_ADVISOR_VERDICTS)[number];
export const zProjectWarrantyAdvisorVerdict = z.enum(PROJECT_WARRANTY_ADVISOR_VERDICTS);

export const PROJECT_WARRANTY_ADVISOR_DISPATCH_KINDS = ['member', 'subcontractor'] as const;
export type ProjectWarrantyAdvisorDispatchKind =
  (typeof PROJECT_WARRANTY_ADVISOR_DISPATCH_KINDS)[number];
export const zProjectWarrantyAdvisorDispatchKind = z.enum(
  PROJECT_WARRANTY_ADVISOR_DISPATCH_KINDS,
);

export const PROJECT_WARRANTY_ADVISOR_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectWarrantyAdvisorPriority =
  (typeof PROJECT_WARRANTY_ADVISOR_PRIORITIES)[number];
export const zProjectWarrantyAdvisorPriority = z.enum(PROJECT_WARRANTY_ADVISOR_PRIORITIES);

export const PROJECT_WARRANTY_ADVISOR_FLAG_CODES = [
  'WITHIN_WARRANTY_WINDOW',
  'WARRANTY_EXPIRED',
  'WARRANTY_VOIDED_OR_CLOSED',
  'NO_ACTIVE_WARRANTY',
  'OUT_OF_SCOPE_SIGNAL',
  'SLA_BREACHED',
  'CRITICAL_DEFECT',
  'PORTAL_TAINTED_DEFECT',
] as const;
export type ProjectWarrantyAdvisorFlagCode =
  (typeof PROJECT_WARRANTY_ADVISOR_FLAG_CODES)[number];
export const zProjectWarrantyAdvisorFlagCode = z.enum(PROJECT_WARRANTY_ADVISOR_FLAG_CODES);

export const PROJECT_WARRANTY_ADVISOR_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectWarrantyAdvisorAiState =
  (typeof PROJECT_WARRANTY_ADVISOR_AI_STATES)[number];
export const zProjectWarrantyAdvisorAiState = z.enum(PROJECT_WARRANTY_ADVISOR_AI_STATES);

export const PROJECT_WARRANTY_ADVISOR_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectWarrantyAdvisorFallbackReason =
  (typeof PROJECT_WARRANTY_ADVISOR_FALLBACK_REASONS)[number];
export const zProjectWarrantyAdvisorFallbackReason = z.enum(
  PROJECT_WARRANTY_ADVISOR_FALLBACK_REASONS,
);

const DECIMAL_NONNEG_RE = /^\d{1,14}(?:\.\d{1,4})?$/;
const DECIMAL_POS_QTY_RE = /^(?:0*[1-9]\d{0,9}(?:\.\d{1,4})?|0+\.(?:0*[1-9]\d{0,3}))$/;

export const zProjectWarrantyAdvisorDecimalNonNeg = z
  .string()
  .regex(DECIMAL_NONNEG_RE, 'Amount must be a non-negative decimal string');

export const zProjectWarrantyAdvisorQuantity = z
  .string()
  .regex(DECIMAL_POS_QTY_RE, 'Quantity must be a positive decimal string');

export const zProjectWarrantyAdvisorInput = z.strictObject({
  projectId: zId,
  snagId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectWarrantyAdvisorInput = z.input<typeof zProjectWarrantyAdvisorInput>;

export const zProjectWarrantyAdvisorDispatchRecommendation = z.strictObject({
  kind: zProjectWarrantyAdvisorDispatchKind,
  targetId: zId,
  label: z.string().min(1).max(160),
  vendorName: z.string().min(1).max(160).optional(),
  rationale: z.string().min(1).max(260),
  priority: zProjectWarrantyAdvisorPriority,
});
export type ProjectWarrantyAdvisorDispatchRecommendation = z.infer<
  typeof zProjectWarrantyAdvisorDispatchRecommendation
>;

export const zProjectWarrantyAdvisorQuoteLine = z.strictObject({
  description: z.string().min(1).max(200),
  unit: z.string().min(1).max(40),
  quantity: zProjectWarrantyAdvisorQuantity,
  estimatedUnitPrice: zProjectWarrantyAdvisorDecimalNonNeg,
  estimatedTotal: zProjectWarrantyAdvisorDecimalNonNeg,
  rationale: z.string().min(1).max(260),
});
export type ProjectWarrantyAdvisorQuoteLine = z.infer<
  typeof zProjectWarrantyAdvisorQuoteLine
>;

export const zProjectWarrantyAdvisorResult = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  snagId: zId,
  snagCode: z.string().max(32),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  mode: z.enum(['ai', 'deterministic']),
  aiState: zProjectWarrantyAdvisorAiState,
  fallbackReason: zProjectWarrantyAdvisorFallbackReason.optional(),
  agent: z.literal('gm'),
  operation: z.literal('projects.warranty_advisor'),
  coverageVerdict: zProjectWarrantyAdvisorVerdict,
  coverageRationale: z.string().min(1).max(500),
  matchedWarrantyId: zId.nullable(),
  matchedWarrantyCode: z.string().max(32).nullable(),
  dispatchRecommendations: z
    .array(zProjectWarrantyAdvisorDispatchRecommendation)
    .max(PROJECT_WARRANTY_ADVISOR_DISPATCH_MAX),
  clientReplyDraft: z.string().min(1).max(900),
  outOfWarrantyQuoteLines: z
    .array(zProjectWarrantyAdvisorQuoteLine)
    .max(PROJECT_WARRANTY_ADVISOR_QUOTE_LINES_MAX),
  currency: zProjectWarrantyCurrency,
  verifiedFlagCodes: z.array(zProjectWarrantyAdvisorFlagCode),
  highlights: z.array(z.string().min(1).max(260)).max(PROJECT_WARRANTY_ADVISOR_HIGHLIGHTS_MAX),
  notice: z.string().max(360).nullable(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectWarrantyAdvisorResult = z.infer<typeof zProjectWarrantyAdvisorResult>;
