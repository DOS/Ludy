// SPDX-License-Identifier: AGPL-3.0-only
// Ly's metered, PII-free Working Capital (DSO/DPO), AR/AP Aging & Concentration executive
// commentary on the kernel API side (Wave 7C-2A, issue #10960).
// Runs strictly outside any DB transaction under the request's withAiScope, guarded by DraftBudget
// and an org+entity-scoped bounded 30-min in-memory cache keyed by (orgId, legalEntityId, language, factsDigest).
// Sends ONLY aggregate aging buckets, DSO/DPO/gap days, Top-3 concentration percentages, and
// watchlist aggregate count/VND (ZERO party names, ZERO MSTs, ZERO contact details, ZERO party/document IDs).
// Returns a 100% deterministic fallback whenever AI is off, busy, out of budget, or refused. Never writes to DB.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  deterministicWorkingCapitalCommentaryFallback,
  type InboxReader,
  type WorkingCapitalCommentaryFacts,
} from '@ludy/agent';
import type { FinanceWorkingCapitalCommentaryOut } from '@ludy/kernel-contract';
import type { WorkingCapitalWorkbench } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface WorkingCapitalCommentaryAi {
  reader: Pick<InboxReader, 'workingCapitalCommentary'> | null;
  budget: DraftBudget;
  kept: Map<string, { summary: string; at: number }>;
}

export const WORKING_CAPITAL_COMMENTARY_KEEP_MS = 30 * 60 * 1000;
export const WORKING_CAPITAL_COMMENTARY_KEEP_MAX = 200;

export function workingCapitalCommentaryAi(
  reader: WorkingCapitalCommentaryAi['reader'],
  budget: DraftBudget,
): WorkingCapitalCommentaryAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Extracts strictly PII-free aggregate aging buckets, DSO/DPO/gap days, Top-3 concentration
 * percentages, and watchlist aggregate count/VND from a deterministic WorkingCapitalWorkbench.
 * Zero party names, zero MSTs, zero contact details, and zero party/document IDs cross this boundary.
 */
export function buildWorkingCapitalCommentaryFacts(
  workbench: Pick<
    WorkingCapitalWorkbench,
    | 'period'
    | 'asOf'
    | 'arAging'
    | 'apAging'
    | 'ratios'
    | 'concentration'
    | 'watchlistSummary'
    | 'truncated'
  >,
  language: 'vi' | 'en',
  currency: string = 'VND',
): WorkingCapitalCommentaryFacts {
  return {
    period: workbench.period,
    asOf: workbench.asOf,
    periodDays: workbench.ratios.periodDays,
    arTotalOpenVnd: workbench.arAging.totalOpen,
    arNotDueVnd: workbench.arAging.buckets.not_due,
    arOverdue1To30Vnd: workbench.arAging.buckets.overdue_1_30,
    arOverdue31To60Vnd: workbench.arAging.buckets.overdue_31_60,
    arOverdue61To90Vnd: workbench.arAging.buckets.overdue_61_90,
    arOverdueOver90Vnd: workbench.arAging.buckets.overdue_over_90,
    arOverdueTotalVnd: workbench.arAging.overdueTotal,
    arOverdueSharePct: workbench.arAging.overdueSharePct,
    apTotalOpenVnd: workbench.apAging.totalOpen,
    apNotDueVnd: workbench.apAging.buckets.not_due,
    apOverdue1To30Vnd: workbench.apAging.buckets.overdue_1_30,
    apOverdue31To60Vnd: workbench.apAging.buckets.overdue_31_60,
    apOverdue61To90Vnd: workbench.apAging.buckets.overdue_61_90,
    apOverdueOver90Vnd: workbench.apAging.buckets.overdue_over_90,
    apOverdueTotalVnd: workbench.apAging.overdueTotal,
    apOverdueSharePct: workbench.apAging.overdueSharePct,
    dsoDays: workbench.ratios.dsoDays,
    dpoDays: workbench.ratios.dpoDays,
    netWorkingCapitalGapDays: workbench.ratios.netWorkingCapitalGapDays,
    customerArTop1SharePct: workbench.concentration.customerAr.top1SharePct,
    customerArTop3SharePct: workbench.concentration.customerAr.top3SharePct,
    customerArHighConcentration: workbench.concentration.customerAr.highConcentration,
    customerRevenueTop1SharePct: workbench.concentration.customerRevenue.top1SharePct,
    customerRevenueTop3SharePct: workbench.concentration.customerRevenue.top3SharePct,
    customerRevenueHighConcentration: workbench.concentration.customerRevenue.highConcentration,
    supplierApTop1SharePct: workbench.concentration.supplierAp.top1SharePct,
    supplierApTop3SharePct: workbench.concentration.supplierAp.top3SharePct,
    supplierApHighConcentration: workbench.concentration.supplierAp.highConcentration,
    watchlistCount: workbench.watchlistSummary.totalCount,
    watchlistCriticalCount: workbench.watchlistSummary.criticalCount,
    watchlistMarginPressureCount: workbench.watchlistSummary.marginPressureCount,
    watchlistOverdueVnd: workbench.watchlistSummary.totalOverdueVnd,
    truncated: workbench.truncated,
    ...(currency !== 'VND' ? { currency } : {}),
    language,
  };
}

function factsDigest(facts: WorkingCapitalCommentaryFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainWorkingCapital(
  ai: WorkingCapitalCommentaryAi,
  orgId: string,
  userId: string,
  workbench: Pick<
    WorkingCapitalWorkbench,
    | 'legalEntityId'
    | 'period'
    | 'asOf'
    | 'arAging'
    | 'apAging'
    | 'ratios'
    | 'concentration'
    | 'watchlistSummary'
    | 'truncated'
  >,
  language: 'vi' | 'en',
  now: () => number = Date.now,
  currency: string = 'VND',
): Promise<FinanceWorkingCapitalCommentaryOut> {
  const facts = buildWorkingCapitalCommentaryFacts(workbench, language, currency);
  const fallbackSummary = deterministicWorkingCapitalCommentaryFallback(facts);
  const asFallback = (
    state: Exclude<FinanceWorkingCapitalCommentaryOut['ai'], 'used'>,
  ): FinanceWorkingCapitalCommentaryOut => ({
    ai: state,
    summary: fallbackSummary,
    fallback: true,
  });

  if (!ai.reader) return asFallback('off');

  const key = `${orgId}\n${workbench.legalEntityId}\n${language}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < WORKING_CAPITAL_COMMENTARY_KEEP_MS) {
    return { ai: 'used', summary: hit.summary, fallback: false };
  }
  if (hit) ai.kept.delete(key);

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.workingCapitalCommentary(facts);
    if (result.kind === 'none') {
      console.error(`[finance-working-capital-ai] commentary refused: ${result.code}`);
      return asFallback('failed');
    }
    if (ai.kept.size >= WORKING_CAPITAL_COMMENTARY_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { summary: result.summary, at: now() });
    return { ai: 'used', summary: result.summary, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-working-capital-ai] commentary failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
