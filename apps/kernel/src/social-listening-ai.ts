// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for Uy's opt-in AI triage on one BYO social listening item (#9894).
// Runs strictly outside DB transactions under DraftBudget + withAiScope (social.listening_triage),
// respects kill-switch and monthly AI budget, and persists validated output via social.listening.item.triage_ai_save.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  type SocialListeningAiTriageCheckResult,
  type SocialListeningAiTriageInput,
} from '@ludy/agent';
import type { SocialListeningItem, SocialListeningItemTriageAiOutput } from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';

export type SocialListeningAiTriager = (input: SocialListeningAiTriageInput) => Promise<SocialListeningAiTriageCheckResult>;

export interface RunSocialListeningAiTriageParams {
  readonly runtime: Runtime;
  readonly orgId: string;
  readonly actor: UserActor;
  readonly itemId: string;
  readonly triager: SocialListeningAiTriager | null;
  readonly budget: DraftBudget;
  readonly language?: 'vi' | 'en';
}

function unchanged(
  state: SocialListeningItemTriageAiOutput['state'],
  item: SocialListeningItem,
): SocialListeningItemTriageAiOutput {
  return {
    state,
    item,
    reason: item.aiReason,
    suggestedReply: item.aiReplyDraft,
    suggestCrmFollowup: item.aiSuggestCrmFollowup,
  };
}

export async function runSocialListeningAiTriage(
  params: RunSocialListeningAiTriageParams,
): Promise<SocialListeningItemTriageAiOutput> {
  const { runtime, orgId, actor, itemId, triager, budget, language = 'vi' } = params;
  const loaded = await runtime.query<{
    item: SocialListeningItem;
    aiStopped: boolean;
    aiBudgetSpent: boolean;
  }>('social.listening.item.get', { id: itemId }, { actor, orgId });

  const { item, aiStopped, aiBudgetSpent } = loaded;
  if (!triager) return unchanged('off', item);
  if (aiStopped) return unchanged('paused', item);
  if (aiBudgetSpent) return unchanged('budget', item);

  const ticket = budget.take(orgId, actor.userId);
  if (!ticket.allowed) return unchanged('busy', item);

  let aiResult: SocialListeningAiTriageCheckResult;
  try {
    aiResult = await triager({
      language,
      sourceLabel: item.sourceLabel,
      platform: item.platform,
      itemKind: item.itemKind,
      authorName: item.authorName,
      authorHandle: item.authorHandle,
      title: item.title,
      body: item.body,
      rating: item.rating,
      matchedKeywords: item.matchedKeywords,
    });
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) throw error;
    if (error instanceof AiBudgetExhaustedError) return unchanged('budget', item);
    console.error('[social-listening-ai] triage failed:', error instanceof Error ? error.name : typeof error);
    return unchanged('failed', item);
  } finally {
    ticket.release();
  }

  if (aiResult.kind !== 'ok') {
    return unchanged('refused', item);
  }

  const saved = await runtime.execute<{ item: SocialListeningItem }>(
    'social.listening.item.triage_ai_save',
    {
      id: item.id,
      sentiment: aiResult.triage.sentiment,
      reason: aiResult.triage.reason,
      suggestedReply: aiResult.triage.suggestedReply,
      suggestCrmFollowup: aiResult.triage.suggestCrmFollowup,
    },
    { actor, orgId },
  );

  return {
    state: 'ok',
    item: saved.item,
    reason: aiResult.triage.reason,
    suggestedReply: aiResult.triage.suggestedReply,
    suggestCrmFollowup: aiResult.triage.suggestCrmFollowup,
  };
}
