// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for mobile HR People & Docs (issue #9620):
// Team Directory, Who's Out calendar, Policy Acknowledgements, and Assigned Assets.

import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildAbsencesAskInput,
  buildDirectoryAskInput,
  buildSelfAssetAcknowledgeInput,
  buildSelfAssetsListInput,
  buildSelfPolicyAcknowledgeInput,
  buildSelfPolicyListInput,
  classifyPeopleDocsError,
  type HrPolicyAckStatus,
  type HrSelfAssetAcknowledgeResult,
  type HrSelfAssetsListResult,
  type HrSelfPolicyItem,
  type HrSelfPolicyListResult,
  type HrTeamAbsencesResult,
  type HrTeamDirectoryResult,
  type PeopleDocsFailureReason,
  type PolicyFilter,
} from './people-docs-model.ts';

export type PeopleDocsActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: PeopleDocsFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapPeopleDocsError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): PeopleDocsActionOutcome<T> {
  const classified = classifyPeopleDocsError(error);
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

export async function loadHrTeamDirectory(
  deps: HrActionDeps,
  input?: {
    legalEntityId?: string | null;
    departmentId?: string | null;
    search?: string | null;
  },
): Promise<PeopleDocsActionOutcome<HrTeamDirectoryResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.team.directory(buildDirectoryAskInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapPeopleDocsError(error, deps.onKernelError);
  }
}

export async function loadHrTeamAbsences(
  deps: HrActionDeps,
  input: {
    startOn: string;
    endOn: string;
    legalEntityId?: string | null;
    departmentId?: string | null;
  },
): Promise<PeopleDocsActionOutcome<HrTeamAbsencesResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildAbsencesAskInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.team.absences(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPeopleDocsError(error, deps.onKernelError);
  }
}

export async function loadHrSelfPolicies(
  deps: HrActionDeps,
  input?: {
    status?: PolicyFilter | HrPolicyAckStatus | null;
    limit?: number;
  },
): Promise<PeopleDocsActionOutcome<HrSelfPolicyListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.policies.list(buildSelfPolicyListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapPeopleDocsError(error, deps.onKernelError);
  }
}

export async function submitHrSelfPolicyAcknowledge(
  deps: HrActionDeps,
  input: { acknowledgementId: string },
): Promise<PeopleDocsActionOutcome<HrSelfPolicyItem>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfPolicyAcknowledgeInput(input.acknowledgementId);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.policies.acknowledge(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPeopleDocsError(error, deps.onKernelError);
  }
}

export async function loadHrSelfAssets(
  deps: HrActionDeps,
): Promise<PeopleDocsActionOutcome<HrSelfAssetsListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.assets.list(buildSelfAssetsListInput());
    return { ok: true, value };
  } catch (error) {
    return mapPeopleDocsError(error, deps.onKernelError);
  }
}

export async function submitHrSelfAssetAcknowledge(
  deps: HrActionDeps,
  input: { assetId: string; note?: string | null },
): Promise<PeopleDocsActionOutcome<HrSelfAssetAcknowledgeResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfAssetAcknowledgeInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.assets.acknowledge(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPeopleDocsError(error, deps.onKernelError);
  }
}
