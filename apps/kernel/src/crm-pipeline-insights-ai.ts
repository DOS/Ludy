// SPDX-License-Identifier: AGPL-3.0-only
// Dy's opt-in CRM pipeline conversion funnel and lost-reason insights (#9084):
//   1. Reads org AI switches/budget and strictly aggregate zero-PII metrics (`crm.deal.insights_source`).
//   2. Outside any DB transaction, runs one metered model call (`crm.pipeline_insights`) under DraftBudget.
//   3. Returns a tainted summary and up to 3 takeaways; never writes or exposes customer/deal free text.
import { AiBudgetExhaustedError, type InboxReader } from '@ludy/agent';
import type { PipelineInsightsAiState, PipelineInsightsResult } from '@ludy/kernel-contract';
import type { DealInsightsSourceOutput } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface PipelineInsightsAi {
  reader: Pick<InboxReader, 'summarizePipelineInsights'> | null;
  budget: DraftBudget;
}

export interface PipelineInsightsAiPorts {
  readSource(): Promise<DealInsightsSourceOutput>;
}

export function pipelineInsightsAi(
  reader: PipelineInsightsAi['reader'],
  budget: DraftBudget,
): PipelineInsightsAi {
  return { reader, budget };
}

function emptyInsights(ai: PipelineInsightsAiState, days: number | null): PipelineInsightsResult {
  return {
    ai,
    days,
    summary: null,
    takeaways: [],
    tainted: true,
  };
}

export async function summarizePipelineInsightsWithDy(
  ai: PipelineInsightsAi,
  orgId: string,
  userId: string,
  requestedDays: number | null,
  ports: PipelineInsightsAiPorts,
): Promise<PipelineInsightsResult> {
  const source = await ports.readSource();
  const days = source.analytics.days ?? requestedDays;

  if (!ai.reader) {
    return emptyInsights('off', days);
  }
  if (source.aiStopped) {
    return emptyInsights('paused', days);
  }
  if (source.aiBudgetSpent) {
    return emptyInsights('budget', days);
  }
  if (source.analytics.totalDeals === 0) {
    return emptyInsights('empty', days);
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return emptyInsights('busy', days);
  }

  try {
    const result = await ai.reader.summarizePipelineInsights({
      days,
      currency: source.analytics.currency ?? 'VND',
      totalDeals: source.analytics.totalDeals,
      totalAmount: source.analytics.totalAmount,
      openCount: source.analytics.openCount,
      openAmount: source.analytics.openAmount,
      wonCount: source.analytics.wonCount,
      wonAmount: source.analytics.wonAmount,
      lostCount: source.analytics.lostCount,
      lostAmount: source.analytics.lostAmount,
      winRatePct: source.analytics.winRatePct,
      avgCycleDays: source.analytics.avgCycleDays,
      stages: source.analytics.funnel.map((s) => ({
        name: s.name,
        kind: s.kind,
        currentCount: s.currentCount,
        reachedCount: s.reachedCount,
        conversionFromPrevPct: s.conversionFromPrevPct,
        conversionFromTopPct: s.conversionFromTopPct,
      })),
      lostReasons: source.aggregatedLostReasons,
      allowedFigures: source.allowedFigures,
    });
    if (result.kind === 'ok') {
      return {
        ai: 'ok',
        days,
        summary: result.summary,
        takeaways: result.takeaways,
        tainted: true,
      };
    }
    return emptyInsights('refused', days);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return emptyInsights('budget', days);
    }
    console.error('[crm-pipeline-insights-ai] failed', error instanceof Error ? error.name : typeof error);
    return emptyInsights('failed', days);
  } finally {
    ticket.release();
  }
}
