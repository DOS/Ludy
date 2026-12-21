// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, VN (+07:00) overnight <=24h correction validation, decimal-string timesheet formatters,
// query key builders, and domain error classification for mobile HRM S35-1 (issue #9617).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import type { HrAttendanceSection, HrDeepLinkRoute, HrDeepLinkTab } from '../../push/deep-link.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  addDecimalStrings,
  classifyHrActionError,
  formatDecimalString,
  hrFailureMessageKey,
  type HrActionFailureReason,
  type HrSelfProfile,
} from './model.ts';

export type HrSelfAttendanceCorrectionListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['attendance']['corrections']['list']>
>;
export type HrAttendanceCorrectionView = HrSelfAttendanceCorrectionListResult['requests'][number];
export type HrAttendanceCorrectionKind = HrAttendanceCorrectionView['kind'];
export type HrAttendanceCorrectionStatus = HrAttendanceCorrectionView['status'];
export type HrAttendanceCorrectionActionResult = Awaited<
  ReturnType<LudyClient['hr']['self']['attendance']['corrections']['submit']>
>;

export type HrSelfTimesheetListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['timesheet']['list']>
>;
export type HrSelfTimesheetItem = HrSelfTimesheetListResult['items'][number];
export type HrTimesheetPeriodView = HrSelfTimesheetItem['period'];
export type HrTimesheetConfirmationView = HrSelfTimesheetItem['confirmation'];
export type HrTimesheetPeriodStatus = HrTimesheetPeriodView['status'];
export type HrTimesheetConfirmationStatus = HrTimesheetConfirmationView['status'];

export const HR_ATTENDANCE_CORRECTION_KINDS: readonly HrAttendanceCorrectionKind[] = [
  'missed_checkin',
  'missed_checkout',
  'client_visit',
  'time_adjustment',
];

export const HR_ATTENDANCE_CORRECTION_REASON_MAX = 1000;
export const HR_TIMESHEET_DISPUTE_REASON_MAX = 500;

const VN_OFFSET_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;
const MAX_CORRECTION_SPAN_MS = 24 * 3_600_000;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CLOCK_HM_RE = /^(\d{1,2}):([0-5]\d)$/;
const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AttendanceExtFailureReason =
  | HrActionFailureReason
  | 'employee-erased'
  | 'invalid-date'
  | 'invalid-time-format'
  | 'missing-time'
  | 'date-mismatch'
  | 'checkout-before-checkin'
  | 'exceeds-24h'
  | 'reason-invalid'
  | 'correction-invalid-state'
  | 'correction-duplicate'
  | 'timesheet-snapshot-stale'
  | 'timesheet-period-not-published'
  | 'timesheet-already-confirmed'
  | 'timesheet-already-disputed'
  | 'timesheet-dispute-pending'
  | 'dispute-reason-invalid'
  | 'invalid-correction-id'
  | 'timesheet-correction-not-found';

export function classifyAttendanceExtError(error: unknown): {
  reason: AttendanceExtFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const { code, status, message } = readErrorCodeAndStatus(error);
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled' ||
    base.reason === 'not-linked' ||
    base.reason === 'employee-ended' ||
    base.reason === 'time-invalid' ||
    base.reason === 'forbidden'
  ) {
    return base;
  }

  switch (code) {
    case 'HR_EMPLOYEE_ERASED':
      return { reason: 'employee-erased', code, status, message };
    case 'HR_TIMESHEET_EMPLOYEE_INACTIVE':
      return { reason: 'employee-ended', code, status, message };
    case 'HR_ATTENDANCE_CORRECTION_INVALID_STATE':
      return { reason: 'correction-invalid-state', code, status, message };
    case 'HR_ATTENDANCE_CORRECTION_DUPLICATE':
      return { reason: 'correction-duplicate', code, status, message };
    case 'HR_ATTENDANCE_CORRECTION_NOT_FOUND':
    case 'HR_TIMESHEET_CONFIRMATION_NOT_FOUND':
    case 'HR_TIMESHEET_PERIOD_NOT_FOUND':
      return { reason: 'not-found', code, status, message };
    case 'HR_TIMESHEET_SNAPSHOT_STALE':
      return { reason: 'timesheet-snapshot-stale', code, status, message };
    case 'HR_TIMESHEET_PERIOD_NOT_PUBLISHED':
      return { reason: 'timesheet-period-not-published', code, status, message };
    case 'HR_TIMESHEET_ALREADY_CONFIRMED':
      return { reason: 'timesheet-already-confirmed', code, status, message };
    case 'HR_TIMESHEET_ALREADY_DISPUTED':
      return { reason: 'timesheet-already-disputed', code, status, message };
    case 'HR_TIMESHEET_DISPUTE_PENDING_RESOLUTION':
      return { reason: 'timesheet-dispute-pending', code, status, message };
    case 'HR_TIMESHEET_CORRECTION_NOT_FOUND':
      return { reason: 'timesheet-correction-not-found', code, status, message };
    default:
      return base;
  }
}

export function attendanceExtFailureMessageKey(reason: AttendanceExtFailureReason): MessageKey {
  switch (reason) {
    case 'employee-erased':
      return 'hr.corrections.error.employeeErased';
    case 'invalid-date':
      return 'hr.corrections.error.invalidDate';
    case 'invalid-time-format':
      return 'hr.corrections.error.invalidTimeFormat';
    case 'missing-time':
      return 'hr.corrections.error.missingTime';
    case 'date-mismatch':
      return 'hr.corrections.error.dateMismatch';
    case 'checkout-before-checkin':
      return 'hr.corrections.error.checkOutBeforeCheckIn';
    case 'exceeds-24h':
      return 'hr.corrections.error.exceeds24h';
    case 'reason-invalid':
      return 'hr.corrections.error.reasonInvalid';
    case 'correction-invalid-state':
      return 'hr.corrections.error.invalidState';
    case 'correction-duplicate':
      return 'hr.corrections.error.duplicate';
    case 'timesheet-snapshot-stale':
      return 'hr.timesheet.error.snapshotStale';
    case 'timesheet-period-not-published':
      return 'hr.timesheet.error.periodNotPublished';
    case 'timesheet-already-confirmed':
      return 'hr.timesheet.error.alreadyConfirmed';
    case 'timesheet-already-disputed':
      return 'hr.timesheet.error.alreadyDisputed';
    case 'timesheet-dispute-pending':
      return 'hr.timesheet.error.disputePending';
    case 'dispute-reason-invalid':
      return 'hr.timesheet.error.disputeReasonInvalid';
    case 'invalid-correction-id':
      return 'hr.timesheet.error.invalidCorrectionId';
    case 'timesheet-correction-not-found':
      return 'hr.timesheet.error.correctionNotFound';
    default:
      return hrFailureMessageKey(reason);
  }
}

export function hrAttendanceCorrectionsScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'attendance-corrections', string, string] {
  return ['hr', 'attendance-corrections', serverUrl, orgSlug] as const;
}

export function hrAttendanceCorrectionsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  month: string,
): readonly ['hr', 'attendance-corrections', string, string, string, string] {
  return ['hr', 'attendance-corrections', serverUrl, orgSlug, userId ?? '', month] as const;
}

export function hrTimesheetScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'timesheet', string, string] {
  return ['hr', 'timesheet', serverUrl, orgSlug] as const;
}

export function hrTimesheetListQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  month?: string | null,
): readonly ['hr', 'timesheet', string, string, string, 'list', string] {
  return ['hr', 'timesheet', serverUrl, orgSlug, userId ?? '', 'list', month ?? ''] as const;
}

export function hrTimesheetDetailQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  periodId: string,
): readonly ['hr', 'timesheet', string, string, string, 'detail', string] {
  return ['hr', 'timesheet', serverUrl, orgSlug, userId ?? '', 'detail', periodId] as const;
}

export function isValidUuidString(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && UUID_RE.test(raw.trim());
}

export function isValidCalendarDate(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

export function nextCalendarDate(ymd: string): string | null {
  if (!isValidCalendarDate(ymd)) return null;
  const ms = Date.parse(`${ymd.trim()}T12:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + DAY_MS).toISOString().slice(0, 10);
}

export function vietnamDateOfIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  if (!ISO_OFFSET_RE.test(trimmed)) return null;
  if (!isValidCalendarDate(trimmed.slice(0, 10))) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10);
}

export function parseClockTime(raw: string): { hour: string; minute: string } | null {
  const match = CLOCK_HM_RE.exec(raw.trim());
  if (!match) return null;
  const hourNum = Number(match[1]);
  const minuteStr = match[2] ?? '00';
  if (!Number.isInteger(hourNum) || hourNum < 0 || hourNum > 23) return null;
  return {
    hour: String(hourNum).padStart(2, '0'),
    minute: minuteStr,
  };
}

function resolveCorrectionTimestamp(
  raw: string | null | undefined,
  targetDate: string,
): { ok: true; value: string | undefined } | { ok: false; reason: 'invalid-time-format' } {
  if (!raw || raw.trim().length === 0) {
    return { ok: true, value: undefined };
  }
  const trimmed = raw.trim();
  const clock = parseClockTime(trimmed);
  if (clock) {
    return { ok: true, value: `${targetDate}T${clock.hour}:${clock.minute}:00+07:00` };
  }
  if (
    ISO_OFFSET_RE.test(trimmed) &&
    isValidCalendarDate(trimmed.slice(0, 10)) &&
    Number.isFinite(Date.parse(trimmed))
  ) {
    return { ok: true, value: trimmed };
  }
  return { ok: false, reason: 'invalid-time-format' };
}

export interface AttendanceCorrectionDraft {
  attendanceDate: string;
  kind: HrAttendanceCorrectionKind;
  requestedCheckIn?: string | null;
  requestedCheckOut?: string | null;
  checkOutNextDay?: boolean;
  reason: string;
}

type BuiltCorrectionSubmitInput =
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['self']['attendance']['corrections']['submit']>[0];
    }
  | {
      ok: false;
      reason:
        | 'invalid-date'
        | 'invalid-time-format'
        | 'missing-time'
        | 'date-mismatch'
        | 'checkout-before-checkin'
        | 'exceeds-24h'
        | 'reason-invalid';
    };

export function buildAttendanceCorrectionSubmitInput(
  draft: AttendanceCorrectionDraft,
): BuiltCorrectionSubmitInput {
  const attendanceDate = draft.attendanceDate.trim();
  if (!isValidCalendarDate(attendanceDate)) {
    return { ok: false, reason: 'invalid-date' };
  }
  const nextDay = nextCalendarDate(attendanceDate);
  if (!nextDay) {
    return { ok: false, reason: 'invalid-date' };
  }

  const checkInResolved = resolveCorrectionTimestamp(draft.requestedCheckIn, attendanceDate);
  if (!checkInResolved.ok) {
    return { ok: false, reason: checkInResolved.reason };
  }
  const checkOutTargetDate = draft.checkOutNextDay ? nextDay : attendanceDate;
  const checkOutResolved = resolveCorrectionTimestamp(draft.requestedCheckOut, checkOutTargetDate);
  if (!checkOutResolved.ok) {
    return { ok: false, reason: checkOutResolved.reason };
  }

  const requestedCheckIn = checkInResolved.value;
  const requestedCheckOut = checkOutResolved.value;

  if (!requestedCheckIn && !requestedCheckOut) {
    return { ok: false, reason: 'missing-time' };
  }

  if (requestedCheckIn) {
    const inVnDate = vietnamDateOfIso(requestedCheckIn);
    if (inVnDate !== attendanceDate) {
      return { ok: false, reason: 'date-mismatch' };
    }
  }
  if (requestedCheckOut) {
    const outVnDate = vietnamDateOfIso(requestedCheckOut);
    if (outVnDate !== attendanceDate && outVnDate !== nextDay) {
      return { ok: false, reason: 'date-mismatch' };
    }
  }

  if (requestedCheckIn && requestedCheckOut) {
    const inMs = Date.parse(requestedCheckIn);
    const outMs = Date.parse(requestedCheckOut);
    if (!Number.isFinite(inMs) || !Number.isFinite(outMs)) {
      return { ok: false, reason: 'invalid-time-format' };
    }
    if (outMs < inMs) {
      return { ok: false, reason: 'checkout-before-checkin' };
    }
    if (outMs - inMs > MAX_CORRECTION_SPAN_MS) {
      return { ok: false, reason: 'exceeds-24h' };
    }
  }

  const reason = draft.reason.trim();
  if (
    reason.length === 0 ||
    reason.length > HR_ATTENDANCE_CORRECTION_REASON_MAX ||
    reason.includes('\u0000')
  ) {
    return { ok: false, reason: 'reason-invalid' };
  }

  return {
    ok: true,
    payload: {
      attendanceDate,
      kind: draft.kind,
      ...(requestedCheckIn ? { requestedCheckIn } : {}),
      ...(requestedCheckOut ? { requestedCheckOut } : {}),
      reason,
    },
  };
}

export function buildAttendanceCorrectionListInput(input?: {
  month?: string | null;
  status?: HrAttendanceCorrectionStatus;
  limit?: number;
}): Parameters<LudyClient['hr']['self']['attendance']['corrections']['list']>[0] {
  const cleanMonth = input?.month?.trim();
  const limit =
    typeof input?.limit === 'number' && Number.isInteger(input.limit)
      ? Math.max(1, Math.min(200, input.limit))
      : undefined;

  return {
    scope: 'mine',
    ...(cleanMonth && MONTH_RE.test(cleanMonth) ? { month: cleanMonth } : {}),
    ...(input?.status ? { status: input.status } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function buildSelfTimesheetListInput(input?: {
  month?: string | null;
  limit?: number;
}): Parameters<LudyClient['hr']['self']['timesheet']['list']>[0] {
  const cleanMonth = input?.month?.trim();
  const limit =
    typeof input?.limit === 'number' && Number.isInteger(input.limit)
      ? Math.max(1, Math.min(50, input.limit))
      : 12;

  return {
    limit,
    ...(cleanMonth && MONTH_RE.test(cleanMonth) ? { month: cleanMonth } : {}),
  };
}

type BuiltTimesheetGetInput =
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['timesheet']['get']>[0] }
  | { ok: false; reason: 'not-found' };

export function buildSelfTimesheetGetInput(input: {
  periodId?: string | null;
  confirmationId?: string | null;
  month?: string | null;
}): BuiltTimesheetGetInput {
  const periodId = isValidUuidString(input.periodId) ? input.periodId.trim().toLowerCase() : undefined;
  const confirmationId = isValidUuidString(input.confirmationId)
    ? input.confirmationId.trim().toLowerCase()
    : undefined;
  const cleanMonth = input.month?.trim();
  const month = cleanMonth && MONTH_RE.test(cleanMonth) ? cleanMonth : undefined;

  if (!periodId && !confirmationId && !month) {
    return { ok: false, reason: 'not-found' };
  }
  return {
    ok: true,
    payload: {
      ...(periodId ? { periodId } : {}),
      ...(confirmationId ? { confirmationId } : {}),
      ...(month ? { month } : {}),
    },
  };
}

type BuiltTimesheetConfirmInput =
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['timesheet']['confirm']>[0] }
  | { ok: false; reason: 'not-found' };

export function buildSelfTimesheetConfirmInput(input: {
  confirmationId: string;
  expectedSnapshotAt: string;
}): BuiltTimesheetConfirmInput {
  if (!isValidUuidString(input.confirmationId)) {
    return { ok: false, reason: 'not-found' };
  }
  const snapshot = input.expectedSnapshotAt.trim();
  if (!ISO_OFFSET_RE.test(snapshot) || !Number.isFinite(Date.parse(snapshot))) {
    return { ok: false, reason: 'not-found' };
  }
  return {
    ok: true,
    payload: {
      confirmationId: input.confirmationId.trim().toLowerCase(),
      expectedSnapshotAt: snapshot,
    },
  };
}

type BuiltTimesheetDisputeInput =
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['timesheet']['dispute']>[0] }
  | { ok: false; reason: 'not-found' | 'dispute-reason-invalid' | 'invalid-correction-id' };

export function buildSelfTimesheetDisputeInput(input: {
  confirmationId: string;
  reason: string;
  correctionId?: string | null;
}): BuiltTimesheetDisputeInput {
  if (!isValidUuidString(input.confirmationId)) {
    return { ok: false, reason: 'not-found' };
  }
  const reason = input.reason.trim();
  if (
    reason.length === 0 ||
    reason.length > HR_TIMESHEET_DISPUTE_REASON_MAX ||
    reason.includes('\u0000')
  ) {
    return { ok: false, reason: 'dispute-reason-invalid' };
  }

  let correctionId: string | null = null;
  if (input.correctionId !== undefined && input.correctionId !== null && input.correctionId.trim().length > 0) {
    if (!isValidUuidString(input.correctionId)) {
      return { ok: false, reason: 'invalid-correction-id' };
    }
    correctionId = input.correctionId.trim().toLowerCase();
  }

  return {
    ok: true,
    payload: {
      confirmationId: input.confirmationId.trim().toLowerCase(),
      reason,
      correctionId,
    },
  };
}

export function isCancellableCorrectionStatus(status: HrAttendanceCorrectionStatus): boolean {
  return status === 'pending' || status === 'pending_l1' || status === 'pending_final';
}

export function filterLinkableCorrections(
  requests: readonly HrAttendanceCorrectionView[],
): HrAttendanceCorrectionView[] {
  return requests.filter((item) => item.status !== 'cancelled' && item.status !== 'rejected');
}

export function correctionKindMessageKey(kind: HrAttendanceCorrectionKind): MessageKey {
  switch (kind) {
    case 'missed_checkin':
      return 'hr.corrections.kinds.missed_checkin';
    case 'missed_checkout':
      return 'hr.corrections.kinds.missed_checkout';
    case 'client_visit':
      return 'hr.corrections.kinds.client_visit';
    case 'time_adjustment':
      return 'hr.corrections.kinds.time_adjustment';
  }
}

export function correctionStatusMessageKey(status: HrAttendanceCorrectionStatus): MessageKey {
  switch (status) {
    case 'pending':
      return 'hr.corrections.statuses.pending';
    case 'pending_l1':
      return 'hr.corrections.statuses.pending_l1';
    case 'pending_final':
      return 'hr.corrections.statuses.pending_final';
    case 'approved':
      return 'hr.corrections.statuses.approved';
    case 'rejected':
      return 'hr.corrections.statuses.rejected';
    case 'cancelled':
      return 'hr.corrections.statuses.cancelled';
  }
}

export function correctionStatusBadgeTone(
  status: HrAttendanceCorrectionStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'danger';
  if (status === 'cancelled') return 'info';
  return 'warn';
}

export function isOvernightCorrectionCheckOut(
  attendanceDate: string,
  requestedCheckOut: string | null | undefined,
): boolean {
  if (!requestedCheckOut) return false;
  const outDate = vietnamDateOfIso(requestedCheckOut);
  return outDate !== null && outDate !== attendanceDate;
}

export function timesheetPeriodStatusMessageKey(status: HrTimesheetPeriodStatus): MessageKey {
  switch (status) {
    case 'draft':
      return 'hr.timesheet.periodStatuses.draft';
    case 'published':
      return 'hr.timesheet.periodStatuses.published';
    case 'locked':
      return 'hr.timesheet.periodStatuses.locked';
  }
}

export function timesheetPeriodBadgeTone(
  status: HrTimesheetPeriodStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'published') return 'info';
  if (status === 'locked') return 'success';
  return 'warn';
}

export function timesheetConfirmStatusMessageKey(
  status: HrTimesheetConfirmationStatus,
): MessageKey {
  switch (status) {
    case 'pending':
      return 'hr.timesheet.confirmStatuses.pending';
    case 'confirmed':
      return 'hr.timesheet.confirmStatuses.confirmed';
    case 'disputed':
      return 'hr.timesheet.confirmStatuses.disputed';
    case 'resolved':
      return 'hr.timesheet.confirmStatuses.resolved';
  }
}

export function timesheetConfirmBadgeTone(
  status: HrTimesheetConfirmationStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'confirmed') return 'success';
  if (status === 'disputed') return 'danger';
  if (status === 'resolved') return 'info';
  return 'warn';
}

export function formatDecimalDays(raw: string | null | undefined, locale: Locale = 'vi'): string {
  return formatDecimalString(raw ?? '0', locale) || '0';
}

export function formatDecimalHours(raw: string | null | undefined, locale: Locale = 'vi'): string {
  return formatDecimalString(raw ?? '0', locale) || '0';
}

export function totalTimesheetOtHours(confirmation: HrTimesheetConfirmationView): string {
  return addDecimalStrings([
    confirmation.otWeekdayHours,
    confirmation.otWeekendHours,
    confirmation.otHolidayHours,
  ]);
}

export function canConfirmTimesheetItem(
  item: HrSelfTimesheetItem | null | undefined,
  employeeStatus: HrSelfProfile['status'] | null,
): boolean {
  if (!item || employeeStatus !== 'active') return false;
  if (item.period.status !== 'published') return false;
  return item.confirmation.status === 'pending' || item.confirmation.status === 'resolved';
}

export function canDisputeTimesheetItem(
  item: HrSelfTimesheetItem | null | undefined,
  employeeStatus: HrSelfProfile['status'] | null,
): boolean {
  if (!item || employeeStatus !== 'active') return false;
  if (item.period.status !== 'published') return false;
  return item.confirmation.status === 'pending' || item.confirmation.status === 'resolved';
}

export interface ResolvedHrDeepLinkTarget {
  tab: HrDeepLinkTab;
  attendanceSection: HrAttendanceSection | null;
  timesheetPeriodId: string | null;
  focusKioskOffline?: boolean;
  focusKioskHighSkew?: boolean;
  focusKioskPin?: boolean;
}

/**
 * Resolves a validated HR deep-link route against active tenant orgSlug and user capabilities.
 * Never bypasses payslip biometric gates or cross-org boundaries.
 */
export function resolveHrDeepLinkTarget(params: {
  route: HrDeepLinkRoute;
  activeOrgSlug: string;
  canOpenAttendance: boolean;
  canOpenTeam: boolean;
}): ResolvedHrDeepLinkTarget | null {
  const activeSlug = params.activeOrgSlug.trim().toLowerCase();
  if (!activeSlug || params.route.orgSlug.trim().toLowerCase() !== activeSlug) {
    return null;
  }
  if (!params.canOpenAttendance && !params.canOpenTeam) {
    return null;
  }
  if (params.route.tab === 'team') {
    if (params.canOpenTeam) {
      return {
        tab: 'team',
        attendanceSection: null,
        timesheetPeriodId: null,
        ...(params.route.focusKioskOffline ? { focusKioskOffline: true } : {}),
        ...(params.route.focusKioskHighSkew ? { focusKioskHighSkew: true } : {}),
      };
    }
    return { tab: 'attendance', attendanceSection: 'checkin', timesheetPeriodId: null };
  }
  if (params.route.tab === 'payslips') {
    if (params.canOpenAttendance) {
      return { tab: 'payslips', attendanceSection: null, timesheetPeriodId: null };
    }
    return { tab: 'team', attendanceSection: null, timesheetPeriodId: null };
  }
  if (params.route.tab === 'requests') {
    if (params.canOpenAttendance) {
      return { tab: 'requests', attendanceSection: null, timesheetPeriodId: null };
    }
    return { tab: 'team', attendanceSection: null, timesheetPeriodId: null };
  }
  if (params.canOpenAttendance) {
    const attendanceSection = params.route.attendanceSection ?? 'checkin';
    return {
      tab: 'attendance',
      attendanceSection,
      timesheetPeriodId:
        attendanceSection === 'timesheet' ? (params.route.timesheetPeriodId ?? null) : null,
      ...(params.route.focusKioskPin ? { focusKioskPin: true } : {}),
    };
  }
  return { tab: 'team', attendanceSection: null, timesheetPeriodId: null };
}
