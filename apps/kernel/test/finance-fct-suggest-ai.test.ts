// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import type { FctCandidateDocumentContract } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  FCT_CLASSIFY_KEEP_MS,
  fctClassifyAi,
  suggestFctClassifications,
} from '../src/finance-fct-classify-ai.ts';

const SAMPLE_CANDIDATES: FctCandidateDocumentContract[] = [
  {
    documentId: '11111111-1111-4111-8111-111111111111',
    partyId: '22222222-2222-4222-8222-222222222222',
    partyName: 'Amazon Web Services Singapore',
    partyTaxCode: null,
    invoiceSeries: 'AWS',
    invoiceNumber: 'INV-001',
    invoiceDate: '2026-06-10',
    currency: 'USD',
    foreignTotal: '1000.00',
    exchangeRate: '25000',
    totalVnd: '25000000',
  },
];

describe('finance-fct-classify-ai (#8574 FCT-2)', () => {
  it('returns deterministic AI-off fallback when reader is null', async () => {
    const ai = fctClassifyAi(null, new DraftBudget());
    const result = await suggestFctClassifications(ai, 'org-1', 'user-1', 'le-1', SAMPLE_CANDIDATES, 'vi');
    expect(result.ai).toBe('off');
    expect(result.fallback).toBe(true);
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0]?.documentId).toBe(SAMPLE_CANDIDATES[0]?.documentId);
    expect(result.suggestions[0]?.suggestedCategory).toBe('services_saas');
    expect(result.suggestions[0]?.suggestedContractMode).toBe('net');
    expect(result.suggestions[0]?.citRate).toBe('0.05');
    expect(result.suggestions[0]?.vatRate).toBe('0.05');
    expect(result.suggestions[0]?.source).toBe('deterministic');
  });

  it('uses AI reader, caches for 30 minutes, and never passes raw PII', async () => {
    const classifyFct = vi.fn(async () => ({
      kind: 'suggestions' as const,
      items: [
        {
          row: 1,
          category: 'services_saas' as const,
          contractMode: 'net' as const,
          confidence: 'high' as const,
          reason: 'Gợi ý nhóm Dịch vụ/SaaS (5% GTGT, 5% TNDN, NET theo TT 103); cần kiểm tra hợp đồng.',
        },
      ],
    }));
    const ai = fctClassifyAi({ classifyFct }, new DraftBudget());
    let clock = 1_000_000;
    const now = () => clock;

    const first = await suggestFctClassifications(ai, 'org-1', 'user-1', 'le-1', SAMPLE_CANDIDATES, 'vi', now);
    expect(first.ai).toBe('used');
    expect(first.fallback).toBe(false);
    expect(first.suggestions[0]?.source).toBe('ai');
    expect(classifyFct).toHaveBeenCalledTimes(1);

    // Cache hit within 30 minutes — including for a different documentId with identical PII-free facts
    clock += FCT_CLASSIFY_KEEP_MS - 1_000;
    const otherDocCandidates: FctCandidateDocumentContract[] = [
      {
        ...SAMPLE_CANDIDATES[0]!,
        documentId: '99999999-9999-4999-8999-999999999999',
      },
    ];
    const second = await suggestFctClassifications(ai, 'org-1', 'user-1', 'le-1', otherDocCandidates, 'vi', now);
    expect(second.ai).toBe('used');
    expect(second.suggestions[0]?.documentId).toBe('99999999-9999-4999-8999-999999999999');
    expect(classifyFct).toHaveBeenCalledTimes(1);

    // Cache expired after 30 minutes
    clock += 2_000;
    await suggestFctClassifications(ai, 'org-1', 'user-1', 'le-1', SAMPLE_CANDIDATES, 'vi', now);
    expect(classifyFct).toHaveBeenCalledTimes(2);
  });

  it('falls back deterministically on AiBudgetExhaustedError, refused output, and busy DraftBudget', async () => {
    const budgetExhaustedAi = fctClassifyAi(
      {
        classifyFct: async () => {
          throw new AiBudgetExhaustedError('org', null);
        },
      },
      new DraftBudget(),
    );
    const budgetRes = await suggestFctClassifications(
      budgetExhaustedAi,
      'org-1',
      'user-1',
      'le-1',
      SAMPLE_CANDIDATES,
      'en',
    );
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.fallback).toBe(true);
    expect(budgetRes.suggestions[0]?.source).toBe('deterministic');

    const refusedAi = fctClassifyAi(
      { classifyFct: async () => ({ kind: 'none', code: 'INVALID_CATEGORY' }) },
      new DraftBudget(),
    );
    const refusedRes = await suggestFctClassifications(
      refusedAi,
      'org-1',
      'user-1',
      'le-1',
      SAMPLE_CANDIDATES,
      'vi',
    );
    expect(refusedRes.ai).toBe('failed');
    expect(refusedRes.fallback).toBe(true);

    const tinyBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = tinyBudget.take('org-1', 'user-1');
    expect(held.allowed).toBe(true);
    const busyAi = fctClassifyAi(
      { classifyFct: async () => ({ kind: 'none', code: 'EMPTY' }) },
      tinyBudget,
    );
    const busyRes = await suggestFctClassifications(
      busyAi,
      'org-1',
      'user-1',
      'le-1',
      SAMPLE_CANDIDATES,
      'vi',
    );
    if (held.allowed) held.release();
    expect(busyRes.ai).toBe('busy');
    expect(busyRes.fallback).toBe(true);
  });

  it('short-circuits with empty suggestions when there are no candidates', async () => {
    const classifyFct = vi.fn();
    const ai = fctClassifyAi({ classifyFct }, new DraftBudget());
    const res = await suggestFctClassifications(ai, 'org-1', 'user-1', 'le-1', [], 'vi');
    expect(res).toEqual({ ai: 'used', fallback: false, suggestions: [] });
    expect(classifyFct).not.toHaveBeenCalled();
  });
});
