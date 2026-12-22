// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-2 (#11136, docs/plan/payroll.md section 41):
// Kernel-side AI orchestration for Ly's payroll budget & 3/6/12-month cash-outflow brief
// (`hr.budget_brief`): reads pseudonymized source via `hr.budget.brief.read`, runs
// `InboxReader.hrBudgetBrief` strictly outside the DB transaction under `DraftBudget` and
// `withAiScope` (AI budget meter + kill-switch guard), audits `hr.budget.brief.audit` (zero
// raw VND or PII), and degrades cleanly with 100% deterministic VI/EN parity when AI is off,
// over budget, rate-limited, errored, or refused.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askBudgetBrief,
  buildDeterministicBudgetBrief,
  evaluateBudgetDeterministicChecks,
  withAiScope,
  type AiMeter,
  type HrBudgetBriefOutcome,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrBudgetBriefAiReason,
  HrBudgetBriefAsk,
  HrBudgetBriefResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrBudgetBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrBudgetAi {
  reader: Partial<Pick<InboxReader, 'hrBudgetBrief'>> | null;
  budget: DraftBudget;
}

export interface HrBudgetBriefPorts {
  read: (input: HrBudgetBriefAsk) => Promise<HrBudgetBriefSourceData>;
  isAiStopped: () => Promise<boolean>;
  record: (input: {
    legalEntityId: string;
    startMonth: string;
    horizonMonths: 3 | 6 | 12;
    lang: 'vi' | 'en';
    aiOk: boolean;
    aiOutcome: HrBudgetBriefAiReason;
    checkCount: number;
    flaggedCheckCount: number;
  }) => Promise<unknown>;
}

export function hrBudgetAi(reader: HrBudgetAi['reader'], budget: DraftBudget): HrBudgetAi {
  return { reader, budget };
}

class HrBudgetAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrBudgetAiStoppedError';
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

function buildRefusedFallback(sourceData: HrBudgetBriefSourceData): HrBudgetBriefResult {
  const briefInput = { language: sourceData.lang, source: sourceData.source };
  const deterministic = buildDeterministicBudgetBrief(briefInput);
  const s = sourceData.source.summary;
  const checks = evaluateBudgetDeterministicChecks({
    orgStatus: s.orgStatus,
    overBudgetScopeCount: s.overBudgetScopeCount,
    nearCapScopeCount: s.nearCapScopeCount,
    utilizationCommittedPct: s.utilizationCommittedPct,
    revenueRatio: sourceData.source.revenueRatio,
    cashCliffs60d: sourceData.source.cashCliffs60d,
  });
  return {
    legalEntityId: sourceData.legalEntityId,
    startMonth: sourceData.startMonth,
    horizonMonths: sourceData.horizonMonths,
    revenueSource: sourceData.revenueSource,
    checks,
    summary: deterministic.summary,
    highlights: deterministic.highlights,
    nextActions: deterministic.nextActions,
    ai: { ok: false, reason: 'refused' },
    tainted: true,
    humanApprovalRequired: true,
  };
}

export async function generateHrBudgetBrief(
  ai: HrBudgetAi,
  ports: HrBudgetBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrBudgetBriefAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrBudgetBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản trị viên đã đăng nhập mới tạo được tóm tắt kế hoạch quỹ lương',
    );
  }

  const sourceData = await ports.read(input);
  const briefInput = {
    language: sourceData.lang,
    source: sourceData.source,
  };
  const forbidden = sourceData.forbiddenTerms;

  const reader = ai.reader;
  const runBrief = reader?.hrBudgetBrief;
  let outcome: HrBudgetBriefOutcome | null = null;
  let refusedResult: HrBudgetBriefResult | null = null;

  try {
    if (!reader || !runBrief || sourceData.aiStopped) {
      outcome = await askBudgetBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'off',
        forbidden,
      });
    } else if (sourceData.aiBudgetSpent) {
      outcome = await askBudgetBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'budget',
        forbidden,
      });
    } else {
      const ticket = ai.budget.take(orgId, actor.userId);
      if (!ticket.allowed) {
        outcome = await askBudgetBrief(briefInput, {
          generate: null,
          aiDisabledReason: 'rate_limited',
          forbidden,
        });
      } else {
        const baseMeter =
          meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
        const guardedMeter = guardAiMeter(baseMeter, {
          isStopped: () => ports.isAiStopped(),
          stoppedError: () => new HrBudgetAiStoppedError(),
          checkStoppedAfterAdmit: true,
          onAdmitRejected: () => ticket.refund?.(),
        });

        try {
          outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
            runBrief.call(reader, briefInput, { forbidden }),
          );
          if (await ports.isAiStopped()) {
            throw new HrBudgetAiStoppedError();
          }
        } catch (error: unknown) {
          if (error instanceof HrBudgetAiStoppedError) {
            outcome = await askBudgetBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'off',
              forbidden,
            });
          } else if (error instanceof AiBudgetExhaustedError) {
            outcome = await askBudgetBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'budget',
              forbidden,
            });
          } else if (isRateLimitError(error)) {
            outcome = await askBudgetBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'rate_limited',
              forbidden,
            });
          } else if (error instanceof PayrollPromptLeakError) {
            refusedResult = buildRefusedFallback(sourceData);
          } else if (error instanceof AiMeterMissingError) {
            throw error;
          } else if (
            error instanceof DomainError &&
            (error.status === 401 || error.status === 403 || error.status === 404)
          ) {
            throw error;
          } else {
            console.error(
              '[hr-budget-ai] brief failed',
              error instanceof Error ? error.name : typeof error,
            );
            outcome = await askBudgetBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'error',
              forbidden,
            });
          }
        } finally {
          ticket.release();
        }
      }
    }
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) {
      refusedResult = buildRefusedFallback(sourceData);
    } else {
      throw error;
    }
  }

  const finalResult: HrBudgetBriefResult =
    refusedResult ??
    ({
      legalEntityId: sourceData.legalEntityId,
      startMonth: sourceData.startMonth,
      horizonMonths: sourceData.horizonMonths,
      revenueSource: sourceData.revenueSource,
      checks: outcome!.checks,
      summary: outcome!.summary ?? outcome!.deterministic.summary,
      highlights: outcome!.usedAi ? outcome!.highlights : outcome!.deterministic.highlights,
      nextActions: outcome!.usedAi ? outcome!.nextActions : outcome!.deterministic.nextActions,
      ai: outcome!.ai,
      tainted: true,
      humanApprovalRequired: true,
    } satisfies HrBudgetBriefResult);

  const flaggedCheckCount = finalResult.checks.filter((c) => c.severity === 'warn').length;

  await ports
    .record({
      legalEntityId: finalResult.legalEntityId,
      startMonth: finalResult.startMonth,
      horizonMonths: finalResult.horizonMonths,
      lang: sourceData.lang,
      aiOk: finalResult.ai.ok,
      aiOutcome: finalResult.ai.reason,
      checkCount: finalResult.checks.length,
      flaggedCheckCount,
    })
    .catch(() => {});

  return finalResult;
}
