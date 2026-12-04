// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for HR Stage 10C (#6407) AI coworker ("Ly"):
// `summarizeEmployeeAssetClearance` (`hr.asset_clearance_summary`):
// pseudonymized (P1) unreturned-asset clearance summary with 100% AI-off deterministic fallback.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicAssetClearanceSummary,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrAssetAiState,
  HrAssetClearanceSummaryAsk,
  HrAssetClearanceSummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrAssetClearanceAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrAssetClearanceAi {
  reader: Partial<Pick<InboxReader, 'hrAssetClearanceSummary'>> | null;
  budget: DraftBudget;
}

export interface HrAssetClearancePorts {
  readSource: (input: { employeeId: string }) => Promise<HrAssetClearanceAiSource>;
  recordAudit: (input: {
    employeeId: string;
    aiStatus: HrAssetAiState;
    unreturnedCount: number;
    overdueCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrAssetClearanceAi(
  reader: HrAssetClearanceAi['reader'],
  budget: DraftBudget,
): HrAssetClearanceAi {
  return { reader, budget };
}

class HrAssetClearanceStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrAssetClearanceStoppedError';
  }
}

export async function summarizeEmployeeAssetClearance(
  ai: HrAssetClearanceAi,
  ports: HrAssetClearancePorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrAssetClearanceSummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrAssetClearanceSummaryResult> {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới tạo được tóm tắt thu hồi tài sản');
  }

  const lang = input.lang ?? 'vi';
  const source = await ports.readSource({ employeeId: input.employeeId });
  const deterministicSummary = buildDeterministicAssetClearanceSummary(
    {
      asOfDate: source.asOfDate,
      unreturnedCount: source.unreturnedCount,
      overdueCount: source.overdueCount,
      unacknowledgedCount: source.unacknowledgedCount,
      returnedCount: source.returnedCount,
      lostWaivedCount: source.lostWaivedCount,
      unreturnedItems: source.unreturnedItems,
    },
    lang,
  );

  const finish = async (
    status: HrAssetAiState,
    summary: string | null,
  ): Promise<HrAssetClearanceSummaryResult> => {
    await ports
      .recordAudit({
        employeeId: source.employeeId,
        aiStatus: status,
        unreturnedCount: source.unreturnedCount,
        overdueCount: source.overdueCount,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-asset-clearance-ai] clearance audit write failed',
          error instanceof Error ? error.name : typeof error,
        );
      });
    return {
      status,
      tainted: true,
      summary: summary ?? deterministicSummary,
      deterministicSummary,
      unreturnedCount: source.unreturnedCount,
      overdueCount: source.overdueCount,
      unacknowledgedCount: source.unacknowledgedCount,
    };
  };

  const reader = ai.reader;
  const ask = reader?.hrAssetClearanceSummary;
  if (!reader || !ask || source.aiStopped) {
    return finish('off', null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null);
  }
  if (source.unreturnedCount === 0) {
    return finish('no_data', null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null);
  }

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;

  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrAssetClearanceStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          asOfDate: source.asOfDate,
          departmentName: source.departmentName,
          jobTitle: source.jobTitle,
          employeeStatus: source.employeeStatus,
          unreturnedCount: source.unreturnedCount,
          overdueCount: source.overdueCount,
          unacknowledgedCount: source.unacknowledgedCount,
          returnedCount: source.returnedCount,
          lostWaivedCount: source.lostWaivedCount,
          unreturnedItems: source.unreturnedItems,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrAssetClearanceStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null);
      if (out.ai.reason === 'off') return finish('off', null);
      return finish('failed', null);
    }

    return finish('used', out.summary);
  } catch (error: unknown) {
    if (error instanceof HrAssetClearanceStoppedError) {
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
      return finish('failed', null);
    }
    throw error;
  } finally {
    ticket.release();
  }
}
