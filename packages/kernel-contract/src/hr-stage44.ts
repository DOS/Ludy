// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 44 (S44-1, #12703, docs/plan/payroll.md Section 46):
// Contract schemas for 1-click Leave Preview (`hr.self.leave.preview`) and
// role-differentiated Team Out-of-Office Calendar (`hr.team.leave_calendar.read`),
// supporting both Vietnam (`vn`) and Global (`global`) localization packs.
import { z } from 'zod';
import { zHrEffectiveHolidayItem } from './hr-attendance.ts';
import { HR_LEAVE_REQUEST_KINDS, zHrLeaveRequestDays } from './hr-leave.ts';
import { HR_TEAM_MANAGER_COVERAGE_RISK_LEVELS } from './hr-stage29.ts';
import {
  HR_TEAM_ABSENCE_MAX_SPAN_DAYS,
  HR_TEAM_ABSENCE_SOURCES,
  zHrAbsenceOverlap,
} from './hr-team.ts';
import { zId, zLocalDate, zLocalizationPack } from './schemas.ts';

export const HR_SELF_LEAVE_HALF_DAY_STEP_RE = /^\d{1,3}(?:\.(?:0|00|5|50))?$/;

export const HR_LEAVE_PAYROLL_IMPACT_KINDS = [
  'paid_no_deduction',
  'unpaid_prorata',
  'vn_bhxh_fund',
  'global_statutory_or_unpaid',
] as const;
export type HrLeavePayrollImpactKind = (typeof HR_LEAVE_PAYROLL_IMPACT_KINDS)[number];

export const HR_LEAVE_PAYROLL_IMPACT_NOTE_CODES = [
  'paid_leave_no_deduction',
  'unpaid_prorata_estimated',
  'unpaid_no_prior_payslip',
  'vn_bhxh_social_insurance_fund',
  'global_statutory_or_unpaid_policy',
] as const;
export type HrLeavePayrollImpactNoteCode = (typeof HR_LEAVE_PAYROLL_IMPACT_NOTE_CODES)[number];

export const HR_TEAM_LEAVE_CALENDAR_VIEW_MODES = ['two_week', 'month'] as const;
export type HrTeamLeaveCalendarViewMode = (typeof HR_TEAM_LEAVE_CALENDAR_VIEW_MODES)[number];

export const HR_TEAM_LEAVE_CALENDAR_CAPABILITIES = ['staff_peer', 'l1_manager', 'hr_admin'] as const;
export type HrTeamLeaveCalendarCapability = (typeof HR_TEAM_LEAVE_CALENDAR_CAPABILITIES)[number];

export const HR_TEAM_LEAVE_CALENDAR_ENTRY_STATUSES = [
  'approved',
  'pending_l1',
  'pending_final',
] as const;
export type HrTeamLeaveCalendarEntryStatus =
  (typeof HR_TEAM_LEAVE_CALENDAR_ENTRY_STATUSES)[number];

export const HR_TEAM_LEAVE_CALENDAR_APPROVAL_STAGES = ['l1', 'final'] as const;
export type HrTeamLeaveCalendarApprovalStage =
  (typeof HR_TEAM_LEAVE_CALENDAR_APPROVAL_STAGES)[number];

function isoSpanDaysInclusive(startOn: string, endOn: string): number {
  const [sy, sm, sd] = startOn.split('-').map(Number) as [number, number, number];
  const [ey, em, ed] = endOn.split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000) + 1;
}

// ============================================================================
// 1. hr.self.leave.preview
// ============================================================================

export const zHrSelfLeavePreviewInput = z
  .strictObject({
    startOn: zLocalDate,
    endOn: zLocalDate,
    kind: z.enum(HR_LEAVE_REQUEST_KINDS),
    days: zHrLeaveRequestDays.optional(),
  })
  .refine((v) => v.endOn >= v.startOn, {
    message: 'endOn must be on or after startOn',
    path: ['endOn'],
  })
  .refine((v) => v.startOn.slice(0, 7) === v.endOn.slice(0, 7), {
    message: 'leave request must stay within a single month',
    path: ['endOn'],
  })
  .refine((v) => v.days === undefined || HR_SELF_LEAVE_HALF_DAY_STEP_RE.test(v.days), {
    message: 'leave days must use 0.5-day increments',
    path: ['days'],
  });
export type HrSelfLeavePreviewInput = z.input<typeof zHrSelfLeavePreviewInput>;

export const zHrSelfLeaveBalancePreview = z.object({
  beforeDays: z.string().nullable(),
  afterDays: z.string().nullable(),
  carryoverUsedDays: z.string(),
  compOffBeforeHours: z.string(),
  compOffAfterHours: z.string(),
  exceedsBalance: z.boolean(),
});
export type HrSelfLeaveBalancePreview = z.infer<typeof zHrSelfLeaveBalancePreview>;

export const zHrSelfLeaveOverlapMember = z.object({
  employeeId: zId,
  employeeName: z.string(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  source: z.enum(HR_TEAM_ABSENCE_SOURCES),
});
export type HrSelfLeaveOverlapMember = z.infer<typeof zHrSelfLeaveOverlapMember>;

export const zHrSelfLeaveTeamOverlap = z.object({
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  activeHeadcount: z.number().int().nonnegative(),
  overlappingCount: z.number().int().nonnegative(),
  coveragePctBefore: z.number().int().min(0).max(100),
  coveragePctAfter: z.number().int().min(0).max(100),
  riskLevel: z.enum(HR_TEAM_MANAGER_COVERAGE_RISK_LEVELS),
  overlappingMembers: z.array(zHrSelfLeaveOverlapMember),
});
export type HrSelfLeaveTeamOverlap = z.infer<typeof zHrSelfLeaveTeamOverlap>;

export const zHrSelfLeavePayrollImpact = z.object({
  localizationPack: zLocalizationPack,
  currency: z.string(),
  impactKind: z.enum(HR_LEAVE_PAYROLL_IMPACT_KINDS),
  estimatedDeductionAmount: z.string().nullable(),
  dailyRateBasis: z.string().nullable(),
  attendanceBonusAtRisk: z.boolean(),
  noteCode: z.enum(HR_LEAVE_PAYROLL_IMPACT_NOTE_CODES),
});
export type HrSelfLeavePayrollImpact = z.infer<typeof zHrSelfLeavePayrollImpact>;

export const zHrSelfLeavePreviewResult = z.object({
  startOn: zLocalDate,
  endOn: zLocalDate,
  kind: z.enum(HR_LEAVE_REQUEST_KINDS),
  requestedDays: z.string(),
  effectiveWorkdays: z.number().int().nonnegative(),
  excludedHolidayCount: z.number().int().nonnegative(),
  compensatoryWorkdayCount: z.number().int().nonnegative(),
  holidaysInRange: z.array(zHrEffectiveHolidayItem),
  balancePreview: zHrSelfLeaveBalancePreview,
  teamOverlap: zHrSelfLeaveTeamOverlap,
  payrollImpact: zHrSelfLeavePayrollImpact,
});
export type HrSelfLeavePreviewResult = z.infer<typeof zHrSelfLeavePreviewResult>;

// ============================================================================
// 2. hr.team.leave_calendar.read
// ============================================================================

export const zHrTeamLeaveCalendarReadInput = z
  .strictObject({
    startOn: zLocalDate,
    endOn: zLocalDate,
    viewMode: z.enum(HR_TEAM_LEAVE_CALENDAR_VIEW_MODES).default('two_week'),
    legalEntityId: zId.optional(),
    departmentId: zId.optional(),
    workLocationId: zId.optional(),
    includePending: z.boolean().default(true),
  })
  .refine((v) => v.endOn >= v.startOn, {
    message: 'endOn must be on or after startOn',
    path: ['endOn'],
  })
  .refine((v) => isoSpanDaysInclusive(v.startOn, v.endOn) <= HR_TEAM_ABSENCE_MAX_SPAN_DAYS, {
    message: `calendar range cannot exceed ${HR_TEAM_ABSENCE_MAX_SPAN_DAYS} days`,
    path: ['endOn'],
  });
export type HrTeamLeaveCalendarReadInput = z.input<typeof zHrTeamLeaveCalendarReadInput>;

export const zHrTeamLeaveCalendarOutTodayItem = z.object({
  requestId: zId,
  source: z.enum(HR_TEAM_ABSENCE_SOURCES),
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  days: z.string(),
  isSelf: z.boolean(),
});
export type HrTeamLeaveCalendarOutTodayItem = z.infer<typeof zHrTeamLeaveCalendarOutTodayItem>;

export const zHrTeamLeaveCalendarStripDay = z.object({
  date: zLocalDate,
  activeHeadcount: z.number().int().nonnegative(),
  approvedCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  coveragePct: z.number().int().min(0).max(100),
  projectedCoveragePct: z.number().int().min(0).max(100),
  riskLevel: z.enum(HR_TEAM_MANAGER_COVERAGE_RISK_LEVELS),
  isHoliday: z.boolean(),
  isCompensatoryWorkday: z.boolean(),
});
export type HrTeamLeaveCalendarStripDay = z.infer<typeof zHrTeamLeaveCalendarStripDay>;

export const zHrTeamLeaveCalendarDepartmentOption = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  code: z.string().nullable(),
  activeHeadcount: z.number().int().nonnegative(),
  isManaged: z.boolean(),
});
export type HrTeamLeaveCalendarDepartmentOption = z.infer<
  typeof zHrTeamLeaveCalendarDepartmentOption
>;

export const zHrTeamLeaveCalendarWorkLocationOption = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  code: z.string().nullable(),
});
export type HrTeamLeaveCalendarWorkLocationOption = z.infer<
  typeof zHrTeamLeaveCalendarWorkLocationOption
>;

export const zHrTeamLeaveCalendarEntry = z.object({
  id: zId,
  source: z.enum(HR_TEAM_ABSENCE_SOURCES),
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  days: z.string(),
  status: z.enum(HR_TEAM_LEAVE_CALENDAR_ENTRY_STATUSES),
  isSelf: z.boolean(),
  kind: z.enum(HR_LEAVE_REQUEST_KINDS).nullable(),
  reason: z.string().nullable(),
  canAct: z.boolean(),
  canApprove: z.boolean(),
  canReject: z.boolean(),
  canCancel: z.boolean(),
  approvalStage: z.enum(HR_TEAM_LEAVE_CALENDAR_APPROVAL_STAGES).nullable(),
  isSelfBlocked: z.boolean(),
  coverageBeforePct: z.number().int().min(0).max(100).nullable(),
  coverageAfterPct: z.number().int().min(0).max(100).nullable(),
  teammateOverlaps: z.array(zHrAbsenceOverlap),
});
export type HrTeamLeaveCalendarEntry = z.infer<typeof zHrTeamLeaveCalendarEntry>;

export const zHrTeamLeaveCalendarReadResult = z.object({
  viewerCapability: z.enum(HR_TEAM_LEAVE_CALENDAR_CAPABILITIES),
  localizationPack: zLocalizationPack,
  startOn: zLocalDate,
  endOn: zLocalDate,
  viewMode: z.enum(HR_TEAM_LEAVE_CALENDAR_VIEW_MODES),
  today: zLocalDate,
  holidays: z.array(zHrEffectiveHolidayItem),
  whoIsOutToday: z.array(zHrTeamLeaveCalendarOutTodayItem),
  next14DaysStrip: z.array(zHrTeamLeaveCalendarStripDay),
  departments: z.array(zHrTeamLeaveCalendarDepartmentOption),
  workLocations: z.array(zHrTeamLeaveCalendarWorkLocationOption),
  entries: z.array(zHrTeamLeaveCalendarEntry),
});
export type HrTeamLeaveCalendarReadResult = z.infer<typeof zHrTeamLeaveCalendarReadResult>;

// ============================================================================
// 3. Stage 44 S44-2 (#12704): AI Ly 4 Deterministic Checks, Metered Brief & AI Status
// ============================================================================

export const HR_LEAVE_CALENDAR_CHECK_CODES = [
  'leave_department_coverage_drop',
  'leave_pending_sla_overdue',
  'leave_balance_or_carryover_risk',
  'leave_vn_global_pack_guard',
] as const;
export type HrLeaveCalendarCheckCode = (typeof HR_LEAVE_CALENDAR_CHECK_CODES)[number];

export const HR_LEAVE_CALENDAR_CHECK_SEVERITIES = ['info', 'warn', 'block'] as const;
export type HrLeaveCalendarCheckSeverity = (typeof HR_LEAVE_CALENDAR_CHECK_SEVERITIES)[number];

export const HR_LEAVE_CALENDAR_AI_MODES = [
  'used',
  'off',
  'over_budget',
  'rate_limited',
  'refused',
  'unavailable',
  'not_requested',
] as const;
export type HrLeaveCalendarAiMode = (typeof HR_LEAVE_CALENDAR_AI_MODES)[number];

export const HR_LEAVE_CALENDAR_BRIEF_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
  'not_requested',
] as const;
export type HrLeaveCalendarBriefAiReason = (typeof HR_LEAVE_CALENDAR_BRIEF_AI_REASONS)[number];

export const zHrTeamLeaveCalendarAiStatusInput = z.strictObject({
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  workLocationId: zId.optional(),
  expectedCapability: z.enum(['l1_manager', 'hr_admin']).optional(),
  requiredDepartmentIds: z.array(zId).max(1000).optional(),
  requiredLegalEntityIds: z.array(zId).max(200).optional(),
});
export type HrTeamLeaveCalendarAiStatusInput = z.input<typeof zHrTeamLeaveCalendarAiStatusInput>;

export const zHrTeamLeaveCalendarAiStatusResult = z.strictObject({
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrTeamLeaveCalendarAiStatusResult = z.infer<typeof zHrTeamLeaveCalendarAiStatusResult>;

export const zHrTeamLeaveCalendarBriefInput = z
  .strictObject({
    startOn: zLocalDate,
    endOn: zLocalDate,
    legalEntityId: zId.optional(),
    departmentId: zId.optional(),
    workLocationId: zId.optional(),
    lang: z.enum(['vi', 'en']).default('vi'),
    checksOnly: z.boolean().optional(),
    withAi: z.boolean().optional(),
  })
  .refine((v) => v.endOn >= v.startOn, {
    message: 'endOn must be on or after startOn',
    path: ['endOn'],
  })
  .refine((v) => isoSpanDaysInclusive(v.startOn, v.endOn) <= HR_TEAM_ABSENCE_MAX_SPAN_DAYS, {
    message: `calendar range cannot exceed ${HR_TEAM_ABSENCE_MAX_SPAN_DAYS} days`,
    path: ['endOn'],
  });
export type HrTeamLeaveCalendarBriefInput = z.input<typeof zHrTeamLeaveCalendarBriefInput>;

export const zHrLeaveCalendarCheck = z.strictObject({
  code: z.enum(HR_LEAVE_CALENDAR_CHECK_CODES),
  severity: z.enum(HR_LEAVE_CALENDAR_CHECK_SEVERITIES),
  count: z.number().int().nonnegative(),
  llmCost: z.literal(0),
  aliases: z.array(z.string()),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type HrLeaveCalendarCheck = z.infer<typeof zHrLeaveCalendarCheck>;

export const zHrTeamLeaveCalendarBriefResult = z.strictObject({
  viewerCapability: z.enum(['l1_manager', 'hr_admin']),
  localizationPack: zLocalizationPack,
  startOn: zLocalDate,
  endOn: zLocalDate,
  checks: z.array(zHrLeaveCalendarCheck),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
  llmCost: z.number().int().nonnegative(),
  aiMode: z.enum(HR_LEAVE_CALENDAR_AI_MODES),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_LEAVE_CALENDAR_BRIEF_AI_REASONS),
  }),
  generatedAt: z.string(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type HrTeamLeaveCalendarBriefResult = z.infer<typeof zHrTeamLeaveCalendarBriefResult>;

export const zHrTeamLeaveCalendarBriefAuditInput = z.strictObject({
  startOn: zLocalDate,
  endOn: zLocalDate,
  lang: z.enum(['vi', 'en']),
  aiOk: z.boolean(),
  aiMode: z.enum(HR_LEAVE_CALENDAR_AI_MODES),
  checkCount: z.number().int().nonnegative(),
  flaggedCheckCount: z.number().int().nonnegative(),
  blockingCheckCount: z.number().int().nonnegative(),
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  workLocationId: zId.optional(),
  expectedCapability: z.enum(['l1_manager', 'hr_admin']).optional(),
  requiredDepartmentIds: z.array(zId).max(1000).optional(),
  requiredLegalEntityIds: z.array(zId).max(200).optional(),
});
export type HrTeamLeaveCalendarBriefAuditInput = z.infer<
  typeof zHrTeamLeaveCalendarBriefAuditInput
>;
