// SPDX-License-Identifier: AGPL-3.0-only
// Dy inline suggestion in Inbox to attach a contact's Unified Customer Self-Service Hub link (#12389, Wave F3).
// - Appears ONLY when the customer's recent inbound messages ask about orders/quotes/retainers/bookings AND
//   the linked contact already has an active portal link (never auto-creates a portal link silently).
// - Uses ProposalSurface + CoworkerAttribution (zero "Hỏi Dy" chat buttons; Vy is the single Q&A interface).
// - Works 100% deterministically with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ConversationDetail } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  absoluteCustomerPortalUrl,
  getCustomerPortalLink,
  rememberCustomerPortalLink,
} from '../lib/customer-portal-session.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { installedModules } from '../lib/org-modules.ts';
import { activeOrg } from './conversation-drafts.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText } from './ui.tsx';

export function ConversationPortalSuggest({
  detail,
  onInsert,
}: {
  detail: ConversationDetail;
  onInsert: (text: string) => void;
}) {
  const t = useTranslations('conversations.portalSuggest');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const [dismissedForId, setDismissedForId] = useState<string | null>(null);
  const [evictedNotice, setEvictedNotice] = useState<string | null>(null);

  const orgSlug = activeOrg();
  const partyId = detail.conversation.contact?.partyId ?? null;
  const activeLinkId = detail.savedReplyContext?.activePortalLinkId ?? null;
  const hasActivePortalLink = detail.savedReplyContext?.hasActivePortalLink === true;
  const cachedLink =
    partyId && activeLinkId ? getCustomerPortalLink(orgSlug, partyId, activeLinkId) : null;
  const portalUrl = cachedLink ? absoluteCustomerPortalUrl(cachedLink.path) : undefined;
  const uiLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const latestInboundSeq = detail.messages.reduce(
    (max, msg) => (msg.direction === 'in' && msg.seq > max ? msg.seq : max),
    0,
  );
  const suggestOptions = orpc.crm.customerPortal.suggestForConversation.queryOptions({
    input: {
      conversationId: detail.conversation.id,
      locale: uiLocale,
      ...(portalUrl ? { portalUrl } : {}),
    },
  });

  const suggestQuery = useQuery({
    ...suggestOptions,
    queryKey: [...suggestOptions.queryKey, latestInboundSeq],
    enabled:
      detail.reply.allowed &&
      installedModules().includes('crm') &&
      partyId !== null &&
      hasActivePortalLink &&
      dismissedForId !== detail.conversation.id,
    retry: false,
    staleTime: 30_000,
  });

  const issueFreshAndInsert = useMutation({
    mutationFn: async () => {
      if (!partyId) return null;
      const created = await client.crm.customerPortal.createLink({ partyId });
      rememberCustomerPortalLink(orgSlug, [partyId, created.canonicalPartyId], {
        linkId: created.linkId,
        path: created.path,
      });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.customerPortal.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });
      const freshUrl = absoluteCustomerPortalUrl(created.path);
      const urlLine = uiLocale === 'en' ? `Customer Hub: ${freshUrl}` : `Cổng khách hàng: ${freshUrl}`;
      const existingMessage = suggestQuery.data?.message;
      const text =
        existingMessage && !existingMessage.includes('/-/customer#')
          ? (() => {
              const parts = existingMessage.split('\n\n');
              return parts.length >= 2
                ? [parts[0], urlLine, ...parts.slice(1)].join('\n\n')
                : `${existingMessage}\n\n${urlLine}`;
            })()
          : urlLine;
      return { message: text, evictedCount: created.evictedCount };
    },
    onSuccess: (result) => {
      if (!result) return;
      setEvictedNotice(
        result.evictedCount > 0 ? t('evictedNotice', { count: f.number(result.evictedCount) }) : null,
      );
      if (result.message) onInsert(result.message);
    },
  });

  const suggestion = suggestQuery.data;
  if (
    dismissedForId === detail.conversation.id ||
    !suggestion ||
    !suggestion.eligible ||
    !suggestion.message
  ) {
    return null;
  }

  return (
    <div className="border-b border-border/50 bg-muted/20 px-3 py-2">
      <ProposalSurface
        as="section"
        proposed
        className="space-y-2 rounded-xl p-3"
        aria-label={t('title')}
        data-testid="conversation-portal-suggest"
      >
      <CoworkerAttribution
        coworker="sales"
        badgeLabel={suggestion.tainted ? t('badgeAi') : t('badgeDeterministic')}
        source={t('hint')}
        tag={suggestion.tainted ? 'ai' : 'rule'}
      />
      <p className="whitespace-pre-wrap break-words text-sm text-foreground" data-testid="conversation-portal-suggest-text">
        {suggestion.message}
      </p>
      <div className="flex flex-wrap gap-1.5">
        {portalUrl ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={TOUCH_BUTTON}
            data-testid="conversation-portal-suggest-insert"
            onClick={() => onInsert(suggestion.message as string)}
          >
            {t('insert')}
          </Button>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              loading={issueFreshAndInsert.isPending}
              data-testid="conversation-portal-suggest-issue-insert"
              onClick={() => issueFreshAndInsert.mutate()}
            >
              {t('issueAndInsert')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={TOUCH_BUTTON}
              disabled={issueFreshAndInsert.isPending}
              data-testid="conversation-portal-suggest-insert-text"
              onClick={() => onInsert(suggestion.message as string)}
            >
              {t('insertTextOnly')}
            </Button>
          </>
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={TOUCH_BUTTON}
          onClick={() => setDismissedForId(detail.conversation.id)}
        >
          {t('dismiss')}
        </Button>
      </div>
      {evictedNotice && (
        <p role="status" aria-live="polite" className="text-xs font-medium text-foreground">
          {evictedNotice}
        </p>
      )}
      {issueFreshAndInsert.error && <ErrorText>{errorMessage(issueFreshAndInsert.error)}</ErrorText>}
    </ProposalSurface>
    </div>
  );
}
