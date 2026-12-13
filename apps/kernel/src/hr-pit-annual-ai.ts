// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 25 S25-1 (#8575) Ly coworker (`hr.payroll_pit_annual_explain`):
// reads aggregate-only `hr.payroll.pit_annual.reconcile` (05-1 + 05-2 vs GL 3335 and 08/UQ + 03/TNCN counts),
// strips entity names & UUIDs before passing to `@ludy/agent`, executes `askPayrollPitAnnualExplain` under
// `guardAiMeter` + `withAiScope`, records non-PII audit via `hr.payroll.pit_annual.ai_audit`, and falls back
// deterministically when AI is off or over budget.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askPayrollPitAnnualExplain,
  buildDeterministicPitAnnualBrief,
  withAiScope,
  type AiMeter,
  type HrPayrollPitAnnualDeterministicBrief,
  type HrPayrollPitAnnualExplainPromptInput,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrPayrollPitAnnualAiAuditInput,
  HrPayrollPitAnnualExplainInput,
  HrPayrollPitAnnualExplainResult,
  HrPayrollPitAnnualReconcileInput,
  HrPayrollPitAnnualReconcileResult,
  HrPitAnnualAiState,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrPayrollPitAnnualAi {
  reader: Partial<Pick<InboxReader, 'hrPayrollPitAnnualExplain'>> | null;
  budget: DraftBudget;
}

export interface HrPayrollPitAnnualAiPorts {
  readSource: (input: HrPayrollPitAnnualReconcileInput) => Promise<HrPayrollPitAnnualReconcileResult>;
  recordAudit: (input: HrPayrollPitAnnualAiAuditInput) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrPayrollPitAnnualAi(
  reader: HrPayrollPitAnnualAi['reader'],
  budget: DraftBudget,
): HrPayrollPitAnnualAi {
  return { reader, budget };
}

class HrPayrollPitAnnualAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrPayrollPitAnnualAiStoppedError';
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

export async function explainHrPayrollPitAnnualWithLy(
  ai: HrPayrollPitAnnualAi,
  ports: HrPayrollPitAnnualAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPayrollPitAnnualExplainInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPayrollPitAnnualExplainResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đã đăng nhập mới xem được giải trình đối chiếu quyết toán thuế TNCN năm',
    );
  }

  const lang = input.lang ?? 'vi';
  const source = await ports.readSource({
    taxYear: input.taxYear,
    ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
  });

  // Strip legalEntityId and legalEntityName before passing anything to @ludy/agent.
  const promptInput: HrPayrollPitAnnualExplainPromptInput = {
    language: lang,
    source: {
      taxYear: source.taxYear,
      glAvailable: source.glAvailable,
      employeePitTotal: source.employeePitTotal,
      contractorPitTotal: source.contractorPitTotal,
      expectedTotalPit: source.expectedTotalPit,
      gl3335OpeningCredit: source.gl3335OpeningCredit,
      gl3335AnnualCredit: source.gl3335AnnualCredit,
      gl3335AnnualDebit: source.gl3335AnnualDebit,
      gl3335ClosingCredit: source.gl3335ClosingCredit,
      annualDelta: source.annualDelta,
      unpaidRemaining: source.unpaidRemaining,
      status: source.status,
      months: source.months.map((m) => ({
        month: m.month,
        frozenRunCount: m.frozenRunCount,
        employeePit: m.employeePit,
        contractorPit: m.contractorPit,
        expectedPit: m.expectedPit,
        gl3335Credit: m.gl3335Credit,
        gl3335Debit: m.gl3335Debit,
        delta: m.delta,
        status: m.status,
      })),
      checklist: {
        total: source.checklist.total,
        eligible: source.checklist.eligible,
        authorized: source.checklist.authorized,
        pendingAuth: source.checklist.pendingAuth,
        declined: source.checklist.declined,
        missing03Tncn: source.checklist.missing03Tncn,
        erasedCount: source.checklist.erasedCount,
      },
    },
  };

  let deterministic: HrPayrollPitAnnualDeterministicBrief;
  try {
    deterministic = buildDeterministicPitAnnualBrief(promptInput);
  } catch {
    deterministic = {
      summary:
        lang === 'vi'
          ? `Năm ${source.taxYear}: không thể tạo tóm tắt tự động do dữ liệu số không hợp lệ.`
          : `Tax year ${source.taxYear}: unable to generate deterministic summary due to invalid numeric data.`,
      highlights: [],
      nextActions: [],
      usedAi: false,
    };
  }

  const mismatchMonths = source.months.filter((m) => m.status === 'mismatch').length;
  const unpostedMonths = source.months.filter((m) => m.status === 'unposted').length;

  const finish = async (
    aiState: HrPitAnnualAiState,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrPayrollPitAnnualExplainResult> => {
    try {
      await ports.recordAudit({
        taxYear: source.taxYear,
        legalEntityId: source.legalEntityId,
        outcome: aiState,
        language: lang,
        mismatchMonths,
        unpostedMonths,
        missing03Tncn: source.checklist.missing03Tncn,
        pendingAuth: source.checklist.pendingAuth,
      });
    } catch (error: unknown) {
      console.error(
        '[hr-pit-annual-ai] audit write failed',
        error instanceof Error ? error.message : String(error),
      );
    }

    return {
      ai: aiState,
      tainted: true,
      taxYear: source.taxYear,
      legalEntityId: source.legalEntityId,
      status: source.status,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
    };
  };

  try {
    const deterministicOutcome = await askPayrollPitAnnualExplain(promptInput, { aiEnabled: false });
    deterministic = deterministicOutcome.deterministic;
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) {
      return finish('error', null, null, null);
    }
    throw error;
  }

  const reader = ai.reader;
  const ask = reader?.hrPayrollPitAnnualExplain;
  if (input.withAi === false || !reader || !ask || (await ports.isAiStopped())) {
    return finish('off', null, null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('over_budget', null, null, null);
  }

  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: () => ports.isAiStopped(),
      stoppedError: () => new HrPayrollPitAnnualAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, promptInput, {
        forbidden: source.legalEntityId ? [source.legalEntityId] : [],
      }),
    );

    if (await ports.isAiStopped()) {
      throw new HrPayrollPitAnnualAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.status === 'over_budget') return finish('over_budget', null, null, null);
      if (out.status === 'off') return finish('off', null, null, null);
      return finish('error', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrPayrollPitAnnualAiStoppedError) {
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
