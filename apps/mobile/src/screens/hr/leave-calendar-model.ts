// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, 1-tap duration presets, Global BHXH suppression helpers, 2-week/month calendar
// window builders, defense-in-depth peer privacy projection, clean-batch selection, Ly 4 checks
// helpers, and error classification for Stage 44 S44-4 (issue #12706).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { HrLocalizationPack } from './currency.ts';
import type { LeaveCalendarCachePurgeTrigger } from './hr-query-cache.ts';
import {
  calendarSpanDays,
  classifyLeaveOtError,
  countEffectiveWorkdaysFromHolidays,
  isBhxhLeaveKind,
  isValidCalendarDate,
  leaveKindMessageKey,
  leaveOtFailureMessageKey,
  type HrEffectiveHolidayItem,
  type HrLeaveRequestKind,
  type LeaveOtFailureReason,
} from './leave-ot-model.ts';
import { stepYearMonth, vietnamTodayDate } from './model.ts';

export type HrSelfLeavePreviewInput = Parameters<LudyClient['hr']['self']['leave']['preview']>[0];
export type HrSelfLeavePreviewResult = Awaited<
  ReturnType<LudyClient['hr']['self']['leave']['preview']>
>;
export type HrSelfLeaveTeamOverlap = HrSelfLeavePreviewResult['teamOverlap'];
export type HrSelfLeavePayrollImpact = HrSelfLeavePreviewResult['payrollImpact'];
export type HrLeavePayrollImpactNoteCode = HrSelfLeavePayrollImpact['noteCode'];

export type HrTeamLeaveCalendarReadInput = Parameters<
  LudyClient['hr']['team']['leaveCalendar']['read']
>[0];
export type HrTeamLeaveCalendarReadResult = Awaited<
  ReturnType<LudyClient['hr']['team']['leaveCalendar']['read']>
>;
export type HrTeamLeaveCalendarViewMode = HrTeamLeaveCalendarReadResult['viewMode'];
export type HrTeamLeaveCalendarCapability = HrTeamLeaveCalendarReadResult['viewerCapability'];
export type HrTeamLeaveCalendarEntry = HrTeamLeaveCalendarReadResult['entries'][number];

export type HrTeamLeaveCalendarAiStatusInput = Parameters<
  LudyClient['hr']['team']['leaveCalendar']['aiStatus']
>[0];
export type HrTeamLeaveCalendarAiStatusResult = Awaited<
  ReturnType<LudyClient['hr']['team']['leaveCalendar']['aiStatus']>
>;

export type HrTeamLeaveCalendarBriefInput = Parameters<
  LudyClient['hr']['team']['leaveCalendar']['brief']
>[0];
export type HrTeamLeaveCalendarBriefResult = Awaited<
  ReturnType<LudyClient['hr']['team']['leaveCalendar']['brief']>
>;
export type HrLeaveCalendarCheck = HrTeamLeaveCalendarBriefResult['checks'][number];
export type HrLeaveCalendarCheckCode = HrLeaveCalendarCheck['code'];
export type HrLeaveCalendarCheckSeverity = HrLeaveCalendarCheck['severity'];
export type HrLeaveCalendarAiMode = HrTeamLeaveCalendarBriefResult['aiMode'];

export type HrCalendarBatchDecideResult = Awaited<
  ReturnType<LudyClient['hr']['approvals']['batchDecide']>
>;

export const HR_LEAVE_QUICK_PRESETS = [
  'half_day',
  'full_day',
  'tomorrow',
  'next_mon_fri',
] as const;
export type HrLeaveQuickPreset = (typeof HR_LEAVE_QUICK_PRESETS)[number];

export const HR_LEAVE_CALENDAR_VIEW_MODES: readonly HrTeamLeaveCalendarViewMode[] = [
  'two_week',
  'month',
];

export const HR_LEAVE_CALENDAR_CHECK_CODES: readonly HrLeaveCalendarCheckCode[] = [
  'leave_department_coverage_drop',
  'leave_pending_sla_overdue',
  'leave_balance_or_carryover_risk',
  'leave_vn_global_pack_guard',
];

export const HR_LEAVE_CALENDAR_MAX_SPAN_DAYS = 93;
export const HR_LEAVE_CALENDAR_BATCH_MAX = 50;
export const HR_LEAVE_CALENDAR_NOTE_MAX = 2000;
export const HR_LEAVE_CALENDAR_BATCH_NOTE_MAX = 500;

const HALF_DAY_STEP_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|00|5|50))?$/;
const DAY_MS = 86_400_000;

export type LeaveCalendarFailureReason =
  | LeaveOtFailureReason
  | 'invalid-range'
  | 'rate-limited'
  | 'self-blocked'
  | 'not-actionable'
  | 'empty-batch';

function addUtcDays(dateIso: string, deltaDays: number): string {
  const safe = isValidCalendarDate(dateIso) ? dateIso.trim() : vietnamTodayDate();
  const ms = Date.parse(`${safe}T00:00:00Z`) + Math.trunc(deltaDays) * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

function endOfMonthIso(yearMonth: string): string {
  const [y, m] = yearMonth.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${yearMonth}-${String(lastDay).padStart(2, '0')}`;
}

function cleanOptionalId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanOptionalNote(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed;
}

/**
 * Vietnam BHXH hospital discharge date and certificate inputs are strictly suppressed
 * when the organization runs on the Global (`ludy.so`) localization pack.
 */
export function shouldShowVnBhxhFields(
  kind: HrLeaveRequestKind,
  localizationPack: HrLocalizationPack,
): boolean {
  return localizationPack === 'vn' && isBhxhLeaveKind(kind);
}

/**
 * Returns neutral Global leave kind labels (`Sick Leave` / `Parental Leave`) when
 * `localizationPack === 'global'`, and preserves Vietnam BHXH labels for `vn`.
 */
export function leaveKindLabelKeyForPack(
  kind: HrLeaveRequestKind,
  localizationPack: HrLocalizationPack,
): MessageKey {
  if (localizationPack === 'global') {
    if (kind === 'sickness_bhxh') {
      return 'hr.leaveCalendar.kinds.global.sickness_bhxh';
    }
    if (kind === 'maternity_bhxh') {
      return 'hr.leaveCalendar.kinds.global.maternity_bhxh';
    }
  }
  return leaveKindMessageKey(kind);
}

export function quickLeavePresetMessageKey(preset: HrLeaveQuickPreset): MessageKey {
  switch (preset) {
    case 'half_day':
      return 'hr.leaveCalendar.presets.halfDay';
    case 'full_day':
      return 'hr.leaveCalendar.presets.fullDay';
    case 'tomorrow':
      return 'hr.leaveCalendar.presets.tomorrow';
    case 'next_mon_fri':
      return 'hr.leaveCalendar.presets.nextMonFri';
  }
}

export interface AppliedQuickLeavePreset {
  preset: HrLeaveQuickPreset;
  startOn: string;
  endOn: string;
  days: string;
  clampedToMonth: boolean;
}

/**
 * Computes a 1-tap quick leave draft while honoring the single-month contract invariant
 * (`startOn.slice(0, 7) === endOn.slice(0, 7)`) and deducting holidays when supplied.
 */
export function applyQuickLeavePreset(
  preset: HrLeaveQuickPreset,
  todayIso: string = vietnamTodayDate(),
  holidays?: readonly HrEffectiveHolidayItem[],
): AppliedQuickLeavePreset {
  const base = isValidCalendarDate(todayIso) ? todayIso.trim() : vietnamTodayDate();
  if (preset === 'half_day') {
    return { preset, startOn: base, endOn: base, days: '0.5', clampedToMonth: false };
  }
  if (preset === 'full_day') {
    return { preset, startOn: base, endOn: base, days: '1', clampedToMonth: false };
  }
  if (preset === 'tomorrow') {
    const nextDay = addUtcDays(base, 1);
    return { preset, startOn: nextDay, endOn: nextDay, days: '1', clampedToMonth: false };
  }

  // Next Monday through Friday strictly after `base`.
  const dow = new Date(`${base}T00:00:00Z`).getUTCDay(); // 0=Sun..6=Sat
  const daysUntilNextMonday = dow === 0 ? 1 : 8 - dow;
  const nextMonday = addUtcDays(base, daysUntilNextMonday);
  const nextFriday = addUtcDays(nextMonday, 4);
  const clampedToMonth = nextMonday.slice(0, 7) !== nextFriday.slice(0, 7);
  const endOn = clampedToMonth ? endOfMonthIso(nextMonday.slice(0, 7)) : nextFriday;
  const fallbackSpan = calendarSpanDays(nextMonday, endOn) ?? 1;
  const workdayMetrics =
    holidays && holidays.length > 0
      ? countEffectiveWorkdaysFromHolidays(nextMonday, endOn, holidays)
      : null;
  const days =
    workdayMetrics && workdayMetrics.workdays > 0
      ? String(workdayMetrics.workdays)
      : String(fallbackSpan);
  return {
    preset,
    startOn: nextMonday,
    endOn,
    days,
    clampedToMonth,
  };
}

export function buildSelfLeavePreviewInput(draft: {
  startOn: string;
  endOn: string;
  kind: HrLeaveRequestKind;
  days?: string | null;
}):
  | { ok: true; payload: HrSelfLeavePreviewInput }
  | { ok: false; reason: LeaveCalendarFailureReason } {
  const startOn = draft.startOn.trim();
  const endOn = draft.endOn.trim();
  if (!isValidCalendarDate(startOn)) return { ok: false, reason: 'invalid-start-date' };
  if (!isValidCalendarDate(endOn)) return { ok: false, reason: 'invalid-end-date' };
  if (endOn < startOn) return { ok: false, reason: 'end-before-start' };
  if (startOn.slice(0, 7) !== endOn.slice(0, 7)) return { ok: false, reason: 'multi-month' };

  const rawDays = draft.days?.trim() ?? '';
  if (rawDays.length > 0) {
    if (!HALF_DAY_STEP_RE.test(rawDays)) {
      return { ok: false, reason: 'invalid-days' };
    }
    const numeric = Number(rawDays);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return { ok: false, reason: 'invalid-days' };
    }
    const span = calendarSpanDays(startOn, endOn);
    if (span !== null && numeric > span) {
      return { ok: false, reason: 'days-exceed-span' };
    }
    return {
      ok: true,
      payload: {
        startOn,
        endOn,
        kind: draft.kind,
        days: rawDays,
      },
    };
  }

  return {
    ok: true,
    payload: {
      startOn,
      endOn,
      kind: draft.kind,
    },
  };
}

export function buildCalendarWindow(
  anchorDateIso: string,
  viewMode: HrTeamLeaveCalendarViewMode,
): { startOn: string; endOn: string; viewMode: HrTeamLeaveCalendarViewMode } {
  const safe = isValidCalendarDate(anchorDateIso) ? anchorDateIso.trim() : vietnamTodayDate();
  if (viewMode === 'month') {
    const ym = safe.slice(0, 7);
    return {
      startOn: `${ym}-01`,
      endOn: endOfMonthIso(ym),
      viewMode: 'month',
    };
  }
  return {
    startOn: safe,
    endOn: addUtcDays(safe, 13),
    viewMode: 'two_week',
  };
}

export function stepCalendarAnchor(
  anchorDateIso: string,
  viewMode: HrTeamLeaveCalendarViewMode,
  delta: -1 | 1,
): string {
  const safe = isValidCalendarDate(anchorDateIso) ? anchorDateIso.trim() : vietnamTodayDate();
  if (viewMode === 'month') {
    return `${stepYearMonth(safe.slice(0, 7), delta)}-01`;
  }
  return addUtcDays(safe, delta * 14);
}

export function buildTeamLeaveCalendarReadInput(params: {
  startOn: string;
  endOn: string;
  viewMode?: HrTeamLeaveCalendarViewMode;
  legalEntityId?: string | null;
  departmentId?: string | null;
  workLocationId?: string | null;
  includePending?: boolean;
}):
  | { ok: true; payload: HrTeamLeaveCalendarReadInput }
  | { ok: false; reason: LeaveCalendarFailureReason } {
  const startOn = params.startOn.trim();
  const endOn = params.endOn.trim();
  const span = calendarSpanDays(startOn, endOn);
  if (span === null || span > HR_LEAVE_CALENDAR_MAX_SPAN_DAYS) {
    return { ok: false, reason: 'invalid-range' };
  }
  const legalEntityId = cleanOptionalId(params.legalEntityId);
  const departmentId = cleanOptionalId(params.departmentId);
  const workLocationId = cleanOptionalId(params.workLocationId);
  return {
    ok: true,
    payload: {
      startOn,
      endOn,
      viewMode: params.viewMode === 'month' ? 'month' : 'two_week',
      ...(legalEntityId ? { legalEntityId } : {}),
      ...(departmentId ? { departmentId } : {}),
      ...(workLocationId ? { workLocationId } : {}),
      includePending: params.includePending ?? true,
    },
  };
}

export function buildTeamLeaveCalendarAiStatusInput(params?: {
  legalEntityId?: string | null;
  departmentId?: string | null;
  workLocationId?: string | null;
}): HrTeamLeaveCalendarAiStatusInput {
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const departmentId = cleanOptionalId(params?.departmentId);
  const workLocationId = cleanOptionalId(params?.workLocationId);
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(departmentId ? { departmentId } : {}),
    ...(workLocationId ? { workLocationId } : {}),
  };
}

export function buildTeamLeaveCalendarBriefInput(params: {
  startOn: string;
  endOn: string;
  legalEntityId?: string | null;
  departmentId?: string | null;
  workLocationId?: string | null;
  lang: Locale;
  checksOnly?: boolean;
  withAi?: boolean;
}):
  | { ok: true; payload: HrTeamLeaveCalendarBriefInput }
  | { ok: false; reason: LeaveCalendarFailureReason } {
  const startOn = params.startOn.trim();
  const endOn = params.endOn.trim();
  const span = calendarSpanDays(startOn, endOn);
  if (span === null || span > HR_LEAVE_CALENDAR_MAX_SPAN_DAYS) {
    return { ok: false, reason: 'invalid-range' };
  }
  const legalEntityId = cleanOptionalId(params.legalEntityId);
  const departmentId = cleanOptionalId(params.departmentId);
  const workLocationId = cleanOptionalId(params.workLocationId);
  const lang: Locale = params.lang === 'en' ? 'en' : 'vi';
  return {
    ok: true,
    payload: {
      startOn,
      endOn,
      ...(legalEntityId ? { legalEntityId } : {}),
      ...(departmentId ? { departmentId } : {}),
      ...(workLocationId ? { workLocationId } : {}),
      lang,
      ...(params.checksOnly !== undefined ? { checksOnly: params.checksOnly } : {}),
      ...(params.withAi !== undefined ? { withAi: params.withAi } : {}),
    },
  };
}

/**
 * Defense-in-depth peer privacy projection: when `viewerCapability === 'staff_peer'`,
 * guarantees leave kind, reason, approval controls, and coverage overlap details are never
 * exposed to peers while preserving own pending cancel capability.
 */
export function projectCalendarEntryForDisplay(
  entry: HrTeamLeaveCalendarEntry,
  viewerCapability: HrTeamLeaveCalendarCapability,
): HrTeamLeaveCalendarEntry {
  if (viewerCapability !== 'staff_peer') {
    return entry;
  }
  return {
    ...entry,
    kind: null,
    reason: null,
    canAct: false,
    canApprove: false,
    canReject: false,
    canCancel: entry.isSelf && entry.canCancel,
    approvalStage: null,
    isSelfBlocked: false,
    coverageBeforePct: null,
    coverageAfterPct: null,
    teammateOverlaps: [],
  };
}

export function isManagerCalendarCapability(
  capability: HrTeamLeaveCalendarCapability | null | undefined,
): boolean {
  return capability === 'l1_manager' || capability === 'hr_admin';
}

export function isCleanPendingCalendarEntry(entry: HrTeamLeaveCalendarEntry): boolean {
  return (
    entry.source === 'leave' &&
    (entry.status === 'pending_l1' || entry.status === 'pending_final') &&
    entry.canApprove &&
    !entry.isSelfBlocked &&
    entry.teammateOverlaps.length === 0 &&
    (entry.coverageAfterPct === null || entry.coverageAfterPct >= 70)
  );
}

export function selectCleanPendingCalendarEntries(
  entries: readonly HrTeamLeaveCalendarEntry[],
): {
  cleanItems: HrTeamLeaveCalendarEntry[];
  totalCleanCount: number;
  remainingAboveLimitCount: number;
} {
  const candidates = entries.filter(isCleanPendingCalendarEntry);
  // Exclude mutually overlapping pending entries in the same department (or same entity when
  // unassigned) so batch-approving multiple clean entries together cannot push coverage below 70%.
  const allClean = candidates.filter(
    (entry) =>
      !candidates.some(
        (other) =>
          other.id !== entry.id &&
          (entry.departmentId !== null
            ? other.departmentId === entry.departmentId
            : other.departmentId === null && other.legalEntityId === entry.legalEntityId) &&
          entry.startOn <= other.endOn &&
          other.startOn <= entry.endOn,
      ),
  );
  const capped = allClean.slice(0, HR_LEAVE_CALENDAR_BATCH_MAX);
  return {
    cleanItems: capped,
    totalCleanCount: allClean.length,
    remainingAboveLimitCount: Math.max(0, allClean.length - capped.length),
  };
}

export function buildCalendarSingleDecisionInput(params: {
  entry: HrTeamLeaveCalendarEntry;
  decision: 'approve' | 'reject';
  note?: string | null;
}):
  | {
      ok: true;
      stage: 'l1' | 'final' | 'reject';
      payload: { requestId: string; note?: string };
    }
  | { ok: false; reason: LeaveCalendarFailureReason } {
  const { entry, decision } = params;
  if (entry.source !== 'leave') return { ok: false, reason: 'not-actionable' };
  if (entry.isSelfBlocked) return { ok: false, reason: 'self-blocked' };
  if (decision === 'approve' && !entry.canApprove) return { ok: false, reason: 'not-actionable' };
  if (decision === 'reject' && !entry.canReject) return { ok: false, reason: 'not-actionable' };

  const note = cleanOptionalNote(params.note);
  if (note && (note.length > HR_LEAVE_CALENDAR_NOTE_MAX || note.includes('\u0000'))) {
    return { ok: false, reason: 'note-invalid' };
  }

  const stage: 'l1' | 'final' | 'reject' =
    decision === 'reject'
      ? 'reject'
      : entry.approvalStage === 'final'
        ? 'final'
        : 'l1';

  return {
    ok: true,
    stage,
    payload: {
      requestId: entry.id,
      ...(note ? { note } : {}),
    },
  };
}

export function buildCalendarBatchApproveInput(params: {
  entries: readonly HrTeamLeaveCalendarEntry[];
  note?: string | null;
}):
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['approvals']['batchDecide']>[0];
      count: number;
    }
  | { ok: false; reason: LeaveCalendarFailureReason } {
  const { cleanItems } = selectCleanPendingCalendarEntries(params.entries);
  if (cleanItems.length === 0) {
    return { ok: false, reason: 'empty-batch' };
  }
  const note = cleanOptionalNote(params.note);
  if (note && (note.length > HR_LEAVE_CALENDAR_BATCH_NOTE_MAX || note.includes('\u0000'))) {
    return { ok: false, reason: 'note-invalid' };
  }
  return {
    ok: true,
    count: cleanItems.length,
    payload: {
      items: cleanItems.map((entry) => ({
        kind: 'leave_request' as const,
        id: entry.id,
      })),
      decision: 'approve',
      ...(note ? { note } : {}),
    },
  };
}

export function classifyLeaveCalendarError(error: unknown): {
  reason: LeaveCalendarFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'HR_SELF_APPROVAL_BLOCKED') {
    return { reason: 'self-blocked', code, status, message };
  }
  return classifyLeaveOtError(error);
}

export function leaveCalendarFailureMessageKey(reason: LeaveCalendarFailureReason): MessageKey {
  switch (reason) {
    case 'invalid-range':
      return 'hr.leaveCalendar.error.invalidRange';
    case 'rate-limited':
      return 'hr.leaveCalendar.error.rateLimited';
    case 'self-blocked':
      return 'hr.leaveCalendar.card.selfBlocked';
    case 'not-actionable':
    case 'empty-batch':
      return 'hr.leaveCalendar.error.generic';
    default:
      return leaveOtFailureMessageKey(reason);
  }
}

export function coverageRiskBadgeTone(
  riskLevel: HrSelfLeaveTeamOverlap['riskLevel'],
): 'success' | 'warn' | 'danger' {
  if (riskLevel === 'risk') return 'danger';
  if (riskLevel === 'watch') return 'warn';
  return 'success';
}

export function coverageRiskLabelKey(riskLevel: HrSelfLeaveTeamOverlap['riskLevel']): MessageKey {
  switch (riskLevel) {
    case 'normal':
      return 'hr.leaveCalendar.preview.risk.normal';
    case 'watch':
      return 'hr.leaveCalendar.preview.risk.watch';
    case 'risk':
      return 'hr.leaveCalendar.preview.risk.risk';
  }
}

export function payrollImpactNoteMessageKey(noteCode: HrLeavePayrollImpactNoteCode): MessageKey {
  switch (noteCode) {
    case 'paid_leave_no_deduction':
      return 'hr.leaveCalendar.preview.payroll.paid_leave_no_deduction';
    case 'unpaid_prorata_estimated':
      return 'hr.leaveCalendar.preview.payroll.unpaid_prorata_estimated';
    case 'unpaid_no_prior_payslip':
      return 'hr.leaveCalendar.preview.payroll.unpaid_no_prior_payslip';
    case 'vn_bhxh_social_insurance_fund':
      return 'hr.leaveCalendar.preview.payroll.vn_bhxh_social_insurance_fund';
    case 'global_statutory_or_unpaid_policy':
      return 'hr.leaveCalendar.preview.payroll.global_statutory_or_unpaid_policy';
  }
}

export function leaveCalendarCheckMessageKey(code: HrLeaveCalendarCheckCode): MessageKey {
  switch (code) {
    case 'leave_department_coverage_drop':
      return 'hr.leaveCalendar.ly.check.leave_department_coverage_drop';
    case 'leave_pending_sla_overdue':
      return 'hr.leaveCalendar.ly.check.leave_pending_sla_overdue';
    case 'leave_balance_or_carryover_risk':
      return 'hr.leaveCalendar.ly.check.leave_balance_or_carryover_risk';
    case 'leave_vn_global_pack_guard':
      return 'hr.leaveCalendar.ly.check.leave_vn_global_pack_guard';
  }
}

export function leaveCalendarCheckSeverityTone(
  severity: HrLeaveCalendarCheckSeverity,
): 'info' | 'warn' | 'danger' {
  if (severity === 'block') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function leaveCalendarCheckSeverityMessageKey(
  severity: HrLeaveCalendarCheckSeverity,
): MessageKey {
  switch (severity) {
    case 'info':
      return 'hr.leaveCalendar.ly.severity.info';
    case 'warn':
      return 'hr.leaveCalendar.ly.severity.warn';
    case 'block':
      return 'hr.leaveCalendar.ly.severity.block';
  }
}

export function leaveCalendarAiModeMessageKey(mode: HrLeaveCalendarAiMode): MessageKey {
  switch (mode) {
    case 'used':
      return 'hr.leaveCalendar.ly.mode.used';
    case 'off':
      return 'hr.leaveCalendar.ly.mode.off';
    case 'over_budget':
      return 'hr.leaveCalendar.ly.mode.over_budget';
    case 'rate_limited':
      return 'hr.leaveCalendar.ly.mode.rate_limited';
    case 'refused':
      return 'hr.leaveCalendar.ly.mode.refused';
    case 'unavailable':
      return 'hr.leaveCalendar.ly.mode.unavailable';
    case 'not_requested':
      return 'hr.leaveCalendar.ly.mode.not_requested';
  }
}

export function leaveCalendarAiModeTone(mode: HrLeaveCalendarAiMode): 'success' | 'warn' | 'info' {
  if (mode === 'used') return 'success';
  if (mode === 'over_budget' || mode === 'rate_limited' || mode === 'unavailable') return 'warn';
  return 'info';
}

export function shouldBumpCalendarEpochForPurgeTrigger(
  trigger: LeaveCalendarCachePurgeTrigger,
): boolean {
  return (
    trigger === 'lock' ||
    trigger === 'tab-leave' ||
    trigger === 'app-background' ||
    trigger === 'org-switch' ||
    trigger === 'session-inactive'
  );
}
