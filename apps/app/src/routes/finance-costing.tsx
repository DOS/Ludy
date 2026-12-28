// SPDX-License-Identifier: AGPL-3.0-only
// SME Costing & Profitability Hub (/$slug/accounting/costing, Wave 70b, Refs #8126; Wave 29-3, Refs #13188):
// Per-SKU, per-Customer, per-Channel gross margin analysis and GL-reconciled Project & Contract P&L
// (Month / Quarter / YTD), formula-safe CSV export, and optional Vy Drawer handoff.
// Works 100% deterministically with AI off.
import { useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  isGlobalPack,
  isInternationalRegime,
  type CostObjectKind,
  type CostingMarginStatusOut,
  type CostingProfitabilityRowOut,
  type CostingProjectPnlBucketOut,
  type CostingProjectPnlPeriodKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { CostingOverheadModal } from '../components/finance/costing-overhead-modal.tsx';
import { CostingProjectPnlControls, CostingProjectPnlTab } from '../components/finance/costing-project-pnl-tab.tsx';
import {
  CardSkeleton,
  Empty,
  LoadError,
  MoneyText,
  Notice,
  PageCanvas,
  PageHeader,
  TableSkeleton,
} from '../components/ui.tsx';
import { normalizeOrgCurrency, useOrgCurrency } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { canManageCostingTargetsRole, canProposeOverheadRole } from '../lib/costing-overhead.ts';
import {
  buildProjectPnlCsv,
  buildProjectPnlQuarterOptions,
  escapeCostingCsvCell,
  quarterOfMonth,
} from '../lib/costing-project-pnl.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { formatMoney } from '../lib/format.ts';
import { dispatchOpenVyDrawer } from '../lib/home-vy.ts';
import { closeMonths, defaultCloseMonth } from '../lib/month-close.ts';

type CostingTab = 'sku' | 'customer' | 'channel' | 'projects';
type StatusFilter = 'all' | 'loss' | 'thin' | 'healthy';

const COSTING_TABS: readonly CostingTab[] = ['sku', 'customer', 'channel', 'projects'];
const DIMENSION_TABS: readonly Exclude<CostingTab, 'projects'>[] = ['sku', 'customer', 'channel'];
const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'loss', 'thin', 'healthy'];
const EMPTY_SEED_BUCKETS: readonly CostingProjectPnlBucketOut[] = [];

function normalizeSearch(value: string): string {
  return value
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'd')
    .toLowerCase()
    .trim();
}

function statusBadgeVariant(status: CostingMarginStatusOut): 'destructive' | 'warning' | 'success' | 'outline' {
  if (status === 'loss') return 'destructive';
  if (status === 'thin') return 'warning';
  if (status === 'healthy') return 'success';
  return 'outline';
}

function formatDeltaPct(delta: string | null): string {
  if (delta === null) return '--';
  const trimmed = delta.trim();
  if (trimmed.startsWith('-') || trimmed === '0.00') return `${trimmed} pp`;
  return `+${trimmed} pp`;
}

export function FinanceCostingPage() {
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const t = useTranslations('financeCosting');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const bookCurrency = useOrgCurrency();
  const entity = useChosenEntity();
  const gmName = useCoworkerNames().gm;
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = org.data?.slug === undefined || org.data.slug === slug;
  const orgVerified = !org.isPending && (slug === undefined || org.data?.slug === slug);
  const isGlobalOrg = Boolean(slug && org.data?.slug === slug && isGlobalPack(org.data));
  const effectiveCurrency =
    slug && org.data?.slug === slug && org.data.baseCurrency
      ? normalizeOrgCurrency(org.data.baseCurrency)
      : bookCurrency;

  const today = useMemo(() => new Date(), []);
  const months = useMemo(() => closeMonths(today), [today]);
  const quarterOptions = useMemo(() => buildProjectPnlQuarterOptions(months), [months]);

  const [month, setMonth] = useState<string>(() => defaultCloseMonth(today));
  const [projectPeriodKind, setProjectPeriodKind] = useState<CostingProjectPnlPeriodKind>('month');
  const [projectQuarter, setProjectQuarter] = useState<string>(() => quarterOfMonth(defaultCloseMonth(today)));
  const [projectKindFilter, setProjectKindFilter] = useState<'all' | CostObjectKind>('all');
  const [activeTab, setActiveTab] = useState<CostingTab>('sku');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [overheadOpen, setOverheadOpen] = useState(false);

  const canManageTargets = orgMatchesSlug && canManageCostingTargetsRole(org.data?.role);
  const canProposeOverhead = orgMatchesSlug && canProposeOverheadRole(org.data?.role);

  const prevScopeRef = useRef<{ slug: string | undefined; legalEntityId: string | undefined }>({
    slug,
    legalEntityId: entity.legalEntityId,
  });

  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.slug === slug && prev.legalEntityId === entity.legalEntityId) return;
    prevScopeRef.current = { slug, legalEntityId: entity.legalEntityId };
    const nextMonth = defaultCloseMonth(today);
    setMonth(nextMonth);
    setProjectPeriodKind('month');
    setProjectQuarter(quarterOfMonth(nextMonth));
    setProjectKindFilter('all');
    setActiveTab('sku');
    setStatusFilter('all');
    setSearch('');
    setOverheadOpen(false);
  }, [slug, entity.legalEntityId, today]);

  const isProjectsTab = activeTab === 'projects';
  const activeProjectPeriod = projectPeriodKind === 'quarter' ? projectQuarter : month;

  const queryInput = useMemo(
    () => ({
      month,
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
    }),
    [month, entity.legalEntityId],
  );

  const projectPnlQueryInput = useMemo(
    () => ({
      periodKind: projectPeriodKind,
      period: activeProjectPeriod,
      limit: 200,
      ...(projectKindFilter !== 'all' ? { kind: projectKindFilter } : {}),
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
    }),
    [projectPeriodKind, activeProjectPeriod, projectKindFilter, entity.legalEntityId],
  );

  const costingQuery = useQuery({
    ...orpc.financeCosting.profitability.queryOptions({ input: queryInput }),
    enabled: entity.ready && orgVerified,
  });
  const projectPnlQuery = useQuery({
    ...orpc.financeCosting.projectPnl.queryOptions({ input: projectPnlQueryInput }),
    enabled: entity.ready && orgVerified && isProjectsTab,
  });
  const report = orgMatchesSlug ? costingQuery.data : undefined;
  const projectReport = orgMatchesSlug ? projectPnlQuery.data : undefined;
  const activeQuery = isProjectsTab ? projectPnlQuery : costingQuery;
  const activeRegime = isProjectsTab ? projectReport?.regime : report?.regime;
  const isIntlReport = activeRegime ? isInternationalRegime(activeRegime) : false;
  const showGlobalRegime = Boolean((isProjectsTab ? projectReport : report) && (isGlobalOrg || isIntlReport));
  const regimeMeta = activeRegime ? ACCOUNTING_STANDARD_META[activeRegime] : null;
  const globalStandardLabel =
    activeRegime && isIntlReport && regimeMeta ? regimeMeta.displayLabel : t('globalStandardFallback');
  const globalStandardShort =
    activeRegime && isIntlReport && regimeMeta ? regimeMeta.shortLabel : t('globalStandardFallback');

  const channelDisplayName = useCallback(
    (key: string): string => {
      if (key === 'direct' || key === 'shopee' || key === 'tiktok' || key === 'lazada') {
        return t(`channels.${key}`);
      }
      return key;
    },
    [t],
  );

  const tabRows = useMemo<readonly CostingProfitabilityRowOut[]>(() => {
    if (!report || activeTab === 'projects') return [];
    if (activeTab === 'sku') return report.bySku;
    if (activeTab === 'customer') return report.byCustomer;
    return report.byChannel;
  }, [report, activeTab]);

  const filteredRows = useMemo(() => {
    if (activeTab === 'projects') return [];
    const q = normalizeSearch(search);
    return tabRows.filter((row) => {
      if (statusFilter !== 'all' && row.status !== statusFilter) return false;
      if (!q) return true;
      const displayLabel = activeTab === 'channel' ? channelDisplayName(row.key) : row.label;
      const haystack = normalizeSearch(`${row.code ?? ''} ${displayLabel}`);
      return haystack.includes(q);
    });
  }, [tabRows, statusFilter, search, activeTab, channelDisplayName]);

  const filteredProjectRows = useMemo<readonly CostingProjectPnlBucketOut[]>(() => {
    if (!projectReport) return [];
    const q = normalizeSearch(search);
    return projectReport.projects.filter((row) => {
      if (projectKindFilter !== 'all' && row.costObjectKind !== projectKindFilter) return false;
      if (statusFilter !== 'all' && row.status !== statusFilter) return false;
      if (!q) return true;
      const haystack = normalizeSearch(`${row.costObjectCode} ${row.label}`);
      return haystack.includes(q);
    });
  }, [projectReport, projectKindFilter, statusFilter, search]);

  const projectLossCount = useMemo(() => {
    if (!projectReport) return 0;
    return projectReport.projects.filter((r) => r.status === 'loss').length;
  }, [projectReport]);

  const lossCounts = useMemo(() => {
    return {
      sku: report ? report.bySku.filter((r) => r.status === 'loss').length : 0,
      customer: report ? report.byCustomer.filter((r) => r.status === 'loss').length : 0,
      channel: report ? report.byChannel.filter((r) => r.status === 'loss').length : 0,
      projects: projectLossCount,
    };
  }, [report, projectLossCount]);

  const handleDownloadCsv = () => {
    if (!orgMatchesSlug) return;
    if (isProjectsTab) {
      if (!projectReport || projectPnlQuery.isError) return;
      const includeSummaryRows = !search.trim() && statusFilter === 'all' && projectKindFilter === 'all';
      const includeOtherAssigned = Boolean(
        includeSummaryRows || (projectReport.truncated && !search.trim() && statusFilter === 'all'),
      );
      const csv = buildProjectPnlCsv(
        projectReport,
        filteredProjectRows,
        {
          period: t('projects.csv.period'),
          range: t('projects.csv.range'),
          kind: t('projects.csv.kind'),
          code: t('csv.code'),
          label: t('csv.name'),
          revenue: t('csv.revenue'),
          directCost: t('projects.csv.directCost'),
          grossProfit: t('csv.grossProfit'),
          opex: t('projects.csv.opex'),
          netProfit: t('projects.csv.netProfit'),
          netMarginPct: t('projects.csv.netMarginPct'),
          status: t('csv.status'),
          entryCount: t('projects.csv.entryCount'),
          kindNames: {
            project: t('projects.kindNames.project'),
            contract: t('projects.kindNames.contract'),
            department: t('projects.kindNames.department'),
            unassigned: t('projects.kindNames.unassigned'),
            other_assigned: t('projects.kindNames.other_assigned'),
            total: t('projects.csv.totalLabel'),
          },
          statusNames: {
            loss: t('status.loss'),
            thin: t('status.thin'),
            healthy: t('status.healthy'),
            no_revenue: t('status.no_revenue'),
          },
        },
        { includeSummaryRows, includeOtherAssigned },
      );
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `ludy-costing-projects-${projectReport.periodKind}-${projectReport.period}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      return;
    }

    if (!report || costingQuery.isError || filteredRows.length === 0) return;
    const dimLabel = t(`tabs.${activeTab}`);
    const headerCells = [
      t('csv.dimension'),
      t('csv.code'),
      t('csv.name'),
      t('csv.revenue'),
      t('csv.cogs'),
      t('csv.grossProfit'),
      t('csv.grossMarginPct'),
      t('csv.priorGrossMarginPct'),
      t('csv.marginDeltaPct'),
      t('csv.status'),
    ];
    const lines = [headerCells.map(escapeCostingCsvCell).join(',')];
    for (const row of filteredRows) {
      const displayLabel = activeTab === 'channel' ? channelDisplayName(row.key) : row.label;
      lines.push(
        [
          dimLabel,
          row.code ?? '',
          displayLabel,
          row.revenue,
          row.cogs,
          row.grossProfit,
          row.grossMarginPct ?? '',
          row.priorGrossMarginPct ?? '',
          row.marginDeltaPct ?? '',
          t(`status.${row.status}`),
        ]
          .map(escapeCostingCsvCell)
          .join(','),
      );
    }
    const csv = `\uFEFF${lines.join('\r\n')}\r\n`;
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ludy-costing-${activeTab}-${month}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const projectsHaveActiveFilters = Boolean(search.trim() || statusFilter !== 'all' || projectKindFilter !== 'all');
  const canExportCsv = isProjectsTab
    ? Boolean(
        orgMatchesSlug &&
          projectReport &&
          !projectPnlQuery.isError &&
          (!projectsHaveActiveFilters || filteredProjectRows.length > 0),
      )
    : Boolean(orgMatchesSlug && report && !costingQuery.isError && filteredRows.length > 0);

  const handleAskVy = () => {
    if (!orgMatchesSlug) return;
    if (isProjectsTab) {
      dispatchOpenVyDrawer({
        prompt: t('projects.askVyPrompt', {
          periodKind: t(`projects.periodKinds.${projectPeriodKind}`),
          period: activeProjectPeriod,
        }),
      });
      return;
    }
    dispatchOpenVyDrawer({
      prompt: t('askVyPrompt', { month, dimension: t(`tabs.${activeTab}`) }),
    });
  };

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {(!isProjectsTab || projectPeriodKind !== 'quarter') && (
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="whitespace-nowrap">
                  {isProjectsTab && projectPeriodKind === 'ytd' ? t('projects.ytdThroughLabel') : t('monthLabel')}
                </span>
                <NativeSelect
                  className="w-40 min-h-11 pointer-coarse:min-h-11 [&_select]:min-h-11 [&_select]:pointer-coarse:min-h-11"
                  value={month}
                  onChange={(e) => setMonth(e.target.value)}
                  data-testid="costing-month-select"
                >
                  {months.map((m) => (
                    <NativeSelectOption key={m} value={m}>
                      {t('monthOption', { month: String(Number(m.slice(5))), year: m.slice(0, 4) })}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 pointer-coarse:min-h-11"
              onClick={handleDownloadCsv}
              disabled={!canExportCsv}
              data-testid="costing-csv-export"
            >
              {t('exportCsvAction')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="min-h-11 pointer-coarse:min-h-11"
              onClick={handleAskVy}
              disabled={!orgMatchesSlug}
              data-testid="costing-ask-vy"
            >
              {t('askVyAction', { name: gmName })}
            </Button>
          </div>
        }
      />

      {orgMatchesSlug && activeQuery.isError && (
        <div className="accounting-panel-reveal mb-4">
          <LoadError
            error={activeQuery.error}
            refetch={activeQuery.refetch}
            isFetching={activeQuery.isFetching}
          />
        </div>
      )}

      {showGlobalRegime && !activeQuery.isError && (
        <div
          className="accounting-panel-reveal mb-4 flex flex-wrap items-center gap-2"
          data-testid="costing-global-regime-bar"
        >
          <Badge variant="secondary" className="accounting-status-badge" data-testid="costing-regime-badge">
            {globalStandardLabel}
          </Badge>
          {isIntlReport && (
            <span className="font-mono text-xs text-muted-foreground" data-testid="costing-regime-accounts">
              {isProjectsTab ? t('projects.globalAccountsHint') : t('globalAccountsHint')}
            </span>
          )}
        </div>
      )}

      {!isProjectsTab && report?.stockClosePending && !costingQuery.isError && (
        <div className="accounting-panel-reveal mb-4">
          <Notice>{t('stockClosePendingNotice')}</Notice>
        </div>
      )}

      {isProjectsTab ? (
        !projectReport && (!orgMatchesSlug || !projectPnlQuery.isError) ? (
          <div
            className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5"
            data-testid="costing-projects-stat-strip-skeleton"
          >
            {[0, 1, 2, 3, 4].map((i) => (
              <CardSkeleton key={i} className="min-h-[104px]" />
            ))}
          </div>
        ) : (
          <div
            className="accounting-entry-reveal mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5"
            data-testid="costing-projects-stat-strip"
          >
            <StatCard
              className="min-w-0"
              label={t('projects.stats.revenue')}
              value={
                projectPnlQuery.isError ? (
                  <span className="text-muted-foreground">--</span>
                ) : projectReport ? (
                  <MoneyText data-testid="stat-project-pnl-revenue">
                    {formatMoney(projectReport.totals.revenue, locale, effectiveCurrency)}
                  </MoneyText>
                ) : (
                  '...'
                )
              }
              hint={
                !projectPnlQuery.isError && projectReport
                  ? t('projects.rangeText', { from: projectReport.from, to: projectReport.to })
                  : undefined
              }
            />
            <StatCard
              className="min-w-0"
              label={t('projects.stats.directCost')}
              value={
                projectPnlQuery.isError ? (
                  <span className="text-muted-foreground">--</span>
                ) : projectReport ? (
                  <MoneyText data-testid="stat-project-pnl-direct-cost">
                    {formatMoney(projectReport.totals.directCost, locale, effectiveCurrency)}
                  </MoneyText>
                ) : (
                  '...'
                )
              }
            />
            <StatCard
              className="min-w-0"
              label={t('projects.stats.opex')}
              value={
                projectPnlQuery.isError ? (
                  <span className="text-muted-foreground">--</span>
                ) : projectReport ? (
                  <MoneyText data-testid="stat-project-pnl-opex">
                    {formatMoney(projectReport.totals.opex, locale, effectiveCurrency)}
                  </MoneyText>
                ) : (
                  '...'
                )
              }
            />
            <StatCard
              className="min-w-0"
              label={t('projects.stats.netProfit')}
              value={
                projectPnlQuery.isError ? (
                  <span className="text-muted-foreground">--</span>
                ) : projectReport ? (
                  <MoneyText
                    className={cn(projectReport.totals.netProfit.startsWith('-') && 'text-destructive')}
                    data-testid="stat-project-pnl-net-profit"
                  >
                    {formatMoney(projectReport.totals.netProfit, locale, effectiveCurrency)}
                  </MoneyText>
                ) : (
                  '...'
                )
              }
            />
            <StatCard
              className="min-w-0"
              label={t('projects.stats.netMarginPct')}
              value={
                projectPnlQuery.isError ? (
                  <span className="text-muted-foreground">--</span>
                ) : projectReport ? (
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span className="font-mono tabular-nums" data-testid="stat-project-pnl-net-margin">
                      {projectReport.totals.netMarginPct !== null
                        ? t('stats.marginPctValue', { pct: projectReport.totals.netMarginPct })
                        : t('stats.marginUnavailable')}
                    </span>
                    {projectLossCount > 0 && (
                      <Badge
                        variant="destructive"
                        className="accounting-status-badge"
                        data-testid="stat-project-pnl-loss-badge"
                      >
                        {projectReport.truncated
                          ? t('projects.stats.lossCountBadgePartial', { count: String(projectLossCount) })
                          : t('projects.stats.lossCountBadge', { count: String(projectLossCount) })}
                      </Badge>
                    )}
                  </span>
                ) : (
                  '...'
                )
              }
              hint={
                !projectPnlQuery.isError && projectReport
                  ? projectReport.tieOut.reconciled
                    ? t('projects.tieOut.reconciled')
                    : t('projects.tieOut.mismatch')
                  : undefined
              }
            />
          </div>
        )
      ) : !report && (!orgMatchesSlug || !costingQuery.isError) ? (
        <StatStrip columns={4} className="mb-6" data-testid="costing-stat-strip-skeleton">
          {[0, 1, 2, 3].map((i) => (
            <CardSkeleton key={i} className="min-h-[104px]" />
          ))}
        </StatStrip>
      ) : (
        <StatStrip columns={4} className="accounting-entry-reveal mb-6" data-testid="costing-stat-strip">
          <StatCard
            label={t('stats.netRevenue')}
            value={
              costingQuery.isError ? (
                <span className="text-muted-foreground">--</span>
              ) : report ? (
                <MoneyText data-testid="stat-costing-revenue">
                  {formatMoney(report.totals.totalRevenue, locale, effectiveCurrency)}
                </MoneyText>
              ) : (
                '...'
              )
            }
            hint={
              !costingQuery.isError && report && regimeMeta
                ? showGlobalRegime
                  ? isIntlReport
                    ? t('stats.globalRegimeHint', { standard: globalStandardShort })
                    : globalStandardShort
                  : t('stats.regimeHint', { regime: regimeMeta.shortLabel })
                : undefined
            }
          />

          <StatCard
            label={t('stats.cogs')}
            value={
              costingQuery.isError ? (
                <span className="text-muted-foreground">--</span>
              ) : report ? (
                <MoneyText data-testid="stat-costing-cogs">
                  {formatMoney(report.totals.totalCogs, locale, effectiveCurrency)}
                </MoneyText>
              ) : (
                '...'
              )
            }
            hint={
              !costingQuery.isError && report && report.stockClosePending
                ? t('stats.stockPendingHint')
                : undefined
            }
          />

          <StatCard
            label={t('stats.grossProfit')}
            value={
              costingQuery.isError ? (
                <span className="text-muted-foreground">--</span>
              ) : report ? (
                <MoneyText
                  className={cn(report.totals.totalGrossProfit.startsWith('-') && 'text-destructive')}
                  data-testid="stat-costing-gross-profit"
                >
                  {formatMoney(report.totals.totalGrossProfit, locale, effectiveCurrency)}
                </MoneyText>
              ) : (
                '...'
              )
            }
          />

          <StatCard
            label={t('stats.grossMarginPct')}
            value={
              costingQuery.isError ? (
                <span className="text-muted-foreground">--</span>
              ) : report ? (
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span className="font-mono tabular-nums" data-testid="stat-costing-margin">
                    {report.totals.overallMarginPct !== null
                      ? t('stats.marginPctValue', { pct: report.totals.overallMarginPct })
                      : t('stats.marginUnavailable')}
                  </span>
                  {report.totals.lossItemCount > 0 && (
                    <Badge variant="destructive" className="accounting-status-badge" data-testid="stat-costing-loss-badge">
                      {t('stats.lossCountBadge', { count: String(report.totals.lossItemCount) })}
                    </Badge>
                  )}
                </span>
              ) : (
                '...'
              )
            }
            hint={
              !costingQuery.isError && report
                ? t('stats.momDeltaHint', {
                    delta: formatDeltaPct(report.totals.overallMarginDeltaPct),
                    priorMonth: report.priorMonth,
                  })
                : undefined
            }
          />
        </StatStrip>
      )}

      <Card className="p-4">
        <Tabs
          className="gap-4"
          value={activeTab}
          onValueChange={(next) => {
            if (next === 'sku' || next === 'customer' || next === 'channel' || next === 'projects') setActiveTab(next);
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList aria-label={t('tabsAriaLabel')} className="h-auto flex-wrap">
              {COSTING_TABS.map((tab) => {
                const tabLoss = lossCounts[tab];
                const hideLoss = tab === 'projects' ? projectPnlQuery.isError : costingQuery.isError;
                return (
                  <TabsTrigger
                    key={tab}
                    value={tab}
                    className="min-h-11 flex-none gap-1.5 px-3 focus-visible:ring-2 focus-visible:ring-ring md:min-h-8 pointer-coarse:min-h-11"
                    data-testid={`costing-tab-${tab}`}
                  >
                    <span>{t(`tabs.${tab}`)}</span>
                    {!hideLoss && tabLoss > 0 && (
                      <Badge variant="destructive" className="accounting-status-badge" data-testid={`costing-tab-loss-${tab}`}>
                        {String(tabLoss)}
                      </Badge>
                    )}
                  </TabsTrigger>
                );
              })}
            </TabsList>

            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={isProjectsTab ? t('projects.searchPlaceholder') : t('searchPlaceholder')}
                aria-label={t('searchLabel')}
                className="min-h-11 pointer-coarse:min-h-11 w-56"
                data-testid="costing-search"
              />
              <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('statusFilterLabel')}>
                {STATUS_FILTERS.map((sf) => (
                  <Button
                    key={sf}
                    type="button"
                    variant={statusFilter === sf ? 'secondary' : 'ghost'}
                    size="sm"
                    className="min-h-11 pointer-coarse:min-h-11"
                    aria-pressed={statusFilter === sf}
                    onClick={() => setStatusFilter(sf)}
                    data-testid={`costing-status-${sf}`}
                  >
                    {t(`statusFilter.${sf}`)}
                  </Button>
                ))}
              </div>
            </div>
          </div>

          {isProjectsTab && (
            <CostingProjectPnlControls
              periodKind={projectPeriodKind}
              onPeriodKindChange={setProjectPeriodKind}
              quarter={projectQuarter}
              quarterOptions={quarterOptions}
              onQuarterChange={setProjectQuarter}
              kindFilter={projectKindFilter}
              onKindFilterChange={setProjectKindFilter}
              onOpenOverhead={() => setOverheadOpen(true)}
            />
          )}

          {((isProjectsTab && projectReport && !projectPnlQuery.isError) || (!isProjectsTab && report && !costingQuery.isError)) && (
            <p className="sr-only" role="status" aria-live="polite" data-testid="costing-live-status">
              {`${t(`tabs.${activeTab}`)} · ${t(`statusFilter.${statusFilter}`)}: ${isProjectsTab ? filteredProjectRows.length : filteredRows.length}`}
            </p>
          )}

          {DIMENSION_TABS.map((tab) => (
            <TabsContent key={tab} value={tab}>
              {tab !== activeTab ? null : !report && (!orgMatchesSlug || !costingQuery.isError) ? (
                <div data-testid="costing-table-skeleton">
                  <TableSkeleton columns={activeTab === 'sku' ? 8 : 7} rows={6} rowClassName="min-h-11 py-2" />
                </div>
              ) : costingQuery.isError ? null : filteredRows.length === 0 ? (
                <div className="accounting-panel-reveal">
                  <Empty
                    title={t('emptyTitle')}
                    hint={t('emptyHint')}
                    action={
                      search || statusFilter !== 'all' ? (
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11 pointer-coarse:min-h-11"
                          onClick={() => {
                            setSearch('');
                            setStatusFilter('all');
                          }}
                        >
                          {t('resetFilters')}
                        </Button>
                      ) : undefined
                    }
                  />
                </div>
              ) : (
                <div className="accounting-table-region">
                  <Table
                    container={{
                      tabIndex: 0,
                      role: 'region',
                      'aria-label': t(`tabs.${activeTab}`),
                      className: 'max-h-[480px] overflow-auto rounded-md border focus-visible:ring-2 focus-visible:ring-ring print:max-h-none print:overflow-visible',
                    }}
                    data-testid={`costing-table-${activeTab}`}
                  >
                    <TableHeader className="sticky top-0 z-10 bg-muted [&_th]:bg-muted">
                      <TableRow>
                        {activeTab === 'sku' && <TableHead scope="col">{t('columns.code')}</TableHead>}
                        <TableHead scope="col">{t(`columns.name_${activeTab}`)}</TableHead>
                        <TableHead scope="col" className="text-right">{t('columns.revenue')}</TableHead>
                        <TableHead scope="col" className="text-right">{t('columns.cogs')}</TableHead>
                        <TableHead scope="col" className="text-right">{t('columns.grossProfit')}</TableHead>
                        <TableHead scope="col" className="text-right">{t('columns.grossMarginPct')}</TableHead>
                        <TableHead scope="col" className="text-right">{t('columns.marginDeltaPct')}</TableHead>
                        <TableHead scope="col">{t('columns.status')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredRows.map((row) => {
                        const displayName = activeTab === 'channel' ? channelDisplayName(row.key) : row.label;
                        return (
                          <TableRow key={row.key} data-testid={`costing-row-${row.key}`}>
                            {activeTab === 'sku' && (
                              <TableCell className="font-mono text-xs text-muted-foreground">
                                {row.code ?? '--'}
                              </TableCell>
                            )}
                            <TableCell className="font-medium text-foreground">{displayName}</TableCell>
                            <TableCell className="text-right">
                              <MoneyText>{formatMoney(row.revenue, locale, effectiveCurrency)}</MoneyText>
                            </TableCell>
                            <TableCell className="text-right">
                              <MoneyText>{formatMoney(row.cogs, locale, effectiveCurrency)}</MoneyText>
                            </TableCell>
                            <TableCell className="text-right">
                              <MoneyText className={cn(row.grossProfit.startsWith('-') && 'text-destructive')}>
                                {formatMoney(row.grossProfit, locale, effectiveCurrency)}
                              </MoneyText>
                            </TableCell>
                            <TableCell className="text-right font-mono tabular-nums">
                              {row.grossMarginPct !== null
                                ? t('stats.marginPctValue', { pct: row.grossMarginPct })
                                : '--'}
                            </TableCell>
                            <TableCell
                              className={cn(
                                'text-right font-mono tabular-nums text-xs',
                                row.marginDeltaPct?.startsWith('-') ? 'text-destructive' : 'text-muted-foreground',
                              )}
                            >
                              {formatDeltaPct(row.marginDeltaPct)}
                            </TableCell>
                            <TableCell>
                              <Badge
                                variant={statusBadgeVariant(row.status)}
                                className="accounting-status-badge"
                                data-testid={`costing-badge-${row.key}`}
                              >
                                {t(`status.${row.status}`)}
                              </Badge>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </TabsContent>
          ))}

          <TabsContent value="projects">
            {activeTab !== 'projects' ? null : (
              <CostingProjectPnlTab
                slug={slug}
                report={projectReport}
                filteredRows={filteredProjectRows}
                loading={!projectReport && (!orgMatchesSlug || !projectPnlQuery.isError)}
                isError={projectPnlQuery.isError}
                locale={locale}
                effectiveCurrency={effectiveCurrency}
                hasActiveFilters={projectsHaveActiveFilters}
                hasKindFilter={projectKindFilter !== 'all'}
                canManageTargets={canManageTargets}
                onResetFilters={() => {
                  setSearch('');
                  setStatusFilter('all');
                  setProjectKindFilter('all');
                }}
              />
            )}
          </TabsContent>
        </Tabs>
      </Card>

      <CostingOverheadModal
        open={orgMatchesSlug && overheadOpen}
        onOpenChange={setOverheadOpen}
        slug={slug}
        legalEntityId={entity.legalEntityId}
        initialMonth={month}
        monthOptions={months}
        currency={effectiveCurrency}
        canPropose={canProposeOverhead}
        seedBuckets={projectReport?.projects ?? EMPTY_SEED_BUCKETS}
      />
    </PageCanvas>
  );
}
