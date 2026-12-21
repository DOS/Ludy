// SPDX-License-Identifier: AGPL-3.0-only
// Ly's metered, PII-free CIT Expense Evidence Checklist executive summary on the kernel API side
// (Wave 8A-1, issue #11093).
// Runs strictly outside any DB transaction under the request's withAiScope, guarded by DraftBudget
// and a bounded 30-min in-memory cache keyed by (orgId, legalEntityId, language, factsDigest).
// Sends ONLY aggregate counts by category/status and total CIT exposure VND (ZERO vendor names,
// ZERO MSTs, ZERO invoice numbers, ZERO filenames, ZERO UUIDs); returns a deterministic fallback
// whenever AI is off, kill-switched, busy, out of budget, or refused. Never writes to DB.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  deterministicCitEvidenceSummaryFallback,
  type CitEvidenceSummaryFacts,
  type InboxReader,
} from '@ludy/agent';
import type { CitEvidenceSummaryOut } from '@ludy/kernel-contract';
import type { CitEvidenceChecklistResult } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CitEvidenceSummaryAi {
  reader: Pick<InboxReader, 'citEvidenceSummary'> | null;
  budget: DraftBudget;
  kept: Map<string, { summary: string; at: number }>;
}

export const CIT_EVIDENCE_SUMMARY_KEEP_MS = 30 * 60 * 1000;
export const CIT_EVIDENCE_SUMMARY_KEEP_MAX = 200;

export function citEvidenceSummaryAi(
  reader: CitEvidenceSummaryAi['reader'],
  budget: DraftBudget,
): CitEvidenceSummaryAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Extracts strictly PII-free aggregate counts by category/status and total CIT exposure VND from a
 * deterministic CitEvidenceChecklistResult. Zero vendor names, zero MSTs, zero invoice numbers,
 * zero filenames, and zero UUIDs ever cross this boundary.
 */
export function buildCitEvidenceSummaryFacts(
  month: string,
  checklist: Pick<CitEvidenceChecklistResult, 'summary'>,
  language: 'vi' | 'en',
): CitEvidenceSummaryFacts {
  return {
    month,
    scannedDocumentCount: checklist.summary.scannedDocumentCount,
    flaggedInvoiceCount: checklist.summary.flaggedInvoiceCount,
    completeInvoiceCount: checklist.summary.completeInvoiceCount,
    pendingReviewInvoiceCount: checklist.summary.pendingReviewInvoiceCount,
    waitingClientInvoiceCount: checklist.summary.waitingClientInvoiceCount,
    incompleteInvoiceCount: checklist.summary.incompleteInvoiceCount,
    totalRequiredItems: checklist.summary.totalRequiredItems,
    uploadedItemCount: checklist.summary.uploadedItemCount,
    receivedPendingReviewItemCount: checklist.summary.receivedPendingReviewItemCount,
    waitingClientItemCount: checklist.summary.waitingClientItemCount,
    missingItemCount: checklist.summary.missingItemCount,
    nonCashOverThresholdCount: checklist.summary.byCategory.non_cash_over_threshold,
    fixedAssetOrToolCount: checklist.summary.byCategory.fixed_asset_or_tool,
    servicesConsultingMarketingCount: checklist.summary.byCategory.services_consulting_marketing,
    officeRentIndividualLandlordCount: checklist.summary.byCategory.office_rent_individual_landlord,
    importGoodsCount: checklist.summary.byCategory.import_goods,
    crossPeriodAccrualCount: checklist.summary.byCategory.cross_period_accrual,
    totalCitExposureVnd: checklist.summary.totalCitExposureVnd,
    sourceTruncated: checklist.summary.sourceTruncated,
    language,
  };
}

function factsDigest(facts: CitEvidenceSummaryFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainCitEvidenceSummary(
  ai: CitEvidenceSummaryAi,
  orgId: string,
  legalEntityId: string,
  userId: string,
  month: string,
  checklist: Pick<CitEvidenceChecklistResult, 'summary'>,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<CitEvidenceSummaryOut> {
  const facts = buildCitEvidenceSummaryFacts(month, checklist, language);
  const fallbackSummary = deterministicCitEvidenceSummaryFallback(facts);
  const asFallback = (state: Exclude<CitEvidenceSummaryOut['ai'], 'used'>): CitEvidenceSummaryOut => ({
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
    if (currentNow - hit.at < CIT_EVIDENCE_SUMMARY_KEEP_MS) {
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
    const result = await ai.reader.citEvidenceSummary(facts);
    if (result.kind === 'none') {
      console.error(`[finance-cit-evidence-ai] summary refused: ${result.code}`);
      return asFallback('failed');
    }
    const writeNow = now();
    if (ai.kept.size >= CIT_EVIDENCE_SUMMARY_KEEP_MAX) {
      for (const [k, v] of ai.kept) {
        if (writeNow - v.at >= CIT_EVIDENCE_SUMMARY_KEEP_MS) ai.kept.delete(k);
      }
      if (ai.kept.size >= CIT_EVIDENCE_SUMMARY_KEEP_MAX) {
        const oldest = ai.kept.keys().next().value;
        if (oldest !== undefined) ai.kept.delete(oldest);
      }
    }
    ai.kept.set(key, { summary: result.summary, at: writeNow });
    return { ai: 'used', summary: result.summary, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-cit-evidence-ai] summary failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
