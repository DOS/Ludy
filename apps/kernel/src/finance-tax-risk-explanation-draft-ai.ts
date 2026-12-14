// SPDX-License-Identifier: AGPL-3.0-only
// Ly's in-screen tax-risk explanation drafter on the kernel API side (issue #8646 RISK-3; Refs #8572).
// Runs strictly outside any DB transaction under the request's withAiScope, guarded by DraftBudget and
// a bounded 30-min in-memory cache keyed by (orgId, language, deterministicFactsDigest).
// Sends ONLY PII-free closed labels and structural buckets (findingCode, pair, regime, severity,
// reopened, directionOfChange, language — zero amounts, party names, MSTs, or memos) and falls back
// deterministically whenever AI is off, busy, out of budget, or refused. Never writes to DB.
import { createHash } from 'node:crypto';
import { money } from '@ludy/l10n-vn';
import {
  AiBudgetExhaustedError,
  deterministicTaxRiskExplanationFallback,
  type InboxReader,
  type TaxRiskDraftDirection,
  type TaxRiskExplanationDraftFacts,
} from '@ludy/agent';
import type { TaxRiskExplanationDraftOut } from '@ludy/kernel-contract';
import type { TaxRiskAuditReport, TaxRiskFinding } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface TaxRiskExplanationDraftAi {
  reader: Pick<InboxReader, 'draftTaxRiskExplanation'> | null;
  budget: DraftBudget;
  kept: Map<string, { draft: string; checklist: string[]; at: number }>;
}

export const TAX_RISK_EXPLANATION_DRAFT_KEEP_MS = 30 * 60 * 1000;
export const TAX_RISK_EXPLANATION_DRAFT_KEEP_MAX = 200;

export function taxRiskExplanationDraftAi(
  reader: TaxRiskExplanationDraftAi['reader'],
  budget: DraftBudget,
): TaxRiskExplanationDraftAi {
  return { reader, budget, kept: new Map() };
}

/**
 * Computes a closed direction-of-change bucket from previousSnapshot vs currentSnapshot
 * using decimal.js (never sending raw amounts to the model).
 */
export function computeTaxRiskDirectionOfChange(finding: TaxRiskFinding): TaxRiskDraftDirection {
  if (finding.explanationState !== 'reopened' || !finding.previousSnapshot) {
    return 'initial';
  }
  const prev = finding.previousSnapshot;
  const currCount = finding.currentSnapshot?.count ?? finding.count;
  const currAmount = finding.currentSnapshot ? finding.currentSnapshot.amount : finding.amount;

  if (prev.amount !== null && currAmount !== null) {
    const prevDec = money(prev.amount);
    const currDec = money(currAmount);
    if (currDec.greaterThan(prevDec)) return 'increased';
    if (currDec.lessThan(prevDec)) return 'decreased';
  } else if (prev.amount === null && currAmount !== null && money(currAmount).greaterThan(0)) {
    return 'increased';
  } else if (prev.amount !== null && currAmount === null && money(prev.amount).greaterThan(0)) {
    return 'decreased';
  }

  if (currCount > prev.count) return 'increased';
  if (currCount < prev.count) return 'decreased';
  return 'unchanged';
}

/**
 * Extracts strictly PII-free closed labels and structural buckets from a server-verified finding.
 * Zero amounts, party names, MSTs, voucher numbers, or memos.
 */
export function buildTaxRiskExplanationDraftFacts(
  auditReport: Pick<TaxRiskAuditReport, 'regime'>,
  finding: TaxRiskFinding,
  language: 'vi' | 'en',
): TaxRiskExplanationDraftFacts {
  return {
    findingCode: finding.code,
    pair: finding.pair,
    regime: auditReport.regime,
    severity: finding.severity,
    reopened: finding.explanationState === 'reopened',
    directionOfChange: computeTaxRiskDirectionOfChange(finding),
    language,
  };
}

function factsDigest(facts: TaxRiskExplanationDraftFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function draftTaxRiskExplanation(
  ai: TaxRiskExplanationDraftAi,
  orgId: string,
  userId: string,
  auditReport: Pick<TaxRiskAuditReport, 'regime'>,
  finding: TaxRiskFinding,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<TaxRiskExplanationDraftOut> {
  const facts = buildTaxRiskExplanationDraftFacts(auditReport, finding, language);
  const fallbackResult = deterministicTaxRiskExplanationFallback(facts);
  const asFallback = (state: Exclude<TaxRiskExplanationDraftOut['ai'], 'used'>): TaxRiskExplanationDraftOut => ({
    ai: state,
    draft: fallbackResult.draft,
    checklist: fallbackResult.checklist,
    fallback: true,
  });

  if (!ai.reader) return asFallback('off');

  const key = `${orgId}\n${language}\n${factsDigest(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < TAX_RISK_EXPLANATION_DRAFT_KEEP_MS) {
    return { ai: 'used', draft: hit.draft, checklist: hit.checklist, fallback: false };
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.draftTaxRiskExplanation(facts);
    if (result.kind === 'none') {
      console.error(`[finance-tax-risk-explanation-draft-ai] draft refused: ${result.code}`);
      return asFallback('failed');
    }
    if (ai.kept.size >= TAX_RISK_EXPLANATION_DRAFT_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { draft: result.draft, checklist: result.checklist, at: now() });
    return { ai: 'used', draft: result.draft, checklist: result.checklist, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-tax-risk-explanation-draft-ai] draft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
