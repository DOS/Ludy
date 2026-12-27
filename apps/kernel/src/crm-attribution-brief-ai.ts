// SPDX-License-Identifier: AGPL-3.0-only
// Uy's monthly cross-channel attribution brief orchestrator (#12390, Wave F4):
//   1. Reads org AI switches/budget, zero-PII numeric aggregates, and deterministic VI/EN fallback via `crm.attribution.brief_source`
//      (which refuses viewer/non-user callers and enforces global, org, crm, social kill switches + conversation_setting.auto_draft + budget meter).
//   2. Outside any DB transaction, runs one metered model call (`crm.attribution_brief`) under DraftBudget.
//   3. Always returns 100% deterministic fallback parity when AI is off, paused, budget-exhausted, busy, empty, or refused.
import { AiBudgetExhaustedError, type InboxReader } from '@ludy/agent';
import type { AttributionBriefAiState, AttributionBriefResult } from '@ludy/kernel-contract';
import type { AttributionBriefSourceOutput } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface AttributionBriefAi {
  reader: Pick<InboxReader, 'summarizeAttributionBrief'> | null;
  budget: DraftBudget;
}

export interface AttributionBriefAiPorts {
  readSource(): Promise<AttributionBriefSourceOutput>;
}

export function attributionBriefAi(
  reader: AttributionBriefAi['reader'],
  budget: DraftBudget,
): AttributionBriefAi {
  return { reader, budget };
}

function deterministicFallback(
  source: AttributionBriefSourceOutput,
  aiState: AttributionBriefAiState,
  nowIso: string,
): AttributionBriefResult {
  return {
    days: source.days,
    model: source.model,
    from: source.from,
    to: source.to,
    aiState,
    summary: source.deterministicSummary,
    takeaways: source.deterministicTakeaways,
    deterministicFallback: true,
    generatedAt: nowIso,
  };
}

export async function summarizeAttributionBriefWithUy(
  ai: AttributionBriefAi,
  orgId: string,
  userId: string,
  ports: AttributionBriefAiPorts,
  now: () => Date = () => new Date(),
): Promise<AttributionBriefResult> {
  const source = await ports.readSource();
  const generatedAt = now().toISOString();

  if (
    source.topRows.length === 0 &&
    source.totals.leads === 0 &&
    source.totals.deals === 0 &&
    source.totals.revenueByCurrency.length === 0 &&
    (!source.offlineQr || source.offlineQr.totalScans === 0)
  ) {
    return deterministicFallback(source, 'empty', generatedAt);
  }
  if (!ai.reader || source.aiAutoDraftOff) {
    return deterministicFallback(source, 'ai_off', generatedAt);
  }
  if (source.aiStopped) {
    return deterministicFallback(source, 'paused', generatedAt);
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback(source, 'budget', generatedAt);
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback(source, 'busy', generatedAt);
  }

  try {
    const result = await ai.reader.summarizeAttributionBrief({
      days: source.days,
      model: source.model,
      language: source.language,
      hasConnectedAds: source.hasConnectedAds,
      totals: source.totals,
      topRows: source.topRows,
      ...(source.offlineQr ? { offlineQr: source.offlineQr } : {}),
      allowedFigures: source.allowedFigures,
    });
    if (result.kind === 'ok') {
      return {
        days: source.days,
        model: source.model,
        from: source.from,
        to: source.to,
        aiState: 'ok',
        summary: result.summary,
        takeaways: result.takeaways,
        deterministicFallback: false,
        generatedAt,
      };
    }
    return deterministicFallback(source, 'refused', generatedAt);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback(source, 'budget', generatedAt);
    }
    console.error('[crm-attribution-brief-ai] failed', error instanceof Error ? error.name : typeof error);
    return deterministicFallback(source, 'refused', generatedAt);
  } finally {
    ticket.release();
  }
}
