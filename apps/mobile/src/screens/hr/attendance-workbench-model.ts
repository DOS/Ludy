// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, timezone-safe month/timestamp formatters, Global pack Art. 107 suppression,
// clean batch selector, inline 1-tap decision router, Ly 4 deterministic checks helpers,
// and error classification for Stage 45 S45-4 (issue #12892).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { HrLocalizationPack } from './currency.ts';
import type { AttendanceWorkbenchCachePurgeTrigger } from './hr-query-cache.ts';
import {
  classifyHrActionError,
  hrFailureMessageKey,
  stepYearMonth,
  type HrActionFailureReason,
} from './model.ts';

export type HrAttendanceExceptionWorkbenchReadInput = Parameters<
  LudyClient['hr']['attendance']['exceptionWorkbench']['read']
>[0];
export type HrAttendanceExceptionWorkbenchReadResult = Awaited<
  ReturnType<LudyClient['hr']['attendance']['exceptionWorkbench']['read']>
>;
export type HrAttendanceExceptionWorkbenchItem =
  HrAttendanceExceptionWorkbenchReadResult['items'][number];
export type HrAttendanceExceptionBucket = HrAttendanceExceptionWorkbenchItem['bucket'];
export type HrAttendanceWorkbenchAnomalyKind = NonNullable<
  HrAttendanceExceptionWorkbenchItem['anomalyKind']
>;
export type HrAttendanceExceptionWorkbenchCounts =
  HrAttendanceExceptionWorkbenchReadResult['counts'];
export type HrAttendanceExceptionWorkbenchPrePayrollReadiness =
  HrAttendanceExceptionWorkbenchReadResult['prePayrollReadiness'];
export type HrAttendanceWorkbenchViewerCapability =
  HrAttendanceExceptionWorkbenchReadResult['viewerCapability'];
export type HrAttendanceWorkbenchTimesheetStatus =
  HrAttendanceExceptionWorkbenchPrePayrollReadiness['timesheetStatus'];
export type HrAttendanceWorkbenchPayrollStatus =
  HrAttendanceExceptionWorkbenchPrePayrollReadiness['payrollRunStatus'];

export type HrAttendanceExceptionWorkbenchBatchApproveCleanInput = Parameters<
  LudyClient['hr']['attendance']['exceptionWorkbench']['batchApproveClean']
>[0];
export type HrAttendanceExceptionWorkbenchBatchApproveCleanResult = Awaited<
  ReturnType<LudyClient['hr']['attendance']['exceptionWorkbench']['batchApproveClean']>
>;

export type HrAttendanceExceptionWorkbenchAiStatusInput = Parameters<
  LudyClient['hr']['attendance']['exceptionWorkbench']['aiStatus']
>[0];
export type HrAttendanceExceptionWorkbenchAiStatusResult = Awaited<
  ReturnType<LudyClient['hr']['attendance']['exceptionWorkbench']['aiStatus']>
>;

export type HrAttendanceExceptionWorkbenchBriefInput = Parameters<
  LudyClient['hr']['attendance']['exceptionWorkbench']['brief']
>[0];
export type HrAttendanceExceptionWorkbenchBriefResult = Awaited<
  ReturnType<LudyClient['hr']['attendance']['exceptionWorkbench']['brief']>
>;
export type HrAttendanceWorkbenchCheck =
  HrAttendanceExceptionWorkbenchBriefResult['checks'][number];
export type HrAttendanceWorkbenchCheckCode = HrAttendanceWorkbenchCheck['code'];
export type HrAttendanceWorkbenchCheckSeverity = HrAttendanceWorkbenchCheck['severity'];
export type HrAttendanceWorkbenchAiMode = HrAttendanceExceptionWorkbenchBriefResult['aiMode'];

export type HrAttendanceCorrectionActionResult = Awaited<
  ReturnType<LudyClient['hr']['attendance']['corrections']['approveL1']>
>;
export type HrOvertimeActionResult = Awaited<
  ReturnType<LudyClient['hr']['overtimeRequests']['approveL1']>
>;

export const HR_ATTENDANCE_EXCEPTION_BUCKETS: readonly HrAttendanceExceptionBucket[] = [
  'missing_checkout',
  'geofence_kiosk_anomaly',
  'attendance_correction',
  'pending_overtime',
  'timesheet_dispute',
] as const;

export const HR_ATTENDANCE_EXCEPTION_BUCKET_FILTERS = [
  'all',
  'missing_checkout',
  'geofence_kiosk_anomaly',
  'attendance_correction',
  'pending_overtime',
  'timesheet_dispute',
] as const;
export type HrAttendanceExceptionBucketFilter =
  (typeof HR_ATTENDANCE_EXCEPTION_BUCKET_FILTERS)[number];

export const HR_ATTENDANCE_WORKBENCH_CHECK_CODES: readonly HrAttendanceWorkbenchCheckCode[] = [
  'attendance_missing_checkout_unclosed',
  'attendance_kiosk_geofence_anomaly_pending',
  'attendance_ot_pending_or_cap_risk',
  'attendance_timesheet_dispute_blocking_payroll',
] as const;

export const HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS = 100;
export const HR_ATTENDANCE_WORKBENCH_CORRECTION_NOTE_MAX = 1000;
export const HR_ATTENDANCE_WORKBENCH_OT_NOTE_MAX = 2000;
export const HR_ATTENDANCE_WORKBENCH_BATCH_NOTE_MAX = 500;

const WORKBENCH_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export type AttendanceWorkbenchFailureReason =
  | HrActionFailureReason
  | 'invalid-month'
  | 'rate-limited'
  | 'self-blocked'
  | 'not-actionable'
  | 'empty-batch'
  | 'note-invalid'
  | 'period-locked'
  | 'conflict';

export function isValidWorkbenchMonth(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && WORKBENCH_MONTH_RE.test(raw.trim());
}

function cleanOptionalId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanOptionalNote(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves the current YYYY-MM in the organization's IANA timezone without hardcoding
 * a fixed UTC offset for Global (`ludy.so`) organizations.
 */
export function currentMonthForPack(
  localizationPack: HrLocalizationPack,
  orgTimezone?: string | null,
  now: Date = new Date(),
): string {
  const preferredTz =
    orgTimezone && orgTimezone.trim().length > 0
      ? orgTimezone.trim()
      : localizationPack === 'global'
        ? 'UTC'
        : 'Asia/Ho_Chi_Minh';
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: preferredTz,
      year: 'numeric',
      month: '2-digit',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
    });
  }
  const parts = formatter.formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  return `${year}-${month}`;
}

export function stepWorkbenchMonth(month: string, delta: -1 | 1): string {
  if (!isValidWorkbenchMonth(month)) {
    return currentMonthForPack('global');
  }
  return stepYearMonth(month.trim(), delta);
}

/**
 * Resolves the target workbench month when focusing from an Ops Pulse watch:
 * returns a validated YYYY-MM when the watch carries a rollover month, or null
 * to reset back to the organization's current timezone month.
 */
export function resolveFocusedWorkbenchMonth(
  focusedMonth: string | null | undefined,
): string | null {
  return isValidWorkbenchMonth(focusedMonth) ? focusedMonth.trim() : null;
}

/**
 * Formats an ISO timestamp as HH:mm in the organization's canonical IANA timezone
 * (never hardcoding a fixed UTC offset).
 */
export function formatWorkbenchClockTime(
  iso: string | null | undefined,
  orgTimezone: string | null | undefined,
  locale: Locale = 'vi',
): string {
  if (!iso) return '';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return '';
  const tz = orgTimezone && orgTimezone.trim().length > 0 ? orgTimezone.trim() : 'UTC';
  const intlLocale = locale === 'en' ? 'en-GB' : 'vi-VN';
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat(intlLocale, {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    formatter = new Intl.DateTimeFormat(intlLocale, {
      timeZone: 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }
  return formatter.format(parsed);
}

/**
 * Vietnam Labor Code Art. 107 (200h/300h) OT cap badges and breakdowns are strictly suppressed
 * when running on the Global (`ludy.so`) localization pack.
 */
export function shouldShowVnArt107CapInfo(
  data: Pick<HrAttendanceExceptionWorkbenchReadResult, 'isGlobalPack' | 'localizationPack'> | null | undefined,
  fallbackPack: HrLocalizationPack = 'vn',
): boolean {
  if (data) {
    return !data.isGlobalPack && data.localizationPack === 'vn';
  }
  return fallbackPack === 'vn';
}

/**
 * Defense-in-depth item projection for Global orgs: strips VN Art. 107 cap flags and details
 * so statutory Vietnam cap labels can never appear under `ludy.so`.
 */
export function projectWorkbenchItemForPack(
  item: HrAttendanceExceptionWorkbenchItem,
  isGlobal: boolean,
): HrAttendanceExceptionWorkbenchItem {
  if (!isGlobal) return item;
  return {
    ...item,
    capRisk: false,
    capNearRisk: false,
    capRiskDetail: null,
  };
}

export function canRunWorkbenchBatchApprove(
  viewerCapability: HrAttendanceWorkbenchViewerCapability | null | undefined,
): boolean {
  return (
    viewerCapability === 'admin' ||
    viewerCapability === 'l1_manager' ||
    viewerCapability === 'operational_delegate'
  );
}

export function canTriageWorkbenchItemInline(
  item: Pick<HrAttendanceExceptionWorkbenchItem, 'bucket' | 'canAct' | 'isSelf'>,
): boolean {
  return (
    (item.bucket === 'attendance_correction' || item.bucket === 'pending_overtime') &&
    item.canAct &&
    !item.isSelf
  );
}

export function countForWorkbenchBucket(
  counts: HrAttendanceExceptionWorkbenchCounts | null | undefined,
  filter: HrAttendanceExceptionBucketFilter,
): number {
  if (!counts) return 0;
  if (filter === 'all') return counts.total;
  return counts[filter];
}

export function filterWorkbenchItems(
  items: readonly HrAttendanceExceptionWorkbenchItem[],
  bucketFilter: HrAttendanceExceptionBucketFilter,
): HrAttendanceExceptionWorkbenchItem[] {
  if (bucketFilter === 'all') return [...items];
  return items.filter((item) => item.bucket === bucketFilter);
}

export function buildAttendanceWorkbenchReadInput(params?: {
  month?: string | null;
  legalEntityId?: string | null;
  departmentId?: string | null;
  bucket?: HrAttendanceExceptionBucket | null;
}):
  | { ok: true; payload: HrAttendanceExceptionWorkbenchReadInput }
  | { ok: false; reason: AttendanceWorkbenchFailureReason } {
  const rawMonth = params?.month?.trim() ?? '';
  if (rawMonth.length > 0 && !WORKBENCH_MONTH_RE.test(rawMonth)) {
    return { ok: false, reason: 'invalid-month' };
  }
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const departmentId = cleanOptionalId(params?.departmentId);
  const bucket = params?.bucket ?? undefined;
  return {
    ok: true,
    payload: {
      ...(rawMonth.length > 0 ? { month: rawMonth } : {}),
      ...(legalEntityId ? { legalEntityId } : {}),
      ...(departmentId ? { departmentId } : {}),
      ...(bucket ? { bucket } : {}),
    },
  };
}

export function buildAttendanceWorkbenchAiStatusInput(params?: {
  month?: string | null;
  legalEntityId?: string | null;
  departmentId?: string | null;
}):
  | { ok: true; payload: HrAttendanceExceptionWorkbenchAiStatusInput }
  | { ok: false; reason: AttendanceWorkbenchFailureReason } {
  const rawMonth = params?.month?.trim() ?? '';
  if (rawMonth.length > 0 && !WORKBENCH_MONTH_RE.test(rawMonth)) {
    return { ok: false, reason: 'invalid-month' };
  }
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const departmentId = cleanOptionalId(params?.departmentId);
  return {
    ok: true,
    payload: {
      ...(rawMonth.length > 0 ? { month: rawMonth } : {}),
      ...(legalEntityId ? { legalEntityId } : {}),
      ...(departmentId ? { departmentId } : {}),
    },
  };
}

export function buildAttendanceWorkbenchBriefInput(params: {
  month?: string | null;
  legalEntityId?: string | null;
  departmentId?: string | null;
  lang: Locale;
  checksOnly?: boolean;
  withAi?: boolean;
}):
  | { ok: true; payload: HrAttendanceExceptionWorkbenchBriefInput }
  | { ok: false; reason: AttendanceWorkbenchFailureReason } {
  const rawMonth = params.month?.trim() ?? '';
  if (rawMonth.length > 0 && !WORKBENCH_MONTH_RE.test(rawMonth)) {
    return { ok: false, reason: 'invalid-month' };
  }
  const legalEntityId = cleanOptionalId(params.legalEntityId);
  const departmentId = cleanOptionalId(params.departmentId);
  const lang: Locale = params.lang === 'en' ? 'en' : 'vi';
  return {
    ok: true,
    payload: {
      ...(rawMonth.length > 0 ? { month: rawMonth } : {}),
      ...(legalEntityId ? { legalEntityId } : {}),
      ...(departmentId ? { departmentId } : {}),
      lang,
      ...(params.checksOnly !== undefined ? { checksOnly: params.checksOnly } : {}),
      ...(params.withAi !== undefined ? { withAi: params.withAi } : {}),
    },
  };
}

export function isCleanBatchWorkbenchItem(item: HrAttendanceExceptionWorkbenchItem): boolean {
  return (
    (item.bucket === 'attendance_correction' || item.bucket === 'pending_overtime') &&
    item.batchEligible &&
    item.canAct &&
    !item.isSelf &&
    !item.capRisk
  );
}

export interface CleanBatchWorkbenchSelection {
  correctionIds: string[];
  overtimeIds: string[];
  totalEligibleCount: number;
  submittableCount: number;
  remainingAboveLimitCount: number;
}

export function selectCleanBatchWorkbenchItems(
  items: readonly HrAttendanceExceptionWorkbenchItem[],
  viewerCapability?: HrAttendanceWorkbenchViewerCapability | null,
): CleanBatchWorkbenchSelection {
  if (viewerCapability !== undefined && viewerCapability !== null && !canRunWorkbenchBatchApprove(viewerCapability)) {
    return {
      correctionIds: [],
      overtimeIds: [],
      totalEligibleCount: 0,
      submittableCount: 0,
      remainingAboveLimitCount: 0,
    };
  }
  const seenCorrections = new Set<string>();
  const seenOvertimes = new Set<string>();
  const allCorrections: string[] = [];
  const allOvertimes: string[] = [];

  for (const item of items) {
    if (!isCleanBatchWorkbenchItem(item)) continue;
    if (item.bucket === 'attendance_correction') {
      if (seenCorrections.has(item.sourceId)) continue;
      seenCorrections.add(item.sourceId);
      allCorrections.push(item.sourceId);
    } else if (item.bucket === 'pending_overtime') {
      if (seenOvertimes.has(item.sourceId)) continue;
      seenOvertimes.add(item.sourceId);
      allOvertimes.push(item.sourceId);
    }
  }

  const totalEligibleCount = allCorrections.length + allOvertimes.length;
  const correctionIds = allCorrections.slice(0, HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS);
  const remainingSlots = Math.max(0, HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS - correctionIds.length);
  const overtimeIds = allOvertimes.slice(0, remainingSlots);
  const submittableCount = correctionIds.length + overtimeIds.length;

  return {
    correctionIds,
    overtimeIds,
    totalEligibleCount,
    submittableCount,
    remainingAboveLimitCount: Math.max(0, totalEligibleCount - submittableCount),
  };
}

export function buildAttendanceWorkbenchBatchApproveCleanInput(params: {
  month: string;
  legalEntityId?: string | null;
  items: readonly HrAttendanceExceptionWorkbenchItem[];
  viewerCapability?: HrAttendanceWorkbenchViewerCapability | null;
  note?: string | null;
}):
  | {
      ok: true;
      payload: HrAttendanceExceptionWorkbenchBatchApproveCleanInput;
      count: number;
    }
  | { ok: false; reason: AttendanceWorkbenchFailureReason } {
  const month = params.month.trim();
  if (!WORKBENCH_MONTH_RE.test(month)) {
    return { ok: false, reason: 'invalid-month' };
  }
  if (
    params.viewerCapability !== undefined &&
    params.viewerCapability !== null &&
    !canRunWorkbenchBatchApprove(params.viewerCapability)
  ) {
    return { ok: false, reason: 'forbidden' };
  }
  const selection = selectCleanBatchWorkbenchItems(params.items, params.viewerCapability);
  if (selection.submittableCount === 0) {
    return { ok: false, reason: 'empty-batch' };
  }
  const note = cleanOptionalNote(params.note);
  if (note && (note.length > HR_ATTENDANCE_WORKBENCH_BATCH_NOTE_MAX || note.includes('\u0000'))) {
    return { ok: false, reason: 'note-invalid' };
  }
  const legalEntityId = cleanOptionalId(params.legalEntityId);
  return {
    ok: true,
    count: selection.submittableCount,
    payload: {
      month,
      ...(legalEntityId ? { legalEntityId } : {}),
      correctionIds: selection.correctionIds,
      overtimeIds: selection.overtimeIds,
      ...(note ? { note } : {}),
    },
  };
}

export type WorkbenchSingleDecisionRoute =
  | 'correction.approveL1'
  | 'correction.approveFinal'
  | 'correction.reject'
  | 'overtime.approveL1'
  | 'overtime.approveFinal'
  | 'overtime.reject';

export function buildAttendanceWorkbenchSingleDecisionInput(params: {
  item: HrAttendanceExceptionWorkbenchItem;
  decision: 'approve' | 'reject';
  note?: string | null;
}):
  | {
      ok: true;
      route: WorkbenchSingleDecisionRoute;
      payload: { requestId: string; note?: string };
    }
  | { ok: false; reason: AttendanceWorkbenchFailureReason } {
  const { item, decision } = params;
  if (item.bucket !== 'attendance_correction' && item.bucket !== 'pending_overtime') {
    return { ok: false, reason: 'not-actionable' };
  }
  if (item.isSelf) {
    return { ok: false, reason: 'self-blocked' };
  }
  if (!item.canAct) {
    return { ok: false, reason: 'not-actionable' };
  }

  const maxNoteLen =
    item.bucket === 'attendance_correction'
      ? HR_ATTENDANCE_WORKBENCH_CORRECTION_NOTE_MAX
      : HR_ATTENDANCE_WORKBENCH_OT_NOTE_MAX;
  const note = cleanOptionalNote(params.note);
  if (note && (note.length > maxNoteLen || note.includes('\u0000'))) {
    return { ok: false, reason: 'note-invalid' };
  }

  let route: WorkbenchSingleDecisionRoute;
  if (item.bucket === 'attendance_correction') {
    if (decision === 'reject') {
      route = 'correction.reject';
    } else if (item.status === 'pending_final') {
      route = 'correction.approveFinal';
    } else if (item.status === 'pending' || item.status === 'pending_l1') {
      route = 'correction.approveL1';
    } else {
      return { ok: false, reason: 'not-actionable' };
    }
  } else {
    if (decision === 'reject') {
      route = 'overtime.reject';
    } else if (item.status === 'pending_final') {
      route = 'overtime.approveFinal';
    } else if (item.status === 'pending_l1') {
      route = 'overtime.approveL1';
    } else {
      return { ok: false, reason: 'not-actionable' };
    }
  }

  return {
    ok: true,
    route,
    payload: {
      requestId: item.sourceId,
      ...(note ? { note } : {}),
    },
  };
}

export function classifyAttendanceWorkbenchError(error: unknown): {
  reason: AttendanceWorkbenchFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled'
  ) {
    return base;
  }
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'HR_SELF_APPROVAL_BLOCKED' || code === 'HR_LEAVE_REQUEST_SELF_APPROVAL') {
    return { reason: 'self-blocked', code, status, message };
  }
  if (
    code === 'HR_PAYROLL_LOCKED' ||
    code === 'HR_PAYROLL_PERIOD_LOCKED' ||
    code === 'HR_TIMESHEET_LOCKED' ||
    code === 'HR_TIMESHEET_PERIOD_LOCKED' ||
    code === 'HR_PERIOD_LOCKED'
  ) {
    return { reason: 'period-locked', code, status, message };
  }
  if (
    status === 409 ||
    code === 'HR_OVERTIME_INVALID_STATE' ||
    code === 'HR_OVERTIME_L1_REQUIRED' ||
    code === 'HR_ATTENDANCE_CORRECTION_INVALID_STATE' ||
    code === 'HR_EMPLOYEE_ERASED'
  ) {
    return { reason: 'conflict', code, status, message };
  }
  return base;
}

export function attendanceWorkbenchFailureMessageKey(
  reason: AttendanceWorkbenchFailureReason,
): MessageKey {
  switch (reason) {
    case 'invalid-month':
      return 'hr.attendanceWorkbench.error.invalidMonth';
    case 'rate-limited':
      return 'hr.attendanceWorkbench.error.rateLimited';
    case 'self-blocked':
      return 'hr.attendanceWorkbench.card.selfBlocked';
    case 'note-invalid':
      return 'hr.attendanceWorkbench.error.noteInvalid';
    case 'period-locked':
      return 'hr.attendanceWorkbench.error.periodLocked';
    case 'empty-batch':
      return 'hr.attendanceWorkbench.error.emptyBatch';
    case 'conflict':
      return 'hr.attendanceWorkbench.error.conflict';
    case 'not-actionable':
    case 'refused':
      return 'hr.attendanceWorkbench.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

export function workbenchBucketFilterMessageKey(
  filter: HrAttendanceExceptionBucketFilter,
): MessageKey {
  switch (filter) {
    case 'all':
      return 'hr.attendanceWorkbench.card.buckets.all';
    case 'missing_checkout':
      return 'hr.attendanceWorkbench.card.buckets.missing_checkout';
    case 'geofence_kiosk_anomaly':
      return 'hr.attendanceWorkbench.card.buckets.geofence_kiosk_anomaly';
    case 'attendance_correction':
      return 'hr.attendanceWorkbench.card.buckets.attendance_correction';
    case 'pending_overtime':
      return 'hr.attendanceWorkbench.card.buckets.pending_overtime';
    case 'timesheet_dispute':
      return 'hr.attendanceWorkbench.card.buckets.timesheet_dispute';
  }
}

export function workbenchBucketBadgeMessageKey(
  bucket: HrAttendanceExceptionBucket,
): MessageKey {
  switch (bucket) {
    case 'missing_checkout':
      return 'hr.attendanceWorkbench.card.bucketBadge.missing_checkout';
    case 'geofence_kiosk_anomaly':
      return 'hr.attendanceWorkbench.card.bucketBadge.geofence_kiosk_anomaly';
    case 'attendance_correction':
      return 'hr.attendanceWorkbench.card.bucketBadge.attendance_correction';
    case 'pending_overtime':
      return 'hr.attendanceWorkbench.card.bucketBadge.pending_overtime';
    case 'timesheet_dispute':
      return 'hr.attendanceWorkbench.card.bucketBadge.timesheet_dispute';
  }
}

export function workbenchBucketBadgeTone(
  bucket: HrAttendanceExceptionBucket,
): 'danger' | 'warn' | 'info' {
  if (bucket === 'timesheet_dispute' || bucket === 'missing_checkout') return 'danger';
  if (bucket === 'geofence_kiosk_anomaly' || bucket === 'pending_overtime') return 'warn';
  return 'info';
}

export function workbenchAnomalyMessageKey(kind: HrAttendanceWorkbenchAnomalyKind): MessageKey {
  switch (kind) {
    case 'geofence_outside':
      return 'hr.attendanceWorkbench.card.anomaly.geofence_outside';
    case 'kiosk_offline_pending':
      return 'hr.attendanceWorkbench.card.anomaly.kiosk_offline_pending';
    case 'attendance_exception_pending':
      return 'hr.attendanceWorkbench.card.anomaly.attendance_exception_pending';
  }
}

export function workbenchTimesheetStatusMessageKey(
  status: HrAttendanceWorkbenchTimesheetStatus,
): MessageKey {
  switch (status) {
    case 'not_published':
      return 'hr.attendanceWorkbench.card.readiness.timesheetStatus.not_published';
    case 'draft':
      return 'hr.attendanceWorkbench.card.readiness.timesheetStatus.draft';
    case 'published':
      return 'hr.attendanceWorkbench.card.readiness.timesheetStatus.published';
    case 'locked':
      return 'hr.attendanceWorkbench.card.readiness.timesheetStatus.locked';
  }
}

export function workbenchTimesheetStatusTone(
  status: HrAttendanceWorkbenchTimesheetStatus,
): 'success' | 'warn' | 'info' {
  if (status === 'locked') return 'success';
  if (status === 'published') return 'info';
  return 'warn';
}

export function workbenchPayrollStatusMessageKey(
  status: HrAttendanceWorkbenchPayrollStatus,
): MessageKey {
  switch (status) {
    case 'none':
      return 'hr.attendanceWorkbench.card.readiness.payrollStatus.none';
    case 'draft':
      return 'hr.attendanceWorkbench.card.readiness.payrollStatus.draft';
    case 'calculated':
      return 'hr.attendanceWorkbench.card.readiness.payrollStatus.calculated';
    case 'approved':
      return 'hr.attendanceWorkbench.card.readiness.payrollStatus.approved';
    case 'paid':
      return 'hr.attendanceWorkbench.card.readiness.payrollStatus.paid';
    case 'closed':
      return 'hr.attendanceWorkbench.card.readiness.payrollStatus.closed';
  }
}

export function workbenchCheckMessageKey(code: HrAttendanceWorkbenchCheckCode): MessageKey {
  switch (code) {
    case 'attendance_missing_checkout_unclosed':
      return 'hr.attendanceWorkbench.ly.check.attendance_missing_checkout_unclosed';
    case 'attendance_kiosk_geofence_anomaly_pending':
      return 'hr.attendanceWorkbench.ly.check.attendance_kiosk_geofence_anomaly_pending';
    case 'attendance_ot_pending_or_cap_risk':
      return 'hr.attendanceWorkbench.ly.check.attendance_ot_pending_or_cap_risk';
    case 'attendance_timesheet_dispute_blocking_payroll':
      return 'hr.attendanceWorkbench.ly.check.attendance_timesheet_dispute_blocking_payroll';
  }
}

export function workbenchCheckSeverityTone(
  severity: HrAttendanceWorkbenchCheckSeverity,
): 'info' | 'warn' | 'danger' {
  if (severity === 'block') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function workbenchCheckSeverityMessageKey(
  severity: HrAttendanceWorkbenchCheckSeverity,
): MessageKey {
  switch (severity) {
    case 'info':
      return 'hr.attendanceWorkbench.ly.severity.info';
    case 'warn':
      return 'hr.attendanceWorkbench.ly.severity.warn';
    case 'block':
      return 'hr.attendanceWorkbench.ly.severity.block';
  }
}

export function workbenchAiModeMessageKey(mode: HrAttendanceWorkbenchAiMode): MessageKey {
  switch (mode) {
    case 'used':
      return 'hr.attendanceWorkbench.ly.mode.used';
    case 'off':
      return 'hr.attendanceWorkbench.ly.mode.off';
    case 'over_budget':
      return 'hr.attendanceWorkbench.ly.mode.over_budget';
    case 'rate_limited':
      return 'hr.attendanceWorkbench.ly.mode.rate_limited';
    case 'refused':
      return 'hr.attendanceWorkbench.ly.mode.refused';
    case 'unavailable':
      return 'hr.attendanceWorkbench.ly.mode.unavailable';
    case 'not_requested':
      return 'hr.attendanceWorkbench.ly.mode.not_requested';
  }
}

export function workbenchAiModeTone(mode: HrAttendanceWorkbenchAiMode): 'success' | 'warn' | 'info' {
  if (mode === 'used') return 'success';
  if (mode === 'over_budget' || mode === 'rate_limited' || mode === 'unavailable') return 'warn';
  return 'info';
}

export function shouldBumpWorkbenchEpochForPurgeTrigger(
  trigger: AttendanceWorkbenchCachePurgeTrigger,
): boolean {
  return (
    trigger === 'lock' ||
    trigger === 'tab-leave' ||
    trigger === 'app-background' ||
    trigger === 'org-switch' ||
    trigger === 'session-inactive'
  );
}
