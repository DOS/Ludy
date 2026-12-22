// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Stage 39D Owner/Admin Payroll Budget Forecast Card for HrOpsCommandView (issue #11138):
// biometric/passcode gated via createBudgetForecastGate (createPayrollCloseGate discipline),
// monthly burn vs budget variance, Payroll % of Revenue with Finance-off manual target fallback,
// 60-day cash-cliff warning, auto-hidden empty department/branch splits, Ly 3 deterministic llmCost: 0
// risk badges, optional task-framed Ly brief with 100% AI-off parity, and immediate memory purge.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ActivityIndicator, AppState, Text, View } from 'react-native';
import type { LocalAuthPort } from '../../auth/session.ts';
import { deviceLocalAuth } from '../../platform/local-auth.ts';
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
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadHrBudgetForecast, requestHrBudgetBrief } from './budget-forecast-actions.ts';
import {
  budgetActualSourceMessageKey,
  budgetBriefAiReasonMessageKey,
  budgetBriefAiReasonTone,
  budgetCheckCodeMessageKey,
  budgetCheckTone,
  budgetCliffReasonMessageKey,
  budgetForecastFailureMessageKey,
  budgetRevenueSourceMessageKey,
  budgetRevenueSourceTone,
  budgetVarianceStatusMessageKey,
  budgetVarianceStatusTone,
  buildDeterministicBudgetBrief,
  canViewBudgetForecast,
  createBudgetForecastGate,
  filterBudgetCliffReasonsForPack,
  formatBudgetDecimal,
  formatBudgetVnd,
  formatSignedBudgetDecimal,
  formatUnsignedBudgetVnd,
  getVisibleBranchSplits,
  getVisibleDepartmentSplits,
  HR_BUDGET_DEFAULT_HORIZON,
  HR_BUDGET_HORIZON_OPTIONS,
  hrBudgetForecastQueryKey,
  isNegativeDecimal,
  purgeBudgetForecastQueries,
  resolveDeterministicBudgetChecks,
  shouldShowTetCliffCallout,
  type BudgetForecastFailureReason,
  type HrBudgetBriefResult,
  type HrBudgetForecastResult,
  type HrBudgetHorizonMonths,
  type HrBudgetScopeVariance,
} from './budget-forecast-model.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  isGlobalHrPack,
  resolveHrCurrency,
  resolveHrLocalizationPack,
  type HrLocalizationPack,
} from './currency.ts';

export interface HrBudgetForecastCardProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  isActive: boolean;
  isReadOnly: boolean;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
  localAuth?: LocalAuthPort;
}

type QueryError = Error & { reason?: BudgetForecastFailureReason };

function ScopeSplitRow(props: {
  row: HrBudgetScopeVariance;
  locale: Locale;
  currency: string;
}) {
  const { row, locale, currency } = props;
  const palette = usePalette();
  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.background, gap: 4 },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
          {row.scopeName}
        </Text>
        <Badge
          tone={budgetVarianceStatusTone(row.status)}
          label={t(budgetVarianceStatusMessageKey(row.status))}
        />
      </View>
      <Text style={[styles.meta, { color: palette.text }]}>
        {row.budgetCapVnd !== null
          ? t('hr.ops.budget.splits.rowAmounts', {
              committed: formatBudgetVnd(row.actualPlusCommittedVnd, locale, currency),
              cap: formatBudgetVnd(row.budgetCapVnd, locale, currency),
            })
          : t('hr.ops.budget.splits.rowNoCap', {
              committed: formatBudgetVnd(row.actualPlusCommittedVnd, locale, currency),
            })}
      </Text>
      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.ops.budget.splits.rowHeadcount', {
          active: String(row.activeHeadcount),
          offers: String(row.committedOfferHeadcount),
          approved: String(row.approvedHeadcount),
        })}
      </Text>
    </View>
  );
}

export function HrBudgetForecastCard(props: HrBudgetForecastCardProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    isActive,
    isReadOnly,
    onScopeRevoked,
    localAuth = deviceLocalAuth,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const canAccess = canViewBudgetForecast(role);

  const [horizonMonths, setHorizonMonths] = useState<HrBudgetHorizonMonths>(
    HR_BUDGET_DEFAULT_HORIZON,
  );
  const [appPhase, setAppPhase] = useState<'active' | 'inactive' | 'background'>(() =>
    AppState.currentState === 'active'
      ? 'active'
      : AppState.currentState === 'background'
        ? 'background'
        : 'inactive',
  );
  const isAppActive = appPhase === 'active';
  const isBackgrounded = appPhase === 'background';

  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const [briefBusy, setBriefBusy] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [briefNeedsMfa, setBriefNeedsMfa] = useState(false);
  const [briefState, setBriefState] = useState<{
    scopeKey: string;
    dataUpdatedAt: number;
    data: HrBudgetBriefResult;
  } | null>(null);

  const mountedRef = useRef(true);
  const briefReqRef = useRef(0);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const isAppActiveRef = useRef(isAppActive);
  isAppActiveRef.current = isAppActive;
  const isBackgroundedRef = useRef(isBackgrounded);
  isBackgroundedRef.current = isBackgrounded;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const canAccessRef = useRef(canAccess);
  canAccessRef.current = canAccess;
  const localAuthRef = useRef(localAuth);
  localAuthRef.current = localAuth;

  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const gateScopeKey = `${currentScope}:${role}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  const briefScopeKey = `${gateScopeKey}:${horizonMonths}:${locale}`;
  const briefScopeRef = useRef(briefScopeKey);
  briefScopeRef.current = briefScopeKey;

  const clearBriefMemory = useCallback(() => {
    briefReqRef.current += 1;
    setBriefBusy(false);
    setBriefError(null);
    setBriefNeedsMfa(false);
    setBriefState(null);
    setMfaFeedback(null);
  }, []);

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

  const budgetGate = useMemo(
    () =>
      createBudgetForecastGate({
        authenticate: (prompt) => localAuthRef.current.authenticate(prompt),
        level: () => localAuthRef.current.level(),
        purgeQueries: () => {
          purgeBudgetForecastQueries(qc);
        },
        isScopeActive: () =>
          mountedRef.current &&
          canAccessRef.current &&
          !isReadOnlyRef.current &&
          isActiveRef.current &&
          !isBackgroundedRef.current &&
          isTenantScopeCurrent(),
      }),
    [qc, isTenantScopeCurrent],
  );

  const gateState = useSyncExternalStore(
    budgetGate.subscribe,
    budgetGate.snapshot,
    budgetGate.snapshot,
  );

  const isUnlocked =
    canAccess &&
    !isReadOnly &&
    isActive &&
    isAppActive &&
    gateState.status === 'unlocked' &&
    gateState.scopeKey === gateScopeKey;

  // Trigger 1: unmount purge + lock
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      budgetGate.lock('tab-leave');
    };
  }, [budgetGate]);

  // Trigger 2: AppState inactive / background immediate lock + memory wipe
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const nextPhase =
        nextState === 'active'
          ? 'active'
          : nextState === 'background'
            ? 'background'
            : 'inactive';
      isAppActiveRef.current = nextPhase === 'active';
      isBackgroundedRef.current = nextPhase === 'background';
      setAppPhase(nextPhase);
      if (nextPhase === 'background') {
        budgetGate.lock('app-background');
        if (mountedRef.current) clearBriefMemory();
      } else if (nextPhase === 'inactive' && budgetGate.snapshot().status === 'unlocked') {
        budgetGate.lock('app-background');
        if (mountedRef.current) clearBriefMemory();
      }
    });
    return () => subscription.remove();
  }, [budgetGate, clearBriefMemory]);

  // Trigger 4: session lock / revocation immediate lock + memory wipe
  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        budgetGate.lock('session-inactive');
        if (mountedRef.current) clearBriefMemory();
      }
    });
  }, [budgetGate, isTenantScopeCurrent, clearBriefMemory]);

  // Triggers 1, 3, 4: sync tab, org/role, app, and session context
  useEffect(() => {
    budgetGate.syncContext({
      scopeKey: gateScopeKey,
      isActiveTab: isActive && canAccess,
      isAppActive,
      isBackgrounded,
      isSessionActive: !isReadOnly && isTenantScopeCurrent(),
    });
    if (!isActive || !canAccess || isReadOnly) {
      clearBriefMemory();
    }
  }, [
    budgetGate,
    gateScopeKey,
    isActive,
    canAccess,
    isAppActive,
    isBackgrounded,
    isReadOnly,
    isTenantScopeCurrent,
    clearBriefMemory,
  ]);

  // Clear stale brief whenever horizon or locale changes
  useEffect(() => {
    clearBriefMemory();
  }, [horizonMonths, locale, currentScope, clearBriefMemory]);

  const forecastQueryKey = useMemo(
    () => hrBudgetForecastQueryKey(serverUrl, orgSlug, userId, horizonMonths),
    [serverUrl, orgSlug, userId, horizonMonths],
  );

  const isLiveUnlocked = useCallback((): boolean => {
    const snap = budgetGate.snapshot();
    return (
      mountedRef.current &&
      canAccessRef.current &&
      isActiveRef.current &&
      isAppActiveRef.current &&
      !isReadOnlyRef.current &&
      snap.status === 'unlocked' &&
      snap.scopeKey === gateScopeKey &&
      isTenantScopeCurrent()
    );
  }, [budgetGate, gateScopeKey, isTenantScopeCurrent]);

  // Strictly zero prefetch while locked or for non-owner/admin roles.
  const forecastQuery = useQuery<HrBudgetForecastResult, QueryError>({
    queryKey: forecastQueryKey,
    queryFn: async ({ signal }) => {
      if (signal.aborted || !isLiveUnlocked()) {
        purgeBudgetForecastQueries(qc);
        throw new Error('stale-session');
      }

      const outcome = await loadHrBudgetForecast(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        role,
        { horizonMonths },
      );

      if (signal.aborted || !isLiveUnlocked()) {
        purgeBudgetForecastQueries(qc);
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
    enabled: isUnlocked,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

  const handleUnlock = useCallback(() => {
    if (!canAccess || isReadOnly) return;
    clearBriefMemory();
    const promptCurrency = resolveHrCurrency(baseCurrency);
    const unlockPrompt = isGlobalHrPack(localizationPack)
      ? t('hr.ops.budget.global.unlockPrompt', { currency: promptCurrency })
      : t('hr.ops.budget.unlockPrompt');
    void budgetGate.unlock(gateScopeKey, unlockPrompt);
  }, [canAccess, isReadOnly, clearBriefMemory, budgetGate, gateScopeKey, baseCurrency, localizationPack]);

  const handleHide = useCallback(() => {
    budgetGate.lock('user-hide');
    clearBriefMemory();
  }, [budgetGate, clearBriefMemory]);

  const handleRefresh = useCallback(() => {
    if (!isLiveUnlocked()) return;
    clearBriefMemory();
    void forecastQuery.refetch();
  }, [isLiveUnlocked, clearBriefMemory, forecastQuery]);

  const handleVerifyMfa = useCallback(async () => {
    if (isReadOnly || verifyingMfa || !canAccess) return;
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
      setBriefNeedsMfa(false);
      setBriefError(null);
      if (isLiveUnlocked()) {
        await forecastQuery.refetch();
      }
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }, [isReadOnly, verifyingMfa, canAccess, isLiveUnlocked, forecastQuery]);

  const forecastData = isUnlocked ? (forecastQuery.data ?? null) : null;
  const isStaleError = forecastQuery.isError && forecastQuery.error.message === 'stale-session';
  const errorReason =
    isUnlocked && forecastQuery.isError && !isStaleError
      ? (forecastQuery.error.reason ?? 'refused')
      : null;

  const visibleBrief =
    isUnlocked &&
    briefState &&
    briefState.scopeKey === briefScopeKey &&
    briefState.dataUpdatedAt === forecastQuery.dataUpdatedAt
      ? briefState.data
      : null;

  const handleRequestBrief = useCallback(async () => {
    if (!isUnlocked || !forecastData || briefBusy) return;
    const callScope = scopeRef.current;
    const callBriefScope = briefScopeRef.current;
    const callUpdatedAt = forecastQuery.dataUpdatedAt;
    const reqId = ++briefReqRef.current;
    setBriefBusy(true);
    setBriefError(null);
    setBriefNeedsMfa(false);

    try {
      const outcome = await requestHrBudgetBrief(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        role,
        {
          legalEntityId: forecastData.legalEntityId,
          startMonth: forecastData.startMonth,
          horizonMonths: forecastData.horizonMonths,
          lang: locale,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== callScope ||
        briefScopeRef.current !== callBriefScope ||
        briefReqRef.current !== reqId ||
        budgetGate.snapshot().status !== 'unlocked'
      ) {
        return;
      }

      if (outcome.ok) {
        setBriefState({
          scopeKey: callBriefScope,
          dataUpdatedAt: callUpdatedAt,
          data: outcome.value,
        });
        return;
      }

      if (outcome.reason === 'auth' || outcome.reason === 'module-disabled') {
        onScopeRevoked?.(outcome.reason);
        setBriefError(t(budgetForecastFailureMessageKey(outcome.reason)));
        return;
      }

      if (outcome.reason === 'kernel-step-up') {
        setBriefNeedsMfa(true);
        setBriefError(t('stepUp.kernelMfaPrompt'));
        return;
      }

      if (outcome.reason === 'forbidden') {
        budgetGate.lock('session-inactive');
        clearBriefMemory();
        return;
      }

      if (outcome.reason === 'validation') {
        setBriefError(t(budgetForecastFailureMessageKey(outcome.reason)));
        return;
      }

      // Graceful 100% deterministic AI-off fallback on transient or rate-limit errors.
      const fallbackReason = outcome.reason === 'rate-limited' ? 'rate_limited' : 'unavailable';
      setBriefError(t(budgetForecastFailureMessageKey(outcome.reason)));
      setBriefState({
        scopeKey: callBriefScope,
        dataUpdatedAt: callUpdatedAt,
        data: buildDeterministicBudgetBrief(forecastData, locale, fallbackReason, baseCurrency),
      });
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === callScope &&
        briefReqRef.current === reqId
      ) {
        setBriefBusy(false);
      }
    }
  }, [
    isUnlocked,
    forecastData,
    briefBusy,
    forecastQuery.dataUpdatedAt,
    client,
    isReadOnly,
    role,
    locale,
    baseCurrency,
    budgetGate,
    onScopeRevoked,
    clearBriefMemory,
  ]);

  // Strictly owner/admin only: never rendered for member or viewer.
  if (!canAccess) {
    return null;
  }

  const gateErrorText =
    gateState.lastError === 'biometric-cancelled'
      ? t('hr.ops.budget.gateError.cancelled')
      : gateState.lastError === 'no-device-lock'
        ? t('hr.ops.budget.gateError.noDeviceLock')
        : gateState.lastError === 'biometric-error'
          ? t('hr.ops.budget.gateError.failed')
          : null;

  const effectiveCurrency = resolveHrCurrency(forecastData?.currency, baseCurrency);
  const effectivePack = resolveHrLocalizationPack(forecastData?.localizationPack, localizationPack);
  const isGlobalMode = isGlobalHrPack(effectivePack);

  const deterministicChecks = forecastData ? resolveDeterministicBudgetChecks(forecastData) : [];
  const departmentSplits = forecastData ? getVisibleDepartmentSplits(forecastData) : [];
  const branchSplits = forecastData ? getVisibleBranchSplits(forecastData) : [];

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.ops.budget.title')}</SectionHeading>
          <Body tone="muted">{t('hr.ops.budget.subtitle')}</Body>
        </View>
      </View>

      <View style={styles.actionsRow}>
        <Badge tone="info" label={t('hr.ops.budget.ownerOnlyBadge')} />
        <Badge
          tone="info"
          label={
            isGlobalMode
              ? t('hr.ops.budget.global.zeroCostBadge')
              : t('hr.ops.budget.zeroCostBadge')
          }
        />
        {isGlobalMode ? (
          <>
            <Badge tone="info" label={t('hr.ops.budget.global.modeBadge')} />
            <Badge
              tone="info"
              label={t('hr.ops.budget.global.currencyBadge', { currency: effectiveCurrency })}
            />
          </>
        ) : null}
      </View>

      {!isUnlocked ? (
        <View style={{ gap: 8 }}>
          <Body tone="muted">
            {isGlobalMode
              ? t('hr.ops.budget.global.lockedNotice', { currency: effectiveCurrency })
              : t('hr.ops.budget.lockedNotice')}
          </Body>
          {gateErrorText ? (
            <Banner tone="warn">
              <Body tone="warning">{gateErrorText}</Body>
            </Banner>
          ) : null}
          <PrimaryButton
            label={
              gateState.status === 'unlocking'
                ? t('hr.ops.budget.unlocking')
                : isGlobalMode
                  ? t('hr.ops.budget.global.unlockButton', { currency: effectiveCurrency })
                  : t('hr.ops.budget.unlockButton')
            }
            busy={gateState.status === 'unlocking'}
            disabled={isReadOnly || gateState.status === 'unlocking'}
            onPress={handleUnlock}
          />
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <View style={styles.row}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.ops.budget.horizonLabel')}
            </Text>
            <View style={styles.actionsRow}>
              {HR_BUDGET_HORIZON_OPTIONS.map((monthsOption) => (
                <ChoiceChip
                  key={monthsOption}
                  label={t('hr.ops.budget.horizonOption', { months: String(monthsOption) })}
                  selected={horizonMonths === monthsOption}
                  disabled={forecastQuery.isFetching || briefBusy}
                  onPress={() => setHorizonMonths(monthsOption)}
                />
              ))}
            </View>
          </View>

          <View style={styles.actionsRow}>
            <SecondaryButton
              label={t('hr.ops.budget.hideButton')}
              onPress={handleHide}
            />
            <SecondaryButton
              label={t('hr.ops.budget.refresh')}
              busy={forecastQuery.isFetching && !forecastQuery.isPending}
              disabled={isReadOnly || forecastQuery.isFetching}
              onPress={handleRefresh}
            />
          </View>

          {forecastQuery.isPending ? (
            <View style={{ paddingVertical: 12, alignItems: 'center', gap: 6 }}>
              <ActivityIndicator accessibilityLabel={t('hr.ops.budget.loading')} />
              <Body tone="muted">{t('hr.ops.budget.loading')}</Body>
            </View>
          ) : errorReason === 'kernel-step-up' ? (
            <Banner tone="warn">
              <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
              {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
                onPress={() => void handleVerifyMfa()}
              />
            </Banner>
          ) : errorReason ? (
            <Banner tone="danger">
              <Body tone="danger">{t(budgetForecastFailureMessageKey(errorReason))}</Body>
              <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
            </Banner>
          ) : forecastData ? (
            <View style={{ gap: 10 }}>
              <View style={styles.actionsRow}>
                <Badge
                  tone="info"
                  label={t('hr.ops.budget.periodBadge', {
                    month: forecastData.startMonth,
                    months: String(forecastData.horizonMonths),
                  })}
                />
                <Badge
                  tone={budgetVarianceStatusTone(forecastData.currentMonthVariance.status)}
                  label={t(budgetVarianceStatusMessageKey(forecastData.currentMonthVariance.status))}
                />
              </View>

              {forecastData.currentMonthVariance.status === 'no_budget' ? (
                <Banner tone="info">
                  <Body tone="muted">{t('hr.ops.budget.noBudgetHint')}</Body>
                </Banner>
              ) : null}

              {/* Monthly Payroll Burn vs Budget Variance */}
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {t('hr.ops.budget.variance.title', {
                      month: forecastData.currentMonthVariance.month,
                    })}
                  </Text>
                  <Badge
                    tone="info"
                    label={t(
                      budgetActualSourceMessageKey(
                        forecastData.currentMonthVariance.actualSource,
                      ),
                    )}
                  />
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.ops.budget.variance.burnLabel')}
                </Text>
                <Text style={[styles.amount, { color: palette.text }]}>
                  {formatBudgetVnd(
                    forecastData.currentMonthVariance.actualPlusCommittedVnd,
                    locale,
                    effectiveCurrency,
                  )}
                </Text>

                <Text style={[styles.meta, { color: palette.text }]}>
                  {forecastData.currentMonthVariance.budgetCapVnd !== null
                    ? t('hr.ops.budget.variance.capLabel', {
                        cap: formatBudgetVnd(
                          forecastData.currentMonthVariance.budgetCapVnd,
                          locale,
                          effectiveCurrency,
                        ),
                      })
                    : t('hr.ops.budget.variance.noCapLabel')}
                </Text>

                {forecastData.currentMonthVariance.varianceVsCommittedVnd !== null ? (
                  <Text
                    style={[
                      styles.meta,
                      {
                        color:
                          isNegativeDecimal(
                            forecastData.currentMonthVariance.varianceVsCommittedVnd,
                          ) || forecastData.currentMonthVariance.status === 'over_budget'
                            ? palette.danger
                            : forecastData.currentMonthVariance.status === 'near_cap'
                              ? palette.warning
                              : palette.success,
                        fontWeight: '600',
                      },
                    ]}
                  >
                    {isNegativeDecimal(forecastData.currentMonthVariance.varianceVsCommittedVnd)
                      ? t('hr.ops.budget.variance.deltaOver', {
                          amount: formatUnsignedBudgetVnd(
                            forecastData.currentMonthVariance.varianceVsCommittedVnd,
                            locale,
                            effectiveCurrency,
                          ),
                        })
                      : t('hr.ops.budget.variance.deltaRemaining', {
                          amount: formatUnsignedBudgetVnd(
                            forecastData.currentMonthVariance.varianceVsCommittedVnd,
                            locale,
                            effectiveCurrency,
                          ),
                        })}
                  </Text>
                ) : null}

                {forecastData.currentMonthVariance.utilizationCommittedPct !== null ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.ops.budget.variance.utilizationLabel', {
                      pct: formatBudgetDecimal(
                        forecastData.currentMonthVariance.utilizationCommittedPct,
                        locale,
                      ),
                    })}
                  </Text>
                ) : null}

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.ops.budget.variance.breakdown', {
                    actual: formatBudgetVnd(
                      forecastData.currentMonthVariance.actualPayrollVnd,
                      locale,
                      effectiveCurrency,
                    ),
                    committed: formatBudgetVnd(
                      forecastData.currentMonthVariance.committedOffersVnd,
                      locale,
                      effectiveCurrency,
                    ),
                    planned: formatBudgetVnd(
                      forecastData.currentMonthVariance.plannedHiresVnd,
                      locale,
                      effectiveCurrency,
                    ),
                  })}
                </Text>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.ops.budget.variance.headcountMeta', {
                    active: String(forecastData.currentMonthVariance.activeHeadcount),
                    offers: String(forecastData.currentMonthVariance.committedOfferHeadcount),
                    approved: String(forecastData.currentMonthVariance.approvedHeadcount),
                  })}
                </Text>
              </View>

              {/* Payroll % of Revenue with Finance-off manual target fallback indicator */}
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {t('hr.ops.budget.revenue.title')}
                  </Text>
                  <Badge
                    tone={budgetRevenueSourceTone(forecastData.revenueBridge.revenueSource)}
                    label={t(
                      budgetRevenueSourceMessageKey(
                        forecastData.revenueBridge.revenueSource,
                        forecastData.revenueBridge.financeAppEnabled,
                      ),
                    )}
                  />
                </View>

                {forecastData.revenueBridge.payrollPctOfRevenue !== null ? (
                  <View style={{ gap: 4 }}>
                    <View style={styles.row}>
                      <Text
                        style={[
                          styles.amount,
                          {
                            color: forecastData.revenueBridge.exceedsTargetRatio
                              ? palette.danger
                              : palette.text,
                          },
                        ]}
                      >
                        {t('hr.ops.budget.revenue.ratioValue', {
                          pct: formatBudgetDecimal(
                            forecastData.revenueBridge.payrollPctOfRevenue,
                            locale,
                          ),
                        })}
                      </Text>
                      {forecastData.revenueBridge.exceedsTargetRatio ? (
                        <Badge tone="danger" label={t('hr.ops.budget.revenue.exceedsBadge')} />
                      ) : null}
                    </View>

                    {forecastData.revenueBridge.monthlyRevenueVnd !== null ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {forecastData.revenueBridge.targetPayrollPctOfRevenue !== null
                          ? t('hr.ops.budget.revenue.targetMeta', {
                              target: formatBudgetDecimal(
                                forecastData.revenueBridge.targetPayrollPctOfRevenue,
                                locale,
                              ),
                              revenue: formatBudgetVnd(
                                forecastData.revenueBridge.monthlyRevenueVnd,
                                locale,
                                effectiveCurrency,
                              ),
                            })
                          : t('hr.ops.budget.revenue.revenueOnlyMeta', {
                              revenue: formatBudgetVnd(
                                forecastData.revenueBridge.monthlyRevenueVnd,
                                locale,
                                effectiveCurrency,
                              ),
                            })}
                      </Text>
                    ) : null}

                    {forecastData.revenueBridge.variancePctPoints !== null ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.ops.budget.revenue.varianceMeta', {
                          diff: formatSignedBudgetDecimal(
                            forecastData.revenueBridge.variancePctPoints,
                            locale,
                          ),
                        })}
                      </Text>
                    ) : null}

                    {forecastData.revenueBridge.prior3MonthAvgPayrollPct !== null ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.ops.budget.revenue.priorAvgMeta', {
                          avg: formatBudgetDecimal(
                            forecastData.revenueBridge.prior3MonthAvgPayrollPct,
                            locale,
                          ),
                        })}
                      </Text>
                    ) : null}
                  </View>
                ) : (
                  <Body tone="muted">{t('hr.ops.budget.revenue.unavailableHint')}</Body>
                )}

                {forecastData.revenueBridge.revenueSource === 'manual_target' ? (
                  <Banner tone="warn">
                    <Body tone="warning">
                      {forecastData.revenueBridge.financeAppEnabled
                        ? t('hr.ops.budget.revenue.manualNoRevenueHint')
                        : t('hr.ops.budget.revenue.manualFallbackHint')}
                    </Body>
                  </Banner>
                ) : null}
              </View>

              {/* 60-Day Cash-Cliff Warning & Horizon Cash Summary */}
              {forecastData.cashCliffs60d.length > 0 ? (
                <Banner tone="warn">
                  <Text style={[styles.cardTitle, { color: palette.warning }]}>
                    {t('hr.ops.budget.cliff.title')}
                  </Text>
                  {forecastData.cashCliffs60d.map((cliff) => {
                    const visibleReasons = filterBudgetCliffReasonsForPack(
                      cliff.reasons,
                      effectivePack,
                    );
                    return (
                      <View key={cliff.month} style={{ gap: 4 }}>
                        <Body tone="warning">
                          {cliff.spikePct !== null
                            ? t('hr.ops.budget.cliff.monthLinePct', {
                                month: cliff.month,
                                projected: formatBudgetVnd(
                                  cliff.projectedOutflowVnd,
                                  locale,
                                  effectiveCurrency,
                                ),
                                spike: formatBudgetVnd(cliff.spikeVnd, locale, effectiveCurrency),
                                pct: formatBudgetDecimal(cliff.spikePct, locale),
                                baseline: formatBudgetVnd(
                                  cliff.baselineMonthlyOutflowVnd,
                                  locale,
                                  effectiveCurrency,
                                ),
                              })
                            : t('hr.ops.budget.cliff.monthLine', {
                                month: cliff.month,
                                projected: formatBudgetVnd(
                                  cliff.projectedOutflowVnd,
                                  locale,
                                  effectiveCurrency,
                                ),
                                spike: formatBudgetVnd(cliff.spikeVnd, locale, effectiveCurrency),
                                baseline: formatBudgetVnd(
                                  cliff.baselineMonthlyOutflowVnd,
                                  locale,
                                  effectiveCurrency,
                                ),
                              })}
                        </Body>
                        {visibleReasons.length > 0 ? (
                          <View style={styles.actionsRow}>
                            {visibleReasons.map((reason) => (
                              <Badge
                                key={`${cliff.month}:${reason}`}
                                tone="warn"
                                label={t(budgetCliffReasonMessageKey(reason))}
                              />
                            ))}
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </Banner>
              ) : (
                <Banner tone="info">
                  <Body tone="muted">{t('hr.ops.budget.cliff.clear')}</Body>
                </Banner>
              )}

              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 4 },
                ]}
              >
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('hr.ops.budget.totals.heading', {
                    months: String(forecastData.horizonMonths),
                  })}
                </Text>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.ops.budget.totals.cashOutflow', {
                    amount: formatBudgetVnd(
                      forecastData.totals.totalCashOutflowVnd,
                      locale,
                      effectiveCurrency,
                    ),
                  })}
                </Text>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.ops.budget.totals.peakMonth', {
                    month: forecastData.totals.peakMonth,
                    amount: formatBudgetVnd(
                      forecastData.totals.peakCashOutflowVnd,
                      locale,
                      effectiveCurrency,
                    ),
                  })}
                </Text>
                {shouldShowTetCliffCallout(
                  forecastData.totals.totalTetPayoutCliffVnd,
                  effectivePack,
                ) ? (
                  <Text style={[styles.meta, { color: palette.warning }]}>
                    {t('hr.ops.budget.totals.tetCliff', {
                      amount: formatBudgetVnd(
                        forecastData.totals.totalTetPayoutCliffVnd,
                        locale,
                        effectiveCurrency,
                      ),
                    })}
                  </Text>
                ) : null}
              </View>

              {/* Auto-hidden Department Splits */}
              {departmentSplits.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.ops.budget.splits.departmentsTitle')}
                  </Text>
                  {departmentSplits.map((row) => (
                    <ScopeSplitRow
                      key={`dept:${row.scopeId ?? row.scopeName}`}
                      row={row}
                      locale={locale}
                      currency={effectiveCurrency}
                    />
                  ))}
                </View>
              ) : null}

              {/* Auto-hidden Branch Splits */}
              {branchSplits.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.ops.budget.splits.branchesTitle')}
                  </Text>
                  {branchSplits.map((row) => (
                    <ScopeSplitRow
                      key={`branch:${row.scopeId ?? row.scopeName}`}
                      row={row}
                      locale={locale}
                      currency={effectiveCurrency}
                    />
                  ))}
                </View>
              ) : null}

              {/* Ly 3 Deterministic llmCost: 0 Risk Badges + Optional Task-Framed Brief */}
              <View
                style={[
                  styles.card,
                  { borderColor: palette.primary, backgroundColor: palette.background, gap: 8 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {t('hr.ops.budget.ly.title')}
                  </Text>
                  <Badge
                    tone="info"
                    label={
                      isGlobalMode
                        ? t('hr.ops.budget.global.zeroCostBadge')
                        : t('hr.ops.budget.zeroCostBadge')
                    }
                  />
                </View>

                <Body tone="muted">
                  {isGlobalMode
                    ? t('hr.ops.budget.global.ly.parityNote')
                    : t('hr.ops.budget.ly.parityNote')}
                </Body>

                <View style={styles.actionsRow}>
                  {deterministicChecks.map((check) => (
                    <Badge
                      key={check.code}
                      tone={budgetCheckTone(check)}
                      label={t(budgetCheckCodeMessageKey(check.code), {
                        count: String(check.count),
                      })}
                    />
                  ))}
                </View>

                <View style={{ gap: 4 }}>
                  {deterministicChecks.map((check) => (
                    <Text
                      key={`summary:${check.code}`}
                      style={[
                        styles.meta,
                        { color: check.severity === 'warn' ? palette.warning : palette.muted },
                      ]}
                    >
                      {`• ${locale === 'en' ? check.summaryEn : check.summaryVi}`}
                    </Text>
                  ))}
                </View>

                <Badge tone="info" label={t('hr.ops.budget.brief.privacyBadge')} />

                <PrimaryButton
                  label={
                    briefBusy ? t('hr.ops.budget.brief.running') : t('hr.ops.budget.brief.button')
                  }
                  busy={briefBusy}
                  disabled={isReadOnly || briefBusy}
                  onPress={() => void handleRequestBrief()}
                />

                {briefNeedsMfa ? (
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

                {briefError && !briefNeedsMfa ? (
                  <Banner tone="warn">
                    <Body tone="warning">{briefError}</Body>
                  </Banner>
                ) : null}

                {visibleBrief ? (
                  <View accessibilityLiveRegion="polite" style={{ gap: 6, paddingTop: 4 }}>
                    <View style={styles.actionsRow}>
                      <Badge
                        tone={budgetBriefAiReasonTone(visibleBrief.ai.reason)}
                        label={t(budgetBriefAiReasonMessageKey(visibleBrief.ai.reason))}
                      />
                      {visibleBrief.ai.ok ? (
                        <Badge tone="warn" label={t('hr.ops.budget.brief.taintedBadge')} />
                      ) : null}
                    </View>

                    {!visibleBrief.ai.ok ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.ops.budget.brief.deterministicNotice')}
                      </Text>
                    ) : null}

                    <Body>{visibleBrief.summary}</Body>

                    {visibleBrief.highlights.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('hr.ops.budget.brief.highlightsTitle')}
                        </Text>
                        {visibleBrief.highlights.map((line, idx) => (
                          <Text
                            key={`hl:${idx}:${line.slice(0, 24)}`}
                            style={[styles.meta, { color: palette.text }]}
                          >
                            {`• ${line}`}
                          </Text>
                        ))}
                      </View>
                    ) : null}

                    {visibleBrief.nextActions.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('hr.ops.budget.brief.nextActionsTitle')}
                        </Text>
                        {visibleBrief.nextActions.map((line, idx) => (
                          <Text
                            key={`act:${idx}:${line.slice(0, 24)}`}
                            style={[styles.meta, { color: palette.muted }]}
                          >
                            {`• ${line}`}
                          </Text>
                        ))}
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.budget.webOnlyHint')}
              </Text>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
