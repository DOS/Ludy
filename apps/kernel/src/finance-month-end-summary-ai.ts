// SPDX-License-Identifier: AGPL-3.0-only
// Ly's 1-page Month-End Executive Brief on the kernel API side (Wave 64b, #7930; Refs #7891).
// Runs outside any DB transaction under the request's withAiScope, guarded by DraftBudget and
// an in-memory cache keyed by (orgId, language, deterministicFactsDigest). Sends ONLY PII-free
// aggregate counts, risk score, ratios, and closed codes; returns a deterministic AI-off fallback
// whenever AI is off, busy, out of budget, or refused.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  deterministicMonthEndSummaryFallback,
  normalizeAgentCurrency,
  type InboxReader,
  type MonthEndChannelCode,
  type MonthEndSummaryFacts,
} from '@ludy/agent';
import type { FinanceMonthEndSummaryOut } from '@ludy/kernel-contract';
import type {
  ManagerialPnlReport,
  TaxFilingLifecycleState,
  TaxRiskAuditReport,
} from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface MonthEndSummaryAiOptions {
  regime?: MonthEndSummaryFacts['regime'] | undefined;
  currency?: string | undefined;
}

export interface MonthEndSummaryAi {
  reader: Pick<InboxReader, 'monthEndSummary'> | null;
  budget: DraftBudget;
  kept: Map<string, { summary: string; topActions: FinanceMonthEndSummaryOut['topActions']; at: number }>;
}

export const MONTH_END_SUMMARY_KEEP_MS = 30 * 60 * 1000;
export const MONTH_END_SUMMARY_KEEP_MAX = 200;

export function monthEndSummaryAi(
  reader: MonthEndSummaryAi['reader'],
  budget: DraftBudget,
): MonthEndSummaryAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Extracts strictly PII-free aggregate facts from deterministic Wave 64a/64b reports.
 * Zero customer/supplier/employee names, tax codes, bank accounts, or voucher memos.
 */
export function buildMonthEndSummaryFacts(
  auditReport: TaxRiskAuditReport,
  pnl: ManagerialPnlReport,
  filingStatus: TaxFilingLifecycleState,
  language: 'vi' | 'en',
  options?: MonthEndSummaryAiOptions,
): MonthEndSummaryFacts {
  const openPairs = auditReport.pairs
    .filter((p) => p.status === 'finding' && p.highestSeverity !== null)
    .map((p) => ({
      code: p.key,
      severity: p.highestSeverity as 'high' | 'medium' | 'low',
      hardBlocker: p.findings.some((f) => f.hardBlocker),
    }));

  const topChannelRow =
    [...pnl.byChannel]
      .filter((c) => c.revenueSharePct !== null)
      .sort((a, b) => Number.parseFloat(b.revenueSharePct ?? '0') - Number.parseFloat(a.revenueSharePct ?? '0'))[0] ??
    null;

  const currency = normalizeAgentCurrency(options?.currency);
  return {
    language,
    regime: options?.regime ?? auditReport.regime,
    ...(currency !== 'VND' ? { currency } : {}),
    riskBand: auditReport.riskBand,
    riskScore: auditReport.score,
    severityCounts: {
      high: auditReport.counts.high,
      medium: auditReport.counts.medium,
      low: auditReport.counts.low,
      hardBlockers: auditReport.counts.hardBlockers,
    },
    openPairs,
    filingStatus,
    pnlSummary: {
      netRevenueChangePct: pnl.comparison?.netRevenueChangePct ?? null,
      grossMarginPct: pnl.summary.grossMarginPct,
      grossMarginDeltaBps: pnl.comparison?.grossMarginDeltaBps ?? null,
      topChannelCode: (topChannelRow?.channel ?? null) as MonthEndChannelCode | null,
      topChannelSharePct: topChannelRow?.revenueSharePct ?? null,
    },
  };
}

function factsDigest(facts: MonthEndSummaryFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainMonthEndSummary(
  ai: MonthEndSummaryAi,
  orgId: string,
  userId: string,
  auditReport: TaxRiskAuditReport,
  pnl: ManagerialPnlReport,
  filingStatus: TaxFilingLifecycleState,
  language: 'vi' | 'en',
  now: () => number = Date.now,
  options?: MonthEndSummaryAiOptions,
): Promise<FinanceMonthEndSummaryOut> {
  const facts = buildMonthEndSummaryFacts(auditReport, pnl, filingStatus, language, options);
  const fallbackResult = deterministicMonthEndSummaryFallback(facts);
  const asFallback = (state: Exclude<FinanceMonthEndSummaryOut['ai'], 'used'>): FinanceMonthEndSummaryOut => ({
    ai: state,
    summary: fallbackResult.summary,
    topActions: fallbackResult.topActions,
    fallback: true,
  });

  if (!ai.reader || facts.riskBand === 'no_data') return asFallback('off');

  const key = `${orgId}\n${language}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < MONTH_END_SUMMARY_KEEP_MS) {
    return { ai: 'used', summary: hit.summary, topActions: hit.topActions, fallback: false };
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.monthEndSummary(facts);
    if (result.kind === 'none') {
      console.error(`[finance-month-end-summary-ai] summary refused: ${result.code}`);
      return asFallback('failed');
    }
    if (ai.kept.size >= MONTH_END_SUMMARY_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { summary: result.summary, topActions: result.topActions, at: now() });
    return { ai: 'used', summary: result.summary, topActions: result.topActions, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-month-end-summary-ai] summary failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
