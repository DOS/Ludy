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
  kept: Map<string, { prose: string; at: number; ok: boolean }>;
}

export const VARIANCE_MEMO_AI_KEEP_MS = 30 * 60 * 1000;
export const VARIANCE_MEMO_AI_FAIL_KEEP_MS = 5 * 60 * 1000;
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
  const summaryVi =
    memo.counts.material > 0 || memo.counts.moderate > 0
      ? `Tổng hợp kỳ ${memo.period}: ${memo.counts.aligned} chỉ tiêu khớp, ${memo.counts.material} trọng yếu, ${memo.counts.moderate} trung bình, ${memo.counts.zeroBaseline} gốc 0 và ${memo.counts.missingSource} thiếu nguồn. Cần kế toán rà soát và giải trình trước khi khóa sổ.`
      : `Tổng hợp kỳ ${memo.period}: ${memo.counts.aligned} chỉ tiêu khớp, ${memo.counts.material} trọng yếu, ${memo.counts.moderate} trung bình, ${memo.counts.zeroBaseline} gốc 0 và ${memo.counts.missingSource} thiếu nguồn. Không ghi nhận chênh lệch cần giải trình trọng yếu.`;
  const summaryEn =
    memo.counts.material > 0 || memo.counts.moderate > 0
      ? `Period ${memo.period} summary: ${memo.counts.aligned} aligned, ${memo.counts.material} material, ${memo.counts.moderate} moderate, ${memo.counts.zeroBaseline} zero-baseline, and ${memo.counts.missingSource} missing sources. Accountant review is recommended before closing.`
      : `Period ${memo.period} summary: ${memo.counts.aligned} aligned, ${memo.counts.material} material, ${memo.counts.moderate} moderate, ${memo.counts.zeroBaseline} zero-baseline, and ${memo.counts.missingSource} missing sources. No material variance requires explanation.`;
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
    deterministicSummary: lang === 'en' ? summaryEn : summaryVi,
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

function keepEntry(
  ai: VarianceMemoAi,
  key: string,
  entry: { prose: string; at: number; ok: boolean },
): void {
  ai.kept.delete(key);
  if (ai.kept.size >= VARIANCE_MEMO_AI_KEEP_MAX) {
    const oldest = ai.kept.keys().next().value;
    if (oldest !== undefined) ai.kept.delete(oldest);
  }
  ai.kept.set(key, entry);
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
  const ttl = hit?.ok ? VARIANCE_MEMO_AI_KEEP_MS : VARIANCE_MEMO_AI_FAIL_KEEP_MS;
  if (hit && now() - hit.at < ttl) {
    ai.kept.delete(key);
    ai.kept.set(key, hit);
    return hit.ok
      ? toVarianceMemoOut(memo, hit.prose, 'used', false)
      : toVarianceMemoOut(memo, fallbackProse, 'failed', true);
  }
  if (hit) ai.kept.delete(key);

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return toVarianceMemoOut(memo, fallbackProse, 'busy', true);
  }

  try {
    const result = await ai.reader.draftProse(facts);
    if (result.kind !== 'prose' || !result.prose.trim()) {
      keepEntry(ai, key, { prose: '', at: now(), ok: false });
      return toVarianceMemoOut(memo, fallbackProse, 'failed', true);
    }
    keepEntry(ai, key, { prose: result.prose, at: now(), ok: true });
    return toVarianceMemoOut(memo, result.prose, 'used', false);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      return toVarianceMemoOut(memo, fallbackProse, 'budget', true);
    }
    keepEntry(ai, key, { prose: '', at: now(), ok: false });
    console.error(
      '[finance-close-intelligence] variance memo AI prose failed',
      error instanceof Error ? error.name : typeof error,
    );
    return toVarianceMemoOut(memo, fallbackProse, 'failed', true);
  } finally {
    ticket.release();
  }
}
