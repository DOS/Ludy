// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC wrappers with strict offline 0-RPC guards for Stage 45 S45-4 (issue #12892):
// exception workbench read, safe batch approve clean, inline 1-tap attendance correction & OT
// approve/reject, Ly AI status, and click-only metered brief / deterministic checks.

import type { Locale } from '../approvals/format.ts';
import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildAttendanceWorkbenchAiStatusInput,
  buildAttendanceWorkbenchBatchApproveCleanInput,
  buildAttendanceWorkbenchBriefInput,
  buildAttendanceWorkbenchReadInput,
  buildAttendanceWorkbenchSingleDecisionInput,
  classifyAttendanceWorkbenchError,
  type AttendanceWorkbenchFailureReason,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceExceptionBucket,
  type HrAttendanceExceptionWorkbenchAiStatusResult,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  type HrAttendanceExceptionWorkbenchBriefResult,
  type HrAttendanceExceptionWorkbenchItem,
  type HrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceWorkbenchViewerCapability,
  type HrOvertimeActionResult,
} from './attendance-workbench-model.ts';

export type AttendanceWorkbenchActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: AttendanceWorkbenchFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapAttendanceWorkbenchError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): AttendanceWorkbenchActionOutcome<T> {
  const classified = classifyAttendanceWorkbenchError(error);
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

export async function loadHrAttendanceExceptionWorkbench(
  deps: HrActionDeps,
  input?: {
    month?: string | null;
    legalEntityId?: string | null;
    departmentId?: string | null;
    bucket?: HrAttendanceExceptionBucket | null;
  },
): Promise<AttendanceWorkbenchActionOutcome<HrAttendanceExceptionWorkbenchReadResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildAttendanceWorkbenchReadInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.attendance.exceptionWorkbench.read(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceWorkbenchError(error, deps.onKernelError);
  }
}

export async function loadHrAttendanceWorkbenchAiStatus(
  deps: HrActionDeps,
  input?: {
    month?: string | null;
    legalEntityId?: string | null;
    departmentId?: string | null;
  },
): Promise<AttendanceWorkbenchActionOutcome<HrAttendanceExceptionWorkbenchAiStatusResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildAttendanceWorkbenchAiStatusInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.attendance.exceptionWorkbench.aiStatus(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceWorkbenchError(error, deps.onKernelError);
  }
}

export async function requestHrAttendanceWorkbenchBrief(
  deps: HrActionDeps,
  input: {
    month?: string | null;
    legalEntityId?: string | null;
    departmentId?: string | null;
    lang: Locale;
    checksOnly?: boolean;
    withAi?: boolean;
  },
): Promise<AttendanceWorkbenchActionOutcome<HrAttendanceExceptionWorkbenchBriefResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildAttendanceWorkbenchBriefInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.attendance.exceptionWorkbench.brief(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceWorkbenchError(error, deps.onKernelError);
  }
}

export async function decideHrAttendanceWorkbenchItem(
  deps: HrActionDeps,
  params: {
    item: HrAttendanceExceptionWorkbenchItem;
    decision: 'approve' | 'reject';
    note?: string | null;
  },
): Promise<
  AttendanceWorkbenchActionOutcome<HrAttendanceCorrectionActionResult | HrOvertimeActionResult>
> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildAttendanceWorkbenchSingleDecisionInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    switch (built.route) {
      case 'correction.approveL1': {
        const value = await deps.client.hr.attendance.corrections.approveL1(built.payload);
        return { ok: true, value };
      }
      case 'correction.approveFinal': {
        const value = await deps.client.hr.attendance.corrections.approveFinal(built.payload);
        return { ok: true, value };
      }
      case 'correction.reject': {
        const value = await deps.client.hr.attendance.corrections.reject(built.payload);
        return { ok: true, value };
      }
      case 'overtime.approveL1': {
        const value = await deps.client.hr.overtimeRequests.approveL1(built.payload);
        return { ok: true, value };
      }
      case 'overtime.approveFinal': {
        const value = await deps.client.hr.overtimeRequests.approveFinal(built.payload);
        return { ok: true, value };
      }
      case 'overtime.reject': {
        const value = await deps.client.hr.overtimeRequests.reject(built.payload);
        return { ok: true, value };
      }
    }
  } catch (error) {
    return mapAttendanceWorkbenchError(error, deps.onKernelError);
  }
}

export async function batchApproveCleanAttendanceWorkbenchItems(
  deps: HrActionDeps,
  params: {
    month: string;
    legalEntityId?: string | null;
    items: readonly HrAttendanceExceptionWorkbenchItem[];
    viewerCapability?: HrAttendanceWorkbenchViewerCapability | null;
    note?: string | null;
  },
): Promise<AttendanceWorkbenchActionOutcome<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildAttendanceWorkbenchBatchApproveCleanInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.attendance.exceptionWorkbench.batchApproveClean(
      built.payload,
    );
    return { ok: true, value };
  } catch (error) {
    return mapAttendanceWorkbenchError(error, deps.onKernelError);
  }
}
