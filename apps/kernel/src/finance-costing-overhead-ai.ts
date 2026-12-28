// SPDX-License-Identifier: AGPL-3.0-only
// Kernel-side wrapper for Ly's metered, strictly zero-PII overhead allocation commentary
// (Wave 30-3, #13358). Runs strictly outside DB transactions under the request's withAiScope,
// guarded by DraftBudget and a bounded 30-min in-memory cache keyed by (orgId, legalEntityId,
// language, factsDigest). Every response marks tainted: true with an explicit disclaimer.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  COSTING_ALLOCATION_DISCLAIMER_EN,
  COSTING_ALLOCATION_DISCLAIMER_VI,
  deterministicCostingAllocationNoteFallback,
  type CostingAllocationNoteFacts,
  type InboxReader,
} from '@ludy/agent';
import type { CostingOverheadNoteOut, CostingOverheadPreviewOut } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CostingOverheadNoteAi {
  reader: Pick<InboxReader, 'costingAllocationNote'> | null;
  budget: DraftBudget;
  kept: Map<string, { note: string; at: number }>;
}

export const COSTING_OVERHEAD_NOTE_KEEP_MS = 30 * 60 * 1000;
export const COSTING_OVERHEAD_NOTE_KEEP_MAX = 200;

export function costingOverheadNoteAi(
  reader: CostingOverheadNoteAi['reader'],
  budget: DraftBudget,
): CostingOverheadNoteAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Projects a deterministic CostingOverheadPreviewOut into strictly anonymized, zero-PII facts.
 * Zero project codes, zero project names, zero client/party names, and zero UUIDs cross this boundary.
 */
export function buildCostingAllocationNoteFacts(
  preview: Pick<
    CostingOverheadPreviewOut,
    'month' | 'method' | 'regime' | 'currency' | 'totalOverhead' | 'sourceAccounts' | 'allocations'
  >,
  language: 'vi' | 'en',
): CostingAllocationNoteFacts {
  const sorted = [...preview.allocations].sort((a, b) => {
    const pctCmp = new Decimal(b.weightPct).comparedTo(new Decimal(a.weightPct));
    if (pctCmp !== 0) return pctCmp;
    return new Decimal(b.totalAllocated).comparedTo(new Decimal(a.totalAllocated));
  });
  const top = sorted[0]!;
  const second = sorted[1] ?? null;
  const min = sorted[sorted.length - 1]!;
  const spread = new Decimal(top.weightPct)
    .minus(new Decimal(min.weightPct))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);

  return {
    month: preview.month,
    method: preview.method,
    regime: preview.regime,
    currency: preview.currency,
    totalOverhead: preview.totalOverhead,
    poolAccountCount: preview.sourceAccounts.length,
    targetCount: preview.allocations.length,
    topWeightPct: top.weightPct,
    topAllocatedAmount: top.totalAllocated,
    secondWeightPct: second ? second.weightPct : null,
    minWeightPct: min.weightPct,
    minAllocatedAmount: min.totalAllocated,
    weightSpreadPct: spread,
    language,
  };
}

function factsDigest(facts: CostingAllocationNoteFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainCostingOverhead(
  ai: CostingOverheadNoteAi,
  orgId: string,
  userId: string,
  preview: CostingOverheadPreviewOut,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<CostingOverheadNoteOut> {
  const facts = buildCostingAllocationNoteFacts(preview, language);
  const fallbackNote = deterministicCostingAllocationNoteFallback(facts);
  const disclaimer =
    language === 'en' ? COSTING_ALLOCATION_DISCLAIMER_EN : COSTING_ALLOCATION_DISCLAIMER_VI;
  const asFallback = (
    state: Exclude<CostingOverheadNoteOut['ai'], 'used'>,
  ): CostingOverheadNoteOut => ({
    ai: state,
    note: fallbackNote,
    fallback: true,
    tainted: true,
    disclaimer,
  });

  if (!ai.reader) return asFallback('off');

  const key = `${orgId}\n${preview.legalEntityId}\n${language}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < COSTING_OVERHEAD_NOTE_KEEP_MS) {
    return { ai: 'used', note: hit.note, fallback: false, tainted: true, disclaimer };
  }
  if (hit) ai.kept.delete(key);

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.costingAllocationNote(facts);
    if (result.kind === 'none') {
      console.error(`[finance-costing-overhead-ai] note refused: ${result.code}`);
      return asFallback('failed');
    }
    if (ai.kept.size >= COSTING_OVERHEAD_NOTE_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { note: result.note, at: now() });
    return { ai: 'used', note: result.note, fallback: false, tainted: true, disclaimer };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-costing-overhead-ai] note failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
