// SPDX-License-Identifier: AGPL-3.0-only
// Ly's Autonomous Tax Calendar Priority Brief on the kernel API side (Wave 5A-1, #9886; Refs #9885).
// Runs outside any DB transaction under the request's withAiScope, guarded by DraftBudget and
// an in-memory 30-min cache keyed by (orgId, language, deterministicFactsDigest). Sends ONLY
// PII-free counts, obligation codes, periods, daysLeft, and readiness states; returns a 100%
// deterministic AI-off fallback whenever AI is off, busy, out of budget, or refused.
// Zero autonomous DB writes.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  deterministicTaxCalendarBriefFallback,
  type InboxReader,
  type TaxCalendarBriefFacts,
} from '@ludy/agent';
import type { TaxCalendarBriefOut, TaxCalendarHubOut } from '@ludy/kernel-contract';
import { buildTaxCalendarBriefFacts } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface TaxCalendarBriefAi {
  reader: Pick<InboxReader, 'taxCalendarBrief'> | null;
  budget: DraftBudget;
  kept: Map<string, { summary: string; topActions: TaxCalendarBriefOut['topActions']; at: number }>;
}

export const TAX_CALENDAR_BRIEF_KEEP_MS = 30 * 60 * 1000;
export const TAX_CALENDAR_BRIEF_KEEP_MAX = 200;

export function taxCalendarBriefAi(
  reader: TaxCalendarBriefAi['reader'],
  budget: DraftBudget,
): TaxCalendarBriefAi {
  return { reader, budget, kept: new Map() };
}

function factsDigest(facts: TaxCalendarBriefFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainTaxCalendarBrief(
  ai: TaxCalendarBriefAi,
  orgId: string,
  userId: string,
  hub: TaxCalendarHubOut,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<TaxCalendarBriefOut> {
  const facts: TaxCalendarBriefFacts = buildTaxCalendarBriefFacts(hub, language);
  const fallbackResult = deterministicTaxCalendarBriefFallback(facts);
  const asFallback = (state: Exclude<TaxCalendarBriefOut['ai'], 'used'>): TaxCalendarBriefOut => ({
    ai: state,
    summary: fallbackResult.summary,
    topActions: fallbackResult.topActions,
    fallback: true,
  });

  if (!ai.reader) return asFallback('off');
  // No open urgent obligations: return the deterministic all-clear brief without spending AI budget.
  if (facts.urgentItems.length === 0) {
    return {
      ai: 'used',
      summary: fallbackResult.summary,
      topActions: fallbackResult.topActions,
      fallback: true,
    };
  }

  const key = `${orgId}\n${language}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < TAX_CALENDAR_BRIEF_KEEP_MS) {
    return { ai: 'used', summary: hit.summary, topActions: hit.topActions, fallback: false };
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.taxCalendarBrief(facts);
    if (result.kind === 'none') {
      console.error(`[finance-tax-calendar-ai] brief refused: ${result.code}`);
      return asFallback('failed');
    }
    if (ai.kept.size >= TAX_CALENDAR_BRIEF_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { summary: result.summary, topActions: result.topActions, at: now() });
    return { ai: 'used', summary: result.summary, topActions: result.topActions, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-tax-calendar-ai] brief failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
