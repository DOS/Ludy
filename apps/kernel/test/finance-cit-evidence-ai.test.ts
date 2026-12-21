// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel Ly CIT Expense Evidence AI wrapper (Wave 8A-1, issue #11093):
// verifies strict PII stripping, deterministic AI-off fallback, 30-min bounded cache keyed by
// (orgId, legalEntityId, language, factsDigest), DraftBudget busy fallback, and AiBudgetExhaustedError fallback.
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, type CitEvidenceSummaryFacts } from '@ludy/agent';
import type { CitEvidenceChecklistResult } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  CIT_EVIDENCE_SUMMARY_KEEP_MS,
  buildCitEvidenceSummaryFacts,
  citEvidenceSummaryAi,
  explainCitEvidenceSummary,
} from '../src/finance-cit-evidence-ai.ts';

const SAMPLE_CHECKLIST: CitEvidenceChecklistResult = {
  month: '2026-07',
  legalEntityId: '00000000-0000-4000-8000-0000000000a1',
  asOfDate: '2026-07-31',
  summary: {
    scannedDocumentCount: 12,
    flaggedInvoiceCount: 3,
    completeInvoiceCount: 1,
    pendingReviewInvoiceCount: 0,
    waitingClientInvoiceCount: 1,
    incompleteInvoiceCount: 1,
    totalRequiredItems: 8,
    uploadedItemCount: 3,
    receivedPendingReviewItemCount: 0,
    waitingClientItemCount: 2,
    missingItemCount: 3,
    byCategory: {
      non_cash_over_threshold: 2,
      fixed_asset_or_tool: 1,
      services_consulting_marketing: 1,
      office_rent_individual_landlord: 0,
      import_goods: 0,
      cross_period_accrual: 0,
    },
    totalCitExposureVnd: '6200000',
    citRate: '0.2',
    sourceTruncated: false,
  },
  invoices: [
    {
      documentId: 'doc-secret-uuid-1',
      partyId: 'party-secret-uuid-1',
      sellerName: 'Công ty TNHH Bí Mật Tuyệt Đối',
      sellerTaxCode: '0109876543',
      invoiceSeries: '1C26TXX',
      invoiceNumber: '0000999',
      invoiceDate: '2026-07-10',
      entryDate: '2026-07-10',
      dueDate: '2026-07-30',
      currency: 'VND',
      subtotal: '31000000',
      vatAmount: '3100000',
      total: '34100000',
      citExposure: '6200000',
      categories: ['non_cash_over_threshold', 'services_consulting_marketing'],
      legalRefIds: ['vn/nd/181-2025-nd-cp/art-26', 'vn/tt/96-2015-btc/art-4'],
      sameDaySellerTotal: '34100000',
      sameDayAggregateTriggered: false,
      status: 'incomplete',
      requiredCount: 3,
      uploadedCount: 0,
      pendingReviewCount: 0,
      waitingClientCount: 0,
      missingCount: 3,
      items: [
        {
          kind: 'non_cash_payment',
          requiredByCategories: ['non_cash_over_threshold'],
          state: 'missing',
          autoDetected: false,
          source: 'none',
          matchedFiles: [],
          legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
        },
      ],
      bankLineId: null,
      bankLineMatchKind: 'none',
      documentRequest: null,
    },
  ],
  reminderDrafts: [],
  reminderDraftVi: 'Kính gửi Công ty TNHH Bí Mật Tuyệt Đối (MST: 0109876543)...',
  sourceTruncated: false,
};

describe('finance-cit-evidence-ai (#11093)', () => {
  it('strips all vendor names, MSTs, invoice numbers, reminder drafts, and UUIDs when building LLM facts', () => {
    const facts = buildCitEvidenceSummaryFacts('2026-07', SAMPLE_CHECKLIST, 'vi');
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('Bí Mật');
    expect(serialized).not.toContain('0109876543');
    expect(serialized).not.toContain('0000999');
    expect(serialized).not.toContain('doc-secret');
    expect(serialized).not.toContain('party-secret');
    expect(facts).toEqual({
      month: '2026-07',
      scannedDocumentCount: 12,
      flaggedInvoiceCount: 3,
      completeInvoiceCount: 1,
      pendingReviewInvoiceCount: 0,
      waitingClientInvoiceCount: 1,
      incompleteInvoiceCount: 1,
      totalRequiredItems: 8,
      uploadedItemCount: 3,
      receivedPendingReviewItemCount: 0,
      waitingClientItemCount: 2,
      missingItemCount: 3,
      nonCashOverThresholdCount: 2,
      fixedAssetOrToolCount: 1,
      servicesConsultingMarketingCount: 1,
      officeRentIndividualLandlordCount: 0,
      importGoodsCount: 0,
      crossPeriodAccrualCount: 0,
      totalCitExposureVnd: '6200000',
      sourceTruncated: false,
      language: 'vi',
    });
  });

  it('returns deterministic fallback when AI is off', async () => {
    const ai = citEvidenceSummaryAi(null, new DraftBudget());
    const out = await explainCitEvidenceSummary(ai, 'org-1', 'entity-1', 'user-1', '2026-07', SAMPLE_CHECKLIST, 'vi');
    expect(out.ai).toBe('off');
    expect(out.fallback).toBe(true);
    expect(out.summary).toContain('6.200.000');
  });

  it('caches per (orgId, legalEntityId, language, factsDigest), isolates entities, evicts expired entries, and falls back on busy/budget', async () => {
    const received: CitEvidenceSummaryFacts[] = [];
    let callCount = 0;
    const ai = citEvidenceSummaryAi(
      {
        citEvidenceSummary: async (facts) => {
          callCount += 1;
          received.push(facts);
          return {
            kind: 'summary',
            summary: `Cần rà soát 3 hóa đơn kỳ 2026-07 (lần ${callCount}) với rủi ro 6.200.000 VND.`,
          };
        },
      },
      new DraftBudget(),
    );

    const entityA = '00000000-0000-4000-8000-0000000000a1';
    const entityB = '00000000-0000-4000-8000-0000000000b2';
    const first = await explainCitEvidenceSummary(
      ai,
      'org-1',
      entityA,
      'user-1',
      '2026-07',
      SAMPLE_CHECKLIST,
      'vi',
      () => 1000,
    );
    const second = await explainCitEvidenceSummary(
      ai,
      'org-1',
      entityA.toUpperCase(),
      'user-1',
      '2026-07',
      SAMPLE_CHECKLIST,
      'vi',
      () => 2000,
    );
    expect(first.ai).toBe('used');
    expect(first.fallback).toBe(false);
    expect(second).toEqual(first);
    expect(received).toHaveLength(1);
    expect(JSON.stringify(received[0])).not.toContain('0109876543');

    // Distinct legalEntityId must NOT share entity-a's cache entry
    const otherEntity = await explainCitEvidenceSummary(
      ai,
      'org-1',
      entityB,
      'user-1',
      '2026-07',
      SAMPLE_CHECKLIST,
      'vi',
      () => 2500,
    );
    expect(otherEntity.summary).toContain('lần 2');
    expect(ai.kept.size).toBe(2);

    // Distinct orgId must NOT share org-1's cache entry
    const otherOrg = await explainCitEvidenceSummary(
      ai,
      'org-2',
      entityA,
      'user-1',
      '2026-07',
      SAMPLE_CHECKLIST,
      'vi',
      () => 2600,
    );
    expect(otherOrg.summary).toContain('lần 3');
    expect(ai.kept.size).toBe(3);

    // Expired entry is deleted on read even if refresh output is refused
    let expCalls = 0;
    const expiringAi = citEvidenceSummaryAi(
      {
        citEvidenceSummary: async () =>
          expCalls++ === 0
            ? { kind: 'summary', summary: 'Cần rà soát 3 hóa đơn kỳ 2026-07 với rủi ro 6.200.000 VND.' }
            : { kind: 'none', code: 'UNHEDGED' },
      },
      new DraftBudget(),
    );
    await explainCitEvidenceSummary(expiringAi, 'org-1', 'entity-a', 'user-1', '2026-07', SAMPLE_CHECKLIST, 'vi', () => 1000);
    expect(expiringAi.kept.size).toBe(1);
    const expiredRead = await explainCitEvidenceSummary(
      expiringAi,
      'org-1',
      'entity-a',
      'user-1',
      '2026-07',
      SAMPLE_CHECKLIST,
      'vi',
      () => 1000 + CIT_EVIDENCE_SUMMARY_KEEP_MS,
    );
    expect(expiredRead.ai).toBe('failed');
    expect(expiredRead.fallback).toBe(true);
    expect(expiringAi.kept.size).toBe(0);

    // DraftBudget busy fallback
    const busyBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = busyBudget.take('org-1', 'user-1');
    expect(held.allowed).toBe(true);
    const busyAi = citEvidenceSummaryAi(
      {
        citEvidenceSummary: async () => ({
          kind: 'summary',
          summary: 'Cần rà soát 3 hóa đơn kỳ 2026-07 với rủi ro 6.200.000 VND.',
        }),
      },
      busyBudget,
    );
    const busyOut = await explainCitEvidenceSummary(busyAi, 'org-1', 'entity-1', 'user-1', '2026-07', SAMPLE_CHECKLIST, 'vi');
    if (held.allowed) held.release();
    expect(busyOut.ai).toBe('busy');
    expect(busyOut.fallback).toBe(true);

    // Budget exhausted fallback
    const cappedAi = citEvidenceSummaryAi(
      {
        citEvidenceSummary: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const cappedOut = await explainCitEvidenceSummary(
      cappedAi,
      'org-1',
      'entity-1',
      'user-1',
      '2026-07',
      SAMPLE_CHECKLIST,
      'en',
    );
    expect(cappedOut.ai).toBe('budget');
    expect(cappedOut.fallback).toBe(true);
    expect(cappedOut.summary).toContain('6.200.000');
  });
});
