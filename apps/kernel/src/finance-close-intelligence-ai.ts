// SPDX-License-Identifier: AGPL-3.0-only
// Kernel-side adapter for Wave 39-3 variance explanation memo AI prose helper (Refs #13831).
// Mirrors finance-cfo-dossier.ts: DraftBudget concurrency guard, LRU cache, kill-switch enforced
// in rpc.ts BEFORE cache lookup, and 100% deterministic fallback on AI off/busy/budget/refusal.
import {
  AiBudgetExhaustedError,
  deterministicVarianceMemoDraftFallback,
  type VarianceMemoDraftFacts,
  type VarianceMemoDraftResult,
} from '@ludy/agent';
import type { VarianceMemoOut } from '@ludy/kernel-contract';
import type { VarianceMemoResult } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface VarianceMemoAi {
  reader: {
    draftProse: (facts: VarianceMemoDraftFacts) => Promise<VarianceMemoDraftResult>;
  } | null;
  budget: DraftBudget;
  kept: Map<string, { prose: string; at: number }>;
}

export const VARIANCE_MEMO_AI_KEEP_MS = 30 * 60 * 1000;
export const VARIANCE_MEMO_AI_KEEP_MAX = 200;

export function varianceMemoAi(
  reader: VarianceMemoAi['reader'],
  budget: DraftBudget,
): VarianceMemoAi {
  return { reader, budget, kept: new Map() };
}

export function varianceMemoAiCacheKey(
  orgId: string,
  memo: Pick<VarianceMemoResult, 'legalEntityId' | 'period' | 'payloadSha256'>,
  lang: 'vi' | 'en',
): string {
  return `${orgId}\n${memo.legalEntityId}\n${memo.period}\n${lang}\n${memo.payloadSha256}`;
}

export function buildVarianceMemoDraftFacts(
  memo: VarianceMemoResult,
  lang: 'vi' | 'en',
): VarianceMemoDraftFacts {
  return {
    period: memo.period,
    currency: memo.currency,
    language: lang,
    hasData: memo.hasData,
    materialCount: memo.counts.material,
    moderateCount: memo.counts.moderate,
    alignedCount: memo.counts.aligned,
    zeroBaselineCount: memo.counts.zeroBaseline,
    missingSourceCount: memo.counts.missingSource,
    deterministicHeadline: lang === 'en' ? memo.headlineEn : memo.headlineVi,
    deterministicSummary: lang === 'en' ? memo.summaryEn : memo.summaryVi,
    allowedNumericTokens: memo.allowedNumericTokens,
  };
}

function toVarianceMemoOut(
  memo: VarianceMemoResult,
  aiProse: string | null,
  aiState: VarianceMemoOut['aiState'],
  aiFallback: boolean,
): VarianceMemoOut {
  const { allowedNumericTokens: _unused, ...rest } = memo;
  return {
    ...rest,
    items: [...rest.items],
    taxGlItems: [...rest.taxGlItems],
    fluxItems: [...rest.fluxItems],
    missingSources: [...rest.missingSources],
    aiProse,
    aiState,
    aiFallback,
  };
}

export async function enrichVarianceMemoWithAi(
  ai: VarianceMemoAi,
  orgId: string,
  userId: string,
  memo: VarianceMemoResult,
  includeAiDraft: boolean,
  lang: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<VarianceMemoOut> {
  if (!includeAiDraft || !memo.hasData) {
    return toVarianceMemoOut(memo, null, 'skipped', true);
  }

  const facts = buildVarianceMemoDraftFacts(memo, lang);
  const fallbackProse = deterministicVarianceMemoDraftFallback(facts);

  if (!ai.reader) {
    return toVarianceMemoOut(memo, fallbackProse, 'off', true);
  }

  const key = varianceMemoAiCacheKey(orgId, memo, lang);
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < VARIANCE_MEMO_AI_KEEP_MS) {
    ai.kept.delete(key);
    ai.kept.set(key, hit);
    return toVarianceMemoOut(memo, hit.prose, 'used', false);
  }
  if (hit) ai.kept.delete(key);

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return toVarianceMemoOut(memo, fallbackProse, 'busy', true);
  }

  try {
    const result = await ai.reader.draftProse(facts);
    if (result.kind !== 'prose' || !result.prose.trim()) {
      return toVarianceMemoOut(memo, fallbackProse, 'failed', true);
    }
    if (ai.kept.size >= VARIANCE_MEMO_AI_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { prose: result.prose, at: now() });
    return toVarianceMemoOut(memo, result.prose, 'used', false);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      return toVarianceMemoOut(memo, fallbackProse, 'budget', true);
    }
    console.error(
      '[finance-close-intelligence] variance memo AI prose failed',
      error instanceof Error ? error.name : typeof error,
    );
    return toVarianceMemoOut(memo, fallbackProse, 'failed', true);
  } finally {
    ticket.release();
  }
}
