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
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrSelfCommissionStatementList = z.input<typeof zHrSelfCommissionStatementList>;

export const zHrSelfCommissionStatementListResult = z.object({
  employeeId: zId,
  periodMonth: zHrMonth.nullable(),
  activePlan: zHrCommissionPlanView.nullable(),
  summary: zHrCommissionStatementSummary,
  items: z.array(zHrCommissionStatementLineView),
});
export type HrSelfCommissionStatementListResult = z.infer<
  typeof zHrSelfCommissionStatementListResult
>;
