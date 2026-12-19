// SPDX-License-Identifier: AGPL-3.0-only
// Strictly salary-free offline kiosk punch approval queue for branch/dept managers
// (HrTeamConsoleView) and owners/HR admins (HrOpsPulseSection) (issue #10097).
// Zero salary, wage, VND, or labor cost imports/fields.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, TextInput, View } from 'react-native';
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
  loadHrKioskOfflinePunches,
  submitHrKioskOfflinePunchDecide,
} from './kiosk-actions.ts';
import {
  countHighClockSkewPunches,
  extractOfflinePunchBranches,
  filterOfflinePunches,
  formatClockSkew,
  HR_KIOSK_OFFLINE_DECIDE_MAX,
  HR_KIOSK_REVIEW_NOTE_MAX,
  hrKioskOfflinePunchQueryKey,
  hrKioskOfflinePunchScopeKey,
  maskKioskEmployeeCode,
  offlinePunchFailureMessageKey,
  type HrKioskOfflinePunchItem,
  type HrKioskOfflinePunchListResult,
  type OfflinePunchFailureReason,
} from './kiosk-model.ts';
import { formatVietnamClockTime } from './model.ts';
import { hrOpsActionFeedScopeKey } from './ops-pulse-model.ts';

export interface HrKioskOfflineQueueSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  isActive: boolean;
  isReadOnly: boolean;
  /** When true (for example opened from Vy Ops Pulse or deep link), render even if queue is empty. */
  forceVisible?: boolean;
  /** When true (for example opened from kiosk-anomaly-review), default filter to high clock skew. */
  initialHighSkewOnly?: boolean;
  /** Incrementing signal from parent pull-to-refresh to reload pending offline punches. */
  refreshSignal?: number;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
  onDecided?: () => void;
}

interface OfflinePunchCardProps {
  item: HrKioskOfflinePunchItem;
  locale: Locale;
  selected: boolean;
  busy: boolean;
  disabled: boolean;
  onToggleSelect: (id: string) => void;
  onDecideOne: (id: string, decision: 'approve' | 'reject') => void;
}

const OfflinePunchCard = memo(function OfflinePunchCard(props: OfflinePunchCardProps) {
  const { item, locale, selected, busy, disabled, onToggleSelect, onDecideOne } = props;
  const palette = usePalette();
  const maskedCode = maskKioskEmployeeCode(item.kioskCode, item.employeeId);
  const skewLabel = formatClockSkew(item.clockSkewSeconds, locale);
  const recordedTime = formatVietnamClockTime(item.deviceRecordedAt) || '-';
  const recordedDate = formatDateShort(item.workDate, locale);
  const kindLabel =
    item.punchKind === 'check_in'
      ? t('hr.kiosk.offline.kindCheckIn')
      : t('hr.kiosk.offline.kindCheckOut');

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: item.highClockSkew
            ? palette.danger
            : !item.pinVerified
              ? palette.warning
              : selected
                ? palette.primary
                : palette.border,
          backgroundColor: palette.surface,
          gap: 8,
        },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[styles.cardTitle, { color: palette.text }]}>{item.employeeName}</Text>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.kiosk.offline.codeMasked', { code: maskedCode })}
          </Text>
        </View>
        <Badge tone="info" label={kindLabel} />
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {item.workLocationName
          ? t('hr.kiosk.offline.deviceBranch', {
              device: item.deviceName,
              branch: item.workLocationName,
            })
          : item.deviceName}
      </Text>

      <Text style={[styles.body, { color: palette.text }]}>
        {t('hr.kiosk.offline.recordedAt', {
          time: recordedTime,
          date: recordedDate,
        })}
      </Text>

      <View style={styles.actionsRow}>
        <Badge
          tone={item.highClockSkew ? 'danger' : 'info'}
          label={
            item.highClockSkew
              ? t('hr.kiosk.offline.skewHighBadge', { skew: skewLabel })
              : t('hr.kiosk.offline.skewOkBadge', { skew: skewLabel })
          }
        />
        <Badge
          tone={item.pinVerified ? 'success' : 'warn'}
          label={
            item.pinVerified
              ? t('hr.kiosk.offline.pinVerifiedBadge')
              : t('hr.kiosk.offline.pinUnverifiedBadge')
          }
        />
      </View>

      <CheckboxRow
        label={selected ? t('hr.kiosk.offline.selectedItem') : t('hr.kiosk.offline.selectItem')}
        checked={selected}
        disabled={disabled}
        onToggle={() => onToggleSelect(item.id)}
      />

      <View style={styles.actionsRow}>
        <View style={{ flex: 1 }}>
          <PrimaryButton
            label={busy ? t('hr.kiosk.offline.approving') : t('hr.kiosk.offline.approveBtn')}
            busy={busy}
            disabled={disabled}
            accessibilityLabel={`${t('hr.kiosk.offline.approveBtn')} ${item.employeeName}`}
            onPress={() => onDecideOne(item.id, 'approve')}
          />
        </View>
        <View style={{ flex: 1 }}>
          <DangerButton
            label={busy ? t('hr.kiosk.offline.rejecting') : t('hr.kiosk.offline.rejectBtn')}
            busy={busy}
            disabled={disabled}
            accessibilityLabel={`${t('hr.kiosk.offline.rejectBtn')} ${item.employeeName}`}
            onPress={() => onDecideOne(item.id, 'reject')}
          />
        </View>
      </View>
    </View>
  );
});

export function HrKioskOfflineQueueSection(props: HrKioskOfflineQueueSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    isActive,
    isReadOnly,
    forceVisible = false,
    initialHighSkewOnly = false,
    refreshSignal = 0,
    onScopeRevoked,
    onDecided,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [selectedBranchId, setSelectedBranchId] = useState<string>('');
  const [highSkewOnly, setHighSkewOnly] = useState<boolean>(initialHighSkewOnly);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [reviewNote, setReviewNote] = useState<string>('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'info' | 'warn' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const revokedSentRef = useRef(false);
  const lastRefreshSignalRef = useRef(refreshSignal);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    revokedSentRef.current = false;
    setSelectedBranchId('');
    setHighSkewOnly(initialHighSkewOnly);
    setSelectedIds([]);
    setReviewNote('');
    setBusyKey(null);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
    setFeedback(null);
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    setHighSkewOnly(initialHighSkewOnly);
  }, [initialHighSkewOnly]);

  const isScopeActive = useCallback(
    (callScope: string) => {
      if (!mountedRef.current || scopeRef.current !== callScope) return false;
      const cur = session.state();
      const bound = session.boundUserId();
      return (
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId)
      );
    },
    [serverUrl, orgSlug, userId],
  );

  const notifyScopeRevokedOnce = useCallback(
    (reason: 'module-disabled' | 'auth') => {
      if (revokedSentRef.current) return;
      revokedSentRef.current = true;
      onScopeRevoked?.(reason);
    },
    [onScopeRevoked],
  );

  const queryKey = useMemo(
    () => hrKioskOfflinePunchQueryKey(serverUrl, orgSlug, userId),
    [serverUrl, orgSlug, userId],
  );

  const listQuery = useQuery<
    HrKioskOfflinePunchListResult | null,
    Error & { reason?: OfflinePunchFailureReason }
  >({
    queryKey,
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrKioskOfflinePunches(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { reviewStatus: 'pending', limit: HR_KIOSK_OFFLINE_DECIDE_MAX, offset: 0 },
      );

      if (signal.aborted || !isScopeActive(callScope)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'forbidden') {
          // Non-branch-managers cleanly hide the offline kiosk queue with zero clutter.
          return null;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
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

  const refetchList = listQuery.refetch;
  useEffect(() => {
    if (refreshSignal !== lastRefreshSignalRef.current) {
      lastRefreshSignalRef.current = refreshSignal;
      if (!isReadOnly && isActive) {
        void refetchList();
      }
    }
  }, [refreshSignal, isReadOnly, isActive, refetchList]);

  const handleVerifyMfa = useCallback(async () => {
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
      setMfaFeedback(null);
      setFeedback(null);
      await qc.invalidateQueries({ queryKey: hrKioskOfflinePunchScopeKey(serverUrl, orgSlug) });
      await refetchList();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }, [isReadOnly, verifyingMfa, qc, serverUrl, orgSlug, refetchList]);

  const isStaleError = listQuery.isError && listQuery.error.message === 'stale-session';
  const listErrorReason: OfflinePunchFailureReason | null =
    listQuery.isError && !isStaleError ? (listQuery.error.reason ?? 'refused') : null;

  const data = listQuery.data;
  const allItems = useMemo(() => data?.items ?? [], [data]);
  const pendingCount = data?.pendingCount ?? 0;

  const branches = useMemo(() => extractOfflinePunchBranches(allItems), [allItems]);
  const highSkewCount = useMemo(() => countHighClockSkewPunches(allItems), [allItems]);

  const effectiveBranchId = useMemo(() => {
    if (!selectedBranchId) return '';
    return branches.some((b) => b.workLocationId === selectedBranchId) ? selectedBranchId : '';
  }, [selectedBranchId, branches]);

  const visibleItems = useMemo(
    () =>
      filterOfflinePunches(allItems, {
        workLocationId: effectiveBranchId || null,
        highSkewOnly,
      }),
    [allItems, effectiveBranchId, highSkewOnly],
  );

  // Drop stale selections whenever the list refreshes.
  const validVisibleIdSet = useMemo(
    () => new Set(visibleItems.map((item) => item.id)),
    [visibleItems],
  );
  const effectiveSelectedIds = useMemo(
    () => selectedIds.filter((id) => validVisibleIdSet.has(id)),
    [selectedIds, validVisibleIdSet],
  );
  const selectedIdSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds]);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }, []);

  const handleSelectAllVisible = useCallback(() => {
    setSelectedIds(visibleItems.slice(0, HR_KIOSK_OFFLINE_DECIDE_MAX).map((item) => item.id));
  }, [visibleItems]);

  const handleClearSelection = useCallback(() => {
    setSelectedIds([]);
  }, []);

  const runDecision = useCallback(
    async (ids: readonly string[], decision: 'approve' | 'reject', lockKey: string) => {
      if (isReadOnly || busyKey !== null) return;
      const callScope = scopeRef.current;
      setBusyKey(lockKey);
      setNeedsMfaStepUp(false);
      setMfaFeedback(null);
      setFeedback(null);
      try {
        const outcome = await submitHrKioskOfflinePunchDecide(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          { ids, decision, note: reviewNote },
        );
        if (!isScopeActive(callScope)) return;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setNeedsMfaStepUp(true);
            setMfaFeedback(null);
            setFeedback({ tone: 'warn', text: t('stepUp.kernelMfaPrompt') });
            return;
          }
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            notifyScopeRevokedOnce(outcome.reason);
          }
          setFeedback({
            tone:
              outcome.reason === 'timesheet-locked' ||
              outcome.reason === 'payroll-locked' ||
              outcome.reason === 'self-approval' ||
              outcome.reason === 'forbidden'
                ? 'warn'
                : 'danger',
            text: t(offlinePunchFailureMessageKey(outcome.reason)),
          });
          return;
        }

        const { processedCount, skippedAlreadyDecidedCount } = outcome.value;
        const decidedSet = new Set(ids);
        setSelectedIds((prev) => prev.filter((id) => !decidedSet.has(id)));
        setReviewNote('');
        setFeedback({
          tone: 'info',
          text:
            skippedAlreadyDecidedCount > 0
              ? t('hr.kiosk.offline.decidedWithSkipped', {
                  processed: String(processedCount),
                  skipped: String(skippedAlreadyDecidedCount),
                })
              : decision === 'approve'
                ? t('hr.kiosk.offline.decidedApproved', { processed: String(processedCount) })
                : t('hr.kiosk.offline.decidedRejected', { processed: String(processedCount) }),
        });

        await Promise.all([
          qc.invalidateQueries({ queryKey: hrKioskOfflinePunchScopeKey(serverUrl, orgSlug) }),
          qc.invalidateQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) }),
        ]);
        onDecided?.();
      } finally {
        if (mountedRef.current && scopeRef.current === callScope) {
          setBusyKey(null);
        }
      }
    },
    [
      isReadOnly,
      busyKey,
      client,
      reviewNote,
      isScopeActive,
      notifyScopeRevokedOnce,
      qc,
      serverUrl,
      orgSlug,
      onDecided,
    ],
  );

  const handleDecideOne = useCallback(
    (id: string, decision: 'approve' | 'reject') => {
      void runDecision([id], decision, `${decision}:${id}`);
    },
    [runDecision],
  );

  const handleBatchDecide = useCallback(
    (decision: 'approve' | 'reject') => {
      if (effectiveSelectedIds.length === 0) return;
      void runDecision(effectiveSelectedIds, decision, `batch:${decision}`);
    },
    [effectiveSelectedIds, runDecision],
  );

  if (isReadOnly) return null;
  // Forbidden returns null from listQuery; always hide the queue even when deep-linked.
  if (listQuery.data === null) return null;
  if (
    !listQuery.isPending &&
    listErrorReason === null &&
    pendingCount === 0 &&
    allItems.length === 0 &&
    !forceVisible &&
    feedback === null
  ) {
    return null;
  }

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: pendingCount > 0 ? palette.warning : palette.border,
          backgroundColor: palette.surface,
          gap: 10,
        },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.kiosk.offline.title')}</SectionHeading>
          <Body tone="muted">{t('hr.kiosk.offline.subtitle')}</Body>
        </View>
        {pendingCount > 0 ? (
          <Badge
            tone="warn"
            label={t('hr.kiosk.offline.pendingBadge', { count: String(pendingCount) })}
          />
        ) : null}
      </View>

      {highSkewOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.kiosk.offline.anomalyBanner')}</Body>
        </Banner>
      ) : null}

      {feedback ? (
        <Banner tone={feedback.tone}>
          <Body
            tone={
              feedback.tone === 'danger'
                ? 'danger'
                : feedback.tone === 'warn'
                  ? 'warning'
                  : 'normal'
            }
          >
            {feedback.text}
          </Body>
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

      {listQuery.isPending ? (
        <View style={{ paddingVertical: 14, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.kiosk.offline.loading')} />
          <Body tone="muted">{t('hr.kiosk.offline.loading')}</Body>
        </View>
      ) : listErrorReason ? (
        <Banner
          tone={
            listErrorReason === 'forbidden' || listErrorReason === 'kernel-step-up'
              ? 'warn'
              : 'danger'
          }
        >
          <Body
            tone={
              listErrorReason === 'forbidden' || listErrorReason === 'kernel-step-up'
                ? 'warning'
                : 'danger'
            }
          >
            {listErrorReason === 'kernel-step-up'
              ? t('stepUp.kernelMfaPrompt')
              : t(offlinePunchFailureMessageKey(listErrorReason))}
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
            <SecondaryButton label={t('home.retry')} onPress={() => void refetchList()} />
          )}
        </Banner>
      ) : allItems.length === 0 ? (
        <Body tone="muted">{t('hr.kiosk.offline.empty')}</Body>
      ) : (
        <View style={{ gap: 10 }}>
          {branches.length >= 2 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexGrow: 0 }}
              contentContainerStyle={styles.actionsRow}
            >
              <ChoiceChip
                label={t('hr.kiosk.offline.branchAll', { count: String(allItems.length) })}
                selected={effectiveBranchId === ''}
                onPress={() => setSelectedBranchId('')}
              />
              {branches.map((branch) => (
                <ChoiceChip
                  key={branch.workLocationId}
                  label={`${branch.name} (${branch.count})`}
                  selected={effectiveBranchId === branch.workLocationId}
                  onPress={() => setSelectedBranchId(branch.workLocationId)}
                />
              ))}
            </ScrollView>
          ) : null}

          {highSkewCount > 0 || highSkewOnly ? (
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('hr.kiosk.offline.filterAll', { count: String(allItems.length) })}
                selected={!highSkewOnly}
                onPress={() => setHighSkewOnly(false)}
              />
              <ChoiceChip
                label={t('hr.kiosk.offline.filterHighSkew', { count: String(highSkewCount) })}
                selected={highSkewOnly}
                onPress={() => setHighSkewOnly(true)}
              />
            </View>
          ) : null}

          {visibleItems.length === 0 ? (
            <Body tone="muted">
              {highSkewOnly
                ? t('hr.kiosk.offline.emptyAnomalies')
                : t('hr.kiosk.offline.emptyBranch')}
            </Body>
          ) : (
            <View style={{ gap: 10 }}>
              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('hr.kiosk.offline.noteLabel')}
                </Text>
                <TextInput
                  value={reviewNote}
                  onChangeText={setReviewNote}
                  placeholder={t('hr.kiosk.offline.notePlaceholder')}
                  placeholderTextColor={palette.muted}
                  maxLength={HR_KIOSK_REVIEW_NOTE_MAX}
                  editable={busyKey === null}
                  accessibilityLabel={t('hr.kiosk.offline.noteLabel')}
                  multiline
                  numberOfLines={3}
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      color: palette.text,
                      minHeight: 60,
                      textAlignVertical: 'top',
                    },
                  ]}
                />
              </View>

              <View style={styles.actionsRow}>
                {effectiveSelectedIds.length <
                Math.min(visibleItems.length, HR_KIOSK_OFFLINE_DECIDE_MAX) ? (
                  <SecondaryButton
                    label={t('hr.kiosk.offline.selectAllBtn', {
                      count: String(Math.min(visibleItems.length, HR_KIOSK_OFFLINE_DECIDE_MAX)),
                    })}
                    disabled={busyKey !== null}
                    onPress={handleSelectAllVisible}
                  />
                ) : null}
                {effectiveSelectedIds.length > 0 ? (
                  <SecondaryButton
                    label={t('hr.kiosk.offline.clearSelectionBtn')}
                    disabled={busyKey !== null}
                    onPress={handleClearSelection}
                  />
                ) : null}
              </View>

              {effectiveSelectedIds.length > 0 ? (
                <View style={styles.actionsRow}>
                  <View style={{ flex: 1 }}>
                    <PrimaryButton
                      label={
                        busyKey === 'batch:approve'
                          ? t('hr.kiosk.offline.approving')
                          : t('hr.kiosk.offline.batchApproveBtn', {
                              count: String(effectiveSelectedIds.length),
                            })
                      }
                      busy={busyKey === 'batch:approve'}
                      disabled={busyKey !== null}
                      onPress={() => handleBatchDecide('approve')}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <DangerButton
                      label={
                        busyKey === 'batch:reject'
                          ? t('hr.kiosk.offline.rejecting')
                          : t('hr.kiosk.offline.batchRejectBtn', {
                              count: String(effectiveSelectedIds.length),
                            })
                      }
                      busy={busyKey === 'batch:reject'}
                      disabled={busyKey !== null}
                      onPress={() => handleBatchDecide('reject')}
                    />
                  </View>
                </View>
              ) : null}

              <View style={{ gap: 10 }}>
                {visibleItems.map((item) => (
                  <OfflinePunchCard
                    key={item.id}
                    item={item}
                    locale={locale}
                    selected={selectedIdSet.has(item.id)}
                    busy={busyKey === `approve:${item.id}` || busyKey === `reject:${item.id}`}
                    disabled={busyKey !== null}
                    onToggleSelect={toggleSelect}
                    onDecideOne={handleDecideOne}
                  />
                ))}
              </View>
            </View>
          )}
        </View>
      )}
    </View>
  );
}
