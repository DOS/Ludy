// SPDX-License-Identifier: AGPL-3.0-only
// Ly coworker in-screen TT45 Capitalization Guard classifier on the kernel API side (issue #10815).
// Runs outside any DB transaction under the request's withAiScope, guarded by DraftBudget and a 30-min
// in-memory cache keyed by (orgId, legalEntityId, language, sha256(facts)). Sends ONLY PiiShield-sanitized
// item descriptions, closed amount bands, and 3-digit account prefixes (zero vendor names, MST, bank/contact
// PII, or exact VND), and falls back 100% deterministically whenever AI is off, killed, busy, capped, or refused.
// Never writes to DB or ledger and never alters deterministic reclassification voucher proposals.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  CAP_GUARD_MAX_CANDIDATES,
  sanitizeCapitalizationDescription,
  type CapGuardClassifyFacts,
  type CapGuardClassifySuggestion,
  type InboxReader,
} from '@ludy/agent';
import {
  CAPITALIZATION_TSCD_MIN_VND,
  isInternationalRegime,
  type CapitalizationAiState,
  type CapitalizationGuardCandidate,
  type CapitalizationGuardReport,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CapitalizationGuardAi {
  reader: Pick<InboxReader, 'classifyCapitalizationGuard'> | null;
  budget: DraftBudget;
  kept: Map<string, { items: CapGuardClassifySuggestion[]; at: number }>;
}

export const CAP_GUARD_KEEP_MS = 30 * 60 * 1000;
export const CAP_GUARD_KEEP_MAX = 200;

export function capitalizationGuardAi(
  reader: CapitalizationGuardAi['reader'],
  budget: DraftBudget,
): CapitalizationGuardAi {
  return { reader, budget, kept: new Map() };
}

export function buildCapitalizationGuardFacts(
  candidates: readonly CapitalizationGuardCandidate[],
  language: 'vi' | 'en',
  isGlobal = false,
): { facts: CapGuardClassifyFacts; boundedCount: number } {
  const bounded = candidates.slice(0, CAP_GUARD_MAX_CANDIDATES);
  return {
    boundedCount: bounded.length,
    facts: {
      language,
      ...(isGlobal ? { isGlobal: true } : {}),
      candidates: bounded.map((candidate, index) => ({
        row: index + 1,
        sanitizedDescription: sanitizeCapitalizationDescription(candidate.sanitizedDescription, {
          parties: candidate.partyName ? [candidate.partyName] : [],
        }),
        amountBand: candidate.amountBand,
        accountPrefix: candidate.accountPrefix,
      })),
    },
  };
}

function factsDigest(facts: CapGuardClassifyFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

function applyAiSuggestions(
  report: CapitalizationGuardReport,
  suggestions: readonly CapGuardClassifySuggestion[],
  boundedCount: number,
): CapitalizationGuardReport {
  const byRow = new Map<number, CapGuardClassifySuggestion>();
  for (const item of suggestions) byRow.set(item.row, item);

  const candidates = report.candidates.map((candidate, idx) => {
    if (idx >= boundedCount) return candidate;
    const picked = byRow.get(idx + 1);
    if (!picked) return candidate;
    return {
      ...candidate,
      classification: {
        verdict: picked.verdict,
        usefulLifeMonths: picked.usefulLifeMonths,
        confidence: picked.confidence,
        reason: picked.reason,
        source: 'ai' as const,
      },
    };
  });

  return {
    ...report,
    ai: 'used',
    fallback: boundedCount < report.candidates.length,
    candidates,
  };
}

export async function enrichCapitalizationGuardWithLy(
  ai: CapitalizationGuardAi,
  orgId: string,
  userId: string,
  report: CapitalizationGuardReport,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<CapitalizationGuardReport> {
  if (report.candidates.length === 0) {
    return { ...report, ai: ai.reader ? 'used' : 'off', fallback: false };
  }

  const asFallback = (state: Exclude<CapitalizationAiState, 'used'>): CapitalizationGuardReport => ({
    ...report,
    ai: state,
    fallback: true,
  });

  if (!ai.reader) return asFallback('off');

  const isGlobal =
    report.localizationPack === 'global' ||
    isInternationalRegime(report.regime) ||
    report.thresholds.tscdMinVnd !== CAPITALIZATION_TSCD_MIN_VND;
  const { facts, boundedCount } = buildCapitalizationGuardFacts(report.candidates, language, isGlobal);
  const candidateSignature = report.candidates
    .slice(0, boundedCount)
    .map((c) => c.candidateKey)
    .join(',');
  const key = `${orgId}\n${report.legalEntityId}\n${language}\n${candidateSignature}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < CAP_GUARD_KEEP_MS && hit.items.length === boundedCount) {
    return applyAiSuggestions(report, hit.items, boundedCount);
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.classifyCapitalizationGuard(facts);
    if (result.kind === 'none' || result.items.length !== boundedCount) {
      if (result.kind === 'none') {
        console.error(`[finance-capitalization-guard-ai] classification refused: ${result.code}`);
      }
      return asFallback('failed');
    }
    if (ai.kept.size >= CAP_GUARD_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { items: result.items, at: now() });
    return applyAiSuggestions(report, result.items, boundedCount);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-capitalization-guard-ai] classification failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
