// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 18 S18-3 (#7866) Ly coworker (`hr.shift_schedule_check`):
// pseudonymized (E1..En) weekly shift schedule check with deterministic AI-off fallback.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  SHIFT_SCHEDULE_CHECK_PROMPT_LIMIT,
  buildDeterministicShiftScheduleCheck,
  withAiScope,
  type AiMeter,
  type HrShiftScheduleCheckEmployeeFact,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrShiftScheduleAiAsk,
  HrShiftScheduleAiResult,
  HrShiftScheduleAiState,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrShiftScheduleAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrShiftScheduleAi {
  reader: Partial<Pick<InboxReader, 'hrShiftScheduleCheck'>> | null;
  budget: DraftBudget;
}

export interface HrShiftScheduleAiPorts {
  readSource: (input: HrShiftScheduleAiAsk) => Promise<HrShiftScheduleAiSource>;
  recordAudit: (input: {
    aiStatus: HrShiftScheduleAiState;
    totalAssignments: number;
    draftCount: number;
    unfilledSlotsCount: number;
    pendingOpenClaimsCount: number;
    restConflictCount: number;
    nightImbalanceCount: number;
    nearOtCapCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrShiftScheduleAi(
  reader: HrShiftScheduleAi['reader'],
  budget: DraftBudget,
): HrShiftScheduleAi {
  return { reader, budget };
}

class HrShiftScheduleAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrShiftScheduleAiStoppedError';
  }
}

export async function checkHrShiftScheduleWithLy(
  ai: HrShiftScheduleAi,
  ports: HrShiftScheduleAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrShiftScheduleAiAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrShiftScheduleAiResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản trị viên hoặc chủ sở hữu đã đăng nhập mới kiểm tra được lịch ca tuần',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);

  // Strip employeeId, displayName, and departmentName before passing anything to @ludy/agent.
  const promptEmployees: HrShiftScheduleCheckEmployeeFact[] = source.employees.map((item) => ({
    alias: item.alias,
    shiftCount: item.shiftCount,
    draftCount: item.draftCount,
    nightShiftCount: item.nightShiftCount,
    restConflictCount: item.restConflictCount,
    annualOtHoursUsed: item.annualOtHoursUsed,
    annualOtLimitHours: item.annualOtLimitHours,
    otCapPercent: item.otCapPercent,
    nearOtCap: item.nearOtCap,
    exceedsOtCap: item.exceedsOtCap,
    shiftCodes: item.shiftCodes,
    dates: item.dates,
    ...(item.isCrossBranchFloater !== undefined
      ? { isCrossBranchFloater: item.isCrossBranchFloater }
      : {}),
  }));

  const deterministic = buildDeterministicShiftScheduleCheck({
    language: lang,
    todayVn: source.todayVn,
    counts: source.counts,
    employees: promptEmployees,
    openSlots: source.openSlots,
  });

  const finish = async (
    status: HrShiftScheduleAiState,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrShiftScheduleAiResult> => {
    await ports
      .recordAudit({
        aiStatus: status,
        totalAssignments: source.counts.totalAssignments,
        draftCount: source.counts.draftCount,
        unfilledSlotsCount: source.counts.unfilledSlotsCount,
        pendingOpenClaimsCount: source.counts.pendingOpenClaimsCount,
        restConflictCount: source.counts.restConflictCount,
        nightImbalanceCount: source.counts.nightImbalanceCount,
        nearOtCapCount: source.counts.nearOtCapCount,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-shift-schedule-ai] audit write failed',
          error instanceof Error ? error.message : String(error),
        );
      });

    return {
      status,
      usedAi: status === 'used',
      tainted: true,
      legalEntityId: source.legalEntityId,
      weekStart: source.weekStart,
      weekEnd: source.weekEnd,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
      counts: source.counts,
      employees: source.employees,
      openSlots: source.openSlots,
      totalCount: source.counts.totalMatchingEmployees,
      truncated: Boolean(
        source.counts.truncated ||
          source.counts.totalMatchingEmployees > source.counts.totalEmployees,
      ),
      promptTruncated: promptEmployees.length > SHIFT_SCHEDULE_CHECK_PROMPT_LIMIT,
    };
  };

  if (
    source.counts.totalAssignments === 0 &&
    source.counts.openSlotsCount === 0 &&
    (source.counts.understaffedGapsCount ?? 0) === 0
  ) {
    return finish('no_data', null, null, null);
  }

  const reader = ai.reader;
  const ask = reader?.hrShiftScheduleCheck;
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
      stoppedError: () => new HrShiftScheduleAiStoppedError(),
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
          openSlots: source.openSlots,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrShiftScheduleAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null, null);
      if (out.ai.reason === 'off') return finish('off', null, null, null);
      return finish('failed', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrShiftScheduleAiStoppedError) {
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
