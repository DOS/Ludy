// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 17C (#7796, S17-3) + Stage 41 (#11945, S41-2) Ly coworker (`hr.preboarding_readiness`):
// Global-aware pseudonymized (C1..Cn invites + E1..En active employees) readiness brief with 3 llmCost: 0 checks and 100% AI-off parity.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PREBOARDING_READINESS_PROMPT_LIMIT,
  PayrollPromptLeakError,
  buildDeterministicPreboardingReadiness,
  withAiScope,
  type AiMeter,
  type HrOnboardingEmployeeReadinessFact,
  type HrPreboardingReadinessItemFact,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrPreboardingAiReadinessAsk,
  HrPreboardingAiReadinessResult,
  HrPreboardingAiState,
  LocalizationPack,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrPreboardingAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrPreboardingAi {
  reader: Partial<Pick<InboxReader, 'hrPreboardingReadiness'>> | null;
  budget: DraftBudget;
}

export interface HrPreboardingAiPorts {
  readSource: (input: HrPreboardingAiReadinessAsk) => Promise<HrPreboardingAiSource>;
  recordAudit: (input: {
    aiStatus: HrPreboardingAiState;
    totalInvites: number;
    readyToApproveCount: number;
    submittedIncompleteCount: number;
    missingCccdCount: number;
    missingTaxIdCount: number;
    missingBankCount: number;
    missingConsentCount: number;
    expiresSoonCount: number;
    localizationPack?: LocalizationPack;
    onboardingPayrollBlockersCount?: number;
    selfOnboardingReadyForApprovalCount?: number;
    selfOnboardingLinkExpiringCount?: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrPreboardingAi(
  reader: HrPreboardingAi['reader'],
  budget: DraftBudget,
): HrPreboardingAi {
  return { reader, budget };
}

class HrPreboardingAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrPreboardingAiStoppedError';
  }
}

export async function checkHrPreboardingWithLy(
  ai: HrPreboardingAi,
  ports: HrPreboardingAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPreboardingAiReadinessAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPreboardingAiReadinessResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới xem được tóm tắt sẵn sàng tiếp nhận nhân viên',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);
  const localizationPack: LocalizationPack =
    source.localizationPack === 'global' ? 'global' : 'vn';

  // Strip displayName, inviteId, and employeeId before passing anything to the agent package.
  const promptItems: HrPreboardingReadinessItemFact[] = source.invites.map((item) => ({
    alias: item.alias,
    status: item.status,
    expectedStartDate: item.expectedStartDate,
    daysUntilStart: item.daysUntilStart,
    missingCccd: item.missingCccd,
    missingTaxId: item.missingTaxId,
    missingBank: item.missingBank,
    missingInsurance: item.missingInsurance,
    missingConsent: item.missingConsent,
    ocrPending: item.ocrPending,
    expiresSoon: item.expiresSoon,
    readyToApprove: item.readyToApprove,
    dependentsCount: item.dependentsCount,
    ...(item.inviteKind !== undefined ? { inviteKind: item.inviteKind } : {}),
    ...(item.unsubmittedOver3Days !== undefined
      ? { unsubmittedOver3Days: item.unsubmittedOver3Days }
      : {}),
  }));

  const promptEmployees: HrOnboardingEmployeeReadinessFact[] = (source.employees ?? []).map(
    (emp) => ({
      alias: emp.alias,
      completenessDone: emp.completenessDone,
      completenessTotal: emp.completenessTotal,
      payrollBlockingMissing: emp.payrollBlockingMissing,
      hasPendingInvite: emp.hasPendingInvite,
      hasSubmittedInvite: emp.hasSubmittedInvite,
    }),
  );

  const deterministic = buildDeterministicPreboardingReadiness({
    language: lang,
    todayVn: source.todayVn,
    localizationPack,
    counts: source.counts,
    invites: promptItems,
    employees: promptEmployees,
  });

  const finish = async (
    status: HrPreboardingAiState,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrPreboardingAiReadinessResult> => {
    await ports
      .recordAudit({
        aiStatus: status,
        totalInvites: source.counts.totalInvites,
        readyToApproveCount: source.counts.readyToApproveCount,
        submittedIncompleteCount: source.counts.submittedIncompleteCount,
        missingCccdCount: source.counts.missingCccdCount,
        missingTaxIdCount: source.counts.missingTaxIdCount,
        missingBankCount: source.counts.missingBankCount,
        missingConsentCount: source.counts.missingConsentCount,
        expiresSoonCount: source.counts.expiresSoonCount,
        localizationPack,
        onboardingPayrollBlockersCount: source.counts.onboardingPayrollBlockersCount ?? 0,
        selfOnboardingReadyForApprovalCount:
          source.counts.selfOnboardingReadyForApprovalCount ?? 0,
        selfOnboardingLinkExpiringCount: source.counts.selfOnboardingLinkExpiringCount ?? 0,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-preboarding-ai] audit write failed',
          error instanceof Error ? error.message : String(error),
        );
      });

    return {
      status,
      usedAi: status === 'used',
      tainted: true,
      readyToApproveCount: source.counts.readyToApproveCount,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
      counts: source.counts,
      invites: source.invites,
      totalCount: source.counts.totalMatchingInvites,
      truncated: Boolean(
        source.counts.truncated ||
          source.counts.totalMatchingInvites > source.counts.totalInvites,
      ),
      promptTruncated:
        promptItems.length > PREBOARDING_READINESS_PROMPT_LIMIT ||
        promptEmployees.length > PREBOARDING_READINESS_PROMPT_LIMIT,
      localizationPack,
      humanApprovalRequired: true,
      checks: deterministic.checks,
      employees: source.employees ?? [],
    };
  };

  if (source.invites.length === 0 && promptEmployees.length === 0) {
    return finish('no_data', null, null, null);
  }

  const reader = ai.reader;
  const ask = reader?.hrPreboardingReadiness;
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
      stoppedError: () => new HrPreboardingAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          todayVn: source.todayVn,
          localizationPack,
          counts: source.counts,
          invites: promptItems,
          employees: promptEmployees,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrPreboardingAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null, null);
      if (out.ai.reason === 'off') return finish('off', null, null, null);
      return finish('failed', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrPreboardingAiStoppedError) {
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
