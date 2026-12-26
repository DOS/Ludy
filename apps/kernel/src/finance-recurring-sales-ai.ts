// SPDX-License-Identifier: AGPL-3.0-only
// Ly's upcoming-billing & overdue-draft brief on the API side (`finance.recurring_sales_brief`, Wave 5C-A1;
// Refs #10100, #10099). Runs strictly outside any DB transaction from deterministic aggregate facts computed by
// finance.recurring_sales_invoice.summary (zero PII, zero buyer names, zero tax codes, zero schedule names).
// Every model call is metered under withAiScope. When AI is unconfigured, kill-switched off, budget-exhausted,
// rate-limited, or refused by the output guard, returns a 100% deterministic fallbackText.
import {
  AiBudgetExhaustedError,
  recurringSalesBriefFactsText,
  recurringSalesBriefFallbackText,
  recurringSalesBriefQuiet,
  type InboxReader,
  type RecurringSalesBriefFacts,
} from '@ludy/agent';
import type { RecurringSalesBriefExplanation, RecurringSalesInvoiceSummary } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface RecurringSalesBriefAi {
  reader: Pick<InboxReader, 'recurringSalesBrief'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string | null; at: number; ttl: number }>;
}

export const RECURRING_SALES_BRIEF_KEEP_MS = 30 * 60 * 1000;
export const RECURRING_SALES_BRIEF_FAILED_KEEP_MS = 5 * 60 * 1000;
export const RECURRING_SALES_BRIEF_KEEP_MAX = 200;

export function recurringSalesBriefAi(
  reader: RecurringSalesBriefAi['reader'],
  budget: DraftBudget,
): RecurringSalesBriefAi {
  return { reader, budget, kept: new Map() };
}

export function recurringSalesBriefFacts(
  summary: RecurringSalesInvoiceSummary,
  language: 'vi' | 'en',
  currency: string = 'VND',
  localizationPack?: 'vn' | 'global' | undefined,
): RecurringSalesBriefFacts {
  return {
    language,
    ...(currency !== 'VND' ? { currency } : {}),
    ...(localizationPack ? { localizationPack } : {}),
    asOfDate: summary.asOfDate,
    horizonDays: summary.horizonDays,
    activeScheduleCount: summary.activeScheduleCount,
    dueTodayCount: summary.dueTodayCount,
    dueWithinHorizonCount: summary.dueWithinHorizonCount,
    dueWithinHorizonTotal: summary.dueWithinHorizonTotal,
    unissuedDraftCount: summary.unissuedDraftCount,
    unissuedDraftTotal: summary.unissuedDraftTotal,
    overdueUnissuedDraftCount: summary.overdueUnissuedDraftCount,
    failedRunCount: summary.failedRunCount,
  };
}

export async function explainRecurringSalesBrief(
  ai: RecurringSalesBriefAi,
  orgId: string,
  userId: string,
  summary: RecurringSalesInvoiceSummary,
  language: 'vi' | 'en',
  now: () => number = Date.now,
  currency: string = 'VND',
  localizationPack?: 'vn' | 'global' | undefined,
): Promise<RecurringSalesBriefExplanation> {
  const facts = recurringSalesBriefFacts(summary, language, currency, localizationPack);
  const fallbackText = recurringSalesBriefFallbackText(facts);
  const answer = (
    state: RecurringSalesBriefExplanation['ai'],
    text: string | null = null,
  ): RecurringSalesBriefExplanation => ({
    ai: state,
    text,
    fallbackText,
  });

  if (recurringSalesBriefQuiet(facts)) return answer('quiet', null);
  if (!ai.reader) return answer('off', null);

  const packKey = localizationPack === 'global' ? 'global' : 'vn';
  const key = `${orgId}\n${summary.legalEntityId}\n${language}\n${packKey}\n${recurringSalesBriefFactsText(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < hit.ttl) {
    return hit.text === null ? answer('failed', null) : answer('used', hit.text);
  }

  const keep = (text: string | null, ttl: number) => {
    if (ai.kept.size >= RECURRING_SALES_BRIEF_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { text, at: now(), ttl });
  };

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy', null);
  try {
    const result = await ai.reader.recurringSalesBrief(facts);
    if (result.kind === 'none') {
      console.error(`[finance-recurring-sales-ai] note refused: ${result.code}`);
      keep(null, RECURRING_SALES_BRIEF_KEEP_MS);
      return answer('failed', null);
    }
    keep(result.text, RECURRING_SALES_BRIEF_KEEP_MS);
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget', null);
    console.error('[finance-recurring-sales-ai] note failed', error instanceof Error ? error.name : typeof error);
    keep(null, RECURRING_SALES_BRIEF_FAILED_KEEP_MS);
    return answer('failed', null);
  } finally {
    ticket.release();
  }
}
