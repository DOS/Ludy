// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 3 (#12616): Metered @Vy (gm) Material Waste & Over-Budget
// Consumption Audit Advisor contract schemas for Project Site Material Delivery Receipts.
// Strict closed enums, decimal-string money & quantity fields (zero JS floats), bounded
// scan/proposal caps, tainted=true, and humanApprovalRequired=true on both top-level
// results and individual proposals.
import { z } from 'zod';
import { zProjectMaterialReceiptCurrency } from './projects-material-receipts.ts';
import { zId, zLocalDate } from './schemas.ts';

const DECIMAL_OUTPUT_2DP_RE = /^-?\d+\.\d{2}$/;
const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_MATERIAL_RECEIPT_ADVISOR_RECEIPTS_SCAN_MAX = 100;
export const PROJECT_MATERIAL_RECEIPT_ADVISOR_BOQ_LINES_SCAN_MAX = 50;
export const PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_RECEIPTS_MAX = 30;
export const PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_BOQ_LINES_MAX = 20;
export const PROJECT_MATERIAL_RECEIPT_ADVISOR_FINDINGS_MAX = 20;
export const PROJECT_MATERIAL_RECEIPT_ADVISOR_PROPOSALS_MAX = 8;
export const PROJECT_MATERIAL_RECEIPT_ADVISOR_HIGHLIGHTS_MAX = 6;
export const PROJECT_MATERIAL_RECEIPT_ADVISOR_STALE_DAYS = 7;
export const PROJECT_MATERIAL_RECEIPT_ADVISOR_NEAR_BUDGET_PCT = 85;
export const PROJECT_MATERIAL_RECEIPT_ADVISOR_PRICE_SPIKE_PCT = 25;

export const PROJECT_MATERIAL_RECEIPT_ADVISOR_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type ProjectMaterialReceiptAdvisorSeverity =
  (typeof PROJECT_MATERIAL_RECEIPT_ADVISOR_SEVERITIES)[number];
export const zProjectMaterialReceiptAdvisorSeverity = z.enum(
  PROJECT_MATERIAL_RECEIPT_ADVISOR_SEVERITIES,
);

export const PROJECT_MATERIAL_RECEIPT_ADVISOR_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectMaterialReceiptAdvisorPriority =
  (typeof PROJECT_MATERIAL_RECEIPT_ADVISOR_PRIORITIES)[number];
export const zProjectMaterialReceiptAdvisorPriority = z.enum(
  PROJECT_MATERIAL_RECEIPT_ADVISOR_PRIORITIES,
);

export const PROJECT_MATERIAL_RECEIPT_ADVISOR_PROPOSAL_KINDS = [
  'create_verification_task',
  'create_audit_note',
] as const;
export type ProjectMaterialReceiptAdvisorProposalKind =
  (typeof PROJECT_MATERIAL_RECEIPT_ADVISOR_PROPOSAL_KINDS)[number];
export const zProjectMaterialReceiptAdvisorProposalKind = z.enum(
  PROJECT_MATERIAL_RECEIPT_ADVISOR_PROPOSAL_KINDS,
);

export const PROJECT_MATERIAL_RECEIPT_ADVISOR_FLAG_CODES = [
  'NO_RECEIPTS',
  'NO_PENDING_RECEIPTS',
  'BOQ_OVER_BUDGET',
  'BOQ_NEAR_BUDGET',
  'BOQ_LINE_ARCHIVED',
  'BOQ_UNALLOCATED',
  'MISSING_SITE_LOG',
  'DRAFT_SITE_LOG',
  'SITE_LOG_NO_PHOTOS',
  'DUPLICATE_RECEIPT_NUMBER',
  'POTENTIAL_DUPLICATE_DELIVERY',
  'UNIT_PRICE_SPIKE',
  'ZERO_TOTAL_RECEIPT',
  'STALE_SUBMITTED_RECEIPT',
  'INCOMPLETE_RECEIPT_REFERENCE',
] as const;
export type ProjectMaterialReceiptAdvisorFlagCode =
  (typeof PROJECT_MATERIAL_RECEIPT_ADVISOR_FLAG_CODES)[number];
export const zProjectMaterialReceiptAdvisorFlagCode = z.enum(
  PROJECT_MATERIAL_RECEIPT_ADVISOR_FLAG_CODES,
);

export const PROJECT_MATERIAL_RECEIPT_ADVISOR_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectMaterialReceiptAdvisorAiState =
  (typeof PROJECT_MATERIAL_RECEIPT_ADVISOR_AI_STATES)[number];
export const zProjectMaterialReceiptAdvisorAiState = z.enum(
  PROJECT_MATERIAL_RECEIPT_ADVISOR_AI_STATES,
);

export const PROJECT_MATERIAL_RECEIPT_ADVISOR_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectMaterialReceiptAdvisorFallbackReason =
  (typeof PROJECT_MATERIAL_RECEIPT_ADVISOR_FALLBACK_REASONS)[number];
export const zProjectMaterialReceiptAdvisorFallbackReason = z.enum(
  PROJECT_MATERIAL_RECEIPT_ADVISOR_FALLBACK_REASONS,
);

export const zProjectMaterialReceiptAdvisorInput = z.strictObject({
  projectId: zId,
  receiptId: zId.optional(),
  budgetLineId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectMaterialReceiptAdvisorInput = z.input<
  typeof zProjectMaterialReceiptAdvisorInput
>;

export const zProjectMaterialReceiptAdvisorStats = z.strictObject({
  currency: zProjectMaterialReceiptCurrency,
  scannedReceiptCount: z.number().int().nonnegative(),
  pendingReceiptCount: z.number().int().nonnegative(),
  approvedReceiptCount: z.number().int().nonnegative(),
  scannedBoqLineCount: z.number().int().nonnegative(),
  totalApprovedSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalPendingSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  unallocatedPendingSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  criticalCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  infoCount: z.number().int().nonnegative(),
  boqRiskCount: z.number().int().nonnegative(),
  missingEvidenceReceiptCount: z.number().int().nonnegative(),
  duplicateRiskCount: z.number().int().nonnegative(),
  priceAnomalyCount: z.number().int().nonnegative(),
  staleReceiptCount: z.number().int().nonnegative(),
});
export type ProjectMaterialReceiptAdvisorStats = z.infer<
  typeof zProjectMaterialReceiptAdvisorStats
>;

export const zProjectMaterialReceiptAdvisorFinding = z.strictObject({
  id: z.string().min(1).max(64),
  severity: zProjectMaterialReceiptAdvisorSeverity,
  flagCode: zProjectMaterialReceiptAdvisorFlagCode,
  receiptId: zId.nullable(),
  receiptLabel: z.string().min(1).max(120).nullable(),
  budgetLineId: zId.nullable(),
  budgetLineCode: z.string().min(1).max(32).nullable(),
  title: z.string().min(1).max(200),
  detail: z.string().min(1).max(500),
  affectedAmount: z.string().regex(DECIMAL_OUTPUT_2DP_RE).nullable(),
});
export type ProjectMaterialReceiptAdvisorFinding = z.infer<
  typeof zProjectMaterialReceiptAdvisorFinding
>;

export const zProjectMaterialReceiptAdvisorProposal = z.strictObject({
  id: z.string().min(1).max(64),
  kind: zProjectMaterialReceiptAdvisorProposalKind,
  priority: zProjectMaterialReceiptAdvisorPriority,
  receiptId: zId.nullable(),
  receiptLabel: z.string().min(1).max(120).nullable(),
  budgetLineId: zId.nullable(),
  budgetLineCode: z.string().min(1).max(32).nullable(),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(800),
  rationale: z.string().min(1).max(260),
  flagCodes: z.array(zProjectMaterialReceiptAdvisorFlagCode).min(1).max(6),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectMaterialReceiptAdvisorProposal = z.infer<
  typeof zProjectMaterialReceiptAdvisorProposal
>;

export const zProjectMaterialReceiptAdvisorResult = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  receiptId: zId.nullable(),
  budgetLineId: zId.nullable(),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  mode: z.enum(['ai', 'deterministic']),
  aiState: zProjectMaterialReceiptAdvisorAiState,
  fallbackReason: zProjectMaterialReceiptAdvisorFallbackReason.optional(),
  agent: z.literal('gm'),
  operation: z.literal('projects.material_receipt_advisor'),
  summary: z.string().min(1).max(600),
  stats: zProjectMaterialReceiptAdvisorStats,
  highlights: z
    .array(z.string().min(1).max(260))
    .max(PROJECT_MATERIAL_RECEIPT_ADVISOR_HIGHLIGHTS_MAX),
  findings: z
    .array(zProjectMaterialReceiptAdvisorFinding)
    .max(PROJECT_MATERIAL_RECEIPT_ADVISOR_FINDINGS_MAX),
  clarificationChecklistDraft: z.string().min(1).max(1600),
  proposals: z
    .array(zProjectMaterialReceiptAdvisorProposal)
    .max(PROJECT_MATERIAL_RECEIPT_ADVISOR_PROPOSALS_MAX),
  verifiedFlagCodes: z.array(zProjectMaterialReceiptAdvisorFlagCode),
  notice: z.string().max(360).nullable(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectMaterialReceiptAdvisorResult = z.infer<
  typeof zProjectMaterialReceiptAdvisorResult
>;

export const zProjectMaterialReceiptApplyProposalInput = z.strictObject({
  projectId: zId,
  receiptId: zId.nullable().optional(),
  budgetLineId: zId.nullable().optional(),
  kind: zProjectMaterialReceiptAdvisorProposalKind.default('create_verification_task'),
  title: z.string().trim().min(1).max(300).refine(noNul, 'NUL is not allowed'),
  description: z.string().trim().max(10_000).refine(noNul, 'NUL is not allowed').optional(),
  priority: zProjectMaterialReceiptAdvisorPriority.default('high'),
  flagCodes: z.array(zProjectMaterialReceiptAdvisorFlagCode).min(1).max(6).optional(),
  assigneePositionId: zId.nullable().optional(),
});
export type ProjectMaterialReceiptApplyProposalInput = z.input<
  typeof zProjectMaterialReceiptApplyProposalInput
>;

export const zProjectMaterialReceiptApplyProposalResult = z.strictObject({
  taskId: zId.nullable(),
  noteId: zId.nullable(),
  receiptId: zId.nullable(),
  budgetLineId: zId.nullable(),
  kind: zProjectMaterialReceiptAdvisorProposalKind,
  tainted: z.literal(true),
});
export type ProjectMaterialReceiptApplyProposalResult = z.infer<
  typeof zProjectMaterialReceiptApplyProposalResult
>;
