// SPDX-License-Identifier: AGPL-3.0-only
// Ly coworker in-screen FCT classification assist on the kernel API side (FCT-2, issue #8574).
// Runs outside any DB transaction under the request's withAiScope, guarded by DraftBudget and a 30-min
// in-memory cache keyed by (orgId, legalEntityId, language, sha256(facts)). Sends ONLY PII-free structured
// candidate facts (row index, currency, VN tax-code presence, closed vendor hint) and returns deterministic
// Circular 103 fallback whenever AI is off, busy, out of budget, or refused. Never writes to DB or ledger.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  FCT_CLASSIFY_MAX_CANDIDATES,
  classifyFctVendorHint,
  deterministicFctClassifyFallback,
  type FctClassifyFacts,
  type FctClassifySuggestion,
  type InboxReader,
} from '@ludy/agent';
import type {
  FctCandidateDocumentContract,
  FctSuggestResult,
  FctSuggestionItem,
} from '@ludy/kernel-contract';
import { FCT_DEEMED_RATES } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface FctClassifyAi {
  reader: Pick<InboxReader, 'classifyFct'> | null;
  budget: DraftBudget;
  kept: Map<string, { items: FctClassifySuggestion[]; at: number }>;
}

export const FCT_CLASSIFY_KEEP_MS = 30 * 60 * 1000;
export const FCT_CLASSIFY_KEEP_MAX = 200;

export function fctClassifyAi(
  reader: FctClassifyAi['reader'],
  budget: DraftBudget,
): FctClassifyAi {
  return { reader, budget, kept: new Map() };
}

export function buildFctClassifyFacts(
  candidates: readonly FctCandidateDocumentContract[],
  language: 'vi' | 'en',
): { facts: FctClassifyFacts; bounded: readonly FctCandidateDocumentContract[] } {
  const bounded = candidates.slice(0, FCT_CLASSIFY_MAX_CANDIDATES);
  return {
    bounded,
    facts: {
      language,
      candidates: bounded.map((candidate, index) => ({
        row: index + 1,
        currency: candidate.currency.toUpperCase(),
        hasTaxCode: Boolean(candidate.partyTaxCode && candidate.partyTaxCode.trim().length > 0),
        vendorHint: classifyFctVendorHint(candidate.partyName, candidate.currency),
      })),
    },
  };
}

function toSuggestionItems(
  bounded: readonly FctCandidateDocumentContract[],
  items: readonly FctClassifySuggestion[],
  source: 'ai' | 'deterministic',
): FctSuggestionItem[] {
  const byRow = new Map<number, FctClassifySuggestion>();
  for (const item of items) byRow.set(item.row, item);

  const out: FctSuggestionItem[] = [];
  for (let i = 0; i < bounded.length; i += 1) {
    const candidate = bounded[i];
    const picked = byRow.get(i + 1);
    if (!candidate || !picked) continue;
    const deemed = FCT_DEEMED_RATES[picked.category];
    out.push({
      documentId: candidate.documentId,
      suggestedCategory: picked.category,
      suggestedContractMode: picked.contractMode,
      citRate: deemed.citRate,
      vatRate: deemed.vatRate,
      confidence: picked.confidence,
      reason: picked.reason,
      source,
    });
  }
  return out;
}

function factsDigest(facts: FctClassifyFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function suggestFctClassifications(
  ai: FctClassifyAi,
  orgId: string,
  userId: string,
  legalEntityId: string,
  candidates: readonly FctCandidateDocumentContract[],
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<FctSuggestResult> {
  if (candidates.length === 0) {
    return { ai: ai.reader ? 'used' : 'off', fallback: false, suggestions: [] };
  }

  const { facts, bounded } = buildFctClassifyFacts(candidates, language);
  const fallbackItems = toSuggestionItems(
    bounded,
    deterministicFctClassifyFallback(facts),
    'deterministic',
  );
  const asFallback = (state: Exclude<FctSuggestResult['ai'], 'used'>): FctSuggestResult => ({
    ai: state,
    fallback: true,
    suggestions: fallbackItems,
  });

  if (!ai.reader) return asFallback('off');

  const key = `${orgId}\n${legalEntityId}\n${language}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < FCT_CLASSIFY_KEEP_MS && hit.items.length === bounded.length) {
    return { ai: 'used', fallback: false, suggestions: toSuggestionItems(bounded, hit.items, 'ai') };
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.classifyFct(facts);
    if (result.kind === 'none') {
      console.error(`[finance-fct-classify-ai] suggestion refused: ${result.code}`);
      return asFallback('failed');
    }
    const aiItems = toSuggestionItems(bounded, result.items, 'ai');
    if (aiItems.length !== bounded.length) {
      return asFallback('failed');
    }
    if (ai.kept.size >= FCT_CLASSIFY_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { items: result.items, at: now() });
    return { ai: 'used', fallback: false, suggestions: aiItems };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-fct-classify-ai] suggestion failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
