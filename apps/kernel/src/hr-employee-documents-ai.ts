// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 12A (#6670) Ly onboarding document checklist summary (`hr.document_checklist_summary`).
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicEmployeeDocumentChecklist,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrEmployeeDocumentAiState,
  HrEmployeeDocumentChecklistSummaryAsk,
  HrEmployeeDocumentChecklistSummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrEmployeeDocumentChecklistAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrEmployeeDocumentsAi {
  reader: Partial<Pick<InboxReader, 'hrEmployeeDocumentChecklistSummary'>> | null;
  budget: DraftBudget;
}

export interface HrEmployeeDocumentsPorts {
  readSource: (input: HrEmployeeDocumentChecklistSummaryAsk) => Promise<HrEmployeeDocumentChecklistAiSource>;
  recordAudit: (input: {
    aiStatus: HrEmployeeDocumentAiState;
    missingAnyEmployees: number;
    expiring60dCount: number;
    expiredCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrEmployeeDocumentsAi(
  reader: HrEmployeeDocumentsAi['reader'],
  budget: DraftBudget,
): HrEmployeeDocumentsAi {
  return { reader, budget };
}

class HrEmployeeDocumentsAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrEmployeeDocumentsAiStoppedError';
  }
}

export async function summarizeEmployeeDocumentsChecklist(
  ai: HrEmployeeDocumentsAi,
  ports: HrEmployeeDocumentsPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrEmployeeDocumentChecklistSummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrEmployeeDocumentChecklistSummaryResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới tạo được tóm tắt hồ sơ tài liệu nhân sự',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);
  const deterministic = buildDeterministicEmployeeDocumentChecklist(
    {
      totalEmployees: source.totalEmployees,
      completeEmployees: source.completeEmployees,
      missingAnyEmployees: source.missingAnyEmployees,
      missingTax08Count: source.missingTax08Count,
      missingHealthCheckCount: source.missingHealthCheckCount,
      missingCccdCount: source.missingCccdCount,
      missingDegreeCount: source.missingDegreeCount,
      pendingReviewCount: source.pendingReviewCount,
      expiring30dCount: source.expiring30dCount,
      expiring60dCount: source.expiring60dCount,
      expiredCount: source.expiredCount,
    },
    lang,
  );

  const counts = {
    totalEmployees: source.totalEmployees,
    completeEmployees: source.completeEmployees,
    missingAnyEmployees: source.missingAnyEmployees,
    pendingReviewCount: source.pendingReviewCount,
    expiring30dCount: source.expiring30dCount,
    expiring60dCount: source.expiring60dCount,
    expiredCount: source.expiredCount,
  };

  const finish = async (
    status: HrEmployeeDocumentAiState,
    summary: string | null,
    checklist: string[] | null,
  ): Promise<HrEmployeeDocumentChecklistSummaryResult> => {
    await ports
      .recordAudit({
        aiStatus: status,
        missingAnyEmployees: source.missingAnyEmployees,
        expiring60dCount: source.expiring60dCount,
        expiredCount: source.expiredCount,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-employee-documents-ai] checklist audit write failed',
          error instanceof Error ? error.name : typeof error,
        );
      });
    return {
      status,
      tainted: true,
      summary: summary ?? deterministic.summary,
      checklist: checklist && checklist.length > 0 ? checklist : deterministic.checklist,
      deterministicSummary: deterministic.summary,
      deterministicChecklist: deterministic.checklist,
      counts,
    };
  };

  const reader = ai.reader;
  const ask = reader?.hrEmployeeDocumentChecklistSummary;
  if (!reader || !ask || source.aiStopped) {
    return finish('off', null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, null);
  }
  if (source.totalEmployees === 0) {
    return finish('no_data', null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null, null);
  }

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrEmployeeDocumentsAiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          todayVn: source.todayVn,
          totalEmployees: source.totalEmployees,
          completeEmployees: source.completeEmployees,
          missingAnyEmployees: source.missingAnyEmployees,
          missingTax08Count: source.missingTax08Count,
          missingHealthCheckCount: source.missingHealthCheckCount,
          missingCccdCount: source.missingCccdCount,
          missingDegreeCount: source.missingDegreeCount,
          pendingReviewCount: source.pendingReviewCount,
          expiring30dCount: source.expiring30dCount,
          expiring60dCount: source.expiring60dCount,
          expiredCount: source.expiredCount,
          kindBreakdown: source.kindBreakdown,
          gapEmployees: source.gapEmployees,
          dueItems: source.dueItems,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrEmployeeDocumentsAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null);
      if (out.ai.reason === 'off') return finish('off', null, null);
      return finish('failed', null, null);
    }

    return finish('used', out.summary, out.checklist);
  } catch (error: unknown) {
    if (error instanceof HrEmployeeDocumentsAiStoppedError) {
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
    console.error(
      '[hr-employee-documents-ai] checklist summary failed',
      error instanceof Error ? error.name : typeof error,
    );
    return finish('failed', null, null);
  } finally {
    ticket.release();
  }
}
