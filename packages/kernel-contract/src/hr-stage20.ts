// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 20 (S20-1, #8137): Month-over-month payroll variance workbench contract.
import { z } from 'zod';
import { HR_RUN_STATUSES, zHrMonth, zHrSignedAmount } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_PAYROLL_VARIANCE_REASONS = [
  'new_hire',
  'leaver',
  'probation_end',
  'base_wage_change',
  'overtime_change',
  'bonus_or_retro',
  'leave_or_bhxh',
  'deduction_or_advance',
  'net_jump_over_20pct',
  'refused_line',
] as const;
export type HrPayrollVarianceReason = (typeof HR_PAYROLL_VARIANCE_REASONS)[number];

export const HR_PAYROLL_VARIANCE_MAX_ROWS = 200;
export const HR_PAYROLL_VARIANCE_MAX_BASELINES = 12;

const zHrNonNegativePercent = zHrSignedAmount.refine(
  (value) => !value.startsWith('-'),
  'minNetDeltaPercent must be non-negative',
);

export const zHrPayrollVarianceQuery = z.strictObject({
  runId: zId,
  baselineRunId: zId.optional(),
  departmentId: zId.optional(),
  reason: z.enum(HR_PAYROLL_VARIANCE_REASONS).optional(),
  minNetDeltaPercent: zHrNonNegativePercent.optional(),
});
export type HrPayrollVarianceQuery = z.input<typeof zHrPayrollVarianceQuery>;

export const zHrPayrollVarianceMetric = z.object({
  current: z.string(),
  baseline: z.string(),
  deltaAmount: z.string(),
  deltaPercent: z.string().nullable(),
});
export type HrPayrollVarianceMetric = z.infer<typeof zHrPayrollVarianceMetric>;

export const zHrPayrollVarianceRunMeta = z.object({
  id: zId,
  month: zHrMonth,
  status: z.enum(HR_RUN_STATUSES),
  legalEntityId: zId,
  workingDays: z.string(),
});
export type HrPayrollVarianceRunMeta = z.infer<typeof zHrPayrollVarianceRunMeta>;

export const zHrPayrollVarianceBaselineMeta = z.object({
  id: zId,
  month: zHrMonth,
  status: z.enum(HR_RUN_STATUSES),
  workingDays: z.string(),
});
export type HrPayrollVarianceBaselineMeta = z.infer<typeof zHrPayrollVarianceBaselineMeta>;

export const zHrPayrollVarianceAvailableBaseline = z.object({
  id: zId,
  month: zHrMonth,
  status: z.enum(HR_RUN_STATUSES),
});
export type HrPayrollVarianceAvailableBaseline = z.infer<typeof zHrPayrollVarianceAvailableBaseline>;

export const zHrPayrollVarianceDepartmentRow = z.object({
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  headcountCurrent: z.number().int().nonnegative(),
  headcountBaseline: z.number().int().nonnegative(),
  currentNet: z.string(),
  baselineNet: z.string(),
  deltaNet: z.string(),
  deltaPercent: z.string().nullable(),
});
export type HrPayrollVarianceDepartmentRow = z.infer<typeof zHrPayrollVarianceDepartmentRow>;

export const zHrPayrollVarianceComponentDeltas = z.object({
  baseWage: z.string(),
  allowances: z.string(),
  overtimeAndNight: z.string(),
  bonusAndRetro: z.string(),
  leaveAndBhxhReduction: z.string(),
  pitAndInsurance: z.string(),
  deductionsAndAdvance: z.string(),
});
export type HrPayrollVarianceComponentDeltas = z.infer<typeof zHrPayrollVarianceComponentDeltas>;

export const zHrPayrollVarianceRow = z.object({
  employeeId: zId,
  employeeCode: z.string().nullable(),
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  currentGross: z.string(),
  baselineGross: z.string(),
  deltaGross: z.string(),
  currentNet: z.string(),
  baselineNet: z.string(),
  deltaNet: z.string(),
  deltaPercent: z.string().nullable(),
  currentEmployerCost: z.string(),
  baselineEmployerCost: z.string(),
  deltaEmployerCost: z.string(),
  componentDeltas: zHrPayrollVarianceComponentDeltas,
  reasons: z.array(z.enum(HR_PAYROLL_VARIANCE_REASONS)),
});
export type HrPayrollVarianceRow = z.infer<typeof zHrPayrollVarianceRow>;

export const zHrPayrollVarianceTotals = z.object({
  gross: zHrPayrollVarianceMetric,
  net: zHrPayrollVarianceMetric,
  employerCost: zHrPayrollVarianceMetric,
  employeeInsurance: zHrPayrollVarianceMetric,
  pit: zHrPayrollVarianceMetric,
});
export type HrPayrollVarianceTotals = z.infer<typeof zHrPayrollVarianceTotals>;

export const zHrPayrollVarianceHeadcount = z.object({
  current: z.number().int().nonnegative(),
  baseline: z.number().int().nonnegative(),
  joiners: z.number().int().nonnegative(),
  leavers: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  flaggedCount: z.number().int().nonnegative(),
});
export type HrPayrollVarianceHeadcount = z.infer<typeof zHrPayrollVarianceHeadcount>;

export const zHrPayrollVarianceView = z.object({
  run: zHrPayrollVarianceRunMeta,
  baselineRun: zHrPayrollVarianceBaselineMeta.nullable(),
  availableBaselines: z.array(zHrPayrollVarianceAvailableBaseline),
  totals: zHrPayrollVarianceTotals,
  headcount: zHrPayrollVarianceHeadcount,
  departments: z.array(zHrPayrollVarianceDepartmentRow),
  rows: z.array(zHrPayrollVarianceRow),
  totalRowCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type HrPayrollVarianceView = z.infer<typeof zHrPayrollVarianceView>;
