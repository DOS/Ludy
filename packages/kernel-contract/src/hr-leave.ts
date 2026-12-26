// SPDX-License-Identifier: AGPL-3.0-only
// Employee annual leave ledger & statutory balance (issue #3394, #2540 slice 1c-2, docs/plan/payroll.md section 5 rows 3 & 6.7, section 7, ADR-0046).
import { z } from 'zod';
import {
  HR_LEAVE_CATEGORIES,
  HR_STATUSES,
  leaveBaselineMeetsCategoryFloor,
  zHrAnnualLeaveBaseline,
} from './hr.ts';
import { HR_RUN_STATUSES, zHrMonth, zHrRuleRef } from './hr-payroll.ts';
import { zHrAbsenceOverlap } from './hr-team.ts';
import { zId, zLocalDate, zLocalizationPack } from './schemas.ts';

export const HR_LEAVE_ENTRY_KINDS = ['opening_balance', 'annual_leave', 'personal_paid', 'unpaid_leave', 'sickness_bhxh', 'maternity_bhxh', 'comp_off'] as const;
export type HrLeaveEntryKind = (typeof HR_LEAVE_ENTRY_KINDS)[number];

export const HR_LEAVE_REQUEST_KINDS = ['annual_leave', 'personal_paid', 'unpaid_leave', 'sickness_bhxh', 'maternity_bhxh', 'comp_off'] as const;
export type HrLeaveRequestKind = (typeof HR_LEAVE_REQUEST_KINDS)[number];

export const HR_LEAVE_REQUEST_STATUSES = ['pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled'] as const;
export type HrLeaveRequestStatus = (typeof HR_LEAVE_REQUEST_STATUSES)[number];

export const HR_LEAVE_WORKWEEKS = ['mon_fri', 'mon_sat', 'all_days'] as const;
export type HrLeaveWorkweek = (typeof HR_LEAVE_WORKWEEKS)[number];

export const zHrLeaveYear = z.string().regex(/^\d{4}$/, 'YYYY');

// Non-negative decimal string supporting 0..366 with up to 2 decimal places (matches ludy_hr.payroll_leave_entry.days numeric(6, 2)).
// `unpaid_leave` entries sync into `zHrPayrollInputs.unpaidLeaveDays` (`zHrDays`, at most 1 decimal place), so write-time validation
// enforces at most 1 significant decimal place on `unpaid_leave` rather than accepting 2 decimals and failing on sync.
export const zHrLeaveDays = z
  .string()
  .trim()
  .regex(/^(?:366(?:\.0{1,2})?|36[0-5](?:\.\d{1,2})?|3[0-5]\d(?:\.\d{1,2})?|[12]\d{2}(?:\.\d{1,2})?|\d{1,2}(?:\.\d{1,2})?)$/, 'leave days 0..366');

export const HR_UNPAID_LEAVE_PRECISION_RE = /^\d{1,3}(?:\.\d0?)?$/;

export const zHrLeaveSet = z
  .strictObject({
    employeeId: zId,
    month: zHrMonth,
    kind: z.enum(HR_LEAVE_ENTRY_KINDS),
    days: zHrLeaveDays,
    approved: z.boolean().default(true),
  })
  .refine((v) => v.kind !== 'unpaid_leave' || HR_UNPAID_LEAVE_PRECISION_RE.test(v.days), {
    message: 'unpaid_leave supports at most 1 decimal place',
    path: ['days'],
  });
export type HrLeaveSet = z.input<typeof zHrLeaveSet>;

export const zHrLeaveDelete = z.strictObject({
  entryId: zId,
});
export type HrLeaveDelete = z.infer<typeof zHrLeaveDelete>;

export const zHrLeaveWritten = z.object({
  employeeId: zId,
  entryId: zId.nullable(),
  deleted: z.boolean(),
});
export type HrLeaveWritten = z.infer<typeof zHrLeaveWritten>;

export const zHrLeaveBalanceAsk = z
  .strictObject({
    employeeId: zId,
    year: zHrLeaveYear,
    category: z.enum(HR_LEAVE_CATEGORIES).default('standard'),
    standardAnnualDays: zHrAnnualLeaveBaseline.optional(),
    asOfMonth: zHrMonth.optional(),
    workweek: z.enum(HR_LEAVE_WORKWEEKS).optional(),
  })
  .refine((v) => v.asOfMonth === undefined || v.asOfMonth.startsWith(`${v.year}-`), {
    message: 'asOfMonth must be within year',
    path: ['asOfMonth'],
  })
  .refine((v) => v.standardAnnualDays === undefined || leaveBaselineMeetsCategoryFloor(v.category, v.standardAnnualDays), {
    message: 'standardAnnualDays cannot be below the statutory minimum for category',
    path: ['standardAnnualDays'],
  });
export type HrLeaveBalanceAsk = z.input<typeof zHrLeaveBalanceAsk>;

export const zHrLeaveEntryView = z.object({
  id: zId,
  employeeId: zId,
  month: z.string(),
  kind: z.enum(HR_LEAVE_ENTRY_KINDS),
  days: z.string(),
  approved: z.boolean(),
});
export type HrLeaveEntryView = z.infer<typeof zHrLeaveEntryView>;

export const zHrLeaveBalanceSummary = z.object({
  year: z.string(),
  eligibleMonths: z.number().int(),
  entitlementDays: z.string(),
  seniorityYears: z.number().int(),
  seniorityDays: z.string(),
  totalEntitlementDays: z.string(),
  openingDays: z.string(),
  takenAnnualDays: z.string(),
  signedBalanceDays: z.string(),
  remainingAnnualDays: z.string(),
  exceededAnnualDays: z.string(),
  personalPaidDays: z.string(),
  unpaidDaysByMonth: z.record(z.string(), z.string()),
  sicknessBhxhDays: z.string(),
  maternityBhxhDays: z.string(),
  sicknessBhxhDaysByMonth: z.record(z.string(), z.string()),
  maternityBhxhDaysByMonth: z.record(z.string(), z.string()),
  rulesUsed: z.array(zHrRuleRef),
});
export type HrLeaveBalanceSummary = z.infer<typeof zHrLeaveBalanceSummary>;

export const zHrLeaveBalanceResult = z.object({
  employeeId: zId,
  year: z.string(),
  category: z.enum(HR_LEAVE_CATEGORIES),
  hireDate: z.string(),
  endedOn: z.string().nullable(),
  entries: z.array(zHrLeaveEntryView),
  balance: zHrLeaveBalanceSummary,
});
export type HrLeaveBalanceResult = z.infer<typeof zHrLeaveBalanceResult>;

export const zHrLeaveRequestDays = zHrLeaveDays.refine((v) => Number(v) > 0, 'leave request days must be > 0');

export const zHrLeaveNote = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((v) => !v.includes('\u0000'), 'no NUL character');

export const zHrBhxhCertificateNo = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((v) => !v.includes('\u0000'), 'no NUL character');

export const zHrSelfManagedDepartment = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  code: z.string().nullable(),
});
export type HrSelfManagedDepartment = z.infer<typeof zHrSelfManagedDepartment>;

export const zHrSelfProfileAsk = z.strictObject({});
export type HrSelfProfileAsk = z.infer<typeof zHrSelfProfileAsk>;

export const zHrSelfProfile = z.object({
  linked: z.boolean(),
  employeeId: zId.nullable(),
  displayName: z.string().nullable(),
  legalEntityId: zId.nullable(),
  legalEntityName: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  departmentManagerName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  status: z.enum(HR_STATUSES).nullable(),
  hireDate: z.string().nullable(),
  endedOn: z.string().nullable(),
  managesDepartmentCount: z.number().int().nonnegative(),
  managedDepartments: z.array(zHrSelfManagedDepartment),
});
export type HrSelfProfile = z.infer<typeof zHrSelfProfile>;

export const zHrSelfLeaveBalanceAsk = z
  .strictObject({
    year: zHrLeaveYear,
    category: z.enum(HR_LEAVE_CATEGORIES).default('standard'),
    standardAnnualDays: zHrAnnualLeaveBaseline.optional(),
    asOfMonth: zHrMonth.optional(),
    workweek: z.enum(HR_LEAVE_WORKWEEKS).optional(),
  })
  .refine((v) => v.asOfMonth === undefined || v.asOfMonth.startsWith(`${v.year}-`), {
    message: 'asOfMonth must be within year',
    path: ['asOfMonth'],
  })
  .refine((v) => v.standardAnnualDays === undefined || leaveBaselineMeetsCategoryFloor(v.category, v.standardAnnualDays), {
    message: 'standardAnnualDays cannot be below the statutory minimum for category',
    path: ['standardAnnualDays'],
  });
export type HrSelfLeaveBalanceAsk = z.input<typeof zHrSelfLeaveBalanceAsk>;

export const zHrSelfLeaveBalanceResult = z.object({
  linked: z.boolean(),
  employeeId: zId.nullable(),
  year: z.string(),
  category: z.enum(HR_LEAVE_CATEGORIES),
  hireDate: z.string().nullable(),
  endedOn: z.string().nullable(),
  entries: z.array(zHrLeaveEntryView),
  balance: zHrLeaveBalanceSummary.nullable(),
});
export type HrSelfLeaveBalanceResult = z.infer<typeof zHrSelfLeaveBalanceResult>;

export const zHrLeaveRequestRef = z.strictObject({ requestId: zId });
export type HrLeaveRequestRef = z.infer<typeof zHrLeaveRequestRef>;

export const zHrLeaveRequestView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  month: z.string(),
  startOn: z.string(),
  endOn: z.string(),
  kind: z.enum(HR_LEAVE_REQUEST_KINDS),
  days: z.string(),
  status: z.enum(HR_LEAVE_REQUEST_STATUSES),
  reason: z.string().nullable(),
  decisionNote: z.string().nullable(),
  l1ApproverUserId: zId.nullable(),
  l1ApproverName: z.string().nullable(),
  l1ActedAt: z.string().nullable(),
  finalActedBy: zId.nullable(),
  finalActedByName: z.string().nullable(),
  finalActedAt: z.string().nullable(),
  payrollLeaveEntryId: zId.nullable(),
  hospitalDischargeOn: z.string().nullable().optional(),
  bhxhCertificateNo: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  teammateOverlaps: z.array(zHrAbsenceOverlap).optional(),
});
export type HrLeaveRequestView = z.infer<typeof zHrLeaveRequestView>;

export const zHrSelfLeaveRequestList = z.strictObject({
  scope: z.enum(['mine', 'team', 'all']).default('all'),
  status: z.enum(HR_LEAVE_REQUEST_STATUSES).optional(),
  year: zHrLeaveYear.optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrSelfLeaveRequestList = z.input<typeof zHrSelfLeaveRequestList>;

export const zHrSelfLeaveRequestSubmit = z
  .strictObject({
    startOn: zLocalDate,
    endOn: zLocalDate,
    kind: z.enum(HR_LEAVE_REQUEST_KINDS),
    days: zHrLeaveRequestDays,
    reason: zHrLeaveNote.optional(),
    hospitalDischargeOn: zLocalDate.optional(),
    bhxhCertificateNo: zHrBhxhCertificateNo.optional(),
  })
  .refine((v) => v.endOn >= v.startOn, {
    message: 'endOn must be on or after startOn',
    path: ['endOn'],
  })
  .refine((v) => v.startOn.slice(0, 7) === v.endOn.slice(0, 7), {
    message: 'leave request must stay within a single month',
    path: ['endOn'],
  })
  .refine((v) => v.kind !== 'unpaid_leave' || HR_UNPAID_LEAVE_PRECISION_RE.test(v.days), {
    message: 'unpaid_leave supports at most 1 decimal place',
    path: ['days'],
  })
  .refine(
    (v) =>
      v.kind === 'sickness_bhxh' ||
      v.kind === 'maternity_bhxh' ||
      (v.hospitalDischargeOn === undefined && v.bhxhCertificateNo === undefined),
    {
      message: 'BHXH claim fields apply only to sickness_bhxh or maternity_bhxh',
      path: ['hospitalDischargeOn'],
    },
  );
export type HrSelfLeaveRequestSubmit = z.input<typeof zHrSelfLeaveRequestSubmit>;

export const zHrSelfLeaveSubmitResult = z.object({
  requestId: zId,
  status: z.enum(['pending_l1', 'pending_final']),
  overlapCount: z.number().int().nonnegative(),
  effectiveWorkdays: z.number().int().nonnegative().optional(),
  excludedHolidayCount: z.number().int().nonnegative().optional(),
  compensatoryWorkdayCount: z.number().int().nonnegative().optional(),
});
export type HrSelfLeaveSubmitResult = z.infer<typeof zHrSelfLeaveSubmitResult>;

export const zHrLeaveRequestList = z.strictObject({
  status: z.enum(HR_LEAVE_REQUEST_STATUSES).optional(),
  departmentId: zId.optional(),
  legalEntityId: zId.optional(),
  employeeId: zId.optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrLeaveRequestList = z.input<typeof zHrLeaveRequestList>;

export const zHrLeaveRequestDecide = z.strictObject({
  requestId: zId,
  note: zHrLeaveNote.optional(),
});
export type HrLeaveRequestDecide = z.input<typeof zHrLeaveRequestDecide>;

export const zHrLeaveRequestActionResult = z.object({
  requestId: zId,
  status: z.enum(HR_LEAVE_REQUEST_STATUSES),
  payrollLeaveEntryId: zId.nullable(),
});
export type HrLeaveRequestActionResult = z.infer<typeof zHrLeaveRequestActionResult>;

export const zHrSelfPayslipsList = z.strictObject({
  limit: z.number().int().min(1).max(120).default(24),
});
export type HrSelfPayslipsList = z.input<typeof zHrSelfPayslipsList>;

export const zHrSelfPayslipSummary = z.object({
  lineId: zId,
  runId: zId,
  month: z.string(),
  status: z.enum(HR_RUN_STATUSES),
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  gross: z.string(),
  net: z.string(),
  approvedAt: z.string().nullable(),
});
export type HrSelfPayslipSummary = z.infer<typeof zHrSelfPayslipSummary>;

// ============================================================================
// Stage 11B (#6514, S11-2): Annual Leave Year-End Carry-Over, Q1 Expiry & Payout Settlement
// ============================================================================

export const HR_LEAVE_CARRYOVER_STATUSES = ['preview', 'committed', 'expired', 'settled', 'cancelled'] as const;
export type HrLeaveCarryoverStatus = (typeof HR_LEAVE_CARRYOVER_STATUSES)[number];

export const HR_LEAVE_CARRYOVER_PAYOUT_MODES = ['none', 'excess', 'all'] as const;
export type HrLeaveCarryoverPayoutMode = (typeof HR_LEAVE_CARRYOVER_PAYOUT_MODES)[number];

export const HR_CARRYOVER_DEFAULT_MAX_DAYS = '5';
export const HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY = '03-31';
export const HR_CARRYOVER_DEFAULT_ANNUAL_DAYS = '12';

const zCarryoverYear = z.number().int().min(2000).max(2101);
const zExpiryMonthDay = z
  .string()
  .trim()
  .regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'MM-DD');

export const zHrLeaveCarryoverView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentName: z.string().nullable(),
  fromYear: z.number().int(),
  toYear: z.number().int(),
  unusedDays: z.string(),
  carriedDays: z.string(),
  usedCarriedDays: z.string(),
  remainingCarriedDays: z.string(),
  expiresOn: zLocalDate,
  payoutDays: z.string(),
  payoutAmount: z.string(),
  maxCarryoverDays: z.string(),
  annualDaysDefault: z.string(),
  status: z.enum(HR_LEAVE_CARRYOVER_STATUSES),
  payrollAdjustmentId: zId.nullable(),
  adjustmentMonth: z.string().nullable(),
  committedBy: zId.nullable(),
  committedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrLeaveCarryoverView = z.infer<typeof zHrLeaveCarryoverView>;

export const zHrLeaveCarryoverSummaryTotals = z.object({
  totalEntries: z.number().int().nonnegative(),
  previewCount: z.number().int().nonnegative(),
  committedCount: z.number().int().nonnegative(),
  expiredCount: z.number().int().nonnegative(),
  settledCount: z.number().int().nonnegative(),
  expiringSoonCount: z.number().int().nonnegative(),
  totalUnusedDays: z.string(),
  totalCarriedDays: z.string(),
  totalUsedCarriedDays: z.string(),
  totalRemainingCarriedDays: z.string(),
  totalPayoutDays: z.string(),
  totalPayoutAmount: z.string(),
});
export type HrLeaveCarryoverSummaryTotals = z.infer<typeof zHrLeaveCarryoverSummaryTotals>;

export const zHrLeaveCarryoverList = z.strictObject({
  fromYear: zCarryoverYear.optional(),
  toYear: zCarryoverYear.optional(),
  legalEntityId: zId.optional(),
  employeeId: zId.optional(),
  status: z.enum(HR_LEAVE_CARRYOVER_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrLeaveCarryoverList = z.input<typeof zHrLeaveCarryoverList>;

export const zHrLeaveCarryoverListResult = z.object({
  items: z.array(zHrLeaveCarryoverView),
  summary: zHrLeaveCarryoverSummaryTotals,
});
export type HrLeaveCarryoverListResult = z.infer<typeof zHrLeaveCarryoverListResult>;

export const zHrLeaveCarryoverPreview = z
  .strictObject({
    fromYear: z.number().int().min(2000).max(2100),
    toYear: z.number().int().min(2001).max(2101),
    legalEntityId: zId.optional(),
    employeeIds: z.array(zId).min(1).max(200).optional(),
    maxCarryoverDays: zHrLeaveDays.default(HR_CARRYOVER_DEFAULT_MAX_DAYS),
    expiryMonthDay: zExpiryMonthDay.default(HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY),
    annualDaysDefault: zHrAnnualLeaveBaseline.default(HR_CARRYOVER_DEFAULT_ANNUAL_DAYS),
    payoutMode: z.enum(HR_LEAVE_CARRYOVER_PAYOUT_MODES).default('none'),
    workweek: z.enum(HR_LEAVE_WORKWEEKS).optional(),
  })
  .refine((v) => v.toYear === v.fromYear + 1, {
    message: 'toYear must be fromYear + 1',
    path: ['toYear'],
  });
export type HrLeaveCarryoverPreview = z.input<typeof zHrLeaveCarryoverPreview>;

export const zHrLeaveCarryoverPreviewResult = z.object({
  fromYear: z.number().int(),
  toYear: z.number().int(),
  expiresOn: zLocalDate,
  maxCarryoverDays: z.string(),
  annualDaysDefault: z.string(),
  payoutMode: z.enum(HR_LEAVE_CARRYOVER_PAYOUT_MODES),
  createdOrUpdatedCount: z.number().int().nonnegative(),
  skippedExistingCount: z.number().int().nonnegative(),
  totalUnusedDays: z.string(),
  totalCarriedDays: z.string(),
  totalPayoutDays: z.string(),
  totalPayoutAmount: z.string(),
  entries: z.array(zHrLeaveCarryoverView),
});
export type HrLeaveCarryoverPreviewResult = z.infer<typeof zHrLeaveCarryoverPreviewResult>;

export const zHrLeaveCarryoverCommit = z
  .strictObject({
    fromYear: z.number().int().min(2000).max(2100),
    toYear: z.number().int().min(2001).max(2101),
    legalEntityId: zId.optional(),
    entryIds: z.array(zId).min(1).max(200).optional(),
  })
  .refine((v) => v.toYear === v.fromYear + 1, {
    message: 'toYear must be fromYear + 1',
    path: ['toYear'],
  });
export type HrLeaveCarryoverCommit = z.input<typeof zHrLeaveCarryoverCommit>;

export const zHrLeaveCarryoverCommitResult = z.object({
  fromYear: z.number().int(),
  toYear: z.number().int(),
  committedCount: z.number().int().nonnegative(),
  openingBalanceUpdatedCount: z.number().int().nonnegative(),
  entries: z.array(zHrLeaveCarryoverView),
});
export type HrLeaveCarryoverCommitResult = z.infer<typeof zHrLeaveCarryoverCommitResult>;

export const zHrLeaveCarryoverExpire = z.strictObject({
  toYear: z.number().int().min(2001).max(2101).optional(),
  asOfDate: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});
export type HrLeaveCarryoverExpire = z.input<typeof zHrLeaveCarryoverExpire>;

export const zHrLeaveCarryoverExpireResult = z.object({
  asOfDate: zLocalDate,
  expiredCount: z.number().int().nonnegative(),
  totalForfeitedDays: z.string(),
  entries: z.array(zHrLeaveCarryoverView),
});
export type HrLeaveCarryoverExpireResult = z.infer<typeof zHrLeaveCarryoverExpireResult>;

export const zHrLeaveCarryoverSettle = z.strictObject({
  entryId: zId,
  adjustmentMonth: zHrMonth,
  settleRemainingCarried: z.boolean().default(false),
  reason: zHrLeaveNote.optional(),
});
export type HrLeaveCarryoverSettle = z.input<typeof zHrLeaveCarryoverSettle>;

export const zHrLeaveCarryoverSettleOffboarding = z.strictObject({
  employeeId: zId,
  endedOn: zLocalDate.optional(),
  adjustmentMonth: zHrMonth,
  annualDaysDefault: zHrAnnualLeaveBaseline.optional(),
  reason: zHrLeaveNote.optional(),
});
export type HrLeaveCarryoverSettleOffboarding = z.input<typeof zHrLeaveCarryoverSettleOffboarding>;

export const zHrLeaveCarryoverSettleResult = z.object({
  entry: zHrLeaveCarryoverView,
  payrollAdjustmentId: zId,
  adjustmentMonth: zHrMonth,
  payoutDays: z.string(),
  payoutAmount: z.string(),
});
export type HrLeaveCarryoverSettleResult = z.infer<typeof zHrLeaveCarryoverSettleResult>;

export const zHrLeaveCarryoverCancel = z.strictObject({
  entryId: zId,
});
export type HrLeaveCarryoverCancel = z.input<typeof zHrLeaveCarryoverCancel>;

export const zHrLeaveCarryoverCancelResult = z.object({
  entryId: zId,
  status: z.literal('cancelled'),
});
export type HrLeaveCarryoverCancelResult = z.infer<typeof zHrLeaveCarryoverCancelResult>;
