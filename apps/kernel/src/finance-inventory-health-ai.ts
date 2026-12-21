// SPDX-License-Identifier: AGPL-3.0-only
// Ly's metered, PII-free Inventory Capital Health executive commentary on the kernel API side
// (Wave 8C-1, issue #11094).
// Runs strictly outside any DB transaction under the request's withAiScope, guarded by DraftBudget
// and an org+entity-scoped bounded 30-min in-memory cache keyed by (orgId, legalEntityId, language, factsDigest).
// Sends ONLY aggregate GL/sub-ledger totals, aging bucket totals, DIO days, negative-stock/unpriced/
// unclosed counts, and TT48 TK 2294 readiness flags (ZERO SKU names/codes, ZERO supplier names,
// ZERO document/item/proposal/entity UUIDs).
// Returns a 100% deterministic fallback whenever AI is off, busy, out of budget, or refused. Never writes to DB.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  deterministicInventoryHealthCommentaryFallback,
  type InboxReader,
  type InventoryHealthCommentaryFacts,
} from '@ludy/agent';
import type {
  FinanceInventoryHealthCommentaryOut,
  FinanceInventoryHealthOut,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface InventoryHealthCommentaryAi {
  reader: Pick<InboxReader, 'inventoryHealthCommentary'> | null;
  budget: DraftBudget;
  kept: Map<string, { summary: string; at: number }>;
}

export const INVENTORY_HEALTH_COMMENTARY_KEEP_MS = 30 * 60 * 1000;
export const INVENTORY_HEALTH_COMMENTARY_KEEP_MAX = 200;

export function inventoryHealthCommentaryAi(
  reader: InventoryHealthCommentaryAi['reader'],
  budget: DraftBudget,
): InventoryHealthCommentaryAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Extracts strictly PII-free aggregate GL/sub-ledger totals, aging bucket totals, DIO days,
 * negative-stock/unpriced/unclosed counts, and TT48 TK 2294 readiness flags from a deterministic
 * FinanceInventoryHealthOut workbench. Zero SKU names, zero SKU codes, zero supplier names,
 * and zero document/item/proposal/entity UUIDs cross this boundary.
 */
export function buildInventoryHealthCommentaryFacts(
  workbench: Pick<
    FinanceInventoryHealthOut,
    'period' | 'asOf' | 'gl' | 'aging' | 'cogsHealth' | 'provisionHint' | 'itemsTruncated'
  >,
  language: 'vi' | 'en',
  currency: string = 'VND',
): InventoryHealthCommentaryFacts {
  return {
    period: workbench.period,
    asOf: workbench.asOf,
    periodDays: workbench.gl.periodDays,
    glInventoryGrossVnd: workbench.gl.glInventoryGross,
    glInventoryNetVnd: workbench.gl.glInventoryNet,
    gl156Vnd: workbench.gl.gl156,
    subledger156Vnd: workbench.gl.subledger156Value,
    reconciliationGap156Vnd: workbench.gl.reconciliationGap156,
    glSubledgerMismatch: workbench.gl.glSubledgerMismatch,
    existingProvision2294Vnd: workbench.gl.existingProvision2294,
    negative2294Anomaly: workbench.gl.negative2294Anomaly,
    waitingShortage1381Vnd: workbench.gl.waitingShortage1381,
    periodCogsVnd: workbench.gl.periodCogs,
    dioDays: workbench.gl.dioDays,
    active0To59ValueVnd: workbench.aging.buckets.active_0_59.closingValue,
    slow60To89ValueVnd: workbench.aging.buckets.slow_60_89.closingValue,
    stagnant90To179ValueVnd: workbench.aging.buckets.stagnant_90_179.closingValue,
    dead180PlusValueVnd: workbench.aging.buckets.dead_180_plus.closingValue,
    slowDeadTotalValueVnd: workbench.aging.slowDeadTotalValue,
    stagnantAndDeadValueVnd: workbench.aging.stagnantAndDeadValue,
    stagnant90To179SharePct: workbench.aging.buckets.stagnant_90_179.sharePct,
    dead180PlusSharePct: workbench.aging.buckets.dead_180_plus.sharePct,
    slowDeadSkuCount: workbench.aging.slowDeadTotalCount,
    stagnantAndDeadSkuCount:
      workbench.aging.buckets.stagnant_90_179.skuCount +
      workbench.aging.buckets.dead_180_plus.skuCount,
    neverSoldSkuCount: workbench.aging.neverSoldCount,
    negativeStockSkuCount: workbench.cogsHealth.negativeStockCount,
    estimatedUnderstatedCogsVnd: workbench.cogsHealth.totalEstimatedUnderstatedCogsVnd,
    unpricedSkuCount: workbench.cogsHealth.unpricedCount,
    unclosedMonthCount: workbench.cogsHealth.unclosedMonths.length,
    unpostedProvisionalCogsVnd: workbench.cogsHealth.unpostedProvisionalCogsVnd,
    cogsHealthStatus: workbench.cogsHealth.status,
    provisionReadyForProposal: workbench.provisionHint.prerequisites.readyForProposal,
    hasPendingProvisionProposal: workbench.provisionHint.pendingProposalId !== null,
    itemsTruncated: workbench.itemsTruncated,
    ...(currency !== 'VND' ? { currency } : {}),
    language,
  };
}

function factsDigest(facts: InventoryHealthCommentaryFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainInventoryHealth(
  ai: InventoryHealthCommentaryAi,
  orgId: string,
  userId: string,
  workbench: Pick<
    FinanceInventoryHealthOut,
    | 'legalEntityId'
    | 'period'
    | 'asOf'
    | 'gl'
    | 'aging'
    | 'cogsHealth'
    | 'provisionHint'
    | 'itemsTruncated'
  >,
  language: 'vi' | 'en',
  now: () => number = Date.now,
  currency: string = 'VND',
): Promise<FinanceInventoryHealthCommentaryOut> {
  const facts = buildInventoryHealthCommentaryFacts(workbench, language, currency);
  const fallbackSummary = deterministicInventoryHealthCommentaryFallback(facts);
  const asFallback = (
    state: Exclude<FinanceInventoryHealthCommentaryOut['ai'], 'used'>,
  ): FinanceInventoryHealthCommentaryOut => ({
    ai: state,
    summary: fallbackSummary,
    fallback: true,
  });

  if (!ai.reader) return asFallback('off');

  const key = `${orgId}\n${workbench.legalEntityId}\n${language}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < INVENTORY_HEALTH_COMMENTARY_KEEP_MS) {
    return { ai: 'used', summary: hit.summary, fallback: false };
  }
  if (hit) ai.kept.delete(key);

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.inventoryHealthCommentary(facts);
    if (result.kind === 'none') {
      console.error(`[finance-inventory-health-ai] commentary refused: ${result.code}`);
      return asFallback('failed');
    }
    if (ai.kept.size >= INVENTORY_HEALTH_COMMENTARY_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { summary: result.summary, at: now() });
    return { ai: 'used', summary: result.summary, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-inventory-health-ai] commentary failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
