// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Decision Register ("Sổ quyết định") sub-tab on MeetingsListScreen: debounced surrogate-safe
// search and scope filters over published decisions across readable meetings, tapping straight to
// the source meeting. Works 100% deterministically with AI off (issue #9658, Refs #4889).

import { type InfiniteData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  Text,
  TextInput,
  View,
} from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadDecisionRegister, type MeetingActionFailureReason } from './actions.ts';
import {
  buildDecisionSeriesTitleMap,
  canViewDecisionRegister,
  clearRevokedMeetingsQueries,
  countDecisionSearchWords,
  createMeetingSearchDebouncer,
  DECISION_SEARCH_MAX,
  DECISIONS_PAGE_LIMIT,
  DECISIONS_WORDS_MAX,
  MEETING_SEARCH_DEBOUNCE_MS,
  mergeDecisionPages,
  nextDecisionsOffset,
  normalizeDecisionSearchQuery,
  safeMeetingErrorKey,
  splitMatchedSnippetParts,
  type DecisionRegister,
  type DecisionRegisterRow,
} from './model.ts';

export interface DecisionsViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly?: boolean;
  isActiveTab?: boolean;
  headerContent: ReactNode;
  onOpenMeeting: (meetingId: string) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  // Session epoch and scope the failing read started in, so revocation cleanup only runs for the live session (#10438).
  epoch?: number;
  scope?: string;
  // A read that finished after the session, tenant or epoch moved on: never shown as a fatal error (#10438).
  stale?: boolean;
};

// Fail-closed binding: an unbound or transitioning session never matches (#10438).
function isBoundToUser(bound: string | null, userId: string | null): boolean {
  return typeof bound === 'string' && bound.length > 0 && bound === userId;
}

function RowSeparator() {
  return <View style={{ height: 12 }} />;
}

const DecisionRowCard = memo(function DecisionRowCard(props: {
  row: DecisionRegisterRow;
  query: string;
  seriesTitle: string | null;
  locale: Locale;
  onOpenMeeting: (meetingId: string) => void;
}) {
  const { row, query, seriesTitle, locale, onOpenMeeting } = props;
  const palette = usePalette();
  const heldLabel = formatDateShort(row.heldAt, locale);
  const parts = useMemo(() => splitMatchedSnippetParts(row.text, query), [row.text, query]);
  const cardA11yLabel = [
    row.text,
    row.meetingTitle,
    heldLabel,
    seriesTitle ? t('meetings.decisions.inSeries', { title: seriesTitle }) : '',
  ]
    .filter(Boolean)
    .join('. ');

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={cardA11yLabel}
      accessibilityHint={t('meetings.decisions.openMeetingA11y', { title: row.meetingTitle })}
      onPress={() => onOpenMeeting(row.meetingId)}
      style={[
        styles.card,
        {
          minHeight: 48,
          borderColor: palette.border,
          backgroundColor: palette.surface,
        },
      ]}
    >
      <Text style={[styles.body, { color: palette.text, fontWeight: '500' }]}>
        {parts.map((part, idx) =>
          part.mark ? (
            <Text
              key={`${row.meetingId}-${row.position}-m-${idx}`}
              style={{
                backgroundColor: palette.warningBg,
                color: palette.warning,
                fontWeight: '700',
              }}
            >
              {part.text}
            </Text>
          ) : (
            <Text key={`${row.meetingId}-${row.position}-m-${idx}`}>{part.text}</Text>
          ),
        )}
      </Text>

      <View style={styles.actionsRow}>
        <Text style={[styles.meta, { color: palette.primary, fontWeight: '600' }]}>
          {row.meetingTitle}
        </Text>
        {heldLabel ? (
          <Text style={[styles.meta, { color: palette.muted }]}>{heldLabel}</Text>
        ) : null}
      </View>

      {seriesTitle ? (
        <Badge label={t('meetings.decisions.inSeries', { title: seriesTitle })} tone="info" />
      ) : null}
    </Pressable>
  );
});

export function DecisionsView(props: DecisionsViewProps) {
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
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [rawQuery, setRawQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedSeriesId, setSelectedSeriesId] = useState<string | null>(null);
  const [selectedDealId, setSelectedDealId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);

  const debouncerRef = useRef(createMeetingSearchDebouncer(MEETING_SEARCH_DEBOUNCE_MS));
  const revokedErrRef = useRef<Error | null>(null);
  // Synchronous lock shared by pull-to-refresh, Retry and load-more so a double tap never fires a
  // second audited `meetings.decisions.list` read while one is in flight (#10438).
  const fetchLockRef = useRef(false);
  const fetchLockSeqRef = useRef(0);
  // Set while the query holds only a stale-session rejection: re-runs the read once the session
  // is bound to this tenant again, so the view never waits on a manual Retry (#10438).
  const staleRecoverRef = useRef<(() => void) | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const hasUser = typeof userId === 'string' && userId.length > 0;

  useEffect(() => {
    const debouncer = debouncerRef.current;
    return () => {
      debouncer.cancel();
    };
  }, []);

  const wipeSearchState = useCallback(() => {
    debouncerRef.current.cancel();
    revokedErrRef.current = null;
    fetchLockSeqRef.current += 1;
    fetchLockRef.current = false;
    setRawQuery('');
    setDebouncedQuery('');
    setSelectedSeriesId(null);
    setSelectedDealId(null);
    setSelectedProjectId(null);
  }, []);

  useEffect(() => {
    wipeSearchState();
  }, [currentScope, wipeSearchState]);

  // A sign-out, re-sign-in or cache clear bumps the meetings cache epoch even inside the same
  // (server, org, user) scope: wipe the search text, filters and pending debounce then too (#10438).
  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const cur = session.state();
      const sameTenant =
        cur.status === 'active' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isBoundToUser(session.boundUserId(), userId);
      if (epochChanged || !sameTenant) {
        wipeSearchState();
      }
      if (sameTenant && !cur.readOnly) {
        staleRecoverRef.current?.();
      }
    });
  }, [serverUrl, orgSlug, userId, wipeSearchState]);

  const canView = canViewDecisionRegister({ role });

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isBoundToUser(bound, userId)
    );
  }

  const decisionsQueryKey = useMemo(
    () =>
      [
        'meetings',
        'decisions',
        serverUrl,
        orgSlug,
        userId ?? '',
        debouncedQuery,
        selectedSeriesId ?? '',
        selectedDealId ?? '',
        selectedProjectId ?? '',
      ] as const,
    [serverUrl, orgSlug, userId, debouncedQuery, selectedSeriesId, selectedDealId, selectedProjectId],
  );

  // `meetings.decisions.list` is an audited sensitive read: disable focus refetch.
  const decisionsQuery = useInfiniteQuery<
    DecisionRegister,
    QueryReasonError,
    InfiniteData<DecisionRegister>,
    typeof decisionsQueryKey,
    number
  >({
    queryKey: decisionsQueryKey,
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const startEpoch = meetingsCache.epoch();
      const staleError = () =>
        Object.assign(new Error('stale-session'), {
          stale: true,
          epoch: startEpoch,
          scope: currentScope,
        }) as QueryReasonError;
      // Fail closed before the audited read: an unbound or mismatched session never calls the kernel.
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw staleError();
      }
      const outcome = await loadDecisionRegister(
        {
          client,
          isOffline: isReadOnly,
          // A stale 401/403 from a previous tenant or epoch must not sign out the live session.
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantSessionEpoch(startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          role,
          q: debouncedQuery,
          seriesId: selectedSeriesId,
          dealId: selectedDealId,
          projectId: selectedProjectId,
          limit: DECISIONS_PAGE_LIMIT,
          offset: pageParam,
        },
      );

      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw staleError();
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: currentScope,
        });
      }

      return outcome.value;
    },
    getNextPageParam: (lastPage, _allPages, lastPageParam) =>
      nextDecisionsOffset(lastPageParam, lastPage),
    enabled: canView && !isReadOnly && isActiveTab && hasUser,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = decisionsQuery.error;
    if (err && !err.stale && (err.reason === 'module-disabled' || err.reason === 'auth')) {
      // Only the live session's own failure clears the scope: a revocation from an older epoch or
      // another (server, org, user) scope is ignored (#10438).
      const forActiveEpoch = err.epoch === meetingsCache.epoch() && err.scope === currentScope;
      if (forActiveEpoch && revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
        clearRevokedMeetingsQueries(qc, {
          serverUrl,
          orgSlug,
          preserveQueryKey: decisionsQueryKey,
        });
        onScopeRevoked?.(err.reason);
      }
    } else if (!err) {
      revokedErrRef.current = null;
    }
  }, [
    decisionsQuery.error,
    serverUrl,
    orgSlug,
    userId,
    currentScope,
    qc,
    decisionsQueryKey,
    onScopeRevoked,
  ]);

  const pages = decisionsQuery.data?.pages ?? [];
  const firstPage = pages[0] ?? null;
  const lastPage = pages.length > 0 ? (pages[pages.length - 1] ?? null) : null;

  const rows = useMemo(() => mergeDecisionPages(pages), [pages]);
  const seriesTitleMap = useMemo(() => buildDecisionSeriesTitleMap(pages), [pages]);
  const seriesOptions = firstPage?.series ?? [];
  const dealOptions = firstPage?.dealOptions ?? [];
  const projectOptions = firstPage?.projectOptions ?? [];

  const wordsCount = useMemo(() => countDecisionSearchWords(rawQuery), [rawQuery]);
  const hasFilters =
    debouncedQuery.length > 0 ||
    selectedSeriesId !== null ||
    selectedDealId !== null ||
    selectedProjectId !== null;

  const handleQueryChange = useCallback((next: string) => {
    setRawQuery(next);
    debouncerRef.current.schedule(next, (value) => {
      setDebouncedQuery(normalizeDecisionSearchQuery(value));
    });
  }, []);

  const handleClearQuery = useCallback(() => {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
  }, []);

  const handleClearAllFilters = useCallback(() => {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
    setSelectedSeriesId(null);
    setSelectedDealId(null);
    setSelectedProjectId(null);
  }, []);

  const renderItem = useCallback(
    ({ item }: { item: DecisionRegisterRow }) => (
      <DecisionRowCard
        row={item}
        query={debouncedQuery}
        seriesTitle={item.seriesId ? (seriesTitleMap.get(item.seriesId) ?? null) : null}
        locale={locale}
        onOpenMeeting={onOpenMeeting}
      />
    ),
    [debouncedQuery, seriesTitleMap, locale, onOpenMeeting],
  );

  // A stale-session rejection is not a user-visible failure: the session change that caused it
  // wipes this view, and the next live read replaces it (#10438).
  const visibleError =
    decisionsQuery.isError && decisionsQuery.error.stale !== true ? decisionsQuery.error : null;
  const errorReason = visibleError ? (visibleError.reason ?? null) : null;
  // Only the device's offline read-only mode hides the controls; a transient offline fetch failure
  // keeps search, filters and Retry available (#10438).
  const effectiveOffline = isReadOnly;
  const hasLoadedData = Boolean(decisionsQuery.data && rows.length > 0);
  const fatalError = visibleError !== null && !hasLoadedData;
  const staleOnly = decisionsQuery.isError && visibleError === null;
  const isBusy = decisionsQuery.isFetching || decisionsQuery.isFetchingNextPage;

  const runLocked = (start: () => Promise<unknown>) => {
    if (fetchLockRef.current || isBusy) return;
    fetchLockRef.current = true;
    const seq = ++fetchLockSeqRef.current;
    const release = () => {
      if (fetchLockSeqRef.current === seq) fetchLockRef.current = false;
    };
    try {
      void start().then(release, release);
    } catch {
      release();
    }
  };

  const handleRefresh = () => {
    if (!canView || isReadOnly) return;
    runLocked(() => decisionsQuery.refetch());
  };

  const handleRetry = () => {
    if (!canView || isReadOnly) return;
    runLocked(() => decisionsQuery.refetch());
  };

  useEffect(() => {
    staleRecoverRef.current =
      staleOnly && canView && !isReadOnly && isActiveTab && hasUser
        ? () => {
            staleRecoverRef.current = null;
            runLocked(() => decisionsQuery.refetch());
          }
        : null;
  });

  const handleLoadMore = () => {
    if (!decisionsQuery.hasNextPage) return;
    runLocked(() => decisionsQuery.fetchNextPage());
  };

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={!canView || effectiveOffline || fatalError ? [] : rows}
        keyExtractor={(item) => `${item.meetingId}:${item.position}`}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={
              canView &&
              !isReadOnly &&
              decisionsQuery.isFetching &&
              !decisionsQuery.isPending &&
              !decisionsQuery.isFetchingNextPage
            }
            onRefresh={handleRefresh}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: 12, marginBottom: 4 }}>
            {headerContent}

            <View style={{ gap: 4 }}>
              <SectionHeading>{t('meetings.decisions.heading')}</SectionHeading>
              <Body tone="muted">{t('meetings.decisions.hint')}</Body>
            </View>

            {!canView ? (
              <Banner tone="info">
                <Body tone="muted">{t('meetings.decisions.viewerReadOnly')}</Body>
              </Banner>
            ) : effectiveOffline ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.decisions.offline')}</Body>
              </Banner>
            ) : (
              <View style={{ gap: 10 }}>
                <TextInput
                  accessibilityLabel={t('meetings.decisions.searchLabel')}
                  value={rawQuery}
                  onChangeText={handleQueryChange}
                  onSubmitEditing={() => debouncerRef.current.flush()}
                  maxLength={DECISION_SEARCH_MAX}
                  placeholder={t('meetings.decisions.searchPlaceholder')}
                  placeholderTextColor={palette.muted}
                  autoCorrect={false}
                  returnKeyType="search"
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.surface,
                    },
                  ]}
                />

                {wordsCount > DECISIONS_WORDS_MAX ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.decisions.wordsMaxHint', { count: String(DECISIONS_WORDS_MAX) })}
                  </Text>
                ) : null}

                <View style={styles.actionsRow}>
                  {rawQuery.length > 0 ? (
                    <SecondaryButton
                      label={t('meetings.decisions.searchClear')}
                      onPress={handleClearQuery}
                    />
                  ) : null}
                  {hasFilters ? (
                    <SecondaryButton
                      label={t('meetings.decisions.clearFilters')}
                      onPress={handleClearAllFilters}
                    />
                  ) : null}
                </View>

                {seriesOptions.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('meetings.decisions.filterSeriesLabel')}
                    </Text>
                    <View style={styles.actionsRow}>
                      <ChoiceChip
                        label={t('meetings.decisions.filterAll')}
                        selected={selectedSeriesId === null}
                        onPress={() => setSelectedSeriesId(null)}
                      />
                      {seriesOptions.map((option) => (
                        <ChoiceChip
                          key={option.seriesId}
                          label={option.title}
                          selected={selectedSeriesId === option.seriesId}
                          onPress={() =>
                            setSelectedSeriesId((prev) =>
                              prev === option.seriesId ? null : option.seriesId,
                            )
                          }
                        />
                      ))}
                    </View>
                  </View>
                ) : null}

                {dealOptions.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('meetings.decisions.filterDealLabel')}
                    </Text>
                    <View style={styles.actionsRow}>
                      <ChoiceChip
                        label={t('meetings.decisions.filterAll')}
                        selected={selectedDealId === null}
                        onPress={() => setSelectedDealId(null)}
                      />
                      {dealOptions.map((option) => (
                        <ChoiceChip
                          key={option.id}
                          label={option.name}
                          selected={selectedDealId === option.id}
                          onPress={() =>
                            setSelectedDealId((prev) => (prev === option.id ? null : option.id))
                          }
                        />
                      ))}
                    </View>
                  </View>
                ) : null}

                {projectOptions.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('meetings.decisions.filterProjectLabel')}
                    </Text>
                    <View style={styles.actionsRow}>
                      <ChoiceChip
                        label={t('meetings.decisions.filterAll')}
                        selected={selectedProjectId === null}
                        onPress={() => setSelectedProjectId(null)}
                      />
                      {projectOptions.map((option) => (
                        <ChoiceChip
                          key={option.id}
                          label={option.name}
                          selected={selectedProjectId === option.id}
                          onPress={() =>
                            setSelectedProjectId((prev) => (prev === option.id ? null : option.id))
                          }
                        />
                      ))}
                    </View>
                  </View>
                ) : null}

                {visibleError ? (
                  <View style={{ gap: 8 }}>
                    <Banner tone={errorReason === 'offline' ? 'warn' : 'danger'}>
                      <Body tone={errorReason === 'offline' ? 'warning' : 'danger'}>
                        {errorReason === 'rate-limited' && visibleError.retryAfterSeconds
                          ? t('meetings.detail.error.rateLimitedWait', {
                              seconds: String(visibleError.retryAfterSeconds),
                            })
                          : errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
                            ? t(safeMeetingErrorKey(errorReason))
                            : errorReason === 'offline'
                              ? t('meetings.decisions.offline')
                              : t('meetings.decisions.error')}
                      </Body>
                    </Banner>
                    <SecondaryButton
                      label={t('meetings.decisions.retry')}
                      busy={isBusy}
                      onPress={handleRetry}
                    />
                  </View>
                ) : staleOnly && !hasLoadedData ? (
                  <SecondaryButton
                    label={t('meetings.decisions.retry')}
                    busy={isBusy}
                    onPress={handleRetry}
                  />
                ) : null}
              </View>
            )}
          </View>
        }
        ListEmptyComponent={
          !canView || effectiveOffline || fatalError || staleOnly ? undefined : decisionsQuery.isPending ? (
            <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.decisions.loading')} />
              <Body tone="muted">{t('meetings.decisions.loading')}</Body>
            </View>
          ) : (
            <Banner tone="info">
              <Body tone="muted">
                {hasFilters
                  ? t('meetings.decisions.emptyFiltered')
                  : t('meetings.decisions.empty')}
              </Body>
            </Banner>
          )
        }
        ListFooterComponent={
          canView && !effectiveOffline && !fatalError && (lastPage?.capped || decisionsQuery.hasNextPage) ? (
            <View style={{ gap: 8, marginTop: 12 }}>
              {lastPage?.capped ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('meetings.decisions.capped')}
                </Text>
              ) : null}
              {decisionsQuery.hasNextPage ? (
                <SecondaryButton
                  label={
                    decisionsQuery.isFetchingNextPage
                      ? t('meetings.decisions.loadingMore')
                      : t('meetings.decisions.loadMore')
                  }
                  busy={decisionsQuery.isFetchingNextPage}
                  onPress={handleLoadMore}
                />
              ) : null}
            </View>
          ) : undefined
        }
        renderItem={renderItem}
      />
    </View>
  );
}
