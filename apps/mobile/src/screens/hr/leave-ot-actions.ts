// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for mobile HR Leave, Comp-Off, Holidays, and Overtime self-service (issue #9480).

import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildHolidayListInput,
  buildLeaveBalanceInput,
  buildLeaveRequestsListInput,
  buildLeaveSubmitInput,
  buildOvertimeListInput,
  buildOvertimePreviewInput,
  buildOvertimeSubmitInput,
  classifyLeaveOtError,
  type HrLeaveRequestActionResult,
  type HrLeaveRequestStatus,
  type HrLeaveRequestView,
  type HrOvertimeActionResult,
  type HrOvertimeStatus,
  type HrSelfCompOffBalanceResult,
  type HrSelfHolidayListResult,
  type HrSelfLeaveBalanceResult,
  type HrSelfLeaveSubmitResult,
  type HrSelfOvertimeListResult,
  type HrSelfOvertimePreviewResult,
  type HrSelfOvertimeSubmitResult,
  type LeaveOtFailureReason,
  type LeaveRequestDraft,
  type OvertimeRequestDraft,
} from './leave-ot-model.ts';

export type HrLeaveOtActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: LeaveOtFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapLeaveOtError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrLeaveOtActionOutcome<T> {
  const classified = classifyLeaveOtError(error);
  if (classified.reason === 'kernel-step-up' || classified.reason === 'auth') {
    onKernelError?.(error);
  }
  return {
    ok: false,
    reason: classified.reason,
    code: classified.code,
    status: classified.status,
    message: classified.message,
  };
}

export async function loadHrSelfLeaveBalance(
  deps: HrActionDeps,
  input?: { year?: string | null },
): Promise<HrLeaveOtActionOutcome<HrSelfLeaveBalanceResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.leave.balance(buildLeaveBalanceInput(input?.year));
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}

export async function loadHrSelfLeaveRequests(
  deps: HrActionDeps,
  input?: { year?: string | null; status?: HrLeaveRequestStatus; limit?: number },
): Promise<HrLeaveOtActionOutcome<HrLeaveRequestView[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.leave.requests(buildLeaveRequestsListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}

export async function loadHrSelfCompOffBalance(
  deps: HrActionDeps,
  input?: { limit?: number },
): Promise<HrLeaveOtActionOutcome<HrSelfCompOffBalanceResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const limit =
    typeof input?.limit === 'number' && Number.isInteger(input.limit)
      ? Math.max(1, Math.min(100, input.limit))
      : 50;
  try {
    const value = await deps.client.hr.self.compOff.balance({ limit });
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}

export async function loadHrSelfHolidays(
  deps: HrActionDeps,
  input?: { year?: number | string | null },
): Promise<HrLeaveOtActionOutcome<HrSelfHolidayListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.holidays.list(buildHolidayListInput(input?.year));
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}

export async function submitHrSelfLeaveRequest(
  deps: HrActionDeps,
  draft: LeaveRequestDraft,
): Promise<HrLeaveOtActionOutcome<HrSelfLeaveSubmitResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildLeaveSubmitInput(draft);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.leave.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfLeaveRequest(
  deps: HrActionDeps,
  requestId: string,
): Promise<HrLeaveOtActionOutcome<HrLeaveRequestActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const cleanId = requestId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  try {
    const value = await deps.client.hr.self.leave.cancel({ requestId: cleanId });
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}

export async function loadHrSelfOvertimeList(
  deps: HrActionDeps,
  input?: { month?: string | null; status?: HrOvertimeStatus; limit?: number },
): Promise<HrLeaveOtActionOutcome<HrSelfOvertimeListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.overtime.list(buildOvertimeListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}

export async function loadHrSelfOvertimePreview(
  deps: HrActionDeps,
  input: { workDate: string; hours?: string | null },
): Promise<HrLeaveOtActionOutcome<HrSelfOvertimePreviewResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildOvertimePreviewInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.overtime.preview(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}

export async function submitHrSelfOvertime(
  deps: HrActionDeps,
  draft: OvertimeRequestDraft,
): Promise<HrLeaveOtActionOutcome<HrSelfOvertimeSubmitResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildOvertimeSubmitInput(draft);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.overtime.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfOvertime(
  deps: HrActionDeps,
  requestId: string,
): Promise<HrLeaveOtActionOutcome<HrOvertimeActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const cleanId = requestId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  try {
    const value = await deps.client.hr.self.overtime.cancel({ requestId: cleanId });
    return { ok: true, value };
  } catch (error) {
    return mapLeaveOtError(error, deps.onKernelError);
  }
}
