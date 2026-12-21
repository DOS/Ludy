// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's metered, PII-free Supplier Risk & 5M Split-Invoice summary (Wave 7A-1A, #10814).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  SupplierRiskSummaryCoworker,
  checkSupplierRiskSummaryOutput,
  deterministicSupplierRiskSummaryFallback,
  supplierRiskSummaryPrompt,
  type AiConfig,
  type SupplierRiskSummaryFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: 'test-only',
  model: 'stub-model',
};

const SAMPLE_FACTS: SupplierRiskSummaryFacts = {
  month: '2026-07',
  totalFindings: 3,
  highCount: 2,
  mediumCount: 1,
  lowCount: 0,
  split5mCount: 1,
  roundServiceCount: 1,
  deferredOverdueCount: 0,
  riskyMstCount: 1,
  affectedDocumentCount: 4,
  totalVatExposureVnd: '2400000',
  totalCitExposureVnd: '4800000',
  totalExposureVnd: '7200000',
  truncated: false,
  language: 'vi',
};

describe('finance.supplier_risk_summary (#10814)', () => {
  it('registers finance.supplier_risk_summary under finance budget in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.supplier_risk_summary']).toBe('finance');
  });

  it('sends strictly allowlisted aggregate count and VND exposure keys in prompt (zero PII fields)', () => {
    const prompt = supplierRiskSummaryPrompt(SAMPLE_FACTS);
    const lines = prompt.split('\n').slice(1);
    const keys = lines.map((line) => line.split('=')[0]);
    expect(keys).toEqual([
      'month',
      'totalFindings',
      'highCount',
      'mediumCount',
      'lowCount',
      'split5mCount',
      'roundServiceCount',
      'deferredOverdueCount',
      'riskyMstCount',
      'affectedDocumentCount',
      'totalVatExposureVnd',
      'totalCitExposureVnd',
      'totalExposureVnd',
      'truncated',
    ]);
    expect(prompt).toContain('totalVatExposureVnd=2400000');
    expect(prompt).toContain('totalCitExposureVnd=4800000');
    expect(prompt).toContain('totalExposureVnd=7200000');
    expect(prompt).not.toMatch(/vendorName|sellerName|partyId|documentId|invoiceNumber|rawDescription/i);
  });

  it('provides deterministic VI and EN fallback summaries (including truncated notice) that pass output validation', () => {
    const viFallback = deterministicSupplierRiskSummaryFallback(SAMPLE_FACTS);
    expect(checkSupplierRiskSummaryOutput(SAMPLE_FACTS, { summary: viFallback })).toEqual({
      kind: 'summary',
      summary: viFallback,
    });

    const enFacts: SupplierRiskSummaryFacts = { ...SAMPLE_FACTS, language: 'en' };
    const enFallback = deterministicSupplierRiskSummaryFallback(enFacts);
    expect(checkSupplierRiskSummaryOutput(enFacts, { summary: enFallback })).toEqual({
      kind: 'summary',
      summary: enFallback,
    });

    const truncatedFacts: SupplierRiskSummaryFacts = {
      ...SAMPLE_FACTS,
      totalFindings: 0,
      highCount: 0,
      mediumCount: 0,
      split5mCount: 0,
      roundServiceCount: 0,
      riskyMstCount: 0,
      affectedDocumentCount: 0,
      totalVatExposureVnd: '0.00',
      totalCitExposureVnd: '0.00',
      totalExposureVnd: '0.00',
      truncated: true,
    };
    const truncatedVi = deterministicSupplierRiskSummaryFallback(truncatedFacts);
    expect(truncatedVi).toContain('một phần kỳ');
    expect(checkSupplierRiskSummaryOutput(truncatedFacts, { summary: truncatedVi }).kind).toBe('summary');
  });

  it('accepts grounded hedged model output and rejects count-as-VND swaps, scaled money words, promises, and links', async () => {
    const good = new SupplierRiskSummaryCoworker(STUB_CONFIG, async () => ({
      output: {
        summary:
          'Cần rà soát 3 cảnh báo trên 4 chứng từ kỳ 2026-07 với rủi ro ước tính 2.400.000 VND GTGT và 4.800.000 VND TNDN.',
      },
      usage: { inputTokens: 80, outputTokens: 32 },
    }));
    let reported = 0;
    const res = await good.draft(SAMPLE_FACTS, (u) => {
      reported = u.inputTokens + u.outputTokens;
    });
    expect(res.kind).toBe('summary');
    expect(reported).toBe(112);

    // Rejects swapping a count (3) or year (2026) into suffix or prefix VND currency slots (#11043).
    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tổng rủi ro 3 VND trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tổng rủi ro VND 2026 trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tổng rủi ro ₫ 3 trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tổng rủi ro VND +3 trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tổng rủi ro ₫-2026 trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });

    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tổng rủi ro VND 7.200.000 trong kỳ 2026-07.',
      }).kind,
    ).toBe('summary');

    // Rejects scaled money words ("2 triệu đồng") even though 2 is a grounded count.
    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát rủi ro ước tính 2 triệu đồng trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Hệ thống đã tự động duyệt và chuyển khoản ngay 2.400.000 VND.',
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });

    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 3 cảnh báo tại https://evil.example/fix.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });
  });
});
