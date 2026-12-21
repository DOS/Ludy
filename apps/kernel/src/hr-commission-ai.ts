// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39C Slice 2 (#10856, docs/plan/payroll.md section 40):
// Kernel-side AI orchestration for Ly's sales commission & clawback brief
// (`hr.commission_brief`): reads pseudonymized source via `hr.commission.brief.read`,
// runs `InboxReader.hrCommissionBrief` outside the DB transaction under `DraftBudget`
// and `withAiScope` (AI budget meter + kill-switch guard), audits `hr.commission.brief.audit`,
// and degrades cleanly with 100% deterministic VI/EN parity when AI is off/over-budget/busy.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askCommissionBrief,
  buildDeterministicCommissionBrief,
  evaluateCommissionDeterministicChecks,
  withAiScope,
  type AiMeter,
  type HrCommissionBriefOutcome,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrCommissionBriefAiReason,
  HrCommissionBriefAsk,
  HrCommissionBriefResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrCommissionBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrCommissionAi {
  reader: Partial<Pick<InboxReader, 'hrCommissionBrief'>> | null;
  budget: DraftBudget;
}

export interface HrCommissionBriefPorts {
  read: (input: HrCommissionBriefAsk) => Promise<HrCommissionBriefSourceData>;
  isAiStopped: () => Promise<boolean>;
  record: (input: {
    legalEntityId: string;
    periodMonth: string;
    scope: 'org' | 'department';
    lang: 'vi' | 'en';
    aiOk: boolean;
    aiOutcome: HrCommissionBriefAiReason;
    checkCount: number;
    flaggedCheckCount: number;
  }) => Promise<unknown>;
}

export function hrCommissionAi(
  reader: HrCommissionAi['reader'],
  budget: DraftBudget,
): HrCommissionAi {
  return { reader, budget };
}

class HrCommissionAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrCommissionAiStoppedError';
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

function buildRefusedFallback(sourceData: HrCommissionBriefSourceData): HrCommissionBriefResult {
  const briefInput = { language: sourceData.lang, source: sourceData.source };
  const deterministic = buildDeterministicCommissionBrief(briefInput);
  const s = sourceData.source.summary;
  const sp = sourceData.source.poolMarginSpike;
  const checks = evaluateCommissionDeterministicChecks({
    unpaidRiskCount: Math.max(s.unpaidRiskCount, sourceData.source.unpaidRiskLines.length),
    clawbackOrDuplicateCount: Math.max(
      s.clawbackOrDuplicateCount,
      sourceData.source.clawbackOrDuplicateItems.length,
    ),
    poolMarginSpike: {
      currentPoolVnd: sp.currentPoolVnd,
      currentPoolRatePct: sp.currentPoolRatePct,
      baselineMonthCount: sp.baselineMonthCount,
      baselineAvgPoolVnd: sp.baselineAvgPoolVnd,
      baselineAvgPoolRatePct: sp.baselineAvgPoolRatePct,
      poolDeltaPct: sp.poolDeltaPct,
      rateDeltaPp: sp.rateDeltaPp,
      flagged: s.poolSpikeFlagged || sp.flagged,
    },
  });
  return {
    legalEntityId: sourceData.legalEntityId,
    periodMonth: sourceData.periodMonth,
    scope: sourceData.scope,
    checks,
    summary: deterministic.summary,
    highlights: deterministic.highlights,
    nextActions: deterministic.nextActions,
    ai: { ok: false, reason: 'refused' },
    tainted: true,
    humanApprovalRequired: true,
  };
}

export async function generateHrCommissionBrief(
  ai: HrCommissionAi,
  ports: HrCommissionBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrCommissionBriefAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrCommissionBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới tạo được tóm tắt kiểm tra hoa hồng bán hàng',
    );
  }

  const sourceData = await ports.read(input);
  const briefInput = {
    language: sourceData.lang,
    source: sourceData.source,
  };
  const forbidden = sourceData.forbiddenTerms;

  const reader = ai.reader;
  const runBrief = reader?.hrCommissionBrief;
  let outcome: HrCommissionBriefOutcome | null = null;
  let refusedResult: HrCommissionBriefResult | null = null;

  try {
    if (!reader || !runBrief || sourceData.aiStopped) {
      outcome = await askCommissionBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'off',
        forbidden,
      });
    } else if (sourceData.aiBudgetSpent) {
      outcome = await askCommissionBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'budget',
        forbidden,
      });
    } else {
      const ticket = ai.budget.take(orgId, actor.userId);
      if (!ticket.allowed) {
        outcome = await askCommissionBrief(briefInput, {
          generate: null,
          aiDisabledReason: 'rate_limited',
          forbidden,
        });
      } else {
        const baseMeter =
          meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
        const guardedMeter = guardAiMeter(baseMeter, {
          isStopped: () => ports.isAiStopped(),
          stoppedError: () => new HrCommissionAiStoppedError(),
          checkStoppedAfterAdmit: true,
          onAdmitRejected: () => ticket.refund?.(),
        });

        try {
          outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
            runBrief.call(reader, briefInput, { forbidden }),
          );
          if (await ports.isAiStopped()) {
            throw new HrCommissionAiStoppedError();
          }
        } catch (error: unknown) {
          if (error instanceof HrCommissionAiStoppedError) {
            outcome = await askCommissionBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'off',
              forbidden,
            });
          } else if (error instanceof AiBudgetExhaustedError) {
            outcome = await askCommissionBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'budget',
              forbidden,
            });
          } else if (isRateLimitError(error)) {
            outcome = await askCommissionBrief(briefInput, {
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
              '[hr-commission-ai] brief failed',
              error instanceof Error ? error.name : typeof error,
            );
            outcome = await askCommissionBrief(briefInput, {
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

  const finalResult: HrCommissionBriefResult =
    refusedResult ??
    ({
      legalEntityId: sourceData.legalEntityId,
      periodMonth: sourceData.periodMonth,
      scope: sourceData.scope,
      checks: outcome!.checks,
      summary: outcome!.summary ?? outcome!.deterministic.summary,
      highlights: outcome!.usedAi ? outcome!.highlights : outcome!.deterministic.highlights,
      nextActions: outcome!.usedAi ? outcome!.nextActions : outcome!.deterministic.nextActions,
      ai: outcome!.ai,
      tainted: true,
      humanApprovalRequired: true,
    } satisfies HrCommissionBriefResult);

  const flaggedCheckCount = finalResult.checks.filter((c) => c.severity === 'warn').length;

  await ports
    .record({
      legalEntityId: finalResult.legalEntityId,
      periodMonth: finalResult.periodMonth,
      scope: finalResult.scope,
      lang: sourceData.lang,
      aiOk: finalResult.ai.ok,
      aiOutcome: finalResult.ai.reason,
      checkCount: finalResult.checks.length,
      flaggedCheckCount,
    })
    .catch(() => {});

  return finalResult;
}
