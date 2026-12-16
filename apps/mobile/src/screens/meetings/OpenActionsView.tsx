// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Open Actions tab: cross-meeting open action items with All/Mine scope filter, 1-tap Accept, and recorder-only non-destructive Dismiss with confirmation (issue #9217).

import { type InfiniteData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  Text,
  View,
} from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  acceptOpenActionItem,
  dismissMeetingActionItem,
  loadOpenActionItems,
  type LoadedOpenActionItems,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canDismissOpenAction,
  clearRevokedMeetingsQueries,
  mergeOpenActionPages,
  nextOpenActionsOffset,
  OPEN_ACTIONS_PAGE_LIMIT,
  openActionTaskStatusLabelKey,
  resolveOpenActionAcceptState,
  safeMeetingErrorKey,
  type ChartPosition,
  type OpenActionItemRow,
} from './model.ts';

export interface OpenActionsViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly?: boolean;
  isActiveTab?: boolean;
  headerContent: ReactNode;
  onOpenMeeting: (meetingId: string) => void;
  onAllCountChange?: (count: number | null) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

type OpenActionsOwnerFilter = 'all' | 'mine';

function RowSeparator() {
  return <View style={{ height: 12 }} />;
}

function OpenActionCard(props: {
  row: OpenActionItemRow;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  chartPositions: readonly ChartPosition[];
  acceptedLocally: boolean;
  acceptBusy: boolean;
  dismissBusy: boolean;
  anyBusy: boolean;
  feedback: { tone: 'info' | 'danger'; text: string } | null;
  onAccept: (row: OpenActionItemRow, positionId: string | null) => void;
  onDismiss: (row: OpenActionItemRow) => void;
  onOpenMeeting: (meetingId: string) => void;
}) {
  const {
    row,
    role,
    locale,
    isReadOnly,
    chartPositions,
    acceptedLocally,
    acceptBusy,
    dismissBusy,
    anyBusy,
    feedback,
    onAccept,
    onDismiss,
    onOpenMeeting,
  } = props;
  const palette = usePalette();
  const state = useMemo(
    () => resolveOpenActionAcceptState(row, { role, chartPositions }),
    [row, role, chartPositions],
  );
  const [selectedSeatId, setSelectedSeatId] = useState<string | null>(state.preselectedSeatId);

  useEffect(() => {
    setSelectedSeatId((prev) => {
      if (state.preselectedSeatId) return state.preselectedSeatId;
      if (prev && state.selectableSeats.some((s) => s.id === prev)) return prev;
      return null;
    });
  }, [state.preselectedSeatId, state.selectableSeats]);

  const isAccepted = state.isAccepted || acceptedLocally;
  const dismissible = canDismissOpenAction(row, role);
  const dueLabel = row.whenDate ? formatDateShort(row.whenDate, locale) : row.when.trim();
  const preselectedSeat =
    state.preselectedSeatId
      ? state.offeredSeats.find((s) => s.id === state.preselectedSeatId) ?? null
      : null;

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.actionsRow}>
        {row.overdue ? <Badge label={t('meetings.openActions.overdueBadge')} tone="danger" /> : null}
        {isAccepted ? (
          row.taskHidden ? (
            <Badge label={t('meetings.openActions.statusHidden')} tone="info" />
          ) : row.taskStatus ? (
            <Badge label={t(openActionTaskStatusLabelKey(row.taskStatus))} tone="success" />
          ) : (
            <Badge label={t('meetings.detail.acceptedBadge')} tone="success" />
          )
        ) : (
          <Badge label={t('meetings.openActions.unassignedBadge')} tone="warn" />
        )}
        {row.flags.includes('contact_in_title') ? (
          <Badge label={t('meetings.detail.flagContact')} tone="warn" />
        ) : null}
        {row.flags.includes('asked_aloud') ? (
          <Badge label={t('meetings.detail.flagAskedAloud')} tone="info" />
        ) : null}
        {row.links.map((link, idx) => (
          <Badge key={`${row.id}-lnk-${link.kind}-${link.id}-${idx}`} label={link.name} tone="info" />
        ))}
      </View>

      <Text style={[styles.cardTitle, { color: palette.text }]}>{row.title}</Text>

      {row.who.trim() ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.whoLabel', { who: row.who.trim() })}
        </Text>
      ) : null}

      {isAccepted && row.assigneeSeat ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.seatLabel', { seat: row.assigneeSeat })}
        </Text>
      ) : null}

      {dueLabel ? (
        <Text style={[styles.meta, { color: row.overdue ? palette.danger : palette.muted }]}>
          {t('meetings.detail.whenLabel', { when: dueLabel })}
        </Text>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('meetings.openActions.openMeeting', { title: row.meetingTitle })}
        onPress={() => onOpenMeeting(row.meetingId)}
        style={{
          minHeight: 48,
          minWidth: 48,
          justifyContent: 'center',
          alignSelf: 'flex-start',
          paddingVertical: 4,
        }}
      >
        <Text style={[styles.meta, { color: palette.primary, fontWeight: '600' }]}>
          {row.heldAt
            ? `${row.meetingTitle} (${formatDateShort(row.heldAt, locale)})`
            : row.meetingTitle}
        </Text>
      </Pressable>

      {!isAccepted ? (
        !state.canAcceptRole ? (
          <Body tone="muted">{t('meetings.detail.viewerReadOnly')}</Body>
        ) : isReadOnly ? (
          <Body tone="muted">{t('meetings.detail.offlineReadOnly')}</Body>
        ) : (
          <View style={{ gap: 8, marginTop: 2 }}>
            {preselectedSeat ? (
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('meetings.detail.seatLabel', { seat: preselectedSeat.title })}
              </Text>
            ) : state.selectableSeats.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>{t('meetings.detail.pickSeatHint')}</Text>
                <View style={styles.actionsRow}>
                  {state.selectableSeats.map((seat) => (
                    <ChoiceChip
                      key={seat.id}
                      label={seat.title}
                      selected={selectedSeatId === seat.id}
                      disabled={anyBusy}
                      onPress={() => setSelectedSeatId(seat.id)}
                    />
                  ))}
                </View>
              </View>
            ) : (
              <Body tone="muted">{t('meetings.detail.noSeatAvailable')}</Body>
            )}

            <View style={styles.actionsRow}>
              <PrimaryButton
                label={acceptBusy ? t('meetings.detail.accepting') : t('meetings.detail.acceptButton')}
                accessibilityLabel={t('meetings.detail.acceptA11y', { title: row.title })}
                busy={acceptBusy}
                disabled={anyBusy || !selectedSeatId || row.title.trim().length === 0}
                onPress={() => onAccept(row, selectedSeatId)}
              />
              {dismissible ? (
                <SecondaryButton
                  label={dismissBusy ? t('meetings.openActions.dismissing') : t('meetings.openActions.dismissButton')}
                  accessibilityLabel={t('meetings.openActions.dismissA11y', { title: row.title })}
                  busy={dismissBusy}
                  disabled={anyBusy}
                  onPress={() => onDismiss(row)}
                />
              ) : null}
            </View>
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

export function OpenActionsView(props: OpenActionsViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly = false,
    isActiveTab = true,
    headerContent,
    onOpenMeeting,
    onAllCountChange,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [ownerScope, setOwnerScope] = useState<OpenActionsOwnerFilter>('all');
  const [actingItem, setActingItem] = useState<{ id: string; mode: 'accept' | 'dismiss' } | null>(null);
  const [acceptedIds, setAcceptedIds] = useState<Record<string, boolean>>({});
  const [dismissedIds, setDismissedIds] = useState<Record<string, boolean>>({});
  const [itemFeedback, setItemFeedback] = useState<Record<string, { tone: 'info' | 'danger'; text: string }>>({});
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const actingItemRef = useRef<string | null>(null);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    actingItemRef.current = null;
    setOwnerScope('all');
    setActingItem(null);
    setAcceptedIds({});
    setDismissedIds({});
    setItemFeedback({});
    setBannerNotice(null);
  }, [serverUrl, orgSlug, userId]);

  const openActionsQueryKey = useMemo(
    () => ['meetings', 'open-actions', serverUrl, orgSlug, userId ?? '', ownerScope] as const,
    [serverUrl, orgSlug, userId, ownerScope],
  );

  // `meetings.actionItems.openList` is an audited read across readable meetings; keep refetchOnWindowFocus off.
  const actionsQuery = useInfiniteQuery<
    LoadedOpenActionItems,
    Error & { reason?: MeetingActionFailureReason },
    InfiniteData<LoadedOpenActionItems>,
    typeof openActionsQueryKey,
    number
  >({
    queryKey: openActionsQueryKey,
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadOpenActionItems(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          role,
          ownerScope,
          limit: OPEN_ACTIONS_PAGE_LIMIT,
          offset: pageParam,
          includeChart: pageParam === 0,
        },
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
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
          clearRevokedMeetingsQueries(qc, {
            serverUrl,
            orgSlug,
            preserveQueryKey: openActionsQueryKey,
          });
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }

      return outcome.value;
    },
    getNextPageParam: (lastPage, allPages) => {
      const currentOffset = allPages
        .slice(0, -1)
        .reduce((sum, page) => sum + page.result.rows.length, 0);
      return nextOpenActionsOffset(currentOffset, lastPage.result);
    },
    enabled: !isReadOnly && isActiveTab && role !== 'viewer',
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const firstPageResult = actionsQuery.data?.pages[0]?.result ?? null;
  const chartPositions = actionsQuery.data?.pages[0]?.chartPositions ?? [];

  useEffect(() => {
    if (role === 'viewer') {
      onAllCountChange?.(null);
      return;
    }
    if (actionsQuery.isError) {
      const reason = actionsQuery.error.reason;
      if (reason === 'module-disabled' || reason === 'auth' || reason === 'viewer') {
        onAllCountChange?.(null);
      }
      return;
    }
    if (ownerScope !== 'all') return;
    if (firstPageResult) {
      onAllCountChange?.(firstPageResult.totalOpen);
    }
  }, [role, ownerScope, actionsQuery.isError, actionsQuery.error, firstPageResult, onAllCountChange]);

  function formatOutcomeError(outcome: { reason: MeetingActionFailureReason; retryAfterSeconds?: number | null }): string {
    return outcome.reason === 'rate-limited' && outcome.retryAfterSeconds
      ? t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) })
      : t(safeMeetingErrorKey(outcome.reason));
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    const cur = session.state();
    return (
      scopeRef.current === activeScope &&
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug
    );
  }

  async function invalidateRowQueries(targetMeetingId: string) {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'detail', serverUrl, orgSlug, userId ?? '', targetMeetingId],
        exact: true,
      }),
      qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
    ]);
  }

  async function handleAcceptRow(row: OpenActionItemRow, positionId: string | null) {
    if (!mountedRef.current || actingItemRef.current !== null || isReadOnly || role === 'viewer') return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
    actingItemRef.current = row.id;
    setActingItem({ id: row.id, mode: 'accept' });
    setBannerNotice(null);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[row.id];
      return next;
    });

    try {
      const outcome = await acceptOpenActionItem(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          row,
          role,
          confirmed: true,
          positionId,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (mountedRef.current) {
          setItemFeedback((prev) => ({
            ...prev,
            [row.id]: { tone: 'danger', text: formatOutcomeError(outcome) },
          }));
        }
        if (
          outcome.reason === 'already-accepted' ||
          outcome.reason === 'already-dismissed' ||
          outcome.reason === 'stale'
        ) {
          await qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] });
        }
        return;
      }

      if (mountedRef.current) {
        setAcceptedIds((prev) => ({ ...prev, [row.id]: true }));
        setItemFeedback((prev) => ({
          ...prev,
          [row.id]: { tone: 'info', text: t('meetings.detail.acceptedSuccess') },
        }));
      }

      if (userId) {
        void meetingsCache
          .markActionItemAccepted({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            meetingId: row.meetingId,
            itemId: row.id,
            taskId: outcome.value.taskId,
            expectedEpoch: startEpoch,
          })
          .catch(() => undefined);
      }

      await invalidateRowQueries(row.meetingId);
    } finally {
      if (actingItemRef.current === row.id) {
        actingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setActingItem(null);
        }
      }
    }
  }

  async function handleExecuteDismiss(row: OpenActionItemRow) {
    if (!mountedRef.current || actingItemRef.current !== null || isReadOnly || !canDismissOpenAction(row, role)) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
    actingItemRef.current = row.id;
    setActingItem({ id: row.id, mode: 'dismiss' });
    setBannerNotice(null);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[row.id];
      return next;
    });

    try {
      const outcome = await dismissMeetingActionItem(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          row,
          role,
          confirmed: true,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (mountedRef.current) {
          setItemFeedback((prev) => ({
            ...prev,
            [row.id]: { tone: 'danger', text: formatOutcomeError(outcome) },
          }));
        }
        if (
          outcome.reason === 'already-dismissed' ||
          outcome.reason === 'already-accepted' ||
          outcome.reason === 'stale'
        ) {
          await qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] });
        }
        return;
      }

      if (mountedRef.current) {
        setDismissedIds((prev) => ({ ...prev, [row.id]: true }));
        setBannerNotice(t('meetings.openActions.dismissedSuccess'));
      }

      await invalidateRowQueries(row.meetingId);
    } finally {
      if (actingItemRef.current === row.id) {
        actingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setActingItem(null);
        }
      }
    }
  }

  function handleConfirmDismiss(row: OpenActionItemRow) {
    if (!mountedRef.current || isReadOnly || !canDismissOpenAction(row, role) || actingItemRef.current !== null) return;
    const targetScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    Alert.alert(
      t('meetings.openActions.dismissConfirmTitle'),
      t('meetings.openActions.dismissConfirmBody', { title: row.title }),
      [
        { text: t('meetings.openActions.dismissCancel'), style: 'cancel' },
        {
          text: t('meetings.openActions.dismissConfirmAction'),
          onPress: () => {
            if (!mountedRef.current || scopeRef.current !== targetScope || meetingsCache.epoch() !== startEpoch) {
              return;
            }
            void handleExecuteDismiss(row);
          },
        },
      ],
    );
  }

  const errorReason = actionsQuery.isError ? (actionsQuery.error.reason ?? null) : null;
  const isViewer = role === 'viewer' || errorReason === 'viewer';
  const isModuleDisabled = errorReason === 'module-disabled';
  const isForbidden = errorReason === 'auth';
  const isOffline = isReadOnly || errorReason === 'offline';

  const mergedRows = actionsQuery.data
    ? mergeOpenActionPages(actionsQuery.data.pages.map((p) => p.result.rows))
    : [];
  const visibleRows = mergedRows.filter((row) => !dismissedIds[row.id]);
  const blockedList = isViewer || isModuleDisabled || isForbidden || isOffline;

  function handleChangeScope(nextScope: OpenActionsOwnerFilter) {
    if (ownerScope === nextScope) return;
    setBannerNotice(null);
    setOwnerScope(nextScope);
  }

  function handleRefresh() {
    setBannerNotice(null);
    void actionsQuery.refetch();
  }

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={blockedList ? [] : visibleRows}
        keyExtractor={(row) => row.id}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={actionsQuery.isFetching && !actionsQuery.isPending && !actionsQuery.isFetchingNextPage}
            onRefresh={handleRefresh}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: 12, marginBottom: 4 }}>
            {headerContent}

            {!isViewer && !isModuleDisabled && !isForbidden ? (
              <View style={{ gap: 8 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.openActions.filterLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  <ChoiceChip
                    label={t('meetings.openActions.filter.all')}
                    selected={ownerScope === 'all'}
                    onPress={() => handleChangeScope('all')}
                  />
                  <ChoiceChip
                    label={t('meetings.openActions.filter.mine')}
                    selected={ownerScope === 'mine'}
                    onPress={() => handleChangeScope('mine')}
                  />
                  {!isReadOnly ? (
                    <SecondaryButton
                      label={t('meetings.refresh')}
                      busy={actionsQuery.isFetching && !actionsQuery.isPending}
                      onPress={handleRefresh}
                    />
                  ) : null}
                </View>

                {firstPageResult && !isOffline && !actionsQuery.isError ? (
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t('meetings.openActions.totalCount', { count: String(firstPageResult.totalOpen) })}
                      tone="info"
                    />
                    {firstPageResult.overdueCount > 0 ? (
                      <Badge
                        label={t('meetings.openActions.overdueCount', { count: String(firstPageResult.overdueCount) })}
                        tone="warn"
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}

            {bannerNotice ? (
              <Banner tone="info">
                <Body>{bannerNotice}</Body>
              </Banner>
            ) : null}

            {isViewer ? (
              <Banner tone="info">
                <Body tone="muted">{t('meetings.openActions.viewerReadOnly')}</Body>
              </Banner>
            ) : isModuleDisabled ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.moduleDisabled')}</Body>
              </Banner>
            ) : isForbidden ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.detail.error.forbidden')}</Body>
              </Banner>
            ) : isOffline ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.openActions.offlineBanner')}</Body>
              </Banner>
            ) : actionsQuery.isError ? (
              <Banner tone="danger">
                <Body tone="danger">
                  {errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
                    ? t(safeMeetingErrorKey(errorReason))
                    : t('meetings.openActions.error.generic')}
                </Body>
              </Banner>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          !blockedList && actionsQuery.isPending ? (
            <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.openActions.loading')} />
              <Body tone="muted">{t('meetings.openActions.loading')}</Body>
            </View>
          ) : !blockedList && !actionsQuery.isError ? (
            <Banner tone="info">
              <Body tone="muted">
                {ownerScope === 'mine'
                  ? t('meetings.openActions.emptyMine')
                  : t('meetings.openActions.emptyAll')}
              </Body>
            </Banner>
          ) : undefined
        }
        ListFooterComponent={
          !blockedList && actionsQuery.hasNextPage ? (
            <View style={{ marginTop: 12 }}>
              <SecondaryButton
                label={
                  actionsQuery.isFetchingNextPage
                    ? t('meetings.openActions.loadingMore')
                    : t('meetings.openActions.loadMore')
                }
                busy={actionsQuery.isFetchingNextPage}
                onPress={() => void actionsQuery.fetchNextPage()}
              />
            </View>
          ) : undefined
        }
        renderItem={({ item }) => (
          <OpenActionCard
            row={item}
            role={role}
            locale={locale}
            isReadOnly={isOffline}
            chartPositions={chartPositions}
            acceptedLocally={Boolean(acceptedIds[item.id])}
            acceptBusy={actingItem?.id === item.id && actingItem.mode === 'accept'}
            dismissBusy={actingItem?.id === item.id && actingItem.mode === 'dismiss'}
            anyBusy={actingItem !== null}
            feedback={itemFeedback[item.id] ?? null}
            onAccept={(target, positionId) => void handleAcceptRow(target, positionId)}
            onDismiss={handleConfirmDismiss}
            onOpenMeeting={onOpenMeeting}
          />
        )}
      />
    </View>
  );
}
