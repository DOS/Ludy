// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 45 (S45-1, #12889, docs/plan/payroll.md Section 47):
// Exception-First Time, OT & Pre-Payroll Freeze Workbench contract schemas,
// deterministic org timezone resolver, and batch-approve-clean result types
// for Vietnam (`vn`) and Global (`global`) localization packs.
import { z } from 'zod';
import { isGlobalPack } from './localization-pack.ts';
import { zId, zLocalDate, zLocalizationPack } from './schemas.ts';

export const zHrWorkbenchMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');

export const HR_ATTENDANCE_EXCEPTION_BUCKETS = [
  'missing_checkout',
  'geofence_kiosk_anomaly',
  'attendance_correction',
  'pending_overtime',
  'timesheet_dispute',
] as const;
export type HrAttendanceExceptionBucket = (typeof HR_ATTENDANCE_EXCEPTION_BUCKETS)[number];
export const zHrAttendanceExceptionBucket = z.enum(HR_ATTENDANCE_EXCEPTION_BUCKETS);

export const HR_ATTENDANCE_WORKBENCH_ANOMALY_KINDS = [
  'geofence_outside',
  'kiosk_offline_pending',
  'attendance_exception_pending',
] as const;
export type HrAttendanceWorkbenchAnomalyKind = (typeof HR_ATTENDANCE_WORKBENCH_ANOMALY_KINDS)[number];
export const zHrAttendanceWorkbenchAnomalyKind = z.enum(HR_ATTENDANCE_WORKBENCH_ANOMALY_KINDS);

export const HR_ATTENDANCE_WORKBENCH_VIEWER_CAPABILITIES = [
  'admin',
  'l1_manager',
  'operational_delegate',
  'branch_manager',
] as const;
export type HrAttendanceWorkbenchViewerCapability = (typeof HR_ATTENDANCE_WORKBENCH_VIEWER_CAPABILITIES)[number];
export const zHrAttendanceWorkbenchViewerCapability = z.enum(HR_ATTENDANCE_WORKBENCH_VIEWER_CAPABILITIES);

export const HR_ATTENDANCE_WORKBENCH_TIMESHEET_STATUSES = [
  'not_published',
  'draft',
  'published',
  'locked',
] as const;
export type HrAttendanceWorkbenchTimesheetStatus = (typeof HR_ATTENDANCE_WORKBENCH_TIMESHEET_STATUSES)[number];
export const zHrAttendanceWorkbenchTimesheetStatus = z.enum(HR_ATTENDANCE_WORKBENCH_TIMESHEET_STATUSES);

export const HR_ATTENDANCE_WORKBENCH_PAYROLL_STATUSES = [
  'none',
  'draft',
  'calculated',
  'approved',
  'paid',
  'closed',
] as const;
export type HrAttendanceWorkbenchPayrollStatus = (typeof HR_ATTENDANCE_WORKBENCH_PAYROLL_STATUSES)[number];
export const zHrAttendanceWorkbenchPayrollStatus = z.enum(HR_ATTENDANCE_WORKBENCH_PAYROLL_STATUSES);

export const HR_ATTENDANCE_WORKBENCH_SKIP_REASONS = [
  'duplicate',
  'not_found',
  'out_of_scope',
  'wrong_month',
  'not_pending',
  'self_approval',
  'l1_required',
  'ot_cap_breach',
  'period_or_payroll_locked',
  'employee_erased',
  'invalid_time_range',
] as const;
export type HrAttendanceWorkbenchSkipReason = (typeof HR_ATTENDANCE_WORKBENCH_SKIP_REASONS)[number];
export const zHrAttendanceWorkbenchSkipReason = z.enum(HR_ATTENDANCE_WORKBENCH_SKIP_REASONS);

export const HR_ATTENDANCE_WORKBENCH_BATCH_KINDS = [
  'attendance_correction',
  'pending_overtime',
] as const;
export type HrAttendanceWorkbenchBatchKind = (typeof HR_ATTENDANCE_WORKBENCH_BATCH_KINDS)[number];
export const zHrAttendanceWorkbenchBatchKind = z.enum(HR_ATTENDANCE_WORKBENCH_BATCH_KINDS);

export const HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS = 100 as const;

export const COUNTRY_DEFAULT_TIMEZONES: Readonly<Record<string, string>> = {
  VN: 'Asia/Ho_Chi_Minh',
  US: 'America/New_York',
  GB: 'Europe/London',
  SG: 'Asia/Singapore',
  AU: 'Australia/Sydney',
  CA: 'America/Toronto',
  DE: 'Europe/Berlin',
  FR: 'Europe/Paris',
  NL: 'Europe/Amsterdam',
  IE: 'Europe/Dublin',
  JP: 'Asia/Tokyo',
  HK: 'Asia/Hong_Kong',
  AE: 'Asia/Dubai',
  NZ: 'Pacific/Auckland',
  KR: 'Asia/Seoul',
  IN: 'Asia/Kolkata',
  XX: 'UTC',
};

/**
 * Resolves the canonical IANA timezone for an organization.
 * Vietnam (`vn`) pack resolves to `Asia/Ho_Chi_Minh`.
 * Global (`global`) pack resolves from the org's ISO country code and falls back to `UTC`
 * (never hardcoding `+07:00` or `Asia/Ho_Chi_Minh` for Global orgs).
 */
export function resolveOrgTimezone(org: {
  readonly localizationPack?: 'vn' | 'global' | null | undefined;
  readonly localization_pack?: 'vn' | 'global' | null | undefined;
  readonly countryCode?: string | null | undefined;
  readonly country_code?: string | null | undefined;
}): string {
  const globalPack = isGlobalPack(org);
  if (!globalPack) return 'Asia/Ho_Chi_Minh';
  const rawCode = (org.countryCode ?? org.country_code ?? '').trim().toUpperCase();
  if (rawCode && rawCode !== 'VN') {
    const mapped = COUNTRY_DEFAULT_TIMEZONES[rawCode];
    if (mapped) return mapped;
  }
  return 'UTC';
}

/** Formats `now` as `YYYY-MM-DD` in the given IANA timezone without hardcoded offsets. */
export function localDateInTimeZone(now: Date, timeZone: string): string {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  }
  const parts = formatter.formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

/** Formats `now` as `YYYY-MM` in the given IANA timezone. */
export function localMonthInTimeZone(now: Date, timeZone: string): string {
  return localDateInTimeZone(now, timeZone).slice(0, 7);
}

export const zHrAttendanceExceptionWorkbenchReadInput = z.strictObject({
  month: zHrWorkbenchMonth.optional(),
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  bucket: zHrAttendanceExceptionBucket.optional(),
});
export type HrAttendanceExceptionWorkbenchReadInput = z.infer<typeof zHrAttendanceExceptionWorkbenchReadInput>;

export const zHrAttendanceExceptionWorkbenchCounts = z.object({
  missing_checkout: z.number().int().min(0),
  geofence_kiosk_anomaly: z.number().int().min(0),
  attendance_correction: z.number().int().min(0),
  pending_overtime: z.number().int().min(0),
  timesheet_dispute: z.number().int().min(0),
  total: z.number().int().min(0),
  cleanApprovableCount: z.number().int().min(0),
});
export type HrAttendanceExceptionWorkbenchCounts = z.infer<typeof zHrAttendanceExceptionWorkbenchCounts>;

export const zHrAttendanceExceptionWorkbenchCapRiskDetail = z.object({
  exceedsDailyCombined12h: z.boolean(),
  exceedsMonthly40h: z.boolean(),
  nearMonthly40h: z.boolean(),
  exceedsAnnualCap: z.boolean(),
  nearAnnualCap: z.boolean(),
  dailyCombinedHours: z.string(),
  monthlyOtHours: z.string(),
  annualOtHours: z.string(),
  annualCapHours: z.number().int(),
  warningCodes: z.array(z.string()),
});
export type HrAttendanceExceptionWorkbenchCapRiskDetail = z.infer<
  typeof zHrAttendanceExceptionWorkbenchCapRiskDetail
>;

export const zHrAttendanceExceptionWorkbenchItem = z.object({
  /** Stable composite identifier (`<bucket>:<sourceKind>:<uuid>` or `<bucket>:<uuid>`). */
  id: z.string().min(1),
  bucket: zHrAttendanceExceptionBucket,
  sourceId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable(),
  workLocationName: z.string().nullable(),
  workDate: zLocalDate.nullable(),
  status: z.string().min(1),
  /** Decimal string preserving exact precision (never JS float). */
  hours: z.string().nullable(),
  /** True when the caller can act on this item under RBAC, scope, and lock state. */
  canAct: z.boolean(),
  /** True when the item belongs to the caller's own employee record. */
  isSelf: z.boolean(),
  /** True when eligible for 1-click `batch_approve_clean`. */
  batchEligible: z.boolean(),
  /** True when a VN Labor Code Art. 107 cap breach is detected; always false on Global orgs. */
  capRisk: z.boolean(),
  /** True when approaching (>= 80%) a VN Art. 107 cap without breaching; always false on Global orgs. */
  capNearRisk: z.boolean(),
  /** Detailed VN Art. 107 breakdown for `pending_overtime` on VN orgs; always null on Global orgs. */
  capRiskDetail: zHrAttendanceExceptionWorkbenchCapRiskDetail.nullable(),
  anomalyKind: zHrAttendanceWorkbenchAnomalyKind.nullable(),
  correctionKind: z.string().nullable(),
  dayType: z.string().nullable(),
  isNight: z.boolean().nullable(),
  creditToCompOff: z.boolean().nullable(),
  cleanMatch: z.boolean().nullable(),
  missingCheckoutCount: z.number().int().min(0).nullable(),
  checkedInAt: z.string().nullable(),
  checkedOutAt: z.string().nullable(),
  createdAt: z.string(),
});
export type HrAttendanceExceptionWorkbenchItem = z.infer<typeof zHrAttendanceExceptionWorkbenchItem>;

export const zHrAttendanceExceptionWorkbenchPrePayrollReadiness = z.object({
  blockerCount: z.number().int().min(0),
  missingCheckoutCount: z.number().int().min(0),
  geofenceKioskAnomalyCount: z.number().int().min(0),
  pendingCorrectionCount: z.number().int().min(0),
  pendingOvertimeCount: z.number().int().min(0),
  disputedTimesheetCount: z.number().int().min(0),
  unconfirmedTimesheetCount: z.number().int().min(0),
  timesheetPeriodId: zId.nullable(),
  timesheetStatus: zHrAttendanceWorkbenchTimesheetStatus,
  timesheetLockedAt: z.string().nullable(),
  payrollRunId: zId.nullable(),
  payrollRunStatus: zHrAttendanceWorkbenchPayrollStatus,
  canLockTimesheet: z.boolean(),
});
export type HrAttendanceExceptionWorkbenchPrePayrollReadiness = z.infer<
  typeof zHrAttendanceExceptionWorkbenchPrePayrollReadiness
>;

export const zHrAttendanceExceptionWorkbenchReadResult = z.object({
  legalEntityId: zId,
  month: zHrWorkbenchMonth,
  orgTimezone: z.string().min(1),
  localizationPack: zLocalizationPack,
  isGlobalPack: z.boolean(),
  viewerCapability: zHrAttendanceWorkbenchViewerCapability,
  counts: zHrAttendanceExceptionWorkbenchCounts,
  items: z.array(zHrAttendanceExceptionWorkbenchItem),
  prePayrollReadiness: zHrAttendanceExceptionWorkbenchPrePayrollReadiness,
});
export type HrAttendanceExceptionWorkbenchReadResult = z.infer<typeof zHrAttendanceExceptionWorkbenchReadResult>;

export const zHrAttendanceExceptionWorkbenchBatchApproveCleanInput = z
  .strictObject({
    month: zHrWorkbenchMonth,
    legalEntityId: zId.optional(),
    correctionIds: z.array(zId).max(HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS).default([]),
    overtimeIds: z.array(zId).max(HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS).default([]),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .refine(
    (v) => v.correctionIds.length + v.overtimeIds.length >= 1,
    'Provide at least one correctionId or overtimeId',
  )
  .refine(
    (v) => v.correctionIds.length + v.overtimeIds.length <= HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS,
    `At most ${HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS} items per batch`,
  );
export type HrAttendanceExceptionWorkbenchBatchApproveCleanInput = z.infer<
  typeof zHrAttendanceExceptionWorkbenchBatchApproveCleanInput
>;

export const zHrAttendanceExceptionWorkbenchSkippedItem = z.object({
  kind: zHrAttendanceWorkbenchBatchKind,
  id: zId,
  reason: zHrAttendanceWorkbenchSkipReason,
});
export type HrAttendanceExceptionWorkbenchSkippedItem = z.infer<typeof zHrAttendanceExceptionWorkbenchSkippedItem>;

export const zHrAttendanceExceptionWorkbenchBatchApproveCleanResult = z.object({
  legalEntityId: zId,
  month: zHrWorkbenchMonth,
  approvedCorrectionIds: z.array(zId),
  approvedOvertimeIds: z.array(zId),
  skipped: z.array(zHrAttendanceExceptionWorkbenchSkippedItem),
});
export type HrAttendanceExceptionWorkbenchBatchApproveCleanResult = z.infer<
  typeof zHrAttendanceExceptionWorkbenchBatchApproveCleanResult
>;

// ============================================================================
// Stage 45 S45-2 (#12890): AI Ly 4 Deterministic Checks, Metered Brief & AI Status
// ============================================================================

export const HR_ATTENDANCE_WORKBENCH_CHECK_CODES = [
  'attendance_missing_checkout_unclosed',
  'attendance_kiosk_geofence_anomaly_pending',
  'attendance_ot_pending_or_cap_risk',
  'attendance_timesheet_dispute_blocking_payroll',
] as const;
export type HrAttendanceWorkbenchCheckCode = (typeof HR_ATTENDANCE_WORKBENCH_CHECK_CODES)[number];

export const HR_ATTENDANCE_WORKBENCH_CHECK_SEVERITIES = ['info', 'warn', 'block'] as const;
export type HrAttendanceWorkbenchCheckSeverity =
  (typeof HR_ATTENDANCE_WORKBENCH_CHECK_SEVERITIES)[number];

export const HR_ATTENDANCE_WORKBENCH_AI_MODES = [
  'used',
  'off',
  'over_budget',
  'rate_limited',
  'refused',
  'unavailable',
  'not_requested',
] as const;
export type HrAttendanceWorkbenchAiMode = (typeof HR_ATTENDANCE_WORKBENCH_AI_MODES)[number];

export const HR_ATTENDANCE_WORKBENCH_BRIEF_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
  'not_requested',
] as const;
export type HrAttendanceWorkbenchBriefAiReason =
  (typeof HR_ATTENDANCE_WORKBENCH_BRIEF_AI_REASONS)[number];

export const zHrAttendanceExceptionWorkbenchAiStatusInput = z.strictObject({
  month: zHrWorkbenchMonth.optional(),
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  expectedCapability: zHrAttendanceWorkbenchViewerCapability.optional(),
  requiredDepartmentIds: z.array(zId).max(1000).optional(),
  requiredLegalEntityIds: z.array(zId).max(200).optional(),
  requiredWorkLocationIds: z.array(zId).max(200).optional(),
});
export type HrAttendanceExceptionWorkbenchAiStatusInput = z.input<
  typeof zHrAttendanceExceptionWorkbenchAiStatusInput
>;

export const zHrAttendanceExceptionWorkbenchAiStatusResult = z.strictObject({
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrAttendanceExceptionWorkbenchAiStatusResult = z.infer<
  typeof zHrAttendanceExceptionWorkbenchAiStatusResult
>;

export const zHrAttendanceExceptionWorkbenchBriefInput = z.strictObject({
  month: zHrWorkbenchMonth.optional(),
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  checksOnly: z.boolean().optional(),
  withAi: z.boolean().optional(),
});
export type HrAttendanceExceptionWorkbenchBriefInput = z.input<
  typeof zHrAttendanceExceptionWorkbenchBriefInput
>;

export const zHrAttendanceWorkbenchCheck = z.strictObject({
  code: z.enum(HR_ATTENDANCE_WORKBENCH_CHECK_CODES),
  severity: z.enum(HR_ATTENDANCE_WORKBENCH_CHECK_SEVERITIES),
  count: z.number().int().nonnegative(),
  llmCost: z.literal(0),
  aliases: z.array(z.string()),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type HrAttendanceWorkbenchCheck = z.infer<typeof zHrAttendanceWorkbenchCheck>;

export const zHrAttendanceExceptionWorkbenchBriefResult = z.strictObject({
  legalEntityId: zId,
  month: zHrWorkbenchMonth,
  orgTimezone: z.string().min(1),
  viewerCapability: zHrAttendanceWorkbenchViewerCapability,
  localizationPack: zLocalizationPack,
  isGlobalPack: z.boolean(),
  checks: z.array(zHrAttendanceWorkbenchCheck),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
  llmCost: z.number().int().nonnegative(),
  aiMode: z.enum(HR_ATTENDANCE_WORKBENCH_AI_MODES),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_ATTENDANCE_WORKBENCH_BRIEF_AI_REASONS),
  }),
  generatedAt: z.string(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type HrAttendanceExceptionWorkbenchBriefResult = z.infer<
  typeof zHrAttendanceExceptionWorkbenchBriefResult
>;

export const zHrAttendanceExceptionWorkbenchBriefAuditInput = z.strictObject({
  legalEntityId: zId,
  month: zHrWorkbenchMonth,
  lang: z.enum(['vi', 'en']),
  aiOk: z.boolean(),
  aiMode: z.enum(HR_ATTENDANCE_WORKBENCH_AI_MODES),
  checkCount: z.number().int().nonnegative(),
  flaggedCheckCount: z.number().int().nonnegative(),
  blockingCheckCount: z.number().int().nonnegative(),
  departmentId: zId.optional(),
  expectedCapability: zHrAttendanceWorkbenchViewerCapability.optional(),
  requiredDepartmentIds: z.array(zId).max(1000).optional(),
  requiredLegalEntityIds: z.array(zId).max(200).optional(),
  requiredWorkLocationIds: z.array(zId).max(200).optional(),
});
export type HrAttendanceExceptionWorkbenchBriefAuditInput = z.infer<
  typeof zHrAttendanceExceptionWorkbenchBriefAuditInput
>;
