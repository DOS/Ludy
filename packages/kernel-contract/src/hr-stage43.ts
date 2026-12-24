// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 (S43-1, #12518): Effective-dated Job & Pay Change engine, VN + Global preview,
// approval/scheduling/apply lifecycle, and eSign anti-double-sync contracts.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const HR_JOB_PAY_CHANGE_KINDS = [
  'raise',
  'promotion',
  'transfer',
  'title_change',
  'manager_change',
  'location_change',
  'pay_adjustment',
  'probation_conversion',
] as const;
export type HrJobPayChangeKind = (typeof HR_JOB_PAY_CHANGE_KINDS)[number];

export const HR_JOB_PAY_CHANGE_STATUSES = [
  'pending_approval',
  'scheduled',
  'applied',
  'cancelled',
  'rejected',
] as const;
export type HrJobPayChangeStatus = (typeof HR_JOB_PAY_CHANGE_STATUSES)[number];

export const HR_JOB_PAY_CHANGE_PAY_BASES = ['monthly', 'hourly', 'piece_rate'] as const;
export type HrJobPayChangePayBasis = (typeof HR_JOB_PAY_CHANGE_PAY_BASES)[number];

export const HR_JOB_PAY_CHANGE_RISK_CODES = [
  'below_regional_min_wage',
  'locked_payroll_month_conflict',
  'extreme_pay_delta',
  'mid_month_effective_proration',
  'pay_reduction',
] as const;
export type HrJobPayChangeRiskCode = (typeof HR_JOB_PAY_CHANGE_RISK_CODES)[number];

export const zHrStage43Money = z
  .string()
  .regex(/^\d{1,16}(\.\d{1,4})?$/, 'non-negative decimal string with up to 4 decimals');

export const zHrStage43YearMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');

export const zHrJobPayChangePreviewInput = z.strictObject({
  employeeId: zId,
  changeKind: z.enum(HR_JOB_PAY_CHANGE_KINDS),
  effectiveOn: zLocalDate,
  newJobTitle: z.string().trim().min(1).max(160).nullable().optional(),
  newDepartmentId: zId.nullable().optional(),
  newHomeLocationId: zId.nullable().optional(),
  newManagerEmployeeId: zId.nullable().optional(),
  newPayBasis: z.enum(HR_JOB_PAY_CHANGE_PAY_BASES).nullable().optional(),
  newBaseWage: zHrStage43Money.nullable().optional(),
  newHourlyRate: zHrStage43Money.nullable().optional(),
  newPieceRate: zHrStage43Money.nullable().optional(),
});
export type HrJobPayChangePreviewInput = z.infer<typeof zHrJobPayChangePreviewInput>;

export const zHrJobPayChangeSnapshotFigure = z.object({
  payBasis: z.enum(HR_JOB_PAY_CHANGE_PAY_BASES),
  baseWage: z.string(),
  hourlyRate: z.string().nullable(),
  pieceRate: z.string().nullable(),
  gross: z.string(),
  employeeDeductions: z.string(),
  taxWithholding: z.string(),
  net: z.string(),
  employerStatutoryCost: z.string(),
  totalEmployerCost: z.string(),
});
export type HrJobPayChangeSnapshotFigure = z.infer<typeof zHrJobPayChangeSnapshotFigure>;

export const zHrJobPayChangeRiskFinding = z.object({
  code: z.enum(HR_JOB_PAY_CHANGE_RISK_CODES),
  severity: z.enum(['info', 'warning', 'blocking']),
  detail: z.string(),
});
export type HrJobPayChangeRiskFinding = z.infer<typeof zHrJobPayChangeRiskFinding>;

export const zHrJobPayChangePreviewResult = z.object({
  employeeId: zId,
  legalEntityId: zId,
  localizationPack: z.enum(['vn', 'global']),
  currency: z.string(),
  effectiveOn: zLocalDate,
  payrollEffectiveMonth: zHrStage43YearMonth,
  isMidMonth: z.boolean(),
  midMonthProRataDelta: z.string(),
  hasPayChange: z.boolean(),
  requiresStepUpMfa: z.boolean(),
  payDeltaPct: z.string().nullable(),
  before: zHrJobPayChangeSnapshotFigure,
  after: zHrJobPayChangeSnapshotFigure,
  deltas: z.object({
    gross: z.string(),
    employeeDeductions: z.string(),
    taxWithholding: z.string(),
    net: z.string(),
    employerStatutoryCost: z.string(),
    totalEmployerCost: z.string(),
  }),
  riskFindings: z.array(zHrJobPayChangeRiskFinding),
});
export type HrJobPayChangePreviewResult = z.infer<typeof zHrJobPayChangePreviewResult>;

export const zHrJobPayChangeCreateInput = z.strictObject({
  employeeId: zId,
  changeKind: z.enum(HR_JOB_PAY_CHANGE_KINDS),
  effectiveOn: zLocalDate,
  newJobTitle: z.string().trim().min(1).max(160).nullable().optional(),
  newDepartmentId: zId.nullable().optional(),
  newHomeLocationId: zId.nullable().optional(),
  newManagerEmployeeId: zId.nullable().optional(),
  newPayBasis: z.enum(HR_JOB_PAY_CHANGE_PAY_BASES).nullable().optional(),
  newBaseWage: zHrStage43Money.nullable().optional(),
  newHourlyRate: zHrStage43Money.nullable().optional(),
  newPieceRate: zHrStage43Money.nullable().optional(),
  reasonCode: z.string().trim().min(1).max(64).nullable().optional(),
  note: z.string().trim().min(1).max(1000).nullable().optional(),
  createAddendumDraft: z.boolean().optional(),
  addendumNumber: z.string().trim().min(1).max(80).optional(),
  addendumSummary: z.string().trim().min(1).max(2000).optional(),
});
export type HrJobPayChangeCreateInput = z.infer<typeof zHrJobPayChangeCreateInput>;

export const zHrJobPayChangeView = z.object({
  id: zId,
  employeeId: zId,
  legalEntityId: zId,
  changeKind: z.enum(HR_JOB_PAY_CHANGE_KINDS),
  effectiveOn: zLocalDate,
  status: z.enum(HR_JOB_PAY_CHANGE_STATUSES),
  currency: z.string(),
  previousJobTitle: z.string().nullable(),
  newJobTitle: z.string().nullable(),
  previousDepartmentId: zId.nullable(),
  newDepartmentId: zId.nullable(),
  previousHomeLocationId: zId.nullable(),
  newHomeLocationId: zId.nullable(),
  previousManagerEmployeeId: zId.nullable(),
  newManagerEmployeeId: zId.nullable(),
  previousPayBasis: z.enum(HR_JOB_PAY_CHANGE_PAY_BASES).nullable(),
  newPayBasis: z.enum(HR_JOB_PAY_CHANGE_PAY_BASES).nullable(),
  previousBaseWage: z.string().nullable(),
  newBaseWage: z.string().nullable(),
  previousHourlyRate: z.string().nullable(),
  newHourlyRate: z.string().nullable(),
  previousPieceRate: z.string().nullable(),
  newPieceRate: z.string().nullable(),
  reasonCode: z.string().nullable(),
  note: z.string().nullable(),
  decisionNote: z.string().nullable(),
  contractAddendumId: zId.nullable(),
  appliedEmploymentId: zId.nullable(),
  approvedBy: zId.nullable(),
  approvedAt: z.string().nullable(),
  rejectedBy: zId.nullable(),
  rejectedAt: z.string().nullable(),
  appliedBy: zId.nullable(),
  appliedAt: z.string().nullable(),
  cancelledBy: zId.nullable(),
  cancelledAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrJobPayChangeView = z.infer<typeof zHrJobPayChangeView>;

export const zHrJobPayChangeApproveInput = z.strictObject({
  changeId: zId,
  decisionNote: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrJobPayChangeApproveInput = z.infer<typeof zHrJobPayChangeApproveInput>;

export const zHrJobPayChangeRejectInput = z.strictObject({
  changeId: zId,
  decisionNote: z.string().trim().min(1).max(1000),
});
export type HrJobPayChangeRejectInput = z.infer<typeof zHrJobPayChangeRejectInput>;

export const zHrJobPayChangeCancelInput = z.strictObject({
  changeId: zId,
  decisionNote: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrJobPayChangeCancelInput = z.infer<typeof zHrJobPayChangeCancelInput>;

export const zHrJobPayChangeApplyDueInput = z.strictObject({
  asOfDate: zLocalDate.optional(),
  employeeId: zId.optional(),
  legalEntityId: zId.optional(),
  changeId: zId.optional(),
});
export type HrJobPayChangeApplyDueInput = z.infer<typeof zHrJobPayChangeApplyDueInput>;

export const zHrJobPayChangeApplyDueItem = z.object({
  changeId: zId,
  employeeId: zId,
  effectiveOn: zLocalDate,
  outcome: z.enum(['applied', 'skipped_conflict']),
  appliedEmploymentId: zId.nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
});
export type HrJobPayChangeApplyDueItem = z.infer<typeof zHrJobPayChangeApplyDueItem>;

export const zHrJobPayChangeApplyDueResult = z.object({
  asOfDate: zLocalDate,
  checkedCount: z.number().int().nonnegative(),
  appliedCount: z.number().int().nonnegative(),
  skippedConflictCount: z.number().int().nonnegative(),
  items: z.array(zHrJobPayChangeApplyDueItem),
});
export type HrJobPayChangeApplyDueResult = z.infer<typeof zHrJobPayChangeApplyDueResult>;

export const zHrJobPayChangeListInput = z.strictObject({
  employeeId: zId.optional(),
  legalEntityId: zId.optional(),
  status: z.enum(HR_JOB_PAY_CHANGE_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type HrJobPayChangeListInput = z.infer<typeof zHrJobPayChangeListInput>;

export const zHrJobPayChangeListResult = z.object({
  items: z.array(zHrJobPayChangeView),
});
export type HrJobPayChangeListResult = z.infer<typeof zHrJobPayChangeListResult>;
