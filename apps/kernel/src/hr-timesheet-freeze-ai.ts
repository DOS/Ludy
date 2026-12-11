// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 19 S19-3 (#8007) Ly coworker (`hr.timesheet_freeze_check`):
// pseudonymized (E1..En) monthly timesheet pre-freeze check with deterministic AI-off fallback.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  TIMESHEET_FREEZE_CHECK_PROMPT_LIMIT,
  buildDeterministicTimesheetFreezeCheck,
  withAiScope,
  type AiMeter,
  type HrTimesheetFreezeCheckEmployeeFact,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrTimesheetFreezeAiAsk,
  HrTimesheetFreezeAiAudit,
  HrTimesheetFreezeAiResult,
  HrTimesheetFreezeAiState,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrTimesheetFreezeAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrTimesheetFreezeAi {
  reader: Partial<Pick<InboxReader, 'hrTimesheetFreezeCheck'>> | null;
  budget: DraftBudget;
}

export interface HrTimesheetFreezeAiPorts {
  readSource: (input: HrTimesheetFreezeAiAsk) => Promise<HrTimesheetFreezeAiSource>;
  recordAudit: (input: HrTimesheetFreezeAiAudit) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrTimesheetFreezeAi(
  reader: HrTimesheetFreezeAi['reader'],
  budget: DraftBudget,
): HrTimesheetFreezeAi {
  return { reader, budget };
}

class HrTimesheetFreezeAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrTimesheetFreezeAiStoppedError';
  }
}

export async function checkHrTimesheetFreezeWithLy(
  ai: HrTimesheetFreezeAi,
  ports: HrTimesheetFreezeAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrTimesheetFreezeAiAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrTimesheetFreezeAiResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu, quản trị viên hoặc quản lý bộ phận đã đăng nhập mới kiểm tra được bảng công trước khi khóa',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);

  // Strip employeeId, displayName, and departmentName before passing anything to @ludy/agent.
  const promptEmployees: HrTimesheetFreezeCheckEmployeeFact[] = source.employees.map((item) => ({
    alias: item.alias,
    confirmationStatus: item.confirmationStatus,
    standardDays: item.standardDays,
    workedDays: item.workedDays,
    workedHours: item.workedHours,
    paidLeaveDays: item.paidLeaveDays,
    unpaidDays: item.unpaidDays,
    otWeekdayHours: item.otWeekdayHours,
    otWeekendHours: item.otWeekendHours,
    otHolidayHours: item.otHolidayHours,
    nightHours: item.nightHours,
    lateCount: item.lateCount,
    earlyLeaveCount: item.earlyLeaveCount,
    missingCheckoutCount: item.missingCheckoutCount,
    hasLinkedCorrection: item.hasLinkedCorrection,
    hasDisputeReason: item.hasDisputeReason,
    hasResolutionNote: item.hasResolutionNote,
  }));

  const deterministic = buildDeterministicTimesheetFreezeCheck({
    language: lang,
    todayVn: source.todayVn,
    counts: source.counts,
    employees: promptEmployees,
  });

  const finish = async (
    status: HrTimesheetFreezeAiState,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrTimesheetFreezeAiResult> => {
    await ports
      .recordAudit({
        aiStatus: status,
        month: source.month,
        periodStatus: source.periodStatus,
        totalEmployees: source.counts.totalEmployees,
        pendingCount: source.counts.pendingCount,
        disputedCount: source.counts.disputedCount,
        missingCheckoutEmployees: source.counts.missingCheckoutEmployees,
        pendingCorrectionsCount: source.counts.pendingCorrectionsCount,
        lockReady: source.counts.lockReady,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-timesheet-freeze-ai] audit write failed',
          error instanceof Error ? error.message : String(error),
        );
      });

    return {
      status,
      usedAi: status === 'used',
      tainted: true,
      legalEntityId: source.legalEntityId,
      month: source.month,
      periodStatus: source.periodStatus,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
      counts: source.counts,
      employees: source.employees,
      totalCount: source.counts.totalMatchingEmployees,
      truncated: Boolean(
        source.counts.truncated ||
          source.counts.totalMatchingEmployees > source.employees.length,
      ),
      promptTruncated:
        Math.min(promptEmployees.length, TIMESHEET_FREEZE_CHECK_PROMPT_LIMIT) <
        source.counts.totalMatchingEmployees,
    };
  };

  if (source.periodStatus === 'unopened' || source.counts.totalEmployees === 0) {
    return finish('no_data', null, null, null);
  }

  const reader = ai.reader;
  const ask = reader?.hrTimesheetFreezeCheck;
  if (input.withAi === false || !reader || !ask || source.aiStopped) {
    return finish('off', null, null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null, null, null);
  }

  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: () => ports.isAiStopped(),
      stoppedError: () => new HrTimesheetFreezeAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          todayVn: source.todayVn,
          counts: source.counts,
          employees: promptEmployees,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrTimesheetFreezeAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null, null);
      if (out.ai.reason === 'off') return finish('off', null, null, null);
      return finish('failed', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrTimesheetFreezeAiStoppedError) {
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
  } finally {
    ticket.release();
  }
}
