// SPDX-License-Identifier: AGPL-3.0-only
// Dy's opt-in CRM enrichment prioritization orchestrator on the API side (#8943):
//   1. Reads org AI switches/budget and aggregate non-PII coverage stats inside a short read tx (`crm.enrichment.ai_source`).
//   2. Outside any DB transaction, runs one metered model call (`crm.enrichment_prioritize`) under DraftBudget.
//   3. Returns a tainted draft hint only; never writes to any business table.
import { AiBudgetExhaustedError, type InboxReader } from '@ludy/agent';
import type { CrmEnrichmentDyHintOutput, EnrichmentAiState } from '@ludy/kernel-contract';
import type { EnrichmentAiSourceOutput } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CrmEnrichmentAi {
  reader: Pick<InboxReader, 'prioritizeEnrichment'> | null;
  budget: DraftBudget;
}

export interface CrmEnrichmentAiPorts {
  readSource(): Promise<EnrichmentAiSourceOutput>;
}

export function crmEnrichmentAi(
  reader: CrmEnrichmentAi['reader'],
  budget: DraftBudget,
): CrmEnrichmentAi {
  return { reader, budget };
}

function emptyHint(ai: EnrichmentAiState): CrmEnrichmentDyHintOutput {
  return {
    ai,
    summary: null,
    priorities: [],
    tainted: true,
  };
}

export async function prioritizeCrmEnrichmentWithDy(
  ai: CrmEnrichmentAi,
  orgId: string,
  userId: string,
  ports: CrmEnrichmentAiPorts,
): Promise<CrmEnrichmentDyHintOutput> {
  const source = await ports.readSource();

  if (!ai.reader || !source.wordsAllowed) {
    return emptyHint('off');
  }
  if (source.aiStopped) {
    return emptyHint('paused');
  }
  if (source.aiBudgetSpent) {
    return emptyHint('budget');
  }

  const totalAnalyzed = source.coverage.contacts.analyzed + source.coverage.companies.analyzed;
  if (totalAnalyzed === 0) {
    return emptyHint('ok');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return emptyHint('busy');
  }

  try {
    const result = await ai.reader.prioritizeEnrichment({
      contactsAnalyzed: source.coverage.contacts.analyzed,
      contactsWithAvailable: source.coverage.contacts.withAvailableEnrichment,
      contactsMatchRatePct: source.coverage.contacts.matchRatePct,
      companiesAnalyzed: source.coverage.companies.analyzed,
      companiesWithAvailable: source.coverage.companies.withAvailableEnrichment,
      companiesMatchRatePct: source.coverage.companies.matchRatePct,
      enrichedTotalWithDeals: source.coverage.attribution.enrichedTotalWithDeals,
      enrichedTotalWithWonDeals: source.coverage.attribution.enrichedTotalWithWonDeals,
      contactProperties: source.coverage.contacts.properties,
      companyProperties: source.coverage.companies.properties,
    });
    if (result.kind === 'ok') {
      return {
        ai: 'ok',
        summary: result.summary,
        priorities: result.priorities,
        tainted: true,
      };
    }
    return emptyHint('refused');
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return emptyHint('budget');
    }
    console.error('[crm-enrichment-ai] prioritization failed', error instanceof Error ? error.name : typeof error);
    return emptyHint('failed');
  } finally {
    ticket.release();
  }
}
