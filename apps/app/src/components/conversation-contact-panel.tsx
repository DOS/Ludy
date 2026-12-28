// SPDX-License-Identifier: AGPL-3.0-only
// The right pane of the Inbox (CV3, #2306, plan docs/plan/conversations.md sections 5.4 and 11): who the customer is. The contact (the party, when a person
// linked one: a contact is never made by itself, because a comment is not consent to be in a CRM), the name the platform gave, the customer's other
// threads that the reader may read, and the way to link the thread to a contact or to create one. Linking is for those who may reply. What the reader may
// read of other threads is the database's decision: a thread they may not read is simply not listed.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { ConversationShareConsentView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { ErrorText } from './ui.tsx';
import { PaneError, PanelSkeleton } from './conversation-states.tsx';
import { ChannelCornerBadge, ConversationAvatar } from './conversation-avatar.tsx';
import { ContactOtherRow } from './conversation-contact-others.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useFormat } from '../i18n/provider.tsx';
import { channelKindLabel } from '../lib/conversation-labels.ts';
import { dismissContactMatch, dismissedContactMatches } from '../lib/conversation-dismissed.ts';
import { installedModules } from '../lib/org-modules.ts';
import { isModuleDeployed } from '../lib/cross-app-modules.ts';
import { canInsertQuoteLink } from '../lib/quote-reply.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { handleInlineEscape, useInlineDisclosureFocus } from '../lib/conversation-focus.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { ContactDeals } from './contact-deals.tsx';
import { ContactProjectsStrip } from './projects/contact-projects-strip.tsx';
import { ContactProfileSuggestions } from './contact-profile-suggestions.tsx';
import { InboxDirectOrderSection } from './inbox-direct-order.tsx';
import { PartyLoyaltyCard } from './loyalty-badge.tsx';
import { PartyReferralCard } from './party-referral-card.tsx';
import { meetingsInstalled } from './linked-meetings.tsx';
import { MeetingAskThread } from './meeting-ask-customer.tsx';
import { ConversationTasks } from './conversation-tasks.tsx';
import { RoadmapSignalModal } from './roadmap-signal-modal.tsx';
import { PersonalDataSection } from './conversation-erase.tsx';
import { conversationDetailQueryOptions, isConversationAccessDenied, OfflineVerifyNotice, POLL_MS, shouldMaskLoadedPane, useContactName, useMe, usePreserveParentScroll, useVerifyUnpauseState, verifySharedRefetch } from './conversation-inbox.tsx';
import { conversationPollInterval } from '../lib/conversation-detail-incremental.ts';
import { useStreamLive } from '../lib/stream-hook.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import { useCustomerAiState } from './conversation-intent.tsx';
import { FollowupReplyInsert } from './followup-draft.tsx';
import { canShowVerifiedSettlement, ContactOrderSettlementSection } from './order-settlement-chip.tsx';
import { QuoteReplyInsert } from './quote-send.tsx';

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.conversations.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.conversations.key() });
};
const SEARCH_PAUSE_MS = 300;
const MATCHES_STALE_MS = 5 * 60_000;

function ShareConsentCard({ consent, canWrite }: { consent: ConversationShareConsentView; canWrite: boolean }) {
  const t = useTranslations('conversations');
  const f = useFormat();
  const resolve = useMutation({
    mutationFn: (action: 'accept' | 'dismiss') =>
      client.conversations.resolveSharePhone({ consentId: consent.id, action }),
    onSuccess: () => {
      refresh();
    },
  });
  return (
    <section className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-xs" data-testid="conversation-share-consent">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge variant="outline">{t('shareInfo.consentBadge')}</Badge>
        <span className="text-muted-foreground">{f.dateTime(consent.sharedAt)}</span>
      </div>
      <p className="text-muted-foreground">{t('shareInfo.purposeLine', { text: consent.purposeText })}</p>
      {consent.pendingPhoneStatus === 'pending' && consent.pendingPhone && (
        <div className="space-y-2 rounded-md border border-border bg-background p-2" data-testid="conversation-share-pending-phone">
          <p className="font-medium text-foreground">{t('shareInfo.pendingPhonePrompt', { phone: consent.pendingPhone })}</p>
          {resolve.error && <ErrorText>{errorMessage(resolve.error)}</ErrorText>}
          {canWrite && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                className={TOUCH_BUTTON}
                loading={resolve.isPending}
                onClick={() => resolve.mutate('accept')}
                data-testid="conversation-share-phone-accept"
              >
                {t('shareInfo.acceptPhone')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={TOUCH_BUTTON}
                disabled={resolve.isPending}
                onClick={() => resolve.mutate('dismiss')}
                data-testid="conversation-share-phone-dismiss"
              >
                {t('shareInfo.dismissPhone')}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function subscribeQueryCache(onStoreChange: () => void): () => void {
  const cache = queryClient?.getQueryCache?.();
  return cache ? cache.subscribe(onStoreChange) : () => undefined;
}

// Reads a cached query's item count reactively without adding a duplicate useQuery call.
function useCachedCount(queryKey: readonly unknown[] | null, pickCount: (data: unknown) => number): number {
  const getSnapshot = () => {
    if (!queryKey || !queryClient?.getQueryData) return 0;
    return pickCount(queryClient.getQueryData(queryKey));
  };
  return useSyncExternalStore(subscribeQueryCache, getSnapshot, getSnapshot);
}

// The contacts the customer may be (CV3, #2306): the contact with the phone number the customer wrote first, then those with a similar name, ranked by the
// AI coworker when it is on. They are suggestions, shown only while the thread is not linked; nothing is linked until a person clicks. With the model off,
// spent or failing the names still come in their own order, with no error.
export function ContactSuggestions({ conversationId, lastSeq, enabled = true }: { conversationId: string; lastSeq: number; enabled?: boolean }) {
  const t = useTranslations('conversations.contact');
  const aiState = useCustomerAiState(enabled, `${conversationId}:${lastSeq}`);
  const aiOff = aiState === 'off';
  const matches = useQuery({
    queryKey: ['conversation-contact-matches', conversationId, lastSeq, aiOff ? 'off' : 'on'],
    queryFn: () => client.conversations.contactMatches({ conversationId }),
    enabled: enabled && aiState !== 'pending',
    // An answer that is not one yet (busy) is asked again soon, a few times.
    staleTime: (query) => (query.state.data?.ai === 'busy' ? 0 : MATCHES_STALE_MS),
    refetchInterval: (query) => (query.state.data?.ai === 'busy' && query.state.dataUpdateCount < 6 ? 4_000 : false),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const link = useMutation({ mutationFn: (partyId: string) => client.conversations.linkContact({ conversationId, partyId }), onSuccess: refresh });
  // The ones a person skipped for this thread stay skipped (#3637); a name-only match asks once more before it links, since a similar name is the weakest evidence.
  const [skipped, setSkipped] = useState<string[]>(() => dismissedContactMatches(conversationId));
  const [confirming, setConfirming] = useState<string | null>(null);
  const candidates = enabled && aiState !== 'pending' ? (matches.data?.candidates ?? []).filter((c) => !skipped.includes(c.partyId)) : [];
  if (candidates.length === 0) return null;
  return (
    <div className="space-y-1" data-testid="contact-suggestions">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t('suggested')}</h3>
        {/* The coworker is named as the ranker whenever the server response says a model ranked them. */}
        {matches.data?.ai === 'used' && (
          <Badge variant="proposal" data-testid="contact-ranked-by">
            {t('rankedBy')}
          </Badge>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t('suggestedHint')}</p>
      <ul className="divide-y divide-border rounded-md border border-border">
        {candidates.map((c) => (
          <li
            key={c.partyId}
            className="space-y-1.5 px-2 py-1.5"
            onKeyDown={(e) => {
              if (confirming === c.partyId) handleInlineEscape(e, () => setConfirming(null), link.isPending);
            }}
          >
            <div className="space-y-1.5">
              <span className="block min-w-0">
                <span className="block break-words text-foreground">{c.name}</span>
                <Badge variant="outline">{t(`reason.${c.reason}`)}</Badge>
              </span>
              {/* On their own row, wrapping: the panel is 16rem wide and a long company name must not push the buttons out of it. */}
              <span className="flex flex-wrap gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={`h-auto min-h-8 max-w-full whitespace-normal break-words text-left ${TOUCH_BUTTON}`}
                  loading={link.isPending && link.variables === c.partyId}
                  data-testid="contact-suggestion-link"
                  aria-describedby={confirming === c.partyId ? `name-only-${c.partyId}` : undefined}
                  onClick={() => (c.reason === 'name' && confirming !== c.partyId ? setConfirming(c.partyId) : link.mutate(c.partyId))}
                >
                  {confirming === c.partyId ? t('nameOnlyConfirm', { name: c.name }) : t('linkThis', { name: c.name })}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className={TOUCH_BUTTON}
                  variant="ghost"
                  aria-label={t('dismissLabel', { name: c.name })}
                  data-testid="contact-suggestion-dismiss"
                  onClick={() => {
                    // Added to what is on screen, not replaced by what storage returns: with storage blocked the earlier skips would come back.
                    dismissContactMatch(conversationId, c.partyId);
                    setSkipped((now) => [...new Set([...now, c.partyId])]);
                    setConfirming(null);
                  }}
                >
                  {t('dismiss')}
                </Button>
              </span>
            </div>
            {confirming === c.partyId && (
              <p id={`name-only-${c.partyId}`} role="status" className="text-xs text-muted-foreground" data-testid="contact-name-only-warn">
                {t('nameOnlyWarn', { name: c.name })}
              </p>
            )}
          </li>
        ))}
      </ul>
      {link.error && <ErrorText>{errorMessage(link.error)}</ErrorText>}
    </div>
  );
}

// A link an AI app made (#8188): it is shown as such, and a person confirms it to make it theirs. Until then a message of this thread is not accepted as the customer's own
// agreement to a quote.
function ConfirmAppLink({ conversationId, partyId }: { conversationId: string; partyId: string }) {
  const t = useTranslations('conversations.contact');
  const confirm = useMutation({ mutationFn: () => client.conversations.linkContact({ conversationId, partyId }), onSuccess: refresh });
  return (
    <div className="space-y-2 rounded-md border border-border p-2" data-testid="contact-linked-by-app">
      <p className="text-xs text-muted-foreground">{t('linkedByApp')}</p>
      <Button type="button" size="sm" className={TOUCH_BUTTON} variant="outline" loading={confirm.isPending} onClick={() => confirm.mutate()}>
        {t('confirmLink')}
      </Button>
      {confirm.error && <ErrorText>{errorMessage(confirm.error)}</ErrorText>}
    </div>
  );
}

function LinkContact({ conversationId, defaultName, hasParty, paused = false, masked = false }: { conversationId: string; defaultName: string; hasParty: boolean; paused?: boolean; masked?: boolean }) {
  const t = useTranslations('conversations.contact');
  const [text, setText] = useState('');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState(defaultName);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  useInlineDisclosureFocus({ open: creating && !masked, openTargetRef: createInputRef, returnTargetRef: createTriggerRef });
  const term = useDebounced(text.trim(), SEARCH_PAUSE_MS);
  const found = useQuery({ ...orpc.search.query.queryOptions({ input: { q: term } }), enabled: !paused && !masked && term.length >= 2 });
  const link = useMutation({
    mutationFn: (partyId: string | null) => client.conversations.linkContact({ conversationId, partyId }),
    onSuccess: () => {
      setText('');
      setCreating(false);
      refresh();
    },
  });
  // A new contact is a person by default: the platform gave a name, not a company; a person can fix it in the contacts screen.
  const create = useMutation({
    mutationFn: async () => {
      const party = await client.parties.create({ kind: 'person', name: name.trim() });
      await client.conversations.linkContact({ conversationId, partyId: party.partyId });
    },
    onSuccess: () => {
      setCreating(false);
      refresh();
    },
  });
  if (masked) return null;
  const parties = found.data?.parties ?? [];
  return (
    <div className="space-y-2" data-testid="contact-link">
      {hasParty && (
        <Button type="button" size="sm" className={TOUCH_BUTTON} variant="outline" loading={link.isPending} onClick={() => link.mutate(null)}>
          {t('unlink')}
        </Button>
      )}
      <label className="block text-xs font-medium text-muted-foreground" htmlFor={`link-${conversationId}`}>
        {t(hasParty ? 'change' : 'link')}
      </label>
      <Input id={`link-${conversationId}`} type="search" value={text} placeholder={t('linkSearch')} maxLength={100} className="h-8.5 rounded-lg md:text-xs" onChange={(e) => setText(e.target.value)} />
      {term.length >= 2 && !found.isPending && parties.length === 0 && <p className="text-xs text-muted-foreground">{t('noMatch')}</p>}
      {parties.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border" aria-label={t('results')}>
          {parties.slice(0, 5).map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="w-full px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 pointer-coarse:min-h-11"
                disabled={link.isPending}
                onClick={() => link.mutate(p.id)}
              >
                {p.name}
                {p.taxCode ? <span className="ml-1 text-xs text-muted-foreground">{p.taxCode}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      )}
      {link.error && <ErrorText>{errorMessage(link.error)}</ErrorText>}
      {creating ? (
        <form
          className="space-y-2"
          onKeyDown={(e) => handleInlineEscape(e, () => setCreating(false), create.isPending)}
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
        >
          <label className="block text-xs font-medium text-muted-foreground" htmlFor={`create-${conversationId}`}>
            {t('createName')}
          </label>
          <Input ref={createInputRef} id={`create-${conversationId}`} value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
          <div className="flex gap-2">
            <Button type="submit" size="sm" className={TOUCH_BUTTON} loading={create.isPending} disabled={name.trim() === ''}>
              {t('createSave')}
            </Button>
            <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" disabled={create.isPending} data-testid="contact-create-cancel" onClick={() => setCreating(false)}>
              {t('cancel')}
            </Button>
          </div>
          {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
        </form>
      ) : (
        <Button ref={createTriggerRef} type="button" size="sm" className={TOUCH_BUTTON} variant="outline" data-testid="contact-create-open" onClick={() => setCreating(true)}>
          {t('create')}
        </Button>
      )}
    </div>
  );
}

// Email marketing opt-out and double opt-in invite from Hộp thư (#8187): works with AI off, uses 44px touch targets,
// cites the latest inbound customer message when present, and never opts anyone in directly.
function ContactEmailConsent({
  partyId,
  latestInboundMessageId,
  paused = false,
}: {
  partyId: string;
  latestInboundMessageId: string | null;
  paused?: boolean;
}) {
  const t = useTranslations('conversations.contact.email');
  const tc = useTranslations('conversations.contact');
  const [confirmOptOut, setConfirmOptOut] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [topicId, setTopicId] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const topicSelectId = useId();
  const optOutTriggerRef = useRef<HTMLButtonElement>(null);
  const optOutConfirmRef = useRef<HTMLButtonElement>(null);
  const inviteTriggerRef = useRef<HTMLButtonElement>(null);
  const inviteSelectRef = useRef<HTMLSelectElement>(null);
  useInlineDisclosureFocus({ open: confirmOptOut && !paused, openTargetRef: optOutConfirmRef, returnTargetRef: optOutTriggerRef });
  useInlineDisclosureFocus({ open: inviteOpen && !paused, openTargetRef: inviteSelectRef, returnTargetRef: inviteTriggerRef });

  const topicsQuery = useQuery({
    ...orpc.email.topics.queryOptions(),
    enabled: inviteOpen && !paused,
  });
  const activeTopics = (topicsQuery.data?.topics ?? []).filter((tp) => tp.archivedAt === null);
  const selectedTopicId = topicId || activeTopics[0]?.id || '';

  const optOut = useMutation({
    mutationFn: () =>
      client.email.contactOptOut({
        partyId,
        ...(latestInboundMessageId ? { messageId: latestInboundMessageId } : {}),
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: () => {
      setConfirmOptOut(false);
      setStatusMessage(t('optOutDone'));
    },
  });

  const invite = useMutation({
    mutationFn: (targetTopicId: string) =>
      client.email.contactInvite({
        partyId,
        topicId: targetTopicId,
        ...(latestInboundMessageId ? { messageId: latestInboundMessageId } : {}),
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (res) => {
      setInviteOpen(false);
      if (res.status === 'already_subscribed') setStatusMessage(t('inviteAlreadySubscribed'));
      else if (res.status === 'suppressed') setStatusMessage(t('inviteSuppressed'));
      else setStatusMessage(t('inviteSent'));
    },
  });

  return (
    <section className="space-y-2 rounded-md border border-border p-2.5" data-testid="contact-email-consent">
      <h4 className="text-xs font-semibold text-foreground">{t('title')}</h4>
      <div className="flex flex-wrap gap-1.5">
        <Button
          ref={optOutTriggerRef}
          type="button"
          size="sm"
          variant="outline"
          className={TOUCH_BUTTON}
          disabled={paused}
          data-testid="contact-email-opt-out-open"
          onClick={() => {
            setConfirmOptOut((v) => !v);
            setInviteOpen(false);
            setStatusMessage(null);
          }}
        >
          {t('optOut')}
        </Button>
        <Button
          ref={inviteTriggerRef}
          type="button"
          size="sm"
          variant="outline"
          className={TOUCH_BUTTON}
          disabled={paused}
          data-testid="contact-email-invite-open"
          onClick={() => {
            setInviteOpen((v) => !v);
            setConfirmOptOut(false);
            setStatusMessage(null);
          }}
        >
          {t('invite')}
        </Button>
      </div>
      {confirmOptOut && (
        <div
          className="space-y-2 rounded-md border border-border bg-muted/40 p-2"
          data-testid="contact-email-opt-out-confirm-box"
          onKeyDown={(e) => handleInlineEscape(e, () => setConfirmOptOut(false), optOut.isPending)}
        >
          <p className="text-xs text-muted-foreground">{t('optOutHint')}</p>
          <div className="flex flex-wrap gap-1.5">
            <Button
              ref={optOutConfirmRef}
              type="button"
              size="sm"
              variant="destructive"
              className={TOUCH_BUTTON}
              loading={optOut.isPending}
              disabled={paused}
              data-testid="contact-email-opt-out-confirm"
              onClick={() => optOut.mutate()}
            >
              {t('optOutConfirm')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={TOUCH_BUTTON}
              disabled={optOut.isPending}
              onClick={() => setConfirmOptOut(false)}
            >
              {tc('cancel')}
            </Button>
          </div>
          {optOut.error && <ErrorText>{errorMessage(optOut.error)}</ErrorText>}
        </div>
      )}
      {inviteOpen && (
        <form
          className="space-y-2 rounded-md border border-border bg-muted/40 p-2"
          data-testid="contact-email-invite-form"
          onKeyDown={(e) => handleInlineEscape(e, () => setInviteOpen(false), invite.isPending)}
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (selectedTopicId) invite.mutate(selectedTopicId);
          }}
        >
          <p className="text-xs text-muted-foreground">{t('inviteHint')}</p>
          {topicsQuery.isError ? (
            <ErrorText>{errorMessage(topicsQuery.error)}</ErrorText>
          ) : !topicsQuery.isPending && activeTopics.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('noTopics')}</p>
          ) : (
            <div className="space-y-1">
              <label htmlFor={topicSelectId} className="block text-xs font-medium text-foreground">
                {t('inviteTopic')}
              </label>
              <NativeSelect
                ref={inviteSelectRef}
                id={topicSelectId}
                size="sm"
                className="w-full"
                value={selectedTopicId}
                disabled={paused || topicsQuery.isPending || invite.isPending}
                data-testid="contact-email-invite-topic"
                onChange={(e) => setTopicId(e.target.value)}
              >
                {activeTopics.map((tp) => (
                  <NativeSelectOption key={tp.id} value={tp.id}>
                    {tp.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          <div className="flex flex-wrap gap-1.5">
            <Button
              type="submit"
              size="sm"
              className={TOUCH_BUTTON}
              loading={invite.isPending}
              disabled={!selectedTopicId}
              data-testid="contact-email-invite-submit"
            >
              {t('inviteSend')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={TOUCH_BUTTON}
              disabled={invite.isPending}
              onClick={() => setInviteOpen(false)}
            >
              {tc('cancel')}
            </Button>
          </div>
          {invite.error && <ErrorText>{errorMessage(invite.error)}</ErrorText>}
        </form>
      )}
      {statusMessage && (
        <p role="status" className="text-xs text-muted-foreground" data-testid="contact-email-status">
          {statusMessage}
        </p>
      )}
    </section>
  );
}

function ContactTabTrigger({
  value,
  testId,
  label,
  count,
  countTestId,
  tooltip,
}: {
  value: string;
  testId: string;
  label: string;
  count: number;
  countTestId: string;
  tooltip?: string | undefined;
}) {
  const content = (
    <>
      {label}
      {count > 0 && (
        <span className="ml-1 text-xs text-muted-foreground tabular-nums" data-testid={countTestId}>
          {count}
        </span>
      )}
    </>
  );
  if (!tooltip) {
    return (
      <TabsTrigger value={value} className="flex-none px-1 text-xs" data-testid={testId}>
        {content}
      </TabsTrigger>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger render={<TabsTrigger value={value} className="flex-none px-1 text-xs" data-testid={testId} />}>
        {content}
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

// `onErased`: the thread is gone once its customer is erased, so the screen leaves it.
export function ContactPanel({
  conversationId,
  paused = false,
  verifyOnMount = false,
  onOpen,
  onErased,
}: {
  conversationId: string;
  paused?: boolean;
  verifyOnMount?: boolean;
  onOpen: (id: string) => void;
  onErased: () => void;
}) {
  const t = useTranslations('conversations.contact');
  const tc = useTranslations('conversations');
  const tRoadmap = useTranslations('projects.roadmap.admin');
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const contactName = useContactName();
  const { canWrite, canWriteDirect, isAdmin } = useMe();
  const [roadmapSignalOpen, setRoadmapSignalOpen] = useState(false);
  const streamLive = useStreamLive();
  const pageVisible = useDocumentVisible();
  const detailOptions = conversationDetailQueryOptions(conversationId, streamLive);
  const [denied, setDenied] = useState<{ id: string; error: Error } | null>(null);
  const currentDenied = denied?.id === conversationId ? denied.error : null;
  const active = !paused && !currentDenied;
  const detail = useQuery({
    ...detailOptions,
    enabled: active,
    refetchInterval: conversationPollInterval({ active, streamLive, pageVisible, intervalMs: POLL_MS }),
    refetchOnWindowFocus: active,
    refetchOnReconnect: active,
  });
  // Run a fresh post-unpause verification request (shared with ConversationThread) in the background while keeping already-loaded contact details visible (#13420),
  // masking only on initial deferred verification (?settings=true cold entry) or errors while retaining tasks/NewTask state across transient errors.
  const { verifying: verifyingAccess, offline: verifyingOffline } = useVerifyUnpauseState(
    paused || Boolean(currentDenied),
    (cancelExisting) => verifySharedRefetch(detailOptions.queryKey, () => detail.refetch({ cancelRefetch: false }), cancelExisting),
    true,
    verifyOnMount,
    detailOptions.queryKey,
    undefined,
    detail.data !== undefined,
  );
  const [initialVerifyState, setInitialVerifyState] = useState(() => ({
    id: conversationId,
    pending: verifyOnMount && detail.data !== undefined,
  }));
  if (initialVerifyState.id !== conversationId) {
    setInitialVerifyState({
      id: conversationId,
      pending: verifyOnMount && detail.data !== undefined,
    });
  } else if (initialVerifyState.pending && !verifyingAccess && !paused) {
    setInitialVerifyState({ id: conversationId, pending: false });
  }
  const initialVerifyPending = initialVerifyState.id === conversationId ? initialVerifyState.pending : verifyOnMount && detail.data !== undefined;
  const effectiveError = detail.error ?? (detail.data ? null : currentDenied);
  const accessDenied = isConversationAccessDenied(effectiveError);
  useEffect(() => {
    if (!detail.error && detail.data && currentDenied) {
      setDenied(null);
      return;
    }
    if (currentDenied) {
      if (detail.data !== undefined || isConversationAccessDenied(detail.error)) {
        queryClient.removeQueries({ queryKey: detailOptions.queryKey, exact: true });
      }
      return;
    }
    if (detail.error && isConversationAccessDenied(detail.error)) {
      setDenied({ id: conversationId, error: detail.error });
    }
  }, [conversationId, detail.data, currentDenied, detail.error]); // eslint-disable-line react-hooks/exhaustive-deps
  const pausePanelEffects = paused || verifyingAccess || Boolean(effectiveError);
  const { showVerifyMask, hideContent: hidePanelContent } = shouldMaskLoadedPane({
    initialVerifyPending,
    verifyingAccess,
    error: effectiveError,
  });
  const panelRef = useRef<HTMLElement>(null);
  usePreserveParentScroll(panelRef, hidePanelContent, detail.data !== undefined && !accessDenied, false);
  const crmInstalled = installedModules().includes('crm');
  const financeInstalled = installedModules().includes('finance');
  const projectsDeployed = isModuleDeployed('projects');
  const activePartyId = !accessDenied && !effectiveError && !hidePanelContent ? (detail.data?.conversation.contact.partyId ?? null) : null;
  const openDealsKey = activePartyId !== null && crmInstalled ? orpc.crm.deals.list.queryOptions({ input: { partyId: activePartyId, status: 'open' } }).queryKey : null;
  const tasksKey = !accessDenied && !effectiveError && !hidePanelContent && detail.data ? orpc.conversations.tasks.queryOptions({ input: { conversationId } }).queryKey : null;
  const openDealsCount = useCachedCount(openDealsKey, (data) => (data as { items?: unknown[] } | undefined)?.items?.length ?? 0);
  const tasksCount = useCachedCount(tasksKey, (data) => (data as { tasks?: unknown[] } | undefined)?.tasks?.length ?? 0);
  if ((hidePanelContent || paused) && roadmapSignalOpen) setRoadmapSignalOpen(false);
  if (!accessDenied && (detail.isPending || (((paused && !effectiveError) || verifyingAccess) && !detail.data))) {
    return <div className="p-4">{!paused && verifyingOffline ? <OfflineVerifyNotice testId="panel-offline" /> : <PanelSkeleton />}</div>;
  }
  if (!detail.data || accessDenied) {
    return (
      <div className="p-4">
        <PaneError
          message={errorMessage(effectiveError)}
          onRetry={() => {
            if (currentDenied) setDenied(null);
            else void detail.refetch();
          }}
          testId="panel-error"
        />
      </div>
    );
  }
  const { conversation: c, others } = detail.data;
  const canWriteThread = canWrite && (c.kind === 'comment_thread' || canWriteDirect);
  const showPrivatePanel = !effectiveError;
  const workCount = tasksCount + others.length;
  const name = contactName(c.contact);
  let latestInboundMessageId: string | null = null;
  for (let i = detail.data.messages.length - 1; i >= 0; i -= 1) {
    const msg = detail.data.messages[i]!;
    if (msg.direction === 'in' && msg.authorKind === 'contact' && !msg.removed) {
      latestInboundMessageId = msg.id;
      break;
    }
  }
  return (
    <>
      {showVerifyMask && (
        <div className="p-4">
          {!paused && verifyingOffline ? <OfflineVerifyNotice testId="panel-offline" /> : <PanelSkeleton />}
        </div>
      )}
      {!showVerifyMask && Boolean(effectiveError) && (
        <div className="p-4">
          <PaneError message={errorMessage(effectiveError)} onRetry={() => void detail.refetch()} testId="panel-error" />
        </div>
      )}
      <aside ref={panelRef} aria-label={t('title')} className={hidePanelContent ? 'hidden' : 'ludy-pane flex flex-col text-sm'} data-testid="contact-panel">
        {showPrivatePanel && (
          <div className="flex items-start gap-2.5 border-b border-border/60 p-4 pb-3">
            <ConversationAvatar name={name} avatarUrl={c.contact.avatarDataUrl} provider={c.channel.provider} size="lg" />
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="truncate text-sm font-semibold text-foreground" data-testid="contact-name">
                {name}
              </p>
              {c.contact.partyName ? (
                <p className="truncate text-xs text-muted-foreground">
                  {t('party')}: <span className="font-medium text-foreground">{c.contact.partyName}</span>
                </p>
              ) : (
                <div className="flex items-center gap-0.5">
                  <p className="truncate text-xs text-muted-foreground">{t('noParty')}</p>
                  <InfoPopover label={t('noPartyInfoLabel')} side="bottom" align="end" className="size-6 md:min-h-6 md:min-w-6">
                    {t('noPartyInfo')}
                  </InfoPopover>
                </div>
              )}
            </div>
          </div>
        )}
        <Tabs defaultValue="info" className="gap-0">
          <div className="border-b border-border/60 px-4">
            <TabsList variant="line" aria-label={t('tabs.label')} className="h-9 w-full justify-start gap-3 p-0">
              <ContactTabTrigger
                value="info"
                testId="contact-tab-info"
                label={t('tabs.info')}
                count={openDealsCount}
                countTestId="contact-tab-info-count"
                tooltip={openDealsCount > 0 ? t('tabs.dealsCount', { count: String(openDealsCount) }) : undefined}
              />
              <ContactTabTrigger
                value="work"
                testId="contact-tab-work"
                label={t('tabs.work')}
                count={workCount}
                countTestId="contact-tab-work-count"
                tooltip={others.length === 0 && tasksCount > 0 ? t('tabs.tasksCount', { count: String(tasksCount) }) : undefined}
              />
            </TabsList>
          </div>
          <TabsContent value="info" keepMounted className="space-y-2.5 p-3">
            {showPrivatePanel && (
              <DisclosureCard title={t('sections.mainInfo')} defaultOpen>
                <dl className="ludy-contact-dl grid grid-cols-[4.75rem_minmax(0,1fr)] items-baseline gap-x-2 gap-y-1.5 text-xs">
                  <dt className="text-muted-foreground">{t('sections.channel')}</dt>
                  <dd className="flex min-w-0 items-center gap-1.5 text-foreground">
                    <ChannelCornerBadge provider={c.channel.provider} className="size-3.5" />
                    <span className="truncate">{channelKindLabel(c.channel.displayName, tc(`kind.${c.kind}`))}</span>
                  </dd>
                  {c.contact.address && (
                    <>
                      <dt className="text-muted-foreground">{t('sections.address')}</dt>
                      <dd className="truncate text-foreground">{c.contact.address}</dd>
                    </>
                  )}
                  {c.contact.displayName && c.contact.partyName && c.contact.displayName !== c.contact.partyName && (
                    <>
                      <dt className="text-muted-foreground">{t('identity')}</dt>
                      <dd className="truncate text-foreground">{c.contact.displayName}</dd>
                    </>
                  )}
                </dl>
              </DisclosureCard>
            )}
            {showPrivatePanel && !hidePanelContent && detail.data.shareConsent && (
              <div className="border-b border-border/60 py-2.5">
                <ShareConsentCard consent={detail.data.shareConsent} canWrite={canWriteThread} />
              </div>
            )}
            {canWriteThread && (
              <DisclosureCard title={t('sections.crmLink')} defaultOpen>
                <div className="space-y-2.5">
                  {showPrivatePanel && c.contact.partyId === null && <ContactSuggestions conversationId={conversationId} lastSeq={c.lastSeq} enabled={!pausePanelEffects} />}
                  {!hidePanelContent && !effectiveError && c.contact.partyId !== null && c.contact.partyLinkedBy === 'grant' && <ConfirmAppLink conversationId={conversationId} partyId={c.contact.partyId} />}
                  <LinkContact key={`${conversationId}:${c.contact.partyId ?? ''}`} conversationId={conversationId} defaultName={c.contact.displayName ?? ''} hasParty={c.contact.partyId !== null} paused={pausePanelEffects} masked={Boolean(effectiveError)} />
                </div>
              </DisclosureCard>
            )}
            {/* Customer Loyalty Tier & Repeat-Buyer LTV recognition (#12391, Wave F5): zero N+1, AI-off parity. */}
            {showPrivatePanel && !hidePanelContent && crmInstalled && c.contact.partyId !== null && (
              <PartyLoyaltyCard
                key={`loyalty:${c.contact.partyId}`}
                partyId={c.contact.partyId}
                conversationId={conversationId}
                canEdit={canWrite}
                canManage={isAdmin}
                compact
                paused={pausePanelEffects}
              />
            )}
            {/* Customer Referral code, advocate status & Dy thank-you/voucher draft (#12507, Wave G3): AI-off parity. */}
            {showPrivatePanel && !hidePanelContent && crmInstalled && c.contact.partyId !== null && (
              <PartyReferralCard
                key={`referral:${c.contact.partyId}`}
                partyId={c.contact.partyId}
                conversationId={conversationId}
                canEdit={canWrite}
                canManage={isAdmin}
                compact
                paused={pausePanelEffects}
              />
            )}
            {/* Direct Sales Orders from Inbox (Chat Commerce, #12121): works with or without a linked contact and with AI off. */}
            {showPrivatePanel && !hidePanelContent && crmInstalled && (
              <InboxDirectOrderSection
                key={`direct-orders:${conversationId}`}
                conversationId={conversationId}
                partyId={c.contact.partyId}
                defaultBuyerName={c.contact.partyName ?? c.contact.displayName ?? ''}
                canWrite={canWrite}
                paused={pausePanelEffects}
              />
            )}
            {/* The customer's open deals and "Thêm cơ hội" (#3648): where the chat turns into a sale. Everyone who can read the thread reads the deals; only those who may write add one. */}
            {showPrivatePanel && !hidePanelContent && c.contact.partyId !== null && crmInstalled && (
              <div className="border-b border-border/60 py-2.5">
                <ContactDeals key={`deals:${c.contact.partyId}`} contact={{ id: c.contact.partyId, name: c.contact.partyName ?? name, kind: 'person', taxCode: null }} canEdit={canWrite} openOnly paused={pausePanelEffects} />
              </div>
            )}
            {showPrivatePanel && !hidePanelContent && c.contact.partyId !== null && projectsDeployed && (
              <ContactProjectsStrip
                key={`projects:${slug ?? ''}:${c.contact.partyId}`}
                partyId={c.contact.partyId}
                slug={slug}
                compact
                canWrite={canWrite}
                paused={pausePanelEffects}
                className="border-b border-border/60 py-2.5"
              />
            )}
            {showPrivatePanel &&
              !hidePanelContent &&
              c.contact.partyId !== null &&
              canShowVerifiedSettlement({
                partyLinkedBy: c.contact.partyLinkedBy,
                conversationKind: c.kind,
                senderUnverified: c.senderUnverified,
              }) &&
              crmInstalled &&
              financeInstalled && (
                <ContactOrderSettlementSection
                  key={`settlement:${conversationId}:${c.contact.partyId}`}
                  conversationId={conversationId}
                  partyId={c.contact.partyId}
                  partyName={c.contact.partyName ?? name}
                  conversationKind={c.kind}
                  partyLinkedBy={c.contact.partyLinkedBy}
                  senderUnverified={c.senderUnverified}
                  canWrite={canWrite}
                  canWriteThread={canWriteThread}
                  canReply={detail.data.reply.allowed}
                  paused={pausePanelEffects}
                />
              )}
            {showPrivatePanel && !hidePanelContent && c.contact.partyId !== null && crmInstalled && canWrite && (
              <div className="border-b border-border/60 py-2.5">
                <ContactProfileSuggestions key={`profile-suggestions:${conversationId}:${c.contact.partyId}`} partyId={c.contact.partyId} conversationId={conversationId} canEdit={canWrite} paused={pausePanelEffects} />
              </div>
            )}
            {showPrivatePanel && !hidePanelContent && c.contact.partyId !== null && canWrite && installedModules().includes('email') && (
              <div className="border-b border-border/60 py-2.5">
                <ContactEmailConsent
                  key={`email-consent:${conversationId}:${c.contact.partyId}`}
                  partyId={c.contact.partyId}
                  latestInboundMessageId={latestInboundMessageId}
                  paused={pausePanelEffects}
                />
              </div>
            )}
            {showPrivatePanel && isAdmin && !hidePanelContent && <PersonalDataSection detail={detail.data} contactName={name} onErased={onErased} />}
          </TabsContent>
          <TabsContent value="work" keepMounted className="space-y-3 p-3">
            <ConversationTasks key={`tasks:${conversationId}`} conversationId={conversationId} channelName={c.channel.displayName} canWrite={canWriteThread} paused={pausePanelEffects} />
            {/* Vy about this customer's meetings (#5980 step 2, #8164): a thread with a linked contact and a verified sender (never unverified email, bio inquiry, or lead); the server decides again from the thread. */}
            {showPrivatePanel && !hidePanelContent && c.contact.partyId !== null && meetingsInstalled() && c.kind !== 'lead' && c.senderUnverified !== true && (c.kind !== 'email' || c.senderUnverified === false) && (
              <MeetingAskThread key={`ask:${conversationId}:${c.contact.partyId}`} conversationId={conversationId} partyId={c.contact.partyId} paused={pausePanelEffects} />
            )}
            {canWriteThread && c.contact.partyId !== null && canInsertQuoteLink(c.kind) && <QuoteReplyInsert conversationId={conversationId} partyId={c.contact.partyId} canReply={detail.data.reply.allowed} paused={pausePanelEffects} />}
            {canWriteThread && c.contact.partyId !== null && canInsertQuoteLink(c.kind) && <FollowupReplyInsert conversationId={conversationId} partyId={c.contact.partyId} canReply={detail.data.reply.allowed} paused={pausePanelEffects} />}
            {showPrivatePanel && canWrite && installedModules().includes('projects') && (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={TOUCH_BUTTON}
                  onClick={() => setRoadmapSignalOpen(true)}
                  data-testid="conversation-link-roadmap"
                >
                  {tRoadmap('linkToRoadmapBtn')}
                </Button>
                {!hidePanelContent && !paused && (
                  <RoadmapSignalModal
                    open={roadmapSignalOpen}
                    onOpenChange={setRoadmapSignalOpen}
                    prefillSource={{
                      sourceType: 'kernel.conversation',
                      sourceId: conversationId,
                      accountLabel: c.contact.partyName ?? c.contact.displayName ?? null,
                      quoteExcerpt:
                        detail.data.messages.findLast((m) => m.direction === 'in' && m.body.trim().length > 0)?.body.slice(0, 1000) ?? null,
                    }}
                  />
                )}
              </div>
            )}
            {showPrivatePanel && (
              <DisclosureCard
                title={t('others')}
                badge={others.length > 0 ? <Badge variant="outline" className="tabular-nums">{others.length}</Badge> : undefined}
                defaultOpen={others.length > 0}
              >
                {others.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('noOthers')}</p>
                ) : (
                  <ul className="divide-y divide-border rounded-lg border border-border" data-testid="contact-others">
                    {others.map((o) => (
                      <ContactOtherRow key={o.id} other={o} onOpen={onOpen} />
                    ))}
                  </ul>
                )}
              </DisclosureCard>
            )}
          </TabsContent>
        </Tabs>
      </aside>
    </>
  );
}
