// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, week navigation helpers, Art. 109 rest/overlap reason mapping,
// 1-step shift swap validation, and query key builders for mobile HR Shifts (issue #9618).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  classifyHrActionError,
  formatShiftMinute,
  hrFailureMessageKey,
  shiftWeekStartDate,
  vietnamTodayDate,
  type HrActionFailureReason,
  type HrSelfProfile,
  type HrSelfShiftsResult,
} from './model.ts';

export type { HrSelfShiftsResult };
export type HrShiftAssignmentView = HrSelfShiftsResult['assignments'][number];
export type HrShiftSwapPeerOption = HrSelfShiftsResult['peerCandidates'][number];
export type HrShiftSwapView = HrSelfShiftsResult['swaps'][number];
export type HrShiftSwapStatus = HrShiftSwapView['status'];

export type HrSelfShiftOpenSlotListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['shifts']['openSlots']['list']>
>;
export type HrSelfShiftOpenSlotView = HrSelfShiftOpenSlotListResult['slots'][number];
export type HrShiftOpenSlotStatus = HrSelfShiftOpenSlotView['status'];
export type HrShiftOpenClaimStatus = NonNullable<HrSelfShiftOpenSlotView['claimStatus']>;
export type HrShiftOpenIneligibleReason = NonNullable<HrSelfShiftOpenSlotView['ineligibleReason']>;
export type HrSelfShiftOpenClaimResult = Awaited<
  ReturnType<LudyClient['hr']['self']['shifts']['openClaims']['submit']>
>;
export type HrShiftOtCapWarning = NonNullable<HrSelfShiftOpenSlotView['otCapWarnings']>[number];
export type HrShiftOtCapWarningCode = HrShiftOtCapWarning['code'];

export const HR_OT_CAP_WARNING_CODES: readonly HrShiftOtCapWarningCode[] = [
  'daily_combined_12h_exceeded',
  'monthly_ot_near_cap',
  'monthly_ot_exceeded',
  'annual_ot_near_cap',
  'annual_ot_exceeded',
];

export const OPEN_SLOT_BRANCH_FILTERS = ['all', 'home', 'cross_branch'] as const;
export type OpenSlotBranchFilter = (typeof OPEN_SLOT_BRANCH_FILTERS)[number];

export interface AdjacentShortRestConflict {
  gapMinutes: number;
  gapHours: string;
  conflictingShiftCode: string;
  conflictingShiftName: string;
  conflictingWorkDate: string;
}

export const HR_SHIFT_OPEN_NOTE_MAX = 500;
export const HR_SHIFT_SWAP_REASON_MAX = 1000;
export const HR_SHIFT_MIN_REST_HOURS = 12;

export const HR_SHIFT_OPEN_INELIGIBLE_REASONS: readonly HrShiftOpenIneligibleReason[] = [
  'already_assigned',
  'approved_leave',
  'approved_trip',
  'public_holiday',
  'short_rest',
  'already_claimed',
  'slot_unavailable',
  'cross_branch_disallowed',
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
export const MIN_WEEK_START = '2020-01-06';
export const MAX_WEEK_START = '2100-12-27';

export type ShiftsFailureReason =
  | HrActionFailureReason
  | 'assignment-required'
  | 'peer-required'
  | 'same-employee'
  | 'identical-shift'
  | 'duplicate-pending-swap'
  | 'swap-not-pending'
  | 'swap-reason-too-long'
  | 'claim-ineligible'
  | 'claim-duplicate'
  | 'slot-not-open'
  | 'claim-not-pending'
  | 'claim-note-too-long'
  | 'template-archived';

export function hrShiftsScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'shifts', string, string] {
  return ['hr', 'shifts', serverUrl, orgSlug] as const;
}

export function hrShiftsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  weekStart: string,
): readonly ['hr', 'shifts', string, string, string, string] {
  return ['hr', 'shifts', serverUrl, orgSlug, userId ?? '', weekStart] as const;
}

export function hrShiftOpenSlotsScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'shift-open-slots', string, string] {
  return ['hr', 'shift-open-slots', serverUrl, orgSlug] as const;
}

export function hrShiftOpenSlotsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  weekStart: string,
): readonly ['hr', 'shift-open-slots', string, string, string, string] {
  return ['hr', 'shift-open-slots', serverUrl, orgSlug, userId ?? '', weekStart] as const;
}

export function isValidShiftDate(value: string): boolean {
  const trimmed = value.trim();
  if (!DATE_RE.test(trimmed) || trimmed < '0001-01-01') return false;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(trimmed);
}

export function currentVietnamWeekStart(now: Date = new Date()): string {
  return shiftWeekStartDate(vietnamTodayDate(now));
}

export function addDaysToShiftDate(isoDate: string, deltaDays: number): string {
  const trimmed = isoDate.trim();
  if (!isValidShiftDate(trimmed)) return trimmed;
  const ms = Date.parse(`${trimmed}T00:00:00Z`) + Math.trunc(deltaDays) * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

export function stepWeekStart(weekStart: string, deltaWeeks: number): string {
  const base = isValidShiftDate(weekStart)
    ? shiftWeekStartDate(weekStart.trim())
    : currentVietnamWeekStart();
  const next = addDaysToShiftDate(base, Math.trunc(deltaWeeks) * 7);
  if (next < MIN_WEEK_START) return MIN_WEEK_START;
  if (next > MAX_WEEK_START) return MAX_WEEK_START;
  return next;
}

export function weekEndDate(weekStart: string): string {
  if (!isValidShiftDate(weekStart)) return weekStart;
  return addDaysToShiftDate(weekStart.trim(), 6);
}

export function weekdayIndexFromDate(isoDate: string): 0 | 1 | 2 | 3 | 4 | 5 | 6 | null {
  const trimmed = isoDate.trim();
  if (!isValidShiftDate(trimmed)) return null;
  const dow = new Date(`${trimmed}T00:00:00Z`).getUTCDay();
  if (dow >= 0 && dow <= 6) {
    return dow as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  }
  return null;
}

export function weekdayMessageKey(dayIndex: 0 | 1 | 2 | 3 | 4 | 5 | 6): MessageKey {
  switch (dayIndex) {
    case 0:
      return 'hr.shifts.weekday.0';
    case 1:
      return 'hr.shifts.weekday.1';
    case 2:
      return 'hr.shifts.weekday.2';
    case 3:
      return 'hr.shifts.weekday.3';
    case 4:
      return 'hr.shifts.weekday.4';
    case 5:
      return 'hr.shifts.weekday.5';
    case 6:
      return 'hr.shifts.weekday.6';
  }
}

export function formatShiftTimeRange(
  startMinute: number,
  endMinute: number,
  crossesMidnight: boolean,
): string {
  const startText = formatShiftMinute(startMinute);
  const endText = formatShiftMinute(endMinute);
  return crossesMidnight ? `${startText} - ${endText} (+1)` : `${startText} - ${endText}`;
}

export function filterPublishedAssignments(
  assignments: readonly HrShiftAssignmentView[],
): HrShiftAssignmentView[] {
  return assignments
    .filter((item) => item.publishStatus === 'published')
    .sort((a, b) => {
      if (a.workDate !== b.workDate) return a.workDate.localeCompare(b.workDate);
      if (a.startMinute !== b.startMinute) return a.startMinute - b.startMinute;
      return a.shiftCode.localeCompare(b.shiftCode);
    });
}

export function filterEligibleSwapPeers(
  peers: readonly HrShiftSwapPeerOption[],
  selfEmployeeId: string | null | undefined,
): HrShiftSwapPeerOption[] {
  const selfId = selfEmployeeId?.trim() ?? '';
  if (!selfId) return [...peers];
  return peers.filter((peer) => peer.id !== selfId);
}

export function hasActivePendingSwapForAssignment(
  swaps: readonly HrShiftSwapView[],
  assignmentId: string,
): boolean {
  return swaps.some(
    (swap) => swap.status === 'pending' && swap.requesterAssignmentId === assignmentId,
  );
}

export function canClaimOpenSlot(
  slot: HrSelfShiftOpenSlotView,
  employeeStatus: HrSelfProfile['status'] | null,
): boolean {
  return (
    employeeStatus === 'active' &&
    slot.eligible === true &&
    slot.status === 'open' &&
    slot.remainingSlots > 0 &&
    slot.claimStatus !== 'pending' &&
    slot.claimStatus !== 'approved'
  );
}

export function canCancelOpenClaim(slot: HrSelfShiftOpenSlotView): boolean {
  return Boolean(slot.claimId && slot.claimStatus === 'pending');
}

export function canCancelShiftSwap(
  swap: HrShiftSwapView,
  selfEmployeeId: string | null | undefined,
): boolean {
  const selfId = selfEmployeeId?.trim() ?? '';
  return swap.status === 'pending' && selfId.length > 0 && swap.requesterEmployeeId === selfId;
}

export function openSlotIneligibleMessageKey(reason: HrShiftOpenIneligibleReason): MessageKey {
  switch (reason) {
    case 'short_rest':
      return 'hr.shifts.open.ineligible.short_rest';
    case 'already_assigned':
      return 'hr.shifts.open.ineligible.already_assigned';
    case 'approved_leave':
      return 'hr.shifts.open.ineligible.approved_leave';
    case 'approved_trip':
      return 'hr.shifts.open.ineligible.approved_trip';
    case 'public_holiday':
      return 'hr.shifts.open.ineligible.public_holiday';
    case 'already_claimed':
      return 'hr.shifts.open.ineligible.already_claimed';
    case 'slot_unavailable':
      return 'hr.shifts.open.ineligible.slot_unavailable';
    case 'cross_branch_disallowed':
      return 'hr.shifts.open.ineligible.cross_branch_disallowed';
  }
}

export function openSlotIneligibleTone(
  reason: HrShiftOpenIneligibleReason,
): 'danger' | 'warn' | 'info' {
  if (reason === 'short_rest') return 'danger';
  if (reason === 'already_claimed' || reason === 'slot_unavailable') return 'info';
  return 'warn';
}

export function openSlotStatusMessageKey(status: HrShiftOpenSlotStatus): MessageKey {
  switch (status) {
    case 'open':
      return 'hr.shifts.open.slotStatus.open';
    case 'filled':
      return 'hr.shifts.open.slotStatus.filled';
    case 'closed':
      return 'hr.shifts.open.slotStatus.closed';
    case 'cancelled':
      return 'hr.shifts.open.slotStatus.cancelled';
  }
}

export function openSlotStatusBadgeTone(
  status: HrShiftOpenSlotStatus,
): 'success' | 'info' | 'warn' | 'danger' {
  if (status === 'open') return 'success';
  if (status === 'filled') return 'info';
  if (status === 'closed') return 'warn';
  return 'danger';
}

export function openClaimStatusMessageKey(status: HrShiftOpenClaimStatus): MessageKey {
  switch (status) {
    case 'pending':
      return 'hr.shifts.open.claimStatus.pending';
    case 'approved':
      return 'hr.shifts.open.claimStatus.approved';
    case 'rejected':
      return 'hr.shifts.open.claimStatus.rejected';
    case 'cancelled':
      return 'hr.shifts.open.claimStatus.cancelled';
  }
}

export function openClaimStatusBadgeTone(
  status: HrShiftOpenClaimStatus,
): 'success' | 'info' | 'warn' | 'danger' {
  if (status === 'approved') return 'success';
  if (status === 'pending') return 'warn';
  if (status === 'rejected') return 'danger';
  return 'info';
}

export function swapStatusMessageKey(status: HrShiftSwapStatus): MessageKey {
  switch (status) {
    case 'pending':
      return 'hr.shifts.swap.status.pending';
    case 'approved':
      return 'hr.shifts.swap.status.approved';
    case 'rejected':
      return 'hr.shifts.swap.status.rejected';
    case 'cancelled':
      return 'hr.shifts.swap.status.cancelled';
  }
}

export function swapStatusBadgeTone(
  status: HrShiftSwapStatus,
): 'success' | 'info' | 'warn' | 'danger' {
  if (status === 'approved') return 'success';
  if (status === 'pending') return 'warn';
  if (status === 'rejected') return 'danger';
  return 'info';
}

export function formatShiftBranchBadge(item: {
  workLocationCode?: string | null;
  workLocationName?: string | null;
}): string | null {
  const code = item.workLocationCode?.trim() ?? '';
  const name = item.workLocationName?.trim() ?? '';
  if (!code && !name) return null;
  if (code && name && code.toLowerCase() !== name.toLowerCase()) {
    return `${code} · ${name}`;
  }
  return name || code;
}

export function resolveSwapBranchBadge(
  swap: Pick<HrShiftSwapView, 'requesterAssignmentId' | 'targetAssignmentId'>,
  assignments: readonly HrShiftAssignmentView[],
): string | null {
  const primary = assignments.find((item) => item.id === swap.requesterAssignmentId);
  if (primary) {
    const badge = formatShiftBranchBadge(primary);
    if (badge) return badge;
  }
  if (swap.targetAssignmentId) {
    const fallback = assignments.find((item) => item.id === swap.targetAssignmentId);
    if (fallback) return formatShiftBranchBadge(fallback);
  }
  return null;
}

export function hasMultiBranchOpenSlots(slots: readonly HrSelfShiftOpenSlotView[]): boolean {
  const distinctLocations = new Set<string>();
  for (const slot of slots) {
    if (slot.isCrossBranch === true) return true;
    const key =
      slot.workLocationId?.trim() ||
      slot.workLocationCode?.trim() ||
      slot.workLocationName?.trim() ||
      '';
    if (key.length > 0) {
      distinctLocations.add(key);
      if (distinctLocations.size > 1) return true;
    }
  }
  return false;
}

export function countOpenSlotsByBranchFilter(
  slots: readonly HrSelfShiftOpenSlotView[],
): Record<OpenSlotBranchFilter, number> {
  let crossBranch = 0;
  let home = 0;
  for (const slot of slots) {
    if (slot.isCrossBranch === true) crossBranch += 1;
    else home += 1;
  }
  return {
    all: slots.length,
    home,
    cross_branch: crossBranch,
  };
}

export function filterOpenSlotsByBranch(
  slots: readonly HrSelfShiftOpenSlotView[],
  filter: OpenSlotBranchFilter,
): HrSelfShiftOpenSlotView[] {
  if (filter === 'all') return [...slots];
  if (filter === 'cross_branch') {
    return slots.filter((slot) => slot.isCrossBranch === true);
  }
  return slots.filter((slot) => slot.isCrossBranch !== true);
}

function shiftIntervalMinutes(shift: {
  workDate: string;
  startMinute: number;
  endMinute: number;
  crossesMidnight: boolean;
}): { start: number; end: number } | null {
  if (!isValidShiftDate(shift.workDate)) return null;
  if (!Number.isFinite(shift.startMinute) || !Number.isFinite(shift.endMinute)) return null;
  const parsedMs = Date.parse(`${shift.workDate.trim()}T00:00:00Z`);
  if (!Number.isFinite(parsedMs)) return null;
  const dayIndex = Math.trunc(parsedMs / DAY_MS);
  const start = dayIndex * 1440 + Math.trunc(shift.startMinute);
  const duration = shift.crossesMidnight
    ? 1440 - Math.trunc(shift.startMinute) + Math.trunc(shift.endMinute)
    : Math.trunc(shift.endMinute) - Math.trunc(shift.startMinute);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  return { start, end: start + duration };
}

function formatRestGapHours(gapMinutes: number): string {
  const safeMin = Math.max(0, Math.trunc(gapMinutes));
  const tenths = Math.floor((safeMin * 10) / 60);
  const whole = Math.floor(tenths / 10);
  const rem = tenths % 10;
  return rem === 0 ? String(whole) : `${whole}.${rem}`;
}

export function detectAdjacentShortRestConflict(
  candidate: {
    workDate: string;
    startMinute: number;
    endMinute: number;
    crossesMidnight: boolean;
    excludeAssignmentId?: string;
  },
  assignments: readonly HrShiftAssignmentView[],
): AdjacentShortRestConflict | null {
  const targetWindow = shiftIntervalMinutes(candidate);
  if (!targetWindow) return null;

  const minRestMinutes = HR_SHIFT_MIN_REST_HOURS * 60;
  let worst: AdjacentShortRestConflict | null = null;

  for (const existing of assignments) {
    if (existing.publishStatus !== 'published') continue;
    if (candidate.excludeAssignmentId && existing.id === candidate.excludeAssignmentId) continue;

    const existingWindow = shiftIntervalMinutes(existing);
    if (!existingWindow) continue;

    let gapMinutes: number | null = null;
    if (targetWindow.start >= existingWindow.end) {
      gapMinutes = targetWindow.start - existingWindow.end;
    } else if (existingWindow.start >= targetWindow.end) {
      gapMinutes = existingWindow.start - targetWindow.end;
    } else {
      // Overlapping shifts also violate Art. 109 rest gap (0 minutes rest).
      gapMinutes = 0;
    }

    if (gapMinutes < minRestMinutes) {
      if (!worst || gapMinutes < worst.gapMinutes) {
        worst = {
          gapMinutes,
          gapHours: formatRestGapHours(gapMinutes),
          conflictingShiftCode: existing.shiftCode,
          conflictingShiftName: existing.shiftName,
          conflictingWorkDate: existing.workDate,
        };
      }
    }
  }

  return worst;
}

export function otCapWarningMessageKey(code: HrShiftOtCapWarningCode): MessageKey {
  switch (code) {
    case 'daily_combined_12h_exceeded':
      return 'hr.shifts.warnings.ot.daily_combined_12h_exceeded';
    case 'monthly_ot_near_cap':
      return 'hr.shifts.warnings.ot.monthly_ot_near_cap';
    case 'monthly_ot_exceeded':
      return 'hr.shifts.warnings.ot.monthly_ot_exceeded';
    case 'annual_ot_near_cap':
      return 'hr.shifts.warnings.ot.annual_ot_near_cap';
    case 'annual_ot_exceeded':
      return 'hr.shifts.warnings.ot.annual_ot_exceeded';
  }
}

export function otCapWarningTone(severity: HrShiftOtCapWarning['severity']): 'danger' | 'warn' {
  return severity === 'critical' ? 'danger' : 'warn';
}

export function hasCriticalOtCapWarning(
  warnings: readonly HrShiftOtCapWarning[] | undefined,
): boolean {
  return Boolean(warnings?.some((item) => item.severity === 'critical'));
}

export function formatOtCapWarning(
  warning: HrShiftOtCapWarning,
  translate: (key: MessageKey, vars?: Record<string, string>) => string,
): string {
  const pct = String(Math.round(warning.percentOfCap));
  return translate(otCapWarningMessageKey(warning.code), {
    actual: warning.actualHours,
    limit: warning.limitHours,
    pct,
  });
}

export function buildShiftsWeekListInput(
  weekStart?: string | null,
): Parameters<LudyClient['hr']['self']['shifts']['list']>[0] {
  const clean = weekStart?.trim();
  if (clean && isValidShiftDate(clean)) {
    return { weekStart: clean };
  }
  return {};
}

export function buildOpenSlotsListInput(
  weekStart?: string | null,
  workLocationId?: string | null,
): Parameters<LudyClient['hr']['self']['shifts']['openSlots']['list']>[0] {
  const cleanWeek = weekStart?.trim();
  const cleanLoc = workLocationId?.trim();
  return {
    ...(cleanWeek && isValidShiftDate(cleanWeek) ? { weekStart: cleanWeek } : {}),
    ...(cleanLoc ? { workLocationId: cleanLoc } : {}),
  };
}

export type BuiltOpenClaimSubmitInput =
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['self']['shifts']['openClaims']['submit']>[0];
    }
  | { ok: false; reason: 'not-found' | 'claim-note-too-long' };

export function buildOpenClaimSubmitInput(params: {
  openSlotId: string;
  note?: string | null;
}): BuiltOpenClaimSubmitInput {
  const openSlotId = params.openSlotId.trim();
  if (!openSlotId) {
    return { ok: false, reason: 'not-found' };
  }
  const trimmedNote = params.note?.trim() ?? '';
  if (trimmedNote.length > HR_SHIFT_OPEN_NOTE_MAX) {
    return { ok: false, reason: 'claim-note-too-long' };
  }
  return {
    ok: true,
    payload: {
      openSlotId,
      note: trimmedNote.length > 0 ? trimmedNote : null,
    },
  };
}

export type BuiltOpenClaimCancelInput =
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['self']['shifts']['openClaims']['cancel']>[0];
    }
  | { ok: false; reason: 'not-found' };

export function buildOpenClaimCancelInput(claimId: string): BuiltOpenClaimCancelInput {
  const clean = claimId.trim();
  if (!clean) return { ok: false, reason: 'not-found' };
  return { ok: true, payload: { claimId: clean } };
}

export type BuiltShiftSwapSubmitInput =
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['self']['shifts']['swapSubmit']>[0];
    }
  | {
      ok: false;
      reason: 'assignment-required' | 'peer-required' | 'same-employee' | 'swap-reason-too-long';
    };

export function buildShiftSwapSubmitInput(params: {
  requesterAssignmentId: string;
  targetEmployeeId: string;
  selfEmployeeId?: string | null;
  reason?: string | null;
}): BuiltShiftSwapSubmitInput {
  const requesterAssignmentId = params.requesterAssignmentId.trim();
  if (!requesterAssignmentId) {
    return { ok: false, reason: 'assignment-required' };
  }
  const targetEmployeeId = params.targetEmployeeId.trim();
  if (!targetEmployeeId) {
    return { ok: false, reason: 'peer-required' };
  }
  const selfId = params.selfEmployeeId?.trim() ?? '';
  if (selfId.length > 0 && targetEmployeeId === selfId) {
    return { ok: false, reason: 'same-employee' };
  }
  const trimmedReason = params.reason?.trim() ?? '';
  if (trimmedReason.length > HR_SHIFT_SWAP_REASON_MAX) {
    return { ok: false, reason: 'swap-reason-too-long' };
  }
  return {
    ok: true,
    payload: {
      requesterAssignmentId,
      targetEmployeeId,
      reason: trimmedReason.length > 0 ? trimmedReason : null,
    },
  };
}

export type BuiltShiftSwapCancelInput =
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['self']['shifts']['swapCancel']>[0];
    }
  | { ok: false; reason: 'not-found' };

export function buildShiftSwapCancelInput(swapId: string): BuiltShiftSwapCancelInput {
  const clean = swapId.trim();
  if (!clean) return { ok: false, reason: 'not-found' };
  return { ok: true, payload: { swapId: clean } };
}

export function classifyShiftsError(error: unknown): {
  reason: ShiftsFailureReason;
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
    case 'HR_SHIFT_SWAP_SAME_EMPLOYEE':
      return { reason: 'same-employee', code, status, message };
    case 'HR_SHIFT_SWAP_IDENTICAL_SHIFT':
      return { reason: 'identical-shift', code, status, message };
    case 'HR_SHIFT_SWAP_DUPLICATE_PENDING':
      return { reason: 'duplicate-pending-swap', code, status, message };
    case 'HR_SHIFT_SWAP_NOT_PENDING':
      return { reason: 'swap-not-pending', code, status, message };
    case 'HR_SHIFT_OPEN_CLAIM_INELIGIBLE':
      return { reason: 'claim-ineligible', code, status, message };
    case 'HR_SHIFT_OPEN_CLAIM_DUPLICATE':
      return { reason: 'claim-duplicate', code, status, message };
    case 'HR_SHIFT_OPEN_SLOT_NOT_OPEN':
    case 'HR_SHIFT_OPEN_CLAIM_CAPACITY_FULL':
      return { reason: 'slot-not-open', code, status, message };
    case 'HR_SHIFT_OPEN_CLAIM_NOT_PENDING':
      return { reason: 'claim-not-pending', code, status, message };
    case 'HR_SHIFT_TEMPLATE_ARCHIVED':
      return { reason: 'template-archived', code, status, message };
    default:
      return base;
  }
}

export function shiftsFailureMessageKey(
  reason: ShiftsFailureReason,
  options?: { isMutation?: boolean },
): MessageKey {
  switch (reason) {
    case 'employee-ended':
      return 'hr.shifts.employeeEnded';
    case 'forbidden':
      return options?.isMutation ? 'hr.shifts.error.actionForbidden' : 'hr.error.viewer';
    case 'assignment-required':
      return 'hr.shifts.error.assignmentRequired';
    case 'peer-required':
      return 'hr.shifts.error.peerRequired';
    case 'same-employee':
      return 'hr.shifts.error.sameEmployee';
    case 'identical-shift':
      return 'hr.shifts.error.identicalShift';
    case 'duplicate-pending-swap':
      return 'hr.shifts.error.duplicatePendingSwap';
    case 'swap-not-pending':
      return 'hr.shifts.error.swapNotPending';
    case 'swap-reason-too-long':
      return 'hr.shifts.error.swapReasonTooLong';
    case 'claim-ineligible':
      return 'hr.shifts.error.claimIneligible';
    case 'claim-duplicate':
      return 'hr.shifts.error.claimDuplicate';
    case 'slot-not-open':
      return 'hr.shifts.error.slotNotOpen';
    case 'claim-not-pending':
      return 'hr.shifts.error.claimNotPending';
    case 'claim-note-too-long':
      return 'hr.shifts.error.claimNoteTooLong';
    case 'template-archived':
      return 'hr.shifts.error.templateArchived';
    default:
      return hrFailureMessageKey(reason);
  }
}
