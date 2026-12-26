// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for HR Stage 39C (#10855, docs/plan/payroll.md section 40):
// Automated sales commission and multi-tier incentive plans and statement lines.
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_COMMISSION_PRESET_KIND_VALUES = [
  'flat_rate',
  'progressive_tiers',
  'quota_attainment',
] as const;
export type HrCommissionPresetKindValue = (typeof HR_COMMISSION_PRESET_KIND_VALUES)[number];

export const HR_COMMISSION_RECOGNITION_BASIS_VALUES = [
  'collected_131',
  'confirmed_order',
  'manual_batch',
] as const;
export type HrCommissionRecognitionBasisValue =
  (typeof HR_COMMISSION_RECOGNITION_BASIS_VALUES)[number];

export const HR_COMMISSION_REVENUE_BASIS_VALUES = [
  'subtotal_ex_vat',
  'total_incl_vat',
] as const;
export type HrCommissionRevenueBasisValue = (typeof HR_COMMISSION_REVENUE_BASIS_VALUES)[number];

export const HR_COMMISSION_LINE_KIND_VALUES = ['commission', 'clawback', 'adjustment'] as const;
export type HrCommissionLineKindValue = (typeof HR_COMMISSION_LINE_KIND_VALUES)[number];

export const HR_COMMISSION_SOURCE_KIND_VALUES = ['crm_sales_order', 'manual_batch'] as const;
export type HrCommissionSourceKindValue = (typeof HR_COMMISSION_SOURCE_KIND_VALUES)[number];

export const HR_COMMISSION_SETTLEMENT_STATE_VALUES = [
  'paid',
  'partly_paid',
  'unpaid',
  'overdue',
  'not_invoiced',
  'confirmed_order',
  'cancelled',
  'manual',
] as const;
export type HrCommissionSettlementStateValue =
  (typeof HR_COMMISSION_SETTLEMENT_STATE_VALUES)[number];

export const HR_COMMISSION_LINE_STATUS_VALUES = [
  'draft',
  'approved',
  'rejected',
  'cancelled',
] as const;
export type HrCommissionLineStatusValue = (typeof HR_COMMISSION_LINE_STATUS_VALUES)[number];

export const zHrCommissionNonNegativeMoney = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'non-negative decimal amount');

export const zHrCommissionSignedMoney = z
  .string()
  .trim()
  .regex(/^-?\d{1,16}(\.\d{1,2})?$/, 'signed decimal amount');

export const zHrCommissionRatePct = z
  .string()
  .trim()
  .regex(/^(?:100(?:\.0{1,3})?|\d{1,2}(?:\.\d{1,3})?)$/, 'percentage between 0 and 100');

export const zHrCommissionPositivePct = z
  .string()
  .trim()
  .regex(/^(?:100(?:\.0{1,3})?|\d{1,2}(?:\.\d{1,3})?)$/, 'percentage greater than 0 and at most 100')
  .refine((v) => !/^0+(?:\.0+)?$/.test(v), 'percentage must be greater than zero');

export const zHrCommissionAttainmentPct = z
  .string()
  .trim()
  .regex(/^\d{1,5}(\.\d{1,2})?$/, 'non-negative attainment percentage');

export const zHrProgressiveCommissionTier = z.strictObject({
  minVnd: zHrCommissionNonNegativeMoney,
  maxVnd: zHrCommissionNonNegativeMoney.nullable(),
  ratePct: zHrCommissionRatePct,
});
export type HrProgressiveCommissionTier = z.infer<typeof zHrProgressiveCommissionTier>;

export const zHrQuotaAttainmentCommissionTier = z.strictObject({
  minAttainmentPct: zHrCommissionAttainmentPct,
  maxAttainmentPct: zHrCommissionAttainmentPct.nullable(),
  ratePct: zHrCommissionRatePct,
});
export type HrQuotaAttainmentCommissionTier = z.infer<typeof zHrQuotaAttainmentCommissionTier>;

export const zHrCommissionTier = z.union([
  zHrProgressiveCommissionTier,
  zHrQuotaAttainmentCommissionTier,
]);
export type HrCommissionTier = z.infer<typeof zHrCommissionTier>;

export const zHrCommissionPresetView = z.object({
  code: z.string(),
  nameVi: z.string(),
  nameEn: z.string(),
  presetKind: z.enum(HR_COMMISSION_PRESET_KIND_VALUES),
  recognitionBasis: z.enum(HR_COMMISSION_RECOGNITION_BASIS_VALUES),
  revenueBasis: z.enum(HR_COMMISSION_REVENUE_BASIS_VALUES),
  flatRatePct: z.string().nullable(),
  tiers: z.array(zHrCommissionTier),
  defaultClawbackEnabled: z.boolean(),
});
export type HrCommissionPresetView = z.infer<typeof zHrCommissionPresetView>;

export const zHrCommissionPlanView = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  presetKind: z.enum(HR_COMMISSION_PRESET_KIND_VALUES),
  recognitionBasis: z.enum(HR_COMMISSION_RECOGNITION_BASIS_VALUES),
  revenueBasis: z.enum(HR_COMMISSION_REVENUE_BASIS_VALUES),
  flatRatePct: z.string().nullable(),
  tiers: z.array(zHrCommissionTier),
  defaultClawbackEnabled: z.boolean(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  employeeId: zId.nullable(),
  employeeName: z.string().nullable(),
  isDefault: z.boolean(),
  active: z.boolean(),
  effectiveFrom: z.string().nullable(),
  effectiveTo: z.string().nullable(),
  note: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrCommissionPlanView = z.infer<typeof zHrCommissionPlanView>;

export const zHrCommissionPlanList = z.strictObject({
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  employeeId: zId.optional(),
  includeInactive: z.boolean().default(false),
});
export type HrCommissionPlanList = z.input<typeof zHrCommissionPlanList>;

export const zHrCommissionPlanListResult = z.object({
  legalEntityId: zId,
  usingDefaults: z.boolean(),
  presets: z.array(zHrCommissionPresetView),
  items: z.array(zHrCommissionPlanView),
});
export type HrCommissionPlanListResult = z.infer<typeof zHrCommissionPlanListResult>;

export const zHrCommissionPlanUpsert = z.strictObject({
  planId: zId.optional(),
  legalEntityId: zId.optional(),
  name: z.string().trim().min(1).max(120),
  presetKind: z.enum(HR_COMMISSION_PRESET_KIND_VALUES),
  recognitionBasis: z.enum(HR_COMMISSION_RECOGNITION_BASIS_VALUES).default('collected_131'),
  revenueBasis: z.enum(HR_COMMISSION_REVENUE_BASIS_VALUES).default('subtotal_ex_vat'),
  flatRatePct: zHrCommissionRatePct.nullable().optional(),
  tiers: z.array(zHrCommissionTier).max(10).default([]),
  defaultClawbackEnabled: z.boolean().default(true),
  departmentId: zId.nullable().optional(),
  employeeId: zId.nullable().optional(),
  isDefault: z.boolean().default(false),
  effectiveFrom: zLocalDate.nullable().optional(),
  effectiveTo: zLocalDate.nullable().optional(),
  note: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrCommissionPlanUpsert = z.input<typeof zHrCommissionPlanUpsert>;

export const zHrCommissionPlanRef = z.strictObject({
  planId: zId,
});
export type HrCommissionPlanRef = z.input<typeof zHrCommissionPlanRef>;

export const zHrCommissionPlanActionResult = z.object({
  planId: zId,
  legalEntityId: zId,
  presetKind: z.enum(HR_COMMISSION_PRESET_KIND_VALUES),
  departmentId: zId.nullable(),
  employeeId: zId.nullable(),
  isDefault: z.boolean(),
  active: z.boolean(),
});
export type HrCommissionPlanActionResult = z.infer<typeof zHrCommissionPlanActionResult>;

export const zHrCommissionStatementLineView = z.object({
  id: zId,
  legalEntityId: zId,
  periodMonth: zHrMonth,
  employeeId: zId,
  employeeName: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  planId: zId.nullable(),
  planName: z.string().nullable(),
  lineKind: z.enum(HR_COMMISSION_LINE_KIND_VALUES),
  sourceKind: z.enum(HR_COMMISSION_SOURCE_KIND_VALUES),
  sourceOrderId: zId.nullable(),
  sourceOrderNumber: z.string().nullable(),
  sourceDealId: zId.nullable(),
  orderDate: z.string().nullable(),
  settlementState: z.enum(HR_COMMISSION_SETTLEMENT_STATE_VALUES),
  splitPct: z.string(),
  eligibleRevenueVnd: z.string(),
  quotaTargetVnd: z.string().nullable(),
  quotaAttainmentPct: z.string().nullable(),
  effectiveRatePct: z.string(),
  commissionAmountVnd: z.string(),
  clawbackOfLineId: zId.nullable(),
  status: z.enum(HR_COMMISSION_LINE_STATUS_VALUES),
  note: z.string().nullable(),
  decisionNote: z.string().nullable(),
  reviewedBy: zId.nullable(),
  reviewedAt: z.string().nullable(),
  payrollRunId: zId.nullable(),
  syncedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrCommissionStatementLineView = z.infer<typeof zHrCommissionStatementLineView>;

export const zHrCommissionStatementSummary = z.object({
  draftCount: z.number().int().nonnegative(),
  approvedCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  cancelledCount: z.number().int().nonnegative(),
  syncedCount: z.number().int().nonnegative(),
  unsyncedApprovedCount: z.number().int().nonnegative(),
  eligibleRevenueVnd: z.string(),
  grossCommissionVnd: z.string(),
  totalClawbackVnd: z.string(),
  rawNetVnd: z.string(),
  payableCommissionVnd: z.string(),
  carryoverClawbackVnd: z.string(),
  art102FloorApplied: z.boolean(),
});
export type HrCommissionStatementSummary = z.infer<typeof zHrCommissionStatementSummary>;

export const zHrCommissionStatementList = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth.optional(),
  employeeId: zId.optional(),
  departmentId: zId.optional(),
  status: z.enum(HR_COMMISSION_LINE_STATUS_VALUES).optional(),
  lineKind: z.enum(HR_COMMISSION_LINE_KIND_VALUES).optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export type HrCommissionStatementList = z.input<typeof zHrCommissionStatementList>;

export const zHrCommissionStatementListResult = z.object({
  legalEntityId: zId,
  periodMonth: zHrMonth.nullable(),
  summary: zHrCommissionStatementSummary,
  items: z.array(zHrCommissionStatementLineView),
});
export type HrCommissionStatementListResult = z.infer<typeof zHrCommissionStatementListResult>;

export const zHrCommissionStatementCreateManual = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth,
  employeeId: zId,
  planId: zId.nullable().optional(),
  lineKind: z.enum(HR_COMMISSION_LINE_KIND_VALUES).default('commission'),
  sourceOrderNumber: z.string().trim().min(1).max(120).nullable().optional(),
  orderDate: zLocalDate.nullable().optional(),
  grossRevenueVnd: zHrCommissionNonNegativeMoney.optional(),
  splitPct: zHrCommissionPositivePct.default('100'),
  priorCumulativeRevenueVnd: zHrCommissionNonNegativeMoney.optional(),
  quotaTargetVnd: zHrCommissionNonNegativeMoney.nullable().optional(),
  clawbackOfLineId: zId.nullable().optional(),
  refundRatioPct: zHrCommissionPositivePct.default('100'),
  commissionAmountVnd: zHrCommissionSignedMoney.optional(),
  note: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrCommissionStatementCreateManual = z.input<typeof zHrCommissionStatementCreateManual>;

export const zHrCommissionStatementApprove = z.strictObject({
  lineId: zId,
  decisionNote: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrCommissionStatementApprove = z.input<typeof zHrCommissionStatementApprove>;

export const zHrCommissionStatementReject = z.strictObject({
  lineId: zId,
  decisionNote: z.string().trim().min(1).max(1000),
});
export type HrCommissionStatementReject = z.input<typeof zHrCommissionStatementReject>;

export const zHrCommissionStatementRef = z.strictObject({
  lineId: zId,
});
export type HrCommissionStatementRef = z.input<typeof zHrCommissionStatementRef>;

export const zHrCommissionStatementActionResult = z.object({
  lineId: zId,
  periodMonth: zHrMonth,
  employeeId: zId,
  lineKind: z.enum(HR_COMMISSION_LINE_KIND_VALUES),
  status: z.enum(HR_COMMISSION_LINE_STATUS_VALUES),
  commissionAmountVnd: z.string(),
  effectiveRatePct: z.string(),
  selfApproved: z.boolean().optional(),
});
export type HrCommissionStatementActionResult = z.infer<typeof zHrCommissionStatementActionResult>;

export const zHrSelfCommissionStatementList = z.strictObject({
  periodMonth: zHrMonth.optional(),
  status: z.enum(HR_COMMISSION_LINE_STATUS_VALUES).optional(),
  cursor: zId.optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrSelfCommissionStatementList = z.input<typeof zHrSelfCommissionStatementList>;

export const zHrSelfCommissionStatementListResult = z.object({
  employeeId: zId,
  periodMonth: zHrMonth.nullable(),
  activePlan: zHrCommissionPlanView.nullable(),
  summary: zHrCommissionStatementSummary,
  items: z.array(zHrCommissionStatementLineView),
  hasMore: z.boolean().optional(),
  nextCursor: zId.nullable().optional(),
});
export type HrSelfCommissionStatementListResult = z.infer<
  typeof zHrSelfCommissionStatementListResult
>;

// ============================================================================
// Stage 39C Slice 2 (#10856): CRM/Finance 131 Read-Only Attribution, Clawbacks,
// Single-Shot Draft Payroll Sync, Formula-Safe XLSX, Ly Brief
// ============================================================================

export const HR_COMMISSION_FALLBACK_MODES = [
  'live',
  'confirmed_order_only',
  'manual_batch_only',
] as const;
export type HrCommissionFallbackMode = (typeof HR_COMMISSION_FALLBACK_MODES)[number];

export const HR_COMMISSION_PREVIEW_SKIP_REASONS = [
  'cancelled',
  'unpaid_131',
  'unmapped_owner',
  'inactive_employee',
  'already_attributed',
  'finance_unavailable',
  'manual_only_plan',
  'missing_quota',
  'plan_not_applicable',
] as const;
export type HrCommissionPreviewSkipReason = (typeof HR_COMMISSION_PREVIEW_SKIP_REASONS)[number];

export const zHrCommissionStatementPreview = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth,
  planId: zId.optional(),
  recognitionBasisOverride: z.enum(HR_COMMISSION_RECOGNITION_BASIS_VALUES).optional(),
  limit: z.number().int().min(1).max(500).default(500),
});
export type HrCommissionStatementPreview = z.input<typeof zHrCommissionStatementPreview>;

export const zHrCommissionPreviewLine = z.object({
  sourceOrderId: zId,
  sourceOrderNumber: z.string(),
  sourceDealId: zId.nullable(),
  orderDate: z.string(),
  employeeId: zId.nullable(),
  employeeName: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  planId: zId.nullable(),
  planName: z.string().nullable(),
  recognitionBasis: z.enum(HR_COMMISSION_RECOGNITION_BASIS_VALUES),
  revenueBasis: z.enum(HR_COMMISSION_REVENUE_BASIS_VALUES),
  settlementState: z.enum(HR_COMMISSION_SETTLEMENT_STATE_VALUES),
  grossRevenueVnd: z.string(),
  splitPct: z.string(),
  eligibleRevenueVnd: z.string(),
  quotaTargetVnd: z.string().nullable(),
  quotaAttainmentPct: z.string().nullable(),
  effectiveRatePct: z.string(),
  commissionAmountVnd: z.string(),
  alreadyAttributed: z.boolean(),
  eligible: z.boolean(),
  skipReason: z.enum(HR_COMMISSION_PREVIEW_SKIP_REASONS).nullable(),
});
export type HrCommissionPreviewLine = z.infer<typeof zHrCommissionPreviewLine>;

export const zHrCommissionStatementPreviewResult = z.object({
  legalEntityId: zId,
  periodMonth: zHrMonth,
  crmUnavailable: z.boolean(),
  financeUnavailable: z.boolean(),
  quotaLoaded: z.boolean(),
  truncated: z.boolean(),
  fallbackMode: z.enum(HR_COMMISSION_FALLBACK_MODES),
  fallbackSuggestions: z.array(z.enum(['confirmed_order', 'manual_batch'])),
  lines: z.array(zHrCommissionPreviewLine),
  eligibleCount: z.number().int().nonnegative(),
  alreadyAttributedCount: z.number().int().nonnegative(),
  skippedUnmappedCount: z.number().int().nonnegative(),
  skippedIneligibleCount: z.number().int().nonnegative(),
  totalProjectedCommissionVnd: z.string(),
});
export type HrCommissionStatementPreviewResult = z.infer<
  typeof zHrCommissionStatementPreviewResult
>;

export const zHrCommissionStatementGenerate = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth,
  planId: zId.optional(),
  recognitionBasisOverride: z.enum(HR_COMMISSION_RECOGNITION_BASIS_VALUES).optional(),
  note: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrCommissionStatementGenerate = z.input<typeof zHrCommissionStatementGenerate>;

export const zHrCommissionStatementGenerateResult = z.object({
  legalEntityId: zId,
  periodMonth: zHrMonth,
  crmUnavailable: z.boolean(),
  financeUnavailable: z.boolean(),
  quotaLoaded: z.boolean(),
  truncated: z.boolean(),
  fallbackMode: z.enum(HR_COMMISSION_FALLBACK_MODES),
  fallbackSuggestions: z.array(z.enum(['confirmed_order', 'manual_batch'])),
  createdCount: z.number().int().nonnegative(),
  createdLineIds: z.array(zId),
  skippedDuplicateCount: z.number().int().nonnegative(),
  skippedUnmappedCount: z.number().int().nonnegative(),
  skippedIneligibleCount: z.number().int().nonnegative(),
  totalCreatedCommissionVnd: z.string(),
});
export type HrCommissionStatementGenerateResult = z.infer<
  typeof zHrCommissionStatementGenerateResult
>;

export const HR_COMMISSION_CLAWBACK_REASONS = ['order_cancelled', 'settlement_reversed'] as const;
export type HrCommissionClawbackReason = (typeof HR_COMMISSION_CLAWBACK_REASONS)[number];

export const zHrCommissionClawbackScan = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth.optional(),
  lookbackMonths: z.number().int().min(1).max(12).default(6),
});
export type HrCommissionClawbackScan = z.input<typeof zHrCommissionClawbackScan>;

export const zHrCommissionClawbackCandidate = z.object({
  sourceLineId: zId,
  originalPeriodMonth: zHrMonth,
  employeeId: zId,
  employeeName: z.string().nullable(),
  departmentId: zId.nullable(),
  sourceOrderId: zId,
  sourceOrderNumber: z.string().nullable(),
  originalCommissionAmountVnd: z.string(),
  reason: z.enum(HR_COMMISSION_CLAWBACK_REASONS),
  currentOrderStatus: z.enum(['confirmed', 'cancelled']).nullable(),
  currentSettlementState: z.enum(HR_COMMISSION_SETTLEMENT_STATE_VALUES).nullable(),
  suggestedRefundRatioPct: z.string(),
  suggestedClawbackAmountVnd: z.string(),
  hasExistingClawback: z.boolean(),
});
export type HrCommissionClawbackCandidate = z.infer<typeof zHrCommissionClawbackCandidate>;

export const zHrCommissionClawbackScanResult = z.object({
  legalEntityId: zId,
  crmUnavailable: z.boolean(),
  financeUnavailable: z.boolean(),
  scannedCount: z.number().int().nonnegative(),
  candidates: z.array(zHrCommissionClawbackCandidate),
});
export type HrCommissionClawbackScanResult = z.infer<typeof zHrCommissionClawbackScanResult>;

export const zHrCommissionClawbackCreateItem = z.strictObject({
  sourceLineId: zId,
  refundRatioPct: zHrCommissionPositivePct.default('100'),
  note: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrCommissionClawbackCreateItem = z.input<typeof zHrCommissionClawbackCreateItem>;

export const zHrCommissionClawbackCreate = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth,
  items: z.array(zHrCommissionClawbackCreateItem).min(1).max(100),
});
export type HrCommissionClawbackCreate = z.input<typeof zHrCommissionClawbackCreate>;

export const zHrCommissionClawbackCreateResult = z.object({
  legalEntityId: zId,
  periodMonth: zHrMonth,
  createdCount: z.number().int().nonnegative(),
  skippedDuplicateCount: z.number().int().nonnegative(),
  createdLineIds: z.array(zId),
  totalClawbackVnd: z.string(),
});
export type HrCommissionClawbackCreateResult = z.infer<typeof zHrCommissionClawbackCreateResult>;

export const zHrCommissionSyncPayroll = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth,
  runId: zId.optional(),
});
export type HrCommissionSyncPayroll = z.input<typeof zHrCommissionSyncPayroll>;

export const zHrCommissionArt102FloorEmployee = z.object({
  employeeId: zId,
  rawNetVnd: z.string(),
  payableCommissionVnd: z.string(),
  carryoverClawbackVnd: z.string(),
});
export type HrCommissionArt102FloorEmployee = z.infer<typeof zHrCommissionArt102FloorEmployee>;

export const zHrCommissionSyncPayrollResult = z.object({
  runId: zId,
  legalEntityId: zId,
  periodMonth: zHrMonth,
  syncedLineCount: z.number().int().nonnegative(),
  alreadySyncedCount: z.number().int().nonnegative(),
  updatedEmployeeCount: z.number().int().nonnegative(),
  skippedEmployeeCount: z.number().int().nonnegative(),
  totalGrossCommissionVnd: z.string(),
  totalClawbackVnd: z.string(),
  totalPayableCommissionVnd: z.string(),
  totalCarryoverClawbackVnd: z.string(),
  art102FlooredEmployees: z.array(zHrCommissionArt102FloorEmployee),
});
export type HrCommissionSyncPayrollResult = z.infer<typeof zHrCommissionSyncPayrollResult>;

export const zHrCommissionExportXlsxAsk = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth.optional(),
  departmentId: zId.optional(),
  employeeId: zId.optional(),
  status: z.enum(HR_COMMISSION_LINE_STATUS_VALUES).optional(),
  lineKind: z.enum(HR_COMMISSION_LINE_KIND_VALUES).optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrCommissionExportXlsxAsk = z.input<typeof zHrCommissionExportXlsxAsk>;

export const zHrCommissionExportXlsxResult = z.object({
  filename: z.string(),
  mimeType: z.literal('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  base64: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  lineCount: z.number().int().nonnegative(),
  employeeCount: z.number().int().nonnegative(),
  payableCommissionVnd: z.string(),
  carryoverClawbackVnd: z.string(),
});
export type HrCommissionExportXlsxResult = z.infer<typeof zHrCommissionExportXlsxResult>;

export const HR_COMMISSION_CHECK_CODES = [
  'unpaid_order_commission_risk',
  'duplicate_or_cancelled_order_clawback',
  'commission_pool_margin_spike',
] as const;
export type HrCommissionCheckCode = (typeof HR_COMMISSION_CHECK_CODES)[number];

export const zHrCommissionDeterministicCheck = z.object({
  code: z.enum(HR_COMMISSION_CHECK_CODES),
  severity: z.enum(['info', 'warn']),
  count: z.number().int().nonnegative(),
  llmCost: z.literal(0),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type HrCommissionDeterministicCheck = z.infer<typeof zHrCommissionDeterministicCheck>;

export const HR_COMMISSION_BRIEF_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
] as const;
export type HrCommissionBriefAiReason = (typeof HR_COMMISSION_BRIEF_AI_REASONS)[number];

export const zHrCommissionBriefAsk = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth.optional(),
  departmentId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrCommissionBriefAsk = z.input<typeof zHrCommissionBriefAsk>;

export const zHrCommissionBriefResult = z.object({
  legalEntityId: zId,
  periodMonth: zHrMonth,
  scope: z.enum(['org', 'department']),
  checks: z.array(zHrCommissionDeterministicCheck),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  ai: z.object({
    ok: z.boolean(),
    reason: z.enum(HR_COMMISSION_BRIEF_AI_REASONS),
  }),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type HrCommissionBriefResult = z.infer<typeof zHrCommissionBriefResult>;

export const zHrCommissionBriefAiStatusAsk = z.strictObject({});
export type HrCommissionBriefAiStatusAsk = z.input<typeof zHrCommissionBriefAiStatusAsk>;

export const zHrCommissionBriefAuditInput = z.strictObject({
  legalEntityId: zId,
  periodMonth: zHrMonth,
  scope: z.enum(['org', 'department']),
  lang: z.enum(['vi', 'en']),
  aiOk: z.boolean(),
  aiOutcome: z.enum(HR_COMMISSION_BRIEF_AI_REASONS),
  checkCount: z.number().int().min(0),
  flaggedCheckCount: z.number().int().min(0),
});
export type HrCommissionBriefAuditInput = z.input<typeof zHrCommissionBriefAuditInput>;
