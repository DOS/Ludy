// SPDX-License-Identifier: AGPL-3.0-only
// Kernel-side wrapper for Ly's metered, strictly zero-PII Auto-Close Autopilot brief
// (Wave 31-1 / 31-4, Refs #13374, #13377). Runs strictly outside DB transactions under
// the request's withAiScope, guarded by DraftBudget and a bounded 30-min in-memory cache
// keyed by (orgId, legalEntityId, language, factsDigest). Falls back deterministically
// whenever AI is off, busy, over budget, kill-switched, failed, or refused.
import { createHash } from 'node:crypto';
import {
  deterministicCloseAutopilotBriefFallback,
  type CloseAutopilotBriefFacts,
  type CloseAutopilotBriefResponse,
  type InboxReader,
} from '@ludy/agent';
import type {
  CloseAutopilotBriefOut,
  FinanceCloseAutopilotPreviewResult,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CloseAutopilotBriefAi {
  reader: Pick<InboxReader, 'closeAutopilotBrief'> | null;
  budget: DraftBudget;
  kept: Map<string, { value: CloseAutopilotBriefResponse; at: number }>;
}

export const CLOSE_AUTOPILOT_BRIEF_KEEP_MS = 30 * 60 * 1000;
export const CLOSE_AUTOPILOT_BRIEF_KEEP_MAX = 200;

export function closeAutopilotBriefAi(
  reader: CloseAutopilotBriefAi['reader'],
  budget: DraftBudget,
): CloseAutopilotBriefAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Projects a deterministic FinanceCloseAutopilotPreviewResult into strictly zero-PII facts.
 * Aggregate counts, regime, currency, account codes, and decimal totals only.
 */
export function buildCloseAutopilotBriefFacts(
  preview: FinanceCloseAutopilotPreviewResult,
  language: 'vi' | 'en',
): CloseAutopilotBriefFacts {
  return {
    language,
    regime: preview.regime,
    currency: preview.currency,
    month: preview.month,
    periodLocked: preview.periodLocked,
    yearClosed: preview.yearClosed,
    readyToLock: preview.readyToLock,
    totalOpenItems: preview.summary.totalOpenItems,
    totalEstimatedAmount: preview.summary.totalEstimatedAmount,
    actionNeededCount: preview.summary.actionNeededCount,
    blockedCount: preview.summary.blockedCount,
    draftEligibleCount: preview.summary.draftEligibleCount,
    pendingApprovalCount: preview.summary.pendingApprovalCount,
    steps: preview.steps.map((s) => ({
      key: s.key,
      status: s.status,
      count: s.count,
      totalAmount: s.totalAmount,
      accountCodes: s.accountCodes,
    })),
  };
}

function factsDigest(facts: CloseAutopilotBriefFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainCloseAutopilotBrief(
  ai: CloseAutopilotBriefAi,
  orgId: string,
  userId: string,
  preview: FinanceCloseAutopilotPreviewResult,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<CloseAutopilotBriefOut> {
  const facts = buildCloseAutopilotBriefFacts(preview, language);
  const fallback = deterministicCloseAutopilotBriefFallback(facts);

  if (facts.periodLocked || facts.yearClosed) {
    return {
      ai: 'quiet',
      summary: fallback.summary,
      topSteps: [],
      fallback: true,
      tainted: false,
    };
  }

  if (facts.readyToLock && facts.totalOpenItems === 0) {
    return {
      ai: 'quiet',
      summary: fallback.summary,
      topSteps: [],
      fallback: true,
      tainted: false,
    };
  }

  if (!ai.reader) {
    return {
      ai: 'off',
      summary: fallback.summary,
      topSteps: fallback.topSteps,
      fallback: true,
      tainted: false,
    };
  }

  const key = `${orgId}\n${preview.legalEntityId}\n${language}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < CLOSE_AUTOPILOT_BRIEF_KEEP_MS) {
    return hit.value;
  }
  if (hit) ai.kept.delete(key);

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return {
      ai: 'busy',
      summary: fallback.summary,
      topSteps: fallback.topSteps,
      fallback: true,
      tainted: false,
    };
  }

  try {
    const result = await ai.reader.closeAutopilotBrief(facts);
    if (result.ai === 'used') {
      if (ai.kept.size >= CLOSE_AUTOPILOT_BRIEF_KEEP_MAX) {
        const oldest = ai.kept.keys().next().value;
        if (oldest !== undefined) ai.kept.delete(oldest);
      }
      ai.kept.set(key, { value: result, at: now() });
    }
    return result;
  } catch (error: unknown) {
    console.error(
      '[finance-close-autopilot-ai] brief failed',
      error instanceof Error ? error.name : typeof error,
    );
    return {
      ai: 'failed',
      summary: fallback.summary,
      topSteps: fallback.topSteps,
      fallback: true,
      tainted: false,
    };
  } finally {
    ticket.release();
  }
}
