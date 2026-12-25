// SPDX-License-Identifier: AGPL-3.0-only
// Reusable Mobile Team OOO Calendar card for Stage 44 S44-4 (issue #12706):
// Toggleable 2-week / month strip, holiday badges, Who is Out Today, daily coverage % status,
// peer privacy enforcement, inline 1-tap Approve/Reject sheet with coverage delta, batch approve
// clean requests, Ly 4 deterministic risk badges + optional brief (#1210 Vy-only compliant),
// offline 0-RPC guard, minHeight: 48 primitives, and 5-trigger cache purge (gcTime: 0).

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
import { DEFAULT_HR_LOCALIZATION_PACK, type HrLocalizationPack } from './currency.ts';
import {
  HR_LEAVE_CALENDAR_GC_TIME_MS,
  hrTeamLeaveCalendarAiStatusQueryKey,
  hrTeamLeaveCalendarBriefQueryKey,
  hrTeamLeaveCalendarReadQueryKey,
  purgeLeaveCalendarQueriesForTrigger,
  type LeaveCalendarCachePurgeTrigger,
} from './hr-query-cache.ts';
import {
  batchApproveCleanCalendarLeaveEntries,
  cancelOwnCalendarLeaveEntry,
  decideHrCalendarLeaveEntry,
  loadHrTeamLeaveCalendar,
  loadHrTeamLeaveCalendarAiStatus,
  requestHrTeamLeaveCalendarBrief,
} from './leave-calendar-actions.ts';
import {
  buildCalendarWindow,
  coverageRiskBadgeTone,
  coverageRiskLabelKey,
  HR_LEAVE_CALENDAR_NOTE_MAX,
  HR_LEAVE_CALENDAR_VIEW_MODES,
  isManagerCalendarCapability,
  leaveCalendarAiModeMessageKey,
  leaveCalendarAiModeTone,
  leaveCalendarCheckMessageKey,
  leaveCalendarCheckSeverityMessageKey,
  leaveCalendarCheckSeverityTone,
  leaveCalendarFailureMessageKey,
  leaveKindLabelKeyForPack,
  projectCalendarEntryForDisplay,
  selectCleanPendingCalendarEntries,
  shouldBumpCalendarEpochForPurgeTrigger,
  stepCalendarAnchor,
  type HrTeamLeaveCalendarAiStatusResult,
  type HrTeamLeaveCalendarBriefResult,
  type HrTeamLeaveCalendarEntry,
  type HrTeamLeaveCalendarReadResult,
  type HrTeamLeaveCalendarViewMode,
  type LeaveCalendarFailureReason,
} from './leave-calendar-model.ts';
import { formatLeaveDaysLabel, requestStatusBadgeTone, requestStatusMessageKey } from './leave-ot-model.ts';
import { vietnamTodayDate } from './model.ts';
import { hrOpsTodayLeaveWatchesScopeKey } from './ops-pulse-model.ts';

export interface HrTeamLeaveCalendarCardProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  localizationPack?: HrLocalizationPack;
  defaultDepartmentId?: string;
  isActive: boolean;
  isReadOnly: boolean;
  refreshSignal?: number;
  onDecided?: () => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

export function HrTeamLeaveCalendarCard(props: HrTeamLeaveCalendarCardProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    defaultDepartmentId = '',
    isActive,
    isReadOnly,
    refreshSignal = 0,
    onDecided,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [viewMode, setViewMode] = useState<HrTeamLeaveCalendarViewMode>('two_week');
  const [anchorDate, setAnchorDate] = useState(() => vietnamTodayDate());
  const [selectedDepartmentId, setSelectedDepartmentId] = useState(defaultDepartmentId);
  const [selectedWorkLocationId, setSelectedWorkLocationId] = useState('');
  const [includePending, setIncludePending] = useState(true);

  const [reviewEntryId, setReviewEntryId] = useState<string | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [submittingTarget, setSubmittingTarget] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [briefBusy, setBriefBusy] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [briefState, setBriefState] = useState<{
    scopeKey: string;
    data: HrTeamLeaveCalendarBriefResult;
  } | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const epochRef = useRef(0);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const prevScopeRef = useRef(currentScope);
  const defaultDepartmentIdRef = useRef(defaultDepartmentId);
  defaultDepartmentIdRef.current = defaultDepartmentId;
  const lastRefreshSignalRef = useRef(refreshSignal);

  const calendarWindow = useMemo(
    () => buildCalendarWindow(anchorDate, viewMode),
    [anchorDate, viewMode],
  );

  const briefScopeKey = `${currentScope}:${calendarWindow.startOn}:${calendarWindow.endOn}:${selectedDepartmentId}:${selectedWorkLocationId}:${locale}`;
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
    (trigger: LeaveCalendarCachePurgeTrigger) => {
      if (shouldBumpCalendarEpochForPurgeTrigger(trigger)) {
        epochRef.current += 1;
      }
      purgeLeaveCalendarQueriesForTrigger(qc, trigger);
      setReviewEntryId(null);
      setDecisionNote('');
      setBatchConfirmOpen(false);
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
      purgeLeaveCalendarQueriesForTrigger(qc, 'tab-leave');
    };
  }, [qc]);

  useEffect(() => {
    setSelectedDepartmentId(defaultDepartmentId);
  }, [defaultDepartmentId]);

  useEffect(() => {
    if (prevScopeRef.current === currentScope) return;
    prevScopeRef.current = currentScope;
    inFlightRef.current = false;
    setViewMode('two_week');
    setAnchorDate(vietnamTodayDate());
    setSelectedDepartmentId(defaultDepartmentIdRef.current);
    setSelectedWorkLocationId('');
    setIncludePending(true);
    setSubmittingTarget(null);
    setActionSuccess(null);
    setActionError(null);
    purgeWithTrigger('org-switch');
  }, [currentScope, purgeWithTrigger]);

  useEffect(() => {
    if (!isActive) {
      purgeWithTrigger('tab-leave');
    }
  }, [isActive, purgeWithTrigger]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background' || nextState === 'inactive') {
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

  const calendarQueryKey = useMemo(
    () =>
      hrTeamLeaveCalendarReadQueryKey(
        serverUrl,
        orgSlug,
        userId,
        calendarWindow.startOn,
        calendarWindow.endOn,
        calendarWindow.viewMode,
        selectedDepartmentId,
        selectedWorkLocationId,
        includePending,
      ),
    [
      serverUrl,
      orgSlug,
      userId,
      calendarWindow.startOn,
      calendarWindow.endOn,
      calendarWindow.viewMode,
      selectedDepartmentId,
      selectedWorkLocationId,
      includePending,
    ],
  );

  const calendarQuery = useQuery<
    HrTeamLeaveCalendarReadResult,
    Error & { reason?: LeaveCalendarFailureReason }
  >({
    queryKey: calendarQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTeamLeaveCalendar(actionDeps, {
        startOn: calendarWindow.startOn,
        endOn: calendarWindow.endOn,
        viewMode: calendarWindow.viewMode,
        departmentId: selectedDepartmentId || undefined,
        workLocationId: selectedWorkLocationId || undefined,
        includePending,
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
    enabled: !isReadOnly && isActive && isTenantScopeCurrent(),
    retry: false,
    staleTime: 0,
    gcTime: HR_LEAVE_CALENDAR_GC_TIME_MS,
  });

  const data = calendarQuery.data ?? null;
  const resolvedPack: HrLocalizationPack = data?.localizationPack ?? localizationPack;
  const isManagerView = isManagerCalendarCapability(data?.viewerCapability);

  const aiStatusQuery = useQuery<
    HrTeamLeaveCalendarAiStatusResult,
    Error & { reason?: LeaveCalendarFailureReason }
  >({
    queryKey: hrTeamLeaveCalendarAiStatusQueryKey(
      serverUrl,
      orgSlug,
      userId,
      selectedDepartmentId,
      selectedWorkLocationId,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTeamLeaveCalendarAiStatus(actionDeps, {
        departmentId: selectedDepartmentId || undefined,
        workLocationId: selectedWorkLocationId || undefined,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && isManagerView && isTenantScopeCurrent(),
    retry: false,
    staleTime: 0,
    gcTime: HR_LEAVE_CALENDAR_GC_TIME_MS,
  });

  const deterministicChecksQuery = useQuery<
    HrTeamLeaveCalendarBriefResult,
    Error & { reason?: LeaveCalendarFailureReason }
  >({
    queryKey: hrTeamLeaveCalendarBriefQueryKey(
      serverUrl,
      orgSlug,
      userId,
      calendarWindow.startOn,
      calendarWindow.endOn,
      selectedDepartmentId,
      selectedWorkLocationId,
      locale,
      true,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await requestHrTeamLeaveCalendarBrief(actionDeps, {
        startOn: calendarWindow.startOn,
        endOn: calendarWindow.endOn,
        departmentId: selectedDepartmentId || undefined,
        workLocationId: selectedWorkLocationId || undefined,
        lang: locale,
        checksOnly: true,
        withAi: false,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && isManagerView && isTenantScopeCurrent(),
    retry: false,
    staleTime: 0,
    gcTime: HR_LEAVE_CALENDAR_GC_TIME_MS,
  });

  useEffect(() => {
    if (refreshSignal <= 0 || refreshSignal === lastRefreshSignalRef.current) return;
    if (isReadOnly || !isActive) return;
    lastRefreshSignalRef.current = refreshSignal;
    setBriefState(null);
    setBriefError(null);
    void calendarQuery.refetch();
    if (isManagerView) {
      void aiStatusQuery.refetch();
      void deterministicChecksQuery.refetch();
    }
  }, [
    refreshSignal,
    isReadOnly,
    isActive,
    isManagerView,
    calendarQuery.refetch,
    aiStatusQuery.refetch,
    deterministicChecksQuery.refetch,
  ]);

  const displayedEntries = useMemo(() => {
    if (!data) return [];
    return data.entries.map((entry) =>
      projectCalendarEntryForDisplay(entry, data.viewerCapability),
    );
  }, [data]);

  const cleanBatch = useMemo(
    () => (isManagerView ? selectCleanPendingCalendarEntries(displayedEntries) : null),
    [isManagerView, displayedEntries],
  );

  const visibleBrief =
    briefState && briefState.scopeKey === briefScopeKey ? briefState.data : null;
  const activeChecks = deterministicChecksQuery.data?.checks ?? visibleBrief?.checks ?? [];

  const isStaleError =
    calendarQuery.isError && calendarQuery.error.message === 'stale-session';
  const calendarErrorReason =
    calendarQuery.isError && !isStaleError ? (calendarQuery.error.reason ?? 'refused') : null;

  const busy = submittingTarget !== null || briefBusy;

  const handleRefresh = useCallback(() => {
    if (isReadOnly || !isActive) return;
    setActionError(null);
    setActionSuccess(null);
    setBriefState(null);
    setBriefError(null);
    void calendarQuery.refetch();
    if (isManagerView) {
      void aiStatusQuery.refetch();
      void deterministicChecksQuery.refetch();
    }
  }, [
    isReadOnly,
    isActive,
    isManagerView,
    calendarQuery.refetch,
    aiStatusQuery.refetch,
    deterministicChecksQuery.refetch,
  ]);

  const handleDecideEntry = useCallback(
    async (entry: HrTeamLeaveCalendarEntry, decision: 'approve' | 'reject') => {
      if (inFlightRef.current || busy || isReadOnly) return;
      const callEpoch = epochRef.current;
      const callScope = scopeRef.current;
      inFlightRef.current = true;
      setSubmittingTarget(`${decision}:${entry.id}`);
      setActionError(null);
      setActionSuccess(null);
      try {
        const outcome = await decideHrCalendarLeaveEntry(actionDeps, {
          entry,
          decision,
          note: decisionNote,
        });
        if (!mountedRef.current || scopeRef.current !== callScope || epochRef.current !== callEpoch) {
          return;
        }
        if (!outcome.ok) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            onScopeRevoked?.(outcome.reason);
          }
          setActionError(t(leaveCalendarFailureMessageKey(outcome.reason)));
          return;
        }
        setReviewEntryId(null);
        setDecisionNote('');
        setBriefState(null);
        setBriefError(null);
        setActionSuccess(
          decision === 'approve'
            ? t('hr.leaveCalendar.card.approvedSuccess', { name: entry.employeeName })
            : t('hr.leaveCalendar.card.rejectedSuccess', { name: entry.employeeName }),
        );
        void calendarQuery.refetch();
        if (isManagerView) void deterministicChecksQuery.refetch();
        void qc.invalidateQueries({ queryKey: hrOpsTodayLeaveWatchesScopeKey(serverUrl, orgSlug) });
        onDecided?.();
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
      onScopeRevoked,
      calendarQuery.refetch,
      isManagerView,
      deterministicChecksQuery.refetch,
      qc,
      serverUrl,
      orgSlug,
      onDecided,
    ],
  );

  const handleBatchApproveClean = useCallback(async () => {
    if (inFlightRef.current || busy || isReadOnly || !cleanBatch || cleanBatch.cleanItems.length === 0) {
      return;
    }
    const callEpoch = epochRef.current;
    const callScope = scopeRef.current;
    inFlightRef.current = true;
    setSubmittingTarget('batch-clean');
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await batchApproveCleanCalendarLeaveEntries(actionDeps, {
        entries: cleanBatch.cleanItems,
      });
      if (!mountedRef.current || scopeRef.current !== callScope || epochRef.current !== callEpoch) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        setActionError(t(leaveCalendarFailureMessageKey(outcome.reason)));
        return;
      }
      setBatchConfirmOpen(false);
      setBriefState(null);
      setBriefError(null);
      const approvedCount = outcome.value.processedCount;
      const skippedCount = Math.max(0, cleanBatch.cleanItems.length - approvedCount);
      setActionSuccess(
        t('hr.leaveCalendar.card.batchCleanSuccess', {
          approved: String(approvedCount),
          skipped: String(skippedCount),
        }),
      );
      void calendarQuery.refetch();
      if (isManagerView) void deterministicChecksQuery.refetch();
      void qc.invalidateQueries({ queryKey: hrOpsTodayLeaveWatchesScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmittingTarget(null);
    }
  }, [
    busy,
    isReadOnly,
    cleanBatch,
    actionDeps,
    onScopeRevoked,
    calendarQuery.refetch,
    isManagerView,
    deterministicChecksQuery.refetch,
    qc,
    serverUrl,
    orgSlug,
    onDecided,
  ]);

  const handleCancelOwn = useCallback(
    async (entry: HrTeamLeaveCalendarEntry) => {
      if (inFlightRef.current || busy || isReadOnly) return;
      const callEpoch = epochRef.current;
      const callScope = scopeRef.current;
      inFlightRef.current = true;
      setSubmittingTarget(`cancel:${entry.id}`);
      setActionError(null);
      setActionSuccess(null);
      try {
        const outcome = await cancelOwnCalendarLeaveEntry(actionDeps, entry.id);
        if (!mountedRef.current || scopeRef.current !== callScope || epochRef.current !== callEpoch) {
          return;
        }
        if (!outcome.ok) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            onScopeRevoked?.(outcome.reason);
          }
          setActionError(t(leaveCalendarFailureMessageKey(outcome.reason)));
          return;
        }
        setBriefState(null);
        setBriefError(null);
        setActionSuccess(t('hr.leaveCalendar.card.cancelledSuccess'));
        void calendarQuery.refetch();
        if (isManagerView) void deterministicChecksQuery.refetch();
        void qc.invalidateQueries({ queryKey: hrOpsTodayLeaveWatchesScopeKey(serverUrl, orgSlug) });
        onDecided?.();
      } finally {
        if (scopeRef.current === callScope) inFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === callScope) setSubmittingTarget(null);
      }
    },
    [
      busy,
      isReadOnly,
      actionDeps,
      onScopeRevoked,
      calendarQuery.refetch,
      isManagerView,
      deterministicChecksQuery.refetch,
      qc,
      serverUrl,
      orgSlug,
      onDecided,
    ],
  );

  const handleGenerateLyBrief = useCallback(async () => {
    if (briefBusy || isReadOnly || !isManagerView) return;
    const callEpoch = epochRef.current;
    const callScope = scopeRef.current;
    const callBriefScope = briefScopeRef.current;
    setBriefBusy(true);
    setBriefError(null);
    try {
      const outcome = await requestHrTeamLeaveCalendarBrief(actionDeps, {
        startOn: calendarWindow.startOn,
        endOn: calendarWindow.endOn,
        departmentId: selectedDepartmentId || undefined,
        workLocationId: selectedWorkLocationId || undefined,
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
        setBriefError(t(leaveCalendarFailureMessageKey(outcome.reason)));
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
    isManagerView,
    actionDeps,
    calendarWindow.startOn,
    calendarWindow.endOn,
    selectedDepartmentId,
    selectedWorkLocationId,
    locale,
    onScopeRevoked,
  ]);

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.leaveCalendar.card.title')}</SectionHeading>
          <Body tone="muted">
            {isManagerView
              ? t('hr.leaveCalendar.card.subtitleManager')
              : t('hr.leaveCalendar.card.subtitlePeer')}
          </Body>
        </View>
        <SecondaryButton
          label={t('hr.leaveCalendar.card.refresh')}
          disabled={isReadOnly || calendarQuery.isFetching}
          onPress={handleRefresh}
        />
      </View>

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.leaveCalendar.card.offlineBanner')}</Body>
        </Banner>
      ) : null}

      <View style={styles.actionsRow}>
        {HR_LEAVE_CALENDAR_VIEW_MODES.map((mode) => (
          <ChoiceChip
            key={mode}
            label={
              mode === 'two_week'
                ? t('hr.leaveCalendar.card.viewTwoWeek')
                : t('hr.leaveCalendar.card.viewMonth')
            }
            selected={viewMode === mode}
            disabled={isReadOnly || busy}
            onPress={() => setViewMode(mode)}
          />
        ))}
        {isManagerView ? (
          <ChoiceChip
            label={
              includePending
                ? t('hr.leaveCalendar.card.showPending')
                : t('hr.leaveCalendar.card.hidePending')
            }
            selected={includePending}
            disabled={isReadOnly || busy}
            onPress={() => setIncludePending((prev) => !prev)}
          />
        ) : null}
      </View>

      <View style={styles.row}>
        <SecondaryButton
          label="<"
          accessibilityLabel={t('hr.leaveCalendar.card.prevPeriodA11y')}
          disabled={isReadOnly || busy}
          onPress={() => setAnchorDate((prev) => stepCalendarAnchor(prev, viewMode, -1))}
        />
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('hr.leaveCalendar.card.periodRange', {
            start: formatDateShort(calendarWindow.startOn, locale),
            end: formatDateShort(calendarWindow.endOn, locale),
          })}
        </Text>
        <SecondaryButton
          label=">"
          accessibilityLabel={t('hr.leaveCalendar.card.nextPeriodA11y')}
          disabled={isReadOnly || busy}
          onPress={() => setAnchorDate((prev) => stepCalendarAnchor(prev, viewMode, 1))}
        />
      </View>

      {data && data.departments.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
          contentContainerStyle={styles.actionsRow}
        >
          <ChoiceChip
            label={t('hr.leaveCalendar.card.deptAll')}
            selected={selectedDepartmentId === ''}
            disabled={isReadOnly || busy}
            onPress={() => setSelectedDepartmentId('')}
          />
          {data.departments.map((dept) => (
            <ChoiceChip
              key={dept.id}
              label={`${dept.name} (${dept.activeHeadcount})`}
              selected={selectedDepartmentId === dept.id}
              disabled={isReadOnly || busy}
              onPress={() => setSelectedDepartmentId(dept.id)}
            />
          ))}
        </ScrollView>
      ) : null}

      {data && data.workLocations.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
          contentContainerStyle={styles.actionsRow}
        >
          <ChoiceChip
            label={t('hr.leaveCalendar.card.branchAll')}
            selected={selectedWorkLocationId === ''}
            disabled={isReadOnly || busy}
            onPress={() => setSelectedWorkLocationId('')}
          />
          {data.workLocations.map((loc) => (
            <ChoiceChip
              key={loc.id}
              label={loc.name}
              selected={selectedWorkLocationId === loc.id}
              disabled={isReadOnly || busy}
              onPress={() => setSelectedWorkLocationId(loc.id)}
            />
          ))}
        </ScrollView>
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

      {!isReadOnly && calendarQuery.isPending ? (
        <View style={{ paddingVertical: 16, alignItems: 'center', gap: 6 }}>
          <ActivityIndicator accessibilityLabel={t('hr.leaveCalendar.card.loading')} />
          <Body tone="muted">{t('hr.leaveCalendar.card.loading')}</Body>
        </View>
      ) : !isReadOnly && calendarErrorReason ? (
        <Banner tone={calendarErrorReason === 'forbidden' ? 'warn' : 'danger'}>
          <Body tone={calendarErrorReason === 'forbidden' ? 'warning' : 'danger'}>
            {t(leaveCalendarFailureMessageKey(calendarErrorReason))}
          </Body>
          {calendarErrorReason !== 'forbidden' ? (
            <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
          ) : null}
        </Banner>
      ) : data ? (
        <View style={{ gap: 12 }}>
          {/* Who is Out Today */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
            ]}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.leaveCalendar.card.outTodayHeading', {
                count: String(data.whoIsOutToday.length),
              })}
            </Text>
            {data.whoIsOutToday.length === 0 ? (
              <Body tone="muted">{t('hr.leaveCalendar.card.outTodayEmpty')}</Body>
            ) : (
              data.whoIsOutToday.map((item) => {
                const sourceLabel =
                  item.source === 'trip'
                    ? t('hr.leaveCalendar.card.sourceTrip')
                    : t('hr.leaveCalendar.card.sourceLeave');
                const line =
                  item.startOn === item.endOn
                    ? t('hr.leaveCalendar.card.outTodaySingle', {
                        name: item.employeeName,
                        source: sourceLabel,
                        date: formatDateShort(item.startOn, locale),
                      })
                    : t('hr.leaveCalendar.card.outTodayRow', {
                        name: item.employeeName,
                        source: sourceLabel,
                        start: formatDateShort(item.startOn, locale),
                        end: formatDateShort(item.endOn, locale),
                      });
                return (
                  <Text
                    key={`${item.source}:${item.requestId}`}
                    style={[styles.meta, { color: palette.text }]}
                  >
                    {`• ${line}`}
                  </Text>
                );
              })
            )}
          </View>

          {/* Next 14 Days Coverage & Holiday Strip */}
          {data.next14DaysStrip.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.leaveCalendar.card.stripHeading')}
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={{ flexGrow: 0 }}
                contentContainerStyle={styles.actionsRow}
              >
                {data.next14DaysStrip.map((day) => {
                  const borderColor =
                    day.riskLevel === 'risk'
                      ? palette.danger
                      : day.riskLevel === 'watch'
                        ? palette.warning
                        : palette.border;
                  return (
                    <View
                      key={day.date}
                      style={[
                        styles.card,
                        {
                          minWidth: 138,
                          padding: 10,
                          gap: 4,
                          borderColor,
                          backgroundColor: palette.background,
                        },
                      ]}
                    >
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                        {formatDateShort(day.date, locale)}
                      </Text>
                      <Badge
                        tone={coverageRiskBadgeTone(day.riskLevel)}
                        label={t(coverageRiskLabelKey(day.riskLevel))}
                      />
                      {day.isHoliday ? (
                        <Badge tone="success" label={t('hr.leaveCalendar.card.holidayBadge')} />
                      ) : null}
                      {day.isCompensatoryWorkday ? (
                        <Badge tone="warn" label={t('hr.leaveCalendar.card.compWorkdayBadge')} />
                      ) : null}
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.leaveCalendar.card.stripCoverage', {
                          pct: String(day.coveragePct),
                        })}
                      </Text>
                      {isManagerView && day.projectedCoveragePct < day.coveragePct ? (
                        <Text style={[styles.meta, { color: palette.warning }]}>
                          {t('hr.leaveCalendar.card.stripProjected', {
                            pct: String(day.projectedCoveragePct),
                          })}
                        </Text>
                      ) : null}
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.leaveCalendar.card.stripCounts', {
                          approved: String(day.approvedCount),
                          pending: String(day.pendingCount),
                        })}
                      </Text>
                    </View>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}

          {/* Holidays in Window */}
          {data.holidays.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('hr.leaveCalendar.card.holidaysHeading', {
                  count: String(data.holidays.length),
                })}
              </Text>
              <View style={styles.actionsRow}>
                {data.holidays.map((holiday) => (
                  <Badge
                    key={`${holiday.date}:${holiday.kind}`}
                    tone={holiday.kind === 'holiday' ? 'success' : 'warn'}
                    label={`${formatDateShort(holiday.date, locale)} · ${holiday.name}`}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {/* Batch Approve Clean Requests (Manager / HR only) */}
          {isManagerView && cleanBatch && cleanBatch.cleanItems.length > 0 ? (
            <View style={{ gap: 8 }}>
              {!batchConfirmOpen ? (
                <PrimaryButton
                  label={t('hr.leaveCalendar.card.batchCleanBtn', {
                    count: String(cleanBatch.cleanItems.length),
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
                    {t('hr.leaveCalendar.card.batchCleanConfirmTitle', {
                      count: String(cleanBatch.cleanItems.length),
                    })}
                  </Text>
                  <Body tone="muted">{t('hr.leaveCalendar.card.batchCleanConfirmBody')}</Body>
                  <View style={styles.actionsRow}>
                    <View style={{ flex: 1, minWidth: 140 }}>
                      <PrimaryButton
                        label={
                          submittingTarget === 'batch-clean'
                            ? t('hr.leaveCalendar.card.batchCleanWorking')
                            : t('hr.leaveCalendar.card.batchCleanConfirmBtn', {
                                count: String(cleanBatch.cleanItems.length),
                              })
                        }
                        busy={submittingTarget === 'batch-clean'}
                        disabled={busy || isReadOnly}
                        onPress={() => void handleBatchApproveClean()}
                      />
                    </View>
                    <SecondaryButton
                      label={t('hr.leaveCalendar.card.batchCleanCancel')}
                      disabled={busy}
                      onPress={() => setBatchConfirmOpen(false)}
                    />
                  </View>
                </View>
              )}
            </View>
          ) : null}

          {/* Schedule Entries */}
          <View style={{ gap: 8 }}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.leaveCalendar.card.entriesHeading', {
                count: String(displayedEntries.length),
              })}
            </Text>

            {displayedEntries.length === 0 ? (
              <Body tone="muted">{t('hr.leaveCalendar.card.entriesEmpty')}</Body>
            ) : (
              displayedEntries.map((entry) => {
                const isReviewOpen = reviewEntryId === entry.id;
                const dateText =
                  entry.startOn === entry.endOn
                    ? formatDateShort(entry.startOn, locale)
                    : `${formatDateShort(entry.startOn, locale)} -> ${formatDateShort(entry.endOn, locale)}`;
                const sourceLabel =
                  entry.source === 'trip'
                    ? t('hr.leaveCalendar.card.sourceTrip')
                    : t('hr.leaveCalendar.card.sourceLeave');

                return (
                  <View
                    key={`${entry.source}:${entry.id}`}
                    style={[
                      styles.card,
                      {
                        borderColor:
                          entry.status === 'approved' ? palette.border : palette.warning,
                        backgroundColor: palette.background,
                        gap: 6,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {entry.employeeName}
                      </Text>
                      <Badge
                        tone={requestStatusBadgeTone(entry.status)}
                        label={t(requestStatusMessageKey(entry.status))}
                      />
                    </View>

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {[
                        entry.departmentName,
                        dateText,
                        `${formatLeaveDaysLabel(entry.days, locale)}d`,
                      ]
                        .filter((part): part is string => Boolean(part))
                        .join(' · ')}
                    </Text>

                    <View style={styles.actionsRow}>
                      <Badge
                        tone={entry.source === 'trip' ? 'info' : 'warn'}
                        label={sourceLabel}
                      />
                      {entry.isSelf ? (
                        <Badge tone="info" label={t('hr.leaveCalendar.card.selfBadge')} />
                      ) : null}
                      {isManagerView && entry.kind ? (
                        <Badge
                          tone={entry.kind === 'unpaid_leave' ? 'warn' : 'success'}
                          label={t(leaveKindLabelKeyForPack(entry.kind, resolvedPack))}
                        />
                      ) : null}
                    </View>

                    {isManagerView && entry.reason ? (
                      <Text style={[styles.meta, { color: palette.text }]}>{entry.reason}</Text>
                    ) : null}

                    {isManagerView &&
                    entry.coverageBeforePct !== null &&
                    entry.coverageAfterPct !== null ? (
                      <Text
                        style={[
                          styles.meta,
                          {
                            color:
                              entry.coverageAfterPct < 70 ? palette.danger : palette.muted,
                            fontWeight: '600',
                          },
                        ]}
                      >
                        {t('hr.leaveCalendar.card.coverageDelta', {
                          before: String(entry.coverageBeforePct),
                          after: String(entry.coverageAfterPct),
                        })}
                      </Text>
                    ) : null}

                    {isManagerView && entry.teammateOverlaps.length > 0 ? (
                      <Text style={[styles.meta, { color: palette.warning }]}>
                        {t('hr.leaveCalendar.card.overlapCount', {
                          count: String(entry.teammateOverlaps.length),
                        })}
                      </Text>
                    ) : null}

                    {entry.isSelf && entry.canCancel ? (
                      <DangerButton
                        label={
                          submittingTarget === `cancel:${entry.id}`
                            ? t('hr.leaveCalendar.card.cancelling')
                            : t('hr.leaveCalendar.card.cancelOwn')
                        }
                        busy={submittingTarget === `cancel:${entry.id}`}
                        disabled={busy || isReadOnly}
                        onPress={() => void handleCancelOwn(entry)}
                      />
                    ) : null}

                    {isManagerView && entry.isSelfBlocked ? (
                      <Body tone="warning">{t('hr.leaveCalendar.card.selfBlocked')}</Body>
                    ) : null}

                    {isManagerView && entry.canAct && !entry.isSelfBlocked ? (
                      <View style={{ gap: 8 }}>
                        <SecondaryButton
                          label={
                            isReviewOpen
                              ? t('hr.leaveCalendar.card.closeReview')
                              : t('hr.leaveCalendar.card.reviewAction')
                          }
                          expanded={isReviewOpen}
                          disabled={busy || isReadOnly}
                          onPress={() => {
                            setReviewEntryId((cur) => (cur === entry.id ? null : entry.id));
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
                            {entry.coverageBeforePct !== null &&
                            entry.coverageAfterPct !== null ? (
                              <Badge
                                tone={entry.coverageAfterPct < 70 ? 'danger' : 'info'}
                                label={t('hr.leaveCalendar.card.coverageDelta', {
                                  before: String(entry.coverageBeforePct),
                                  after: String(entry.coverageAfterPct),
                                })}
                              />
                            ) : null}

                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('hr.leaveCalendar.card.noteLabel')}
                            </Text>
                            <TextInput
                              accessibilityLabel={t('hr.leaveCalendar.card.noteLabel')}
                              value={decisionNote}
                              onChangeText={setDecisionNote}
                              maxLength={HR_LEAVE_CALENDAR_NOTE_MAX}
                              placeholder={t('hr.leaveCalendar.card.notePlaceholder')}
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
                              {entry.canApprove ? (
                                <View style={{ flex: 1, minWidth: 120 }}>
                                  <PrimaryButton
                                    label={
                                      submittingTarget === `approve:${entry.id}`
                                        ? t('hr.leaveCalendar.card.approving')
                                        : t('hr.leaveCalendar.card.approveOneTap')
                                    }
                                    busy={submittingTarget === `approve:${entry.id}`}
                                    disabled={busy || isReadOnly}
                                    onPress={() => void handleDecideEntry(entry, 'approve')}
                                  />
                                </View>
                              ) : null}
                              {entry.canReject ? (
                                <View style={{ flex: 1, minWidth: 120 }}>
                                  <DangerButton
                                    label={
                                      submittingTarget === `reject:${entry.id}`
                                        ? t('hr.leaveCalendar.card.rejecting')
                                        : t('hr.leaveCalendar.card.rejectOneTap')
                                    }
                                    busy={submittingTarget === `reject:${entry.id}`}
                                    disabled={busy || isReadOnly}
                                    onPress={() => void handleDecideEntry(entry, 'reject')}
                                  />
                                </View>
                              ) : null}
                            </View>
                          </View>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })
            )}
          </View>

          {/* Ly 4 Deterministic Risk Badges & Optional User-Triggered Brief (Manager / HR only) */}
          {isManagerView ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {t('hr.leaveCalendar.ly.heading')}
                </Text>
                <Badge tone="info" label={t('hr.leaveCalendar.ly.zeroCostBadge')} />
              </View>

              <Body tone="muted">{t('hr.leaveCalendar.ly.humanApprovalNote')}</Body>

              {aiStatusQuery.data?.aiStopped ? (
                <Badge tone="info" label={t('hr.leaveCalendar.ly.aiOffBadge')} />
              ) : aiStatusQuery.data?.aiBudgetSpent ? (
                <Badge tone="warn" label={t('hr.leaveCalendar.ly.aiBudgetBadge')} />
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
                        <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                          {t(leaveCalendarCheckMessageKey(check.code))}
                        </Text>
                        <Badge
                          tone={leaveCalendarCheckSeverityTone(check.severity)}
                          label={`${t(leaveCalendarCheckSeverityMessageKey(check.severity))} (${check.count})`}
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
                    ? t('hr.leaveCalendar.ly.briefRunning')
                    : t('hr.leaveCalendar.ly.briefButton')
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
                      tone={leaveCalendarAiModeTone(visibleBrief.aiMode)}
                      label={t(leaveCalendarAiModeMessageKey(visibleBrief.aiMode))}
                    />
                    <Badge tone="warn" label={t('hr.leaveCalendar.ly.taintedBadge')} />
                  </View>

                  <Body>{visibleBrief.summary}</Body>

                  {visibleBrief.highlights.length > 0 ? (
                    <View style={{ gap: 2 }}>
                      <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                        {t('hr.leaveCalendar.ly.highlightsHeading')}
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
                        {t('hr.leaveCalendar.ly.nextActionsHeading')}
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
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
