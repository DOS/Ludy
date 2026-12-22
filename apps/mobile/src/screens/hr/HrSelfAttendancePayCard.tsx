// SPDX-License-Identifier: AGPL-3.0-only
// Employee self-service month-to-date Chuyen can qualification tracker and per-worked-day
// allowance accrual card with PIT-exempt cap progress (issue #10362, docs/plan/payroll.md section 38).
// Strictly gated to linked STAFF_ROLES (never viewer, never unlinked); cleanly hidden when
// no active attendance bonus policy or per-worked-day allowance applies.

import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import { Badge, Banner, Body, SecondaryButton } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  formatHrMoney,
  isGlobalHrPack,
  resolveHrCurrency,
  type HrLocalizationPack,
} from './currency.ts';
import { canAccessHrSelfService, formatDecimalString } from './model.ts';
import {
  loadHrSelfAttendancePay,
  type SelfAttendancePayFailureReason,
} from './payroll-close-actions.ts';
import {
  canQuerySelfAttendancePay,
  hrSelfAttendancePayQueryKey,
  isPositiveDecimalString,
  resolveSelfAttendanceBonusTone,
  shouldShowSelfAttendancePayCard,
  type HrSelfAttendancePayResult,
} from './payroll-close-model.ts';

export interface HrSelfAttendancePayCardProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  employeeLinked: boolean;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  month: string;
  isActive: boolean;
  isReadOnly: boolean;
  refreshSignal?: number;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

const DEFAULT_VISIBLE_ALLOWANCES = 3;

export function HrSelfAttendancePayCard(props: HrSelfAttendancePayCardProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    employeeLinked,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    month,
    isActive,
    isReadOnly,
    refreshSignal = 0,
    onScopeRevoked,
  } = props;
  const currency = resolveHrCurrency(baseCurrency);
  const isGlobalMode = isGlobalHrPack(localizationPack);
  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const [showAllAllowances, setShowAllAllowances] = useState(false);

  const mountedRef = useRef(true);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${role}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const lastRefreshSignalRef = useRef(refreshSignal);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setShowAllAllowances(false);
  }, [serverUrl, orgSlug, userId, month]);

  const isScopeActive = useCallback(
    (callScope: string): boolean => {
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

  const canQuery = canQuerySelfAttendancePay({
    role,
    employeeLinked,
    isReadOnly,
    isActive,
  });

  const queryKey = useMemo(
    () => hrSelfAttendancePayQueryKey(serverUrl, orgSlug, userId, month),
    [serverUrl, orgSlug, userId, month],
  );

  const attendancePayQuery = useQuery<
    HrSelfAttendancePayResult,
    Error & { reason?: SelfAttendancePayFailureReason }
  >({
    queryKey,
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfAttendancePay(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { month },
        role,
      );
      if (signal.aborted || !isScopeActive(callScope)) {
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
    enabled: canQuery,
    retry: false,
    staleTime: 15_000,
  });

  const refetchSelfPay = attendancePayQuery.refetch;
  useEffect(() => {
    if (refreshSignal !== lastRefreshSignalRef.current) {
      lastRefreshSignalRef.current = refreshSignal;
      if (canQuery) {
        void refetchSelfPay();
      }
    }
  }, [refreshSignal, canQuery, refetchSelfPay]);

  if (!canAccessHrSelfService(role) || !employeeLinked || isReadOnly) {
    return null;
  }

  if (attendancePayQuery.isPending || attendancePayQuery.isError) {
    return null;
  }

  const data = attendancePayQuery.data;
  // Cleanly hide when no active attendance bonus policy or per-worked-day allowance applies.
  if (!shouldShowSelfAttendancePayCard(data)) {
    return null;
  }

  const bonus = data.attendanceBonus;
  const allowances = data.perWorkedDayAllowances;
  const visibleAllowances = showAllAllowances
    ? allowances
    : allowances.slice(0, DEFAULT_VISIBLE_ALLOWANCES);
  const hasMoreAllowances = allowances.length > DEFAULT_VISIBLE_ALLOWANCES;
  const showMealCap =
    !isGlobalMode &&
    (isPositiveDecimalString(data.perWorkedDayTotals.mealAccruedAmount) ||
      data.perWorkedDayTotals.mealCapExceeded);

  const bonusTone = bonus ? resolveSelfAttendanceBonusTone(bonus) : 'info';
  const unpaidExceeded = bonus
    ? bonus.remainingMargins.unpaidLeaveDaysRemaining.trim().startsWith('-')
    : false;
  const workedTarget = bonus?.thresholds.minWorkedDays ?? null;
  const hasWorkedShortfall =
    workedTarget !== null && bonus
      ? isPositiveDecimalString(bonus.remainingMargins.workedDaysShortfall)
      : false;

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={{ gap: 2 }}>
        <Text style={[styles.cardTitle, { color: palette.text }]}>
          {t('hr.selfAttendancePay.title')}
        </Text>
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('hr.selfAttendancePay.subtitle', {
            month: data.month,
            asOf: formatDateShort(data.asOfDate, locale),
          })}
        </Text>
      </View>

      {bonus ? (
        <View style={{ gap: 8 }}>
          <View style={styles.row}>
            <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
              {t('hr.selfAttendancePay.bonus.heading')}
            </Text>
            <Badge
              tone={bonusTone}
              label={
                bonus.qualified
                  ? t('hr.selfAttendancePay.bonus.status.qualified')
                  : bonus.nearMiss
                    ? t('hr.selfAttendancePay.bonus.status.nearMiss')
                    : t('hr.selfAttendancePay.bonus.status.forfeited')
              }
            />
          </View>

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.selfAttendancePay.bonus.policyLabel', { name: bonus.policyName })}
          </Text>

          <View style={styles.row}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.selfAttendancePay.bonus.amountLabel', {
                amount: formatHrMoney(bonus.bonusAmount, currency, locale),
              })}
            </Text>
            <Text
              style={[
                styles.meta,
                {
                  color: bonus.qualified ? palette.success : palette.warning,
                  fontWeight: '600',
                },
              ]}
            >
              {bonus.qualified
                ? t('hr.selfAttendancePay.bonus.awardedLabel', {
                    amount: formatHrMoney(bonus.awardedAmount, currency, locale),
                  })
                : t('hr.selfAttendancePay.bonus.forfeitedLabel', {
                    amount: formatHrMoney(bonus.forfeitedAmount, currency, locale),
                  })}
            </Text>
          </View>

          {bonus.nearMiss ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.selfAttendancePay.bonus.nearMissBanner')}</Body>
            </Banner>
          ) : null}

          <View style={styles.actionsRow}>
            <Badge
              tone={
                bonus.remainingMargins.lateRemaining < 0
                  ? 'danger'
                  : bonus.remainingMargins.lateRemaining === 0
                    ? 'warn'
                    : 'info'
              }
              label={
                bonus.remainingMargins.lateRemaining < 0
                  ? t('hr.selfAttendancePay.chip.lateExceeded', {
                      used: String(data.metrics.lateCount),
                      max: String(bonus.thresholds.maxLateCount),
                    })
                  : t('hr.selfAttendancePay.chip.late', {
                      used: String(data.metrics.lateCount),
                      max: String(bonus.thresholds.maxLateCount),
                      remaining: String(bonus.remainingMargins.lateRemaining),
                    })
              }
            />
            <Badge
              tone={
                bonus.remainingMargins.earlyLeaveRemaining < 0
                  ? 'danger'
                  : bonus.remainingMargins.earlyLeaveRemaining === 0
                    ? 'warn'
                    : 'info'
              }
              label={
                bonus.remainingMargins.earlyLeaveRemaining < 0
                  ? t('hr.selfAttendancePay.chip.earlyLeaveExceeded', {
                      used: String(data.metrics.earlyLeaveCount),
                      max: String(bonus.thresholds.maxEarlyLeaveCount),
                    })
                  : t('hr.selfAttendancePay.chip.earlyLeave', {
                      used: String(data.metrics.earlyLeaveCount),
                      max: String(bonus.thresholds.maxEarlyLeaveCount),
                      remaining: String(bonus.remainingMargins.earlyLeaveRemaining),
                    })
              }
            />
            <Badge
              tone={
                unpaidExceeded
                  ? 'danger'
                  : isPositiveDecimalString(bonus.remainingMargins.unpaidLeaveDaysRemaining)
                    ? 'info'
                    : 'warn'
              }
              label={
                unpaidExceeded
                  ? t('hr.selfAttendancePay.chip.unpaidLeaveExceeded', {
                      used: formatDecimalString(data.metrics.unpaidLeaveDays, locale) || '0',
                      max: formatDecimalString(bonus.thresholds.maxUnpaidLeaveDays, locale) || '0',
                    })
                  : t('hr.selfAttendancePay.chip.unpaidLeave', {
                      used: formatDecimalString(data.metrics.unpaidLeaveDays, locale) || '0',
                      max: formatDecimalString(bonus.thresholds.maxUnpaidLeaveDays, locale) || '0',
                      remaining:
                        formatDecimalString(
                          bonus.remainingMargins.unpaidLeaveDaysRemaining,
                          locale,
                        ) || '0',
                    })
              }
            />
            <Badge
              tone={workedTarget === null ? 'info' : hasWorkedShortfall ? 'warn' : 'success'}
              label={
                workedTarget === null
                  ? t('hr.selfAttendancePay.chip.workedDaysNoTarget', {
                      worked: formatDecimalString(data.metrics.workedDays, locale) || '0',
                    })
                  : hasWorkedShortfall
                    ? t('hr.selfAttendancePay.chip.workedDaysShortfall', {
                        worked: formatDecimalString(data.metrics.workedDays, locale) || '0',
                        target: formatDecimalString(workedTarget, locale) || '0',
                        shortfall:
                          formatDecimalString(bonus.remainingMargins.workedDaysShortfall, locale) ||
                          '0',
                      })
                    : t('hr.selfAttendancePay.chip.workedDays', {
                        worked: formatDecimalString(data.metrics.workedDays, locale) || '0',
                        target: formatDecimalString(workedTarget, locale) || '0',
                      })
              }
            />
            {!bonus.thresholds.allowMissingCheckout ? (
              <Badge
                tone={data.metrics.missingCheckoutCount > 0 ? 'danger' : 'info'}
                label={
                  data.metrics.missingCheckoutCount > 0
                    ? t('hr.selfAttendancePay.chip.missingCheckoutWarn', {
                        count: String(data.metrics.missingCheckoutCount),
                      })
                    : t('hr.selfAttendancePay.chip.missingCheckoutOk', {
                        count: String(data.metrics.missingCheckoutCount),
                      })
                }
              />
            ) : null}
          </View>
        </View>
      ) : null}

      {allowances.length > 0 ? (
        <View style={{ gap: 8 }}>
          {bonus ? <View style={[styles.divider, { backgroundColor: palette.border }]} /> : null}

          <View style={styles.row}>
            <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
              {t('hr.selfAttendancePay.perDay.heading')}
            </Text>
            <Text style={[styles.amount, { color: palette.text }]}>
              {formatHrMoney(data.perWorkedDayTotals.accruedTotal, currency, locale)}
            </Text>
          </View>

          {!isGlobalMode ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.selfAttendancePay.perDay.taxSplit', {
                exempt: formatHrMoney(data.perWorkedDayTotals.taxExemptTotal, currency, locale),
                taxable: formatHrMoney(data.perWorkedDayTotals.taxableTotal, currency, locale),
              })}
            </Text>
          ) : null}

          {showMealCap ? (
            <View
              style={[
                styles.banner,
                {
                  borderColor: data.perWorkedDayTotals.mealCapExceeded
                    ? palette.warning
                    : palette.border,
                  backgroundColor: palette.background,
                  gap: 4,
                },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                  {t('hr.selfAttendancePay.perDay.mealCapTitle')}
                </Text>
                {data.perWorkedDayTotals.mealCapExceeded ? (
                  <Badge tone="warn" label={t('hr.selfAttendancePay.perDay.capExceededBadge')} />
                ) : null}
              </View>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.selfAttendancePay.perDay.mealCapProgress', {
                  used: formatHrMoney(data.perWorkedDayTotals.mealTaxExemptUsed, currency, locale),
                  limit: formatHrMoney(data.perWorkedDayTotals.mealCapMonthlyLimit, currency, locale),
                  remaining: formatHrMoney(data.perWorkedDayTotals.mealCapRemaining, currency, locale),
                })}
              </Text>
              {data.perWorkedDayTotals.mealCapExceeded ? (
                <Text style={[styles.meta, { color: palette.warning }]}>
                  {t('hr.selfAttendancePay.perDay.mealCapExceeded', {
                    limit: formatHrMoney(
                      data.perWorkedDayTotals.mealCapMonthlyLimit,
                      currency,
                      locale,
                    ),
                  })}
                </Text>
              ) : null}
            </View>
          ) : null}

          <View style={{ gap: 6 }}>
            {visibleAllowances.map((item) => (
              <View
                key={item.allowanceId}
                style={[
                  styles.banner,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 4 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                    {item.label}
                  </Text>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                    {formatHrMoney(item.accruedAmount, currency, locale)}
                  </Text>
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {item.capped && item.prorateCapDays
                    ? t('hr.selfAttendancePay.perDay.itemMetaCapped', {
                        rate: formatHrMoney(item.dailyRate, currency, locale),
                        days: formatDecimalString(item.effectiveDays, locale) || '0',
                        cap: formatDecimalString(item.prorateCapDays, locale) || '0',
                      })
                    : t('hr.selfAttendancePay.perDay.itemMeta', {
                        rate: formatHrMoney(item.dailyRate, currency, locale),
                        days: formatDecimalString(item.effectiveDays, locale) || '0',
                      })}
                </Text>

                {item.capped || item.capExceeded ? (
                  <View style={styles.actionsRow}>
                    {item.capped ? (
                      <Badge tone="info" label={t('hr.selfAttendancePay.perDay.cappedBadge')} />
                    ) : null}
                    {item.capExceeded ? (
                      <Badge
                        tone="warn"
                        label={t('hr.selfAttendancePay.perDay.capExceededBadge')}
                      />
                    ) : null}
                  </View>
                ) : null}

                {!isGlobalMode && isPositiveDecimalString(item.taxableAmount) ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.selfAttendancePay.perDay.itemTaxSplit', {
                      exempt: formatHrMoney(item.taxExemptAmount, currency, locale),
                      taxable: formatHrMoney(item.taxableAmount, currency, locale),
                    })}
                  </Text>
                ) : null}
              </View>
            ))}

            {hasMoreAllowances ? (
              <SecondaryButton
                label={
                  showAllAllowances
                    ? t('hr.selfAttendancePay.perDay.showLess')
                    : t('hr.selfAttendancePay.perDay.showAll', {
                        count: String(allowances.length),
                      })
                }
                expanded={showAllAllowances}
                onPress={() => setShowAllAllowances((prev) => !prev)}
              />
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}
