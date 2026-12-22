// SPDX-License-Identifier: AGPL-3.0-only
// Portfolio Profitability & Team Utilization Hub (/$slug/projects?view=profitability, Wave 34B Slice 2, #10648).
// Displays strictly separated per-currency KPI strips, Client vs Project margin tables, Team Utilization
// stacked bars with HR leave badges (<= 90d window), formula-safe CSV exports, and an advisorSlot for S3.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_BUDGET_CURRENCIES,
  vietnamToday,
  type ProjectBudgetCurrency,
  type ProjectMarginStatus,
  type ProjectPortfolioProfitabilityInput,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg } from '../../lib/project-optimistic.ts';
import {
  buildClientsProfitabilityCsv,
  buildProjectsProfitabilityCsv,
  buildUtilizationCsv,
  computeUtilizationBarSegments,
  downloadProfitabilityCsv,
  filterProfitabilityClients,
  filterProfitabilityProjects,
  formatPercentDisplay,
  formatProfitabilityMoney,
  marginHealthBadgeVariant,
  resolveProfitabilityDateWindow,
  resolveUtilizationDateWindow,
  shiftIsoDate,
  sortProfitabilityClients,
  sortProfitabilityProjects,
  utilizationStatusBadgeVariant,
  type DateWindowValidationError,
  type ProfitabilityCsvLabels,
  type ProfitabilityHealthFilter,
  type ProfitabilitySortKey,
  type ProfitabilityTableMode,
  type ProfitabilityWindowPreset,
  type ProjectPortfolioUtilizationStatus,
  type UtilizationCsvLabels,
  type UtilizationWindowPreset,
} from '../../lib/project-profitability.ts';
import { formatDecimalHours } from '../../lib/projects-time.ts';
import { Empty, ListSkeleton, LoadError } from '../ui.tsx';

export interface ProjectProfitabilityAdvisorSlotContext {
  canViewFinancials: boolean;
  fromOn?: string | undefined;
  toOn?: string | undefined;
  currency?: ProjectBudgetCurrency | undefined;
  includeArchived: boolean;
  hasDateWindowError: boolean;
}

interface ProjectProfitabilityViewProps {
  slug: string;
  advisorSlot?:
    | ReactNode
    | ((context: ProjectProfitabilityAdvisorSlotContext) => ReactNode)
    | undefined;
  todayVnOverride?: string | undefined;
}

const MARGIN_HEALTH_KEYS: readonly ProjectMarginStatus[] = ['negative', 'thin', 'healthy', 'none'];
const UTILIZATION_STATUS_KEYS: readonly ProjectPortfolioUtilizationStatus[] = [
  'overloaded',
  'high',
  'optimal',
  'underutilized',
  'no_capacity',
];

function memberDisplayName(member: {
  displayName: string | null;
  email: string | null;
  userId: string;
}): string {
  return member.displayName?.trim() || member.email?.trim() || member.userId.slice(0, 8);
}

function formatDateValidationError(
  error: DateWindowValidationError,
  maxDays: number,
  tp: ReturnType<typeof useTranslations<'projects'>>,
): string {
  switch (error) {
    case 'incomplete':
      return tp('profitability.dateErrorIncomplete');
    case 'invalid_format':
      return tp('profitability.dateErrorFormat');
    case 'reversed':
      return tp('profitability.dateErrorReversed');
    case 'too_long':
      return tp('profitability.dateErrorMaxDays', { count: maxDays });
  }
}

export function ProjectProfitabilityView({
  slug,
  advisorSlot,
  todayVnOverride,
}: ProjectProfitabilityViewProps) {
  const t = useTranslations('projects');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const queryClient = useQueryClient();
  const baseId = useId();
  const todayVn = todayVnOverride ?? vietnamToday();

  const prevSlugRef = useRef(slug);

  // Profitability state
  const [tableMode, setTableMode] = useState<ProfitabilityTableMode>('clients');
  const [sortKey, setSortKey] = useState<ProfitabilitySortKey>('net_margin_asc');
  const [currencyFilter, setCurrencyFilter] = useState<ProjectBudgetCurrency | 'all'>('all');
  const [healthFilter, setHealthFilter] = useState<ProfitabilityHealthFilter>('all');
  const [search, setSearch] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [profWindowPreset, setProfWindowPreset] = useState<ProfitabilityWindowPreset>('all');
  const [profCustomFrom, setProfCustomFrom] = useState(() => shiftIsoDate(todayVn, -29));
  const [profCustomTo, setProfCustomTo] = useState(() => todayVn);

  // Utilization state (capped at <= 90 days)
  const [utilWindowPreset, setUtilWindowPreset] = useState<UtilizationWindowPreset>('last_30d');
  const [utilCustomFrom, setUtilCustomFrom] = useState(() => shiftIsoDate(todayVn, -29));
  const [utilCustomTo, setUtilCustomTo] = useState(() => todayVn);

  // Reset org-scoped filters when switching orgs so no filter or search leaks across tenants.
  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      setCurrencyFilter('all');
      setHealthFilter('all');
      setSearch('');
      setIncludeArchived(false);
    }
  }, [slug]);

  const profWindow = useMemo(
    () => resolveProfitabilityDateWindow(profWindowPreset, todayVn, profCustomFrom, profCustomTo),
    [profWindowPreset, todayVn, profCustomFrom, profCustomTo],
  );
  const utilWindow = useMemo(
    () => resolveUtilizationDateWindow(utilWindowPreset, todayVn, utilCustomFrom, utilCustomTo),
    [utilWindowPreset, todayVn, utilCustomFrom, utilCustomTo],
  );

  const keepOrgPreviousData = useMemo(
    () => createOrgScopedKeepPreviousData(queryClient, slug, captureCurrentOrg),
    [queryClient, slug],
  );

  const profitabilityInput: ProjectPortfolioProfitabilityInput = useMemo(
    () => ({
      ...(profWindow.fromOn !== undefined && profWindow.toOn !== undefined
        ? { fromOn: profWindow.fromOn, toOn: profWindow.toOn }
        : {}),
      ...(includeArchived ? { includeArchived: true } : {}),
      ...(currencyFilter !== 'all' ? { currency: currencyFilter } : {}),
    }),
    [profWindow.fromOn, profWindow.toOn, includeArchived, currencyFilter],
  );

  const utilizationInput = useMemo(
    () => ({
      fromOn: utilWindow.fromOn,
      toOn: utilWindow.toOn,
      ...(includeArchived ? { includeArchived: true } : {}),
    }),
    [utilWindow.fromOn, utilWindow.toOn, includeArchived],
  );

  const profitabilityQuery = useQuery({
    ...orpc.projects.portfolioProfitability.queryOptions({ input: profitabilityInput }),
    placeholderData: keepOrgPreviousData,
    enabled: profWindow.error === null,
  });

  const utilizationQuery = useQuery({
    ...orpc.projects.portfolioUtilization.queryOptions({ input: utilizationInput }),
    placeholderData: keepOrgPreviousData,
    enabled: utilWindow.error === null,
  });

  const profData = profitabilityQuery.data;
  const utilData = utilizationQuery.data;

  const canViewFinancials = profData?.canViewFinancials ?? false;
  const canViewUtilization = utilData?.canViewUtilization ?? false;
  const isViewerBlocked =
    profData !== undefined &&
    utilData !== undefined &&
    !canViewFinancials &&
    !canViewUtilization;

  const availableCurrencies = useMemo(() => {
    if (currencyFilter !== 'all') {
      return [...PROJECT_BUDGET_CURRENCIES];
    }
    const present = new Set<ProjectBudgetCurrency>();
    for (const bucket of profData?.totalsByCurrency ?? []) {
      present.add(bucket.currency);
    }
    return present.size > 0
      ? PROJECT_BUDGET_CURRENCIES.filter((c) => present.has(c))
      : [...PROJECT_BUDGET_CURRENCIES];
  }, [profData?.totalsByCurrency, currencyFilter]);

  const unassignedClientLabel = t('profitability.unassignedClient');

  const filteredProjects = useMemo(() => {
    const filtered = filterProfitabilityProjects(profData?.projects ?? [], {
      currency: currencyFilter,
      health: healthFilter,
      search,
    });
    return sortProfitabilityProjects(filtered, sortKey);
  }, [profData?.projects, currencyFilter, healthFilter, search, sortKey]);

  const filteredClients = useMemo(() => {
    const filtered = filterProfitabilityClients(
      profData?.clients ?? [],
      {
        currency: currencyFilter,
        health: healthFilter,
        search,
      },
      unassignedClientLabel,
    );
    return sortProfitabilityClients(filtered, sortKey);
  }, [profData?.clients, currencyFilter, healthFilter, search, sortKey, unassignedClientLabel]);

  const marginHealthLabels: Record<ProjectMarginStatus, string> = useMemo(
    () => ({
      healthy: t('profitability.health.healthy'),
      thin: t('profitability.health.thin'),
      negative: t('profitability.health.negative'),
      none: t('profitability.health.none'),
    }),
    [t],
  );

  const utilizationStatusLabels: Record<ProjectPortfolioUtilizationStatus, string> = useMemo(
    () => ({
      overloaded: t('profitability.utilization.status.overloaded'),
      high: t('profitability.utilization.status.high'),
      optimal: t('profitability.utilization.status.optimal'),
      underutilized: t('profitability.utilization.status.underutilized'),
      no_capacity: t('profitability.utilization.status.no_capacity'),
    }),
    [t],
  );

  const statusLabels: Record<string, string> = useMemo(
    () => ({
      active: t('status.active'),
      on_hold: t('status.on_hold'),
      done: t('status.done'),
      archived: t('status.archived'),
    }),
    [t],
  );

  const billingModeLabels: Record<string, string> = useMemo(
    () => ({
      time_and_materials: t('profitability.billingMode.time_and_materials'),
      fixed_fee: t('profitability.billingMode.fixed_fee'),
      retainer: t('profitability.billingMode.retainer'),
    }),
    [t],
  );

  const handleExportProfitabilityCsv = () => {
    const liveOrg = captureCurrentOrg();
    if (liveOrg !== null && liveOrg !== slug) return;
    if (profitabilityQuery.isPlaceholderData || profWindow.error !== null) return;

    const csvLabels: ProfitabilityCsvLabels = {
      headers: {
        name: t('profitability.columns.project'),
        client: t('profitability.columns.client'),
        projectCount: t('profitability.columns.projectsCount'),
        status: t('portfolio.csv.status'),
        billingMode: t('profitability.columns.billingMode'),
        currency: t('profitability.columns.currency'),
        billedRevenue: t('profitability.columns.billedRevenue'),
        unbilledWip: t('profitability.columns.unbilledWip'),
        recognizedRevenue: t('profitability.columns.recognizedRevenue'),
        laborCost: t('profitability.columns.laborCost'),
        materialCost: t('profitability.columns.materialCost'),
        directExpense: t('profitability.columns.directExpense'),
        totalCost: t('profitability.columns.totalCost'),
        netProfit: t('profitability.columns.netProfit'),
        netMarginPct: t('profitability.columns.netMargin'),
        marginHealth: t('profitability.columns.health'),
        billableHours: t('profitability.columns.billableHours'),
        nonBillableHours: t('profitability.columns.nonBillableHours'),
        totalHours: t('profitability.columns.totalHours'),
        effectiveHourlyRate: t('profitability.columns.effectiveRate'),
        owner: t('portfolio.columns.owner'),
      },
      unassignedClient: unassignedClientLabel,
      statusLabels,
      billingModeLabels,
      marginHealthLabels,
    };

    const csv =
      tableMode === 'clients'
        ? buildClientsProfitabilityCsv(filteredClients, csvLabels)
        : buildProjectsProfitabilityCsv(filteredProjects, csvLabels);
    const filenameSuffix =
      profWindow.fromOn !== undefined && profWindow.toOn !== undefined
        ? `${profWindow.fromOn}-${profWindow.toOn}`
        : todayVn;
    const filename =
      tableMode === 'clients'
        ? `ludy-client-profitability-${filenameSuffix}.csv`
        : `ludy-project-profitability-${filenameSuffix}.csv`;
    downloadProfitabilityCsv(csv, filename);
  };

  const handleExportUtilizationCsv = () => {
    const liveOrg = captureCurrentOrg();
    if (liveOrg !== null && liveOrg !== slug) return;
    if (!utilData || utilizationQuery.isPlaceholderData || utilWindow.error !== null) return;

    const csvLabels: UtilizationCsvLabels = {
      headers: {
        member: t('profitability.utilization.csv.member'),
        email: t('profitability.utilization.csv.email'),
        availableCapacityHours: t('profitability.utilization.csv.availableCapacity'),
        leaveDays: t('profitability.utilization.csv.leaveDays'),
        billableHours: t('profitability.utilization.csv.billableHours'),
        nonBillableHours: t('profitability.utilization.csv.nonBillableHours'),
        totalLoggedHours: t('profitability.utilization.csv.totalHours'),
        billableUtilizationPct: t('profitability.utilization.csv.billableUtilPct'),
        totalUtilizationPct: t('profitability.utilization.csv.totalUtilPct'),
        billableRatioPct: t('profitability.utilization.csv.billableRatioPct'),
        status: t('profitability.utilization.csv.status'),
      },
      statusLabels: utilizationStatusLabels,
    };

    const csv = buildUtilizationCsv(utilData.members, csvLabels);
    downloadProfitabilityCsv(csv, `ludy-team-utilization-${utilData.fromOn}-${utilData.toOn}.csv`);
  };

  const hoursUnit = t('portfolio.hoursUnit');

  const handleRefetchProfitability = () => {
    const liveOrg = captureCurrentOrg();
    if (liveOrg !== null && liveOrg !== slug) return;
    void profitabilityQuery.refetch();
  };

  const handleRefetchUtilization = () => {
    const liveOrg = captureCurrentOrg();
    if (liveOrg !== null && liveOrg !== slug) return;
    void utilizationQuery.refetch();
  };

  const initialPending = profitabilityQuery.isPending && utilizationQuery.isPending;
  if (initialPending) {
    return <ListSkeleton />;
  }

  const renderedAdvisorSlot =
    typeof advisorSlot === 'function'
      ? advisorSlot({
          canViewFinancials,
          ...(profWindow.fromOn !== undefined && profWindow.toOn !== undefined
            ? { fromOn: profWindow.fromOn, toOn: profWindow.toOn }
            : {}),
          ...(currencyFilter !== 'all' ? { currency: currencyFilter } : {}),
          includeArchived,
          hasDateWindowError: profWindow.error !== null,
        })
      : advisorSlot;

  return (
    <div className="space-y-6" data-testid="project-profitability-view">
      {renderedAdvisorSlot !== undefined && renderedAdvisorSlot !== null && (
        <div data-testid="profitability-advisor-slot">{renderedAdvisorSlot}</div>
      )}

      {isViewerBlocked ? (
        <Alert data-testid="profitability-viewer-notice">
          <AlertDescription>{t('profitability.viewerNotice')}</AlertDescription>
        </Alert>
      ) : (
        <>
          <section className="space-y-4" data-testid="profitability-financials-section">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-foreground">{t('profitability.title')}</h2>
                <p className="text-xs text-muted-foreground">{t('profitability.subtitle')}</p>
              </div>
              {canViewFinancials && (
                <div className="flex flex-wrap items-center gap-2">
                  <NativeSelect
                    id={`${baseId}-prof-window`}
                    value={profWindowPreset}
                    onChange={(e) => setProfWindowPreset(e.target.value as ProfitabilityWindowPreset)}
                    aria-label={t('profitability.windowLabel')}
                    className="w-full sm:w-44 [&>select]:min-h-11 md:[&>select]:min-h-9"
                    data-testid="profitability-window-select"
                  >
                    <NativeSelectOption value="all">{t('profitability.windows.all')}</NativeSelectOption>
                    <NativeSelectOption value="this_month">{t('profitability.windows.this_month')}</NativeSelectOption>
                    <NativeSelectOption value="last_30d">{t('profitability.windows.last_30d')}</NativeSelectOption>
                    <NativeSelectOption value="last_90d">{t('profitability.windows.last_90d')}</NativeSelectOption>
                    <NativeSelectOption value="this_quarter">{t('profitability.windows.this_quarter')}</NativeSelectOption>
                    <NativeSelectOption value="this_year">{t('profitability.windows.this_year')}</NativeSelectOption>
                    <NativeSelectOption value="custom">{t('profitability.windows.custom')}</NativeSelectOption>
                  </NativeSelect>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 text-xs text-foreground md:min-h-9">
                    <Checkbox
                      checked={includeArchived}
                      onCheckedChange={(checked) => setIncludeArchived(checked === true)}
                      data-testid="profitability-include-archived"
                    />
                    <span>{t('portfolio.filters.includeArchived')}</span>
                  </label>
                </div>
              )}
            </div>

            {canViewFinancials && profWindowPreset === 'custom' && (
              <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-muted/20 p-3">
                <div className="space-y-1">
                  <Label htmlFor={`${baseId}-prof-from`} className="text-xs">
                    {t('profitability.fromDateLabel')}
                  </Label>
                  <Input
                    id={`${baseId}-prof-from`}
                    type="date"
                    value={profCustomFrom}
                    onChange={(e) => setProfCustomFrom(e.target.value)}
                    className="min-h-11 w-40 tabular-nums md:min-h-9"
                    data-testid="profitability-custom-from"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${baseId}-prof-to`} className="text-xs">
                    {t('profitability.toDateLabel')}
                  </Label>
                  <Input
                    id={`${baseId}-prof-to`}
                    type="date"
                    value={profCustomTo}
                    onChange={(e) => setProfCustomTo(e.target.value)}
                    className="min-h-11 w-40 tabular-nums md:min-h-9"
                    data-testid="profitability-custom-to"
                  />
                </div>
                {profWindow.error !== null && (
                  <p className="text-xs font-medium text-destructive" role="alert" data-testid="profitability-date-error">
                    {formatDateValidationError(profWindow.error, profWindow.maxDays, t)}
                  </p>
                )}
              </div>
            )}

            {profWindow.error !== null && !profData ? null : profitabilityQuery.isPending ? (
              <ListSkeleton />
            ) : profitabilityQuery.error ? (
              <LoadError
                error={profitabilityQuery.error}
                refetch={handleRefetchProfitability}
                isFetching={profitabilityQuery.isFetching}
              />
            ) : !canViewFinancials ? (
              <Alert data-testid="profitability-financials-restricted">
                <AlertDescription>{t('profitability.financialsRestricted')}</AlertDescription>
              </Alert>
            ) : (
              <>
                {profData && profData.totalsByCurrency.length > 0 && (
                  <div className="space-y-3" data-testid="profitability-kpi-strips">
                    {profData.totalsByCurrency.map((bucket) => {
                      const netProfitNeg = money(bucket.netProfitAmount).isNegative();
                      return (
                        <Card
                          key={bucket.currency}
                          className="space-y-3 p-4"
                          data-testid={`profitability-kpi-strip-${bucket.currency}`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant="brand" className="tabular-nums">
                                {bucket.currency}
                              </Badge>
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {t('profitability.currencyProjectCount', { count: bucket.projectCount })}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums">
                              {bucket.negativeCount > 0 && (
                                <Badge variant="destructive">
                                  {t('profitability.healthCountNegative', { count: bucket.negativeCount })}
                                </Badge>
                              )}
                              {bucket.thinCount > 0 && (
                                <Badge variant="warning">
                                  {t('profitability.healthCountThin', { count: bucket.thinCount })}
                                </Badge>
                              )}
                              {bucket.healthyCount > 0 && (
                                <Badge variant="success">
                                  {t('profitability.healthCountHealthy', { count: bucket.healthyCount })}
                                </Badge>
                              )}
                            </div>
                          </div>

                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
                            <div className="rounded-md border border-border/70 bg-muted/20 p-3">
                              <p className="text-xs text-muted-foreground">{t('profitability.kpi.billedRevenue')}</p>
                              <p
                                className="mt-1 text-base font-semibold text-foreground tabular-nums"
                                data-testid={`kpi-billed-${bucket.currency}`}
                              >
                                {formatProfitabilityMoney(bucket.billedRevenueAmount, bucket.currency, locale)}
                              </p>
                            </div>

                            <div className="rounded-md border border-border/70 bg-muted/20 p-3">
                              <p className="text-xs text-muted-foreground">{t('profitability.kpi.unbilledWip')}</p>
                              <p
                                className="mt-1 text-base font-semibold text-foreground tabular-nums"
                                data-testid={`kpi-wip-${bucket.currency}`}
                              >
                                {formatProfitabilityMoney(bucket.unbilledWipAmount, bucket.currency, locale)}
                              </p>
                            </div>

                            <div className="rounded-md border border-border/70 bg-muted/20 p-3">
                              <p className="text-xs text-muted-foreground">{t('profitability.kpi.totalCost')}</p>
                              <p
                                className="mt-1 text-base font-semibold text-foreground tabular-nums"
                                data-testid={`kpi-cost-${bucket.currency}`}
                              >
                                {formatProfitabilityMoney(bucket.totalCostAmount, bucket.currency, locale)}
                              </p>
                              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                                {bucket.materialCostAmount !== undefined &&
                                money(bucket.materialCostAmount).greaterThan(0)
                                  ? t('profitability.kpi.costSplitWithMaterials', {
                                      labor: formatProfitabilityMoney(bucket.laborCostAmount, bucket.currency, locale),
                                      materials: formatProfitabilityMoney(
                                        bucket.materialCostAmount,
                                        bucket.currency,
                                        locale,
                                      ),
                                      expense: formatProfitabilityMoney(
                                        bucket.directExpenseAmount,
                                        bucket.currency,
                                        locale,
                                      ),
                                    })
                                  : t('profitability.kpi.costSplit', {
                                      labor: formatProfitabilityMoney(bucket.laborCostAmount, bucket.currency, locale),
                                      expense: formatProfitabilityMoney(
                                        bucket.directExpenseAmount,
                                        bucket.currency,
                                        locale,
                                      ),
                                    })}
                              </p>
                            </div>

                            <div className="rounded-md border border-border/70 bg-muted/20 p-3">
                              <div className="flex items-center justify-between gap-1.5">
                                <p className="text-xs text-muted-foreground">{t('profitability.kpi.netProfit')}</p>
                                <Badge
                                  variant={marginHealthBadgeVariant(bucket.marginHealth)}
                                  className="tabular-nums"
                                  data-testid={`kpi-margin-badge-${bucket.currency}`}
                                >
                                  {formatPercentDisplay(bucket.netMarginPct, locale)}
                                </Badge>
                              </div>
                              <p
                                className={cn(
                                  'mt-1 text-base font-semibold tabular-nums',
                                  netProfitNeg ? 'text-destructive' : 'text-foreground',
                                )}
                                data-testid={`kpi-profit-${bucket.currency}`}
                              >
                                {formatProfitabilityMoney(bucket.netProfitAmount, bucket.currency, locale, { signed: true })}
                              </p>
                              <p className="mt-0.5 text-xs text-muted-foreground">
                                {marginHealthLabels[bucket.marginHealth]}
                              </p>
                            </div>

                            <div className="rounded-md border border-border/70 bg-muted/20 p-3">
                              <p className="text-xs text-muted-foreground">{t('profitability.kpi.effectiveRate')}</p>
                              <p
                                className="mt-1 text-base font-semibold text-foreground tabular-nums"
                                data-testid={`kpi-ehr-${bucket.currency}`}
                              >
                                {bucket.effectiveHourlyRate !== null
                                  ? `${formatProfitabilityMoney(bucket.effectiveHourlyRate, bucket.currency, locale)}/${hoursUnit}`
                                  : '--'}
                              </p>
                              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                                {t('profitability.kpi.loggedHours', {
                                  hours: formatDecimalHours(bucket.totalLoggedHours, locale),
                                })}
                              </p>
                            </div>
                          </div>
                        </Card>
                      );
                    })}
                  </div>
                )}

                <Card className="space-y-4 p-4" data-testid="profitability-breakdown-card">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                    <div
                      className="inline-flex w-fit items-center rounded-lg border border-border bg-muted/40 p-0.5"
                      role="group"
                      aria-label={t('profitability.modeLabel')}
                    >
                      <Button
                        type="button"
                        variant={tableMode === 'clients' ? 'secondary' : 'ghost'}
                        size="sm"
                        aria-pressed={tableMode === 'clients'}
                        className="min-h-11 px-3 text-xs md:min-h-8"
                        onClick={() => setTableMode('clients')}
                        data-testid="profitability-mode-clients"
                      >
                        {t('profitability.modes.clients')}
                      </Button>
                      <Button
                        type="button"
                        variant={tableMode === 'projects' ? 'secondary' : 'ghost'}
                        size="sm"
                        aria-pressed={tableMode === 'projects'}
                        className="min-h-11 px-3 text-xs md:min-h-8"
                        onClick={() => setTableMode('projects')}
                        data-testid="profitability-mode-projects"
                      >
                        {t('profitability.modes.projects')}
                      </Button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <NativeSelect
                        value={sortKey}
                        onChange={(e) => setSortKey(e.target.value as ProfitabilitySortKey)}
                        aria-label={t('profitability.sortLabel')}
                        className="w-full sm:w-48 [&>select]:min-h-11 md:[&>select]:min-h-9"
                        data-testid="profitability-sort-select"
                      >
                        <NativeSelectOption value="net_margin_asc">{t('profitability.sort.netMarginAsc')}</NativeSelectOption>
                        <NativeSelectOption value="net_margin_desc">{t('profitability.sort.netMarginDesc')}</NativeSelectOption>
                        <NativeSelectOption value="net_profit_desc">{t('profitability.sort.netProfitDesc')}</NativeSelectOption>
                        <NativeSelectOption value="revenue_desc">{t('profitability.sort.revenueDesc')}</NativeSelectOption>
                        <NativeSelectOption value="wip_desc">{t('profitability.sort.wipDesc')}</NativeSelectOption>
                        <NativeSelectOption value="ehr_desc">{t('profitability.sort.ehrDesc')}</NativeSelectOption>
                      </NativeSelect>

                      <NativeSelect
                        value={currencyFilter}
                        onChange={(e) => setCurrencyFilter(e.target.value as ProjectBudgetCurrency | 'all')}
                        aria-label={t('profitability.currencyFilterLabel')}
                        className="w-full sm:w-36 [&>select]:min-h-11 md:[&>select]:min-h-9"
                        data-testid="profitability-currency-filter"
                      >
                        <NativeSelectOption value="all">{t('profitability.currencyAll')}</NativeSelectOption>
                        {availableCurrencies.map((cur) => (
                          <NativeSelectOption key={cur} value={cur}>
                            {cur}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>

                      <NativeSelect
                        value={healthFilter}
                        onChange={(e) => setHealthFilter(e.target.value as ProfitabilityHealthFilter)}
                        aria-label={t('profitability.healthFilterLabel')}
                        className="w-full sm:w-40 [&>select]:min-h-11 md:[&>select]:min-h-9"
                        data-testid="profitability-health-filter"
                      >
                        <NativeSelectOption value="all">{t('profitability.healthAll')}</NativeSelectOption>
                        {MARGIN_HEALTH_KEYS.map((h) => (
                          <NativeSelectOption key={h} value={h}>
                            {marginHealthLabels[h]}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>

                      <div className="w-full sm:w-48">
                        <Input
                          type="search"
                          value={search}
                          maxLength={120}
                          onChange={(e) => setSearch(e.target.value)}
                          aria-label={t('profitability.searchLabel')}
                          placeholder={t('profitability.searchPlaceholder')}
                          className="min-h-11 md:min-h-9"
                          data-testid="profitability-search-input"
                        />
                      </div>

                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 gap-1.5 md:min-h-9"
                        onClick={handleExportProfitabilityCsv}
                        disabled={
                          profitabilityQuery.isPlaceholderData ||
                          profWindow.error !== null ||
                          (tableMode === 'clients' ? filteredClients.length === 0 : filteredProjects.length === 0)
                        }
                        data-testid="profitability-export-csv"
                      >
                        <ProjectIcon name="download" className="size-3.5" />
                        <span>{t('portfolio.exportCsv')}</span>
                      </Button>
                    </div>
                  </div>

                  {profData?.truncated && (
                    <p className="text-xs text-muted-foreground" data-testid="profitability-truncated-hint">
                      {t('profitability.truncatedHint')}
                    </p>
                  )}

                  {tableMode === 'clients' ? (
                    filteredClients.length === 0 ? (
                      <Empty
                        title={t('profitability.emptyTitle')}
                        hint={t('profitability.emptyHint')}
                      />
                    ) : (
                      <div className="overflow-hidden rounded-md border border-border">
                        <Table
                          data-testid="profitability-clients-table"
                          container={{
                            tabIndex: 0,
                            role: 'region',
                            'aria-label': t('profitability.clientsTableAria'),
                          }}
                        >
                          <TableHeader>
                            <TableRow>
                              <TableHead scope="col">{t('profitability.columns.client')}</TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('profitability.columns.projectsCount')}
                              </TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('profitability.columns.billedRevenue')}
                              </TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('profitability.columns.unbilledWip')}
                              </TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('profitability.columns.materialCost')}
                              </TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('profitability.columns.totalCost')}
                              </TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('profitability.columns.netProfit')}
                              </TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('profitability.columns.netMargin')}
                              </TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('profitability.columns.effectiveRate')}
                              </TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {filteredClients.map((row) => {
                              const rowKey = `${row.clientPartyId ?? 'unassigned'}-${row.currency}`;
                              const netNeg = money(row.netProfitAmount).isNegative();
                              return (
                                <TableRow key={rowKey} data-testid={`profitability-client-row-${rowKey}`}>
                                  <TableCell className="font-medium text-foreground">
                                    <div className="flex items-center gap-2">
                                      <span className="truncate">
                                        {row.clientPartyName ?? unassignedClientLabel}
                                      </span>
                                      <Badge variant="outline" className="tabular-nums">
                                        {row.currency}
                                      </Badge>
                                    </div>
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">{row.projectCount}</TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    {formatProfitabilityMoney(row.billedRevenueAmount, row.currency, locale)}
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    {formatProfitabilityMoney(row.unbilledWipAmount, row.currency, locale)}
                                  </TableCell>
                                  <TableCell
                                    className="text-right tabular-nums"
                                    data-testid={`profitability-client-material-${rowKey}`}
                                  >
                                    {formatProfitabilityMoney(row.materialCostAmount ?? '0', row.currency, locale)}
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    {formatProfitabilityMoney(row.totalCostAmount, row.currency, locale)}
                                  </TableCell>
                                  <TableCell
                                    className={cn(
                                      'text-right font-medium tabular-nums',
                                      netNeg ? 'text-destructive' : 'text-foreground',
                                    )}
                                  >
                                    {formatProfitabilityMoney(row.netProfitAmount, row.currency, locale, { signed: true })}
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    <Badge variant={marginHealthBadgeVariant(row.marginHealth)}>
                                      {`${formatPercentDisplay(row.netMarginPct, locale)} · ${marginHealthLabels[row.marginHealth]}`}
                                    </Badge>
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    {row.effectiveHourlyRate !== null
                                      ? `${formatProfitabilityMoney(row.effectiveHourlyRate, row.currency, locale)}/${hoursUnit}`
                                      : '--'}
                                  </TableCell>
                                </TableRow>
                              );
                            })}
                          </TableBody>
                        </Table>
                      </div>
                    )
                  ) : filteredProjects.length === 0 ? (
                    <Empty
                      title={t('profitability.emptyTitle')}
                      hint={t('profitability.emptyHint')}
                    />
                  ) : (
                    <div className="overflow-hidden rounded-md border border-border">
                      <Table
                        data-testid="profitability-projects-table"
                        container={{
                          tabIndex: 0,
                          role: 'region',
                          'aria-label': t('profitability.projectsTableAria'),
                        }}
                      >
                        <TableHeader>
                          <TableRow>
                            <TableHead scope="col">{t('profitability.columns.project')}</TableHead>
                            <TableHead scope="col">{t('profitability.columns.client')}</TableHead>
                            <TableHead scope="col" className="text-right">
                              {t('profitability.columns.billedRevenue')}
                            </TableHead>
                            <TableHead scope="col" className="text-right">
                              {t('profitability.columns.unbilledWip')}
                            </TableHead>
                            <TableHead scope="col" className="text-right">
                              {t('profitability.columns.materialCost')}
                            </TableHead>
                            <TableHead scope="col" className="text-right">
                              {t('profitability.columns.totalCost')}
                            </TableHead>
                            <TableHead scope="col" className="text-right">
                              {t('profitability.columns.netProfit')}
                            </TableHead>
                            <TableHead scope="col" className="text-right">
                              {t('profitability.columns.netMargin')}
                            </TableHead>
                            <TableHead scope="col" className="text-right">
                              {t('profitability.columns.effectiveRate')}
                            </TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {filteredProjects.map((row) => {
                            const netNeg = money(row.netProfitAmount).isNegative();
                            return (
                              <TableRow key={row.projectId} data-testid={`profitability-project-row-${row.projectId}`}>
                                <TableCell className="font-medium">
                                  <div className="flex flex-col gap-0.5">
                                    <Link
                                      to="/$slug/projects/$id"
                                      params={{ slug, id: row.projectId }}
                                      className="inline-flex min-h-11 items-center gap-1.5 text-link hover:underline md:min-h-6"
                                      data-testid={`profitability-project-link-${row.projectId}`}
                                    >
                                      <span className="truncate">{row.projectName}</span>
                                    </Link>
                                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                      <Badge variant="outline" className="tabular-nums">
                                        {row.currency}
                                      </Badge>
                                      {row.billingMode && (
                                        <span>{billingModeLabels[row.billingMode] ?? row.billingMode}</span>
                                      )}
                                      {row.ownerName && <span>{`· ${row.ownerName}`}</span>}
                                    </div>
                                  </div>
                                </TableCell>
                                <TableCell className="text-sm text-muted-foreground">
                                  {row.clientPartyName ?? unassignedClientLabel}
                                </TableCell>
                                <TableCell className="text-right tabular-nums">
                                  {formatProfitabilityMoney(row.billedRevenueAmount, row.currency, locale)}
                                </TableCell>
                                <TableCell className="text-right tabular-nums">
                                  {formatProfitabilityMoney(row.unbilledWipAmount, row.currency, locale)}
                                </TableCell>
                                <TableCell
                                  className="text-right tabular-nums"
                                  data-testid={`profitability-project-material-${row.projectId}`}
                                >
                                  {formatProfitabilityMoney(row.materialCostAmount ?? '0', row.currency, locale)}
                                </TableCell>
                                <TableCell className="text-right tabular-nums">
                                  {formatProfitabilityMoney(row.totalCostAmount, row.currency, locale)}
                                </TableCell>
                                <TableCell
                                  className={cn(
                                    'text-right font-medium tabular-nums',
                                    netNeg ? 'text-destructive' : 'text-foreground',
                                  )}
                                >
                                  {formatProfitabilityMoney(row.netProfitAmount, row.currency, locale, { signed: true })}
                                </TableCell>
                                <TableCell className="text-right tabular-nums">
                                  <Badge variant={marginHealthBadgeVariant(row.marginHealth)}>
                                    {`${formatPercentDisplay(row.netMarginPct, locale)} · ${marginHealthLabels[row.marginHealth]}`}
                                  </Badge>
                                </TableCell>
                                <TableCell className="text-right tabular-nums">
                                  {row.effectiveHourlyRate !== null
                                    ? `${formatProfitabilityMoney(row.effectiveHourlyRate, row.currency, locale)}/${hoursUnit}`
                                    : '--'}
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </Card>
              </>
            )}
          </section>

          <section className="space-y-4" data-testid="profitability-utilization-section">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold text-foreground">{t('profitability.utilization.title')}</h2>
                  {utilData?.scope === 'self_only' && (
                    <Badge variant="secondary" data-testid="utilization-self-only-badge">
                      {t('profitability.utilization.selfOnlyBadge')}
                    </Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">{t('profitability.utilization.subtitle')}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <NativeSelect
                  id={`${baseId}-util-window`}
                  value={utilWindowPreset}
                  onChange={(e) => setUtilWindowPreset(e.target.value as UtilizationWindowPreset)}
                  aria-label={t('profitability.utilization.windowLabel')}
                  className="w-full sm:w-44 [&>select]:min-h-11 md:[&>select]:min-h-9"
                  data-testid="utilization-window-select"
                >
                  <NativeSelectOption value="this_month">{t('profitability.windows.this_month')}</NativeSelectOption>
                  <NativeSelectOption value="last_30d">{t('profitability.windows.last_30d')}</NativeSelectOption>
                  <NativeSelectOption value="last_60d">{t('profitability.windows.last_60d')}</NativeSelectOption>
                  <NativeSelectOption value="custom">{t('profitability.windows.custom')}</NativeSelectOption>
                </NativeSelect>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 gap-1.5 md:min-h-9"
                  onClick={handleExportUtilizationCsv}
                  disabled={
                    !canViewUtilization ||
                    !utilData ||
                    utilizationQuery.isPlaceholderData ||
                    utilWindow.error !== null ||
                    utilData.members.length === 0
                  }
                  data-testid="utilization-export-csv"
                >
                  <ProjectIcon name="download" className="size-3.5" />
                  <span>{t('profitability.utilization.exportCsv')}</span>
                </Button>
              </div>
            </div>

            {utilWindowPreset === 'custom' && (
              <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-muted/20 p-3">
                <div className="space-y-1">
                  <Label htmlFor={`${baseId}-util-from`} className="text-xs">
                    {t('profitability.fromDateLabel')}
                  </Label>
                  <Input
                    id={`${baseId}-util-from`}
                    type="date"
                    value={utilCustomFrom}
                    onChange={(e) => setUtilCustomFrom(e.target.value)}
                    className="min-h-11 w-40 tabular-nums md:min-h-9"
                    data-testid="utilization-custom-from"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${baseId}-util-to`} className="text-xs">
                    {t('profitability.toDateLabel')}
                  </Label>
                  <Input
                    id={`${baseId}-util-to`}
                    type="date"
                    value={utilCustomTo}
                    onChange={(e) => setUtilCustomTo(e.target.value)}
                    className="min-h-11 w-40 tabular-nums md:min-h-9"
                    data-testid="utilization-custom-to"
                  />
                </div>
                {utilWindow.error !== null && (
                  <p className="text-xs font-medium text-destructive" role="alert" data-testid="utilization-date-error">
                    {formatDateValidationError(utilWindow.error, utilWindow.maxDays, t)}
                  </p>
                )}
              </div>
            )}

            {utilWindow.error !== null && !utilData ? null : utilizationQuery.isPending ? (
              <ListSkeleton />
            ) : utilizationQuery.error ? (
              <LoadError
                error={utilizationQuery.error}
                refetch={handleRefetchUtilization}
                isFetching={utilizationQuery.isFetching}
              />
            ) : !utilData || !canViewUtilization ? (
              <Alert data-testid="utilization-restricted-notice">
                <AlertDescription>{t('profitability.viewerNotice')}</AlertDescription>
              </Alert>
            ) : (
              <Card className="space-y-4 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                    <span>
                      {t('profitability.utilization.rangeMeta', {
                        fromOn: utilData.fromOn,
                        toOn: utilData.toOn,
                        workDays: utilData.workingDaysInRange,
                        holidays: utilData.holidayDays,
                      })}
                    </span>
                    {utilData.hrSyncStatus === 'hr_unavailable' ? (
                      <Badge variant="outline" data-testid="utilization-hr-unavailable-hint">
                        {t('profitability.utilization.hrUnavailableHint')}
                      </Badge>
                    ) : utilData.hrSyncStatus === 'synced' ? (
                      <Badge variant="secondary" data-testid="utilization-hr-synced-badge">
                        {t('profitability.utilization.hrSyncedBadge')}
                      </Badge>
                    ) : (
                      <Badge variant="outline" data-testid="utilization-hr-self-badge">
                        {t('profitability.utilization.hrSelfOnlyBadge')}
                      </Badge>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2.5 rounded-sm bg-primary" aria-hidden="true" />
                      {t('profitability.utilization.legendBillable')}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2.5 rounded-sm bg-warning" aria-hidden="true" />
                      {t('profitability.utilization.legendNonBillable')}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2.5 rounded-sm bg-muted border border-border" aria-hidden="true" />
                      {t('profitability.utilization.legendCapacity')}
                    </span>
                  </div>
                </div>

                {utilData.truncated && (
                  <p className="text-xs text-muted-foreground" data-testid="utilization-truncated-hint">
                    {t('profitability.truncatedHint')}
                  </p>
                )}

                <div
                  className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
                  data-testid="utilization-team-totals"
                >
                  <div className="rounded-md border border-border/70 bg-muted/20 p-3">
                    <p className="text-xs text-muted-foreground">{t('profitability.utilization.availableCapacity')}</p>
                    <p className="mt-1 text-base font-semibold text-foreground tabular-nums">
                      {`${formatDecimalHours(utilData.teamTotals.availableCapacityHours, locale)} ${hoursUnit}`}
                    </p>
                  </div>
                  <div className="rounded-md border border-border/70 bg-muted/20 p-3">
                    <p className="text-xs text-muted-foreground">{t('profitability.utilization.billableHours')}</p>
                    <p className="mt-1 text-base font-semibold text-foreground tabular-nums">
                      {`${formatDecimalHours(utilData.teamTotals.billableLoggedHours, locale)} ${hoursUnit}`}
                    </p>
                  </div>
                  <div className="rounded-md border border-border/70 bg-muted/20 p-3">
                    <p className="text-xs text-muted-foreground">{t('profitability.utilization.nonBillableHours')}</p>
                    <p className="mt-1 text-base font-semibold text-foreground tabular-nums">
                      {`${formatDecimalHours(utilData.teamTotals.nonBillableLoggedHours, locale)} ${hoursUnit}`}
                    </p>
                  </div>
                  <div className="rounded-md border border-border/70 bg-muted/20 p-3">
                    <div className="flex items-center justify-between gap-1.5">
                      <p className="text-xs text-muted-foreground">{t('profitability.utilization.billableUtilPct')}</p>
                      <Badge variant={utilizationStatusBadgeVariant(utilData.teamTotals.status)}>
                        {utilizationStatusLabels[utilData.teamTotals.status]}
                      </Badge>
                    </div>
                    <p className="mt-1 text-base font-semibold text-foreground tabular-nums">
                      {formatPercentDisplay(utilData.teamTotals.billableUtilizationPct, locale)}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                      {t('profitability.utilization.totalUtilMeta', {
                        pct: formatPercentDisplay(utilData.teamTotals.totalUtilizationPct, locale),
                      })}
                    </p>
                  </div>
                </div>

                {utilData.members.length === 0 ? (
                  <Empty
                    title={t('profitability.utilization.emptyTitle')}
                    hint={t('profitability.utilization.emptyHint')}
                  />
                ) : (
                  <ul className="divide-y divide-border/60" data-testid="utilization-member-list">
                    {utilData.members.map((member) => {
                      const name = memberDisplayName(member);
                      const segments = computeUtilizationBarSegments(member);
                      const hasLeave = money(member.leaveDays).greaterThan(0);
                      const topProjects = member.projectBreakdown.slice(0, 3);
                      const extraProjects = Math.max(0, member.projectBreakdown.length - topProjects.length);
                      const statusLabel = UTILIZATION_STATUS_KEYS.includes(member.status)
                        ? utilizationStatusLabels[member.status]
                        : member.status;

                      return (
                        <li
                          key={member.userId}
                          className="space-y-2 py-3 first:pt-1 last:pb-1"
                          data-testid={`utilization-member-${member.userId}`}
                        >
                          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-foreground">{name}</span>
                              <Badge variant={utilizationStatusBadgeVariant(member.status)}>
                                {statusLabel}
                              </Badge>
                              {hasLeave && (
                                <Badge
                                  variant="outline"
                                  className="tabular-nums"
                                  data-testid={`utilization-leave-badge-${member.userId}`}
                                >
                                  {t('profitability.utilization.leaveBadge', {
                                    days: formatDecimalHours(member.leaveDays, locale),
                                  })}
                                </Badge>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground tabular-nums">
                              <span>
                                {t('profitability.utilization.memberHoursRatio', {
                                  billable: formatDecimalHours(member.billableLoggedHours, locale),
                                  nonBillable: formatDecimalHours(member.nonBillableLoggedHours, locale),
                                  capacity: formatDecimalHours(member.availableCapacityHours, locale),
                                })}
                              </span>
                              <span className="font-semibold text-foreground">
                                {t('profitability.utilization.memberPctSummary', {
                                  billablePct: formatPercentDisplay(member.billableUtilizationPct, locale),
                                  totalPct: formatPercentDisplay(member.totalUtilizationPct, locale),
                                })}
                              </span>
                            </div>
                          </div>

                          <div
                            className="flex h-3 w-full overflow-hidden rounded-full bg-muted"
                            role="img"
                            aria-label={t('profitability.utilization.barAria', {
                              name,
                              billable: formatDecimalHours(member.billableLoggedHours, locale),
                              nonBillable: formatDecimalHours(member.nonBillableLoggedHours, locale),
                              capacity: formatDecimalHours(member.availableCapacityHours, locale),
                              billablePct: formatPercentDisplay(member.billableUtilizationPct, locale),
                            })}
                          >
                            {segments.billableWidthPct > 0 && (
                              <div
                                className={cn(
                                  'h-full transition-all',
                                  segments.isOverloaded ? 'bg-destructive' : 'bg-primary',
                                )}
                                style={{ width: `${segments.billableWidthPct}%` }}
                                data-testid={`utilization-bar-billable-${member.userId}`}
                              />
                            )}
                            {segments.nonBillableWidthPct > 0 && (
                              <div
                                className="h-full bg-warning transition-all"
                                style={{ width: `${segments.nonBillableWidthPct}%` }}
                                data-testid={`utilization-bar-nonbillable-${member.userId}`}
                              />
                            )}
                          </div>

                          {topProjects.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs text-muted-foreground tabular-nums">
                              {topProjects.map((proj) => (
                                <Badge key={proj.projectId} variant="secondary" className="font-normal">
                                  {`${proj.projectName}: ${formatDecimalHours(proj.totalHours, locale)} ${hoursUnit}`}
                                </Badge>
                              ))}
                              {extraProjects > 0 && (
                                <span>{t('profitability.utilization.moreProjects', { count: extraProjects })}</span>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>
            )}
          </section>
        </>
      )}
    </div>
  );
}
