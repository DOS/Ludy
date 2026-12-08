// SPDX-License-Identifier: AGPL-3.0-only
// API-side helper for Ly's plain-language marketplace stock write-back anomaly brief (#7362, Refs #2525, #2499; Build 14e-3).
// Runs strictly outside any DB transaction through the AI budget meter, with deterministic fallback when AI is off, busy, out of budget, failed, or refused.
import {
  AiBudgetExhaustedError,
  marketplaceStockAnomalyFactsText,
  marketplaceStockAnomalyFallback,
  type InboxReader,
  type MarketplaceStockAnomalyFacts,
} from '@ludy/agent';
import type {
  MarketplaceStockAnomalyBriefResult,
  MarketplaceStockPreview,
  MarketplaceStockPushBatchDetailResult,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface MarketplaceStockAnomalyAi {
  reader: Pick<InboxReader, 'marketplaceStockAnomaly'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string | null; at: number }>;
}

const KEEP_MS = 15 * 60 * 1000;
const REFUSED_KEEP_MS = 5 * 60 * 1000;
const KEEP_MAX = 200;

export function marketplaceStockAnomalyAi(
  reader: MarketplaceStockAnomalyAi['reader'],
  budget: DraftBudget,
): MarketplaceStockAnomalyAi {
  return { reader, budget, kept: new Map() };
}

export async function summarizeMarketplaceStockAnomalyWithLy(
  ai: MarketplaceStockAnomalyAi,
  orgId: string,
  userId: string,
  preview: MarketplaceStockPreview,
  latestBatch: MarketplaceStockPushBatchDetailResult | null,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<MarketplaceStockAnomalyBriefResult> {
  const previewHighlights = preview.items
    .filter((item) => item.blockers.length > 0 || item.warnings.length > 0)
    .slice(0, 6)
    .map((item) => ({
      itemCode: item.itemCode,
      itemName: item.itemName,
      sellerSku: item.sellerSku,
      onHand: item.onHand,
      safetyBuffer: item.safetyBuffer,
      pushableQuantity: item.pushableQuantity,
      blockers: item.blockers,
      warnings: item.warnings,
    }));

  const batchHighlights = (latestBatch?.items ?? [])
    .filter((item): item is typeof item & { status: 'failed' | 'ambiguous' } => item.status === 'failed' || item.status === 'ambiguous')
    .slice(0, 6)
    .map((item) => ({
      itemCode: item.itemCode,
      itemName: item.itemName,
      pushedQuantity: item.pushedQuantity,
      status: item.status,
      errorCode: item.errorCode,
    }));

  const recentFailedCount = latestBatch?.failedItems ?? 0;
  const recentAmbiguousCount = latestBatch?.ambiguousItems ?? 0;

  const facts: MarketplaceStockAnomalyFacts = {
    language,
    platform: preview.platform,
    stockWritebackEnabled: preview.stockWritebackEnabled,
    providerEnabled: preview.providerEnabled,
    totalItems: preview.totalItems,
    blockedCount: preview.blockedCount,
    zeroOutWarningCount: preview.zeroOutWarningCount,
    recentFailedCount,
    recentAmbiguousCount,
    previewHighlights,
    batchHighlights,
  };

  const fallback = marketplaceStockAnomalyFallback(facts);
  const answer = (
    state: MarketplaceStockAnomalyBriefResult['ai'],
    summary: string = fallback,
  ): MarketplaceStockAnomalyBriefResult => ({
    connectionId: preview.connectionId,
    platform: preview.platform,
    stockWritebackEnabled: preview.stockWritebackEnabled,
    providerEnabled: preview.providerEnabled,
    totalItems: preview.totalItems,
    blockedCount: preview.blockedCount,
    zeroOutWarningCount: preview.zeroOutWarningCount,
    recentFailedCount,
    recentAmbiguousCount,
    ai: state,
    summary,
  });

  const hasAnomalies =
    preview.blockedCount > 0 ||
    preview.zeroOutWarningCount > 0 ||
    recentFailedCount > 0 ||
    recentAmbiguousCount > 0;
  if (!preview.providerEnabled || !preview.stockWritebackEnabled || !hasAnomalies) {
    return answer('off');
  }
  if (!ai.reader) return answer('off');

  const key = `${orgId}\n${language}\n${marketplaceStockAnomalyFactsText(facts)}`;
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
    const result = await ai.reader.marketplaceStockAnomaly(facts);
    if (result.kind === 'none') {
      console.error(`[marketplace-stock-anomaly-ai] brief refused: ${result.code}`);
      remember(null);
      return answer('refused');
    }
    remember(result.text);
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[marketplace-stock-anomaly-ai] brief failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
