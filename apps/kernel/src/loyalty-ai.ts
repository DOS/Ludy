// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's loyalty recognition message & Uy's VIP retention email campaign drafts (#12391, Wave F5):
// Reads minimal org-scoped facts via crm.loyalty.suggest_{message,campaign}_source under RLS (which enforce
// ludy_kernel.global_kill_switch_on('ai'), org/module kill_switch rows, and conversation_setting.auto_draft),
// then calls InboxReader outside any DB transaction through DraftBudget + AI budget meter.
// The model receives ZERO customer PII, amounts, or tier labels; deterministic templates guarantee 100% AI-off parity.
import {
  AiBudgetExhaustedError,
  buildFallbackLoyaltyCampaign,
  buildFallbackLoyaltyMessage,
  composeLoyaltyCampaign,
  composeLoyaltyMessage,
  type InboxReader,
  type LoyaltyCampaignFacts,
  type LoyaltyMessageFacts,
  type LoyaltyWordingLocale,
} from '@ludy/agent';
import type {
  LoyaltyAiState,
  LoyaltyCampaignSuggestInput,
  LoyaltyCampaignSuggestOutput,
  LoyaltyMessageSuggestInput,
  LoyaltyMessageSuggestOutput,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { LoyaltyCampaignSuggestSource, LoyaltyMessageSuggestSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface LoyaltyAi {
  reader: Partial<Pick<InboxReader, 'loyaltyMessageWords' | 'loyaltyCampaignWords'>> | null;
  budget: DraftBudget;
}

export function loyaltyAi(reader: LoyaltyAi['reader'], budget: DraftBudget): LoyaltyAi {
  return { reader, budget };
}

export async function suggestLoyaltyMessageForParty(
  runtime: Runtime,
  ai: LoyaltyAi,
  orgId: string,
  actor: UserActor,
  input: LoyaltyMessageSuggestInput,
): Promise<LoyaltyMessageSuggestOutput> {
  const source = await runtime.query<LoyaltyMessageSuggestSource>(
    'crm.loyalty.suggest_message_source',
    input,
    { actor, orgId },
  );
  const locale: LoyaltyWordingLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const facts: LoyaltyMessageFacts = {
    locale,
    kind: source.kind,
    tierName: source.tierName,
    nextTierName: source.nextTierName,
    amountToNextTier: source.amountToNextTier,
    ltvTotal: source.ltvTotal,
    orderCount: source.orderCount,
    currency: source.currency,
    sellerName: source.sellerName,
  };
  const fallback = (state: LoyaltyAiState): LoyaltyMessageSuggestOutput => ({
    ai: state,
    tainted: false,
    kind: source.kind,
    message: buildFallbackLoyaltyMessage(facts),
    tierCode: source.tierCode,
    tierName: source.tierName,
    nextTierName: source.nextTierName,
    amountToNextTier: source.amountToNextTier,
    currency: source.currency,
  });

  if (source.aiBlocked || !ai.reader?.loyaltyMessageWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.loyaltyMessageWords(
      {
        locale,
        kind: source.kind,
        hasNextTier: source.nextTierName !== null && source.amountToNextTier !== null,
      },
      [source.sellerName],
    );
    if (result.kind === 'none') {
      console.error(`[loyalty-ai] message wording refused: ${result.code}`);
      return fallback('refused');
    }
    return {
      ai: 'used',
      tainted: true,
      kind: source.kind,
      message: composeLoyaltyMessage(facts, result.words),
      tierCode: source.tierCode,
      tierName: source.tierName,
      nextTierName: source.nextTierName,
      amountToNextTier: source.amountToNextTier,
      currency: source.currency,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[loyalty-ai] message wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}

export async function suggestLoyaltyCampaignForOrg(
  runtime: Runtime,
  ai: LoyaltyAi,
  orgId: string,
  actor: UserActor,
  input: LoyaltyCampaignSuggestInput,
): Promise<LoyaltyCampaignSuggestOutput> {
  const source = await runtime.query<LoyaltyCampaignSuggestSource>(
    'crm.loyalty.suggest_campaign_source',
    input,
    { actor, orgId },
  );
  const locale: LoyaltyWordingLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const facts: LoyaltyCampaignFacts = {
    locale,
    tierLabels: source.tierLabels,
    minLtv: source.minLtv,
    repeatBuyer: source.repeatBuyer,
    matchMode: source.matchMode,
    currency: source.currency,
    sellerName: source.sellerName,
  };
  const fallback = (state: LoyaltyAiState): LoyaltyCampaignSuggestOutput => {
    const built = buildFallbackLoyaltyCampaign(facts);
    return {
      ai: state,
      tainted: false,
      subject: built.subject,
      preheader: built.preheader,
      body: built.body,
      matchedCount: source.matchedCount,
      tierLabels: source.tierLabels,
      currency: source.currency,
    };
  };

  if (source.aiBlocked || !ai.reader?.loyaltyCampaignWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.loyaltyCampaignWords(
      {
        locale,
        hasMinLtv: source.minLtv !== null,
        repeatBuyer: source.repeatBuyer,
      },
      [source.sellerName],
    );
    if (result.kind === 'none') {
      console.error(`[loyalty-ai] campaign wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeLoyaltyCampaign(facts, result.words);
    return {
      ai: 'used',
      tainted: true,
      subject: composed.subject,
      preheader: composed.preheader,
      body: composed.body,
      matchedCount: source.matchedCount,
      tierLabels: source.tierLabels,
      currency: source.currency,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[loyalty-ai] campaign wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
