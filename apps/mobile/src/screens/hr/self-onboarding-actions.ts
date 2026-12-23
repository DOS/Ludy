// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for Stage 41 S41-4 (issue #11947):
// Owner/Admin Quick-Add Employee + one-time self-onboarding magic link (with retry-without-duplicate),
// Missing-Docs roster list, masked review queue, single-shot MFA plaintext reveal, and 1-tap Approve/Reject.

import type { LudyClient } from '@ludy/client';
import type { ServerPolicy } from '../../config.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  buildEmployeeRosterListInput,
  buildPreboardingShareUrl,
  buildQuickAddEmployeeInput,
  buildSelfOnboardingInviteCreateInput,
  buildSelfOnboardingInviteListInput,
  canManageHrSelfOnboarding,
  classifyAmbiguousEmployeeMatches,
  classifySelfOnboardingError,
  HR_SELF_ONBOARDING_VERIFY_LIMIT,
  isAmbiguousEmployeeAddFailure,
  type AmbiguousEmployeeDraftHint,
  type AmbiguousEmployeeMatch,
  type EphemeralPreboardingLink,
  type HrEmployeeAddResult,
  type HrEmployeeListResult,
  type HrPreboardingInviteActionResult,
  type HrPreboardingInviteApproveResult,
  type HrPreboardingInviteCreated,
  type HrPreboardingInviteDetail,
  type HrPreboardingInviteListResult,
  type HrSelfOnboardingRosterFilter,
  type HrSelfOnboardingStatus,
  type QuickAddEmployeeDraft,
  type SelfOnboardingFailureReason,
} from './self-onboarding-model.ts';

export interface HrSelfOnboardingActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

export type HrSelfOnboardingOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: SelfOnboardingFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrSelfOnboardingOutcome<T> {
  const classified = classifySelfOnboardingError(error);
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

export async function loadHrSelfOnboardingEmployees(
  deps: HrSelfOnboardingActionDeps,
  filter: HrSelfOnboardingRosterFilter,
  role: OrgRole,
): Promise<HrSelfOnboardingOutcome<HrEmployeeListResult>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const value = await deps.client.hr.payroll.employees.list(buildEmployeeRosterListInput(filter));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export interface AmbiguousAddVerificationResult {
  matches: AmbiguousEmployeeMatch[];
  truncated: boolean;
}

/**
 * Loads the unfiltered active roster up to the contract maximum (`limit: 500`) after an
 * ambiguous `employees.add` failure so the UI checks for an already-committed employee
 * independent of the current roster filter pill and distinguishes likely pre-existing
 * same-name employees from the attempted Quick-Add draft.
 */
export async function verifyAmbiguousEmployeeAdd(
  deps: HrSelfOnboardingActionDeps,
  hint: AmbiguousEmployeeDraftHint,
  role: OrgRole,
): Promise<HrSelfOnboardingOutcome<AmbiguousAddVerificationResult>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const rows = await deps.client.hr.payroll.employees.list(
      buildEmployeeRosterListInput('all', HR_SELF_ONBOARDING_VERIFY_LIMIT),
    );
    return {
      ok: true,
      value: {
        matches: classifyAmbiguousEmployeeMatches(rows, hint),
        truncated: rows.length >= HR_SELF_ONBOARDING_VERIFY_LIMIT,
      },
    };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function loadHrSelfOnboardingInvites(
  deps: HrSelfOnboardingActionDeps,
  role: OrgRole,
  status?: HrSelfOnboardingStatus,
): Promise<HrSelfOnboardingOutcome<HrPreboardingInviteListResult>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const value = await deps.client.hr.preboarding.list(
      buildSelfOnboardingInviteListInput(status ? { status } : undefined),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function loadSubmittedSelfOnboardingInvites(
  deps: HrSelfOnboardingActionDeps,
  role: OrgRole,
): Promise<HrSelfOnboardingOutcome<HrPreboardingInviteListResult>> {
  return loadHrSelfOnboardingInvites(deps, role, 'submitted');
}

export async function loadPendingSelfOnboardingInvitesForEmployee(
  deps: HrSelfOnboardingActionDeps,
  employeeId: string,
  role: OrgRole,
): Promise<HrSelfOnboardingOutcome<HrPreboardingInviteListResult>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const cleanEmployeeId = employeeId.trim();
  if (!cleanEmployeeId) {
    return { ok: false, reason: 'validation' };
  }
  try {
    const value = await deps.client.hr.preboarding.list(
      buildSelfOnboardingInviteListInput({ status: 'pending', employeeId: cleanEmployeeId }),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function createQuickAddEmployee(
  deps: HrSelfOnboardingActionDeps,
  draft: QuickAddEmployeeDraft,
  role: OrgRole,
  locale: Locale = 'vi',
): Promise<HrSelfOnboardingOutcome<HrEmployeeAddResult>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const built = buildQuickAddEmployeeInput(draft, locale);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.payroll.employees.add(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function createSelfOnboardingInvite(
  deps: HrSelfOnboardingActionDeps,
  params: {
    employeeId: string;
    displayName?: string | null;
    phone?: string | null;
    expectedStartDate?: string | null;
    expiresInHours?: number;
  },
  role: OrgRole,
): Promise<HrSelfOnboardingOutcome<HrPreboardingInviteCreated>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const cleanEmployeeId = params.employeeId.trim();
  if (!cleanEmployeeId) {
    return { ok: false, reason: 'validation' };
  }
  try {
    const value = await deps.client.hr.preboarding.create(
      buildSelfOnboardingInviteCreateInput({
        ...params,
        employeeId: cleanEmployeeId,
      }),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export type QuickAddAndShareOutcome =
  | {
      ok: true;
      employeeId: string;
      employeeCreated: boolean;
      link: EphemeralPreboardingLink;
    }
  | {
      ok: false;
      reason: SelfOnboardingFailureReason;
      employeeId: string | null;
      employeeCreated: boolean;
      /**
       * True when `employees.add` failed with a network drop, timeout, 5xx, or unknown
       * error where the server may already have committed the new employee record.
       */
      employeeOutcomeUnknown?: boolean;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

/**
 * Creates the employee (unless `existingEmployeeId` is already provided from a prior partial run)
 * and generates a one-time self-onboarding link (`/-/preboard#<token>`).
 * Preserves `employeeId` on link failure so a retry never creates a duplicate employee.
 */
export async function quickAddEmployeeAndGenerateLink(
  deps: HrSelfOnboardingActionDeps,
  params: {
    serverUrl: string;
    draft: QuickAddEmployeeDraft;
    existingEmployeeId?: string | null;
    policy?: ServerPolicy;
    explicitAppUrl?: string | null;
  },
  role: OrgRole,
  locale: Locale = 'vi',
): Promise<QuickAddAndShareOutcome> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden', employeeId: null, employeeCreated: false };
  }
  if (deps.isOffline) {
    return {
      ok: false,
      reason: 'offline',
      employeeId: params.existingEmployeeId?.trim() || null,
      employeeCreated: false,
    };
  }

  let employeeId = params.existingEmployeeId?.trim() || '';
  let employeeCreated = false;
  let resolvedDisplayName = params.draft.displayName.trim();
  let resolvedPhone = params.draft.phone?.trim() || undefined;
  let resolvedStartDate = params.draft.effectiveFrom?.trim() || undefined;

  if (!employeeId) {
    const built = buildQuickAddEmployeeInput(params.draft, locale);
    if (!built.ok) {
      return {
        ok: false,
        reason: built.reason,
        employeeId: null,
        employeeCreated: false,
      };
    }
    resolvedDisplayName = built.payload.displayName;
    resolvedPhone = built.payload.phone;
    resolvedStartDate = built.payload.employment.effectiveFrom;

    try {
      const added = await deps.client.hr.payroll.employees.add(built.payload);
      const createdId = added.employeeId?.trim() ?? '';
      if (!createdId) {
        return {
          ok: false,
          reason: 'refused',
          employeeId: null,
          employeeCreated: false,
        };
      }
      employeeId = createdId;
      employeeCreated = true;
    } catch (error) {
      const mapped = mapError(error, deps.onKernelError);
      const reason: SelfOnboardingFailureReason = mapped.ok ? 'refused' : mapped.reason;
      const status = mapped.ok ? null : (mapped.status ?? null);
      return {
        ok: false,
        reason,
        employeeId: null,
        employeeCreated: false,
        employeeOutcomeUnknown: isAmbiguousEmployeeAddFailure(reason, status),
        ...(mapped.ok
          ? {}
          : { code: mapped.code, status: mapped.status, message: mapped.message }),
      };
    }
  }

  const inviteOutcome = await createSelfOnboardingInvite(
    deps,
    {
      employeeId,
      displayName: resolvedDisplayName,
      phone: resolvedPhone,
      expectedStartDate: resolvedStartDate,
    },
    role,
  );
  if (!inviteOutcome.ok) {
    return {
      ok: false,
      reason: inviteOutcome.reason,
      employeeId,
      employeeCreated,
      code: inviteOutcome.code,
      status: inviteOutcome.status,
      message: inviteOutcome.message,
    };
  }

  const url = buildPreboardingShareUrl(
    params.serverUrl,
    { path: inviteOutcome.value.path, token: inviteOutcome.value.token },
    {
      ...(params.policy !== undefined ? { policy: params.policy } : {}),
      ...(params.explicitAppUrl !== undefined ? { explicitAppUrl: params.explicitAppUrl } : {}),
    },
  );
  if (!url) {
    return {
      ok: false,
      reason: 'invalid-origin',
      employeeId,
      employeeCreated,
    };
  }

  return {
    ok: true,
    employeeId,
    employeeCreated,
    link: {
      inviteId: inviteOutcome.value.inviteId,
      employeeId,
      displayName: resolvedDisplayName,
      url,
      expiresAt: inviteOutcome.value.expiresAt,
    },
  };
}

/**
 * Single-shot reveal of decrypted self-onboarding PII via `hr.preboarding.get`.
 * Strictly zero retry loops: returns `reason: 'kernel-step-up'` when fresh MFA is required.
 */
export async function revealSelfOnboardingInviteDetail(
  deps: HrSelfOnboardingActionDeps,
  inviteId: string,
  role: OrgRole,
): Promise<HrSelfOnboardingOutcome<HrPreboardingInviteDetail>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const cleanId = inviteId.trim();
  if (!cleanId) {
    return { ok: false, reason: 'not-found' };
  }
  try {
    const value = await deps.client.hr.preboarding.get({ inviteId: cleanId });
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function approveSelfOnboardingInvite(
  deps: HrSelfOnboardingActionDeps,
  inviteId: string,
  role: OrgRole,
): Promise<HrSelfOnboardingOutcome<HrPreboardingInviteApproveResult>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const cleanId = inviteId.trim();
  if (!cleanId) {
    return { ok: false, reason: 'not-found' };
  }
  try {
    const value = await deps.client.hr.preboarding.approve({ inviteId: cleanId });
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function rejectSelfOnboardingInvite(
  deps: HrSelfOnboardingActionDeps,
  inviteId: string,
  role: OrgRole,
): Promise<HrSelfOnboardingOutcome<HrPreboardingInviteActionResult>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const cleanId = inviteId.trim();
  if (!cleanId) {
    return { ok: false, reason: 'not-found' };
  }
  try {
    const value = await deps.client.hr.preboarding.reject({ inviteId: cleanId });
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function revokeSelfOnboardingInvite(
  deps: HrSelfOnboardingActionDeps,
  inviteId: string,
  role: OrgRole,
): Promise<HrSelfOnboardingOutcome<HrPreboardingInviteActionResult>> {
  if (!canManageHrSelfOnboarding(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const cleanId = inviteId.trim();
  if (!cleanId) {
    return { ok: false, reason: 'not-found' };
  }
  try {
    const value = await deps.client.hr.preboarding.revoke({ inviteId: cleanId });
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}
