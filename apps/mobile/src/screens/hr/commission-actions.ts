// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for Stage 39C Sales Commissions:
// rep self-service commission statement, owner/L1 manager approval queue, approve/reject,
// and optional task-framed Ly commission brief with strict salary isolation (issue #10858).

import type { LudyClient } from '@ludy/client';
import type { Locale } from '../approvals/format.ts';
import {
  buildCommissionApprovalListInput,
  buildCommissionApproveInput,
  buildCommissionBriefInput,
  buildCommissionRejectInput,
  buildSelfCommissionListInput,
  classifyCommissionError,
  type CommissionFailureReason,
  type HrCommissionBriefResult,
  type HrCommissionLineKind,
  type HrCommissionLineStatus,
  type HrCommissionStatementActionResult,
  type HrCommissionStatementListResult,
  type HrSelfCommissionStatementListResult,
} from './commission-model.ts';

export interface HrCommissionActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

export type HrCommissionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: CommissionFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrCommissionOutcome<T> {
  const classified = classifyCommissionError(error);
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
 * Loads the authenticated employee's own monthly sales commission statement.
 * Strictly salary-isolated: never queries salary, payslips, BHXH, or PIT.
 */
export async function loadHrSelfCommissionStatement(
  deps: HrCommissionActionDeps,
  input?: {
    periodMonth?: string | null;
    status?: HrCommissionLineStatus;
    cursor?: string | null;
    limit?: number;
  },
): Promise<HrCommissionOutcome<HrSelfCommissionStatementListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.commission.statement.list(
      buildSelfCommissionListInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

/**
 * Loads sales commission statement lines for owner/admin or L1 department manager approval.
 * Server enforces department scoping for L1 managers and returns zero salary or payroll fields.
 */
export async function loadHrCommissionStatementsForApproval(
  deps: HrCommissionActionDeps,
  input?: {
    legalEntityId?: string | null;
    periodMonth?: string | null;
    employeeId?: string | null;
    departmentId?: string | null;
    status?: HrCommissionLineStatus;
    lineKind?: HrCommissionLineKind;
    limit?: number;
  },
): Promise<HrCommissionOutcome<HrCommissionStatementListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.commission.statement.list(
      buildCommissionApprovalListInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function approveHrCommissionStatementLine(
  deps: HrCommissionActionDeps,
  lineId: string,
  decisionNote?: string | null,
): Promise<HrCommissionOutcome<HrCommissionStatementActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildCommissionApproveInput(lineId, decisionNote);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.commission.statement.approve(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function rejectHrCommissionStatementLine(
  deps: HrCommissionActionDeps,
  lineId: string,
  decisionNote: string | null | undefined,
): Promise<HrCommissionOutcome<HrCommissionStatementActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildCommissionRejectInput(lineId, decisionNote);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.commission.statement.reject(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function requestHrCommissionBrief(
  deps: HrCommissionActionDeps,
  params: {
    legalEntityId?: string | null;
    periodMonth?: string | null;
    departmentId?: string | null;
    lang: Locale;
  },
): Promise<HrCommissionOutcome<HrCommissionBriefResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.commission.brief(buildCommissionBriefInput(params));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}
