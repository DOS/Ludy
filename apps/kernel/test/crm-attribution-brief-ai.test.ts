// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Uy monthly attribution brief orchestrator (#12390, Wave F4):
// Verifies 100% deterministic AI-off fallback parity across empty, ai_off (!reader / auto_draft=false),
// paused (kill switches), budget (pre-check & AiBudgetExhaustedError refund), busy (DraftBudget), and refused states.
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import type { AttributionBriefSourceOutput } from '@ludy/mod-crm';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { attributionBriefAi, summarizeAttributionBriefWithUy } from '../src/crm-attribution-brief-ai.ts';

const FIXED_NOW = () => new Date('2027-02-01T08:00:00.000Z');

function makeSource(overrides: Partial<AttributionBriefSourceOutput> = {}): AttributionBriefSourceOutput {
  return {
    days: 30,
    model: 'first',
    from: '2027-01-02',
    to: '2027-02-01',
    language: 'vi',
    hasConnectedAds: false,
    aiStopped: false,
    aiAutoDraftOff: false,
    aiBudgetSpent: false,
    totals: {
      leads: 10,
      deals: 5,
      wonDeals: 2,
      conversionPct: '20.0',
      revenueByCurrency: [{ currency: 'VND', revenue: '20000000', wonDeals: 2 }],
      adSpendByCurrency: [],
    },
    topRows: [
      {
        sourceKind: 'landing_page',
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'tet',
        leads: 10,
        deals: 5,
        wonDeals: 2,
        conversionPct: '20.0',
        revenueByCurrency: [{ currency: 'VND', revenue: '20000000', wonDeals: 2 }],
        adSpendByCurrency: [],
        roasByCurrency: [],
      },
    ],
    allowedFigures: ['10', '2', '20.0', '20000000', '30', '5'],
    deterministicSummary: 'Trong 30 ngày qua (mô hình chạm đầu tiên): ghi nhận 10 khách tiềm năng, 5 cơ hội và 2 deal thắng (tỷ lệ chốt 20.0%).',
    deterministicTakeaways: ['Nguồn nổi bật: landing_page (facebook / tet) mang về 10 khách, 2 deal thắng (20.0%).'],
    ...overrides,
  };
}

describe('summarizeAttributionBriefWithUy (#12390)', () => {
  it('returns AI summary when enabled and grounded', async () => {
    const summarizeAttributionBrief = vi.fn().mockResolvedValue({
      kind: 'ok' as const,
      summary: 'Trong 30 ngày qua có 10 khách tiềm năng và 2 deal thắng đạt 20000000 VND.',
      takeaways: ['Kênh landing_page đạt tỷ lệ chốt 20.0%.'],
      tainted: true as const,
    });
    const ai = attributionBriefAi({ summarizeAttributionBrief }, new DraftBudget());
    const result = await summarizeAttributionBriefWithUy(ai, 'org-1', 'user-1', { readSource: async () => makeSource() }, FIXED_NOW);
    expect(result).toEqual({
      days: 30,
      model: 'first',
      from: '2027-01-02',
      to: '2027-02-01',
      aiState: 'ok',
      summary: 'Trong 30 ngày qua có 10 khách tiềm năng và 2 deal thắng đạt 20000000 VND.',
      takeaways: ['Kênh landing_page đạt tỷ lệ chốt 20.0%.'],
      deterministicFallback: false,
      generatedAt: '2027-02-01T08:00:00.000Z',
    });
    expect(summarizeAttributionBrief).toHaveBeenCalledTimes(1);
  });

  it('returns deterministic fallback without calling AI for empty, ai_off, paused, and budget states', async () => {
    const summarizeAttributionBrief = vi.fn();
    const cases: Array<{ label: string; reader: boolean; overrides: Partial<AttributionBriefSourceOutput>; expectedState: string }> = [
      { label: 'empty', reader: true, overrides: { topRows: [], totals: { leads: 0, deals: 0, wonDeals: 0, conversionPct: '0.0', revenueByCurrency: [], adSpendByCurrency: [] } }, expectedState: 'empty' },
      { label: 'no reader', reader: false, overrides: {}, expectedState: 'ai_off' },
      { label: 'auto_draft off', reader: true, overrides: { aiAutoDraftOff: true }, expectedState: 'ai_off' },
      { label: 'kill switch', reader: true, overrides: { aiStopped: true }, expectedState: 'paused' },
      { label: 'budget spent', reader: true, overrides: { aiBudgetSpent: true }, expectedState: 'budget' },
    ];

    for (const c of cases) {
      const source = makeSource(c.overrides);
      const ai = attributionBriefAi(c.reader ? { summarizeAttributionBrief } : null, new DraftBudget());
      const res = await summarizeAttributionBriefWithUy(ai, 'org-1', 'user-1', { readSource: async () => source }, FIXED_NOW);
      expect(res.aiState, c.label).toBe(c.expectedState);
      expect(res.deterministicFallback, c.label).toBe(true);
      expect(res.summary, c.label).toBe(source.deterministicSummary);
      expect(res.takeaways, c.label).toEqual(source.deterministicTakeaways);
    }
    expect(summarizeAttributionBrief).not.toHaveBeenCalled();
  });

  it('falls back deterministically when DraftBudget denies, model refuses, or AiBudgetExhaustedError throws', async () => {
    const source = makeSource();

    // Busy (rate limit)
    const busyBudget = { take: () => ({ allowed: false, release: () => {} }) } as unknown as DraftBudget;
    const busyRes = await summarizeAttributionBriefWithUy(
      attributionBriefAi({ summarizeAttributionBrief: vi.fn() }, busyBudget),
      'org-1',
      'user-1',
      { readSource: async () => source },
      FIXED_NOW,
    );
    expect(busyRes.aiState).toBe('busy');
    expect(busyRes.deterministicFallback).toBe(true);

    // Refused (taint / ungrounded figures)
    const refusedRes = await summarizeAttributionBriefWithUy(
      attributionBriefAi(
        { summarizeAttributionBrief: vi.fn().mockResolvedValue({ kind: 'refused' as const, code: 'TAINT' as const }) },
        new DraftBudget(),
      ),
      'org-1',
      'user-1',
      { readSource: async () => source },
      FIXED_NOW,
    );
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.deterministicFallback).toBe(true);
    expect(refusedRes.summary).toBe(source.deterministicSummary);

    // Runtime AiBudgetExhaustedError refunds DraftBudget ticket
    const refund = vi.fn();
    const release = vi.fn();
    const budgetStub = { take: () => ({ allowed: true, refund, release }) } as unknown as DraftBudget;
    const exhaustedRes = await summarizeAttributionBriefWithUy(
      attributionBriefAi(
        { summarizeAttributionBrief: vi.fn().mockRejectedValue(new AiBudgetExhaustedError('org', '2027-07-01T00:00:00Z')) },
        budgetStub,
      ),
      'org-1',
      'user-1',
      { readSource: async () => source },
      FIXED_NOW,
    );
    expect(exhaustedRes.aiState).toBe('budget');
    expect(exhaustedRes.deterministicFallback).toBe(true);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
