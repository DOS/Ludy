// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Custom Field Schema Advisor & Smart Empty-Field Auto-Fill (Wave 15F Slice 3, #7606).
// Consumes caller-scoped source data built inside the caller's transaction (after WRITERS/archived/manager checks),
// applies kill-switch, AI budget, and rate-limit guards, and falls back deterministically whenever AI is off or over budget.
// Strictly read-only: never writes to the database.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicCustomFieldFillSuggestions,
  buildDeterministicCustomFieldSchemaSuggestions,
  type InboxReader,
  type ProjectCustomFieldFillSuggestInput,
  type ProjectCustomFieldSchemaSuggestInput,
} from '@ludy/agent';
import type {
  ProjectCustomFieldsSuggestFillResult,
  ProjectCustomFieldsSuggestSchemaResult,
} from '@ludy/kernel-contract';
import type {
  ProjectCustomFieldAiFillSource,
  ProjectCustomFieldAiSchemaSource,
} from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectCustomFieldsAi {
  reader: Partial<Pick<InboxReader, 'projectCustomFieldSchemaSuggest' | 'projectCustomFieldFillSuggest'>> | null;
  budget: DraftBudget;
}

export function projectCustomFieldsAi(
  reader: ProjectCustomFieldsAi['reader'],
  budget: DraftBudget,
): ProjectCustomFieldsAi {
  return { reader, budget };
}

export function deterministicReason(
  locale: 'vi' | 'en',
  cause: 'disabled' | 'budget' | 'rate_limit' | 'unavailable',
): string {
  if (locale === 'en') {
    switch (cause) {
      case 'disabled':
        return 'AI is off; showing deterministic suggestions.';
      case 'budget':
        return 'AI budget reached; showing deterministic suggestions.';
      case 'rate_limit':
        return 'Rate limit reached; showing deterministic suggestions.';
      case 'unavailable':
        return 'AI temporarily unavailable; showing deterministic suggestions.';
    }
  }
  switch (cause) {
    case 'disabled':
      return 'AI đang tắt; hiển thị gợi ý theo mẫu chuẩn.';
    case 'budget':
      return 'Đã hết ngân sách AI; hiển thị gợi ý theo mẫu chuẩn.';
    case 'rate_limit':
      return 'Đang tạm giới hạn tần suất AI; hiển thị gợi ý theo mẫu chuẩn.';
    case 'unavailable':
      return 'AI tạm không khả dụng; hiển thị gợi ý theo mẫu chuẩn.';
  }
}

export async function prepareProjectCustomFieldSchemaSuggestions(
  ai: ProjectCustomFieldsAi,
  orgId: string,
  userId: string,
  source: ProjectCustomFieldAiSchemaSource,
  locale: 'vi' | 'en' = 'vi',
): Promise<ProjectCustomFieldsSuggestSchemaResult> {
  const input: ProjectCustomFieldSchemaSuggestInput = {
    locale,
    projectName: source.projectName,
    projectDescription: source.projectDescription,
    existingFields: source.existingFields,
    remainingCapacity: source.remainingCapacity,
    recentTaskTitles: source.recentTaskTitles,
  };

  const fallback = (reason: string): ProjectCustomFieldsSuggestSchemaResult => ({
    projectId: source.projectId,
    mode: 'deterministic',
    reason,
    tainted: true,
    remainingCapacity: source.remainingCapacity,
    suggestions: buildDeterministicCustomFieldSchemaSuggestions(input),
  });

  if (source.remainingCapacity <= 0) {
    return {
      projectId: source.projectId,
      mode: 'deterministic',
      reason:
        locale === 'en'
          ? 'Project already reached the 15 active custom field limit.'
          : 'Dự án đã đạt giới hạn 15 trường tùy chỉnh đang hoạt động.',
      tainted: true,
      remainingCapacity: 0,
      suggestions: [],
    };
  }

  if (!ai.reader?.projectCustomFieldSchemaSuggest || source.aiStopped) {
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
    const out = await ai.reader.projectCustomFieldSchemaSuggest(input);
    return {
      projectId: source.projectId,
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
    console.error('[project-custom-fields-ai] suggestSchema failed', error instanceof Error ? error.name : typeof error);
    return fallback(deterministicReason(locale, 'unavailable'));
  } finally {
    ticket.release();
  }
}

export async function prepareProjectCustomFieldFillSuggestions(
  ai: ProjectCustomFieldsAi,
  orgId: string,
  userId: string,
  source: ProjectCustomFieldAiFillSource,
  locale: 'vi' | 'en' = 'vi',
): Promise<ProjectCustomFieldsSuggestFillResult> {
  const input: ProjectCustomFieldFillSuggestInput = {
    locale,
    projectName: source.projectName,
    taskTitle: source.taskTitle,
    taskDescription: source.taskDescription,
    recentComments: source.recentComments,
    emptyFields: source.emptyFields,
    todayVn: source.todayVn,
  };

  const fallback = (reason: string): ProjectCustomFieldsSuggestFillResult => ({
    projectId: source.projectId,
    taskId: source.taskId,
    mode: 'deterministic',
    reason,
    tainted: true,
    suggestions: buildDeterministicCustomFieldFillSuggestions(input),
  });

  if (source.emptyFields.length === 0) {
    return {
      projectId: source.projectId,
      taskId: source.taskId,
      mode: 'deterministic',
      reason:
        locale === 'en'
          ? 'All active custom fields already have values.'
          : 'Tất cả trường tùy chỉnh đang hoạt động đã có giá trị.',
      tainted: true,
      suggestions: [],
    };
  }

  if (!ai.reader?.projectCustomFieldFillSuggest || source.aiStopped) {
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
    const out = await ai.reader.projectCustomFieldFillSuggest(input);
    return {
      projectId: source.projectId,
      taskId: source.taskId,
      mode: out.mode,
      ...(out.reason ? { reason: out.reason } : {}),
      tainted: true,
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
    console.error('[project-custom-fields-ai] suggestFill failed', error instanceof Error ? error.name : typeof error);
    return fallback(deterministicReason(locale, 'unavailable'));
  } finally {
    ticket.release();
  }
}
