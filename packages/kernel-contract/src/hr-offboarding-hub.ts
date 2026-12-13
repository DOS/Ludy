// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 27 (S27-1, #8650): 1-Click Offboarding Settlement Hub & Inline Metered Ly Blocker Explainer.
import { z } from 'zod';
import { PAYROLL_RUN_STATUSES, zHrMonth } from './hr-payroll.ts';
import { zLocalDate as zDate, zId } from './schemas.ts';

export const HR_OFFBOARDING_BLOCKER_CODES = [
  'unreturned_assets',
  'pending_tasks',
  'pending_leave',
  'pending_attendance_corrections',
  'unconfirmed_timesheets',
  'open_salary_advances',
  'missing_tax_code',
  'missing_insurance_no',
  'settlement_not_synced',
] as const;
export type HrOffboardingBlockerCode = (typeof HR_OFFBOARDING_BLOCKER_CODES)[number];

export const HR_OFFBOARDING_CERT03_READINESS = ['issued', 'eligible', 'missing_tax_code'] as const;
export type HrOffboardingCert03Readiness = (typeof HR_OFFBOARDING_CERT03_READINESS)[number];

export const HR_OFFBOARDING_D02_READINESS = ['ready', 'needs_insurance_no', 'reported'] as const;
export type HrOffboardingD02Readiness = (typeof HR_OFFBOARDING_D02_READINESS)[number];

export const HR_OFFBOARDING_HUB_AI_STATES = ['used', 'off', 'over_budget', 'error'] as const;
export type HrOffboardingHubAiState = (typeof HR_OFFBOARDING_HUB_AI_STATES)[number];

export const zHrOffboardingSettlementHubInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
});
export type HrOffboardingSettlementHubInput = z.input<typeof zHrOffboardingSettlementHubInput>;

export const zHrOffboardingHubBlockerCounts = z.object({
  unreturned_assets: z.number().int().nonnegative(),
  pending_tasks: z.number().int().nonnegative(),
  pending_leave: z.number().int().nonnegative(),
  pending_attendance_corrections: z.number().int().nonnegative(),
  unconfirmed_timesheets: z.number().int().nonnegative(),
  open_salary_advances: z.number().int().nonnegative(),
  missing_tax_code: z.number().int().nonnegative(),
  missing_insurance_no: z.number().int().nonnegative(),
  settlement_not_synced: z.number().int().nonnegative(),
});
export type HrOffboardingHubBlockerCounts = z.infer<typeof zHrOffboardingHubBlockerCounts>;

export const zHrOffboardingHubEmployeeRow = z.object({
  employeeId: zId,
  displayName: z.string(),
  jobTitle: z.string().nullable(),
  departmentName: z.string().nullable(),
  employeeStatus: z.enum(['active', 'ended']),
  endedOn: zDate.nullable(),
  asOfDate: zDate,
  inTargetMonth: z.boolean(),
  estimatedFinalPayNet: z.string(),
  unusedLeaveDays: z.string(),
  leavePayoutEstimate: z.string(),
  openAdvanceClawbackTotal: z.string(),
  severanceEstimate: z.string(),
  totalNetPayable: z.string(),
  payrollRunId: zId.nullable(),
  payrollRunStatus: z.enum(PAYROLL_RUN_STATUSES).nullable(),
  payrollLineId: zId.nullable(),
  settlementSynced: z.boolean(),
  unreturnedAssetsCount: z.number().int().nonnegative(),
  pendingTasksCount: z.number().int().nonnegative(),
  pendingLeaveRequestsCount: z.number().int().nonnegative(),
  pendingAttendanceCorrectionsCount: z.number().int().nonnegative(),
  unconfirmedTimesheetsCount: z.number().int().nonnegative(),
  openSalaryAdvancesCount: z.number().int().nonnegative(),
  blockingItemsCount: z.number().int().nonnegative(),
  cert03Readiness: z.enum(HR_OFFBOARDING_CERT03_READINESS),
  d02DecreaseReadiness: z.enum(HR_OFFBOARDING_D02_READINESS),
  d02DecreaseListed: z.boolean(),
  blockers: z.array(z.enum(HR_OFFBOARDING_BLOCKER_CODES)),
});
export type HrOffboardingHubEmployeeRow = z.infer<typeof zHrOffboardingHubEmployeeRow>;

export const zHrOffboardingHubTotals = z.object({
  employeeCount: z.number().int().nonnegative(),
  readyCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  erasedCount: z.number().int().nonnegative(),
  estimatedFinalPayNet: z.string(),
  unusedLeaveDays: z.string(),
  leavePayoutEstimate: z.string(),
  openAdvanceClawbackTotal: z.string(),
  severanceEstimate: z.string(),
  totalNetPayable: z.string(),
  unreturnedAssetsCount: z.number().int().nonnegative(),
  pendingTasksCount: z.number().int().nonnegative(),
  pendingLeaveRequestsCount: z.number().int().nonnegative(),
  pendingAttendanceCorrectionsCount: z.number().int().nonnegative(),
  unconfirmedTimesheetsCount: z.number().int().nonnegative(),
  openSalaryAdvancesCount: z.number().int().nonnegative(),
  cert03IssuedCount: z.number().int().nonnegative(),
  cert03EligibleCount: z.number().int().nonnegative(),
  cert03MissingTaxCodeCount: z.number().int().nonnegative(),
  d02ReadyCount: z.number().int().nonnegative(),
  d02NeedsInsuranceNoCount: z.number().int().nonnegative(),
  d02ReportedCount: z.number().int().nonnegative(),
});
export type HrOffboardingHubTotals = z.infer<typeof zHrOffboardingHubTotals>;

export const zHrOffboardingSettlementHubResult = z.object({
  month: zHrMonth,
  legalEntityId: zId,
  legalEntityName: z.string(),
  totals: zHrOffboardingHubTotals,
  blockerCounts: zHrOffboardingHubBlockerCounts,
  employees: z.array(zHrOffboardingHubEmployeeRow),
});
export type HrOffboardingSettlementHubResult = z.infer<typeof zHrOffboardingSettlementHubResult>;

export const zHrOffboardingExplainBlockersInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrOffboardingExplainBlockersInput = z.input<typeof zHrOffboardingExplainBlockersInput>;

export const zHrOffboardingAiAuditInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId,
  outcome: z.enum(HR_OFFBOARDING_HUB_AI_STATES),
  language: z.enum(['vi', 'en']),
  employeeCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  cert03MissingTaxCodeCount: z.number().int().nonnegative(),
  d02NeedsInsuranceNoCount: z.number().int().nonnegative(),
});
export type HrOffboardingAiAuditInput = z.input<typeof zHrOffboardingAiAuditInput>;

export const zHrOffboardingExplainBlockersResult = z.object({
  ai: z.enum(HR_OFFBOARDING_HUB_AI_STATES),
  tainted: z.literal(true),
  month: zHrMonth,
  legalEntityId: zId,
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrOffboardingExplainBlockersResult = z.infer<typeof zHrOffboardingExplainBlockersResult>;
