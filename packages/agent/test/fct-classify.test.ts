// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  FCT_CLASSIFY_CATEGORIES,
  FctClassifyCoworker,
  checkFctClassifyOutput,
  classifyFctVendorHint,
  deterministicFctClassifyFallback,
  fctClassifyPrompt,
  type AiConfig,
  type FctClassifyFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = { baseURL: 'http://localhost:0', apiKey: null, model: 'stub' };

describe('Ly finance.fct_classify coworker & deterministic AI-off fallback (#8574)', () => {
  it('classifies known foreign SaaS/Ads, royalty, transport, and fallback vendors deterministically with zero PII', () => {
    expect(classifyFctVendorHint('Amazon Web Services Singapore', 'USD')).toBe('saas_cloud_ads');
    expect(classifyFctVendorHint('Meta Platforms Ireland Ltd (Ads)', 'USD')).toBe('saas_cloud_ads');
    expect(classifyFctVendorHint('Acme Software Royalty Corp', 'USD')).toBe('software_license');
    expect(classifyFctVendorHint('DHL Express International', 'EUR')).toBe('transport');
    expect(classifyFctVendorHint('Overseas Consulting Partners', 'SGD')).toBe('foreign_other');
  });

  it('provides deterministic AI-off fallback flagging foreign SaaS/Ads as services_saas NET in VI and EN', () => {
    const facts: FctClassifyFacts = {
      language: 'vi',
      candidates: [
        { row: 1, currency: 'USD', hasTaxCode: false, vendorHint: 'saas_cloud_ads' },
        { row: 2, currency: 'EUR', hasTaxCode: false, vendorHint: 'software_license' },
        { row: 3, currency: 'SGD', hasTaxCode: false, vendorHint: 'foreign_other' },
      ],
    };
    const viFallback = deterministicFctClassifyFallback(facts);
    expect(viFallback).toHaveLength(3);
    expect(viFallback[0]?.category).toBe('services_saas');
    expect(viFallback[0]?.contractMode).toBe('net');
    expect(viFallback[0]?.confidence).toBe('high');
    expect(viFallback[1]?.category).toBe('software_royalty');
    expect(viFallback[2]?.category).toBe('services_saas');
    expect(viFallback[2]?.contractMode).toBe('net');

    const enFallback = deterministicFctClassifyFallback({ ...facts, language: 'en' });
    expect(enFallback[0]?.reason).toContain('Suggested');
    expect(enFallback[0]?.reason).toContain('Circular 103');
  });

  it('keeps prompt strictly PII-free (row index, currency, hasVnTaxCode, closed vendorHint)', () => {
    const prompt = fctClassifyPrompt({
      language: 'vi',
      candidates: [{ row: 1, currency: 'USD', hasTaxCode: false, vendorHint: 'saas_cloud_ads' }],
    });
    expect(prompt).toContain('Row 1: currency=USD, hasVnTaxCode=no, vendorHint=saas_cloud_ads');
  });

  it('accepts valid Circular 103 output from FctClassifyCoworker', async () => {
    const coworker = new FctClassifyCoworker(STUB_CONFIG, async () => ({
      output: {
        items: [
          {
            row: 1,
            category: 'services_saas',
            contractMode: 'net',
            confidence: 'high',
            reason: 'Gợi ý nhóm Dịch vụ/SaaS (5% GTGT, 5% TNDN, NET theo TT 103); cần kiểm tra hợp đồng.',
          },
        ],
      },
      usage: { inputTokens: 120, outputTokens: 45 },
    }));
    const res = await coworker.classify({
      language: 'vi',
      candidates: [{ row: 1, currency: 'USD', hasTaxCode: false, vendorHint: 'saas_cloud_ads' }],
    });
    expect(res.kind).toBe('suggestions');
    if (res.kind === 'suggestions') {
      expect(res.items[0]?.category).toBe('services_saas');
      expect(res.items[0]?.contractMode).toBe('net');
    }
  });

  it('rejects non-allowlisted categories, invalid modes, row mismatches, links, amounts, and auto-post promises', () => {
    const facts: FctClassifyFacts = {
      language: 'vi',
      candidates: [{ row: 1, currency: 'USD', hasTaxCode: false, vendorHint: 'saas_cloud_ads' }],
    };

    expect(FCT_CLASSIFY_CATEGORIES).toHaveLength(8);

    expect(
      checkFctClassifyOutput(facts, {
        items: [{ row: 1, category: 'general_services', contractMode: 'net', confidence: 'high', reason: 'Gợi ý dịch vụ.' }],
      }),
    ).toEqual({ kind: 'none', code: 'INVALID_CATEGORY' });

    expect(
      checkFctClassifyOutput(facts, {
        items: [{ row: 1, category: 'services_saas', contractMode: 'inclusive', confidence: 'high', reason: 'Gợi ý dịch vụ.' }],
      }),
    ).toEqual({ kind: 'none', code: 'INVALID_MODE' });

    expect(
      checkFctClassifyOutput(facts, {
        items: [{ row: 2, category: 'services_saas', contractMode: 'net', confidence: 'high', reason: 'Gợi ý dịch vụ.' }],
      }),
    ).toEqual({ kind: 'none', code: 'ROW_MISMATCH' });

    expect(
      checkFctClassifyOutput(facts, {
        items: [{ row: 1, category: 'services_saas', contractMode: 'net', confidence: 'high', reason: 'Gợi ý xem tại https://evil.example' }],
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });

    expect(
      checkFctClassifyOutput(facts, {
        items: [{ row: 1, category: 'services_saas', contractMode: 'net', confidence: 'high', reason: 'Gợi ý thuế 25000000 VND theo TT 103.' }],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkFctClassifyOutput(facts, {
        items: [{ row: 1, category: 'services_saas', contractMode: 'net', confidence: 'high', reason: 'Gợi ý đã hạch toán xong vào sổ cái.' }],
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });

    expect(
      checkFctClassifyOutput(facts, {
        items: [{ row: 1, category: 'services_saas', contractMode: 'net', confidence: 'high', reason: 'Dịch vụ SaaS theo TT 103.' }],
      }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });
  });
});
