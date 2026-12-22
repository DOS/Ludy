// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 24 S24-1 (#8527) Ly coworker (`hr.payroll_gl_reconcile_explain`):
// reads aggregate-only `hr.payroll.gl_reconcile.read` (334/338x/3335/141 & 05/KK-TNCN <-> 3335 tie-out),
// strips entity names & UUIDs before passing to `@ludy/agent`, executes `askPayrollGlReconcileExplain` under
// `guardAiMeter` + `withAiScope`, records non-PII audit via `hr.payroll.gl_reconcile.ai_audit`, and falls back
// deterministically when AI is off or over budget.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askPayrollGlReconcileExplain,
  withAiScope,
  type AiMeter,
  type HrPayrollGlReconcileExplainPromptInput,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrGlReconcileAiState,
  HrPayrollGlReconcileAiAuditInput,
  HrPayrollGlReconcileExplainInput,
  HrPayrollGlReconcileExplainResult,
  HrPayrollGlReconcileReadInput,
  HrPayrollGlReconcileResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrPayrollGlReconcileAi {
  reader: Partial<Pick<InboxReader, 'hrPayrollGlReconcileExplain'>> | null;
  budget: DraftBudget;
}

export interface HrPayrollGlReconcileAiPorts {
  readSource: (input: HrPayrollGlReconcileReadInput) => Promise<HrPayrollGlReconcileResult>;
  recordAudit: (input: HrPayrollGlReconcileAiAuditInput) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrPayrollGlReconcileAi(
  reader: HrPayrollGlReconcileAi['reader'],
  budget: DraftBudget,
): HrPayrollGlReconcileAi {
  return { reader, budget };
}

class HrPayrollGlReconcileAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrPayrollGlReconcileAiStoppedError';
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

export async function explainHrPayrollGlReconcileWithLy(
  ai: HrPayrollGlReconcileAi,
  ports: HrPayrollGlReconcileAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPayrollGlReconcileExplainInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPayrollGlReconcileExplainResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đã đăng nhập mới xem được giải trình đối chiếu sổ cái',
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
      'Giải trình đối chiếu sổ cái lương hiện chỉ hỗ trợ chế độ kế toán Việt Nam (TT133/TT99)',
    );
  }

  // Strip legalEntityId, legalEntityName, runIds, and proposal UUIDs before passing anything to @ludy/agent.
  const promptInput: HrPayrollGlReconcileExplainPromptInput = {
    language: lang,
    source: {
      month: source.month,
      quarter: source.quarter,
      regime: source.regime,
      mapStatus: source.mapStatus,
      glAvailable: source.glAvailable,
      frozenRunCount: source.frozenRunCount,
      hasAdjustments: source.hasAdjustments,
      incompleteBreakdownLines: source.incompleteBreakdownLines,
      proposals: {
        pendingPostingCount: source.proposals.pendingPostingCount,
        approvedPostingCount: source.proposals.approvedPostingCount,
        pendingPaymentCount: source.proposals.pendingPaymentCount,
        approvedPaymentCount: source.proposals.approvedPaymentCount,
      },
      totals: source.totals,
      accounts: source.accounts.map((a) => ({
        accountCode: a.accountCode,
        kind: a.kind,
        expectedAccrued: a.expectedAccrued,
        glPeriodCredit: a.glPeriodCredit,
        glPeriodDebit: a.glPeriodDebit,
        accrualDelta: a.accrualDelta,
        unpaidRemaining: a.unpaidRemaining,
        status: a.status,
      })),
      pitTieOut: {
        quarter: source.pitTieOut.quarter,
        monthExpectedPit: source.pitTieOut.monthExpectedPit,
        monthGl3335Credit: source.pitTieOut.monthGl3335Credit,
        monthDelta: source.pitTieOut.monthDelta,
        quarterExpectedPit: source.pitTieOut.quarterExpectedPit,
        quarterGl3335Credit: source.pitTieOut.quarterGl3335Credit,
        quarterGl3335Debit: source.pitTieOut.quarterGl3335Debit,
        quarterDelta: source.pitTieOut.quarterDelta,
        status: source.pitTieOut.status,
      },
    },
  };

  const deterministicOutcome = await askPayrollGlReconcileExplain(promptInput, { aiEnabled: false });
  const deterministic = deterministicOutcome.deterministic;

  const mismatchCount = source.accounts.filter((a) => a.status === 'mismatch').length;
  const unpostedCount = source.accounts.filter((a) => a.status === 'unposted').length;

  const finish = async (
    aiState: HrGlReconcileAiState,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrPayrollGlReconcileExplainResult> => {
    try {
      await ports.recordAudit({
        month: source.month,
        legalEntityId: source.legalEntityId,
        regime: source.regime,
        outcome: aiState,
        language: lang,
        mismatchCount,
        unpostedCount,
      });
    } catch (error: unknown) {
      console.error(
        '[hr-payroll-gl-reconcile-ai] audit write failed',
        error instanceof Error ? error.message : String(error),
      );
    }

    return {
      ai: aiState,
      tainted: true,
      month: source.month,
      quarter: source.quarter,
      legalEntityId: source.legalEntityId,
      regime: source.regime,
      mapStatus: source.mapStatus,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
    };
  };

  const reader = ai.reader;
  const ask = reader?.hrPayrollGlReconcileExplain;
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
      stoppedError: () => new HrPayrollGlReconcileAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, promptInput),
    );

    if (await ports.isAiStopped()) {
      throw new HrPayrollGlReconcileAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.status === 'over_budget') return finish('over_budget', null, null, null);
      if (out.status === 'off') return finish('off', null, null, null);
      return finish('error', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrPayrollGlReconcileAiStoppedError) {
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
    if (error instanceof DomainError && (error.status === 401 || error.status === 403 || error.status === 404)) {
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
