// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 14B (#6972, S14-2) Ly coworker (`hr.candidate_screen_draft`):
// pseudonymized C1 JD-vs-CV criteria screening explainer with 100% deterministic matcher fallback.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  screenCandidateWithLy,
  withAiScope,
  type AiMeter,
  type HrCandidateScreenAiReason,
  type HrCandidateScreenInput,
  type HrCandidateScreenOutcome,
  type InboxReader,
} from '@ludy/agent';
import type { HrCandidateScreenAsk, HrCandidateScreenResult } from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrRecruitingScreenSnapshot } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrCandidateScreenAi {
  reader: Partial<Pick<InboxReader, 'hrCandidateScreenDraft'>> | null;
  budget: DraftBudget;
}

export interface HrCandidateScreenPorts {
  readSource: (input: HrCandidateScreenAsk) => Promise<HrRecruitingScreenSnapshot>;
  recordAudit: (input: {
    candidateId: string;
    criteriaCount: number;
    scorePct: string;
    includeNotes: boolean;
    aiReason: HrCandidateScreenAiReason;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrCandidateScreenAi(
  reader: HrCandidateScreenAi['reader'],
  budget: DraftBudget,
): HrCandidateScreenAi {
  return { reader, budget };
}

class HrCandidateScreenAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrCandidateScreenAiStoppedError';
  }
}

function isRateLimitError(error: unknown): boolean {
  return error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429);
}

export async function screenCandidateDraftWithLy(
  ai: HrCandidateScreenAi,
  ports: HrCandidateScreenPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrCandidateScreenAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrCandidateScreenResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản lý hoặc quản trị viên đã đăng nhập mới chạy được sàng lọc ứng viên',
    );
  }

  const lang = input.lang ?? 'vi';
  const includeNotes = input.includeNotes === true;
  // Always run owner/admin sensitive read FIRST so unauthorized or erased-candidate callers fail closed.
  const snapshot = await ports.readSource({
    candidateId: input.candidateId,
    lang,
    includeNotes,
  });

  const screenInput: HrCandidateScreenInput = {
    language: lang,
    candidateAlias: 'C1',
    openingTitle: snapshot.openingTitle,
    departmentName: snapshot.departmentName,
    scorePct: snapshot.deterministic.scorePct,
    matchedCriteria: snapshot.deterministic.matchedCriteria,
    missingCriteria: snapshot.deterministic.missingCriteria,
    criteria: snapshot.deterministic.criteria,
    experienceStatus: snapshot.deterministic.experienceStatus,
    wageComparison: snapshot.deterministic.wageComparison,
    ruleReasons: snapshot.deterministic.ruleReasons,
    notes: includeNotes ? snapshot.notes : [],
  };

  const finish = async (outcome: HrCandidateScreenOutcome): Promise<HrCandidateScreenResult> => {
    await ports
      .recordAudit({
        candidateId: snapshot.candidateId,
        criteriaCount: snapshot.deterministic.criteria.length,
        scorePct: snapshot.deterministic.scorePct,
        includeNotes,
        aiReason: outcome.ai.reason,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-candidate-screen-ai] screen audit write failed',
          error instanceof Error ? error.name : typeof error,
        );
      });

    return {
      candidateId: snapshot.candidateId,
      alias: 'C1',
      openingId: snapshot.openingId,
      openingTitle: snapshot.openingTitle,
      scorePct: snapshot.deterministic.scorePct,
      matchedCriteria: snapshot.deterministic.matchedCriteria,
      missingCriteria: snapshot.deterministic.missingCriteria,
      criteria: outcome.criteria,
      experienceStatus: snapshot.deterministic.experienceStatus,
      wageComparison: snapshot.deterministic.wageComparison,
      ruleReasons: snapshot.deterministic.ruleReasons,
      summary: outcome.summary,
      explanation: outcome.explanation,
      interviewFocusPrompts: outcome.interviewFocusPrompts,
      tainted: true,
      autoRejected: false,
      humanDecisionRequired: true,
      ai: outcome.ai,
    };
  };

  const reader = ai.reader;
  const ask = reader?.hrCandidateScreenDraft;
  if (!reader || !ask || snapshot.aiStopped) {
    const offOutcome = await screenCandidateWithLy(screenInput, {
      generate: null,
      aiDisabledReason: 'off',
      forbidden: snapshot.forbidden,
    });
    return finish(offOutcome);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    const busyOutcome = await screenCandidateWithLy(screenInput, {
      generate: null,
      aiDisabledReason: 'rate_limited',
      forbidden: snapshot.forbidden,
    });
    return finish(busyOutcome);
  }

  let refunded = false;
  const refundOnce = () => {
    if (refunded) return;
    refunded = true;
    ticket.refund?.();
  };

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrCandidateScreenAiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: refundOnce,
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, screenInput, { forbidden: snapshot.forbidden }),
    );
    if (await ports.isAiStopped()) {
      throw new HrCandidateScreenAiStoppedError();
    }
    return finish(out);
  } catch (error: unknown) {
    if (error instanceof HrCandidateScreenAiStoppedError) {
      return finish(
        await screenCandidateWithLy(screenInput, {
          generate: null,
          aiDisabledReason: 'off',
          forbidden: snapshot.forbidden,
        }),
      );
    }
    if (error instanceof PayrollPromptLeakError) {
      refundOnce();
      const refusedFallback = await screenCandidateWithLy(screenInput, {
        generate: null,
        aiDisabledReason: 'unavailable',
        forbidden: snapshot.forbidden,
      });
      return finish({ ...refusedFallback, ai: { ok: false, reason: 'refused' } });
    }
    if (error instanceof AiBudgetExhaustedError) {
      return finish(
        await screenCandidateWithLy(screenInput, {
          generate: null,
          aiDisabledReason: 'budget',
          forbidden: snapshot.forbidden,
        }),
      );
    }
    if (isRateLimitError(error)) {
      return finish(
        await screenCandidateWithLy(screenInput, {
          generate: null,
          aiDisabledReason: 'rate_limited',
          forbidden: snapshot.forbidden,
        }),
      );
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    console.error(
      '[hr-candidate-screen-ai] screenDraft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return finish(
      await screenCandidateWithLy(screenInput, {
        generate: null,
        aiDisabledReason: 'unavailable',
        forbidden: snapshot.forbidden,
      }),
    );
  } finally {
    ticket.release();
  }
}
