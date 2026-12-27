// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's 1-to-1 birthday perk / consumable reorder message drafts and Uy's monthly
// "Sinh nhật tháng N" Email / Zalo OA campaign drafts (#12846, Wave I2):
// Reads minimal org-scoped facts via crm.lifecycle.suggest_{message,birthday_campaign}_source under RLS
// (which enforce ludy_kernel.global_kill_switch_on('ai'), org/module kill_switch rows, and auto_draft),
// then calls InboxReader outside any DB transaction through DraftBudget + AI budget meter.
// The model receives ZERO customer PII, voucher codes, product names, or URLs; deterministic templates
// guarantee 100% AI-off parity.
import {
  AiBudgetExhaustedError,
  buildFallbackLifecycleBirthdayCampaign,
  buildFallbackLifecycleMessage,
  composeLifecycleBirthdayCampaign,
  composeLifecycleMessage,
  type InboxReader,
  type LifecycleBirthdayCampaignFacts,
  type LifecycleMessageFacts,
} from '@ludy/agent';
import type {
  LifecycleAiOutcome,
  LifecycleSuggestBirthdayCampaignInput,
  LifecycleSuggestBirthdayCampaignResult,
  LifecycleSuggestMessageInput,
  LifecycleSuggestMessageResult,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type {
  LifecycleSuggestBirthdayCampaignSource,
  LifecycleSuggestMessageSource,
} from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface LifecycleAi {
  reader: Partial<Pick<InboxReader, 'lifecycleMessageWords' | 'lifecycleBirthdayCampaignWords'>> | null;
  budget: DraftBudget;
}

export function lifecycleAi(reader: LifecycleAi['reader'], budget: DraftBudget): LifecycleAi {
  return { reader, budget };
}

export async function suggestLifecycleMessageForParty(
  runtime: Runtime,
  ai: LifecycleAi,
  orgId: string,
  actor: UserActor,
  input: LifecycleSuggestMessageInput,
): Promise<LifecycleSuggestMessageResult> {
  const source = await runtime.query<LifecycleSuggestMessageSource>(
    'crm.lifecycle.suggest_message_source',
    input,
    { actor, orgId },
  );
  const facts: LifecycleMessageFacts = {
    locale: source.locale,
    kind: source.kind,
    orgName: source.orgName,
    partyName: source.partyName,
    itemName: source.itemName,
    promoCode: source.promoCode,
    checkoutPath: source.checkoutPath,
  };
  const fallback = (state: LifecycleAiOutcome): LifecycleSuggestMessageResult => {
    const built = buildFallbackLifecycleMessage(facts);
    return {
      ai: state,
      tainted: false,
      subject: built.subject,
      body: built.body,
      checkoutPath: source.checkoutPath,
      promoCode: source.promoCode,
    };
  };

  if (source.aiBlocked || !ai.reader?.lifecycleMessageWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.lifecycleMessageWords(
      {
        locale: source.locale,
        kind: source.kind,
        hasVoucher: source.promoCode !== null,
        hasCheckoutLink: source.checkoutPath !== null,
      },
      [source.orgName, source.partyName],
    );
    if (result.kind === 'none') {
      console.error(`[lifecycle-ai] message wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeLifecycleMessage(facts, result.words);
    return {
      ai: 'used',
      tainted: true,
      subject: composed.subject,
      body: composed.body,
      checkoutPath: source.checkoutPath,
      promoCode: source.promoCode,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[lifecycle-ai] message wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}

export async function suggestLifecycleBirthdayCampaignForOrg(
  runtime: Runtime,
  ai: LifecycleAi,
  orgId: string,
  actor: UserActor,
  input: LifecycleSuggestBirthdayCampaignInput,
): Promise<LifecycleSuggestBirthdayCampaignResult> {
  const source = await runtime.query<LifecycleSuggestBirthdayCampaignSource>(
    'crm.lifecycle.suggest_birthday_campaign_source',
    input,
    { actor, orgId },
  );
  const facts: LifecycleBirthdayCampaignFacts = {
    locale: source.locale,
    channel: source.channel,
    month: source.month,
    orgName: source.orgName,
    checkoutPath: source.checkoutPath,
  };
  const fallback = (state: LifecycleAiOutcome): LifecycleSuggestBirthdayCampaignResult => {
    const built = buildFallbackLifecycleBirthdayCampaign(facts);
    return {
      ai: state,
      tainted: false,
      month: source.month,
      channel: source.channel,
      eligibleCount: source.eligibleCount,
      title: built.title,
      subject: built.subject,
      previewText: built.previewText,
      bodyMarkdown: built.bodyMarkdown,
      ctaLabel: built.ctaLabel,
      checkoutPath: source.checkoutPath,
    };
  };

  if (source.aiBlocked || !ai.reader?.lifecycleBirthdayCampaignWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ai.reader.lifecycleBirthdayCampaignWords(
      {
        locale: source.locale,
        channel: source.channel,
        hasCheckoutLink: source.checkoutPath !== null,
      },
      [source.orgName],
    );
    if (result.kind === 'none') {
      console.error(`[lifecycle-ai] birthday campaign wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeLifecycleBirthdayCampaign(facts, result.words);
    return {
      ai: 'used',
      tainted: true,
      month: source.month,
      channel: source.channel,
      eligibleCount: source.eligibleCount,
      title: composed.title,
      subject: composed.subject,
      previewText: composed.previewText,
      bodyMarkdown: composed.bodyMarkdown,
      ctaLabel: composed.ctaLabel,
      checkoutPath: source.checkoutPath,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[lifecycle-ai] birthday campaign wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
