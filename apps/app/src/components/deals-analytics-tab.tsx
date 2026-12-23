// SPDX-License-Identifier: AGPL-3.0-only
// Apollo-style Deals Analytics & Weighted Revenue Forecast tab (#11029):
// Combines `crm.deals.forecast` (pipeline by stage, monthly weighted forecast, owner breakdown) with
// `crm.deals.analytics` (conversion funnel, lost reasons), `SalesWeekCard`, `SalesTargetCard`, and
// opt-in zero-PII Dy pipeline summary (`crm.deals.insights`). Works 100% deterministically with AI off
// and uses decimal.js for all monetary comparisons and bar ratios (never JS floats for money).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { DealForecastMonthBucket, PipelineInsightsResult, SalesPipeline } from '@ludy/kernel-contract';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import type { Member } from './deal-form.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { SalesTargetCard } from './sales-target-card.tsx';
import { SalesWeekCard } from './sales-week-card.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, LoadError, MoneyText, TableSkeleton } from './ui.tsx';

export const ANALYTICS_PERIODS = ['30', '90', '365', 'all'] as const;
export type AnalyticsPeriod = (typeof ANALYTICS_PERIODS)[number];

export interface DealsAnalyticsTabProps {
  members: readonly Member[];
  pipelineId?: string | null | undefined;
  pipelines?: readonly SalesPipeline[] | undefined;
  canUseInsights?: boolean;
  onOpenDeal?: (dealId: string) => void;
  onOpenStatus?: (status: 'open' | 'won' | 'lost', ownerUserId?: string | null) => void;
  onOpenOverdue?: (ownerUserId?: string | null) => void;
}

function periodToDays(period: AnalyticsPeriod): 30 | 90 | 365 | null {
  return period === 'all' ? null : (Number(period) as 30 | 90 | 365);
}

/** Computes a [0, 100] bar width percentage using decimal.js (never JS float arithmetic on money). */
export function decimalBarPct(amount: string, maxAmount: DecimalValue): number {
  if (maxAmount.lte(0)) return 0;
  const current = money(amount);
  if (current.lte(0)) return 0;
  const pct = current.times(100).dividedBy(maxAmount).toDecimalPlaces(1).toNumber();
  return Math.min(100, Math.max(0, pct));
}

function maxDecimal(values: readonly string[]): DecimalValue {
  let max = money('0');
  for (const raw of values) {
    const val = money(raw);
    if (val.gt(max)) max = val;
  }
  return max;
}

export function DealsAnalyticsTab({
  members,
  pipelineId = null,
  pipelines = [],
  canUseInsights = true,
  onOpenDeal,
  onOpenStatus,
  onOpenOverdue,
}: DealsAnalyticsTabProps) {
  const t = useTranslations('deals.analytics');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const [period, setPeriod] = useState<AnalyticsPeriod>('90');
  const [ownerUserId, setOwnerUserId] = useState<string>('');
  const [insightsByKey, setInsightsByKey] = useState<Record<string, PipelineInsightsResult>>({});
  const [insightsErrorByKey, setInsightsErrorByKey] = useState<Record<string, unknown>>({});

  const days = periodToDays(period);
  const activeOwnerId = ownerUserId || null;
  const activePipelineId = pipelineId || null;
  const insightsKey = `${activePipelineId ?? 'all'}:${period}`;
  const pipelineNameById = useMemo(() => new Map(pipelines.map((p) => [p.id, p.name])), [pipelines]);

  const forecast = useQuery(
    orpc.crm.deals.forecast.queryOptions({
      input: {
        days,
        ownerUserId: activeOwnerId,
        ...(activePipelineId ? { pipelineId: activePipelineId } : {}),
      },
    }),
  );
  const analytics = useQuery(
    orpc.crm.deals.analytics.queryOptions({
      input: {
        days,
        ...(activePipelineId ? { pipelineId: activePipelineId } : {}),
      },
    }),
  );

  const askInsights = useMutation({
    mutationFn: (req: { key: string; period: AnalyticsPeriod; pipelineId: string | null }) =>
      client.crm.deals.insights({
        days: periodToDays(req.period),
        ...(req.pipelineId ? { pipelineId: req.pipelineId } : {}),
      }),
    onMutate: (req) => {
      setInsightsErrorByKey((prev) => {
        const next = { ...prev };
        delete next[req.key];
        return next;
      });
    },
    onSuccess: (res, req) => {
      setInsightsByKey((prev) => ({ ...prev, [req.key]: res }));
    },
    onError: (err, req) => {
      setInsightsErrorByKey((prev) => ({ ...prev, [req.key]: err }));
    },
  });

  const insightsResult = insightsByKey[insightsKey] ?? null;
  const insightsError = insightsErrorByKey[insightsKey];
  const distinctFunnelPipelines = useMemo(() => {
    const ids = new Set<string>();
    for (const row of analytics.data?.funnel ?? []) {
      if (row.pipelineId) ids.add(row.pipelineId);
    }
    return ids.size;
  }, [analytics.data?.funnel]);
  const showPipelineNames = !activePipelineId && pipelines.length >= 2;
  const showFunnelPipelineNames = !activePipelineId && (pipelines.length >= 2 || distinctFunnelPipelines >= 2);

  const pct = (value: number | null) => (value === null ? t('dash') : t('pct', { value: f.number(value) }));
  const forecastCurrency = forecast.data?.currency ?? 'VND';
  const analyticsCurrency = analytics.data?.currency ?? forecastCurrency;
  const fmtForecast = (amount: string) => formatMoney(amount, locale, forecastCurrency);
  const fmtAnalytics = (amount: string) => formatMoney(amount, locale, analyticsCurrency);

  const stageMaxRaw = useMemo(
    () => maxDecimal((forecast.data?.pipelineByStage ?? []).map((s) => s.rawValue)),
    [forecast.data?.pipelineByStage],
  );
  const monthMaxRaw = useMemo(
    () => maxDecimal((forecast.data?.forecastByMonth ?? []).map((b) => b.rawValue)),
    [forecast.data?.forecastByMonth],
  );
  const funnelMaxReached = useMemo(
    () => Math.max(1, ...(analytics.data?.funnel ?? []).map((row) => row.reachedCount)),
    [analytics.data?.funnel],
  );

  const bucketLabel = (bucket: DealForecastMonthBucket): string => {
    if (bucket.kind === 'overdue') return t('forecast.overdue');
    if (bucket.kind === 'later') return t('forecast.later');
    if (bucket.kind === 'unscheduled') return t('forecast.unscheduled');
    if (bucket.month) {
      const [year, month] = bucket.month.split('-');
      return t('forecast.monthLabel', { month: month ?? '', year: year ?? '' });
    }
    return bucket.key;
  };

  const totals = forecast.data?.totals;
  const hasOpenPipeline = (totals?.openCount ?? 0) > 0;

  return (
    <div className="space-y-6" data-testid="deals-analytics-panel">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <label htmlFor="deals-analytics-period" className="text-xs text-subtle-foreground">
              {t('periodLabel')}
            </label>
            <NativeSelect
              id="deals-analytics-period"
              aria-label={t('periodLabel')}
              className={`w-auto ${PHONE_TARGET}`}
              value={period}
              onChange={(e) => setPeriod(e.target.value as AnalyticsPeriod)}
              data-testid="deals-analytics-period"
            >
              {ANALYTICS_PERIODS.map((p) => (
                <option key={p} value={p}>
                  {t(`periods.${p}`)}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="deals-analytics-owner" className="text-xs text-subtle-foreground">
              {t('ownerLabel')}
            </label>
            <NativeSelect
              id="deals-analytics-owner"
              aria-label={t('ownerLabel')}
              className={`w-auto min-w-40 ${PHONE_TARGET}`}
              value={ownerUserId}
              onChange={(e) => setOwnerUserId(e.target.value)}
              data-testid="deals-analytics-owner"
            >
              <option value="">{t('allOwners')}</option>
              {members.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.displayName ?? m.email}
                </option>
              ))}
            </NativeSelect>
          </div>
        </div>
      </div>

      {forecast.error && !forecast.data ? (
        <LoadError error={forecast.error} refetch={() => forecast.refetch()} isFetching={forecast.isFetching} />
      ) : forecast.isPending && !forecast.data ? (
        <div className="space-y-4">
          <CardSkeleton />
          <TableSkeleton columns={4} />
        </div>
      ) : totals ? (
        <>
          {(forecast.data?.otherCurrencyCount ?? 0) > 0 && (
            <p data-testid="deals-forecast-other-currency-notice" role="status" className="text-xs text-muted-foreground">
              {t('otherCurrencyNotice', {
                currency: forecastCurrency,
                count: forecast.data?.otherCurrencyCount ?? 0,
                currencies: (forecast.data?.otherCurrencies ?? []).join(', '),
              })}
            </p>
          )}
          <StatStrip columns={4} data-testid="deals-stat-strip">
            <StatCard
              density="compact"
              data-testid="deals-stat-open"
              label={t('kpi.openPipeline')}
              value={<MoneyText>{fmtForecast(totals.openValue)}</MoneyText>}
              hint={t('kpi.openHint', { count: totals.openCount, avg: fmtForecast(totals.avgOpenDealSize) })}
              {...(onOpenStatus ? { onClick: () => onOpenStatus('open', activeOwnerId) } : {})}
            />
            <StatCard
              density="compact"
              data-testid="deals-stat-weighted"
              label={t('kpi.weightedForecast')}
              value={<MoneyText>{fmtForecast(totals.weightedOpenValue)}</MoneyText>}
              hint={t('kpi.weightedHint')}
            />
            <StatCard
              density="compact"
              data-testid="deals-stat-won"
              label={t('kpi.wonRevenue')}
              value={<MoneyText>{fmtForecast(totals.wonValue)}</MoneyText>}
              hint={
                totals.winRatePct !== null
                  ? t('kpi.wonHint', { won: totals.wonCount, rate: pct(totals.winRatePct) })
                  : t('kpi.wonHintNoRate', { won: totals.wonCount, lost: totals.lostCount })
              }
              {...(onOpenStatus ? { onClick: () => onOpenStatus('won', activeOwnerId) } : {})}
            />
            <StatCard
              density="compact"
              data-testid="deals-stat-overdue"
              label={t('kpi.overdueDeals')}
              value={f.number(totals.overdueCount)}
              hint={
                totals.overdueCount > 0
                  ? t('kpi.overdueHint', { amount: fmtForecast(totals.overdueValue) })
                  : t('kpi.overdueNoneHint', { lost: totals.lostCount })
              }
              {...(onOpenOverdue ? { onClick: () => onOpenOverdue(activeOwnerId) } : {})}
            />
          </StatStrip>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <Card className="block space-y-4 p-4" data-testid="deals-pipeline-by-stage">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">{t('pipeline.title')}</h3>
                  <p className="text-xs text-subtle-foreground">{t('pipeline.hint')}</p>
                </div>
                <div className="flex items-center gap-3 text-xs text-subtle-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-xs bg-primary/25" />
                    {t('pipeline.rawLegend')}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-xs bg-primary" />
                    {t('pipeline.weightedLegend')}
                  </span>
                </div>
              </div>

              {!hasOpenPipeline || (forecast.data?.pipelineByStage.length ?? 0) === 0 ? (
                <Empty compact title={t('pipeline.empty')} />
              ) : (
                <div className="space-y-3">
                  {forecast.data!.pipelineByStage.map((stage) => {
                    const rawWidth = decimalBarPct(stage.rawValue, stageMaxRaw);
                    const weightedWidth = decimalBarPct(stage.weightedValue, stageMaxRaw);
                    return (
                      <div key={stage.stageId} className="space-y-1.5" data-testid="deals-stage-bar-row">
                        <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                          <div className="flex flex-wrap items-center gap-2">
                            {showPipelineNames && stage.pipelineId && pipelineNameById.get(stage.pipelineId) && (
                              <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                                {pipelineNameById.get(stage.pipelineId)}
                              </Badge>
                            )}
                            <span className="font-medium text-foreground">{stage.name}</span>
                            <Badge variant="secondary">{t('pct', { value: f.number(stage.winProbability) })}</Badge>
                            <span className="text-xs tabular-nums text-subtle-foreground">
                              {t('pipeline.dealCount', { count: stage.count })}
                            </span>
                          </div>
                          <div className="flex items-baseline gap-2 text-xs tabular-nums">
                            <span className="text-muted-foreground">
                              <MoneyText>{fmtForecast(stage.rawValue)}</MoneyText>
                            </span>
                            <span className="font-semibold text-foreground">
                              <MoneyText>{fmtForecast(stage.weightedValue)}</MoneyText>
                            </span>
                          </div>
                        </div>
                        <div aria-hidden="true" className="relative h-2.5 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="absolute inset-y-0 left-0 rounded-full bg-primary/25"
                            style={{ width: `${rawWidth}%` }}
                          />
                          <div
                            className="absolute inset-y-0 left-0 rounded-full bg-primary"
                            style={{ width: `${weightedWidth}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>

            <Card className="block space-y-4 p-4" data-testid="deals-forecast-by-month">
              <div>
                <h3 className="text-sm font-semibold text-foreground">{t('forecast.title')}</h3>
                <p className="text-xs text-subtle-foreground">{t('forecast.hint')}</p>
              </div>

              {!hasOpenPipeline ? (
                <Empty compact title={t('forecast.empty')} />
              ) : (
                <div className="space-y-4">
                  <div className="space-y-2.5">
                    {forecast.data!.forecastByMonth.map((bucket) => {
                      const rawWidth = decimalBarPct(bucket.rawValue, monthMaxRaw);
                      const weightedWidth = decimalBarPct(bucket.weightedValue, monthMaxRaw);
                      const isOverdue = bucket.kind === 'overdue' && bucket.count > 0;
                      return (
                        <div key={bucket.key} className="space-y-1" data-testid="deals-forecast-bar-row" data-bucket={bucket.key}>
                          <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                            <span className={isOverdue ? 'font-medium text-destructive' : 'font-medium text-foreground'}>
                              {bucketLabel(bucket)}
                            </span>
                            <span className="tabular-nums text-muted-foreground">
                              <MoneyText>{fmtForecast(bucket.weightedValue)}</MoneyText>
                              {' / '}
                              <MoneyText>{fmtForecast(bucket.rawValue)}</MoneyText>
                            </span>
                          </div>
                          <div aria-hidden="true" className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
                            <div
                              className={
                                isOverdue
                                  ? 'absolute inset-y-0 left-0 rounded-full bg-destructive/25'
                                  : 'absolute inset-y-0 left-0 rounded-full bg-primary/25'
                              }
                              style={{ width: `${rawWidth}%` }}
                            />
                            <div
                              className={
                                isOverdue
                                  ? 'absolute inset-y-0 left-0 rounded-full bg-destructive'
                                  : 'absolute inset-y-0 left-0 rounded-full bg-primary'
                              }
                              style={{ width: `${weightedWidth}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <DataTable
                    head={[t('forecast.bucketCol'), t('forecast.dealsCol'), t('forecast.rawCol'), t('forecast.weightedCol')]}
                    numeric={[1, 2, 3]}
                  >
                    {forecast.data!.forecastByMonth.map((bucket) => {
                      const isOverdue = bucket.kind === 'overdue' && bucket.count > 0;
                      return (
                        <TableRow key={bucket.key} data-testid="deals-forecast-table-row" data-bucket={bucket.key}>
                          <TableCell className="text-sm">
                            {isOverdue ? (
                              <Badge variant="destructive">{bucketLabel(bucket)}</Badge>
                            ) : (
                              <span className="text-foreground">{bucketLabel(bucket)}</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right text-sm tabular-nums">{f.number(bucket.count)}</TableCell>
                          <TableCell className="text-right text-sm tabular-nums">
                            <MoneyText>{fmtForecast(bucket.rawValue)}</MoneyText>
                          </TableCell>
                          <TableCell className="text-right text-sm font-medium tabular-nums">
                            <MoneyText>{fmtForecast(bucket.weightedValue)}</MoneyText>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </DataTable>
                </div>
              )}
            </Card>
          </div>

          <Card className="block space-y-3 p-4" data-testid="deals-owner-breakdown">
            <div>
              <h3 className="text-sm font-semibold text-foreground">{t('owners.title')}</h3>
              <p className="text-xs text-subtle-foreground">{t('owners.hint')}</p>
            </div>
            {forecast.data!.ownerBreakdown.length === 0 ? (
              <Empty compact title={t('owners.empty')} />
            ) : (
              <DataTable
                head={[
                  t('owners.ownerCol'),
                  t('owners.openCountCol'),
                  t('owners.openValueCol'),
                  t('owners.weightedCol'),
                  t('owners.wonCol'),
                  t('owners.lostCol'),
                  t('owners.winRateCol'),
                ]}
                numeric={[1, 2, 3, 4, 5, 6]}
                stacked
              >
                {forecast.data!.ownerBreakdown.map((row) => (
                  <TableRow key={row.ownerUserId ?? 'unassigned'} data-testid="deals-owner-row">
                    <TableCell className="text-sm font-medium text-foreground">
                      {row.ownerName ?? t('unassigned')}
                    </TableCell>
                    <TableCell data-label={t('owners.openCountCol')} className="text-right text-sm tabular-nums">
                      {f.number(row.openCount)}
                    </TableCell>
                    <TableCell data-label={t('owners.openValueCol')} className="text-right text-sm tabular-nums">
                      <MoneyText>{fmtForecast(row.openValue)}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('owners.weightedCol')} className="text-right text-sm font-medium tabular-nums">
                      <MoneyText>{fmtForecast(row.weightedForecast)}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('owners.wonCol')} className="text-right text-sm tabular-nums">
                      <span className="font-medium">{f.number(row.wonCount)}</span>
                      <span className="ml-1.5 text-xs text-subtle-foreground">
                        <MoneyText>{fmtForecast(row.wonValue)}</MoneyText>
                      </span>
                    </TableCell>
                    <TableCell data-label={t('owners.lostCol')} className="text-right text-sm tabular-nums">
                      {f.number(row.lostCount)}
                    </TableCell>
                    <TableCell data-label={t('owners.winRateCol')} className="text-right text-sm tabular-nums">
                      {pct(row.winRatePct)}
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            )}
          </Card>
        </>
      ) : null}

      <Card className="block space-y-4 p-4" data-testid="deals-analytics-funnel-section">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('funnel.title')}</h3>
          <p className="text-xs text-subtle-foreground">{t('funnel.hint')}</p>
          {activeOwnerId && (
            <p className="mt-1 text-xs text-muted-foreground" data-testid="deals-funnel-org-scope-note">
              {t('funnel.ownerScopeNote')}
            </p>
          )}
        </div>

        {analytics.error && !analytics.data ? (
          <LoadError error={analytics.error} refetch={() => analytics.refetch()} isFetching={analytics.isFetching} />
        ) : analytics.isPending && !analytics.data ? (
          <TableSkeleton columns={4} />
        ) : !analytics.data || analytics.data.totalDeals === 0 ? (
          <div className="space-y-2">
            {(analytics.data?.otherCurrencyCount ?? 0) > 0 && (
              <p data-testid="deals-analytics-other-currency-notice" role="status" className="text-xs text-muted-foreground">
                {t('otherCurrencyNotice', {
                  currency: analyticsCurrency,
                  count: analytics.data?.otherCurrencyCount ?? 0,
                  currencies: (analytics.data?.otherCurrencies ?? []).join(', '),
                })}
              </p>
            )}
            <Empty compact title={t('funnel.empty')} />
          </div>
        ) : (
          <div className="space-y-4">
            {(analytics.data.otherCurrencyCount ?? 0) > 0 && (
              <p data-testid="deals-analytics-other-currency-notice" role="status" className="text-xs text-muted-foreground">
                {t('otherCurrencyNotice', {
                  currency: analyticsCurrency,
                  count: analytics.data.otherCurrencyCount ?? 0,
                  currencies: (analytics.data.otherCurrencies ?? []).join(', '),
                })}
              </p>
            )}
            <StatStrip columns={3} className="grid-cols-1 sm:grid-cols-3">
              <StatCard
                density="compact"
                label={t('funnel.totalCohort')}
                value={<MoneyText>{fmtAnalytics(analytics.data.totalAmount)}</MoneyText>}
                hint={t('pipeline.dealCount', { count: analytics.data.totalDeals })}
              />
              <StatCard
                density="compact"
                label={t('funnel.winRate')}
                value={pct(analytics.data.winRatePct)}
                hint={t('funnel.wonLostRatio', { won: analytics.data.wonCount, lost: analytics.data.lostCount })}
              />
              <StatCard
                density="compact"
                label={t('funnel.avgCycle')}
                value={
                  analytics.data.avgCycleDays === null
                    ? t('dash')
                    : t('funnel.cycleDays', { days: f.number(analytics.data.avgCycleDays) })
                }
              />
            </StatStrip>

            {analytics.data.funnel.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-semibold text-subtle-foreground">{t('funnel.funnelHeading')}</h4>
                <DataTable
                  head={[
                    t('funnel.stageCol'),
                    t('funnel.reachedCol'),
                    t('funnel.currentCol'),
                    t('funnel.amountCol'),
                    t('funnel.stepConvCol'),
                    t('funnel.topConvCol'),
                  ]}
                  numeric={[1, 2, 3, 4, 5]}
                >
                  {analytics.data.funnel.map((row) => {
                    const barPct = Math.min(
                      100,
                      Math.max(0, row.conversionFromTopPct ?? Math.round((row.reachedCount / funnelMaxReached) * 100)),
                    );
                    return (
                      <TableRow key={row.stageId} data-testid="deals-funnel-row">
                        <TableCell className="text-sm">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {showFunnelPipelineNames && (row.pipelineName || (row.pipelineId && pipelineNameById.get(row.pipelineId))) && (
                              <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                                {row.pipelineName ?? pipelineNameById.get(row.pipelineId!)}
                              </Badge>
                            )}
                            <span>{row.name}</span>
                          </div>
                          <div aria-hidden="true" className="mt-1 h-1.5 w-full max-w-36 overflow-hidden rounded-full bg-muted">
                            <div className="h-full rounded-full bg-primary" style={{ width: `${barPct}%` }} />
                          </div>
                        </TableCell>
                        <TableCell className="text-right text-sm tabular-nums">{f.number(row.reachedCount)}</TableCell>
                        <TableCell className="text-right text-sm tabular-nums">{f.number(row.currentCount)}</TableCell>
                        <TableCell className="text-right text-sm tabular-nums">
                          <MoneyText>{fmtAnalytics(row.reachedAmount)}</MoneyText>
                        </TableCell>
                        <TableCell className="text-right text-sm tabular-nums">{pct(row.conversionFromPrevPct)}</TableCell>
                        <TableCell className="text-right text-sm tabular-nums">{pct(row.conversionFromTopPct)}</TableCell>
                      </TableRow>
                    );
                  })}
                </DataTable>
              </div>
            )}

            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-subtle-foreground">{t('funnel.lostHeading')}</h4>
              {analytics.data.lostReasons.length === 0 ? (
                <div data-testid="deals-lost-reasons-empty">
                  <Empty compact title={t('funnel.lostEmpty')} />
                </div>
              ) : (
                <DataTable
                  head={[
                    t('funnel.lostReasonCol'),
                    t('funnel.lostCategoryCol'),
                    t('funnel.lostCountCol'),
                    t('funnel.lostAmountCol'),
                    t('funnel.lostShareCol'),
                  ]}
                  numeric={[2, 3, 4]}
                >
                  {analytics.data.lostReasons.map((item, idx) => (
                    <TableRow key={`${item.category}-${item.reason ?? 'none'}-${idx}`} data-testid="deals-lost-reason-row">
                      <TableCell className="text-sm">{item.reason ?? t('funnel.lostReasonUnspecified')}</TableCell>
                      <TableCell className="text-sm">
                        <Badge variant="secondary">{t(`funnel.lostCategories.${item.category}`)}</Badge>
                      </TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{f.number(item.count)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">
                        <MoneyText>{fmtAnalytics(item.amount)}</MoneyText>
                      </TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{pct(item.sharePct)}</TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              )}
            </div>

            {canUseInsights && (
              <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3.5" data-testid="deals-analytics-insights">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-foreground">{t('insights.title')}</p>
                    <p className="text-xs text-subtle-foreground">{t('insights.hint')}</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={askInsights.isPending}
                    disabled={askInsights.isPending}
                    onClick={() => askInsights.mutate({ key: insightsKey, period, pipelineId: activePipelineId })}
                    data-testid="deals-analytics-insights-ask"
                  >
                    {t('insights.button')}
                  </Button>
                </div>
                {insightsError != null && <ErrorText>{errorMessage(insightsError)}</ErrorText>}
                {insightsResult && (
                  <div className="space-y-2" data-testid="deals-analytics-insights-result" data-state={insightsResult.ai}>
                    <p className="text-xs text-subtle-foreground" role="status">
                      {t(`insights.state.${insightsResult.ai}`)}
                    </p>
                    {insightsResult.ai === 'ok' && insightsResult.summary && (
                      <ProposalSurface proposed={true} className="space-y-2">
                        <CoworkerAttribution coworker="sales" badgeLabel={t('insights.badge')} tag="ai" />
                        <p className="text-sm font-medium text-foreground">{insightsResult.summary}</p>
                        {insightsResult.takeaways.length > 0 && (
                          <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                            {insightsResult.takeaways.map((tip, i) => (
                              <li key={i}>{tip}</li>
                            ))}
                          </ul>
                        )}
                      </ProposalSurface>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </Card>

      <SalesWeekCard {...(onOpenDeal ? { onOpenDeal } : {})} />
      <SalesTargetCard />
    </div>
  );
}
