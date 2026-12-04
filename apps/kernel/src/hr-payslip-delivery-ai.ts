// SPDX-License-Identifier: AGPL-3.0-only
// Kernel bridge for Ly's Stage 10A payslip email delivery-readiness summary (`hr.payslip_delivery_summary`, #2539).
// Reads delivery counts and pseudonymized P1..Pn rows via audited sensitive query first; calls metered Ly outside DB tx.
import {
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicPayslipDeliverySummary,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrPayslipDeliveryAiState,
  HrPayslipDeliverySummaryAsk,
  HrPayslipDeliverySummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrPayslipDeliveryAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrPayslipDeliveryAi {
  reader: Pick<InboxReader, 'hrPayslipDeliverySummary'> | null;
  budget: DraftBudget;
}

export interface HrPayslipDeliveryPorts {
  read: (input: { runId: string }) => Promise<HrPayslipDeliveryAiSource>;
  isAiStopped: () => Promise<boolean>;
  record: (input: { runId: string; aiState: HrPayslipDeliveryAiState }) => Promise<{ ok: true }>;
}

class HrPayslipDeliveryStoppedError extends Error {
  constructor() {
    super('HR payslip delivery AI is stopped by kill switch');
    this.name = 'HrPayslipDeliveryStoppedError';
  }
}

export function hrPayslipDeliveryAi(
  reader: HrPayslipDeliveryAi['reader'],
  budget: DraftBudget,
): HrPayslipDeliveryAi {
  return { reader, budget };
}

type UserActor = Extract<Actor, { type: 'user' }>;

export async function summarizePayslipDelivery(
  ai: HrPayslipDeliveryAi,
  ports: HrPayslipDeliveryPorts,
  runtime: Pick<Runtime, 'query' | 'execute'>,
  orgId: string,
  actor: UserActor,
  input: HrPayslipDeliverySummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPayslipDeliverySummaryResult> {
  const source = await ports.read({ runId: input.runId });
  const language = input.lang ?? 'vi';
  const promptInput = {
    language,
    month: source.month,
    runStatus: source.runStatus,
    totalEligible: source.summary.totalEligible,
    readyToSend: source.summary.readyToSend,
    queued: source.summary.queued,
    sent: source.summary.sent,
    failed: source.summary.failed,
    skippedNoEmail: source.summary.skippedNoEmail,
    rows: source.rows,
  };
  const deterministicSummary = buildDeterministicPayslipDeliverySummary(promptInput);

  const finish = async (
    aiState: HrPayslipDeliveryAiState,
    summary: string = deterministicSummary,
  ): Promise<HrPayslipDeliverySummaryResult> => {
    await ports
      .record({ runId: source.runId, aiState })
      .catch((error: unknown) => {
        console.error('[hr-payslip-delivery-ai] audit failed', error instanceof Error ? error.name : typeof error);
      });
    return {
      runId: source.runId,
      month: source.month,
      runStatus: source.runStatus,
      aiState,
      summary,
      deterministicSummary,
      counts: source.summary,
    };
  };

  if (source.summary.totalEligible <= 0) {
    return finish('no_data');
  }
  if (source.runStatus === 'draft') {
    return finish('locked');
  }
  if (input.withAi === false) {
    return finish('off');
  }
  const ask = ai.reader?.hrPayslipDeliverySummary;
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
    stoppedError: () => new HrPayslipDeliveryStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask(promptInput, { forbidden: source.forbiddenNames }),
    );
    if (await ports.isAiStopped()) {
      throw new HrPayslipDeliveryStoppedError();
    }
    return finish(out.aiState, out.summary);
  } catch (error: unknown) {
    if (error instanceof HrPayslipDeliveryStoppedError) {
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
    ticket.release?.();
  }
}
