// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-2 (#11626, docs/plan/payroll.md section 42):
// Kernel-side AI orchestration for Ly's Global Mode multi-currency payroll brief
// (`hr.global_payroll_brief`): reads pseudonymized source via `hr.globalPayroll.brief.read`,
// runs `InboxReader.hrGlobalPayrollBrief` strictly outside the DB transaction under `DraftBudget`
// and `withAiScope` (AI budget meter + kill-switch guard), audits `hr.globalPayroll.brief.audit`
// (zero raw money or PII), and degrades cleanly with 100% deterministic EN/VI parity when AI is
// off, over budget, rate-limited, errored, or refused.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askGlobalPayrollBrief,
  buildDeterministicGlobalPayrollBrief,
  evaluateGlobalPayrollDeterministicChecks,
  withAiScope,
  type AiMeter,
  type HrGlobalPayrollBriefOutcome,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrGlobalPayrollBriefAiReason,
  HrGlobalPayrollBriefAsk,
  HrGlobalPayrollBriefResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrGlobalPayrollBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrGlobalPayrollAi {
  reader: Partial<Pick<InboxReader, 'hrGlobalPayrollBrief'>> | null;
  budget: DraftBudget;
}

export interface HrGlobalPayrollBriefPorts {
  read: (input: HrGlobalPayrollBriefAsk) => Promise<HrGlobalPayrollBriefSourceData>;
  isAiStopped: () => Promise<boolean>;
  record: (input: {
    runId: string;
    month: string;
    currency: string;
    lang: 'vi' | 'en';
    aiOk: boolean;
    aiOutcome: HrGlobalPayrollBriefAiReason;
    checkCount: number;
    flaggedCheckCount: number;
  }) => Promise<unknown>;
}

export function hrGlobalPayrollAi(
  reader: HrGlobalPayrollAi['reader'],
  budget: DraftBudget,
): HrGlobalPayrollAi {
  return { reader, budget };
}

class HrGlobalPayrollAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrGlobalPayrollAiStoppedError';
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

function buildRefusedFallback(sourceData: HrGlobalPayrollBriefSourceData): HrGlobalPayrollBriefResult {
  const briefInput = { language: sourceData.lang, source: sourceData.source };
  const deterministic = buildDeterministicGlobalPayrollBrief(briefInput);
  const checks = evaluateGlobalPayrollDeterministicChecks({
    currency: sourceData.source.currency,
    priorMonth: sourceData.source.priorMonth,
    rows: sourceData.source.employees.map((e) => ({
      alias: e.alias,
      currentNet: e.currentNet,
      priorNet: e.priorNet,
      sameCurrency: true,
      missingPayoutDetails: e.missingPayoutDetails,
      vnStatutoryLeak: e.vnStatutoryLeak,
    })),
  });
  return {
    runId: sourceData.runId,
    month: sourceData.month,
    currency: sourceData.currency,
    localizationPack: sourceData.localizationPack,
    checks,
    summary: deterministic.summary,
    highlights: deterministic.highlights,
    nextActions: deterministic.nextActions,
    ai: { ok: false, reason: 'refused' },
    tainted: true,
    humanApprovalRequired: true,
  };
}

export async function generateHrGlobalPayrollBrief(
  ai: HrGlobalPayrollAi,
  ports: HrGlobalPayrollBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrGlobalPayrollBriefAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrGlobalPayrollBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản trị viên đã đăng nhập mới tạo được tóm tắt bảng lương quốc tế',
    );
  }

  const sourceData = await ports.read(input);
  const briefInput = {
    language: sourceData.lang,
    source: sourceData.source,
  };
  const forbidden = sourceData.forbiddenTerms;

  const reader = ai.reader;
  const runBrief = reader?.hrGlobalPayrollBrief;
  let outcome: HrGlobalPayrollBriefOutcome | null = null;
  let refusedResult: HrGlobalPayrollBriefResult | null = null;

  try {
    if (!reader || !runBrief || sourceData.aiStopped) {
      outcome = await askGlobalPayrollBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'off',
        forbidden,
      });
    } else if (sourceData.aiBudgetSpent) {
      outcome = await askGlobalPayrollBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'budget',
        forbidden,
      });
    } else {
      const ticket = ai.budget.take(orgId, actor.userId);
      if (!ticket.allowed) {
        outcome = await askGlobalPayrollBrief(briefInput, {
          generate: null,
          aiDisabledReason: 'rate_limited',
          forbidden,
        });
      } else {
        const baseMeter =
          meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
        const guardedMeter = guardAiMeter(baseMeter, {
          isStopped: () => ports.isAiStopped(),
          stoppedError: () => new HrGlobalPayrollAiStoppedError(),
          checkStoppedAfterAdmit: true,
          onAdmitRejected: () => ticket.refund?.(),
        });

        try {
          outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
            runBrief.call(reader, briefInput, { forbidden }),
          );
          if (await ports.isAiStopped()) {
            throw new HrGlobalPayrollAiStoppedError();
          }
        } catch (error: unknown) {
          if (error instanceof HrGlobalPayrollAiStoppedError) {
            outcome = await askGlobalPayrollBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'off',
              forbidden,
            });
          } else if (error instanceof AiBudgetExhaustedError) {
            outcome = await askGlobalPayrollBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'budget',
              forbidden,
            });
          } else if (isRateLimitError(error)) {
            outcome = await askGlobalPayrollBrief(briefInput, {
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
              '[hr-global-payroll-ai] brief failed',
              error instanceof Error ? error.name : typeof error,
            );
            outcome = await askGlobalPayrollBrief(briefInput, {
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

  const finalResult: HrGlobalPayrollBriefResult =
    refusedResult ??
    ({
      runId: sourceData.runId,
      month: sourceData.month,
      currency: sourceData.currency,
      localizationPack: sourceData.localizationPack,
      checks: outcome!.checks,
      summary: outcome!.summary ?? outcome!.deterministic.summary,
      highlights: outcome!.usedAi ? outcome!.highlights : outcome!.deterministic.highlights,
      nextActions: outcome!.usedAi ? outcome!.nextActions : outcome!.deterministic.nextActions,
      ai: outcome!.ai,
      tainted: true,
      humanApprovalRequired: true,
    } satisfies HrGlobalPayrollBriefResult);

  const flaggedCheckCount = finalResult.checks.filter((c) => c.severity === 'warn').length;

  await ports
    .record({
      runId: finalResult.runId,
      month: finalResult.month,
      currency: finalResult.currency,
      lang: sourceData.lang,
      aiOk: finalResult.ai.ok,
      aiOutcome: finalResult.ai.reason,
      checkCount: finalResult.checks.length,
      flaggedCheckCount,
    })
    .catch(() => {});

  return finalResult;
}
