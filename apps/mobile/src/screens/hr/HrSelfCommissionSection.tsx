// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Stage 39C Rep Self-Service Commission Statement section (mounted in HrSelfGrowthView):
// monthly statement switcher, active plan/tiers, Art. 102 0-VND floor/carryover breakdown,
// payroll sync status, strict salary isolation, auto-hide for non-sales staff, and 5-trigger cache purge (issue #10858).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Text, View } from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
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
  formatCommissionMoney,
  formatCommissionPercent,
  hrSelfCommissionQueryKey,
  hrSelfCommissionScopeKey,
  isNegativeMoney,
  isNonZeroMoney,
  isProgressiveCommissionTier,
  purgeSelfCommissionQueries,
  shouldShowSelfCommissionSection,
  type CommissionFailureReason,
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
  const [hasCommissionAccess, setHasCommissionAccess] = useState(false);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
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
        if (mountedRef.current) {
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
      setSelectedMonth(vietnamCurrentMonth());
      setHasCommissionAccess(false);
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
        if (mountedRef.current) {
          setHasCommissionAccess(false);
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
      setHasCommissionAccess(false);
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

  const statementQuery = useQuery<HrSelfCommissionStatementListResult, QueryError>({
    queryKey: hrSelfCommissionQueryKey(serverUrl, orgSlug, userId, selectedMonth),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfCommissionStatement(actionDeps, {
        periodMonth: selectedMonth,
        limit: 100,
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
    enabled: queryEnabled,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const data = statementQuery.data ?? null;

  // Probe 1 historical line across all months only when current month has no plan and no lines,
  // so reps whose plan expired/archived can still use the month switcher to view past statements
  // while non-sales staff stay cleanly hidden.
  const shouldProbeHistory =
    queryEnabled && !hasCommissionAccess && data !== null && !shouldShowSelfCommissionSection(data);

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

  const { refetch: refetchStatement } = statementQuery;
  const { refetch: refetchHistoryProbe } = historyProbeQuery;

  useEffect(() => {
    if (refreshSignal !== lastRefreshSignalRef.current) {
      lastRefreshSignalRef.current = refreshSignal;
      if (queryEnabled) {
        setMfaFeedback(null);
        void refetchStatement();
        if (shouldProbeHistory) {
          void refetchHistoryProbe();
        }
      }
    }
  }, [refreshSignal, queryEnabled, shouldProbeHistory, refetchStatement, refetchHistoryProbe]);

  useEffect(() => {
    if (
      shouldShowSelfCommissionSection(data) ||
      shouldShowSelfCommissionSection(historyProbeQuery.data ?? null)
    ) {
      setHasCommissionAccess(true);
    }
  }, [data, historyProbeQuery.data]);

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
  const summary = data?.summary ?? null;
  const items = data?.items ?? [];
  const showArt102Banner = Boolean(
    summary && (summary.art102FloorApplied || isNonZeroMoney(summary.carryoverClawbackVnd)),
  );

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
              onPress={() => setSelectedMonth((cur) => stepYearMonth(cur, -1))}
            />
          </View>
          {selectedMonth !== currentMonth ? (
            <View style={{ flex: 1, minWidth: 112 }}>
              <SecondaryButton
                label={t('hr.commission.self.currentMonth')}
                disabled={isReadOnly}
                onPress={() => setSelectedMonth(currentMonth)}
              />
            </View>
          ) : null}
          <View style={{ flex: 1, minWidth: 112 }}>
            <SecondaryButton
              label={t('hr.commission.self.nextMonth')}
              accessibilityLabel={t('hr.commission.self.nextMonthA11y')}
              disabled={isReadOnly}
              onPress={() => setSelectedMonth((cur) => stepYearMonth(cur, 1))}
            />
          </View>
        </View>
      </View>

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
      ) : queryErrorReason !== null && queryErrorReason !== 'kernel-step-up' ? (
        <Banner tone="danger">
          <Body tone="danger">{t(commissionFailureMessageKey(queryErrorReason))}</Body>
          <SecondaryButton
            label={t('home.retry')}
            disabled={isReadOnly}
            onPress={() => void statementQuery.refetch()}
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
                {t('hr.commission.self.empty', { month: selectedMonth })}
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
