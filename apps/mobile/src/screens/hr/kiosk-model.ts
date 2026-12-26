// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, input builders, query keys, masking helpers, and domain error classification
// for Stage 38B-4 mobile rotating QR check-in, self kiosk PIN, and offline punch approval (#10097).
// Strictly salary-free: zero wage, salary, VND, or labor cost types or helpers.

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import { isRotatingQrToken } from '../../platform/qr-scanner.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  classifyHrActionError,
  hrFailureMessageKey,
  type HrActionFailureReason,
} from './model.ts';

export type HrSelfKioskPinStatusResult = Awaited<
  ReturnType<LudyClient['hr']['self']['kiosk']['pin']['status']>
>;
export type HrSelfKioskPinSetInput = Parameters<
  LudyClient['hr']['self']['kiosk']['pin']['set']
>[0];
export type HrSelfKioskPinSetResult = Awaited<
  ReturnType<LudyClient['hr']['self']['kiosk']['pin']['set']>
>;

export type HrKioskOfflinePunchListInput = Parameters<
  LudyClient['hr']['kiosk']['offlinePunch']['list']
>[0];
export type HrKioskOfflinePunchListResult = Awaited<
  ReturnType<LudyClient['hr']['kiosk']['offlinePunch']['list']>
>;
export type HrKioskOfflinePunchItem = HrKioskOfflinePunchListResult['items'][number];
export type HrKioskOfflinePunchDecideInput = Parameters<
  LudyClient['hr']['kiosk']['offlinePunch']['decide']
>[0];
export type HrKioskOfflinePunchDecideResult = Awaited<
  ReturnType<LudyClient['hr']['kiosk']['offlinePunch']['decide']>
>;

export const HR_KIOSK_PIN_RE = /^\d{4,6}$/;
export const HR_KIOSK_CODE_RE = /^[A-Za-z0-9_-]{2,24}$/;
export const HR_KIOSK_OFFLINE_DECIDE_MAX = 100;
export const HR_KIOSK_OFFLINE_OFFSET_MAX = 10_000;
export const HR_KIOSK_REVIEW_NOTE_MAX = 500;

export function hrSelfKioskPinStatusScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'self-kiosk-pin-status', string, string] {
  return ['hr', 'self-kiosk-pin-status', serverUrl, orgSlug] as const;
}

export function hrSelfKioskPinStatusQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
): readonly ['hr', 'self-kiosk-pin-status', string, string, string] {
  return ['hr', 'self-kiosk-pin-status', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrKioskOfflinePunchScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'kiosk-offline-punches', string, string] {
  return ['hr', 'kiosk-offline-punches', serverUrl, orgSlug] as const;
}

export function hrKioskOfflinePunchQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  workLocationId?: string | null,
): readonly ['hr', 'kiosk-offline-punches', string, string, string, string] {
  return [
    'hr',
    'kiosk-offline-punches',
    serverUrl,
    orgSlug,
    userId ?? '',
    workLocationId ?? '',
  ] as const;
}

/**
 * Resolves rotating-QR vs wrong-branch checkout vs legacy static QR attendance error copy.
 * Checks structured error `code` and `subcode` (`HR_ATTENDANCE_QR_WRONG_BRANCH`) first,
 * keeping message-text fallback only for older servers that omit `details.subcode`.
 */
export function resolveAttendanceQrErrorMessageKey(
  failure: {
    reason: HrActionFailureReason;
    code?: string | null;
    subcode?: string | null;
    message?: string | null;
  },
  submittedToken: string | null | undefined,
  phase: 'checkin' | 'checkout',
): MessageKey {
  if (
    failure.code === 'HR_ATTENDANCE_QR_WRONG_BRANCH' ||
    failure.subcode === 'HR_ATTENDANCE_QR_WRONG_BRANCH'
  ) {
    return 'hr.kiosk.qr.error.wrongBranchCheckOut';
  }
  if (failure.reason === 'qr-invalid') {
    const msg = (failure.message ?? '').toLowerCase();
    if (
      phase === 'checkout' &&
      (msg.includes('chi nhánh') || msg.includes('branch') || msg.includes('check-in'))
    ) {
      return 'hr.kiosk.qr.error.wrongBranchCheckOut';
    }
    if (isRotatingQrToken(submittedToken)) {
      return 'hr.kiosk.qr.error.expiredRotating';
    }
  }
  return hrFailureMessageKey(failure.reason);
}

/**
 * Toggles the optional check-out QR panel cleanly: collapsing always clears any scanned/typed
 * check-out QR token so submitting check-out never silently attaches or hides a stale token.
 */
export function toggleCheckOutQrPanelState(state: {
  open: boolean;
  token: string;
}): { open: boolean; token: string; clearedToken: boolean } {
  if (state.open) {
    const hadToken = state.token.trim().length > 0;
    return { open: false, token: '', clearedToken: hadToken };
  }
  return { open: true, token: state.token, clearedToken: false };
}

/**
 * Only auth and module-disabled failures from the optional Kiosk PIN card should escalate
 * to the parent HR workspace. A `forbidden` or `not-linked` response hides the card locally
 * so employees without kiosk-PIN access can still use attendance check-in/check-out.
 */
export function shouldEscalateKioskPinScopeFailure(
  reason: KioskPinFailureReason,
): reason is 'module-disabled' | 'auth' {
  return reason === 'module-disabled' || reason === 'auth';
}

export type KioskPinFailureReason =
  | HrActionFailureReason
  | 'invalid-pin'
  | 'pin-mismatch'
  | 'code-taken'
  | 'code-invalid'
  | 'pin-save-failed';

export function classifyKioskPinError(error: unknown): {
  reason: KioskPinFailureReason;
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
    case 'HR_KIOSK_CODE_TAKEN':
      return { reason: 'code-taken', code, status, message };
    case 'HR_KIOSK_CODE_INVALID':
      return { reason: 'code-invalid', code, status, message };
    case 'HR_KIOSK_PIN_SAVE_FAILED':
      return { reason: 'pin-save-failed', code, status, message };
    default:
      return base;
  }
}

export function kioskPinFailureMessageKey(reason: KioskPinFailureReason): MessageKey {
  switch (reason) {
    case 'invalid-pin':
      return 'hr.kiosk.pin.error.invalidPin';
    case 'pin-mismatch':
      return 'hr.kiosk.pin.error.pinMismatch';
    case 'code-taken':
      return 'hr.kiosk.pin.error.codeTaken';
    case 'code-invalid':
      return 'hr.kiosk.pin.error.codeInvalid';
    case 'pin-save-failed':
      return 'hr.kiosk.pin.error.saveFailed';
    default:
      return hrFailureMessageKey(reason);
  }
}

export interface SelfKioskPinDraft {
  pin: string;
  confirmPin: string;
  kioskCode?: string | null;
}

export type BuiltSelfKioskPinSetInput =
  | { ok: true; payload: HrSelfKioskPinSetInput }
  | { ok: false; reason: 'invalid-pin' | 'pin-mismatch' | 'code-invalid' };

/**
 * Validates employee self Kiosk PIN input in memory only. Never includes raw PIN in error objects.
 */
export function buildSelfKioskPinSetInput(
  draft: SelfKioskPinDraft,
): BuiltSelfKioskPinSetInput {
  const cleanPin = draft.pin.trim();
  const cleanConfirm = draft.confirmPin.trim();
  if (!HR_KIOSK_PIN_RE.test(cleanPin)) {
    return { ok: false, reason: 'invalid-pin' };
  }
  if (cleanPin !== cleanConfirm) {
    return { ok: false, reason: 'pin-mismatch' };
  }
  const rawCode = draft.kioskCode?.trim();
  if (rawCode && rawCode.length > 0) {
    if (!HR_KIOSK_CODE_RE.test(rawCode)) {
      return { ok: false, reason: 'code-invalid' };
    }
    return {
      ok: true,
      payload: {
        pin: cleanPin,
        kioskCode: rawCode.toUpperCase(),
      },
    };
  }
  return {
    ok: true,
    payload: { pin: cleanPin },
  };
}

export type OfflinePunchFailureReason =
  | HrActionFailureReason
  | 'timesheet-locked'
  | 'payroll-locked'
  | 'self-approval'
  | 'employee-erased'
  | 'offline-punch-not-found'
  | 'note-too-long'
  | 'no-selection'
  | 'too-many-selected';

export function classifyOfflinePunchError(error: unknown): {
  reason: OfflinePunchFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const { code, status, message } = readErrorCodeAndStatus(error);
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled'
  ) {
    return base;
  }

  switch (code) {
    case 'HR_KIOSK_TIMESHEET_LOCKED':
      return { reason: 'timesheet-locked', code, status, message };
    case 'HR_KIOSK_PAYROLL_LOCKED':
      return { reason: 'payroll-locked', code, status, message };
    case 'HR_LEAVE_REQUEST_SELF_APPROVAL':
    case 'HR_SELF_APPROVAL_FORBIDDEN':
    case 'HR_KIOSK_SELF_APPROVAL':
      return { reason: 'self-approval', code, status, message };
    case 'HR_KIOSK_OFFLINE_PUNCH_NOT_FOUND':
      return { reason: 'offline-punch-not-found', code, status, message };
    case 'HR_EMPLOYEE_ERASED':
      return { reason: 'employee-erased', code, status, message };
    case 'HR_ATTENDANCE_NOT_CHECKED_IN':
      return { reason: 'not-checked-in', code, status, message };
    case 'HR_ATTENDANCE_TIME_INVALID':
      return { reason: 'time-invalid', code, status, message };
    default:
      if (status === 403 || code === 'FORBIDDEN') {
        const lower = message.toLowerCase();
        if (lower.includes('tự duyệt') || lower.includes('self')) {
          return { reason: 'self-approval', code, status, message };
        }
        return { reason: 'forbidden', code, status, message };
      }
      return base;
  }
}

export function offlinePunchFailureMessageKey(reason: OfflinePunchFailureReason): MessageKey {
  switch (reason) {
    case 'timesheet-locked':
      return 'hr.kiosk.offline.error.timesheetLocked';
    case 'payroll-locked':
      return 'hr.kiosk.offline.error.payrollLocked';
    case 'self-approval':
      return 'hr.kiosk.offline.error.selfApproval';
    case 'offline-punch-not-found':
      return 'hr.kiosk.offline.error.notFound';
    case 'employee-erased':
      return 'hr.kiosk.offline.error.employeeErased';
    case 'not-checked-in':
      return 'hr.kiosk.offline.error.notCheckedIn';
    case 'time-invalid':
      return 'hr.kiosk.offline.error.timeInvalid';
    case 'note-too-long':
      return 'hr.kiosk.offline.error.noteTooLong';
    case 'no-selection':
      return 'hr.kiosk.offline.error.noSelection';
    case 'too-many-selected':
      return 'hr.kiosk.offline.error.tooManySelected';
    case 'forbidden':
      return 'hr.kiosk.offline.error.forbidden';
    default:
      return hrFailureMessageKey(reason);
  }
}

export function buildOfflinePunchListInput(params?: {
  workLocationId?: string | null;
  reviewStatus?: 'pending' | 'approved' | 'rejected';
  limit?: number;
  offset?: number;
}): HrKioskOfflinePunchListInput {
  const locationId = params?.workLocationId?.trim();
  const limit =
    typeof params?.limit === 'number' && Number.isFinite(params.limit)
      ? Math.max(1, Math.min(200, Math.trunc(params.limit)))
      : 50;
  const offset =
    typeof params?.offset === 'number' && Number.isFinite(params.offset)
      ? Math.max(0, Math.min(10_000, Math.trunc(params.offset)))
      : 0;
  return {
    reviewStatus: params?.reviewStatus ?? 'pending',
    ...(locationId ? { workLocationId: locationId } : {}),
    limit,
    offset,
  };
}

export interface OfflinePunchDecideDraft {
  ids: readonly string[];
  decision: 'approve' | 'reject';
  note?: string | null;
}

export type BuiltOfflinePunchDecideInput =
  | { ok: true; payload: HrKioskOfflinePunchDecideInput }
  | { ok: false; reason: 'no-selection' | 'too-many-selected' | 'note-too-long' };

export function buildOfflinePunchDecideInput(
  draft: OfflinePunchDecideDraft,
): BuiltOfflinePunchDecideInput {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of draft.ids) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  if (uniqueIds.length === 0) {
    return { ok: false, reason: 'no-selection' };
  }
  if (uniqueIds.length > HR_KIOSK_OFFLINE_DECIDE_MAX) {
    return { ok: false, reason: 'too-many-selected' };
  }
  const trimmedNote = draft.note?.trim() ?? '';
  if (trimmedNote.length > HR_KIOSK_REVIEW_NOTE_MAX) {
    return { ok: false, reason: 'note-too-long' };
  }
  return {
    ok: true,
    payload: {
      ids: uniqueIds,
      decision: draft.decision,
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    },
  };
}

/**
 * Masks an employee kiosk code for manager approval cards (keeps only the trailing suffix visible).
 */
export function maskKioskEmployeeCode(
  kioskCode: string | null | undefined,
  employeeId: string,
): string {
  const trimmed = kioskCode?.trim() ?? '';
  if (trimmed.length >= 4) {
    return `***${trimmed.slice(-3).toUpperCase()}`;
  }
  if (trimmed.length > 0) {
    return `***${trimmed.slice(-1).toUpperCase()}`;
  }
  const compactId = employeeId.replace(/[^A-Za-z0-9]/g, '');
  if (compactId.length >= 4) {
    return `***${compactId.slice(-4).toUpperCase()}`;
  }
  return '***';
}

/**
 * Formats signed clock skew in seconds (serverReceivedAt - deviceRecordedAt) for Vietnamese/English badges.
 */
export function formatClockSkew(clockSkewSeconds: number, locale: Locale = 'vi'): string {
  if (!Number.isFinite(clockSkewSeconds)) return '0s';
  const rounded = Math.trunc(clockSkewSeconds);
  const abs = Math.abs(rounded);
  const sign = rounded > 0 ? '+' : rounded < 0 ? '-' : '';
  if (abs < 60) {
    return locale === 'vi' ? `${sign}${abs} giây` : `${sign}${abs}s`;
  }
  const minutes = Math.floor(abs / 60);
  const seconds = abs % 60;
  if (minutes < 60) {
    if (seconds === 0) {
      return locale === 'vi' ? `${sign}${minutes} phút` : `${sign}${minutes}m`;
    }
    return locale === 'vi' ? `${sign}${minutes}p ${seconds}s` : `${sign}${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (remMinutes === 0) {
    return locale === 'vi' ? `${sign}${hours} giờ` : `${sign}${hours}h`;
  }
  return locale === 'vi' ? `${sign}${hours}g ${remMinutes}p` : `${sign}${hours}h ${remMinutes}m`;
}

export interface OfflinePunchBranchOption {
  workLocationId: string;
  code: string;
  name: string;
  count: number;
}

export function extractOfflinePunchBranches(
  items: readonly HrKioskOfflinePunchItem[],
): OfflinePunchBranchOption[] {
  const map = new Map<string, OfflinePunchBranchOption>();
  for (const item of items) {
    const locId = item.workLocationId?.trim();
    if (!locId) continue;
    const existing = map.get(locId);
    if (existing) {
      existing.count += 1;
    } else {
      const code = item.workLocationCode?.trim() ?? '';
      const name = item.workLocationName?.trim() || code || locId;
      map.set(locId, {
        workLocationId: locId,
        code,
        name,
        count: 1,
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function filterOfflinePunches(
  items: readonly HrKioskOfflinePunchItem[],
  options: { workLocationId?: string | null; highSkewOnly?: boolean },
): HrKioskOfflinePunchItem[] {
  const targetLoc = options.workLocationId?.trim() ?? '';
  return items.filter((item) => {
    if (targetLoc && item.workLocationId !== targetLoc) return false;
    if (options.highSkewOnly && !item.highClockSkew) return false;
    return true;
  });
}

export function countHighClockSkewPunches(
  items: readonly HrKioskOfflinePunchItem[],
): number {
  let count = 0;
  for (const item of items) {
    if (item.highClockSkew) count += 1;
  }
  return count;
}

/**
 * Computes the next SQL offset for `useInfiniteQuery` over `hr.kiosk.offlinePunch.list`.
 */
export function nextOfflinePunchPageOffset(
  lastPage: Pick<HrKioskOfflinePunchListResult, 'items' | 'hasMore'> | null | undefined,
  loadedRawCount: number,
): number | undefined {
  if (!lastPage || !lastPage.hasMore || lastPage.items.length === 0) {
    return undefined;
  }
  const nextOffset = Math.max(0, Math.trunc(loadedRawCount));
  if (nextOffset <= 0 || nextOffset > HR_KIOSK_OFFLINE_OFFSET_MAX) {
    return undefined;
  }
  return nextOffset;
}

/**
 * Flattens paginated offline kiosk punch pages and deduplicates items by id while preserving order.
 */
export function flattenOfflinePunchPages(
  pages: readonly (HrKioskOfflinePunchListResult | null | undefined)[] | undefined,
): HrKioskOfflinePunchItem[] {
  if (!pages || pages.length === 0) return [];
  const seen = new Set<string>();
  const merged: HrKioskOfflinePunchItem[] = [];
  for (const page of pages) {
    if (!page) continue;
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Resolves branch filter options using server-side `pendingBranches` when present (so branches
 * beyond page 1 and unselected branches remain visible). For older servers that omit
 * `pendingBranches`, only retains cached `knownBranches` while a branch filter is active;
 * unfiltered refetches rebuild directly from loaded items so cleared branches never go stale.
 */
export function mergeOfflinePunchBranches(
  pages: readonly (HrKioskOfflinePunchListResult | null | undefined)[] | undefined,
  fallbackItems: readonly HrKioskOfflinePunchItem[],
  knownBranches: readonly OfflinePunchBranchOption[] = [],
  options?: { isBranchFiltered?: boolean },
): OfflinePunchBranchOption[] {
  if (pages) {
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const page = pages[i];
      if (page && Array.isArray(page.pendingBranches)) {
        return page.pendingBranches
          .filter((b) => b.workLocationId.trim().length > 0 && b.pendingCount > 0)
          .map((b) => {
            const code = b.workLocationCode?.trim() ?? '';
            const name = b.workLocationName?.trim() || code || b.workLocationId;
            return {
              workLocationId: b.workLocationId,
              code,
              name,
              count: b.pendingCount,
            };
          })
          .sort((a, b) => {
            const cmp = a.name.localeCompare(b.name);
            return cmp !== 0 ? cmp : a.workLocationId.localeCompare(b.workLocationId);
          });
      }
    }
  }

  const fromItems = extractOfflinePunchBranches(fallbackItems);
  if (!options?.isBranchFiltered || knownBranches.length === 0) {
    return fromItems;
  }
  const map = new Map<string, OfflinePunchBranchOption>();
  for (const prev of knownBranches) {
    map.set(prev.workLocationId, { ...prev });
  }
  for (const fresh of fromItems) {
    map.set(fresh.workLocationId, { ...fresh });
  }
  return Array.from(map.values()).sort((a, b) => {
    const cmp = a.name.localeCompare(b.name);
    return cmp !== 0 ? cmp : a.workLocationId.localeCompare(b.workLocationId);
  });
}

/**
 * Resolves the total pending count across all branches in the caller's authorized scope,
 * used by the "All branches" chip even while filtered to a single branch.
 */
export function resolveOfflineQueueTotalPending(
  pages: readonly (HrKioskOfflinePunchListResult | null | undefined)[] | undefined,
  branches: readonly OfflinePunchBranchOption[],
  fallbackLoadedCount: number,
  options?: { isBranchFiltered?: boolean },
): number {
  if (pages) {
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const page = pages[i];
      if (!page) continue;
      if (typeof page.totalPendingCount === 'number' && Number.isFinite(page.totalPendingCount)) {
        return Math.max(0, Math.trunc(page.totalPendingCount));
      }
      if (typeof page.pendingCount === 'number' && Number.isFinite(page.pendingCount)) {
        const pagePending = Math.max(0, Math.trunc(page.pendingCount));
        if (!options?.isBranchFiltered) {
          return Math.max(pagePending, fallbackLoadedCount);
        }
        const branchSum = branches.reduce((sum, b) => sum + b.count, 0);
        return Math.max(pagePending, branchSum, fallbackLoadedCount);
      }
    }
  }
  const branchSum = branches.reduce((sum, b) => sum + b.count, 0);
  return Math.max(branchSum, fallbackLoadedCount);
}

/**
 * Returns true when an infinite-query error should render the top-level list error/MFA/retry
 * banner (including failed pull-to-refresh or post-decision refetches while cached pages exist),
 * excluding `fetchNextPage` errors which render in the pagination footer.
 */
export function shouldShowOfflineQueueListErrorBanner(state: {
  listErrorReason: OfflinePunchFailureReason | null;
  isFetchNextPageError: boolean;
}): boolean {
  return state.listErrorReason !== null && !state.isFetchNextPageError;
}

/**
 * Detects whether another manager decided earlier pending punches between page fetches so the
 * client can refetch loaded pages and avoid skipping shifted pending items under offset pagination.
 */
export function didOfflineQueueShrinkBetweenPages(
  prevPendingCount: number | null | undefined,
  nextPendingCount: number | null | undefined,
): boolean {
  if (
    typeof prevPendingCount !== 'number' ||
    !Number.isFinite(prevPendingCount) ||
    typeof nextPendingCount !== 'number' ||
    !Number.isFinite(nextPendingCount)
  ) {
    return false;
  }
  return nextPendingCount < prevPendingCount;
}
