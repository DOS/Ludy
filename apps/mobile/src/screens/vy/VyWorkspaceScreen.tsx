// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Vy workspace tab: calm deterministic Today Brief card + live Vy conversational thread (issue #11057).
// Strict Vy-only policy (DESIGN.md 1.1): only Vy (`gm`) is exposed for conversational Q&A and task dispatch.
// All AI output is rendered strictly as plain text (<Text>, ADR-0018).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { MessageKey } from '../../i18n.ts';
import { deviceCrypto } from '../../platform/crypto.ts';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import {
  createIdempotencyKey,
  formatDateTimeShort,
  formatMoney,
  resolveOrgCurrency,
  type Locale,
} from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  applyVyStreamEvent,
  buildTodayBriefSummary,
  canUseVy,
  createInitialVyChatState,
  createVyThread,
  fetchVyCoworkerStatus,
  interruptVyRun,
  listVyThreadEvents,
  listVyThreads,
  readVyErrorCode,
  replayVyEventsToChatState,
  resolveVyChatStatus,
  sendVyMessage,
  todayAppLabelKey,
  todayKindLabelKey,
  type VyChatState,
  type VyChatStatus,
} from './model.ts';

export interface VyWorkspaceScreenProps {
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  orgName: string;
  role: OrgRole;
  userId: string | null;
  userDisplayName: string | null;
  locale: Locale;
  canSwitchOrg: boolean;
  onSwitchOrg: () => void;
  onOpenApprovals?: () => void;
  onOpenMessenger?: () => void;
  isActiveTab?: boolean;
  isReadOnly?: boolean;
}

const PROMOTABLE_STATUS_CODES = new Set([
  'VY_NOT_ALLOWED',
  'KILL_SWITCH_ON',
  'AI_BUDGET_EXHAUSTED',
  'OAUTH_IDENTITY_REQUIRED',
  'EXTERNAL_AGENT_NOT_CONFIGURED',
  'COWORKER_NOT_ACTIVE',
]);

function statusMessageKey(status: Exclude<VyChatStatus, 'ready' | 'loading'>): MessageKey {
  switch (status) {
    case 'noPermission':
      return 'vy.chat.status.noPermission';
    case 'aiOff':
      return 'vy.chat.status.aiOff';
    case 'budgetStop':
      return 'vy.chat.status.budgetStop';
    case 'unconfigured':
      return 'vy.chat.status.unconfigured';
    case 'killSwitch':
      return 'vy.chat.status.killSwitch';
    case 'oauthRequired':
      return 'vy.chat.status.oauthRequired';
    case 'coworkerInactive':
      return 'vy.chat.status.coworkerInactive';
  }
}

export function VyWorkspaceScreen(props: VyWorkspaceScreenProps) {
  const {
    serverUrl,
    orgId,
    orgSlug,
    orgName,
    userId,
    userDisplayName,
    locale,
    onOpenApprovals,
    onOpenMessenger,
    isActiveTab = true,
    isReadOnly = false,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [briefCollapsed, setBriefCollapsed] = useState(false);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [draftNewThread, setDraftNewThread] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [chatState, setChatState] = useState<VyChatState>(createInitialVyChatState);
  const [isStreaming, setIsStreaming] = useState(false);
  const [turnErrorCode, setTurnErrorCode] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [interruptedNotice, setInterruptedNotice] = useState(false);

  const streamAbortRef = useRef<AbortController | null>(null);
  const scopeVersionRef = useRef(0);
  const lastHydratedRef = useRef<string | null>(null);
  const streamFinishedAtRef = useRef<number>(0);
  const draftIdempotencyKeyRef = useRef<string | null>(null);

  // Reset all Vy conversation state and abort any stream whenever tenant or user scope changes.
  useEffect(() => {
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    lastHydratedRef.current = null;
    streamFinishedAtRef.current = 0;
    draftIdempotencyKeyRef.current = null;
    setActiveThreadId(null);
    setDraftNewThread(false);
    setDraftText('');
    setChatState(createInitialVyChatState());
    setIsStreaming(false);
    setTurnErrorCode(null);
    setSendError(null);
    setInterruptedNotice(false);
    return () => {
      scopeVersionRef.current += 1;
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
    };
  }, [serverUrl, orgId, orgSlug, userId]);

  const todayQuery = useQuery({
    queryKey: ['vy', 'today', serverUrl, orgSlug, userId],
    queryFn: () => client.today.list(),
    enabled: Boolean(orgSlug && !isReadOnly && isActiveTab),
    staleTime: 30_000,
  });

  const orgDetailQuery = useQuery({
    queryKey: ['vy', 'org', serverUrl, orgSlug, userId],
    queryFn: () => client.org.get(),
    enabled: Boolean(orgSlug && !isReadOnly && isActiveTab),
    staleTime: 60_000,
  });

  const resolvedOrgId = orgId ?? orgDetailQuery.data?.orgId ?? null;
  const orgBaseCurrency = orgDetailQuery.data?.baseCurrency ?? null;
  const permissionsLoaded = orgDetailQuery.isSuccess;
  const vyAllowed = canUseVy(orgDetailQuery.data?.permissions);

  const aiMeterQuery = useQuery({
    queryKey: ['vy', 'aiMeter', serverUrl, orgSlug, userId],
    queryFn: () => client.ai.meter({}),
    enabled: Boolean(orgSlug && !isReadOnly && isActiveTab),
    staleTime: 60_000,
  });

  const relayOpts = useMemo(
    () =>
      resolvedOrgId
        ? {
            serverUrl,
            orgId: resolvedOrgId,
            orgSlug,
            getAccessToken: () => session.accessToken(),
          }
        : null,
    [serverUrl, resolvedOrgId, orgSlug],
  );

  const canQueryCoworkers = Boolean(
    relayOpts && !isReadOnly && isActiveTab && (!permissionsLoaded || vyAllowed),
  );

  const coworkersQuery = useQuery({
    queryKey: ['vy', 'coworkers', serverUrl, resolvedOrgId, userId],
    queryFn: () => fetchVyCoworkerStatus(relayOpts!),
    enabled: canQueryCoworkers,
    retry: false,
    staleTime: 60_000,
  });

  const effectiveErrorCode =
    turnErrorCode ??
    (coworkersQuery.isError ? readVyErrorCode(coworkersQuery.error) : null);

  const chatStatus = resolveVyChatStatus({
    canUseVy: vyAllowed,
    permissionsLoaded,
    aiMeter: aiMeterQuery.data,
    relayEnabled: coworkersQuery.data?.enabled,
    relayLoading: coworkersQuery.isPending,
    relayError: coworkersQuery.isError,
    vyEntitlement: coworkersQuery.data?.vyEntitlement,
    errorCode: effectiveErrorCode,
  });

  const threadsQuery = useQuery({
    queryKey: ['vy', 'threads', serverUrl, resolvedOrgId, userId],
    queryFn: () => listVyThreads({ ...relayOpts!, limit: 10 }),
    enabled: Boolean(relayOpts && !isReadOnly && isActiveTab && chatStatus === 'ready'),
    staleTime: 30_000,
  });

  const threads = threadsQuery.data ?? [];

  useEffect(() => {
    if (draftNewThread || activeThreadId) return;
    const first = threads[0];
    if (first) {
      setActiveThreadId(first.id);
    }
  }, [draftNewThread, activeThreadId, threads]);

  const eventsQuery = useQuery({
    queryKey: ['vy', 'events', serverUrl, resolvedOrgId, userId, activeThreadId],
    queryFn: () => listVyThreadEvents({ ...relayOpts!, threadId: activeThreadId!, limit: 100 }),
    enabled: Boolean(
      relayOpts &&
        !isReadOnly &&
        isActiveTab &&
        chatStatus === 'ready' &&
        activeThreadId &&
        !draftNewThread &&
        !isStreaming,
    ),
    staleTime: 15_000,
  });

  useEffect(() => {
    if (isStreaming) return;
    if (draftNewThread || !activeThreadId) {
      lastHydratedRef.current = null;
      streamFinishedAtRef.current = 0;
      setChatState(createInitialVyChatState());
      return;
    }
    if (eventsQuery.data && eventsQuery.dataUpdatedAt > streamFinishedAtRef.current) {
      const hydrationSig = `${activeThreadId}:${eventsQuery.dataUpdatedAt}`;
      if (lastHydratedRef.current === hydrationSig) return;
      lastHydratedRef.current = hydrationSig;
      setChatState(replayVyEventsToChatState(eventsQuery.data));
    }
  }, [draftNewThread, activeThreadId, eventsQuery.data, eventsQuery.dataUpdatedAt, isStreaming]);

  const brief = useMemo(
    () => buildTodayBriefSummary(todayQuery.data?.items ?? [], { maxItems: 3 }),
    [todayQuery.data?.items],
  );

  const greetingName = userDisplayName?.trim() || orgName.trim();
  const greeting = greetingName
    ? t(`vy.brief.greeting.${brief.period}Named` as MessageKey, { name: greetingName })
    : t(`vy.brief.greeting.${brief.period}` as MessageKey);

  const starterPrompts = useMemo(
    () => [
      { id: 'today', label: t('vy.chat.starter.todayLabel'), prompt: t('vy.chat.starter.todayPrompt') },
      { id: 'approvals', label: t('vy.chat.starter.approvalsLabel'), prompt: t('vy.chat.starter.approvalsPrompt') },
      { id: 'followup', label: t('vy.chat.starter.followupLabel'), prompt: t('vy.chat.starter.followupPrompt') },
    ],
    [],
  );

  const refreshing = todayQuery.isRefetching || coworkersQuery.isRefetching || threadsQuery.isRefetching;

  function handleRefresh() {
    if (isReadOnly) return;
    setTurnErrorCode(null);
    setSendError(null);
    void qc.invalidateQueries({ queryKey: ['vy'] });
  }

  function handleNewThread() {
    if (isStreaming) return;
    lastHydratedRef.current = null;
    streamFinishedAtRef.current = 0;
    draftIdempotencyKeyRef.current = null;
    setDraftNewThread(true);
    setActiveThreadId(null);
    setChatState(createInitialVyChatState());
    setSendError(null);
    setInterruptedNotice(false);
  }

  function handleDraftChange(next: string) {
    draftIdempotencyKeyRef.current = null;
    setDraftText(next);
  }

  async function handleStop() {
    scopeVersionRef.current += 1;
    streamFinishedAtRef.current = Date.now();
    const abort = streamAbortRef.current;
    abort?.abort();
    streamAbortRef.current = null;
    setIsStreaming(false);
    setChatState((prev) =>
      applyVyStreamEvent(prev, {
        type: 'session.status_idle',
        sessionId: activeThreadId ?? '',
      }),
    );
    setInterruptedNotice(true);

    if (relayOpts && activeThreadId) {
      try {
        await interruptVyRun({
          ...relayOpts,
          threadId: activeThreadId,
          ...(chatState.activeRunId ? { runId: chatState.activeRunId } : {}),
        });
      } catch {
        // Local abort already stopped reading the stream.
      }
    }
  }

  async function handleSend(overrideText?: string) {
    const text = (overrideText ?? draftText).trim();
    if (!text || isStreaming || isReadOnly || chatStatus !== 'ready' || !relayOpts) return;

    const runScopeVersion = scopeVersionRef.current;
    let receivedAnyEvent = false;
    setSendError(null);
    setTurnErrorCode(null);
    setInterruptedNotice(false);
    setDraftText('');
    setIsStreaming(true);

    const optimisticUserId = `local-user-${Date.now()}`;
    setChatState((prev) => ({
      ...prev,
      running: true,
      streamError: null,
      messages: [
        ...prev.messages,
        {
          id: optimisticUserId,
          role: 'user',
          text,
          createdAt: new Date().toISOString(),
          tainted: false,
        },
      ],
    }));

    const controller = new AbortController();
    streamAbortRef.current = controller;

    try {
      let threadId = draftNewThread ? null : activeThreadId;
      if (!threadId) {
        const created = await createVyThread({ ...relayOpts, signal: controller.signal });
        if (scopeVersionRef.current !== runScopeVersion) return;
        threadId = created.id;
        setActiveThreadId(created.id);
        setDraftNewThread(false);
        void qc.invalidateQueries({ queryKey: ['vy', 'threads', serverUrl, resolvedOrgId, userId] });
      }

      const idempotencyKey =
        overrideText !== undefined
          ? createIdempotencyKey(deviceCrypto)
          : (draftIdempotencyKeyRef.current ?? createIdempotencyKey(deviceCrypto));
      if (overrideText === undefined) {
        draftIdempotencyKeyRef.current = idempotencyKey;
      }
      for await (const event of sendVyMessage({
        ...relayOpts,
        threadId,
        text,
        idempotencyKey,
        signal: controller.signal,
      })) {
        if (scopeVersionRef.current !== runScopeVersion) return;
        receivedAnyEvent = true;
        setChatState((prev) => applyVyStreamEvent(prev, event));
      }

      if (scopeVersionRef.current === runScopeVersion) {
        draftIdempotencyKeyRef.current = null;
        streamFinishedAtRef.current = Date.now();
        setChatState((prev) =>
          applyVyStreamEvent(prev, {
            type: 'session.status_idle',
            sessionId: threadId,
          }),
        );
        void qc.invalidateQueries({
          queryKey: ['vy', 'events', serverUrl, resolvedOrgId, userId, threadId],
        });
      }
    } catch (error) {
      if (scopeVersionRef.current !== runScopeVersion) return;
      streamFinishedAtRef.current = Date.now();
      if (controller.signal.aborted) {
        setInterruptedNotice(true);
      } else {
        if (!receivedAnyEvent && !overrideText) {
          setDraftText(text);
        }
        const code = readVyErrorCode(error);
        if (code && PROMOTABLE_STATUS_CODES.has(code)) {
          setTurnErrorCode(code);
        } else {
          setSendError(code === 'EXTERNAL_AGENT_STREAM_ERROR' ? t('vy.chat.errorStream') : t('vy.chat.errorGeneric'));
        }
      }
      setChatState((prev) => {
        const cleaned = !receivedAnyEvent
          ? { ...prev, messages: prev.messages.filter((m) => m.id !== optimisticUserId) }
          : prev;
        return applyVyStreamEvent(cleaned, {
          type: 'session.status_idle',
          sessionId: activeThreadId ?? '',
        });
      });
    } finally {
      if (scopeVersionRef.current === runScopeVersion) {
        streamAbortRef.current = null;
        setIsStreaming(false);
      }
    }
  }

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={handleRefresh}
          enabled={!isReadOnly}
        />
      }
    >
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <Title>{t('vy.title')}</Title>
          <Body tone="muted">{t('vy.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('vy.refresh')}
          disabled={isReadOnly || refreshing}
          onPress={handleRefresh}
        />
      </View>

      {/* Calm deterministic Today Brief card (works 100% with AI off or canUseVy === false) */}
      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <View style={styles.row}>
          <View style={{ flex: 1, gap: 4 }}>
            <Text accessibilityRole="header" style={[styles.cardTitle, { color: palette.text }]}>
              {greeting}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Text style={[styles.meta, { color: palette.muted }]}>{t('vy.brief.heading')}</Text>
              {!todayQuery.isPending && brief.totalCount > 0 ? (
                <Badge
                  label={t('vy.brief.countBadge', { count: String(brief.totalCount) })}
                  tone={brief.urgentCount > 0 ? 'warn' : 'info'}
                />
              ) : null}
            </View>
          </View>
          <SecondaryButton
            label={briefCollapsed ? t('vy.brief.expand') : t('vy.brief.collapse')}
            expanded={!briefCollapsed}
            onPress={() => setBriefCollapsed((prev) => !prev)}
          />
        </View>

        {!briefCollapsed ? (
          <View style={{ gap: 10 }}>
            {todayQuery.isPending ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <ActivityIndicator accessibilityLabel={t('vy.brief.loading')} />
                <Body tone="muted">{t('vy.brief.loading')}</Body>
              </View>
            ) : todayQuery.isError ? (
              <Banner tone="danger">
                <Body tone="danger">{t('vy.brief.loadError')}</Body>
              </Banner>
            ) : !brief.hasItems ? (
              <Body tone="muted">{t('vy.brief.empty')}</Body>
            ) : (
              <>
                <Body>
                  {brief.urgentCount > 0
                    ? t('vy.brief.deterministicSummary', {
                        count: String(brief.totalCount),
                        urgent: String(brief.urgentCount),
                      })
                    : t('vy.brief.deterministicSummaryCalm', { count: String(brief.totalCount) })}
                </Body>

                <View style={{ gap: 8 }}>
                  {brief.topItems.map((item) => {
                    const appLabel = t(todayAppLabelKey(item.app));
                    const kindLabel = t(todayKindLabelKey(item.kind));
                    const tone =
                      item.severity === 'block'
                        ? 'danger'
                        : item.severity === 'warn' || item.kind === 'flag'
                          ? 'warn'
                          : 'info';
                    return (
                      <View
                        key={`${item.app}:${item.id}`}
                        style={{
                          borderWidth: 1,
                          borderColor: palette.border,
                          borderRadius: 10,
                          padding: 12,
                          backgroundColor: palette.background,
                          gap: 4,
                        }}
                      >
                        <View style={styles.row}>
                          <Badge label={kindLabel} tone={tone} />
                          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                            {appLabel}
                          </Text>
                        </View>
                        <View style={styles.row}>
                          <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                            {item.count && item.count > 1
                              ? `${appLabel}: ${kindLabel} (${t('vy.brief.itemCount', { count: String(item.count) })})`
                              : `${appLabel}: ${kindLabel}`}
                          </Text>
                          {item.amount ? (
                            <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                              {formatMoney(item.amount, resolveOrgCurrency(item.currency, orgBaseCurrency), locale)}
                            </Text>
                          ) : null}
                        </View>
                        {item.dueAt ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {formatDateTimeShort(item.dueAt, locale)}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              </>
            )}

            <View style={styles.actionsRow}>
              {onOpenApprovals ? (
                <SecondaryButton label={t('vy.brief.openApprovals')} onPress={onOpenApprovals} />
              ) : null}
              {onOpenMessenger ? (
                <SecondaryButton label={t('vy.brief.openMessenger')} onPress={onOpenMessenger} />
              ) : null}
            </View>

            {chatStatus !== 'ready' ? (
              <Text style={[styles.meta, { color: palette.muted }]}>{t('vy.brief.aiOffNote')}</Text>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Live Vy conversational thread (strictly gm only) */}
      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <View style={styles.row}>
          <SectionHeading>{t('vy.chat.heading')}</SectionHeading>
          {chatStatus === 'ready' && !isReadOnly ? (
            <SecondaryButton
              label={t('vy.chat.newThread')}
              accessibilityLabel={t('vy.chat.newThreadA11y')}
              disabled={isStreaming}
              onPress={handleNewThread}
            />
          ) : null}
        </View>

        {isReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">{t('vy.chat.readOnly')}</Body>
          </Banner>
        ) : chatStatus === 'loading' && (coworkersQuery.isError || (!resolvedOrgId && orgDetailQuery.isError)) ? (
          <Banner tone="danger">
            <Body tone="danger">{t('vy.chat.errorGeneric')}</Body>
            <SecondaryButton label={t('vy.chat.retry')} onPress={handleRefresh} />
          </Banner>
        ) : chatStatus === 'loading' ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <ActivityIndicator accessibilityLabel={t('vy.chat.loading')} />
            <Body tone="muted">{t('vy.chat.loading')}</Body>
          </View>
        ) : chatStatus !== 'ready' ? (
          <Banner tone={chatStatus === 'budgetStop' || chatStatus === 'killSwitch' ? 'warn' : 'info'}>
            <Body tone={chatStatus === 'budgetStop' || chatStatus === 'killSwitch' ? 'warning' : 'normal'}>
              {t(statusMessageKey(chatStatus))}
            </Body>
          </Banner>
        ) : (
          <View style={{ gap: 12 }}>
            {threads.length > 1 ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                {threads.slice(0, 5).map((thread, idx) => (
                  <ChoiceChip
                    key={thread.id}
                    label={thread.title?.trim() || t('vy.chat.threadLabel', { index: String(idx + 1) })}
                    selected={!draftNewThread && activeThreadId === thread.id}
                    disabled={isStreaming}
                    onPress={() => {
                      lastHydratedRef.current = null;
                      streamFinishedAtRef.current = 0;
                      draftIdempotencyKeyRef.current = null;
                      setDraftNewThread(false);
                      setActiveThreadId(thread.id);
                      setChatState(createInitialVyChatState());
                      setSendError(null);
                      setInterruptedNotice(false);
                    }}
                  />
                ))}
              </ScrollView>
            ) : null}

            <Text style={[styles.meta, { color: palette.muted }]}>{t('vy.chat.disclaimer')}</Text>

            {chatState.messages.length === 0 && !chatState.streamingText && !isStreaming ? (
              <View style={{ gap: 10 }}>
                <Text style={[styles.cardTitle, { color: palette.text }]}>{t('vy.chat.emptyTitle')}</Text>
                <Body tone="muted">{t('vy.chat.emptyBody')}</Body>
                <View style={styles.actionsRow}>
                  {starterPrompts.map((item) => (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      accessibilityLabel={item.label}
                      onPress={() => void handleSend(item.prompt)}
                      style={{
                        minHeight: 48,
                        minWidth: 48,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                        paddingHorizontal: 14,
                        paddingVertical: 10,
                        justifyContent: 'center',
                      }}
                    >
                      <Text style={{ fontSize: 14, fontWeight: '600', color: palette.text }}>
                        {item.label}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : (
              <View style={{ gap: 10 }}>
                {chatState.messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  const senderLabel =
                    msg.role === 'user'
                      ? t('vy.chat.sender.user')
                      : msg.role === 'system'
                        ? t('vy.chat.sender.system')
                        : t('vy.chat.sender.vy');
                  return (
                    <View
                      key={msg.id}
                      style={{
                        borderWidth: 1,
                        borderColor: isUser ? palette.primary : palette.border,
                        backgroundColor: isUser ? palette.badgeBg : palette.background,
                        borderRadius: 12,
                        padding: 12,
                        gap: 4,
                      }}
                    >
                      <Text
                        style={[
                          styles.meta,
                          { color: isUser ? palette.badgeText : palette.muted, fontWeight: '700' },
                        ]}
                      >
                        {senderLabel}
                      </Text>
                      <Text selectable style={[styles.body, { color: palette.text }]}>
                        {msg.text}
                      </Text>
                    </View>
                  );
                })}

                {isStreaming || chatState.streamingText.length > 0 ? (
                  <View
                    style={{
                      borderWidth: 1,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      borderRadius: 12,
                      padding: 12,
                      gap: 4,
                    }}
                  >
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>
                      {t('vy.chat.streaming')}
                    </Text>
                    {chatState.streamingText.length > 0 ? (
                      <Text selectable style={[styles.body, { color: palette.text }]}>
                        {chatState.streamingText}
                      </Text>
                    ) : (
                      <ActivityIndicator accessibilityLabel={t('vy.chat.streaming')} />
                    )}
                  </View>
                ) : null}
              </View>
            )}

            {interruptedNotice ? (
              <Banner tone="info">
                <Body tone="muted">{t('vy.chat.interrupted')}</Body>
              </Banner>
            ) : null}

            {chatState.streamError ? (
              <Banner tone="danger">
                <Body tone="danger">{chatState.streamError.message || t('vy.chat.errorStream')}</Body>
              </Banner>
            ) : null}

            {sendError ? (
              <Banner tone="danger">
                <Body tone="danger">{sendError}</Body>
              </Banner>
            ) : null}

            <View style={{ gap: 8 }}>
              <TextInput
                accessibilityLabel={t('vy.chat.composerA11y')}
                value={draftText}
                onChangeText={handleDraftChange}
                placeholder={t('vy.chat.composerPlaceholder')}
                placeholderTextColor={palette.muted}
                multiline
                editable={!isStreaming && !isReadOnly}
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
              <View style={styles.actionsRow}>
                {isStreaming ? (
                  <SecondaryButton
                    label={t('vy.chat.stop')}
                    accessibilityLabel={t('vy.chat.stopA11y')}
                    onPress={() => void handleStop()}
                  />
                ) : (
                  <PrimaryButton
                    label={t('vy.chat.send')}
                    accessibilityLabel={t('vy.chat.sendA11y')}
                    disabled={draftText.trim().length === 0 || isReadOnly}
                    onPress={() => void handleSend()}
                  />
                )}
              </View>
            </View>
          </View>
        )}
      </View>
    </ScrollView>
  );
}
