// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for mobile HR attendance corrections and monthly timesheet sign-off (issue #9617).

import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildAttendanceCorrectionListInput,
  buildAttendanceCorrectionSubmitInput,
  buildSelfTimesheetConfirmInput,
  buildSelfTimesheetDisputeInput,
  buildSelfTimesheetGetInput,
  buildSelfTimesheetListInput,
  classifyAttendanceExtError,
  isValidUuidString,
  type AttendanceCorrectionDraft,
  type AttendanceExtFailureReason,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceCorrectionStatus,
  type HrSelfAttendanceCorrectionListResult,
  type HrSelfTimesheetItem,
  type HrSelfTimesheetListResult,
} from './attendance-ext-model.ts';

export type HrAttendanceExtActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: AttendanceExtFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapAttendanceExtError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrAttendanceExtActionOutcome<T> {
  const classified = classifyAttendanceExtError(error);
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

export async function loadHrAttendanceCorrections(
  deps: HrActionDeps,
  input?: { month?: string | null; status?: HrAttendanceCorrectionStatus; limit?: number },
): Promise<HrAttendanceExtActionOutcome<HrSelfAttendanceCorrectionListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.attendance.corrections.list(
      buildAttendanceCorrectionListInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceExtError(error, deps.onKernelError);
  }
}

export async function submitHrAttendanceCorrection(
  deps: HrActionDeps,
  draft: AttendanceCorrectionDraft,
): Promise<HrAttendanceExtActionOutcome<HrAttendanceCorrectionActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildAttendanceCorrectionSubmitInput(draft);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.attendance.corrections.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceExtError(error, deps.onKernelError);
  }
}

export async function cancelHrAttendanceCorrection(
  deps: HrActionDeps,
  requestId: string,
): Promise<HrAttendanceExtActionOutcome<HrAttendanceCorrectionActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (!isValidUuidString(requestId)) {
    return { ok: false, reason: 'not-found' };
  }
  try {
    const value = await deps.client.hr.self.attendance.corrections.cancel({
      requestId: requestId.trim().toLowerCase(),
    });
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceExtError(error, deps.onKernelError);
  }
}

export async function loadHrSelfTimesheetList(
  deps: HrActionDeps,
  input?: { month?: string | null; limit?: number },
): Promise<HrAttendanceExtActionOutcome<HrSelfTimesheetListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.timesheet.list(buildSelfTimesheetListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceExtError(error, deps.onKernelError);
  }
}

export async function loadHrSelfTimesheetGet(
  deps: HrActionDeps,
  input: { periodId?: string | null; confirmationId?: string | null; month?: string | null },
): Promise<HrAttendanceExtActionOutcome<HrSelfTimesheetItem>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfTimesheetGetInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.timesheet.get(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceExtError(error, deps.onKernelError);
  }
}

export async function confirmHrSelfTimesheet(
  deps: HrActionDeps,
  input: { confirmationId: string; expectedSnapshotAt: string },
): Promise<HrAttendanceExtActionOutcome<HrSelfTimesheetItem>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfTimesheetConfirmInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.timesheet.confirm(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceExtError(error, deps.onKernelError);
  }
}

export async function disputeHrSelfTimesheet(
  deps: HrActionDeps,
  input: { confirmationId: string; reason: string; correctionId?: string | null },
): Promise<HrAttendanceExtActionOutcome<HrSelfTimesheetItem>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfTimesheetDisputeInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.timesheet.dispute(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceExtError(error, deps.onKernelError);
  }
}
