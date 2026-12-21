// SPDX-License-Identifier: AGPL-3.0-only
// Wave 35D Slice 2 (#10863): Projects 30/60/90-day Expected Milestone & Retainer Cash Inflows panel.
// Embedded inside ProjectRetainerOpsView; works 100% deterministically with AI off, keeps currencies
// strictly separated, highlights already-invoiced AR 131 exclusions, uses MoneyText and semantic @ludy/ui
// tokens, >= 44 px mobile touch targets, and deep-links to project billing and Finance Cash Forecast.
import { useQuery } from '@tanstack/react-query';
import {
  PROJECT_BUDGET_CURRENCIES,
  PROJECT_CASH_INFLOW_HORIZONS,
  type ProjectBudgetCurrency,
  type ProjectCashForecastConfidence,
  type ProjectCashForecastHorizonDays,
  type ProjectCashForecastInflowItem,
  type ProjectCashForecastUpcomingInflowsResult,
} from '@ludy/kernel-contract';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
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
import { useFormat } from '../../i18n/provider.tsx';
import { orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData } from '../../lib/cache-epoch.ts';
import { useCrossAppModuleEnabled } from '../../lib/cross-app-modules.ts';
import { setPendingProjectView } from '../../lib/project-nav-prefs.ts';
import { captureCurrentOrg } from '../../lib/project-optimistic.ts';
import { formatProfitabilityMoney } from '../../lib/project-profitability.ts';
import { Empty, ListSkeleton, LoadError, MoneyText } from '../ui.tsx';

interface ProjectCashInflowsPanelProps {
  slug: string;
}

const WRAPPING_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left';

function confidenceBadgeVariant(
  confidence: ProjectCashForecastConfidence,
): 'success' | 'secondary' | 'outline' {
  switch (confidence) {
    case 'high':
      return 'success';
    case 'medium':
      return 'secondary';
    case 'projected':
      return 'outline';
  }
}

export function ProjectCashInflowsPanelView({
  slug,
  data,
  horizonDays,
  currency,
  financeAppEnabled,
  onSelectHorizon,
  onSelectCurrency,
}: {
  slug: string;
  data: ProjectCashForecastUpcomingInflowsResult;
  horizonDays: ProjectCashForecastHorizonDays;
  currency: '' | ProjectBudgetCurrency;
  financeAppEnabled: boolean;
  onSelectHorizon: (next: ProjectCashForecastHorizonDays) => void;
  onSelectCurrency: (next: '' | ProjectBudgetCurrency) => void;
}) {
  const t = useTranslations('projectCashInflows');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const currencySelectId = useId();

  const formatMoney = (amount: string, code: ProjectBudgetCurrency) =>
    formatProfitabilityMoney(amount, code, locale);

  return (
    <section
      aria-labelledby="project-cash-inflows-heading"
      className="space-y-4 border-t border-border pt-6"
      data-testid="project-cash-inflows-panel"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="project-cash-inflows-heading" className="text-lg font-semibold text-foreground">
              {t('title')}
            </h2>
            <Badge variant="outline" className={WRAPPING_BADGE_CLASS}>
              {t('asOfBadge', { date: f.date(data.asOf) })}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t('horizonGroupLabel')}
            className="inline-flex items-center rounded-md border border-border bg-background p-0.5"
          >
            {PROJECT_CASH_INFLOW_HORIZONS.map((days) => {
              const active = horizonDays === days;
              return (
                <button
                  key={days}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectHorizon(days)}
                  className={cn(
                    'min-h-11 rounded px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8',
                    active
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                  data-testid={`project-cash-inflows-horizon-${days}`}
                >
                  {t('horizonDays', { days: String(days) })}
                </button>
              );
            })}
          </div>

          <div className="min-w-28">
            <label htmlFor={currencySelectId} className="sr-only">
              {t('currencyFilterLabel')}
            </label>
            <NativeSelect
              id={currencySelectId}
              value={currency}
              onChange={(e) => onSelectCurrency(e.target.value as '' | ProjectBudgetCurrency)}
              className="min-h-11 text-xs md:min-h-9"
              data-testid="project-cash-inflows-currency"
            >
              <NativeSelectOption value="">{t('allCurrencies')}</NativeSelectOption>
              {PROJECT_BUDGET_CURRENCIES.map((code) => (
                <NativeSelectOption key={code} value={code}>
                  {code}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {financeAppEnabled && (
            <Link
              to="/$slug/accounting"
              params={{ slug }}
              className={cn(
                buttonVariants({ variant: 'outline', size: 'sm' }),
                'min-h-11 gap-1.5 text-xs md:min-h-9',
              )}
              data-testid="project-cash-inflows-finance-link"
            >
              <ProjectIcon name="externalLink" className="size-3.5" aria-hidden="true" />
              {t('openFinanceForecast')}
            </Link>
          )}
        </div>
      </div>

      {!data.canManageAny ? (
        <Alert data-testid="project-cash-inflows-redacted">
          <AlertDescription>{t('redactedNotice')}</AlertDescription>
        </Alert>
      ) : (
        <>
          {data.excludedAlreadyInvoicedCount > 0 && (
            <Alert data-testid="project-cash-inflows-excluded">
              <AlertDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <span>
                  {t('excludedBanner', { count: String(data.excludedAlreadyInvoicedCount) })}
                </span>
                {data.excludedAlreadyInvoicedByCurrency.length > 0 && (
                  <span className="inline-flex flex-wrap items-center gap-2 font-medium text-foreground">
                    {data.excludedAlreadyInvoicedByCurrency.map((entry) => (
                      <MoneyText key={entry.currency} className="text-xs">
                        {formatMoney(entry.amount, entry.currency)}
                      </MoneyText>
                    ))}
                  </span>
                )}
              </AlertDescription>
            </Alert>
          )}

          {data.otherCurrenciesCount > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="project-cash-inflows-other-currencies">
              {t('otherCurrenciesNotice', { count: String(data.otherCurrenciesCount) })}
            </p>
          )}

          {data.truncated && (
            <Alert data-testid="project-cash-inflows-truncated">
              <AlertDescription>{t('truncatedNotice')}</AlertDescription>
            </Alert>
          )}

          {data.buckets.length > 0 && (
            <div className="space-y-3" data-testid="project-cash-inflows-buckets">
              {data.buckets.map((bucket) => {
                const visibleSlots = (
                  [
                    { key: 'd30', days: 30, data: bucket.d30 },
                    { key: 'd60', days: 60, data: bucket.d60 },
                    { key: 'd90', days: 90, data: bucket.d90 },
                  ] as const
                ).filter((slot) => slot.days <= horizonDays);
                const gridClass =
                  visibleSlots.length === 1
                    ? 'grid grid-cols-1 gap-3'
                    : visibleSlots.length === 2
                      ? 'grid grid-cols-1 gap-3 sm:grid-cols-2'
                      : 'grid grid-cols-1 gap-3 sm:grid-cols-3';
                return (
                <div key={bucket.currency} className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <Badge variant="outline">{bucket.currency}</Badge>
                    <span className="text-xs text-muted-foreground">{t('currencySeparatedNote')}</span>
                  </div>
                  <div className={gridClass}>
                    {visibleSlots.map((slot) => (
                      <Card key={slot.key} className="p-4" data-testid={`project-cash-inflows-bucket-${bucket.currency}-${slot.key}`}>
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-medium text-muted-foreground">
                            {t('bucketTitle', { days: String(slot.days) })}
                          </p>
                          <span className="text-xs text-subtle-foreground">
                            {t('itemCount', { count: String(slot.data.itemCount) })}
                          </span>
                        </div>
                        <MoneyText className="mt-1 block text-xl font-semibold text-foreground">
                          {formatMoney(slot.data.total, bucket.currency)}
                        </MoneyText>
                        <div className="mt-2 space-y-0.5 text-xs text-muted-foreground">
                          <div className="flex items-center justify-between gap-2">
                            <span>{t('confidence.high')}</span>
                            <MoneyText>{formatMoney(slot.data.high, bucket.currency)}</MoneyText>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span>{t('confidence.medium')}</span>
                            <MoneyText>{formatMoney(slot.data.medium, bucket.currency)}</MoneyText>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span>{t('confidence.projected')}</span>
                            <MoneyText>{formatMoney(slot.data.projected, bucket.currency)}</MoneyText>
                          </div>
                        </div>
                      </Card>
                    ))}
                  </div>
                </div>
                );
              })}
            </div>
          )}

          {data.items.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
          ) : (
            <>
              <div className="hidden overflow-x-auto rounded-lg border border-border bg-card md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">{t('table.expectedDate')}</TableHead>
                      <TableHead scope="col">{t('table.project')}</TableHead>
                      <TableHead scope="col">{t('table.item')}</TableHead>
                      <TableHead scope="col">{t('table.confidence')}</TableHead>
                      <TableHead scope="col" className="text-right">
                        {t('table.amount')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.items.map((item: ProjectCashForecastInflowItem) => (
                      <TableRow key={item.id} data-testid={`project-cash-inflow-row-${item.id}`}>
                        <TableCell className="whitespace-nowrap text-xs tabular-nums text-foreground">
                          {f.date(item.expectedDate)}
                        </TableCell>
                        <TableCell className="min-w-44">
                          {item.projectId && item.projectName ? (
                            <Link
                              to="/$slug/projects/$id"
                              params={{ slug, id: item.projectId }}
                              onClick={
                                item.sourceKind === 'invoice_proposed'
                                  ? () => setPendingProjectView(item.projectId!, 'automations')
                                  : undefined
                              }
                              className="block truncate font-medium text-foreground hover:text-primary hover:underline"
                            >
                              {item.projectName}
                            </Link>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                          {item.clientName && (
                            <p className="truncate text-xs text-muted-foreground">{item.clientName}</p>
                          )}
                        </TableCell>
                        <TableCell className="min-w-44 text-xs text-foreground">
                          <span className="block break-words font-medium">
                            {item.milestoneName
                              ? item.milestoneName
                              : t('projectedCycleName', { period: item.periodKey ?? '' })}
                          </span>
                          <span className="text-muted-foreground">
                            {t(`sourceKind.${item.sourceKind}`)}
                          </span>
                        </TableCell>
                        <TableCell>
                          <Badge variant={confidenceBadgeVariant(item.confidence)} className={WRAPPING_BADGE_CLASS}>
                            {t(`confidence.${item.confidence}`)}
                          </Badge>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right">
                          <MoneyText className="font-semibold text-foreground">
                            {formatMoney(item.amount, item.currency)}
                          </MoneyText>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <div className="space-y-3 md:hidden">
                {data.items.map((item: ProjectCashForecastInflowItem) => (
                  <Card key={item.id} className="space-y-2 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        {item.projectId && item.projectName ? (
                          <Link
                            to="/$slug/projects/$id"
                            params={{ slug, id: item.projectId }}
                            onClick={
                              item.sourceKind === 'invoice_proposed'
                                ? () => setPendingProjectView(item.projectId!, 'automations')
                                : undefined
                            }
                            className="block min-h-11 py-2 text-sm font-semibold text-foreground hover:text-primary hover:underline"
                          >
                            {item.projectName}
                          </Link>
                        ) : null}
                        {item.clientName && (
                          <p className="text-xs text-muted-foreground">{item.clientName}</p>
                        )}
                      </div>
                      <Badge variant={confidenceBadgeVariant(item.confidence)} className={WRAPPING_BADGE_CLASS}>
                        {t(`confidence.${item.confidence}`)}
                      </Badge>
                    </div>
                    <p className="text-xs font-medium text-foreground">
                      {item.milestoneName
                        ? item.milestoneName
                        : t('projectedCycleName', { period: item.periodKey ?? '' })}
                    </p>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>{f.date(item.expectedDate)} · {t(`sourceKind.${item.sourceKind}`)}</span>
                      <MoneyText className="text-sm font-semibold text-foreground">
                        {formatMoney(item.amount, item.currency)}
                      </MoneyText>
                    </div>
                  </Card>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

export function ProjectCashInflowsPanel({ slug }: ProjectCashInflowsPanelProps) {
  const [horizonDays, setHorizonDays] = useState<ProjectCashForecastHorizonDays>(90);
  const [currency, setCurrency] = useState<'' | ProjectBudgetCurrency>('');
  const financeAppEnabled = useCrossAppModuleEnabled('finance');

  const prevSlugRef = useRef(slug);
  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      setHorizonDays(90);
      setCurrency('');
    }
  }, [slug]);

  const keepPrevious = useMemo(
    () => createOrgScopedKeepPreviousData(queryClient, slug, captureCurrentOrg),
    [slug],
  );

  const query = useQuery({
    ...orpc.projects.cashForecast.upcomingInflows.queryOptions({
      input: {
        horizonDays,
        ...(currency ? { currency } : {}),
        summaryOnly: false,
      },
    }),
    placeholderData: keepPrevious,
  });

  if (query.isPending && !query.data) {
    return (
      <div className="border-t border-border pt-6">
        <ListSkeleton rows={4} />
      </div>
    );
  }

  if (query.isError) {
    return (
      <div className="border-t border-border pt-6">
        <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
      </div>
    );
  }

  if (!query.data) return null;

  return (
    <ProjectCashInflowsPanelView
      slug={slug}
      data={query.data}
      horizonDays={horizonDays}
      currency={currency}
      financeAppEnabled={financeAppEnabled}
      onSelectHorizon={setHorizonDays}
      onSelectCurrency={setCurrency}
    />
  );
}
