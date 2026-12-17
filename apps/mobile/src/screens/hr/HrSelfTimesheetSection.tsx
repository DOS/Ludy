// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR monthly timesheet confirmation & dispute section: decimal-string metrics,
// optimistic expectedSnapshotAt confirmation, HR_TIMESHEET_SNAPSHOT_STALE refresh prompt,
// and dispute submission with optional linked correctionId (issue #9617).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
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
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import {
  confirmHrSelfTimesheet,
  disputeHrSelfTimesheet,
  loadHrAttendanceCorrections,
  loadHrSelfTimesheetGet,
  loadHrSelfTimesheetList,
} from './attendance-ext-actions.ts';
import {
  attendanceExtFailureMessageKey,
  canConfirmTimesheetItem,
  canDisputeTimesheetItem,
  correctionKindMessageKey,
  filterLinkableCorrections,
  formatDecimalDays,
  formatDecimalHours,
  HR_TIMESHEET_DISPUTE_REASON_MAX,
  hrAttendanceCorrectionsQueryKey,
  hrTimesheetDetailQueryKey,
  hrTimesheetListQueryKey,
  hrTimesheetScopeKey,
  isValidUuidString,
  timesheetConfirmBadgeTone,
  timesheetConfirmStatusMessageKey,
  timesheetPeriodBadgeTone,
  timesheetPeriodStatusMessageKey,
  totalTimesheetOtHours,
  type AttendanceExtFailureReason,
  type HrSelfAttendanceCorrectionListResult,
  type HrSelfTimesheetItem,
  type HrSelfTimesheetListResult,
} from './attendance-ext-model.ts';
import type { HrSelfProfile } from './model.ts';

interface HrSelfTimesheetSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  employeeStatus: HrSelfProfile['status'] | null;
  isActive: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  initialPeriodId?: string | null;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
}

export function HrSelfTimesheetSection(props: HrSelfTimesheetSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    employeeStatus,
    isActive,
    isReadOnly,
    headerContent,
    initialPeriodId,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const validInitialPeriodId = isValidUuidString(initialPeriodId)
    ? initialPeriodId.trim().toLowerCase()
    : null;

  const [selectedPeriodId, setSelectedPeriodId] = useState<string | null>(validInitialPeriodId);
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [disputeReason, setDisputeReason] = useState('');
  const [selectedCorrectionId, setSelectedCorrectionId] = useState<string | null>(null);
  const [submittingKind, setSubmittingKind] = useState<'confirm' | 'dispute' | null>(null);
  const [staleSnapshotPrompt, setStaleSnapshotPrompt] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  function isTenantScopeCurrent(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (!userId || bound === null || bound === userId)
    );
  }

  function isScopeActive(expectedScope: string): boolean {
    return mountedRef.current && scopeRef.current === expectedScope && isTenantScopeCurrent();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    inFlightRef.current = false;
    setSelectedPeriodId(null);
    setDisputeOpen(false);
    setDisputeReason('');
    setSelectedCorrectionId(null);
    setSubmittingKind(null);
    setStaleSnapshotPrompt(false);
    setActionError(null);
    setActionSuccess(null);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (validInitialPeriodId) {
      setSelectedPeriodId(validInitialPeriodId);
      setDisputeOpen(false);
      setDisputeReason('');
      setSelectedCorrectionId(null);
      setStaleSnapshotPrompt(false);
      setActionError(null);
      setActionSuccess(null);
    }
  }, [validInitialPeriodId]);

  const listQueryKey = useMemo(
    () => hrTimesheetListQueryKey(serverUrl, orgSlug, userId),
    [serverUrl, orgSlug, userId],
  );

  const listQuery = useQuery<
    HrSelfTimesheetListResult,
    Error & { reason?: AttendanceExtFailureReason }
  >({
    queryKey: listQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfTimesheetList(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { limit: 12 },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive,
    retry: false,
    staleTime: 15_000,
  });

  const listItems = listQuery.data?.items ?? [];
  const listHasInitialPeriod = Boolean(
    validInitialPeriodId &&
      listItems.some((item) => item.period.id.toLowerCase() === validInitialPeriodId),
  );

  const detailQuery = useQuery<
    HrSelfTimesheetItem,
    Error & { reason?: AttendanceExtFailureReason }
  >({
    queryKey: hrTimesheetDetailQueryKey(serverUrl, orgSlug, userId, validInitialPeriodId ?? ''),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfTimesheetGet(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { periodId: validInitialPeriodId },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled:
      !isReadOnly &&
      isActive &&
      Boolean(validInitialPeriodId) &&
      listQuery.isSuccess &&
      !listHasInitialPeriod,
    retry: false,
    staleTime: 15_000,
  });

  const mergedItems = useMemo<HrSelfTimesheetItem[]>(() => {
    if (
      detailQuery.data &&
      !listItems.some(
        (item) => item.period.id.toLowerCase() === detailQuery.data.period.id.toLowerCase(),
      )
    ) {
      return [detailQuery.data, ...listItems];
    }
    return listItems;
  }, [detailQuery.data, listItems]);

  const targetingMissingInitialPeriod = Boolean(
    validInitialPeriodId &&
      selectedPeriodId?.toLowerCase() === validInitialPeriodId &&
      !listHasInitialPeriod,
  );
  const awaitingDeepLinkedPeriod =
    targetingMissingInitialPeriod &&
    !detailQuery.data &&
    (listQuery.isPending || detailQuery.isPending);
  const detailErrorReason =
    targetingMissingInitialPeriod &&
    detailQuery.isError &&
    detailQuery.error.message !== 'stale-session'
      ? (detailQuery.error.reason ?? 'refused')
      : null;

  const selectedItem = useMemo<HrSelfTimesheetItem | null>(() => {
    if (awaitingDeepLinkedPeriod || detailErrorReason !== null) return null;
    if (mergedItems.length === 0) return null;
    if (selectedPeriodId) {
      const found = mergedItems.find(
        (item) => item.period.id.toLowerCase() === selectedPeriodId.toLowerCase(),
      );
      if (found) return found;
    }
    return mergedItems[0] ?? null;
  }, [awaitingDeepLinkedPeriod, detailErrorReason, mergedItems, selectedPeriodId]);

  const selectedMonth = selectedItem?.period.month ?? '';

  const correctionsForDisputeQuery = useQuery<
    HrSelfAttendanceCorrectionListResult,
    Error & { reason?: AttendanceExtFailureReason }
  >({
    queryKey: [
      ...hrAttendanceCorrectionsQueryKey(serverUrl, orgSlug, userId, selectedMonth),
      'dispute',
    ] as const,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrAttendanceCorrections(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { month: selectedMonth, limit: 50 },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && disputeOpen && selectedMonth.length > 0,
    retry: false,
    staleTime: 15_000,
  });

  const listErrorReason = listQuery.isError ? (listQuery.error.reason ?? null) : null;
  const detailNotFound = detailErrorReason === 'not-found';

  const canConfirm = canConfirmTimesheetItem(selectedItem, employeeStatus);
  const canDispute = canDisputeTimesheetItem(selectedItem, employeeStatus);
  const busy = submittingKind !== null;

  function handleMutationFailure(reasonCode: AttendanceExtFailureReason) {
    if (reasonCode === 'kernel-step-up') {
      setNeedsMfaStepUp(true);
      setMfaFeedback(null);
      setActionError(t('stepUp.kernelMfaPrompt'));
      return;
    }
    if (
      reasonCode === 'module-disabled' ||
      reasonCode === 'auth' ||
      reasonCode === 'not-linked' ||
      reasonCode === 'forbidden'
    ) {
      onScopeRevoked?.(reasonCode);
      return;
    }
    if (reasonCode === 'timesheet-snapshot-stale') {
      setStaleSnapshotPrompt(true);
      setActionError(t('hr.timesheet.error.snapshotStale'));
      return;
    }
    setActionError(t(attendanceExtFailureMessageKey(reasonCode)));
    if (reasonCode === 'employee-ended' || reasonCode === 'employee-erased') {
      void qc.invalidateQueries({ queryKey: ['hr', 'profile', serverUrl, orgSlug] });
    } else if (
      reasonCode === 'timesheet-period-not-published' ||
      reasonCode === 'timesheet-already-confirmed' ||
      reasonCode === 'timesheet-already-disputed' ||
      reasonCode === 'timesheet-dispute-pending'
    ) {
      void listQuery.refetch();
      if (validInitialPeriodId && !listHasInitialPeriod) {
        void detailQuery.refetch();
      }
    }
  }

  async function handleConfirm() {
    if (!selectedItem || inFlightRef.current || busy || isReadOnly || !canConfirm) return;
    inFlightRef.current = true;
    setSubmittingKind('confirm');
    setActionError(null);
    setActionSuccess(null);
    setStaleSnapshotPrompt(false);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    const targetMonth = selectedItem.period.month;
    try {
      const outcome = await confirmHrSelfTimesheet(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          confirmationId: selectedItem.confirmation.id,
          expectedSnapshotAt: selectedItem.confirmation.snapshotAt,
        },
      );
      if (outcome.ok && isTenantScopeCurrent()) {
        await qc.invalidateQueries({ queryKey: hrTimesheetScopeKey(serverUrl, orgSlug) });
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason);
        return;
      }
      setDisputeOpen(false);
      setDisputeReason('');
      setSelectedCorrectionId(null);
      setActionSuccess(t('hr.timesheet.success.confirmed', { month: targetMonth }));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmittingKind(null);
    }
  }

  async function handleDisputeSubmit() {
    if (!selectedItem || inFlightRef.current || busy || isReadOnly || !canDispute) return;
    inFlightRef.current = true;
    setSubmittingKind('dispute');
    setActionError(null);
    setActionSuccess(null);
    setStaleSnapshotPrompt(false);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    const targetMonth = selectedItem.period.month;
    try {
      const outcome = await disputeHrSelfTimesheet(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          confirmationId: selectedItem.confirmation.id,
          reason: disputeReason,
          correctionId: selectedCorrectionId,
        },
      );
      if (outcome.ok && isTenantScopeCurrent()) {
        await qc.invalidateQueries({ queryKey: hrTimesheetScopeKey(serverUrl, orgSlug) });
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason);
        return;
      }
      setDisputeOpen(false);
      setDisputeReason('');
      setSelectedCorrectionId(null);
      setActionSuccess(t('hr.timesheet.success.disputed', { month: targetMonth }));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmittingKind(null);
    }
  }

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
      setActionError(null);
      setMfaFeedback(null);
      await qc.invalidateQueries({ queryKey: hrTimesheetScopeKey(serverUrl, orgSlug) });
      await listQuery.refetch();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) setVerifyingMfa(false);
    }
  }

  function handleRefresh() {
    if (isReadOnly) return;
    setStaleSnapshotPrompt(false);
    setActionError(null);
    setActionSuccess(null);
    setMfaFeedback(null);
    void listQuery.refetch();
    if (validInitialPeriodId && !listHasInitialPeriod) {
      void detailQuery.refetch();
    }
  }

  const correctionCandidates = useMemo(
    () => filterLinkableCorrections(correctionsForDisputeQuery.data?.requests ?? []),
    [correctionsForDisputeQuery.data?.requests],
  );

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={
            (listQuery.isFetching && !listQuery.isPending) ||
            (detailQuery.isFetching && !detailQuery.isPending)
          }
          onRefresh={handleRefresh}
        />
      }
    >
      {headerContent}

      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.timesheet.title')}</SectionHeading>
          <Body tone="muted">{t('hr.timesheet.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.attendance.refresh')}
          busy={listQuery.isFetching && !listQuery.isPending}
          disabled={isReadOnly}
          onPress={handleRefresh}
        />
      </View>

      {(listQuery.isPending || awaitingDeepLinkedPeriod) && !isReadOnly ? (
        <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.timesheet.loading')} />
          <Body tone="muted">{t('hr.timesheet.loading')}</Body>
        </View>
      ) : null}

      {listQuery.isError && listQuery.error.message !== 'stale-session' ? (
        <Banner
          tone={
            listErrorReason === 'offline' || listErrorReason === 'kernel-step-up'
              ? 'warn'
              : 'danger'
          }
        >
          <Body
            tone={
              listErrorReason === 'offline' || listErrorReason === 'kernel-step-up'
                ? 'warning'
                : 'danger'
            }
          >
            {t(attendanceExtFailureMessageKey(listErrorReason ?? 'refused'))}
          </Body>
          {listErrorReason === 'kernel-step-up' ? (
            <>
              {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
                onPress={() => void handleVerifyMfa()}
              />
            </>
          ) : (
            <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
          )}
        </Banner>
      ) : null}

      {detailNotFound ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.timesheet.periodNotFound')}</Body>
        </Banner>
      ) : detailErrorReason !== null ? (
        <Banner
          tone={
            detailErrorReason === 'offline' || detailErrorReason === 'kernel-step-up'
              ? 'warn'
              : 'danger'
          }
        >
          <Body
            tone={
              detailErrorReason === 'offline' || detailErrorReason === 'kernel-step-up'
                ? 'warning'
                : 'danger'
            }
          >
            {t(attendanceExtFailureMessageKey(detailErrorReason))}
          </Body>
          {detailErrorReason === 'kernel-step-up' ? (
            <>
              {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
                onPress={() => void handleVerifyMfa()}
              />
            </>
          ) : (
            <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
          )}
        </Banner>
      ) : null}

      {listQuery.isSuccess && !awaitingDeepLinkedPeriod && mergedItems.length === 0 && !detailNotFound && detailErrorReason === null ? (
        <Banner tone="info">
          <Body tone="muted">{t('hr.timesheet.empty')}</Body>
        </Banner>
      ) : null}

      {mergedItems.length > 1 || (mergedItems.length > 0 && (detailNotFound || detailErrorReason !== null)) ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
          contentContainerStyle={styles.actionsRow}
        >
          {mergedItems.map((item) => (
            <ChoiceChip
              key={item.period.id}
              label={t('hr.timesheet.periodLabel', { month: item.period.month })}
              selected={selectedItem?.period.id === item.period.id}
              disabled={busy}
              onPress={() => {
                setSelectedPeriodId(item.period.id);
                setDisputeOpen(false);
                setDisputeReason('');
                setSelectedCorrectionId(null);
                setStaleSnapshotPrompt(false);
                setActionError(null);
                setActionSuccess(null);
              }}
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

      {staleSnapshotPrompt ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.timesheet.error.snapshotStale')}</Body>
          <SecondaryButton
            label={t('hr.timesheet.action.refreshSnapshot')}
            disabled={isReadOnly}
            onPress={handleRefresh}
          />
        </Banner>
      ) : actionError ? (
        <Banner tone={needsMfaStepUp ? 'warn' : 'danger'}>
          <Body tone={needsMfaStepUp ? 'warning' : 'danger'}>{actionError}</Body>
          {needsMfaStepUp && mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          {needsMfaStepUp ? (
            <PrimaryButton
              label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
              busy={verifyingMfa}
              onPress={() => void handleVerifyMfa()}
            />
          ) : null}
        </Banner>
      ) : null}

      {selectedItem ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
          ]}
        >
          <View style={styles.row}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.timesheet.periodLabel', { month: selectedItem.period.month })}
            </Text>
            <View style={styles.actionsRow}>
              <Badge
                tone={timesheetPeriodBadgeTone(selectedItem.period.status)}
                label={t(timesheetPeriodStatusMessageKey(selectedItem.period.status))}
              />
              <Badge
                tone={timesheetConfirmBadgeTone(selectedItem.confirmation.status)}
                label={t(timesheetConfirmStatusMessageKey(selectedItem.confirmation.status))}
              />
            </View>
          </View>

          {selectedItem.period.deadlineAt ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.timesheet.deadline', {
                time: formatDateTimeShort(selectedItem.period.deadlineAt, locale),
              })}
            </Text>
          ) : null}

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.timesheet.snapshotAt', {
              time: formatDateTimeShort(selectedItem.confirmation.snapshotAt, locale),
            })}
          </Text>

          <View style={styles.row}>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.standardDays')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {t('hr.timesheet.daysUnit', {
                  value: formatDecimalDays(selectedItem.confirmation.standardDays, locale),
                })}
              </Text>
            </View>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.workedDays')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {t('hr.timesheet.daysUnit', {
                  value: formatDecimalDays(selectedItem.confirmation.workedDays, locale),
                })}
              </Text>
            </View>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.workedHours')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {t('hr.timesheet.hoursUnit', {
                  value: formatDecimalHours(selectedItem.confirmation.workedHours, locale),
                })}
              </Text>
            </View>
          </View>

          <View style={styles.row}>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.paidLeaveDays')}
              </Text>
              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.timesheet.daysUnit', {
                  value: formatDecimalDays(selectedItem.confirmation.paidLeaveDays, locale),
                })}
              </Text>
            </View>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.unpaidDays')}
              </Text>
              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.timesheet.daysUnit', {
                  value: formatDecimalDays(selectedItem.confirmation.unpaidDays, locale),
                })}
              </Text>
            </View>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.otTotal')}
              </Text>
              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.timesheet.hoursUnit', {
                  value: formatDecimalHours(
                    totalTimesheetOtHours(selectedItem.confirmation),
                    locale,
                  ),
                })}
              </Text>
            </View>
          </View>

          <View style={styles.row}>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.otWeekday')}
              </Text>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.timesheet.hoursUnit', {
                  value: formatDecimalHours(selectedItem.confirmation.otWeekdayHours, locale),
                })}
              </Text>
            </View>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.otWeekend')}
              </Text>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.timesheet.hoursUnit', {
                  value: formatDecimalHours(selectedItem.confirmation.otWeekendHours, locale),
                })}
              </Text>
            </View>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.otHoliday')}
              </Text>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.timesheet.hoursUnit', {
                  value: formatDecimalHours(selectedItem.confirmation.otHolidayHours, locale),
                })}
              </Text>
            </View>
            <View style={{ minWidth: 110 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.timesheet.metrics.nightHours')}
              </Text>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.timesheet.hoursUnit', {
                  value: formatDecimalHours(selectedItem.confirmation.nightHours, locale),
                })}
              </Text>
            </View>
          </View>

          <View style={styles.actionsRow}>
            <Badge
              tone={selectedItem.confirmation.lateCount > 0 ? 'warn' : 'info'}
              label={t('hr.timesheet.metrics.lateCount', {
                count: String(selectedItem.confirmation.lateCount),
              })}
            />
            <Badge
              tone={selectedItem.confirmation.earlyLeaveCount > 0 ? 'warn' : 'info'}
              label={t('hr.timesheet.metrics.earlyLeaveCount', {
                count: String(selectedItem.confirmation.earlyLeaveCount),
              })}
            />
            <Badge
              tone={selectedItem.confirmation.missingCheckoutCount > 0 ? 'danger' : 'info'}
              label={t('hr.timesheet.metrics.missingCheckoutCount', {
                count: String(selectedItem.confirmation.missingCheckoutCount),
              })}
            />
            {selectedItem.confirmation.correctionId ? (
              <Badge tone="info" label={t('hr.timesheet.linkedCorrectionBadge')} />
            ) : null}
          </View>

          {selectedItem.confirmation.confirmedAt ? (
            <Text style={[styles.meta, { color: palette.success }]}>
              {t('hr.timesheet.confirmedAt', {
                time: formatDateTimeShort(selectedItem.confirmation.confirmedAt, locale),
              })}
            </Text>
          ) : null}

          {selectedItem.confirmation.disputedAt ? (
            <Text style={[styles.meta, { color: palette.warning }]}>
              {t('hr.timesheet.disputedAt', {
                time: formatDateTimeShort(selectedItem.confirmation.disputedAt, locale),
              })}
            </Text>
          ) : null}

          {selectedItem.confirmation.disputeReason ? (
            <Text style={[styles.meta, { color: palette.text }]}>
              {t('hr.timesheet.disputeReasonDisplay', {
                reason: selectedItem.confirmation.disputeReason,
              })}
            </Text>
          ) : null}

          {selectedItem.confirmation.resolvedAt ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.timesheet.resolvedAt', {
                time: formatDateTimeShort(selectedItem.confirmation.resolvedAt, locale),
              })}
            </Text>
          ) : null}

          {selectedItem.confirmation.resolutionNote ? (
            <Text style={[styles.meta, { color: palette.text }]}>
              {t('hr.timesheet.resolutionNoteDisplay', {
                note: selectedItem.confirmation.resolutionNote,
              })}
            </Text>
          ) : null}

          {selectedItem.period.status === 'locked' ? (
            <Body tone="muted">{t('hr.timesheet.lockedHint')}</Body>
          ) : null}

          {(canConfirm || canDispute) && !isReadOnly ? (
            <View style={{ gap: 10 }}>
              <View style={styles.actionsRow}>
                {canConfirm ? (
                  <View style={{ flex: 1, minWidth: 150 }}>
                    <PrimaryButton
                      label={
                        submittingKind === 'confirm'
                          ? t('hr.timesheet.action.confirming')
                          : t('hr.timesheet.action.confirm')
                      }
                      busy={submittingKind === 'confirm'}
                      disabled={busy}
                      onPress={() => void handleConfirm()}
                    />
                  </View>
                ) : null}
                {canDispute ? (
                  <SecondaryButton
                    label={
                      disputeOpen
                        ? t('hr.timesheet.action.disputeCancel')
                        : t('hr.timesheet.action.disputeToggle')
                    }
                    expanded={disputeOpen}
                    disabled={busy}
                    onPress={() => setDisputeOpen((prev) => !prev)}
                  />
                ) : null}
              </View>

              {disputeOpen && canDispute ? (
                <View
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.background, gap: 10 },
                  ]}
                >
                  <SectionHeading>{t('hr.timesheet.dispute.heading')}</SectionHeading>

                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.timesheet.dispute.reasonLabel')}
                    </Text>
                    <TextInput
                      accessibilityLabel={t('hr.timesheet.dispute.reasonLabel')}
                      value={disputeReason}
                      onChangeText={setDisputeReason}
                      multiline
                      maxLength={HR_TIMESHEET_DISPUTE_REASON_MAX}
                      placeholder={t('hr.timesheet.dispute.reasonPlaceholder')}
                      placeholderTextColor={palette.muted}
                      style={[
                        styles.input,
                        {
                          minHeight: 76,
                          textAlignVertical: 'top',
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.surface,
                        },
                      ]}
                    />
                  </View>

                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.timesheet.dispute.correctionLabel')}
                    </Text>
                    <View style={styles.actionsRow}>
                      <ChoiceChip
                        label={t('hr.timesheet.dispute.correctionNone')}
                        selected={selectedCorrectionId === null}
                        disabled={busy}
                        onPress={() => setSelectedCorrectionId(null)}
                      />
                      {correctionCandidates.map((corr) => (
                        <ChoiceChip
                          key={corr.id}
                          label={t('hr.timesheet.dispute.correctionOption', {
                            date: formatDateShort(corr.attendanceDate, locale),
                            kind: t(correctionKindMessageKey(corr.kind)),
                          })}
                          selected={selectedCorrectionId === corr.id}
                          disabled={busy}
                          onPress={() => setSelectedCorrectionId(corr.id)}
                        />
                      ))}
                    </View>
                  </View>

                  <DangerButton
                    label={
                      submittingKind === 'dispute'
                        ? t('hr.timesheet.action.disputing')
                        : t('hr.timesheet.action.disputeSubmit')
                    }
                    busy={submittingKind === 'dispute'}
                    disabled={busy}
                    onPress={() => void handleDisputeSubmit()}
                  />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}
