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
  /** The `${serverUrl}:${orgSlug}:${userId}` scope the failing request ran under. */
  scope?: string;
  /** True when the response landed after the session, tenant or cache epoch moved on. */
  staleSession?: boolean;
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const OPEN_MEETING_LOCK_MS = 600;
const NO_PAGES: DecisionRegister[] = [];

/**
 * Display hygiene for server-provided decision text, meeting titles, series titles and chip labels:
 * turns tabs and line breaks into spaces, drops other C0/C1 control characters, BiDi embedding,
 * override and isolate controls (U+202A..U+202E, U+2066..U+2069) and lone UTF-16 surrogates, then
 * normalizes to NFC. Non-string input yields an empty string.
 */
export function sanitizeDecisionDisplayText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) continue;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    out += value[i];
  }
  return out.normalize('NFC').replace(/ {2,}/g, ' ').trim();
}

/**
 * Formats a decision's `heldAt` for display. Invalid, empty or non-ISO values yield an empty
 * string, never the raw value or "Invalid Date".
 */
export function formatDecisionHeldAt(value: unknown, locale: Locale): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) return '';
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return '';
  return formatDateShort(trimmed, locale);
}

/** Caps raw search input by Unicode code points without splitting a surrogate pair. */
export function capDecisionSearchInput(value: string, max: number = DECISION_SEARCH_MAX): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  if (value.length <= max) return value;
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join('');
}

/** A meetings-scope revocation: the module was turned off or the member lost access. */
export function isRevokedDecisionsReason(reason: string | null | undefined): boolean {
  return reason === 'auth' || reason === 'module-disabled';
}

/**
 * Fail-closed tenant check: a response or kernel error counts only while the cache epoch, the
 * active writable session, the server, the org and the bound user all still match. A missing
 * `userId` or an unbound session never matches.
 */
export function isSameDecisionsTenant(input: {
  epochNow: number;
  startEpoch: number;
  state: { status: string; readOnly?: boolean; serverUrl?: string | null; orgSlug?: string | null };
  boundUserId: string | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
}): boolean {
  const { state } = input;
  return (
    input.epochNow === input.startEpoch &&
    state.status === 'active' &&
    !state.readOnly &&
    state.serverUrl === input.serverUrl &&
    state.orgSlug === input.orgSlug &&
    Boolean(input.userId) &&
    input.boundUserId !== null &&
    input.boundUserId === input.userId
  );
}

export function decisionRowKey(item: DecisionRegisterRow): string {
  return `${item.meetingId}:${item.position}`;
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
  const { row, query, locale, onOpenMeeting } = props;
  const palette = usePalette();
  const text = useMemo(() => sanitizeDecisionDisplayText(row.text), [row.text]);
  const meetingTitle = useMemo(() => sanitizeDecisionDisplayText(row.meetingTitle), [row.meetingTitle]);
  const seriesTitle = useMemo(() => sanitizeDecisionDisplayText(props.seriesTitle), [props.seriesTitle]);
  const heldLabel = formatDecisionHeldAt(row.heldAt, locale);
  const parts = useMemo(() => splitMatchedSnippetParts(text, query), [text, query]);
  const cardA11yLabel = [
    text,
    meetingTitle,
    heldLabel,
    seriesTitle ? t('meetings.decisions.inSeries', { title: seriesTitle }) : '',
  ]
    .filter(Boolean)
    .join('. ');

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={cardA11yLabel}
      accessibilityHint={t('meetings.decisions.openMeetingA11y', { title: meetingTitle })}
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
          {meetingTitle}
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
  // `${scope}:${reason}` of the revocation already handled, so a refetch after the filter wipe
  // does not clear caches or notify the parent twice.
  const revokedErrRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const refreshLockRef = useRef(false);
  const pageLockRef = useRef(false);
  const openLockRef = useRef(false);
  const openLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const isActiveTabRef = useRef(isActiveTab);
  isActiveTabRef.current = isActiveTab;
  const onOpenMeetingRef = useRef(onOpenMeeting);
  onOpenMeetingRef.current = onOpenMeeting;

  useEffect(() => {
    mountedRef.current = true;
    const debouncer = debouncerRef.current;
    return () => {
      mountedRef.current = false;
      debouncer.cancel();
      if (openLockTimerRef.current !== null) {
        clearTimeout(openLockTimerRef.current);
        openLockTimerRef.current = null;
      }
    };
  }, []);

  const resetLocalFilters = useCallback(() => {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
    setSelectedSeriesId(null);
    setSelectedDealId(null);
    setSelectedProjectId(null);
  }, []);

  useEffect(() => {
    revokedErrRef.current = null;
    refreshLockRef.current = false;
    pageLockRef.current = false;
    resetLocalFilters();
  }, [currentScope, resetLocalFilters]);

  const canViewRole = canViewDecisionRegister({ role });
  // Fail closed: without a bound user id the register is never read or shown.
  const canView = canViewRole && Boolean(userId);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return isSameDecisionsTenant({
      epochNow: meetingsCache.epoch(),
      startEpoch,
      state: session.state(),
      boundUserId: session.boundUserId(),
      serverUrl,
      orgSlug,
      userId,
    });
  }

  const decisionsQueryKey = useMemo(
    () =>
      [
        'meetings',
        'decisions',
        serverUrl,
        orgSlug,
        userId ?? '',
        role,
        debouncedQuery,
        selectedSeriesId ?? '',
        selectedDealId ?? '',
        selectedProjectId ?? '',
      ] as const,
    [
      serverUrl,
      orgSlug,
      userId,
      role,
      debouncedQuery,
      selectedSeriesId,
      selectedDealId,
      selectedProjectId,
    ],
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
      const startScope = currentScope;
      const outcome = await loadDecisionRegister(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            // A response from an earlier org, user or epoch must never sign the current user out.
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
        throw Object.assign(new Error('stale-session'), {
          staleSession: true,
          scope: startScope,
        });
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          scope: startScope,
        });
      }

      return outcome.value;
    },
    getNextPageParam: (lastPage, _allPages, lastPageParam) =>
      nextDecisionsOffset(lastPageParam, lastPage),
    enabled: canView && !isReadOnly && isActiveTab && Boolean(userId),
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const queryError = decisionsQuery.isError ? decisionsQuery.error : null;
  const isStaleSessionError = Boolean(queryError?.staleSession);
  const errorReason = queryError && !isStaleSessionError ? (queryError.reason ?? null) : null;
  const isRevoked = isRevokedDecisionsReason(errorReason);

  useEffect(() => {
    const err = decisionsQuery.error;
    if (err && !err.staleSession && (err.reason === 'module-disabled' || err.reason === 'auth')) {
      // Only a revocation raised under the scope this view still shows may clear caches or tell the
      // parent; a late error from an earlier org or user is dropped.
      const handledKey = `${scopeRef.current}:${err.reason}`;
      if (revokedErrRef.current !== handledKey && err.scope === scopeRef.current && mountedRef.current) {
        revokedErrRef.current = handledKey;
        void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
        clearRevokedMeetingsQueries(qc, {
          serverUrl,
          orgSlug,
          preserveQueryKey: decisionsQueryKey,
        });
        onScopeRevoked?.(err.reason);
      }
    } else if (!err && decisionsQuery.isSuccess) {
      revokedErrRef.current = null;
    }
  }, [decisionsQuery.isSuccess, decisionsQuery.error, serverUrl, orgSlug, userId, qc, decisionsQueryKey, onScopeRevoked]);

  // Losing access wipes the typed search and selected filters at once.
  useEffect(() => {
    if (isRevoked || !canView) {
      resetLocalFilters();
    }
  }, [isRevoked, canView, resetLocalFilters]);

  const effectiveOffline = isReadOnly || errorReason === 'offline';
  const visibleError = Boolean(queryError) && !isStaleSessionError;
  const pages = decisionsQuery.data?.pages ?? NO_PAGES;
  const rows = useMemo(() => mergeDecisionPages(pages), [pages]);
  const hasLoadedData = Boolean(decisionsQuery.data && rows.length > 0);
  const fatalError = visibleError && !hasLoadedData;
  const hideData = isRevoked || !canView || effectiveOffline || fatalError || isStaleSessionError;

  const firstPage = hideData ? null : (pages[0] ?? null);
  const lastPage = hideData || pages.length === 0 ? null : (pages[pages.length - 1] ?? null);

  const seriesTitleMap = useMemo(() => buildDecisionSeriesTitleMap(pages), [pages]);
  const seriesOptions = useMemo(() => firstPage?.series ?? [], [firstPage]);
  const dealOptions = useMemo(() => firstPage?.dealOptions ?? [], [firstPage]);
  const projectOptions = useMemo(() => firstPage?.projectOptions ?? [], [firstPage]);

  const wordsCount = useMemo(() => countDecisionSearchWords(rawQuery), [rawQuery]);
  const hasFilters =
    debouncedQuery.length > 0 ||
    selectedSeriesId !== null ||
    selectedDealId !== null ||
    selectedProjectId !== null;

  const handleQueryChange = useCallback((next: string) => {
    const capped = capDecisionSearchInput(next);
    const activeScope = scopeRef.current;
    setRawQuery(capped);
    debouncerRef.current.schedule(capped, (value) => {
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      setDebouncedQuery(normalizeDecisionSearchQuery(value));
    });
  }, []);

  const handleClearQuery = useCallback(() => {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
  }, []);

  const refetchDecisions = decisionsQuery.refetch;
  const isFetching = decisionsQuery.isFetching;
  const handleRefresh = useCallback(() => {
    if (!canView || isReadOnly || refreshLockRef.current) return;
    refreshLockRef.current = true;
    const activeScope = scopeRef.current;
    void refetchDecisions()
      .catch(() => undefined)
      .finally(() => {
        if (scopeRef.current === activeScope) refreshLockRef.current = false;
      });
  }, [canView, isReadOnly, refetchDecisions]);

  const fetchNextDecisions = decisionsQuery.fetchNextPage;
  const isFetchingNextPage = decisionsQuery.isFetchingNextPage;
  const hasNextPage = decisionsQuery.hasNextPage;
  const handleLoadMore = useCallback(() => {
    if (pageLockRef.current || isFetchingNextPage || !hasNextPage) return;
    pageLockRef.current = true;
    const activeScope = scopeRef.current;
    void fetchNextDecisions()
      .catch(() => undefined)
      .finally(() => {
        if (scopeRef.current === activeScope) pageLockRef.current = false;
      });
  }, [fetchNextDecisions, isFetchingNextPage, hasNextPage]);

  const handleOpenMeeting = useCallback((meetingId: string) => {
    const id = typeof meetingId === 'string' ? meetingId.trim() : '';
    if (!id || !isActiveTabRef.current || openLockRef.current) return;
    openLockRef.current = true;
    if (openLockTimerRef.current !== null) clearTimeout(openLockTimerRef.current);
    openLockTimerRef.current = setTimeout(() => {
      openLockRef.current = false;
      openLockTimerRef.current = null;
    }, OPEN_MEETING_LOCK_MS);
    onOpenMeetingRef.current(id);
  }, []);

  const renderItem = useCallback(
    ({ item }: { item: DecisionRegisterRow }) => (
      <DecisionRowCard
        row={item}
        query={debouncedQuery}
        seriesTitle={item.seriesId ? (seriesTitleMap.get(item.seriesId) ?? null) : null}
        locale={locale}
        onOpenMeeting={handleOpenMeeting}
      />
    ),
    [debouncedQuery, seriesTitleMap, locale, handleOpenMeeting],
  );

  const retryAfterSeconds = queryError?.retryAfterSeconds ?? null;
  const errorMessage =
    errorReason === 'rate-limited' && retryAfterSeconds
      ? t('meetings.detail.error.rateLimitedWait', {
          seconds: String(Math.ceil(retryAfterSeconds)),
        })
      : errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
        ? t(safeMeetingErrorKey(errorReason))
        : t('meetings.decisions.error');
  const showOfflineRetry = !isReadOnly && errorReason === 'offline';

  const filterGroups = useMemo(
    () => [
      {
        key: 'series',
        label: t('meetings.decisions.filterSeriesLabel'),
        selected: selectedSeriesId,
        set: setSelectedSeriesId,
        options: seriesOptions.map((o) => ({
          id: o.seriesId,
          label: sanitizeDecisionDisplayText(o.title),
        })),
      },
      {
        key: 'deal',
        label: t('meetings.decisions.filterDealLabel'),
        selected: selectedDealId,
        set: setSelectedDealId,
        options: dealOptions.map((o) => ({ id: o.id, label: sanitizeDecisionDisplayText(o.name) })),
      },
      {
        key: 'project',
        label: t('meetings.decisions.filterProjectLabel'),
        selected: selectedProjectId,
        set: setSelectedProjectId,
        options: projectOptions.map((o) => ({
          id: o.id,
          label: sanitizeDecisionDisplayText(o.name),
        })),
      },
    ],
    [
      selectedSeriesId,
      selectedDealId,
      selectedProjectId,
      seriesOptions,
      dealOptions,
      projectOptions,
    ],
  );

  const listHeader = useMemo(
    () => (
      <View style={{ gap: 12, marginBottom: 4 }}>
        {headerContent}

        <View style={{ gap: 4 }}>
          <SectionHeading>{t('meetings.decisions.heading')}</SectionHeading>
          <Body tone="muted">{t('meetings.decisions.hint')}</Body>
        </View>

        {!canViewRole ? (
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="info">
              <Body tone="muted">{t('meetings.decisions.viewerReadOnly')}</Body>
            </Banner>
          </View>
        ) : !canView ? null : effectiveOffline ? (
          <View accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ gap: 8 }}>
            <Banner tone="warn">
              <Body tone="warning">{t('meetings.decisions.offline')}</Body>
            </Banner>
            {showOfflineRetry ? (
              <SecondaryButton
                label={t('meetings.decisions.retry')}
                accessibilityHint={t('meetings.decisions.offline')}
                busy={isFetching}
                onPress={handleRefresh}
              />
            ) : null}
          </View>
        ) : isRevoked ? (
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">{t('meetings.decisions.error')}</Body>
            </Banner>
          </View>
        ) : (
          <View style={{ gap: 10 }}>
            <TextInput
              accessibilityLabel={t('meetings.decisions.searchLabel')}
              accessibilityHint={t('meetings.decisions.searchPlaceholder')}
              value={rawQuery}
              onChangeText={handleQueryChange}
              onSubmitEditing={() => debouncerRef.current.flush()}
              maxLength={DECISION_SEARCH_MAX * 2}
              placeholder={t('meetings.decisions.searchPlaceholder')}
              placeholderTextColor={palette.muted}
              autoCorrect={false}
              returnKeyType="search"
              style={[
                styles.input,
                {
                  minHeight: 44,
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.surface,
                },
              ]}
            />

            {wordsCount > DECISIONS_WORDS_MAX ? (
              <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('meetings.decisions.wordsMaxHint', { count: String(DECISIONS_WORDS_MAX) })}
                </Text>
              </View>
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
                  onPress={resetLocalFilters}
                />
              ) : null}
            </View>

            {filterGroups.map((group) =>
              group.options.length > 0 ? (
                <View key={group.key} style={{ gap: 6 }}>
                  <Text
                    accessibilityRole="header"
                    style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
                  >
                    {group.label}
                  </Text>
                  <View accessibilityLabel={group.label} style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('meetings.decisions.filterAll')}
                      accessibilityLabel={`${group.label}: ${t('meetings.decisions.filterAll')}`}
                      selected={group.selected === null}
                      onPress={() => group.set(null)}
                    />
                    {group.options.map((option) => (
                      <ChoiceChip
                        key={option.id}
                        label={option.label}
                        accessibilityLabel={`${group.label}: ${option.label}`}
                        selected={group.selected === option.id}
                        onPress={() =>
                          group.set((prev: string | null) => (prev === option.id ? null : option.id))
                        }
                      />
                    ))}
                  </View>
                </View>
              ) : null,
            )}

            {isStaleSessionError ? (
              <SecondaryButton
                label={t('meetings.decisions.retry')}
                busy={isFetching}
                onPress={handleRefresh}
              />
            ) : null}

            {visibleError ? (
              <View accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ gap: 8 }}>
                <Banner tone="danger">
                  <Body tone="danger">{errorMessage}</Body>
                </Banner>
                <SecondaryButton
                  label={t('meetings.decisions.retry')}
                  busy={isFetching}
                  onPress={handleRefresh}
                />
              </View>
            ) : null}
          </View>
        )}
      </View>
    ),
    [
      headerContent,
      canViewRole,
      canView,
      effectiveOffline,
      showOfflineRetry,
      handleRefresh,
      isRevoked,
      rawQuery,
      handleQueryChange,
      palette,
      wordsCount,
      handleClearQuery,
      hasFilters,
      resetLocalFilters,
      filterGroups,
      visibleError,
      isStaleSessionError,
      isFetching,
      errorMessage,
    ],
  );

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={hideData ? [] : rows}
        keyExtractor={decisionRowKey}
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
        ListHeaderComponent={listHeader}
        ListEmptyComponent={
          hideData ? undefined : decisionsQuery.isPending ? (
            <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.decisions.loading')} />
              <Body tone="muted">{t('meetings.decisions.loading')}</Body>
            </View>
          ) : (
            <View accessibilityRole="alert" accessibilityLiveRegion="polite">
              <Banner tone="info">
                <Body tone="muted">
                  {hasFilters
                    ? t('meetings.decisions.emptyFiltered')
                    : t('meetings.decisions.empty')}
                </Body>
              </Banner>
            </View>
          )
        }
        ListFooterComponent={
          !hideData && (lastPage?.capped || hasNextPage) ? (
            <View style={{ gap: 8, marginTop: 12 }}>
              {lastPage?.capped ? (
                <View accessibilityLiveRegion="polite">
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.decisions.capped')}
                  </Text>
                </View>
              ) : null}
              {hasNextPage ? (
                <SecondaryButton
                  label={
                    isFetchingNextPage
                      ? t('meetings.decisions.loadingMore')
                      : t('meetings.decisions.loadMore')
                  }
                  busy={isFetchingNextPage}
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
