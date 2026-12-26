// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Stage 39C Rep Self-Service Commission Statement section (mounted in HrSelfGrowthView):
// monthly statement switcher, active plan/tiers, Art. 102 0-VND floor/carryover breakdown,
// payroll sync status, strict salary isolation, auto-hide for non-sales staff, and 5-trigger cache purge (issue #10858).

import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, ScrollView, Text, View } from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import { DEFAULT_HR_CURRENCY, resolveHrCurrency } from './currency.ts';
import { loadHrSelfCommissionStatement } from './commission-actions.ts';
import {
  commissionFailureMessageKey,
  commissionLineKindBadgeTone,
  commissionLineKindMessageKey,
  commissionPresetMessageKey,
  commissionRecognitionMessageKey,
  commissionRevenueBasisMessageKey,
  commissionSettlementBadgeTone,
  commissionSettlementMessageKey,
  commissionSourceKindMessageKey,
  commissionStatusBadgeTone,
  commissionStatusMessageKey,
  countSelfCommissionTotalLines,
  flattenSelfCommissionPages,
  formatCommissionMoney,
  formatCommissionPercent,
  HR_SELF_COMMISSION_PAGE_SIZE,
  hrSelfCommissionQueryKey,
  hrSelfCommissionScopeKey,
  isNegativeMoney,
  isNonZeroMoney,
  isProgressiveCommissionTier,
  nextSelfCommissionPageCursor,
  purgeSelfCommissionQueries,
  shouldShowSelfCommissionListErrorBanner,
  shouldShowSelfCommissionSection,
  type CommissionFailureReason,
  type HrCommissionLineStatus,
  type HrCommissionStatementSummary,
  type HrSelfCommissionStatementListResult,
} from './commission-model.ts';
import { stepYearMonth, vietnamCurrentMonth } from './model.ts';

export interface HrSelfCommissionSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  baseCurrency?: string;
  employeeLinked: boolean;
  isActive: boolean;
  isReadOnly: boolean;
  refreshSignal?: number;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
}

type QueryError = Error & { reason?: CommissionFailureReason };
type SelfStatusFilter = 'all' | HrCommissionLineStatus;

const SELF_STATUS_FILTERS: readonly SelfStatusFilter[] = [
  'all',
  'draft',
  'approved',
  'rejected',
  'cancelled',
];

export function HrSelfCommissionSection(props: HrSelfCommissionSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    employeeLinked,
    isActive,
    isReadOnly,
    refreshSignal = 0,
    onScopeRevoked,
  } = props;
  const currency = resolveHrCurrency(baseCurrency);

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [selectedMonth, setSelectedMonth] = useState<string>(() => vietnamCurrentMonth());
  const [statusFilter, setStatusFilter] = useState<SelfStatusFilter>('all');
  const [unfilteredPeriodSummary, setUnfilteredPeriodSummary] = useState<{
    key: string;
    summary: HrCommissionStatementSummary;
  } | null>(null);
  const [hasCommissionAccess, setHasCommissionAccess] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadMoreInFlightRef = useRef(false);
  const lastErrorWasPaginationRef = useRef(false);
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const periodScopeKey = `${currentScope}:${selectedMonth}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const filterScope = `${currentScope}:${selectedMonth}:${statusFilter}`;
  const filterScopeRef = useRef(filterScope);
  filterScopeRef.current = filterScope;
  const prevScopeRef = useRef(currentScope);
  const prevActiveRef = useRef(isActive);
  const lastRefreshSignalRef = useRef(refreshSignal);

  const isTenantScopeCurrent = useCallback((): boolean => {
    if (isReadOnlyRef.current) return false;
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (!userId || bound === null || bound === userId)
    );
  }, [serverUrl, orgSlug, userId]);

  // Trigger 1 (unmount)
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      purgeSelfCommissionQueries(qc);
    };
  }, [qc]);

  // Trigger 1 (tab/sub-tab leave)
  useEffect(() => {
    if (prevActiveRef.current && !isActive) {
      purgeSelfCommissionQueries(qc);
      loadMoreInFlightRef.current = false;
      lastErrorWasPaginationRef.current = false;
      setUnfilteredPeriodSummary(null);
      setLoadMoreError(false);
      setNeedsMfaStepUp(false);
      setMfaFeedback(null);
    }
    prevActiveRef.current = isActive;
  }, [isActive, qc]);

  // Trigger 2 (AppState inactive/background)
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background' || nextState === 'inactive') {
        purgeSelfCommissionQueries(qc);
        loadMoreInFlightRef.current = false;
        lastErrorWasPaginationRef.current = false;
        if (mountedRef.current) {
          setUnfilteredPeriodSummary(null);
          setLoadMoreError(false);
          setNeedsMfaStepUp(false);
          setMfaFeedback(null);
        }
      }
    });
    return () => subscription.remove();
  }, [qc]);

  // Trigger 3 (org/user/server switch)
  useEffect(() => {
    if (prevScopeRef.current !== currentScope) {
      prevScopeRef.current = currentScope;
      purgeSelfCommissionQueries(qc);
      loadMoreInFlightRef.current = false;
      lastErrorWasPaginationRef.current = false;
      setSelectedMonth(vietnamCurrentMonth());
      setStatusFilter('all');
      setUnfilteredPeriodSummary(null);
      setHasCommissionAccess(false);
      setLoadMoreError(false);
      setNeedsMfaStepUp(false);
      setVerifyingMfa(false);
      setMfaFeedback(null);
    }
  }, [currentScope, qc]);

  // Trigger 4 (session lock/revocation)
  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        purgeSelfCommissionQueries(qc);
        loadMoreInFlightRef.current = false;
        lastErrorWasPaginationRef.current = false;
        if (mountedRef.current) {
          setStatusFilter('all');
          setUnfilteredPeriodSummary(null);
          setHasCommissionAccess(false);
          setLoadMoreError(false);
          setNeedsMfaStepUp(false);
          setVerifyingMfa(false);
          setMfaFeedback(null);
        }
      }
    });
  }, [qc, isTenantScopeCurrent]);

  // Trigger 5 (not-linked revocation)
  useEffect(() => {
    if (!employeeLinked) {
      purgeSelfCommissionQueries(qc);
      loadMoreInFlightRef.current = false;
      lastErrorWasPaginationRef.current = false;
      setStatusFilter('all');
      setUnfilteredPeriodSummary(null);
      setHasCommissionAccess(false);
      setLoadMoreError(false);
      setNeedsMfaStepUp(false);
      setMfaFeedback(null);
    }
  }, [employeeLinked, qc]);

  const actionDeps = useMemo(
    () => ({
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    }),
    [client, isReadOnly],
  );

  const queryEnabled = employeeLinked && !isReadOnly && isActive;

  const statementQueryKey = useMemo(
    () =>
      hrSelfCommissionQueryKey(
        serverUrl,
        orgSlug,
        userId,
        selectedMonth,
        statusFilter === 'all' ? '' : statusFilter,
      ),
    [serverUrl, orgSlug, userId, selectedMonth, statusFilter],
  );

  const statementQuery = useInfiniteQuery<
    HrSelfCommissionStatementListResult,
    QueryError,
    InfiniteData<HrSelfCommissionStatementListResult, string | undefined>,
    ReturnType<typeof hrSelfCommissionQueryKey>,
    string | undefined
  >({
    queryKey: statementQueryKey,
    initialPageParam: undefined,
    queryFn: async ({ pageParam, signal }) => {
      const outcome = await loadHrSelfCommissionStatement(actionDeps, {
        periodMonth: selectedMonth,
        status: statusFilter === 'all' ? undefined : statusFilter,
        cursor: pageParam,
        limit: HR_SELF_COMMISSION_PAGE_SIZE,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'kernel-step-up' && mountedRef.current) {
          setNeedsMfaStepUp(true);
        }
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          purgeSelfCommissionQueries(qc);
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      if (mountedRef.current) {
        setNeedsMfaStepUp(false);
      }
      return outcome.value;
    },
    getNextPageParam: (lastPage) => nextSelfCommissionPageCursor(lastPage),
    enabled: queryEnabled,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  // When a status filter chip is active, keep the top period KPI summary accurate for the
  // entire month by querying a single-row unfiltered snapshot (limit: 1) for summary totals.
  const periodSummaryQuery = useQuery<HrSelfCommissionStatementListResult, QueryError>({
    queryKey: hrSelfCommissionQueryKey(serverUrl, orgSlug, userId, selectedMonth, '__summary__'),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfCommissionStatement(actionDeps, {
        periodMonth: selectedMonth,
        limit: 1,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'kernel-step-up' && mountedRef.current) {
          setNeedsMfaStepUp(true);
        }
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          purgeSelfCommissionQueries(qc);
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: queryEnabled && statusFilter !== 'all',
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  if (statementQuery.isFetchNextPageError) {
    lastErrorWasPaginationRef.current = true;
  } else if (!statementQuery.isError) {
    lastErrorWasPaginationRef.current = false;
  }

  const pages = statementQuery.data?.pages;
  const isPaginationOnlyError =
    statementQuery.isFetchNextPageError ||
    (statementQuery.isRefetching && lastErrorWasPaginationRef.current && Boolean(pages?.length));
  const isNonPaginationError = statementQuery.isError && !isPaginationOnlyError;
  const firstPage = isNonPaginationError ? null : (pages?.[0] ?? null);
  const latestPage = useMemo(() => {
    if (isNonPaginationError || !pages || pages.length === 0) return null;
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const page = pages[i];
      if (page) return page;
    }
    return null;
  }, [isNonPaginationError, pages]);
  const data = latestPage ?? firstPage;

  // Probe 1 historical line across all months only when current month has no plan and no lines,
  // so reps whose plan expired/archived can still use the month switcher to view past statements
  // while non-sales staff stay cleanly hidden.
  const shouldProbeHistory =
    queryEnabled &&
    statusFilter === 'all' &&
    !hasCommissionAccess &&
    firstPage !== null &&
    !shouldShowSelfCommissionSection(firstPage);

  const historyProbeQuery = useQuery<HrSelfCommissionStatementListResult | null, QueryError>({
    queryKey: hrSelfCommissionQueryKey(serverUrl, orgSlug, userId, '__history_probe__'),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfCommissionStatement(actionDeps, { limit: 1 });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        return null;
      }
      return outcome.value;
    },
    enabled: shouldProbeHistory,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const {
    refetch: refetchStatement,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = statementQuery;
  const { refetch: refetchPeriodSummary } = periodSummaryQuery;
  const { refetch: refetchHistoryProbe } = historyProbeQuery;

  useEffect(() => {
    if (refreshSignal !== lastRefreshSignalRef.current) {
      lastRefreshSignalRef.current = refreshSignal;
      if (queryEnabled) {
        setMfaFeedback(null);
        setLoadMoreError(false);
        void refetchStatement();
        if (statusFilter !== 'all') {
          void refetchPeriodSummary();
        }
        if (shouldProbeHistory) {
          void refetchHistoryProbe();
        }
      }
    }
  }, [
    refreshSignal,
    queryEnabled,
    statusFilter,
    shouldProbeHistory,
    refetchStatement,
    refetchPeriodSummary,
    refetchHistoryProbe,
  ]);

  useEffect(() => {
    if (
      shouldShowSelfCommissionSection(firstPage) ||
      shouldShowSelfCommissionSection(historyProbeQuery.data ?? null)
    ) {
      setHasCommissionAccess(true);
    }
  }, [firstPage, historyProbeQuery.data]);

  const handleLoadMore = useCallback(async () => {
    if (isReadOnly || loadMoreInFlightRef.current || isFetchingNextPage || !hasNextPage) return;
    const callFilterScope = filterScopeRef.current;
    loadMoreInFlightRef.current = true;
    setLoadMoreError(false);
    try {
      const res = await fetchNextPage();
      if (!mountedRef.current || filterScopeRef.current !== callFilterScope || !isTenantScopeCurrent()) {
        return;
      }
      if (res.isError) {
        const err = res.error;
        if (err.message === 'stale-session') return;
        if (err.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
          return;
        }
        setLoadMoreError(true);
      }
    } finally {
      if (filterScopeRef.current === callFilterScope) {
        loadMoreInFlightRef.current = false;
      }
    }
  }, [isReadOnly, isFetchingNextPage, hasNextPage, fetchNextPage, isTenantScopeCurrent]);

  const items = useMemo(
    () => (isNonPaginationError ? [] : flattenSelfCommissionPages(pages)),
    [isNonPaginationError, pages],
  );

  useEffect(() => {
    const freshUnfiltered =
      statusFilter === 'all'
        ? (latestPage?.summary ?? null)
        : (periodSummaryQuery.data?.summary ?? null);
    if (freshUnfiltered) {
      setUnfilteredPeriodSummary({ key: periodScopeKey, summary: freshUnfiltered });
    }
  }, [statusFilter, latestPage, periodSummaryQuery.data, periodScopeKey]);

  async function handleVerifyMfa() {
    if (isReadOnly || verifyingMfa) return;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!mfa.ok) {
        setMfaFeedback(
          mfa.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : mfa.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      setNeedsMfaStepUp(false);
      await qc.invalidateQueries({ queryKey: hrSelfCommissionScopeKey(serverUrl, orgSlug) });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }

  if (!employeeLinked) {
    return null;
  }

  const isStaleError =
    statementQuery.isError && statementQuery.error.message === 'stale-session';
  const queryErrorReason =
    statementQuery.isError && !isStaleError ? (statementQuery.error.reason ?? 'refused') : null;

  // Auto-hide cleanly for non-sales staff with no active commission plan and no statement lines.
  if (!hasCommissionAccess) {
    if (isReadOnly || statementQuery.isPending || isStaleError) {
      return null;
    }
    if (
      queryErrorReason === 'not-linked' ||
      queryErrorReason === 'forbidden' ||
      queryErrorReason === 'module-disabled' ||
      queryErrorReason === 'auth'
    ) {
      return null;
    }
    if (
      !statementQuery.isError &&
      !shouldShowSelfCommissionSection(data) &&
      !shouldShowSelfCommissionSection(historyProbeQuery.data ?? null)
    ) {
      return null;
    }
  }

  const currentMonth = vietnamCurrentMonth();
  const activePlan = data?.activePlan ?? null;
  const cachedPeriodSummary =
    unfilteredPeriodSummary?.key === periodScopeKey ? unfilteredPeriodSummary.summary : null;
  const summary =
    statusFilter === 'all'
      ? (data?.summary ?? null)
      : (periodSummaryQuery.data?.summary ?? cachedPeriodSummary);
  const filteredTotalLines = Math.max(
    items.length,
    countSelfCommissionTotalLines(latestPage?.summary),
  );
  const showPaginationFooter =
    Boolean(hasNextPage) ||
    loadMoreError ||
    (pages !== undefined && pages.length > 1) ||
    filteredTotalLines > items.length;
  const showListErrorBanner = shouldShowSelfCommissionListErrorBanner({
    queryErrorReason,
    isFetchNextPageError: isPaginationOnlyError,
  });
  const showArt102Banner = Boolean(
    summary && (summary.art102FloorApplied || isNonZeroMoney(summary.carryoverClawbackVnd)),
  );

  function selectMonth(nextMonth: string | ((cur: string) => string)) {
    loadMoreInFlightRef.current = false;
    lastErrorWasPaginationRef.current = false;
    setLoadMoreError(false);
    setUnfilteredPeriodSummary(null);
    setStatusFilter('all');
    setSelectedMonth(nextMonth);
  }

  function selectStatusFilter(nextFilter: SelfStatusFilter) {
    if (nextFilter === statusFilter) return;
    loadMoreInFlightRef.current = false;
    lastErrorWasPaginationRef.current = false;
    setLoadMoreError(false);
    setStatusFilter(nextFilter);
  }

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={{ gap: 4 }}>
        <SectionHeading>{t('hr.commission.self.heading')}</SectionHeading>
        <Body tone="muted">{t('hr.commission.self.subtitle')}</Body>
      </View>

      {/* Month Switcher (all touch targets >= 48px) */}
      <View style={{ gap: 8 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('hr.commission.self.monthLabel', { month: selectedMonth })}
        </Text>
        <View style={styles.actionsRow}>
          <View style={{ flex: 1, minWidth: 112 }}>
            <SecondaryButton
              label={t('hr.commission.self.prevMonth')}
              accessibilityLabel={t('hr.commission.self.prevMonthA11y')}
              disabled={isReadOnly}
              onPress={() => selectMonth((cur) => stepYearMonth(cur, -1))}
            />
          </View>
          {selectedMonth !== currentMonth ? (
            <View style={{ flex: 1, minWidth: 112 }}>
              <SecondaryButton
                label={t('hr.commission.self.currentMonth')}
                disabled={isReadOnly}
                onPress={() => selectMonth(currentMonth)}
              />
            </View>
          ) : null}
          <View style={{ flex: 1, minWidth: 112 }}>
            <SecondaryButton
              label={t('hr.commission.self.nextMonth')}
              accessibilityLabel={t('hr.commission.self.nextMonthA11y')}
              disabled={isReadOnly}
              onPress={() => selectMonth((cur) => stepYearMonth(cur, 1))}
            />
          </View>
        </View>
      </View>

      {/* Status Filter Chips (ChoiceChip enforces minHeight: 48) */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        accessibilityLabel={t('hr.commission.self.statusFilterA11y')}
        contentContainerStyle={styles.actionsRow}
      >
        {SELF_STATUS_FILTERS.map((filter) => (
          <ChoiceChip
            key={filter}
            accessibilityRole="tab"
            label={
              filter === 'all'
                ? t('hr.commission.status.all')
                : t(commissionStatusMessageKey(filter))
            }
            selected={statusFilter === filter}
            disabled={isReadOnly}
            onPress={() => selectStatusFilter(filter)}
          />
        ))}
      </ScrollView>

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.offline')}</Body>
        </Banner>
      ) : null}

      {needsMfaStepUp ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            onPress={() => void handleVerifyMfa()}
          />
        </Banner>
      ) : null}

      {statementQuery.isPending || isStaleError ? (
        <View style={{ paddingVertical: 14, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.commission.self.loading')} />
          <Body tone="muted">{t('hr.commission.self.loading')}</Body>
        </View>
      ) : showListErrorBanner && queryErrorReason !== null ? (
        <Banner tone="danger">
          <Body tone="danger">{t(commissionFailureMessageKey(queryErrorReason))}</Body>
          <SecondaryButton
            label={t('home.retry')}
            disabled={isReadOnly}
            onPress={() => {
              setLoadMoreError(false);
              void statementQuery.refetch();
              if (statusFilter !== 'all') {
                void periodSummaryQuery.refetch();
              }
            }}
          />
        </Banner>
      ) : data ? (
        <View style={{ gap: 10 }}>
          {/* Active Commission Plan Card */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
            ]}
          >
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('hr.commission.self.planHeading')}
            </Text>
            {activePlan ? (
              <>
                <Text style={[styles.cardTitle, { color: palette.text }]}>{activePlan.name}</Text>
                <View style={styles.actionsRow}>
                  <Badge
                    tone="info"
                    label={t(commissionPresetMessageKey(activePlan.presetKind))}
                  />
                  <Badge
                    tone="info"
                    label={t(commissionRecognitionMessageKey(activePlan.recognitionBasis))}
                  />
                  <Badge
                    tone="info"
                    label={t(commissionRevenueBasisMessageKey(activePlan.revenueBasis))}
                  />
                  {activePlan.isDefault ? (
                    <Badge tone="success" label={t('hr.commission.self.planDefaultBadge')} />
                  ) : null}
                  <Badge
                    tone={activePlan.defaultClawbackEnabled ? 'warn' : 'info'}
                    label={
                      activePlan.defaultClawbackEnabled
                        ? t('hr.commission.self.planClawbackOnBadge')
                        : t('hr.commission.self.planClawbackOffBadge')
                    }
                  />
                </View>
                {activePlan.presetKind === 'flat_rate' && activePlan.flatRatePct ? (
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.commission.self.planRateFlat', {
                      rate: formatCommissionPercent(activePlan.flatRatePct, locale),
                    })}
                  </Text>
                ) : activePlan.tiers.length > 0 ? (
                  <View style={{ gap: 4 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${t('hr.commission.self.planTierHeading')} (${t(
                        'hr.commission.self.planTierCount',
                        { count: String(activePlan.tiers.length) },
                      )})`}
                    </Text>
                    {activePlan.tiers.map((tier, idx) => {
                      const rateText = formatCommissionPercent(tier.ratePct, locale);
                      const label = isProgressiveCommissionTier(tier)
                        ? tier.maxVnd
                          ? t('hr.commission.self.planTierRange', {
                              min: formatCommissionMoney(tier.minVnd, locale, currency),
                              max: formatCommissionMoney(tier.maxVnd, locale, currency),
                              rate: rateText,
                            })
                          : t('hr.commission.self.planTierOpen', {
                              min: formatCommissionMoney(tier.minVnd, locale, currency),
                              rate: rateText,
                            })
                        : tier.maxAttainmentPct
                          ? t('hr.commission.self.planAttainmentRange', {
                              min: formatCommissionPercent(tier.minAttainmentPct, locale),
                              max: formatCommissionPercent(tier.maxAttainmentPct, locale),
                              rate: rateText,
                            })
                          : t('hr.commission.self.planAttainmentOpen', {
                              min: formatCommissionPercent(tier.minAttainmentPct, locale),
                              rate: rateText,
                            });
                      return (
                        <Text
                          key={`tier-${idx}`}
                          style={[styles.meta, { color: palette.muted }]}
                        >
                          {`- ${label}`}
                        </Text>
                      );
                    })}
                  </View>
                ) : null}
              </>
            ) : (
              <Body tone="muted">{t('hr.commission.self.planNoActive')}</Body>
            )}
          </View>

          {/* Summary KPI Grid */}
          {summary ? (
            <View style={{ gap: 8 }}>
              <View style={styles.actionsRow}>
                <View
                  style={[
                    styles.card,
                    {
                      flex: 1,
                      minWidth: 136,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      gap: 4,
                    },
                  ]}
                >
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.commission.self.summaryPayable')}
                  </Text>
                  <Text style={[styles.amount, { color: palette.success }]}>
                    {formatCommissionMoney(summary.payableCommissionVnd, locale, currency)}
                  </Text>
                </View>

                <View
                  style={[
                    styles.card,
                    {
                      flex: 1,
                      minWidth: 136,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      gap: 4,
                    },
                  ]}
                >
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.commission.self.summaryGross')}
                  </Text>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {formatCommissionMoney(summary.grossCommissionVnd, locale, currency)}
                  </Text>
                </View>
              </View>

              <View style={styles.actionsRow}>
                <View
                  style={[
                    styles.card,
                    {
                      flex: 1,
                      minWidth: 136,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      gap: 4,
                    },
                  ]}
                >
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.commission.self.summaryClawback')}
                  </Text>
                  <Text
                    style={[
                      styles.amount,
                      {
                        color: isNonZeroMoney(summary.totalClawbackVnd)
                          ? palette.danger
                          : palette.text,
                      },
                    ]}
                  >
                    {formatCommissionMoney(summary.totalClawbackVnd, locale, currency)}
                  </Text>
                </View>

                {showArt102Banner ? (
                  <View
                    style={[
                      styles.card,
                      {
                        flex: 1,
                        minWidth: 136,
                        borderColor: palette.warning,
                        backgroundColor: palette.background,
                        gap: 4,
                      },
                    ]}
                  >
                    <Text style={[styles.meta, { color: palette.warning }]}>
                      {t('hr.commission.self.summaryCarryover')}
                    </Text>
                    <Text style={[styles.amount, { color: palette.warning }]}>
                      {formatCommissionMoney(summary.carryoverClawbackVnd, locale, currency)}
                    </Text>
                  </View>
                ) : null}
              </View>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.commission.self.summaryCounts', {
                  draft: String(summary.draftCount),
                  approved: String(summary.approvedCount),
                  synced: String(summary.syncedCount),
                })}
              </Text>
            </View>
          ) : null}

          {showArt102Banner && summary ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('hr.commission.self.art102Banner', {
                  zero: formatCommissionMoney('0', locale, currency),
                  carryover: formatCommissionMoney(summary.carryoverClawbackVnd, locale, currency),
                })}
              </Body>
            </Banner>
          ) : null}

          {/* Statement Lines */}
          {items.length === 0 ? (
            <Banner tone="info">
              <Body tone="muted">
                {statusFilter === 'all'
                  ? t('hr.commission.self.empty', { month: selectedMonth })
                  : t('hr.commission.self.emptyFiltered', { month: selectedMonth })}
              </Body>
            </Banner>
          ) : (
            <View style={{ gap: 8 }}>
              {items.map((item) => {
                const isClawback = item.lineKind === 'clawback';
                const isNegAmount = isNegativeMoney(item.commissionAmountVnd);
                return (
                  <View
                    key={item.id}
                    style={[
                      styles.card,
                      {
                        borderColor: isClawback ? palette.danger : palette.border,
                        backgroundColor: palette.background,
                        gap: 6,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text
                        style={[
                          styles.amount,
                          { color: isClawback || isNegAmount ? palette.danger : palette.text, flex: 1 },
                        ]}
                      >
                        {formatCommissionMoney(item.commissionAmountVnd, locale, currency)}
                      </Text>
                      <Badge
                        tone={commissionStatusBadgeTone(item.status)}
                        label={t(commissionStatusMessageKey(item.status))}
                      />
                    </View>

                    <View style={styles.actionsRow}>
                      <Badge
                        tone={commissionLineKindBadgeTone(item.lineKind)}
                        label={t(commissionLineKindMessageKey(item.lineKind))}
                      />
                      <Badge
                        tone="info"
                        label={t(commissionSourceKindMessageKey(item.sourceKind))}
                      />
                      <Badge
                        tone={commissionSettlementBadgeTone(item.settlementState)}
                        label={t(commissionSettlementMessageKey(item.settlementState))}
                      />
                      {item.syncedAt ? (
                        <Badge tone="success" label={t('hr.commission.line.syncedBadge')} />
                      ) : item.status === 'approved' ? (
                        <Badge tone="info" label={t('hr.commission.line.unsyncedApprovedBadge')} />
                      ) : null}
                      {item.clawbackOfLineId ? (
                        <Badge tone="danger" label={t('hr.commission.line.clawbackRefBadge')} />
                      ) : null}
                    </View>

                    {item.sourceOrderNumber || item.orderDate ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {[
                          item.sourceOrderNumber
                            ? t('hr.commission.line.orderRef', { order: item.sourceOrderNumber })
                            : null,
                          item.orderDate
                            ? t('hr.commission.line.orderDate', {
                                date: formatDateShort(item.orderDate, locale),
                              })
                            : null,
                        ]
                          .filter((part): part is string => Boolean(part))
                          .join(' · ')}
                      </Text>
                    ) : null}

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {[
                        t('hr.commission.line.eligibleRevenue', {
                          amount: formatCommissionMoney(item.eligibleRevenueVnd, locale, currency),
                        }),
                        t('hr.commission.line.splitPct', {
                          pct: formatCommissionPercent(item.splitPct, locale),
                        }),
                        t('hr.commission.line.effectiveRate', {
                          pct: formatCommissionPercent(item.effectiveRatePct, locale),
                        }),
                      ].join(' · ')}
                    </Text>

                    {item.quotaAttainmentPct ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {item.quotaTargetVnd
                          ? t('hr.commission.line.quotaMeta', {
                              target: formatCommissionMoney(item.quotaTargetVnd, locale, currency),
                              pct: formatCommissionPercent(item.quotaAttainmentPct, locale),
                            })
                          : t('hr.commission.line.quotaAttainmentOnly', {
                              pct: formatCommissionPercent(item.quotaAttainmentPct, locale),
                            })}
                      </Text>
                    ) : null}

                    {item.planName ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.commission.line.planName', { name: item.planName })}
                      </Text>
                    ) : null}

                    {item.note ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.commission.line.note', { note: item.note })}
                      </Text>
                    ) : null}

                    {item.decisionNote ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.commission.line.decisionNote', { note: item.decisionNote })}
                      </Text>
                    ) : null}
                  </View>
                );
              })}

              {showPaginationFooter ? (
                <View style={{ gap: 8, paddingTop: 4 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.commission.self.showingCount', {
                      loaded: String(items.length),
                      total: String(filteredTotalLines),
                    })}
                  </Text>
                  {loadMoreError ? (
                    <Banner tone="danger">
                      <Body tone="danger">{t('hr.commission.self.loadMoreError')}</Body>
                    </Banner>
                  ) : null}
                  {hasNextPage ? (
                    <SecondaryButton
                      label={
                        isFetchingNextPage
                          ? t('hr.commission.self.loadingMore')
                          : t('hr.commission.self.loadMoreBtn')
                      }
                      busy={isFetchingNextPage}
                      disabled={isReadOnly || isFetchingNextPage}
                      onPress={() => void handleLoadMore()}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          )}

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.commission.self.salaryIsolatedHint')}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
