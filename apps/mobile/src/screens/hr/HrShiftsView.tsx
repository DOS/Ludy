// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR weekly shift roster, open shift claiming (Art. 109 rest guard), and 1-step shift swaps view (issue #9618).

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
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { HrSelfProfile } from './model.ts';
import {
  cancelHrSelfOpenClaim,
  cancelHrSelfShiftSwap,
  loadHrSelfOpenSlots,
  loadHrSelfShiftsWeek,
  submitHrSelfOpenClaim,
  submitHrSelfShiftSwap,
  type HrShiftsActionOutcome,
} from './shifts-actions.ts';
import {
  canCancelOpenClaim,
  canCancelShiftSwap,
  canClaimOpenSlot,
  currentVietnamWeekStart,
  filterEligibleSwapPeers,
  filterPublishedAssignments,
  formatShiftTimeRange,
  hasActivePendingSwapForAssignment,
  HR_SHIFT_OPEN_NOTE_MAX,
  HR_SHIFT_SWAP_REASON_MAX,
  hrShiftOpenSlotsQueryKey,
  hrShiftOpenSlotsScopeKey,
  hrShiftsQueryKey,
  hrShiftsScopeKey,
  MAX_WEEK_START,
  MIN_WEEK_START,
  openClaimStatusBadgeTone,
  openClaimStatusMessageKey,
  openSlotIneligibleMessageKey,
  openSlotIneligibleTone,
  openSlotStatusBadgeTone,
  openSlotStatusMessageKey,
  shiftsFailureMessageKey,
  stepWeekStart,
  swapStatusBadgeTone,
  swapStatusMessageKey,
  weekdayIndexFromDate,
  weekdayMessageKey,
  weekEndDate,
  type HrSelfShiftOpenSlotListResult,
  type HrSelfShiftOpenSlotView,
  type HrSelfShiftsResult,
  type HrShiftAssignmentView,
  type ShiftsFailureReason,
} from './shifts-model.ts';

interface HrShiftsViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  employeeStatus: HrSelfProfile['status'] | null;
  isActiveTab: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
}

type ShiftsSectionMode = 'roster' | 'openSlots' | 'swaps';

const STALE_CONFLICT_REASONS: ReadonlySet<ShiftsFailureReason> = new Set([
  'slot-not-open',
  'claim-ineligible',
  'claim-duplicate',
  'claim-not-pending',
  'template-archived',
  'duplicate-pending-swap',
  'swap-not-pending',
  'not-found',
]);

export function HrShiftsView(props: HrShiftsViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    employeeStatus,
    isActiveTab,
    isReadOnly,
    headerContent,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [section, setSection] = useState<ShiftsSectionMode>('roster');
  const [weekStart, setWeekStart] = useState<string>(() => currentVietnamWeekStart());
  const [claimNotes, setClaimNotes] = useState<Record<string, string>>({});
  const [selectedAssignmentId, setSelectedAssignmentId] = useState<string | null>(null);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const [swapReason, setSwapReason] = useState('');

  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [openActionError, setOpenActionError] = useState<string | null>(null);
  const [openActionSuccess, setOpenActionSuccess] = useState<string | null>(null);
  const [swapActionError, setSwapActionError] = useState<string | null>(null);
  const [swapActionSuccess, setSwapActionSuccess] = useState<string | null>(null);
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
      !cur.readOnly &&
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
    setSection('roster');
    setWeekStart(currentVietnamWeekStart());
    setClaimNotes({});
    setSelectedAssignmentId(null);
    setSelectedPeerId(null);
    setSwapReason('');
    setBusyActionKey(null);
    setOpenActionError(null);
    setOpenActionSuccess(null);
    setSwapActionError(null);
    setSwapActionSuccess(null);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
  }, [serverUrl, orgSlug, userId]);

  const actionDeps = useMemo(
    () => ({
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    }),
    [client, isReadOnly],
  );

  async function runScopedQuery<T>(
    signal: AbortSignal,
    runner: () => Promise<HrShiftsActionOutcome<T>>,
  ): Promise<T> {
    const outcome = await runner();
    if (signal.aborted || !isTenantScopeCurrent()) {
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
      throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
    }
    return outcome.value;
  }

  const isEnded = employeeStatus === 'ended';
  const queriesEnabled = !isReadOnly && isActiveTab;

  const shiftsQuery = useQuery<HrSelfShiftsResult, Error & { reason?: ShiftsFailureReason }>({
    queryKey: hrShiftsQueryKey(serverUrl, orgSlug, userId, weekStart),
    queryFn: ({ signal }) => runScopedQuery(signal, () => loadHrSelfShiftsWeek(actionDeps, { weekStart })),
    enabled: queriesEnabled,
    retry: false,
    staleTime: 15_000,
  });

  const openSlotsQuery = useQuery<
    HrSelfShiftOpenSlotListResult,
    Error & { reason?: ShiftsFailureReason }
  >({
    queryKey: hrShiftOpenSlotsQueryKey(serverUrl, orgSlug, userId, weekStart),
    queryFn: ({ signal }) => runScopedQuery(signal, () => loadHrSelfOpenSlots(actionDeps, { weekStart })),
    enabled: queriesEnabled && !isEnded && section === 'openSlots',
    retry: false,
    staleTime: 15_000,
  });

  const shiftsData = shiftsQuery.data ?? null;
  const selfEmployeeId = shiftsData?.employeeId ?? null;
  const publishedAssignments = useMemo(
    () => filterPublishedAssignments(shiftsData?.assignments ?? []),
    [shiftsData?.assignments],
  );
  const eligiblePeers = useMemo(
    () => filterEligibleSwapPeers(shiftsData?.peerCandidates ?? [], selfEmployeeId),
    [shiftsData?.peerCandidates, selfEmployeeId],
  );
  const swaps = shiftsData?.swaps ?? [];
  const openSlots = openSlotsQuery.data?.slots ?? [];

  useEffect(() => {
    if (
      selectedAssignmentId !== null &&
      (!publishedAssignments.some((item) => item.id === selectedAssignmentId) ||
        hasActivePendingSwapForAssignment(swaps, selectedAssignmentId))
    ) {
      setSelectedAssignmentId(null);
    }
  }, [publishedAssignments, selectedAssignmentId, swaps]);

  useEffect(() => {
    if (
      selectedPeerId !== null &&
      !eligiblePeers.some((peer) => peer.id === selectedPeerId)
    ) {
      setSelectedPeerId(null);
    }
  }, [eligiblePeers, selectedPeerId]);

  const queryErrors = [
    shiftsQuery.isError ? shiftsQuery.error : null,
    section === 'openSlots' && !isEnded && openSlotsQuery.isError ? openSlotsQuery.error : null,
  ].filter(
    (err): err is Error & { reason?: ShiftsFailureReason } =>
      err !== null && err.message !== 'stale-session',
  );

  const queryMfaRequired = queryErrors.some((err) => err.reason === 'kernel-step-up');
  const firstNonMfaQueryError = queryErrors.find((err) => err.reason !== 'kernel-step-up') ?? null;

  const busy = busyActionKey !== null;
  const thisWeekStart = currentVietnamWeekStart();
  const displayWeekStart = shiftsData?.weekStart ?? weekStart;
  const displayWeekEnd = shiftsData?.weekEnd ?? weekEndDate(weekStart);

  async function invalidateShiftQueries(includeOpenSlots: boolean) {
    if (includeOpenSlots) {
      await Promise.all([
        qc.invalidateQueries({ queryKey: hrShiftOpenSlotsScopeKey(serverUrl, orgSlug) }),
        qc.invalidateQueries({ queryKey: hrShiftsScopeKey(serverUrl, orgSlug) }),
      ]);
      return;
    }
    await qc.invalidateQueries({ queryKey: hrShiftsScopeKey(serverUrl, orgSlug) });
  }

  function handleMutationFailure(reason: ShiftsFailureReason, target: 'open' | 'swap') {
    if (reason === 'kernel-step-up') {
      setNeedsMfaStepUp(true);
      setMfaFeedback(null);
      const msg = t('stepUp.kernelMfaPrompt');
      if (target === 'open') setOpenActionError(msg);
      else setSwapActionError(msg);
      return;
    }
    if (reason === 'module-disabled' || reason === 'auth' || reason === 'not-linked') {
      onScopeRevoked?.(reason);
      return;
    }
    if (STALE_CONFLICT_REASONS.has(reason) && isTenantScopeCurrent()) {
      void invalidateShiftQueries(target === 'open');
    }
    const msg = t(shiftsFailureMessageKey(reason, { isMutation: true }));
    if (target === 'open') setOpenActionError(msg);
    else setSwapActionError(msg);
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
      setOpenActionError(null);
      setSwapActionError(null);
      setMfaFeedback(null);
      await invalidateShiftQueries(true);
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) setVerifyingMfa(false);
    }
  }

  function handleRefresh() {
    if (isReadOnly) return;
    setOpenActionError(null);
    setOpenActionSuccess(null);
    setSwapActionError(null);
    setSwapActionSuccess(null);
    setMfaFeedback(null);
    void shiftsQuery.refetch();
    if (section === 'openSlots' && !isEnded) {
      void openSlotsQuery.refetch();
    }
  }

  function handleChangeWeek(nextWeekStart: string) {
    if (nextWeekStart === weekStart) return;
    setWeekStart(nextWeekStart);
    setClaimNotes({});
    setOpenActionError(null);
    setOpenActionSuccess(null);
    setSwapActionError(null);
    setSwapActionSuccess(null);
  }

  function handleStartSwapFromAssignment(assignment: HrShiftAssignmentView) {
    setSelectedAssignmentId(assignment.id);
    setSwapActionError(null);
    setSwapActionSuccess(null);
    setSection('swaps');
  }

  async function handleSubmitOpenClaim(slot: HrSelfShiftOpenSlotView) {
    if (inFlightRef.current || busy || isReadOnly || !canClaimOpenSlot(slot, employeeStatus)) return;
    inFlightRef.current = true;
    setBusyActionKey(`claim:${slot.id}`);
    setOpenActionError(null);
    setOpenActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await submitHrSelfOpenClaim(actionDeps, {
        openSlotId: slot.id,
        note: claimNotes[slot.id] ?? null,
      });
      if (outcome.ok && isTenantScopeCurrent()) {
        await invalidateShiftQueries(true);
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason, 'open');
        return;
      }
      setClaimNotes((prev) => {
        if (!(slot.id in prev)) return prev;
        const next = { ...prev };
        delete next[slot.id];
        return next;
      });
      setOpenActionSuccess(t('hr.shifts.open.claimedSuccess'));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setBusyActionKey(null);
    }
  }

  async function handleCancelOpenClaim(claimId: string) {
    if (inFlightRef.current || busy || isReadOnly) return;
    inFlightRef.current = true;
    setBusyActionKey(`cancel-claim:${claimId}`);
    setOpenActionError(null);
    setOpenActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await cancelHrSelfOpenClaim(actionDeps, claimId);
      if (outcome.ok && isTenantScopeCurrent()) {
        await invalidateShiftQueries(true);
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason, 'open');
        return;
      }
      setOpenActionSuccess(t('hr.shifts.open.cancelledSuccess'));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setBusyActionKey(null);
    }
  }

  async function handleSubmitSwap() {
    if (inFlightRef.current || busy || isReadOnly || isEnded) return;
    inFlightRef.current = true;
    setBusyActionKey('swap-submit');
    setSwapActionError(null);
    setSwapActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await submitHrSelfShiftSwap(actionDeps, {
        requesterAssignmentId: selectedAssignmentId ?? '',
        targetEmployeeId: selectedPeerId ?? '',
        selfEmployeeId,
        reason: swapReason,
      });
      if (outcome.ok && isTenantScopeCurrent()) {
        await invalidateShiftQueries(false);
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason, 'swap');
        return;
      }
      setSwapReason('');
      setSelectedAssignmentId(null);
      setSelectedPeerId(null);
      setSwapActionSuccess(t('hr.shifts.swap.submittedSuccess'));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setBusyActionKey(null);
    }
  }

  async function handleCancelSwap(swapId: string) {
    if (inFlightRef.current || busy || isReadOnly) return;
    inFlightRef.current = true;
    setBusyActionKey(`cancel-swap:${swapId}`);
    setSwapActionError(null);
    setSwapActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await cancelHrSelfShiftSwap(actionDeps, swapId);
      if (outcome.ok && isTenantScopeCurrent()) {
        await invalidateShiftQueries(false);
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason, 'swap');
        return;
      }
      setSwapActionSuccess(t('hr.shifts.swap.cancelledSuccess'));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setBusyActionKey(null);
    }
  }

  function formatDateWithWeekday(isoDate: string): string {
    const dow = weekdayIndexFromDate(isoDate);
    const shortDate = formatDateShort(isoDate, locale);
    return dow === null ? shortDate : `${t(weekdayMessageKey(dow))}, ${shortDate}`;
  }

  const isFetchingAny =
    (shiftsQuery.isFetching && !shiftsQuery.isPending) ||
    (section === 'openSlots' && !isEnded && openSlotsQuery.isFetching && !openSlotsQuery.isPending);

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl refreshing={isFetchingAny} onRefresh={handleRefresh} />
      }
    >
      {headerContent}

      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.shifts.title')}</SectionHeading>
          <Body tone="muted">{t('hr.shifts.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.shifts.refresh')}
          busy={isFetchingAny}
          disabled={isReadOnly}
          onPress={handleRefresh}
        />
      </View>

      {isEnded ? (
        <Banner tone="info">
          <Body tone="muted">{t('hr.shifts.employeeEnded')}</Body>
        </Banner>
      ) : null}

      {queryMfaRequired || needsMfaStepUp ? (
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

      {firstNonMfaQueryError ? (
        <Banner
          tone={
            firstNonMfaQueryError.reason === 'employee-ended'
              ? 'info'
              : firstNonMfaQueryError.reason === 'offline'
                ? 'warn'
                : 'danger'
          }
        >
          <Body
            tone={
              firstNonMfaQueryError.reason === 'employee-ended'
                ? 'muted'
                : firstNonMfaQueryError.reason === 'offline'
                  ? 'warning'
                  : 'danger'
            }
          >
            {t(shiftsFailureMessageKey(firstNonMfaQueryError.reason ?? 'refused'))}
          </Body>
          {firstNonMfaQueryError.reason !== 'employee-ended' ? (
            <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
          ) : null}
        </Banner>
      ) : null}

      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <View style={styles.row}>
          <SecondaryButton
            label="<"
            accessibilityLabel={t('hr.shifts.prevWeekA11y')}
            disabled={isReadOnly || weekStart <= MIN_WEEK_START}
            onPress={() => handleChangeWeek(stepWeekStart(weekStart, -1))}
          />
          <Text style={[styles.cardTitle, { color: palette.text, flex: 1, textAlign: 'center' }]}>
            {t('hr.shifts.weekRange', {
              start: formatDateShort(displayWeekStart, locale),
              end: formatDateShort(displayWeekEnd, locale),
            })}
          </Text>
          <SecondaryButton
            label=">"
            accessibilityLabel={t('hr.shifts.nextWeekA11y')}
            disabled={isReadOnly || weekStart >= MAX_WEEK_START}
            onPress={() => handleChangeWeek(stepWeekStart(weekStart, 1))}
          />
        </View>
        {weekStart !== thisWeekStart ? (
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={t('hr.shifts.thisWeek')}
              disabled={isReadOnly}
              onPress={() => handleChangeWeek(thisWeekStart)}
            />
          </View>
        ) : null}
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        style={{ flexGrow: 0 }}
        contentContainerStyle={styles.actionsRow}
      >
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.shifts.section.roster')}
          selected={section === 'roster'}
          onPress={() => setSection('roster')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.shifts.section.openSlots')}
          selected={section === 'openSlots'}
          onPress={() => setSection('openSlots')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.shifts.section.swaps')}
          selected={section === 'swaps'}
          onPress={() => setSection('swaps')}
        />
      </ScrollView>

      {section === 'roster' ? (
        <View style={{ gap: 12 }}>
          <SectionHeading>
            {t('hr.shifts.roster.heading', { count: String(publishedAssignments.length) })}
          </SectionHeading>

          {shiftsQuery.isPending && !isReadOnly ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 6 }}>
              <ActivityIndicator accessibilityLabel={t('hr.shifts.loading')} />
              <Body tone="muted">{t('hr.shifts.loading')}</Body>
            </View>
          ) : publishedAssignments.length === 0 ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <Body tone="muted">{t('hr.shifts.roster.empty')}</Body>
            </View>
          ) : (
            publishedAssignments.map((assignment) => {
              const hasPendingSwap = hasActivePendingSwapForAssignment(swaps, assignment.id);
              const shiftLabel = `${assignment.shiftName} (${assignment.shiftCode})`;
              const timeWindow = formatShiftTimeRange(
                assignment.startMinute,
                assignment.endMinute,
                assignment.crossesMidnight,
              );
              return (
                <View
                  key={assignment.id}
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {formatDateWithWeekday(assignment.workDate)}
                    </Text>
                    <Badge tone="success" label={t('hr.shifts.roster.publishedBadge')} />
                  </View>

                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {shiftLabel}
                  </Text>

                  <View style={styles.actionsRow}>
                    <Badge tone="info" label={timeWindow} />
                    {assignment.crossesMidnight ? (
                      <Badge tone="warn" label={t('hr.shifts.roster.overnight')} />
                    ) : null}
                  </View>

                  {assignment.departmentName ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {assignment.departmentName}
                    </Text>
                  ) : null}

                  {assignment.breakMinutes > 0 ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.shifts.roster.breakMinutes', {
                        minutes: String(assignment.breakMinutes),
                      })}
                    </Text>
                  ) : null}

                  {assignment.graceLateMinutes > 0 || assignment.graceEarlyMinutes > 0 ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.shifts.roster.graceMinutes', {
                        late: String(assignment.graceLateMinutes),
                        early: String(assignment.graceEarlyMinutes),
                      })}
                    </Text>
                  ) : null}

                  {assignment.note ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.shifts.roster.note', { note: assignment.note })}
                    </Text>
                  ) : null}

                  {!isEnded && !isReadOnly && eligiblePeers.length > 0 && !hasPendingSwap ? (
                    <View style={styles.actionsRow}>
                      <SecondaryButton
                        label={t('hr.shifts.roster.requestSwap')}
                        accessibilityLabel={t('hr.shifts.roster.requestSwapA11y', {
                          shift: assignment.shiftName,
                          date: formatDateShort(assignment.workDate, locale),
                        })}
                        disabled={busy}
                        onPress={() => handleStartSwapFromAssignment(assignment)}
                      />
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      ) : null}

      {section === 'openSlots' ? (
        <View style={{ gap: 12 }}>
          <SectionHeading>
            {t('hr.shifts.open.heading', { count: String(openSlots.length) })}
          </SectionHeading>

          <Banner tone="info">
            <Body tone="muted">{t('hr.shifts.open.restGuardHint')}</Body>
          </Banner>

          {openActionError ? (
            <Banner tone="danger">
              <Body tone="danger">{openActionError}</Body>
            </Banner>
          ) : null}

          {openActionSuccess ? (
            <Banner tone="info">
              <Body>{openActionSuccess}</Body>
            </Banner>
          ) : null}

          {isEnded ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <Body tone="muted">{t('hr.shifts.employeeEnded')}</Body>
            </View>
          ) : openSlotsQuery.isPending && !isReadOnly ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 6 }}>
              <ActivityIndicator accessibilityLabel={t('hr.shifts.open.loading')} />
              <Body tone="muted">{t('hr.shifts.open.loading')}</Body>
            </View>
          ) : openSlots.length === 0 ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <Body tone="muted">{t('hr.shifts.open.empty')}</Body>
            </View>
          ) : (
            openSlots.map((slot) => {
              const claimable = canClaimOpenSlot(slot, employeeStatus);
              const cancellable = canCancelOpenClaim(slot);
              const isClaimingThis = busyActionKey === `claim:${slot.id}`;
              const isCancellingThis =
                slot.claimId !== null && busyActionKey === `cancel-claim:${slot.claimId}`;
              const timeWindow = formatShiftTimeRange(
                slot.startMinute,
                slot.endMinute,
                slot.crossesMidnight,
              );
              const noteValue = claimNotes[slot.id] ?? '';

              return (
                <View
                  key={slot.id}
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {formatDateWithWeekday(slot.workDate)}
                    </Text>
                    <Badge
                      tone={openSlotStatusBadgeTone(slot.status)}
                      label={t(openSlotStatusMessageKey(slot.status))}
                    />
                  </View>

                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {`${slot.shiftName} (${slot.shiftCode})`}
                  </Text>

                  <View style={styles.actionsRow}>
                    <Badge tone="info" label={timeWindow} />
                    {slot.crossesMidnight ? (
                      <Badge tone="warn" label={t('hr.shifts.roster.overnight')} />
                    ) : null}
                    <Badge
                      tone={slot.remainingSlots > 0 ? 'info' : 'warn'}
                      label={t('hr.shifts.open.capacity', {
                        remaining: String(slot.remainingSlots),
                        total: String(slot.slotsNeeded),
                      })}
                    />
                  </View>

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {slot.departmentName ?? t('hr.shifts.open.departmentAll')}
                  </Text>

                  {slot.note ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.shifts.open.slotNote', { note: slot.note })}
                    </Text>
                  ) : null}

                  <View style={styles.actionsRow}>
                    {slot.claimStatus !== null ? (
                      <Badge
                        tone={openClaimStatusBadgeTone(slot.claimStatus)}
                        label={t(openClaimStatusMessageKey(slot.claimStatus))}
                      />
                    ) : null}

                    {slot.eligible ? (
                      <Badge tone="success" label={t('hr.shifts.open.eligibleBadge')} />
                    ) : slot.ineligibleReason !== null ? (
                      <Badge
                        tone={openSlotIneligibleTone(slot.ineligibleReason)}
                        label={t(openSlotIneligibleMessageKey(slot.ineligibleReason))}
                      />
                    ) : null}
                  </View>

                  {slot.claimNote ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.shifts.open.claimNote', { note: slot.claimNote })}
                    </Text>
                  ) : null}

                  {cancellable && slot.claimId ? (
                    <DangerButton
                      label={
                        isCancellingThis
                          ? t('hr.shifts.open.cancelling')
                          : t('hr.shifts.open.cancelButton')
                      }
                      accessibilityLabel={t('hr.shifts.open.cancelButtonA11y', {
                        shift: slot.shiftName,
                        date: formatDateShort(slot.workDate, locale),
                      })}
                      busy={isCancellingThis}
                      disabled={isReadOnly || (busy && !isCancellingThis)}
                      onPress={() => {
                        if (slot.claimId) void handleCancelOpenClaim(slot.claimId);
                      }}
                    />
                  ) : (
                    <View style={{ gap: 8 }}>
                      {claimable ? (
                        <View style={{ gap: 4 }}>
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.shifts.open.noteLabel')}
                          </Text>
                          <TextInput
                            style={[
                              styles.input,
                              {
                                color: palette.text,
                                borderColor: palette.border,
                                backgroundColor: palette.background,
                              },
                            ]}
                            value={noteValue}
                            onChangeText={(text) =>
                              setClaimNotes((prev) => ({ ...prev, [slot.id]: text }))
                            }
                            placeholder={t('hr.shifts.open.notePlaceholder')}
                            placeholderTextColor={palette.muted}
                            maxLength={HR_SHIFT_OPEN_NOTE_MAX}
                            editable={!isReadOnly && !busy}
                            accessibilityLabel={t('hr.shifts.open.noteLabel')}
                          />
                        </View>
                      ) : null}

                      <PrimaryButton
                        label={
                          isClaimingThis
                            ? t('hr.shifts.open.claiming')
                            : t('hr.shifts.open.claimButton')
                        }
                        accessibilityLabel={t('hr.shifts.open.claimButtonA11y', {
                          shift: slot.shiftName,
                          date: formatDateShort(slot.workDate, locale),
                        })}
                        busy={isClaimingThis}
                        disabled={isReadOnly || !claimable || (busy && !isClaimingThis)}
                        onPress={() => void handleSubmitOpenClaim(slot)}
                      />
                    </View>
                  )}
                </View>
              );
            })
          )}
        </View>
      ) : null}

      {section === 'swaps' ? (
        <View style={{ gap: 12 }}>
          {swapActionError ? (
            <Banner tone="danger">
              <Body tone="danger">{swapActionError}</Body>
            </Banner>
          ) : null}

          {swapActionSuccess ? (
            <Banner tone="info">
              <Body>{swapActionSuccess}</Body>
            </Banner>
          ) : null}

          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            <SectionHeading>{t('hr.shifts.swap.formHeading')}</SectionHeading>
            <Body tone="muted">{t('hr.shifts.swap.oneStepHint')}</Body>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.shifts.swap.pickAssignmentLabel')}
              </Text>
              {publishedAssignments.length === 0 ? (
                <Body tone="muted">{t('hr.shifts.swap.noAssignments')}</Body>
              ) : (
                <View style={styles.actionsRow}>
                  {publishedAssignments.map((assignment) => {
                    const hasPending = hasActivePendingSwapForAssignment(swaps, assignment.id);
                    const chipLabel = `${formatDateShort(assignment.workDate, locale)} · ${assignment.shiftCode}`;
                    return (
                      <ChoiceChip
                        key={assignment.id}
                        label={chipLabel}
                        selected={selectedAssignmentId === assignment.id}
                        disabled={isReadOnly || isEnded || busy || hasPending}
                        onPress={() => setSelectedAssignmentId(assignment.id)}
                      />
                    );
                  })}
                </View>
              )}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.shifts.swap.pickPeerLabel')}
              </Text>
              {eligiblePeers.length === 0 ? (
                <Body tone="muted">{t('hr.shifts.swap.noPeers')}</Body>
              ) : (
                <View style={styles.actionsRow}>
                  {eligiblePeers.map((peer) => {
                    const peerLabel = peer.departmentName
                      ? `${peer.displayName} (${peer.departmentName})`
                      : peer.displayName;
                    return (
                      <ChoiceChip
                        key={peer.id}
                        label={peerLabel}
                        selected={selectedPeerId === peer.id}
                        disabled={isReadOnly || isEnded || busy}
                        onPress={() => setSelectedPeerId(peer.id)}
                      />
                    );
                  })}
                </View>
              )}
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.shifts.swap.reasonLabel')}
              </Text>
              <TextInput
                style={[
                  styles.input,
                  {
                    color: palette.text,
                    borderColor: palette.border,
                    backgroundColor: palette.background,
                  },
                ]}
                value={swapReason}
                onChangeText={setSwapReason}
                placeholder={t('hr.shifts.swap.reasonPlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={HR_SHIFT_SWAP_REASON_MAX}
                multiline
                editable={!isReadOnly && !isEnded && !busy}
                accessibilityLabel={t('hr.shifts.swap.reasonLabel')}
              />
            </View>

            <PrimaryButton
              label={
                busyActionKey === 'swap-submit'
                  ? t('hr.shifts.swap.submitting')
                  : t('hr.shifts.swap.submitButton')
              }
              busy={busyActionKey === 'swap-submit'}
              disabled={
                isReadOnly ||
                isEnded ||
                !selectedAssignmentId ||
                hasActivePendingSwapForAssignment(swaps, selectedAssignmentId) ||
                !selectedPeerId ||
                (busy && busyActionKey !== 'swap-submit')
              }
              onPress={() => void handleSubmitSwap()}
            />
          </View>

          <SectionHeading>
            {t('hr.shifts.swap.listHeading', { count: String(swaps.length) })}
          </SectionHeading>

          {shiftsQuery.isPending && !isReadOnly ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 6 }}>
              <ActivityIndicator accessibilityLabel={t('hr.shifts.loading')} />
              <Body tone="muted">{t('hr.shifts.loading')}</Body>
            </View>
          ) : swaps.length === 0 ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <Body tone="muted">{t('hr.shifts.swap.listEmpty')}</Body>
            </View>
          ) : (
            swaps.map((swap) => {
              const cancellable = canCancelShiftSwap(swap, selfEmployeeId);
              const isIncoming =
                selfEmployeeId !== null && swap.targetEmployeeId === selfEmployeeId;
              const isCancellingThis = busyActionKey === `cancel-swap:${swap.id}`;
              return (
                <View
                  key={swap.id}
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {formatDateWithWeekday(swap.workDate)}
                    </Text>
                    <Badge
                      tone={swapStatusBadgeTone(swap.status)}
                      label={t(swapStatusMessageKey(swap.status))}
                    />
                  </View>

                  {isIncoming ? (
                    <Badge tone="info" label={t('hr.shifts.swap.incomingBadge')} />
                  ) : null}

                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.shifts.swap.pairLabel', {
                      requester: swap.requesterName,
                      target: swap.targetName,
                    })}
                  </Text>

                  <Text style={[styles.meta, { color: palette.text }]}>
                    {`${swap.requesterShiftName} (${swap.requesterShiftCode})`}
                  </Text>

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {swap.targetShiftName && swap.targetShiftCode
                      ? t('hr.shifts.swap.targetShiftLabel', {
                          shift: `${swap.targetShiftName} (${swap.targetShiftCode})`,
                        })
                      : t('hr.shifts.swap.targetNoShift')}
                  </Text>

                  {swap.reason ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.shifts.swap.reasonMeta', { reason: swap.reason })}
                    </Text>
                  ) : null}

                  {swap.decisionNote ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.shifts.swap.decisionNote', { note: swap.decisionNote })}
                    </Text>
                  ) : null}

                  {cancellable ? (
                    <DangerButton
                      label={
                        isCancellingThis
                          ? t('hr.shifts.swap.cancelling')
                          : t('hr.shifts.swap.cancelButton')
                      }
                      accessibilityLabel={t('hr.shifts.swap.cancelButtonA11y', {
                        shift: swap.requesterShiftName,
                        date: formatDateShort(swap.workDate, locale),
                      })}
                      busy={isCancellingThis}
                      disabled={isReadOnly || (busy && !isCancellingThis)}
                      onPress={() => void handleCancelSwap(swap.id)}
                    />
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      ) : null}
    </ScrollView>
  );
}
