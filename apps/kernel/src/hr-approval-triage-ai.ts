// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 12B (#6671, S12-2) Ly coworker (`hr.approval_triage`):
// pseudonymized (E1..En) approval queue partitioning into clean vs needs-review groups.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicApprovalTriage,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrApprovalTriageAiState,
  HrApprovalTriageAsk,
  HrApprovalTriageResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrApprovalTriageAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrApprovalTriageAi {
  reader: Partial<Pick<InboxReader, 'hrApprovalTriage'>> | null;
  budget: DraftBudget;
}

export interface HrApprovalTriagePorts {
  readSource: (input: HrApprovalTriageAsk) => Promise<HrApprovalTriageAiSource>;
  recordAudit: (input: {
    aiStatus: HrApprovalTriageAiState;
    cleanGroupCount: number;
    needsReviewCount: number;
    mfaExcludedCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrApprovalTriageAi(
  reader: HrApprovalTriageAi['reader'],
  budget: DraftBudget,
): HrApprovalTriageAi {
  return { reader, budget };
}

class HrApprovalTriageAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrApprovalTriageAiStoppedError';
  }
}

export async function triageHrApprovalsWithLy(
  ai: HrApprovalTriageAi,
  ports: HrApprovalTriagePorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrApprovalTriageAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrApprovalTriageResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới tạo được tóm tắt phân loại hộp duyệt',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);
  const deterministic = buildDeterministicApprovalTriage({
    language: lang,
    todayVn: source.todayVn,
    cleanGroupCount: source.cleanGroupCount,
    needsReviewCount: source.needsReviewCount,
    mfaExcludedCount: source.mfaExcludedCount,
    items: source.items,
  });

  const finish = async (
    status: HrApprovalTriageAiState,
    summary: string | null,
    cleanHighlights: string[] | null,
    reviewHighlights: string[] | null,
  ): Promise<HrApprovalTriageResult> => {
    await ports
      .recordAudit({
        aiStatus: status,
        cleanGroupCount: source.cleanGroupCount,
        needsReviewCount: source.needsReviewCount,
        mfaExcludedCount: source.mfaExcludedCount,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-approval-triage-ai] triage audit write failed',
          error instanceof Error ? error.name : typeof error,
        );
      });
    return {
      status,
      tainted: true,
      summary: summary ?? deterministic.summary,
      cleanGroupCount: source.cleanGroupCount,
      needsReviewCount: source.needsReviewCount,
      mfaExcludedCount: source.mfaExcludedCount,
      cleanHighlights:
        cleanHighlights !== null && cleanHighlights.length > 0
          ? cleanHighlights
          : deterministic.cleanHighlights,
      reviewHighlights:
        reviewHighlights !== null && reviewHighlights.length > 0
          ? reviewHighlights
          : deterministic.reviewHighlights,
      deterministicSummary: deterministic.summary,
    };
  };

  if (source.items.length === 0) {
    return finish('no_data', null, null, null);
  }

  const reader = ai.reader;
  const ask = reader?.hrApprovalTriage;
  if (!reader || !ask || source.aiStopped) {
    return finish('off', null, null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null, null, null);
  }

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrApprovalTriageAiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          todayVn: source.todayVn,
          cleanGroupCount: source.cleanGroupCount,
          needsReviewCount: source.needsReviewCount,
          mfaExcludedCount: source.mfaExcludedCount,
          items: source.items,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrApprovalTriageAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null, null);
      if (out.ai.reason === 'off') return finish('off', null, null, null);
      return finish('failed', null, null, null);
    }

    return finish('used', out.summary, out.cleanHighlights, out.reviewHighlights);
  } catch (error: unknown) {
    if (error instanceof HrApprovalTriageAiStoppedError) {
      return finish('off', null, null, null);
    }
    if (error instanceof PayrollPromptLeakError) {
      ticket.refund?.();
      return finish('failed', null, null, null);
    }
    if (error instanceof AiBudgetExhaustedError) {
      return finish('budget', null, null, null);
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    return finish('failed', null, null, null);
  }
}
