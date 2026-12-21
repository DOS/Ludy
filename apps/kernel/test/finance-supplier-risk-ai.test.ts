// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel Ly Supplier Risk AI wrapper (Wave 7A-1A, issue #10814):
// verifies strict PII stripping, deterministic AI-off fallback, AI-on metering/caching,
// and AiBudgetExhaustedError fallback.
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, type SupplierRiskSummaryFacts } from '@ludy/agent';
import type { SupplierRiskScanResult } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  SUPPLIER_RISK_SUMMARY_KEEP_MS,
  buildSupplierRiskSummaryFacts,
  explainSupplierRiskSummary,
  supplierRiskSummaryAi,
} from '../src/finance-supplier-risk-ai.ts';

const SAMPLE_SCAN: SupplierRiskScanResult = {
  asOfDate: '2026-07-31',
  findings: [
    {
      code: 'split_5m_cluster',
      severity: 'high',
      legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
      asOfDate: '2026-07-07',
      vatExposure: '800000',
      citExposure: '1600000',
      totalExposure: '2400000',
      affectedDocumentIds: ['doc-secret-1', 'doc-secret-2'],
      sellerKey: 'mst:0100000000',
      sellerTaxCode: '0100000000',
      partyId: 'party-secret-1',
      remediationVi: 'Kiểm tra cụm hóa đơn',
      remediationEn: 'Review invoice cluster',
      metrics: { invoiceCount: 2, clusterTotal: '8800000' },
    },
  ],
  summary: {
    totalFindings: 1,
    highCount: 1,
    mediumCount: 0,
    lowCount: 0,
    byCode: {
      split_5m_cluster: 1,
      round_service_undocumented: 0,
      deferred_5m_overdue_or_no_contract: 0,
      risky_seller_mst: 0,
    },
    totalVatExposure: '800000',
    totalCitExposure: '1600000',
    totalExposure: '2400000',
    affectedDocumentCount: 2,
    scannedDocumentCount: 10,
    truncated: false,
  },
};

describe('finance-supplier-risk-ai (#10814)', () => {
  it('strips all seller keys, MSTs, party IDs, and document IDs when building LLM facts', () => {
    const facts = buildSupplierRiskSummaryFacts('2026-07', SAMPLE_SCAN, 'vi');
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('0100000000');
    expect(serialized).not.toContain('doc-secret');
    expect(serialized).not.toContain('party-secret');
    expect(facts).toEqual({
      month: '2026-07',
      totalFindings: 1,
      highCount: 1,
      mediumCount: 0,
      lowCount: 0,
      split5mCount: 1,
      roundServiceCount: 0,
      deferredOverdueCount: 0,
      riskyMstCount: 0,
      affectedDocumentCount: 2,
      totalVatExposureVnd: '800000',
      totalCitExposureVnd: '1600000',
      totalExposureVnd: '2400000',
      truncated: false,
      language: 'vi',
    });
  });

  it('returns deterministic fallback when AI is off', async () => {
    const ai = supplierRiskSummaryAi(null, new DraftBudget());
    const out = await explainSupplierRiskSummary(ai, 'org-1', 'entity-1', 'user-1', '2026-07', SAMPLE_SCAN, 'vi');
    expect(out.ai).toBe('off');
    expect(out.fallback).toBe(true);
    expect(out.summary).toContain('2.400.000');
  });

  it('uses AI reader with aggregate-only facts, caches identical digest per legalEntityId, deletes expired entries on read, and falls back on budget cap', async () => {
    const received: SupplierRiskSummaryFacts[] = [];
    let callCount = 0;
    const ai = supplierRiskSummaryAi(
      {
        supplierRiskSummary: async (facts) => {
          callCount += 1;
          received.push(facts);
          return {
            kind: 'summary',
            summary: `Cần rà soát 1 cảnh báo kỳ 2026-07 (lần ${callCount}) với tổng rủi ro 2.400.000 VND.`,
          };
        },
      },
      new DraftBudget(),
    );

    const first = await explainSupplierRiskSummary(
      ai,
      'org-1',
      'entity-a',
      'user-1',
      '2026-07',
      SAMPLE_SCAN,
      'vi',
      () => 1000,
    );
    const second = await explainSupplierRiskSummary(
      ai,
      'org-1',
      'ENTITY-A',
      'user-1',
      '2026-07',
      SAMPLE_SCAN,
      'vi',
      () => 2000,
    );
    expect(first).toEqual({
      ai: 'used',
      summary: 'Cần rà soát 1 cảnh báo kỳ 2026-07 (lần 1) với tổng rủi ro 2.400.000 VND.',
      fallback: false,
    });
    expect(second).toEqual(first);
    expect(received).toHaveLength(1);
    expect(JSON.stringify(received[0])).not.toContain('0100000000');

    // Distinct legalEntityId under the same org and identical scan facts must NOT reuse entity-a's cached entry (#11043).
    const otherEntity = await explainSupplierRiskSummary(
      ai,
      'org-1',
      'entity-b',
      'user-1',
      '2026-07',
      SAMPLE_SCAN,
      'vi',
      () => 2500,
    );
    expect(otherEntity.summary).toContain('lần 2');
    expect(received).toHaveLength(2);
    expect(ai.kept.size).toBe(2);

    // Expired entry is deleted on read even when the refresh call refuses output (#11043).
    let expiredCallCount = 0;
    const expiringAi = supplierRiskSummaryAi(
      {
        supplierRiskSummary: async () =>
          expiredCallCount++ === 0
            ? {
                kind: 'summary',
                summary: 'Cần rà soát 1 cảnh báo kỳ 2026-07 với tổng rủi ro 2.400.000 VND.',
              }
            : { kind: 'none', code: 'UNHEDGED' },
      },
      new DraftBudget(),
    );
    const warm = await explainSupplierRiskSummary(
      expiringAi,
      'org-1',
      'entity-a',
      'user-1',
      '2026-07',
      SAMPLE_SCAN,
      'vi',
      () => 1000,
    );
    expect(warm.ai).toBe('used');
    expect(expiringAi.kept.size).toBe(1);

    const staleRead = await explainSupplierRiskSummary(
      expiringAi,
      'org-1',
      'entity-a',
      'user-1',
      '2026-07',
      SAMPLE_SCAN,
      'vi',
      () => 1000 + SUPPLIER_RISK_SUMMARY_KEEP_MS,
    );
    expect(staleRead.ai).toBe('failed');
    expect(staleRead.fallback).toBe(true);
    expect(expiringAi.kept.size).toBe(0);

    const cappedAi = supplierRiskSummaryAi(
      {
        supplierRiskSummary: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const cappedOut = await explainSupplierRiskSummary(
      cappedAi,
      'org-1',
      'entity-1',
      'user-1',
      '2026-07',
      SAMPLE_SCAN,
      'en',
    );
    expect(cappedOut.ai).toBe('budget');
    expect(cappedOut.fallback).toBe(true);
    expect(cappedOut.summary).toContain('2.400.000');
  });
});
