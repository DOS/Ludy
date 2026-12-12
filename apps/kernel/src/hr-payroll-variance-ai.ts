// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 20 S20-2 (#8138) Ly coworker (`hr.payroll_variance_digest`):
// reads zero-PII `hr.payroll.variance.ai_source` (D1..Dn departments & E1..En top movers), invokes
// `askPayrollVarianceDigest` in `@ludy/agent` under `guardAiMeter` + `withAiScope`, records audit
// via `hr.payroll.variance.ai_audit` (`try/catch` safe logging), and returns deterministic AI-off fallback.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askPayrollVarianceDigest,
  withAiScope,
  type AiMeter,
  type HrPayrollVarianceDigestInput,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrPayrollVarianceAiAuditInput,
  HrPayrollVarianceAiSource,
  HrPayrollVarianceAiSourceQuery,
  HrPayrollVarianceAiState,
  HrPayrollVarianceDigestAsk,
  HrPayrollVarianceDigestResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrPayrollVarianceAi {
  reader: Partial<Pick<InboxReader, 'hrPayrollVarianceDigest'>> | null;
  budget: DraftBudget;
}

export interface HrPayrollVarianceAiPorts {
  readSource: (input: HrPayrollVarianceAiSourceQuery) => Promise<HrPayrollVarianceAiSource>;
  recordAudit: (input: HrPayrollVarianceAiAuditInput) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrPayrollVarianceAi(
  reader: HrPayrollVarianceAi['reader'],
  budget: DraftBudget,
): HrPayrollVarianceAi {
  return { reader, budget };
}

class HrPayrollVarianceAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrPayrollVarianceAiStoppedError';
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

export async function summarizeHrPayrollVarianceWithLy(
  ai: HrPayrollVarianceAi,
  ports: HrPayrollVarianceAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPayrollVarianceDigestAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPayrollVarianceDigestResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đã đăng nhập mới xem được tóm tắt biến động lương',
    );
  }

  const lang = input.lang ?? 'vi';
  const source = await ports.readSource({
    runId: input.runId,
    ...(input.baselineRunId !== undefined ? { baselineRunId: input.baselineRunId } : {}),
  });

  // Strip currentRun.id / baselineRun.id UUIDs before passing anything to @ludy/agent.
  const digestInput: HrPayrollVarianceDigestInput = {
    language: lang,
    source: {
      currentRun: {
        month: source.currentRun.month,
        status: source.currentRun.status,
      },
      baselineRun: source.baselineRun
        ? {
            month: source.baselineRun.month,
            status: source.baselineRun.status,
          }
        : null,
      totals: source.totals,
      headcount: source.headcount,
      departments: source.departments,
      movers: source.movers,
      totalMoverCount: source.totalMoverCount,
      truncated: source.truncated,
    },
  };

  const deterministicOutcome = await askPayrollVarianceDigest(digestInput, { aiEnabled: false });
  const deterministic = deterministicOutcome.deterministic;

  const finish = async (
    aiState: HrPayrollVarianceAiState,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrPayrollVarianceDigestResult> => {
    try {
      await ports.recordAudit({
        runId: source.currentRun.id,
        ...(source.baselineRun ? { baselineRunId: source.baselineRun.id } : {}),
        outcome: aiState,
        language: lang,
        moverCount: source.totalMoverCount,
        departmentCount: source.departments.length,
      });
    } catch (error: unknown) {
      console.error(
        '[hr-payroll-variance-ai] audit write failed',
        error instanceof Error ? error.message : String(error),
      );
    }

    return {
      ai: aiState,
      tainted: true,
      currentRun: source.currentRun,
      baselineRun: source.baselineRun,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
      moverCount: source.totalMoverCount,
      departmentCount: source.departments.length,
      truncated: source.truncated,
    };
  };

  const reader = ai.reader;
  const ask = reader?.hrPayrollVarianceDigest;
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
      stoppedError: () => new HrPayrollVarianceAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, digestInput),
    );

    if (await ports.isAiStopped()) {
      throw new HrPayrollVarianceAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.status === 'over_budget') return finish('over_budget', null, null, null);
      if (out.status === 'off') return finish('off', null, null, null);
      return finish('error', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrPayrollVarianceAiStoppedError) {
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
