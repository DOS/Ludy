// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client oRPC actions for Mobile Payroll Close Hub, zero-PII metered Ly pre-disbursement
// audit, zero-PII bank readiness summary, and MFA-gated VietQR payout list (issue #9664).

import type { LudyClient } from '@ludy/client';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  canAccessHrSelfService,
  classifyHrActionError,
  type HrActionFailureReason,
} from './model.ts';
import {
  buildApprovePayrollRunInput,
  buildAttendancePayPreviewInput,
  buildBranchPayrollCostInput,
  buildGlobalPayrollBriefInput,
  buildGuidedPayrollBriefInput,
  buildGuidedPayrollPublishPayslipsInput,
  buildGuidedPayrollStateInput,
  buildGuidedPayrollSyncAllInput,
  buildPayrollCloseHubAiStatusInput,
  buildPayrollCloseHubAuditInput,
  buildPayrollCloseHubReadInput,
  buildPayrollRunIdInput,
  buildPayrollRunsListInput,
  buildRetryFailedPayslipEmailsInput,
  buildSelfAttendancePayInput,
  canAccessPayrollClose,
  classifyPayrollCloseError,
  extractFailedPayslipEmailEmployeeIds,
  type HrAttendancePayPreviewResult,
  type HrBankFileSummary,
  type HrBranchPayrollCostResult,
  type HrGlobalPayrollAiStatusResult,
  type HrGlobalPayrollBriefResult,
  type HrPayrollCloseHubAiStatus,
  type HrPayrollCloseHubAuditResult,
  type HrPayrollCloseHubResult,
  type HrPayrollGuidedAiStatusResult,
  type HrPayrollGuidedBriefResult,
  type HrPayrollGuidedPublishPayslipsResult,
  type HrPayrollGuidedStateResult,
  type HrPayrollGuidedSyncAllResult,
  type HrPayrollRunApproveResult,
  type HrPayrollRunListResult,
  type HrPayrollVietQrList,
  type HrPayslipEmailSendResult,
  type HrSelfAttendancePayResult,
  type PayrollCloseFailureReason,
} from './payroll-close-model.ts';

export interface PayrollCloseActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  isGateUnlocked?: () => boolean;
  onKernelError?: (error: unknown) => void;
}

export type PayrollCloseActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: PayrollCloseFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function guardGateAndNetwork<T>(
  deps: PayrollCloseActionDeps,
): PayrollCloseActionOutcome<T> | null {
  if (deps.isGateUnlocked && !deps.isGateUnlocked()) {
    return { ok: false, reason: 'biometric-locked' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  return null;
}

function mapPayrollCloseError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): PayrollCloseActionOutcome<T> {
  const classified = classifyPayrollCloseError(error);
  if (classified.reason === 'auth') {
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

export async function loadHrPayrollRunsList(
  deps: PayrollCloseActionDeps,
  params?: { limit?: number; legalEntityId?: string | null },
): Promise<PayrollCloseActionOutcome<HrPayrollRunListResult>> {
  const blocked = guardGateAndNetwork<HrPayrollRunListResult>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.payroll.runs.list(buildPayrollRunsListInput(params));
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function loadHrPayrollCloseHub(
  deps: PayrollCloseActionDeps,
  params: { month: string; legalEntityId?: string | null },
): Promise<PayrollCloseActionOutcome<HrPayrollCloseHubResult>> {
  const blocked = guardGateAndNetwork<HrPayrollCloseHubResult>(deps);
  if (blocked) return blocked;
  const built = buildPayrollCloseHubReadInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.closeHub.read(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function loadHrPayrollCloseHubAiStatus(
  deps: PayrollCloseActionDeps,
  params?: { legalEntityId?: string | null },
): Promise<PayrollCloseActionOutcome<HrPayrollCloseHubAiStatus>> {
  const blocked = guardGateAndNetwork<HrPayrollCloseHubAiStatus>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.payroll.closeHub.aiStatus(
      buildPayrollCloseHubAiStatusInput(params),
    );
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function runHrPayrollCloseHubAudit(
  deps: PayrollCloseActionDeps,
  params: { month: string; legalEntityId?: string | null; lang: Locale; withAi?: boolean },
): Promise<PayrollCloseActionOutcome<HrPayrollCloseHubAuditResult>> {
  const blocked = guardGateAndNetwork<HrPayrollCloseHubAuditResult>(deps);
  if (blocked) return blocked;
  const built = buildPayrollCloseHubAuditInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.closeHub.audit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function loadHrPayrollBankFileSummary(
  deps: PayrollCloseActionDeps,
  runId: string,
): Promise<PayrollCloseActionOutcome<HrBankFileSummary>> {
  const blocked = guardGateAndNetwork<HrBankFileSummary>(deps);
  if (blocked) return blocked;
  const built = buildPayrollRunIdInput(runId);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.bankFileSummary(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function loadHrPayrollVietQrList(
  deps: PayrollCloseActionDeps,
  runId: string,
): Promise<PayrollCloseActionOutcome<HrPayrollVietQrList>> {
  const blocked = guardGateAndNetwork<HrPayrollVietQrList>(deps);
  if (blocked) return blocked;
  const built = buildPayrollRunIdInput(runId);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.vietqrList(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function loadHrGlobalPayrollAiStatus(
  deps: PayrollCloseActionDeps,
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrGlobalPayrollAiStatusResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrGlobalPayrollAiStatusResult>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.payroll.globalAiStatus({});
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function runHrGlobalPayrollBrief(
  deps: PayrollCloseActionDeps,
  params: { runId: string; lang: Locale },
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrGlobalPayrollBriefResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrGlobalPayrollBriefResult>(deps);
  if (blocked) return blocked;
  const built = buildGlobalPayrollBriefInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.globalBrief(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function loadHrBranchPayrollCost(
  deps: PayrollCloseActionDeps,
  params?: {
    runId?: string | null;
    month?: string | null;
    legalEntityId?: string | null;
    lang?: Locale;
  },
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrBranchPayrollCostResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrBranchPayrollCostResult>(deps);
  if (blocked) return blocked;
  const built = buildBranchPayrollCostInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.branchCost.get(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function loadHrAttendancePayPreview(
  deps: PayrollCloseActionDeps,
  runId: string,
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrAttendancePayPreviewResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrAttendancePayPreviewResult>(deps);
  if (blocked) return blocked;
  const built = buildAttendancePayPreviewInput(runId);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.attendancePay.preview(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function loadHrGuidedPayrollState(
  deps: PayrollCloseActionDeps,
  params?: { runId?: string | null; month?: string | null; legalEntityId?: string | null },
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrPayrollGuidedStateResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrPayrollGuidedStateResult>(deps);
  if (blocked) return blocked;
  const built = buildGuidedPayrollStateInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.guided.state(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function loadHrGuidedPayrollAiStatus(
  deps: PayrollCloseActionDeps,
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrPayrollGuidedAiStatusResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrPayrollGuidedAiStatusResult>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.payroll.guided.aiStatus({});
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function runHrGuidedPayrollSyncAll(
  deps: PayrollCloseActionDeps,
  params?: {
    runId?: string | null;
    month?: string | null;
    legalEntityId?: string | null;
    openIfMissing?: boolean;
    workingDays?: string | null;
  },
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrPayrollGuidedSyncAllResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrPayrollGuidedSyncAllResult>(deps);
  if (blocked) return blocked;
  const built = buildGuidedPayrollSyncAllInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.guided.syncAll(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function runHrGuidedPayrollBrief(
  deps: PayrollCloseActionDeps,
  params: { runId?: string | null; month?: string | null; legalEntityId?: string | null; lang: Locale },
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrPayrollGuidedBriefResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrPayrollGuidedBriefResult>(deps);
  if (blocked) return blocked;
  const built = buildGuidedPayrollBriefInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.guided.brief(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function approveHrPayrollRun(
  deps: PayrollCloseActionDeps,
  params: { runId: string; fingerprint: string; acceptFlags?: boolean },
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrPayrollRunApproveResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrPayrollRunApproveResult>(deps);
  if (blocked) return blocked;
  const built = buildApprovePayrollRunInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.runs.approve(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function publishHrGuidedPayslips(
  deps: PayrollCloseActionDeps,
  params: {
    runId: string;
    publishReceipts?: boolean;
    sendEmails?: boolean;
    notifyChat?: boolean;
  },
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrPayrollGuidedPublishPayslipsResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrPayrollGuidedPublishPayslipsResult>(deps);
  if (blocked) return blocked;
  const built = buildGuidedPayrollPublishPayslipsInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.payroll.guided.publishPayslips(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export async function retryFailedHrPayslipEmails(
  deps: PayrollCloseActionDeps,
  runId: string,
  role?: OrgRole,
): Promise<PayrollCloseActionOutcome<HrPayslipEmailSendResult>> {
  if (role !== undefined && !canAccessPayrollClose(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  const blocked = guardGateAndNetwork<HrPayslipEmailSendResult>(deps);
  if (blocked) return blocked;
  const runBuilt = buildPayrollRunIdInput(runId);
  if (!runBuilt.ok) return { ok: false, reason: runBuilt.reason };
  try {
    const list = await deps.client.hr.payroll.payslips.emailList(runBuilt.payload);
    const failedEmployeeIds = extractFailedPayslipEmailEmployeeIds(list.rows);
    if (failedEmployeeIds.length === 0) {
      return {
        ok: true,
        value: {
          runId: runBuilt.payload.runId,
          noticeKind: 'payslip',
          queuedCount: 0,
          skippedAlreadySentCount: 0,
          skippedInFlightCount: 0,
          skippedFailedCount: 0,
          skippedNoEmailCount: 0,
          suppressedCount: 0,
        },
      };
    }
    const built = buildRetryFailedPayslipEmailsInput(runBuilt.payload.runId, failedEmployeeIds);
    if (!built.ok) return { ok: false, reason: built.reason };
    const value = await deps.client.hr.payroll.payslips.emailSend(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapPayrollCloseError(error, deps.onKernelError);
  }
}

export interface SelfAttendancePayActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

export type SelfAttendancePayFailureReason = HrActionFailureReason | 'invalid-month';

export type SelfAttendancePayActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: SelfAttendancePayFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

export async function loadHrSelfAttendancePay(
  deps: SelfAttendancePayActionDeps,
  params?: { month?: string | null },
  role?: OrgRole,
): Promise<SelfAttendancePayActionOutcome<HrSelfAttendancePayResult>> {
  if (role !== undefined && !canAccessHrSelfService(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  const built = buildSelfAttendancePayInput(params);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.attendancePay.get(built.payload);
    return { ok: true, value };
  } catch (error) {
    const classified = classifyHrActionError(error);
    if (classified.reason === 'auth') {
      deps.onKernelError?.(error);
    }
    return {
      ok: false,
      reason: classified.reason,
      code: classified.code,
      status: classified.status,
      message: classified.message,
    };
  }
}
