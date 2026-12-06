// SPDX-License-Identifier: AGPL-3.0-only
// Kernel bridge for Ly's Stage 13B monthly BHXH C12 reconciliation summary (`hr.c12_reconcile_summary`, #6741).
// Reads anonymized counts, totals, and E1..En rows via audited sensitive query first; calls metered Ly outside DB tx.
import {
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicC12Summary,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrC12AiState,
  HrC12SummaryAsk,
  HrC12SummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrC12AiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrC12Ai {
  reader: Pick<InboxReader, 'hrC12ReconcileSummary'> | null;
  budget: DraftBudget;
}

export interface HrC12Ports {
  read: (input: { reconcileId?: string; legalEntityId?: string }) => Promise<HrC12AiSource>;
  isAiStopped: () => Promise<boolean>;
  record: (input: {
    reconcileId: string | null;
    periodMonth: string;
    aiState: HrC12AiState;
  }) => Promise<{ ok: true }>;
}

class HrC12AiStoppedError extends Error {
  constructor() {
    super('HR BHXH C12 AI is stopped by kill switch');
    this.name = 'HrC12AiStoppedError';
  }
}

export function hrC12Ai(reader: HrC12Ai['reader'], budget: DraftBudget): HrC12Ai {
  return { reader, budget };
}

type UserActor = Extract<Actor, { type: 'user' }>;

export async function summarizeBhxhC12Reconciliation(
  ai: HrC12Ai,
  ports: HrC12Ports,
  runtime: Pick<Runtime, 'query' | 'execute'>,
  orgId: string,
  actor: UserActor,
  input: HrC12SummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrC12SummaryResult> {
  const source = await ports.read({
    ...(input.reconcileId ? { reconcileId: input.reconcileId } : {}),
    ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
  });

  const periodMonth = source.periodMonth ?? input.periodMonth;
  const counts = source.counts ?? input.preview?.counts;
  const totals = source.totals ?? input.preview?.totals;
  const payrollRunStatus = source.reconcileId
    ? source.payrollRunStatus
    : (input.preview?.payrollRunStatus ?? null);
  const rows = source.reconcileId ? source.rows : (input.preview?.rows ?? []);

  if (!periodMonth || !counts || !totals) {
    throw new DomainError('HR_C12_SUMMARY_MISSING_SOURCE', 422, 'Thiếu dữ liệu đối chiếu BHXH C12 để tóm tắt');
  }

  const language = input.lang ?? 'vi';
  const promptInput = {
    language,
    periodMonth,
    payrollRunStatus,
    counts,
    totals,
    rows,
  };
  const deterministicSummary = buildDeterministicC12Summary(promptInput);

  const finish = async (
    aiState: HrC12AiState,
    summary: string = deterministicSummary,
  ): Promise<HrC12SummaryResult> => {
    await ports
      .record({
        reconcileId: source.reconcileId,
        periodMonth,
        aiState,
      })
      .catch((error: unknown) => {
        console.error('[hr-c12-ai] audit failed', error instanceof Error ? error.name : typeof error);
      });
    return {
      reconcileId: source.reconcileId,
      periodMonth,
      aiState,
      summary,
      deterministicSummary,
      counts,
      totals,
    };
  };

  if (counts.totalC12Rows === 0 && counts.missingOnC12Count === 0) {
    return finish('no_data');
  }
  if (input.withAi === false) {
    return finish('off');
  }
  const ask = ai.reader?.hrC12ReconcileSummary;
  if (!ask || source.aiStopped || (await ports.isAiStopped())) {
    return finish('off');
  }
  if (source.aiBudgetSpent) {
    return finish('budget');
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy');
  }

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrC12AiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask(promptInput, { forbidden: source.forbiddenNames }),
    );
    if (await ports.isAiStopped()) {
      throw new HrC12AiStoppedError();
    }
    return finish(out.aiState, out.summary);
  } catch (error: unknown) {
    if (error instanceof HrC12AiStoppedError) {
      return finish('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return finish('budget');
    }
    if (error instanceof PayrollPromptLeakError) {
      ticket.refund?.();
      return finish('failed');
    }
    if (error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429)) {
      return finish('busy');
    }
    return finish('failed');
  } finally {
    // refund() only refunds rate-limiter buckets while release() clears the in-flight concurrency slot (both are idempotent).
    ticket.release?.();
  }
}
