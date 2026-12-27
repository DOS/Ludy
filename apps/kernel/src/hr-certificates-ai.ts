// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 10D (#6408) Ly training/certificate compliance gap summary (`hr.certificate_compliance_summary`).
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicCertificateCompliance,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrCertificateAiState,
  HrCertificateComplianceSummaryAsk,
  HrCertificateComplianceSummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrCertificateComplianceSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrCertificatesAi {
  reader: Partial<Pick<InboxReader, 'hrCertificateComplianceSummary'>> | null;
  budget: DraftBudget;
}

export interface HrCertificatesPorts {
  readSource: (input: HrCertificateComplianceSummaryAsk) => Promise<HrCertificateComplianceSource>;
  recordAudit: (input: {
    aiStatus: HrCertificateAiState;
    expiredCount: number;
    expiring60dCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrCertificatesAi(
  reader: HrCertificatesAi['reader'],
  budget: DraftBudget,
): HrCertificatesAi {
  return { reader, budget };
}

class HrCertificatesAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrCertificatesAiStoppedError';
  }
}

export async function summarizeEmployeeCertificates(
  ai: HrCertificatesAi,
  ports: HrCertificatesPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrCertificateComplianceSummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrCertificateComplianceSummaryResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới tạo được tóm tắt chứng chỉ và đào tạo',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);
  const deterministic = buildDeterministicCertificateCompliance(
    {
      activeEmployees: source.activeEmployees,
      totalValid: source.totalValid,
      expiredCount: source.expiredCount,
      expiring30dCount: source.expiring30dCount,
      expiring60dCount: source.expiring60dCount,
      expiredMandatoryCount: source.expiredMandatoryCount,
      missingEvidenceCount: source.missingEvidenceCount,
      singlePointOfFailureCount: source.singlePointOfFailureCount,
      categoryBreakdown: source.categoryBreakdown,
    },
    lang,
  );

  const counts = {
    activeEmployees: source.activeEmployees,
    expiredCount: source.expiredCount,
    expiring30dCount: source.expiring30dCount,
    expiring60dCount: source.expiring60dCount,
    expiredMandatoryCount: source.expiredMandatoryCount,
    missingEvidenceCount: source.missingEvidenceCount,
    singlePointOfFailureCount: source.singlePointOfFailureCount,
  };

  const finish = async (
    status: HrCertificateAiState,
    summary: string | null,
    checklist: string[] | null,
  ): Promise<HrCertificateComplianceSummaryResult> => {
    await ports
      .recordAudit({
        aiStatus: status,
        expiredCount: source.expiredCount,
        expiring60dCount: source.expiring60dCount,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-certificates-ai] compliance audit write failed',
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
      checks: deterministic.checks,
      asOfDate: source.asOfDate,
      orgTimezone: source.orgTimezone,
      counts,
    };
  };

  const reader = ai.reader;
  const ask = reader?.hrCertificateComplianceSummary;
  if (!reader || !ask || source.aiStopped) {
    return finish('off', null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, null);
  }
  if (source.activeEmployees === 0 || (source.totalValid === 0 && source.dueItems.length === 0)) {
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
    stoppedError: () => new HrCertificatesAiStoppedError(),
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
          orgTimezone: source.orgTimezone,
          activeEmployees: source.activeEmployees,
          totalValid: source.totalValid,
          expiredCount: source.expiredCount,
          expiring30dCount: source.expiring30dCount,
          expiring60dCount: source.expiring60dCount,
          expiredMandatoryCount: source.expiredMandatoryCount,
          missingEvidenceCount: source.missingEvidenceCount,
          singlePointOfFailureCount: source.singlePointOfFailureCount,
          categoryBreakdown: source.categoryBreakdown,
          dueItems: source.dueItems,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrCertificatesAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null);
      if (out.ai.reason === 'off') return finish('off', null, null);
      return finish('failed', null, null);
    }

    return finish('used', out.summary, out.checklist);
  } catch (error: unknown) {
    if (error instanceof HrCertificatesAiStoppedError) {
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
      '[hr-certificates-ai] compliance summary failed',
      error instanceof Error ? error.name : typeof error,
    );
    return finish('failed', null, null);
  } finally {
    ticket.release();
  }
}
