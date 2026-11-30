// SPDX-License-Identifier: AGPL-3.0-only
// Mobile contact detail screen: contact info, open deals (decimal-string money), last conversation preview, optional Vy draft summary, and typed quick note composer (issue #5637).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, Text, TextInput, View } from 'react-native';
import { normalizeServerUrl } from '../../config.ts';
import { externalBrowser } from '../../platform/browser.ts';
import { clientFor, contactsCache, SERVER_POLICY, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { buildWebUrl, formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import {
  formatChannelProviderLabel,
  formatRelativeTimestamp,
  type OrgRole,
} from '../conversations/model.ts';
import {
  loadContactLookupDetail,
  requestContactVySummary,
  submitContactQuickNote,
  type ContactActionOutcome,
  type ContactLookupDetail,
} from './actions.ts';
import type { CachedContactDetail } from './cache.ts';
import {
  buildContactWebPath,
  extractLastConversationMessages,
  formatDealAmount,
  QUICK_NOTE_BODY_MAX,
  QUICK_NOTE_TITLE_MAX,
  resolveStageName,
  resolveVySummaryAvailability,
  sumDecimalMoneyStrings,
  type ContactRecord,
  type QuickNoteTargetMode,
  type VyDraftSummaryContent,
} from './model.ts';

interface ContactDetailScreenProps {
  partyId: string;
  initialContact?: ContactRecord | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly?: boolean;
  onBack: () => void;
  onOpenConversation?: (conversationId: string) => void;
}

function statusLabelKey(
  status: 'new' | 'pending' | 'resolved',
): 'conversations.status.new' | 'conversations.status.pending' | 'conversations.status.resolved' {
  if (status === 'new') return 'conversations.status.new';
  if (status === 'pending') return 'conversations.status.pending';
  return 'conversations.status.resolved';
}

export function ContactDetailScreen(props: ContactDetailScreenProps) {
  const {
    partyId,
    initialContact,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    isReadOnly = false,
    onBack,
    onOpenConversation,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [cachedDetail, setCachedDetail] = useState<CachedContactDetail | null>(null);
  const [cacheLoaded, setCacheLoaded] = useState(false);
  const [vyDraft, setVyDraft] = useState<VyDraftSummaryContent | null>(null);
  const [vyBusy, setVyBusy] = useState(false);
  const [vyError, setVyError] = useState<string | null>(null);

  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [notePrivateOnly, setNotePrivateOnly] = useState(false);
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteFeedback, setNoteFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);
  const [webFeedback, setWebFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}:${partyId}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}:${partyId}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setCachedDetail(null);
    setCacheLoaded(false);
    setVyDraft(null);
    setVyError(null);
    setNoteTitle('');
    setNoteBody('');
    setNotePrivateOnly(false);
    setNoteFeedback(null);
    setWebFeedback(null);

    if (!userId) {
      setCacheLoaded(true);
      return () => {
        cancelled = true;
      };
    }

    void contactsCache
      .load(serverUrl, orgSlug, userId)
      .then((snap) => {
        if (!cancelled) {
          setCachedDetail(snap?.details[partyId] ?? null);
          setCacheLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCachedDetail(null);
          setCacheLoaded(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [serverUrl, orgSlug, userId, partyId]);

  const detailQueryKey = useMemo(
    () => ['contacts', 'detail', serverUrl, orgSlug, userId ?? '', partyId, aiEnabled ? 'ai1' : 'ai0'] as const,
    [serverUrl, orgSlug, userId, partyId, aiEnabled],
  );

  const detailQuery = useQuery<ContactActionOutcome<ContactLookupDetail>>({
    queryKey: detailQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = contactsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${partyId}`;
      const outcome = await loadContactLookupDetail(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { partyId, role, aiEnabled },
      );

      const cur = session.state();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        contactsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (userId) {
        if (outcome.ok) {
          const d = outcome.value;
          const newest = d.conversations[0];
          const previewText =
            d.latestConversationDetail?.conversation.preview ??
            d.latestConversationDetail?.messages[d.latestConversationDetail.messages.length - 1]?.body ??
            '';
          void contactsCache
            .upsertDetail({
              serverUrl,
              orgSlug,
              userId,
              savedAt: Date.now(),
              expectedEpoch: startEpoch,
              signal,
              isSessionStillActive: () => {
                const s = session.state();
                return s.status === 'active' && !s.readOnly && s.serverUrl === serverUrl && s.orgSlug === orgSlug;
              },
              detail: {
                contact: d.contact,
                openDeals: d.openDeals,
                openDealsHasMore: d.openDealsHasMore,
                stages: d.stages,
                lastConversation: newest
                  ? {
                      id: newest.id,
                      provider: newest.channel.provider,
                      channelDisplayName: newest.channel.displayName,
                      kind: newest.kind,
                      status: newest.status,
                      lastMessageAt: newest.lastMessageAt,
                      preview: previewText,
                    }
                  : null,
                conversationCount: d.conversations.length,
                recentNotes: d.recentNotes,
              },
            })
            .then((saved) => {
              if (saved && mountedRef.current && scopeRef.current === activeScope) {
                setCachedDetail(saved.details[partyId] ?? null);
              }
            })
            .catch(() => undefined);
        } else if (outcome.reason === 'not-found' || outcome.reason === 'auth') {
          void contactsCache.evictContact({
            serverUrl,
            orgSlug,
            userId,
            partyId,
            expectedEpoch: startEpoch,
            signal,
          });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedDetail(null);
          }
        }
      }

      return outcome;
    },
    enabled: !isReadOnly,
    retry: false,
    staleTime: 15_000,
  });

  const liveOutcome = !isReadOnly ? detailQuery.data : undefined;
  const liveDetail = liveOutcome && liveOutcome.ok ? liveOutcome.value : null;
  const isOfflineMode = isReadOnly || (liveOutcome !== undefined && !liveOutcome.ok && liveOutcome.reason === 'offline');
  const isNotFound = liveOutcome !== undefined && !liveOutcome.ok && liveOutcome.reason === 'not-found';
  const isLoadFailure =
    liveOutcome !== undefined && !liveOutcome.ok && liveOutcome.reason !== 'offline' && liveOutcome.reason !== 'not-found';

  const hasDetailData = liveDetail !== null || cachedDetail !== null;
  const contact: ContactRecord | null = liveDetail?.contact ?? cachedDetail?.contact ?? initialContact ?? null;
  const openDeals = liveDetail?.openDeals ?? cachedDetail?.openDeals ?? [];
  const openDealsHasMore = liveDetail ? liveDetail.openDealsHasMore : Boolean(cachedDetail?.openDealsHasMore);
  const stages = liveDetail?.stages ?? cachedDetail?.stages ?? [];
  const recentNotes = liveDetail?.recentNotes ?? cachedDetail?.recentNotes ?? [];
  const conversations = liveDetail?.conversations ?? [];
  const latestConvRef = conversations[0] ?? null;
  const latestConvDetail = liveDetail?.latestConversationDetail ?? null;
  const cachedLastConv = cachedDetail?.lastConversation ?? null;
  const conversationCount = liveDetail ? liveDetail.conversations.length : (cachedDetail?.conversationCount ?? 0);

  const openDealsTotal = useMemo(
    () => (openDeals.length > 0 ? sumDecimalMoneyStrings(openDeals.map((d) => d.amount)) : null),
    [openDeals],
  );

  const vyAvailability = useMemo(
    () =>
      resolveVySummaryAvailability({
        aiEnabled,
        isOffline: isOfflineMode,
        role,
        latestMeeting: liveDetail?.latestMeeting ?? null,
        meetingBriefStatus: liveDetail?.meetingBriefStatus ?? null,
        latestNote: recentNotes[0] ?? null,
        noteVyStatus: liveDetail?.noteVyStatus ?? null,
        latestConversationDetail: latestConvDetail,
        locale,
      }),
    [aiEnabled, isOfflineMode, role, liveDetail, recentNotes, latestConvDetail, locale],
  );

  const noteTargetMode: QuickNoteTargetMode | null = liveDetail
    ? liveDetail.notesModuleAvailable
      ? 'notes'
      : latestConvRef
        ? 'conversation'
        : null
    : null;
  const isWaitingForNoteLiveSync = liveDetail === null && !isOfflineMode && !isLoadFailure && role !== 'viewer';

  async function handleOpenWeb() {
    if (!contact) return;
    setWebFeedback(null);
    const rel = buildContactWebPath(contact);
    const url = rel ? buildWebUrl(serverUrl, orgSlug, rel, SERVER_POLICY) : null;
    const allowedOrigin = normalizeServerUrl(serverUrl);
    if (!url || !allowedOrigin) {
      setWebFeedback(t('approvals.outcome.webError'));
      return;
    }
    const ok = await externalBrowser.openWeb(url, allowedOrigin);
    if (!ok && mountedRef.current) {
      setWebFeedback(t('approvals.outcome.webError'));
    }
  }

  async function handleAskVySummary() {
    if (vyBusy || !vyAvailability.available || !vyAvailability.requestSource) return;
    const activeScope = scopeRef.current;
    setVyBusy(true);
    setVyError(null);
    try {
      const result = await requestContactVySummary(
        {
          client,
          isOffline: isOfflineMode,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          source: vyAvailability.requestSource,
          role,
          aiEnabled,
          locale,
        },
      );
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (result.ok) {
        setVyDraft(result.value);
        return;
      }
      if (result.reason === 'ai-off') setVyError(t('contacts.detail.vyOffHint'));
      else if (result.reason === 'ai-paused') setVyError(t('contacts.detail.vyPausedHint'));
      else if (result.reason === 'ai-budget') setVyError(t('contacts.detail.vyBudgetHint'));
      else if (result.reason === 'ai-forbidden') setVyError(t('contacts.detail.vyForbiddenHint'));
      else if (result.reason === 'offline') setVyError(t('contacts.detail.vyOfflineHint'));
      else if (result.reason === 'viewer') setVyError(t('contacts.detail.vyViewerHint'));
      else if (result.reason === 'empty') setVyError(t('contacts.detail.vyEmpty'));
      else if (result.reason === 'rate-limited') {
        setVyError(
          result.retryAfterSeconds
            ? t('contacts.detail.vyRateLimitedWait', { seconds: String(result.retryAfterSeconds) })
            : t('contacts.detail.vyRateLimited'),
        );
      } else {
        setVyError(t('contacts.detail.vyError', { detail: result.message || result.code || result.reason }));
      }
    } finally {
      if (mountedRef.current && scopeRef.current === activeScope) {
        setVyBusy(false);
      }
    }
  }

  async function handleSaveQuickNote() {
    if (noteBusy || !contact || !noteTargetMode) return;
    const activeScope = scopeRef.current;
    setNoteBusy(true);
    setNoteFeedback(null);
    try {
      const outcome = await submitContactQuickNote(
        {
          client,
          isOffline: isOfflineMode,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          partyId: contact.id,
          contactName: contact.name,
          title: noteTitle,
          body: noteBody,
          visibility: notePrivateOnly ? 'private' : 'org',
          role,
          locale,
          targetMode: noteTargetMode,
          conversationId: latestConvRef?.id ?? null,
        },
      );
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (outcome.ok) {
        setNoteTitle('');
        setNoteBody('');
        setNoteFeedback({ tone: 'info', text: t('contacts.detail.noteSaved') });
        void qc.invalidateQueries({ queryKey: detailQueryKey });
        return;
      }
      if (outcome.reason === 'offline') {
        setNoteFeedback({ tone: 'warn', text: t('contacts.detail.noteOfflineHint') });
      } else if (outcome.reason === 'viewer') {
        setNoteFeedback({ tone: 'warn', text: t('contacts.detail.noteViewerReadOnly') });
      } else if (outcome.reason === 'empty') {
        setNoteFeedback({ tone: 'warn', text: t('contacts.detail.noteEmpty') });
      } else if (outcome.reason === 'invalid-char') {
        setNoteFeedback({ tone: 'danger', text: t('contacts.detail.noteInvalidChar') });
      } else if (outcome.reason === 'title-too-long') {
        setNoteFeedback({
          tone: 'warn',
          text: t('contacts.detail.noteTitleTooLong', { max: String(outcome.max ?? QUICK_NOTE_TITLE_MAX) }),
        });
      } else if (outcome.reason === 'body-too-long') {
        setNoteFeedback({
          tone: 'warn',
          text: t('contacts.detail.noteBodyTooLong', { max: String(outcome.max ?? QUICK_NOTE_BODY_MAX) }),
        });
      } else {
        setNoteFeedback({
          tone: 'danger',
          text: t('contacts.detail.noteFailed', { detail: outcome.message || outcome.code || outcome.reason }),
        });
      }
    } finally {
      if (mountedRef.current && scopeRef.current === activeScope) {
        setNoteBusy(false);
      }
    }
  }

  const recentMessages = latestConvDetail ? extractLastConversationMessages(latestConvDetail) : [];
  const noteCharsLeft = QUICK_NOTE_BODY_MAX - noteBody.length;
  const nowMs = Date.now();
  const isDetailLoading = !hasDetailData && !isOfflineMode && !isNotFound && !isLoadFailure && (detailQuery.isPending || !cacheLoaded);

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl
          refreshing={detailQuery.isFetching && !detailQuery.isPending}
          onRefresh={() => {
            if (!isReadOnly) void detailQuery.refetch();
          }}
        />
      }
    >
      <View style={styles.row}>
        <LinkButton label={t('contacts.back')} onPress={onBack} />
        <View style={styles.actionsRow}>
          {!isReadOnly ? (
            <LinkButton
              label={t('contacts.refresh')}
              disabled={detailQuery.isFetching}
              onPress={() => void detailQuery.refetch()}
            />
          ) : null}
          {contact ? <LinkButton label={t('contacts.openWeb')} onPress={() => void handleOpenWeb()} /> : null}
        </View>
      </View>

      {webFeedback ? (
        <Banner tone="danger">
          <Body tone="danger">{webFeedback}</Body>
        </Banner>
      ) : null}

      {isOfflineMode && cachedDetail ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('contacts.cachedHint', { time: formatDateTimeShort(cachedDetail.cachedAt, locale) })}
          </Body>
        </Banner>
      ) : null}

      {liveDetail && liveDetail.partialFailureCount > 0 ? (
        <Banner tone="warn">
          <Body tone="warning">{t('contacts.detail.partialWarning')}</Body>
        </Banner>
      ) : null}

      {isNotFound ? (
        <Banner tone="danger">
          <Body tone="danger">{t('contacts.detail.notFound')}</Body>
        </Banner>
      ) : !contact && isDetailLoading ? (
        <View style={{ alignItems: 'center', gap: 10, paddingVertical: 24 }}>
          <ActivityIndicator accessibilityLabel={t('contacts.detail.loading')} />
          <Body tone="muted">{t('contacts.detail.loading')}</Body>
        </View>
      ) : !contact ? (
        <Banner tone="danger">
          <Body tone="danger">{isOfflineMode ? t('contacts.detail.offlineError') : t('contacts.detail.loadError')}</Body>
          {!isReadOnly ? (
            <SecondaryButton label={t('home.retry')} onPress={() => void detailQuery.refetch()} />
          ) : null}
        </Banner>
      ) : (
        <>
          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <Title>{contact.name}</Title>
            <View style={styles.actionsRow}>
              <Badge label={t(contact.kind === 'organization' ? 'contacts.kind.organization' : 'contacts.kind.person')} />
              {contact.actorOrigin === 'mcp' || contact.tainted ? (
                <Badge label={t('contacts.aiWrittenBadge')} tone="warn" />
              ) : null}
            </View>
            <SectionHeading>{t('contacts.detail.infoTitle')}</SectionHeading>
            <Text style={[styles.meta, { color: palette.text }]}>
              {`${t('contacts.detail.phone')}: ${contact.phone ?? t('contacts.detail.none')}`}
            </Text>
            <Text style={[styles.meta, { color: palette.text }]}>
              {`${t('contacts.detail.email')}: ${contact.email ?? t('contacts.detail.none')}`}
            </Text>
            {contact.kind === 'person' && contact.company ? (
              <Text style={[styles.meta, { color: palette.text }]}>
                {`${t('contacts.detail.company')}: ${contact.company.name}`}
              </Text>
            ) : null}
            {contact.taxCode ? (
              <Text style={[styles.meta, { color: palette.text }]}>
                {`${t('contacts.detail.taxCode')}: ${contact.taxCode}`}
              </Text>
            ) : null}
            {contact.address ? (
              <Text style={[styles.meta, { color: palette.text }]}>
                {`${t('contacts.detail.address')}: ${contact.address}`}
              </Text>
            ) : null}
          </View>

          {isDetailLoading ? (
            <View style={{ alignItems: 'center', gap: 10, paddingVertical: 20 }}>
              <ActivityIndicator accessibilityLabel={t('contacts.detail.loading')} />
              <Body tone="muted">{t('contacts.detail.loading')}</Body>
            </View>
          ) : !hasDetailData && isOfflineMode ? (
            <Banner tone="warn">
              <Body tone="warning">{t('contacts.detail.offlineError')}</Body>
            </Banner>
          ) : !hasDetailData && isLoadFailure ? (
            <Banner tone="danger">
              <Body tone="danger">{t('contacts.detail.loadError')}</Body>
              {!isReadOnly ? (
                <SecondaryButton label={t('home.retry')} onPress={() => void detailQuery.refetch()} />
              ) : null}
            </Banner>
          ) : (
            <>
              {isLoadFailure ? (
                <Banner tone="danger">
                  <Body tone="danger">{t('contacts.detail.loadError')}</Body>
                  {!isReadOnly ? (
                    <SecondaryButton label={t('home.retry')} onPress={() => void detailQuery.refetch()} />
                  ) : null}
                </Banner>
              ) : null}

              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <SectionHeading>
                  {t('contacts.detail.openDealsTitle', { count: String(openDeals.length) })}
                </SectionHeading>
                {openDealsTotal !== null ? (
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {openDealsHasMore
                      ? t('contacts.detail.openDealsTotalTruncated', {
                          count: String(openDeals.length),
                          total: formatDealAmount(openDealsTotal, openDeals[0]?.currency ?? 'VND', locale),
                        })
                      : t('contacts.detail.openDealsTotal', {
                          total: formatDealAmount(openDealsTotal, openDeals[0]?.currency ?? 'VND', locale),
                        })}
                  </Text>
                ) : null}
                {openDeals.length === 0 ? (
                  <Body tone="muted">{t('contacts.detail.openDealsEmpty')}</Body>
                ) : (
                  openDeals.map((deal) => (
                    <View
                      key={deal.id}
                      style={{
                        borderTopWidth: 1,
                        borderTopColor: palette.border,
                        paddingTop: 10,
                        gap: 4,
                      }}
                    >
                      <Text style={[styles.cardTitle, { color: palette.text }]}>{deal.title}</Text>
                      <View style={styles.actionsRow}>
                        <Badge label={resolveStageName(deal.stageId, deal.stageKind, stages, locale)} />
                        {deal.followUp ? <Badge label={t('contacts.detail.followUpFlag')} tone="warn" /> : null}
                      </View>
                      <Text style={[styles.amount, { color: palette.text }]}>
                        {formatDealAmount(deal.amount, deal.currency, locale)}
                      </Text>
                      {deal.expectedClose ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('contacts.detail.expectedClose', { date: formatDateShort(deal.expectedClose, locale) })}
                        </Text>
                      ) : null}
                    </View>
                  ))
                )}
              </View>

              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <SectionHeading>{t('contacts.detail.lastConversationTitle')}</SectionHeading>
                {latestConvRef || cachedLastConv ? (
                  <>
                    <View style={styles.actionsRow}>
                      <Badge
                        label={formatChannelProviderLabel(
                          latestConvRef?.channel.provider ?? cachedLastConv?.provider ?? 'sandbox',
                          latestConvRef?.kind ?? cachedLastConv?.kind ?? 'direct',
                        )}
                      />
                      <Badge
                        label={t(statusLabelKey(latestConvRef?.status ?? cachedLastConv?.status ?? 'new'))}
                        tone={(latestConvRef?.status ?? cachedLastConv?.status) === 'new' ? 'warn' : 'info'}
                      />
                    </View>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${latestConvRef?.channel.displayName ?? cachedLastConv?.channelDisplayName ?? ''}${
                        (latestConvRef?.lastMessageAt ?? cachedLastConv?.lastMessageAt)
                          ? ` - ${formatRelativeTimestamp(
                              latestConvRef?.lastMessageAt ?? cachedLastConv?.lastMessageAt,
                              nowMs,
                              locale,
                            )}`
                          : ''
                      }`}
                    </Text>

                    {liveDetail?.latestConversationRestricted ? (
                      <Body tone="muted">{t('contacts.detail.lastConversationRestricted')}</Body>
                    ) : recentMessages.length > 0 ? (
                      recentMessages.map((msg) => (
                        <View
                          key={msg.id}
                          style={{
                            borderLeftWidth: 3,
                            borderLeftColor: msg.direction === 'in' ? palette.primary : palette.border,
                            paddingLeft: 10,
                            gap: 2,
                          }}
                        >
                          <Text style={[styles.meta, { fontWeight: '600', color: palette.text }]}>
                            {msg.direction === 'in'
                              ? (msg.authorName ?? t('contacts.detail.senderCustomer'))
                              : t('contacts.detail.senderTeam')}
                          </Text>
                          <Text style={[styles.body, { color: palette.text }]}>{msg.body}</Text>
                        </View>
                      ))
                    ) : (latestConvDetail?.conversation.preview ?? cachedLastConv?.preview) ? (
                      <Body>{latestConvDetail?.conversation.preview ?? cachedLastConv?.preview ?? ''}</Body>
                    ) : (
                      <Body tone="muted">{t('conversations.noPreview')}</Body>
                    )}

                    {conversationCount > 1 ? (
                      <Body tone="muted">
                        {t('contacts.detail.moreConversations', { count: String(conversationCount - 1) })}
                      </Body>
                    ) : null}

                    {onOpenConversation && (latestConvRef?.id ?? cachedLastConv?.id) ? (
                      <SecondaryButton
                        label={t('contacts.detail.openConversation')}
                        onPress={() => {
                          const targetId = latestConvRef?.id ?? cachedLastConv?.id;
                          if (targetId) onOpenConversation(targetId);
                        }}
                      />
                    ) : null}
                  </>
                ) : (
                  <Body tone="muted">{t('contacts.detail.lastConversationEmpty')}</Body>
                )}
              </View>

              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <View style={styles.row}>
                  <SectionHeading>{t('contacts.detail.vyTitle')}</SectionHeading>
                  <Badge label={t('contacts.detail.vyBadge')} tone="warn" />
                </View>
                <Body tone="muted">{t('contacts.detail.vyDisclaimer')}</Body>

                {!vyAvailability.available ? (
                  <Body tone="muted">
                    {vyAvailability.reason === 'ai-off'
                      ? t('contacts.detail.vyOffHint')
                      : vyAvailability.reason === 'paused'
                        ? t('contacts.detail.vyPausedHint')
                        : vyAvailability.reason === 'budget'
                          ? t('contacts.detail.vyBudgetHint')
                          : vyAvailability.reason === 'forbidden'
                            ? t('contacts.detail.vyForbiddenHint')
                            : vyAvailability.reason === 'offline'
                              ? t('contacts.detail.vyOfflineHint')
                              : vyAvailability.reason === 'viewer'
                                ? t('contacts.detail.vyViewerHint')
                                : t('contacts.detail.vyNoSourceHint')}
                  </Body>
                ) : (
                  <>
                    {vyAvailability.liveConversationDraft ? (
                      <Banner tone="info">
                        <Text style={[styles.meta, { fontWeight: '700', color: palette.text }]}>
                          {t('contacts.detail.vyLiveReplyTitle')}
                        </Text>
                        <Body>{vyAvailability.liveConversationDraft.summary}</Body>
                        {onOpenConversation && latestConvRef ? (
                          <LinkButton
                            label={t('contacts.detail.vyOpenToApprove')}
                            onPress={() => onOpenConversation(latestConvRef.id)}
                          />
                        ) : null}
                      </Banner>
                    ) : null}

                    {vyDraft ? (
                      <Banner tone="info">
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('contacts.detail.vySourceHint', { source: vyDraft.sourceLabel })}
                        </Text>
                        <Body>{vyDraft.summary}</Body>
                        {vyDraft.bullets.map((bullet, idx) => (
                          <Text key={`${idx}:${bullet}`} style={[styles.meta, { color: palette.text }]}>
                            {`- ${bullet}`}
                          </Text>
                        ))}
                        <LinkButton label={t('contacts.detail.vyHide')} onPress={() => setVyDraft(null)} />
                      </Banner>
                    ) : null}

                    {vyError ? (
                      <Banner tone="warn">
                        <Body tone="warning">{vyError}</Body>
                      </Banner>
                    ) : null}

                    {vyAvailability.requestSource ? (
                      <SecondaryButton
                        label={vyBusy ? t('contacts.detail.vyAsking') : t('contacts.detail.vyAskButton')}
                        busy={vyBusy}
                        disabled={vyBusy || isOfflineMode}
                        onPress={() => void handleAskVySummary()}
                      />
                    ) : null}
                  </>
                )}
              </View>

              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <SectionHeading>{t('contacts.detail.notesTitle')}</SectionHeading>

                {recentNotes.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { fontWeight: '600', color: palette.muted }]}>
                      {t('contacts.detail.recentNotesTitle', { count: String(recentNotes.length) })}
                    </Text>
                    {recentNotes.slice(0, 5).map((note) => (
                      <View
                        key={note.id}
                        style={{
                          borderTopWidth: 1,
                          borderTopColor: palette.border,
                          paddingTop: 8,
                          gap: 4,
                        }}
                      >
                        <Text style={[styles.body, { fontWeight: '600', color: palette.text }]}>{note.title}</Text>
                        <View style={styles.actionsRow}>
                          <Badge
                            label={t(
                              note.visibility === 'org'
                                ? 'contacts.detail.noteVisibilityOrg'
                                : 'contacts.detail.noteVisibilityPrivate',
                            )}
                          />
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {formatDateShort(note.updatedAt, locale)}
                          </Text>
                        </View>
                      </View>
                    ))}
                  </View>
                ) : null}

                {role === 'viewer' ? (
                  <Body tone="muted">{t('contacts.detail.noteViewerReadOnly')}</Body>
                ) : liveDetail !== null && noteTargetMode === null ? (
                  <Body tone="muted">{t('contacts.detail.noteUnavailable')}</Body>
                ) : (
                  <View style={{ gap: 8 }}>
                    {noteTargetMode === 'conversation' ? (
                      <Body tone="muted">{t('contacts.detail.noteConversationFallbackHint')}</Body>
                    ) : null}

                    {isOfflineMode ? (
                      <Banner tone="warn">
                        <Body tone="warning">{t('contacts.detail.noteOfflineHint')}</Body>
                      </Banner>
                    ) : isLoadFailure && liveDetail === null ? (
                      <Banner tone="danger">
                        <Body tone="danger">{t('contacts.detail.loadError')}</Body>
                        {!isReadOnly ? (
                          <SecondaryButton label={t('home.retry')} onPress={() => void detailQuery.refetch()} />
                        ) : null}
                      </Banner>
                    ) : isWaitingForNoteLiveSync ? (
                      <Banner tone="info">
                        <Body tone="muted">{t('contacts.detail.noteSyncingHint')}</Body>
                      </Banner>
                    ) : null}

                    {noteTargetMode === 'notes' ? (
                      <TextInput
                        accessibilityLabel={t('contacts.detail.noteTitleLabel')}
                        value={noteTitle}
                        onChangeText={setNoteTitle}
                        maxLength={QUICK_NOTE_TITLE_MAX}
                        placeholder={t('contacts.detail.noteTitlePlaceholder')}
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                        ]}
                      />
                    ) : null}

                    <TextInput
                      accessibilityLabel={t('contacts.detail.noteBodyLabel')}
                      value={noteBody}
                      onChangeText={setNoteBody}
                      multiline
                      numberOfLines={4}
                      maxLength={QUICK_NOTE_BODY_MAX}
                      placeholder={t('contacts.detail.noteBodyPlaceholder')}
                      placeholderTextColor={palette.muted}
                      textAlignVertical="top"
                      style={[
                        styles.input,
                        {
                          minHeight: 100,
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                    />

                    <Text style={[styles.meta, { color: noteCharsLeft < 0 ? palette.danger : palette.muted }]}>
                      {t('contacts.detail.noteCount', {
                        left: String(Math.max(0, noteCharsLeft)),
                        max: String(QUICK_NOTE_BODY_MAX),
                      })}
                    </Text>

                    {noteTargetMode === 'notes' ? (
                      <CheckboxRow
                        label={t('contacts.detail.notePrivateOnly')}
                        checked={notePrivateOnly}
                        disabled={noteBusy}
                        onToggle={() => setNotePrivateOnly((prev) => !prev)}
                      />
                    ) : null}

                    {noteFeedback ? (
                      <Banner tone={noteFeedback.tone}>
                        <Body tone={noteFeedback.tone === 'danger' ? 'danger' : noteFeedback.tone === 'warn' ? 'warning' : 'normal'}>
                          {noteFeedback.text}
                        </Body>
                      </Banner>
                    ) : null}

                    <PrimaryButton
                      label={noteBusy ? t('contacts.detail.noteSaving') : t('contacts.detail.noteSave')}
                      busy={noteBusy}
                      disabled={noteBusy || isOfflineMode || noteTargetMode === null}
                      onPress={() => void handleSaveQuickNote()}
                    />
                  </View>
                )}
              </View>
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}
