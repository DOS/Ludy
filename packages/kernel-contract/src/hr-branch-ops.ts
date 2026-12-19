// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-2 (#9862, docs/plan/payroll.md section 36):
// Multi-branch staffing gap detection, cross-branch floater ranking, and salary-safe branch attendance & labor cost summary.
// Branch managers NEVER receive VND labor cost or salary fields; laborCost is omitted completely for non-admin callers.
import { z } from 'zod';
import { HR_OVERTIME_DAY_TYPES, zHrOtCapWarning } from './hr-overtime.ts';
import { zHrMonth } from './hr-payroll.ts';
import { zHrWage } from './hr.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_BRANCH_GAP_SEVERITIES = ['warn', 'critical'] as const;
export type HrBranchGapSeverity = (typeof HR_BRANCH_GAP_SEVERITIES)[number];

export const zHrShiftCoverageBranchGapsAsk = z
  .strictObject({
    legalEntityId: zId.optional(),
    workLocationId: zId.optional(),
    departmentId: zId.optional(),
    weekStart: zLocalDate.optional(),
    dateFrom: zLocalDate.optional(),
    dateTo: zLocalDate.optional(),
    includeCandidates: z.boolean().default(true),
  })
  .refine(
    (v) =>
      (v.dateFrom === undefined && v.dateTo === undefined) ||
      (v.dateFrom !== undefined && v.dateTo !== undefined && v.dateFrom <= v.dateTo),
    {
      message: 'dateFrom and dateTo must both be provided with dateFrom <= dateTo',
      path: ['dateTo'],
    },
  );
export type HrShiftCoverageBranchGapsAsk = z.input<typeof zHrShiftCoverageBranchGapsAsk>;

export const zHrShiftCoverageBranchFloaterCandidate = z.object({
  employeeId: zId,
  displayName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  homeLocationId: zId.nullable(),
  homeLocationCode: z.string().nullable(),
  homeLocationName: z.string().nullable(),
  isCrossBranch: z.boolean(),
  weeklyShiftCount: z.number().int().min(0),
  monthlyOtUsedHours: z.string(),
  monthlyOtRemainingHours: z.string(),
  annualOtUsedHours: z.string(),
  annualOtRemainingHours: z.string(),
  otCapWarnings: z.array(zHrOtCapWarning),
});
export type HrShiftCoverageBranchFloaterCandidate = z.infer<typeof zHrShiftCoverageBranchFloaterCandidate>;

export const zHrShiftCoverageBranchGap = z.object({
  targetId: zId,
  workLocationId: zId.nullable(),
  workLocationCode: z.string().nullable(),
  workLocationName: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  shiftTemplateId: zId,
  shiftCode: z.string(),
  shiftName: z.string(),
  workDate: zLocalDate,
  dayOfWeek: z.number().int().min(0).max(6),
  assignedCount: z.number().int().min(0),
  minHeadcount: z.number().int().min(0),
  targetHeadcount: z.number().int().min(0),
  shortfallMin: z.number().int().min(0),
  shortfallTarget: z.number().int().min(0),
  severity: z.enum(HR_BRANCH_GAP_SEVERITIES),
  candidates: z.array(zHrShiftCoverageBranchFloaterCandidate),
});
export type HrShiftCoverageBranchGap = z.infer<typeof zHrShiftCoverageBranchGap>;

export const zHrShiftCoverageBranchGapsResult = z.object({
  legalEntityId: zId,
  dateFrom: zLocalDate,
  dateTo: zLocalDate,
  criticalCount: z.number().int().min(0),
  warnCount: z.number().int().min(0),
  totalGaps: z.number().int().min(0),
  manageableLocationIds: z.array(zId),
  gaps: z.array(zHrShiftCoverageBranchGap),
});
export type HrShiftCoverageBranchGapsResult = z.infer<typeof zHrShiftCoverageBranchGapsResult>;

export const zHrBranchSummaryGet = z
  .strictObject({
    legalEntityId: zId.optional(),
    workLocationId: zId.optional(),
    month: zHrMonth.optional(),
    dateFrom: zLocalDate.optional(),
    dateTo: zLocalDate.optional(),
  })
  .refine(
    (v) =>
      (v.dateFrom === undefined && v.dateTo === undefined) ||
      (v.dateFrom !== undefined && v.dateTo !== undefined && v.dateFrom <= v.dateTo),
    {
      message: 'dateFrom and dateTo must both be provided with dateFrom <= dateTo',
      path: ['dateTo'],
    },
  );
export type HrBranchSummaryGet = z.input<typeof zHrBranchSummaryGet>;

export const zHrBranchSummaryOvertimeRuleTag = z.object({
  dayType: z.enum(HR_OVERTIME_DAY_TYPES),
  multiplierPercent: z.number().int().min(100),
  ruleId: z.string(),
  status: z.literal('commentary'),
});
export type HrBranchSummaryOvertimeRuleTag = z.infer<typeof zHrBranchSummaryOvertimeRuleTag>;

// Strictly owner/admin only: omitted completely for branch managers and all non-admin callers.
export const zHrBranchSummaryLaborCost = z.object({
  estimatedNormalCostVnd: zHrWage,
  estimatedOvertimeCostVnd: zHrWage,
  estimatedTotalLaborCostVnd: zHrWage,
  overtimeMultiplierRules: z.array(zHrBranchSummaryOvertimeRuleTag),
  employeesWithWageRateCount: z.number().int().min(0),
  employeesMissingWageRateCount: z.number().int().min(0),
});
export type HrBranchSummaryLaborCost = z.infer<typeof zHrBranchSummaryLaborCost>;

export const zHrBranchSummaryItem = z.object({
  workLocationId: zId,
  workLocationCode: z.string(),
  workLocationName: z.string(),
  managerUserId: zId.nullable(),
  scheduledShifts: z.number().int().min(0),
  targetHeadcountTotal: z.number().int().min(0),
  coveragePercent: z.number().min(0).max(100),
  understaffedCount: z.number().int().min(0),
  criticalUnderstaffedCount: z.number().int().min(0),
  workedHours: z.string(),
  lateCount: z.number().int().min(0),
  earlyLeaveCount: z.number().int().min(0),
  missingCheckoutCount: z.number().int().min(0),
  outOfZoneCount: z.number().int().min(0),
  overtimeHours: z.string(),
  otCapAlertCount: z.number().int().min(0),
  floaterHoursLent: z.string(),
  floaterHoursBorrowed: z.string(),
  laborCost: zHrBranchSummaryLaborCost.optional(),
});
export type HrBranchSummaryItem = z.infer<typeof zHrBranchSummaryItem>;

export const zHrBranchSummaryTotals = z.object({
  scheduledShifts: z.number().int().min(0),
  targetHeadcountTotal: z.number().int().min(0),
  coveragePercent: z.number().min(0).max(100),
  understaffedCount: z.number().int().min(0),
  criticalUnderstaffedCount: z.number().int().min(0),
  workedHours: z.string(),
  lateCount: z.number().int().min(0),
  earlyLeaveCount: z.number().int().min(0),
  missingCheckoutCount: z.number().int().min(0),
  outOfZoneCount: z.number().int().min(0),
  overtimeHours: z.string(),
  otCapAlertCount: z.number().int().min(0),
  floaterHoursLent: z.string(),
  floaterHoursBorrowed: z.string(),
  laborCost: zHrBranchSummaryLaborCost.optional(),
});
export type HrBranchSummaryTotals = z.infer<typeof zHrBranchSummaryTotals>;

export const zHrBranchSummaryResult = z.object({
  legalEntityId: zId,
  dateFrom: zLocalDate,
  dateTo: zLocalDate,
  includesLaborCost: z.boolean(),
  branches: z.array(zHrBranchSummaryItem),
  totals: zHrBranchSummaryTotals,
});
export type HrBranchSummaryResult = z.infer<typeof zHrBranchSummaryResult>;
