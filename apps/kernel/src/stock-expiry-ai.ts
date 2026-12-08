// SPDX-License-Identifier: AGPL-3.0-only
// API-side helper for Ly's plain-language lot expiry alert and FEFO priority summary (#7042, Refs #2525, #2499; Build 14d).
// Runs strictly outside any DB transaction through the AI budget meter, with deterministic fallback when AI is off, busy, out of budget, failed, or refused.
import {
  AiBudgetExhaustedError,
  stockExpiryAlertFactsText,
  stockExpiryAlertFallback,
  type InboxReader,
  type StockExpiryAlertFacts,
} from '@ludy/agent';
import type { StockExpiryAlertResult, StockLotExpiringResult } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface StockExpiryAi {
  reader: Pick<InboxReader, 'stockExpiryAlert'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string | null; at: number }>;
}

const KEEP_MS = 15 * 60 * 1000;
const REFUSED_KEEP_MS = 5 * 60 * 1000;
const KEEP_MAX = 200;

export function stockExpiryAi(reader: StockExpiryAi['reader'], budget: DraftBudget): StockExpiryAi {
  return { reader, budget, kept: new Map() };
}

export async function summarizeStockExpiryWithLy(
  ai: StockExpiryAi,
  orgId: string,
  userId: string,
  source: StockLotExpiringResult,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<StockExpiryAlertResult> {
  const facts: StockExpiryAlertFacts = {
    language,
    asOfDate: source.asOfDate,
    warnDays: source.warnDays,
    expiredCount: source.expiredCount,
    expiringCount: source.expiringCount,
    lots: source.lots.slice(0, 6).map((l) => ({
      itemCode: l.itemCode,
      itemName: l.itemName,
      unit: l.unit,
      lotCode: l.lotCode,
      expiryDate: l.expiryDate,
      daysLeft: l.daysLeft,
      status: l.status,
      onHand: l.onHand,
    })),
  };
  const fallback = stockExpiryAlertFallback(facts);
  const answer = (state: StockExpiryAlertResult['ai'], summary: string = fallback): StockExpiryAlertResult => ({
    ...source,
    ai: state,
    summary,
  });

  if (source.expiredCount === 0 && source.expiringCount === 0) return answer('off');
  if (!ai.reader) return answer('off');

  const key = `${orgId}\n${language}\n${stockExpiryAlertFactsText(facts)}`;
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
    const result = await ai.reader.stockExpiryAlert(facts);
    if (result.kind === 'none') {
      console.error(`[stock-expiry-ai] alert refused: ${result.code}`);
      remember(null);
      return answer('refused');
    }
    remember(result.text);
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[stock-expiry-ai] alert failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
