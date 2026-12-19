// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for salary-free branch coverage summaries, 7-day branch gaps,
// and biometric-gated owner/admin estimated VND labor cost (issue #9864).

import type { OrgRole } from '../conversations/model.ts';
import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildBranchGapsInput,
  buildBranchSummaryInput,
  canViewOwnerBranchLaborCost,
  classifyBranchCoverageError,
  extractOwnerBranchLaborCost,
  toSalaryFreeBranchSummary,
  type BranchCoverageFailureReason,
  type HrShiftCoverageBranchGapsResult,
  type OwnerBranchLaborCostSummary,
  type SalaryFreeBranchSummary,
} from './branch-coverage-model.ts';

export type HrBranchCoverageActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: BranchCoverageFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapBranchCoverageError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrBranchCoverageActionOutcome<T> {
  const classified = classifyBranchCoverageError(error);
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

/**
 * Loads `hr.workLocations.summary` and immediately strips any VND labor cost fields before returning,
 * guaranteeing that manager screens and unlocked query caches never hold salary figures.
 */
export async function loadHrSalaryFreeBranchSummary(
  deps: HrActionDeps,
  input?: {
    legalEntityId?: string | null;
    workLocationId?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
  },
): Promise<HrBranchCoverageActionOutcome<SalaryFreeBranchSummary>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const raw = await deps.client.hr.workLocations.summary(buildBranchSummaryInput(input));
    return { ok: true, value: toSalaryFreeBranchSummary(raw) };
  } catch (error) {
    return mapBranchCoverageError(error, deps.onKernelError);
  }
}

export async function loadHrBranchGapsSummary(
  deps: HrActionDeps,
  input?: {
    legalEntityId?: string | null;
    workLocationId?: string | null;
    departmentId?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
  },
): Promise<HrBranchCoverageActionOutcome<HrShiftCoverageBranchGapsResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.shifts.coverage.branchGaps(
      buildBranchGapsInput({ ...input, includeCandidates: false }),
    );
    return { ok: true, value };
  } catch (error) {
    return mapBranchCoverageError(error, deps.onKernelError);
  }
}

/**
 * Loads estimated VND labor cost strictly for owner/admin callers after local biometric unlock.
 * Refuses non-admin roles before touching the network.
 */
export async function loadHrOwnerBranchLaborCost(
  deps: HrActionDeps,
  input: {
    legalEntityId?: string | null;
    workLocationId?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
  },
  role: OrgRole,
): Promise<HrBranchCoverageActionOutcome<OwnerBranchLaborCostSummary | null>> {
  if (!canViewOwnerBranchLaborCost(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const raw = await deps.client.hr.workLocations.summary(buildBranchSummaryInput(input));
    return { ok: true, value: extractOwnerBranchLaborCost(raw, role) };
  } catch (error) {
    return mapBranchCoverageError(error, deps.onKernelError);
  }
}
