// SPDX-License-Identifier: AGPL-3.0-only
// Kernel-side AI orchestration for HR Stage 7C executive digest (#5380):
// reads aggregated department-level metrics via audited sensitive query (`hr.executive.digest.read`),
// runs `InboxReader.hrExecutiveDigest` outside the DB transaction under `DraftBudget`,
// records audit (`hr.executive.digest.audit`), and falls back deterministically.
import {
  AiBudgetExhaustedError,
  generateExecutiveDigest,
  PayrollPromptLeakError,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrExecutiveDigestAiReason,
  HrExecutiveDigestAsk,
  HrExecutiveDigestResult,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import type { HrExecutiveDigestSource } from '@ludy/mod-hr';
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

export interface ExecutiveDigestAi {
  reader: Pick<InboxReader, 'hrExecutiveDigest'> | null;
  budget: DraftBudget;
}

export interface ExecutiveDigestPorts {
  read: (input: HrExecutiveDigestAsk) => Promise<HrExecutiveDigestSource>;
  record: (
    legalEntityId: string,
    asOfMonth: string,
    windowMonths: 6 | 12,
    aiReason: HrExecutiveDigestAiReason,
  ) => Promise<void>;
}

export async function generateHrExecutiveDigest(
  ai: ExecutiveDigestAi,
  ports: ExecutiveDigestPorts,
  orgId: string,
  userId: string,
  input: HrExecutiveDigestAsk,
): Promise<HrExecutiveDigestResult> {
  const source = await ports.read(input);

  const baseInput = {
    asOfMonth: source.asOfMonth,
    windowMonths: source.windowMonths,
    language: source.lang,
    kpis: source.kpis,
    departments: source.departments,
    monthlyTotals: source.monthlyTotals,
    forbiddenTerms: source.forbiddenTerms,
  };

  let result;
  if (!ai.reader) {
    result = await generateExecutiveDigest(baseInput, { generate: null, aiDisabledReason: 'off' });
  } else {
    const ticket = ai.budget.take(orgId, userId);
    if (!ticket.allowed) {
      result = await generateExecutiveDigest(baseInput, { generate: null, aiDisabledReason: 'rate_limited' });
    } else {
      try {
        result = await ai.reader.hrExecutiveDigest(baseInput);
      } catch (error: unknown) {
        if (error instanceof AiBudgetExhaustedError) {
          result = await generateExecutiveDigest(baseInput, { generate: null, aiDisabledReason: 'budget' });
        } else if (isRateLimitError(error)) {
          result = await generateExecutiveDigest(baseInput, { generate: null, aiDisabledReason: 'rate_limited' });
        } else if (error instanceof PayrollPromptLeakError) {
          const baseFallback = await generateExecutiveDigest(baseInput, { generate: null, aiDisabledReason: 'unavailable' });
          result = { ...baseFallback, ai: { ok: false, reason: 'refused' as const } };
        } else {
          console.error('[hr-executive-ai] digest failed', error instanceof Error ? error.name : typeof error);
          result = await generateExecutiveDigest(baseInput, { generate: null, aiDisabledReason: 'unavailable' });
        }
      } finally {
        ticket.release();
      }
    }
  }

  await ports.record(source.legalEntityId, source.asOfMonth, source.windowMonths, result.ai.reason);

  return {
    legalEntityId: source.legalEntityId,
    asOfMonth: source.asOfMonth,
    windowMonths: source.windowMonths,
    summary: result.summary,
    highlights: result.highlights,
    ai: result.ai,
  };
}
