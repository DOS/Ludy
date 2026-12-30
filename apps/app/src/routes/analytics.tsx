// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 2A screen (#9127, #13841, docs/plan/analytics-v1.md):
// Executive Overview KPIs (Finance + Marketing + CRM + responsive daily metric charts with table toggle),
// period-over-period % deltas, custom date range synced to URL, human-readable EN/VI metric labels,
// Sources + CSV metric import, and progressive-disclosure 4-tab navigation.
// Zero separate coworker chat drawer (Vy-only conversational model, DESIGN.md section 1.1).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocation, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  ANALYTICS_ALERT_DEFAULT_LIMIT,
  ANALYTICS_CSV_MAX_ROWS,
  ANALYTICS_REFRESH_CADENCES,
  ANALYTICS_SERIES_MAX_DAYS,
  ANALYTICS_SOURCE_KINDS,
  ANALYTICS_SOURCE_LAYERS,
  type AnalyticsAlertListView,
  type AnalyticsMetricImportCsvResult,
  type AnalyticsOverviewSeriesView,
  type AnalyticsRefreshCadence,
  type AnalyticsSourceKind,
  type AnalyticsSourceLayer,
  type AnalyticsSourceStatus,
  type AnalyticsSourceView,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import {
  AnalyticsAlertsSection,
  type AnalyticsAlertFilter,
} from '../components/analytics-alerts.tsx';
import {
  AnalyticsMetricCard,
  formatDeltaShortText,
} from '../components/analytics-charts.tsx';
import { Empty, ErrorText, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import {
  ANALYTICS_WINDOW_OPTIONS,
  applyOptimisticAlertAcknowledge,
  buildAnalyticsUrlSearch,
  comparisonValueForMetricCurrency,
  computePeriodDelta,
  deltaToneForMetric,
  formatMetricLabel,
  groupSeriesByMetric,
  hasPositiveAmount,
  isImmediatelyPreviousMonth,
  isLastDayOfMonth,
  isMonetaryMetricKey,
  isUnacknowledgedOnlyAlertQueryKey,
  periodDeltaFromKpiDelta,
  pickAuthoritativeAlertCount,
  previousPeriodRange,
  pruneAcknowledgeErrors,
  rangeForWindow,
  readAnalyticsUrlState,
  resolveViewerTimeZone,
  revertOptimisticAlertAcknowledge,
  shouldSyncAnalyticsUrl,
  todayInTimeZone,
  validateCustomDateRange,
  type AlertAcknowledgeOptimisticEntry,
  type AnalyticsChartKind,
  type AnalyticsRangePreset,
  type AnalyticsTab,
  type AnalyticsViewMode,
  type AnalyticsWindowDays,
} from '../lib/analytics-ux.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

export { rangeForWindow, type AnalyticsTab, type AnalyticsWindowDays };

function statusBadgeVariant(status: AnalyticsSourceStatus): 'success' | 'warning' | 'destructive' | 'secondary' {
  switch (status) {
    case 'active':
      return 'success';
    case 'paused':
      return 'warning';
    case 'error':
      return 'destructive';
    case 'disconnected':
      return 'secondary';
  }
}

export function AnalyticsOverviewPanel({
  data,
  previousData = null,
  windowDays,
  rangePreset,
  onWindowDaysChange,
  onApplyCustomRange,
  metricKeyFilter,
  onMetricKeyFilterChange,
  viewMode: controlledViewMode,
  onViewModeChange,
  chartKind: controlledChartKind,
  onChartKindChange,
  onOpenSources,
}: {
  data: AnalyticsOverviewSeriesView;
  previousData?: AnalyticsOverviewSeriesView | null | undefined;
  windowDays: AnalyticsWindowDays;
  rangePreset?: AnalyticsRangePreset | undefined;
  onWindowDaysChange: (days: AnalyticsWindowDays) => void;
  onApplyCustomRange?: ((from: string, to: string) => void) | undefined;
  metricKeyFilter: string;
  onMetricKeyFilterChange: (key: string) => void;
  viewMode?: AnalyticsViewMode | undefined;
  onViewModeChange?: ((mode: AnalyticsViewMode) => void) | undefined;
  chartKind?: AnalyticsChartKind | undefined;
  onChartKindChange?: ((kind: AnalyticsChartKind) => void) | undefined;
  onOpenSources: () => void;
}) {
  const t = useTranslations('analyticsPage');
  const f = useFormat();
  const filterId = useId();
  const customFromId = useId();
  const customToId = useId();

  const activePreset: AnalyticsRangePreset = rangePreset ?? windowDays;
  const [localViewMode, setLocalViewMode] = useState<AnalyticsViewMode>('chart');
  const [localChartKind, setLocalChartKind] = useState<AnalyticsChartKind>('line');
  const [customOpen, setCustomOpen] = useState<boolean>(activePreset === 'custom');
  const [customFrom, setCustomFrom] = useState<string>(data.from);
  const [customTo, setCustomTo] = useState<string>(data.to);
  const [customError, setCustomError] = useState<string | null>(null);

  const viewMode = controlledViewMode ?? localViewMode;
  const setViewMode = onViewModeChange ?? setLocalViewMode;
  const chartKind = controlledChartKind ?? localChartKind;
  const setChartKind = onChartKindChange ?? setLocalChartKind;

  useEffect(() => {
    setCustomFrom(data.from);
    setCustomTo(data.to);
  }, [data.from, data.to]);

  useEffect(() => {
    if (activePreset === 'custom') {
      setCustomOpen(true);
    }
  }, [activePreset]);

  const metricLabel = (key: string): string =>
    formatMetricLabel(key, (known) => t(`metrics.${known}`));

  const filteredSeries = useMemo(
    () =>
      metricKeyFilter
        ? data.series.filter((point) => point.metricKey === metricKeyFilter)
        : data.series,
    [data.series, metricKeyFilter],
  );

  const seriesGroups = useMemo(() => groupSeriesByMetric(filteredSeries), [filteredSeries]);
  const metricCurrencyCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const group of seriesGroups) {
      counts.set(group.metricKey, (counts.get(group.metricKey) ?? 0) + 1);
    }
    return counts;
  }, [seriesGroups]);

  const hasPrevious = previousData !== null;
  const previousComparisonLabel = hasPrevious
    ? t('window.vsPrevious', { from: f.date(previousData.from), to: f.date(previousData.to) })
    : undefined;

  const comparison = data.comparison;
  const effectiveTimeZone = comparison?.timeZone;
  const todayIso = todayInTimeZone(effectiveTimeZone);

  // Prefer live backend comparison payloads (#13848) when present, honoring backend deltaPct withholding.
  // Backend withholds on range.from > today (not comparison.finance.from, which is always the 1st of the month).
  // Fall back to previousData-based comparisons for callers/tests without comparison metadata.
  const isFutureRange = data.from > todayIso;
  const cashDelta =
    comparison && data.finance.available && comparison.finance.available
      ? periodDeltaFromKpiDelta(comparison.finance.cash, {
          withheld: isFutureRange,
        })
      : null;

  const currentMonth = data.to.slice(0, 7);
  const previousMonth = comparison?.finance.previousFrom.slice(0, 7) ?? previousData?.to.slice(0, 7);
  const isFinanceRevenuePeriodFuture = comparison
    ? isFutureRange || comparison.finance.from > todayIso
    : false;
  const isFinanceRevenuePeriodPartial = comparison
    ? !isFinanceRevenuePeriodFuture &&
      (comparison.finance.snapshotTo < comparison.finance.to || todayIso < comparison.finance.to)
    : false;
  const revenueDelta =
    comparison && data.finance.available && comparison.finance.available
      ? periodDeltaFromKpiDelta(comparison.finance.revenue, {
          withheld: isFinanceRevenuePeriodPartial || isFinanceRevenuePeriodFuture,
        })
      : hasPrevious &&
          data.finance.available &&
          previousData.finance.available &&
          data.to < todayIso &&
          isLastDayOfMonth(data.to) &&
          previousMonth &&
          isImmediatelyPreviousMonth(previousMonth, currentMonth)
        ? computePeriodDelta(data.finance.revenue, previousData.finance.revenue)
        : null;

  const adSpendDelta =
    comparison && data.marketing.available && comparison.marketing.available
      ? periodDeltaFromKpiDelta(comparison.marketing.adSpend, {
          withheld: comparison.marketing.from > todayIso,
        })
      : hasPrevious && data.marketing.available && previousData.marketing.available
        ? computePeriodDelta(data.marketing.adSpend, previousData.marketing.adSpend)
        : null;

  const blendedRoasDelta =
    comparison &&
    data.marketing.available &&
    comparison.marketing.available &&
    comparison.marketing.blendedRoas !== null
      ? periodDeltaFromKpiDelta(comparison.marketing.blendedRoas)
      : null;

  const crmWonDelta =
    comparison && data.crm.available && comparison.crm.available
      ? periodDeltaFromKpiDelta(comparison.crm.wonDealsCount, {
          withheld: comparison.crm.truncated === true || comparison.crm.from > todayIso,
        })
      : null;

  const kpiDeltaText = (
    delta: ReturnType<typeof computePeriodDelta> | null,
    showUnavailable: boolean,
  ): string | undefined => {
    if (!delta) return undefined;
    if (delta.status === 'unavailable' && !showUnavailable) return undefined;
    return formatDeltaShortText(delta, t, f.number);
  };

  function handleCustomSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const validation = validateCustomDateRange(customFrom, customTo, ANALYTICS_SERIES_MAX_DAYS);
    if (!validation.ok) {
      if (validation.error === 'invalid_date') {
        setCustomError(t('window.invalidDate'));
      } else if (validation.error === 'inverted_range') {
        setCustomError(t('window.invertedRange'));
      } else {
        setCustomError(t('window.spanTooLarge', { maxDays: f.number(validation.maxDays) }));
      }
      return;
    }
    setCustomError(null);
    onApplyCustomRange?.(validation.from, validation.to);
  }

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('window.label')}>
            {ANALYTICS_WINDOW_OPTIONS.map((days) => (
              <Button
                key={days}
                type="button"
                size="sm"
                variant={activePreset === days ? 'default' : 'outline'}
                aria-pressed={activePreset === days}
                className="max-md:min-h-11"
                onClick={() => {
                  setCustomError(null);
                  setCustomOpen(false);
                  onWindowDaysChange(days);
                }}
              >
                {days === 7 ? t('window.days7') : days === 30 ? t('window.days30') : t('window.days90')}
              </Button>
            ))}
            {onApplyCustomRange && (
              <Button
                type="button"
                size="sm"
                variant={activePreset === 'custom' || customOpen ? 'default' : 'outline'}
                aria-pressed={activePreset === 'custom'}
                aria-expanded={customOpen}
                className="max-md:min-h-11"
                onClick={() => {
                  setCustomError(null);
                  setCustomOpen((prev) => !prev);
                }}
              >
                {t('window.custom')}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{t('window.rangeHint', { from: f.date(data.from), to: f.date(data.to) })}</span>
            {effectiveTimeZone && (
              <Badge variant="outline" data-testid="analytics-timezone-badge">
                {t('kpi.timeZoneBadge', { timeZone: effectiveTimeZone })}
              </Badge>
            )}
            <Badge variant="outline">
              {t('kpi.activeSources', { active: f.number(data.sources.active), total: f.number(data.sources.total) })}
            </Badge>
          </div>
        </div>

        {onApplyCustomRange && customOpen && (
          <form
            className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-card p-3"
            onSubmit={handleCustomSubmit}
            noValidate
          >
            <div className="min-w-36 flex-1 space-y-1">
              <Label htmlFor={customFromId} className="text-xs text-muted-foreground">
                {t('window.from')}
              </Label>
              <Input
                id={customFromId}
                type="date"
                value={customFrom}
                onChange={(e) => {
                  setCustomFrom(e.target.value);
                  setCustomError(null);
                }}
                max={customTo || undefined}
                className="max-md:min-h-11"
              />
            </div>
            <div className="min-w-36 flex-1 space-y-1">
              <Label htmlFor={customToId} className="text-xs text-muted-foreground">
                {t('window.to')}
              </Label>
              <Input
                id={customToId}
                type="date"
                value={customTo}
                onChange={(e) => {
                  setCustomTo(e.target.value);
                  setCustomError(null);
                }}
                min={customFrom || undefined}
                className="max-md:min-h-11"
              />
            </div>
            <Button type="submit" size="sm" className="max-md:min-h-11">
              {t('window.apply')}
            </Button>
            {customError && (
              <div className="w-full">
                <ErrorText>{customError}</ErrorText>
              </div>
            )}
          </form>
        )}
      </div>

      <StatStrip columns={4}>
        <StatCard
          data-testid="analytics-kpi-cash"
          label={t('kpi.financeCash')}
          value={data.finance.available ? f.money(data.finance.cash, data.currencyCode) : t('kpi.moduleOff')}
          delta={kpiDeltaText(cashDelta, Boolean(comparison))}
          deltaTone={cashDelta ? deltaToneForMetric(cashDelta, 'cash') : 'neutral'}
          hint={
            data.finance.available
              ? [
                  t('kpi.financeProfitHint', { amount: f.money(data.finance.profit, data.currencyCode) }),
                  comparison && comparison.finance.available
                    ? t('kpi.cashPreviousHint', {
                        date: f.date(comparison.finance.snapshotPreviousTo),
                        amount: f.money(comparison.finance.cash.previous, data.currencyCode),
                      })
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : undefined
          }
        />
        <StatCard
          data-testid="analytics-kpi-revenue"
          label={t('kpi.financeRevenue')}
          value={data.finance.available ? f.money(data.finance.revenue, data.currencyCode) : t('kpi.moduleOff')}
          delta={kpiDeltaText(revenueDelta, Boolean(comparison))}
          deltaTone={revenueDelta ? deltaToneForMetric(revenueDelta, 'revenue') : 'neutral'}
          hint={
            data.finance.available && comparison && comparison.finance.available && previousMonth
              ? [
                  t('kpi.revenuePreviousHint', {
                    month: f.monthYear(`${previousMonth}-15T12:00:00Z`),
                    amount: f.money(comparison.finance.revenue.previous, data.currencyCode),
                  }),
                  revenueDelta?.status === 'unavailable' && isFinanceRevenuePeriodPartial
                    ? t('kpi.partialPeriodHint')
                    : revenueDelta?.status === 'unavailable' && isFinanceRevenuePeriodFuture
                      ? t('kpi.futurePeriodHint')
                      : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : revenueDelta && revenueDelta.status !== 'unavailable' && previousMonth
                ? t('window.vsMonth', { month: f.monthYear(`${previousMonth}-15T12:00:00Z`) })
                : undefined
          }
        />
        <StatCard
          data-testid="analytics-kpi-adspend"
          label={t('kpi.marketingSpend')}
          value={data.marketing.available ? f.money(data.marketing.adSpend, data.currencyCode) : t('kpi.moduleOff')}
          delta={kpiDeltaText(adSpendDelta, Boolean(comparison))}
          deltaTone={adSpendDelta ? deltaToneForMetric(adSpendDelta, 'ad_spend') : 'neutral'}
          hint={
            data.marketing.available
              ? [
                  data.marketing.blendedRoas !== null
                    ? t('kpi.marketingRoas', { roas: data.marketing.blendedRoas })
                    : !hasPositiveAmount(data.marketing.adSpend)
                      ? t('kpi.marketingNoRoas')
                      : !data.finance.available
                        ? t('kpi.marketingRoasFinanceOff')
                        : t('kpi.marketingRoasUnavailable'),
                  blendedRoasDelta && blendedRoasDelta.status !== 'unavailable'
                    ? t('kpi.blendedRoasDelta', {
                        delta: formatDeltaShortText(blendedRoasDelta, t, f.number),
                      })
                    : null,
                  comparison && comparison.marketing.available
                    ? t('kpi.adSpendPreviousHint', {
                        from: f.date(comparison.marketing.previousFrom),
                        to: f.date(comparison.marketing.previousTo),
                        amount: f.money(comparison.marketing.adSpend.previous, data.currencyCode),
                      })
                    : adSpendDelta && adSpendDelta.status !== 'unavailable' && previousComparisonLabel
                      ? previousComparisonLabel
                      : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : undefined
          }
        />
        <StatCard
          data-testid="analytics-kpi-crm"
          label={t('kpi.crmDeals')}
          value={
            data.crm.available
              ? `${f.number(data.crm.openDealsCount)} / ${f.number(data.crm.wonDealsCount)}`
              : t('kpi.moduleOff')
          }
          delta={kpiDeltaText(crmWonDelta, Boolean(comparison))}
          deltaTone={crmWonDelta ? deltaToneForMetric(crmWonDelta, 'won_deals') : 'neutral'}
          hint={
            data.crm.available
              ? [
                  t('kpi.crmAmountsHint', {
                    pipeline: f.money(data.crm.pipelineAmount, data.currencyCode),
                    won: f.money(data.crm.wonAmount, data.currencyCode),
                  }),
                  comparison && comparison.crm.available
                    ? t('kpi.crmWonPreviousHint', {
                        current: f.number(comparison.crm.wonDealsCount.current),
                        previous: f.number(comparison.crm.wonDealsCount.previous),
                      })
                    : null,
                  comparison && comparison.crm.available && comparison.crm.truncated
                    ? t('kpi.crmTruncatedHint')
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : undefined
          }
        />
      </StatStrip>

      <Card>
        <CardHeader className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle>{t('series.title')}</CardTitle>
            <CardDescription>{t('series.subtitle')}</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(data.metricKeys.length > 0 || metricKeyFilter !== '') && (
              <div className="flex items-center gap-2">
                <Label htmlFor={filterId} className="sr-only sm:not-sr-only sm:text-xs sm:text-muted-foreground">
                  {t('series.filterLabel')}
                </Label>
                <NativeSelect
                  id={filterId}
                  value={metricKeyFilter}
                  onChange={(e) => onMetricKeyFilterChange(e.target.value)}
                >
                  <NativeSelectOption value="">{t('series.allMetrics')}</NativeSelectOption>
                  {metricKeyFilter && !data.metricKeys.includes(metricKeyFilter) && (
                    <NativeSelectOption value={metricKeyFilter}>
                      {metricLabel(metricKeyFilter)}
                    </NativeSelectOption>
                  )}
                  {data.metricKeys.map((key) => (
                    <NativeSelectOption key={key} value={key}>
                      {metricLabel(key)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            {filteredSeries.length > 0 && (
              <>
                <SegmentedControl
                  size="sm"
                  value={viewMode}
                  onValueChange={(value) => setViewMode(value as AnalyticsViewMode)}
                  aria-label={t('series.viewLabel')}
                >
                  <SegmentedControlItem value="chart">{t('series.viewChart')}</SegmentedControlItem>
                  <SegmentedControlItem value="table">{t('series.viewTable')}</SegmentedControlItem>
                </SegmentedControl>
                {viewMode === 'chart' && (
                  <SegmentedControl
                    size="sm"
                    value={chartKind}
                    onValueChange={(value) => setChartKind(value as AnalyticsChartKind)}
                    aria-label={t('series.chartTypeLabel')}
                  >
                    <SegmentedControlItem value="line">{t('series.chartLine')}</SegmentedControlItem>
                    <SegmentedControlItem value="bar">{t('series.chartBar')}</SegmentedControlItem>
                  </SegmentedControl>
                )}
              </>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {filteredSeries.length === 0 ? (
            data.series.length > 0 && metricKeyFilter ? (
              <Empty
                compact
                title={t('series.filteredEmptyTitle')}
                hint={t('series.filteredEmptyHint')}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    className="max-md:min-h-11"
                    onClick={() => onMetricKeyFilterChange('')}
                  >
                    {t('series.clearFilter')}
                  </Button>
                }
              />
            ) : (
              <Empty
                compact
                title={t('series.emptyTitle')}
                hint={t('series.emptyHint')}
                action={
                  <Button type="button" variant="outline" className="max-md:min-h-11" onClick={onOpenSources}>
                    {t('series.emptyAction')}
                  </Button>
                }
              />
            )
          ) : viewMode === 'chart' ? (
            <div
              className={
                seriesGroups.length === 1
                  ? 'grid grid-cols-1 gap-4'
                  : 'grid grid-cols-1 gap-4 lg:grid-cols-2'
              }
            >
              {seriesGroups.map((group) => {
                const previousValue = hasPrevious
                  ? comparisonValueForMetricCurrency(
                      previousData.series,
                      group.metricKey,
                      group.currencyCode,
                      group.aggregation,
                    )
                  : null;
                const delta = computePeriodDelta(group.summaryValue, previousValue);
                return (
                  <AnalyticsMetricCard
                    key={group.groupKey}
                    group={group}
                    label={metricLabel(group.metricKey)}
                    delta={delta}
                    hasPreviousBaseline={hasPrevious}
                    showCurrencyBadge={(metricCurrencyCounts.get(group.metricKey) ?? 0) > 1}
                    comparisonLabel={previousComparisonLabel}
                    chartKind={chartKind}
                  />
                );
              })}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('series.date')}</TableHead>
                    <TableHead scope="col">{t('series.metric')}</TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('series.value')}
                    </TableHead>
                    <TableHead scope="col">{t('series.currency')}</TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('series.samples')}
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('series.rows')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredSeries.map((point) => (
                    <TableRow key={`${point.date}-${point.metricKey}-${point.currencyCode}`}>
                      <TableCell className="tabular-nums">{f.date(point.date)}</TableCell>
                      <TableCell className="font-medium">{metricLabel(point.metricKey)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {isMonetaryMetricKey(point.metricKey)
                          ? f.money(point.value, point.currencyCode)
                          : f.number(point.value)}
                      </TableCell>
                      <TableCell>{point.currencyCode}</TableCell>
                      <TableCell className="text-right tabular-nums">{f.number(point.sampleCount)}</TableCell>
                      <TableCell className="text-right tabular-nums">{f.number(point.rowCount)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function AnalyticsSourcesPanel({
  sources,
  canManage,
  defaultCurrency,
  onCreateSource,
  isCreating,
  createError,
  createdName,
  onImportCsv,
  isImporting,
  importError,
  importResult,
}: {
  sources: AnalyticsSourceView[];
  canManage: boolean;
  defaultCurrency?: string | undefined;
  onCreateSource: (input: {
    name: string;
    kind: AnalyticsSourceKind;
    layer: AnalyticsSourceLayer;
    refreshCadence: AnalyticsRefreshCadence;
  }) => void;
  isCreating: boolean;
  createError: string | null;
  createdName: string | null;
  onImportCsv: (input: { sourceId: string; csv: string; defaultCurrencyCode: string }) => void;
  isImporting: boolean;
  importError: string | null;
  importResult: AnalyticsMetricImportCsvResult | null;
}) {
  const t = useTranslations('analyticsPage');
  const f = useFormat();

  const nameId = useId();
  const kindId = useId();
  const layerId = useId();
  const cadenceId = useId();
  const csvSourceId = useId();
  const csvCurrencyId = useId();
  const csvFileId = useId();
  const csvTextId = useId();

  const [name, setName] = useState('');
  const [kind, setKind] = useState<AnalyticsSourceKind>('csv');
  const [layer, setLayer] = useState<AnalyticsSourceLayer>('fallback');
  const [refreshCadence, setRefreshCadence] = useState<AnalyticsRefreshCadence>('daily');

  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [defaultCurrencyOverride, setDefaultCurrencyOverride] = useState<string | null>(null);
  const [csvText, setCsvText] = useState('');

  const resolvedDefaultCurrency = defaultCurrency?.trim().toUpperCase() || 'VND';
  const defaultCurrencyCode = defaultCurrencyOverride ?? resolvedDefaultCurrency;
  const effectiveSourceId = selectedSourceId || sources[0]?.id || '';

  function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    onCreateSource({ name: trimmed, kind, layer, refreshCadence });
    setName('');
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCsvText(reader.result);
      }
    };
    reader.readAsText(file);
  }

  function handleImportSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!effectiveSourceId || !csvText.trim()) return;
    onImportCsv({
      sourceId: effectiveSourceId,
      csv: csvText,
      defaultCurrencyCode: defaultCurrencyCode.trim().toUpperCase() || resolvedDefaultCurrency,
    });
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle>{t('sources.internalTitle')}</CardTitle>
            <CardDescription>{t('sources.internalHint')}</CardDescription>
          </div>
          <Badge variant="brand">{t('sources.internalBadge')}</Badge>
        </CardHeader>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('sources.listTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          {sources.length === 0 ? (
            <Empty compact title={t('sources.listEmptyTitle')} hint={t('sources.listEmptyHint')} />
          ) : (
            <ul className="divide-y divide-border">
              {sources.map((source) => (
                <li key={source.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{source.name}</span>
                      <Badge variant={statusBadgeVariant(source.status)}>
                        {t(`sources.statuses.${source.status}`)}
                      </Badge>
                      <Badge variant="outline">{t(`sources.kinds.${source.kind}`)}</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t(`sources.layers.${source.layer}`)} · {t(`sources.cadences.${source.refreshCadence}`)} ·{' '}
                      {source.lastSyncedAt
                        ? t('sources.lastSynced', { at: f.date(source.lastSyncedAt) })
                        : t('sources.neverSynced')}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {!canManage ? (
        <Alert>
          <p className="text-sm text-muted-foreground">{t('sources.readOnlyHint')}</p>
        </Alert>
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>{t('sources.createTitle')}</CardTitle>
              <CardDescription>{t('sources.createHint')}</CardDescription>
            </CardHeader>
            <CardContent>
              <form className="space-y-4" onSubmit={handleCreateSubmit}>
                <div className="space-y-1.5">
                  <Label htmlFor={nameId}>{t('sources.nameLabel')}</Label>
                  <Input
                    id={nameId}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('sources.namePlaceholder')}
                    maxLength={120}
                    required
                    className="max-md:min-h-11"
                  />
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={kindId}>{t('sources.kindLabel')}</Label>
                    <NativeSelect
                      id={kindId}
                      value={kind}
                      onChange={(e) => setKind(e.target.value as AnalyticsSourceKind)}
                    >
                      {ANALYTICS_SOURCE_KINDS.map((k) => (
                        <NativeSelectOption key={k} value={k}>
                          {t(`sources.kinds.${k}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={layerId}>{t('sources.layerLabel')}</Label>
                    <NativeSelect
                      id={layerId}
                      value={layer}
                      onChange={(e) => setLayer(e.target.value as AnalyticsSourceLayer)}
                    >
                      {ANALYTICS_SOURCE_LAYERS.map((l) => (
                        <NativeSelectOption key={l} value={l}>
                          {t(`sources.layers.${l}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={cadenceId}>{t('sources.cadenceLabel')}</Label>
                  <NativeSelect
                    id={cadenceId}
                    value={refreshCadence}
                    onChange={(e) => setRefreshCadence(e.target.value as AnalyticsRefreshCadence)}
                  >
                    {ANALYTICS_REFRESH_CADENCES.map((c) => (
                      <NativeSelectOption key={c} value={c}>
                        {t(`sources.cadences.${c}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                {createError && <ErrorText>{createError}</ErrorText>}
                {createdName && (
                  <Alert role="status" aria-live="polite">
                    {t('sources.createdNotice', { name: createdName })}
                  </Alert>
                )}

                <Button type="submit" disabled={isCreating || !name.trim()} className="max-md:min-h-11">
                  {isCreating ? t('sources.creating') : t('sources.createButton')}
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t('csvImport.title')}</CardTitle>
              <CardDescription>{t('csvImport.hint', { maxRows: f.number(ANALYTICS_CSV_MAX_ROWS) })}</CardDescription>
            </CardHeader>
            <CardContent>
              {sources.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('csvImport.noSourceHint')}</p>
              ) : (
                <form className="space-y-4" onSubmit={handleImportSubmit}>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={csvSourceId}>{t('csvImport.sourceLabel')}</Label>
                      <NativeSelect
                        id={csvSourceId}
                        value={effectiveSourceId}
                        onChange={(e) => setSelectedSourceId(e.target.value)}
                      >
                        <NativeSelectOption value="" disabled>
                          {t('csvImport.sourcePlaceholder')}
                        </NativeSelectOption>
                        {sources.map((source) => (
                          <NativeSelectOption key={source.id} value={source.id}>
                            {source.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor={csvCurrencyId}>{t('csvImport.currencyLabel')}</Label>
                      <Input
                        id={csvCurrencyId}
                        value={defaultCurrencyCode}
                        onChange={(e) => setDefaultCurrencyOverride(e.target.value.toUpperCase())}
                        maxLength={3}
                        className="max-md:min-h-11"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={csvFileId}>{t('csvImport.fileLabel')}</Label>
                    <Input
                      id={csvFileId}
                      type="file"
                      accept=".csv,text/csv"
                      onChange={handleFileChange}
                      className="max-md:min-h-11"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={csvTextId}>{t('csvImport.pasteLabel')}</Label>
                    <Textarea
                      id={csvTextId}
                      value={csvText}
                      onChange={(e) => setCsvText(e.target.value)}
                      placeholder={t('csvImport.pastePlaceholder')}
                      rows={5}
                      required
                    />
                  </div>

                  {importError && <ErrorText>{importError}</ErrorText>}
                  {importResult && (
                    <Alert role="status" aria-live="polite">
                      {t('csvImport.successSummary', {
                        processed: f.number(importResult.rowsProcessed),
                        upserted: f.number(importResult.rowsUpserted),
                        from: f.date(importResult.dateRange.from),
                        to: f.date(importResult.dateRange.to),
                      })}
                    </Alert>
                  )}

                  <Button
                    type="submit"
                    disabled={isImporting || !effectiveSourceId || !csvText.trim()}
                    className="max-md:min-h-11"
                  >
                    {isImporting ? t('csvImport.importing') : t('csvImport.importButton')}
                  </Button>
                </form>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

export function AnalyticsFunnelsEmpty({ onOpenSources }: { onOpenSources: () => void }) {
  const t = useTranslations('analyticsPage');
  return (
    <Empty
      title={t('funnels.emptyTitle')}
      hint={t('funnels.emptyHint')}
      action={
        <Button type="button" variant="outline" className="max-md:min-h-11" onClick={onOpenSources}>
          {t('funnels.emptyAction')}
        </Button>
      }
    />
  );
}

export function AnalyticsSavedViewsEmpty({ onOpenOverview }: { onOpenOverview: () => void }) {
  const t = useTranslations('analyticsPage');
  return (
    <Empty
      title={t('savedViews.emptyTitle')}
      hint={t('savedViews.emptyHint')}
      action={
        <Button type="button" variant="outline" className="max-md:min-h-11" onClick={onOpenOverview}>
          {t('savedViews.emptyAction')}
        </Button>
      }
    />
  );
}

export function AnalyticsPage() {
  const t = useTranslations('analyticsPage');
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const location = useLocation();
  const analyticsPathnameRef = useRef<string | null>(
    typeof window !== 'undefined' ? window.location.pathname : null,
  );
  const lastWrittenSearchRef = useRef<string | null>(null);

  const viewerTimeZone = useMemo(() => resolveViewerTimeZone(), []);
  const initialUrlState = useMemo(
    () => readAnalyticsUrlState(typeof window !== 'undefined' ? window.location.search : '', todayInTimeZone(viewerTimeZone)),
    [viewerTimeZone],
  );

  const [activeTab, setActiveTab] = useState<AnalyticsTab>(initialUrlState.tab);
  const [rangePreset, setRangePreset] = useState<AnalyticsRangePreset>(initialUrlState.preset);
  const [customRange, setCustomRange] = useState<{ from: string; to: string }>({
    from: initialUrlState.from,
    to: initialUrlState.to,
  });
  const [todayIso, setTodayIso] = useState<string>(() => todayInTimeZone(viewerTimeZone));
  const [metricKeyFilter, setMetricKeyFilter] = useState<string>(initialUrlState.metric);
  const [viewMode, setViewMode] = useState<AnalyticsViewMode>(initialUrlState.view);
  const [chartKind, setChartKind] = useState<AnalyticsChartKind>('line');
  const [alertFilter, setAlertFilter] = useState<AnalyticsAlertFilter>('all');
  const [acknowledgingAlertIds, setAcknowledgingAlertIds] = useState<ReadonlySet<string>>(() => new Set());
  const [acknowledgeErrorsById, setAcknowledgeErrorsById] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [createdName, setCreatedName] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<AnalyticsMetricImportCsvResult | null>(null);

  const windowDays: AnalyticsWindowDays = rangePreset === 'custom' ? 30 : rangePreset;

  const range = useMemo(
    () => (rangePreset === 'custom' ? customRange : rangeForWindow(rangePreset, todayIso)),
    [rangePreset, customRange, todayIso],
  );

  // Refresh the default preset anchor when the tab regains focus after midnight.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncToday = () => {
      const next = todayInTimeZone(viewerTimeZone);
      setTodayIso((prev) => (prev === next ? prev : next));
    };
    window.addEventListener('focus', syncToday);
    document.addEventListener('visibilitychange', syncToday);
    return () => {
      window.removeEventListener('focus', syncToday);
      document.removeEventListener('visibilitychange', syncToday);
    };
  }, [viewerTimeZone]);

  const prevRange = useMemo(
    () => previousPeriodRange(range.from, range.to),
    [range.from, range.to],
  );

  // Sync Analytics state to URL search params so filtered/ranged reports are shareable.
  // Guard on mounted pathname so Back/Forward navigation to another route never strips its query params.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') {
      return;
    }
    if (!shouldSyncAnalyticsUrl(analyticsPathnameRef.current, window.location.pathname)) {
      return;
    }
    const nextSearch = buildAnalyticsUrlSearch(
      {
        tab: activeTab,
        preset: rangePreset,
        from: range.from,
        to: range.to,
        metric: metricKeyFilter,
        view: viewMode,
      },
      window.location.search,
    );
    lastWrittenSearchRef.current = nextSearch;
    if (nextSearch !== window.location.search) {
      window.history.replaceState(
        window.history.state,
        '',
        `${window.location.pathname}${nextSearch}${window.location.hash}`,
      );
    }
  }, [activeTab, rangePreset, range.from, range.to, metricKeyFilter, viewMode]);

  // Reconcile state when in-app navigation links point back to this route with a different query string.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!shouldSyncAnalyticsUrl(analyticsPathnameRef.current, location.pathname)) {
      return;
    }
    const searchStr = location.searchStr ?? '';
    if (lastWrittenSearchRef.current !== null && searchStr === lastWrittenSearchRef.current) {
      return;
    }
    const next = readAnalyticsUrlState(searchStr, todayInTimeZone(viewerTimeZone));
    lastWrittenSearchRef.current = searchStr;
    setActiveTab(next.tab);
    setRangePreset(next.preset);
    setCustomRange({ from: next.from, to: next.to });
    setMetricKeyFilter(next.metric);
    setViewMode(next.view);
  }, [location.pathname, location.searchStr, viewerTimeZone]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      if (!shouldSyncAnalyticsUrl(analyticsPathnameRef.current, window.location.pathname)) {
        return;
      }
      const next = readAnalyticsUrlState(window.location.search, todayInTimeZone(viewerTimeZone));
      lastWrittenSearchRef.current = window.location.search;
      setActiveTab(next.tab);
      setRangePreset(next.preset);
      setCustomRange({ from: next.from, to: next.to });
      setMetricKeyFilter(next.metric);
      setViewMode(next.view);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [viewerTimeZone]);

  const meQuery = useQuery(orpc.me.get.queryOptions());
  const currentOrg = meQuery.data?.orgs.find((o) => o.slug === slug);
  const role = currentOrg?.role;
  const canManage = role === 'owner' || role === 'admin';
  const canAcknowledgeAlerts = role === 'owner' || role === 'admin' || role === 'member';

  const seriesQuery = useQuery(
    orpc.analytics.overview.series.queryOptions({
      input: {
        from: range.from,
        to: range.to,
        timeZone: viewerTimeZone,
      },
    }),
  );

  const previousSeriesQuery = useQuery({
    ...orpc.analytics.overview.series.queryOptions({
      input: {
        from: prevRange?.from ?? range.from,
        to: prevRange?.to ?? range.to,
        timeZone: viewerTimeZone,
        includeKpis: false,
      },
    }),
    enabled: activeTab === 'overview' && prevRange !== null,
  });

  const alertsQuery = useQuery({
    ...orpc.analytics.alert.list.queryOptions({
      input: {
        ...(alertFilter === 'unacknowledged' ? { unacknowledgedOnly: true } : {}),
        limit: ANALYTICS_ALERT_DEFAULT_LIMIT,
      },
    }),
    enabled: activeTab === 'overview',
  });

  useEffect(() => {
    if (!alertsQuery.isSuccess || alertsQuery.isFetching) return;
    setAcknowledgeErrorsById((prev) =>
      pruneAcknowledgeErrors(prev, alertsQuery.data.items, acknowledgingAlertIds),
    );
  }, [alertsQuery.isSuccess, alertsQuery.isFetching, alertsQuery.data, acknowledgingAlertIds]);

  const acknowledgeAlertMutation = useMutation({
    ...orpc.analytics.alert.acknowledge.mutationOptions(),
    onMutate: async (variables) => {
      setAcknowledgingAlertIds((prev) => {
        const next = new Set(prev);
        next.add(variables.alertId);
        return next;
      });
      setAcknowledgeErrorsById((prev) => {
        if (!prev.has(variables.alertId)) return prev;
        const next = new Map(prev);
        next.delete(variables.alertId);
        return next;
      });
      const alertListKey = orpc.analytics.alert.list.key();
      await queryClient.cancelQueries({ queryKey: alertListKey });
      const previousQueries = queryClient.getQueriesData<AnalyticsAlertListView>({
        queryKey: alertListKey,
      });
      const nowIso = new Date().toISOString();
      const knownUnacknowledged = previousQueries.some(
        ([, old]) =>
          old?.items.some((item) => item.id === variables.alertId && item.acknowledgedAt === null) ??
          false,
      );
      const restoredByKey: Array<{
        queryKey: readonly unknown[];
        rollback: AlertAcknowledgeOptimisticEntry;
        writtenAt: number | undefined;
      }> = [];
      for (const [queryKey, old] of previousQueries) {
        const applied = applyOptimisticAlertAcknowledge(old, variables.alertId, nowIso, {
          isUnackOnly: isUnacknowledgedOnlyAlertQueryKey(queryKey),
          knownUnacknowledged,
        });
        if (!applied) continue;
        queryClient.setQueryData<AnalyticsAlertListView>(queryKey, applied.next);
        restoredByKey.push({
          queryKey,
          rollback: applied.rollback,
          writtenAt: queryClient.getQueryState(queryKey)?.dataUpdatedAt,
        });
      }
      return { restoredByKey, optimisticAt: nowIso };
    },
    onError: (err, variables, context) => {
      setAcknowledgeErrorsById((prev) => {
        const next = new Map(prev);
        next.set(variables.alertId, errorMessage(err));
        return next;
      });
      for (const entry of context?.restoredByKey ?? []) {
        // Skip rollback if a newer refetch or write already superseded our optimistic snapshot.
        if (
          entry.writtenAt !== undefined &&
          queryClient.getQueryState(entry.queryKey)?.dataUpdatedAt !== entry.writtenAt
        ) {
          continue;
        }
        queryClient.setQueryData<AnalyticsAlertListView>(entry.queryKey, (current) =>
          revertOptimisticAlertAcknowledge(
            current,
            variables.alertId,
            context?.optimisticAt ?? '',
            entry.rollback,
          ),
        );
      }
    },
    onSuccess: (updated) => {
      if (updated.acknowledgedAt === null) return;
      // Refresh the acknowledged alert row in cache; unacknowledgedCount reconciles only after the server refetch below.
      queryClient.setQueriesData<AnalyticsAlertListView>(
        { queryKey: orpc.analytics.alert.list.key() },
        (old) =>
          old
            ? {
                ...old,
                items: old.items.map((item) => (item.id === updated.id ? updated : item)),
              }
            : old,
      );
    },
    onSettled: (_data, err, variables) => {
      setAcknowledgingAlertIds((prev) => {
        if (!prev.has(variables.alertId)) return prev;
        const next = new Set(prev);
        next.delete(variables.alertId);
        return next;
      });
      const alertListKey = orpc.analytics.alert.list.key();
      void queryClient
        .invalidateQueries({ queryKey: alertListKey })
        .then(() => {
          if (err) return;
          const entries = queryClient
            .getQueriesData<AnalyticsAlertListView>({ queryKey: alertListKey })
            .map(([queryKey, data]) => {
              const state = queryClient.getQueryState(queryKey);
              return {
                data,
                isFresh:
                  state !== undefined &&
                  state.status === 'success' &&
                  !state.isInvalidated &&
                  state.fetchStatus === 'idle' &&
                  state.error === null,
              };
            });
          const authoritativeCount = pickAuthoritativeAlertCount(entries);
          if (authoritativeCount === null) return;
          queryClient.setQueriesData<AnalyticsOverviewSeriesView>(
            { queryKey: orpc.analytics.overview.series.key() },
            (old) => {
              if (!old || old.alerts.unacknowledgedCount === authoritativeCount) return old;
              return {
                ...old,
                alerts: {
                  ...old.alerts,
                  unacknowledgedCount: authoritativeCount,
                },
              };
            },
          );
        })
        .catch(() => undefined);
    },
  });

  const sourcesQuery = useQuery(
    orpc.analytics.source.list.queryOptions({
      input: {},
    }),
  );

  const createSourceMutation = useMutation({
    ...orpc.analytics.source.create.mutationOptions(),
    onSuccess: (created) => {
      setCreatedName(created.name);
      void queryClient.invalidateQueries({ queryKey: orpc.analytics.source.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.analytics.overview.series.key() });
    },
  });

  const importCsvMutation = useMutation({
    ...orpc.analytics.metric.importCsv.mutationOptions(),
    onSuccess: (result) => {
      setImportResult(result);
      void queryClient.invalidateQueries({ queryKey: orpc.analytics.overview.series.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.analytics.source.list.key() });
    },
  });

  function handleWindowDaysChange(days: AnalyticsWindowDays) {
    setRangePreset(days);
    setCustomRange(rangeForWindow(days, todayIso));
  }

  function handleApplyCustomRange(from: string, to: string) {
    setRangePreset('custom');
    setCustomRange({ from, to });
  }

  function handleAlertFilterChange(nextFilter: AnalyticsAlertFilter) {
    setAlertFilter(nextFilter);
    setAcknowledgeErrorsById((prev) => (prev.size === 0 ? prev : new Map()));
  }

  const effectiveUnacknowledgedCount =
    alertsQuery.data?.unacknowledgedCount ??
    seriesQuery.data?.alerts.unacknowledgedCount ??
    0;

  const allAlertsCached = queryClient
    .getQueriesData<AnalyticsAlertListView>({ queryKey: orpc.analytics.alert.list.key() })
    .find(([key, data]) => data !== undefined && !isUnacknowledgedOnlyAlertQueryKey(key))?.[1];

  const hasAnyAlerts =
    effectiveUnacknowledgedCount > 0
      ? true
      : allAlertsCached !== undefined
        ? allAlertsCached.items.length > 0
        : alertFilter === 'all' && alertsQuery.isSuccess
          ? alertsQuery.data.items.length > 0
          : undefined;

  const failedAcknowledgeIds = useMemo(
    () => (acknowledgeErrorsById.size > 0 ? new Set(acknowledgeErrorsById.keys()) : undefined),
    [acknowledgeErrorsById],
  );

  return (
    <PageCanvas variant="wide">
      <PageHeader title={t('title')} subtitle={t('subtitle')} />

      <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as AnalyticsTab)}>
        <TabsList aria-label={t('tabs.label')} className="flex-wrap">
          <TabsTrigger value="overview">{t('tabs.overview')}</TabsTrigger>
          <TabsTrigger value="funnels">{t('tabs.funnels')}</TabsTrigger>
          <TabsTrigger value="sources">{t('tabs.sources')}</TabsTrigger>
          <TabsTrigger value="saved_views">{t('tabs.savedViews')}</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="mt-4 space-y-6">
          {seriesQuery.isPending ? (
            <div className="space-y-4" aria-busy="true" aria-label={t('loading')}>
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                <Skeleton className="h-24 rounded-xl" />
                <Skeleton className="h-24 rounded-xl" />
                <Skeleton className="h-24 rounded-xl" />
                <Skeleton className="h-24 rounded-xl" />
              </div>
              <Skeleton className="h-56 rounded-xl" />
            </div>
          ) : seriesQuery.isError ? (
            <div className="space-y-3">
              <ErrorText>{errorMessage(seriesQuery.error)}</ErrorText>
              <Button type="button" variant="outline" className="max-md:min-h-11" onClick={() => void seriesQuery.refetch()}>
                {t('retry')}
              </Button>
            </div>
          ) : (
            <AnalyticsOverviewPanel
              data={seriesQuery.data}
              previousData={previousSeriesQuery.isSuccess ? previousSeriesQuery.data : null}
              windowDays={windowDays}
              rangePreset={rangePreset}
              onWindowDaysChange={handleWindowDaysChange}
              onApplyCustomRange={handleApplyCustomRange}
              metricKeyFilter={metricKeyFilter}
              onMetricKeyFilterChange={setMetricKeyFilter}
              viewMode={viewMode}
              onViewModeChange={setViewMode}
              chartKind={chartKind}
              onChartKindChange={setChartKind}
              onOpenSources={() => setActiveTab('sources')}
            />
          )}

          <AnalyticsAlertsSection
            items={alertsQuery.data?.items ?? []}
            unacknowledgedCount={effectiveUnacknowledgedCount}
            hasAnyAlerts={hasAnyAlerts}
            filter={alertFilter}
            onFilterChange={handleAlertFilterChange}
            canAcknowledge={canAcknowledgeAlerts}
            showReadOnlyHint={role !== undefined && !canAcknowledgeAlerts}
            onAcknowledge={(alertId) => {
              acknowledgeAlertMutation.mutate({
                alertId,
                idempotencyKey: crypto.randomUUID(),
              });
            }}
            acknowledgingIds={acknowledgingAlertIds}
            isPending={alertsQuery.isPending}
            error={alertsQuery.isError ? errorMessage(alertsQuery.error) : null}
            acknowledgeError={
              acknowledgeErrorsById.size > 0
                ? [...acknowledgeErrorsById.values()].join(' · ')
                : null
            }
            failedAcknowledgeIds={failedAcknowledgeIds}
            onDismissAcknowledgeError={() =>
              setAcknowledgeErrorsById((prev) => (prev.size === 0 ? prev : new Map()))
            }
            onRetry={() => void alertsQuery.refetch()}
          />
        </TabsContent>

        <TabsContent value="funnels" className="mt-4">
          <AnalyticsFunnelsEmpty onOpenSources={() => setActiveTab('sources')} />
        </TabsContent>

        <TabsContent value="sources" className="mt-4">
          {sourcesQuery.isPending ? (
            <div className="space-y-4" aria-busy="true" aria-label={t('loading')}>
              <Skeleton className="h-24 rounded-xl" />
              <Skeleton className="h-48 rounded-xl" />
            </div>
          ) : sourcesQuery.isError ? (
            <div className="space-y-3">
              <ErrorText>{errorMessage(sourcesQuery.error)}</ErrorText>
              <Button type="button" variant="outline" className="max-md:min-h-11" onClick={() => void sourcesQuery.refetch()}>
                {t('retry')}
              </Button>
            </div>
          ) : (
            <AnalyticsSourcesPanel
              sources={sourcesQuery.data.items}
              canManage={canManage}
              defaultCurrency={seriesQuery.data?.currencyCode ?? currentOrg?.baseCurrency}
              onCreateSource={(input) => {
                setCreatedName(null);
                createSourceMutation.mutate(input);
              }}
              isCreating={createSourceMutation.isPending}
              createError={createSourceMutation.isError ? errorMessage(createSourceMutation.error) : null}
              createdName={createdName}
              onImportCsv={(input) => {
                setImportResult(null);
                importCsvMutation.mutate(input);
              }}
              isImporting={importCsvMutation.isPending}
              importError={importCsvMutation.isError ? errorMessage(importCsvMutation.error) : null}
              importResult={importResult}
            />
          )}
        </TabsContent>

        <TabsContent value="saved_views" className="mt-4">
          <AnalyticsSavedViewsEmpty onOpenOverview={() => setActiveTab('overview')} />
        </TabsContent>
      </Tabs>
    </PageCanvas>
  );
}
