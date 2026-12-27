// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Customer Support Help Center Slice 2 (#13307, docs/plan/help-center.md):
// Extracts a PII-scrubbed, reusable FAQ article DRAFT from an Inbox conversation using Dy through
// packages/agent + the AI budget meter, outside any DB transaction, then persists ONLY a status='draft'
// article via Runtime.execute('crm.help_center.article_create', ...) so a human edits and explicitly publishes.
// Never auto-publishes, never runs when AI or auto_draft is off or kill-switched, and never logs message text.
import { AiBudgetExhaustedError, type InboxReader } from '@ludy/agent';
import type {
  HelpArticleDraftFromConversationInput,
  HelpArticleDraftFromConversationResult,
  HelpArticleItem,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { HelpCenterFaqExtractSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface HelpCenterFaqAi {
  reader: Partial<Pick<InboxReader, 'draftHelpArticleFromConversation'>> | null;
  budget: DraftBudget;
}

export function helpCenterFaqAi(reader: HelpCenterFaqAi['reader'], budget: DraftBudget): HelpCenterFaqAi {
  return { reader, budget };
}

export async function draftHelpArticleForConversation(
  runtime: Runtime,
  ai: HelpCenterFaqAi,
  orgId: string,
  actor: UserActor,
  input: HelpArticleDraftFromConversationInput,
): Promise<HelpArticleDraftFromConversationResult> {
  const source = await runtime.query<HelpCenterFaqExtractSource>(
    'crm.help_center.faq_extract_source',
    input,
    { actor, orgId },
  );

  if (!ai.reader?.draftHelpArticleFromConversation || source.aiStopped || !source.wordsAllowed) {
    return { ai: 'off', article: null };
  }
  if (source.messages.length === 0) {
    return { ai: 'no_text', article: null };
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return { ai: 'busy', article: null };
  }

  let draft: Awaited<ReturnType<InboxReader['draftHelpArticleFromConversation']>>;
  try {
    draft = await ai.reader.draftHelpArticleFromConversation({
      language: source.language,
      knownPii: source.knownPii,
      messages: source.messages,
    });
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      return { ai: 'budget', article: null };
    }
    console.error(
      '[help-center-ai] FAQ draft extraction failed',
      error instanceof Error ? error.name : typeof error,
    );
    return { ai: 'failed', article: null };
  } finally {
    ticket.release();
  }

  if (draft.kind !== 'ok') {
    return { ai: draft.code === 'EMPTY' ? 'no_text' : 'refused', article: null };
  }

  // Strictly One Write Path: save ONLY as 'draft' through Runtime.execute() so a person reviews & publishes.
  const article = await runtime.execute<HelpArticleItem>(
    'crm.help_center.article_create',
    {
      title: draft.title,
      summary: draft.summary,
      bodyMd: draft.bodyMd,
      status: 'draft',
    },
    { actor, orgId },
  );

  return { ai: 'used', article };
}
