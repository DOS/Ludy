// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meeting detail screen: published minutes (summary, decisions, action items), AI-off and tainted-draft notices, and explicit one-tap action-item acceptance (issue #4889, Slice 3a).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Clipboard, Pressable, RefreshControl, ScrollView, Share, Text, View } from 'react-native';
import { normalizeServerUrl } from '../../config.ts';
import { externalBrowser } from '../../platform/browser.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, SERVER_POLICY, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { buildWebUrl, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  acceptCleanMeetingActionItems,
  acceptMeetingActionItem,
  loadMeetingDetail,
  type LoadedMeetingDetail,
  type MeetingActionFailureReason,
} from './actions.ts';
import type { CachedMeetingDetail } from './cache.ts';
import {
  buildMeetingWebPath,
  formatActionItemDue,
  formatMeetingDateTime,
  formatMeetingDuration,
  formatPublishedMinutesForShare,
  formatTranscriptClock,
  meetingStatusLabelKey,
  meetingVisibilityLabelKey,
  resolveActionItemAcceptState,
  resolveMeetingMinutesView,
  safeMeetingErrorKey,
  selectCleanActionItems,
  type ChartPosition,
  type MeetingActionItem,
  type MeetingDetail,
  type MeetingListItem,
  type MeetingResults,
} from './model.ts';

interface MeetingDetailScreenProps {
  meetingId: string;
  initialMeeting?: MeetingListItem | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly?: boolean;
  onBack: () => void;
  sharePort?: SharePort;
}

function ActionItemCard(props: {
  item: MeetingActionItem;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  chartPositions: readonly ChartPosition[];
  busy: boolean;
  feedback: { tone: 'info' | 'danger'; text: string } | null;
  onAccept: (item: MeetingActionItem, positionId: string | null) => void;
}) {
  const { item, role, locale, isReadOnly, chartPositions, busy, feedback, onAccept } = props;
  const palette = usePalette();
  const state = useMemo(
    () => resolveActionItemAcceptState(item, { role, chartPositions }),
    [item, role, chartPositions],
  );
  const [selectedSeatId, setSelectedSeatId] = useState<string | null>(state.preselectedSeatId);

  useEffect(() => {
    setSelectedSeatId((prev) => {
      if (state.preselectedSeatId) return state.preselectedSeatId;
      if (prev && state.selectableSeats.some((s) => s.id === prev)) return prev;
      return null;
    });
  }, [state.preselectedSeatId, state.selectableSeats]);

  const clockLabel = formatTranscriptClock(item.transcriptSeconds);
  const dueLabel = formatActionItemDue(item, locale);
  const preselectedSeat =
    state.preselectedSeatId
      ? state.offeredSeats.find((s) => s.id === state.preselectedSeatId) ?? null
      : null;

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.surface,
        },
      ]}
    >
      <View style={styles.row}>
        <View style={styles.actionsRow}>
          {item.stage === 'draft' ? <Badge label={t('meetings.detail.draftBadge')} tone="warn" /> : null}
          {item.tainted ? <Badge label={t('meetings.detail.taintedBadge')} tone="warn" /> : null}
          {state.isAccepted ? <Badge label={t('meetings.detail.acceptedBadge')} tone="success" /> : null}
          {clockLabel ? <Badge label={clockLabel} tone="info" /> : null}
        </View>
      </View>

      <Text style={[styles.cardTitle, { color: palette.text }]}>{item.title}</Text>

      {item.who.trim() ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.whoLabel', { who: item.who.trim() })}
        </Text>
      ) : null}

      {dueLabel ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.whenLabel', { when: dueLabel })}
        </Text>
      ) : null}

      {item.flags.includes('contact_in_title') || item.flags.includes('asked_aloud') ? (
        <View style={styles.actionsRow}>
          {item.flags.includes('contact_in_title') ? (
            <Badge label={t('meetings.detail.flagContact')} tone="warn" />
          ) : null}
          {item.flags.includes('asked_aloud') ? (
            <Badge label={t('meetings.detail.flagAskedAloud')} tone="info" />
          ) : null}
        </View>
      ) : null}

      {!state.isAccepted ? (
        !state.canAcceptRole ? (
          <Body tone="muted">{t('meetings.detail.viewerReadOnly')}</Body>
        ) : isReadOnly ? (
          <Body tone="muted">{t('meetings.detail.offlineReadOnly')}</Body>
        ) : (
          <View style={{ gap: 8, marginTop: 4 }}>
            {preselectedSeat ? (
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('meetings.detail.seatLabel', { seat: preselectedSeat.title })}
              </Text>
            ) : state.selectableSeats.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>{t('meetings.detail.pickSeatHint')}</Text>
                <View style={styles.actionsRow}>
                  {state.selectableSeats.map((seat) => {
                    const selected = selectedSeatId === seat.id;
                    return (
                      <Pressable
                        key={seat.id}
                        accessibilityRole="button"
                        accessibilityLabel={seat.title}
                        accessibilityState={{ selected }}
                        onPress={() => setSelectedSeatId(seat.id)}
                        style={{
                          minHeight: 48,
                          minWidth: 48,
                          borderRadius: 10,
                          borderWidth: 1,
                          borderColor: selected ? palette.primary : palette.border,
                          backgroundColor: selected ? palette.primary : palette.background,
                          paddingHorizontal: 12,
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 14,
                            fontWeight: '600',
                            color: selected ? palette.primaryText : palette.text,
                          }}
                        >
                          {seat.title}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : (
              <Body tone="muted">{t('meetings.detail.noSeatAvailable')}</Body>
            )}

            <PrimaryButton
              label={busy ? t('meetings.detail.accepting') : t('meetings.detail.acceptButton')}
              accessibilityLabel={t('meetings.detail.acceptA11y', { title: item.title })}
              busy={busy}
              disabled={!selectedSeatId || item.title.trim().length === 0}
              onPress={() => onAccept(item, selectedSeatId)}
            />
          </View>
        )
      ) : null}

      {feedback ? (
        <Banner tone={feedback.tone === 'danger' ? 'danger' : 'info'}>
          <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
        </Banner>
      ) : null}
    </View>
  );
}

export function MeetingDetailScreen(props: MeetingDetailScreenProps) {
  const {
    meetingId,
    initialMeeting,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    isReadOnly = false,
    onBack,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [cachedDetail, setCachedDetail] = useState<CachedMeetingDetail | null>(null);
  const [cacheLoaded, setCacheLoaded] = useState(false);
  const [acceptingItemId, setAcceptingItemId] = useState<string | null>(null);
  const [bulkAccepting, setBulkAccepting] = useState(false);
  const [itemFeedback, setItemFeedback] = useState<Record<string, { tone: 'info' | 'danger'; text: string }>>({});
  const [bulkFeedback, setBulkFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);
  const [shareFeedback, setShareFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  const [webFeedback, setWebFeedback] = useState<string | null>(null);

  const activeSharePort = useMemo(
    () =>
      props.sharePort ??
      createSharePort({
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [props.sharePort],
  );

  const mountedRef = useRef(true);
  const acceptingItemRef = useRef<string | null>(null);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    acceptingItemRef.current = null;
    setCachedDetail(null);
    setCacheLoaded(false);
    setAcceptingItemId(null);
    setBulkAccepting(false);
    setItemFeedback({});
    setBulkFeedback(null);
    setShareFeedback(null);
    setWebFeedback(null);

    if (!userId) {
      setCacheLoaded(true);
      return () => {
        cancelled = true;
      };
    }

    void meetingsCache
      .load(serverUrl, orgSlug, userId)
      .then((snap) => {
        if (!cancelled) {
          setCachedDetail(snap?.details[meetingId] ?? null);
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
  }, [serverUrl, orgSlug, userId, meetingId]);

  const detailQueryKey = useMemo(
    () => ['meetings', 'detail', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // `meetings.result.get` is an audited read; keep staleTime long and avoid refetching on window focus.
  const detailQuery = useQuery<LoadedMeetingDetail, Error & { reason?: MeetingActionFailureReason }>({
    queryKey: detailQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      const outcome = await loadMeetingDetail(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId },
      );

      const cur = session.state();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        meetingsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'not-found') {
          void meetingsCache.evictMeeting({
            serverUrl,
            orgSlug,
            userId,
            meetingId,
            expectedEpoch: startEpoch,
          });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedDetail(null);
          }
        } else if (outcome.reason === 'auth' || outcome.reason === 'module-disabled') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedDetail(null);
          }
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }

      if (userId) {
        void meetingsCache
          .upsertDetail({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            meeting: outcome.value.meeting,
            results: outcome.value.results,
            expectedEpoch: startEpoch,
            signal,
            isSessionStillActive: () => {
              const s = session.state();
              return s.status === 'active' && !s.readOnly && s.serverUrl === serverUrl && s.orgSlug === orgSlug;
            },
          })
          .then((saved) => {
            const nextDetail = saved?.details[meetingId] ?? null;
            if (nextDetail && mountedRef.current && scopeRef.current === activeScope) {
              setCachedDetail(nextDetail);
            }
          })
          .catch(() => undefined);
      }

      return outcome.value;
    },
    enabled: !isReadOnly && cacheLoaded,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  async function handleOpenWeb() {
    setWebFeedback(null);
    const path = buildMeetingWebPath(meetingId);
    const url = path ? buildWebUrl(serverUrl, orgSlug, path, SERVER_POLICY) : null;
    const allowedOrigin = normalizeServerUrl(serverUrl);
    if (!url || !allowedOrigin) {
      setWebFeedback(t('approvals.outcome.webError'));
      return;
    }
    const ok = await externalBrowser.openWeb(url, allowedOrigin);
    if (!ok) setWebFeedback(t('approvals.outcome.webError'));
  }

  async function handleAcceptItem(item: MeetingActionItem, positionId: string | null) {
    if (acceptingItemRef.current !== null) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    acceptingItemRef.current = item.id;
    setAcceptingItemId(item.id);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });

    try {
      const outcome = await acceptMeetingActionItem(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          item,
          role,
          confirmed: true,
          positionId,
        },
      );

      if (!mountedRef.current || scopeRef.current !== activeScope || meetingsCache.epoch() !== startEpoch) {
        return;
      }

      if (!outcome.ok) {
        const message =
          outcome.reason === 'rate-limited' && outcome.retryAfterSeconds
            ? t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) })
            : t(safeMeetingErrorKey(outcome.reason));
        setItemFeedback((prev) => ({
          ...prev,
          [item.id]: { tone: 'danger', text: message },
        }));
        if (outcome.reason === 'already-accepted' || outcome.reason === 'stale') {
          await qc.invalidateQueries({ queryKey: detailQueryKey, exact: true });
        }
        return;
      }

      setItemFeedback((prev) => ({
        ...prev,
        [item.id]: { tone: 'info', text: t('meetings.detail.acceptedSuccess') },
      }));

      if (userId) {
        void meetingsCache
          .markActionItemAccepted({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            meetingId,
            itemId: item.id,
            taskId: outcome.value.taskId,
            expectedEpoch: startEpoch,
          })
          .then((saved) => {
            const updated = saved?.details[meetingId] ?? null;
            if (updated && mountedRef.current && scopeRef.current === activeScope) {
              setCachedDetail(updated);
            }
          })
          .catch(() => undefined);
      }

      await Promise.all([
        qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
        qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
      ]);
    } finally {
      if (acceptingItemRef.current === item.id) {
        acceptingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setAcceptingItemId(null);
        }
      }
    }
  }

  const liveData = detailQuery.data ?? null;
  const errorReason = detailQuery.isError ? (detailQuery.error.reason ?? null) : null;
  const isModuleDisabled = errorReason === 'module-disabled';
  const isNotFound = errorReason === 'not-found';
  const isAuthError = errorReason === 'auth';
  const isOffline = isReadOnly || errorReason === 'offline';

  const meeting: MeetingDetail | MeetingListItem | null = isAuthError
    ? null
    : (liveData?.meeting ?? cachedDetail?.meeting ?? initialMeeting ?? null);
  const results: MeetingResults | null = liveData ? liveData.results : (cachedDetail?.results ?? null);
  const resultsRestricted = liveData?.resultsRestricted ?? false;
  const chartPositions = liveData?.chartPositions ?? [];
  const effectiveReadOnly = isReadOnly || isOffline;

  const minutesView = useMemo(
    () => resolveMeetingMinutesView(results, { aiEnabled }),
    [results, aiEnabled],
  );

  const cachedTimeLabel = cachedDetail ? formatDateTimeShort(cachedDetail.cachedAt, locale) : '';
  const durationLabel = meeting ? formatMeetingDuration(meeting.lengthSeconds, locale) : null;
  const dateLabel = meeting ? formatMeetingDateTime(meeting, locale) : '';

  const allActionItems = useMemo(
    () => [...minutesView.publishedItems, ...minutesView.draftItems],
    [minutesView.publishedItems, minutesView.draftItems],
  );
  const cleanItems = useMemo(() => selectCleanActionItems(allActionItems), [allActionItems]);
  const shareText = useMemo(
    () =>
      !isModuleDisabled && !isNotFound && !isAuthError && !resultsRestricted && meeting
        ? formatPublishedMinutesForShare({
            title: meeting.title,
            heldAtLabel: dateLabel || null,
            results,
            locale,
          })
        : null,
    [isModuleDisabled, isNotFound, isAuthError, resultsRestricted, meeting, dateLabel, results, locale],
  );

  async function handleCopyPublishedMinutes() {
    if (!shareText) return;
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const copied = await activeSharePort.copyText(shareText);
    if (!mountedRef.current || scopeRef.current !== activeScope) return;
    setShareFeedback(
      copied
        ? { tone: 'info', text: t('meetings.detail.copiedSuccess') }
        : { tone: 'danger', text: t('meetings.detail.shareUnavailable') },
    );
  }

  async function handleSharePublishedMinutes() {
    if (!shareText || !meeting) return;
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const result = await activeSharePort.shareText({ title: meeting.title, message: shareText });
    if (!mountedRef.current || scopeRef.current !== activeScope) return;
    if (result === 'shared') {
      setShareFeedback({ tone: 'info', text: t('meetings.detail.sharedSuccess') });
    } else if (result === 'dismissed') {
      setShareFeedback(null);
    } else {
      setShareFeedback({ tone: 'danger', text: t('meetings.detail.shareUnavailable') });
    }
  }

  async function handleExecuteBulkAccept() {
    if (!mountedRef.current || effectiveReadOnly || role === 'viewer' || acceptingItemRef.current !== null || cleanItems.length === 0) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    acceptingItemRef.current = '__bulk__';
    setBulkAccepting(true);
    setBulkFeedback(null);

    try {
      const outcome = await acceptCleanMeetingActionItems(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          items: allActionItems,
          role,
          confirmed: true,
        },
      );

      if (!mountedRef.current || scopeRef.current !== activeScope || meetingsCache.epoch() !== startEpoch) {
        return;
      }

      if (!outcome.ok) {
        const message =
          outcome.reason === 'rate-limited' && outcome.retryAfterSeconds
            ? t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) })
            : t(safeMeetingErrorKey(outcome.reason));
        setBulkFeedback({ tone: 'danger', text: message });
        if (
          outcome.reason === 'no-clean-items' ||
          outcome.reason === 'already-accepted' ||
          outcome.reason === 'stale'
        ) {
          await qc.invalidateQueries({ queryKey: detailQueryKey, exact: true });
        }
        return;
      }

      const { accepted, skippedCount, failed } = outcome.value;
      if (failed.length > 0) {
        const details = failed
          .map((entry) => `${entry.title}: ${t(safeMeetingErrorKey(entry.reason))}`)
          .join('; ');
        setBulkFeedback({
          tone: accepted > 0 ? 'warn' : 'danger',
          text: t('meetings.detail.bulkAcceptPartialFailed', {
            accepted: String(accepted),
            failedCount: String(failed.length),
            details,
          }),
        });
      } else if (skippedCount > 0) {
        setBulkFeedback({
          tone: 'info',
          text: t('meetings.detail.bulkAcceptPartialSkipped', {
            accepted: String(accepted),
            skipped: String(skippedCount),
          }),
        });
      } else {
        setBulkFeedback({
          tone: 'info',
          text: t('meetings.detail.bulkAcceptSuccess', { count: String(accepted) }),
        });
      }

      if (accepted > 0) {
        await Promise.all([
          qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
          qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
          qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
        ]);
      }
    } finally {
      if (acceptingItemRef.current === '__bulk__') {
        acceptingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setBulkAccepting(false);
        }
      }
    }
  }

  function handleConfirmBulkAccept() {
    if (effectiveReadOnly || role === 'viewer' || cleanItems.length === 0 || acceptingItemRef.current !== null) {
      return;
    }
    const countText = String(cleanItems.length);
    Alert.alert(
      t('meetings.detail.bulkAcceptConfirmTitle', { count: countText }),
      t('meetings.detail.bulkAcceptConfirmBody', { count: countText }),
      [
        { text: t('meetings.detail.bulkAcceptCancel'), style: 'cancel' },
        { text: t('meetings.detail.bulkAcceptConfirmAction'), onPress: () => void handleExecuteBulkAccept() },
      ],
    );
  }

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl
          refreshing={detailQuery.isFetching && !detailQuery.isPending}
          onRefresh={() => void detailQuery.refetch()}
        />
      }
    >
      <View style={styles.row}>
        <SecondaryButton
          label={t('meetings.back')}
          accessibilityLabel={t('meetings.back')}
          onPress={onBack}
        />
        <View style={styles.actionsRow}>
          {!isReadOnly ? (
            <SecondaryButton
              label={t('meetings.refresh')}
              busy={detailQuery.isFetching && !detailQuery.isPending}
              onPress={() => void detailQuery.refetch()}
            />
          ) : null}
          <SecondaryButton
            label={t('meetings.openWeb')}
            onPress={() => void handleOpenWeb()}
          />
        </View>
      </View>

      {webFeedback ? (
        <Banner tone="danger">
          <Body tone="danger">{webFeedback}</Body>
        </Banner>
      ) : null}

      {isModuleDisabled ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.moduleDisabled')}</Body>
        </Banner>
      ) : isNotFound ? (
        <Banner tone="danger">
          <Body tone="danger">{t('meetings.detail.notFound')}</Body>
        </Banner>
      ) : detailQuery.isError && !isOffline ? (
        <Banner tone="danger">
          <Body tone="danger">
            {errorReason === 'auth' ||
            errorReason === 'kernel-step-up' ||
            errorReason === 'rate-limited' ||
            errorReason === 'refused'
              ? t(safeMeetingErrorKey(errorReason))
              : t('meetings.detail.loadError')}
          </Body>
        </Banner>
      ) : null}

      {isOffline && cachedDetail ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.offlineBanner', { time: cachedTimeLabel })}</Body>
        </Banner>
      ) : isOffline && !cachedDetail ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.offlineError')}</Body>
        </Banner>
      ) : null}

      {detailQuery.isPending && !isReadOnly && !meeting ? (
        <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.loading')} />
          <Body tone="muted">{t('meetings.detail.loading')}</Body>
        </View>
      ) : null}

      {!isModuleDisabled && !isNotFound && !isAuthError && meeting ? (
        <>
          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <Title>{meeting.title}</Title>
            <View style={styles.actionsRow}>
              <Badge label={t(meetingVisibilityLabelKey(meeting.visibility))} tone="info" />
              <Badge
                label={t(meetingStatusLabelKey(meeting.status))}
                tone={meeting.status === 'error' ? 'danger' : meeting.status === 'completed' ? 'success' : 'info'}
              />
            </View>
            {dateLabel ? <Body tone="muted">{dateLabel}</Body> : null}
            {durationLabel ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {`${t('meetings.detail.duration')}: ${durationLabel}`}
              </Text>
            ) : null}
            {meeting.place ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {`${t('meetings.detail.place')}: ${meeting.place}`}
              </Text>
            ) : null}
          </View>

          {minutesView.aiOffNotice ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.aiOffNotice')}</Body>
            </Banner>
          ) : null}

          {resultsRestricted ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.resultsRestricted')}</Body>
            </Banner>
          ) : results ? (
            <>
              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <View style={styles.row}>
                  <SectionHeading>{t('meetings.detail.publishedTitle')}</SectionHeading>
                  {minutesView.publishedTainted ? (
                    <Badge label={t('meetings.detail.taintedBadge')} tone="warn" />
                  ) : null}
                </View>

                {minutesView.hasPublished ? (
                  <View style={{ gap: 10 }}>
                    {minutesView.publishedTainted ? (
                      <Banner tone="warn">
                        <Body tone="warning">{t('meetings.detail.taintedNotice')}</Body>
                      </Banner>
                    ) : null}
                    {minutesView.publishedSummary ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                          {t('meetings.detail.summaryTitle')}
                        </Text>
                        <Body>{minutesView.publishedSummary}</Body>
                      </View>
                    ) : null}
                    {minutesView.publishedDecisions.length > 0 ? (
                      <View style={{ gap: 6 }}>
                        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                          {t('meetings.detail.decisionsTitle')}
                        </Text>
                        {minutesView.publishedDecisions.map((decision, idx) => (
                          <Body key={`decision-${idx}`}>{`- ${decision}`}</Body>
                        ))}
                      </View>
                    ) : null}
                  </View>
                ) : (
                  <Banner tone="info">
                    <Body tone="muted">{t('meetings.detail.unpublishedNotice')}</Body>
                  </Banner>
                )}

                {shareText !== null ? (
                  <View style={{ gap: 8, paddingTop: 4 }}>
                    <View style={styles.actionsRow}>
                      <SecondaryButton
                        label={t('meetings.detail.copyMinutesButton')}
                        onPress={() => void handleCopyPublishedMinutes()}
                      />
                      <SecondaryButton
                        label={t('meetings.detail.shareMinutesButton')}
                        onPress={() => void handleSharePublishedMinutes()}
                      />
                    </View>
                    <Body tone="muted">{t('meetings.detail.shareExternalNotice')}</Body>
                    {shareFeedback ? (
                      <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
                        <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                          {shareFeedback.text}
                        </Body>
                      </Banner>
                    ) : null}
                  </View>
                ) : null}
              </View>

              {minutesView.hasDraft ? (
                <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                  <View style={styles.row}>
                    <SectionHeading>{t('meetings.detail.draftTitle')}</SectionHeading>
                    {minutesView.draftTainted ? (
                      <Badge label={t('meetings.detail.taintedBadge')} tone="warn" />
                    ) : null}
                  </View>
                  {minutesView.draftTainted ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.taintedNotice')}</Body>
                    </Banner>
                  ) : null}
                  {minutesView.draftSummary ? <Body>{minutesView.draftSummary}</Body> : null}
                  {minutesView.draftDecisions.map((decision, idx) => (
                    <Body key={`draft-decision-${idx}`}>{`- ${decision}`}</Body>
                  ))}
                </View>
              ) : null}

              <View style={{ gap: 10 }}>
                <View style={styles.row}>
                  <SectionHeading>
                    {t('meetings.detail.actionItemsTitle', {
                      count: String(allActionItems.length),
                    })}
                  </SectionHeading>
                  {cleanItems.length > 0 && role !== 'viewer' ? (
                    <SecondaryButton
                      label={
                        bulkAccepting
                          ? t('meetings.detail.bulkAccepting')
                          : t('meetings.detail.bulkAcceptButton', { count: String(cleanItems.length) })
                      }
                      accessibilityLabel={t('meetings.detail.bulkAcceptA11y', {
                        count: String(cleanItems.length),
                      })}
                      busy={bulkAccepting}
                      disabled={effectiveReadOnly || acceptingItemId !== null || bulkAccepting}
                      onPress={handleConfirmBulkAccept}
                    />
                  ) : null}
                </View>

                {bulkFeedback ? (
                  <Banner tone={bulkFeedback.tone}>
                    <Body
                      tone={
                        bulkFeedback.tone === 'danger'
                          ? 'danger'
                          : bulkFeedback.tone === 'warn'
                            ? 'warning'
                            : 'normal'
                      }
                    >
                      {bulkFeedback.text}
                    </Body>
                  </Banner>
                ) : null}

                {allActionItems.length === 0 ? (
                  <Body tone="muted">{t('meetings.detail.actionItemsEmpty')}</Body>
                ) : (
                  allActionItems.map((item) => (
                    <ActionItemCard
                      key={item.id}
                      item={item}
                      role={role}
                      locale={locale}
                      isReadOnly={effectiveReadOnly}
                      chartPositions={chartPositions}
                      busy={acceptingItemId === item.id || bulkAccepting}
                      feedback={itemFeedback[item.id] ?? null}
                      onAccept={(target, positionId) => void handleAcceptItem(target, positionId)}
                    />
                  ))
                )}
              </View>
            </>
          ) : !detailQuery.isPending && !detailQuery.isError && !isOffline ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.unpublishedNotice')}</Body>
            </Banner>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}
