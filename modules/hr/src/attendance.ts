// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 5C (#4447) & Stage 8B (#5423): Web/PWA 1-click attendance check-in/out, office QR stamp,
// opt-in workplace GPS Haversine + WiFi BSSID/SSID verification strictly at tap time,
// deterministic anomaly checks, audited Ly narration snapshot, human exception approval,
// and monthly payroll rollup via decimal.js.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  HR_ATTENDANCE_NOTE_MAX,
  HR_DEFAULT_WORKING_DAYS,
  isCompensatoryWorkday,
  isEffectiveHoliday,
  resolveEffectiveDayKind,
  tableWrite,
  vietnamMonth,
  vietnamToday,
  weekdayOf,
  zHrAttendanceAdjust,
  zHrAttendanceAnomaliesAsk,
  zHrAttendanceAnomaliesAudit,
  zHrAttendanceExceptionDecide,
  zHrAttendanceList,
  zHrAttendanceQrRotate,
  zHrAttendanceRollupToPayroll,
  zHrPayrollInputs,
  zHrSelfAttendanceCheckIn,
  zHrSelfAttendanceCheckOut,
  zHrSelfAttendanceList,
  zHrWorkplaceGeofenceCreate,
  zHrWorkplaceGeofenceList,
  zHrWorkplaceGeofenceToggle,
  zHrWorkplaceGeofenceUpdate,
  type HrAdminAttendanceRow,
  type HrAttendanceAdjust,
  type HrAttendanceAnomaliesAsk,
  type HrAttendanceAnomaliesAudit,
  type HrAttendanceAnomaliesSnapshot,
  type HrAttendanceAnomaly,
  type HrAttendanceAnomalyKind,
  type HrAttendanceCompensatoryOverlap,
  type HrAttendanceExceptionDecide,
  type HrAttendanceExceptionStatus,
  type HrAttendanceGeofenceStatus,
  type HrAttendanceList,
  type HrAttendanceListResult,
  type HrAttendanceLogView,
  type HrAttendanceMethod,
  type HrAttendanceQrMode,
  type HrAttendanceQrRotate,
  type HrAttendanceQrRotateResult,
  type HrAttendanceRollupResult,
  type HrAttendanceRollupRow,
  type HrAttendanceRollupTimesheetPeriod,
  type HrAttendanceRollupToPayroll,
  type HrAttendanceStatus,
  type HrAttendanceSummary,
  type HrAttendanceYtdOvertimeAlert,
  type HrGeofenceEnforcementMode,
  type HrKioskAnomalyItem,
  type HrOvertimeDayKind,
  type HrPayBasis,
  type HrPayrollInputs,
  type HrSelfAttendanceCheckIn,
  type HrSelfAttendanceCheckOut,
  type HrSelfAttendanceList,
  type HrSelfAttendanceListResult,
  type HrSelfGeofencePolicy,
  type HrTimesheetPeriodStatus,
  type HrWorkplaceGeofenceCreate,
  type HrWorkplaceGeofenceList,
  type HrWorkplaceGeofenceListResult,
  type HrWorkplaceGeofenceToggle,
  type HrWorkplaceGeofenceUpdate,
  type HrWorkplaceGeofenceView,
  type OrgHolidayOverrideEntry,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, toMoney } from '@ludy/l10n-vn';
import { loadPendingCorrectionAnomalies } from './attendance-corrections.ts';
import { MANAGERS, resolveEntity, resolveWorkLocation, userOf } from './employees.ts';
import { loadHolidayOverrides, orgIncludeVietnamHolidays } from './holidays.ts';
import { STAFF_ROLES, resolveSelfEmployee } from './leave-requests.ts';
import { isRotatingAttendanceQrToken } from './kiosk.ts';
import { hrManifest } from './manifest.ts';
import { evaluateAnnualOvertimeCap, readOvertimeSettings } from './overtime.ts';
import { termsInForceForMonth } from './payroll-dates.ts';
import {
  LINE_UPDATE_COLUMNS,
  applyBatchLineUpdates,
  figuresOf,
  loadGlobalRulesForRun,
  lockDraftLines,
  resolveDraftLineTarget,
  rulesForEmployee,
  sameOvertimeEntries,
} from './payroll-run.ts';
import {
  DAY_MS,
  computeShiftAdherence,
  computeShiftAdjustedNightMinutes,
  nightOverlapMinutes,
  toShiftTemplateWindow,
  type ShiftTemplateWindow,
} from './shifts.ts';

export { nightOverlapMinutes };

export const HALF_DAY_THRESHOLD_MINUTES = 360;
export const SHORT_DAY_ANOMALY_MINUTES = 240;
export const LONG_DAY_ANOMALY_MINUTES = 600;
export const REGULAR_SHIFT_MINUTES = 540;
export const WORKPLACE_GEOFENCE_LIST_LIMIT = 200;
const EARTH_RADIUS_METERS = 6_371_000;
const QR_HASH_PREFIX = 'crove-attendance-qr:v1:';
const CANONICAL_BSSID_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/** Normalizes a WiFi BSSID MAC string (e.g. `AA-BB-CC-DD-EE-FF` or `a:b:c:d:e:f`) into canonical `aa:bb:cc:dd:ee:ff`. */
export function normalizeWifiBssid(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (CANONICAL_BSSID_RE.test(trimmed)) return trimmed;
  const parts = trimmed.split(/[:-]/);
  if (parts.length === 6 && parts.every((p) => /^[0-9a-f]{1,2}$/.test(p))) {
    return parts.map((p) => p.padStart(2, '0')).join(':');
  }
  const hexOnly = trimmed.replace(/\./g, '');
  if (/^[0-9a-f]{12}$/.test(hexOnly)) {
    return hexOnly.match(/.{2}/g)!.join(':');
  }
  return null;
}

/** Deterministic spherical Earth Haversine distance in rounded meters (0..50_000_000). */
export function computeHaversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const clamped = Math.min(1, Math.max(0, a));
  const c = 2 * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));
  return Math.min(50_000_000, Math.max(0, Math.round(EARTH_RADIUS_METERS * c)));
}

export interface WorkplaceGeofenceRuleInput {
  id: string;
  name: string;
  latitude: number | null;
  longitude: number | null;
  radiusMeters: number;
  wifiBssid: string | null;
  wifiSsid: string | null;
  enforcementMode: HrGeofenceEnforcementMode;
  requireOnCheckout?: boolean;
}

export interface EvaluatedGeofenceVerdict {
  configured: boolean;
  geofenceId: string | null;
  geofenceName: string | null;
  status: HrAttendanceGeofenceStatus;
  distanceMeters: number | null;
  wifiVerified: boolean | null;
  enforcementMode: HrGeofenceEnforcementMode | null;
  strictBlocked: boolean;
}

/** Pure deterministic evaluation of one-shot check-in/out coordinates & WiFi against active workplace geofences. */
export function evaluateWorkplaceGeofences(
  geofences: readonly WorkplaceGeofenceRuleInput[],
  probe: {
    phase?: 'checkin' | 'checkout';
    latitude?: number | null | undefined;
    longitude?: number | null | undefined;
    wifiBssid?: string | null | undefined;
    wifiSsid?: string | null | undefined;
  },
): EvaluatedGeofenceVerdict {
  const phase = probe.phase ?? 'checkin';
  const applicable =
    phase === 'checkout' ? geofences.filter((g) => Boolean(g.requireOnCheckout)) : geofences;
  if (applicable.length === 0) {
    return {
      configured: false,
      geofenceId: null,
      geofenceName: null,
      status: 'not_configured',
      distanceMeters: null,
      wifiVerified: null,
      enforcementMode: null,
      strictBlocked: false,
    };
  }

  const hasCoords =
    typeof probe.latitude === 'number' &&
    typeof probe.longitude === 'number' &&
    Number.isFinite(probe.latitude) &&
    Number.isFinite(probe.longitude) &&
    probe.latitude >= -90 &&
    probe.latitude <= 90 &&
    probe.longitude >= -180 &&
    probe.longitude <= 180;
  const normBssid = normalizeWifiBssid(probe.wifiBssid) ?? (probe.wifiBssid?.trim().toLowerCase() || null);
  const normSsid = probe.wifiSsid?.trim().toLowerCase() || null;
  const hasSignal = hasCoords || normBssid !== null || normSsid !== null;

  let anyStrict = false;
  let matched: {
    id: string;
    name: string;
    dist: number | null;
    wifi: boolean | null;
    mode: HrGeofenceEnforcementMode;
  } | null = null;
  let ref: {
    id: string;
    name: string;
    dist: number | null;
    wifiConfigured: boolean;
    mode: HrGeofenceEnforcementMode;
  } | null = null;

  for (const g of applicable) {
    if (g.enforcementMode === 'strict') anyStrict = true;
    const dist =
      g.latitude !== null && g.longitude !== null && hasCoords
        ? computeHaversineMeters(probe.latitude!, probe.longitude!, g.latitude, g.longitude)
        : null;
    const gpsOk = dist !== null && dist <= g.radiusMeters;
    const wifiConfigured = g.wifiBssid !== null || g.wifiSsid !== null;
    const gBssid = normalizeWifiBssid(g.wifiBssid);
    const gSsid = g.wifiSsid?.trim().toLowerCase() || null;
    const wifiOk =
      gBssid !== null
        ? normBssid !== null && normBssid === gBssid
        : gSsid !== null
          ? normSsid !== null && normSsid === gSsid
          : false;

    if (!ref || (dist !== null && (ref.dist === null || dist < ref.dist))) {
      ref = { id: g.id, name: g.name, dist, wifiConfigured, mode: g.enforcementMode };
    }
    if (gpsOk || wifiOk) {
      if (!matched || (dist !== null && (matched.dist === null || dist < matched.dist))) {
        matched = {
          id: g.id,
          name: g.name,
          dist,
          wifi: wifiConfigured ? wifiOk : null,
          mode: g.enforcementMode,
        };
      }
    }
  }

  if (matched) {
    return {
      configured: true,
      geofenceId: matched.id,
      geofenceName: matched.name,
      status: 'verified',
      distanceMeters: matched.dist,
      wifiVerified: matched.wifi,
      enforcementMode: matched.mode,
      strictBlocked: false,
    };
  }

  return {
    configured: true,
    geofenceId: ref?.id ?? null,
    geofenceName: ref?.name ?? null,
    status: hasSignal ? 'out_of_zone' : 'unverified',
    distanceMeters: ref?.dist ?? null,
    wifiVerified:
      hasSignal && ref?.wifiConfigured && (normBssid !== null || normSsid !== null) ? false : null,
    enforcementMode: anyStrict ? 'strict' : ref?.mode ?? 'advisory',
    strictBlocked: anyStrict,
  };
}

/** Extracts the raw QR secret from either a direct token or an app check-in link containing `#qr=...` or `?qr=...`. */
export function normalizeAttendanceQrToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/')) {
      const url = new URL(trimmed, 'https://app.ludy.local');
      if (url.hash) {
        const hashParams = new URLSearchParams(url.hash.slice(1));
        const hp = hashParams.get('qr')?.trim();
        if (hp) return hp;
      }
      const qp = url.searchParams.get('qr')?.trim();
      if (qp) return qp;
    }
  } catch {
    // Not a URL; treat as raw secret below.
  }
  const match = /(?:^|[?&#])qr=([^&#]+)/.exec(trimmed);
  if (match?.[1]) {
    try {
      return decodeURIComponent(match[1]).trim();
    } catch {
      return match[1].trim();
    }
  }
  return trimmed;
}

/** Deterministic SHA-256 hash stored and matched against `ludy_hr.attendance_qr_config.qr_secret_hash`. */
export function hashAttendanceQrSecret(orgId: string, legalEntityId: string, rawToken: string): string {
  const token = normalizeAttendanceQrToken(rawToken);
  return createHash('sha256').update(`${QR_HASH_PREFIX}${orgId}:${legalEntityId}:${token}`).digest('hex');
}

function isoDateOnly(d: Date | string): string {
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

function monthRange(month: string): { start: string; end: string } {
  const [yStr, mStr] = month.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    start: `${month}-01`,
    end: `${month}-${String(lastDay).padStart(2, '0')}`,
  };
}

/** Counts scheduled Mon-Sat days (plus org compensatory Sundays) and effective Mon-Sat/compensatory holidays within the active employment window. */
function monthCalendarRollupMetrics(args: {
  month: string;
  hireDate?: string | null | undefined;
  endedOn?: string | null | undefined;
  holidayOverrides?: readonly OrgHolidayOverrideEntry[] | undefined;
  includeVietnamDefaults?: boolean | undefined;
}): { scheduledMonSatDays: number; paidHolidayDays: number } {
  const { start, end } = monthRange(args.month);
  const [yearStr, monthStr] = args.month.split('-');
  const lastDay = Number(end.slice(8, 10));
  const activeStart = args.hireDate && args.hireDate > start ? args.hireDate : start;
  const activeEnd = args.endedOn && args.endedOn < end ? args.endedOn : end;
  let scheduledMonSatDays = 0;
  let paidHolidayDays = 0;
  for (let day = 1; day <= lastDay; day += 1) {
    const date = `${yearStr}-${monthStr}-${String(day).padStart(2, '0')}`;
    if (weekdayOf(date) === 7 && !isCompensatoryWorkday(date, args.holidayOverrides)) continue;
    scheduledMonSatDays += 1;
    if (
      date >= activeStart &&
      date <= activeEnd &&
      isEffectiveHoliday(date, args.holidayOverrides, args.includeVietnamDefaults ?? true)
    ) {
      paidHolidayDays += 1;
    }
  }
  return { scheduledMonSatDays, paidHolidayDays };
}

function elapsedMinutes(checkedInAt: Date, checkedOutAt: Date): number {
  const diff = Math.floor((checkedOutAt.getTime() - checkedInAt.getTime()) / 60_000);
  return Math.min(1440, Math.max(0, diff));
}

/** Deterministic anomaly classification (0 LLM tokens): weekend/holiday work, missing checkout, < 4h, > 10h, unapproved out_of_zone. */
export function detectAttendanceAnomalies(row: {
  workDate: string;
  today: string;
  checkedInAt: Date | null;
  checkedOutAt: Date | null;
  workedMinutes: number | null;
  status: HrAttendanceStatus;
  geofenceStatus?: HrAttendanceGeofenceStatus | null | undefined;
  checkoutGeofenceStatus?: HrAttendanceGeofenceStatus | null | undefined;
  exceptionStatus?: HrAttendanceExceptionStatus | null | undefined;
  holidayOverrides?: readonly OrgHolidayOverrideEntry[] | undefined;
  includeVietnamDefaults?: boolean | undefined;
}): HrAttendanceAnomalyKind[] {
  const out: HrAttendanceAnomalyKind[] = [];
  if (isEffectiveHoliday(row.workDate, row.holidayOverrides, row.includeVietnamDefaults ?? true)) {
    out.push('holiday_work');
  } else if (weekdayOf(row.workDate) === 7 && !isCompensatoryWorkday(row.workDate, row.holidayOverrides)) {
    out.push('weekend_work');
  }
  if ((row.status === 'missing_checkout' || row.checkedOutAt === null) && row.workDate < row.today) {
    out.push('missing_checkout');
  }
  if (
    row.workedMinutes !== null &&
    row.workedMinutes < SHORT_DAY_ANOMALY_MINUTES &&
    row.status !== 'missing_checkout' &&
    (row.workedMinutes > 0 || row.checkedInAt !== null)
  ) {
    out.push('short_day');
  }
  if (row.workedMinutes !== null && row.workedMinutes > LONG_DAY_ANOMALY_MINUTES) {
    out.push('long_day');
  }
  const hasZoneAlert =
    row.geofenceStatus === 'out_of_zone' ||
    row.geofenceStatus === 'unverified' ||
    row.checkoutGeofenceStatus === 'out_of_zone' ||
    row.checkoutGeofenceStatus === 'unverified';
  if (hasZoneAlert && row.exceptionStatus !== 'approved') {
    out.push('out_of_zone');
  }
  return out;
}

function formatDecimalString(dec: ReturnType<typeof money>, scale: number): string {
  const fixed = dec.toDecimalPlaces(scale).toFixed(scale);
  if (!fixed.includes('.')) return fixed;
  const trimmed = fixed.replace(/\.?0+$/, '');
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

function formatCoord(val: number | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  return val.toFixed(6);
}

export interface AttendanceRollupEntry {
  workDate: string;
  checkedInAt: Date | null;
  checkedOutAt: Date | null;
  workedMinutes: number | null;
  status: HrAttendanceStatus;
  shift?: ShiftTemplateWindow | null | undefined;
}

export interface ComputedEmployeeAttendanceRollup {
  workedDays: string;
  paidLeaveDays: string;
  unpaidLeaveDays: string;
  paidHolidayHours: string;
  workedHours: string | null;
  overtimeHours: string;
  nightHours: string;
  overtime: HrPayrollInputs['overtime'];
}

function dayKindForDate(
  workDate: string,
  holidayOverrides?: readonly OrgHolidayOverrideEntry[] | undefined,
  includeVietnamDefaults = true,
): HrOvertimeDayKind {
  return resolveEffectiveDayKind(workDate, holidayOverrides, includeVietnamDefaults);
}

function isWithinEmploymentWindow(workDate: string, hireDate?: string | null, endedOn?: string | null): boolean {
  return (!hireDate || workDate >= hireDate) && (!endedOn || workDate <= endedOn);
}

/** Deterministic decimal.js rollup of an employee's month attendance into payroll inputs (100% parity with CSV import). */
export function computeEmployeeAttendanceRollup(args: {
  month: string;
  workingDays: string;
  payBasis: HrPayBasis;
  scheduledHoursPerDay?: string | null | undefined;
  existingInputs: HrPayrollInputs;
  paidLeaveDays: string;
  hireDate?: string | null | undefined;
  endedOn?: string | null | undefined;
  entries: readonly AttendanceRollupEntry[];
  compOffOtMinutesByDate?: ReadonlyMap<string, { day: number; night: number }> | undefined;
  holidayOverrides?: readonly OrgHolidayOverrideEntry[] | undefined;
  includeVietnamDefaults?: boolean | undefined;
}): ComputedEmployeeAttendanceRollup {
  const includeVietnamDefaults = args.includeVietnamDefaults ?? true;
  let workedDaysDec = money('0');
  let normalRegularMinutes = 0;
  let ordinaryNightMinutes = 0;
  const otMinutes: Record<`${HrOvertimeDayKind}:${'day' | 'night'}`, number> = {
    'normal_day:day': 0,
    'normal_day:night': 0,
    'weekly_rest_day:day': 0,
    'weekly_rest_day:night': 0,
    'holiday:day': 0,
    'holiday:night': 0,
  };

  for (const e of args.entries) {
    if (!isWithinEmploymentWindow(e.workDate, args.hireDate, args.endedOn)) continue;
    if (e.status === 'missing_checkout' || e.workedMinutes === null) continue;
    const mins = Math.max(0, Math.min(1440, e.workedMinutes));
    const kind = dayKindForDate(e.workDate, args.holidayOverrides, includeVietnamDefaults);

    if (kind === 'normal_day') {
      if (e.status === 'present') {
        workedDaysDec = workedDaysDec.plus('1');
      } else if (e.status === 'half_day') {
        workedDaysDec = workedDaysDec.plus('0.5');
      } else if (e.status === 'adjusted') {
        if (mins >= HALF_DAY_THRESHOLD_MINUTES) workedDaysDec = workedDaysDec.plus('1');
        else if (mins > 0) workedDaysDec = workedDaysDec.plus('0.5');
      }

      const regularMins = Math.min(mins, REGULAR_SHIFT_MINUTES);
      const extraMins = Math.max(0, mins - REGULAR_SHIFT_MINUTES);
      normalRegularMinutes += regularMins;

      const regularEnd =
        e.checkedInAt && e.checkedOutAt
          ? new Date(Math.min(e.checkedOutAt.getTime(), e.checkedInAt.getTime() + regularMins * 60_000))
          : null;
      const ordNight =
        regularMins > 0 && e.checkedInAt && regularEnd
          ? computeShiftAdjustedNightMinutes(e.checkedInAt, regularEnd, regularMins)
          : 0;
      const otStart = e.checkedInAt ? new Date(e.checkedInAt.getTime() + REGULAR_SHIFT_MINUTES * 60_000) : null;
      const otEnd =
        extraMins > 0 && otStart && e.checkedOutAt
          ? new Date(Math.min(e.checkedOutAt.getTime(), otStart.getTime() + extraMins * 60_000))
          : null;
      const otNight =
        extraMins > 0 && otStart && otEnd
          ? computeShiftAdjustedNightMinutes(otStart, otEnd, extraMins)
          : 0;
      ordinaryNightMinutes += ordNight;
      otMinutes['normal_day:night'] += otNight;
      otMinutes['normal_day:day'] += Math.max(0, extraMins - otNight);
    } else {
      const creditedEnd =
        e.checkedInAt && e.checkedOutAt
          ? new Date(Math.min(e.checkedOutAt.getTime(), e.checkedInAt.getTime() + mins * 60_000))
          : null;
      let night =
        e.checkedInAt && creditedEnd
          ? computeShiftAdjustedNightMinutes(e.checkedInAt, creditedEnd, mins)
          : 0;
      let day = Math.max(0, mins - night);
      const compOff = args.compOffOtMinutesByDate?.get(e.workDate);
      if (compOff) {
        const deductNight = Math.min(night, compOff.night);
        night -= deductNight;
        const leftNight = compOff.night - deductNight;
        const deductDay = Math.min(day, compOff.day + leftNight);
        day -= deductDay;
        const leftDay = compOff.day + leftNight - deductDay;
        if (leftDay > 0 && night > 0) {
          night = Math.max(0, night - leftDay);
        }
      }
      otMinutes[`${kind}:night`] += night;
      otMinutes[`${kind}:day`] += day;
    }
  }

  const { scheduledMonSatDays, paidHolidayDays } = monthCalendarRollupMetrics({
    month: args.month,
    hireDate: args.hireDate,
    endedOn: args.endedOn,
    holidayOverrides: args.holidayOverrides,
    includeVietnamDefaults,
  });
  const paidLeaveDec = money(args.paidLeaveDays);
  const workingDaysDec = money(args.workingDays);
  const scheduledCapDec = money(scheduledMonSatDays);
  const effectiveWorkingDaysDec = workingDaysDec.lt(scheduledCapDec) ? workingDaysDec : scheduledCapDec;
  const compensatedDec = workedDaysDec
    .plus(paidHolidayDays)
    .plus(paidLeaveDec)
    .plus(args.existingInputs.daysNotEmployed)
    .plus(args.existingInputs.sicknessBhxhDays)
    .plus(args.existingInputs.maternityBhxhDays);
  const shortfallDec = effectiveWorkingDaysDec.minus(compensatedDec);
  const unpaidLeaveDec = shortfallDec.gt(0)
    ? shortfallDec.gt(workingDaysDec)
      ? workingDaysDec
      : shortfallDec
    : money('0');

  const otOrder: readonly { dayKind: HrOvertimeDayKind; night: boolean; key: keyof typeof otMinutes }[] = [
    { dayKind: 'normal_day', night: false, key: 'normal_day:day' },
    { dayKind: 'weekly_rest_day', night: false, key: 'weekly_rest_day:day' },
    { dayKind: 'holiday', night: false, key: 'holiday:day' },
    { dayKind: 'normal_day', night: true, key: 'normal_day:night' },
    { dayKind: 'weekly_rest_day', night: true, key: 'weekly_rest_day:night' },
    { dayKind: 'holiday', night: true, key: 'holiday:night' },
  ];

  const overtime: HrPayrollInputs['overtime'] = [];
  let totalOtHoursDec = money('0');
  for (const spec of otOrder) {
    const m = otMinutes[spec.key];
    if (m <= 0) continue;
    const hDec = money(m).div(60).toDecimalPlaces(2);
    if (!hDec.gt(0)) continue;
    totalOtHoursDec = totalOtHoursDec.plus(hDec);
    overtime.push({ dayKind: spec.dayKind, night: spec.night, hours: formatDecimalString(hDec, 2) });
  }

  const nightHoursDec = money(ordinaryNightMinutes).div(60).toDecimalPlaces(2);
  const scheduledHoursDec =
    args.scheduledHoursPerDay !== null && args.scheduledHoursPerDay !== undefined
      ? money(args.scheduledHoursPerDay)
      : null;
  const paidHolidayHoursDec =
    args.payBasis === 'hourly' &&
    scheduledHoursDec !== null &&
    scheduledHoursDec.gt(0) &&
    paidHolidayDays > 0
      ? money(paidHolidayDays).times(scheduledHoursDec)
      : money('0');
  const workedHoursStr =
    args.payBasis === 'hourly'
      ? formatDecimalString(money(normalRegularMinutes).div(60).plus(paidHolidayHoursDec).toDecimalPlaces(2), 2)
      : null;

  return {
    workedDays: formatDecimalString(workedDaysDec, 1),
    paidLeaveDays: formatDecimalString(paidLeaveDec, 1),
    unpaidLeaveDays: formatDecimalString(unpaidLeaveDec, 1),
    paidHolidayHours: formatDecimalString(paidHolidayHoursDec, 2),
    workedHours: workedHoursStr,
    overtimeHours: formatDecimalString(totalOtHoursDec, 2),
    nightHours: formatDecimalString(nightHoursDec, 2),
    overtime,
  };
}

async function loadShiftWindowsMap(
  trx: Parameters<Parameters<typeof defineQuery>[0]['handler']>[0]['trx'],
  orgId: string,
  employeeIds: readonly string[],
  startDate: string,
  endDate: string,
): Promise<Map<string, ShiftTemplateWindow>> {
  const out = new Map<string, ShiftTemplateWindow>();
  if (employeeIds.length === 0) return out;
  const rows = await trx
    .selectFrom('ludy_hr.shift_assignment as sa')
    .innerJoin('ludy_hr.shift_template as st', (j) =>
      j
        .onRef('st.org_id', '=', 'sa.org_id')
        .onRef('st.legal_entity_id', '=', 'sa.legal_entity_id')
        .onRef('st.id', '=', 'sa.shift_template_id'),
    )
    .select([
      'sa.employee_id',
      'sa.work_date',
      'st.id as template_id',
      'st.code',
      'st.name',
      'st.start_minute',
      'st.end_minute',
      'st.break_minutes',
      'st.grace_late_minutes',
      'st.grace_early_minutes',
      'st.crosses_midnight',
    ])
    .where('sa.org_id', '=', orgId)
    .where('sa.employee_id', 'in', [...employeeIds])
    .where('sa.work_date', '>=', startDate)
    .where('sa.work_date', '<=', endDate)
    .execute();
  for (const r of rows) {
    out.set(
      `${r.employee_id}:${isoDateOnly(r.work_date)}`,
      toShiftTemplateWindow({
        id: r.template_id,
        code: r.code,
        name: r.name,
        start_minute: r.start_minute,
        end_minute: r.end_minute,
        break_minutes: r.break_minutes,
        grace_late_minutes: r.grace_late_minutes,
        grace_early_minutes: r.grace_early_minutes,
        crosses_midnight: r.crosses_midnight,
      }),
    );
  }
  return out;
}

function toWorkplaceGeofenceView(row: {
  id: string;
  legal_entity_id: string;
  work_location_id?: string | null;
  name: string;
  latitude: string | null;
  longitude: string | null;
  radius_meters: number;
  wifi_bssid: string | null;
  wifi_ssid: string | null;
  enforcement_mode: HrGeofenceEnforcementMode;
  require_on_checkout: boolean;
  enabled: boolean;
  updated_at: Date;
}): HrWorkplaceGeofenceView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    workLocationId: row.work_location_id ?? null,
    name: row.name,
    latitude: row.latitude,
    longitude: row.longitude,
    radiusMeters: row.radius_meters,
    wifiBssid: row.wifi_bssid,
    wifiSsid: row.wifi_ssid,
    enforcementMode: row.enforcement_mode,
    requireOnCheckout: row.require_on_checkout,
    enabled: row.enabled,
    updatedAt: row.updated_at.toISOString(),
  };
}

function toAttendanceLogView(
  row: {
    id: string;
    legal_entity_id: string;
    employee_id: string;
    work_date: Date | string;
    checked_in_at: Date | null;
    checked_out_at: Date | null;
    check_in_method: HrAttendanceMethod;
    worked_minutes: number | null;
    status: HrAttendanceStatus;
    note: string | null;
    geofence_id?: string | null;
    geofence_status?: HrAttendanceGeofenceStatus;
    geofence_distance_meters?: number | null;
    wifi_verified?: boolean | null;
    checkout_geofence_status?: HrAttendanceGeofenceStatus | null;
    checkout_distance_meters?: number | null;
    checkout_wifi_verified?: boolean | null;
    exception_status?: HrAttendanceExceptionStatus | null;
    exception_decided_at?: Date | null;
    work_location_id?: string | null;
    kiosk_device_id?: string | null;
    offline_queued?: boolean;
    qr_mode?: HrAttendanceQrMode | null;
    updated_at: Date;
  },
  today: string,
  shift: ShiftTemplateWindow | null = null,
  geofenceName: string | null = null,
  holidayOverrides?: readonly OrgHolidayOverrideEntry[] | undefined,
  includeVietnamDefaults = true,
): HrAttendanceLogView {
  const workDate = isoDateOnly(row.work_date);
  const adherence = computeShiftAdherence({
    workDate,
    checkedInAt: row.checked_in_at,
    checkedOutAt: row.checked_out_at,
    status: row.status,
    shift,
  });
  let nightMinutes = 0;
  if (row.checked_in_at && row.checked_out_at && row.worked_minutes !== null && row.status !== 'missing_checkout') {
    const mins = Math.max(0, Math.min(1440, row.worked_minutes));
    const regularMins =
      dayKindForDate(workDate, holidayOverrides, includeVietnamDefaults) === 'normal_day' ? Math.min(mins, REGULAR_SHIFT_MINUTES) : mins;
    const creditedEnd = new Date(
      Math.min(row.checked_out_at.getTime(), row.checked_in_at.getTime() + regularMins * 60_000),
    );
    nightMinutes = computeShiftAdjustedNightMinutes(row.checked_in_at, creditedEnd, regularMins);
  }
  const geofenceStatus = row.geofence_status ?? 'not_configured';
  const checkoutGeofenceStatus = row.checkout_geofence_status ?? null;
  const exceptionStatus = row.exception_status ?? null;
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    employeeId: row.employee_id,
    workDate,
    checkedInAt: row.checked_in_at ? row.checked_in_at.toISOString() : null,
    checkedOutAt: row.checked_out_at ? row.checked_out_at.toISOString() : null,
    checkInMethod: row.check_in_method,
    workedMinutes: row.worked_minutes,
    status: row.status,
    note: row.note,
    anomalies: detectAttendanceAnomalies({
      workDate,
      today,
      checkedInAt: row.checked_in_at,
      checkedOutAt: row.checked_out_at,
      workedMinutes: row.worked_minutes,
      status: row.status,
      geofenceStatus,
      checkoutGeofenceStatus,
      exceptionStatus,
      holidayOverrides,
      includeVietnamDefaults,
    }),
    shiftTemplateCode: shift?.code ?? null,
    shiftTemplateName: shift?.name ?? null,
    lateMinutes: adherence.lateMinutes,
    earlyLeaveMinutes: adherence.earlyLeaveMinutes,
    nightMinutes,
    geofenceId: row.geofence_id ?? null,
    geofenceName,
    geofenceStatus,
    geofenceDistanceMeters: row.geofence_distance_meters ?? null,
    wifiVerified: row.wifi_verified ?? null,
    checkoutGeofenceStatus,
    checkoutDistanceMeters: row.checkout_distance_meters ?? null,
    checkoutWifiVerified: row.checkout_wifi_verified ?? null,
    exceptionStatus,
    exceptionDecidedAt: row.exception_decided_at ? row.exception_decided_at.toISOString() : null,
    workLocationId: row.work_location_id ?? null,
    kioskDeviceId: row.kiosk_device_id ?? null,
    offlineQueued: Boolean(row.offline_queued),
    qrMode: row.qr_mode ?? null,
    updatedAt: row.updated_at.toISOString(),
  };
}

async function requireLinkedEmployee(ctx: Parameters<Parameters<typeof defineQuery>[0]['handler']>[0]) {
  const uid = userOf(ctx.actor);
  const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, uid);
  if (!emp) {
    throw new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân viên nào');
  }
  return { uid, emp };
}

async function requireLinkedActiveEmployee(ctx: Parameters<Parameters<typeof defineQuery>[0]['handler']>[0]) {
  const { uid, emp } = await requireLinkedEmployee(ctx);
  if (emp.status !== 'active') {
    throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Hồ sơ nhân viên này đã kết thúc làm việc');
  }
  return { uid, emp };
}

interface SqlGeofenceVerdictRow {
  configured: boolean;
  geofence_id: string | null;
  geofence_name: string | null;
  status: HrAttendanceGeofenceStatus;
  distance_meters: number | null;
  wifi_verified: boolean | null;
  enforcement_mode: HrGeofenceEnforcementMode | null;
  strict_blocked: boolean;
}

async function runServerGeofenceVerification(
  trx: Parameters<Parameters<typeof defineCommand>[0]['handler']>[0]['trx'],
  orgId: string,
  legalEntityId: string,
  phase: 'checkin' | 'checkout',
  probe: {
    latitude?: number | undefined;
    longitude?: number | undefined;
    wifiBssid?: string | undefined;
    wifiSsid?: string | undefined;
  },
): Promise<SqlGeofenceVerdictRow> {
  const normBssid =
    probe.wifiBssid !== undefined
      ? normalizeWifiBssid(probe.wifiBssid) ?? probe.wifiBssid.trim().toLowerCase()
      : null;
  const normSsid = probe.wifiSsid !== undefined ? probe.wifiSsid.trim() : null;
  const lat = probe.latitude ?? null;
  const lon = probe.longitude ?? null;

  const { rows } = await sql<SqlGeofenceVerdictRow>`
    SELECT configured, geofence_id, geofence_name, status,
           distance_meters, wifi_verified, enforcement_mode, strict_blocked
      FROM ludy_hr.verify_attendance_geofence(
        ${orgId}::uuid,
        ${legalEntityId}::uuid,
        ${phase}::text,
        ${lat}::double precision,
        ${lon}::double precision,
        ${normBssid}::text,
        ${normSsid}::text
      )
  `.execute(trx);

  const row = rows[0];
  if (!row) {
    return {
      configured: false,
      geofence_id: null,
      geofence_name: null,
      status: 'not_configured',
      distance_meters: null,
      wifi_verified: null,
      enforcement_mode: null,
      strict_blocked: false,
    };
  }
  return row;
}

function throwIfStrictGeofenceBlocked(verdict: SqlGeofenceVerdictRow): void {
  if (!verdict.strict_blocked) return;
  if (verdict.status === 'unverified') {
    throw new DomainError(
      'HR_ATTENDANCE_GEOFENCE_REQUIRED',
      422,
      'Đơn vị yêu cầu xác thực vị trí GPS hoặc WiFi văn phòng khi chấm công. Vui lòng cấp quyền vị trí hoặc nhập thông tin WiFi văn phòng.',
    );
  }
  const distText = verdict.distance_meters !== null ? ` (cách văn phòng ${verdict.distance_meters}m)` : '';
  throw new DomainError(
    'HR_ATTENDANCE_OUT_OF_ZONE',
    422,
    `Vị trí hoặc WiFi hiện tại nằm ngoài vùng văn phòng quy định${distText}.`,
  );
}

async function loadSelfGeofencePolicy(
  trx: Parameters<Parameters<typeof defineQuery>[0]['handler']>[0]['trx'],
  orgId: string,
  legalEntityId: string,
): Promise<{ policy: HrSelfGeofencePolicy; nameById: Map<string, string> }> {
  const { rows } = await sql<{
    id: string;
    name: string;
    radius_meters: number;
    requires_coordinates: boolean;
    requires_wifi: boolean;
    wifi_ssid: string | null;
    enforcement_mode: HrGeofenceEnforcementMode;
    require_on_checkout: boolean;
  }>`
    SELECT id, name, radius_meters, requires_coordinates, requires_wifi, wifi_ssid, enforcement_mode, require_on_checkout
      FROM ludy_hr.self_workplace_geofence_prompts(${orgId}::uuid, ${legalEntityId}::uuid)
  `.execute(trx);

  const nameById = new Map<string, string>();
  const wifiSsids: string[] = [];
  let requiresCoordinates = false;
  let requiresWifi = false;
  let anyStrict = false;
  let requireOnCheckout = false;

  const workplaces = rows.map((r) => {
    nameById.set(r.id, r.name);
    if (r.requires_coordinates) requiresCoordinates = true;
    if (r.requires_wifi) requiresWifi = true;
    if (r.wifi_ssid && !wifiSsids.includes(r.wifi_ssid)) wifiSsids.push(r.wifi_ssid);
    if (r.enforcement_mode === 'strict') anyStrict = true;
    if (r.require_on_checkout) requireOnCheckout = true;
    return {
      id: r.id,
      name: r.name,
      radiusMeters: r.radius_meters,
      requiresCoordinates: r.requires_coordinates,
      requiresWifi: r.requires_wifi,
      wifiSsid: r.wifi_ssid,
      enforcementMode: r.enforcement_mode,
      requireOnCheckout: r.require_on_checkout,
    };
  });

  return {
    nameById,
    policy: {
      enabledCount: workplaces.length,
      requiresCoordinates,
      requiresWifi,
      wifiSsids,
      enforcementMode: workplaces.length === 0 ? null : anyStrict ? 'strict' : 'advisory',
      requireOnCheckout,
      workplaces,
    },
  };
}

export const selfAttendanceCheckIn = defineCommand({
  name: 'hr.self.attendance.check_in',
  input: zHrSelfAttendanceCheckIn,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_log', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'work_date',
      'checked_in_at',
      'checked_out_at',
      'check_in_method',
      'worked_minutes',
      'status',
      'note',
      'geofence_id',
      'geofence_status',
      'geofence_distance_meters',
      'wifi_verified',
      'exception_status',
      'work_location_id',
      'qr_mode',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrSelfAttendanceCheckIn): Promise<HrAttendanceLogView> => {
    const parsed = zHrSelfAttendanceCheckIn.parse(input);
    const { uid, emp } = await requireLinkedActiveEmployee(ctx);
    const today = vietnamToday(ctx.now);

    let qrMode: HrAttendanceQrMode | null = null;
    let qrWorkLocationId: string | null = null;
    if (parsed.method === 'qr') {
      const rawQrToken = (parsed.qrToken ?? '').trim();
      if (isRotatingAttendanceQrToken(rawQrToken)) {
        const { rows } = await sql<{
          valid: boolean;
          work_location_id: string | null;
          secret_id: string | null;
        }>`
          SELECT valid, work_location_id, secret_id
            FROM ludy_hr.verify_rotating_attendance_qr(
              ${ctx.orgId}::uuid,
              ${emp.legal_entity_id}::uuid,
              ${rawQrToken}::text
            )
        `.execute(ctx.trx);
        const verified = rows[0];
        if (!verified?.valid) {
          throw new DomainError('HR_ATTENDANCE_QR_INVALID', 400, 'Mã QR điểm danh không hợp lệ hoặc đã hết hạn');
        }
        qrMode = 'rotating';
        qrWorkLocationId = verified.work_location_id ?? null;
      } else {
        const qrHash = hashAttendanceQrSecret(ctx.orgId, emp.legal_entity_id, rawQrToken);
        const { rows } = await sql<{ ok: boolean }>`
          SELECT ludy_hr.verify_attendance_qr(${ctx.orgId}::uuid, ${emp.legal_entity_id}::uuid, ${qrHash}) AS ok
        `.execute(ctx.trx);
        if (!rows[0]?.ok) {
          throw new DomainError('HR_ATTENDANCE_QR_INVALID', 400, 'Mã QR điểm danh không hợp lệ hoặc đã thay đổi');
        }
        qrMode = 'static';
      }
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('work_date', '=', today)
      .executeTakeFirst();
    if (existing) {
      throw new DomainError('HR_ATTENDANCE_ALREADY_CHECKED_IN', 409, 'Bạn đã check-in cho ngày hôm nay rồi');
    }

    const geoVerdict = await runServerGeofenceVerification(ctx.trx, ctx.orgId, emp.legal_entity_id, 'checkin', {
      latitude: parsed.latitude,
      longitude: parsed.longitude,
      wifiBssid: parsed.wifiBssid,
      wifiSsid: parsed.wifiSsid,
    });
    throwIfStrictGeofenceBlocked(geoVerdict);

    const exceptionStatus: HrAttendanceExceptionStatus | null =
      geoVerdict.status === 'out_of_zone' || geoVerdict.status === 'unverified' ? 'pending' : null;

    const inserted = await ctx.trx
      .insertInto('ludy_hr.attendance_log')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        work_date: today,
        checked_in_at: ctx.now,
        checked_out_at: null,
        check_in_method: parsed.method,
        worked_minutes: null,
        status: 'missing_checkout',
        note: parsed.note ?? null,
        geofence_id: geoVerdict.geofence_id,
        geofence_status: geoVerdict.status,
        geofence_distance_meters: geoVerdict.distance_meters,
        wifi_verified: geoVerdict.wifi_verified,
        exception_status: exceptionStatus,
        work_location_id: qrWorkLocationId,
        qr_mode: qrMode,
        created_by: uid,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'employee_id', 'work_date']).doNothing())
      .returningAll()
      .executeTakeFirst();

    if (!inserted) {
      throw new DomainError('HR_ATTENDANCE_ALREADY_CHECKED_IN', 409, 'Bạn đã check-in cho ngày hôm nay rồi');
    }

    ctx.audit({
      employeeId: emp.id,
      workDate: today,
      method: parsed.method,
      qrMode,
      workLocationId: qrWorkLocationId,
      status: 'missing_checkout',
      geofenceStatus: geoVerdict.status,
    });
    const [shiftMap, holidayOverrides, includeVietnamDefaults] = await Promise.all([
      loadShiftWindowsMap(ctx.trx, ctx.orgId, [emp.id], today, today),
      loadHolidayOverrides(ctx.trx, ctx.orgId, emp.legal_entity_id, today, today),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);
    return toAttendanceLogView(
      inserted,
      today,
      shiftMap.get(`${emp.id}:${today}`) ?? null,
      geoVerdict.geofence_name,
      holidayOverrides,
      includeVietnamDefaults,
    );
  },
});

export const selfAttendanceCheckOut = defineCommand({
  name: 'hr.self.attendance.check_out',
  input: zHrSelfAttendanceCheckOut,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_log', [
      'checked_out_at',
      'worked_minutes',
      'status',
      'note',
      'checkout_geofence_status',
      'checkout_distance_meters',
      'checkout_wifi_verified',
      'exception_status',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrSelfAttendanceCheckOut): Promise<HrAttendanceLogView> => {
    const parsed = zHrSelfAttendanceCheckOut.parse(input);
    const { emp } = await requireLinkedActiveEmployee(ctx);
    const today = vietnamToday(ctx.now);
    const yesterday = vietnamToday(new Date(ctx.now.getTime() - DAY_MS));
    const workDate = parsed.workDate ?? today;
    if (workDate !== today && workDate !== yesterday) {
      throw new DomainError('HR_ATTENDANCE_TIME_INVALID', 422, 'Chỉ tự check-out được cho ngày hôm nay hoặc ca qua đêm hôm qua');
    }

    let qrCheckOutLocationId: string | null = null;
    if (parsed.qrToken) {
      const rawQrToken = parsed.qrToken.trim();
      if (isRotatingAttendanceQrToken(rawQrToken)) {
        const { rows } = await sql<{ valid: boolean; work_location_id: string | null }>`
          SELECT valid, work_location_id
            FROM ludy_hr.verify_rotating_attendance_qr(
              ${ctx.orgId}::uuid,
              ${emp.legal_entity_id}::uuid,
              ${rawQrToken}::text
            )
        `.execute(ctx.trx);
        if (!rows[0]?.valid) {
          throw new DomainError('HR_ATTENDANCE_QR_INVALID', 400, 'Mã QR điểm danh không hợp lệ hoặc đã hết hạn');
        }
        qrCheckOutLocationId = rows[0].work_location_id ?? null;
      } else {
        const qrHash = hashAttendanceQrSecret(ctx.orgId, emp.legal_entity_id, rawQrToken);
        const { rows } = await sql<{ ok: boolean }>`
          SELECT ludy_hr.verify_attendance_qr(${ctx.orgId}::uuid, ${emp.legal_entity_id}::uuid, ${qrHash}) AS ok
        `.execute(ctx.trx);
        if (!rows[0]?.ok) {
          throw new DomainError('HR_ATTENDANCE_QR_INVALID', 400, 'Mã QR điểm danh không hợp lệ hoặc đã thay đổi');
        }
      }
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('work_date', '=', workDate)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('HR_ATTENDANCE_NOT_CHECKED_IN', 404, 'Chưa có lượt check-in cho ngày này');
    }
    if (existing.work_location_id && qrCheckOutLocationId && existing.work_location_id !== qrCheckOutLocationId) {
      throw new DomainError(
        'HR_ATTENDANCE_QR_INVALID',
        400,
        'Mã QR check-out không khớp với chi nhánh đã check-in',
        { subcode: 'HR_ATTENDANCE_QR_WRONG_BRANCH' },
      );
    }
    if (!existing.checked_in_at || existing.checked_out_at !== null || existing.status === 'adjusted') {
      throw new DomainError('HR_ATTENDANCE_ALREADY_CHECKED_OUT', 409, 'Ngày công này đã check-out hoặc đã được điều chỉnh');
    }
    if (ctx.now.getTime() < existing.checked_in_at.getTime()) {
      throw new DomainError('HR_ATTENDANCE_TIME_INVALID', 409, 'Thời điểm check-out sớm hơn thời điểm check-in');
    }

    const geoVerdict = await runServerGeofenceVerification(ctx.trx, ctx.orgId, emp.legal_entity_id, 'checkout', {
      latitude: parsed.latitude,
      longitude: parsed.longitude,
      wifiBssid: parsed.wifiBssid,
      wifiSsid: parsed.wifiSsid,
    });
    throwIfStrictGeofenceBlocked(geoVerdict);

    const outStatus: HrAttendanceGeofenceStatus | null = geoVerdict.configured ? geoVerdict.status : null;
    const outDist: number | null = geoVerdict.configured ? geoVerdict.distance_meters : null;
    const outWifi: boolean | null = geoVerdict.configured ? geoVerdict.wifi_verified : null;
    const checkoutNeedsException = outStatus === 'out_of_zone' || outStatus === 'unverified';
    const reopenedAfterApproval = checkoutNeedsException && existing.exception_status === 'approved';
    const nextExceptionStatus: HrAttendanceExceptionStatus | null =
      checkoutNeedsException && (existing.exception_status === null || existing.exception_status === 'approved')
        ? 'pending'
        : existing.exception_status;
    let nextNote = parsed.note ?? existing.note;
    if (reopenedAfterApproval && existing.note && parsed.note) {
      const sep = ' | Check-out: ';
      const merged = `${existing.note}${sep}${parsed.note}`;
      if (merged.length <= HR_ATTENDANCE_NOTE_MAX) {
        nextNote = merged;
      } else {
        const keepPriorChars = HR_ATTENDANCE_NOTE_MAX - sep.length - parsed.note.length - 3;
        nextNote =
          keepPriorChars >= 16
            ? `${existing.note.slice(0, keepPriorChars).trimEnd()}...${sep}${parsed.note}`
            : parsed.note;
      }
    }

    const mins = elapsedMinutes(existing.checked_in_at, ctx.now);
    const nextStatus: HrAttendanceStatus = mins >= HALF_DAY_THRESHOLD_MINUTES ? 'present' : 'half_day';
    const [updated] = await ctx.trx
      .updateTable('ludy_hr.attendance_log')
      .set({
        checked_out_at: ctx.now,
        worked_minutes: mins,
        status: nextStatus,
        note: nextNote,
        checkout_geofence_status: outStatus,
        checkout_distance_meters: outDist,
        checkout_wifi_verified: outWifi,
        exception_status: nextExceptionStatus,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .execute();

    ctx.audit({
      logId: existing.id,
      employeeId: emp.id,
      workDate,
      workedMinutes: mins,
      status: nextStatus,
      checkoutGeofenceStatus: outStatus,
      ...(reopenedAfterApproval ? { exceptionReopened: true, priorExceptionStatus: 'approved' } : {}),
    });
    const [shiftMap, holidayOverrides, includeVietnamDefaults] = await Promise.all([
      loadShiftWindowsMap(ctx.trx, ctx.orgId, [emp.id], workDate, workDate),
      loadHolidayOverrides(ctx.trx, ctx.orgId, emp.legal_entity_id, workDate, workDate),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);
    return toAttendanceLogView(
      updated!,
      today,
      shiftMap.get(`${emp.id}:${workDate}`) ?? null,
      geoVerdict.geofence_name,
      holidayOverrides,
      includeVietnamDefaults,
    );
  },
});

export const selfAttendanceList = defineQuery({
  name: 'hr.self.attendance.list',
  input: zHrSelfAttendanceList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrSelfAttendanceList): Promise<HrSelfAttendanceListResult> => {
    const parsed = zHrSelfAttendanceList.parse(input);
    const { emp } = await requireLinkedEmployee(ctx);
    const now = new Date();
    const today = vietnamToday(now);
    const yesterday = vietnamToday(new Date(now.getTime() - DAY_MS));
    const month = parsed.month ?? vietnamMonth(now);
    const { start, end } = monthRange(month);

    const rows = await ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('work_date', '>=', start)
      .where('work_date', '<=', end)
      .orderBy('work_date', 'desc')
      .execute();

    const { policy: geofencePolicy, nameById: geofenceNameById } = await loadSelfGeofencePolicy(
      ctx.trx,
      ctx.orgId,
      emp.legal_entity_id,
    );

    const shiftStart = start < yesterday ? start : yesterday;
    const shiftEnd = end > today ? end : today;
    const [shiftMap, holidayOverrides, includeVietnamDefaults] = await Promise.all([
      loadShiftWindowsMap(ctx.trx, ctx.orgId, [emp.id], shiftStart, shiftEnd),
      loadHolidayOverrides(ctx.trx, ctx.orgId, emp.legal_entity_id, shiftStart, shiftEnd),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);
    const logs = rows.map((r) =>
      toAttendanceLogView(
        r,
        today,
        shiftMap.get(`${r.employee_id}:${isoDateOnly(r.work_date)}`) ?? null,
        r.geofence_id ? geofenceNameById.get(r.geofence_id) ?? null : null,
        holidayOverrides,
        includeVietnamDefaults,
      ),
    );
    const recentOpenRows = await ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('work_date', 'in', [today, yesterday])
      .execute();
    const recentByDate = new Map(
      recentOpenRows.map((r) => {
        const wd = isoDateOnly(r.work_date);
        return [
          wd,
          toAttendanceLogView(
            r,
            today,
            shiftMap.get(`${r.employee_id}:${wd}`) ?? null,
            r.geofence_id ? geofenceNameById.get(r.geofence_id) ?? null : null,
            holidayOverrides,
            includeVietnamDefaults,
          ),
        ];
      }),
    );
    const todayRow = recentByDate.get(today) ?? null;
    const yesterdayRow = recentByDate.get(yesterday) ?? null;
    const isEligibleOpen = (row: HrAttendanceLogView | null): boolean =>
      row !== null && row.checkedOutAt === null && row.status === 'missing_checkout';
    const openLog =
      emp.status === 'active'
        ? isEligibleOpen(todayRow)
          ? todayRow
          : todayRow === null && isEligibleOpen(yesterdayRow)
            ? yesterdayRow
            : null
        : null;

    const summary: HrAttendanceSummary = {
      presentDays: 0,
      halfDays: 0,
      missingCheckoutDays: 0,
      adjustedDays: 0,
      totalWorkedMinutes: 0,
      totalLateMinutes: 0,
      totalEarlyLeaveMinutes: 0,
      totalNightMinutes: 0,
      outOfZoneDays: 0,
    };
    for (const l of logs) {
      if (l.status === 'present') summary.presentDays += 1;
      else if (l.status === 'half_day') summary.halfDays += 1;
      else if (l.status === 'missing_checkout' && l.workDate < today) summary.missingCheckoutDays += 1;
      else if (l.status === 'adjusted') summary.adjustedDays += 1;
      if (l.workedMinutes !== null) summary.totalWorkedMinutes += l.workedMinutes;
      summary.totalLateMinutes = (summary.totalLateMinutes ?? 0) + (l.lateMinutes ?? 0);
      summary.totalEarlyLeaveMinutes = (summary.totalEarlyLeaveMinutes ?? 0) + (l.earlyLeaveMinutes ?? 0);
      summary.totalNightMinutes = (summary.totalNightMinutes ?? 0) + (l.nightMinutes ?? 0);
      if (l.anomalies.includes('out_of_zone')) {
        summary.outOfZoneDays = (summary.outOfZoneDays ?? 0) + 1;
      }
    }

    return {
      employeeId: emp.id,
      legalEntityId: emp.legal_entity_id,
      month,
      today,
      todayLog: todayRow,
      openLog,
      logs,
      summary,
      geofencePolicy,
    };
  },
});

async function loadAdminAttendanceData(
  ctx: Parameters<Parameters<typeof defineQuery>[0]['handler']>[0],
  opts: { month: string; legalEntityId: string; employeeId?: string },
) {
  const today = vietnamToday(new Date());
  const { start, end } = monthRange(opts.month);

  let q = ctx.trx
    .selectFrom('ludy_hr.attendance_log as a')
    .innerJoin('ludy_hr.payroll_employee as e', (j) => j.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.employee_id'))
    .leftJoin('ludy_hr.workplace_geofence as g', (j) =>
      j
        .onRef('g.org_id', '=', 'a.org_id')
        .onRef('g.legal_entity_id', '=', 'a.legal_entity_id')
        .onRef('g.id', '=', 'a.geofence_id'),
    )
    .select([
      'a.id',
      'a.legal_entity_id',
      'a.employee_id',
      'a.work_date',
      'a.checked_in_at',
      'a.checked_out_at',
      'a.check_in_method',
      'a.worked_minutes',
      'a.status',
      'a.note',
      'a.geofence_id',
      'a.geofence_status',
      'a.geofence_distance_meters',
      'a.wifi_verified',
      'a.checkout_geofence_status',
      'a.checkout_distance_meters',
      'a.checkout_wifi_verified',
      'a.exception_status',
      'a.exception_decided_at',
      'a.work_location_id',
      'a.kiosk_device_id',
      'a.offline_queued',
      'a.qr_mode',
      'a.updated_at',
      'e.display_name as employee_name',
      'g.name as geofence_name',
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.legal_entity_id', '=', opts.legalEntityId)
    .where('a.work_date', '>=', start)
    .where('a.work_date', '<=', end)
    .orderBy('a.work_date', 'desc')
    .orderBy('e.display_name', 'asc');
  if (opts.employeeId) {
    q = q.where('a.employee_id', '=', opts.employeeId);
  }
  const rows = await q.execute();

  const empIds = [...new Set(rows.map((r) => r.employee_id))];
  const payBasisByEmp = new Map<string, HrPayBasis>();
  if (empIds.length > 0) {
    const terms = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['employee_id', 'pay_basis', 'effective_from'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', empIds)
      .where('effective_from', '<=', end)
      .orderBy('effective_from', 'asc')
      .execute();
    for (const t of terms) {
      payBasisByEmp.set(t.employee_id, t.pay_basis ?? 'monthly');
    }
  }

  const [shiftMap, holidayOverrides, includeVietnamDefaults] = await Promise.all([
    loadShiftWindowsMap(ctx.trx, ctx.orgId, empIds, start, end),
    loadHolidayOverrides(ctx.trx, ctx.orgId, opts.legalEntityId, start, end),
    orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
  ]);
  const allLogs: HrAdminAttendanceRow[] = [];
  const anomalies: HrAttendanceAnomaly[] = [];
  for (const r of rows) {
    const view = toAttendanceLogView(
      r,
      today,
      shiftMap.get(`${r.employee_id}:${isoDateOnly(r.work_date)}`) ?? null,
      r.geofence_name ?? null,
      holidayOverrides,
      includeVietnamDefaults,
    );
    const adminRow: HrAdminAttendanceRow = {
      ...view,
      employeeName: r.employee_name,
      payBasis: payBasisByEmp.get(r.employee_id) ?? 'monthly',
    };
    allLogs.push(adminRow);
    for (const kind of view.anomalies) {
      anomalies.push({
        logId: view.id,
        employeeId: view.employeeId,
        employeeName: r.employee_name,
        workDate: view.workDate,
        kind,
        workedMinutes: view.workedMinutes,
        status: view.status,
        ...(kind === 'out_of_zone'
          ? {
              distanceMeters:
                (view.checkoutGeofenceStatus === 'out_of_zone' || view.checkoutGeofenceStatus === 'unverified') &&
                !((view.geofenceStatus === 'out_of_zone' || view.geofenceStatus === 'unverified') && !view.exceptionDecidedAt)
                  ? view.checkoutDistanceMeters ?? null
                  : view.geofenceDistanceMeters ?? view.checkoutDistanceMeters ?? null,
              exceptionStatus: view.exceptionStatus ?? null,
            }
          : {}),
      });
    }
  }
  return { today, allLogs, anomalies };
}

export const attendanceList = defineQuery({
  name: 'hr.attendance.list',
  input: zHrAttendanceList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrAttendanceList): Promise<HrAttendanceListResult> => {
    const parsed = zHrAttendanceList.parse(input);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const month = parsed.month ?? vietnamMonth(new Date());

    const { today, allLogs, anomalies } = await loadAdminAttendanceData(ctx, {
      month,
      legalEntityId,
      ...(parsed.employeeId ? { employeeId: parsed.employeeId } : {}),
    });

    const activeQr = await ctx.trx
      .selectFrom('ludy_hr.attendance_qr_config')
      .select(['id', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .executeTakeFirst();

    const geofenceRows = await ctx.trx
      .selectFrom('ludy_hr.workplace_geofence')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('enabled', 'desc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(WORKPLACE_GEOFENCE_LIST_LIMIT)
      .execute();

    const filteredLogs = parsed.anomaliesOnly ? allLogs.filter((l) => l.anomalies.length > 0) : allLogs;

    return {
      month,
      today,
      legalEntityId,
      logs: filteredLogs,
      anomalies,
      qrConfig: {
        configured: Boolean(activeQr),
        activeConfigId: activeQr?.id ?? null,
        legalEntityId,
        rotatedAt: activeQr ? activeQr.created_at.toISOString() : null,
      },
      geofences: geofenceRows.map(toWorkplaceGeofenceView),
    };
  },
});

export const attendanceGeofenceList = defineQuery({
  name: 'hr.attendance.geofence.list',
  input: zHrWorkplaceGeofenceList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrWorkplaceGeofenceList): Promise<HrWorkplaceGeofenceListResult> => {
    const parsed = zHrWorkplaceGeofenceList.parse(input);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const rows = await ctx.trx
      .selectFrom('ludy_hr.workplace_geofence')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('enabled', 'desc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(WORKPLACE_GEOFENCE_LIST_LIMIT)
      .execute();
    return {
      legalEntityId,
      geofences: rows.map(toWorkplaceGeofenceView),
    };
  },
});

function validateGeofenceWritePayload(parsed: {
  latitude?: number | null | undefined;
  longitude?: number | null | undefined;
  wifiBssid?: string | null | undefined;
  wifiSsid?: string | null | undefined;
  enabled: boolean;
}) {
  const lat = parsed.latitude ?? null;
  const lon = parsed.longitude ?? null;
  if ((lat === null) !== (lon === null)) {
    throw new DomainError('HR_GEOFENCE_COORDS_PAIR_REQUIRED', 422, 'Vĩ độ và kinh độ GPS phải cùng được nhập hoặc cùng để trống');
  }
  const rawBssid = parsed.wifiBssid ?? null;
  let normBssid: string | null = null;
  if (rawBssid !== null) {
    normBssid = normalizeWifiBssid(rawBssid);
    if (!normBssid) {
      throw new DomainError('HR_GEOFENCE_BSSID_INVALID', 422, 'Địa chỉ BSSID WiFi không hợp lệ (định dạng ví dụ: aa:bb:cc:dd:ee:ff)');
    }
  }
  const normSsid = parsed.wifiSsid?.trim() ? parsed.wifiSsid.trim() : null;
  if (parsed.enabled && lat === null && normBssid === null && normSsid === null) {
    throw new DomainError(
      'HR_GEOFENCE_RULE_REQUIRED',
      422,
      'Vui lòng cấu hình tọa độ GPS hoặc WiFi văn phòng trước khi bật vùng chấm công',
    );
  }
  return {
    latitude: formatCoord(lat),
    longitude: formatCoord(lon),
    wifiBssid: normBssid,
    wifiSsid: normSsid,
  };
}

async function ensureUniqueEnabledGeofenceName(
  trx: Parameters<Parameters<typeof defineCommand>[0]['handler']>[0]['trx'],
  orgId: string,
  legalEntityId: string,
  name: string,
  excludeId?: string,
): Promise<void> {
  await trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id'])
    .where('org_id', '=', orgId)
    .where('id', '=', legalEntityId)
    .forUpdate()
    .executeTakeFirst();

  const normalizedName = name.trim().toLowerCase();
  let q = trx
    .selectFrom('ludy_hr.workplace_geofence')
    .select(['id'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('enabled', '=', true)
    .where(sql<boolean>`pg_catalog.lower(pg_catalog.btrim(name)) = ${normalizedName}`);
  if (excludeId) {
    q = q.where('id', '<>', excludeId);
  }
  const conflict = await q.executeTakeFirst();
  if (conflict) {
    throw new DomainError('HR_GEOFENCE_NAME_EXISTS', 409, 'Tên điểm chấm công đang bật đã tồn tại trong pháp nhân này');
  }
}

export const attendanceGeofenceCreate = defineCommand({
  name: 'hr.attendance.geofence.create',
  input: zHrWorkplaceGeofenceCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => (input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'workplace_geofence', [
      'org_id',
      'legal_entity_id',
      'work_location_id',
      'name',
      'latitude',
      'longitude',
      'radius_meters',
      'wifi_bssid',
      'wifi_ssid',
      'enforcement_mode',
      'require_on_checkout',
      'enabled',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrWorkplaceGeofenceCreate): Promise<HrWorkplaceGeofenceView> => {
    const parsed = zHrWorkplaceGeofenceCreate.parse(input);
    const uid = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const validated = validateGeofenceWritePayload(parsed);
    const workLocationId = parsed.workLocationId ?? null;
    if (workLocationId !== null) {
      await resolveWorkLocation(ctx.trx, ctx.orgId, workLocationId, legalEntityId);
    }

    if (parsed.enabled) {
      await ensureUniqueEnabledGeofenceName(ctx.trx, ctx.orgId, legalEntityId, parsed.name);
    }

    const [inserted] = await ctx.trx
      .insertInto('ludy_hr.workplace_geofence')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        work_location_id: workLocationId,
        name: parsed.name.trim(),
        latitude: validated.latitude,
        longitude: validated.longitude,
        radius_meters: parsed.radiusMeters,
        wifi_bssid: validated.wifiBssid,
        wifi_ssid: validated.wifiSsid,
        enforcement_mode: parsed.enforcementMode,
        require_on_checkout: parsed.requireOnCheckout,
        enabled: parsed.enabled,
        created_by: uid,
        updated_at: ctx.now,
      })
      .returningAll()
      .execute();

    ctx.audit({
      geofenceId: inserted!.id,
      legalEntityId,
      workLocationId: inserted!.work_location_id,
      enabled: inserted!.enabled,
      radiusMeters: inserted!.radius_meters,
      enforcementMode: inserted!.enforcement_mode,
      hasCoordinates: inserted!.latitude !== null,
      hasWifi: inserted!.wifi_bssid !== null || inserted!.wifi_ssid !== null,
    });
    return toWorkplaceGeofenceView(inserted!);
  },
});

export const attendanceGeofenceUpdate = defineCommand({
  name: 'hr.attendance.geofence.update',
  input: zHrWorkplaceGeofenceUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.workplace_geofence', id: input.geofenceId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'workplace_geofence', [
      'work_location_id',
      'name',
      'latitude',
      'longitude',
      'radius_meters',
      'wifi_bssid',
      'wifi_ssid',
      'enforcement_mode',
      'require_on_checkout',
      'enabled',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrWorkplaceGeofenceUpdate): Promise<HrWorkplaceGeofenceView> => {
    const parsed = zHrWorkplaceGeofenceUpdate.parse(input);
    userOf(ctx.actor);
    const validated = validateGeofenceWritePayload(parsed);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.workplace_geofence')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.geofenceId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('HR_GEOFENCE_NOT_FOUND', 404, 'Không tìm thấy cấu hình vùng chấm công');
    }

    const nextWorkLocationId =
      parsed.workLocationId !== undefined ? parsed.workLocationId : existing.work_location_id;
    if (nextWorkLocationId !== null) {
      await resolveWorkLocation(ctx.trx, ctx.orgId, nextWorkLocationId, existing.legal_entity_id, {
        allowArchivedIfSameAs: existing.work_location_id,
      });
    }

    if (parsed.enabled) {
      await ensureUniqueEnabledGeofenceName(ctx.trx, ctx.orgId, existing.legal_entity_id, parsed.name, existing.id);
    }

    const [updated] = await ctx.trx
      .updateTable('ludy_hr.workplace_geofence')
      .set({
        work_location_id: nextWorkLocationId,
        name: parsed.name.trim(),
        latitude: validated.latitude,
        longitude: validated.longitude,
        radius_meters: parsed.radiusMeters,
        wifi_bssid: validated.wifiBssid,
        wifi_ssid: validated.wifiSsid,
        enforcement_mode: parsed.enforcementMode,
        require_on_checkout: parsed.requireOnCheckout,
        enabled: parsed.enabled,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .execute();

    ctx.audit({
      geofenceId: updated!.id,
      legalEntityId: existing.legal_entity_id,
      workLocationId: updated!.work_location_id,
      enabled: updated!.enabled,
      radiusMeters: updated!.radius_meters,
      enforcementMode: updated!.enforcement_mode,
      hasCoordinates: updated!.latitude !== null,
      hasWifi: updated!.wifi_bssid !== null || updated!.wifi_ssid !== null,
    });
    return toWorkplaceGeofenceView(updated!);
  },
});

export const attendanceGeofenceToggle = defineCommand({
  name: 'hr.attendance.geofence.toggle',
  input: zHrWorkplaceGeofenceToggle,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.workplace_geofence', id: input.geofenceId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'workplace_geofence', ['enabled', 'updated_at']),
  ],
  handler: async (ctx, input: HrWorkplaceGeofenceToggle): Promise<HrWorkplaceGeofenceView> => {
    const parsed = zHrWorkplaceGeofenceToggle.parse(input);
    userOf(ctx.actor);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.workplace_geofence')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.geofenceId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('HR_GEOFENCE_NOT_FOUND', 404, 'Không tìm thấy cấu hình vùng chấm công');
    }

    if (parsed.enabled) {
      if (existing.latitude === null && existing.wifi_bssid === null && existing.wifi_ssid === null) {
        throw new DomainError(
          'HR_GEOFENCE_RULE_REQUIRED',
          422,
          'Vui lòng cấu hình tọa độ GPS hoặc WiFi văn phòng trước khi bật vùng chấm công',
        );
      }
      await ensureUniqueEnabledGeofenceName(ctx.trx, ctx.orgId, existing.legal_entity_id, existing.name, existing.id);
    }

    const [updated] = await ctx.trx
      .updateTable('ludy_hr.workplace_geofence')
      .set({
        enabled: parsed.enabled,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .execute();

    ctx.audit({
      geofenceId: updated!.id,
      legalEntityId: existing.legal_entity_id,
      enabled: updated!.enabled,
    });
    return toWorkplaceGeofenceView(updated!);
  },
});

export const attendanceExceptionDecide = defineCommand({
  name: 'hr.attendance.exception.decide',
  input: zHrAttendanceExceptionDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.attendance_log', id: input.logId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_log', [
      'exception_status',
      'exception_decided_by',
      'exception_decided_at',
      'note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrAttendanceExceptionDecide): Promise<HrAdminAttendanceRow> => {
    const parsed = zHrAttendanceExceptionDecide.parse(input);
    const uid = userOf(ctx.actor);
    const today = vietnamToday(ctx.now);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.logId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('HR_ATTENDANCE_NOT_FOUND', 404, 'Không tìm thấy bản ghi chấm công');
    }

    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'display_name', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.employee_id)
      .forUpdate()
      .executeTakeFirst();
    if (!emp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên');
    }
    if (emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Không thể duyệt ngoại lệ chấm công của nhân viên đã xóa dữ liệu');
    }

    const hasZoneAlert =
      existing.geofence_status === 'out_of_zone' ||
      existing.geofence_status === 'unverified' ||
      existing.checkout_geofence_status === 'out_of_zone' ||
      existing.checkout_geofence_status === 'unverified';
    if (!hasZoneAlert) {
      throw new DomainError(
        'HR_ATTENDANCE_EXCEPTION_NOT_APPLICABLE',
        409,
        'Bản ghi chấm công này không có cảnh báo ngoài vùng cần duyệt ngoại lệ',
      );
    }

    const nextNote = parsed.note !== undefined ? parsed.note : existing.note;
    const [updated] = await ctx.trx
      .updateTable('ludy_hr.attendance_log')
      .set({
        exception_status: parsed.decision,
        exception_decided_by: uid,
        exception_decided_at: ctx.now,
        note: nextNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .execute();

    const workDate = isoDateOnly(updated!.work_date);
    const term = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['pay_basis'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('effective_from', '<=', monthRange(workDate.slice(0, 7)).end)
      .orderBy('effective_from', 'desc')
      .executeTakeFirst();

    let geofenceName: string | null = null;
    if (updated!.geofence_id) {
      const gRow = await ctx.trx
        .selectFrom('ludy_hr.workplace_geofence')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', updated!.geofence_id)
        .executeTakeFirst();
      geofenceName = gRow?.name ?? null;
    }

    ctx.audit({
      logId: updated!.id,
      employeeId: emp.id,
      workDate,
      exceptionStatus: parsed.decision,
    });

    const [shiftMap, holidayOverrides, includeVietnamDefaults] = await Promise.all([
      loadShiftWindowsMap(ctx.trx, ctx.orgId, [emp.id], workDate, workDate),
      loadHolidayOverrides(ctx.trx, ctx.orgId, updated!.legal_entity_id, workDate, workDate),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);
    return {
      ...toAttendanceLogView(updated!, today, shiftMap.get(`${emp.id}:${workDate}`) ?? null, geofenceName, holidayOverrides, includeVietnamDefaults),
      employeeName: emp.display_name,
      payBasis: term?.pay_basis ?? 'monthly',
    };
  },
});

export const attendanceAdjust = defineCommand({
  name: 'hr.attendance.adjust',
  input: zHrAttendanceAdjust,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.attendance_log', id: input.employeeId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_log', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'work_date',
      'checked_in_at',
      'checked_out_at',
      'check_in_method',
      'worked_minutes',
      'status',
      'note',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrAttendanceAdjust): Promise<HrAdminAttendanceRow> => {
    const parsed = zHrAttendanceAdjust.parse(input);
    const uid = userOf(ctx.actor);
    const today = vietnamToday(ctx.now);

    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'display_name', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.employeeId)
      .forUpdate()
      .executeTakeFirst();
    if (!emp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên');
    }
    if (emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Không thể điều chỉnh chấm công của nhân viên đã xóa dữ liệu');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('work_date', '=', parsed.workDate)
      .forUpdate()
      .executeTakeFirst();

    if (
      parsed.expectedUpdatedAt !== undefined &&
      (!existing || existing.updated_at.toISOString() !== new Date(parsed.expectedUpdatedAt).toISOString())
    ) {
      throw new DomainError(
        'HR_ATTENDANCE_CONFLICT',
        409,
        'Bảng chấm công đã được cập nhật bởi thao tác khác. Vui lòng tải lại trước khi lưu.',
      );
    }

    const checkedInAt =
      parsed.checkedInAt !== undefined
        ? parsed.checkedInAt
          ? new Date(parsed.checkedInAt)
          : null
        : existing?.checked_in_at ?? null;
    const checkedOutAt =
      parsed.checkedOutAt !== undefined
        ? parsed.checkedOutAt
          ? new Date(parsed.checkedOutAt)
          : null
        : existing?.checked_out_at ?? null;

    if (checkedInAt && checkedOutAt && checkedOutAt.getTime() < checkedInAt.getTime()) {
      throw new DomainError('HR_ATTENDANCE_TIME_INVALID', 422, 'Giờ check-out không thể sớm hơn giờ check-in');
    }
    if (!checkedInAt && parsed.status !== 'adjusted') {
      throw new DomainError('HR_ATTENDANCE_CHECKIN_REQUIRED', 422, 'Cần có giờ check-in trừ khi trạng thái là điều chỉnh');
    }
    if ((parsed.status === 'present' || parsed.status === 'half_day') && !checkedOutAt) {
      throw new DomainError(
        'HR_ATTENDANCE_TIME_INVALID',
        422,
        'Trạng thái đã chấm công hoặc nửa ngày công phải có giờ check-out',
      );
    }

    const inChanged =
      parsed.checkedInAt !== undefined &&
      (checkedInAt?.getTime() ?? null) !== (existing?.checked_in_at?.getTime() ?? null);
    const outChanged =
      parsed.checkedOutAt !== undefined &&
      (checkedOutAt?.getTime() ?? null) !== (existing?.checked_out_at?.getTime() ?? null);

    const workedMinutes =
      parsed.workedMinutes !== undefined
        ? parsed.workedMinutes
        : checkedInAt && checkedOutAt
          ? existing && !inChanged && !outChanged && existing.worked_minutes !== null
            ? existing.worked_minutes
            : elapsedMinutes(checkedInAt, checkedOutAt)
          : existing && !inChanged && !outChanged
            ? existing.worked_minutes
            : null;
    if ((parsed.status === 'present' || parsed.status === 'half_day') && workedMinutes === null) {
      throw new DomainError(
        'HR_ATTENDANCE_MINUTES_REQUIRED',
        422,
        'Trạng thái đã chấm công hoặc nửa ngày công phải có số phút công hợp lệ',
      );
    }

    const note = parsed.note !== undefined ? parsed.note : existing?.note ?? null;

    let saved;
    if (existing) {
      const [updated] = await ctx.trx
        .updateTable('ludy_hr.attendance_log')
        .set({
          checked_in_at: checkedInAt,
          checked_out_at: checkedOutAt,
          check_in_method: parsed.checkInMethod,
          worked_minutes: workedMinutes,
          status: parsed.status,
          note,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returningAll()
        .execute();
      saved = updated!;
    } else {
      const [inserted] = await ctx.trx
        .insertInto('ludy_hr.attendance_log')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: emp.legal_entity_id,
          employee_id: emp.id,
          work_date: parsed.workDate,
          checked_in_at: checkedInAt,
          checked_out_at: checkedOutAt,
          check_in_method: parsed.checkInMethod,
          worked_minutes: workedMinutes,
          status: parsed.status,
          note,
          created_by: uid,
          updated_at: ctx.now,
        })
        .returningAll()
        .execute();
      saved = inserted!;
    }

    const term = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['pay_basis'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('effective_from', '<=', monthRange(parsed.workDate.slice(0, 7)).end)
      .orderBy('effective_from', 'desc')
      .executeTakeFirst();

    ctx.audit({
      logId: saved.id,
      employeeId: emp.id,
      workDate: parsed.workDate,
      status: saved.status,
      workedMinutes: saved.worked_minutes,
    });

    const [shiftMap, holidayOverrides, includeVietnamDefaults] = await Promise.all([
      loadShiftWindowsMap(ctx.trx, ctx.orgId, [emp.id], parsed.workDate, parsed.workDate),
      loadHolidayOverrides(ctx.trx, ctx.orgId, saved.legal_entity_id, parsed.workDate, parsed.workDate),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);
    return {
      ...toAttendanceLogView(saved, today, shiftMap.get(`${emp.id}:${parsed.workDate}`) ?? null, null, holidayOverrides, includeVietnamDefaults),
      employeeName: emp.display_name,
      payBasis: term?.pay_basis ?? 'monthly',
    };
  },
});

export const attendanceQrRotate = defineCommand({
  name: 'hr.attendance.qr.rotate',
  input: zHrAttendanceQrRotate,
  risk: 'R2',
  sideEffect: 'internal',
  noIdempotency: true,
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => (input.legalEntityId ? { type: 'hr.attendance_qr_config', id: input.legalEntityId } : null),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_qr_config', [
      'org_id',
      'legal_entity_id',
      'qr_secret_hash',
      'active',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrAttendanceQrRotate): Promise<HrAttendanceQrRotateResult> => {
    const parsed = zHrAttendanceQrRotate.parse(input);
    const uid = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);

    await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .forUpdate()
      .executeTakeFirst();

    await ctx.trx
      .updateTable('ludy_hr.attendance_qr_config')
      .set({ active: false, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .execute();

    const secret = randomBytes(24).toString('base64url');
    const hash = hashAttendanceQrSecret(ctx.orgId, legalEntityId, secret);
    const [inserted] = await ctx.trx
      .insertInto('ludy_hr.attendance_qr_config')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        qr_secret_hash: hash,
        active: true,
        created_by: uid,
        updated_at: ctx.now,
      })
      .returning(['id', 'created_at'])
      .execute();

    ctx.audit({ configId: inserted!.id, legalEntityId });
    return {
      configId: inserted!.id,
      legalEntityId,
      secret,
      rotatedAt: inserted!.created_at.toISOString(),
    };
  },
});

const KIOSK_OFFLINE_SKEW_THRESHOLD_SECONDS = 300;
const KIOSK_OFFLINE_HIGH_SKEW_SECONDS = 900;
const KIOSK_BURST_WINDOW_MS = 60_000;
const KIOSK_BURST_MIN_COUNT = 3;
const KIOSK_OFF_SHIFT_TOLERANCE_MINUTES = 90;
const KIOSK_ANOMALIES_CAP = 60;

function vnMinuteOfDay(ts: Date): number {
  const vnMs = ts.getTime() + 7 * 3_600_000;
  const mod = ((vnMs % DAY_MS) + DAY_MS) % DAY_MS;
  return Math.floor(mod / 60_000);
}

function circularMinuteDistance(a: number, b: number): number {
  const diff = Math.abs(a - b);
  return Math.min(diff, 1440 - diff);
}

function isWithinShiftWindowWithTolerance(
  punchMin: number,
  shift: ShiftTemplateWindow,
  toleranceMinutes: number,
): boolean {
  const start = shift.startMinute;
  const end = shift.crossesMidnight ? shift.endMinute + 1440 : shift.endMinute;
  const candidates = [punchMin, punchMin + 1440, punchMin - 1440];
  for (const p of candidates) {
    if (p >= start - toleranceMinutes && p <= end + toleranceMinutes) {
      return true;
    }
  }
  return circularMinuteDistance(punchMin, start) <= toleranceMinutes;
}

async function loadKioskAnomalies(
  trx: QueryContext['trx'],
  args: {
    orgId: string;
    legalEntityId: string;
    monthStart: string;
    monthEnd: string;
    lang: 'vi' | 'en';
  },
): Promise<HrKioskAnomalyItem[]> {
  const [statsRes, offlineRows, kioskLogs] = await Promise.all([
    sql<{
      locked_count: number;
      elevated_failure_count: number;
      total_failed_attempts: number;
      offline_pending_count: number;
      offline_high_skew_count: number;
    }>`
      SELECT locked_count, elevated_failure_count, total_failed_attempts,
             offline_pending_count, offline_high_skew_count
        FROM ludy_hr.kiosk_pin_anomaly_stats(
          ${args.orgId}::uuid,
          ${args.legalEntityId}::uuid,
          ${args.monthStart}::date,
          ${args.monthEnd}::date
        )
    `.execute(trx),
    trx
      .selectFrom('ludy_hr.kiosk_offline_punch as op')
      .innerJoin('ludy_hr.kiosk_device as d', (j) =>
        j
          .onRef('d.org_id', '=', 'op.org_id')
          .onRef('d.legal_entity_id', '=', 'op.legal_entity_id')
          .onRef('d.id', '=', 'op.kiosk_device_id'),
      )
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'op.org_id').onRef('e.id', '=', 'op.employee_id'),
      )
      .select([
        'op.employee_id',
        'e.display_name',
        'op.kiosk_device_id',
        'd.device_name',
        'op.device_recorded_at',
        'op.clock_skew_seconds',
        'op.review_status',
      ])
      .where('op.org_id', '=', args.orgId)
      .where('op.legal_entity_id', '=', args.legalEntityId)
      .where('op.review_status', '<>', 'rejected')
      .where('e.erased_at', 'is', null)
      .where(
        sql<boolean>`(op.device_recorded_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= ${args.monthStart}::date`,
      )
      .where(
        sql<boolean>`(op.device_recorded_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= ${args.monthEnd}::date`,
      )
      .orderBy('op.device_recorded_at', 'desc')
      .limit(500)
      .execute(),
    trx
      .selectFrom('ludy_hr.attendance_log as a')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.employee_id'),
      )
      .leftJoin('ludy_hr.kiosk_device as d', (j) =>
        j
          .onRef('d.org_id', '=', 'a.org_id')
          .onRef('d.legal_entity_id', '=', 'a.legal_entity_id')
          .onRef('d.id', '=', 'a.kiosk_device_id'),
      )
      .select([
        'a.employee_id',
        'e.display_name',
        'a.work_date',
        'a.checked_in_at',
        'a.checked_out_at',
        'a.check_in_method',
        'a.kiosk_device_id',
        'd.device_name',
      ])
      .where('a.org_id', '=', args.orgId)
      .where('a.legal_entity_id', '=', args.legalEntityId)
      .where('a.work_date', '>=', args.monthStart)
      .where('a.work_date', '<=', args.monthEnd)
      .where('e.erased_at', 'is', null)
      .where((eb) => eb.or([eb('a.kiosk_device_id', 'is not', null), eb('a.check_in_method', '=', 'kiosk_pin')]))
      .orderBy('a.work_date', 'desc')
      .limit(1000)
      .execute(),
  ]);

  const out: HrKioskAnomalyItem[] = [];

  // Rule 1: kiosk_pin_failed_burst (zero PII, zero PINs/hashes)
  const stats = statsRes.rows[0];
  if (stats) {
    const lockedCount = Number(stats.locked_count ?? 0);
    const elevatedCount = Number(stats.elevated_failure_count ?? 0);
    const totalFailures = Number(stats.total_failed_attempts ?? 0);
    if (lockedCount > 0 || elevatedCount > 0) {
      const count = Math.max(1, totalFailures > 0 ? totalFailures : lockedCount + elevatedCount);
      out.push({
        kind: 'kiosk_pin_failed_burst',
        severity: lockedCount > 0 ? 'high' : 'medium',
        employeeId: null,
        employeeName: null,
        deviceId: null,
        deviceName: null,
        workDate: null,
        count,
        clockSkewSeconds: null,
        detail:
          args.lang === 'vi'
            ? `Phát hiện ${lockedCount} mã PIN đang bị khóa tạm và ${elevatedCount} tài khoản nhập sai PIN liên tiếp (${totalFailures} lần thử sai).`
            : `Detected ${lockedCount} temporarily locked PIN(s) and ${elevatedCount} account(s) with repeated failed PIN attempts (${totalFailures} failed attempts).`,
      });
    }
  }

  // Rule 2: kiosk_offline_skew (abs(clock_skew_seconds) > 300s)
  const burstBuckets = new Map<string, { deviceId: string; deviceName: string; workDate: string; times: number[] }>();
  const recordBurst = (deviceId: string, deviceName: string, workDate: string, tsMs: number) => {
    const key = `${deviceId}:${workDate}`;
    let bucket = burstBuckets.get(key);
    if (!bucket) {
      bucket = { deviceId, deviceName, workDate, times: [] };
      burstBuckets.set(key, bucket);
    }
    bucket.times.push(tsMs);
  };

  for (const op of offlineRows) {
    const rec = op.device_recorded_at instanceof Date ? op.device_recorded_at : new Date(op.device_recorded_at);
    const workDate = vietnamToday(rec);
    // Only pending offline punches enter burstBuckets here; approved offline punches are
    // already materialized in kioskLogs below so each punch is counted at most once.
    if (op.review_status === 'pending') {
      recordBurst(op.kiosk_device_id, op.device_name, workDate, rec.getTime());
    }

    const skew = Number(op.clock_skew_seconds ?? 0);
    const absSkew = Math.abs(skew);
    if (absSkew > KIOSK_OFFLINE_SKEW_THRESHOLD_SECONDS) {
      out.push({
        kind: 'kiosk_offline_skew',
        severity: absSkew > KIOSK_OFFLINE_HIGH_SKEW_SECONDS ? 'high' : 'medium',
        employeeId: op.employee_id,
        employeeName: op.display_name,
        deviceId: op.kiosk_device_id,
        deviceName: op.device_name,
        workDate,
        count: 1,
        clockSkewSeconds: skew,
        detail:
          args.lang === 'vi'
            ? `Bản ghi ngoại tuyến lệch đồng hồ ${absSkew} giây so với giờ máy chủ.`
            : `Offline punch device clock skew of ${absSkew}s relative to server time.`,
      });
    }
  }

  for (const log of kioskLogs) {
    const workDate = isoDateOnly(log.work_date);
    if (log.kiosk_device_id && log.device_name) {
      if (log.checked_in_at) {
        const ts = log.checked_in_at instanceof Date ? log.checked_in_at : new Date(log.checked_in_at);
        recordBurst(log.kiosk_device_id, log.device_name, workDate, ts.getTime());
      }
      if (log.checked_out_at) {
        const ts = log.checked_out_at instanceof Date ? log.checked_out_at : new Date(log.checked_out_at);
        recordBurst(log.kiosk_device_id, log.device_name, workDate, ts.getTime());
      }
    }
  }

  // Rule 3: kiosk_burst_punch (>= 3 punches on same kiosk device within 60 seconds)
  for (const bucket of burstBuckets.values()) {
    if (bucket.times.length < KIOSK_BURST_MIN_COUNT) continue;
    bucket.times.sort((a, b) => a - b);
    let left = 0;
    let maxWindow = 1;
    for (let right = 0; right < bucket.times.length; right += 1) {
      while (bucket.times[right]! - bucket.times[left]! > KIOSK_BURST_WINDOW_MS) {
        left += 1;
      }
      const winSize = right - left + 1;
      if (winSize > maxWindow) maxWindow = winSize;
    }
    if (maxWindow >= KIOSK_BURST_MIN_COUNT) {
      out.push({
        kind: 'kiosk_burst_punch',
        severity: maxWindow >= 5 ? 'high' : 'medium',
        employeeId: null,
        employeeName: null,
        deviceId: bucket.deviceId,
        deviceName: bucket.deviceName,
        workDate: bucket.workDate,
        count: maxWindow,
        clockSkewSeconds: null,
        detail:
          args.lang === 'vi'
            ? `Ghi nhận ${maxWindow} lượt chấm công liên tiếp trong vòng 60 giây trên cùng thiết bị kiosk.`
            : `Detected ${maxWindow} punches within 60 seconds on the same kiosk device.`,
      });
    }
  }

  // Rule 4: kiosk_off_shift (kiosk punch outside assigned shift window or on unassigned off-day)
  const kioskEmpIds = [...new Set(kioskLogs.map((l) => l.employee_id))];
  if (kioskEmpIds.length > 0) {
    const shiftMap = await loadShiftWindowsMap(trx, args.orgId, kioskEmpIds, args.monthStart, args.monthEnd);
    const empsWithRoster = new Set<string>();
    for (const key of shiftMap.keys()) {
      const empId = key.slice(0, key.indexOf(':'));
      if (empId) empsWithRoster.add(empId);
    }

    for (const log of kioskLogs) {
      if (!log.checked_in_at) continue;
      const workDate = isoDateOnly(log.work_date);
      const shift = shiftMap.get(`${log.employee_id}:${workDate}`);
      const checkedIn = log.checked_in_at instanceof Date ? log.checked_in_at : new Date(log.checked_in_at);

      if (shift) {
        const punchMin = vnMinuteOfDay(checkedIn);
        if (!isWithinShiftWindowWithTolerance(punchMin, shift, KIOSK_OFF_SHIFT_TOLERANCE_MINUTES)) {
          out.push({
            kind: 'kiosk_off_shift',
            severity: 'medium',
            employeeId: log.employee_id,
            employeeName: log.display_name,
            deviceId: log.kiosk_device_id,
            deviceName: log.device_name ?? null,
            workDate,
            count: 1,
            clockSkewSeconds: null,
            detail:
              args.lang === 'vi'
                ? 'Chấm công kiosk lệch quá 90 phút so với khung giờ ca được phân công.'
                : 'Kiosk check-in fell more than 90 minutes outside the assigned shift window.',
          });
        }
      } else if (empsWithRoster.has(log.employee_id)) {
        out.push({
          kind: 'kiosk_off_shift',
          severity: 'high',
          employeeId: log.employee_id,
          employeeName: log.display_name,
          deviceId: log.kiosk_device_id,
          deviceName: log.device_name ?? null,
          workDate,
          count: 1,
          clockSkewSeconds: null,
          detail:
            args.lang === 'vi'
              ? 'Chấm công kiosk vào ngày không có lịch phân ca trong tháng.'
              : 'Kiosk check-in recorded on a day with no assigned shift in the roster.',
        });
      }
    }
  }

  out.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    const da = a.workDate ?? '';
    const db = b.workDate ?? '';
    if (da !== db) return db.localeCompare(da);
    return a.kind.localeCompare(b.kind);
  });

  return out.slice(0, KIOSK_ANOMALIES_CAP);
}

export const attendanceAnomaliesRead = defineQuery({
  name: 'hr.attendance.anomalies.read',
  input: zHrAttendanceAnomaliesAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrAttendanceAnomaliesAsk): Promise<HrAttendanceAnomaliesSnapshot> => {
    const parsed = zHrAttendanceAnomaliesAsk.parse(input);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const month = parsed.month ?? vietnamMonth(new Date());
    const year = month.slice(0, 4);
    const { start: monthStart, end: monthEnd } = monthRange(month);

    const [{ today, anomalies }, pendingCorrections, otSettings, holidayOverrides, ytdOtRows, kioskAnomalies] =
      await Promise.all([
        loadAdminAttendanceData(ctx, { month, legalEntityId }),
        loadPendingCorrectionAnomalies(ctx.trx, ctx.orgId, legalEntityId, month),
        readOvertimeSettings(ctx.trx, ctx.orgId),
        loadHolidayOverrides(ctx.trx, ctx.orgId, legalEntityId, monthStart, monthEnd),
        ctx.trx
          .selectFrom('ludy_hr.overtime_request as o')
          .innerJoin('ludy_hr.payroll_employee as e', (j) =>
            j.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.employee_id'),
          )
          .select(['o.employee_id', 'e.display_name', 'o.hours'])
          .where('o.org_id', '=', ctx.orgId)
          .where('o.legal_entity_id', '=', legalEntityId)
          .where('o.month', '>=', `${year}-01`)
          .where('o.month', '<=', `${year}-12`)
          .where('o.status', 'in', ['pending_l1', 'pending_final', 'approved'])
          .where('e.erased_at', 'is', null)
          .execute(),
        loadKioskAnomalies(ctx.trx, {
          orgId: ctx.orgId,
          legalEntityId,
          monthStart,
          monthEnd,
          lang: parsed.lang,
        }),
      ]);

    const ytdByEmp = new Map<string, { employeeName: string; total: ReturnType<typeof money> }>();
    for (const r of ytdOtRows) {
      const existing = ytdByEmp.get(r.employee_id);
      if (existing) {
        existing.total = existing.total.plus(r.hours);
      } else {
        ytdByEmp.set(r.employee_id, { employeeName: r.display_name, total: money(r.hours) });
      }
    }
    const ytdOvertimeAlerts: HrAttendanceYtdOvertimeAlert[] = [];
    for (const [employeeId, entry] of ytdByEmp.entries()) {
      const evalCap = evaluateAnnualOvertimeCap(entry.total, otSettings.annualCapHours);
      if (evalCap.nearAnnualCap || evalCap.exceedsAnnualCap) {
        ytdOvertimeAlerts.push({
          employeeId,
          employeeName: entry.employeeName,
          ytdHours: formatDecimalString(entry.total, 2),
          annualCapHours: otSettings.annualCapHours,
          percentOfCap: evalCap.percentOfCap,
          level: evalCap.exceedsAnnualCap ? 'exceeded' : 'near_cap',
        });
      }
    }
    ytdOvertimeAlerts.sort((a, b) => b.percentOfCap - a.percentOfCap || a.employeeName.localeCompare(b.employeeName));

    const compWorkdays = holidayOverrides.filter((o) => o.kind === 'compensatory_workday');
    const compensatoryWorkdayOverlaps: HrAttendanceCompensatoryOverlap[] = [];
    if (compWorkdays.length > 0) {
      const compByDate = new Map(compWorkdays.map((o) => [o.overrideDate, o]));
      const compDates = compWorkdays.map((o) => o.overrideDate);
      const [leaveRows, otConflictRows] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.leave_request as lr')
          .innerJoin('ludy_hr.payroll_employee as e', (j) =>
            j.onRef('e.org_id', '=', 'lr.org_id').onRef('e.id', '=', 'lr.employee_id'),
          )
          .select(['lr.employee_id', 'e.display_name', 'lr.start_on', 'lr.end_on'])
          .where('lr.org_id', '=', ctx.orgId)
          .where('lr.legal_entity_id', '=', legalEntityId)
          .where('lr.status', 'in', ['pending_l1', 'pending_final', 'approved'])
          .where('lr.start_on', '<=', monthEnd)
          .where('lr.end_on', '>=', monthStart)
          .where('e.erased_at', 'is', null)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.overtime_request as o')
          .innerJoin('ludy_hr.payroll_employee as e', (j) =>
            j.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.employee_id'),
          )
          .select(['o.employee_id', 'e.display_name', 'o.work_date'])
          .where('o.org_id', '=', ctx.orgId)
          .where('o.legal_entity_id', '=', legalEntityId)
          .where('o.work_date', 'in', compDates)
          .where('o.status', 'in', ['pending_l1', 'pending_final', 'approved'])
          .where('o.day_type', 'in', ['weekend', 'holiday'])
          .where('e.erased_at', 'is', null)
          .execute(),
      ]);
      for (const lr of leaveRows) {
        const startOn = isoDateOnly(lr.start_on);
        const endOn = isoDateOnly(lr.end_on);
        for (const comp of compWorkdays) {
          if (comp.overrideDate >= startOn && comp.overrideDate <= endOn) {
            compensatoryWorkdayOverlaps.push({
              employeeId: lr.employee_id,
              employeeName: lr.display_name,
              workDate: comp.overrideDate,
              label: comp.label,
              source: 'leave_request',
            });
          }
        }
      }
      for (const ot of otConflictRows) {
        const workDate = isoDateOnly(ot.work_date);
        const comp = compByDate.get(workDate);
        if (comp) {
          compensatoryWorkdayOverlaps.push({
            employeeId: ot.employee_id,
            employeeName: ot.display_name,
            workDate,
            label: comp.label,
            source: 'overtime_request',
          });
        }
      }
    }

    return {
      month,
      today,
      legalEntityId,
      lang: parsed.lang,
      anomalies,
      pendingCorrections,
      annualCapHours: otSettings.annualCapHours,
      ytdOvertimeAlerts,
      compensatoryWorkdayOverlaps,
      kioskAnomalies,
    };
  },
});

export const attendanceAnomaliesAudit = defineCommand({
  name: 'hr.attendance.anomalies.audit',
  input: zHrAttendanceAnomaliesAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.attendance_log', id: input.legalEntityId }),
  writes: [],
  handler: async (ctx, input: HrAttendanceAnomaliesAudit): Promise<{ ok: true }> => {
    ctx.audit({ month: input.month, legalEntityId: input.legalEntityId, aiReason: input.aiReason });
    return { ok: true };
  },
});

export interface MonthlyEmployeeSnapshotMetrics {
  employeeId: string;
  displayName: string;
  departmentId: string | null;
  userId: string | null;
  standardDays: string;
  workedDays: string;
  workedHours: string;
  paidLeaveDays: string;
  unpaidDays: string;
  otWeekdayHours: string;
  otWeekendHours: string;
  otHolidayHours: string;
  nightHours: string;
  lateCount: number;
  earlyLeaveCount: number;
  missingCheckoutCount: number;
}

interface EmploymentSnapshotTerm {
  id: string;
  employee_id: string;
  effective_from: Date | string;
  pay_basis: HrPayBasis;
  scheduled_hours_per_day: string | null;
}

interface LoadedMonthlyAttendanceInputs {
  start: string;
  end: string;
  logRows: Array<{
    employee_id: string;
    work_date: Date | string;
    checked_in_at: Date | null;
    checked_out_at: Date | null;
    worked_minutes: number | null;
    status: HrAttendanceStatus;
  }>;
  employmentRows: EmploymentSnapshotTerm[];
  firstHireByEmpId: Map<string, string>;
  termsByEmpId: Map<string, EmploymentSnapshotTerm[]>;
  scheduledHoursByEmploymentId: Map<string, string | null>;
  shiftMap: Map<string, ShiftTemplateWindow>;
  holidayOverrides: OrgHolidayOverrideEntry[];
  includeVietnamDefaults: boolean;
  paidLeaveByEmp: Map<string, ReturnType<typeof money>>;
  compOffOtByEmp: Map<string, Map<string, { day: number; night: number }>>;
}

async function loadMonthlyAttendanceInputs(
  trx: QueryContext['trx'],
  args: {
    orgId: string;
    legalEntityId: string;
    month: string;
    employeeIds: readonly string[];
  },
): Promise<LoadedMonthlyAttendanceInputs> {
  const { start, end } = monthRange(args.month);
  const empIds = [...new Set(args.employeeIds)];
  if (empIds.length === 0) {
    return {
      start,
      end,
      logRows: [],
      employmentRows: [],
      firstHireByEmpId: new Map(),
      termsByEmpId: new Map(),
      scheduledHoursByEmploymentId: new Map(),
      shiftMap: new Map(),
      holidayOverrides: [],
      includeVietnamDefaults: await orgIncludeVietnamHolidays(trx, args.orgId),
      paidLeaveByEmp: new Map(),
      compOffOtByEmp: new Map(),
    };
  }

  const [logRows, employmentRows, shiftMap, holidayOverrides, includeVietnamDefaults, leaveRows, compOffOtRows] = await Promise.all([
    trx
      .selectFrom('ludy_hr.attendance_log')
      .select(['employee_id', 'work_date', 'checked_in_at', 'checked_out_at', 'worked_minutes', 'status'])
      .where('org_id', '=', args.orgId)
      .where('legal_entity_id', '=', args.legalEntityId)
      .where('employee_id', 'in', empIds)
      .where('work_date', '>=', start)
      .where('work_date', '<=', end)
      .orderBy('work_date', 'asc')
      .execute(),
    trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['id', 'employee_id', 'effective_from', 'pay_basis', 'scheduled_hours_per_day'])
      .where('org_id', '=', args.orgId)
      .where('employee_id', 'in', empIds)
      .orderBy('effective_from', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    loadShiftWindowsMap(trx, args.orgId, empIds, start, end),
    loadHolidayOverrides(trx, args.orgId, args.legalEntityId, start, end),
    orgIncludeVietnamHolidays(trx, args.orgId),
    trx
      .selectFrom('ludy_hr.payroll_leave_entry')
      .select(['employee_id', 'kind', 'days'])
      .where('org_id', '=', args.orgId)
      .where('legal_entity_id', '=', args.legalEntityId)
      .where('employee_id', 'in', empIds)
      .where('month', '=', args.month)
      .where('kind', 'in', ['annual_leave', 'personal_paid', 'comp_off'])
      .where('approved', '=', true)
      .execute(),
    trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['employee_id', 'work_date', 'hours', 'is_night'])
      .where('org_id', '=', args.orgId)
      .where('legal_entity_id', '=', args.legalEntityId)
      .where('employee_id', 'in', empIds)
      .where('month', '=', args.month)
      .where('status', '=', 'approved')
      .where('credit_to_comp_off', '=', true)
      .execute(),
  ]);

  const firstHireByEmpId = new Map<string, string>();
  const termsByEmpId = new Map<string, EmploymentSnapshotTerm[]>();
  const scheduledHoursByEmploymentId = new Map<string, string | null>();
  for (const em of employmentRows) {
    const typed = em as EmploymentSnapshotTerm;
    if (!firstHireByEmpId.has(typed.employee_id)) {
      firstHireByEmpId.set(typed.employee_id, isoDateOnly(typed.effective_from));
    }
    const list = termsByEmpId.get(typed.employee_id) ?? [];
    list.push(typed);
    termsByEmpId.set(typed.employee_id, list);
    scheduledHoursByEmploymentId.set(typed.id, typed.scheduled_hours_per_day);
  }

  const paidLeaveByEmp = new Map<string, ReturnType<typeof money>>();
  for (const lr of leaveRows) {
    const prev = paidLeaveByEmp.get(lr.employee_id) ?? money('0');
    paidLeaveByEmp.set(lr.employee_id, prev.plus(lr.days));
  }

  const compOffOtByEmp = new Map<string, Map<string, { day: number; night: number }>>();
  for (const ot of compOffOtRows) {
    const dateStr = isoDateOnly(ot.work_date);
    const mins = Math.max(0, money(ot.hours).times(60).round().toNumber());
    if (mins === 0) continue;
    let byDate = compOffOtByEmp.get(ot.employee_id);
    if (!byDate) {
      byDate = new Map();
      compOffOtByEmp.set(ot.employee_id, byDate);
    }
    const bucket = byDate.get(dateStr) ?? { day: 0, night: 0 };
    if (ot.is_night) bucket.night += mins;
    else bucket.day += mins;
    byDate.set(dateStr, bucket);
  }

  return {
    start,
    end,
    logRows,
    employmentRows: employmentRows as EmploymentSnapshotTerm[],
    firstHireByEmpId,
    termsByEmpId,
    scheduledHoursByEmploymentId,
    shiftMap,
    holidayOverrides,
    includeVietnamDefaults,
    paidLeaveByEmp,
    compOffOtByEmp,
  };
}

function fixedDecimal(value: string | number | ReturnType<typeof money>, scale = 2): string {
  return money(value).toDecimalPlaces(scale).toFixed(scale);
}

/** Deterministic monthly snapshot computation for active non-erased employees in a legal entity. */
export async function computeMonthlyTimesheetSnapshots(
  trx: QueryContext['trx'],
  args: {
    orgId: string;
    legalEntityId: string;
    month: string;
    employeeIds?: readonly string[] | undefined;
  },
): Promise<MonthlyEmployeeSnapshotMetrics[]> {
  let empQ = trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'display_name', 'department_id', 'user_id', 'ended_on'])
    .where('org_id', '=', args.orgId)
    .where('legal_entity_id', '=', args.legalEntityId)
    .where('erased_at', 'is', null)
    .where('status', '=', 'active')
    .orderBy('display_name', 'asc')
    .orderBy('id', 'asc');
  if (args.employeeIds !== undefined) {
    if (args.employeeIds.length === 0) return [];
    empQ = empQ.where('id', 'in', [...args.employeeIds]);
  }
  const [employees, payRun] = await Promise.all([
    empQ.execute(),
    trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'working_days'])
      .where('org_id', '=', args.orgId)
      .where('legal_entity_id', '=', args.legalEntityId)
      .where('month', '=', args.month)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
  ]);
  if (employees.length === 0) return [];

  const empIds = employees.map((e) => e.id);
  const workingDays = payRun?.working_days ?? HR_DEFAULT_WORKING_DAYS;
  const standardDays = fixedDecimal(workingDays, 2);

  const [loaded, payLines] = await Promise.all([
    loadMonthlyAttendanceInputs(trx, {
      orgId: args.orgId,
      legalEntityId: args.legalEntityId,
      month: args.month,
      employeeIds: empIds,
    }),
    payRun
      ? trx
          .selectFrom('ludy_hr.payroll_line')
          .select(['employee_id', 'inputs'])
          .where('org_id', '=', args.orgId)
          .where('run_id', '=', payRun.id)
          .where('kind', '=', 'pay')
          .where('employee_id', 'in', empIds)
          .execute()
      : Promise.resolve([]),
  ]);

  const existingInputsByEmp = new Map<string, HrPayrollInputs>();
  for (const line of payLines) {
    existingInputsByEmp.set(line.employee_id, zHrPayrollInputs.parse(line.inputs ?? {}));
  }

  const empMetaById = new Map(employees.map((e) => [e.id, e]));
  const logsByEmp = new Map<string, AttendanceRollupEntry[]>();
  const countsByEmp = new Map<
    string,
    { lateCount: number; earlyLeaveCount: number; missingCheckoutCount: number; totalCompletedMinutes: number }
  >();

  for (const r of loaded.logRows) {
    const workDate = isoDateOnly(r.work_date);
    const emp = empMetaById.get(r.employee_id);
    const termsAsc = loaded.termsByEmpId.get(r.employee_id) ?? [];
    const hireDate = loaded.firstHireByEmpId.get(r.employee_id) ?? (termsAsc[0] ? isoDateOnly(termsAsc[0].effective_from) : null);
    const endedOn = emp?.ended_on ? isoDateOnly(emp.ended_on) : null;
    if (!isWithinEmploymentWindow(workDate, hireDate, endedOn)) continue;

    const shift = loaded.shiftMap.get(`${r.employee_id}:${workDate}`) ?? null;
    const stats = countsByEmp.get(r.employee_id) ?? {
      lateCount: 0,
      earlyLeaveCount: 0,
      missingCheckoutCount: 0,
      totalCompletedMinutes: 0,
    };
    if (r.status === 'missing_checkout' || r.worked_minutes === null) {
      stats.missingCheckoutCount += 1;
    } else {
      stats.totalCompletedMinutes += Math.max(0, Math.min(1440, r.worked_minutes));
      const adherence = computeShiftAdherence({
        workDate,
        checkedInAt: r.checked_in_at,
        checkedOutAt: r.checked_out_at,
        status: r.status,
        shift,
      });
      if (adherence.lateMinutes > 0) stats.lateCount += 1;
      if (adherence.earlyLeaveMinutes > 0) stats.earlyLeaveCount += 1;
    }
    countsByEmp.set(r.employee_id, stats);

    const arr = logsByEmp.get(r.employee_id) ?? [];
    arr.push({
      workDate,
      checkedInAt: r.checked_in_at,
      checkedOutAt: r.checked_out_at,
      workedMinutes: r.worked_minutes,
      status: r.status,
      shift,
    });
    logsByEmp.set(r.employee_id, arr);
  }

  const defaultInputs = zHrPayrollInputs.parse({});
  const out: MonthlyEmployeeSnapshotMetrics[] = [];
  for (const emp of employees) {
    const termsAsc = loaded.termsByEmpId.get(emp.id) ?? [];
    const activeTerm = termsInForceForMonth(termsAsc, args.month) ?? termsAsc[termsAsc.length - 1];
    const payBasis: HrPayBasis = activeTerm?.pay_basis ?? 'monthly';
    const scheduledHoursPerDay = activeTerm?.scheduled_hours_per_day ?? null;
    const hireDate = loaded.firstHireByEmpId.get(emp.id) ?? (activeTerm ? isoDateOnly(activeTerm.effective_from) : null);
    const endedOn = emp.ended_on ? isoDateOnly(emp.ended_on) : null;
    const existingInputs = existingInputsByEmp.get(emp.id) ?? defaultInputs;
    const paidLeaveDays = toMoney(loaded.paidLeaveByEmp.get(emp.id) ?? money('0'));
    const completedLogs = (logsByEmp.get(emp.id) ?? []).filter(
      (entry) => entry.status !== 'missing_checkout' && entry.workedMinutes !== null,
    );

    const computed = computeEmployeeAttendanceRollup({
      month: args.month,
      workingDays,
      payBasis,
      scheduledHoursPerDay,
      existingInputs,
      paidLeaveDays,
      hireDate,
      endedOn,
      entries: completedLogs,
      compOffOtMinutesByDate: loaded.compOffOtByEmp.get(emp.id),
      holidayOverrides: loaded.holidayOverrides,
      includeVietnamDefaults: loaded.includeVietnamDefaults,
    });

    let otWeekdayDec = money('0');
    let otWeekendDec = money('0');
    let otHolidayDec = money('0');
    for (const ot of computed.overtime) {
      if (ot.dayKind === 'normal_day') otWeekdayDec = otWeekdayDec.plus(ot.hours);
      else if (ot.dayKind === 'weekly_rest_day') otWeekendDec = otWeekendDec.plus(ot.hours);
      else if (ot.dayKind === 'holiday') otHolidayDec = otHolidayDec.plus(ot.hours);
    }

    const stats = countsByEmp.get(emp.id) ?? {
      lateCount: 0,
      earlyLeaveCount: 0,
      missingCheckoutCount: 0,
      totalCompletedMinutes: 0,
    };
    const workedHoursStr =
      computed.workedHours !== null
        ? fixedDecimal(computed.workedHours, 2)
        : fixedDecimal(money(stats.totalCompletedMinutes).div(60), 2);

    out.push({
      employeeId: emp.id,
      displayName: emp.display_name,
      departmentId: emp.department_id,
      userId: emp.user_id,
      standardDays,
      workedDays: fixedDecimal(computed.workedDays, 2),
      workedHours: workedHoursStr,
      paidLeaveDays: fixedDecimal(computed.paidLeaveDays, 2),
      unpaidDays: fixedDecimal(computed.unpaidLeaveDays, 2),
      otWeekdayHours: fixedDecimal(otWeekdayDec, 2),
      otWeekendHours: fixedDecimal(otWeekendDec, 2),
      otHolidayHours: fixedDecimal(otHolidayDec, 2),
      nightHours: fixedDecimal(computed.nightHours, 2),
      lateCount: stats.lateCount,
      earlyLeaveCount: stats.earlyLeaveCount,
      missingCheckoutCount: stats.missingCheckoutCount,
    });
  }

  return out;
}

export const attendanceRollupToPayroll = defineCommand({
  name: 'hr.attendance.rollup_to_payroll',
  input: zHrAttendanceRollupToPayroll,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input: HrAttendanceRollupToPayroll): Promise<HrAttendanceRollupResult> => {
    const parsed = zHrAttendanceRollupToPayroll.parse(input);
    userOf(ctx.actor);
    const { payRun, byLineId, people } = await lockDraftLines(ctx, parsed.runId);
    const payableEmpIds = [
      ...new Set(
        [...byLineId.values()]
          .filter((lineRow) => lineRow.kind === 'pay' && people.has(lineRow.employee_id))
          .map((lineRow) => lineRow.employee_id),
      ),
    ];
    const globalRules = await loadGlobalRulesForRun(ctx, payRun, payableEmpIds);

    const empIds = [...people.keys()];
    const nameByEmpId = new Map<string, string>();
    const [empRows, loaded] = await Promise.all([
      empIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'display_name'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', empIds)
            .execute()
        : Promise.resolve([]),
      loadMonthlyAttendanceInputs(ctx.trx, {
        orgId: ctx.orgId,
        legalEntityId: payRun.legal_entity_id,
        month: payRun.month,
        employeeIds: payableEmpIds,
      }),
    ]);
    for (const er of empRows) nameByEmpId.set(er.id, er.display_name);

    const logsByEmp = new Map<string, AttendanceRollupEntry[]>();
    let missingCheckoutCount = 0;
    const openNonNormalDates: string[] = [];
    for (const r of loaded.logRows) {
      const workDate = isoDateOnly(r.work_date);
      const person = people.get(r.employee_id);
      const hireDate = loaded.firstHireByEmpId.get(r.employee_id) ?? person?.terms.effectiveFrom ?? null;
      const endedOn = person?.endedOn ?? null;
      if (!isWithinEmploymentWindow(workDate, hireDate, endedOn)) {
        continue;
      }
      if (r.status === 'missing_checkout' || r.worked_minutes === null) {
        missingCheckoutCount += 1;
        if (dayKindForDate(workDate, loaded.holidayOverrides, loaded.includeVietnamDefaults) !== 'normal_day') {
          openNonNormalDates.push(workDate);
        }
      }
      const arr = logsByEmp.get(r.employee_id) ?? [];
      arr.push({
        workDate,
        checkedInAt: r.checked_in_at,
        checkedOutAt: r.checked_out_at,
        workedMinutes: r.worked_minutes,
        status: r.status,
        shift: loaded.shiftMap.get(`${r.employee_id}:${workDate}`) ?? null,
      });
      logsByEmp.set(r.employee_id, arr);
    }

    if (missingCheckoutCount > 0 && !parsed.allowIncomplete) {
      throw new DomainError(
        'HR_ATTENDANCE_MISSING_CHECKOUT',
        409,
        `Còn ${missingCheckoutCount} ngày công chưa check-out trong tháng ${payRun.month}. Vui lòng điều chỉnh trước khi tổng hợp vào bảng lương.`,
      );
    }

    if (missingCheckoutCount > 0 && parsed.allowIncomplete && openNonNormalDates.length > 0) {
      throw new DomainError(
        'HR_ATTENDANCE_MISSING_CHECKOUT',
        409,
        `Không thể bỏ qua ngày thiếu check-out rơi vào Chủ nhật/ngày lễ (${openNonNormalDates.join(', ')}). Vui lòng điều chỉnh trước khi tổng hợp.`,
      );
    }

    const updates: {
      lineId: string;
      employmentId: string;
      inputs: HrPayrollInputs;
      figures: ReturnType<typeof figuresOf>;
    }[] = [];
    const rollupRows: HrAttendanceRollupRow[] = [];
    let skippedEmployeeCount = 0;

    for (const [lineId, lineRow] of byLineId.entries()) {
      if (lineRow.kind !== 'pay') continue;
      if (!people.has(lineRow.employee_id)) {
        skippedEmployeeCount += 1;
        continue;
      }
      const empLogs = logsByEmp.get(lineRow.employee_id);
      const completedLogs = empLogs?.filter((e) => e.status !== 'missing_checkout' && e.workedMinutes !== null) ?? [];
      if (completedLogs.length === 0) {
        skippedEmployeeCount += 1;
        continue;
      }
      const { line, person, existing } = resolveDraftLineTarget(byLineId, people, lineId);
      const paidLeaveDays = toMoney(loaded.paidLeaveByEmp.get(line.employee_id) ?? money('0'));
      const computed = computeEmployeeAttendanceRollup({
        month: payRun.month,
        workingDays: payRun.working_days,
        payBasis: person.terms.payBasis,
        scheduledHoursPerDay: loaded.scheduledHoursByEmploymentId.get(person.terms.id) ?? null,
        existingInputs: existing,
        paidLeaveDays,
        hireDate: loaded.firstHireByEmpId.get(line.employee_id) ?? person.terms.effectiveFrom,
        endedOn: person.endedOn,
        entries: completedLogs,
        compOffOtMinutesByDate: loaded.compOffOtByEmp.get(line.employee_id),
        holidayOverrides: loaded.holidayOverrides,
        includeVietnamDefaults: loaded.includeVietnamDefaults,
      });
      if (person.terms.payBasis === 'hourly' && computed.workedHours === null) {
        throw new DomainError('HR_ROLLUP_HOURLY_MISSING', 422, 'Nhân viên lương theo giờ thiếu giờ công hợp lệ');
      }
      const merged = zHrPayrollInputs.parse({
        ...existing,
        unpaidLeaveDays: computed.unpaidLeaveDays,
        unpaidLeaveFromLedger: false,
        unpaidLeaveManualOverride: true,
        overtime: computed.overtime,
        overtimeFromRequests: sameOvertimeEntries(computed.overtime, existing.overtime)
          ? existing.overtimeFromRequests
          : false,
        nightHours: payRun.localization_pack === 'global' ? '0' : computed.nightHours,
        ...(person.terms.payBasis === 'hourly' && computed.workedHours !== null ? { workedHours: computed.workedHours } : {}),
      });
      updates.push({
        lineId: line.id,
        employmentId: person.terms.id,
        inputs: merged,
        figures: figuresOf(person, merged, payRun.month, payRun.working_days, {
          localizationPack: payRun.localization_pack,
          currency: payRun.currency,
          globalRules: rulesForEmployee(globalRules, line.employee_id),
        }),
      });
      rollupRows.push({
        lineId: line.id,
        employeeId: line.employee_id,
        employeeName: nameByEmpId.get(line.employee_id) ?? '',
        workedDays: computed.workedDays,
        paidLeaveDays: computed.paidLeaveDays,
        unpaidLeaveDays: computed.unpaidLeaveDays,
        workedHours: computed.workedHours,
        overtimeHours: computed.overtimeHours,
        nightHours: computed.nightHours,
      });
    }

    if (updates.length > 0) {
      await applyBatchLineUpdates(ctx, payRun.id, updates);
    }

    const periodRow = await ctx.trx
      .selectFrom('ludy_hr.timesheet_period')
      .select(['id', 'status', 'deadline_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', payRun.legal_entity_id)
      .where('month', '=', payRun.month)
      .executeTakeFirst();

    let timesheetPeriod: HrAttendanceRollupTimesheetPeriod;
    if (!periodRow) {
      timesheetPeriod = {
        periodId: null,
        status: null,
        deadlineAt: null,
        unconfirmedCount: 0,
        disputedCount: 0,
        warningMessage: `Chưa phát hành kỳ xác nhận bảng chấm công tháng ${payRun.month} cho nhân sự.`,
      };
    } else {
      const confRows = await ctx.trx
        .selectFrom('ludy_hr.timesheet_confirmation as tc')
        .innerJoin('ludy_hr.payroll_employee as e', (j) =>
          j.onRef('e.org_id', '=', 'tc.org_id').onRef('e.id', '=', 'tc.employee_id'),
        )
        .select(['tc.status'])
        .where('tc.org_id', '=', ctx.orgId)
        .where('tc.period_id', '=', periodRow.id)
        .where('e.erased_at', 'is', null)
        .execute();
      const unconfirmedCount = confRows.filter((r) => r.status === 'pending').length;
      const disputedCount = confRows.filter((r) => r.status === 'disputed').length;
      const periodStatus = periodRow.status as HrTimesheetPeriodStatus;
      let warningMessage: string | null = null;
      if (periodStatus === 'draft') {
        warningMessage = `Kỳ xác nhận công tháng ${payRun.month} đang ở trạng thái nháp và chưa phát hành cho nhân sự.`;
      } else if (periodStatus === 'published') {
        if (disputedCount > 0 || unconfirmedCount > 0) {
          warningMessage = `Bảng công tháng ${payRun.month} chưa khóa: còn ${disputedCount} khiếu nại và ${unconfirmedCount} nhân sự chưa xác nhận.`;
        } else {
          warningMessage = `Bảng công tháng ${payRun.month} đang mở xác nhận và chưa được khóa chính thức.`;
        }
      } else if (disputedCount > 0 || unconfirmedCount > 0) {
        warningMessage = `Bảng công tháng ${payRun.month} đã khóa nhưng vẫn còn ${disputedCount} khiếu nại và ${unconfirmedCount} nhân sự chưa xác nhận.`;
      }
      timesheetPeriod = {
        periodId: periodRow.id,
        status: periodStatus,
        deadlineAt: periodRow.deadline_at ? periodRow.deadline_at.toISOString() : null,
        unconfirmedCount,
        disputedCount,
        warningMessage,
      };
    }

    ctx.audit({
      runId: payRun.id,
      month: payRun.month,
      updatedCount: updates.length,
      skippedEmployeeCount,
      missingCheckoutCount,
    });

    return {
      runId: payRun.id,
      month: payRun.month,
      updatedCount: updates.length,
      skippedEmployeeCount,
      missingCheckoutCount,
      rows: rollupRows,
      timesheetPeriod,
    };
  },
});

export const hrAttendanceCommands = [
  selfAttendanceCheckIn,
  selfAttendanceCheckOut,
  attendanceAdjust,
  attendanceExceptionDecide,
  attendanceQrRotate,
  attendanceGeofenceCreate,
  attendanceGeofenceUpdate,
  attendanceGeofenceToggle,
  attendanceAnomaliesAudit,
  attendanceRollupToPayroll,
];

export const hrAttendanceQueries = [
  selfAttendanceList,
  attendanceList,
  attendanceGeofenceList,
  attendanceAnomaliesRead,
];
