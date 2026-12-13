// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 27 S27-1 (#8650) Ly coworker (`hr.offboarding_blocker_explain`):
// reads `hr.offboarding.settlement_hub`, strips ALL employee rows, names, job titles, departments,
// entity names, and UUIDs before passing aggregate counts & decimal totals to `@ludy/agent`,
// executes `askOffboardingBlockersExplain` under `guardAiMeter` + `withAiScope`, records non-PII
// audit via `hr.offboarding.ai_audit`, and falls back deterministically when AI is off or over budget.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askOffboardingBlockersExplain,
  buildDeterministicOffboardingBlockersBrief,
  withAiScope,
  type AiMeter,
  type HrOffboardingExplainDeterministicBrief,
  type HrOffboardingExplainPromptInput,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrOffboardingAiAuditInput,
  HrOffboardingExplainBlockersInput,
  HrOffboardingExplainBlockersResult,
  HrOffboardingHubAiState,
  HrOffboardingSettlementHubInput,
  HrOffboardingSettlementHubResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrOffboardingBlockerAi {
  reader: Partial<Pick<InboxReader, 'hrOffboardingExplain'>> | null;
  budget: DraftBudget;
}

export interface HrOffboardingBlockerAiPorts {
  readSource: (input: HrOffboardingSettlementHubInput) => Promise<HrOffboardingSettlementHubResult>;
  recordAudit: (input: HrOffboardingAiAuditInput) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrOffboardingBlockerAi(
  reader: HrOffboardingBlockerAi['reader'],
  budget: DraftBudget,
): HrOffboardingBlockerAi {
  return { reader, budget };
}

class HrOffboardingBlockerAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrOffboardingBlockerAiStoppedError';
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

export async function explainHrOffboardingBlockersWithLy(
  ai: HrOffboardingBlockerAi,
  ports: HrOffboardingBlockerAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrOffboardingExplainBlockersInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions | undefined,
): Promise<HrOffboardingExplainBlockersResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đã đăng nhập mới xem được giải trình mục chặn nghỉ việc',
    );
  }

  const lang = input.lang ?? 'vi';
  const source = await ports.readSource({
    month: input.month,
    ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
  });

  // Strip employees[], legalEntityId, legalEntityName, and all UUIDs before passing anything to @ludy/agent.
  const promptInput: HrOffboardingExplainPromptInput = {
    language: lang,
    source: {
      month: source.month,
      employeeCount: source.totals.employeeCount,
      readyCount: source.totals.readyCount,
      blockedCount: source.totals.blockedCount,
      erasedCount: source.totals.erasedCount,
      estimatedFinalPayNet: source.totals.estimatedFinalPayNet,
      unusedLeaveDays: source.totals.unusedLeaveDays,
      leavePayoutEstimate: source.totals.leavePayoutEstimate,
      openAdvanceClawbackTotal: source.totals.openAdvanceClawbackTotal,
      severanceEstimate: source.totals.severanceEstimate,
      totalNetPayable: source.totals.totalNetPayable,
      unreturnedAssetsCount: source.totals.unreturnedAssetsCount,
      pendingTasksCount: source.totals.pendingTasksCount,
      pendingLeaveRequestsCount: source.totals.pendingLeaveRequestsCount,
      pendingAttendanceCorrectionsCount: source.totals.pendingAttendanceCorrectionsCount,
      unconfirmedTimesheetsCount: source.totals.unconfirmedTimesheetsCount,
      openSalaryAdvancesCount: source.totals.openSalaryAdvancesCount,
      cert03IssuedCount: source.totals.cert03IssuedCount,
      cert03EligibleCount: source.totals.cert03EligibleCount,
      cert03MissingTaxCodeCount: source.totals.cert03MissingTaxCodeCount,
      d02ReadyCount: source.totals.d02ReadyCount,
      d02NeedsInsuranceNoCount: source.totals.d02NeedsInsuranceNoCount,
      d02ReportedCount: source.totals.d02ReportedCount,
      settlementNotSyncedCount: source.blockerCounts.settlement_not_synced,
    },
  };

  // Initialize deterministic brief BEFORE calling askOffboardingBlockersExplain so PayrollPromptLeakError degrades cleanly.
  let deterministic: HrOffboardingExplainDeterministicBrief;
  try {
    deterministic = buildDeterministicOffboardingBlockersBrief(promptInput);
  } catch {
    deterministic = {
      summary:
        lang === 'vi'
          ? `Tháng ${source.month}: không thể tạo tóm tắt tự động do dữ liệu số không hợp lệ.`
          : `Month ${source.month}: unable to generate deterministic summary due to invalid numeric data.`,
      highlights: [],
      nextActions: [],
      usedAi: false,
    };
  }

  const finish = async (
    aiState: HrOffboardingHubAiState,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrOffboardingExplainBlockersResult> => {
    try {
      await ports.recordAudit({
        month: source.month,
        legalEntityId: source.legalEntityId,
        outcome: aiState,
        language: lang,
        employeeCount: source.totals.employeeCount,
        blockedCount: source.totals.blockedCount,
        cert03MissingTaxCodeCount: source.totals.cert03MissingTaxCodeCount,
        d02NeedsInsuranceNoCount: source.totals.d02NeedsInsuranceNoCount,
      });
    } catch (error: unknown) {
      console.error(
        '[hr-offboarding-blocker-ai] audit write failed',
        error instanceof Error ? error.message : String(error),
      );
    }

    return {
      ai: aiState,
      tainted: true,
      month: source.month,
      legalEntityId: source.legalEntityId,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
    };
  };

  try {
    const deterministicOutcome = await askOffboardingBlockersExplain(promptInput, {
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
  const ask = reader?.hrOffboardingExplain;
  if (input.withAi === false || !reader || !ask || (await ports.isAiStopped())) {
    return finish('off', null, null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('over_budget', null, null, null);
  }

  const forbiddenSet = new Set<string>();
  if (source.legalEntityId) forbiddenSet.add(source.legalEntityId);
  if (source.legalEntityName && source.legalEntityName.trim().length >= 3) {
    forbiddenSet.add(source.legalEntityName.trim());
  }
  for (const emp of source.employees) {
    forbiddenSet.add(emp.employeeId);
    if (emp.displayName.trim().length >= 2) forbiddenSet.add(emp.displayName.trim());
    if (emp.jobTitle && emp.jobTitle.trim().length >= 4) forbiddenSet.add(emp.jobTitle.trim());
    if (emp.departmentName && emp.departmentName.trim().length >= 4) {
      forbiddenSet.add(emp.departmentName.trim());
    }
    if (emp.payrollRunId) forbiddenSet.add(emp.payrollRunId);
    if (emp.payrollLineId) forbiddenSet.add(emp.payrollLineId);
  }
  const forbidden = [...forbiddenSet];

  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: () => ports.isAiStopped(),
      stoppedError: () => new HrOffboardingBlockerAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, promptInput, { forbidden }),
    );

    if (await ports.isAiStopped()) {
      throw new HrOffboardingBlockerAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.status === 'over_budget') return finish('over_budget', null, null, null);
      if (out.status === 'off') return finish('off', null, null, null);
      return finish('error', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrOffboardingBlockerAiStoppedError) {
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
