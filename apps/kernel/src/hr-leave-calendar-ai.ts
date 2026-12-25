// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-2 (#12704, docs/plan/payroll.md Section 46):
// `hr.team.leaveCalendar.brief`: reads pseudonymized leave/coverage facts (D1..Dn / E1..En) for
// authorized L1 managers, active hr_operational delegates, and HR admins; evaluates Ly's 4
// deterministic checks (`llmCost: 0`); and optionally runs the metered model call strictly outside
// any database transaction under `guardAiMeter` + `withAiScope`, with mid-call role/kill-switch
// re-check and zero-PII audit logging.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askLeaveCalendarBrief,
  buildDeterministicLeaveCalendarBrief,
  evaluateLeaveCalendarChecks,
  withAiScope,
  type AiMeter,
  type HrLeaveCalendarBriefOutcome,
  type HrLeaveCalendarBriefSkip,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrLeaveCalendarAiMode,
  HrLeaveCalendarBriefAiReason,
  HrTeamLeaveCalendarAiStatusInput,
  HrTeamLeaveCalendarBriefAuditInput,
  HrTeamLeaveCalendarBriefInput,
  HrTeamLeaveCalendarBriefResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrTeamLeaveCalendarBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrLeaveCalendarAi {
  reader: Partial<Pick<InboxReader, 'hrLeaveCalendarBrief'>> | null;
  budget: DraftBudget;
}

export interface HrLeaveCalendarBriefPorts {
  read: (input: HrTeamLeaveCalendarBriefInput) => Promise<HrTeamLeaveCalendarBriefSourceData>;
  isAiStopped: (input: HrTeamLeaveCalendarAiStatusInput) => Promise<boolean>;
  record: (input: HrTeamLeaveCalendarBriefAuditInput) => Promise<unknown>;
}

export function hrLeaveCalendarAi(
  reader: HrLeaveCalendarAi['reader'],
  budget: DraftBudget,
): HrLeaveCalendarAi {
  return { reader, budget };
}

class HrLeaveCalendarAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrLeaveCalendarAiStoppedError';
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
  return (
    hasStatus(error, [401, 403, 404]) ||
    (typeof code === 'string' && AUTH_OR_NOT_FOUND_CODES.has(code))
  );
}

const isRateLimitError = (error: unknown): boolean =>
  hasStatus(error, [429]) || field(error, 'code') === 'RATE_LIMITED';

function aiModeForReason(reason: HrLeaveCalendarBriefAiReason): HrLeaveCalendarAiMode {
  switch (reason) {
    case 'ok':
      return 'used';
    case 'budget':
      return 'over_budget';
    case 'off':
    case 'rate_limited':
    case 'refused':
    case 'unavailable':
    case 'not_requested':
      return reason;
  }
}

export async function generateHrLeaveCalendarBrief(
  ai: HrLeaveCalendarAi,
  ports: HrLeaveCalendarBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrTeamLeaveCalendarBriefInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrTeamLeaveCalendarBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản lý trực tiếp, người được ủy quyền nhân sự hoặc quản trị viên mới xem được kiểm tra lịch nghỉ phép',
    );
  }

  const data = await ports.read(input);
  const briefInput = { language: data.lang, source: data.source };
  const forbidden = data.forbiddenTerms;
  const statusInput: HrTeamLeaveCalendarAiStatusInput = {
    ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
    ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
    ...(data.scopeWorkLocationId !== null ? { workLocationId: data.scopeWorkLocationId } : {}),
    expectedCapability: data.viewerCapability,
    requiredDepartmentIds: data.scopeDepartmentIds,
    requiredLegalEntityIds: data.scopeLegalEntityIds,
  };
  const withoutModel = (skip: HrLeaveCalendarBriefSkip) =>
    askLeaveCalendarBrief(briefInput, { skip, forbidden });

  const callModel = async (): Promise<HrLeaveCalendarBriefOutcome> => {
    const reader = ai.reader;
    const runBrief = reader?.hrLeaveCalendarBrief;
    if (input.checksOnly === true) return withoutModel('not_requested');
    if (input.withAi === false || !reader || !runBrief || data.aiStopped) {
      return withoutModel('off');
    }
    if (data.aiBudgetSpent) return withoutModel('budget');
    const ticket = ai.budget.take(orgId, actor.userId);
    if (!ticket.allowed) return withoutModel('rate_limited');

    try {
      const baseMeter =
        meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
      const guardedMeter = guardAiMeter(baseMeter, {
        isStopped: () => ports.isAiStopped(statusInput),
        stoppedError: () => new HrLeaveCalendarAiStoppedError(),
        checkStoppedAfterAdmit: true,
        onAdmitRejected: () => ticket.refund?.(),
      });
      const outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
        runBrief.call(reader, briefInput, { forbidden }),
      );
      // Re-check after the model returns: revoked role/delegation throws 403; active kill switch falls back.
      return (await ports.isAiStopped(statusInput)) ? await withoutModel('off') : outcome;
    } catch (error: unknown) {
      if (error instanceof PayrollPromptLeakError || error instanceof AiMeterMissingError) {
        throw error;
      }
      if (error instanceof HrLeaveCalendarAiStoppedError) return withoutModel('off');
      if (error instanceof AiBudgetExhaustedError) return withoutModel('budget');
      if (isRateLimitError(error)) return withoutModel('rate_limited');
      if (isAuthOrNotFoundError(error)) throw error;
      console.error(
        '[hr-leave-calendar-ai] brief failed',
        error instanceof Error ? error.name : typeof error,
      );
      return withoutModel('unavailable');
    } finally {
      ticket.release();
    }
  };

  let shown: Pick<
    HrTeamLeaveCalendarBriefResult,
    'checks' | 'summary' | 'highlights' | 'nextActions' | 'deterministicSummary' | 'llmCost' | 'aiMode' | 'ai'
  >;
  try {
    const outcome = await callModel();
    const text =
      outcome.usedAi && outcome.summary !== null
        ? { summary: outcome.summary, highlights: outcome.highlights, nextActions: outcome.nextActions }
        : outcome.deterministic;
    shown = {
      checks: outcome.checks,
      ...text,
      deterministicSummary: outcome.deterministic.summary,
      llmCost: outcome.llmCost,
      aiMode: aiModeForReason(outcome.ai.reason),
      ai: outcome.ai,
    };
  } catch (error: unknown) {
    if (!(error instanceof PayrollPromptLeakError)) throw error;
    const checks = evaluateLeaveCalendarChecks(data.source);
    const det = buildDeterministicLeaveCalendarBrief(briefInput, checks);
    shown = {
      checks,
      ...det,
      deterministicSummary: det.summary,
      llmCost: 0,
      aiMode: 'refused',
      ai: { ok: false, reason: 'refused' },
    };
  }

  const result: HrTeamLeaveCalendarBriefResult = {
    viewerCapability: data.viewerCapability,
    localizationPack: data.source.localizationPack,
    startOn: data.source.startOn,
    endOn: data.source.endOn,
    ...shown,
    generatedAt: new Date().toISOString(),
    tainted: true,
    humanApprovalRequired: true,
  };

  if (input.checksOnly === true) return result;
  try {
    await ports.record({
      startOn: result.startOn,
      endOn: result.endOn,
      lang: data.lang,
      aiOk: result.ai.ok,
      aiMode: result.aiMode,
      checkCount: result.checks.length,
      flaggedCheckCount: result.checks.filter((c) => c.severity !== 'info').length,
      blockingCheckCount: result.checks.filter((c) => c.severity === 'block').length,
      ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      ...(data.scopeWorkLocationId !== null ? { workLocationId: data.scopeWorkLocationId } : {}),
      expectedCapability: data.viewerCapability,
      requiredDepartmentIds: data.scopeDepartmentIds,
      requiredLegalEntityIds: data.scopeLegalEntityIds,
    });
  } catch (error: unknown) {
    if (isAuthOrNotFoundError(error)) throw error;
    console.error('[hr-leave-calendar-ai] audit write failed', { orgId });
  }
  return result;
}
