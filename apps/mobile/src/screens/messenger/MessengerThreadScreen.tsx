// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Messenger channel/DM thread screen: message timeline, read cursor mark, and send composer (issue #11057).
// All message bodies (including Vy replies) are rendered strictly as plain text (<Text>, ADR-0018).

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { deviceCrypto } from '../../platform/crypto.ts';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  PrimaryButton,
  SecondaryButton,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { createIdempotencyKey, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import { isAccessRefusalError } from '../conversations/model.ts';
import {
  MESSENGER_MESSAGE_PAGE_LIMIT,
  buildMessengerThreadScopeKey,
  createInitialMessengerOlderPagesState,
  formatMessengerChannelPrefix,
  mergeSentMessage,
  resolveMessengerSenderLabel,
  resolveMessengerThreadTimeline,
  validateMessengerDraft,
  type MessengerChannelView,
  type MessengerMessageListResult,
  type MessengerOlderPagesState,
} from './model.ts';
import { createMessengerPaginationController } from './pagination.ts';

export interface MessengerThreadScreenProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  channel: MessengerChannelView;
  isActiveTab?: boolean;
  isReadOnly?: boolean;
  onBack: () => void;
}

// Child 0 inside the message ScrollView is the pagination/status header container,
// so minIndexForVisible: 1 anchors scroll position on the first visible message when prepending older pages.
const MAINTAIN_VISIBLE_MESSAGE_POSITION = { minIndexForVisible: 1 } as const;

export function MessengerThreadScreen(props: MessengerThreadScreenProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    channel,
    isActiveTab = true,
    isReadOnly = false,
    onBack,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [draft, setDraft] = useState('');
  const [sendError, setSendError] = useState<string | null>(null);
  const [refusedScopeKey, setRefusedScopeKey] = useState<string | null>(null);
  const lastMarkedRef = useRef<string | null>(null);
  const draftIdempotencyKeyRef = useRef<string | null>(null);
  const locallySentIdsRef = useRef<Set<string>>(new Set());
  const scrollViewRef = useRef<ScrollViewInstance | null>(null);
  const mountedRef = useRef(true);

  const scopeKey = useMemo(
    () => buildMessengerThreadScopeKey({ serverUrl, orgSlug, userId, channelId: channel.id }),
    [serverUrl, orgSlug, userId, channel.id],
  );
  const activeScopeKeyRef = useRef(scopeKey);

  const [olderState, setOlderState] = useState<MessengerOlderPagesState>(() =>
    createInitialMessengerOlderPagesState(scopeKey),
  );
  const [paginationController] = useState(() =>
    createMessengerPaginationController({
      initialScopeKey: scopeKey,
      isAccessRefusal: isAccessRefusalError,
      onStateChange: (next) => {
        if (mountedRef.current) {
          setOlderState(next);
        }
      },
    }),
  );

  const messagesQueryKey = useMemo(
    () => ['messenger', 'messages', serverUrl, orgSlug, userId, channel.id] as const,
    [serverUrl, orgSlug, userId, channel.id],
  );
  const channelsQueryKey = useMemo(
    () => ['messenger', 'channels', serverUrl, orgSlug, userId] as const,
    [serverUrl, orgSlug, userId],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      paginationController.cancelInFlight();
    };
  }, [paginationController]);

  useEffect(() => {
    activeScopeKeyRef.current = scopeKey;
    setDraft('');
    setSendError(null);
    setRefusedScopeKey(null);
    lastMarkedRef.current = null;
    draftIdempotencyKeyRef.current = null;
    locallySentIdsRef.current.clear();
    paginationController.setScope(scopeKey);
    scrollViewRef.current?.scrollTo({ y: 0, animated: false });
  }, [scopeKey, paginationController]);

  useEffect(() => {
    if (isReadOnly) {
      paginationController.cancelInFlight();
    }
  }, [isReadOnly, paginationController]);

  const hasOlderAccessRefusal = refusedScopeKey === scopeKey;

  const messagesQuery = useQuery({
    queryKey: messagesQueryKey,
    queryFn: ({ signal }) =>
      client.messenger.messageList(
        { channelId: channel.id, limit: MESSENGER_MESSAGE_PAGE_LIMIT },
        { signal },
      ),
    enabled: Boolean(orgSlug && !isReadOnly && isActiveTab && !hasOlderAccessRefusal),
    staleTime: 10_000,
    refetchInterval: (query) => {
      if (isReadOnly || !isActiveTab || hasOlderAccessRefusal) return false;
      if (query.state.error && isAccessRefusalError(query.state.error)) return false;
      return 15_000;
    },
  });

  const isAccessRefusal =
    hasOlderAccessRefusal || (messagesQuery.isError && isAccessRefusalError(messagesQuery.error));

  useEffect(() => {
    if (isAccessRefusal) {
      paginationController.reset(scopeKey);
    }
  }, [isAccessRefusal, scopeKey, paginationController]);

  useEffect(() => {
    if (isAccessRefusal || !messagesQuery.data) return;
    paginationController.syncLatestPage({
      scopeKey,
      channelId: channel.id,
      latestPage: messagesQuery.data,
      excludeOverlapIds: locallySentIdsRef.current,
    });
  }, [isAccessRefusal, messagesQuery.data, scopeKey, channel.id, paginationController]);

  const timeline = useMemo(
    () => resolveMessengerThreadTimeline(messagesQuery.data, olderState, scopeKey, channel.id),
    [messagesQuery.data, olderState, scopeKey, channel.id],
  );
  const orderedMessages = isAccessRefusal ? [] : timeline.messages;
  const isBlockingLoadError =
    hasOlderAccessRefusal ||
    (messagesQuery.isError && (isAccessRefusal || orderedMessages.length === 0));

  const latestMessageId = orderedMessages[orderedMessages.length - 1]?.id ?? null;

  useEffect(() => {
    if (isReadOnly || !isActiveTab || !messagesQuery.isSuccess || channel.unreadCount <= 0) return;
    const markKey = `${channel.id}:${latestMessageId ?? 'empty'}`;
    if (lastMarkedRef.current === markKey) return;
    lastMarkedRef.current = markKey;

    void client.messenger
      .readMark({
        channelId: channel.id,
        ...(latestMessageId ? { lastReadMessageId: latestMessageId } : {}),
        idempotencyKey: createIdempotencyKey(deviceCrypto),
      })
      .then(() => {
        void qc.invalidateQueries({ queryKey: channelsQueryKey });
      })
      .catch(() => {
        lastMarkedRef.current = null;
      });
  }, [
    isReadOnly,
    isActiveTab,
    messagesQuery.isSuccess,
    channel.id,
    channel.unreadCount,
    latestMessageId,
    client,
    qc,
    channelsQueryKey,
  ]);

  const sendMutation = useMutation({
    mutationFn: async (vars: {
      body: string;
      idempotencyKey: string;
      channelId: string;
      queryKey: typeof messagesQueryKey;
      channelsKey: typeof channelsQueryKey;
      scopeKey: string;
    }) => {
      return client.messenger.messageSend({
        channelId: vars.channelId,
        body: vars.body,
        idempotencyKey: vars.idempotencyKey,
        clientIdempotencyKey: vars.idempotencyKey,
      });
    },
    onSuccess: (result, vars) => {
      if (activeScopeKeyRef.current === vars.scopeKey) {
        draftIdempotencyKeyRef.current = null;
        setDraft('');
        setSendError(null);
      }
      if (result.message.channelId === vars.channelId) {
        if (activeScopeKeyRef.current === vars.scopeKey) {
          locallySentIdsRef.current.add(result.message.id);
        }
        qc.setQueryData<MessengerMessageListResult>(vars.queryKey, (prev) => {
          const currentItems = prev?.items ?? [];
          return {
            items: mergeSentMessage(currentItems, result.message),
            nextCursor: prev?.nextCursor ?? null,
            hasMore: prev?.hasMore ?? false,
          };
        });
      }
      void qc.invalidateQueries({ queryKey: vars.channelsKey });
    },
    onError: (_err, vars) => {
      if (activeScopeKeyRef.current === vars.scopeKey) {
        setSendError(t('messenger.thread.sendError'));
      }
    },
  });

  const senderLabels = useMemo(
    () => ({
      you: t('messenger.thread.sender.you'),
      vy: t('messenger.thread.sender.vy'),
      system: t('messenger.thread.sender.system'),
      member: t('messenger.thread.sender.member'),
    }),
    [],
  );

  const prefix = formatMessengerChannelPrefix(channel);
  const channelLabel = `${prefix} ${channel.name}`;
  const draftCheck = validateMessengerDraft(draft);

  function handleDraftChange(next: string) {
    draftIdempotencyKeyRef.current = null;
    setDraft(next);
  }

  function handleSend() {
    if (isReadOnly || sendMutation.isPending || !draftCheck.ok) return;
    setSendError(null);
    const idempotencyKey = draftIdempotencyKeyRef.current ?? createIdempotencyKey(deviceCrypto);
    draftIdempotencyKeyRef.current = idempotencyKey;
    sendMutation.mutate({
      body: draftCheck.body,
      idempotencyKey,
      channelId: channel.id,
      queryKey: messagesQueryKey,
      channelsKey: channelsQueryKey,
      scopeKey,
    });
  }

  function handleManualRefresh() {
    if (isReadOnly) return;
    locallySentIdsRef.current.clear();
    paginationController.reset(scopeKey);
    if (hasOlderAccessRefusal) {
      setRefusedScopeKey(null);
      return;
    }
    void messagesQuery.refetch();
  }

  function handleLoadOlder() {
    if (isAccessRefusal) return;
    void paginationController.loadOlder({
      scopeKey,
      channelId: channel.id,
      latestPage: messagesQuery.data,
      isReadOnly,
      fetchPage: (input, options) => client.messenger.messageList(input, options),
      onError: (error) => {
        void session.reportKernelError(error);
        if (isAccessRefusalError(error)) {
          qc.removeQueries({ queryKey: messagesQueryKey, exact: true });
          if (mountedRef.current && activeScopeKeyRef.current === scopeKey) {
            setRefusedScopeKey(scopeKey);
          }
        }
      },
    });
  }

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <View
        style={{
          paddingHorizontal: 16,
          paddingTop: 12,
          paddingBottom: 10,
          gap: 8,
          borderBottomWidth: 1,
          borderBottomColor: palette.border,
          backgroundColor: palette.background,
        }}
      >
        <View style={styles.row}>
          <SecondaryButton
            label={t('messenger.thread.back')}
            accessibilityLabel={t('messenger.thread.backA11y')}
            onPress={onBack}
          />
          <SecondaryButton
            label={t('messenger.refresh')}
            disabled={isReadOnly || messagesQuery.isRefetching}
            onPress={handleManualRefresh}
          />
        </View>

        <View style={{ gap: 4 }}>
          <Title>{channelLabel}</Title>
          {channel.description.trim().length > 0 ? (
            <Text numberOfLines={2} style={[styles.body, { color: palette.muted }]}>
              {channel.description}
            </Text>
          ) : null}
        </View>
      </View>

      <ScrollView
        ref={scrollViewRef}
        style={styles.scrollContainer}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        maintainVisibleContentPosition={
          orderedMessages.length > 0 ? MAINTAIN_VISIBLE_MESSAGE_POSITION : undefined
        }
        refreshControl={
          <RefreshControl
            refreshing={messagesQuery.isRefetching}
            onRefresh={handleManualRefresh}
            enabled={!isReadOnly}
          />
        }
      >
        {isReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">{t('messenger.thread.readOnlyHint')}</Body>
          </Banner>
        ) : isBlockingLoadError ? (
          <Banner tone="danger">
            <Body tone="danger">{t('messenger.thread.loadError')}</Body>
            <SecondaryButton label={t('messenger.refresh')} onPress={handleManualRefresh} />
          </Banner>
        ) : messagesQuery.isPending ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <ActivityIndicator accessibilityLabel={t('messenger.thread.loading')} />
            <Body tone="muted">{t('messenger.thread.loading')}</Body>
          </View>
        ) : orderedMessages.length === 0 ? (
          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <Body tone="muted">{t('messenger.thread.empty')}</Body>
          </View>
        ) : (
          <>
            <View style={{ gap: 8 }}>
              {messagesQuery.isError ? (
                <Banner tone="danger">
                  <Body tone="danger">{t('messenger.thread.loadError')}</Body>
                  <SecondaryButton label={t('messenger.refresh')} onPress={handleManualRefresh} />
                </Banner>
              ) : null}

              {timeline.hasOlderError ? (
                <Banner tone="danger">
                  <Body tone="danger">{t('messenger.thread.loadOlderError')}</Body>
                  <SecondaryButton
                    label={t('messenger.thread.retryLoadOlder')}
                    accessibilityLabel={t('messenger.thread.retryLoadOlderA11y')}
                    busy={timeline.isLoadingOlder}
                    disabled={isReadOnly || timeline.isLoadingOlder}
                    onPress={handleLoadOlder}
                  />
                </Banner>
              ) : timeline.hasMoreOlder ? (
                <SecondaryButton
                  label={
                    timeline.isLoadingOlder
                      ? t('messenger.thread.loadingOlder')
                      : t('messenger.thread.loadOlder')
                  }
                  accessibilityLabel={
                    timeline.isLoadingOlder
                      ? t('messenger.thread.loadingOlder')
                      : t('messenger.thread.loadOlderA11y')
                  }
                  busy={timeline.isLoadingOlder}
                  disabled={isReadOnly || timeline.isLoadingOlder}
                  onPress={handleLoadOlder}
                />
              ) : timeline.hasLoadedOlder ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.meta, { color: palette.muted, textAlign: 'center' }]}
                >
                  {t('messenger.thread.historyStart')}
                </Text>
              ) : null}
            </View>

            {orderedMessages.map((msg) => {
              const isMine = msg.senderKind === 'user' && Boolean(userId && msg.authorUserId === userId);
              const isVy = msg.senderKind === 'vy';
              const sender = resolveMessengerSenderLabel(msg, userId, senderLabels);
              return (
                <View
                  key={msg.id}
                  style={{
                    borderWidth: 1,
                    borderColor: isMine ? palette.primary : palette.border,
                    backgroundColor: isMine ? palette.badgeBg : palette.surface,
                    borderRadius: 12,
                    padding: 12,
                    gap: 6,
                  }}
                >
                  <View style={styles.row}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text
                        style={[
                          styles.meta,
                          {
                            color: isMine ? palette.badgeText : palette.text,
                            fontWeight: '700',
                          },
                        ]}
                      >
                        {sender}
                      </Text>
                      {isVy ? <Badge label="AI" tone="info" /> : null}
                    </View>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {formatDateTimeShort(msg.createdAt, locale)}
                    </Text>
                  </View>

                  {msg.deletedAt !== null ? (
                    <Text style={[styles.meta, { color: palette.muted, fontStyle: 'italic' }]}>
                      {t('messenger.thread.deleted')}
                    </Text>
                  ) : (
                    <Text selectable style={[styles.body, { color: palette.text }]}>
                      {msg.body}
                    </Text>
                  )}

                  {msg.approvalCard ? (
                    <Badge
                      label={t('messenger.thread.approvalCard', { title: msg.approvalCard.title })}
                      tone="warn"
                    />
                  ) : null}

                  {msg.editedAt !== null && msg.deletedAt === null ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('messenger.thread.edited')}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </>
        )}

        {sendError ? (
          <Banner tone="danger">
            <Body tone="danger">{sendError}</Body>
          </Banner>
        ) : null}

        <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
          <TextInput
            accessibilityLabel={t('messenger.thread.composerA11y', { name: channel.name })}
            value={draft}
            onChangeText={handleDraftChange}
            placeholder={t('messenger.thread.composerPlaceholder', { name: channel.name })}
            placeholderTextColor={palette.muted}
            multiline
            editable={!isReadOnly && !sendMutation.isPending}
            style={[
              styles.input,
              {
                minHeight: 56,
                maxHeight: 140,
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.background,
                textAlignVertical: 'top',
              },
            ]}
          />
          <PrimaryButton
            label={sendMutation.isPending ? t('messenger.thread.sending') : t('messenger.thread.send')}
            accessibilityLabel={t('messenger.thread.sendA11y')}
            busy={sendMutation.isPending}
            disabled={isReadOnly || !draftCheck.ok}
            onPress={handleSend}
          />
        </View>
      </ScrollView>
    </View>
  );
}
