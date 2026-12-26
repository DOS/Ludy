// SPDX-License-Identifier: AGPL-3.0-only
// Stage 45 S45-2 (#12890, docs/plan/payroll.md Section 47):
// `hr.attendance.exceptionWorkbench.brief`: reads pseudonymized attendance, OT, and freeze facts
// (E1..En / D1..Dn) for authorized HR admins, L1 managers, active hr_operational delegates, and
// branch managers; evaluates Ly's 4 deterministic checks (`llmCost: 0`); and optionally runs the
// metered model call strictly outside any database transaction under `guardAiMeter` + `withAiScope`,
// with mid-call and post-call role/kill-switch re-check and zero-PII audit logging.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askAttendanceWorkbenchBrief,
  buildDeterministicAttendanceWorkbenchBrief,
  evaluateAttendanceWorkbenchChecks,
  withAiScope,
  type AiMeter,
  type HrAttendanceWorkbenchBriefOutcome,
  type HrAttendanceWorkbenchBriefSkip,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrAttendanceExceptionWorkbenchAiStatusInput,
  HrAttendanceExceptionWorkbenchBriefAuditInput,
  HrAttendanceExceptionWorkbenchBriefInput,
  HrAttendanceExceptionWorkbenchBriefResult,
  HrAttendanceWorkbenchAiMode,
  HrAttendanceWorkbenchBriefAiReason,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrAttendanceWorkbenchBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrAttendanceWorkbenchAi {
  reader: Partial<Pick<InboxReader, 'hrAttendanceWorkbenchBrief'>> | null;
  budget: DraftBudget;
}

export interface HrAttendanceWorkbenchBriefPorts {
  read: (
    input: HrAttendanceExceptionWorkbenchBriefInput,
  ) => Promise<HrAttendanceWorkbenchBriefSourceData>;
  isAiStopped: (input: HrAttendanceExceptionWorkbenchAiStatusInput) => Promise<boolean>;
  record: (input: HrAttendanceExceptionWorkbenchBriefAuditInput) => Promise<unknown>;
}

export function hrAttendanceWorkbenchAi(
  reader: HrAttendanceWorkbenchAi['reader'],
  budget: DraftBudget,
): HrAttendanceWorkbenchAi {
  return { reader, budget };
}

class HrAttendanceWorkbenchAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrAttendanceWorkbenchAiStoppedError';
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

function aiModeForReason(reason: HrAttendanceWorkbenchBriefAiReason): HrAttendanceWorkbenchAiMode {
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

export async function generateHrAttendanceWorkbenchBrief(
  ai: HrAttendanceWorkbenchAi,
  ports: HrAttendanceWorkbenchBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrAttendanceExceptionWorkbenchBriefInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrAttendanceExceptionWorkbenchBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản trị nhân sự, quản lý phòng ban, người được ủy quyền duyệt hoặc quản lý chi nhánh mới xem được kiểm tra bảng xử lý công',
    );
  }

  const data = await ports.read(input);
  const briefInput = { language: data.lang, source: data.source };
  const forbidden = data.forbiddenTerms;
  const statusInput: HrAttendanceExceptionWorkbenchAiStatusInput = {
    month: data.month,
    legalEntityId: data.legalEntityId,
    ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
    expectedCapability: data.viewerCapability,
    requiredDepartmentIds: data.scopeDepartmentIds,
    requiredLegalEntityIds: data.scopeLegalEntityIds,
    requiredWorkLocationIds: data.scopeWorkLocationIds,
  };
  const withoutModel = (skip: HrAttendanceWorkbenchBriefSkip) =>
    askAttendanceWorkbenchBrief(briefInput, { skip, forbidden });

  const callModel = async (): Promise<HrAttendanceWorkbenchBriefOutcome> => {
    const reader = ai.reader;
    const runBrief = reader?.hrAttendanceWorkbenchBrief;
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
        stoppedError: () => new HrAttendanceWorkbenchAiStoppedError(),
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
      if (error instanceof HrAttendanceWorkbenchAiStoppedError) return withoutModel('off');
      if (error instanceof AiBudgetExhaustedError) return withoutModel('budget');
      if (isRateLimitError(error)) return withoutModel('rate_limited');
      if (isAuthOrNotFoundError(error)) throw error;
      console.error('[hr-attendance-workbench-ai] brief failed', {
        orgId,
        month: data.source.month,
      });
      return withoutModel('unavailable');
    } finally {
      ticket.release();
    }
  };

  let shown: Pick<
    HrAttendanceExceptionWorkbenchBriefResult,
    | 'checks'
    | 'summary'
    | 'highlights'
    | 'nextActions'
    | 'deterministicSummary'
    | 'llmCost'
    | 'aiMode'
    | 'ai'
  >;
  try {
    const outcome = await callModel();
    const text =
      outcome.usedAi && outcome.summary !== null
        ? {
            summary: outcome.summary,
            highlights: outcome.highlights,
            nextActions: outcome.nextActions,
          }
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
    const checks = evaluateAttendanceWorkbenchChecks(data.source);
    const det = buildDeterministicAttendanceWorkbenchBrief(briefInput, checks);
    shown = {
      checks,
      ...det,
      deterministicSummary: det.summary,
      llmCost: 0,
      aiMode: 'refused',
      ai: { ok: false, reason: 'refused' },
    };
  }

  const result: HrAttendanceExceptionWorkbenchBriefResult = {
    legalEntityId: data.legalEntityId,
    month: data.month,
    orgTimezone: data.orgTimezone,
    viewerCapability: data.viewerCapability,
    localizationPack: data.source.localizationPack,
    isGlobalPack: data.source.isGlobalPack,
    ...shown,
    generatedAt: new Date().toISOString(),
    tainted: true,
    humanApprovalRequired: true,
  };

  if (input.checksOnly === true) return result;
  try {
    await ports.record({
      legalEntityId: result.legalEntityId,
      month: result.month,
      lang: data.lang,
      aiOk: result.ai.ok,
      aiMode: result.aiMode,
      checkCount: result.checks.length,
      flaggedCheckCount: result.checks.filter((c) => c.severity !== 'info').length,
      blockingCheckCount: result.checks.filter((c) => c.severity === 'block').length,
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      expectedCapability: data.viewerCapability,
      requiredDepartmentIds: data.scopeDepartmentIds,
      requiredLegalEntityIds: data.scopeLegalEntityIds,
      requiredWorkLocationIds: data.scopeWorkLocationIds,
    });
  } catch (error: unknown) {
    if (isAuthOrNotFoundError(error)) throw error;
    console.error('[hr-attendance-workbench-ai] audit write failed', {
      orgId,
      month: result.month,
    });
  }
  return result;
}
