// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel Ly Tax-Audit Dossier readiness AI wrapper (Wave 8B-1, issue #11096):
// verifies strict PII stripping (zero amounts, vendor names, MSTs, UUIDs, filenames),
// deterministic AI-off fallback, 30-min bounded cache keyed by (orgId, legalEntityId, language, factsDigest),
// DraftBudget busy fallback, AiBudgetExhaustedError budget fallback, and model refusal fallback.
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, type TaxDossierReadinessFacts } from '@ludy/agent';
import type { TaxAuditDossierPreviewOut } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  TAX_DOSSIER_READINESS_KEEP_MAX,
  TAX_DOSSIER_READINESS_KEEP_MS,
  buildTaxDossierReadinessFacts,
  explainTaxDossierReadiness,
  taxDossierReadinessAi,
} from '../src/finance-tax-dossier-ai.ts';

const SAMPLE_PREVIEW: TaxAuditDossierPreviewOut = {
  scope: 'month',
  period: '2026-07',
  fiscalYearEndMonth: 12,
  periods: ['2026-07'],
  legalEntityId: '00000000-0000-4000-8000-0000000000a1',
  status: 'DECLARATION_NOT_SENT',
  humanSigningRequired: true,
  autoSigned: false,
  autoFiled: false,
  nonFilingBannerVi: 'Hồ sơ chỉ dùng để đối chiếu.',
  folderCounts: {
    invoices: 2,
    bankReconciliation: 3,
    tbSupportingDocs: 16,
    citExpenseEvidence: 2,
    taxFilings: 3,
  },
  tbAccountStatuses: [
    { accountCode: '131', folderStatus: 'carried_forward', balanceChange: 'unchanged', evidenceCount: 2 },
    { accountCode: '141', folderStatus: 'settled', balanceChange: 'settled_zero', evidenceCount: 1 },
    { accountCode: '242', folderStatus: 'complete', balanceChange: 'decreased', evidenceCount: 1 },
    { accountCode: '244', folderStatus: 'no_balance', balanceChange: 'unchanged', evidenceCount: 0 },
    { accountCode: '331', folderStatus: 'partial_settlement_check', balanceChange: 'decreased', evidenceCount: 1 },
    { accountCode: '335', folderStatus: 'needs_evidence', balanceChange: 'new_balance', evidenceCount: 0 },
    { accountCode: '341', folderStatus: 'needs_new_evidence', balanceChange: 'increased', evidenceCount: 1 },
  ],
  periodStatuses: [
    {
      periodYm: '2026-07',
      locked: false,
      invoiceCount: 5,
      bankAccountCheckCount: 1,
      bankMismatchedCount: 0,
      tbAttentionCount: 3,
      citFlaggedInvoiceCount: 2,
      citIncompleteInvoiceCount: 1,
      taxFilingReceiptCount: 0,
      hasVatDraftXml: true,
      hasAnyData: true,
    },
  ],
  missingSourcePeriods: [],
  missingSourceFindings: [
    {
      code: 'TB_EVIDENCE_MISSING',
      folder: '03_TB_Supporting_Docs',
      periodYm: '2026-07',
      severity: 'warning',
      messageVi: 'Công ty TNHH Bí Mật (MST 0109876543) thiếu 50000000 VND',
      messageEn: 'Secret vendor 0109876543 missing 50000000 VND',
    },
  ],
  originalFileCandidateCount: 4,
  estimatedOriginalFilesBytes: 987654,
};

describe('finance-tax-dossier-ai (#11096)', () => {
  it('strips all entity UUIDs, finding messages, amounts, vendor names, MSTs, and byte counts from LLM facts', () => {
    const facts = buildTaxDossierReadinessFacts(SAMPLE_PREVIEW, 'vi');
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('00000000-0000-4000-8000-0000000000a1');
    expect(serialized).not.toContain('Bí Mật');
    expect(serialized).not.toContain('0109876543');
    expect(serialized).not.toContain('50000000');
    expect(serialized).not.toContain('987654');
    expect(facts).toEqual({
      scope: 'month',
      period: '2026-07',
      periodCount: 1,
      invoicesFolderCount: 2,
      bankReconciliationFolderCount: 3,
      tbSupportingDocsFolderCount: 16,
      citExpenseEvidenceFolderCount: 2,
      taxFilingsFolderCount: 3,
      tbAccountStatuses: {
        tk131: 'carried_forward',
        tk141: 'settled',
        tk242: 'complete',
        tk244: 'no_balance',
        tk331: 'partial_settlement_check',
        tk335: 'needs_evidence',
        tk341: 'needs_new_evidence',
      },
      tbAttentionCount: 3,
      bankMismatchedCount: 0,
      missingSourcePeriodCount: 0,
      missingSourceFindingCount: 1,
      originalFileCandidateCount: 4,
      language: 'vi',
    });
  });

  it('returns deterministic fallback when AI reader is null (AI off / kill-switched)', async () => {
    const ai = taxDossierReadinessAi(null, new DraftBudget());
    const out = await explainTaxDossierReadiness(
      ai,
      'org-1',
      SAMPLE_PREVIEW.legalEntityId,
      'user-1',
      SAMPLE_PREVIEW,
      'vi',
    );
    expect(out.ai).toBe('off');
    expect(out.fallback).toBe(true);
    expect(out.summary).toContain('2026-07');
    expect(out.summary).toContain('331, 335, 341');
  });

  it('caches per (orgId, legalEntityId, language, factsDigest), isolates entities/orgs, evicts TTL & enforces max 200 cap', async () => {
    const received: TaxDossierReadinessFacts[] = [];
    let calls = 0;
    const ai = taxDossierReadinessAi(
      {
        taxDossierReadiness: async (facts) => {
          calls += 1;
          received.push(facts);
          return {
            kind: 'summary',
            summary: `Cần rà soát 3 tài khoản kỳ ${facts.period} (lần ${calls}).`,
          };
        },
      },
      new DraftBudget(),
    );

    const entityA = '00000000-0000-4000-8000-0000000000a1';
    const entityB = '00000000-0000-4000-8000-0000000000b2';

    const r1 = await explainTaxDossierReadiness(ai, 'org-1', entityA, 'u1', SAMPLE_PREVIEW, 'vi', () => 1_000);
    const r2 = await explainTaxDossierReadiness(
      ai,
      'org-1',
      entityA.toUpperCase(),
      'u1',
      SAMPLE_PREVIEW,
      'vi',
      () => 2_000,
    );
    expect(r1).toEqual(r2);
    expect(r1.ai).toBe('used');
    expect(r1.fallback).toBe(false);
    expect(received).toHaveLength(1);

    // Distinct legalEntityId misses cache
    const rEntityB = await explainTaxDossierReadiness(
      ai,
      'org-1',
      entityB,
      'u1',
      SAMPLE_PREVIEW,
      'vi',
      () => 2_500,
    );
    expect(rEntityB.summary).toContain('lần 2');

    // Distinct orgId misses cache
    const rOrg2 = await explainTaxDossierReadiness(
      ai,
      'org-2',
      entityA,
      'u1',
      SAMPLE_PREVIEW,
      'vi',
      () => 3_000,
    );
    expect(rOrg2.summary).toContain('lần 3');

    // Distinct language misses cache
    const rEn = await explainTaxDossierReadiness(
      ai,
      'org-1',
      entityA,
      'u1',
      SAMPLE_PREVIEW,
      'en',
      () => 3_500,
    );
    expect(rEn.summary).toContain('lần 4');

    // Changing bankMismatchedCount in periodStatuses changes factsDigest and misses cache
    const mismatchedPreview: TaxAuditDossierPreviewOut = {
      ...SAMPLE_PREVIEW,
      periodStatuses: SAMPLE_PREVIEW.periodStatuses.map((p) => ({
        ...p,
        bankMismatchedCount: 1,
      })),
    };
    const rBankMismatch = await explainTaxDossierReadiness(
      ai,
      'org-1',
      entityA,
      'u1',
      mismatchedPreview,
      'vi',
      () => 3_750,
    );
    expect(rBankMismatch.summary).toContain('lần 5');
    expect(received.at(-1)?.bankMismatchedCount).toBe(1);

    // TTL expiration triggers fresh call
    const rExpired = await explainTaxDossierReadiness(
      ai,
      'org-1',
      entityA,
      'u1',
      SAMPLE_PREVIEW,
      'vi',
      () => 1_000 + TAX_DOSSIER_READINESS_KEEP_MS + 1,
    );
    expect(rExpired.summary).toContain('lần 6');

    // Bounded max-200 LRU cap
    for (let i = 0; i < TAX_DOSSIER_READINESS_KEEP_MAX + 5; i += 1) {
      await explainTaxDossierReadiness(
        ai,
        `org-cap-${i}`,
        entityA,
        `user-cap-${i}`,
        SAMPLE_PREVIEW,
        'vi',
        () => 10_000 + i,
      );
    }
    expect(ai.kept.size).toBeLessThanOrEqual(TAX_DOSSIER_READINESS_KEEP_MAX);
  });

  it('falls back deterministically on DraftBudget busy, AiBudgetExhaustedError, and model refusal', async () => {
    // 1. Busy (DraftBudget exhausted)
    const busyBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = busyBudget.take('org-1', 'u1');
    expect(held.allowed).toBe(true);
    const busyAi = taxDossierReadinessAi(
      {
        taxDossierReadiness: async () => ({ kind: 'summary', summary: 'Should not run' }),
      },
      busyBudget,
    );
    const busyOut = await explainTaxDossierReadiness(
      busyAi,
      'org-1',
      SAMPLE_PREVIEW.legalEntityId,
      'u1',
      SAMPLE_PREVIEW,
      'vi',
    );
    if (held.allowed) held.release();
    expect(busyOut.ai).toBe('busy');
    expect(busyOut.fallback).toBe(true);

    // 2. Budget exhausted
    const budgetAi = taxDossierReadinessAi(
      {
        taxDossierReadiness: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const budgetOut = await explainTaxDossierReadiness(
      budgetAi,
      'org-1',
      SAMPLE_PREVIEW.legalEntityId,
      'u1',
      SAMPLE_PREVIEW,
      'vi',
    );
    expect(budgetOut.ai).toBe('budget');
    expect(budgetOut.fallback).toBe(true);

    // 3. Validator refusal
    const refusedAi = taxDossierReadinessAi(
      {
        taxDossierReadiness: async () => ({ kind: 'none', code: 'CURRENCY' }),
      },
      new DraftBudget(),
    );
    const refusedOut = await explainTaxDossierReadiness(
      refusedAi,
      'org-1',
      SAMPLE_PREVIEW.legalEntityId,
      'u1',
      SAMPLE_PREVIEW,
      'vi',
    );
    expect(refusedOut.ai).toBe('failed');
    expect(refusedOut.fallback).toBe(true);
  });

  it('propagates Global regime and displayAccountCodes into readiness facts and Global fallback (#12513)', async () => {
    const globalPreview: TaxAuditDossierPreviewOut = {
      ...SAMPLE_PREVIEW,
      regime: 'us_gaap',
      bookCurrency: 'USD',
      tbAccountStatuses: [
        { accountCode: '131', displayAccountCode: '1100', folderStatus: 'carried_forward', balanceChange: 'unchanged', evidenceCount: 1 },
        { accountCode: '141', displayAccountCode: '1130', folderStatus: 'settled', balanceChange: 'settled_zero', evidenceCount: 0 },
        { accountCode: '242', displayAccountCode: '1300', folderStatus: 'complete', balanceChange: 'decreased', evidenceCount: 2 },
        { accountCode: '244', displayAccountCode: '1350', folderStatus: 'no_balance', balanceChange: 'unchanged', evidenceCount: 0 },
        { accountCode: '331', displayAccountCode: '2000', folderStatus: 'partial_settlement_check', balanceChange: 'decreased', evidenceCount: 1 },
        { accountCode: '335', displayAccountCode: '2100', folderStatus: 'needs_evidence', balanceChange: 'new_balance', evidenceCount: 0 },
        { accountCode: '341', displayAccountCode: '2400/2500', folderStatus: 'needs_new_evidence', balanceChange: 'increased', evidenceCount: 1 },
      ],
    };

    const facts = buildTaxDossierReadinessFacts(globalPreview, 'en');
    expect(facts.regime).toBe('us_gaap');
    expect(facts.displayAccountCodes).toEqual({
      tk131: '1100',
      tk141: '1130',
      tk242: '1300',
      tk244: '1350',
      tk331: '2000',
      tk335: '2100',
      tk341: '2400/2500',
    });

    const ai = taxDossierReadinessAi(null, new DraftBudget());
    const out = await explainTaxDossierReadiness(
      ai,
      'org-global',
      globalPreview.legalEntityId,
      'user-1',
      globalPreview,
      'en',
    );
    expect(out.ai).toBe('off');
    expect(out.fallback).toBe(true);
    expect(out.summary).toContain('month-end supporting pack');
    expect(out.summary).toContain('2400/2500');
    expect(out.summary).not.toContain('TK 112');
    expect(out.summary).not.toContain('tax-audit dossier');
  });
});
