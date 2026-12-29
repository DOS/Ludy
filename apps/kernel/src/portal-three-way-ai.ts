// SPDX-License-Identifier: AGPL-3.0-only
// Kernel-side wrapper for Ly's metered, strictly zero-PII 3-way reconciliation discrepancy brief
// (Wave 36-2, #13684). Runs strictly outside DB transactions under the request's withAiScope,
// guarded by DraftBudget and a bounded 30-min in-memory cache keyed by
// (orgId, legalEntityKey, direction, period, graceDays, language, factsDigest).
// Callers pass a reader already gated by withKillSwitchOff, and this wrapper checks !ai.reader
// BEFORE consulting the cache so an engaged kill switch never serves cached AI prose.
import { createHash } from 'node:crypto';
import {
  deterministicPortalThreeWayBriefFallback,
  type InboxReader,
  type PortalThreeWayBriefFacts,
  type PortalThreeWayBriefResponse,
} from '@ludy/agent';
import type {
  PortalThreeWayBriefOut,
  PortalThreeWayReconciliation,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface PortalThreeWayBriefAi {
  reader: Pick<InboxReader, 'portalThreeWayBrief'> | null;
  budget: DraftBudget;
  kept: Map<string, { value: PortalThreeWayBriefResponse; at: number }>;
}

export const PORTAL_THREE_WAY_BRIEF_KEEP_MS = 30 * 60 * 1000;
export const PORTAL_THREE_WAY_BRIEF_KEEP_MAX = 200;

export function portalThreeWayBriefAi(
  reader: PortalThreeWayBriefAi['reader'],
  budget: DraftBudget,
): PortalThreeWayBriefAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Projects a deterministic PortalThreeWayReconciliation into strictly zero-PII facts.
 * Bucket counts, period, direction, and grace window ONLY: zero items, names, MSTs, emails,
 * invoice numbers, bank descriptions, or monetary amounts.
 */
export function buildPortalThreeWayBriefFacts(
  reconciliation: PortalThreeWayReconciliation,
  language: 'vi' | 'en',
): PortalThreeWayBriefFacts {
  return {
    language,
    direction: reconciliation.direction,
    period: reconciliation.period.period,
    graceDays: reconciliation.graceDays,
    hasLists: reconciliation.lists.some((l) => l.status === 'done'),
    totalItems: reconciliation.summary.totalItems,
    matched3way: reconciliation.summary.matched3way,
    missingInBooks: reconciliation.summary.missingInBooks,
    missingInCqt: reconciliation.summary.missingInCqt,
    amountMismatch: reconciliation.summary.amountMismatch,
    unpaidOrUnmatchedBank: reconciliation.summary.unpaidOrUnmatchedBank,
    unmatchedBankLines: reconciliation.summary.unmatchedBankLines,
  };
}

function factsDigest(facts: PortalThreeWayBriefFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainPortalThreeWayBrief(
  ai: PortalThreeWayBriefAi,
  orgId: string,
  userId: string,
  reconciliation: PortalThreeWayReconciliation,
  legalEntityId: string | null,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<PortalThreeWayBriefOut> {
  const facts = buildPortalThreeWayBriefFacts(reconciliation, language);
  const fallback = deterministicPortalThreeWayBriefFallback(facts);

  if (!facts.hasLists || fallback.severity === 'clean') {
    return {
      ai: 'quiet',
      severity: fallback.severity,
      summary: fallback.summary,
      buckets: fallback.buckets,
      fallback: true,
      tainted: false,
    };
  }

  // CRITICAL: check ai.reader (which reflects both AI-off and kill-switch) BEFORE reading cache.
  if (!ai.reader) {
    return {
      ai: 'off',
      severity: fallback.severity,
      summary: fallback.summary,
      buckets: fallback.buckets,
      fallback: true,
      tainted: false,
    };
  }

  const key = `${orgId}\n${legalEntityId ?? 'default'}\n${facts.direction}\n${facts.period}\n${facts.graceDays}\n${language}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < PORTAL_THREE_WAY_BRIEF_KEEP_MS) {
    return hit.value;
  }
  if (hit) ai.kept.delete(key);

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return {
      ai: 'busy',
      severity: fallback.severity,
      summary: fallback.summary,
      buckets: fallback.buckets,
      fallback: true,
      tainted: false,
    };
  }

  try {
    const result = await ai.reader.portalThreeWayBrief(facts);
    if (result.ai === 'used') {
      if (ai.kept.size >= PORTAL_THREE_WAY_BRIEF_KEEP_MAX) {
        const oldest = ai.kept.keys().next().value;
        if (oldest !== undefined) ai.kept.delete(oldest);
      }
      ai.kept.set(key, { value: result, at: now() });
    }
    return result;
  } catch (error: unknown) {
    console.error(
      '[portal-three-way-ai] brief failed',
      error instanceof Error ? error.name : typeof error,
    );
    return {
      ai: 'failed',
      severity: fallback.severity,
      summary: fallback.summary,
      buckets: fallback.buckets,
      fallback: true,
      tainted: false,
    };
  } finally {
    ticket.release();
  }
}
