// SPDX-License-Identifier: AGPL-3.0-only
// Ly's metered, PII-free Supplier Risk & 5M Split-Invoice executive summary on the kernel API side
// (Wave 7A-1A, issue #10814).
// Runs strictly outside any DB transaction under the request's withAiScope, guarded by DraftBudget
// and a bounded 30-min in-memory cache keyed by (orgId, legalEntityId, language, factsDigest).
// Sends ONLY aggregate finding counts and total VAT/CIT exposure VND (ZERO vendor names, ZERO MSTs,
// ZERO raw invoice descriptions, ZERO document/party IDs); returns a deterministic fallback whenever
// AI is off, busy, out of budget, or refused. Never writes to DB.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  deterministicSupplierRiskSummaryFallback,
  type InboxReader,
  type SupplierRiskSummaryFacts,
} from '@ludy/agent';
import type { SupplierRiskSummaryOut } from '@ludy/kernel-contract';
import type { SupplierRiskScanResult } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface SupplierRiskSummaryAi {
  reader: Pick<InboxReader, 'supplierRiskSummary'> | null;
  budget: DraftBudget;
  kept: Map<string, { summary: string; at: number }>;
}

export const SUPPLIER_RISK_SUMMARY_KEEP_MS = 30 * 60 * 1000;
export const SUPPLIER_RISK_SUMMARY_KEEP_MAX = 200;

export function supplierRiskSummaryAi(
  reader: SupplierRiskSummaryAi['reader'],
  budget: DraftBudget,
): SupplierRiskSummaryAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Extracts strictly PII-free aggregate finding counts and total VAT/CIT exposure VND from a
 * deterministic SupplierRiskScanResult. Zero vendor names, zero MSTs, zero raw descriptions,
 * and zero document/party IDs ever cross this boundary.
 */
export function buildSupplierRiskSummaryFacts(
  month: string,
  scan: Pick<SupplierRiskScanResult, 'summary'>,
  language: 'vi' | 'en',
): SupplierRiskSummaryFacts {
  return {
    month,
    totalFindings: scan.summary.totalFindings,
    highCount: scan.summary.highCount,
    mediumCount: scan.summary.mediumCount,
    lowCount: scan.summary.lowCount,
    split5mCount: scan.summary.byCode.split_5m_cluster,
    roundServiceCount: scan.summary.byCode.round_service_undocumented,
    deferredOverdueCount: scan.summary.byCode.deferred_5m_overdue_or_no_contract,
    riskyMstCount: scan.summary.byCode.risky_seller_mst,
    affectedDocumentCount: scan.summary.affectedDocumentCount,
    totalVatExposureVnd: scan.summary.totalVatExposure,
    totalCitExposureVnd: scan.summary.totalCitExposure,
    totalExposureVnd: scan.summary.totalExposure,
    truncated: scan.summary.truncated,
    language,
  };
}

function factsDigest(facts: SupplierRiskSummaryFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainSupplierRiskSummary(
  ai: SupplierRiskSummaryAi,
  orgId: string,
  legalEntityId: string,
  userId: string,
  month: string,
  scan: Pick<SupplierRiskScanResult, 'summary'>,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<SupplierRiskSummaryOut> {
  const facts = buildSupplierRiskSummaryFacts(month, scan, language);
  const fallbackSummary = deterministicSupplierRiskSummaryFallback(facts);
  const asFallback = (state: Exclude<SupplierRiskSummaryOut['ai'], 'used'>): SupplierRiskSummaryOut => ({
    ai: state,
    summary: fallbackSummary,
    fallback: true,
  });

  if (!ai.reader) return asFallback('off');

  const entityScope = legalEntityId.trim().toLowerCase() || 'default';
  const key = `${orgId}\n${entityScope}\n${language}\n${factsDigest(facts)}`;
  const currentNow = now();
  const hit = ai.kept.get(key);
  if (hit) {
    if (currentNow - hit.at < SUPPLIER_RISK_SUMMARY_KEEP_MS) {
      // Refresh Map order on hit for LRU eviction while preserving original TTL timestamp.
      ai.kept.delete(key);
      ai.kept.set(key, hit);
      return { ai: 'used', summary: hit.summary, fallback: false };
    }
    ai.kept.delete(key);
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.supplierRiskSummary(facts);
    if (result.kind === 'none') {
      console.error(`[finance-supplier-risk-ai] summary refused: ${result.code}`);
      return asFallback('failed');
    }
    const writeNow = now();
    if (ai.kept.size >= SUPPLIER_RISK_SUMMARY_KEEP_MAX) {
      for (const [k, v] of ai.kept) {
        if (writeNow - v.at >= SUPPLIER_RISK_SUMMARY_KEEP_MS) ai.kept.delete(k);
      }
      if (ai.kept.size >= SUPPLIER_RISK_SUMMARY_KEEP_MAX) {
        const oldest = ai.kept.keys().next().value;
        if (oldest !== undefined) ai.kept.delete(oldest);
      }
    }
    ai.kept.set(key, { summary: result.summary, at: writeNow });
    return { ai: 'used', summary: result.summary, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-supplier-risk-ai] summary failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
