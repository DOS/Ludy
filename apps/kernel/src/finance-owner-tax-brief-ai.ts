// SPDX-License-Identifier: AGPL-3.0-only
// Ly's in-screen 1-page Owner Tax Confirmation Brief readiness note on the kernel API side
// (issue #8734 BRIEF-3; Refs #8572).
// Runs strictly outside any DB transaction under the request's withAiScope, guarded by DraftBudget
// and a bounded 30-min in-memory cache keyed by (orgId, entityId, period, ledgerFingerprint, language).
// Sends ONLY PII-free booleans, risk bands, and finding counts (ZERO raw VND amounts, party names,
// or tax codes) and falls back deterministically whenever AI is off, busy, out of budget, or refused.
// Never writes to DB.
import { money } from '@ludy/l10n-vn';
import {
  AiBudgetExhaustedError,
  deterministicOwnerTaxBriefFallback,
  type InboxReader,
  type OwnerTaxBriefNoteFacts,
} from '@ludy/agent';
import type { OwnerTaxBriefNoteOut, OwnerTaxBriefOut } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface OwnerTaxBriefAi {
  reader: Pick<InboxReader, 'ownerTaxBriefNote'> | null;
  budget: DraftBudget;
  kept: Map<string, { note: string; at: number }>;
}

export const OWNER_TAX_BRIEF_KEEP_MS = 30 * 60 * 1000;
export const OWNER_TAX_BRIEF_KEEP_MAX = 200;

export function ownerTaxBriefAi(
  reader: OwnerTaxBriefAi['reader'],
  budget: DraftBudget,
): OwnerTaxBriefAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Extracts strictly PII-free booleans, risk bands, and finding counts from a server-verified
 * Owner Tax Brief. Zero raw VND amounts, party names, MSTs, or memos ever leave this boundary.
 */
export function buildOwnerTaxBriefNoteFacts(
  brief: Pick<
    OwnerTaxBriefOut,
    'entityKind' | 'regime' | 'vat' | 'cit' | 'pit' | 'fct' | 'totalTaxPayable' | 'risk' | 'confirmationStatus'
  >,
  language: 'vi' | 'en',
): OwnerTaxBriefNoteFacts {
  return {
    entityKind: brief.entityKind,
    regime: brief.regime,
    householdExemptCit: brief.cit.householdExempt,
    hasVatPayable: money(brief.vat.payable).greaterThan(0),
    hasCitPayable: !brief.cit.householdExempt && money(brief.cit.payable).greaterThan(0),
    hasPitPayable: money(brief.pit.payable).greaterThan(0),
    hasFctPayable: money(brief.fct.payable).greaterThan(0),
    hasTotalPayable: money(brief.totalTaxPayable).greaterThan(0),
    riskBand: brief.risk.riskBand,
    hardBlockerCount: brief.risk.hardBlockers,
    highCount: brief.risk.highCount,
    mediumCount: brief.risk.mediumCount,
    lowCount: brief.risk.lowCount,
    confirmationStatus: brief.confirmationStatus,
    language,
  };
}

export function ownerTaxBriefCacheKey(
  orgId: string,
  brief: Pick<OwnerTaxBriefOut, 'legalEntityId' | 'period' | 'ledgerFingerprint' | 'confirmationStatus'>,
  language: 'vi' | 'en',
): string {
  return `${orgId}\n${brief.legalEntityId}\n${brief.period}\n${brief.ledgerFingerprint}\n${brief.confirmationStatus}\n${language}`;
}

export async function draftOwnerTaxBriefNote(
  ai: OwnerTaxBriefAi,
  orgId: string,
  userId: string,
  brief: Pick<
    OwnerTaxBriefOut,
    | 'legalEntityId'
    | 'period'
    | 'ledgerFingerprint'
    | 'entityKind'
    | 'regime'
    | 'vat'
    | 'cit'
    | 'pit'
    | 'fct'
    | 'totalTaxPayable'
    | 'risk'
    | 'confirmationStatus'
  >,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<OwnerTaxBriefNoteOut> {
  const facts = buildOwnerTaxBriefNoteFacts(brief, language);
  const fallbackNote = deterministicOwnerTaxBriefFallback(facts);
  const asFallback = (state: Exclude<OwnerTaxBriefNoteOut['ai'], 'used'>): OwnerTaxBriefNoteOut => ({
    ai: state,
    note: fallbackNote,
    fallback: true,
  });

  if (!ai.reader) return asFallback('off');

  const key = ownerTaxBriefCacheKey(orgId, brief, language);
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < OWNER_TAX_BRIEF_KEEP_MS) {
    return { ai: 'used', note: hit.note, fallback: false };
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.ownerTaxBriefNote(facts);
    if (result.kind === 'none') {
      console.error(`[finance-owner-tax-brief-ai] note refused: ${result.code}`);
      return asFallback('failed');
    }
    if (ai.kept.size >= OWNER_TAX_BRIEF_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { note: result.note, at: now() });
    return { ai: 'used', note: result.note, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-owner-tax-brief-ai] note failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
