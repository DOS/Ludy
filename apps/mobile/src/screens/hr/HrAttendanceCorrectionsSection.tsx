// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR attendance corrections self-service section: submit, list (scope: 'mine'),
// shift/trip match indicators, and 1-tap cancel for pending requests (issue #9617).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
  Text,
  TextInput,
  View,
} from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import {
  cancelHrAttendanceCorrection,
  loadHrAttendanceCorrections,
  submitHrAttendanceCorrection,
} from './attendance-ext-actions.ts';
import {
  attendanceExtFailureMessageKey,
  correctionKindMessageKey,
  correctionStatusBadgeTone,
  correctionStatusMessageKey,
  HR_ATTENDANCE_CORRECTION_KINDS,
  HR_ATTENDANCE_CORRECTION_REASON_MAX,
  hrAttendanceCorrectionsQueryKey,
  hrAttendanceCorrectionsScopeKey,
  isCancellableCorrectionStatus,
  isOvernightCorrectionCheckOut,
  type AttendanceExtFailureReason,
  type HrAttendanceCorrectionKind,
  type HrAttendanceCorrectionView,
  type HrSelfAttendanceCorrectionListResult,
} from './attendance-ext-model.ts';
import {
  formatVietnamClockTime,
  stepYearMonth,
  vietnamCurrentMonth,
  vietnamTodayDate,
  type HrSelfProfile,
} from './model.ts';

interface HrAttendanceCorrectionsSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  employeeStatus: HrSelfProfile['status'] | null;
  isActive: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
}

function RowSeparator() {
  return <View style={{ height: 10 }} />;
}

export function HrAttendanceCorrectionsSection(props: HrAttendanceCorrectionsSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    employeeStatus,
    isActive,
    isReadOnly,
    headerContent,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [month, setMonth] = useState(() => vietnamCurrentMonth());
  const [attendanceDate, setAttendanceDate] = useState(() => vietnamTodayDate());
  const [kind, setKind] = useState<HrAttendanceCorrectionKind>('missed_checkout');
  const [requestedCheckIn, setRequestedCheckIn] = useState('');
  const [requestedCheckOut, setRequestedCheckOut] = useState('');
  const [checkOutNextDay, setCheckOutNextDay] = useState(false);
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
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
    setMonth(vietnamCurrentMonth());
    setAttendanceDate(vietnamTodayDate());
    setKind('missed_checkout');
    setRequestedCheckIn('');
    setRequestedCheckOut('');
    setCheckOutNextDay(false);
    setReason('');
    setSubmitting(false);
    setCancellingId(null);
    setActionError(null);
    setActionSuccess(null);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
  }, [serverUrl, orgSlug, userId]);

  const correctionsQueryKey = useMemo(
    () => hrAttendanceCorrectionsQueryKey(serverUrl, orgSlug, userId, month),
    [serverUrl, orgSlug, userId, month],
  );

  const correctionsQuery = useQuery<
    HrSelfAttendanceCorrectionListResult,
    Error & { reason?: AttendanceExtFailureReason }
  >({
    queryKey: correctionsQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrAttendanceCorrections(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { month },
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

  const queryErrorReason = correctionsQuery.isError ? (correctionsQuery.error.reason ?? null) : null;
  const requests = correctionsQuery.data?.requests ?? [];
  const isActiveEmployee = employeeStatus === 'active';
  const busy = submitting || cancellingId !== null;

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
    setActionError(t(attendanceExtFailureMessageKey(reasonCode)));
    if (reasonCode === 'employee-ended' || reasonCode === 'employee-erased') {
      void qc.invalidateQueries({ queryKey: ['hr', 'profile', serverUrl, orgSlug] });
    } else if (reasonCode === 'correction-invalid-state' || reasonCode === 'correction-duplicate') {
      void correctionsQuery.refetch();
    }
  }

  async function handleSubmit() {
    if (inFlightRef.current || busy || isReadOnly || !isActiveEmployee) return;
    inFlightRef.current = true;
    setSubmitting(true);
    setActionError(null);
    setActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await submitHrAttendanceCorrection(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          attendanceDate,
          kind,
          requestedCheckIn,
          requestedCheckOut,
          checkOutNextDay,
          reason,
        },
      );
      if (outcome.ok && isTenantScopeCurrent()) {
        await qc.invalidateQueries({ queryKey: hrAttendanceCorrectionsScopeKey(serverUrl, orgSlug) });
        await qc.invalidateQueries({ queryKey: ['hr', 'attendance', serverUrl, orgSlug] });
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason);
        return;
      }
      setRequestedCheckIn('');
      setRequestedCheckOut('');
      setCheckOutNextDay(false);
      setReason('');
      setActionSuccess(t('hr.corrections.submittedSuccess'));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmitting(false);
    }
  }

  async function handleCancel(item: HrAttendanceCorrectionView) {
    if (inFlightRef.current || busy || isReadOnly) return;
    inFlightRef.current = true;
    setCancellingId(item.id);
    setActionError(null);
    setActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await cancelHrAttendanceCorrection(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        item.id,
      );
      if (outcome.ok && isTenantScopeCurrent()) {
        await qc.invalidateQueries({ queryKey: hrAttendanceCorrectionsScopeKey(serverUrl, orgSlug) });
        await qc.invalidateQueries({ queryKey: ['hr', 'attendance', serverUrl, orgSlug] });
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason);
        return;
      }
      setActionSuccess(t('hr.corrections.cancelledSuccess'));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setCancellingId(null);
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
      await qc.invalidateQueries({ queryKey: hrAttendanceCorrectionsScopeKey(serverUrl, orgSlug) });
      await correctionsQuery.refetch();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) setVerifyingMfa(false);
    }
  }

  function handleRefresh() {
    if (isReadOnly) return;
    setActionError(null);
    setActionSuccess(null);
    setMfaFeedback(null);
    void correctionsQuery.refetch();
  }

  const listHeader = (
    <View style={{ gap: 12, marginBottom: 4 }}>
      {headerContent}

      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.corrections.title')}</SectionHeading>
          <Body tone="muted">{t('hr.corrections.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.attendance.refresh')}
          busy={correctionsQuery.isFetching && !correctionsQuery.isPending}
          disabled={isReadOnly}
          onPress={handleRefresh}
        />
      </View>

      <View style={styles.row}>
        <SecondaryButton
          label="<"
          accessibilityLabel={t('hr.attendance.prevMonthA11y')}
          disabled={isReadOnly}
          onPress={() => setMonth((prev) => stepYearMonth(prev, -1))}
        />
        <Text style={[styles.cardTitle, { color: palette.text }]}>
          {t('hr.attendance.monthLabel', { month })}
        </Text>
        <SecondaryButton
          label=">"
          accessibilityLabel={t('hr.attendance.nextMonthA11y')}
          disabled={isReadOnly}
          onPress={() => setMonth((prev) => stepYearMonth(prev, 1))}
        />
      </View>

      {employeeStatus === 'ended' ? (
        <Banner tone="info">
          <Body tone="muted">{t('hr.corrections.employeeEnded')}</Body>
        </Banner>
      ) : null}

      {isActiveEmployee && !isReadOnly ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
          ]}
        >
          <SectionHeading>{t('hr.corrections.formHeading')}</SectionHeading>

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.corrections.kindLabel')}
            </Text>
            <View style={styles.actionsRow}>
              {HR_ATTENDANCE_CORRECTION_KINDS.map((option) => (
                <ChoiceChip
                  key={option}
                  label={t(correctionKindMessageKey(option))}
                  selected={kind === option}
                  disabled={busy}
                  onPress={() => setKind(option)}
                />
              ))}
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.corrections.dateLabel')}
            </Text>
            <TextInput
              accessibilityLabel={t('hr.corrections.dateLabel')}
              value={attendanceDate}
              onChangeText={setAttendanceDate}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="YYYY-MM-DD"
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
          </View>

          <View style={styles.row}>
            <View style={{ flex: 1, minWidth: 130, gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.corrections.checkInLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.corrections.checkInLabel')}
                value={requestedCheckIn}
                onChangeText={setRequestedCheckIn}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t('hr.corrections.checkInPlaceholder')}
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
            </View>
            <View style={{ flex: 1, minWidth: 130, gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.corrections.checkOutLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.corrections.checkOutLabel')}
                value={requestedCheckOut}
                onChangeText={setRequestedCheckOut}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t('hr.corrections.checkOutPlaceholder')}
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
            </View>
          </View>

          <CheckboxRow
            label={t('hr.corrections.overnightCheckOut')}
            checked={checkOutNextDay}
            disabled={busy}
            onToggle={() => setCheckOutNextDay((prev) => !prev)}
          />

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.corrections.reasonLabel')}
            </Text>
            <TextInput
              accessibilityLabel={t('hr.corrections.reasonLabel')}
              value={reason}
              onChangeText={setReason}
              multiline
              maxLength={HR_ATTENDANCE_CORRECTION_REASON_MAX}
              placeholder={t('hr.corrections.reasonPlaceholder')}
              placeholderTextColor={palette.muted}
              style={[
                styles.input,
                {
                  minHeight: 76,
                  textAlignVertical: 'top',
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.background,
                },
              ]}
            />
          </View>

          <PrimaryButton
            label={submitting ? t('hr.corrections.submitting') : t('hr.corrections.submit')}
            busy={submitting}
            disabled={busy || isReadOnly}
            onPress={() => void handleSubmit()}
          />
        </View>
      ) : null}

      {actionSuccess ? (
        <Banner tone="info">
          <Text style={[styles.body, { color: palette.success, fontWeight: '600' }]}>
            {actionSuccess}
          </Text>
        </Banner>
      ) : null}

      {actionError ? (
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

      {correctionsQuery.isPending && !isReadOnly ? (
        <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.corrections.loading')} />
          <Body tone="muted">{t('hr.corrections.loading')}</Body>
        </View>
      ) : null}

      {correctionsQuery.isError && correctionsQuery.error.message !== 'stale-session' ? (
        <Banner
          tone={
            queryErrorReason === 'offline' || queryErrorReason === 'kernel-step-up'
              ? 'warn'
              : 'danger'
          }
        >
          <Body
            tone={
              queryErrorReason === 'offline' || queryErrorReason === 'kernel-step-up'
                ? 'warning'
                : 'danger'
            }
          >
            {t(attendanceExtFailureMessageKey(queryErrorReason ?? 'refused'))}
          </Body>
          {queryErrorReason === 'kernel-step-up' ? (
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

      {correctionsQuery.data ? (
        <SectionHeading>{t('hr.corrections.listHeading', { month })}</SectionHeading>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={correctionsQuery.data ? requests : []}
        keyExtractor={(item) => item.id}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={correctionsQuery.isFetching && !correctionsQuery.isPending}
            onRefresh={handleRefresh}
          />
        }
        ListHeaderComponent={listHeader}
        ListEmptyComponent={
          correctionsQuery.data && requests.length === 0 ? (
            <Banner tone="info">
              <Body tone="muted">{t('hr.corrections.listEmpty', { month })}</Body>
            </Banner>
          ) : undefined
        }
        renderItem={({ item }) => {
          const inClock = formatVietnamClockTime(item.requestedCheckIn) || '-';
          const outClock = formatVietnamClockTime(item.requestedCheckOut) || '-';
          const overnight = isOvernightCorrectionCheckOut(
            item.attendanceDate,
            item.requestedCheckOut,
          );
          const canCancel = !isReadOnly && isCancellableCorrectionStatus(item.status);
          const isCancelling = cancellingId === item.id;

          return (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {formatDateShort(item.attendanceDate, locale)}
                </Text>
                <Badge
                  tone={correctionStatusBadgeTone(item.status)}
                  label={t(correctionStatusMessageKey(item.status))}
                />
              </View>

              <Text style={[styles.body, { color: palette.text }]}>
                {t(overnight ? 'hr.corrections.timeRangeNextDay' : 'hr.corrections.timeRange', {
                  inTime: inClock,
                  outTime: outClock,
                })}
              </Text>

              <View style={styles.actionsRow}>
                <Badge tone="info" label={t(correctionKindMessageKey(item.kind))} />
                {item.cleanMatch ? (
                  <Badge tone="success" label={t('hr.corrections.badge.cleanMatch')} />
                ) : null}
                {item.matchesApprovedShift ? (
                  <Badge tone="info" label={t('hr.corrections.badge.matchesShift')} />
                ) : null}
                {item.matchesApprovedTrip ? (
                  <Badge tone="info" label={t('hr.corrections.badge.matchesTrip')} />
                ) : null}
              </View>

              {item.reason ? (
                <Text style={[styles.meta, { color: palette.text }]}>{item.reason}</Text>
              ) : null}

              {item.decisionNote ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.corrections.decisionNote', { note: item.decisionNote })}
                </Text>
              ) : null}

              {canCancel ? (
                <DangerButton
                  label={isCancelling ? t('hr.corrections.cancelling') : t('hr.corrections.cancel')}
                  busy={isCancelling}
                  disabled={busy}
                  onPress={() => void handleCancel(item)}
                />
              ) : null}
            </View>
          );
        }}
      />
    </View>
  );
}
