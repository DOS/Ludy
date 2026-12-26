// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrators for Dy's gift card expiry reminder draft and Uy's seasonal Vietnamese gift-card promo copy
// (#12629, Wave H3):
// - Reads minimal zero-PII facts via crm.gift_card.expiry_draft_source / crm.gift_card.promo_draft_source under RLS
//   (enforcing global 'ai' kill switch, org/module kill switch, and conversation_setting.auto_draft).
// - Runs InboxReader.giftCardExpiryWords / giftCardPromoWords outside any DB transaction through the AI budget meter.
// - Model receives ONLY closed enums/flags (zero PII, zero codes, zero balances, zero amounts, zero dates, zero URLs);
//   code validates its words and composes exact code, VND amounts, expiry date, and org name, with 100% AI-off fallback.
import {
  AiBudgetExhaustedError,
  buildFallbackGiftCardExpiry,
  buildFallbackGiftCardPromo,
  composeGiftCardExpiry,
  composeGiftCardPromo,
  type GiftCardAiLocale,
  type GiftCardExpiryFacts,
  type GiftCardPromoFacts,
  type InboxReader,
} from '@ludy/agent';
import {
  GIFT_CARD_PRESET_AMOUNTS_VND,
  vietnamDate,
  type GiftCardAiState,
  type GiftCardExpiryDraftInput,
  type GiftCardExpiryDraftResult,
  type GiftCardPromoDraftInput,
  type GiftCardPromoDraftResult,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { GiftCardExpiryDraftSource, GiftCardPromoDraftSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface GiftCardAi {
  reader: Partial<Pick<InboxReader, 'giftCardExpiryWords' | 'giftCardPromoWords'>> | null;
  budget: DraftBudget;
}

export function giftCardAi(reader: GiftCardAi['reader'], budget: DraftBudget): GiftCardAi {
  return { reader, budget };
}

function formatExpiryDayLabel(isoAt: string | null, locale: GiftCardAiLocale): string | null {
  if (!isoAt) return null;
  const day = vietnamDate(isoAt);
  if (locale === 'en') return day;
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
}

export async function draftGiftCardExpiryReminder(
  runtime: Runtime,
  ai: GiftCardAi,
  orgId: string,
  actor: UserActor,
  input: GiftCardExpiryDraftInput,
): Promise<GiftCardExpiryDraftResult> {
  const source = await runtime.query<GiftCardExpiryDraftSource>(
    'crm.gift_card.expiry_draft_source',
    { giftCardId: input.giftCardId },
    { actor, orgId },
  );
  const locale: GiftCardAiLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const facts: GiftCardExpiryFacts = {
    locale,
    kind: source.kind,
    code: source.code,
    balanceAmount: source.balanceAmount,
    currency: source.currency,
    expiresOnLabel: formatExpiryDayLabel(source.expiresAt, locale),
    orgName: source.orgName,
  };
  const fallback = (state: GiftCardAiState): GiftCardExpiryDraftResult => {
    const composed = buildFallbackGiftCardExpiry(facts);
    return {
      giftCardId: source.giftCardId,
      ai: state,
      tainted: false,
      subject: composed.subject,
      body: composed.body,
      balanceAmount: source.balanceAmount,
      currency: source.currency,
      expiresAt: source.expiresAt,
    };
  };

  if (source.aiBlocked || !ai.reader?.giftCardExpiryWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.giftCardExpiryWords(
      {
        locale,
        kind: source.kind,
        hasExpiryDate: source.expiresAt !== null,
      },
      [source.orgName, source.code],
    );
    if (result.kind === 'none') {
      console.error(`[gift-card-ai] expiry wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeGiftCardExpiry(facts, result.words);
    return {
      giftCardId: source.giftCardId,
      ai: 'used',
      tainted: true,
      subject: composed.subject,
      body: composed.body,
      balanceAmount: source.balanceAmount,
      currency: source.currency,
      expiresAt: source.expiresAt,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[gift-card-ai] expiry wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}

export async function draftGiftCardPromoCopy(
  runtime: Runtime,
  ai: GiftCardAi,
  orgId: string,
  actor: UserActor,
  input: GiftCardPromoDraftInput,
): Promise<GiftCardPromoDraftResult> {
  const source = await runtime.query<GiftCardPromoDraftSource>(
    'crm.gift_card.promo_draft_source',
    {},
    { actor, orgId },
  );
  const locale: GiftCardAiLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const amountsVnd = input.amountsVnd && input.amountsVnd.length > 0 ? input.amountsVnd : [...GIFT_CARD_PRESET_AMOUNTS_VND];
  const facts: GiftCardPromoFacts = {
    locale,
    occasion: input.occasion,
    amountsVnd,
    orgName: source.orgName,
  };
  const fallback = (state: GiftCardAiState): GiftCardPromoDraftResult => {
    const composed = buildFallbackGiftCardPromo(facts);
    return {
      ai: state,
      tainted: false,
      occasion: input.occasion,
      headline: composed.headline,
      socialPost: composed.socialPost,
      cta: composed.cta,
    };
  };

  if (source.aiBlocked || !ai.reader?.giftCardPromoWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.giftCardPromoWords(
      {
        locale,
        occasion: input.occasion,
        hasPresetAmounts: amountsVnd.length > 0,
      },
      [source.orgName],
    );
    if (result.kind === 'none') {
      console.error(`[gift-card-ai] promo wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeGiftCardPromo(facts, result.words);
    return {
      ai: 'used',
      tainted: true,
      occasion: input.occasion,
      headline: composed.headline,
      socialPost: composed.socialPost,
      cta: composed.cta,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[gift-card-ai] promo wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
