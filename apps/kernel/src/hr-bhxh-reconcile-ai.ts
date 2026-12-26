// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 26 S26-1 (#8608) Ly coworker (`hr.payroll_bhxh_reconcile_explain`):
// reads aggregate-only `hr.payroll.bhxh_reconcile.read` (3383/3384/3385-3386/3382, C12 variance,
// D02-LT movements, TK1-TS readiness), strips entity names & UUIDs before passing to `@ludy/agent`,
// executes `askPayrollBhxhReconcileExplain` under `guardAiMeter` + `withAiScope`, records non-PII
// audit via `hr.payroll.bhxh_reconcile.ai_audit`, and falls back deterministically when AI is off or over budget.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askPayrollBhxhReconcileExplain,
  buildDeterministicBhxhReconcileBrief,
  withAiScope,
  type AiMeter,
  type HrPayrollBhxhReconcileDeterministicBrief,
  type HrPayrollBhxhReconcileExplainPromptInput,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrBhxhReconcileAiState,
  HrPayrollBhxhReconcileAiAuditInput,
  HrPayrollBhxhReconcileExplainInput,
  HrPayrollBhxhReconcileExplainResult,
  HrPayrollBhxhReconcileReadInput,
  HrPayrollBhxhReconcileResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrPayrollBhxhReconcileAi {
  reader: Partial<Pick<InboxReader, 'hrPayrollBhxhReconcileExplain'>> | null;
  budget: DraftBudget;
}

export interface HrPayrollBhxhReconcileAiPorts {
  readSource: (input: HrPayrollBhxhReconcileReadInput) => Promise<HrPayrollBhxhReconcileResult>;
  recordAudit: (input: HrPayrollBhxhReconcileAiAuditInput) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrPayrollBhxhReconcileAi(
  reader: HrPayrollBhxhReconcileAi['reader'],
  budget: DraftBudget,
): HrPayrollBhxhReconcileAi {
  return { reader, budget };
}

class HrPayrollBhxhReconcileAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrPayrollBhxhReconcileAiStoppedError';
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

export async function explainHrPayrollBhxhReconcileWithLy(
  ai: HrPayrollBhxhReconcileAi,
  ports: HrPayrollBhxhReconcileAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPayrollBhxhReconcileExplainInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPayrollBhxhReconcileExplainResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đã đăng nhập mới xem được giải trình đối chiếu BHXH theo quỹ',
    );
  }

  const lang = input.lang ?? 'vi';
  const source = await ports.readSource({
    month: input.month,
    ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
  });

  if (source.regime !== 'tt133' && source.regime !== 'tt99') {
    throw new DomainError(
      'HR_GLOBAL_PAYROLL_NOT_ENABLED',
      422,
      'Giải trình đối chiếu BHXH theo quỹ hiện chỉ hỗ trợ chế độ kế toán Việt Nam (TT133/TT99)',
    );
  }

  // Strip legalEntityId, legalEntityName, glWarning, and c12.reconcileId before passing anything to @ludy/agent.
  const promptInput: HrPayrollBhxhReconcileExplainPromptInput = {
    language: lang,
    source: {
      month: source.month,
      regime: source.regime,
      glAvailable: source.glAvailable,
      approvedRunCount: source.approvedRunCount,
      payrollEmployeeTotal: source.payrollEmployeeTotal,
      payrollEmployerTotal: source.payrollEmployerTotal,
      payrollUnionFeeTotal: source.payrollUnionFeeTotal,
      payrollTotalInsurance: source.payrollTotalInsurance,
      funds: source.funds.map((f) => ({
        fund: f.fund,
        accountCode: f.accountCode,
        payrollEmployee: f.payrollEmployee,
        payrollEmployer: f.payrollEmployer,
        payrollTotal: f.payrollTotal,
        glCredit: f.glCredit,
        glDebit: f.glDebit,
        glClosingCredit: f.glClosingCredit,
        delta: f.delta,
        unpaidRemaining: f.unpaidRemaining,
        status: f.status,
      })),
      c12: {
        imported: source.c12.imported,
        status: source.c12.status,
        c12Total: source.c12.c12Total,
        payrollBhxhTotal: source.c12.payrollBhxhTotal,
        diffTotal: source.c12.diffTotal,
        missingCount: source.c12.missingCount,
        extraCount: source.c12.extraCount,
        diffCount: source.c12.diffCount,
      },
      movements: {
        d02Increase: source.movements.d02Increase,
        d02Adjust: source.movements.d02Adjust,
        d02Decrease: source.movements.d02Decrease,
        d02Total: source.movements.d02Total,
      },
      tk1ts: {
        activeEmployeeCount: source.tk1ts.activeEmployeeCount,
        withInsuranceCount: source.tk1ts.withInsuranceCount,
        missingInsuranceCount: source.tk1ts.missingInsuranceCount,
        erasedCount: source.tk1ts.erasedCount,
      },
    },
  };

  // Initialize deterministic brief BEFORE calling validateAndSanitizeSource so PayrollPromptLeakError degrades cleanly without TDZ/500.
  let deterministic: HrPayrollBhxhReconcileDeterministicBrief;
  try {
    deterministic = buildDeterministicBhxhReconcileBrief(promptInput);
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

  const mismatchCount = source.funds.filter((f) => f.status === 'mismatch').length;
  const unpostedCount = source.funds.filter((f) => f.status === 'unposted').length;

  const finish = async (
    aiState: HrBhxhReconcileAiState,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrPayrollBhxhReconcileExplainResult> => {
    try {
      await ports.recordAudit({
        month: source.month,
        legalEntityId: source.legalEntityId,
        regime: source.regime,
        outcome: aiState,
        language: lang,
        mismatchCount,
        unpostedCount,
        c12Imported: source.c12.imported,
        missingInsuranceCount: source.tk1ts.missingInsuranceCount,
      });
    } catch (error: unknown) {
      console.error(
        '[hr-bhxh-reconcile-ai] audit write failed',
        error instanceof Error ? error.message : String(error),
      );
    }

    return {
      ai: aiState,
      tainted: true,
      month: source.month,
      legalEntityId: source.legalEntityId,
      regime: source.regime,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
    };
  };

  try {
    const deterministicOutcome = await askPayrollBhxhReconcileExplain(promptInput, {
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
  const ask = reader?.hrPayrollBhxhReconcileExplain;
  if (input.withAi === false || !reader || !ask || (await ports.isAiStopped())) {
    return finish('off', null, null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('over_budget', null, null, null);
  }

  const forbidden = [
    ...(source.legalEntityId ? [source.legalEntityId] : []),
    ...(source.c12.reconcileId ? [source.c12.reconcileId] : []),
  ];

  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: () => ports.isAiStopped(),
      stoppedError: () => new HrPayrollBhxhReconcileAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, promptInput, { forbidden }),
    );

    if (await ports.isAiStopped()) {
      throw new HrPayrollBhxhReconcileAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.status === 'over_budget') return finish('over_budget', null, null, null);
      if (out.status === 'off') return finish('off', null, null, null);
      return finish('error', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrPayrollBhxhReconcileAiStoppedError) {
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
