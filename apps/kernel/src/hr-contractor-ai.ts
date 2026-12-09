// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 16C (#7408, S16-3) Ly coworker (`hr.contractor_payout_check`):
// pseudonymized (C1..Cn) CTV/contractor PIT compliance check with deterministic AI-off fallback.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  CONTRACTOR_CHECK_PROMPT_LIMIT,
  PayrollPromptLeakError,
  buildDeterministicContractorCheck,
  withAiScope,
  type AiMeter,
  type HrContractorCheckItemFact,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrContractorAiCheckAsk,
  HrContractorAiCheckResult,
  HrContractorAiState,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrContractorAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrContractorAi {
  reader: Partial<Pick<InboxReader, 'hrContractorPayoutCheck'>> | null;
  budget: DraftBudget;
}

export interface HrContractorAiPorts {
  readSource: (input: HrContractorAiCheckAsk) => Promise<HrContractorAiSource>;
  recordAudit: (input: {
    taxYear: number;
    aiStatus: HrContractorAiState;
    totalContractors: number;
    missingTaxCodeCount: number;
    missingNationalIdCount: number;
    over2MTaxableWithoutExemptionCount: number;
    monthlySplitWarningCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrContractorAi(
  reader: HrContractorAi['reader'],
  budget: DraftBudget,
): HrContractorAi {
  return { reader, budget };
}

class HrContractorAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrContractorAiStoppedError';
  }
}

export async function checkHrContractorsWithLy(
  ai: HrContractorAi,
  ports: HrContractorAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrContractorAiCheckAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrContractorAiCheckResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới kiểm tra được tuân thủ thuế cộng tác viên',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);

  // Strip displayName and contractorId before passing anything to the agent package.
  const promptItems: HrContractorCheckItemFact[] = source.contractors.map((c) => ({
    alias: c.alias,
    residencyStatus: c.residencyStatus,
    status: c.status,
    missingTaxCode: c.missingTaxCode,
    missingNationalId: c.missingNationalId,
    hasActive08Ck: c.hasActive08Ck,
    hasMonthlySplitWarning: c.hasMonthlySplitWarning,
    payoutCount: c.payoutCount,
    draftPayoutCount: c.draftPayoutCount,
    over2MTaxableWithoutExemptionCount: c.over2MTaxableWithoutExemptionCount,
    nonResidentZeroPitCount: c.nonResidentZeroPitCount,
    erased: c.erased,
  }));

  const deterministic = buildDeterministicContractorCheck({
    language: lang,
    taxYear: source.taxYear,
    todayVn: source.todayVn,
    counts: source.counts,
    contractors: promptItems,
  });

  const finish = async (
    status: HrContractorAiState,
    summary: string | null,
    highlights: string[] | null,
  ): Promise<HrContractorAiCheckResult> => {
    await ports
      .recordAudit({
        taxYear: source.taxYear,
        aiStatus: status,
        totalContractors: source.counts.totalContractors,
        missingTaxCodeCount: source.counts.missingTaxCodeCount,
        missingNationalIdCount: source.counts.missingNationalIdCount,
        over2MTaxableWithoutExemptionCount: source.counts.over2MTaxableWithoutExemptionCount,
        monthlySplitWarningCount: source.counts.monthlySplitWarningCount,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-contractor-ai] audit write failed',
          error instanceof Error ? error.name : typeof error,
        );
      });

    return {
      taxYear: source.taxYear,
      status,
      tainted: true,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      deterministicSummary: deterministic.summary,
      counts: source.counts,
      contractors: source.contractors,
      truncated: Boolean(
        source.counts.truncated ||
          (source.counts.totalMatchingContractors ?? source.counts.totalContractors) >
            source.counts.totalContractors,
      ),
      promptTruncated: promptItems.length > CONTRACTOR_CHECK_PROMPT_LIMIT,
    };
  };

  if (source.contractors.length === 0) {
    return finish('no_data', null, null);
  }

  const reader = ai.reader;
  const ask = reader?.hrContractorPayoutCheck;
  if (input.withAi === false || !reader || !ask || source.aiStopped) {
    return finish('off', null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null, null);
  }

  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: () => ports.isAiStopped(),
      stoppedError: () => new HrContractorAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          taxYear: source.taxYear,
          todayVn: source.todayVn,
          counts: source.counts,
          contractors: promptItems,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrContractorAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null);
      if (out.ai.reason === 'off') return finish('off', null, null);
      return finish('failed', null, null);
    }

    return finish('used', out.summary, out.highlights);
  } catch (error: unknown) {
    if (error instanceof HrContractorAiStoppedError) {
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
      throw error;
    }
    return finish('failed', null, null);
  } finally {
    ticket.release();
  }
}
