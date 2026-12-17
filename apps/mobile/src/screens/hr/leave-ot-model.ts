// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, single-month leave validation, BHXH/comp-off rules, OT 200h/300h cap evaluation,
// and BigInt decimal-string math for mobile HR Leave & Overtime self-service (issue #9480).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  classifyHrActionError,
  formatDecimalString,
  hrFailureMessageKey,
  vietnamTodayDate,
  type HrActionFailureReason,
} from './model.ts';

export type HrSelfLeaveBalanceResult = Awaited<ReturnType<LudyClient['hr']['self']['leave']['balance']>>;
export type HrLeaveRequestView = Awaited<ReturnType<LudyClient['hr']['self']['leave']['requests']>>[number];
export type HrLeaveRequestKind = HrLeaveRequestView['kind'];
export type HrLeaveRequestStatus = HrLeaveRequestView['status'];
export type HrSelfLeaveSubmitResult = Awaited<ReturnType<LudyClient['hr']['self']['leave']['submit']>>;
export type HrLeaveRequestActionResult = Awaited<ReturnType<LudyClient['hr']['self']['leave']['cancel']>>;

export type HrSelfCompOffBalanceResult = Awaited<ReturnType<LudyClient['hr']['self']['compOff']['balance']>>;
export type HrSelfHolidayListResult = Awaited<ReturnType<LudyClient['hr']['self']['holidays']['list']>>;
export type HrEffectiveHolidayItem = HrSelfHolidayListResult['holidays'][number];

export type HrSelfOvertimeListResult = Awaited<ReturnType<LudyClient['hr']['self']['overtime']['list']>>;
export type HrOvertimeRequestView = HrSelfOvertimeListResult['requests'][number];
export type HrOvertimeDayType = HrOvertimeRequestView['dayType'];
export type HrOvertimeStatus = HrOvertimeRequestView['status'];
export type HrSelfOvertimePreviewResult = Awaited<ReturnType<LudyClient['hr']['self']['overtime']['preview']>>;
export type HrSelfOvertimeSubmitResult = Awaited<ReturnType<LudyClient['hr']['self']['overtime']['submit']>>;
export type HrOvertimeActionResult = Awaited<ReturnType<LudyClient['hr']['self']['overtime']['cancel']>>;

export const HR_LEAVE_REQUEST_KINDS: readonly HrLeaveRequestKind[] = [
  'annual_leave',
  'personal_paid',
  'unpaid_leave',
  'sickness_bhxh',
  'maternity_bhxh',
  'comp_off',
];

export const HR_OVERTIME_DAY_TYPES: readonly HrOvertimeDayType[] = ['weekday', 'weekend', 'holiday'];

export const HR_OVERTIME_MULTIPLIER_PERCENT: Record<HrOvertimeDayType, number> = {
  weekday: 150,
  weekend: 200,
  holiday: 300,
};

export const HR_LEAVE_NOTE_MAX = 2000;
export const HR_BHXH_CERT_MAX = 80;
export const HR_OVERTIME_NOTE_MAX = 2000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_RE = /^\d{4}$/;
const SIGNED_DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;
const LEAVE_DAYS_RE = /^(?:0|[1-9]\d{0,2})(?:\.\d{1,2})?$/;
const UNPAID_LEAVE_PRECISION_RE = /^(?:0|[1-9]\d{0,2})(?:\.\d0?)?$/;
const OT_HOURS_RE = /^(?:0|[1-9]\d?)(?:\.\d{1,2})?$/;
const DAY_MS = 86_400_000;

export type LeaveOtFailureReason =
  | HrActionFailureReason
  | 'invalid-start-date'
  | 'invalid-end-date'
  | 'end-before-start'
  | 'multi-month'
  | 'invalid-days'
  | 'unpaid-precision'
  | 'days-exceed-span'
  | 'bhxh-not-applicable'
  | 'invalid-hospital-date'
  | 'bhxh-cert-invalid'
  | 'note-invalid'
  | 'invalid-work-date'
  | 'invalid-hours'
  | 'comp-off-day-type'
  | 'comp-off-insufficient'
  | 'invalid-state'
  | 'employment-period';

export function classifyLeaveOtError(error: unknown): {
  reason: LeaveOtFailureReason;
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
    base.reason === 'forbidden'
  ) {
    return base;
  }

  switch (code) {
    case 'HR_EMPLOYEE_ERASED':
      return { reason: 'employee-ended', code, status, message };
    case 'HR_LEAVE_REQUEST_NOT_FOUND':
    case 'HR_OVERTIME_NOT_FOUND':
      return { reason: 'not-found', code, status, message };
    case 'HR_LEAVE_REQUEST_INVALID_STATE':
    case 'HR_OVERTIME_INVALID_STATE':
      return { reason: 'invalid-state', code, status, message };
    case 'HR_LEAVE_REQUEST_MULTI_MONTH':
      return { reason: 'multi-month', code, status, message };
    case 'HR_LEAVE_DAYS_OUT_OF_RANGE':
    case 'HR_LEAVE_DAYS_EXCEEDS_MONTH':
      return { reason: 'invalid-days', code, status, message };
    case 'HR_LEAVE_REQUEST_DAYS_EXCEED_SPAN':
      return { reason: 'days-exceed-span', code, status, message };
    case 'HR_LEAVE_BEFORE_HIRE':
    case 'HR_LEAVE_AFTER_END':
      return { reason: 'employment-period', code, status, message };
    case 'HR_COMP_OFF_INSUFFICIENT_BALANCE':
      return { reason: 'comp-off-insufficient', code, status, message };
    case 'HR_COMP_OFF_WEEKEND_HOLIDAY_ONLY':
      return { reason: 'comp-off-day-type', code, status, message };
    case 'HR_COMP_OFF_INVALID_HOURS':
      return { reason: 'invalid-hours', code, status, message };
    default:
      return base;
  }
}

export function hrRequestsScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'requests', string, string] {
  return ['hr', 'requests', serverUrl, orgSlug] as const;
}

export function hrRequestsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  subKey: 'leave-balance' | 'comp-off' | 'holidays' | 'leave-list' | 'ot-list' | 'ot-preview',
  ...extra: readonly (string | number)[]
): readonly (string | number)[] {
  return ['hr', 'requests', serverUrl, orgSlug, userId ?? '', subKey, ...extra] as const;
}

export function leaveOtFailureMessageKey(reason: LeaveOtFailureReason): MessageKey {
  switch (reason) {
    case 'employee-ended':
      return 'hr.requests.employeeEnded';
    case 'invalid-start-date':
      return 'hr.requests.error.invalidStartDate';
    case 'invalid-end-date':
      return 'hr.requests.error.invalidEndDate';
    case 'end-before-start':
      return 'hr.requests.error.endBeforeStart';
    case 'multi-month':
      return 'hr.requests.error.multiMonth';
    case 'invalid-days':
      return 'hr.requests.error.invalidDays';
    case 'unpaid-precision':
      return 'hr.requests.error.unpaidPrecision';
    case 'days-exceed-span':
      return 'hr.requests.error.daysExceedSpan';
    case 'bhxh-not-applicable':
      return 'hr.requests.error.bhxhNotApplicable';
    case 'invalid-hospital-date':
      return 'hr.requests.error.invalidHospitalDate';
    case 'bhxh-cert-invalid':
      return 'hr.requests.error.bhxhCertTooLong';
    case 'note-invalid':
      return 'hr.requests.error.noteInvalid';
    case 'invalid-work-date':
      return 'hr.requests.error.invalidWorkDate';
    case 'invalid-hours':
      return 'hr.requests.error.invalidHours';
    case 'comp-off-day-type':
      return 'hr.requests.error.compOffDayType';
    case 'comp-off-insufficient':
      return 'hr.requests.error.compOffInsufficient';
    case 'invalid-state':
      return 'hr.requests.error.invalidState';
    case 'employment-period':
      return 'hr.requests.error.employmentPeriod';
    default:
      return hrFailureMessageKey(reason);
  }
}

export function isValidCalendarDate(value: string): boolean {
  const trimmed = value.trim();
  if (!DATE_RE.test(trimmed) || trimmed < '0001-01-01') return false;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(trimmed);
}

export function calendarSpanDays(startOn: string, endOn: string): number | null {
  const start = startOn.trim();
  const end = endOn.trim();
  if (!isValidCalendarDate(start) || !isValidCalendarDate(end) || end < start) return null;
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  return Math.round((endMs - startMs) / DAY_MS) + 1;
}

export function stepYear(year: string, delta: number): string {
  const base = YEAR_RE.test(year.trim()) ? Number(year.trim()) : Number(vietnamTodayDate().slice(0, 4));
  const next = Math.max(2020, Math.min(2100, base + Math.trunc(delta)));
  return String(next).padStart(4, '0');
}

function parseUnsignedDecimalScaled(raw: string, maxDecimals: number): bigint | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const whole = match[1] ?? '0';
  const frac = match[2] ?? '';
  if (frac.length > maxDecimals) return null;
  const scale = 10n ** BigInt(maxDecimals);
  return BigInt(whole) * scale + BigInt(frac.padEnd(maxDecimals, '0') || '0');
}

function formatCentiToDecimalString(centi: bigint): string {
  const neg = centi < 0n;
  const abs = neg ? -centi : centi;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0').replace(/0+$/, '');
  const body = frac.length > 0 ? `${whole.toString()}.${frac}` : whole.toString();
  return neg ? `-${body}` : body;
}

export function compareDecimalStrings(
  a: string | null | undefined,
  b: string | null | undefined,
): -1 | 0 | 1 | null {
  if (!a || !b) return null;
  const ma = SIGNED_DECIMAL_RE.exec(a.trim());
  const mb = SIGNED_DECIMAL_RE.exec(b.trim());
  if (!ma || !mb) return null;
  const fracA = ma[3] ?? '';
  const fracB = mb[3] ?? '';
  const scaleLen = Math.max(fracA.length, fracB.length);
  const scale = 10n ** BigInt(scaleLen);
  const valA = BigInt(ma[2] ?? '0') * scale + BigInt(fracA.padEnd(scaleLen, '0') || '0');
  const valB = BigInt(mb[2] ?? '0') * scale + BigInt(fracB.padEnd(scaleLen, '0') || '0');
  const signedA = ma[1] && valA > 0n ? -valA : valA;
  const signedB = mb[1] && valB > 0n ? -valB : valB;
  if (signedA < signedB) return -1;
  if (signedA > signedB) return 1;
  return 0;
}

export function normalizeDecimalTextInput(raw: string, maxDecimals: number): string {
  const replaced = raw.replace(/,/g, '.').replace(/[^\d.]/g, '');
  const prefixed = replaced.startsWith('.') ? `0${replaced}` : replaced;
  const dotIdx = prefixed.indexOf('.');
  if (dotIdx === -1) return prefixed;
  const head = prefixed.slice(0, dotIdx);
  const tail = prefixed.slice(dotIdx + 1).replace(/\./g, '').slice(0, maxDecimals);
  return `${head}.${tail}`;
}

export function formatLeaveDaysLabel(days: string | null | undefined, locale: Locale = 'vi'): string {
  return formatDecimalString(days, locale);
}

export function formatHoursDecimal(hours: string | null | undefined, locale: Locale = 'vi'): string {
  return formatDecimalString(hours, locale);
}

export function isBhxhLeaveKind(kind: HrLeaveRequestKind): boolean {
  return kind === 'sickness_bhxh' || kind === 'maternity_bhxh';
}

export function canCreditOvertimeToCompOff(dayType: HrOvertimeDayType): boolean {
  return dayType === 'weekend' || dayType === 'holiday';
}

export function isCancellableRequestStatus(status: HrLeaveRequestStatus | HrOvertimeStatus): boolean {
  return status === 'pending_l1' || status === 'pending_final';
}

export function leaveKindMessageKey(kind: HrLeaveRequestKind): MessageKey {
  switch (kind) {
    case 'annual_leave':
      return 'hr.requests.leave.kinds.annual_leave';
    case 'personal_paid':
      return 'hr.requests.leave.kinds.personal_paid';
    case 'unpaid_leave':
      return 'hr.requests.leave.kinds.unpaid_leave';
    case 'sickness_bhxh':
      return 'hr.requests.leave.kinds.sickness_bhxh';
    case 'maternity_bhxh':
      return 'hr.requests.leave.kinds.maternity_bhxh';
    case 'comp_off':
      return 'hr.requests.leave.kinds.comp_off';
  }
}

export function requestStatusMessageKey(status: HrLeaveRequestStatus | HrOvertimeStatus): MessageKey {
  switch (status) {
    case 'pending_l1':
      return 'hr.requests.statuses.pending_l1';
    case 'pending_final':
      return 'hr.requests.statuses.pending_final';
    case 'approved':
      return 'hr.requests.statuses.approved';
    case 'rejected':
      return 'hr.requests.statuses.rejected';
    case 'cancelled':
      return 'hr.requests.statuses.cancelled';
  }
}

export function requestStatusBadgeTone(
  status: HrLeaveRequestStatus | HrOvertimeStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'danger';
  if (status === 'pending_l1' || status === 'pending_final') return 'warn';
  return 'info';
}

export function overtimeDayTypeMessageKey(dayType: HrOvertimeDayType): MessageKey {
  switch (dayType) {
    case 'weekday':
      return 'hr.requests.ot.dayTypes.weekday';
    case 'weekend':
      return 'hr.requests.ot.dayTypes.weekend';
    case 'holiday':
      return 'hr.requests.ot.dayTypes.holiday';
  }
}

export function filterUpcomingHolidays(
  holidays: readonly HrEffectiveHolidayItem[],
  fromDate: string,
  limit = 6,
): HrEffectiveHolidayItem[] {
  const safeFrom = isValidCalendarDate(fromDate) ? fromDate.trim() : vietnamTodayDate();
  return holidays
    .filter((item) => item.date >= safeFrom)
    .slice(0, Math.max(1, limit));
}

export function countEffectiveWorkdaysFromHolidays(
  startOn: string,
  endOn: string,
  holidays: readonly HrEffectiveHolidayItem[] = [],
  workweek: 'mon_fri' | 'mon_sat' | 'all_days' = 'mon_sat',
): {
  workdays: number;
  totalDays: number;
  excludedHolidayCount: number;
  compensatoryWorkdayCount: number;
} | null {
  const start = startOn.trim();
  const end = endOn.trim();
  if (!isValidCalendarDate(start) || !isValidCalendarDate(end) || end < start) return null;
  if (start.slice(0, 7) !== end.slice(0, 7)) return null;

  const byDate = new Map<string, HrEffectiveHolidayItem['kind']>();
  for (const h of holidays) {
    byDate.set(h.date, h.kind);
  }

  let workdays = 0;
  let totalDays = 0;
  let excludedHolidayCount = 0;
  let compensatoryWorkdayCount = 0;
  let cursorMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);

  while (cursorMs <= endMs && totalDays < 31) {
    const dateStr = new Date(cursorMs).toISOString().slice(0, 10);
    totalDays += 1;
    const overrideKind = byDate.get(dateStr);
    if (overrideKind === 'holiday') {
      excludedHolidayCount += 1;
    } else if (overrideKind === 'compensatory_workday') {
      workdays += 1;
      compensatoryWorkdayCount += 1;
    } else {
      const dow = new Date(cursorMs).getUTCDay();
      const isWorkday =
        workweek === 'all_days' ? true : workweek === 'mon_fri' ? dow !== 0 && dow !== 6 : dow !== 0;
      if (isWorkday) workdays += 1;
    }
    cursorMs += DAY_MS;
  }

  return { workdays, totalDays, excludedHolidayCount, compensatoryWorkdayCount };
}

export function hasInsufficientCompOffBalance(
  requestedDays: string,
  compOff: HrSelfCompOffBalanceResult | null | undefined,
): boolean {
  if (!compOff || !compOff.linked) return false;
  const req = parseUnsignedDecimalScaled(requestedDays, 2);
  if (req === null || req <= 0n) return false;
  const cmp = compareDecimalStrings(requestedDays, compOff.availableLeaveDays);
  return cmp === 1;
}

export interface LeaveRequestDraft {
  startOn: string;
  endOn: string;
  kind: HrLeaveRequestKind;
  days: string;
  reason?: string | null;
  hospitalDischargeOn?: string | null;
  bhxhCertificateNo?: string | null;
}

type BuiltLeaveSubmitInput =
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['leave']['submit']>[0] }
  | { ok: false; reason: LeaveOtFailureReason };

export function buildLeaveSubmitInput(draft: LeaveRequestDraft): BuiltLeaveSubmitInput {
  const startOn = draft.startOn.trim();
  const endOn = draft.endOn.trim();
  if (!isValidCalendarDate(startOn)) return { ok: false, reason: 'invalid-start-date' };
  if (!isValidCalendarDate(endOn)) return { ok: false, reason: 'invalid-end-date' };
  if (endOn < startOn) return { ok: false, reason: 'end-before-start' };
  if (startOn.slice(0, 7) !== endOn.slice(0, 7)) return { ok: false, reason: 'multi-month' };

  const days = draft.days.trim();
  if (!LEAVE_DAYS_RE.test(days)) return { ok: false, reason: 'invalid-days' };
  const daysCenti = parseUnsignedDecimalScaled(days, 2);
  if (daysCenti === null || daysCenti <= 0n || daysCenti > 36_600n) {
    return { ok: false, reason: 'invalid-days' };
  }
  if (draft.kind === 'unpaid_leave' && !UNPAID_LEAVE_PRECISION_RE.test(days)) {
    return { ok: false, reason: 'unpaid-precision' };
  }
  const spanDays = calendarSpanDays(startOn, endOn);
  if (spanDays === null || daysCenti > BigInt(spanDays) * 100n) {
    return { ok: false, reason: 'days-exceed-span' };
  }

  const discharge = draft.hospitalDischargeOn?.trim() ?? '';
  const cert = draft.bhxhCertificateNo?.trim() ?? '';
  const bhxhAllowed = isBhxhLeaveKind(draft.kind);
  if (!bhxhAllowed && (discharge.length > 0 || cert.length > 0)) {
    return { ok: false, reason: 'bhxh-not-applicable' };
  }
  if (bhxhAllowed && discharge.length > 0 && !isValidCalendarDate(discharge)) {
    return { ok: false, reason: 'invalid-hospital-date' };
  }
  if (bhxhAllowed && cert.length > 0 && (cert.length > HR_BHXH_CERT_MAX || cert.includes('\u0000'))) {
    return { ok: false, reason: 'bhxh-cert-invalid' };
  }

  const reason = draft.reason?.trim() ?? '';
  if (reason.length > 0 && (reason.length > HR_LEAVE_NOTE_MAX || reason.includes('\u0000'))) {
    return { ok: false, reason: 'note-invalid' };
  }

  return {
    ok: true,
    payload: {
      startOn,
      endOn,
      kind: draft.kind,
      days,
      ...(reason.length > 0 ? { reason } : {}),
      ...(bhxhAllowed && discharge.length > 0 ? { hospitalDischargeOn: discharge } : {}),
      ...(bhxhAllowed && cert.length > 0 ? { bhxhCertificateNo: cert } : {}),
    },
  };
}

export function buildLeaveBalanceInput(
  year?: string | null,
): Parameters<LudyClient['hr']['self']['leave']['balance']>[0] {
  const clean = year?.trim();
  return {
    year: clean && YEAR_RE.test(clean) ? clean : vietnamTodayDate().slice(0, 4),
  };
}

export function buildLeaveRequestsListInput(params?: {
  year?: string | null;
  status?: HrLeaveRequestStatus;
  limit?: number;
}): Parameters<LudyClient['hr']['self']['leave']['requests']>[0] {
  const cleanYear = params?.year?.trim();
  const limit =
    typeof params?.limit === 'number' && Number.isInteger(params.limit)
      ? Math.max(1, Math.min(200, params.limit))
      : 100;
  return {
    scope: 'mine',
    ...(cleanYear && YEAR_RE.test(cleanYear) ? { year: cleanYear } : {}),
    ...(params?.status ? { status: params.status } : {}),
    limit,
  };
}

export function buildHolidayListInput(
  year?: number | string | null,
): Parameters<LudyClient['hr']['self']['holidays']['list']>[0] {
  const parsed = typeof year === 'number' ? year : typeof year === 'string' && YEAR_RE.test(year.trim()) ? Number(year.trim()) : null;
  if (parsed !== null && Number.isInteger(parsed) && parsed >= 2020 && parsed <= 2100) {
    return { year: parsed };
  }
  return {};
}

export function buildOvertimeListInput(params?: {
  month?: string | null;
  status?: HrOvertimeStatus;
  limit?: number;
}): Parameters<LudyClient['hr']['self']['overtime']['list']>[0] {
  const cleanMonth = params?.month?.trim();
  const limit =
    typeof params?.limit === 'number' && Number.isInteger(params.limit)
      ? Math.max(1, Math.min(200, params.limit))
      : 100;
  return {
    ...(cleanMonth && MONTH_RE.test(cleanMonth) ? { month: cleanMonth } : {}),
    ...(params?.status ? { status: params.status } : {}),
    limit,
  };
}

type BuiltOvertimePreviewInput =
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['overtime']['preview']>[0] }
  | { ok: false; reason: LeaveOtFailureReason };

export function parseOvertimeHoursCenti(raw: string): { hours: string; centi: bigint } | null {
  const trimmed = raw.trim();
  if (!OT_HOURS_RE.test(trimmed)) return null;
  const centi = parseUnsignedDecimalScaled(trimmed, 2);
  if (centi === null || centi <= 0n || centi > 2400n) return null;
  return { hours: trimmed, centi };
}

export function buildOvertimePreviewInput(params: {
  workDate: string;
  hours?: string | null;
}): BuiltOvertimePreviewInput {
  const workDate = params.workDate.trim();
  if (!isValidCalendarDate(workDate)) return { ok: false, reason: 'invalid-work-date' };
  const rawHours = params.hours?.trim() ?? '';
  if (rawHours.length > 0) {
    const parsed = parseOvertimeHoursCenti(rawHours);
    if (!parsed) return { ok: false, reason: 'invalid-hours' };
    return {
      ok: true,
      payload: { workDate, hours: parsed.hours },
    };
  }
  return {
    ok: true,
    payload: { workDate },
  };
}

export interface OvertimeRequestDraft {
  workDate: string;
  hours: string;
  dayType: HrOvertimeDayType;
  isNight?: boolean;
  creditToCompOff?: boolean;
  reason?: string | null;
}

type BuiltOvertimeSubmitInput =
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['overtime']['submit']>[0] }
  | { ok: false; reason: LeaveOtFailureReason };

export function buildOvertimeSubmitInput(draft: OvertimeRequestDraft): BuiltOvertimeSubmitInput {
  const workDate = draft.workDate.trim();
  if (!isValidCalendarDate(workDate)) return { ok: false, reason: 'invalid-work-date' };
  const parsedHours = parseOvertimeHoursCenti(draft.hours);
  if (!parsedHours) return { ok: false, reason: 'invalid-hours' };

  const creditToCompOff = draft.creditToCompOff === true;
  if (creditToCompOff && !canCreditOvertimeToCompOff(draft.dayType)) {
    return { ok: false, reason: 'comp-off-day-type' };
  }

  const reason = draft.reason?.trim() ?? '';
  if (reason.length > 0 && (reason.length > HR_OVERTIME_NOTE_MAX || reason.includes('\u0000'))) {
    return { ok: false, reason: 'note-invalid' };
  }

  return {
    ok: true,
    payload: {
      workDate,
      hours: parsedHours.hours,
      dayType: draft.dayType,
      isNight: draft.isNight === true,
      creditToCompOff,
      ...(reason.length > 0 ? { reason } : {}),
    },
  };
}

export interface OvertimeDateChangeResetState {
  dayType: 'weekday';
  dayTypeManual: false;
  creditToCompOff: false;
}

/**
 * Reset OT dayType and comp-off flag whenever workDate changes so a previously
 * inspected weekend or holiday cannot carry over if the new preview is loading or errors.
 */
export function resetOvertimeDateChangeState(): OvertimeDateChangeResetState {
  return {
    dayType: 'weekday',
    dayTypeManual: false,
    creditToCompOff: false,
  };
}

export interface OvertimePreviewSyncGateInput {
  validWorkDate: boolean;
  workDate: string;
  dayTypeManual: boolean;
  previewWorkDate: string | null | undefined;
  isPending: boolean;
  isFetching: boolean;
}

/**
 * Block OT submission while an automatic dayType preview for the current workDate
 * has not settled yet, unless the user explicitly chose a manual dayType override.
 */
export function isOvertimePreviewSyncPending(input: OvertimePreviewSyncGateInput): boolean {
  return (
    input.validWorkDate &&
    !input.dayTypeManual &&
    input.previewWorkDate !== input.workDate.trim() &&
    (input.isPending || input.isFetching)
  );
}

interface AnnualOvertimeCapEvaluation {
  level: 'ok' | 'near' | 'exceeded';
  nearAnnualCap: boolean;
  exceedsAnnualCap: boolean;
  annualCapHours: 200 | 300;
  totalHours: string;
  percentLabel: string;
  remainingBeforeCap: string;
}

export function evaluateAnnualOvertimeCapStatus(
  hoursStr: string | null | undefined,
  annualCapHours: 200 | 300 = 200,
): AnnualOvertimeCapEvaluation {
  const parsed = hoursStr ? parseUnsignedDecimalScaled(hoursStr, 2) : 0n;
  const centi = parsed !== null && parsed >= 0n ? parsed : 0n;
  const capCenti = BigInt(annualCapHours) * 100n;
  const nearThresholdCenti = (capCenti * 80n) / 100n;
  const nearAnnualCap = centi >= nearThresholdCenti;
  const exceedsAnnualCap = centi > capCenti;
  const percentTenths = (centi * 1000n + capCenti / 2n) / capCenti;
  const wholePct = percentTenths / 10n;
  const fracPct = percentTenths % 10n;
  const percentLabel = fracPct === 0n ? wholePct.toString() : `${wholePct.toString()}.${fracPct.toString()}`;
  const remainingCenti = capCenti > centi ? capCenti - centi : 0n;

  return {
    level: exceedsAnnualCap ? 'exceeded' : nearAnnualCap ? 'near' : 'ok',
    nearAnnualCap,
    exceedsAnnualCap,
    annualCapHours,
    totalHours: formatCentiToDecimalString(centi),
    percentLabel,
    remainingBeforeCap: formatCentiToDecimalString(remainingCenti),
  };
}
