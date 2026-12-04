// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for HR Stage 10B (#6406, S10-2) AI coworker ("Ly"):
// `summarizeSelfSalaryAdvance` (`hr.salary_advance_summary`): pseudonymized `E1` cap & net-pay impact explanation.
// Enforces 100% deterministic parity across all 7 AI states (`used`, `off`, `busy`, `budget`, `failed`, `locked`, `no_data`),
// `withAiScope` + `memberMeter` with mid-flight kill switch, and zero PII/name leaks (`PayrollPromptLeakError`).
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicSalaryAdvanceSummary,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrSalaryAdvanceAiState,
  HrSelfAdvanceSummaryAsk,
  HrSelfAdvanceSummaryResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrSalaryAdvanceAiSource, HrSelfAiStatusContext } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrSalaryAdvanceAi {
  reader: Partial<Pick<InboxReader, 'hrSalaryAdvanceSummary'>> | null;
  budget: DraftBudget;
}

export interface HrSalaryAdvancePorts {
  readSource: (input: {
    month: string;
    amount: string;
    installmentMonths: number;
    advanceReasonKind: 'general' | 'civic_duty';
  }) => Promise<HrSalaryAdvanceAiSource>;
  readAiStatus: () => Promise<HrSelfAiStatusContext>;
  isAiStopped: () => Promise<boolean>;
}

export function hrSalaryAdvanceAi(
  reader: HrSalaryAdvanceAi['reader'],
  budget: DraftBudget,
): HrSalaryAdvanceAi {
  return { reader, budget };
}

class HrSalaryAdvanceAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrSalaryAdvanceAiStoppedError';
  }
}

export async function summarizeSelfSalaryAdvance(
  ai: HrSalaryAdvanceAi,
  ports: HrSalaryAdvancePorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrSelfAdvanceSummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrSelfAdvanceSummaryResult> {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới xem được tóm tắt tạm ứng lương');
  }

  const lang = input.lang ?? 'vi';
  const [source, aiStatus] = await Promise.all([
    ports.readSource({
      month: input.month,
      amount: input.amount ?? '0',
      installmentMonths: input.installmentMonths ?? 1,
      advanceReasonKind: input.advanceReasonKind ?? 'general',
    }),
    ports.readAiStatus(),
  ]);

  const deterministic = buildDeterministicSalaryAdvanceSummary({
    language: lang,
    pseudonym: source.pseudonym,
    capBasisKind: source.capBasisKind,
    advanceReasonKind: source.advanceReasonKind,
    preview: source.preview,
  });

  const finish = (
    status: HrSalaryAdvanceAiState,
    summary: string | null,
    highlights: string[] = deterministic.highlights,
  ): HrSelfAdvanceSummaryResult => ({
    status,
    tainted: true,
    summary,
    deterministicSummary: deterministic.summary,
    highlights,
  });

  if (source.preview.payrollRunLocked) {
    return finish('locked', null);
  }
  if (
    money(source.preview.monthlySalaryBasis).lessThanOrEqualTo(0) &&
    money(source.preview.requestedAmount).lessThanOrEqualTo(0)
  ) {
    return finish('no_data', null);
  }

  const reader = ai.reader;
  const ask = reader?.hrSalaryAdvanceSummary;
  if (!reader || !ask || aiStatus.aiStopped) {
    return finish('off', null);
  }
  if (aiStatus.aiBudgetSpent) {
    return finish('budget', null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null);
  }

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;

  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrSalaryAdvanceAiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          pseudonym: source.pseudonym,
          capBasisKind: source.capBasisKind,
          advanceReasonKind: source.advanceReasonKind,
          preview: source.preview,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrSalaryAdvanceAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (!out.ai.ok && out.ai.reason === 'budget') return finish('budget', null);
      if (!out.ai.ok && out.ai.reason === 'rate_limited') return finish('busy', null);
      if (!out.ai.ok && out.ai.reason === 'off') return finish('off', null);
      if (!out.ai.ok && out.ai.reason === 'no_data') return finish('no_data', null);
      return finish('failed', null);
    }

    return finish('used', out.summary, out.highlights.length > 0 ? out.highlights : deterministic.highlights);
  } catch (error: unknown) {
    if (error instanceof HrSalaryAdvanceAiStoppedError) {
      return finish('off', null);
    }
    if (error instanceof PayrollPromptLeakError) {
      ticket.refund?.();
      return finish('failed', null);
    }
    if (error instanceof AiBudgetExhaustedError) {
      return finish('budget', null);
    }
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof DomainError && (error.status === 401 || error.status === 403 || error.status === 404)) {
      throw error;
    }
    if (error instanceof DomainError && error.code === 'AI_BUDGET_EXHAUSTED') {
      return finish('budget', null);
    }
    if (error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429)) {
      return finish('busy', null);
    }
    console.error('[hr-salary-advance-ai] summary failed', error instanceof Error ? error.name : typeof error);
    return finish('failed', null);
  } finally {
    ticket.release();
  }
}
