// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's service pack renewal reminder draft (#12506, Wave G2):
// Reads minimal zero-PII pack facts via crm.service_pack.renewal_draft_source under RLS (which enforces
// global 'ai' kill switch, org/module kill switch, and conversation_setting.auto_draft), then asks
// InboxReader.servicePackRenewalWords outside any DB transaction through the AI budget meter.
// The model receives zero pack names, session counts, prices, expiry dates, links, or names; code
// validates its words and composes exact grounded facts around them, with 100% deterministic AI-off fallback.
import {
  AiBudgetExhaustedError,
  buildFallbackServicePackRenewal,
  composeServicePackRenewal,
  type InboxReader,
  type ServicePackRenewalFacts,
  type ServicePackRenewalLocale,
} from '@ludy/agent';
import {
  vietnamDate,
  type ServicePackRenewalAiState,
  type ServicePackRenewalDraftInput,
  type ServicePackRenewalDraftResult,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { ServicePackRenewalDraftSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ServicePackAi {
  reader: Partial<Pick<InboxReader, 'servicePackRenewalWords'>> | null;
  budget: DraftBudget;
}

export function servicePackAi(reader: ServicePackAi['reader'], budget: DraftBudget): ServicePackAi {
  return { reader, budget };
}

function formatExpiryDayLabel(isoAt: string | null, locale: ServicePackRenewalLocale): string | null {
  if (!isoAt) return null;
  const day = vietnamDate(isoAt);
  if (locale === 'en') return day;
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
}

export async function draftServicePackRenewalForPack(
  runtime: Runtime,
  ai: ServicePackAi,
  orgId: string,
  actor: UserActor,
  input: ServicePackRenewalDraftInput,
): Promise<ServicePackRenewalDraftResult> {
  const source = await runtime.query<ServicePackRenewalDraftSource>(
    'crm.service_pack.renewal_draft_source',
    { packId: input.packId, ...(input.locale ? { locale: input.locale } : {}) },
    { actor, orgId },
  );
  const locale: ServicePackRenewalLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const facts: ServicePackRenewalFacts = {
    locale,
    packName: source.packName,
    remainingSessions: source.remainingSessions,
    totalSessions: source.totalSessions,
    price: source.price,
    currency: source.currency,
    expiresOnLabel: formatExpiryDayLabel(source.expiresAt, locale),
    orgName: source.orgName,
  };
  const fallback = (state: ServicePackRenewalAiState): ServicePackRenewalDraftResult => {
    const composed = buildFallbackServicePackRenewal(facts);
    return {
      packId: source.packId,
      ai: state,
      tainted: false,
      subject: composed.subject,
      body: composed.body,
      remainingSessions: source.remainingSessions,
      totalSessions: source.totalSessions,
      expiresAt: source.expiresAt,
    };
  };

  const ask = ai.reader?.servicePackRenewalWords;
  if (source.aiBlocked || !ask) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ask(
      {
        locale,
        attentionReason: source.attentionReason,
      },
      [source.orgName, source.packName],
    );
    if (result.kind === 'none') {
      console.error(`[service-pack-ai] wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeServicePackRenewal(facts, result.words);
    return {
      packId: source.packId,
      ai: 'used',
      tainted: true,
      subject: composed.subject,
      body: composed.body,
      remainingSessions: source.remainingSessions,
      totalSessions: source.totalSessions,
      expiresAt: source.expiresAt,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[service-pack-ai] wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
