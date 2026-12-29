// SPDX-License-Identifier: AGPL-3.0-only
// Multi-period (3-6 month) cashflow & tax trend alerts card (Wave 39-3, Refs #13831).
// Responsive desktop semantic table + mobile stacked cards (375px safe, zero horizontal overflow),
// strict decimal-string formatting via formatMoney/<MoneyText>, and honest #13707 `no_data` state.
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { CashflowTaxTrendAlertContract, CashflowTaxTrendsOut } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../../lib/api.ts';
import { formatMoney } from '../../lib/format.ts';
import { CardSkeleton, Empty, LoadError, MoneyText } from '../ui.tsx';

type Lookback = 3 | 4 | 5 | 6;

function alertSeverityVariant(
  severity: CashflowTaxTrendAlertContract['severity'],
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'high') return 'destructive';
  if (severity === 'medium') return 'warning';
  return 'secondary';
}

export interface CashflowTaxTrendsCardContentProps {
  trends: CashflowTaxTrendsOut;
  lookback: Lookback;
  onLookbackChange?: ((next: Lookback) => void) | undefined;
  className?: string | undefined;
}

export function CashflowTaxTrendsCardContent({
  trends,
  lookback,
  onLookbackChange,
  className,
}: CashflowTaxTrendsCardContentProps) {
  const t = useTranslations('financeCashflowTaxTrends');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const headingId = useId();
  const selectId = useId();
  const captionId = useId();
  const currency = trends.currency || 'VND';
  const fmt = (raw: string) => formatMoney(raw, locale, currency);
  const summaryText = locale === 'en' ? trends.summaryEn : trends.summaryVi;

  return (
    <article
      aria-labelledby={headingId}
      className={cn('min-w-0', className)}
      data-testid="cashflow-tax-trends-card"
    >
      <Card padding="md" className="min-w-0 space-y-4 sm:p-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id={headingId} className="text-base font-semibold text-foreground">
                {t('title')}
              </h3>
              <Badge variant="outline">
                {trends.windowStartPeriod} - {trends.windowEndPeriod}
              </Badge>
              {!trends.hasData && (
                <Badge variant="secondary" data-testid="trends-nodata-badge">
                  {t('status.noData')}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
          </div>
          {onLookbackChange && (
            <label htmlFor={selectId} className="flex min-h-11 items-center gap-2 text-xs text-muted-foreground">
              <span className="whitespace-nowrap">{t('lookbackLabel')}</span>
              <NativeSelect
                id={selectId}
                value={String(lookback)}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v === 3 || v === 4 || v === 5 || v === 6) onLookbackChange(v);
                }}
                className="w-28 [&_select]:min-h-11"
                data-testid="trends-lookback-select"
              >
                {([3, 4, 5, 6] as const).map((m) => (
                  <NativeSelectOption key={m} value={String(m)}>
                    {t('lookbackOption', { count: String(m) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          )}
        </header>

        {!trends.hasData ? (
          <div data-testid="trends-empty">
            <Empty title={t('emptyTitle')} hint={summaryText} />
          </div>
        ) : (
          <>
            <StatStrip columns={4} className="grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
              <StatCard
                label={t('stats.netCashflow')}
                value={
                  trends.summary.totalNetCashflow !== null ? (
                    <MoneyText className="text-sm font-semibold tabular-nums">
                      {fmt(trends.summary.totalNetCashflow)}
                    </MoneyText>
                  ) : (
                    t('missing')
                  )
                }
                hint={
                  trends.summary.currentNegativeNetStreak >= 2
                    ? t('stats.negStreak', { count: String(trends.summary.currentNegativeNetStreak) })
                    : undefined
                }
              />
              <StatCard
                label={t('stats.vatPayable')}
                value={
                  trends.summary.totalVatPayable !== null ? (
                    <MoneyText className="text-sm font-semibold tabular-nums">
                      {fmt(trends.summary.totalVatPayable)}
                    </MoneyText>
                  ) : (
                    t('missing')
                  )
                }
              />
              <StatCard
                label={t('stats.invoiceVatDiff')}
                value={
                  trends.summary.totalInvoiceVatDiff !== null ? (
                    <MoneyText className="text-sm font-semibold tabular-nums">
                      {fmt(trends.summary.totalInvoiceVatDiff)}
                    </MoneyText>
                  ) : (
                    t('missing')
                  )
                }
              />
              <StatCard
                label={t('stats.dsoDpo')}
                value={
                  trends.summary.latestDsoDays !== null || trends.summary.latestDpoDays !== null
                    ? `${trends.summary.latestDsoDays ?? '--'} / ${trends.summary.latestDpoDays ?? '--'}`
                    : t('missing')
                }
                hint={t('stats.dsoDpoHint')}
              />
            </StatStrip>

            <p className="text-xs leading-relaxed text-muted-foreground">{summaryText}</p>

            {trends.alerts.length > 0 ? (
              <ul className="space-y-2" data-testid="trends-alerts-list">
                {trends.alerts.map((alert) => (
                  <li
                    key={alert.id}
                    className="rounded-lg border border-border bg-muted/20 p-3"
                    data-testid={`trends-alert-${alert.code}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={alertSeverityVariant(alert.severity)}>
                        {t(`severity.${alert.severity}`)}
                      </Badge>
                      <span className="text-sm font-medium text-foreground">
                        {locale === 'en' ? alert.titleEn : alert.titleVi}
                      </span>
                    </div>
                    <p className="mt-1 break-words text-xs text-muted-foreground">
                      {locale === 'en' ? alert.detailEn : alert.detailVi}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="rounded-lg border border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                {t('noAlerts')}
              </p>
            )}

            {/* Desktop table */}
            <div
              role="region"
              tabIndex={0}
              aria-labelledby={captionId}
              className="hidden max-w-full overflow-x-auto rounded-lg border border-border bg-card focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:block"
              data-testid="trends-desktop-table"
            >
              <Table>
                <TableCaption id={captionId} className="sr-only">
                  {t('table.caption')}
                </TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('table.period')}</TableHead>
                    <TableHead scope="col" className="text-right">{t('table.netCashflow')}</TableHead>
                    <TableHead scope="col" className="text-right">{t('table.outputVat')}</TableHead>
                    <TableHead scope="col" className="text-right">{t('table.inputVat')}</TableHead>
                    <TableHead scope="col" className="text-right">{t('table.effRate')}</TableHead>
                    <TableHead scope="col" className="text-right">{t('table.dsoDpo')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {trends.series.map((p) => (
                    <TableRow key={p.period}>
                      <TableHead scope="row" className="font-mono text-xs font-medium">
                        {p.period}
                      </TableHead>
                      <TableCell className="text-right tabular-nums">
                        {p.netCashflow !== null ? <MoneyText className="text-xs">{fmt(p.netCashflow)}</MoneyText> : t('missing')}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {p.outputVat !== null ? <MoneyText className="text-xs">{fmt(p.outputVat)}</MoneyText> : t('missing')}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {p.inputVat !== null ? <MoneyText className="text-xs">{fmt(p.inputVat)}</MoneyText> : t('missing')}
                      </TableCell>
                      <TableCell className="text-right tabular-nums text-xs">
                        {p.effectiveVatRatePct !== null ? `${p.effectiveVatRatePct}%` : t('missing')}
                      </TableCell>
                      <TableCell className="text-right tabular-nums text-xs">
                        {p.dsoDays !== null || p.dpoDays !== null ? `${p.dsoDays ?? '--'} / ${p.dpoDays ?? '--'}` : t('missing')}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {/* Mobile stacked cards (375px safe) */}
            <ul className="space-y-2 md:hidden" data-testid="trends-mobile-cards">
              {trends.series.map((p) => (
                <li key={p.period}>
                  <Card className="space-y-2 p-3">
                    <p className="font-mono text-xs font-semibold text-foreground">{p.period}</p>
                    <dl className="grid grid-cols-2 gap-2 text-xs">
                      <div className="rounded bg-muted/40 p-2">
                        <dt className="text-muted-foreground">{t('table.netCashflow')}</dt>
                        <dd className="mt-0.5 tabular-nums font-medium">
                          {p.netCashflow !== null ? <MoneyText>{fmt(p.netCashflow)}</MoneyText> : t('missing')}
                        </dd>
                      </div>
                      <div className="rounded bg-muted/40 p-2">
                        <dt className="text-muted-foreground">{t('table.effRate')}</dt>
                        <dd className="mt-0.5 tabular-nums font-medium">
                          {p.effectiveVatRatePct !== null ? `${p.effectiveVatRatePct}%` : t('missing')}
                        </dd>
                      </div>
                      <div className="rounded bg-muted/40 p-2">
                        <dt className="text-muted-foreground">{t('table.outputVat')}</dt>
                        <dd className="mt-0.5 tabular-nums font-medium">
                          {p.outputVat !== null ? <MoneyText>{fmt(p.outputVat)}</MoneyText> : t('missing')}
                        </dd>
                      </div>
                      <div className="rounded bg-muted/40 p-2">
                        <dt className="text-muted-foreground">{t('table.inputVat')}</dt>
                        <dd className="mt-0.5 tabular-nums font-medium">
                          {p.inputVat !== null ? <MoneyText>{fmt(p.inputVat)}</MoneyText> : t('missing')}
                        </dd>
                      </div>
                      <div className="col-span-2 rounded bg-muted/40 p-2">
                        <dt className="text-muted-foreground">{t('table.dsoDpo')}</dt>
                        <dd className="mt-0.5 tabular-nums font-medium">
                          {p.dsoDays !== null || p.dpoDays !== null ? `${p.dsoDays ?? '--'} / ${p.dpoDays ?? '--'}` : t('missing')}
                        </dd>
                      </div>
                    </dl>
                  </Card>
                </li>
              ))}
            </ul>

            <p className="text-xs text-muted-foreground">{t('advisoryFooter')}</p>
          </>
        )}
      </Card>
    </article>
  );
}

export function CashflowTaxTrendsCard({
  period,
  legalEntityId,
  enabled = true,
  className,
}: {
  period: string;
  legalEntityId?: string | undefined;
  enabled?: boolean;
  className?: string;
}) {
  const t = useTranslations('financeCashflowTaxTrends');
  const headingId = useId();
  const selectId = useId();
  const [lookback, setLookback] = useState<Lookback>(6);

  const query = useQuery<CashflowTaxTrendsOut>({
    ...orpc.financeCloseIntelligence.cashflowTaxTrends.queryOptions({
      input: {
        period,
        lookbackMonths: lookback,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled,
  });

  if (query.isError) {
    return (
      <LoadError
        error={query.error}
        refetch={() => void query.refetch()}
        isFetching={query.isFetching}
      />
    );
  }

  // Keep the lookback <select> mounted while fetching a new window so keyboard/screen-reader focus is never lost.
  if (!query.data) {
    return (
      <article aria-labelledby={headingId} className={cn('min-w-0', className)} data-testid="cashflow-tax-trends-card">
        <Card padding="md" className="min-w-0 space-y-4 sm:p-5">
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <h3 id={headingId} className="text-base font-semibold text-foreground">
                {t('title')}
              </h3>
              <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
            </div>
            <label htmlFor={selectId} className="flex min-h-11 items-center gap-2 text-xs text-muted-foreground">
              <span className="whitespace-nowrap">{t('lookbackLabel')}</span>
              <NativeSelect
                id={selectId}
                value={String(lookback)}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v === 3 || v === 4 || v === 5 || v === 6) setLookback(v);
                }}
                className="w-28 [&_select]:min-h-11"
                data-testid="trends-lookback-select"
              >
                {([3, 4, 5, 6] as const).map((m) => (
                  <NativeSelectOption key={m} value={String(m)}>
                    {t('lookbackOption', { count: String(m) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          </header>
          <CardSkeleton className="min-h-32" />
        </Card>
      </article>
    );
  }

  return (
    <CashflowTaxTrendsCardContent
      trends={query.data}
      lookback={lookback}
      onLookbackChange={setLookback}
      {...(className !== undefined ? { className } : {})}
    />
  );
}
