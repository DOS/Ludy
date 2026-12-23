// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HRM self-service data models, error/role classification, exact decimal-string arithmetic,
// shift/attendance state selectors, and @ludy/kernel-contract-aligned input builders (issue #9479).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import type { OneShotCoords } from '../../platform/location.ts';
import { formatMoney, type Locale } from '../approvals/format.ts';
import { isAuthBlockingError, isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';

export type HrSelfProfile = Awaited<ReturnType<LudyClient['hr']['self']['profile']['get']>>;
export type HrSelfAttendanceListResult = Awaited<ReturnType<LudyClient['hr']['self']['attendance']['list']>>;
export type HrAttendanceLogView = HrSelfAttendanceListResult['logs'][number];
export type HrSelfGeofencePolicy = NonNullable<HrSelfAttendanceListResult['geofencePolicy']>;
export type HrSelfShiftsResult = Awaited<ReturnType<LudyClient['hr']['self']['shifts']['list']>>;

export const HR_ATTENDANCE_NOTE_MAX = 500;
export const HR_ATTENDANCE_QR_TOKEN_MAX = 512;
export const HR_GEOFENCE_SSID_MAX = 64;
export const HR_GEOFENCE_BSSID_MAX = 64;

export function hrOrgDetailScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'org-detail', serverUrl, orgSlug] as const;
}

export function hrOrgDetailQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'org-detail', serverUrl, orgSlug, userId ?? ''] as const;
}
type HrAttendanceSelfCheckinMethod = 'web' | 'qr';

const VN_OFFSET_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

export function canAccessHrSelfService(role: OrgRole): boolean {
  return role !== 'viewer';
}

function isHrModuleUnavailableError(error: unknown): boolean {
  if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) return false;
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'MODULE_DISABLED' || code === 'MODULE_OFF' || code === 'APP_DISABLED') return true;
  if (status === 404 && !code?.startsWith('HR_') && /mô-đun|module|chưa bật|chưa được bật|disabled/i.test(message)) {
    return true;
  }
  return false;
}

function isHrSelfNotLinkedError(error: unknown): boolean {
  return readErrorCodeAndStatus(error).code === 'HR_SELF_NOT_LINKED';
}

function isHrForbiddenError(error: unknown): boolean {
  if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) return false;
  if (isHrSelfNotLinkedError(error)) return false;
  const { code, status } = readErrorCodeAndStatus(error);
  return code === 'FORBIDDEN' || status === 403;
}

function isHrNotFoundError(error: unknown): boolean {
  if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) return false;
  if (isHrModuleUnavailableError(error)) return false;
  const { code, status } = readErrorCodeAndStatus(error);
  return code === 'NOT_FOUND' || code === 'HR_ATTENDANCE_NOT_FOUND' || status === 404;
}

export type HrActionFailureReason =
  | 'offline'
  | 'kernel-step-up'
  | 'auth'
  | 'module-disabled'
  | 'not-linked'
  | 'employee-ended'
  | 'forbidden'
  | 'not-found'
  | 'already-checked-in'
  | 'not-checked-in'
  | 'already-checked-out'
  | 'qr-required'
  | 'qr-invalid'
  | 'geofence-required'
  | 'out-of-zone'
  | 'time-invalid'
  | 'refused';

export function readErrorSubcode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const obj = error as Record<string, unknown>;
  if (typeof obj.subcode === 'string' && obj.subcode.trim().length > 0) {
    return obj.subcode.trim();
  }
  const data = obj.data;
  if (data && typeof data === 'object') {
    const sub = (data as Record<string, unknown>).subcode;
    if (typeof sub === 'string' && sub.trim().length > 0) return sub.trim();
  }
  const details = obj.details;
  if (details && typeof details === 'object') {
    const sub = (details as Record<string, unknown>).subcode;
    if (typeof sub === 'string' && sub.trim().length > 0) return sub.trim();
  }
  return null;
}

export function classifyHrActionError(error: unknown): {
  reason: HrActionFailureReason;
  code: string | null;
  subcode: string | null;
  status: number | null;
  message: string;
} {
  const { code, status, message } = readErrorCodeAndStatus(error);
  const subcode = readErrorSubcode(error);
  if (isStepUpRequired(error) || isMfaRequired(error)) {
    return { reason: 'kernel-step-up', code, subcode, status, message };
  }
  if (isAuthBlockingError(error)) {
    return { reason: 'auth', code, subcode, status, message };
  }
  if (isHrModuleUnavailableError(error)) {
    return { reason: 'module-disabled', code, subcode, status, message };
  }
  if (isHrSelfNotLinkedError(error)) {
    return { reason: 'not-linked', code, subcode, status, message };
  }
  if (code === 'HR_EMPLOYEE_ENDED') {
    return { reason: 'employee-ended', code, subcode, status, message };
  }
  if (code === 'HR_ATTENDANCE_ALREADY_CHECKED_IN') {
    return { reason: 'already-checked-in', code, subcode, status, message };
  }
  if (code === 'HR_ATTENDANCE_NOT_CHECKED_IN') {
    return { reason: 'not-checked-in', code, subcode, status, message };
  }
  if (code === 'HR_ATTENDANCE_ALREADY_CHECKED_OUT') {
    return { reason: 'already-checked-out', code, subcode, status, message };
  }
  if (code === 'HR_ATTENDANCE_QR_INVALID' || code === 'HR_ATTENDANCE_QR_WRONG_BRANCH') {
    return { reason: 'qr-invalid', code, subcode, status, message };
  }
  if (code === 'HR_ATTENDANCE_GEOFENCE_REQUIRED') {
    return { reason: 'geofence-required', code, subcode, status, message };
  }
  if (code === 'HR_ATTENDANCE_OUT_OF_ZONE') {
    return { reason: 'out-of-zone', code, subcode, status, message };
  }
  if (code === 'HR_ATTENDANCE_TIME_INVALID') {
    return { reason: 'time-invalid', code, subcode, status, message };
  }
  if (isHrForbiddenError(error)) {
    return { reason: 'forbidden', code, subcode, status, message };
  }
  if (isHrNotFoundError(error)) {
    return { reason: 'not-found', code, subcode, status, message };
  }
  if (isLikelyNetworkError(error)) {
    return { reason: 'offline', code, subcode, status, message };
  }
  return { reason: 'refused', code, subcode, status, message };
}

export function hrFailureMessageKey(
  reason: HrActionFailureReason,
  enforcementMode?: HrSelfGeofencePolicy['enforcementMode'] | null,
): MessageKey {
  switch (reason) {
    case 'offline':
      return 'hr.error.offline';
    case 'kernel-step-up':
      return 'stepUp.kernelMfaPrompt';
    case 'auth':
      return 'hr.error.auth';
    case 'module-disabled':
      return 'hr.error.moduleOff';
    case 'not-linked':
      return 'hr.unlinked.body';
    case 'employee-ended':
      return 'hr.attendance.employeeEnded';
    case 'forbidden':
      return 'hr.error.viewer';
    case 'not-found':
      return 'hr.error.notFound';
    case 'already-checked-in':
      return 'hr.attendance.error.alreadyCheckedIn';
    case 'not-checked-in':
      return 'hr.attendance.error.notCheckedIn';
    case 'already-checked-out':
      return 'hr.attendance.error.alreadyCheckedOut';
    case 'qr-required':
      return 'hr.attendance.error.qrRequired';
    case 'qr-invalid':
      return 'hr.attendance.error.qrInvalid';
    case 'geofence-required':
      return enforcementMode === 'advisory'
        ? 'hr.attendance.error.geofenceRequiredAdvisory'
        : 'hr.attendance.error.geofenceRequired';
    case 'out-of-zone':
      return enforcementMode === 'advisory'
        ? 'hr.attendance.error.outOfZoneAdvisory'
        : 'hr.attendance.error.outOfZone';
    case 'time-invalid':
      return 'hr.attendance.error.timeInvalid';
    case 'refused':
    default:
      return 'hr.error.generic';
  }
}

/**
 * Exact signed decimal-string addition using BigInt scaled arithmetic (never JS floating-point `number`).
 */
export function addDecimalStrings(values: readonly (string | null | undefined)[]): string {
  const parsed: Array<{ neg: boolean; intPart: string; fracPart: string }> = [];
  let maxScale = 0;

  for (const raw of values) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const match = DECIMAL_RE.exec(trimmed);
    if (!match) continue;
    const fracPart = match[3] ?? '';
    if (fracPart.length > maxScale) maxScale = fracPart.length;
    parsed.push({
      neg: Boolean(match[1]),
      intPart: match[2] ?? '0',
      fracPart,
    });
  }

  let total = 0n;
  const scaleFactor = 10n ** BigInt(maxScale);
  for (const item of parsed) {
    const scaled =
      BigInt(item.intPart) * scaleFactor +
      BigInt(item.fracPart.padEnd(maxScale, '0') || '0');
    total += item.neg ? -scaled : scaled;
  }

  if (total === 0n) return '0';
  const neg = total < 0n;
  const abs = neg ? -total : total;
  const whole = abs / scaleFactor;
  const frac = maxScale > 0 ? (abs % scaleFactor).toString().padStart(maxScale, '0').replace(/0+$/, '') : '';
  const body = frac.length > 0 ? `${whole.toString()}.${frac}` : whole.toString();
  return neg ? `-${body}` : body;
}

export function formatDecimalString(raw: string | null | undefined, locale: Locale = 'vi'): string {
  return formatMoney(raw, null, locale);
}

export function formatMinutesLabel(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return '';
  const safe = Math.max(0, Math.trunc(minutes));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return m === 0 ? `${h}h` : `${h}h ${String(m).padStart(2, '0')}m`;
}

export function formatShiftMinute(minute: number): string {
  const safe = ((Math.trunc(minute) % 1440) + 1440) % 1440;
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatVietnamClockTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(11, 16);
}

export function vietnamTodayDate(now: Date = new Date()): string {
  return new Date(now.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}

export function vietnamCurrentMonth(now: Date = new Date()): string {
  return new Date(now.getTime() + VN_OFFSET_MS).toISOString().slice(0, 7);
}

export function shiftWeekStartDate(workDate: string): string {
  const match = DATE_RE.exec(workDate.trim());
  if (!match) return workDate;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const utc = Date.UTC(y, m - 1, d);
  const dow = new Date(utc).getUTCDay();
  const offset = (dow + 6) % 7;
  return new Date(utc - offset * DAY_MS).toISOString().slice(0, 10);
}

export function stepYearMonth(month: string, delta: number): string {
  if (!MONTH_RE.test(month)) return vietnamCurrentMonth();
  const parts = month.split('-');
  const year = Number(parts[0]);
  const mon = Number(parts[1]);
  const totalMonths = year * 12 + (mon - 1) + Math.trunc(delta);
  const nextYear = Math.floor(totalMonths / 12);
  const nextMon = ((totalMonths % 12) + 12) % 12 + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMon).padStart(2, '0')}`;
}

export interface TodayShiftBadgeView {
  workDate: string;
  shiftCode: string;
  shiftName: string;
  startMinute: number;
  endMinute: number;
  crossesMidnight: boolean;
  windowLabel: string;
}

export function resolveTodayShiftBadge(
  shifts: HrSelfShiftsResult | null | undefined,
  workDate: string,
): TodayShiftBadgeView | null {
  if (!shifts) return null;
  const match = shifts.assignments.find((a) => a.workDate === workDate && a.publishStatus === 'published');
  if (!match) return null;
  const startText = formatShiftMinute(match.startMinute);
  const endText = formatShiftMinute(match.endMinute);
  return {
    workDate: match.workDate,
    shiftCode: match.shiftCode,
    shiftName: match.shiftName,
    startMinute: match.startMinute,
    endMinute: match.endMinute,
    crossesMidnight: match.crossesMidnight,
    windowLabel: match.crossesMidnight ? `${startText} - ${endText} (+1)` : `${startText} - ${endText}`,
  };
}

export type AttendanceEffectiveStatus =
  | 'present'
  | 'half_day'
  | 'missing_checkout'
  | 'checked_in_open'
  | 'adjusted';

export function resolveEffectiveAttendanceStatus(
  row: HrAttendanceLogView,
  today: string,
): AttendanceEffectiveStatus {
  if (row.status === 'missing_checkout' && row.workDate === today && row.checkedOutAt === null) {
    return 'checked_in_open';
  }
  return row.status;
}

export function attendanceStatusBadgeTone(
  status: AttendanceEffectiveStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'present') return 'success';
  if (status === 'missing_checkout') return 'danger';
  if (status === 'half_day') return 'warn';
  return 'info';
}

export function attendanceStatusMessageKey(status: AttendanceEffectiveStatus): MessageKey {
  switch (status) {
    case 'present':
      return 'hr.attendance.statuses.present';
    case 'half_day':
      return 'hr.attendance.statuses.half_day';
    case 'missing_checkout':
      return 'hr.attendance.statuses.missing_checkout';
    case 'checked_in_open':
      return 'hr.attendance.statuses.checked_in_open';
    case 'adjusted':
      return 'hr.attendance.statuses.adjusted';
  }
}

export function attendanceMethodMessageKey(method: HrAttendanceLogView['checkInMethod']): MessageKey {
  switch (method) {
    case 'web':
      return 'hr.attendance.methods.web';
    case 'qr':
      return 'hr.attendance.methods.qr';
    case 'manual':
      return 'hr.attendance.methods.manual';
    case 'kiosk_pin':
      return 'hr.attendance.methods.kiosk_pin';
  }
}

export function attendanceAnomalyMessageKey(kind: HrAttendanceLogView['anomalies'][number]): MessageKey {
  switch (kind) {
    case 'missing_checkout':
      return 'hr.attendance.anomalies.missing_checkout';
    case 'short_day':
      return 'hr.attendance.anomalies.short_day';
    case 'long_day':
      return 'hr.attendance.anomalies.long_day';
    case 'weekend_work':
      return 'hr.attendance.anomalies.weekend_work';
    case 'holiday_work':
      return 'hr.attendance.anomalies.holiday_work';
    case 'out_of_zone':
      return 'hr.attendance.anomalies.out_of_zone';
  }
}

export interface AttendanceUiState {
  today: string;
  todayLog: HrAttendanceLogView | null;
  activeOpenLog: HrAttendanceLogView | null;
  isOvernightOpen: boolean;
  canCheckIn: boolean;
  canCheckOut: boolean;
  geofencePolicy: HrSelfGeofencePolicy | null;
  showGeofencePrompt: boolean;
}

export function resolveAttendanceUiState(
  data: HrSelfAttendanceListResult | null | undefined,
  employeeStatus: HrSelfProfile['status'] | null = 'active',
): AttendanceUiState {
  if (!data) {
    return {
      today: vietnamTodayDate(),
      todayLog: null,
      activeOpenLog: null,
      isOvernightOpen: false,
      canCheckIn: false,
      canCheckOut: false,
      geofencePolicy: null,
      showGeofencePrompt: false,
    };
  }
  const today = data.today;
  const todayLog = data.todayLog ?? null;
  const activeOpenLog =
    data.openLog !== undefined
      ? data.openLog
      : todayLog && todayLog.checkedOutAt === null
        ? todayLog
        : null;
  const isActiveEmployee = employeeStatus === 'active';
  const isOvernightOpen = activeOpenLog !== null && activeOpenLog.workDate !== today;
  const canCheckIn = isActiveEmployee && todayLog === null && activeOpenLog === null;
  const canCheckOut = isActiveEmployee && activeOpenLog !== null;
  const geofencePolicy = data.geofencePolicy ?? null;
  const geofenceEnabled = Boolean(geofencePolicy && geofencePolicy.enabledCount > 0);
  const showGeofencePrompt =
    geofenceEnabled &&
    (canCheckIn || (canCheckOut && Boolean(geofencePolicy?.requireOnCheckout)));

  return {
    today,
    todayLog,
    activeOpenLog,
    isOvernightOpen,
    canCheckIn,
    canCheckOut,
    geofencePolicy,
    showGeofencePrompt,
  };
}

function cleanOptionalText(raw: string | null | undefined, maxLength: number): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength).trim();
}

function buildLocationFields(params: {
  coords?: OneShotCoords | null;
  wifiSsid?: string | null;
  wifiBssid?: string | null;
}): {
  latitude?: number;
  longitude?: number;
  wifiSsid?: string;
  wifiBssid?: string;
} {
  const ssid = cleanOptionalText(params.wifiSsid, HR_GEOFENCE_SSID_MAX);
  const bssid = cleanOptionalText(params.wifiBssid, HR_GEOFENCE_BSSID_MAX);
  const coords = params.coords;
  const hasValidCoords =
    coords !== null &&
    coords !== undefined &&
    Number.isFinite(coords.latitude) &&
    Number.isFinite(coords.longitude) &&
    coords.latitude >= -90 &&
    coords.latitude <= 90 &&
    coords.longitude >= -180 &&
    coords.longitude <= 180;

  return {
    ...(hasValidCoords ? { latitude: coords.latitude, longitude: coords.longitude } : {}),
    ...(ssid ? { wifiSsid: ssid } : {}),
    ...(bssid ? { wifiBssid: bssid } : {}),
  };
}

export interface CheckInRequestParams {
  method: HrAttendanceSelfCheckinMethod;
  qrToken?: string | null;
  note?: string | null;
  coords?: OneShotCoords | null;
  wifiSsid?: string | null;
  wifiBssid?: string | null;
}

type BuiltCheckInInput =
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['attendance']['checkIn']>[0] }
  | { ok: false; reason: 'qr-required' };

export function buildCheckInInput(params: CheckInRequestParams): BuiltCheckInInput {
  const cleanQr = cleanOptionalText(params.qrToken, HR_ATTENDANCE_QR_TOKEN_MAX);
  if (params.method === 'qr' && !cleanQr) {
    return { ok: false, reason: 'qr-required' };
  }
  const cleanNote = cleanOptionalText(params.note, HR_ATTENDANCE_NOTE_MAX);
  const geoFields = buildLocationFields(params);

  return {
    ok: true,
    payload: {
      method: params.method,
      ...(params.method === 'qr' && cleanQr ? { qrToken: cleanQr } : {}),
      ...(cleanNote ? { note: cleanNote } : {}),
      ...geoFields,
    },
  };
}

export interface CheckOutRequestParams {
  workDate?: string | null;
  qrToken?: string | null;
  note?: string | null;
  coords?: OneShotCoords | null;
  wifiSsid?: string | null;
  wifiBssid?: string | null;
}

export function buildCheckOutInput(
  params: CheckOutRequestParams,
): Parameters<LudyClient['hr']['self']['attendance']['checkOut']>[0] {
  const cleanDate = params.workDate?.trim();
  const validDate = cleanDate && DATE_RE.test(cleanDate) ? cleanDate : undefined;
  const cleanQr = cleanOptionalText(params.qrToken, HR_ATTENDANCE_QR_TOKEN_MAX);
  const cleanNote = cleanOptionalText(params.note, HR_ATTENDANCE_NOTE_MAX);
  const geoFields = buildLocationFields(params);

  return {
    ...(validDate ? { workDate: validDate } : {}),
    ...(cleanQr ? { qrToken: cleanQr } : {}),
    ...(cleanNote ? { note: cleanNote } : {}),
    ...geoFields,
  };
}

export function buildAttendanceListInput(
  month?: string | null,
): Parameters<LudyClient['hr']['self']['attendance']['list']>[0] {
  const clean = month?.trim();
  if (clean && MONTH_RE.test(clean)) {
    return { month: clean };
  }
  return {};
}

export function buildShiftsListInput(
  weekStart?: string | null,
): Parameters<LudyClient['hr']['self']['shifts']['list']>[0] {
  const clean = weekStart?.trim();
  if (clean && DATE_RE.test(clean)) {
    return { weekStart: clean };
  }
  return {};
}

export function resolvePhaseGeofenceRequirements(
  geofencePolicy: HrSelfGeofencePolicy | null,
  phase: 'checkin' | 'checkout',
): { requiresCoordinates: boolean; requiresWifi: boolean; isStrict: boolean } {
  if (!geofencePolicy) {
    return { requiresCoordinates: false, requiresWifi: false, isStrict: false };
  }
  const relevantWorkplaces =
    phase === 'checkout'
      ? geofencePolicy.workplaces.filter((w) => w.requireOnCheckout)
      : geofencePolicy.workplaces;
  return {
    requiresCoordinates:
      relevantWorkplaces.length > 0
        ? relevantWorkplaces.some((w) => w.requiresCoordinates)
        : geofencePolicy.requiresCoordinates,
    requiresWifi:
      relevantWorkplaces.length > 0
        ? relevantWorkplaces.some((w) => w.requiresWifi)
        : geofencePolicy.requiresWifi,
    isStrict:
      relevantWorkplaces.length > 0
        ? relevantWorkplaces.some((w) => w.enforcementMode === 'strict')
        : geofencePolicy.enforcementMode === 'strict',
  };
}

export function evaluateTapGeofenceReadiness(options: {
  showGeofencePrompt: boolean;
  geofencePolicy: HrSelfGeofencePolicy | null;
  coords: OneShotCoords | null;
  wifiSsid: string;
  wifiBssid: string;
  phase?: 'checkin' | 'checkout';
}): { canSubmit: boolean; gpsNotice: 'advisory' | 'strict' | null } {
  if (!options.showGeofencePrompt || !options.geofencePolicy) {
    return { canSubmit: true, gpsNotice: null };
  }
  const { requiresCoordinates, isStrict } = resolvePhaseGeofenceRequirements(
    options.geofencePolicy,
    options.phase ?? 'checkin',
  );

  const hasWifi = options.wifiSsid.trim().length > 0 || options.wifiBssid.trim().length > 0;
  if (!options.coords && requiresCoordinates && !hasWifi) {
    if (isStrict) {
      return { canSubmit: false, gpsNotice: 'strict' };
    }
    return { canSubmit: true, gpsNotice: 'advisory' };
  }
  return { canSubmit: true, gpsNotice: null };
}
