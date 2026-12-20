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
  baseUrl: 'http://127.0.0.1:1/v1',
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
  language: 'vi',
};

describe('finance.supplier_risk_summary (#10814)', () => {
  it('registers finance.supplier_risk_summary under finance budget in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.supplier_risk_summary']).toBe('finance');
  });

  it('sends strictly aggregate counts and VND exposure totals in prompt (zero PII fields)', () => {
    const prompt = supplierRiskSummaryPrompt(SAMPLE_FACTS);
    expect(prompt).toContain('month=2026-07');
    expect(prompt).toContain('totalFindings=3');
    expect(prompt).toContain('totalVatExposureVnd=2400000');
    expect(prompt).toContain('totalCitExposureVnd=4800000');
    expect(prompt).toContain('totalExposureVnd=7200000');
    expect(prompt).not.toMatch(/seller|vendor|party|taxCode|mst|description|invoiceNumber/i);
  });

  it('provides deterministic VI and EN fallback summaries that pass output validation', () => {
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

    const cleanFacts: SupplierRiskSummaryFacts = {
      ...SAMPLE_FACTS,
      totalFindings: 0,
      highCount: 0,
      mediumCount: 0,
      split5mCount: 0,
      roundServiceCount: 0,
      riskyMstCount: 0,
      affectedDocumentCount: 0,
      totalVatExposureVnd: '0',
      totalCitExposureVnd: '0',
      totalExposureVnd: '0',
    };
    const cleanFallback = deterministicSupplierRiskSummaryFallback(cleanFacts);
    expect(checkSupplierRiskSummaryOutput(cleanFacts, { summary: cleanFallback }).kind).toBe('summary');
  });

  it('accepts grounded hedged model output and rejects ungrounded numbers, promises, and links', async () => {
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

    expect(
      checkSupplierRiskSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 99 cảnh báo với rủi ro 999.000.000 VND.',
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
