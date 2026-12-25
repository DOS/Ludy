// SPDX-License-Identifier: AGPL-3.0-only
// Reusable Manager/HR Time & OT Exceptions Workbench card for Stage 45 S45-4 (issue #12892):
// 5 exception buckets with live counts, pre-payroll blocker badge & timesheet freeze readiness,
// inline 1-tap Approve/Reject for corrections & OT, safe Batch Approve Clean (<= 100 items),
// Global (ludy.so) Art. 107 suppression & org IANA timezone formatting, Ly 4 deterministic risk
// checks + click-only metered brief (#1210 Vy-only compliant), offline 0-RPC guard, minHeight: 48
// primitives, and 5-trigger cache purge (gcTime: 0).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, ScrollView, Text, TextInput, View } from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import {
  batchApproveCleanAttendanceWorkbenchItems,
  decideHrAttendanceWorkbenchItem,
  loadHrAttendanceExceptionWorkbench,
  loadHrAttendanceWorkbenchAiStatus,
  requestHrAttendanceWorkbenchBrief,
} from './attendance-workbench-actions.ts';
import {
  attendanceWorkbenchFailureMessageKey,
  canRunWorkbenchBatchApprove,
  canTriageWorkbenchItemInline,
  countForWorkbenchBucket,
  currentMonthForPack,
  filterWorkbenchItems,
  formatWorkbenchClockTime,
  HR_ATTENDANCE_EXCEPTION_BUCKET_FILTERS,
  HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS,
  HR_ATTENDANCE_WORKBENCH_BATCH_NOTE_MAX,
  HR_ATTENDANCE_WORKBENCH_CORRECTION_NOTE_MAX,
  HR_ATTENDANCE_WORKBENCH_OT_NOTE_MAX,
  isCleanBatchWorkbenchItem,
  projectWorkbenchItemForPack,
  resolveFocusedWorkbenchMonth,
  selectCleanBatchWorkbenchItems,
  shouldBumpWorkbenchEpochForPurgeTrigger,
  shouldShowVnArt107CapInfo,
  stepWorkbenchMonth,
  workbenchAiModeMessageKey,
  workbenchAiModeTone,
  workbenchAnomalyMessageKey,
  workbenchBucketBadgeMessageKey,
  workbenchBucketBadgeTone,
  workbenchBucketFilterMessageKey,
  workbenchCheckMessageKey,
  workbenchCheckSeverityMessageKey,
  workbenchCheckSeverityTone,
  workbenchPayrollStatusMessageKey,
  workbenchTimesheetStatusMessageKey,
  workbenchTimesheetStatusTone,
  type AttendanceWorkbenchFailureReason,
  type HrAttendanceExceptionBucketFilter,
  type HrAttendanceExceptionWorkbenchAiStatusResult,
  type HrAttendanceExceptionWorkbenchBriefResult,
  type HrAttendanceExceptionWorkbenchItem,
  type HrAttendanceExceptionWorkbenchReadResult,
} from './attendance-workbench-model.ts';
import { DEFAULT_HR_LOCALIZATION_PACK, type HrLocalizationPack } from './currency.ts';
import {
  HR_ATTENDANCE_WORKBENCH_GC_TIME_MS,
  hrAttendanceWorkbenchAiStatusQueryKey,
  hrAttendanceWorkbenchBriefQueryKey,
  hrAttendanceWorkbenchReadQueryKey,
  purgeAttendanceWorkbenchQueriesForTrigger,
  type AttendanceWorkbenchCachePurgeTrigger,
} from './hr-query-cache.ts';
import { hrOpsTodayAttendanceWatchesScopeKey } from './ops-pulse-model.ts';

export interface HrAttendanceExceptionsCardProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  localizationPack?: HrLocalizationPack;
  defaultDepartmentId?: string;
  defaultLegalEntityId?: string;
  focusedMonth?: string | null;
  focusFreeze?: boolean;
  focusSignal?: number;
  isActive: boolean;
  isReadOnly: boolean;
  refreshSignal?: number;
  onDecided?: () => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

export function HrAttendanceExceptionsCard(props: HrAttendanceExceptionsCardProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    defaultDepartmentId = '',
    defaultLegalEntityId = '',
    focusedMonth = null,
    focusFreeze = false,
    focusSignal = 0,
    isActive,
    isReadOnly,
    refreshSignal = 0,
    onDecided,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [selectedMonth, setSelectedMonth] = useState<string | null>(() =>
    resolveFocusedWorkbenchMonth(focusedMonth),
  );
  const [bucketFilter, setBucketFilter] = useState<HrAttendanceExceptionBucketFilter>('all');
  const [freezeHighlighted, setFreezeHighlighted] = useState(focusFreeze);
  const [isAppActive, setIsAppActive] = useState(() => AppState.currentState === 'active');

  const [reviewItemId, setReviewItemId] = useState<string | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [batchNote, setBatchNote] = useState('');
  const [submittingTarget, setSubmittingTarget] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [briefBusy, setBriefBusy] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [briefState, setBriefState] = useState<{
    scopeKey: string;
    data: HrAttendanceExceptionWorkbenchBriefResult;
  } | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const epochRef = useRef(0);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const prevScopeRef = useRef(currentScope);
  const lastRefreshSignalRef = useRef(refreshSignal);
  const lastFocusSignalRef = useRef(focusSignal);
  const filterScopeKey = `${defaultDepartmentId}:${defaultLegalEntityId}`;
  const prevFilterScopeRef = useRef(filterScopeKey);

  const queryMonthKey = selectedMonth ?? 'current';
  const briefScopeKey = `${currentScope}:${queryMonthKey}:${defaultDepartmentId}:${defaultLegalEntityId}:${locale}`;
  const briefScopeRef = useRef(briefScopeKey);
  briefScopeRef.current = briefScopeKey;

  const isTenantScopeCurrent = useCallback((): boolean => {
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

  const purgeWithTrigger = useCallback(
    (trigger: AttendanceWorkbenchCachePurgeTrigger) => {
      if (shouldBumpWorkbenchEpochForPurgeTrigger(trigger)) {
        epochRef.current += 1;
      }
      purgeAttendanceWorkbenchQueriesForTrigger(qc, trigger);
      setReviewItemId(null);
      setDecisionNote('');
      setBatchConfirmOpen(false);
      setBatchNote('');
      setBriefState(null);
      setBriefBusy(false);
      setBriefError(null);
    },
    [qc],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave');
    };
  }, [qc]);

  useEffect(() => {
    if (prevScopeRef.current === currentScope) return;
    prevScopeRef.current = currentScope;
    inFlightRef.current = false;
    setSelectedMonth(null);
    setBucketFilter('all');
    setFreezeHighlighted(false);
    setSubmittingTarget(null);
    setActionSuccess(null);
    setActionError(null);
    purgeWithTrigger('org-switch');
  }, [currentScope, purgeWithTrigger]);

  useEffect(() => {
    if (prevFilterScopeRef.current === filterScopeKey) return;
    prevFilterScopeRef.current = filterScopeKey;
    setReviewItemId(null);
    setDecisionNote('');
    setBatchConfirmOpen(false);
    setBatchNote('');
    setActionSuccess(null);
    setActionError(null);
  }, [filterScopeKey]);

  useEffect(() => {
    if (!isActive) {
      purgeWithTrigger('tab-leave');
    }
  }, [isActive, purgeWithTrigger]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const active = nextState === 'active';
      setIsAppActive(active);
      if (!active) {
        purgeWithTrigger('app-background');
      }
    });
    return () => subscription.remove();
  }, [purgeWithTrigger]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      if (cur.status === 'locked') {
        purgeWithTrigger('lock');
        return;
      }
      if (!isTenantScopeCurrent()) {
        purgeWithTrigger('session-inactive');
      }
    });
  }, [isTenantScopeCurrent, purgeWithTrigger]);

  useEffect(() => {
    if (focusSignal <= 0 || focusSignal === lastFocusSignalRef.current) return;
    lastFocusSignalRef.current = focusSignal;
    setSelectedMonth(resolveFocusedWorkbenchMonth(focusedMonth));
    setFreezeHighlighted(Boolean(focusFreeze));
    setBucketFilter('all');
    setReviewItemId(null);
    setDecisionNote('');
    setBatchConfirmOpen(false);
    setBatchNote('');
  }, [focusSignal, focusedMonth, focusFreeze]);

  useEffect(() => {
    setBriefState(null);
    setBriefError(null);
  }, [briefScopeKey]);

  const actionDeps = useMemo(
    () => ({
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    }),
    [client, isReadOnly],
  );

  const workbenchQueryKey = useMemo(
    () =>
      hrAttendanceWorkbenchReadQueryKey(
        serverUrl,
        orgSlug,
        userId,
        queryMonthKey,
        defaultDepartmentId,
        'all',
      ),
    [serverUrl, orgSlug, userId, queryMonthKey, defaultDepartmentId],
  );

  const workbenchQuery = useQuery<
    HrAttendanceExceptionWorkbenchReadResult,
    Error & { reason?: AttendanceWorkbenchFailureReason }
  >({
    queryKey: workbenchQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrAttendanceExceptionWorkbench(actionDeps, {
        month: selectedMonth ?? undefined,
        legalEntityId: defaultLegalEntityId || undefined,
        departmentId: defaultDepartmentId || undefined,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && isAppActive && isTenantScopeCurrent(),
    retry: false,
    staleTime: 0,
    gcTime: HR_ATTENDANCE_WORKBENCH_GC_TIME_MS,
  });

  const data = workbenchQuery.data ?? null;
  const displayMonth =
    selectedMonth ?? data?.month ?? currentMonthForPack(localizationPack, data?.orgTimezone);
  const resolvedMonthKey = data?.month ?? queryMonthKey;

  const aiStatusQuery = useQuery<
    HrAttendanceExceptionWorkbenchAiStatusResult,
    Error & { reason?: AttendanceWorkbenchFailureReason }
  >({
    queryKey: hrAttendanceWorkbenchAiStatusQueryKey(
      serverUrl,
      orgSlug,
      userId,
      resolvedMonthKey,
      defaultDepartmentId,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrAttendanceWorkbenchAiStatus(actionDeps, {
        month: data?.month ?? selectedMonth ?? undefined,
        legalEntityId: data?.legalEntityId ?? (defaultLegalEntityId || undefined),
        departmentId: defaultDepartmentId || undefined,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && isAppActive && data !== null && isTenantScopeCurrent(),
    retry: false,
    staleTime: 0,
    gcTime: HR_ATTENDANCE_WORKBENCH_GC_TIME_MS,
  });

  const deterministicChecksQuery = useQuery<
    HrAttendanceExceptionWorkbenchBriefResult,
    Error & { reason?: AttendanceWorkbenchFailureReason }
  >({
    queryKey: hrAttendanceWorkbenchBriefQueryKey(
      serverUrl,
      orgSlug,
      userId,
      resolvedMonthKey,
      defaultDepartmentId,
      locale,
      true,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await requestHrAttendanceWorkbenchBrief(actionDeps, {
        month: data?.month ?? selectedMonth ?? undefined,
        legalEntityId: data?.legalEntityId ?? (defaultLegalEntityId || undefined),
        departmentId: defaultDepartmentId || undefined,
        lang: locale,
        checksOnly: true,
        withAi: false,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && isAppActive && data !== null && isTenantScopeCurrent(),
    retry: false,
    staleTime: 0,
    gcTime: HR_ATTENDANCE_WORKBENCH_GC_TIME_MS,
  });

  useEffect(() => {
    if (refreshSignal <= 0 || refreshSignal === lastRefreshSignalRef.current) return;
    if (isReadOnly || !isActive) return;
    lastRefreshSignalRef.current = refreshSignal;
    setBriefState(null);
    setBriefError(null);
    void workbenchQuery.refetch();
    if (data !== null) {
      void aiStatusQuery.refetch();
      void deterministicChecksQuery.refetch();
    }
  }, [
    refreshSignal,
    isReadOnly,
    isActive,
    data,
    workbenchQuery.refetch,
    aiStatusQuery.refetch,
    deterministicChecksQuery.refetch,
  ]);

  const showVnArt107 = shouldShowVnArt107CapInfo(data, localizationPack);
  const isGlobal = !showVnArt107;

  const displayedItems = useMemo(() => {
    if (!data) return [];
    return data.items.map((item) => projectWorkbenchItemForPack(item, isGlobal));
  }, [data, isGlobal]);

  const filteredItems = useMemo(
    () => filterWorkbenchItems(displayedItems, bucketFilter),
    [displayedItems, bucketFilter],
  );

  const isPeriodLocked = Boolean(
    data &&
      (data.prePayrollReadiness.timesheetStatus === 'locked' ||
        data.prePayrollReadiness.payrollRunStatus === 'approved' ||
        data.prePayrollReadiness.payrollRunStatus === 'paid' ||
        data.prePayrollReadiness.payrollRunStatus === 'closed'),
  );

  const cleanBatch = useMemo(() => {
    if (!data || isPeriodLocked) return null;
    return selectCleanBatchWorkbenchItems(filteredItems, data.viewerCapability);
  }, [data, isPeriodLocked, filteredItems]);

  const visibleBrief =
    briefState && briefState.scopeKey === briefScopeKey ? briefState.data : null;
  const activeChecks = deterministicChecksQuery.data?.checks ?? visibleBrief?.checks ?? [];

  const isStaleError =
    workbenchQuery.isError && workbenchQuery.error.message === 'stale-session';
  const workbenchErrorReason =
    workbenchQuery.isError && !isStaleError ? (workbenchQuery.error.reason ?? 'refused') : null;

  const busy = submittingTarget !== null || briefBusy;

  const handleRefresh = useCallback(() => {
    if (isReadOnly || !isActive) return;
    setActionError(null);
    setActionSuccess(null);
    setBriefState(null);
    setBriefError(null);
    void workbenchQuery.refetch();
    if (data !== null) {
      void aiStatusQuery.refetch();
      void deterministicChecksQuery.refetch();
    }
  }, [
    isReadOnly,
    isActive,
    data,
    workbenchQuery.refetch,
    aiStatusQuery.refetch,
    deterministicChecksQuery.refetch,
  ]);

  const handleDecideItem = useCallback(
    async (item: HrAttendanceExceptionWorkbenchItem, decision: 'approve' | 'reject') => {
      if (inFlightRef.current || busy || isReadOnly) return;
      const callEpoch = epochRef.current;
      const callScope = scopeRef.current;
      inFlightRef.current = true;
      setSubmittingTarget(`${decision}:${item.id}`);
      setActionError(null);
      setActionSuccess(null);
      try {
        const outcome = await decideHrAttendanceWorkbenchItem(actionDeps, {
          item,
          decision,
          note: decisionNote,
        });
        if (outcome.ok && scopeRef.current === callScope && isTenantScopeCurrent()) {
          void qc.invalidateQueries({
            queryKey: hrOpsTodayAttendanceWatchesScopeKey(serverUrl, orgSlug),
          });
          if (mountedRef.current) {
            onDecided?.();
          }
        }
        if (!mountedRef.current || scopeRef.current !== callScope || epochRef.current !== callEpoch) {
          return;
        }
        if (!outcome.ok) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            onScopeRevoked?.(outcome.reason);
          }
          setActionError(t(attendanceWorkbenchFailureMessageKey(outcome.reason)));
          if (outcome.reason === 'conflict' || outcome.reason === 'period-locked') {
            void workbenchQuery.refetch();
            void deterministicChecksQuery.refetch();
          }
          return;
        }
        setReviewItemId(null);
        setDecisionNote('');
        setBriefState(null);
        setBriefError(null);
        setActionSuccess(
          decision === 'approve'
            ? t('hr.attendanceWorkbench.card.approvedSuccess', { name: item.employeeName })
            : t('hr.attendanceWorkbench.card.rejectedSuccess', { name: item.employeeName }),
        );
        void workbenchQuery.refetch();
        void deterministicChecksQuery.refetch();
      } finally {
        if (scopeRef.current === callScope) inFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === callScope) setSubmittingTarget(null);
      }
    },
    [
      busy,
      isReadOnly,
      actionDeps,
      decisionNote,
      isTenantScopeCurrent,
      onScopeRevoked,
      workbenchQuery.refetch,
      deterministicChecksQuery.refetch,
      qc,
      serverUrl,
      orgSlug,
      onDecided,
    ],
  );

  const handleBatchApproveClean = useCallback(async () => {
    if (
      inFlightRef.current ||
      busy ||
      isReadOnly ||
      !data ||
      !cleanBatch ||
      cleanBatch.submittableCount === 0
    ) {
      return;
    }
    const callEpoch = epochRef.current;
    const callScope = scopeRef.current;
    inFlightRef.current = true;
    setSubmittingTarget('batch-clean');
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await batchApproveCleanAttendanceWorkbenchItems(actionDeps, {
        month: data.month,
        legalEntityId: data.legalEntityId ?? (defaultLegalEntityId || undefined),
        items: filteredItems,
        viewerCapability: data.viewerCapability,
        note: batchNote,
      });
      if (outcome.ok && scopeRef.current === callScope && isTenantScopeCurrent()) {
        void qc.invalidateQueries({
          queryKey: hrOpsTodayAttendanceWatchesScopeKey(serverUrl, orgSlug),
        });
        if (mountedRef.current) {
          onDecided?.();
        }
      }
      if (!mountedRef.current || scopeRef.current !== callScope || epochRef.current !== callEpoch) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        setActionError(t(attendanceWorkbenchFailureMessageKey(outcome.reason)));
        if (outcome.reason === 'conflict' || outcome.reason === 'period-locked') {
          void workbenchQuery.refetch();
          void deterministicChecksQuery.refetch();
        }
        return;
      }
      setBatchConfirmOpen(false);
      setBatchNote('');
      setBriefState(null);
      setBriefError(null);
      const correctionsCount = outcome.value.approvedCorrectionIds.length;
      const overtimesCount = outcome.value.approvedOvertimeIds.length;
      const approvedTotal = correctionsCount + overtimesCount;
      setActionSuccess(
        t('hr.attendanceWorkbench.card.batchCleanSuccess', {
          approved: String(approvedTotal),
          corrections: String(correctionsCount),
          overtimes: String(overtimesCount),
          skipped: String(outcome.value.skipped.length),
        }),
      );
      void workbenchQuery.refetch();
      void deterministicChecksQuery.refetch();
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmittingTarget(null);
    }
  }, [
    busy,
    isReadOnly,
    data,
    defaultLegalEntityId,
    cleanBatch,
    filteredItems,
    batchNote,
    actionDeps,
    isTenantScopeCurrent,
    onScopeRevoked,
    workbenchQuery.refetch,
    deterministicChecksQuery.refetch,
    qc,
    serverUrl,
    orgSlug,
    onDecided,
  ]);

  const handleGenerateLyBrief = useCallback(async () => {
    if (briefBusy || isReadOnly || !data) return;
    const callEpoch = epochRef.current;
    const callScope = scopeRef.current;
    const callBriefScope = briefScopeRef.current;
    setBriefBusy(true);
    setBriefError(null);
    try {
      const outcome = await requestHrAttendanceWorkbenchBrief(actionDeps, {
        month: data.month,
        legalEntityId: data.legalEntityId ?? (defaultLegalEntityId || undefined),
        departmentId: defaultDepartmentId || undefined,
        lang: locale,
        checksOnly: false,
        withAi: true,
      });
      if (
        !mountedRef.current ||
        scopeRef.current !== callScope ||
        epochRef.current !== callEpoch ||
        briefScopeRef.current !== callBriefScope
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        setBriefError(t(attendanceWorkbenchFailureMessageKey(outcome.reason)));
        return;
      }
      setBriefState({ scopeKey: callBriefScope, data: outcome.value });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope && epochRef.current === callEpoch) {
        setBriefBusy(false);
      }
    }
  }, [
    briefBusy,
    isReadOnly,
    data,
    defaultLegalEntityId,
    actionDeps,
    defaultDepartmentId,
    locale,
    onScopeRevoked,
  ]);

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: freezeHighlighted ? palette.primary : palette.border,
          backgroundColor: palette.surface,
          gap: 10,
        },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.attendanceWorkbench.card.title')}</SectionHeading>
          <Body tone="muted">{t('hr.attendanceWorkbench.card.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.attendanceWorkbench.card.refresh')}
          disabled={isReadOnly || workbenchQuery.isFetching}
          onPress={handleRefresh}
        />
      </View>

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.attendanceWorkbench.card.offlineBanner')}</Body>
        </Banner>
      ) : null}

      <View style={styles.row}>
        <SecondaryButton
          label="<"
          accessibilityLabel={t('hr.attendanceWorkbench.card.prevMonthA11y')}
          disabled={isReadOnly || busy}
          onPress={() => {
            setReviewItemId(null);
            setDecisionNote('');
            setBatchConfirmOpen(false);
            setBatchNote('');
            setFreezeHighlighted(false);
            setSelectedMonth((prev) => stepWorkbenchMonth(prev ?? displayMonth, -1));
          }}
        />
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('hr.attendanceWorkbench.card.monthLabel', { month: displayMonth })}
        </Text>
        <SecondaryButton
          label=">"
          accessibilityLabel={t('hr.attendanceWorkbench.card.nextMonthA11y')}
          disabled={isReadOnly || busy}
          onPress={() => {
            setReviewItemId(null);
            setDecisionNote('');
            setBatchConfirmOpen(false);
            setBatchNote('');
            setFreezeHighlighted(false);
            setSelectedMonth((prev) => stepWorkbenchMonth(prev ?? displayMonth, 1));
          }}
        />
      </View>

      {data ? (
        <View style={styles.actionsRow}>
          <Badge
            tone="info"
            label={t('hr.attendanceWorkbench.card.timezoneBadge', { tz: data.orgTimezone })}
          />
          <Badge
            tone={data.prePayrollReadiness.blockerCount > 0 ? 'danger' : 'success'}
            label={
              data.prePayrollReadiness.blockerCount > 0
                ? t('hr.attendanceWorkbench.card.readiness.blockersBadge', {
                    count: String(data.prePayrollReadiness.blockerCount),
                  })
                : t('hr.attendanceWorkbench.card.readiness.clearBadge')
            }
          />
        </View>
      ) : null}

      {data && isGlobal ? (
        <Banner tone="info">
          <Body tone="muted">
            {t('hr.attendanceWorkbench.card.globalPackNotice', { tz: data.orgTimezone })}
          </Body>
        </Banner>
      ) : null}

      {actionSuccess ? (
        <Banner tone="info">
          <Text style={[styles.body, { color: palette.success, fontWeight: '600' }]}>
            {actionSuccess}
          </Text>
        </Banner>
      ) : null}

      {actionError ? (
        <Banner tone="danger">
          <Body tone="danger">{actionError}</Body>
        </Banner>
      ) : null}

      {!isReadOnly && workbenchQuery.isPending ? (
        <View style={{ paddingVertical: 16, alignItems: 'center', gap: 6 }}>
          <ActivityIndicator accessibilityLabel={t('hr.attendanceWorkbench.card.loading')} />
          <Body tone="muted">{t('hr.attendanceWorkbench.card.loading')}</Body>
        </View>
      ) : !isReadOnly && workbenchErrorReason ? (
        <Banner tone={workbenchErrorReason === 'forbidden' ? 'warn' : 'danger'}>
          <Body tone={workbenchErrorReason === 'forbidden' ? 'warning' : 'danger'}>
            {t(attendanceWorkbenchFailureMessageKey(workbenchErrorReason))}
          </Body>
          {workbenchErrorReason !== 'forbidden' ? (
            <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
          ) : null}
        </Banner>
      ) : data ? (
        <View style={{ gap: 12 }}>
          {/* Pre-Payroll Readiness & Timesheet Freeze Status */}
          <View
            style={[
              styles.card,
              {
                borderColor: freezeHighlighted
                  ? palette.primary
                  : data.prePayrollReadiness.blockerCount > 0
                    ? palette.danger
                    : palette.border,
                backgroundColor: palette.background,
                gap: 6,
              },
            ]}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.attendanceWorkbench.card.readiness.heading')}
            </Text>

            <View style={styles.actionsRow}>
              <Badge
                tone={workbenchTimesheetStatusTone(data.prePayrollReadiness.timesheetStatus)}
                label={t(
                  workbenchTimesheetStatusMessageKey(data.prePayrollReadiness.timesheetStatus),
                )}
              />
              <Badge
                tone={
                  data.prePayrollReadiness.payrollRunStatus === 'closed' ||
                  data.prePayrollReadiness.payrollRunStatus === 'paid'
                    ? 'success'
                    : 'info'
                }
                label={t(
                  workbenchPayrollStatusMessageKey(data.prePayrollReadiness.payrollRunStatus),
                )}
              />
            </View>

            {freezeHighlighted ? (
              <Body tone="warning">
                {t('hr.attendanceWorkbench.card.readiness.freezeFocusHint', { month: data.month })}
              </Body>
            ) : null}

            {data.prePayrollReadiness.unconfirmedTimesheetCount > 0 ? (
              <Text style={[styles.meta, { color: palette.warning }]}>
                {t('hr.attendanceWorkbench.card.readiness.unconfirmedLine', {
                  count: String(data.prePayrollReadiness.unconfirmedTimesheetCount),
                })}
              </Text>
            ) : null}

            {isPeriodLocked ? (
              <Body tone="muted">{t('hr.attendanceWorkbench.card.readiness.lockedNote')}</Body>
            ) : data.prePayrollReadiness.canLockTimesheet ? (
              <Text style={[styles.meta, { color: palette.success, fontWeight: '600' }]}>
                {t('hr.attendanceWorkbench.card.readiness.canLockReady')}
              </Text>
            ) : null}
          </View>

          {/* 5 Exception Bucket Filter Chips */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            accessibilityRole="tablist"
            accessibilityLabel={t('hr.attendanceWorkbench.card.bucketFilterA11y')}
            style={{ flexGrow: 0 }}
            contentContainerStyle={styles.actionsRow}
          >
            {HR_ATTENDANCE_EXCEPTION_BUCKET_FILTERS.map((bucket) => (
              <ChoiceChip
                key={bucket}
                accessibilityRole="tab"
                label={t(workbenchBucketFilterMessageKey(bucket), {
                  count: String(countForWorkbenchBucket(data.counts, bucket)),
                })}
                selected={bucketFilter === bucket}
                disabled={busy}
                onPress={() => {
                  setBucketFilter(bucket);
                  setReviewItemId(null);
                  setBatchConfirmOpen(false);
                }}
              />
            ))}
          </ScrollView>

          {/* Safe Batch Approve Clean */}
          {canRunWorkbenchBatchApprove(data.viewerCapability) &&
          cleanBatch &&
          cleanBatch.submittableCount > 0 ? (
            <View style={{ gap: 8 }}>
              {!batchConfirmOpen ? (
                <PrimaryButton
                  label={t('hr.attendanceWorkbench.card.batchCleanBtn', {
                    count: String(cleanBatch.submittableCount),
                  })}
                  disabled={busy || isReadOnly}
                  onPress={() => setBatchConfirmOpen(true)}
                />
              ) : (
                <View
                  style={[
                    styles.card,
                    { borderColor: palette.primary, backgroundColor: palette.background, gap: 8 },
                  ]}
                >
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('hr.attendanceWorkbench.card.batchCleanConfirmTitle', {
                      count: String(cleanBatch.submittableCount),
                    })}
                  </Text>
                  <Body tone="muted">{t('hr.attendanceWorkbench.card.batchCleanConfirmBody')}</Body>
                  {cleanBatch.remainingAboveLimitCount > 0 ? (
                    <Text style={[styles.meta, { color: palette.warning }]}>
                      {t('hr.attendanceWorkbench.card.batchCleanLimitNotice', {
                        max: String(HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS),
                        remaining: String(cleanBatch.remainingAboveLimitCount),
                      })}
                    </Text>
                  ) : null}
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.attendanceWorkbench.card.batchCleanNoteLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.attendanceWorkbench.card.batchCleanNoteLabel')}
                    value={batchNote}
                    onChangeText={setBatchNote}
                    maxLength={HR_ATTENDANCE_WORKBENCH_BATCH_NOTE_MAX}
                    placeholder={t('hr.attendanceWorkbench.card.batchCleanNotePlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[
                      styles.input,
                      {
                        borderColor: palette.border,
                        color: palette.text,
                        backgroundColor: palette.surface,
                      },
                    ]}
                  />
                  <View style={styles.actionsRow}>
                    <View style={{ flex: 1, minWidth: 140 }}>
                      <PrimaryButton
                        label={
                          submittingTarget === 'batch-clean'
                            ? t('hr.attendanceWorkbench.card.batchCleanWorking')
                            : t('hr.attendanceWorkbench.card.batchCleanConfirmBtn', {
                                count: String(cleanBatch.submittableCount),
                              })
                        }
                        busy={submittingTarget === 'batch-clean'}
                        disabled={busy || isReadOnly}
                        onPress={() => void handleBatchApproveClean()}
                      />
                    </View>
                    <SecondaryButton
                      label={t('hr.attendanceWorkbench.card.batchCleanCancel')}
                      disabled={busy}
                      onPress={() => {
                        setBatchConfirmOpen(false);
                        setBatchNote('');
                      }}
                    />
                  </View>
                </View>
              )}
            </View>
          ) : null}

          {/* Exception Items List */}
          <View style={{ gap: 8 }}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.attendanceWorkbench.card.itemsHeading', {
                count: String(filteredItems.length),
              })}
            </Text>

            {filteredItems.length === 0 ? (
              <Body tone="muted">{t('hr.attendanceWorkbench.card.itemsEmpty')}</Body>
            ) : (
              filteredItems.map((item) => {
                const isReviewOpen = reviewItemId === item.id;
                const canInline = canTriageWorkbenchItemInline(item) && !isPeriodLocked;
                const checkInClock = formatWorkbenchClockTime(
                  item.checkedInAt,
                  data.orgTimezone,
                  locale,
                );
                const checkOutClock = formatWorkbenchClockTime(
                  item.checkedOutAt,
                  data.orgTimezone,
                  locale,
                );
                const timeLine =
                  checkInClock && checkOutClock
                    ? t('hr.attendanceWorkbench.card.timePairLine', {
                        checkIn: checkInClock,
                        checkOut: checkOutClock,
                      })
                    : checkInClock
                      ? t('hr.attendanceWorkbench.card.checkInOnly', { checkIn: checkInClock })
                      : checkOutClock
                        ? t('hr.attendanceWorkbench.card.checkOutOnly', { checkOut: checkOutClock })
                        : null;
                const approveLabel =
                  item.status === 'pending_final'
                    ? t('hr.attendanceWorkbench.card.approveFinalOneTap')
                    : item.status === 'pending_l1' || item.status === 'pending'
                      ? t('hr.attendanceWorkbench.card.approveL1OneTap')
                      : t('hr.attendanceWorkbench.card.approveOneTap');
                const noteMaxLen =
                  item.bucket === 'attendance_correction'
                    ? HR_ATTENDANCE_WORKBENCH_CORRECTION_NOTE_MAX
                    : HR_ATTENDANCE_WORKBENCH_OT_NOTE_MAX;

                return (
                  <View
                    key={item.id}
                    style={[
                      styles.card,
                      {
                        borderColor:
                          showVnArt107 && item.capRisk
                            ? palette.danger
                            : item.bucket === 'timesheet_dispute' ||
                                item.bucket === 'missing_checkout'
                              ? palette.warning
                              : palette.border,
                        backgroundColor: palette.background,
                        gap: 6,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {item.employeeName}
                      </Text>
                      <Badge
                        tone={workbenchBucketBadgeTone(item.bucket)}
                        label={t(workbenchBucketBadgeMessageKey(item.bucket))}
                      />
                    </View>

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {[
                        item.departmentName,
                        item.workLocationName,
                        item.workDate ? formatDateShort(item.workDate, locale) : null,
                      ]
                        .filter((part): part is string => Boolean(part))
                        .join(' · ')}
                    </Text>

                    {item.hours ? (
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.attendanceWorkbench.card.hoursLine', { hours: item.hours })}
                      </Text>
                    ) : null}

                    {timeLine ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>{timeLine}</Text>
                    ) : null}

                    {item.missingCheckoutCount && item.missingCheckoutCount > 0 ? (
                      <Text style={[styles.meta, { color: palette.warning }]}>
                        {t('hr.attendanceWorkbench.card.missingCountLine', {
                          count: String(item.missingCheckoutCount),
                        })}
                      </Text>
                    ) : null}

                    <View style={styles.actionsRow}>
                      {item.isSelf ? (
                        <Badge tone="info" label={t('hr.attendanceWorkbench.card.selfBadge')} />
                      ) : null}
                      {canRunWorkbenchBatchApprove(data.viewerCapability) &&
                      !isPeriodLocked &&
                      isCleanBatchWorkbenchItem(item) ? (
                        <Badge
                          tone="success"
                          label={t('hr.attendanceWorkbench.card.cleanBadge')}
                        />
                      ) : null}
                      {item.anomalyKind ? (
                        <Badge
                          tone="warn"
                          label={t(workbenchAnomalyMessageKey(item.anomalyKind))}
                        />
                      ) : null}
                      {showVnArt107 && item.capRisk ? (
                        <Badge
                          tone="danger"
                          label={t('hr.attendanceWorkbench.card.capRiskBadge')}
                        />
                      ) : showVnArt107 && item.capNearRisk ? (
                        <Badge
                          tone="warn"
                          label={t('hr.attendanceWorkbench.card.capNearRiskBadge')}
                        />
                      ) : null}
                    </View>

                    {showVnArt107 && item.capRiskDetail ? (
                      <Text
                        style={[
                          styles.meta,
                          {
                            color: item.capRisk ? palette.danger : palette.warning,
                            fontWeight: '600',
                          },
                        ]}
                      >
                        {t('hr.attendanceWorkbench.card.capDetailLine', {
                          daily: item.capRiskDetail.dailyCombinedHours,
                          monthly: item.capRiskDetail.monthlyOtHours,
                          annual: item.capRiskDetail.annualOtHours,
                          cap: String(item.capRiskDetail.annualCapHours),
                        })}
                      </Text>
                    ) : null}

                    {item.isSelf &&
                    (item.bucket === 'attendance_correction' ||
                      item.bucket === 'pending_overtime') ? (
                      <Body tone="warning">{t('hr.attendanceWorkbench.card.selfBlocked')}</Body>
                    ) : canInline ? (
                      <View style={{ gap: 8 }}>
                        <SecondaryButton
                          label={
                            isReviewOpen
                              ? t('hr.attendanceWorkbench.card.closeReview')
                              : t('hr.attendanceWorkbench.card.reviewAction')
                          }
                          expanded={isReviewOpen}
                          disabled={busy || isReadOnly}
                          onPress={() => {
                            setReviewItemId((cur) => (cur === item.id ? null : item.id));
                            setDecisionNote('');
                          }}
                        />

                        {isReviewOpen ? (
                          <View
                            style={[
                              styles.card,
                              {
                                borderColor: palette.primary,
                                backgroundColor: palette.surface,
                                gap: 8,
                              },
                            ]}
                          >
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('hr.attendanceWorkbench.card.noteLabel')}
                            </Text>
                            <TextInput
                              accessibilityLabel={t('hr.attendanceWorkbench.card.noteLabel')}
                              value={decisionNote}
                              onChangeText={setDecisionNote}
                              maxLength={noteMaxLen}
                              placeholder={t('hr.attendanceWorkbench.card.notePlaceholder')}
                              placeholderTextColor={palette.muted}
                              style={[
                                styles.input,
                                {
                                  borderColor: palette.border,
                                  color: palette.text,
                                  backgroundColor: palette.background,
                                },
                              ]}
                            />

                            <View style={styles.actionsRow}>
                              <View style={{ flex: 1, minWidth: 120 }}>
                                <PrimaryButton
                                  label={
                                    submittingTarget === `approve:${item.id}`
                                      ? t('hr.attendanceWorkbench.card.approving')
                                      : approveLabel
                                  }
                                  busy={submittingTarget === `approve:${item.id}`}
                                  disabled={busy || isReadOnly}
                                  onPress={() => void handleDecideItem(item, 'approve')}
                                />
                              </View>
                              <View style={{ flex: 1, minWidth: 120 }}>
                                <DangerButton
                                  label={
                                    submittingTarget === `reject:${item.id}`
                                      ? t('hr.attendanceWorkbench.card.rejecting')
                                      : t('hr.attendanceWorkbench.card.rejectOneTap')
                                  }
                                  busy={submittingTarget === `reject:${item.id}`}
                                  disabled={busy || isReadOnly}
                                  onPress={() => void handleDecideItem(item, 'reject')}
                                />
                              </View>
                            </View>
                          </View>
                        ) : null}
                      </View>
                    ) : item.bucket !== 'attendance_correction' &&
                      item.bucket !== 'pending_overtime' ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.attendanceWorkbench.card.nonInlineHint')}
                      </Text>
                    ) : null}
                  </View>
                );
              })
            )}
          </View>

          {/* Ly 4 Deterministic Risk Badges & Click-Only Metered Brief */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
            ]}
          >
            <View style={styles.row}>
              <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                {t('hr.attendanceWorkbench.ly.heading')}
              </Text>
              <Badge tone="info" label={t('hr.attendanceWorkbench.ly.zeroCostBadge')} />
            </View>

            <Body tone="muted">{t('hr.attendanceWorkbench.ly.humanApprovalNote')}</Body>

            {aiStatusQuery.data?.aiStopped ? (
              <Badge tone="info" label={t('hr.attendanceWorkbench.ly.aiOffBadge')} />
            ) : aiStatusQuery.data?.aiBudgetSpent ? (
              <Badge tone="warn" label={t('hr.attendanceWorkbench.ly.aiBudgetBadge')} />
            ) : null}

            {activeChecks.length > 0 ? (
              <View style={{ gap: 6 }}>
                {activeChecks.map((check) => (
                  <View
                    key={check.code}
                    style={[
                      styles.card,
                      {
                        borderColor:
                          check.severity === 'block'
                            ? palette.danger
                            : check.severity === 'warn'
                              ? palette.warning
                              : palette.border,
                        backgroundColor: palette.surface,
                        gap: 4,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text
                        style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}
                      >
                        {t(workbenchCheckMessageKey(check.code))}
                      </Text>
                      <Badge
                        tone={workbenchCheckSeverityTone(check.severity)}
                        label={`${t(workbenchCheckSeverityMessageKey(check.severity))} (${check.count})`}
                      />
                    </View>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {locale === 'en' ? check.summaryEn : check.summaryVi}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            <SecondaryButton
              label={
                briefBusy
                  ? t('hr.attendanceWorkbench.ly.briefRunning')
                  : t('hr.attendanceWorkbench.ly.briefButton')
              }
              busy={briefBusy}
              disabled={briefBusy || isReadOnly}
              onPress={() => void handleGenerateLyBrief()}
            />

            {briefError ? (
              <Banner tone="danger">
                <Body tone="danger">{briefError}</Body>
              </Banner>
            ) : null}

            {visibleBrief ? (
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
                ]}
              >
                <View style={styles.actionsRow}>
                  <Badge
                    tone={workbenchAiModeTone(visibleBrief.aiMode)}
                    label={t(workbenchAiModeMessageKey(visibleBrief.aiMode))}
                  />
                  <Badge tone="warn" label={t('hr.attendanceWorkbench.ly.taintedBadge')} />
                </View>

                <Body>{visibleBrief.summary}</Body>

                {visibleBrief.highlights.length > 0 ? (
                  <View style={{ gap: 2 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('hr.attendanceWorkbench.ly.highlightsHeading')}
                    </Text>
                    {visibleBrief.highlights.map((line, idx) => (
                      <Text key={`h:${idx}`} style={[styles.meta, { color: palette.text }]}>
                        {`• ${line}`}
                      </Text>
                    ))}
                  </View>
                ) : null}

                {visibleBrief.nextActions.length > 0 ? (
                  <View style={{ gap: 2 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('hr.attendanceWorkbench.ly.nextActionsHeading')}
                    </Text>
                    {visibleBrief.nextActions.map((line, idx) => (
                      <Text key={`a:${idx}`} style={[styles.meta, { color: palette.text }]}>
                        {`• ${line}`}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}
