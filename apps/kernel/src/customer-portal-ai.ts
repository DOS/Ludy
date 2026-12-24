// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's Inbox customer portal hub link suggestion (#12389, Wave F3):
// Reads minimal zero-PII inquiry signals via crm.customer_portal.inbox_suggestion_source under RLS,
// then optionally asks InboxReader.customerPortalSuggestWords outside any DB transaction through the AI
// budget meter. Enforces ALL AI kill switches (global 'ai', org kill switch, module 'crm' kill switch, and
// conversation_setting.auto_draft) with 100% deterministic AI-off parity.
import {
  AiBudgetExhaustedError,
  buildFallbackCustomerPortalSuggestion,
  composeCustomerPortalSuggestion,
  type CustomerPortalSuggestFacts,
  type CustomerPortalSuggestLocale,
  type InboxReader,
} from '@ludy/agent';
import {
  CUSTOMER_PORTAL_PAGE_PATH,
  CUSTOMER_PORTAL_TOKEN_PATTERN,
  type CustomerPortalInboxSuggestInput,
  type CustomerPortalInboxSuggestion,
  type CustomerPortalSuggestAiState,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { customerPortalTokenHash, type CustomerPortalInboxSuggestionSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CustomerPortalAi {
  reader: Partial<Pick<InboxReader, 'customerPortalSuggestWords'>> | null;
  budget: DraftBudget;
}

export function customerPortalAi(reader: CustomerPortalAi['reader'], budget: DraftBudget): CustomerPortalAi {
  return { reader, budget };
}

export function normalizePublicCustomerPortalUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith(`${CUSTOMER_PORTAL_PAGE_PATH}#`)) {
    const token = trimmed.slice(CUSTOMER_PORTAL_PAGE_PATH.length + 1);
    if (CUSTOMER_PORTAL_TOKEN_PATTERN.test(token)) return `${CUSTOMER_PORTAL_PAGE_PATH}#${token}`;
    throw new DomainError('VALIDATION', 422, 'Liên kết cổng khách hàng không hợp lệ');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DomainError('VALIDATION', 422, 'Liên kết cổng khách hàng không hợp lệ');
  }
  const token = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== CUSTOMER_PORTAL_PAGE_PATH ||
    parsed.search !== '' ||
    !CUSTOMER_PORTAL_TOKEN_PATTERN.test(token)
  ) {
    throw new DomainError('VALIDATION', 422, 'Liên kết cổng khách hàng không hợp lệ');
  }
  return `${parsed.origin}${CUSTOMER_PORTAL_PAGE_PATH}#${token}`;
}

export function extractCustomerPortalToken(normalizedUrl: string | null): string | null {
  if (!normalizedUrl) return null;
  const idx = normalizedUrl.indexOf('#');
  if (idx === -1) return null;
  const token = normalizedUrl.slice(idx + 1);
  return CUSTOMER_PORTAL_TOKEN_PATTERN.test(token) ? token : null;
}

export async function suggestCustomerPortalForConversation(
  runtime: Runtime,
  ai: CustomerPortalAi,
  orgId: string,
  actor: UserActor,
  input: CustomerPortalInboxSuggestInput,
): Promise<CustomerPortalInboxSuggestion> {
  const normalizedUrl = normalizePublicCustomerPortalUrl(input.portalUrl);
  const rawToken = extractCustomerPortalToken(normalizedUrl);
  const portalTokenSha256 = rawToken ? customerPortalTokenHash(rawToken) : undefined;
  const source = await runtime.query<CustomerPortalInboxSuggestionSource>(
    'crm.customer_portal.inbox_suggestion_source',
    {
      conversationId: input.conversationId,
      ...(portalTokenSha256 ? { portalTokenSha256 } : {}),
    },
    { actor, orgId },
  );
  // Only echo a client-supplied portalUrl after verifying its SHA-256 hash matches an active link of this exact contact cluster.
  const portalUrl = source.portalUrlVerified ? normalizedUrl : null;
  if (!source.eligible) {
    return {
      eligible: false,
      ai: 'off',
      tainted: false,
      topics: source.topics,
      partyId: source.partyId,
      hasActivePortalLink: source.hasActivePortalLink,
      activeLinkId: source.activeLinkId,
      message: null,
    };
  }
  const locale: CustomerPortalSuggestLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const facts: CustomerPortalSuggestFacts = {
    locale,
    topics: source.topics,
    portalUrl,
  };
  const fallback = (state: CustomerPortalSuggestAiState): CustomerPortalInboxSuggestion => ({
    eligible: true,
    ai: state,
    tainted: false,
    topics: source.topics,
    partyId: source.partyId,
    hasActivePortalLink: source.hasActivePortalLink,
    activeLinkId: source.activeLinkId,
    message: buildFallbackCustomerPortalSuggestion(facts),
  });

  const ask = ai.reader?.customerPortalSuggestWords;
  if (source.aiBlocked || !ask) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ask(
      {
        locale,
        topics: source.topics,
        hasPortalUrl: portalUrl !== null,
      },
      [source.sellerName],
    );
    if (result.kind === 'none') {
      console.error(`[customer-portal-ai] wording refused: ${result.code}`);
      return fallback('refused');
    }
    return {
      eligible: true,
      ai: 'used',
      tainted: true,
      topics: source.topics,
      partyId: source.partyId,
      hasActivePortalLink: source.hasActivePortalLink,
      activeLinkId: source.activeLinkId,
      message: composeCustomerPortalSuggestion(facts, result.words),
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[customer-portal-ai] wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
