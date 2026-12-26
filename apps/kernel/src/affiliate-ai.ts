// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrators for Uy's monthly CTV / KOC promo-kit draft and Dy's monthly commission settlement email draft
// (#12847, Wave I3):
// - Reads minimal facts via crm.affiliate.promo_draft_source / crm.affiliate.settlement_draft_source under RLS
//   (enforcing global 'ai' kill switch, org/module kill switch, and conversation_setting.auto_draft).
// - Runs InboxReader.affiliatePromoKitWords / affiliateSettlementWords outside any DB transaction through the AI budget meter.
// - Model receives ONLY closed enums/flags (zero PII, zero affiliate codes, zero VND figures, zero payout refs, zero URLs);
//   code validates its words and composes exact month, code, order count, VND totals, and org name, with 100% AI-off fallback.
import {
  AiBudgetExhaustedError,
  buildFallbackAffiliatePromoKit,
  buildFallbackAffiliateSettlementNotice,
  composeAffiliatePromoKit,
  composeAffiliateSettlementNotice,
  type AffiliateAiLocale,
  type AffiliatePromoKitFacts,
  type AffiliateSettlementFacts,
  type InboxReader,
} from '@ludy/agent';
import {
  type AffiliateAiState,
  type AffiliatePromoKitDraftInput,
  type AffiliatePromoKitDraftResult,
  type AffiliateSettlementDraftInput,
  type AffiliateSettlementDraftResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { AffiliatePromoKitDraftSource, AffiliateSettlementDraftSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface AffiliateAi {
  reader: Partial<Pick<InboxReader, 'affiliatePromoKitWords' | 'affiliateSettlementWords'>> | null;
  budget: DraftBudget;
}

export function affiliateAi(reader: AffiliateAi['reader'], budget: DraftBudget): AffiliateAi {
  return { reader, budget };
}

export async function draftAffiliatePromoKit(
  runtime: Runtime,
  ai: AffiliateAi,
  orgId: string,
  actor: UserActor,
  input: AffiliatePromoKitDraftInput,
): Promise<AffiliatePromoKitDraftResult> {
  const source = await runtime.query<AffiliatePromoKitDraftSource>(
    'crm.affiliate.promo_draft_source',
    {
      ...(input.statementMonth ? { statementMonth: input.statementMonth } : {}),
      ...(input.affiliatePartnerId ? { affiliatePartnerId: input.affiliatePartnerId } : {}),
    },
    { actor, orgId },
  );
  const locale: AffiliateAiLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const offerFocus = input.offerFocus?.trim() || null;
  const facts: AffiliatePromoKitFacts = {
    locale,
    statementMonth: source.statementMonth,
    orgName: source.orgName,
    sharePath: source.sharePath,
    offerFocus,
  };
  const fallback = (state: AffiliateAiState): AffiliatePromoKitDraftResult => {
    const composed = buildFallbackAffiliatePromoKit(facts);
    return {
      statementMonth: source.statementMonth,
      ai: state,
      tainted: false,
      topPartners: source.topPartners,
      headline: composed.headline,
      caption: composed.caption,
      ctaText: composed.ctaText,
      sharePath: source.sharePath,
    };
  };

  if (source.aiBlocked || !ai.reader?.affiliatePromoKitWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.affiliatePromoKitWords(
      {
        locale,
        hasTopPartners: source.topPartners.length > 0,
        hasSharePath: source.sharePath !== null,
        hasOfferFocus: offerFocus !== null,
      },
      [source.orgName, ...source.topPartners.map((p) => p.partnerName), ...source.topPartners.map((p) => p.code)],
    );
    if (result.kind === 'none') {
      console.error(`[affiliate-ai] promo kit wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeAffiliatePromoKit(facts, result.words);
    return {
      statementMonth: source.statementMonth,
      ai: 'used',
      tainted: true,
      topPartners: source.topPartners,
      headline: composed.headline,
      caption: composed.caption,
      ctaText: composed.ctaText,
      sharePath: source.sharePath,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[affiliate-ai] promo kit wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}

export async function draftAffiliateSettlementNotice(
  runtime: Runtime,
  ai: AffiliateAi,
  orgId: string,
  actor: UserActor,
  input: AffiliateSettlementDraftInput,
): Promise<AffiliateSettlementDraftResult> {
  const source = await runtime.query<AffiliateSettlementDraftSource>(
    'crm.affiliate.settlement_draft_source',
    {
      affiliatePartnerId: input.affiliatePartnerId,
      statementMonth: input.statementMonth,
    },
    { actor, orgId },
  );
  const locale: AffiliateAiLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const hasClawbacks = money(source.clawbackVnd).lessThan(0);
  const facts: AffiliateSettlementFacts = {
    locale,
    orgName: source.orgName,
    partnerName: source.partnerName,
    partnerCode: source.partnerCode,
    statementMonth: source.statementMonth,
    orderCount: source.orderCount,
    accruedVnd: source.accruedVnd,
    clawbackVnd: source.clawbackVnd,
    netPayableVnd: source.netPayableVnd,
    settled: source.settled,
    payoutRef: source.payoutRef,
    hasAnomalyFlag: source.hasAnomalyFlag,
  };
  const fallback = (state: AffiliateAiState): AffiliateSettlementDraftResult => {
    const composed = buildFallbackAffiliateSettlementNotice(facts);
    return {
      affiliatePartnerId: source.affiliatePartnerId,
      statementMonth: source.statementMonth,
      ai: state,
      tainted: false,
      recipientEmail: source.partnerEmail,
      hasClawbacks,
      hasAnomalyFlag: source.hasAnomalyFlag,
      netPayableVnd: source.netPayableVnd,
      settled: source.settled,
      subject: composed.subject,
      body: composed.body,
    };
  };

  if (source.aiBlocked || !ai.reader?.affiliateSettlementWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.affiliateSettlementWords(
      {
        locale,
        settled: source.settled,
        hasClawbacks,
        hasAnomalyFlag: source.hasAnomalyFlag,
      },
      [source.orgName, source.partnerName, source.partnerCode],
    );
    if (result.kind === 'none') {
      console.error(`[affiliate-ai] settlement wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeAffiliateSettlementNotice(facts, result.words);
    return {
      affiliatePartnerId: source.affiliatePartnerId,
      statementMonth: source.statementMonth,
      ai: 'used',
      tainted: true,
      recipientEmail: source.partnerEmail,
      hasClawbacks,
      hasAnomalyFlag: source.hasAnomalyFlag,
      netPayableVnd: source.netPayableVnd,
      settled: source.settled,
      subject: composed.subject,
      body: composed.body,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[affiliate-ai] settlement wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
