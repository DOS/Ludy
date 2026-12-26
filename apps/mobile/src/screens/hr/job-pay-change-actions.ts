// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for Stage 43 S43-4 (issue #12521):
// Owner/Admin Job & Pay Change preview, create, MFA approve, reject, cancel, applyDue,
// Ly deterministic risk checks / optional brief, and Employee Lifecycle Timeline.
// Uses @ludy/client types only (zero workspace contract or l10n package imports).

import type { LudyClient } from '@ludy/client';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { DEFAULT_HR_CURRENCY } from './currency.ts';
import {
  buildEmployeeTimelineInput,
  buildJobPayChangeApplyDueInput,
  buildJobPayChangeApproveInput,
  buildJobPayChangeBriefInput,
  buildJobPayChangeCancelInput,
  buildJobPayChangeCreateInput,
  buildJobPayChangeListInput,
  buildJobPayChangePreviewInput,
  buildJobPayChangeRejectInput,
  canManageJobPayChanges,
  classifyJobPayChangeError,
  type HrJobPayChangeApplyDueResult,
  type HrJobPayChangeBriefResult,
  type HrJobPayChangeListResult,
  type HrJobPayChangePreviewInput,
  type HrJobPayChangePreviewResult,
  type HrJobPayChangeStatus,
  type HrJobPayChangeView,
  type HrJobPayDepartmentListResult,
  type HrJobPayEmployeeListResult,
  type HrJobPayWorkLocationListResult,
  type HrTimelineResult,
  type JobPayChangeDraftForm,
  type JobPayChangeFailureReason,
} from './job-pay-change-model.ts';

export interface HrJobPayChangeActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

export type HrJobPayChangeOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: JobPayChangeFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrJobPayChangeOutcome<T> {
  const classified = classifyJobPayChangeError(error);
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

export async function loadJobPayChangeEmployees(
  deps: HrJobPayChangeActionDeps,
  role: OrgRole,
): Promise<HrJobPayChangeOutcome<HrJobPayEmployeeListResult>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const value = await deps.client.hr.payroll.employees.list({
      status: 'all',
      limit: 500,
    });
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function loadJobPayChangeDepartments(
  deps: HrJobPayChangeActionDeps,
  role: OrgRole,
): Promise<HrJobPayChangeOutcome<HrJobPayDepartmentListResult>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const value = await deps.client.hr.departments.list({ includeArchived: false });
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function loadJobPayChangeLocations(
  deps: HrJobPayChangeActionDeps,
  role: OrgRole,
  legalEntityId?: string | null,
  includeArchived = false,
): Promise<HrJobPayChangeOutcome<HrJobPayWorkLocationListResult>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const cleanEntity = legalEntityId?.trim() || undefined;
  try {
    const value = await deps.client.hr.workLocations.list({
      includeArchived,
      ...(cleanEntity ? { legalEntityId: cleanEntity } : {}),
    });
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function loadJobPayChanges(
  deps: HrJobPayChangeActionDeps,
  role: OrgRole,
  params?: {
    employeeId?: string | null;
    legalEntityId?: string | null;
    status?: HrJobPayChangeStatus | null;
    limit?: number | null;
  },
): Promise<HrJobPayChangeOutcome<HrJobPayChangeListResult>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const value = await deps.client.hr.jobPayChange.list(buildJobPayChangeListInput(params));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function previewJobPayChange(
  deps: HrJobPayChangeActionDeps,
  draft: JobPayChangeDraftForm,
  role: OrgRole,
  locale: Locale = 'vi',
  currency: string = DEFAULT_HR_CURRENCY,
): Promise<HrJobPayChangeOutcome<HrJobPayChangePreviewResult>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const built = buildJobPayChangePreviewInput(draft, locale, currency);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.jobPayChange.preview(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function createJobPayChange(
  deps: HrJobPayChangeActionDeps,
  draft: JobPayChangeDraftForm,
  role: OrgRole,
  locale: Locale = 'vi',
  currency: string = DEFAULT_HR_CURRENCY,
): Promise<HrJobPayChangeOutcome<HrJobPayChangeView>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const built = buildJobPayChangeCreateInput(draft, locale, currency);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.jobPayChange.create(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

/**
 * Single-shot approval call (`hr.jobPayChange.approve`).
 * Returns `reason: 'kernel-step-up'` when fresh MFA is required so the UI can trigger
 * `session.stepUpMfa()` cleanly without retry loops.
 */
export async function approveJobPayChange(
  deps: HrJobPayChangeActionDeps,
  params: { changeId: string; decisionNote?: string | null },
  role: OrgRole,
): Promise<HrJobPayChangeOutcome<HrJobPayChangeView>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const built = buildJobPayChangeApproveInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.jobPayChange.approve(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function rejectJobPayChange(
  deps: HrJobPayChangeActionDeps,
  params: { changeId: string; decisionNote: string },
  role: OrgRole,
): Promise<HrJobPayChangeOutcome<HrJobPayChangeView>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const built = buildJobPayChangeRejectInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.jobPayChange.reject(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function cancelJobPayChange(
  deps: HrJobPayChangeActionDeps,
  params: { changeId: string; decisionNote?: string | null },
  role: OrgRole,
): Promise<HrJobPayChangeOutcome<HrJobPayChangeView>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const built = buildJobPayChangeCancelInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.jobPayChange.cancel(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function applyDueJobPayChanges(
  deps: HrJobPayChangeActionDeps,
  role: OrgRole,
  params?: {
    asOfDate?: string | null;
    employeeId?: string | null;
    legalEntityId?: string | null;
    changeId?: string | null;
  },
): Promise<HrJobPayChangeOutcome<HrJobPayChangeApplyDueResult>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const value = await deps.client.hr.jobPayChange.applyDue(
      buildJobPayChangeApplyDueInput(params),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function requestJobPayChangeBrief(
  deps: HrJobPayChangeActionDeps,
  params: {
    changeId?: string | null;
    draft?: HrJobPayChangePreviewInput | null;
    lang: Locale;
    checksOnly?: boolean;
  },
  role: OrgRole,
): Promise<HrJobPayChangeOutcome<HrJobPayChangeBriefResult>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const built = buildJobPayChangeBriefInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.jobPayChange.brief(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function loadEmployeeLifecycleTimeline(
  deps: HrJobPayChangeActionDeps,
  params: { employeeId: string; includeSalary: boolean },
  role: OrgRole,
): Promise<HrJobPayChangeOutcome<HrTimelineResult>> {
  if (!canManageJobPayChanges(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const built = buildEmployeeTimelineInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.timeline.get(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}
