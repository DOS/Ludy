// SPDX-License-Identifier: AGPL-3.0-only
// Kernel-side AI orchestration for HR Stage 8C salary raise & PIT-split allowance impact summary (#5424):
// reads aggregated department-level & company simulation metrics via audited sensitive query
// (`hr.payroll.raise.impact_read`), runs `InboxReader.hrRaiseImpactSummary` outside any DB transaction
// under `DraftBudget`, records audit (`hr.payroll.raise.impact_audit`), and falls back deterministically.
import {
  AiBudgetExhaustedError,
  generateRaiseImpactSummary,
  PayrollPromptLeakError,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrRaiseImpactAiReason,
  HrRaiseImpactAsk,
  HrRaiseImpactResult,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import type { HrRaiseImpactSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';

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

export interface RaiseImpactAi {
  reader: Pick<InboxReader, 'hrRaiseImpactSummary'> | null;
  budget: DraftBudget;
}

export interface RaiseImpactPorts {
  read: (input: HrRaiseImpactAsk) => Promise<HrRaiseImpactSource>;
  record: (legalEntityId: string, month: string, aiReason: HrRaiseImpactAiReason) => Promise<void>;
}

export async function generateHrRaiseImpactSummary(
  ai: RaiseImpactAi,
  ports: RaiseImpactPorts,
  orgId: string,
  userId: string,
  input: HrRaiseImpactAsk,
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
  if (!ai.reader) {
    result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'off' });
  } else {
    const ticket = ai.budget.take(orgId, userId);
    if (!ticket.allowed) {
      result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'rate_limited' });
    } else {
      try {
        result = await ai.reader.hrRaiseImpactSummary(baseInput);
      } catch (error: unknown) {
        if (error instanceof AiBudgetExhaustedError) {
          result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'budget' });
        } else if (isRateLimitError(error)) {
          result = await generateRaiseImpactSummary(baseInput, { generate: null, aiDisabledReason: 'rate_limited' });
        } else if (error instanceof PayrollPromptLeakError) {
          const baseFallback = await generateRaiseImpactSummary(baseInput, {
            generate: null,
            aiDisabledReason: 'unavailable',
          });
          result = { ...baseFallback, ai: { ok: false, reason: 'refused' as const } };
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
