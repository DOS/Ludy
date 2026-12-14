// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 27 (S27-2, #8651): Atomic Settle-and-Close & 1-Click 4-Sheet Offboarding Pack (.xlsx) Contracts.
// Zero new DB tables, zero cross-module SQL, zero unsealed CCCD/MST/BHXH tokens or raw certificate_03_ref in exports.
import { z } from 'zod';
import { HR_SEVERANCE_TERMINATION_REASONS } from './hr.ts';
import { HR_DECLARATION_MAX_PEOPLE } from './hr-declarations.ts';
import { zHrOffboardingNote } from './hr-stage8d.ts';
import { zId, zLocalDate, zPeriodMonth } from './schemas.ts';

export const zHrOffboardingPackAsk = z.strictObject({
  month: zPeriodMonth,
  legalEntityId: zId.optional(),
});
export type HrOffboardingPackAsk = z.infer<typeof zHrOffboardingPackAsk>;

export const zHrOffboardingPackEmployeePreview = z.object({
  employeeId: zId,
  displayName: z.string(),
  departmentName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  employeeStatus: z.enum(['active', 'ended']),
  endedOn: zLocalDate.nullable(),
  erased: z.boolean(),
  unreturnedAssetsCount: z.number().int().nonnegative(),
  pendingTasksCount: z.number().int().nonnegative(),
  completedOrWaivedTasksCount: z.number().int().nonnegative(),
  pendingLeaveRequestsCount: z.number().int().nonnegative(),
  pendingAttendanceCorrectionsCount: z.number().int().nonnegative(),
  unconfirmedTimesheetsCount: z.number().int().nonnegative(),
  openSalaryAdvancesCount: z.number().int().nonnegative(),
  openSalaryAdvanceAmount: z.string(),
  blockingItemsCount: z.number().int().nonnegative(),
  blocked: z.boolean(),
  unusedLeaveDays: z.string(),
  estimatedLeavePayoutAmount: z.string(),
  severanceAmount: z.string(),
  payrollGross: z.string(),
  payrollPit: z.string(),
  payrollNet: z.string(),
  totalSettlementAmount: z.string(),
  certificate03Issued: z.boolean(),
  pitAuthorizationStatus: z.string().nullable(),
  d02DecreaseIncluded: z.boolean(),
  eligibleToSettle: z.boolean(),
  unemploymentInsuredMonths: z.number().int().nonnegative().optional(),
  priorSettledMonths: z.number().int().nonnegative().optional(),
  severanceInputsIncomplete: z.boolean().optional(),
});
export type HrOffboardingPackEmployeePreview = z.infer<typeof zHrOffboardingPackEmployeePreview>;

export const zHrOffboardingPackSummary = z.object({
  legalEntityId: zId,
  legalEntityName: z.string(),
  month: zPeriodMonth,
  ready: z.boolean(),
  totalDepartingCount: z.number().int().nonnegative(),
  settledCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  readyToCloseCount: z.number().int().nonnegative(),
  totalFinalPayNet: z.string(),
  totalUnusedLeavePayout: z.string(),
  totalAdvanceClawback: z.string(),
  totalSeverance: z.string(),
  totalEstimatedSettlement: z.string(),
  certificate03IssuedCount: z.number().int().nonnegative(),
  d02DecreaseCount: z.number().int().nonnegative(),
  employees: z.array(zHrOffboardingPackEmployeePreview),
  warnings: z.array(z.string()),
});
export type HrOffboardingPackSummary = z.infer<typeof zHrOffboardingPackSummary>;

export const zHrOffboardingPackExportResult = z.object({
  filename: z.string(),
  mimeType: z.literal('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  xlsxBase64: z.string(),
  month: zPeriodMonth,
  legalEntityId: zId,
  departingCount: z.number().int().nonnegative(),
  settledCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  d02DecreaseCount: z.number().int().nonnegative(),
  certificate03IssuedCount: z.number().int().nonnegative(),
});
export type HrOffboardingPackExportResult = z.infer<typeof zHrOffboardingPackExportResult>;

export const zHrOffboardingSettleAndCloseAsk = z.strictObject({
  month: zPeriodMonth,
  legalEntityId: zId.optional(),
  employeeIds: z.array(zId).min(1).max(HR_DECLARATION_MAX_PEOPLE),
  endedOn: zLocalDate.optional(),
  markEnded: z.boolean().default(true),
  revokeWorkspaceAccess: z.boolean().default(false),
  issueCertificates: z.boolean().default(true),
  overrideNote: zHrOffboardingNote.nullable().optional(),
  terminationReason: z.enum(HR_SEVERANCE_TERMINATION_REASONS).optional(),
});
export type HrOffboardingSettleAndCloseAsk = z.input<typeof zHrOffboardingSettleAndCloseAsk>;

export const zHrOffboardingD02DecreaseRow = z.object({
  employeeId: zId,
  name: z.string(),
  effectiveOn: zLocalDate,
  contractType: z.string(),
  wageRetirement: z.string(),
  wageSickness: z.string(),
  wageAccident: z.string(),
  wageHealth: z.string(),
  wageUnemployment: z.string(),
  note: z.string(),
});
export type HrOffboardingD02DecreaseRow = z.infer<typeof zHrOffboardingD02DecreaseRow>;

export const zHrOffboardingSettleAndCloseEmployeeResult = z.object({
  employeeId: zId,
  endedOn: zLocalDate,
  employeeStatus: z.enum(['active', 'ended']),
  revokedUserId: zId.nullable(),
  completedSettlementTasks: z.number().int().nonnegative(),
  unusedLeaveDays: z.string(),
  estimatedLeavePayoutAmount: z.string(),
  severanceAmount: z.string(),
  openAdvanceBalance: z.string(),
  totalSettlementAmount: z.string(),
  certificate03Issued: z.boolean(),
  certificate03Ref: z.string().nullable(),
  unemploymentInsuredMonths: z.number().int().nonnegative().optional(),
  priorSettledMonths: z.number().int().nonnegative().optional(),
  severanceInputsIncomplete: z.boolean().optional(),
  settlementTaskId: zId.nullable().optional(),
  payrollRunId: zId.nullable().optional(),
  payrollLineId: zId.nullable().optional(),
  settlementPersistence: z
    .enum([
      'synced_to_draft_payroll',
      'already_in_frozen_payroll',
      'recorded_pending_adjustment_run',
      'recorded_on_settlement_task',
    ])
    .optional(),
});
export type HrOffboardingSettleAndCloseEmployeeResult = z.infer<
  typeof zHrOffboardingSettleAndCloseEmployeeResult
>;

export const zHrOffboardingSettleAndCloseResult = z.object({
  month: zPeriodMonth,
  legalEntityId: zId,
  settledCount: z.number().int().nonnegative(),
  certificatesIssuedCount: z.number().int().nonnegative(),
  totalLeavePayoutAmount: z.string(),
  totalSeveranceAmount: z.string(),
  totalAdvanceBalance: z.string(),
  totalSettlementAmount: z.string(),
  d02DecreaseCount: z.number().int().nonnegative(),
  d02DecreaseRows: z.array(zHrOffboardingD02DecreaseRow),
  employees: z.array(zHrOffboardingSettleAndCloseEmployeeResult),
});
export type HrOffboardingSettleAndCloseResult = z.infer<typeof zHrOffboardingSettleAndCloseResult>;
