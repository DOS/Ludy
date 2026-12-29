// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36-3 (#13685): Kernel orchestration for Ly's zero-PII Onboarding Day 1-90 & Exit Checklist audit (`hr.journey_audit`).
// Strictly checks kill switch before any metered call and after admit/completion, strips all employee PII,
// and falls back 100% deterministically when AI is off or budget is exhausted.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicJourneyAudit,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import {
  HR_JOURNEY_CLOSED_CATALOG,
  type HrJourneyAiAuditInput,
  type HrJourneyAiAuditRecordInput,
  type HrJourneyAiAuditResult,
  type HrJourneyAiState,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrJourneyAiAuditSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrJourneyAi {
  reader: Partial<Pick<InboxReader, 'hrJourneyAudit'>> | null;
  budget: DraftBudget;
}

export interface HrJourneyAiPorts {
  readSource: (input: HrJourneyAiAuditInput) => Promise<HrJourneyAiAuditSource>;
  recordAudit: (input: HrJourneyAiAuditRecordInput) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrJourneyAi(reader: HrJourneyAi['reader'], budget: DraftBudget): HrJourneyAi {
  return { reader, budget };
}

class HrJourneyAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrJourneyAiStoppedError';
  }
}

export async function auditHrJourneyWithLy(
  ai: HrJourneyAi,
  ports: HrJourneyAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrJourneyAiAuditInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrJourneyAiAuditResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới xem được rà soát hành trình nhân viên',
    );
  }

  const language = input.language ?? 'vi';
  const source = await ports.readSource(input);

  const factInput = {
    language,
    todayIso: source.todayIso,
    journeyKind: source.journeyKind,
    totalItems: source.totalItems,
    completedItems: source.completedItems,
    overdueItems: source.overdueItems,
    existingTemplateKeys: source.existingTemplateKeys,
    presentMilestones: source.presentMilestones,
    presentCategories: source.presentCategories,
    overdueByMilestone: source.overdueByMilestone,
    catalog: HR_JOURNEY_CLOSED_CATALOG,
  };
  const deterministic = buildDeterministicJourneyAudit(factInput);

  const finish = async (
    status: HrJourneyAiState,
    summary: string | null,
    proposals: HrJourneyAiAuditResult['proposals'] | null,
  ): Promise<HrJourneyAiAuditResult> => {
    const finalProposals = proposals ?? deterministic.proposals;
    await ports
      .recordAudit({
        employeeId: source.employeeId,
        journeyKind: source.journeyKind,
        aiStatus: status,
        totalItems: source.totalItems,
        completedItems: source.completedItems,
        overdueItems: source.overdueItems,
        missingCategoryCount: deterministic.missingCategories.length,
        proposedCount: finalProposals.length,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-journey-ai] audit write failed',
          error instanceof Error ? error.message : String(error),
        );
      });

    return {
      employeeId: source.employeeId,
      journeyKind: source.journeyKind,
      status,
      usedAi: status === 'used',
      tainted: true,
      humanApprovalRequired: true,
      summary: summary ?? deterministic.summary,
      deterministicSummary: deterministic.summary,
      overdueCount: source.overdueItems,
      missingMilestones: deterministic.missingMilestones,
      missingCategories: deterministic.missingCategories,
      proposals: finalProposals,
    };
  };

  if (source.aiStopped || input.withAi === false || !ai.reader?.hrJourneyAudit) {
    return finish('off', null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null, null);
  }

  const ask = ai.reader.hrJourneyAudit;
  const reader = ai.reader;
  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: () => ports.isAiStopped(),
      stoppedError: () => new HrJourneyAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, factInput, { forbidden: source.forbiddenNames }),
    );

    if (await ports.isAiStopped()) {
      throw new HrJourneyAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null);
      if (out.ai.reason === 'off') return finish('off', null, null);
      return finish('failed', null, null);
    }

    return finish('used', out.summary, out.proposals);
  } catch (error: unknown) {
    if (error instanceof HrJourneyAiStoppedError) {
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
      return finish('off', null, null);
    }
    return finish('failed', null, null);
  } finally {
    ticket.release();
  }
}
