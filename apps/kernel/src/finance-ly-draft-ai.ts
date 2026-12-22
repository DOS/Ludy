// SPDX-License-Identifier: AGPL-3.0-only
// API-side Tier 2 Ly AI fallback orchestration for natural-language action drafts (Wave 68a, #8065).
// Runs strictly OUTSIDE any DB transaction, rate-limited by DraftBudget, and scoped by inFinance's withAiScope.
// ZERO write tools: never executes commands or touches tenant tables.
import type { InboxReader, LyActionDraftAiResult } from '@ludy/agent';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface LyActionDraftAi {
  reader: Pick<InboxReader, 'draftLyAction'> | null;
  budget: DraftBudget;
}

export function lyActionDraftAi(reader: LyActionDraftAi['reader'], budget: DraftBudget): LyActionDraftAi {
  return { reader, budget };
}

export async function runLyActionDraftTier2Ai(
  ai: LyActionDraftAi,
  orgId: string,
  userId: string,
  input: {
    readonly prompt: string;
    readonly todayIso: string;
    readonly language: 'vi' | 'en';
    readonly currency?: string | undefined;
  },
): Promise<LyActionDraftAiResult> {
  if (!ai.reader) {
    return { aiStatus: 'off', draft: null };
  }
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return { aiStatus: 'budget_exceeded', draft: null };
  }
  try {
    return await ai.reader.draftLyAction({
      prompt: input.prompt,
      todayIso: input.todayIso,
      language: input.language,
      ...(input.currency ? { currency: input.currency } : {}),
    });
  } finally {
    ticket.release();
  }
}
