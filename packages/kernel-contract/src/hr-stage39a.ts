// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39A (#10359 S39A-1, #10360 S39A-2, docs/plan/payroll.md section 38):
// Per-worked-day recurring allowance basis, Chuyen can attendance bonus policy CRUD,
// attendance-driven payroll preview/sync, self-service progress, and actual multi-branch payroll cost contracts.
import { z } from 'zod';
import { zHrMonth, zHrWage } from './hr.ts';
import { HR_RUN_STATUSES, zHrDays } from './hr-payroll.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_RECURRING_ALLOWANCE_CALC_BASES = ['flat_monthly', 'per_worked_day'] as const;
export type HrRecurringAllowanceCalcBasis = (typeof HR_RECURRING_ALLOWANCE_CALC_BASES)[number];

export const HR_BRANCH_ALLOCATION_METHODS = ['hours_weighted', 'home_location'] as const;
export type HrBranchAllocationMethod = (typeof HR_BRANCH_ALLOCATION_METHODS)[number];

export const HR_ATTENDANCE_BONUS_POLICY_SCOPES = ['branch_department', 'branch', 'department', 'org_default'] as const;
export type HrAttendanceBonusPolicyScope = (typeof HR_ATTENDANCE_BONUS_POLICY_SCOPES)[number];

export const HR_ATTENDANCE_PAY_CHECK_CODES = [
  'chuyen_can_near_miss',
  'meal_pit_cap_exceeded',
  'branch_labor_cost_spike',
  'legacy_snapshot_missing',
] as const;
export type HrAttendancePayCheckCode = (typeof HR_ATTENDANCE_PAY_CHECK_CODES)[number];

const zPositiveBonusAmount = zHrWage.refine((v) => !/^0+(\.0+)?$/.test(v), 'bonusAmount must be greater than 0');
const zPolicyName = z.string().trim().min(1).max(120).refine(noNul, 'no NUL character');

function decimalDayNum(value: string): number {
  return Number.parseFloat(value);
}

export const zHrDayWithin31 = zHrDays.refine((v) => decimalDayNum(v) <= 31, 'days must be at most 31');
export const zHrProrateCapDays = zHrDays.refine(
  (v) => decimalDayNum(v) > 0 && decimalDayNum(v) <= 31,
  'prorateCapDays must be greater than 0 and at most 31',
);

export const zHrAttendanceBonusPolicyList = z.strictObject({
  legalEntityId: zId.optional(),
  activeOnly: z.boolean().default(false),
  workLocationId: zId.nullable().optional(),
  departmentId: zId.nullable().optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrAttendanceBonusPolicyList = z.input<typeof zHrAttendanceBonusPolicyList>;

export const zHrAttendanceBonusPolicyCreate = z
  .strictObject({
    legalEntityId: zId.optional(),
    name: zPolicyName,
    bonusAmount: zPositiveBonusAmount,
    maxLateCount: z.number().int().min(0).max(31).default(0),
    maxEarlyLeaveCount: z.number().int().min(0).max(31).default(0),
    maxUnpaidLeaveDays: zHrDayWithin31.default('0'),
    minWorkedDays: zHrProrateCapDays.nullable().optional(),
    allowMissingCheckout: z.boolean().default(false),
    workLocationId: zId.nullable().optional(),
    departmentId: zId.nullable().optional(),
    effectiveFrom: zLocalDate.nullable().optional(),
    effectiveTo: zLocalDate.nullable().optional(),
  })
  .refine(
    (v) =>
      v.effectiveFrom === undefined ||
      v.effectiveFrom === null ||
      v.effectiveTo === undefined ||
      v.effectiveTo === null ||
      v.effectiveTo >= v.effectiveFrom,
    { message: 'effectiveTo must be on or after effectiveFrom', path: ['effectiveTo'] },
  );
export type HrAttendanceBonusPolicyCreate = z.input<typeof zHrAttendanceBonusPolicyCreate>;

export const zHrAttendanceBonusPolicyUpdate = z
  .strictObject({
    policyId: zId,
    name: zPolicyName.optional(),
    bonusAmount: zPositiveBonusAmount.optional(),
    maxLateCount: z.number().int().min(0).max(31).optional(),
    maxEarlyLeaveCount: z.number().int().min(0).max(31).optional(),
    maxUnpaidLeaveDays: zHrDayWithin31.optional(),
    minWorkedDays: zHrProrateCapDays.nullable().optional(),
    allowMissingCheckout: z.boolean().optional(),
    workLocationId: zId.nullable().optional(),
    departmentId: zId.nullable().optional(),
    active: z.boolean().optional(),
    effectiveFrom: zLocalDate.nullable().optional(),
    effectiveTo: zLocalDate.nullable().optional(),
  })
  .refine(
    (v) =>
      v.effectiveFrom === undefined ||
      v.effectiveFrom === null ||
      v.effectiveTo === undefined ||
      v.effectiveTo === null ||
      v.effectiveTo >= v.effectiveFrom,
    { message: 'effectiveTo must be on or after effectiveFrom', path: ['effectiveTo'] },
  );
export type HrAttendanceBonusPolicyUpdate = z.input<typeof zHrAttendanceBonusPolicyUpdate>;

export const zHrAttendanceBonusPolicyRef = z.strictObject({
  policyId: zId,
});
export type HrAttendanceBonusPolicyRef = z.infer<typeof zHrAttendanceBonusPolicyRef>;

export const zHrAttendanceBonusPolicyView = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  bonusAmount: z.string(),
  maxLateCount: z.number().int(),
  maxEarlyLeaveCount: z.number().int(),
  maxUnpaidLeaveDays: z.string(),
  minWorkedDays: z.string().nullable(),
  allowMissingCheckout: z.boolean(),
  workLocationId: zId.nullable(),
  workLocationName: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  active: z.boolean(),
  effectiveFrom: z.string().nullable(),
  effectiveTo: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrAttendanceBonusPolicyView = z.infer<typeof zHrAttendanceBonusPolicyView>;

export const zHrAttendanceBonusPolicyActionResult = z.object({
  policyId: zId,
  active: z.boolean(),
});
export type HrAttendanceBonusPolicyActionResult = z.infer<typeof zHrAttendanceBonusPolicyActionResult>;

export const zHrAttendancePayDeterministicCheck = z.object({
  code: z.enum(HR_ATTENDANCE_PAY_CHECK_CODES),
  severity: z.enum(['info', 'warn', 'critical']),
  count: z.number().int().min(0),
  aliases: z.array(z.string()),
  summaryVi: z.string(),
  summaryEn: z.string(),
  llmCost: z.literal(0),
});
export type HrAttendancePayDeterministicCheck = z.infer<typeof zHrAttendancePayDeterministicCheck>;

export const zHrAttendancePayPerDayAllowanceItem = z.object({
  allowanceId: zId,
  code: z.string(),
  label: z.string(),
  dailyRate: z.string(),
  prorateCapDays: z.string().nullable(),
  effectiveDays: z.string(),
  capped: z.boolean(),
  amount: z.string(),
  taxExemptAmount: z.string(),
  taxableAmount: z.string(),
  capLimit: z.string().nullable(),
  capExceeded: z.boolean(),
});
export type HrAttendancePayPerDayAllowanceItem = z.infer<typeof zHrAttendancePayPerDayAllowanceItem>;

export const zHrAttendancePayPreviewAsk = z.strictObject({
  runId: zId,
});
export type HrAttendancePayPreviewAsk = z.infer<typeof zHrAttendancePayPreviewAsk>;

export const zHrAttendancePayPreviewRow = z.object({
  lineId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  homeLocationId: zId.nullable(),
  homeLocationName: z.string().nullable(),
  standardDays: z.string(),
  workedDays: z.string(),
  lateCount: z.number().int().min(0),
  earlyLeaveCount: z.number().int().min(0),
  unpaidLeaveDays: z.string(),
  missingCheckoutCount: z.number().int().min(0),
  policyId: zId.nullable(),
  policyName: z.string().nullable(),
  policyScope: z.enum(HR_ATTENDANCE_BONUS_POLICY_SCOPES).nullable(),
  qualified: z.boolean(),
  nearMiss: z.boolean(),
  nearMissReason: z.string().nullable(),
  failedReasons: z.array(z.string()),
  computedAttendanceBonus: z.string(),
  currentAttendanceBonus: z.string(),
  attendanceBonusDiff: z.string(),
  attendanceBonusManualOverride: z.boolean(),
  perDayAllowances: z.array(zHrAttendancePayPerDayAllowanceItem),
  computedPerDayAllowanceTotal: z.string(),
  computedPerDayTaxExemptTotal: z.string(),
  computedPerDayTaxableTotal: z.string(),
  currentPerDayAllowanceTotal: z.string(),
  perDayAllowanceDiff: z.string(),
  allowancesManualOverride: z.boolean(),
  mealPitCapExceeded: z.boolean(),
  hasDiff: z.boolean(),
});
export type HrAttendancePayPreviewRow = z.infer<typeof zHrAttendancePayPreviewRow>;

export const zHrAttendancePayPreviewResult = z.object({
  runId: zId,
  legalEntityId: zId,
  month: z.string(),
  runStatus: z.enum(HR_RUN_STATUSES),
  standardWorkingDays: z.string(),
  llmCost: z.literal(0),
  rows: z.array(zHrAttendancePayPreviewRow),
  totals: z.object({
    employeeCount: z.number().int().min(0),
    qualifiedCount: z.number().int().min(0),
    forfeitedCount: z.number().int().min(0),
    nearMissCount: z.number().int().min(0),
    manualOverrideCount: z.number().int().min(0),
    mealPitCapExceededCount: z.number().int().min(0),
    changedLineCount: z.number().int().min(0),
    computedAttendanceBonusTotal: z.string(),
    currentAttendanceBonusTotal: z.string(),
    attendanceBonusDiffTotal: z.string(),
    computedPerDayAllowanceTotal: z.string(),
    computedPerDayTaxExemptTotal: z.string(),
    computedPerDayTaxableTotal: z.string(),
    currentPerDayAllowanceTotal: z.string(),
    perDayAllowanceDiffTotal: z.string(),
  }),
  deterministicChecks: z.array(zHrAttendancePayDeterministicCheck),
});
export type HrAttendancePayPreviewResult = z.infer<typeof zHrAttendancePayPreviewResult>;

export const zHrRunSyncAttendancePay = z.strictObject({
  runId: zId,
  resetManualOverridesForLineId: zId.optional(),
});
export type HrRunSyncAttendancePay = z.infer<typeof zHrRunSyncAttendancePay>;

export const zHrRunSyncAttendancePayResult = z.object({
  runId: zId,
  lines: z.number().int().min(0),
  syncedAttendanceBonusLines: z.number().int().min(0),
  syncedPerDayAllowanceLines: z.number().int().min(0),
  skippedManualOverrideLines: z.number().int().min(0),
  branchAllocationCount: z.number().int().min(0),
});
export type HrRunSyncAttendancePayResult = z.infer<typeof zHrRunSyncAttendancePayResult>;

export const zHrSelfAttendancePayAsk = z.strictObject({
  month: zHrMonth.optional(),
});
export type HrSelfAttendancePayAsk = z.infer<typeof zHrSelfAttendancePayAsk>;

export const zHrSelfAttendancePayResult = z.object({
  month: z.string(),
  asOfDate: z.string(),
  employeeId: zId,
  legalEntityId: zId,
  metrics: z.object({
    standardDays: z.string(),
    workedDays: z.string(),
    paidLeaveDays: z.string(),
    unpaidLeaveDays: z.string(),
    lateCount: z.number().int().min(0),
    earlyLeaveCount: z.number().int().min(0),
    missingCheckoutCount: z.number().int().min(0),
  }),
  attendanceBonus: z
    .object({
      policyId: zId,
      policyName: z.string(),
      policyScope: z.enum(HR_ATTENDANCE_BONUS_POLICY_SCOPES),
      bonusAmount: z.string(),
      thresholds: z.object({
        maxLateCount: z.number().int().min(0),
        maxEarlyLeaveCount: z.number().int().min(0),
        maxUnpaidLeaveDays: z.string(),
        minWorkedDays: z.string().nullable(),
        allowMissingCheckout: z.boolean(),
      }),
      qualified: z.boolean(),
      nearMiss: z.boolean(),
      nearMissReason: z.string().nullable(),
      failedReasons: z.array(z.string()),
      awardedAmount: z.string(),
      forfeitedAmount: z.string(),
      remainingMargins: z.object({
        lateRemaining: z.number().int(),
        earlyLeaveRemaining: z.number().int(),
        unpaidLeaveDaysRemaining: z.string(),
        workedDaysShortfall: z.string(),
        missingCheckoutAllowed: z.boolean(),
      }),
    })
    .nullable(),
  perWorkedDayAllowances: z.array(
    z.object({
      allowanceId: zId,
      code: z.string(),
      label: z.string(),
      dailyRate: z.string(),
      prorateCapDays: z.string().nullable(),
      effectiveDays: z.string(),
      capped: z.boolean(),
      accruedAmount: z.string(),
      taxExemptAmount: z.string(),
      taxableAmount: z.string(),
      capLimit: z.string().nullable(),
      capExceeded: z.boolean(),
    }),
  ),
  perWorkedDayTotals: z.object({
    accruedTotal: z.string(),
    taxExemptTotal: z.string(),
    taxableTotal: z.string(),
    mealCapMonthlyLimit: z.string(),
    mealAccruedAmount: z.string(),
    mealTaxExemptUsed: z.string(),
    mealCapRemaining: z.string(),
    mealCapExceeded: z.boolean(),
  }),
});
export type HrSelfAttendancePayResult = z.infer<typeof zHrSelfAttendancePayResult>;

export const zHrBranchPayrollCostAsk = z.strictObject({
  runId: zId.optional(),
  month: zHrMonth.optional(),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrBranchPayrollCostAsk = z.input<typeof zHrBranchPayrollCostAsk>;

export const zHrBranchPayrollCostRow = z.object({
  workLocationId: zId.nullable(),
  workLocationCode: z.string().nullable(),
  workLocationName: z.string(),
  employeeCount: z.number().int().min(0),
  grossVnd: z.string(),
  employerBhxhVnd: z.string(),
  employerBhytVnd: z.string(),
  employerBhtnVnd: z.string(),
  employerUnionVnd: z.string(),
  overtimeVnd: z.string(),
  attendanceBonusVnd: z.string(),
  perDayAllowanceVnd: z.string(),
  netVnd: z.string(),
  employerCostVnd: z.string(),
  floaterHoursLent: z.string(),
  floaterHoursBorrowed: z.string(),
  floaterCostLentVnd: z.string(),
  floaterCostBorrowedVnd: z.string(),
  netFloaterCostVnd: z.string(),
  allocationMethod: z.enum(HR_BRANCH_ALLOCATION_METHODS),
  priorMonthEmployerCostVnd: z.string().nullable(),
  momDeltaVnd: z.string().nullable(),
  momDeltaPct: z.string().nullable(),
});
export type HrBranchPayrollCostRow = z.infer<typeof zHrBranchPayrollCostRow>;

export const zHrBranchFloaterTransferRow = z.object({
  fromWorkLocationId: zId.nullable(),
  fromWorkLocationCode: z.string().nullable(),
  fromWorkLocationName: z.string(),
  toWorkLocationId: zId.nullable(),
  toWorkLocationCode: z.string().nullable(),
  toWorkLocationName: z.string(),
  floaterEmployeeCount: z.number().int().min(0),
  hours: z.string(),
  costVnd: z.string(),
});
export type HrBranchFloaterTransferRow = z.infer<typeof zHrBranchFloaterTransferRow>;

export const zHrBranchPayrollCostResult = z.object({
  legalEntityId: zId,
  runId: zId.nullable(),
  month: z.string(),
  runStatus: z.enum(HR_RUN_STATUSES).nullable(),
  hasBranches: z.boolean(),
  frozen: z.boolean(),
  frozenAt: z.string().nullable(),
  legacySnapshotMissing: z.boolean().default(false),
  computedAt: z.string().nullable(),
  llmCost: z.literal(0),
  branches: z.array(zHrBranchPayrollCostRow),
  floaterTransfers: z.array(zHrBranchFloaterTransferRow),
  totals: z.object({
    employeeCount: z.number().int().min(0),
    grossVnd: z.string(),
    employerBhxhVnd: z.string(),
    employerBhytVnd: z.string(),
    employerBhtnVnd: z.string(),
    employerUnionVnd: z.string(),
    overtimeVnd: z.string(),
    attendanceBonusVnd: z.string(),
    perDayAllowanceVnd: z.string(),
    netVnd: z.string(),
    employerCostVnd: z.string(),
    floaterHoursLent: z.string(),
    floaterHoursBorrowed: z.string(),
    floaterCostLentVnd: z.string(),
    floaterCostBorrowedVnd: z.string(),
    runGrossVnd: z.string(),
    runNetVnd: z.string(),
    runEmployerCostVnd: z.string(),
    reconciliationDriftVnd: z.string(),
  }),
  priorMonth: z
    .object({
      month: z.string(),
      runId: zId.nullable(),
      employerCostVnd: z.string(),
      momDeltaVnd: z.string(),
      momDeltaPct: z.string().nullable(),
    })
    .nullable(),
  deterministicChecks: z.array(zHrAttendancePayDeterministicCheck),
});
export type HrBranchPayrollCostResult = z.infer<typeof zHrBranchPayrollCostResult>;

export const zHrBranchPayrollCostExportAsk = z.strictObject({
  runId: zId.optional(),
  month: zHrMonth.optional(),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrBranchPayrollCostExportAsk = z.input<typeof zHrBranchPayrollCostExportAsk>;

export const zHrBranchPayrollCostExportResult = z.object({
  filename: z.string(),
  mimeType: z.literal('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  base64: z.string(),
  sha256: z.string(),
  branchCount: z.number().int().min(0),
  totalEmployerCostVnd: z.string(),
});
export type HrBranchPayrollCostExportResult = z.infer<typeof zHrBranchPayrollCostExportResult>;
