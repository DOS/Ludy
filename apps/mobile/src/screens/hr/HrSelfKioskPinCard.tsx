// SPDX-License-Identifier: AGPL-3.0-only
// Memory-only employee self Kiosk PIN status and setup/rotate card (issue #10097).
// Strictly zero plaintext PIN persisted to device storage or logged; input buffers
// are wiped immediately on submit, close, scope change, and component unmount.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Text, TextInput, View } from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import { Badge, Banner, Body, PrimaryButton, SecondaryButton } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateTimeShort, type Locale } from '../approvals/format.ts';
import { loadHrSelfKioskPinStatus, submitHrSelfKioskPinSet } from './kiosk-actions.ts';
import {
  buildSelfKioskPinSetInput,
  hrSelfKioskPinStatusQueryKey,
  hrSelfKioskPinStatusScopeKey,
  kioskPinFailureMessageKey,
  shouldEscalateKioskPinScopeFailure,
  type HrSelfKioskPinStatusResult,
  type KioskPinFailureReason,
} from './kiosk-model.ts';
import type { HrSelfProfile } from './model.ts';

export interface HrSelfKioskPinCardProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  employeeStatus: HrSelfProfile['status'] | null;
  isActive: boolean;
  isReadOnly: boolean;
  initialOpen?: boolean;
  openSignal?: number;
  refreshSignal?: number;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

export function HrSelfKioskPinCard(props: HrSelfKioskPinCardProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    employeeStatus,
    isActive,
    isReadOnly,
    initialOpen = false,
    openSignal = 0,
    refreshSignal = 0,
    onScopeRevoked,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [sheetOpen, setSheetOpen] = useState<boolean>(initialOpen || openSignal > 0);
  const [pinInput, setPinInput] = useState<string>('');
  const [confirmPinInput, setConfirmPinInput] = useState<string>('');
  const [saving, setSaving] = useState<boolean>(false);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState<boolean>(false);
  const [verifyingMfa, setVerifyingMfa] = useState<boolean>(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'info' | 'warn' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const lastRefreshSignalRef = useRef(refreshSignal);
  const lastOpenSignalRef = useRef(openSignal);

  const wipePinBuffers = useCallback(() => {
    setPinInput('');
    setConfirmPinInput('');
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setPinInput('');
      setConfirmPinInput('');
    };
  }, []);

  // Immediately clear any partially typed plaintext PIN on tab switch or app backgrounding.
  useEffect(() => {
    if (!isActive) {
      wipePinBuffers();
    }
  }, [isActive, wipePinBuffers]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') {
        wipePinBuffers();
      }
    });
    return () => {
      subscription.remove();
    };
  }, [wipePinBuffers]);

  useEffect(() => {
    setSheetOpen(initialOpen || openSignal > 0);
    setPinInput('');
    setConfirmPinInput('');
    setSaving(false);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
    setFeedback(null);
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (openSignal !== lastOpenSignalRef.current) {
      lastOpenSignalRef.current = openSignal;
      if (openSignal > 0) {
        setSheetOpen(true);
      }
    }
  }, [openSignal]);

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

  const statusQueryKey = useMemo(
    () => hrSelfKioskPinStatusQueryKey(serverUrl, orgSlug, userId),
    [serverUrl, orgSlug, userId],
  );

  const statusQuery = useQuery<
    HrSelfKioskPinStatusResult,
    Error & { reason?: KioskPinFailureReason }
  >({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfKioskPinStatus({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (signal.aborted || !isScopeActive(callScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (shouldEscalateKioskPinScopeFailure(outcome.reason)) {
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
    staleTime: 30_000,
  });

  const refetchStatus = statusQuery.refetch;
  useEffect(() => {
    if (refreshSignal !== lastRefreshSignalRef.current) {
      lastRefreshSignalRef.current = refreshSignal;
      if (!isReadOnly && isActive) {
        void refetchStatus();
      }
    }
  }, [refreshSignal, isReadOnly, isActive, refetchStatus]);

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
      await qc.invalidateQueries({ queryKey: hrSelfKioskPinStatusScopeKey(serverUrl, orgSlug) });
      await refetchStatus();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }, [isReadOnly, verifyingMfa, qc, serverUrl, orgSlug, refetchStatus]);

  async function handleSubmitPin() {
    if (saving || isReadOnly || employeeStatus === 'ended') return;
    const callScope = scopeRef.current;
    const draftPin = pinInput;
    const draftConfirm = confirmPinInput;
    const localValidation = buildSelfKioskPinSetInput({
      pin: draftPin,
      confirmPin: draftConfirm,
    });
    if (!localValidation.ok) {
      setFeedback({
        tone: 'warn',
        text: t(kioskPinFailureMessageKey(localValidation.reason)),
      });
      return;
    }
    // Clear in-memory TextInput buffers immediately before awaiting network I/O.
    wipePinBuffers();
    setSaving(true);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);
    setFeedback(null);
    try {
      const outcome = await submitHrSelfKioskPinSet(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { pin: draftPin, confirmPin: draftConfirm },
      );
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
          setMfaFeedback(null);
          setFeedback({ tone: 'warn', text: t('stepUp.kernelMfaPrompt') });
          return;
        }
        if (shouldEscalateKioskPinScopeFailure(outcome.reason)) {
          onScopeRevoked?.(outcome.reason);
          return;
        }
        setFeedback({
          tone:
            outcome.reason === 'invalid-pin' ||
            outcome.reason === 'pin-mismatch' ||
            outcome.reason === 'employee-ended'
              ? 'warn'
              : 'danger',
          text: t(kioskPinFailureMessageKey(outcome.reason)),
        });
        return;
      }

      setSheetOpen(false);
      setFeedback({
        tone: 'info',
        text: t('hr.kiosk.pin.savedSuccess', { code: outcome.value.kioskCode }),
      });
      await qc.invalidateQueries({ queryKey: hrSelfKioskPinStatusScopeKey(serverUrl, orgSlug) });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        wipePinBuffers();
        setSaving(false);
      }
    }
  }

  function handleToggleSheet() {
    if (sheetOpen) {
      wipePinBuffers();
      setSheetOpen(false);
      return;
    }
    setFeedback(null);
    setSheetOpen(true);
  }

  if (isReadOnly) return null;

  const isForcedOpen = initialOpen || openSignal > 0;
  const isStaleError = statusQuery.isError && statusQuery.error.message === 'stale-session';
  const statusErrorReason: KioskPinFailureReason | null =
    statusQuery.isError && !isStaleError ? (statusQuery.error.reason ?? 'refused') : null;
  const status = statusQuery.data;
  // Zero-clutter default: hide the kiosk PIN card when org has no kiosk enabled and user has no PIN.
  if (
    !statusQuery.isPending &&
    status &&
    !status.kioskEnabled &&
    !status.hasPin &&
    !isForcedOpen
  ) {
    return null;
  }
  // Always hide the optional Kiosk PIN card on forbidden or not-linked responses, even on deep link.
  if (statusErrorReason === 'forbidden' || statusErrorReason === 'not-linked') {
    return null;
  }
  if (statusQuery.isError && !isForcedOpen && statusErrorReason !== 'kernel-step-up') {
    return null;
  }
  if (statusQuery.isPending && !isForcedOpen) {
    return null;
  }

  const isEnded = employeeStatus === 'ended';

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: status?.isLocked ? palette.warning : palette.border,
          backgroundColor: palette.surface,
          gap: 10,
        },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.kiosk.pin.title')}
          </Text>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.kiosk.pin.subtitle')}
          </Text>
        </View>
        {status ? (
          <Badge
            tone={status.isLocked ? 'warn' : status.hasPin ? 'success' : 'info'}
            label={
              status.isLocked
                ? t('hr.kiosk.pin.statusLocked')
                : status.hasPin
                  ? t('hr.kiosk.pin.statusSet')
                  : t('hr.kiosk.pin.statusUnset')
            }
          />
        ) : null}
      </View>

      {statusQuery.isPending ? (
        <View style={{ paddingVertical: 10, alignItems: 'center', gap: 6 }}>
          <ActivityIndicator accessibilityLabel={t('hr.kiosk.pin.loading')} />
          <Body tone="muted">{t('hr.kiosk.pin.loading')}</Body>
        </View>
      ) : statusErrorReason ? (
        <Banner tone={statusErrorReason === 'kernel-step-up' ? 'warn' : 'danger'}>
          <Body tone={statusErrorReason === 'kernel-step-up' ? 'warning' : 'danger'}>
            {statusErrorReason === 'kernel-step-up'
              ? t('stepUp.kernelMfaPrompt')
              : t(kioskPinFailureMessageKey(statusErrorReason))}
          </Body>
          {statusErrorReason === 'kernel-step-up' ? (
            <>
              {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
                onPress={() => void handleVerifyMfa()}
              />
            </>
          ) : (
            <SecondaryButton label={t('home.retry')} onPress={() => void refetchStatus()} />
          )}
        </Banner>
      ) : status ? (
        <View style={{ gap: 8 }}>
          {status.kioskCode ? (
            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
              {t('hr.kiosk.pin.kioskCodeLabel', { code: status.kioskCode })}
            </Text>
          ) : (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.kiosk.pin.kioskCodeAutoHint')}
            </Text>
          )}

          {status.updatedAt ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.kiosk.pin.updatedAtHint', {
                at: formatDateTimeShort(status.updatedAt, locale),
              })}
            </Text>
          ) : null}

          {status.isLocked && status.lockedUntil ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('hr.kiosk.pin.lockedUntilHint', {
                  until: formatDateTimeShort(status.lockedUntil, locale),
                })}
              </Body>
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

          {isEnded ? (
            <Body tone="muted">{t('hr.kiosk.pin.endedReadOnly')}</Body>
          ) : (
            <SecondaryButton
              label={
                sheetOpen
                  ? t('hr.kiosk.pin.closeBtn')
                  : status.hasPin
                    ? t('hr.kiosk.pin.manageBtn')
                    : t('hr.kiosk.pin.openBtn')
              }
              expanded={sheetOpen}
              disabled={saving}
              onPress={handleToggleSheet}
            />
          )}

          {sheetOpen && !isEnded ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.kiosk.pin.privacyNotice')}
              </Text>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('hr.kiosk.pin.pinLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('hr.kiosk.pin.pinLabel')}
                  value={pinInput}
                  onChangeText={(next) => setPinInput(next.replace(/[^0-9]/g, '').slice(0, 6))}
                  secureTextEntry
                  contextMenuHidden
                  keyboardType="number-pad"
                  maxLength={6}
                  autoComplete="off"
                  textContentType="none"
                  editable={!saving}
                  placeholder={t('hr.kiosk.pin.pinPlaceholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      color: palette.text,
                    },
                  ]}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('hr.kiosk.pin.confirmLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('hr.kiosk.pin.confirmLabel')}
                  value={confirmPinInput}
                  onChangeText={(next) =>
                    setConfirmPinInput(next.replace(/[^0-9]/g, '').slice(0, 6))
                  }
                  secureTextEntry
                  contextMenuHidden
                  keyboardType="number-pad"
                  maxLength={6}
                  autoComplete="off"
                  textContentType="none"
                  editable={!saving}
                  placeholder={t('hr.kiosk.pin.confirmPlaceholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      color: palette.text,
                    },
                  ]}
                />
              </View>

              <PrimaryButton
                label={saving ? t('hr.kiosk.pin.saving') : t('hr.kiosk.pin.saveBtn')}
                busy={saving}
                disabled={saving || pinInput.length < 4 || confirmPinInput.length < 4}
                onPress={() => void handleSubmitPin()}
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
