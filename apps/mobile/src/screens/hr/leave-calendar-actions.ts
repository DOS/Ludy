// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC wrappers with strict offline 0-RPC guards for Stage 44 S44-4 (issue #12706):
// self leave smart preview, team OOO calendar read, Ly AI status/brief, inline approve/reject,
// clean batch approve, and own pending leave cancellation.

import type { Locale } from '../approvals/format.ts';
import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildCalendarBatchApproveInput,
  buildCalendarSingleDecisionInput,
  buildSelfLeavePreviewInput,
  buildTeamLeaveCalendarAiStatusInput,
  buildTeamLeaveCalendarBriefInput,
  buildTeamLeaveCalendarReadInput,
  classifyLeaveCalendarError,
  type HrCalendarBatchDecideResult,
  type HrSelfLeavePreviewResult,
  type HrTeamLeaveCalendarAiStatusResult,
  type HrTeamLeaveCalendarBriefResult,
  type HrTeamLeaveCalendarEntry,
  type HrTeamLeaveCalendarReadResult,
  type HrTeamLeaveCalendarViewMode,
  type LeaveCalendarFailureReason,
} from './leave-calendar-model.ts';
import type { HrLeaveRequestActionResult, HrLeaveRequestKind } from './leave-ot-model.ts';

export type LeaveCalendarActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: LeaveCalendarFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapLeaveCalendarError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): LeaveCalendarActionOutcome<T> {
  const classified = classifyLeaveCalendarError(error);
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

export async function loadHrSelfLeavePreview(
  deps: HrActionDeps,
  draft: {
    startOn: string;
    endOn: string;
    kind: HrLeaveRequestKind;
    days?: string | null;
  },
): Promise<LeaveCalendarActionOutcome<HrSelfLeavePreviewResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfLeavePreviewInput(draft);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.leave.preview(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapLeaveCalendarError(error, deps.onKernelError);
  }
}

export async function loadHrTeamLeaveCalendar(
  deps: HrActionDeps,
  input: {
    startOn: string;
    endOn: string;
    viewMode?: HrTeamLeaveCalendarViewMode;
    legalEntityId?: string | null;
    departmentId?: string | null;
    workLocationId?: string | null;
    includePending?: boolean;
  },
): Promise<LeaveCalendarActionOutcome<HrTeamLeaveCalendarReadResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildTeamLeaveCalendarReadInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.team.leaveCalendar.read(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapLeaveCalendarError(error, deps.onKernelError);
  }
}

export async function loadHrTeamLeaveCalendarAiStatus(
  deps: HrActionDeps,
  input?: {
    legalEntityId?: string | null;
    departmentId?: string | null;
    workLocationId?: string | null;
  },
): Promise<LeaveCalendarActionOutcome<HrTeamLeaveCalendarAiStatusResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.team.leaveCalendar.aiStatus(
      buildTeamLeaveCalendarAiStatusInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapLeaveCalendarError(error, deps.onKernelError);
  }
}

export async function requestHrTeamLeaveCalendarBrief(
  deps: HrActionDeps,
  input: {
    startOn: string;
    endOn: string;
    legalEntityId?: string | null;
    departmentId?: string | null;
    workLocationId?: string | null;
    lang: Locale;
    checksOnly?: boolean;
    withAi?: boolean;
  },
): Promise<LeaveCalendarActionOutcome<HrTeamLeaveCalendarBriefResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildTeamLeaveCalendarBriefInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.team.leaveCalendar.brief(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapLeaveCalendarError(error, deps.onKernelError);
  }
}

export async function decideHrCalendarLeaveEntry(
  deps: HrActionDeps,
  params: {
    entry: HrTeamLeaveCalendarEntry;
    decision: 'approve' | 'reject';
    note?: string | null;
  },
): Promise<LeaveCalendarActionOutcome<HrLeaveRequestActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildCalendarSingleDecisionInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value =
      built.stage === 'reject'
        ? await deps.client.hr.leaveRequests.reject(built.payload)
        : built.stage === 'final'
          ? await deps.client.hr.leaveRequests.approveFinal(built.payload)
          : await deps.client.hr.leaveRequests.approveL1(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapLeaveCalendarError(error, deps.onKernelError);
  }
}

export async function batchApproveCleanCalendarLeaveEntries(
  deps: HrActionDeps,
  params: {
    entries: readonly HrTeamLeaveCalendarEntry[];
    note?: string | null;
  },
): Promise<LeaveCalendarActionOutcome<HrCalendarBatchDecideResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildCalendarBatchApproveInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.approvals.batchDecide(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapLeaveCalendarError(error, deps.onKernelError);
  }
}

export async function cancelOwnCalendarLeaveEntry(
  deps: HrActionDeps,
  requestId: string,
): Promise<LeaveCalendarActionOutcome<HrLeaveRequestActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const cleanId = requestId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  try {
    const value = await deps.client.hr.self.leave.cancel({ requestId: cleanId });
    return { ok: true, value };
  } catch (error) {
    return mapLeaveCalendarError(error, deps.onKernelError);
  }
}
