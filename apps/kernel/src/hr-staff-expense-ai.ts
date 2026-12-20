// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39B Slice 2 (#10651, docs/plan/payroll.md section 39):
// Kernel-side AI orchestration for Ly's staff expense & branch petty-cash brief
// (`hr.staff_expense_brief`): reads pseudonymized source via `hr.staff_expense.brief.read`,
// runs `InboxReader.hrStaffExpenseBrief` outside the DB transaction under `DraftBudget`
// and `withAiScope` (AI budget meter + kill-switch guard), audits `hr.staff_expense.brief.audit`,
// and degrades cleanly with 100% deterministic VI/EN parity when AI is off/over-budget/busy.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  askStaffExpenseBrief,
  buildDeterministicStaffExpenseBrief,
  evaluateStaffExpenseDeterministicChecks,
  withAiScope,
  type AiMeter,
  type HrStaffExpenseBriefOutcome,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrStaffExpenseBriefAiReason,
  HrStaffExpenseBriefAsk,
  HrStaffExpenseBriefResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrStaffExpenseBriefSourceData } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrStaffExpenseAi {
  reader: Partial<Pick<InboxReader, 'hrStaffExpenseBrief'>> | null;
  budget: DraftBudget;
}

export interface HrStaffExpenseBriefPorts {
  read: (input: HrStaffExpenseBriefAsk) => Promise<HrStaffExpenseBriefSourceData>;
  isAiStopped: (input: HrStaffExpenseBriefAsk) => Promise<boolean>;
  record: (input: {
    legalEntityId: string;
    month: string;
    scope: 'org' | 'branch';
    checkCount: number;
    aiReason: HrStaffExpenseBriefAiReason;
  }) => Promise<unknown>;
}

export function hrStaffExpenseAi(
  reader: HrStaffExpenseAi['reader'],
  budget: DraftBudget,
): HrStaffExpenseAi {
  return { reader, budget };
}

class HrStaffExpenseAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrStaffExpenseAiStoppedError';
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

function buildRefusedFallback(sourceData: HrStaffExpenseBriefSourceData): HrStaffExpenseBriefResult {
  const briefInput = { language: sourceData.lang, source: sourceData.source };
  const deterministic = buildDeterministicStaffExpenseBrief(briefInput);
  const checks = evaluateStaffExpenseDeterministicChecks({
    duplicateRows: sourceData.source.duplicateClaims.map((r) => ({
      alias: r.employeeAlias,
      duplicateWarning: true,
      duplicateReasons: r.reasons,
    })),
    softCapRows: sourceData.source.softCapAlerts.map((r) => ({
      branchAlias: r.branchAlias,
      category: r.category,
      spentVnd: r.spentVnd,
      monthlySoftCapVnd: r.monthlySoftCapVnd,
    })),
    vatRows: sourceData.source.missingVatClaims.map((r) => ({
      alias: r.employeeAlias,
      amountVnd: r.amountVnd,
      hasVatInvoice: false,
      vatInvoiceThresholdVnd: r.vatThresholdVnd,
    })),
  });
  return {
    legalEntityId: sourceData.legalEntityId,
    month: sourceData.month,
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

export async function generateHrStaffExpenseBrief(
  ai: HrStaffExpenseAi,
  ports: HrStaffExpenseBriefPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrStaffExpenseBriefAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrStaffExpenseBriefResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới tạo được tóm tắt kiểm tra chi phí nhân viên',
    );
  }

  const sourceData = await ports.read(input);
  const briefInput = {
    language: sourceData.lang,
    source: sourceData.source,
  };
  const forbidden = sourceData.forbiddenTerms;

  const ask = ai.reader?.hrStaffExpenseBrief;
  let outcome: HrStaffExpenseBriefOutcome | null = null;
  let refusedResult: HrStaffExpenseBriefResult | null = null;

  try {
    if (!ask || sourceData.aiStopped) {
      outcome = await askStaffExpenseBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'off',
        forbidden,
      });
    } else if (sourceData.aiBudgetSpent) {
      outcome = await askStaffExpenseBrief(briefInput, {
        generate: null,
        aiDisabledReason: 'budget',
        forbidden,
      });
    } else {
      const ticket = ai.budget.take(orgId, actor.userId);
      if (!ticket.allowed) {
        outcome = await askStaffExpenseBrief(briefInput, {
          generate: null,
          aiDisabledReason: 'rate_limited',
          forbidden,
        });
      } else {
        const baseMeter =
          meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
        const guardedMeter = guardAiMeter(baseMeter, {
          isStopped: () => ports.isAiStopped(input),
          stoppedError: () => new HrStaffExpenseAiStoppedError(),
          checkStoppedAfterAdmit: true,
          onAdmitRejected: () => ticket.refund?.(),
        });

        try {
          outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
            ask(briefInput, { forbidden }),
          );
          if (await ports.isAiStopped(input)) {
            throw new HrStaffExpenseAiStoppedError();
          }
        } catch (error: unknown) {
          if (error instanceof HrStaffExpenseAiStoppedError) {
            outcome = await askStaffExpenseBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'off',
              forbidden,
            });
          } else if (error instanceof AiBudgetExhaustedError) {
            outcome = await askStaffExpenseBrief(briefInput, {
              generate: null,
              aiDisabledReason: 'budget',
              forbidden,
            });
          } else if (isRateLimitError(error)) {
            outcome = await askStaffExpenseBrief(briefInput, {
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
              '[hr-staff-expense-ai] brief failed',
              error instanceof Error ? error.name : typeof error,
            );
            outcome = await askStaffExpenseBrief(briefInput, {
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

  const finalResult: HrStaffExpenseBriefResult =
    refusedResult ??
    ({
      legalEntityId: sourceData.legalEntityId,
      month: sourceData.month,
      scope: sourceData.scope,
      checks: outcome!.checks,
      summary: outcome!.summary ?? outcome!.deterministic.summary,
      highlights: outcome!.usedAi ? outcome!.highlights : outcome!.deterministic.highlights,
      nextActions: outcome!.usedAi ? outcome!.nextActions : outcome!.deterministic.nextActions,
      ai: outcome!.ai,
      tainted: true,
      humanApprovalRequired: true,
    } satisfies HrStaffExpenseBriefResult);

  await ports
    .record({
      legalEntityId: finalResult.legalEntityId,
      month: finalResult.month,
      scope: finalResult.scope,
      checkCount: finalResult.checks.length,
      aiReason: finalResult.ai.reason,
    })
    .catch(() => {});

  return finalResult;
}
