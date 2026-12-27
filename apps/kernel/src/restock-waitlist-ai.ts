// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's grounded "Hàng đã về" restock waitlist email draft (#12849, Wave I5).
// Reads zero-PII item/org facts via crm.restock_waitlist.draft_source, runs outside any DB transaction
// through InboxReader.draftRestockWaitlistNotice (metered under crm.restock_waitlist_notice_draft),
// and always provides deterministic Vietnamese/English fallback copy so the screen works 100% with AI off.
import { AiBudgetExhaustedError, type InboxReader } from '@ludy/agent';
import type {
  RestockWaitlistDraftNoticeInput,
  RestockWaitlistDraftNoticeResult,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { formatDefaultRestockWaitlistEmail, type RestockWaitlistDraftSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface RestockWaitlistAi {
  reader: Partial<Pick<InboxReader, 'draftRestockWaitlistNotice'>> | null;
  budget: DraftBudget;
}

export function restockWaitlistAi(reader: RestockWaitlistAi['reader'], budget: DraftBudget): RestockWaitlistAi {
  return { reader, budget };
}

export async function draftRestockWaitlistNotice(
  runtime: Runtime,
  ai: RestockWaitlistAi,
  orgId: string,
  actor: UserActor,
  input: RestockWaitlistDraftNoticeInput,
): Promise<RestockWaitlistDraftNoticeResult> {
  const source = await runtime.query<RestockWaitlistDraftSource>(
    'crm.restock_waitlist.draft_source',
    { waitlistId: input.waitlistId },
    { actor, orgId },
  );
  const locale: 'vi' | 'en' = input.language ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const fallback = formatDefaultRestockWaitlistEmail({
    orgName: source.orgName,
    itemTitle: source.itemTitle,
    effectivePrice: source.effectivePrice,
    currency: source.currency,
    pageSlug: source.pageSlug,
    locale,
  });

  if (!ai.reader?.draftRestockWaitlistNotice) {
    return {
      state: 'off',
      draft: null,
      fallbackSubject: fallback.subject,
      fallbackBodyText: fallback.bodyText,
    };
  }
  if (source.aiStopped) {
    return {
      state: 'paused',
      draft: null,
      fallbackSubject: fallback.subject,
      fallbackBodyText: fallback.bodyText,
    };
  }
  if (source.aiBudgetSpent) {
    return {
      state: 'budget',
      draft: null,
      fallbackSubject: fallback.subject,
      fallbackBodyText: fallback.bodyText,
    };
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return {
      state: 'busy',
      draft: null,
      fallbackSubject: fallback.subject,
      fallbackBodyText: fallback.bodyText,
    };
  }
  try {
    const res = await ai.reader.draftRestockWaitlistNotice({
      language: locale,
      orgName: source.orgName,
      itemTitle: source.itemTitle,
      effectivePrice: source.effectivePrice,
      currency: source.currency,
      remainingQuantity: source.remainingQuantity,
    });
    if (res.kind !== 'ok') {
      return {
        state: 'refused',
        draft: null,
        fallbackSubject: fallback.subject,
        fallbackBodyText: fallback.bodyText,
      };
    }
    return {
      state: 'ok',
      draft: res.draft,
      fallbackSubject: fallback.subject,
      fallbackBodyText: fallback.bodyText,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      return {
        state: 'budget',
        draft: null,
        fallbackSubject: fallback.subject,
        fallbackBodyText: fallback.bodyText,
      };
    }
    if (error instanceof Error && error.name === 'AiMeterMissingError') {
      throw error;
    }
    console.error('[restock-waitlist-ai] draft failed', error instanceof Error ? error.name : typeof error);
    return {
      state: 'failed',
      draft: null,
      fallbackSubject: fallback.subject,
      fallbackBodyText: fallback.bodyText,
    };
  } finally {
    ticket.release();
  }
}
