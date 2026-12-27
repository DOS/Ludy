// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-2 (#13211): `hr.performanceComp.brief`.
// Reads pseudonymized performance-compensation facts, runs Ly's 4 deterministic checks (`llmCost: 0`),
// and optionally calls the metered model outside any DB transaction. Audits counts and codes only.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askPerformanceCompBrief,
  buildDeterministicPerformanceCompBrief,
  evaluatePerformanceCompChecks,
  withAiScope,
  type AiMeter,
  type HrPerformanceCompBriefOutcome,
  type HrPerformanceCompSkip,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrPerformanceCompBriefAsk,
  HrPerformanceCompBriefAuditInput,
  HrPerformanceCompBriefResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrPerformanceCompBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrPerformanceCompAi {
  reader: Partial<Pick<InboxReader, 'hrPerformanceCompBrief'>> | null;
  budget: DraftBudget;
}

export interface HrPerformanceCompBriefPorts {
  read: (input: HrPerformanceCompBriefAsk) => Promise<HrPerformanceCompBriefSourceData>;
  isAiStopped: () => Promise<boolean>;
  record: (input: HrPerformanceCompBriefAuditInput) => Promise<unknown>;
}

export function hrPerformanceCompAi(
  reader: HrPerformanceCompAi['reader'],
  budget: DraftBudget,
): HrPerformanceCompAi {
  return { reader, budget };
}

class HrPerformanceCompAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrPerformanceCompAiStoppedError';
  }
}

const AUTH_OR_NOT_FOUND_CODES = new Set([
  'FORBIDDEN',
  'UNAUTHORIZED',
  'UNAUTHENTICATED',
  'NOT_FOUND',
  'STEP_UP_REQUIRED',
]);

const field = (error: unknown, name: 'status' | 'statusCode' | 'code'): unknown =>
  typeof error === 'object' && error !== null ? (error as Record<string, unknown>)[name] : undefined;

function hasStatus(error: unknown, statuses: readonly number[]): boolean {
  return [field(error, 'status'), field(error, 'statusCode')].some(
    (s) => typeof s === 'number' && statuses.includes(s),
  );
}

function isAuthOrNotFoundError(error: unknown): boolean {
  const code = field(error, 'code');
  return hasStatus(error, [401, 403, 404]) || (typeof code === 'string' && AUTH_OR_NOT_FOUND_CODES.has(code));
}

const isRateLimitError = (error: unknown): boolean =>
  hasStatus(error, [429]) || field(error, 'code') === 'RATE_LIMITED';

export async function generateHrPerformanceCompBrief(
  ai: HrPerformanceCompAi,
  ports: HrPerformanceCompBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPerformanceCompBriefAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPerformanceCompBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản trị viên đã đăng nhập mới xem được kiểm tra rủi ro của đề xuất lương thưởng theo đánh giá',
    );
  }

  const data = await ports.read(input);
  const briefInput = { language: data.lang, source: data.source };
  const forbidden = data.forbiddenTerms;
  const withoutModel = (skip: HrPerformanceCompSkip) => askPerformanceCompBrief(briefInput, { skip, forbidden });

  const callModel = async (): Promise<HrPerformanceCompBriefOutcome> => {
    const reader = ai.reader;
    const runBrief = reader?.hrPerformanceCompBrief;
    if (input.checksOnly === true) return withoutModel('not_requested');
    if (!reader || !runBrief || data.aiStopped) return withoutModel('off');
    if (data.aiBudgetSpent) return withoutModel('budget');
    const ticket = ai.budget.take(orgId, actor.userId);
    if (!ticket.allowed) return withoutModel('rate_limited');

    try {
      const baseMeter =
        meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
      const guardedMeter = guardAiMeter(baseMeter, {
        isStopped: () => ports.isAiStopped(),
        stoppedError: () => new HrPerformanceCompAiStoppedError(),
        checkStoppedAfterAdmit: true,
        onAdmitRejected: () => ticket.refund?.(),
      });
      const outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
        runBrief.call(reader, briefInput, { forbidden }),
      );
      return (await ports.isAiStopped()) ? await withoutModel('off') : outcome;
    } catch (error: unknown) {
      if (error instanceof PayrollPromptLeakError || error instanceof AiMeterMissingError) throw error;
      if (error instanceof HrPerformanceCompAiStoppedError) return withoutModel('off');
      if (error instanceof AiBudgetExhaustedError) return withoutModel('budget');
      if (isRateLimitError(error)) return withoutModel('rate_limited');
      if (isAuthOrNotFoundError(error)) throw error;
      console.error('[hr-performance-comp-ai] brief failed', error instanceof Error ? error.name : typeof error);
      return withoutModel('unavailable');
    } finally {
      ticket.release();
    }
  };

  let shown: Pick<HrPerformanceCompBriefResult, 'checks' | 'summary' | 'highlights' | 'nextActions' | 'ai'>;
  try {
    const outcome = await callModel();
    const text =
      outcome.usedAi && outcome.summary !== null
        ? { summary: outcome.summary, highlights: outcome.highlights, nextActions: outcome.nextActions }
        : outcome.deterministic;
    shown = { checks: outcome.checks, ...text, ai: outcome.ai };
  } catch (error: unknown) {
    if (!(error instanceof PayrollPromptLeakError)) throw error;
    const checks = evaluatePerformanceCompChecks(data.source);
    shown = {
      checks,
      ...buildDeterministicPerformanceCompBrief(briefInput, checks),
      ai: { ok: false, reason: 'refused' },
    };
  }

  const result: HrPerformanceCompBriefResult = {
    reviewParticipantId: data.reviewParticipantId,
    localizationPack: data.source.localizationPack,
    currency: data.source.currency,
    effectiveOn: data.source.effectiveOn,
    payrollEffectiveMonth: data.source.payrollEffectiveMonth,
    ...shown,
    tainted: true,
    humanApprovalRequired: true,
  };

  if (input.checksOnly === true) return result;
  try {
    await ports.record({
      reviewParticipantId: result.reviewParticipantId,
      lang: data.lang,
      aiOk: result.ai.ok,
      aiOutcome: result.ai.reason,
      checkCount: result.checks.length,
      flaggedCheckCount: result.checks.filter((c) => c.severity !== 'info').length,
      blockingCheckCount: result.checks.filter((c) => c.severity === 'block').length,
    });
  } catch (error: unknown) {
    if (isAuthOrNotFoundError(error)) throw error;
    console.error('[hr-performance-comp-ai] audit write failed', {
      orgId,
      reviewParticipantId: result.reviewParticipantId,
    });
  }
  return result;
}
