// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 13A (#6740, S13-1) Ly coworker (`hr.review_draft`):
// pseudonymized (E1 + P1..Pn) qualitative performance review draft with 100% deterministic fallback.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicReviewDraft,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrReviewDraftAiState,
  HrReviewDraftAsk,
  HrReviewDraftResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrAppraisalReviewDraftSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrReviewDraftAi {
  reader: Partial<Pick<InboxReader, 'hrReviewDraft'>> | null;
  budget: DraftBudget;
}

export interface HrReviewDraftPorts {
  readSource: (input: HrReviewDraftAsk) => Promise<HrAppraisalReviewDraftSource>;
  recordAudit: (input: {
    participantId: string;
    aiStatus: HrReviewDraftAiState;
    okrCount: number;
    taskCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrReviewDraftAi(
  reader: HrReviewDraftAi['reader'],
  budget: DraftBudget,
): HrReviewDraftAi {
  return { reader, budget };
}

class HrReviewDraftAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrReviewDraftAiStoppedError';
  }
}

export async function draftHrReviewWithLy(
  ai: HrReviewDraftAi,
  ports: HrReviewDraftPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrReviewDraftAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrReviewDraftResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản lý hoặc quản trị viên đã đăng nhập mới tạo được nháp đánh giá nhân sự',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);
  const deterministic = buildDeterministicReviewDraft({
    language: lang,
    periodLabel: source.periodLabel,
    okrQuarter: source.okrQuarter,
    employeeAlias: 'E1',
    departmentLabel: source.departmentLabel,
    jobTitle: source.jobTitle,
    selfRatingBand: source.selfRatingBand,
    selfSummary: source.selfSummary,
    selfHighlights: source.selfHighlights,
    selfChallenges: source.selfChallenges,
    okrItems: source.okrItems,
    recognitionCount: source.recognitionCount,
    kudosCount: source.kudosCount,
    activeDisciplineCount: source.activeDisciplineCount,
    completedProjectTasks: source.completedProjectTasks,
  });

  const finish = async (
    status: HrReviewDraftAiState,
    managerSummary: string | null,
    managerStrengths: string | null,
    managerGrowth: string | null,
  ): Promise<HrReviewDraftResult> => {
    await ports
      .recordAudit({
        participantId: source.participantId,
        aiStatus: status,
        okrCount: source.okrItems.length,
        taskCount: source.completedProjectTasks.length,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-review-draft-ai] draft audit write failed',
          error instanceof Error ? error.name : typeof error,
        );
      });
    return {
      status,
      tainted: true,
      managerSummary: managerSummary ?? deterministic.managerSummary,
      managerStrengths: managerStrengths ?? deterministic.managerStrengths,
      managerGrowth: managerGrowth ?? deterministic.managerGrowth,
      deterministicSummary: deterministic.managerSummary,
    };
  };

  const hasAnyEvidence =
    source.okrItems.length > 0 ||
    source.completedProjectTasks.length > 0 ||
    source.recognitionCount > 0 ||
    source.kudosCount > 0 ||
    Boolean(source.selfSummary);

  if (!hasAnyEvidence) {
    return finish('no_data', null, null, null);
  }

  const reader = ai.reader;
  const ask = reader?.hrReviewDraft;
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
    stoppedError: () => new HrReviewDraftAiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          periodLabel: source.periodLabel,
          okrQuarter: source.okrQuarter,
          employeeAlias: 'E1',
          departmentLabel: source.departmentLabel,
          jobTitle: source.jobTitle,
          selfRatingBand: source.selfRatingBand,
          selfSummary: source.selfSummary,
          selfHighlights: source.selfHighlights,
          selfChallenges: source.selfChallenges,
          okrItems: source.okrItems,
          recognitionCount: source.recognitionCount,
          kudosCount: source.kudosCount,
          activeDisciplineCount: source.activeDisciplineCount,
          completedProjectTasks: source.completedProjectTasks,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrReviewDraftAiStoppedError();
    }

    if (!out.ai.ok || !out.managerSummary || !out.managerStrengths || !out.managerGrowth) {
      if (out.ai.reason === 'budget') return finish('budget', null, null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null, null);
      if (out.ai.reason === 'off') return finish('off', null, null, null);
      return finish('failed', null, null, null);
    }

    return finish('used', out.managerSummary, out.managerStrengths, out.managerGrowth);
  } catch (error: unknown) {
    if (error instanceof HrReviewDraftAiStoppedError) {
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
