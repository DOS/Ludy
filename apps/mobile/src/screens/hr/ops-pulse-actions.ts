// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC wrappers for mobile Owner/HR Action Feed, Executive HR Pulse dashboard,
// and on-demand zero-PII Ly executive digest (issue #9663). Skips binary exportFile on mobile.

import type { Locale } from '../approvals/format.ts';
import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildHrActionFeedInput,
  buildHrExecutiveDashboardInput,
  buildHrExecutiveDigestInput,
  classifyOpsPulseError,
  projectAttendanceWorkbenchTodayWatches,
  projectJobPayChangeTodayWatches,
  projectLeaveCalendarTodayWatches,
  projectRecruitingPipelineTodayWatches,
  type HrActionFeedDisplayItem,
  type HrActionFeedResult,
  type HrExecutiveDashboardResult,
  type HrExecutiveDigestResult,
  type HrExecutiveWindowMonths,
  type OpsPulseFailureReason,
} from './ops-pulse-model.ts';

export type OpsPulseActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: OpsPulseFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapOpsPulseError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): OpsPulseActionOutcome<T> {
  const classified = classifyOpsPulseError(error);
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

export async function loadHrOpsActionFeed(
  deps: HrActionDeps,
  input?: { legalEntityId?: string | null; windowDays?: number | null },
): Promise<OpsPulseActionOutcome<HrActionFeedResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.today.actionFeed(buildHrActionFeedInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapOpsPulseError(error, deps.onKernelError);
  }
}

export async function loadHrTodayJobPayWatches(
  deps: HrActionDeps,
): Promise<OpsPulseActionOutcome<HrActionFeedDisplayItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const today = await deps.client.today.list();
    return { ok: true, value: projectJobPayChangeTodayWatches(today.items) };
  } catch (error) {
    return mapOpsPulseError(error, deps.onKernelError);
  }
}

export async function loadHrTodayLeaveCalendarWatches(
  deps: HrActionDeps,
): Promise<OpsPulseActionOutcome<HrActionFeedDisplayItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const today = await deps.client.today.list();
    return { ok: true, value: projectLeaveCalendarTodayWatches(today.items) };
  } catch (error) {
    return mapOpsPulseError(error, deps.onKernelError);
  }
}

export async function loadHrTodayAttendanceWorkbenchWatches(
  deps: HrActionDeps,
): Promise<OpsPulseActionOutcome<HrActionFeedDisplayItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const today = await deps.client.today.list();
    return { ok: true, value: projectAttendanceWorkbenchTodayWatches(today.items) };
  } catch (error) {
    return mapOpsPulseError(error, deps.onKernelError);
  }
}

export async function loadHrTodayRecruitingWatches(
  deps: HrActionDeps,
): Promise<OpsPulseActionOutcome<HrActionFeedDisplayItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const today = await deps.client.today.list();
    return { ok: true, value: projectRecruitingPipelineTodayWatches(today.items) };
  } catch (error) {
    return mapOpsPulseError(error, deps.onKernelError);
  }
}

export async function loadHrOpsExecutiveDashboard(
  deps: HrActionDeps,
  input?: {
    legalEntityId?: string | null;
    months?: HrExecutiveWindowMonths | null;
    asOfMonth?: string | null;
  },
): Promise<OpsPulseActionOutcome<HrExecutiveDashboardResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.executive.dashboard(buildHrExecutiveDashboardInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapOpsPulseError(error, deps.onKernelError);
  }
}

export async function requestHrOpsExecutiveDigest(
  deps: HrActionDeps,
  input: {
    legalEntityId?: string | null;
    months?: HrExecutiveWindowMonths | null;
    asOfMonth?: string | null;
    lang: Locale;
  },
): Promise<OpsPulseActionOutcome<HrExecutiveDigestResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.executive.digest(buildHrExecutiveDigestInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapOpsPulseError(error, deps.onKernelError);
  }
}
