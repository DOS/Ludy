// SPDX-License-Identifier: AGPL-3.0-only
// API-side helper for the accounting coworker's plain-language memo on POS preview -> draft voucher proposals (Wave 41-3, Refs #14018).
// Runs strictly outside DB transactions through the AI budget meter, with deterministic fallback when AI is off, busy, out of budget, failed, or refused.
import {
  AiBudgetExhaustedError,
  posDraftMemoFactsText,
  posDraftMemoFallback,
  type InboxReader,
  type PosDraftMemoFacts,
} from '@ludy/agent';
import type { PosDraftProposalAiState, PosReconciliationPreview } from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface PosDraftMemoAi {
  reader: Pick<InboxReader, 'posDraftMemo'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string | null; at: number }>;
}

const KEEP_MS = 15 * 60 * 1000;
const REFUSED_KEEP_MS = 5 * 60 * 1000;
const KEEP_MAX = 200;

export function posDraftMemoAi(reader: PosDraftMemoAi['reader'], budget: DraftBudget): PosDraftMemoAi {
  return { reader, budget, kept: new Map() };
}

export function buildPosDraftMemoFacts(
  preview: PosReconciliationPreview,
  language: 'vi' | 'en',
): PosDraftMemoFacts {
  const totalFees = toMoney(money(preview.platformFees).plus(money(preview.shippingFees)));
  return {
    language,
    platform: preview.platform,
    periodYm: preview.periodYm,
    currencyCode: preview.currencyCode,
    orderCount: preview.orderCount,
    skippedOrderCount: preview.skippedOrderCount,
    truncated: preview.truncated,
    netRevenue: preview.netRevenue,
    totalFees,
    netPayout: preview.netPayout,
    totalCodAmount: preview.totalCodAmount,
    reconciledVariance: preview.reconciledVariance,
    doubleTaxWarning: preview.doubleTaxWarning,
    requiresAccountantSignOff: preview.requiresAccountantSignOff,
    warningCount: preview.warnings.length,
    warningsPreview: preview.warnings.slice(0, 4),
  };
}

export async function summarizePosDraftMemoWithLy(
  ai: PosDraftMemoAi,
  orgId: string,
  userId: string,
  preview: PosReconciliationPreview,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<{ readonly ai: PosDraftProposalAiState; readonly memo: string }> {
  const facts = buildPosDraftMemoFacts(preview, language);
  const fallback = posDraftMemoFallback(facts);
  if (!ai.reader) return { ai: 'off', memo: fallback };

  const key = `${orgId}\n${language}\n${posDraftMemoFactsText(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < (hit.text === null ? REFUSED_KEEP_MS : KEEP_MS)) {
    return hit.text === null ? { ai: 'refused', memo: fallback } : { ai: 'used', memo: hit.text };
  }
  const remember = (text: string | null) => {
    if (ai.kept.size >= KEEP_MAX) ai.kept.delete(ai.kept.keys().next().value as string);
    ai.kept.set(key, { text, at: now() });
  };
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return { ai: 'busy', memo: fallback };
  try {
    const result = await ai.reader.posDraftMemo(facts);
    if (result.kind === 'none') {
      console.error(`[pos-draft-memo-ai] memo refused: ${result.code}`);
      remember(null);
      return { ai: 'refused', memo: fallback };
    }
    remember(result.text);
    return { ai: 'used', memo: result.text };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return { ai: 'budget', memo: fallback };
    console.error('[pos-draft-memo-ai] memo failed', error instanceof Error ? error.name : typeof error);
    return { ai: 'failed', memo: fallback };
  } finally {
    ticket.release();
  }
}
