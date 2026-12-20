// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39A (S39A-3, #10361, docs/plan/payroll.md section 38):
// Employee self-service "Chuyen can" attendance bonus qualification & per-worked-day allowance progress card on /hr/my.
// Cleanly hidden when no active attendance bonus policy and no per-worked-day allowances apply.
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { HrSelfAttendancePayResult } from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, ErrorText, MoneyText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

const REFRESH_ON_MOUNT = {
  staleTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';

export function computeMealCapProgressPct(usedVnd: string, limitVnd: string): number {
  const limit = money(limitVnd);
  if (limit.lessThanOrEqualTo(0)) return 0;
  const used = money(usedVnd);
  if (used.lessThanOrEqualTo(0)) return 0;
  const pct = used.div(limit).times(100);
  if (pct.greaterThanOrEqualTo(100)) return 100;
  return Number(pct.toFixed(0));
}

export interface HrSelfAttendancePayCardProps {
  /** Whether the signed-in member is linked to an employee record. */
  enabled?: boolean | undefined;
  /** Optional month (YYYY-MM). Defaults to current Vietnam month on the server. */
  month?: string | undefined;
  /** Optional override for SSR/unit testing. */
  dataOverride?: HrSelfAttendancePayResult | undefined;
}

export function HrSelfAttendancePayCard({
  enabled = true,
  month,
  dataOverride,
}: HrSelfAttendancePayCardProps) {
  const t = useTranslations('hrMy.attendancePay');
  const f = useFormat();

  const q = useQuery({
    ...orpc.hr.self.attendancePay.get.queryOptions({
      input: month ? { month } : {},
    }),
    enabled: enabled && dataOverride === undefined,
    ...REFRESH_ON_MOUNT,
  });

  if (!enabled && dataOverride === undefined) {
    return null;
  }

  // Avoid layout flash on zero-setup orgs without attendance-bonus policies or per-worked-day allowances.
  if (q.isPending && dataOverride === undefined) {
    return null;
  }

  if (q.error && dataOverride === undefined) {
    return (
      <Card className="block p-4" data-testid="hr-self-attendance-pay-error">
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      </Card>
    );
  }

  const data = dataOverride ?? q.data;
  if (!data) return null;

  const hasBonus = data.attendanceBonus !== null;
  const hasPerDayAllowances = data.perWorkedDayAllowances.length > 0;

  // Cleanly hidden when no active attendance bonus policy or per-worked-day allowance applies.
  if (!hasBonus && !hasPerDayAllowances) {
    return null;
  }

  const bonus = data.attendanceBonus;
  const hasMealAllowance = !money(data.perWorkedDayTotals.mealAccruedAmount).isZero();
  const mealExcessRaw = money(data.perWorkedDayTotals.mealAccruedAmount).minus(
    money(data.perWorkedDayTotals.mealTaxExemptUsed),
  );
  const mealTaxableAmount = toMoney(mealExcessRaw.greaterThan(0) ? mealExcessRaw : money('0'));
  const mealCapPct = computeMealCapProgressPct(
    data.perWorkedDayTotals.mealTaxExemptUsed,
    data.perWorkedDayTotals.mealCapMonthlyLimit,
  );

  const reasonLabel = (code: string): string => {
    switch (code) {
      case 'late_count_exceeded':
        return t('reasons.late_count_exceeded');
      case 'early_leave_count_exceeded':
        return t('reasons.early_leave_count_exceeded');
      case 'unpaid_leave_exceeded':
        return t('reasons.unpaid_leave_exceeded');
      case 'min_worked_days_not_met':
        return t('reasons.min_worked_days_not_met');
      case 'missing_checkout':
        return t('reasons.missing_checkout');
      default:
        return code;
    }
  };

  return (
    <Card
      id="hr-my-attendance-pay"
      tabIndex={-1}
      className="block space-y-4 p-4 outline-none"
      aria-label={t('title')}
      data-testid="hr-self-attendance-pay-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            <Badge variant="secondary" data-testid="hr-self-attendance-pay-month">
              {data.month}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('subtitle', {
              workedDays: data.metrics.workedDays,
              standardDays: data.metrics.standardDays,
              asOfDate: f.date(data.asOfDate),
            })}
          </p>
        </div>
      </div>

      {bonus && (
        <div
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5"
          data-testid="hr-self-chuyen-can-section"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">{bonus.policyName}</h3>
                <Badge
                  variant={
                    bonus.qualified ? 'success' : bonus.nearMiss ? 'warning' : 'destructive'
                  }
                  data-testid="hr-self-chuyen-can-status"
                >
                  {bonus.qualified
                    ? t('statusQualified')
                    : bonus.nearMiss
                      ? t('statusNearMiss')
                      : t('statusDisqualified')}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {bonus.qualified
                  ? t('awardedSummary', { amount: f.money(bonus.awardedAmount, 'VND') })
                  : t('forfeitedSummary', { amount: f.money(bonus.bonusAmount, 'VND') })}
              </p>
            </div>

            <div className="text-right">
              <p className="text-xs text-muted-foreground">{t('bonusAmountLabel')}</p>
              <p className="text-base font-semibold text-foreground">
                <MoneyText>{f.money(bonus.bonusAmount, 'VND')}</MoneyText>
              </p>
            </div>
          </div>

          {!bonus.qualified && bonus.failedReasons.length > 0 && (
            <div
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
              data-testid="hr-self-chuyen-can-reasons"
            >
              <span className="font-medium text-warning">{t('failedReasonsLabel')}: </span>
              <span>{bonus.failedReasons.map(reasonLabel).join(', ')}</span>
            </div>
          )}

          <div
            className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
            data-testid="hr-self-chuyen-can-margins"
          >
            <div className="rounded-md border border-border bg-background p-2.5 text-xs">
              <p className="text-muted-foreground">{t('marginLate')}</p>
              <p className="mt-1 font-medium tabular-nums text-foreground">
                {t('marginCountUsed', {
                  used: String(data.metrics.lateCount),
                  max: String(bonus.thresholds.maxLateCount),
                })}
              </p>
              <p className="mt-0.5 text-muted-foreground tabular-nums">
                {bonus.remainingMargins.lateRemaining >= 0
                  ? t('marginRemainingCount', { count: String(bonus.remainingMargins.lateRemaining) })
                  : t('marginExceededCount', {
                      count: String(Math.abs(bonus.remainingMargins.lateRemaining)),
                    })}
              </p>
            </div>

            <div className="rounded-md border border-border bg-background p-2.5 text-xs">
              <p className="text-muted-foreground">{t('marginEarlyLeave')}</p>
              <p className="mt-1 font-medium tabular-nums text-foreground">
                {t('marginCountUsed', {
                  used: String(data.metrics.earlyLeaveCount),
                  max: String(bonus.thresholds.maxEarlyLeaveCount),
                })}
              </p>
              <p className="mt-0.5 text-muted-foreground tabular-nums">
                {bonus.remainingMargins.earlyLeaveRemaining >= 0
                  ? t('marginRemainingCount', {
                      count: String(bonus.remainingMargins.earlyLeaveRemaining),
                    })
                  : t('marginExceededCount', {
                      count: String(Math.abs(bonus.remainingMargins.earlyLeaveRemaining)),
                    })}
              </p>
            </div>

            <div className="rounded-md border border-border bg-background p-2.5 text-xs">
              <p className="text-muted-foreground">{t('marginUnpaidLeave')}</p>
              <p className="mt-1 font-medium tabular-nums text-foreground">
                {t('marginDaysUsed', {
                  used: data.metrics.unpaidLeaveDays,
                  max: bonus.thresholds.maxUnpaidLeaveDays,
                })}
              </p>
              <p className="mt-0.5 text-muted-foreground tabular-nums">
                {money(bonus.remainingMargins.unpaidLeaveDaysRemaining).greaterThanOrEqualTo(0)
                  ? t('marginRemainingDays', {
                      days: bonus.remainingMargins.unpaidLeaveDaysRemaining,
                    })
                  : t('marginExceededDays', {
                      days: money(bonus.remainingMargins.unpaidLeaveDaysRemaining).abs().toFixed(),
                    })}
              </p>
            </div>

            <div className="rounded-md border border-border bg-background p-2.5 text-xs">
              <p className="text-muted-foreground">{t('marginWorkedDays')}</p>
              <p className="mt-1 font-medium tabular-nums text-foreground">
                {bonus.thresholds.minWorkedDays !== null
                  ? t('marginDaysUsed', {
                      used: data.metrics.workedDays,
                      max: bonus.thresholds.minWorkedDays,
                    })
                  : t('marginDaysOnly', { days: data.metrics.workedDays })}
              </p>
              <p className="mt-0.5 text-muted-foreground tabular-nums">
                {money(bonus.remainingMargins.workedDaysShortfall).greaterThan(0)
                  ? t('marginWorkedShortfall', {
                      days: bonus.remainingMargins.workedDaysShortfall,
                    })
                  : bonus.remainingMargins.missingCheckoutAllowed
                    ? t('marginMissingCheckoutAllowed')
                    : t('marginMissingCheckoutStrict', {
                        count: String(data.metrics.missingCheckoutCount),
                      })}
              </p>
            </div>
          </div>
        </div>
      )}

      {hasPerDayAllowances && (
        <div className="space-y-3" data-testid="hr-self-per-day-allowances-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">{t('perDayTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('perDaySubtitle')}</p>
            </div>
            <div className="text-right text-xs">
              <span className="text-muted-foreground">{t('perDayTotalLabel')}: </span>
              <span className="font-semibold text-foreground">
                <MoneyText>{f.money(data.perWorkedDayTotals.accruedTotal, 'VND')}</MoneyText>
              </span>
            </div>
          </div>

          {hasMealAllowance && (
            <div
              className="space-y-1.5 rounded-md border border-border bg-muted/20 p-3 text-xs"
              data-testid="hr-self-meal-pit-cap-progress"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">{t('mealCapTitle')}</span>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="tabular-nums text-muted-foreground">
                    {t('mealCapUsage', {
                      used: f.money(data.perWorkedDayTotals.mealTaxExemptUsed, 'VND'),
                      limit: f.money(data.perWorkedDayTotals.mealCapMonthlyLimit, 'VND'),
                    })}
                  </span>
                  {data.perWorkedDayTotals.mealCapExceeded && (
                    <Badge variant="warning" data-testid="hr-self-meal-cap-exceeded-badge">
                      {t('mealCapExceededBadge')}
                    </Badge>
                  )}
                </div>
              </div>
              <div
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-label={t('mealCapTitle')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={mealCapPct}
              >
                <div
                  className={
                    data.perWorkedDayTotals.mealCapExceeded
                      ? 'h-full bg-warning transition-all'
                      : 'h-full bg-primary transition-all'
                  }
                  style={{ width: `${mealCapPct}%` }}
                />
              </div>
              <p className="text-muted-foreground">
                {data.perWorkedDayTotals.mealCapExceeded
                  ? t('mealCapExceededHint', {
                      taxable: f.money(mealTaxableAmount, 'VND'),
                    })
                  : t('mealCapRemainingHint', {
                      remaining: f.money(data.perWorkedDayTotals.mealCapRemaining, 'VND'),
                    })}
              </p>
            </div>
          )}

          <DataTable
            stacked
            head={[
              t('colAllowance'),
              t('colDailyRate'),
              t('colEffectiveDays'),
              t('colAccrued'),
              t('colPitSplit'),
            ]}
            numeric={[1, 2, 3]}
          >
            {data.perWorkedDayAllowances.map((item) => (
              <TableRow key={item.allowanceId} data-testid="hr-self-per-day-allowance-row">
                <TableCell>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{item.label}</span>
                    {item.capped && item.prorateCapDays && (
                      <Badge variant="outline">
                        {t('cappedDaysBadge', { days: item.prorateCapDays })}
                      </Badge>
                    )}
                    {item.capExceeded && (
                      <Badge variant="warning">{t('mealCapExceededBadge')}</Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell data-label={t('colDailyRate')} className={NUM}>
                  <MoneyText>{f.money(item.dailyRate, 'VND')}</MoneyText>
                </TableCell>
                <TableCell data-label={t('colEffectiveDays')} className={NUM}>
                  {item.effectiveDays}
                </TableCell>
                <TableCell data-label={t('colAccrued')} className={`${NUM} font-medium`}>
                  <MoneyText>{f.money(item.accruedAmount, 'VND')}</MoneyText>
                </TableCell>
                <TableCell data-label={t('colPitSplit')} className="text-xs text-muted-foreground">
                  {t('pitSplitCell', {
                    exempt: f.money(item.taxExemptAmount, 'VND'),
                    taxable: f.money(item.taxableAmount, 'VND'),
                  })}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        </div>
      )}
    </Card>
  );
}
