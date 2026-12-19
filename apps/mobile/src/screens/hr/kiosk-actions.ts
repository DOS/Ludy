// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for employee self Kiosk PIN status/set and
// manager/HR offline kiosk punch queue listing & batch approval (issue #10097).
// Strictly memory-only PIN handling: zero plaintext PIN persistence or logging.

import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildOfflinePunchDecideInput,
  buildOfflinePunchListInput,
  buildSelfKioskPinSetInput,
  classifyKioskPinError,
  classifyOfflinePunchError,
  type HrKioskOfflinePunchDecideResult,
  type HrKioskOfflinePunchListResult,
  type HrSelfKioskPinSetResult,
  type HrSelfKioskPinStatusResult,
  type KioskPinFailureReason,
  type OfflinePunchDecideDraft,
  type OfflinePunchFailureReason,
  type SelfKioskPinDraft,
} from './kiosk-model.ts';

export type KioskPinActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: KioskPinFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

export type OfflinePunchActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: OfflinePunchFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapKioskPinError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): KioskPinActionOutcome<T> {
  const classified = classifyKioskPinError(error);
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

function mapOfflinePunchError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): OfflinePunchActionOutcome<T> {
  const classified = classifyOfflinePunchError(error);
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

export async function loadHrSelfKioskPinStatus(
  deps: HrActionDeps,
): Promise<KioskPinActionOutcome<HrSelfKioskPinStatusResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.kiosk.pin.status({});
    return { ok: true, value };
  } catch (error) {
    return mapKioskPinError(error, deps.onKernelError);
  }
}

export async function submitHrSelfKioskPinSet(
  deps: HrActionDeps,
  draft: SelfKioskPinDraft,
): Promise<KioskPinActionOutcome<HrSelfKioskPinSetResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfKioskPinSetInput(draft);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.kiosk.pin.set(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapKioskPinError(error, deps.onKernelError);
  }
}

export async function loadHrKioskOfflinePunches(
  deps: HrActionDeps,
  input?: {
    workLocationId?: string | null;
    reviewStatus?: 'pending' | 'approved' | 'rejected';
    limit?: number;
    offset?: number;
  },
): Promise<OfflinePunchActionOutcome<HrKioskOfflinePunchListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.kiosk.offlinePunch.list(buildOfflinePunchListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapOfflinePunchError(error, deps.onKernelError);
  }
}

export async function submitHrKioskOfflinePunchDecide(
  deps: HrActionDeps,
  draft: OfflinePunchDecideDraft,
): Promise<OfflinePunchActionOutcome<HrKioskOfflinePunchDecideResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildOfflinePunchDecideInput(draft);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.kiosk.offlinePunch.decide(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapOfflinePunchError(error, deps.onKernelError);
  }
}
