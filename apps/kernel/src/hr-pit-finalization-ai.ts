// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 13C (#6742, S13-3) Ly coworker (`hr.pit_finalization_summary`):
// pseudonymized (E1..En) annual PIT finalization 08/UQ-QTT-TNCN & 03/TNCN readiness summary.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicPitFinalizationSummary,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrPitFinalizationSummaryAsk,
  HrPitFinalizationSummaryResult,
  HrPitSummaryAiState,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrPitFinalizationAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrPitFinalizationAi {
  reader: Partial<Pick<InboxReader, 'hrPitFinalizationSummary'>> | null;
  budget: DraftBudget;
}

export interface HrPitFinalizationPorts {
  readSource: (input: HrPitFinalizationSummaryAsk) => Promise<HrPitFinalizationAiSource>;
  recordAudit: (input: {
    taxYear: number;
    aiStatus: HrPitSummaryAiState;
    totalCount: number;
    eligibleCount: number;
    authorizedCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrPitFinalizationAi(
  reader: HrPitFinalizationAi['reader'],
  budget: DraftBudget,
): HrPitFinalizationAi {
  return { reader, budget };
}

class HrPitFinalizationAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrPitFinalizationAiStoppedError';
  }
}

export async function summarizeHrPitFinalizationWithLy(
  ai: HrPitFinalizationAi,
  ports: HrPitFinalizationPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPitFinalizationSummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPitFinalizationSummaryResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới tạo được tóm tắt quyết toán thuế TNCN',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);
  const deterministic = buildDeterministicPitFinalizationSummary({
    language: lang,
    taxYear: source.taxYear,
    todayVn: source.todayVn,
    counts: source.counts,
    items: source.items,
  });

  const finish = async (
    status: HrPitSummaryAiState,
    summary: string | null,
    highlights: string[] | null,
  ): Promise<HrPitFinalizationSummaryResult> => {
    await ports
      .recordAudit({
        taxYear: source.taxYear,
        aiStatus: status,
        totalCount: source.counts.total,
        eligibleCount: source.counts.eligible,
        authorizedCount: source.counts.authorized,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-pit-finalization-ai] audit write failed',
          error instanceof Error ? error.name : typeof error,
        );
      });
    return {
      taxYear: source.taxYear,
      status,
      tainted: true,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      deterministicSummary: deterministic.summary,
      counts: source.counts,
    };
  };

  if (source.items.length === 0) {
    return finish('no_data', null, null);
  }

  const reader = ai.reader;
  const ask = reader?.hrPitFinalizationSummary;
  if (!reader || !ask || source.aiStopped) {
    return finish('off', null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null, null);
  }

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrPitFinalizationAiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          taxYear: source.taxYear,
          todayVn: source.todayVn,
          counts: source.counts,
          items: source.items,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrPitFinalizationAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null);
      if (out.ai.reason === 'off') return finish('off', null, null);
      return finish('failed', null, null);
    }

    return finish('used', out.summary, out.highlights);
  } catch (error: unknown) {
    if (error instanceof HrPitFinalizationAiStoppedError) {
      return finish('off', null, null);
    }
    if (error instanceof PayrollPromptLeakError) {
      ticket.refund?.();
      return finish('failed', null, null);
    }
    if (error instanceof AiBudgetExhaustedError) {
      return finish('budget', null, null);
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    return finish('failed', null, null);
  } finally {
    ticket.release();
  }
}
