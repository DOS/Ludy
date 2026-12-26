// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for mobile HR profile, shift schedule, and 1-tap attendance check-in/out (issue #9479).

import type { LudyClient } from '@ludy/client';
import {
  buildAttendanceListInput,
  buildCheckInInput,
  buildCheckOutInput,
  buildShiftsListInput,
  classifyHrActionError,
  type CheckInRequestParams,
  type CheckOutRequestParams,
  type HrActionFailureReason,
  type HrAttendanceLogView,
  type HrSelfAttendanceListResult,
  type HrSelfProfile,
  type HrSelfShiftsResult,
} from './model.ts';

export interface HrActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

export type HrActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: HrActionFailureReason;
      code?: string | null;
      subcode?: string | null;
      status?: number | null;
      message?: string;
    };

function mapHrError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrActionOutcome<T> {
  const classified = classifyHrActionError(error);
  if (classified.reason === 'kernel-step-up' || classified.reason === 'auth') {
    onKernelError?.(error);
  }
  return {
    ok: false,
    reason: classified.reason,
    code: classified.code,
    ...(classified.subcode ? { subcode: classified.subcode } : {}),
    status: classified.status,
    message: classified.message,
  };
}

export async function loadHrSelfProfile(
  deps: HrActionDeps,
): Promise<HrActionOutcome<HrSelfProfile>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.profile.get({});
    return { ok: true, value };
  } catch (error) {
    return mapHrError(error, deps.onKernelError);
  }
}

export async function loadHrAttendanceList(
  deps: HrActionDeps,
  input?: { month?: string | null },
): Promise<HrActionOutcome<HrSelfAttendanceListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.attendance.list(buildAttendanceListInput(input?.month));
    return { ok: true, value };
  } catch (error) {
    return mapHrError(error, deps.onKernelError);
  }
}

export async function loadHrSelfShifts(
  deps: HrActionDeps,
  input?: { weekStart?: string | null },
): Promise<HrActionOutcome<HrSelfShiftsResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.shifts.list(buildShiftsListInput(input?.weekStart));
    return { ok: true, value };
  } catch (error) {
    return mapHrError(error, deps.onKernelError);
  }
}

export async function submitHrCheckIn(
  deps: HrActionDeps,
  input: CheckInRequestParams,
): Promise<HrActionOutcome<HrAttendanceLogView>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildCheckInInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.attendance.checkIn(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapHrError(error, deps.onKernelError);
  }
}

export async function submitHrCheckOut(
  deps: HrActionDeps,
  input: CheckOutRequestParams,
): Promise<HrActionOutcome<HrAttendanceLogView>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.attendance.checkOut(buildCheckOutInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapHrError(error, deps.onKernelError);
  }
}
