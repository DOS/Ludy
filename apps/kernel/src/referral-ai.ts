// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's referral reward thank-you message & Uy's VIP referral-invite campaign drafts (#12507, Wave G3):
// Reads minimal org-scoped facts via crm.referral.suggest_{message,campaign}_source under RLS (which enforce
// ludy_kernel.global_kill_switch_on('ai'), org/module kill_switch rows, and conversation_setting.auto_draft),
// then calls InboxReader outside any DB transaction through DraftBudget + AI budget meter.
// The model receives ZERO customer PII, codes, or amounts; deterministic VI/EN templates guarantee 100% AI-off parity.
import {
  AiBudgetExhaustedError,
  buildFallbackReferralCampaign,
  buildFallbackReferralMessage,
  composeReferralCampaign,
  composeReferralMessage,
  type InboxReader,
  type ReferralCampaignFacts,
  type ReferralMessageFacts,
  type ReferralWordingLocale,
} from '@ludy/agent';
import type {
  ReferralAiState,
  ReferralCampaignSuggestInput,
  ReferralCampaignSuggestOutput,
  ReferralMessageSuggestInput,
  ReferralMessageSuggestOutput,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { ReferralCampaignSuggestSource, ReferralMessageSuggestSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ReferralAi {
  reader: Partial<Pick<InboxReader, 'referralMessageWords' | 'referralCampaignWords'>> | null;
  budget: DraftBudget;
}

export function referralAi(reader: ReferralAi['reader'], budget: DraftBudget): ReferralAi {
  return { reader, budget };
}

export async function suggestReferralMessageForParty(
  runtime: Runtime,
  ai: ReferralAi,
  orgId: string,
  actor: UserActor,
  input: ReferralMessageSuggestInput,
): Promise<ReferralMessageSuggestOutput> {
  const source = await runtime.query<ReferralMessageSuggestSource>(
    'crm.referral.suggest_message_source',
    input,
    { actor, orgId },
  );
  const locale: ReferralWordingLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const facts: ReferralMessageFacts = {
    locale,
    referralCode: source.referralCode,
    sharePath: source.sharePath,
    voucherCode: source.voucherCode,
    voucherDiscountKind: source.voucherDiscountKind,
    voucherDiscountValue: source.voucherDiscountValue,
    voucherExpiresAt: source.voucherExpiresAt,
    currency: source.currency,
    totalSuccessfulReferrals: source.totalSuccessfulReferrals,
    sellerName: source.sellerName,
  };
  const fallback = (state: ReferralAiState): ReferralMessageSuggestOutput => ({
    ai: state,
    tainted: false,
    partyId: source.partyId,
    voucherCode: source.voucherCode,
    referralCode: source.referralCode,
    sharePath: source.sharePath,
    message: buildFallbackReferralMessage(facts),
  });

  if (source.aiBlocked || !ai.reader?.referralMessageWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.referralMessageWords(
      {
        locale,
        hasVoucher: source.voucherCode !== null,
        hasShareLink: source.sharePath !== null,
      },
      [source.sellerName],
    );
    if (result.kind === 'none') {
      console.error(`[referral-ai] message wording refused: ${result.code}`);
      return fallback('refused');
    }
    return {
      ai: 'used',
      tainted: true,
      partyId: source.partyId,
      voucherCode: source.voucherCode,
      referralCode: source.referralCode,
      sharePath: source.sharePath,
      message: composeReferralMessage(facts, result.words),
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[referral-ai] message wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}

export async function suggestReferralCampaignForOrg(
  runtime: Runtime,
  ai: ReferralAi,
  orgId: string,
  actor: UserActor,
  input: ReferralCampaignSuggestInput,
): Promise<ReferralCampaignSuggestOutput> {
  const source = await runtime.query<ReferralCampaignSuggestSource>(
    'crm.referral.suggest_campaign_source',
    input,
    { actor, orgId },
  );
  const locale: ReferralWordingLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const facts: ReferralCampaignFacts = {
    locale,
    tierLabels: source.tierLabels,
    refereeDiscountKind: source.refereeDiscountKind,
    refereeDiscountValue: source.refereeDiscountValue,
    referrerRewardKind: source.referrerRewardKind,
    referrerRewardValue: source.referrerRewardValue,
    minOrderAmount: source.minOrderAmount,
    currency: source.currency,
    sellerName: source.sellerName,
  };
  const fallback = (state: ReferralAiState): ReferralCampaignSuggestOutput => {
    const built = buildFallbackReferralCampaign(facts);
    return {
      ai: state,
      tainted: false,
      audienceCount: source.audienceCount,
      loyaltyTiers: source.loyaltyTiers,
      subject: built.subject,
      bodyText: built.bodyText,
    };
  };

  if (source.aiBlocked || !ai.reader?.referralCampaignWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.referralCampaignWords(
      {
        locale,
        hasMinOrder: !/^0+(?:\.0+)?$/.test(source.minOrderAmount),
        hasShareBasePath: source.shareBasePath !== null,
      },
      [source.sellerName],
    );
    if (result.kind === 'none') {
      console.error(`[referral-ai] campaign wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeReferralCampaign(facts, result.words);
    return {
      ai: 'used',
      tainted: true,
      audienceCount: source.audienceCount,
      loyaltyTiers: source.loyaltyTiers,
      subject: composed.subject,
      bodyText: composed.bodyText,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[referral-ai] campaign wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
