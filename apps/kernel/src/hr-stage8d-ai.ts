// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for HR Stage 8D (#5425) AI coworkers ("Ly"):
// 1. `draftOneOnOneSummary` (`hr.one_on_one_summary`): pseudonymized `P1` 1:1 OKR check-in & action-item draft.
// 2. `summarizePulseSurveyThemes` (`hr.pulse_summary`): anonymous pulse eNPS theme summary strictly gated on >= 5 responses.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  STAGE8D_PULSE_MIN_RESPONSES,
  buildDeterministicOneOnOneSummary,
  buildDeterministicPulseSummary,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrOneOnOneDraftSummaryAsk,
  HrOneOnOneDraftSummaryResult,
  HrPulseThemeSummaryAsk,
  HrPulseThemeSummaryResult,
  HrStage8dAiState,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrOneOnOneAiSource, HrPulseThemeAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrStage8dAi {
  reader: Partial<Pick<InboxReader, 'hrOneOnOneSummary' | 'hrPulseSummary'>> | null;
  oneOnOneBudget: DraftBudget;
  pulseBudget: DraftBudget;
}

export interface HrStage8dPorts {
  readOneOnOneSource: (input: {
    employeeId: string;
    okrObjectiveId?: string | null;
    quarter?: string;
  }) => Promise<HrOneOnOneAiSource>;
  recordOneOnOneAudit: (input: {
    employeeId: string;
    okrObjectiveId: string | null;
    aiStatus: HrStage8dAiState;
  }) => Promise<unknown>;
  readPulseSource: (input: { surveyId: string }) => Promise<HrPulseThemeAiSource>;
  recordPulseAudit: (input: {
    surveyId: string;
    aiStatus: HrStage8dAiState;
    responseCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrStage8dAi(
  reader: HrStage8dAi['reader'],
  oneOnOneBudget: DraftBudget,
  pulseBudget: DraftBudget,
): HrStage8dAi {
  return { reader, oneOnOneBudget, pulseBudget };
}

class HrStage8dAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrStage8dAiStoppedError';
  }
}

export async function draftOneOnOneSummary(
  ai: HrStage8dAi,
  ports: HrStage8dPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrOneOnOneDraftSummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrOneOnOneDraftSummaryResult> {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới tạo được nháp buổi trao đổi 1:1');
  }

  const lang = input.lang ?? 'vi';
  const source = await ports.readOneOnOneSource({
    employeeId: input.employeeId,
    ...(input.okrObjectiveId !== undefined ? { okrObjectiveId: input.okrObjectiveId } : {}),
    ...(input.quarter !== undefined ? { quarter: input.quarter } : {}),
  });

  const discussionNotes = input.discussionNotes?.trim() || null;
  const deterministic = buildDeterministicOneOnOneSummary(
    {
      quarter: source.quarter,
      objectiveTitle: source.objectiveTitle,
      objectiveProgressPct: source.objectiveProgressPct,
      keyResults: source.keyResults,
      discussionNotes,
    },
    lang,
  );

  const finish = async (
    status: HrStage8dAiState,
    summaryDraft: string | null,
    actionItemsDraft: string | null,
  ): Promise<HrOneOnOneDraftSummaryResult> => {
    await ports
      .recordOneOnOneAudit({
        employeeId: source.employeeId,
        okrObjectiveId: source.okrObjectiveId,
        aiStatus: status,
      })
      .catch((error: unknown) => {
        console.error('[hr-stage8d-ai] 1:1 draft audit write failed', error instanceof Error ? error.name : typeof error);
      });
    return {
      status,
      tainted: true,
      summaryDraft: summaryDraft ?? deterministic.summary,
      actionItemsDraft: actionItemsDraft ?? deterministic.actionItems,
      deterministicSummary: deterministic.summary,
      deterministicActionItems: deterministic.actionItems,
    };
  };

  const reader = ai.reader;
  const ask = reader?.hrOneOnOneSummary;
  if (!reader || !ask || source.aiStopped) {
    return finish('off', null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, null);
  }

  const hasAnyFacts =
    Boolean(source.objectiveTitle) ||
    source.keyResults.length > 0 ||
    Boolean(discussionNotes) ||
    Boolean(source.recentActionItems);
  if (!hasAnyFacts) {
    return finish('no_data', null, null);
  }

  const ticket = ai.oneOnOneBudget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null, null);
  }

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;

  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrStage8dAiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          quarter: source.quarter,
          departmentName: source.departmentName,
          objectiveTitle: source.objectiveTitle,
          objectiveProgressPct: source.objectiveProgressPct,
          keyResults: source.keyResults,
          discussionNotes,
          recentActionItems: source.recentActionItems,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrStage8dAiStoppedError();
    }

    if (!out.ai.ok || !out.summaryDraft || !out.actionItemsDraft) {
      if (out.ai.reason === 'budget') return finish('budget', null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null);
      if (out.ai.reason === 'off') return finish('off', null, null);
      return finish('failed', null, null);
    }

    return finish('used', out.summaryDraft, out.actionItemsDraft);
  } catch (error: unknown) {
    if (error instanceof HrStage8dAiStoppedError) {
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
      ticket.refund?.();
      throw error;
    }
    if (error instanceof DomainError && (error.status === 401 || error.status === 403 || error.status === 404)) {
      throw error;
    }
    if (error instanceof DomainError && error.code === 'AI_BUDGET_EXHAUSTED') {
      return finish('budget', null, null);
    }
    if (error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429)) {
      return finish('busy', null, null);
    }
    console.error('[hr-stage8d-ai] 1:1 draft failed', error instanceof Error ? error.name : typeof error);
    return finish('failed', null, null);
  } finally {
    ticket.release();
  }
}

export async function summarizePulseSurveyThemes(
  ai: HrStage8dAi,
  ports: HrStage8dPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPulseThemeSummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPulseThemeSummaryResult> {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới tạo được tóm tắt chủ đề eNPS');
  }

  const lang = input.lang ?? 'vi';
  const source = await ports.readPulseSource({ surveyId: input.surveyId });
  const { aggregate } = source;

  const deterministicSummary = buildDeterministicPulseSummary(
    {
      surveyTitle: source.surveyTitle,
      quarter: source.quarter,
      responseCount: aggregate.responseCount,
      promotersCount: aggregate.promotersCount,
      passivesCount: aggregate.passivesCount,
      detractorsCount: aggregate.detractorsCount,
      enpsScore: aggregate.enpsScore,
      averageScore: aggregate.averageScore,
      anonymizedComments: aggregate.anonymizedComments,
    },
    lang,
  );

  const finish = async (
    status: HrStage8dAiState,
    summary: string | null,
    themes: string[],
  ): Promise<HrPulseThemeSummaryResult> => {
    await ports
      .recordPulseAudit({
        surveyId: source.surveyId,
        aiStatus: status,
        responseCount: aggregate.responseCount,
      })
      .catch((error: unknown) => {
        console.error('[hr-stage8d-ai] pulse theme audit write failed', error instanceof Error ? error.name : typeof error);
      });
    return {
      surveyId: source.surveyId,
      status,
      privacyLocked: aggregate.privacyLocked || aggregate.responseCount < STAGE8D_PULSE_MIN_RESPONSES,
      responseCount: aggregate.responseCount,
      minThreshold: aggregate.minThreshold,
      tainted: true,
      summary: summary ?? deterministicSummary,
      themes,
      deterministicSummary,
    };
  };

  // Hard anonymity gate: never invoke an LLM or spend tokens unless >= 5 responses exist.
  if (aggregate.privacyLocked || aggregate.responseCount < STAGE8D_PULSE_MIN_RESPONSES) {
    return finish('locked', null, []);
  }

  const reader = ai.reader;
  const ask = reader?.hrPulseSummary;
  if (!reader || !ask || source.aiStopped) {
    return finish('off', null, []);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, []);
  }

  const ticket = ai.pulseBudget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null, []);
  }

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;

  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrStage8dAiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          surveyTitle: source.surveyTitle,
          quarter: source.quarter,
          departmentName: source.departmentName,
          responseCount: aggregate.responseCount,
          promotersCount: aggregate.promotersCount,
          passivesCount: aggregate.passivesCount,
          detractorsCount: aggregate.detractorsCount,
          enpsScore: aggregate.enpsScore,
          averageScore: aggregate.averageScore,
          anonymizedComments: aggregate.anonymizedComments,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrStage8dAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'locked') return finish('locked', null, []);
      if (out.ai.reason === 'budget') return finish('budget', null, []);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, []);
      if (out.ai.reason === 'off') return finish('off', null, []);
      return finish('failed', null, []);
    }

    return finish('used', out.summary, out.themes);
  } catch (error: unknown) {
    if (error instanceof HrStage8dAiStoppedError) {
      return finish('off', null, []);
    }
    if (error instanceof PayrollPromptLeakError) {
      ticket.refund?.();
      return finish('failed', null, []);
    }
    if (error instanceof AiBudgetExhaustedError) {
      return finish('budget', null, []);
    }
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof DomainError && (error.status === 401 || error.status === 403 || error.status === 404)) {
      throw error;
    }
    if (error instanceof DomainError && error.code === 'AI_BUDGET_EXHAUSTED') {
      return finish('budget', null, []);
    }
    if (error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429)) {
      return finish('busy', null, []);
    }
    console.error('[hr-stage8d-ai] pulse theme summary failed', error instanceof Error ? error.name : typeof error);
    return finish('failed', null, []);
  } finally {
    ticket.release();
  }
}
