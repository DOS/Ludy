// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for mobile HR payslips, receipts, self-hub MoM variance,
// 03/TNCN summary, and zero-PII Ly explainers (issue #9481).

import type { LudyClient } from '@ludy/client';
import type { Locale } from '../approvals/format.ts';
import {
  buildPayslipDisputeInput,
  buildPayslipExplainInput,
  buildPayslipGetInput,
  buildPayslipReceiptRefInput,
  buildPayslipReceiptsListInput,
  buildPayslipsListInput,
  buildSelfHubReadInput,
  buildVarianceExplainInput,
  classifyPayslipActionError,
  type HrCoworkerPayslipExplainResult,
  type HrPayslipDetail,
  type HrSelfHubAiStatus,
  type HrSelfHubReadResult,
  type HrSelfPayslipReceipt,
  type HrSelfPayslipSummary,
  type HrSelfPayslipVarianceExplainResult,
  type PayslipActionFailureReason,
} from './payslips-model.ts';

interface PayslipActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  isGateUnlocked?: () => boolean;
  onKernelError?: (error: unknown) => void;
}

type PayslipActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: PayslipActionFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function guardGateAndNetwork<T>(deps: PayslipActionDeps): PayslipActionOutcome<T> | null {
  if (deps.isGateUnlocked && !deps.isGateUnlocked()) {
    return { ok: false, reason: 'biometric-locked' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  return null;
}

function mapPayslipError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): PayslipActionOutcome<T> {
  const classified = classifyPayslipActionError(error);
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

export async function loadHrSelfPayslipsList(
  deps: PayslipActionDeps,
  limit?: number,
): Promise<PayslipActionOutcome<HrSelfPayslipSummary[]>> {
  const blocked = guardGateAndNetwork<HrSelfPayslipSummary[]>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.payslips.list(buildPayslipsListInput(limit));
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}

export async function loadHrSelfPayslipDetail(
  deps: PayslipActionDeps,
  lineId: string,
): Promise<PayslipActionOutcome<HrPayslipDetail>> {
  const blocked = guardGateAndNetwork<HrPayslipDetail>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.payslips.get(buildPayslipGetInput(lineId));
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}

export async function loadHrSelfPayslipReceipts(
  deps: PayslipActionDeps,
  limit?: number,
): Promise<PayslipActionOutcome<HrSelfPayslipReceipt[]>> {
  const blocked = guardGateAndNetwork<HrSelfPayslipReceipt[]>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.payslips.receipts(
      buildPayslipReceiptsListInput(limit),
    );
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}

export async function markHrPayslipViewed(
  deps: PayslipActionDeps,
  receiptId: string,
): Promise<PayslipActionOutcome<HrSelfPayslipReceipt>> {
  const blocked = guardGateAndNetwork<HrSelfPayslipReceipt>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.payslips.markViewed(
      buildPayslipReceiptRefInput(receiptId),
    );
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}

export async function confirmHrPayslipReceipt(
  deps: PayslipActionDeps,
  receiptId: string,
): Promise<PayslipActionOutcome<HrSelfPayslipReceipt>> {
  const blocked = guardGateAndNetwork<HrSelfPayslipReceipt>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.payslips.confirm(
      buildPayslipReceiptRefInput(receiptId),
    );
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}

export async function disputeHrPayslipReceipt(
  deps: PayslipActionDeps,
  params: { receiptId: string; reason: string },
): Promise<PayslipActionOutcome<HrSelfPayslipReceipt>> {
  const blocked = guardGateAndNetwork<HrSelfPayslipReceipt>(deps);
  if (blocked) return blocked;
  const built = buildPayslipDisputeInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.payslips.dispute(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}

export async function explainHrSelfPayslip(
  deps: PayslipActionDeps,
  params: { lineId: string; lang: Locale },
): Promise<PayslipActionOutcome<HrCoworkerPayslipExplainResult>> {
  const blocked = guardGateAndNetwork<HrCoworkerPayslipExplainResult>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.payslips.explain(buildPayslipExplainInput(params));
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}

export async function loadHrSelfHub(
  deps: PayslipActionDeps,
  taxYear?: number | null,
): Promise<PayslipActionOutcome<HrSelfHubReadResult>> {
  const blocked = guardGateAndNetwork<HrSelfHubReadResult>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.hub.read(buildSelfHubReadInput(taxYear));
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}

export async function loadHrSelfHubAiStatus(
  deps: PayslipActionDeps,
): Promise<PayslipActionOutcome<HrSelfHubAiStatus>> {
  const blocked = guardGateAndNetwork<HrSelfHubAiStatus>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.hub.aiStatus({});
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}

export async function explainHrSelfPayslipVariance(
  deps: PayslipActionDeps,
  params: { taxYear?: number | null; lang: Locale; withAi?: boolean },
): Promise<PayslipActionOutcome<HrSelfPayslipVarianceExplainResult>> {
  const blocked = guardGateAndNetwork<HrSelfPayslipVarianceExplainResult>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.hub.explainVariance(
      buildVarianceExplainInput(params),
    );
    return { ok: true, value };
  } catch (error) {
    return mapPayslipError(error, deps.onKernelError);
  }
}
