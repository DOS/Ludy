// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Org-wide Project Meta Field Schema Advisor (Wave 24 Slice 1, #9476).
// Consumes workspace-scoped source data built inside the caller's transaction (after MANAGERS checks),
// applies kill-switch, AI budget, and rate-limit guards, and falls back deterministically whenever AI is off or over budget.
// Strictly read-only: never writes to the database.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicMetaFieldSchemaSuggestions,
  type InboxReader,
  type ProjectMetaFieldSchemaSuggestInput,
} from '@ludy/agent';
import type { ProjectMetaFieldsSuggestSchemaResult } from '@ludy/kernel-contract';
import type { ProjectMetaFieldsAiSchemaSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';
import { deterministicReason } from './project-custom-fields-ai.ts';

export interface ProjectMetaFieldsAi {
  reader: Partial<Pick<InboxReader, 'projectMetaFieldSchemaSuggest'>> | null;
  budget: DraftBudget;
}

export function projectMetaFieldsAi(
  reader: ProjectMetaFieldsAi['reader'],
  budget: DraftBudget,
): ProjectMetaFieldsAi {
  return { reader, budget };
}

export async function prepareProjectMetaFieldSchemaSuggestions(
  ai: ProjectMetaFieldsAi,
  orgId: string,
  userId: string,
  source: ProjectMetaFieldsAiSchemaSource,
  locale: 'vi' | 'en' = 'vi',
): Promise<ProjectMetaFieldsSuggestSchemaResult> {
  const input: ProjectMetaFieldSchemaSuggestInput = {
    locale,
    existingFields: source.existingFields,
    remainingCapacity: source.remainingCapacity,
    sampleProjects: source.sampleProjects,
  };

  const fallback = (reason: string): ProjectMetaFieldsSuggestSchemaResult => ({
    mode: 'deterministic',
    reason,
    tainted: true,
    remainingCapacity: source.remainingCapacity,
    suggestions: buildDeterministicMetaFieldSchemaSuggestions(input),
  });

  if (source.remainingCapacity <= 0) {
    return {
      mode: 'deterministic',
      reason:
        locale === 'en'
          ? 'Organization already reached the 15 active meta field limit.'
          : 'Tổ chức đã đạt giới hạn 15 trường thông tin dự án đang hoạt động.',
      tainted: true,
      remainingCapacity: 0,
      suggestions: [],
    };
  }

  if (!ai.reader?.projectMetaFieldSchemaSuggest || source.aiStopped) {
    return fallback(deterministicReason(locale, 'disabled'));
  }
  if (source.aiBudgetSpent) {
    return fallback(deterministicReason(locale, 'budget'));
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback(deterministicReason(locale, 'rate_limit'));
  }

  try {
    const out = await ai.reader.projectMetaFieldSchemaSuggest(input);
    return {
      mode: out.mode,
      ...(out.reason ? { reason: out.reason } : {}),
      tainted: true,
      remainingCapacity: source.remainingCapacity,
      suggestions: out.suggestions,
    };
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return fallback(deterministicReason(locale, 'budget'));
    }
    console.error('[project-meta-fields-ai] suggestSchema failed', error instanceof Error ? error.name : typeof error);
    return fallback(deterministicReason(locale, 'unavailable'));
  } finally {
    ticket.release();
  }
}
