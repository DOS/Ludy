// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for mobile HR weekly shifts, open shift claims, and 1-step shift swaps (issue #9618).

import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildOpenClaimCancelInput,
  buildOpenClaimSubmitInput,
  buildOpenSlotsListInput,
  buildShiftsWeekListInput,
  buildShiftSwapCancelInput,
  buildShiftSwapSubmitInput,
  classifyShiftsError,
  type HrSelfShiftOpenClaimResult,
  type HrSelfShiftOpenSlotListResult,
  type HrSelfShiftsResult,
  type HrShiftSwapView,
  type ShiftsFailureReason,
} from './shifts-model.ts';

export type HrShiftsActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: ShiftsFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapShiftsError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrShiftsActionOutcome<T> {
  const classified = classifyShiftsError(error);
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

export async function loadHrSelfShiftsWeek(
  deps: HrActionDeps,
  input?: { weekStart?: string | null },
): Promise<HrShiftsActionOutcome<HrSelfShiftsResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.shifts.list(buildShiftsWeekListInput(input?.weekStart));
    return { ok: true, value };
  } catch (error) {
    return mapShiftsError(error, deps.onKernelError);
  }
}

export async function loadHrSelfOpenSlots(
  deps: HrActionDeps,
  input?: { weekStart?: string | null; workLocationId?: string | null },
): Promise<HrShiftsActionOutcome<HrSelfShiftOpenSlotListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.shifts.openSlots.list(
      buildOpenSlotsListInput(input?.weekStart, input?.workLocationId),
    );
    return { ok: true, value };
  } catch (error) {
    return mapShiftsError(error, deps.onKernelError);
  }
}

export async function submitHrSelfOpenClaim(
  deps: HrActionDeps,
  input: { openSlotId: string; note?: string | null },
): Promise<HrShiftsActionOutcome<HrSelfShiftOpenClaimResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildOpenClaimSubmitInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.shifts.openClaims.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapShiftsError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfOpenClaim(
  deps: HrActionDeps,
  claimId: string,
): Promise<HrShiftsActionOutcome<HrSelfShiftOpenClaimResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildOpenClaimCancelInput(claimId);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.shifts.openClaims.cancel(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapShiftsError(error, deps.onKernelError);
  }
}

export async function submitHrSelfShiftSwap(
  deps: HrActionDeps,
  input: {
    requesterAssignmentId: string;
    targetEmployeeId: string;
    selfEmployeeId?: string | null;
    reason?: string | null;
  },
): Promise<HrShiftsActionOutcome<HrShiftSwapView>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildShiftSwapSubmitInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.shifts.swapSubmit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapShiftsError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfShiftSwap(
  deps: HrActionDeps,
  swapId: string,
): Promise<HrShiftsActionOutcome<HrShiftSwapView>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildShiftSwapCancelInput(swapId);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.shifts.swapCancel(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapShiftsError(error, deps.onKernelError);
  }
}
