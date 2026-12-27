// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-2 (#13064, docs/plan/payroll.md Section 48):
// `hr.recruiting.pipeline.aiStatus` & `hr.recruiting.pipeline.brief`:
// reads pseudonymized recruiting pipeline facts (`C1..Cn`, `O1..On`, `D1..Dn`) strictly for
// authorized `owner`/`admin` callers; evaluates Ly's 4 deterministic recruiting checks (`llmCost: 0`);
// and optionally runs the click-only metered model call strictly outside any database transaction
// under `guardAiMeter` + `withAiScope`, with mid-call and post-call role/scope/kill-switch re-check
// and zero-PII audit logging.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askRecruitingPipelineBrief,
  buildDeterministicRecruitingPipelineBrief,
  evaluateRecruitingPipelineChecks,
  withAiScope,
  type AiMeter,
  type HrRecruitingPipelineBriefOutcome,
  type HrRecruitingPipelineBriefSkip,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrRecruitingPipelineAiMode,
  HrRecruitingPipelineAiStatusCheckInput,
  HrRecruitingPipelineAiStatusInput,
  HrRecruitingPipelineAiStatusResult,
  HrRecruitingPipelineBriefAiReason,
  HrRecruitingPipelineBriefAuditInput,
  HrRecruitingPipelineBriefInput,
  HrRecruitingPipelineBriefResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrRecruitingPipelineBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrRecruitingPipelineAi {
  reader: Partial<Pick<InboxReader, 'hrRecruitingPipelineBrief'>> | null;
  budget: DraftBudget;
}

export interface HrRecruitingPipelineBriefPorts {
  read: (input: HrRecruitingPipelineBriefInput) => Promise<HrRecruitingPipelineBriefSourceData>;
  isAiStopped: (input: HrRecruitingPipelineAiStatusCheckInput) => Promise<boolean>;
  record: (input: HrRecruitingPipelineBriefAuditInput) => Promise<unknown>;
}

export function hrRecruitingPipelineAi(
  reader: HrRecruitingPipelineAi['reader'],
  budget: DraftBudget,
): HrRecruitingPipelineAi {
  return { reader, budget };
}

class HrRecruitingPipelineAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrRecruitingPipelineAiStoppedError';
  }
}

const AUTH_OR_NOT_FOUND_CODES = new Set([
  'FORBIDDEN',
  'UNAUTHORIZED',
  'UNAUTHENTICATED',
  'NOT_FOUND',
  'STEP_UP_REQUIRED',
  'HR_OPENING_NOT_FOUND',
  'HR_LEGAL_ENTITY_NOT_FOUND',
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

function aiModeForReason(reason: HrRecruitingPipelineBriefAiReason): HrRecruitingPipelineAiMode {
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

/**
 * Returns AI kill-switch / budget status plus Ly's 4 deterministic recruiting checks at `llmCost: 0`.
 * Strictly `owner`/`admin` only (`member`, L1 manager, and `viewer` receive `403 FORBIDDEN`).
 */
export async function getHrRecruitingPipelineAiStatus(
  ports: Pick<HrRecruitingPipelineBriefPorts, 'read'>,
  actor: Actor,
  input: HrRecruitingPipelineAiStatusInput,
): Promise<HrRecruitingPipelineAiStatusResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới xem được kiểm tra tuyển dụng',
    );
  }
  const data = await ports.read({
    ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
    ...(input.openingId !== undefined ? { openingId: input.openingId } : {}),
    lang: 'vi',
    checksOnly: true,
  });
  const checks = evaluateRecruitingPipelineChecks(data.source);
  return {
    orgContext: data.orgContext,
    aiStopped: data.aiStopped,
    aiBudgetSpent: data.aiBudgetSpent,
    checks,
    llmCost: 0,
  };
}

/**
 * Evaluates Ly's 4 deterministic recruiting checks (`llmCost: 0`) and, only on explicit user click
 * (`withAi: true` or `checksOnly: false`, never on default or `checksOnly: true`), executes the
 * metered zero-PII pipeline brief strictly outside DB transactions under `guardAiMeter` +
 * `withAiScope` with mid-call and post-call role/scope/kill-switch re-checks.
 */
export async function generateHrRecruitingPipelineBrief(
  ai: HrRecruitingPipelineAi,
  ports: HrRecruitingPipelineBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrRecruitingPipelineBriefInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrRecruitingPipelineBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới xem được tóm tắt bảng tuyển dụng',
    );
  }

  const data = await ports.read(input);
  const briefInput = { language: data.lang, source: data.source };
  const forbidden = data.forbiddenTerms;
  const statusInput: HrRecruitingPipelineAiStatusCheckInput = {
    ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
    ...(input.openingId !== undefined ? { openingId: input.openingId } : {}),
    requiredLegalEntityIds: data.scopeLegalEntityIds,
  };
  const withoutModel = (skip: HrRecruitingPipelineBriefSkip) =>
    askRecruitingPipelineBrief(briefInput, { skip, forbidden });

  // Click-only default: default `{}` and `checksOnly: true` always run strictly at `llmCost: 0`.
  const checksOnlyMode =
    input.checksOnly === true || (input.withAi === undefined && input.checksOnly === undefined);

  const callModel = async (): Promise<HrRecruitingPipelineBriefOutcome> => {
    const reader = ai.reader;
    const runBrief = reader?.hrRecruitingPipelineBrief;
    if (checksOnlyMode) return withoutModel('not_requested');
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
        stoppedError: () => new HrRecruitingPipelineAiStoppedError(),
        checkStoppedAfterAdmit: true,
        onAdmitRejected: () => ticket.refund?.(),
      });
      const outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
        runBrief.call(reader, briefInput, { forbidden }),
      );
      // Re-check after model returns: revoked role/le_scope throws 403; active kill switch falls back.
      return (await ports.isAiStopped(statusInput)) ? await withoutModel('off') : outcome;
    } catch (error: unknown) {
      if (error instanceof PayrollPromptLeakError || error instanceof AiMeterMissingError) {
        throw error;
      }
      if (error instanceof HrRecruitingPipelineAiStoppedError) return withoutModel('off');
      if (error instanceof AiBudgetExhaustedError) return withoutModel('budget');
      if (isRateLimitError(error)) return withoutModel('rate_limited');
      if (isAuthOrNotFoundError(error)) throw error;
      console.error('[hr-recruiting-pipeline-ai] brief failed', {
        orgId,
        openingId: data.openingId,
      });
      return withoutModel('unavailable');
    } finally {
      ticket.release();
    }
  };

  let shown: Pick<
    HrRecruitingPipelineBriefResult,
    | 'checks'
    | 'narrative'
    | 'priorities'
    | 'highlights'
    | 'nextActions'
    | 'deterministicNarrative'
    | 'aiUsed'
    | 'llmCost'
    | 'aiMode'
    | 'fallbackReason'
    | 'ai'
  >;
  try {
    const outcome = await callModel();
    const useAiText = outcome.aiUsed && outcome.narrative !== null;
    const narrative = useAiText ? outcome.narrative! : outcome.deterministic.narrative;
    const highlights =
      useAiText && outcome.highlights.length > 0
        ? outcome.highlights
        : outcome.deterministic.highlights;
    const priorities =
      useAiText && outcome.priorities.length > 0
        ? outcome.priorities
        : outcome.deterministic.priorities;
    shown = {
      checks: outcome.checks,
      narrative,
      priorities,
      highlights,
      nextActions: priorities,
      deterministicNarrative: outcome.deterministic.narrative,
      aiUsed: outcome.aiUsed,
      llmCost: outcome.llmCost,
      aiMode: aiModeForReason(outcome.ai.reason),
      fallbackReason: outcome.fallbackReason,
      ai: outcome.ai,
    };
  } catch (error: unknown) {
    if (!(error instanceof PayrollPromptLeakError)) throw error;
    const checks = evaluateRecruitingPipelineChecks(data.source);
    const det = buildDeterministicRecruitingPipelineBrief(briefInput, checks);
    shown = {
      checks,
      narrative: det.narrative,
      priorities: det.priorities,
      highlights: det.highlights,
      nextActions: det.priorities,
      deterministicNarrative: det.narrative,
      aiUsed: false,
      llmCost: 0,
      aiMode: 'refused',
      fallbackReason: 'refused',
      ai: { ok: false, reason: 'refused' },
    };
  }

  const result: HrRecruitingPipelineBriefResult = {
    orgContext: data.orgContext,
    openingId: data.openingId,
    ...shown,
    generatedAt: new Date().toISOString(),
    tainted: true,
    humanApprovalRequired: true,
  };

  if (checksOnlyMode) return result;
  try {
    await ports.record({
      ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
      ...(input.openingId !== undefined ? { openingId: input.openingId } : {}),
      lang: data.lang,
      aiOk: result.ai.ok,
      aiMode: result.aiMode,
      checkCount: result.checks.length,
      flaggedCheckCount: result.checks.filter((c) => c.severity !== 'info').length,
      blockingCheckCount: result.checks.filter((c) => c.severity === 'block').length,
      requiredLegalEntityIds: data.scopeLegalEntityIds,
    });
  } catch (error: unknown) {
    if (isAuthOrNotFoundError(error)) throw error;
    console.error('[hr-recruiting-pipeline-ai] audit write failed', {
      orgId,
      openingId: result.openingId,
    });
  }
  return result;
}
