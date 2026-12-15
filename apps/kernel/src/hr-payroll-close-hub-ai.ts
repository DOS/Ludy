// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 28C S28C-1 (#9005) Ly Monthly Payroll Close & pre-disbursement
// readiness auditor (`hr.payroll_close_audit`):
// executes `hr.payroll.close_hub.read`, strips ALL UUIDs, legal entity names, bank accounts,
// employee names/codes, CCCD/MST/BHXH refs, and VND amounts/deltas before passing ONLY month
// (`YYYY-MM`), overallStatus, 6 gate statuses, integer counts, and boolean tie-out flags to
// `@ludy/agent`, runs `auditPayrollCloseWithLy` under `guardAiMeter` + `withAiScope`, records
// zero-PII audit via `hr.payroll.close_hub.ai_audit`, and degrades deterministically when AI is
// off/killed/over budget.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  auditPayrollCloseWithLy,
  buildDeterministicPayrollCloseAuditBrief,
  withAiScope,
  type AiMeter,
  type HrPayrollCloseAuditDeterministicBrief,
  type HrPayrollCloseAuditPromptInput,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrPayrollCloseAiMode,
  HrPayrollCloseGateId,
  HrPayrollCloseHubAiAuditCommandInput,
  HrPayrollCloseHubAiStatusInput,
  HrPayrollCloseHubAiStatusResult,
  HrPayrollCloseHubAuditInput,
  HrPayrollCloseHubAuditResult,
  HrPayrollCloseHubReadInput,
  HrPayrollCloseHubResult,
  HrPayrollCloseStepStatus,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrPayrollCloseHubAi {
  reader: Partial<Pick<InboxReader, 'hrPayrollCloseAudit'>> | null;
  budget: DraftBudget;
}

export interface HrPayrollCloseHubAiPorts {
  readHub: (input: HrPayrollCloseHubReadInput) => Promise<HrPayrollCloseHubResult>;
  recordAudit: (input: HrPayrollCloseHubAiAuditCommandInput) => Promise<unknown>;
  readAiStatus: (input: HrPayrollCloseHubAiStatusInput) => Promise<HrPayrollCloseHubAiStatusResult>;
}

export function hrPayrollCloseHubAi(
  reader: HrPayrollCloseHubAi['reader'],
  budget: DraftBudget,
): HrPayrollCloseHubAi {
  return { reader, budget };
}

class HrPayrollCloseHubAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrPayrollCloseHubAiStoppedError';
  }
}

function isRateLimitError(error: unknown): boolean {
  return (
    (error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429)) ||
    (typeof error === 'object' &&
      error !== null &&
      ((error as { status?: unknown }).status === 429 ||
        (error as { statusCode?: unknown }).statusCode === 429 ||
        (error as { code?: unknown }).code === 'RATE_LIMITED'))
  );
}

function addForbiddenMoneyVariants(
  set: Set<string>,
  raw: string | null | undefined,
  allowedCompactHaystack: string,
): void {
  if (!raw) return;
  const trimmed = raw.trim().replace(/^-/, '');
  let clean = trimmed;
  if (clean.includes('.') && clean.includes(',')) {
    clean =
      clean.lastIndexOf('.') > clean.lastIndexOf(',')
        ? clean.replace(/,/g, '')
        : clean.replace(/\./g, '').replace(',', '.');
  } else if ((clean.match(/\./g) ?? []).length > 1) {
    clean = clean.replace(/\./g, '');
  } else if ((clean.match(/,/g) ?? []).length > 1) {
    clean = clean.replace(/,/g, '');
  } else {
    clean = clean.replace(',', '.');
  }
  const intPart = clean.split('.')[0] ?? '';
  if (intPart.length < 4 || /^0+$/.test(intPart)) return;
  if (allowedCompactHaystack.includes(intPart)) return;
  set.add(intPart);
  if (trimmed !== intPart && !allowedCompactHaystack.includes(trimmed.replace(/[.,]/g, ''))) {
    set.add(trimmed);
  }
  const groupedDot = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const groupedComma = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (groupedDot !== intPart) set.add(groupedDot);
  if (groupedComma !== intPart) set.add(groupedComma);
}

function collectForbiddenFromCloseHub(hub: HrPayrollCloseHubResult): string[] {
  const forbidden = new Set<string>();
  const allowedCompactHaystack = [hub.month, hub.month.replace('-', '')].join('|');

  forbidden.add(hub.legalEntityId);
  const entityName = hub.legalEntityName.trim();
  if (
    entityName.length >= 4 &&
    !allowedCompactHaystack.includes(entityName.replace(/[\s.,\-_]/g, ''))
  ) {
    forbidden.add(entityName);
  }
  if (hub.gates.runApproval.runId) {
    forbidden.add(hub.gates.runApproval.runId);
  }

  const { totals } = hub.gates.runApproval;
  addForbiddenMoneyVariants(forbidden, totals.gross, allowedCompactHaystack);
  addForbiddenMoneyVariants(forbidden, totals.employeeInsurance, allowedCompactHaystack);
  addForbiddenMoneyVariants(forbidden, totals.pit, allowedCompactHaystack);
  addForbiddenMoneyVariants(forbidden, totals.net, allowedCompactHaystack);
  addForbiddenMoneyVariants(forbidden, totals.employerCost, allowedCompactHaystack);
  addForbiddenMoneyVariants(
    forbidden,
    hub.gates.glReconcile.glTotalDelta,
    allowedCompactHaystack,
  );
  addForbiddenMoneyVariants(forbidden, hub.gates.bhxhC12.c12TotalDelta, allowedCompactHaystack);

  return [...forbidden];
}

function stepStatusOf(
  hub: HrPayrollCloseHubResult,
  id: HrPayrollCloseGateId,
): HrPayrollCloseStepStatus {
  return hub.steps.find((s) => s.id === id)?.status ?? 'pending';
}

export async function runHrPayrollCloseAuditWithLy(
  ai: HrPayrollCloseHubAi,
  ports: HrPayrollCloseHubAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPayrollCloseHubAuditInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions | undefined,
): Promise<HrPayrollCloseHubAuditResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đã đăng nhập mới chạy được rà soát chốt lương',
    );
  }

  const lang = input.lang ?? 'vi';
  const hub = await ports.readHub({
    month: input.month,
    ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
  });

  // Strip legalEntityId, legalEntityName, runId, and ALL VND totals/deltas before calling @ludy/agent.
  const promptInput: HrPayrollCloseAuditPromptInput = {
    language: lang,
    source: {
      month: hub.month,
      overallStatus: hub.overallStatus,
      completedStagesCount: hub.completedStagesCount,
      readinessPct: hub.readinessPct,
      blockingCount: hub.blockingCount,
      warningCount: hub.warningCount,
      runApproval: {
        status: stepStatusOf(hub, 'run_approval'),
        runState: hub.gates.runApproval.runState,
        headcount: hub.gates.runApproval.headcount,
        refusedLinesCount: hub.gates.runApproval.refusedLinesCount,
        hasPriorApprovedRun: hub.gates.runApproval.hasPriorApprovedRun,
        varianceWarningCount: hub.gates.runApproval.varianceWarningCount,
        varianceAnomalyCount: hub.gates.runApproval.varianceAnomalyCount,
      },
      precloseInputs: {
        status: stepStatusOf(hub, 'preclose_inputs'),
        pendingLeaveCount: hub.gates.precloseInputs.pendingLeaveCount,
        pendingOvertimeCount: hub.gates.precloseInputs.pendingOvertimeCount,
        pendingAttendanceCorrectionsCount:
          hub.gates.precloseInputs.pendingAttendanceCorrectionsCount,
        timesheetFrozen: hub.gates.precloseInputs.timesheetFrozen,
        unsettledOffboardingCount: hub.gates.precloseInputs.unsettledOffboardingCount,
      },
      glReconcile: {
        status: stepStatusOf(hub, 'gl_reconcile'),
        glStatus: hub.gates.glReconcile.status,
        voucherPosted: hub.gates.glReconcile.voucherPosted,
        glMatched: hub.gates.glReconcile.status === 'matched',
      },
      bhxhC12: {
        status: stepStatusOf(hub, 'bhxh_c12'),
        bhxhStatus: hub.gates.bhxhC12.status,
        c12Imported: hub.gates.bhxhC12.c12Imported,
        c12Matched: hub.gates.bhxhC12.status === 'matched',
        d02MovementCount: hub.gates.bhxhC12.d02MovementCount,
        missingInsuranceNumberCount: hub.gates.bhxhC12.missingInsuranceNumberCount,
      },
      disbursementBank: {
        status: stepStatusOf(hub, 'disbursement_bank'),
        payableCount: hub.gates.disbursementBank.payableCount,
        bankReadyCount: hub.gates.disbursementBank.bankReadyCount,
        missingBankCount: hub.gates.disbursementBank.missingBankCount,
        hasBankTemplate: hub.gates.disbursementBank.hasBankTemplate,
        paymentVoucherStatus: hub.gates.disbursementBank.paymentVoucherStatus,
        paymentVerified: hub.gates.disbursementBank.paymentVoucherStatus === 'verified',
      },
      payslipDelivery: {
        status: stepStatusOf(hub, 'payslip_delivery'),
        publishedCount: hub.gates.payslipDelivery.publishedCount,
        confirmedCount: hub.gates.payslipDelivery.confirmedCount,
        disputedCount: hub.gates.payslipDelivery.disputedCount,
        emailedCount: hub.gates.payslipDelivery.emailedCount,
        failedEmailCount: hub.gates.payslipDelivery.failedEmailCount,
      },
    },
  };

  let deterministic: HrPayrollCloseAuditDeterministicBrief;
  try {
    deterministic = buildDeterministicPayrollCloseAuditBrief(promptInput);
  } catch {
    deterministic = {
      summary:
        lang === 'vi'
          ? `Không thể tạo tóm tắt tự động kiểm tra chốt lương cho kỳ ${hub.month}.`
          : `Unable to generate deterministic payroll close audit summary for ${hub.month}.`,
      highlights: [],
      nextActions: [],
      usedAi: false,
    };
  }

  const finish = async (
    aiMode: HrPayrollCloseAiMode,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrPayrollCloseHubAuditResult> => {
    try {
      await ports.recordAudit({
        month: hub.month,
        legalEntityId: hub.legalEntityId,
        overallStatus: hub.overallStatus,
        aiMode,
        blockingCount: hub.blockingCount,
        warningCount: hub.warningCount,
      });
    } catch (error: unknown) {
      console.error(
        '[hr-payroll-close-hub-ai] audit write failed',
        error instanceof Error ? error.message : String(error),
      );
    }

    return {
      ai: aiMode,
      tainted: true,
      month: hub.month,
      legalEntityId: hub.legalEntityId,
      overallStatus: hub.overallStatus,
      completedStagesCount: hub.completedStagesCount,
      readinessPct: hub.readinessPct,
      blockingCount: hub.blockingCount,
      warningCount: hub.warningCount,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
    };
  };

  try {
    const deterministicOutcome = await auditPayrollCloseWithLy(promptInput, {
      aiEnabled: false,
    });
    deterministic = deterministicOutcome.deterministic;
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) {
      return finish('error', null, null, null);
    }
    throw error;
  }

  const reader = ai.reader;
  const ask = reader?.hrPayrollCloseAudit;
  if (input.withAi === false || !reader || !ask) {
    return finish('off', null, null, null);
  }

  const statusInput: HrPayrollCloseHubAiStatusInput = { legalEntityId: hub.legalEntityId };
  const aiStatus = await ports.readAiStatus(statusInput);
  if (aiStatus.aiStopped) {
    return finish('off', null, null, null);
  }
  if (aiStatus.aiBudgetSpent) {
    return finish('over_budget', null, null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('over_budget', null, null, null);
  }

  const forbidden = collectForbiddenFromCloseHub(hub);

  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: async () => (await ports.readAiStatus(statusInput)).aiStopped,
      stoppedError: () => new HrPayrollCloseHubAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, promptInput, { forbidden }),
    );

    if ((await ports.readAiStatus(statusInput)).aiStopped) {
      throw new HrPayrollCloseHubAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.status === 'over_budget') return finish('over_budget', null, null, null);
      if (out.status === 'off') return finish('off', null, null, null);
      return finish('error', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrPayrollCloseHubAiStoppedError) {
      return finish('off', null, null, null);
    }
    if (error instanceof PayrollPromptLeakError) {
      ticket.refund?.();
      return finish('error', null, null, null);
    }
    if (
      error instanceof AiBudgetExhaustedError ||
      (error instanceof DomainError && error.code === 'AI_BUDGET_EXHAUSTED')
    ) {
      return finish('over_budget', null, null, null);
    }
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (
      error instanceof DomainError &&
      (error.status === 401 || error.status === 403 || error.status === 404)
    ) {
      throw error;
    }
    if (isRateLimitError(error)) {
      return finish('error', null, null, null);
    }
    return finish('error', null, null, null);
  } finally {
    ticket.release();
  }
}
