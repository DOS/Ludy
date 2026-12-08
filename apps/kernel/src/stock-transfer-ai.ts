// SPDX-License-Identifier: AGPL-3.0-only
// API-side helper for Ly's plain-language inter-warehouse rebalancing suggestion (#7041, Refs #2525, #2499; Build 14c).
// Runs strictly outside any DB transaction through the AI budget meter, with deterministic fallback when AI is off, busy, out of budget, failed, or refused.
import {
  AiBudgetExhaustedError,
  stockTransferSuggestFactsText,
  stockTransferSuggestFallback,
  type InboxReader,
  type StockTransferSuggestFacts,
} from '@ludy/agent';
import type { StockTransferSuggestResult, StockTransferSuggestSource } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface StockTransferAi {
  reader: Pick<InboxReader, 'stockTransferSuggest'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string | null; at: number }>;
}

const KEEP_MS = 15 * 60 * 1000;
const REFUSED_KEEP_MS = 5 * 60 * 1000;
const KEEP_MAX = 200;

export function stockTransferAi(reader: StockTransferAi['reader'], budget: DraftBudget): StockTransferAi {
  return { reader, budget, kept: new Map() };
}

export async function suggestStockTransferWithLy(
  ai: StockTransferAi,
  orgId: string,
  userId: string,
  source: StockTransferSuggestSource,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<StockTransferSuggestResult> {
  const facts: StockTransferSuggestFacts = {
    language,
    pairs: source.suggestions.slice(0, 5).map((s) => ({
      itemCode: s.itemCode,
      itemName: s.itemName,
      unit: s.unit,
      fromWarehouseName: s.fromWarehouseName,
      fromOnHand: s.fromOnHand,
      toWarehouseName: s.toWarehouseName,
      toOnHand: s.toOnHand,
      suggestedQuantity: s.suggestedQuantity,
    })),
  };
  const fallback = stockTransferSuggestFallback(facts);
  const answer = (state: StockTransferSuggestResult['ai'], explanation: string = fallback): StockTransferSuggestResult => ({
    ...source,
    ai: state,
    explanation,
  });

  if (source.suggestions.length === 0) return answer('off');
  if (!ai.reader) return answer('off');

  const key = `${orgId}\n${language}\n${stockTransferSuggestFactsText(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < (hit.text === null ? REFUSED_KEEP_MS : KEEP_MS)) {
    return hit.text === null ? answer('refused') : answer('used', hit.text);
  }
  const remember = (text: string | null) => {
    if (ai.kept.size >= KEEP_MAX) ai.kept.delete(ai.kept.keys().next().value as string);
    ai.kept.set(key, { text, at: now() });
  };
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  try {
    const result = await ai.reader.stockTransferSuggest(facts);
    if (result.kind === 'none') {
      console.error(`[stock-transfer-ai] suggestion refused: ${result.code}`);
      remember(null);
      return answer('refused');
    }
    remember(result.text);
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[stock-transfer-ai] suggestion failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
