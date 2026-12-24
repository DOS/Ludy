// SPDX-License-Identifier: AGPL-3.0-only
// Ly's metered, PII-free Comparative Financial Statement Variance commentary on the kernel API side
// (Wave 7C-1A, issue #10958, parent #10813).
// Runs strictly outside any DB transaction under the request's withAiScope, guarded by DraftBudget
// and a bounded 30-min in-memory cache keyed by (orgId, legalEntityId, language, factsDigest).
// Sends ONLY aggregated statement line codes, numeric deltaVnd / deltaPct, and period labels
// (ZERO counterparty names, ZERO MSTs, ZERO voucher descriptions, ZERO entity names/IDs);
// returns a 100% deterministic fallback whenever AI is off, kill-switched, busy, capped, quiet, or refused.
// Never writes to DB.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  STATEMENT_VARIANCE_MAX_MOVERS,
  deterministicStatementVarianceFallback,
  type InboxReader,
  type StatementVarianceCommentaryFacts,
} from '@ludy/agent';
import {
  isAccountingRegime,
  type AccountingRegime,
  type StatementVarianceCommentaryOut,
} from '@ludy/kernel-contract';
import type { FinancialStatements } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface StatementVarianceAi {
  reader: Pick<InboxReader, 'statementVarianceCommentary'> | null;
  budget: DraftBudget;
  kept: Map<string, { headline: string; highlights: string[]; at: number }>;
}

export const STATEMENT_VARIANCE_KEEP_MS = 30 * 60 * 1000;
export const STATEMENT_VARIANCE_KEEP_MAX = 200;

export function statementVarianceAi(
  reader: StatementVarianceAi['reader'],
  budget: DraftBudget,
): StatementVarianceAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Extracts strictly PII-free aggregated statement line codes, numeric variances, and period labels
 * from a FinancialStatements read. Zero counterparty names, zero MSTs, zero voucher descriptions,
 * and zero entity names or UUIDs ever cross this boundary.
 */
export function buildStatementVarianceCommentaryFacts(
  statements: Pick<FinancialStatements, 'period' | 'regime' | 'b01' | 'comparison' | 'variance'> &
    Partial<Pick<FinancialStatements, 'currency' | 'international'>>,
  language: 'vi' | 'en',
  currency?: string,
): StatementVarianceCommentaryFacts {
  const b02Basis = statements.variance?.topMovers.b02Basis ?? null;
  const compareB02Period =
    b02Basis === 'previous'
      ? (statements.comparison.previous?.period ?? null)
      : b02Basis === 'lastYear'
        ? (statements.comparison.lastYear?.period ?? null)
        : null;
  const compareB01AsOf = statements.comparison.startOfYear?.asOf ?? null;
  const movers = (statements.variance?.topMovers.combined ?? [])
    .slice(0, STATEMENT_VARIANCE_MAX_MOVERS)
    .map((m) => ({
      statement: m.statement,
      lineCode: m.code,
      direction: m.direction,
      deltaVnd: m.deltaVnd,
      deltaPct: m.deltaPct,
    }));

  const resolvedRegime: AccountingRegime =
    statements.international?.regime ??
    (statements.regime && isAccountingRegime(statements.regime) ? statements.regime : 'tt133');
  const resolvedCurrency = (currency ?? statements.international?.currency ?? statements.currency ?? 'VND')
    .trim()
    .toUpperCase() || 'VND';

  return {
    period: statements.period.period,
    compareB02Period,
    compareB01AsOf,
    regime: resolvedRegime,
    b01Balanced: statements.international?.balanceSheet.balanced ?? statements.b01.balanced,
    movers,
    ...(resolvedCurrency !== 'VND' ? { currency: resolvedCurrency } : {}),
    language,
  };
}

function factsDigest(facts: StatementVarianceCommentaryFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainStatementVariance(
  ai: StatementVarianceAi,
  orgId: string,
  legalEntityId: string,
  userId: string,
  statements: Pick<FinancialStatements, 'legalEntityId' | 'period' | 'regime' | 'b01' | 'comparison' | 'variance'> &
    Partial<Pick<FinancialStatements, 'currency' | 'international'>>,
  language: 'vi' | 'en',
  now: () => number = Date.now,
  currency?: string,
): Promise<StatementVarianceCommentaryOut> {
  const facts = buildStatementVarianceCommentaryFacts(statements, language, currency);
  const fallback = deterministicStatementVarianceFallback(facts);
  const asFallback = (state: Exclude<StatementVarianceCommentaryOut['ai'], 'used'>): StatementVarianceCommentaryOut => ({
    ai: state,
    headline: fallback.headline,
    highlights: fallback.highlights,
    fallback: true,
  });

  if (!ai.reader) return asFallback('off');
  if (facts.movers.length === 0) return asFallback('quiet');

  const entityScope = statements.legalEntityId ?? legalEntityId;
  const key = `${orgId}\n${entityScope}\n${language}\n${factsDigest(facts)}`;
  const currentNow = now();
  const hit = ai.kept.get(key);
  if (hit) {
    if (currentNow - hit.at < STATEMENT_VARIANCE_KEEP_MS) {
      // Refresh Map order on hit for LRU eviction while preserving original TTL timestamp.
      ai.kept.delete(key);
      ai.kept.set(key, hit);
      return { ai: 'used', headline: hit.headline, highlights: hit.highlights, fallback: false };
    }
    ai.kept.delete(key);
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.statementVarianceCommentary(facts);
    if (result.kind === 'none') {
      console.error(`[finance-statement-variance-ai] commentary refused: ${result.code}`);
      return asFallback('failed');
    }
    const writeNow = now();
    if (ai.kept.size >= STATEMENT_VARIANCE_KEEP_MAX) {
      // Purge expired entries first before evicting the least-recently-used live entry.
      for (const [k, v] of ai.kept) {
        if (writeNow - v.at >= STATEMENT_VARIANCE_KEEP_MS) ai.kept.delete(k);
      }
      if (ai.kept.size >= STATEMENT_VARIANCE_KEEP_MAX) {
        const oldest = ai.kept.keys().next().value;
        if (oldest !== undefined) ai.kept.delete(oldest);
      }
    }
    ai.kept.set(key, { headline: result.headline, highlights: result.highlights, at: writeNow });
    return { ai: 'used', headline: result.headline, highlights: result.highlights, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-statement-variance-ai] commentary failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
