// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 28A S28-1 (#8748) Ly coworker (`hr.contract_conversion_audit`):
// reads `hr.contract.conversion_hub`, strips ALL employee rows, names, job titles, departments,
// addendum numbers, and UUIDs before passing aggregate bucket counts to `@ludy/agent`,
// executes `auditContractConversionWithLy` under `guardAiMeter` + `withAiScope`, records non-PII
// audit via `hr.contract.conversion_ai_audit`, and falls back deterministically when AI is off or over budget.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  auditContractConversionWithLy,
  buildDeterministicContractConversionBrief,
  withAiScope,
  type AiMeter,
  type HrContractConversionAuditPromptInput,
  type HrContractConversionDeterministicBrief,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrContractConversionAiAuditAsk,
  HrContractConversionAiAuditCommandInput,
  HrContractConversionAiAuditResult,
  HrContractConversionAiState,
  HrContractConversionHubInput,
  HrContractConversionHubResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrContractConversionAi {
  reader: Partial<Pick<InboxReader, 'hrContractConversionAudit'>> | null;
  budget: DraftBudget;
}

export interface HrContractConversionAiPorts {
  readHub: (input: HrContractConversionHubInput) => Promise<HrContractConversionHubResult>;
  recordAudit: (input: HrContractConversionAiAuditCommandInput) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrContractConversionAi(
  reader: HrContractConversionAi['reader'],
  budget: DraftBudget,
): HrContractConversionAi {
  return { reader, budget };
}

class HrContractConversionAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrContractConversionAiStoppedError';
  }
}

function isRateLimitError(error: unknown): boolean {
  return (
    (error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429)) ||
    (typeof error === 'object' &&
      error !== null &&
      ((error as { status?: unknown }).status === 429 ||
        (error as { statusCode?: unknown }).statusCode === 429 ||
        (error as { code?: unknown }).code === 'RATE_LIMITED'))
  );
}

export async function runHrContractConversionAuditWithLy(
  ai: HrContractConversionAi,
  ports: HrContractConversionAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrContractConversionAiAuditAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions | undefined,
): Promise<HrContractConversionAiAuditResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đã đăng nhập mới chạy được kiểm tra tuân thủ chuyển đổi hợp đồng',
    );
  }

  const lang = input.lang ?? 'vi';
  const hub = await ports.readHub({
    horizonDays: input.horizonDays ?? 30,
    ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
    ...(input.asOf !== undefined ? { asOf: input.asOf } : {}),
  });

  // Strip items[], legalEntityId, employee names/codes, and all UUIDs before passing anything to @ludy/agent.
  const promptInput: HrContractConversionAuditPromptInput = {
    language: lang,
    source: {
      asOf: hub.asOf,
      horizonDays: hub.horizonDays,
      totalActionable: hub.summary.totalActionable,
      probationOverdueCount: hub.summary.probationOverdueCount,
      probationEndingCount: hub.summary.probationEndingCount,
      fixedTermPast30dAutoIndefiniteCount: hub.summary.fixedTermPast30dAutoIndefiniteCount,
      fixedTermWithin30dDeadlineCount: hub.summary.fixedTermWithin30dDeadlineCount,
      fixedTermExpiringCount: hub.summary.fixedTermExpiringCount,
      finalFixedTermMustIndefiniteCount: hub.summary.finalFixedTermMustIndefiniteCount,
      art20AutoIndefiniteCount: hub.summary.art20AutoIndefiniteCount,
      mustConvertToIndefiniteCount: hub.summary.mustConvertToIndefiniteCount,
      probationExceedsCapCount: hub.summary.probationExceedsCapCount,
      draftAddendumCount: hub.summary.draftAddendumCount,
      hasOverdueViolations: hub.hasOverdueViolations,
    },
  };

  let deterministic: HrContractConversionDeterministicBrief;
  try {
    deterministic = buildDeterministicContractConversionBrief(promptInput);
  } catch {
    deterministic = {
      summary:
        lang === 'vi'
          ? `Tại ngày ${hub.asOf}: không thể tạo tóm tắt tự động do dữ liệu thống kê không hợp lệ.`
          : `As of ${hub.asOf}: unable to generate deterministic summary due to invalid metric data.`,
      highlights: [],
      nextActions: [],
      usedAi: false,
    };
  }

  const finish = async (
    aiState: HrContractConversionAiState,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrContractConversionAiAuditResult> => {
    try {
      await ports.recordAudit({
        asOf: hub.asOf,
        ...(hub.legalEntityId !== null ? { legalEntityId: hub.legalEntityId } : {}),
        outcome: aiState,
        language: lang,
        totalActionable: hub.summary.totalActionable,
        probationOverdueCount: hub.summary.probationOverdueCount,
        probationEndingCount: hub.summary.probationEndingCount,
        fixedTermPast30dAutoIndefiniteCount: hub.summary.fixedTermPast30dAutoIndefiniteCount,
        fixedTermWithin30dDeadlineCount: hub.summary.fixedTermWithin30dDeadlineCount,
        fixedTermExpiringCount: hub.summary.fixedTermExpiringCount,
        finalFixedTermMustIndefiniteCount: hub.summary.finalFixedTermMustIndefiniteCount,
        hasOverdueViolations: hub.hasOverdueViolations,
      });
    } catch (error: unknown) {
      console.error(
        '[hr-contract-conversion-ai] audit write failed',
        error instanceof Error ? error.message : String(error),
      );
    }

    return {
      ai: aiState,
      tainted: true,
      asOf: hub.asOf,
      legalEntityId: hub.legalEntityId,
      hasOverdueViolations: hub.hasOverdueViolations,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
    };
  };

  try {
    const deterministicOutcome = await auditContractConversionWithLy(promptInput, {
      aiEnabled: false,
    });
    deterministic = deterministicOutcome.deterministic;
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) {
      return finish('error', null, null, null);
    }
    throw error;
  }

  const reader = ai.reader;
  const ask = reader?.hrContractConversionAudit;
  if (input.withAi === false || !reader || !ask || (await ports.isAiStopped())) {
    return finish('off', null, null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('over_budget', null, null, null);
  }

  const forbiddenSet = new Set<string>();
  if (hub.legalEntityId) forbiddenSet.add(hub.legalEntityId);
  for (const item of hub.items) {
    forbiddenSet.add(item.employeeId);
    forbiddenSet.add(item.employmentId);
    if (item.displayName.trim().length >= 2) forbiddenSet.add(item.displayName.trim());
    if (item.jobTitle && item.jobTitle.trim().length >= 4) forbiddenSet.add(item.jobTitle.trim());
    if (item.departmentName && item.departmentName.trim().length >= 4) {
      forbiddenSet.add(item.departmentName.trim());
    }
    if (item.latestAddendumId) forbiddenSet.add(item.latestAddendumId);
    if (item.latestAddendumNumber && item.latestAddendumNumber.trim().length >= 4) {
      forbiddenSet.add(item.latestAddendumNumber.trim());
    }
  }
  const forbidden = [...forbiddenSet];

  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: () => ports.isAiStopped(),
      stoppedError: () => new HrContractConversionAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, promptInput, { forbidden }),
    );

    if (await ports.isAiStopped()) {
      throw new HrContractConversionAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.status === 'over_budget') return finish('over_budget', null, null, null);
      if (out.status === 'off') return finish('off', null, null, null);
      return finish('error', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrContractConversionAiStoppedError) {
      return finish('off', null, null, null);
    }
    if (error instanceof PayrollPromptLeakError) {
      ticket.refund?.();
      return finish('error', null, null, null);
    }
    if (
      error instanceof AiBudgetExhaustedError ||
      (error instanceof DomainError && error.code === 'AI_BUDGET_EXHAUSTED')
    ) {
      return finish('over_budget', null, null, null);
    }
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (
      error instanceof DomainError &&
      (error.status === 401 || error.status === 403 || error.status === 404)
    ) {
      throw error;
    }
    if (isRateLimitError(error)) {
      return finish('error', null, null, null);
    }
    return finish('error', null, null, null);
  } finally {
    ticket.release();
  }
}
