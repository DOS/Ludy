// SPDX-License-Identifier: AGPL-3.0-only
// Stage 42 S42-2 (#12351, docs/plan/payroll.md section 44):
// Kernel-side AI orchestration for Ly's 3-step guided payroll pre-approval checks & brief
// (`hr.guided_payroll_brief`): reads pseudonymized source via `hr.payroll.guided.brief_read`,
// runs `InboxReader.hrGuidedPayrollBrief` strictly outside the DB transaction under `DraftBudget`
// and `withAiScope` (AI budget meter + kill-switch guard), audits `hr.payroll.guided.brief_audit`
// (zero raw money or PII), and degrades cleanly with 100% deterministic VI/EN parity when AI is
// off, over budget, rate-limited, errored, or refused.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askGuidedPayrollBrief,
  buildDeterministicGuidedPayrollBrief,
  evaluateGuidedPayrollChecksFromSource,
  withAiScope,
  type AiMeter,
  type HrGuidedPayrollBriefOutcome,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrGuidedPayrollBriefAiReason,
  HrPayrollGuidedBriefAsk,
  HrPayrollGuidedBriefAuditInput,
  HrPayrollGuidedBriefResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrGuidedPayrollBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrGuidedPayrollAi {
  reader: Partial<Pick<InboxReader, 'hrGuidedPayrollBrief'>> | null;
  budget: DraftBudget;
}

export interface HrGuidedPayrollBriefPorts {
  read: (input: HrPayrollGuidedBriefAsk) => Promise<HrGuidedPayrollBriefSourceData>;
  isAiStopped: () => Promise<boolean>;
  record: (input: HrPayrollGuidedBriefAuditInput) => Promise<unknown>;
}

export function hrGuidedPayrollAi(
  reader: HrGuidedPayrollAi['reader'],
  budget: DraftBudget,
): HrGuidedPayrollAi {
  return { reader, budget };
}

class HrGuidedPayrollAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrGuidedPayrollAiStoppedError';
  }
}

const RETHROW_AUTH_OR_NOT_FOUND_CODES = new Set([
  'FORBIDDEN',
  'UNAUTHORIZED',
  'UNAUTHENTICATED',
  'NOT_FOUND',
  'HR_RUN_NOT_FOUND',
]);

function isAuthOrNotFoundError(error: unknown): boolean {
  if (error instanceof DomainError) {
    return (
      error.status === 401 ||
      error.status === 403 ||
      error.status === 404 ||
      RETHROW_AUTH_OR_NOT_FOUND_CODES.has(error.code)
    );
  }
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { status?: unknown; statusCode?: unknown; code?: unknown };
    if (
      candidate.status === 401 ||
      candidate.status === 403 ||
      candidate.status === 404 ||
      candidate.statusCode === 401 ||
      candidate.statusCode === 403 ||
      candidate.statusCode === 404
    ) {
      return true;
    }
    if (typeof candidate.code === 'string' && RETHROW_AUTH_OR_NOT_FOUND_CODES.has(candidate.code)) {
      return true;
    }
  }
  return false;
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

function buildRefusedFallback(
  sourceData: HrGuidedPayrollBriefSourceData,
): HrPayrollGuidedBriefResult {
  const briefInput = { language: sourceData.lang, source: sourceData.source };
  const checks = evaluateGuidedPayrollChecksFromSource(sourceData.source);
  const deterministic = buildDeterministicGuidedPayrollBrief(briefInput, checks);
  return {
    runId: sourceData.runId,
    month: sourceData.month,
    currency: sourceData.currency,
    localizationPack: sourceData.localizationPack,
    recommendedStep: sourceData.recommendedStep,
    checks,
    summary: deterministic.summary,
    highlights: deterministic.highlights,
    nextActions: deterministic.nextActions,
    ai: { ok: false, reason: 'refused' },
    tainted: true,
    humanApprovalRequired: true,
  };
}

export async function generateHrGuidedPayrollBrief(
  ai: HrGuidedPayrollAi,
  ports: HrGuidedPayrollBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrPayrollGuidedBriefAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrPayrollGuidedBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản trị viên đã đăng nhập mới tạo được tóm tắt kiểm tra trước duyệt bảng lương',
    );
  }

  const sourceData = await ports.read(input);
  const briefInput = {
    language: sourceData.lang,
    source: sourceData.source,
  };
  const forbidden = sourceData.forbiddenTerms;

  const reader = ai.reader;
  const runBrief = reader?.hrGuidedPayrollBrief;
  let outcome: HrGuidedPayrollBriefOutcome | null = null;
  let refusedResult: HrPayrollGuidedBriefResult | null = null;

  try {
    if (!reader || !runBrief || sourceData.aiStopped) {
      outcome = await askGuidedPayrollBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'off',
        forbidden,
      });
    } else if (sourceData.aiBudgetSpent) {
      outcome = await askGuidedPayrollBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'budget',
        forbidden,
      });
    } else {
      const ticket = ai.budget.take(orgId, actor.userId);
      if (!ticket.allowed) {
        outcome = await askGuidedPayrollBrief(briefInput, {
          generate: null,
          aiDisabledReason: 'rate_limited',
          forbidden,
        });
      } else {
        const baseMeter =
          meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
        const guardedMeter = guardAiMeter(baseMeter, {
          isStopped: () => ports.isAiStopped(),
          stoppedError: () => new HrGuidedPayrollAiStoppedError(),
          checkStoppedAfterAdmit: true,
          onAdmitRejected: () => ticket.refund?.(),
        });

        try {
          outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
            runBrief.call(reader, briefInput, { forbidden }),
          );
          if (await ports.isAiStopped()) {
            throw new HrGuidedPayrollAiStoppedError();
          }
        } catch (error: unknown) {
          if (error instanceof HrGuidedPayrollAiStoppedError) {
            outcome = await askGuidedPayrollBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'off',
              forbidden,
            });
          } else if (error instanceof AiBudgetExhaustedError) {
            outcome = await askGuidedPayrollBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'budget',
              forbidden,
            });
          } else if (isRateLimitError(error)) {
            outcome = await askGuidedPayrollBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'rate_limited',
              forbidden,
            });
          } else if (error instanceof PayrollPromptLeakError) {
            refusedResult = buildRefusedFallback(sourceData);
          } else if (error instanceof AiMeterMissingError) {
            throw error;
          } else if (isAuthOrNotFoundError(error)) {
            throw error;
          } else {
            console.error(
              '[hr-guided-payroll-ai] brief failed',
              error instanceof Error ? error.name : typeof error,
            );
            outcome = await askGuidedPayrollBrief(briefInput, {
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

  const finalResult: HrPayrollGuidedBriefResult =
    refusedResult ??
    ({
      runId: sourceData.runId,
      month: sourceData.month,
      currency: sourceData.currency,
      localizationPack: sourceData.localizationPack,
      recommendedStep: sourceData.recommendedStep,
      checks: outcome!.checks,
      summary: outcome!.summary ?? outcome!.deterministic.summary,
      highlights: outcome!.usedAi ? outcome!.highlights : outcome!.deterministic.highlights,
      nextActions: outcome!.usedAi ? outcome!.nextActions : outcome!.deterministic.nextActions,
      ai: outcome!.ai as { ok: boolean; reason: HrGuidedPayrollBriefAiReason },
      tainted: true,
      humanApprovalRequired: true,
    } satisfies HrPayrollGuidedBriefResult);

  const flaggedCheckCount = finalResult.checks.filter((c) => c.severity !== 'info').length;

  try {
    await ports.record({
      runId: finalResult.runId,
      month: finalResult.month,
      currency: finalResult.currency,
      lang: sourceData.lang,
      aiOk: finalResult.ai.ok,
      aiOutcome: finalResult.ai.reason,
      checkCount: finalResult.checks.length,
      flaggedCheckCount,
    });
  } catch (error: unknown) {
    if (isAuthOrNotFoundError(error)) {
      throw error;
    }
    console.error('[hr-guided-payroll-ai] audit write failed', {
      orgId,
      runId: finalResult.runId,
    });
  }

  return finalResult;
}
