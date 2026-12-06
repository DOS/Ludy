// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's explanation of the quarterly CIT estimate worksheet (#6710), on the API side. finance.cit.estimate runs in the member's own transaction and computes every figure and the rate; the model call
// then runs here, outside any transaction, through the AI budget meter (the request's AI scope names the org and the member). The facts are built from the worksheet's own result, never from the caller, and carry no name,
// tax code or text a person typed (packages/agent cit-estimate.ts): only the figures, the one rate and its basis, and the two dates the worksheet shows. The text is checked against those facts before it returns.
//
// The explanation is read only: nothing here stores a text, changes the books or files anything. When there is no model, the AI budget is spent, the member's calls are too frequent, the call fails or its text is
// refused, the answer names the state (`ai`) with no text and the worksheet works identically. An answer is kept for a while by its facts, so reopening the card does not pay for the same text twice. A failure is
// named, never quoted: neither the facts nor the model's answer is logged.
import { AiBudgetExhaustedError, citEstimateFactsText, type CitEstimateFacts, type InboxReader } from '@ludy/agent';
import type { CitEstimateExplanation, FinanceCitEstimate } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CitEstimateAi {
  reader: Pick<InboxReader, 'citEstimateNote'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string; at: number }>;
}

export const CIT_ESTIMATE_KEEP_MS = 30 * 60 * 1000;
export const CIT_ESTIMATE_KEEP_MAX = 200;

export function citEstimateAi(reader: CitEstimateAi['reader'], budget: DraftBudget): CitEstimateAi {
  return { reader, budget, kept: new Map() };
}

/** The facts the model is told, from the worksheet's deterministic result only. */
export function citEstimateFacts(estimate: FinanceCitEstimate, language: 'vi' | 'en'): CitEstimateFacts {
  return {
    language,
    year: estimate.year,
    from: estimate.from,
    to: estimate.to,
    quarterEnded: estimate.quarterEnded,
    profitYtd: estimate.profitYtd,
    profitQuarter: estimate.profitQuarter,
    percent: estimate.rate.percent,
    basis: estimate.rate.basis,
    priorYearRevenue: estimate.rate.priorYearRevenue,
    revenueSource: estimate.rate.revenueSource,
    scaledMonths: estimate.rate.scaledMonths,
    estimateYtd: estimate.estimateYtd,
    estimateQuarter: estimate.estimateQuarter,
    bookedDebit: estimate.booked.debit,
    bookedCredit: estimate.booked.credit,
    bookedBalance: estimate.booked.balance,
  };
}

export async function explainCitEstimate(
  ai: CitEstimateAi,
  orgId: string,
  userId: string,
  estimate: FinanceCitEstimate,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<CitEstimateExplanation> {
  const answer = (state: CitEstimateExplanation['ai'], text: string | null = null): CitEstimateExplanation => ({ ai: state, text });
  if (!ai.reader) return answer('off');
  const facts = citEstimateFacts(estimate, language);
  // The entity is part of the key: two entities with the same facts text must not share a text.
  const key = `${orgId}\n${estimate.legalEntityId}\n${language}\n${citEstimateFactsText(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < CIT_ESTIMATE_KEEP_MS) return answer('used', hit.text);
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  try {
    const result = await ai.reader.citEstimateNote(facts);
    if (result.kind === 'none') {
      console.error(`[finance-cit-estimate-ai] note refused: ${result.code}`);
      return answer('failed');
    }
    if (ai.kept.size >= CIT_ESTIMATE_KEEP_MAX) ai.kept.delete(ai.kept.keys().next().value as string);
    ai.kept.set(key, { text: result.text, at: now() });
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[finance-cit-estimate-ai] note failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
