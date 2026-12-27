// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-2 (#12519, docs/plan/payroll.md section 45):
// `hr.jobPayChange.brief`: reads the pseudonymized facts of one job or pay change, runs Ly's
// deterministic checks and, unless only the checks were asked for, the metered model call outside any
// database transaction, then audits counts and codes. AI off, over budget, rate limited, failing or
// refused all return the same checks with the brief written by code.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askJobPayChangeBrief,
  buildDeterministicJobPayChangeBrief,
  evaluateJobPayChangeChecks,
  withAiScope,
  type AiMeter,
  type HrJobPayChangeBriefOutcome,
  type HrJobPayChangeBriefSkip,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrJobPayChangeBriefAsk,
  HrJobPayChangeBriefAuditInput,
  HrJobPayChangeBriefResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrJobPayChangeBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrJobPayChangeAi {
  reader: Partial<Pick<InboxReader, 'hrJobPayChangeBrief'>> | null;
  budget: DraftBudget;
}

export interface HrJobPayChangeBriefPorts {
  read: (input: HrJobPayChangeBriefAsk) => Promise<HrJobPayChangeBriefSourceData>;
  isAiStopped: () => Promise<boolean>;
  record: (input: HrJobPayChangeBriefAuditInput) => Promise<unknown>;
}

export function hrJobPayChangeAi(reader: HrJobPayChangeAi['reader'], budget: DraftBudget): HrJobPayChangeAi {
  return { reader, budget };
}

class HrJobPayChangeAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrJobPayChangeAiStoppedError';
  }
}

const AUTH_OR_NOT_FOUND_CODES = new Set(['FORBIDDEN', 'UNAUTHORIZED', 'UNAUTHENTICATED', 'NOT_FOUND', 'STEP_UP_REQUIRED']);

const field = (error: unknown, name: 'status' | 'statusCode' | 'code'): unknown =>
  typeof error === 'object' && error !== null ? (error as Record<string, unknown>)[name] : undefined;

function hasStatus(error: unknown, statuses: readonly number[]): boolean {
  return [field(error, 'status'), field(error, 'statusCode')].some((s) => typeof s === 'number' && statuses.includes(s));
}

function isAuthOrNotFoundError(error: unknown): boolean {
  const code = field(error, 'code');
  return hasStatus(error, [401, 403, 404]) || (typeof code === 'string' && AUTH_OR_NOT_FOUND_CODES.has(code));
}

const isRateLimitError = (error: unknown): boolean =>
  hasStatus(error, [429]) || field(error, 'code') === 'RATE_LIMITED';

export async function generateHrJobPayChangeBrief(
  ai: HrJobPayChangeAi,
  ports: HrJobPayChangeBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrJobPayChangeBriefAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrJobPayChangeBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản trị viên đã đăng nhập mới xem được kiểm tra rủi ro của thay đổi công việc hoặc lương',
    );
  }

  const data = await ports.read(input);
  const briefInput = { language: data.lang, source: data.source };
  const forbidden = data.forbiddenTerms;
  const withoutModel = (skip: HrJobPayChangeBriefSkip) => askJobPayChangeBrief(briefInput, { skip, forbidden });

  const callModel = async (): Promise<HrJobPayChangeBriefOutcome> => {
    const reader = ai.reader;
    const runBrief = reader?.hrJobPayChangeBrief;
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
        stoppedError: () => new HrJobPayChangeAiStoppedError(),
        checkStoppedAfterAdmit: true,
        onAdmitRejected: () => ticket.refund?.(),
      });
      const outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
        runBrief.call(reader, briefInput, { forbidden }),
      );
      // Read again after the call: access revoked or AI stopped meanwhile must not show the text.
      return (await ports.isAiStopped()) ? await withoutModel('off') : outcome;
    } catch (error: unknown) {
      if (error instanceof PayrollPromptLeakError || error instanceof AiMeterMissingError) throw error;
      if (error instanceof HrJobPayChangeAiStoppedError) return withoutModel('off');
      if (error instanceof AiBudgetExhaustedError) return withoutModel('budget');
      if (isRateLimitError(error)) return withoutModel('rate_limited');
      if (isAuthOrNotFoundError(error)) throw error;
      console.error('[hr-job-pay-change-ai] brief failed', error instanceof Error ? error.name : typeof error);
      return withoutModel('unavailable');
    } finally {
      ticket.release();
    }
  };

  let shown: Pick<HrJobPayChangeBriefResult, 'checks' | 'summary' | 'highlights' | 'nextActions' | 'ai'>;
  try {
    const outcome = await callModel();
    const text =
      outcome.usedAi && outcome.summary !== null
        ? { summary: outcome.summary, highlights: outcome.highlights, nextActions: outcome.nextActions }
        : outcome.deterministic;
    shown = { checks: outcome.checks, ...text, ai: outcome.ai };
  } catch (error: unknown) {
    if (!(error instanceof PayrollPromptLeakError)) throw error;
    // The prompt was refused before it left the server; the checks and the brief written by code need no prompt.
    const checks = evaluateJobPayChangeChecks(data.source);
    shown = { checks, ...buildDeterministicJobPayChangeBrief(briefInput, checks), ai: { ok: false, reason: 'refused' } };
  }

  const result: HrJobPayChangeBriefResult = {
    changeId: data.changeId,
    localizationPack: data.source.localizationPack,
    currency: data.source.currency,
    effectiveOn: data.source.effectiveOn,
    payrollEffectiveMonth: data.source.payrollEffectiveMonth,
    ...shown,
    tainted: true,
    humanApprovalRequired: true,
  };

  // Checks alone are a read, and the sensitive read is audited already; a form may ask for them on every edit.
  if (input.checksOnly === true) return result;
  try {
    await ports.record({
      changeId: result.changeId,
      lang: data.lang,
      aiOk: result.ai.ok,
      aiOutcome: result.ai.reason,
      checkCount: result.checks.length,
      flaggedCheckCount: result.checks.filter((c) => c.severity !== 'info').length,
      blockingCheckCount: result.checks.filter((c) => c.severity === 'block').length,
    });
  } catch (error: unknown) {
    if (isAuthOrNotFoundError(error)) throw error;
    console.error('[hr-job-pay-change-ai] audit write failed', { orgId, changeId: result.changeId });
  }
  return result;
}
