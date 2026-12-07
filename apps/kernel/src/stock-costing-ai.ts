// SPDX-License-Identifier: AGPL-3.0-only
// API-side helper for Ly's plain-language stock costing method explanation (#7039, Refs #2525; Build 14a).
// Runs strictly outside any DB transaction through the AI budget meter, with deterministic fallback when AI is off, busy, out of budget, failed, or refused.
import {
  AiBudgetExhaustedError,
  stockCostingFactsText,
  stockCostingFallback,
  type InboxReader,
  type StockCostingFacts,
} from '@ludy/agent';
import type { StockCostingExplainResult, StockCostingMethod, StockCostingView } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface StockCostingAi {
  reader: Pick<InboxReader, 'stockCostingExplain'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string | null; at: number }>;
}

const KEEP_MS = 30 * 60 * 1000;
const REFUSED_KEEP_MS = 5 * 60 * 1000;
const KEEP_MAX = 200;

export function stockCostingAi(reader: StockCostingAi['reader'], budget: DraftBudget): StockCostingAi {
  return { reader, budget, kept: new Map() };
}

export async function explainStockCosting(
  ai: StockCostingAi,
  orgId: string,
  userId: string,
  view: StockCostingView,
  methodOverride: StockCostingMethod | undefined,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<StockCostingExplainResult> {
  const method = methodOverride ?? view.method;
  const facts: StockCostingFacts = {
    language,
    fiscalYear: view.fiscalYear,
    method,
    locked: view.locked,
    isHousehold: view.isHousehold,
  };
  const fallback = stockCostingFallback(facts);
  const answer = (state: StockCostingExplainResult['ai'], explanation: string = fallback): StockCostingExplainResult => ({
    legalEntityId: view.legalEntityId,
    fiscalYear: view.fiscalYear,
    method,
    locked: view.locked,
    isHousehold: view.isHousehold,
    ai: state,
    explanation,
  });

  if (!ai.reader) return answer('off');
  const key = `${orgId}\n${language}\n${stockCostingFactsText(facts)}`;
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
    const result = await ai.reader.stockCostingExplain(facts);
    if (result.kind === 'none') {
      console.error(`[stock-costing-ai] explanation refused: ${result.code}`);
      remember(null);
      return answer('refused');
    }
    remember(result.text);
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[stock-costing-ai] explanation failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
