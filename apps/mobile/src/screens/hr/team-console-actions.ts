// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for mobile L1 Team Manager Console, batch/single approvals,
// and zero-PII Ly coverage advisor (issue #9482).

import type { Locale } from '../approvals/format.ts';
import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildCleanBatchDecideInput,
  buildCoverageAdviseInput,
  buildSingleDecideInput,
  buildTeamAiStatusInput,
  buildTeamConsoleReadInput,
  classifyTeamActionError,
  type HrApprovalsBatchDecideResult,
  type HrTeamManagerConsoleAiStatusResult,
  type HrTeamManagerConsoleResult,
  type HrTeamManagerCoverageAdviseResult,
  type HrTeamManagerQueueItem,
  type TeamActionFailureReason,
} from './team-console-model.ts';

type TeamActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: TeamActionFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapTeamError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): TeamActionOutcome<T> {
  const classified = classifyTeamActionError(error);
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

export async function loadHrTeamManagerConsole(
  deps: HrActionDeps,
  input?: { departmentId?: string | null; asOfDate?: string | null },
): Promise<TeamActionOutcome<HrTeamManagerConsoleResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.team.managerConsole.read(buildTeamConsoleReadInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapTeamError(error, deps.onKernelError);
  }
}

export async function loadHrTeamAiStatus(
  deps: HrActionDeps,
  input?: { departmentId?: string | null },
): Promise<TeamActionOutcome<HrTeamManagerConsoleAiStatusResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.team.managerConsole.aiStatus(buildTeamAiStatusInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapTeamError(error, deps.onKernelError);
  }
}

export async function requestHrTeamCoverageAdvice(
  deps: HrActionDeps,
  input: {
    departmentId?: string | null;
    asOfDate?: string | null;
    lang: Locale;
    withAi?: boolean;
  },
): Promise<TeamActionOutcome<HrTeamManagerCoverageAdviseResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.team.managerConsole.adviseCoverage(
      buildCoverageAdviseInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapTeamError(error, deps.onKernelError);
  }
}

export async function submitHrTeamBatchDecide(
  deps: HrActionDeps,
  input: {
    items: readonly HrTeamManagerQueueItem[];
    note?: string | null;
  },
): Promise<TeamActionOutcome<HrApprovalsBatchDecideResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildCleanBatchDecideInput(input.items, input.note);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.approvals.batchDecide(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapTeamError(error, deps.onKernelError);
  }
}

export async function submitHrTeamSingleDecide(
  deps: HrActionDeps,
  input: {
    item: HrTeamManagerQueueItem;
    decision: 'approve' | 'reject';
    note?: string | null;
  },
): Promise<TeamActionOutcome<HrApprovalsBatchDecideResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSingleDecideInput(input.item, input.decision, input.note);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.approvals.batchDecide(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapTeamError(error, deps.onKernelError);
  }
}
