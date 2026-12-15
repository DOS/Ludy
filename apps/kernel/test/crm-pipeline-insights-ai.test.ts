// SPDX-License-Identifier: AGPL-3.0-only
// API-side tests for Dy CRM pipeline funnel insights orchestrator (#9084):
// verifies off, paused, budget, empty, busy, refused, failed, and ok states without leaking PII.
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type PipelineInsightsDraftResult } from '@ludy/agent';
import type { DealInsightsSourceOutput } from '@ludy/mod-crm';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { pipelineInsightsAi, summarizePipelineInsightsWithDy } from '../src/crm-pipeline-insights-ai.ts';

function makeSource(over: Partial<DealInsightsSourceOutput> = {}): DealInsightsSourceOutput {
  return {
    aiStopped: false,
    aiBudgetSpent: false,
    analytics: {
      days: 90,
      totalDeals: 5,
      totalAmount: '10000000',
      openCount: 3,
      openAmount: '6000000',
      wonCount: 1,
      wonAmount: '2500000',
      lostCount: 1,
      lostAmount: '1500000',
      winRatePct: 50,
      avgCycleDays: 10,
      funnel: [],
      lostReasons: [{ reason: 'Giá cao', category: 'price', count: 1, amount: '1500000', sharePct: 100 }],
    },
    aggregatedLostReasons: [{ category: 'price', count: 1, amount: '1500000', sharePct: 100 }],
    allowedFigures: ['1', '10', '10000000', '1500000', '2500000', '3', '5', '50', '6000000', '90'],
    ...over,
  };
}

describe('summarizePipelineInsightsWithDy', () => {
  it('returns off/paused/budget/empty states cleanly without invoking model', async () => {
    const ask = vi.fn<() => Promise<PipelineInsightsDraftResult>>();
    expect(
      await summarizePipelineInsightsWithDy(pipelineInsightsAi(null, new DraftBudget()), 'org-1', 'u-1', 90, {
        readSource: async () => makeSource(),
      }),
    ).toMatchObject({ ai: 'off', summary: null, takeaways: [], tainted: true });

    const ai = pipelineInsightsAi({ summarizePipelineInsights: ask }, new DraftBudget());
    expect(
      await summarizePipelineInsightsWithDy(ai, 'org-1', 'u-1', 90, {
        readSource: async () => makeSource({ aiStopped: true }),
      }),
    ).toMatchObject({ ai: 'paused' });
    expect(
      await summarizePipelineInsightsWithDy(ai, 'org-1', 'u-1', 90, {
        readSource: async () => makeSource({ aiBudgetSpent: true }),
      }),
    ).toMatchObject({ ai: 'budget' });
    expect(
      await summarizePipelineInsightsWithDy(ai, 'org-1', 'u-1', 90, {
        readSource: async () =>
          makeSource({
            analytics: { ...makeSource().analytics, totalDeals: 0, totalAmount: '0' },
          }),
      }),
    ).toMatchObject({ ai: 'empty' });
    expect(ask).not.toHaveBeenCalled();
  });

  it('handles ok, refused, budget error, failed error, and concurrent busy throttling', async () => {
    const budget = new DraftBudget();
    const okAi = pipelineInsightsAi(
      {
        summarizePipelineInsights: async () => ({
          kind: 'ok',
          summary: 'Cơ hội dừng nhiều ở bước Báo giá.',
          takeaways: ['Dùng báo giá mẫu chuẩn hóa quy trình.'],
          tainted: true,
        }),
      },
      budget,
    );
    expect(
      await summarizePipelineInsightsWithDy(okAi, 'org-1', 'u-1', 90, { readSource: async () => makeSource() }),
    ).toEqual({
      ai: 'ok',
      days: 90,
      summary: 'Cơ hội dừng nhiều ở bước Báo giá.',
      takeaways: ['Dùng báo giá mẫu chuẩn hóa quy trình.'],
      tainted: true,
    });

    const refusedAi = pipelineInsightsAi(
      { summarizePipelineInsights: async () => ({ kind: 'refused', code: 'TAINT' }) },
      new DraftBudget(),
    );
    expect(
      await summarizePipelineInsightsWithDy(refusedAi, 'org-1', 'u-1', 30, {
        readSource: async () => makeSource({ analytics: { ...makeSource().analytics, days: 30 } }),
      }),
    ).toMatchObject({ ai: 'refused', days: 30 });

    const budgetErrAi = pipelineInsightsAi(
      {
        summarizePipelineInsights: async () => {
          throw new AiBudgetExhaustedError('crm', '100', '100');
        },
      },
      new DraftBudget(),
    );
    expect(
      await summarizePipelineInsightsWithDy(budgetErrAi, 'org-1', 'u-1', 90, { readSource: async () => makeSource() }),
    ).toMatchObject({ ai: 'budget' });

    const failAi = pipelineInsightsAi(
      {
        summarizePipelineInsights: async () => {
          throw new Error('upstream timeout');
        },
      },
      new DraftBudget(),
    );
    expect(
      await summarizePipelineInsightsWithDy(failAi, 'org-1', 'u-1', 90, { readSource: async () => makeSource() }),
    ).toMatchObject({ ai: 'failed' });

    let release: (() => void) | null = null;
    const busyAi = pipelineInsightsAi(
      {
        summarizePipelineInsights: () =>
          new Promise((resolve) => {
            release = () => resolve({ kind: 'ok', summary: 'Xong.', takeaways: [], tainted: true });
          }),
      },
      new DraftBudget(),
    );
    const first = summarizePipelineInsightsWithDy(busyAi, 'org-1', 'u-1', 90, { readSource: async () => makeSource() });
    await vi.waitFor(() => expect(release).not.toBeNull());
    expect(
      await summarizePipelineInsightsWithDy(busyAi, 'org-1', 'u-1', 90, { readSource: async () => makeSource() }),
    ).toMatchObject({ ai: 'busy' });
    (release as (() => void) | null)?.();
    await first;
  });
});
