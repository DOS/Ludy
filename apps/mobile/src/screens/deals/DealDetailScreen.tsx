// SPDX-License-Identifier: AGPL-3.0-only
// Mobile CRM deal detail screen: deal metadata, decimal value, stage switcher with lost reason, quick note, linked quotes & orders, and web hand-off (issue #13112, Wave J5).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, Text, TextInput, View } from 'react-native';
import { normalizeServerUrl } from '../../config.ts';
import { externalBrowser } from '../../platform/browser.ts';
import { clientFor, dealsCache, SERVER_POLICY, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { buildWebUrl, formatDateShort, formatDateTimeShort, formatMoney, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadDealDetail,
  moveDealStageAction,
  submitDealQuickNote,
  type DealDetailData,
  type DealsActionOutcome,
} from './actions.ts';
import type { CachedDealDetail } from './cache.ts';
import {
  buildDealDetailWebPath,
  DEAL_LOST_REASON_MAX,
  DEAL_NOTE_BODY_MAX,
  DEAL_NOTE_TITLE_MAX,
  resolveDealStageName,
  type DealRecord,
  type PipelineStageRecord,
} from './model.ts';

interface DealDetailScreenProps {
  dealId: string;
  initialDeal?: DealRecord | null;
  initialStages?: PipelineStageRecord[];
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly?: boolean;
  onBack: () => void;
  onDealChanged?: () => void;
}

function followUpMessage(
  followUp: NonNullable<DealRecord['followUp']>,
  locale: Locale,
): string {
  const date = formatDateShort(followUp.sinceOn, locale);
  if (followUp.reason === 'no_activity') return t('deals.detail.followUp.no_activity', { date });
  if (followUp.reason === 'past_close') return t('deals.detail.followUp.past_close', { date });
  if (followUp.reason === 'quote_unanswered') return t('deals.detail.followUp.quote_unanswered', { date });
  return t('deals.detail.followUp.quote_expiring', { date });
}

export function DealDetailScreen(props: DealDetailScreenProps) {
  const {
    dealId,
    initialDeal = null,
    initialStages = [],
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly = false,
    onBack,
    onDealChanged,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [cachedDetail, setCachedDetail] = useState<CachedDealDetail | null>(null);
  const [cacheLoaded, setCacheLoaded] = useState(false);
  const [targetStageId, setTargetStageId] = useState<string | null>(null);
  const [lostReason, setLostReason] = useState('');
  const [moving, setMoving] = useState(false);
  const [moveFeedback, setMoveFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);

  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteFeedback, setNoteFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);
  const [webFeedback, setWebFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}:${dealId}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}:${dealId}`;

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
    setTargetStageId(null);
    setLostReason('');
    setMoveFeedback(null);
    setNoteTitle('');
    setNoteBody('');
    setNoteFeedback(null);
    setWebFeedback(null);

    if (!userId) {
      setCacheLoaded(true);
      return () => {
        cancelled = true;
      };
    }

    void dealsCache
      .load(serverUrl, orgSlug, userId)
      .then((snap) => {
        if (!cancelled) {
          setCachedDetail(snap?.details[dealId] ?? null);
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
  }, [serverUrl, orgSlug, userId, dealId]);

  const detailQueryKey = useMemo(
    () => ['deals', 'detail', serverUrl, orgSlug, userId ?? '', dealId] as const,
    [serverUrl, orgSlug, userId, dealId],
  );

  const detailQuery = useQuery<DealsActionOutcome<DealDetailData>>({
    queryKey: detailQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = dealsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${dealId}`;
      const outcome = await loadDealDetail(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { dealId },
      );

      const cur = session.state();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        dealsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (userId) {
        if (outcome.ok) {
          void dealsCache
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
                deal: outcome.value.deal,
                stages: outcome.value.stages,
                quotes: outcome.value.quotes,
                orders: outcome.value.orders,
              },
            })
            .then((saved) => {
              if (saved && mountedRef.current && scopeRef.current === activeScope) {
                setCachedDetail(saved.details[dealId] ?? null);
              }
            })
            .catch(() => undefined);
        } else if (outcome.reason === 'module-disabled') {
          void dealsCache.clearScope({ serverUrl, orgSlug, userId });
          qc.removeQueries({ queryKey: ['deals', 'pipeline', serverUrl, orgSlug] });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedDetail(null);
          }
        } else if (
          outcome.reason === 'not-found' ||
          outcome.reason === 'forbidden' ||
          outcome.reason === 'auth'
        ) {
          void dealsCache.evictDeal({
            serverUrl,
            orgSlug,
            userId,
            dealId,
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
  const isModuleDisabled = liveOutcome !== undefined && !liveOutcome.ok && liveOutcome.reason === 'module-disabled';
  const isNotFound =
    liveOutcome !== undefined &&
    !liveOutcome.ok &&
    (liveOutcome.reason === 'not-found' || liveOutcome.reason === 'forbidden');
  const isLoadFailure =
    detailQuery.isError ||
    (liveOutcome !== undefined &&
      !liveOutcome.ok &&
      liveOutcome.reason !== 'offline' &&
      liveOutcome.reason !== 'not-found' &&
      liveOutcome.reason !== 'forbidden' &&
      liveOutcome.reason !== 'module-disabled');

  const deal: DealRecord | null =
    isModuleDisabled || isNotFound ? null : (liveDetail?.deal ?? cachedDetail?.deal ?? initialDeal ?? null);
  const stages: PipelineStageRecord[] =
    liveDetail && liveDetail.stages.length > 0
      ? liveDetail.stages
      : cachedDetail && cachedDetail.stages.length > 0
        ? cachedDetail.stages
        : initialStages;
  const sortedStages = useMemo(() => [...stages].sort((a, b) => a.position - b.position), [stages]);
  const quotes = liveDetail?.quotes ?? cachedDetail?.quotes ?? [];
  const orders = liveDetail?.orders ?? cachedDetail?.orders ?? [];

  const selectedTargetStage = useMemo(
    () => (targetStageId ? sortedStages.find((s) => s.id === targetStageId) ?? null : null),
    [targetStageId, sortedStages],
  );
  const canWrite = role !== 'viewer' && !isOfflineMode && deal !== null;

  async function handleOpenWeb() {
    if (!deal) return;
    setWebFeedback(null);
    const rel = buildDealDetailWebPath(deal.id);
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

  async function handleMoveStage() {
    if (moving || !deal || !selectedTargetStage) return;
    const activeScope = scopeRef.current;
    setMoving(true);
    setMoveFeedback(null);
    try {
      const outcome = await moveDealStageAction(
        {
          client,
          isOffline: isOfflineMode,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          role,
          deal,
          targetStage: selectedTargetStage,
          lostReason,
        },
      );
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (outcome.ok) {
        setTargetStageId(null);
        setLostReason('');
        setMoveFeedback({ tone: 'info', text: t('deals.detail.moveSuccess') });
        await qc.invalidateQueries({ queryKey: detailQueryKey });
        onDealChanged?.();
        return;
      }
      if (outcome.reason === 'conflict') {
        setMoveFeedback({ tone: 'warn', text: t('deals.error.conflict') });
        void detailQuery.refetch();
      } else if (outcome.reason === 'viewer') {
        setMoveFeedback({ tone: 'warn', text: t('deals.viewerReadOnly') });
      } else if (outcome.reason === 'offline') {
        setMoveFeedback({ tone: 'warn', text: t('deals.networkRequired') });
      } else {
        setMoveFeedback({
          tone: 'danger',
          text: t('deals.detail.moveFailed', {
            detail: outcome.message || outcome.code || outcome.validationReason || outcome.reason,
          }),
        });
      }
    } finally {
      if (mountedRef.current && scopeRef.current === activeScope) {
        setMoving(false);
      }
    }
  }

  async function handleSaveQuickNote() {
    if (noteBusy || !deal) return;
    const activeScope = scopeRef.current;
    setNoteBusy(true);
    setNoteFeedback(null);
    try {
      const outcome = await submitDealQuickNote(
        {
          client,
          isOffline: isOfflineMode,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          role,
          partyId: deal.partyId,
          dealId: deal.id,
          dealTitle: deal.title,
          title: noteTitle,
          body: noteBody,
          locale,
        },
      );
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (outcome.ok) {
        setNoteTitle('');
        setNoteBody('');
        setNoteFeedback({ tone: 'info', text: t('deals.detail.noteSaved') });
        return;
      }
      if (outcome.reason === 'validation' && outcome.validationReason === 'empty') {
        setNoteFeedback({ tone: 'warn', text: t('deals.detail.noteEmpty') });
      } else if (outcome.reason === 'viewer') {
        setNoteFeedback({ tone: 'warn', text: t('deals.viewerReadOnly') });
      } else if (outcome.reason === 'offline') {
        setNoteFeedback({ tone: 'warn', text: t('deals.networkRequired') });
      } else {
        setNoteFeedback({
          tone: 'danger',
          text: t('deals.detail.noteFailed', {
            detail: outcome.message || outcome.code || outcome.validationReason || outcome.reason,
          }),
        });
      }
    } finally {
      if (mountedRef.current && scopeRef.current === activeScope) {
        setNoteBusy(false);
      }
    }
  }

  const isLoading =
    !deal && !isOfflineMode && !isModuleDisabled && !isNotFound && !isLoadFailure && (detailQuery.isPending || !cacheLoaded);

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
        <LinkButton label={t('deals.back')} onPress={onBack} />
        <View style={styles.actionsRow}>
          {!isReadOnly ? (
            <LinkButton
              label={t('deals.refresh')}
              disabled={detailQuery.isFetching}
              onPress={() => void detailQuery.refetch()}
            />
          ) : null}
          {deal ? <LinkButton label={t('deals.openWeb')} onPress={() => void handleOpenWeb()} /> : null}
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
            {t('deals.detail.cachedHint', { time: formatDateTimeShort(cachedDetail.cachedAt, locale) })}
          </Body>
        </Banner>
      ) : null}

      {liveDetail && liveDetail.partialFailureCount > 0 ? (
        <Banner tone="warn">
          <Body tone="warning">{t('deals.detail.partialWarning')}</Body>
        </Banner>
      ) : null}

      {isLoadFailure && deal ? (
        <Banner tone="danger">
          <Body tone="danger">{t('deals.error.generic')}</Body>
          {!isReadOnly ? (
            <SecondaryButton label={t('home.retry')} onPress={() => void detailQuery.refetch()} />
          ) : null}
        </Banner>
      ) : null}

      {isModuleDisabled ? (
        <Banner tone="info">
          <Body>{t('deals.moduleDisabled')}</Body>
        </Banner>
      ) : isNotFound ? (
        <Banner tone="danger">
          <Body tone="danger">{t('deals.error.notFound')}</Body>
        </Banner>
      ) : isLoading ? (
        <View style={{ alignItems: 'center', gap: 10, paddingVertical: 24 }}>
          <ActivityIndicator accessibilityLabel={t('deals.detail.loading')} />
          <Body tone="muted">{t('deals.detail.loading')}</Body>
        </View>
      ) : !deal ? (
        <Banner tone="danger">
          <Body tone="danger">{isOfflineMode ? t('deals.offlineNoCache') : t('deals.error.generic')}</Body>
          {!isReadOnly ? (
            <SecondaryButton label={t('home.retry')} onPress={() => void detailQuery.refetch()} />
          ) : null}
        </Banner>
      ) : (
        <>
          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <Title>{deal.title}</Title>
            <View style={styles.actionsRow}>
              <Badge
                label={resolveDealStageName(deal.stageId, deal.stageKind, sortedStages, locale)}
                tone={
                  deal.stageKind === 'won'
                    ? 'success'
                    : deal.stageKind === 'lost'
                      ? 'danger'
                      : 'info'
                }
              />
              {deal.followUp ? <Badge label={t('deals.followUpBadge')} tone="warn" /> : null}
              {deal.actorOrigin === 'mcp' || deal.tainted ? (
                <Badge label={t('deals.aiWrittenBadge')} tone="warn" />
              ) : null}
            </View>
            <Text style={[styles.amount, { color: palette.text, fontSize: 20 }]}>
              {formatMoney(deal.amount, deal.currency, locale)}
            </Text>
            <SectionHeading>{t('deals.detail.infoTitle')}</SectionHeading>
            <Text style={[styles.meta, { color: palette.text }]}>
              {`${t('deals.detail.contact')}: ${deal.partyName}`}
            </Text>
            <Text style={[styles.meta, { color: palette.text }]}>
              {`${t('deals.detail.expectedClose')}: ${
                deal.expectedClose ? formatDateShort(deal.expectedClose, locale) : t('deals.detail.none')
              }`}
            </Text>
            {deal.lostReason ? (
              <Text style={[styles.meta, { color: palette.danger }]}>
                {t('deals.lostReason', { reason: deal.lostReason })}
              </Text>
            ) : null}
          </View>

          {deal.followUp ? (
            <Banner tone="warn">
              <SectionHeading>{t('deals.detail.followUpTitle')}</SectionHeading>
              <Body tone="warning">{followUpMessage(deal.followUp, locale)}</Body>
            </Banner>
          ) : null}

          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <SectionHeading>{t('deals.detail.stageSwitcherTitle')}</SectionHeading>
            {role === 'viewer' ? (
              <Body tone="muted">{t('deals.viewerReadOnly')}</Body>
            ) : (
              <>
                <Body tone="muted">{t('deals.detail.stageSwitcherHint')}</Body>
                <View style={styles.actionsRow}>
                  {sortedStages.map((stage) => {
                    const isCurrent = stage.id === deal.stageId;
                    const isSelected = selectedTargetStage ? stage.id === selectedTargetStage.id : isCurrent;
                    return (
                      <ChoiceChip
                        key={stage.id}
                        label={stage.name}
                        selected={isSelected}
                        disabled={!canWrite || moving}
                        onPress={() => {
                          setMoveFeedback(null);
                          setTargetStageId(stage.id === deal.stageId ? null : stage.id);
                        }}
                      />
                    );
                  })}
                </View>

                {selectedTargetStage && selectedTargetStage.kind === 'lost' ? (
                  <View style={{ gap: 6, marginTop: 4 }}>
                    <Text style={[styles.meta, { color: palette.text }]}>{t('deals.detail.lostReasonLabel')}</Text>
                    <TextInput
                      accessibilityLabel={t('deals.detail.lostReasonLabel')}
                      value={lostReason}
                      onChangeText={setLostReason}
                      placeholder={t('deals.detail.lostReasonPlaceholder')}
                      placeholderTextColor={palette.muted}
                      editable={!moving && canWrite}
                      maxLength={DEAL_LOST_REASON_MAX}
                      style={[
                        styles.input,
                        {
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                    />
                  </View>
                ) : null}

                {moveFeedback ? (
                  <Banner tone={moveFeedback.tone}>
                    <Body
                      tone={
                        moveFeedback.tone === 'danger'
                          ? 'danger'
                          : moveFeedback.tone === 'warn'
                            ? 'warning'
                            : 'normal'
                      }
                    >
                      {moveFeedback.text}
                    </Body>
                  </Banner>
                ) : null}

                {selectedTargetStage ? (
                  <PrimaryButton
                    label={moving ? t('deals.detail.moving') : t('deals.detail.moveConfirm')}
                    busy={moving}
                    disabled={!canWrite || moving}
                    onPress={() => void handleMoveStage()}
                  />
                ) : null}
              </>
            )}
          </View>

          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <SectionHeading>{t('deals.detail.noteTitle')}</SectionHeading>
            {role === 'viewer' ? (
              <Body tone="muted">{t('deals.viewerReadOnly')}</Body>
            ) : (
              <View style={{ gap: 8 }}>
                <TextInput
                  accessibilityLabel={t('deals.detail.noteTitlePlaceholder')}
                  value={noteTitle}
                  onChangeText={setNoteTitle}
                  placeholder={t('deals.detail.noteTitlePlaceholder')}
                  placeholderTextColor={palette.muted}
                  editable={!noteBusy && canWrite}
                  maxLength={DEAL_NOTE_TITLE_MAX}
                  style={[
                    styles.input,
                    { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                  ]}
                />
                <TextInput
                  accessibilityLabel={t('deals.detail.noteBodyPlaceholder')}
                  value={noteBody}
                  onChangeText={setNoteBody}
                  placeholder={t('deals.detail.noteBodyPlaceholder')}
                  placeholderTextColor={palette.muted}
                  multiline
                  editable={!noteBusy && canWrite}
                  maxLength={DEAL_NOTE_BODY_MAX}
                  style={[
                    styles.input,
                    {
                      minHeight: 84,
                      textAlignVertical: 'top',
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
                {noteFeedback ? (
                  <Banner tone={noteFeedback.tone}>
                    <Body
                      tone={
                        noteFeedback.tone === 'danger'
                          ? 'danger'
                          : noteFeedback.tone === 'warn'
                            ? 'warning'
                            : 'normal'
                      }
                    >
                      {noteFeedback.text}
                    </Body>
                  </Banner>
                ) : null}
                <SecondaryButton
                  label={noteBusy ? t('deals.detail.noteSaving') : t('deals.detail.noteSave')}
                  busy={noteBusy}
                  disabled={!canWrite || noteBusy || noteBody.trim().length === 0}
                  onPress={() => void handleSaveQuickNote()}
                />
              </View>
            )}
          </View>

          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <SectionHeading>{t('deals.detail.quotesTitle', { count: String(quotes.length) })}</SectionHeading>
            {quotes.length === 0 ? (
              <Body tone="muted">{t('deals.detail.quotesEmpty')}</Body>
            ) : (
              quotes.map((quote) => (
                <View
                  key={quote.id}
                  style={{ borderTopWidth: 1, borderTopColor: palette.border, paddingTop: 10, gap: 4 }}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {quote.number ?? t('deals.detail.quoteDraft')}
                    </Text>
                    <Text style={[styles.amount, { color: palette.text }]}>
                      {formatMoney(quote.total, quote.currency ?? deal.currency, locale)}
                    </Text>
                  </View>
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t(`deals.detail.quoteStatus.${quote.status}`)}
                      tone={quote.status === 'accepted' ? 'success' : quote.status === 'declined' ? 'danger' : 'info'}
                    />
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {formatDateShort(quote.validUntil, locale)}
                    </Text>
                  </View>
                </View>
              ))
            )}
          </View>

          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <SectionHeading>{t('deals.detail.ordersTitle', { count: String(orders.length) })}</SectionHeading>
            {orders.length === 0 ? (
              <Body tone="muted">{t('deals.detail.ordersEmpty')}</Body>
            ) : (
              orders.map((order) => (
                <View
                  key={order.id}
                  style={{ borderTopWidth: 1, borderTopColor: palette.border, paddingTop: 10, gap: 4 }}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>{order.number}</Text>
                    <Text style={[styles.amount, { color: palette.text }]}>
                      {formatMoney(order.total, order.currency ?? deal.currency, locale)}
                    </Text>
                  </View>
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t(`deals.detail.orderStatus.${order.status}`)}
                      tone={order.status === 'confirmed' ? 'success' : order.status === 'cancelled' ? 'danger' : 'warn'}
                    />
                    {order.paymentStatus ? (
                      <Badge
                        label={t(`deals.detail.paymentStatus.${order.paymentStatus}`)}
                        tone={order.paymentStatus === 'paid' ? 'success' : order.paymentStatus === 'proposed' ? 'warn' : 'info'}
                      />
                    ) : null}
                  </View>
                </View>
              ))
            )}
          </View>
        </>
      )}
    </ScrollView>
  );
}
