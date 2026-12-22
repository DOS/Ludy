// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39C Slice 3 (#10857, docs/plan/payroll.md section 40):
// Employee self-service My Commission Statement card on /hr/my.
// Strictly isolated to the signed-in linked employee's own orders, clawbacks, and earned commission
// with zero salary/BHXH/PIT queries or peer rows; auto-hides cleanly when unused.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrCommissionLineKindValue,
  type HrCommissionLineStatusValue,
  type HrCommissionPlanView,
  type HrCommissionSettlementStateValue,
  type HrCommissionStatementLineView,
  type HrCommissionTier,
  type HrSelfCommissionStatementListResult,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, LoadError, MoneyText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { useHrCurrency } from '../lib/hr-currency.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const REFRESH_ON_MOUNT = {
  staleTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';

const LINE_STATUS_BADGE: Record<
  HrCommissionLineStatusValue,
  'secondary' | 'success' | 'destructive' | 'outline'
> = {
  draft: 'secondary',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'outline',
};

const LINE_KIND_BADGE: Record<HrCommissionLineKindValue, 'outline' | 'warning' | 'secondary'> = {
  commission: 'outline',
  clawback: 'warning',
  adjustment: 'secondary',
};

const SETTLEMENT_BADGE: Record<
  HrCommissionSettlementStateValue,
  'success' | 'warning' | 'destructive' | 'secondary' | 'outline'
> = {
  paid: 'success',
  partly_paid: 'warning',
  unpaid: 'warning',
  overdue: 'destructive',
  not_invoiced: 'warning',
  confirmed_order: 'secondary',
  cancelled: 'destructive',
  manual: 'outline',
};

/** Sums the rep's own eligible revenue across active (draft or approved) commission lines using decimal.js. */
export function sumSelfEligibleRevenueVnd(items: readonly HrCommissionStatementLineView[]): string {
  let total = money('0');
  for (const line of items) {
    if (line.lineKind !== 'commission') continue;
    if (line.status !== 'draft' && line.status !== 'approved') continue;
    try {
      total = total.plus(money(line.eligibleRevenueVnd));
    } catch {
      // Skip malformed external strings defensively.
    }
  }
  return toMoney(total);
}

/**
 * Auto-hides the self-service card when the org has no active plan and the rep has neither
 * current-month statement lines nor historical statement lines in earlier months.
 */
export function shouldHideSelfCommissionCard(
  data: HrSelfCommissionStatementListResult | undefined,
  monthTouched: boolean,
  hasHistoricalLines = false,
): boolean {
  if (monthTouched || hasHistoricalLines) return false;
  if (!data) return true;
  return data.activePlan === null && data.items.length === 0;
}

/** Formats a progressive money bracket or quota-attainment percentage bracket for display. */
export function formatCommissionTierLabel(
  tier: HrCommissionTier,
  formatMoney: (value: string, currency?: string) => string,
  aboveLabel: string,
  currency?: string,
): string {
  if ('minVnd' in tier) {
    const minText = formatMoney(tier.minVnd, currency);
    const range = tier.maxVnd !== null ? `${minText} - ${formatMoney(tier.maxVnd, currency)}` : `${aboveLabel} ${minText}`;
    return `${range}: ${tier.ratePct}%`;
  }
  const minText = `${tier.minAttainmentPct}%`;
  const range = tier.maxAttainmentPct !== null ? `${minText} - ${tier.maxAttainmentPct}%` : `${aboveLabel} ${minText}`;
  return `${range}: ${tier.ratePct}%`;
}

export interface HrSelfCommissionStatementCardProps {
  /** Whether the signed-in user is linked to an employee record. */
  enabled?: boolean | undefined;
  /** Optional initial YYYY-MM month; defaults to current Vietnam month. */
  initialMonth?: string | undefined;
  /** When true, scrolls and focuses the card once statement data resolves. */
  scrollOnReady?: boolean | undefined;
  /** Optional override for SSR/unit testing. */
  dataOverride?: HrSelfCommissionStatementListResult | undefined;
}

function renderPlanSummary(
  plan: HrCommissionPlanView,
  t: ReturnType<typeof useTranslations<'hrMy.stage39c'>>,
  f: ReturnType<typeof useFormat>,
) {
  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
      data-testid="hr-self-commission-plan-summary"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium text-foreground">{plan.name}</span>
          <Badge variant="secondary" data-testid="hr-self-commission-preset-badge">
            {t(`presetKinds.${plan.presetKind}`)}
          </Badge>
          <Badge variant="outline">{t(`recognitionBases.${plan.recognitionBasis}`)}</Badge>
          <Badge variant="outline">{t(`revenueBases.${plan.revenueBasis}`)}</Badge>
        </div>
        {plan.defaultClawbackEnabled && (
          <Badge variant="outline" data-testid="hr-self-commission-clawback-policy-badge">
            {t('clawbackEnabledBadge')}
          </Badge>
        )}
      </div>

      {plan.presetKind === 'flat_rate' && plan.flatRatePct !== null ? (
        <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-self-commission-rate-detail">
          {t('flatRateSummary', { rate: plan.flatRatePct })}
        </p>
      ) : plan.tiers.length > 0 ? (
        <div className="flex flex-wrap gap-1.5" data-testid="hr-self-commission-tier-breakdown">
          {plan.tiers.map((tier, idx) => (
            <Badge key={idx} variant="outline" className="tabular-nums">
              {formatCommissionTierLabel(tier, f.money, t('tierAbovePrefix'), 'VND')}
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function HrSelfCommissionStatementCard({
  enabled = true,
  initialMonth,
  scrollOnReady = false,
  dataOverride,
}: HrSelfCommissionStatementCardProps = {}) {
  const t = useTranslations('hrMy.stage39c');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const defaultMonth = initialMonth ?? vietnamToday().slice(0, 7);
  const [monthFilter, setMonthFilter] = useState<string>(defaultMonth);
  const [monthTouched, setMonthTouched] = useState<boolean>(false);
  const scrolledRef = useRef<boolean>(false);

  const trimmedMonth = monthFilter.trim();
  const validMonth = MONTH_RE.test(trimmedMonth);

  const q = useQuery({
    ...orpc.hr.self.commission.statement.list.queryOptions({
      input: {
        ...(validMonth ? { periodMonth: trimmedMonth } : {}),
        limit: 200,
      },
    }),
    enabled: enabled && dataOverride === undefined && (trimmedMonth === '' || validMonth),
    placeholderData: keepPreviousData,
    ...REFRESH_ON_MOUNT,
  });

  const data = dataOverride ?? q.data;
  // Probe historical lines (limit: 1, all months) only when current month has no active plan and no lines,
  // so reps with past commission history can still see the card and switch months while unused orgs stay hidden.
  const shouldProbeHistory =
    enabled &&
    dataOverride === undefined &&
    !monthTouched &&
    validMonth &&
    q.data !== undefined &&
    q.data.activePlan === null &&
    q.data.items.length === 0;
  const historyProbeQuery = useQuery({
    ...orpc.hr.self.commission.statement.list.queryOptions({
      input: { limit: 1 },
    }),
    enabled: shouldProbeHistory,
    ...REFRESH_ON_MOUNT,
  });
  const hasHistoricalLines = (historyProbeQuery.data?.items.length ?? 0) > 0;
  const hidden = shouldHideSelfCommissionCard(data, monthTouched, hasHistoricalLines);

  useEffect(() => {
    if (!scrollOnReady || hidden || scrolledRef.current) return;
    if (typeof document === 'undefined') return;
    const el = document.getElementById('hr-self-commission-card');
    if (!el) return;
    scrolledRef.current = true;
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    }
    if (typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
    }
  }, [scrollOnReady, hidden]);

  const ownEligibleRevenueVnd = useMemo(
    () => (data ? sumSelfEligibleRevenueVnd(data.items) : '0'),
    [data],
  );

  if (!enabled && dataOverride === undefined) {
    return null;
  }

  // Avoid layout flash on zero-setup orgs where sales commission is unused.
  if (q.isLoading && !data && dataOverride === undefined && !monthTouched) {
    return null;
  }

  if (q.error && dataOverride === undefined) {
    return (
      <Card className="block p-4" data-testid="hr-self-commission-error">
        <LoadError error={q.error} refetch={q.refetch} isFetching={q.isFetching} />
      </Card>
    );
  }

  if (hidden || (orgCurrency !== 'VND' && (data?.items.length ?? 0) === 0)) {
    return null;
  }

  const summary = data?.summary ?? null;
  const items = data?.items ?? [];
  const activePlan = data?.activePlan ?? null;
  const hasClawbacks = summary !== null && !money(summary.totalClawbackVnd).isZero();
  const hasCarryover =
    summary !== null &&
    (summary.art102FloorApplied || money(summary.carryoverClawbackVnd).greaterThan(0));

  return (
    <Card
      id="hr-self-commission-card"
      tabIndex={-1}
      className="block space-y-4 p-4 outline-none"
      aria-label={t('title')}
      data-testid="hr-self-commission-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            {data?.periodMonth && (
              <Badge variant="secondary" className="tabular-nums" data-testid="hr-self-commission-period-badge">
                {data.periodMonth}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="hr-self-commission-month" className="text-xs text-muted-foreground">
              {t('monthLabel')}
            </Label>
            <Input
              id="hr-self-commission-month"
              value={monthFilter}
              onChange={(e) => {
                setMonthFilter(e.target.value);
                setMonthTouched(true);
              }}
              placeholder="YYYY-MM"
              className={`w-32 ${PHONE_TARGET}`}
              data-testid="hr-self-commission-month-input"
            />
          </div>
          {monthFilter !== '' && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => {
                setMonthFilter('');
                setMonthTouched(true);
              }}
              data-testid="hr-self-commission-all-months"
            >
              {t('allMonthsBtn')}
            </Button>
          )}
        </div>
      </div>

      {activePlan && renderPlanSummary(activePlan, t, f)}

      {summary && (
      <dl
        className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/20 p-3 text-sm lg:grid-cols-4"
        data-testid="hr-self-commission-summary"
      >
        <div>
          <dt className="text-xs text-muted-foreground">{t('summaryEligibleRevenue')}</dt>
          <dd className="mt-0.5 font-semibold text-foreground tabular-nums" data-testid="hr-self-commission-eligible-revenue">
            <MoneyText>{f.money(ownEligibleRevenueVnd, 'VND')}</MoneyText>
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('summaryGrossCommission')}</dt>
          <dd className="mt-0.5 font-semibold text-foreground tabular-nums" data-testid="hr-self-commission-gross">
            <MoneyText>{f.money(summary.grossCommissionVnd, 'VND')}</MoneyText>
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('summaryClawback')}</dt>
          <dd
            className={`mt-0.5 font-semibold tabular-nums ${hasClawbacks ? 'text-warning' : 'text-foreground'}`}
            data-testid="hr-self-commission-clawback"
          >
            <MoneyText>{f.money(summary.totalClawbackVnd, 'VND')}</MoneyText>
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('summaryPayable')}</dt>
          <dd className="mt-0.5 font-semibold text-foreground tabular-nums" data-testid="hr-self-commission-payable">
            <MoneyText>{f.money(summary.payableCommissionVnd, 'VND')}</MoneyText>
          </dd>
        </div>
      </dl>
      )}

      {hasCarryover && summary && (
        <div
          role="status"
          className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
          data-testid="hr-self-commission-art102-carryover"
        >
          <p className="font-medium text-warning">{t('art102FloorTitle')}</p>
          <p className="mt-0.5 tabular-nums">
            {t('art102CarryoverDetail', {
              carryover: f.money(summary.carryoverClawbackVnd, 'VND'),
            })}
          </p>
        </div>
      )}

      {!data && q.isLoading ? (
        <p className="text-xs text-muted-foreground">{t('loading')}</p>
      ) : items.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
      ) : (
        <DataTable
          stacked
          head={[
            t('colOrder'),
            t('colTypeState'),
            t('colEligibleRevenue'),
            t('colRateAttainment'),
            t('colCommission'),
            t('colStatus'),
          ]}
          numeric={[2, 3, 4]}
        >
          {items.map((line) => {
            const isNegative = money(line.commissionAmountVnd).lessThan(0);
            const showSplit = !money(line.splitPct).equals(money('100'));
            return (
              <TableRow key={line.id} data-testid="hr-self-commission-row">
                <TableCell data-label={t('colOrder')}>
                  <div className="space-y-0.5">
                    <div className="font-medium text-foreground">
                      {line.sourceOrderNumber ?? t(`sourceKinds.${line.sourceKind}`)}
                    </div>
                    <div className="text-xs text-muted-foreground tabular-nums">
                      {[
                        line.orderDate ? f.date(line.orderDate) : line.periodMonth,
                        line.planName,
                        showSplit ? t('splitPctBadge', { pct: line.splitPct }) : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                    {line.note && <p className="text-xs text-muted-foreground">{line.note}</p>}
                    {line.decisionNote && (
                      <p className="text-xs text-muted-foreground">
                        {t('decisionNotePrefix', { note: line.decisionNote })}
                      </p>
                    )}
                  </div>
                </TableCell>
                <TableCell data-label={t('colTypeState')}>
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge variant={LINE_KIND_BADGE[line.lineKind]}>
                      {t(`lineKinds.${line.lineKind}`)}
                    </Badge>
                    <Badge variant={SETTLEMENT_BADGE[line.settlementState]}>
                      {t(`settlementStates.${line.settlementState}`)}
                    </Badge>
                  </div>
                </TableCell>
                <TableCell data-label={t('colEligibleRevenue')} className={NUM}>
                  <MoneyText>{f.money(line.eligibleRevenueVnd, 'VND')}</MoneyText>
                </TableCell>
                <TableCell data-label={t('colRateAttainment')} className={NUM}>
                  <div>{line.effectiveRatePct}%</div>
                  {line.quotaAttainmentPct !== null && (
                    <div className="text-xs text-muted-foreground">
                      {t('attainmentShort', { pct: line.quotaAttainmentPct })}
                    </div>
                  )}
                </TableCell>
                <TableCell
                  data-label={t('colCommission')}
                  className={`${NUM} font-medium ${isNegative ? 'text-warning' : 'text-foreground'}`}
                >
                  <MoneyText>{f.money(line.commissionAmountVnd, 'VND')}</MoneyText>
                </TableCell>
                <TableCell data-label={t('colStatus')}>
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge variant={LINE_STATUS_BADGE[line.status]}>
                      {t(`statuses.${line.status}`)}
                    </Badge>
                    {line.payrollRunId !== null && (
                      <Badge variant="outline" data-testid="hr-self-commission-synced-badge">
                        {t('syncedPayrollBadge')}
                      </Badge>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      )}
    </Card>
  );
}
