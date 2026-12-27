// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel API Capitalization Guard AI enrichment, PII stripping, budget fallback, and caching (#10815).
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import { detectCapitalizationCandidates } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  buildCapitalizationGuardFacts,
  capitalizationGuardAi,
  enrichCapitalizationGuardWithLy,
} from '../src/finance-capitalization-guard-ai.ts';

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LE_ID = '11111111-1111-4111-8111-111111111111';
const ENTRY_ID = '22222222-2222-4222-8222-222222222221';

function sampleReport() {
  return detectCapitalizationCandidates({
    legalEntityId: LE_ID,
    regime: 'tt133',
    chartVersion: '2026.1',
    fromDate: '2026-03-01',
    toDate: '2026-03-31',
    lockedThrough: null,
    openFallbackDate: '2026-03-31',
    lines: [
      {
        entryId: ENTRY_ID,
        lineNo: 1,
        entryDate: '2026-03-10',
        sourceType: 'finance.purchase_document',
        sourceId: '44444444-4444-4444-8444-444444444441',
        invoiceNumber: '0000123',
        invoiceSeries: '1C26TAA',
        partyId: '55555555-5555-4555-8555-555555555551',
        partyName: 'Công ty TNHH Truyền Thông Sao Mai',
        partyTaxCode: '0100000000',
        accountCode: '6421',
        debitAmount: '40000000',
        creditAmount: '0',
        description:
          'HĐ 0000123 Công ty TNHH Truyền Thông Sao Mai MST 0100000000 - Dịch vụ quảng cáo marketing tháng 03',
      },
    ],
    priorReclassifications: [],
  });
}

describe('finance-capitalization-guard-ai (#10815)', () => {
  it('builds strictly PII-free facts without vendor name, MST, invoice number, or exact VND amount', () => {
    const report = sampleReport();
    const { facts } = buildCapitalizationGuardFacts(report.candidates, 'vi');
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('Sao Mai');
    expect(serialized).not.toContain('0100000000');
    expect(serialized).not.toContain('0000123');
    expect(serialized).not.toContain('40000000');
    expect(facts.candidates[0]).toEqual({
      row: 1,
      sanitizedDescription: expect.stringContaining('Dịch vụ quảng cáo marketing'),
      amountBand: '30m_to_100m',
      accountPrefix: '642',
    });
  });

  it('returns deterministic fallback cleanly when AI is off or budget is exhausted', async () => {
    const report = sampleReport();
    const offAi = capitalizationGuardAi(null, new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 20 }));
    const offRes = await enrichCapitalizationGuardWithLy(offAi, ORG_ID, USER_ID, report, 'vi');
    expect(offRes.ai).toBe('off');
    expect(offRes.fallback).toBe(true);
    expect(offRes.candidates[0]?.classification.source).toBe('deterministic');
    expect(offRes.candidates[0]?.classification.verdict).toBe('tscd_211_213');

    const cappedAi = capitalizationGuardAi(
      {
        classifyCapitalizationGuard: async () => {
          throw new AiBudgetExhaustedError('org', 'monthly budget spent');
        },
      },
      new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 20 }),
    );
    const cappedRes = await enrichCapitalizationGuardWithLy(cappedAi, ORG_ID, USER_ID, report, 'vi');
    expect(cappedRes.ai).toBe('budget');
    expect(cappedRes.fallback).toBe(true);
    expect(cappedRes.candidates[0]?.classification.source).toBe('deterministic');
  });

  it('applies valid AI classification without altering deterministic reclassificationProposal and caches repeated reads', async () => {
    const report = sampleReport();
    let calls = 0;
    const ai = capitalizationGuardAi(
      {
        classifyCapitalizationGuard: async () => {
          calls += 1;
          return {
            kind: 'suggestions',
            items: [
              {
                row: 1,
                verdict: 'valid_period_service',
                usefulLifeMonths: null,
                confidence: 'medium',
                reason: 'Gợi ý đây có thể là dịch vụ marketing trong kỳ hợp lệ, không phải TSCĐ.',
              },
            ],
          };
        },
      },
      new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 20 }),
    );

    const first = await enrichCapitalizationGuardWithLy(ai, ORG_ID, USER_ID, report, 'vi', () => 1_000);
    const second = await enrichCapitalizationGuardWithLy(ai, ORG_ID, USER_ID, report, 'vi', () => 2_000);

    expect(calls).toBe(1);
    expect(first.ai).toBe('used');
    expect(first.fallback).toBe(false);
    expect(first.candidates[0]?.classification.source).toBe('ai');
    expect(first.candidates[0]?.classification.verdict).toBe('valid_period_service');
    expect(first.candidates[0]?.classification.usefulLifeMonths).toBeNull();
    // Deterministic proposal remains intact and human-approved.
    expect(first.candidates[0]?.reclassificationProposal).toEqual(report.candidates[0]?.reclassificationProposal);
    expect(second.candidates[0]?.classification.verdict).toBe('valid_period_service');
  });

  it('propagates isGlobal: true to AI classifier for Global orgs including Global+VND on fallback TT133 chart (#12440)', async () => {
    const globalVndReport = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      bookCurrency: 'VND',
      localizationPack: 'global',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      lockedThrough: null,
      openFallbackDate: '2026-03-31',
      language: 'en',
      lines: [
        {
          entryId: ENTRY_ID,
          lineNo: 1,
          entryDate: '2026-03-10',
          sourceType: 'finance.purchase_document',
          sourceId: '44444444-4444-4444-8444-444444444441',
          invoiceNumber: 'INV-900',
          invoiceSeries: null,
          partyId: '55555555-5555-4555-8555-555555555551',
          partyName: 'Acme Hardware Corp.',
          partyTaxCode: null,
          accountCode: '6422',
          debitAmount: '40000000',
          creditAmount: '0',
          description: 'Dell rack server',
        },
      ],
      priorReclassifications: [],
    });

    expect(globalVndReport.localizationPack).toBe('global');
    let seenIsGlobal: boolean | undefined;
    const ai = capitalizationGuardAi(
      {
        classifyCapitalizationGuard: async (facts) => {
          seenIsGlobal = facts.isGlobal;
          return {
            kind: 'suggestions',
            items: [
              {
                row: 1,
                verdict: 'tscd_211_213',
                usefulLifeMonths: 36,
                confidence: 'medium',
                reason: 'Suggested fixed asset capitalization to 211 over 36 months per policy.',
              },
            ],
          };
        },
      },
      new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 20 }),
    );

    const enriched = await enrichCapitalizationGuardWithLy(ai, ORG_ID, USER_ID, globalVndReport, 'en', () => 1_000);
    expect(seenIsGlobal).toBe(true);
    expect(enriched.ai).toBe('used');
  });
});
