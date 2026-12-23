// SPDX-License-Identifier: AGPL-3.0-only
// Dy's structured CRM custom field auto-fill orchestrator on the API side (#12122, Wave D2):
//   1. Runs `crm.custom_field.suggest_source` in a short read-only transaction under RLS.
//   2. Outside any DB transaction, calls the metered model (`crm.custom_fields_fill_suggest`) under DraftBudget.
//   3. Falls back deterministically when AI is off, busy, over budget, or provider fails; never writes to DB.
import {
  AiBudgetExhaustedError,
  buildDeterministicCrmCustomFieldSuggestions,
  type InboxReader,
} from '@ludy/agent';
import type { CrmCustomFieldSuggestOutput } from '@ludy/kernel-contract';
import type { CrmCustomFieldSuggestSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CrmCustomFieldsAi {
  reader: Pick<InboxReader, 'crmCustomFieldsFillSuggest'> | null;
  budget: DraftBudget;
}

export function crmCustomFieldsAi(
  reader: CrmCustomFieldsAi['reader'],
  budget: DraftBudget,
): CrmCustomFieldsAi {
  return { reader, budget };
}

export async function suggestCrmCustomFieldsWithDy(
  ai: CrmCustomFieldsAi,
  orgId: string,
  userId: string,
  source: CrmCustomFieldSuggestSource,
): Promise<CrmCustomFieldSuggestOutput> {
  if (source.definitions.length === 0) {
    return {
      entityType: source.entityType,
      entityId: source.entityId,
      suggestions: [],
      tainted: true,
      aiUsed: false,
      fallbackReason: 'no_fields',
    };
  }
  if (source.snippets.length === 0) {
    return {
      entityType: source.entityType,
      entityId: source.entityId,
      suggestions: [],
      tainted: true,
      aiUsed: false,
      fallbackReason: 'no_context',
    };
  }

  const input = {
    entityType: source.entityType,
    entityId: source.entityId,
    entityLabel: source.entityLabel,
    definitions: source.definitions,
    values: source.values,
    snippets: source.snippets,
  };

  if (!ai.reader || source.aiBlocked) {
    return {
      entityType: source.entityType,
      entityId: source.entityId,
      suggestions: buildDeterministicCrmCustomFieldSuggestions(input),
      tainted: true,
      aiUsed: false,
      fallbackReason: 'ai_off',
    };
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return {
      entityType: source.entityType,
      entityId: source.entityId,
      suggestions: buildDeterministicCrmCustomFieldSuggestions(input),
      tainted: true,
      aiUsed: false,
      fallbackReason: 'budget_exhausted',
    };
  }

  try {
    const result = await ai.reader.crmCustomFieldsFillSuggest(input);
    if (result.fallbackReason === 'budget_exhausted') {
      ticket.refund?.();
    }
    return result;
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return {
        entityType: source.entityType,
        entityId: source.entityId,
        suggestions: buildDeterministicCrmCustomFieldSuggestions(input),
        tainted: true,
        aiUsed: false,
        fallbackReason: 'budget_exhausted',
      };
    }
    console.error('[crm-custom-fields-ai] suggestion failed', error instanceof Error ? error.name : typeof error);
    return {
      entityType: source.entityType,
      entityId: source.entityId,
      suggestions: buildDeterministicCrmCustomFieldSuggestions(input),
      tainted: true,
      aiUsed: false,
      fallbackReason: 'provider_unavailable',
    };
  } finally {
    ticket.release();
  }
}
