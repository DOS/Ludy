// SPDX-License-Identifier: AGPL-3.0-only
// Ly's metered, strictly PII-free Tax-Audit Dossier readiness brief on the kernel API side
// (Wave 8B-1, issue #11096).
// Runs strictly outside any DB transaction under the request's withAiScope, guarded by DraftBudget
// and a bounded 30-min in-memory cache keyed by (orgId, legalEntityId, language, factsDigest).
// Sends ONLY scope/period, 5-folder file counts, 7-account closed-enum statuses, and
// missing-source counts: ZERO VND amounts, ZERO vendor names, ZERO MSTs, ZERO document IDs/UUIDs,
// ZERO filenames ever cross this boundary. Returns a deterministic fallback whenever AI is off,
// kill-switched, busy, out of budget, or refused. Never writes to DB.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  deterministicTaxDossierReadinessFallback,
  type InboxReader,
  type TaxDossierReadinessAccountStatus,
  type TaxDossierReadinessDisplayCodes,
  type TaxDossierReadinessFacts,
} from '@ludy/agent';
import type {
  TaxAuditDossierPreviewOut,
  TaxAuditDossierReadinessOut,
  TbSupportingAccountCodeContract,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface TaxDossierReadinessAi {
  reader: Pick<InboxReader, 'taxDossierReadiness'> | null;
  budget: DraftBudget;
  kept: Map<string, { summary: string; at: number }>;
}

export const TAX_DOSSIER_READINESS_KEEP_MS = 30 * 60 * 1000;
export const TAX_DOSSIER_READINESS_KEEP_MAX = 200;

export function taxDossierReadinessAi(
  reader: TaxDossierReadinessAi['reader'],
  budget: DraftBudget,
): TaxDossierReadinessAi {
  return { reader, budget, kept: new Map() };
}

function lookupAccountStatus(
  statuses: TaxAuditDossierPreviewOut['tbAccountStatuses'],
  code: TbSupportingAccountCodeContract,
): TaxDossierReadinessAccountStatus {
  const found = statuses.find((s) => s.accountCode === code);
  return found ? found.folderStatus : 'no_balance';
}

function isAttentionStatus(status: TaxDossierReadinessAccountStatus): boolean {
  return (
    status === 'needs_evidence' ||
    status === 'needs_new_evidence' ||
    status === 'partial_settlement_check'
  );
}

function lookupDisplayCode(
  statuses: TaxAuditDossierPreviewOut['tbAccountStatuses'],
  code: TbSupportingAccountCodeContract,
): string | undefined {
  const found = statuses.find((s) => s.accountCode === code);
  return found?.displayAccountCode;
}

/**
 * Extracts strictly PII-free facts (scope/period, 5-folder counts, 7-account closed statuses,
 * and missing-source counts) from a deterministic TaxAuditDossierPreviewOut.
 * ZERO money amounts, ZERO vendor names, ZERO tax IDs, ZERO document IDs/UUIDs, ZERO filenames.
 */
export function buildTaxDossierReadinessFacts(
  preview: Pick<
    TaxAuditDossierPreviewOut,
    | 'scope'
    | 'period'
    | 'periods'
    | 'folderCounts'
    | 'tbAccountStatuses'
    | 'periodStatuses'
    | 'missingSourcePeriods'
    | 'missingSourceFindings'
    | 'originalFileCandidateCount'
    | 'regime'
  >,
  language: 'vi' | 'en',
): TaxDossierReadinessFacts {
  const tk131 = lookupAccountStatus(preview.tbAccountStatuses, '131');
  const tk141 = lookupAccountStatus(preview.tbAccountStatuses, '141');
  const tk242 = lookupAccountStatus(preview.tbAccountStatuses, '242');
  const tk244 = lookupAccountStatus(preview.tbAccountStatuses, '244');
  const tk331 = lookupAccountStatus(preview.tbAccountStatuses, '331');
  const tk335 = lookupAccountStatus(preview.tbAccountStatuses, '335');
  const tk341 = lookupAccountStatus(preview.tbAccountStatuses, '341');

  const displayAccountCodes: TaxDossierReadinessDisplayCodes = {};
  const d131 = lookupDisplayCode(preview.tbAccountStatuses, '131');
  const d141 = lookupDisplayCode(preview.tbAccountStatuses, '141');
  const d242 = lookupDisplayCode(preview.tbAccountStatuses, '242');
  const d244 = lookupDisplayCode(preview.tbAccountStatuses, '244');
  const d331 = lookupDisplayCode(preview.tbAccountStatuses, '331');
  const d335 = lookupDisplayCode(preview.tbAccountStatuses, '335');
  const d341 = lookupDisplayCode(preview.tbAccountStatuses, '341');
  if (d131) displayAccountCodes.tk131 = d131;
  if (d141) displayAccountCodes.tk141 = d141;
  if (d242) displayAccountCodes.tk242 = d242;
  if (d244) displayAccountCodes.tk244 = d244;
  if (d331) displayAccountCodes.tk331 = d331;
  if (d335) displayAccountCodes.tk335 = d335;
  if (d341) displayAccountCodes.tk341 = d341;
  const hasDisplayCodes = Object.keys(displayAccountCodes).length > 0;

  const tbAttentionCount = [tk131, tk141, tk242, tk244, tk331, tk335, tk341].filter(
    isAttentionStatus,
  ).length;
  const bankMismatchedCount = preview.periodStatuses.reduce(
    (sum, p) => sum + p.bankMismatchedCount,
    0,
  );

  return {
    scope: preview.scope,
    period: preview.period,
    periodCount: preview.periods.length,
    ...(preview.regime ? { regime: preview.regime } : {}),
    ...(hasDisplayCodes ? { displayAccountCodes } : {}),
    invoicesFolderCount: preview.folderCounts.invoices,
    bankReconciliationFolderCount: preview.folderCounts.bankReconciliation,
    tbSupportingDocsFolderCount: preview.folderCounts.tbSupportingDocs,
    citExpenseEvidenceFolderCount: preview.folderCounts.citExpenseEvidence,
    taxFilingsFolderCount: preview.folderCounts.taxFilings,
    tbAccountStatuses: {
      tk131,
      tk141,
      tk242,
      tk244,
      tk331,
      tk335,
      tk341,
    },
    tbAttentionCount,
    bankMismatchedCount,
    missingSourcePeriodCount: preview.missingSourcePeriods.length,
    missingSourceFindingCount: preview.missingSourceFindings.filter(
      (f) => f.code !== 'EXPENSE_EVIDENCE_NOT_EVALUATED',
    ).length,
    originalFileCandidateCount: preview.originalFileCandidateCount,
    language,
  };
}

function factsDigest(facts: TaxDossierReadinessFacts): string {
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24);
}

export async function explainTaxDossierReadiness(
  ai: TaxDossierReadinessAi,
  orgId: string,
  legalEntityId: string,
  userId: string,
  preview: Pick<
    TaxAuditDossierPreviewOut,
    | 'scope'
    | 'period'
    | 'periods'
    | 'folderCounts'
    | 'tbAccountStatuses'
    | 'periodStatuses'
    | 'missingSourcePeriods'
    | 'missingSourceFindings'
    | 'originalFileCandidateCount'
    | 'regime'
  >,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<TaxAuditDossierReadinessOut> {
  const facts = buildTaxDossierReadinessFacts(preview, language);
  const fallbackSummary = deterministicTaxDossierReadinessFallback(facts);
  const asFallback = (
    state: Exclude<TaxAuditDossierReadinessOut['ai'], 'used'>,
  ): TaxAuditDossierReadinessOut => ({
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
    if (currentNow - hit.at < TAX_DOSSIER_READINESS_KEEP_MS) {
      ai.kept.delete(key);
      ai.kept.set(key, hit);
      return { ai: 'used', summary: hit.summary, fallback: false };
    }
    ai.kept.delete(key);
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return asFallback('busy');

  try {
    const result = await ai.reader.taxDossierReadiness(facts);
    if (result.kind === 'none') {
      console.error(`[finance-tax-dossier-ai] readiness refused: ${result.code}`);
      return asFallback('failed');
    }
    const writeNow = now();
    if (ai.kept.size >= TAX_DOSSIER_READINESS_KEEP_MAX) {
      for (const [k, v] of ai.kept) {
        if (writeNow - v.at >= TAX_DOSSIER_READINESS_KEEP_MS) ai.kept.delete(k);
      }
      if (ai.kept.size >= TAX_DOSSIER_READINESS_KEEP_MAX) {
        const oldest = ai.kept.keys().next().value;
        if (oldest !== undefined) ai.kept.delete(oldest);
      }
    }
    ai.kept.set(key, { summary: result.summary, at: writeNow });
    return { ai: 'used', summary: result.summary, fallback: false };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return asFallback('budget');
    console.error(
      '[finance-tax-dossier-ai] readiness failed',
      error instanceof Error ? error.name : typeof error,
    );
    return asFallback('failed');
  } finally {
    ticket.release();
  }
}
