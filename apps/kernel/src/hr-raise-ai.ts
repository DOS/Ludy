// SPDX-License-Identifier: AGPL-3.0-only
// Kernel-side AI orchestration for HR Stage 8C salary raise & PIT-split allowance impact summary (#5424):
// reads aggregated department-level & company simulation metrics via audited sensitive query
// (`hr.payroll.raise.impact_read`), enforces global/org/HR kill switches + `guardAiMeter` inside `withAiScope`,
// runs `InboxReader.hrRaiseImpactSummary` outside any DB transaction under `DraftBudget`,
// records audit (`hr.payroll.raise.impact_audit`), and falls back deterministically.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  generateRaiseImpactSummary,
  PayrollPromptLeakError,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrRaiseImpactAiReason,
  HrRaiseImpactAsk,
  HrRaiseImpactResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrRaiseImpactSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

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

export class HrRaiseImpactAiStoppedError extends Error {
  constructor() {
    super('HR raise impact AI is stopped by kill switch');
    this.name = 'HrRaiseImpactAiStoppedError';
  }
}

export interface RaiseImpactAi {
  reader: Pick<InboxReader, 'hrRaiseImpactSummary'> | null;
  budget: DraftBudget;
}

export interface RaiseImpactPorts {
  read: (input: HrRaiseImpactAsk) => Promise<HrRaiseImpactSource>;
  isAiStopped: () => Promise<boolean>;
  record: (legalEntityId: string, month: string, aiReason: HrRaiseImpactAiReason) => Promise<void>;
}

type UserActor = Extract<Actor, { type: 'user' }>;

export async function generateHrRaiseImpactSummary(
  ai: RaiseImpactAi,
  ports: RaiseImpactPorts,
  runtime: Pick<Runtime, 'query' | 'execute'>,
  orgId: string,
  actor: UserActor,
  input: HrRaiseImpactAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions | undefined,
): Promise<HrRaiseImpactResult> {
  const source = await ports.read(input);

  const baseInput = {
    month: source.month,
    language: source.lang,
    totals: source.totals,
    allowanceCapExceededCount: source.allowanceCapExceededCount,
    departments: source.departments,
    forbiddenTerms: source.forbiddenTerms,
  };

  let result;
  if (!ai.reader || source.totals.employeeCount === 0 || (await ports.isAiStopped())) {
    result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'off' });
  } else {
    const ticket = ai.budget.take(orgId, actor.userId);
    if (!ticket.allowed) {
      result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'rate_limited' });
    } else {
      const baseMeter =
        meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
      const guardedMeter = guardAiMeter(baseMeter, {
        isStopped: () => ports.isAiStopped(),
        stoppedError: () => new HrRaiseImpactAiStoppedError(),
        checkStoppedAfterAdmit: true,
        onAdmitRejected: () => ticket.refund?.(),
      });
      try {
        const reader = ai.reader;
        result = await withAiScope({ orgId, meter: guardedMeter }, () =>
          reader.hrRaiseImpactSummary(baseInput),
        );
        if (await ports.isAiStopped()) {
          throw new HrRaiseImpactAiStoppedError();
        }
      } catch (error: unknown) {
        if (error instanceof HrRaiseImpactAiStoppedError) {
          result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'off' });
        } else if (error instanceof AiMeterMissingError) {
          ticket.refund?.();
          throw error;
        } else if (
          error instanceof AiBudgetExhaustedError ||
          (error instanceof DomainError && error.code === 'AI_BUDGET_EXHAUSTED')
        ) {
          result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'budget' });
        } else if (isRateLimitError(error)) {
          result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'rate_limited' });
        } else if (error instanceof PayrollPromptLeakError) {
          ticket.refund?.();
          const baseFallback = await generateRaiseImpactSummary(baseInput, {
            generate: null,
            aiDisabledReason: 'unavailable',
          });
          result = { ...baseFallback, ai: { ok: false, reason: 'refused' as const } };
        } else if (error instanceof DomainError && (error.status === 401 || error.status === 403 || error.status === 404)) {
          throw error;
        } else {
          console.error('[hr-raise-ai] summary failed', error instanceof Error ? error.name : typeof error);
          result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'unavailable' });
        }
      } finally {
        ticket.release();
      }
    }
  }

  await ports.record(source.legalEntityId, source.month, result.ai.reason);

  return {
    legalEntityId: source.legalEntityId,
    month: source.month,
    tainted: true,
    summary: result.summary,
    highlights: result.highlights,
    ai: result.ai,
  };
}
