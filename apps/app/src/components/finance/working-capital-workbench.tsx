// SPDX-License-Identifier: AGPL-3.0-only
// Working Capital (DSO/DPO), Live AR/AP Aging, Top-3 Party Concentration & Credit-Risk
// Watchlist Workbench (Wave 7C-2B, issue #10961; backed by Wave 7C-2A #10960).
// Renders KPI strip with plain-language InfoPopovers, 5-bucket AR/AP aging breakdown with
// semantic CSS bars, Top-3 concentration risk cards, human-readable Credit-Risk Watchlist
// with 1-click links to Payment Reminders and Vendors, clean OPC zero-state, and Ly's
// autonomous PII-free executive commentary (with 100% deterministic fallback; zero chat buttons).
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  WORKING_CAPITAL_AGING_BUCKET_KEYS,
  isGlobalPack,
  isInternationalRegime,
  vietnamToday,
  type CreditRiskWatchlistRowOut,
  type FinanceWorkingCapitalCommentaryOut,
  type FinanceWorkingCapitalOut,
  type InternationalAccountingRegime,
  type WorkingCapitalAgingSideOut,
  type WorkingCapitalConcentrationMetricOut,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import { useOrgCurrency } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { orpc } from '../../lib/api.ts';
import { formatDate, formatDecimal, formatMoney } from '../../lib/format.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../../lib/stream-hook.ts';
import {
  buildCreditWatchlistCsv,
  buildWorkingCapitalAgingCsv,
  buildWorkingCapitalExecutiveCsv,
  creditWatchlistCsvFilename,
  downloadWorkingCapitalCsv,
  workingCapitalAgingCsvFilename,
  workingCapitalExecutiveCsvFilename,
  type CreditWatchlistCsvLabels,
  type WorkingCapitalAgingCsvLabels,
  type WorkingCapitalExecutiveCsvLabels,
} from '../../lib/working-capital-csv.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { Empty, LoadError, MoneyText } from '../ui.tsx';

type AgingBucketKey = (typeof WORKING_CAPITAL_AGING_BUCKET_KEYS)[number];
type WorkingCapitalTranslator = ReturnType<typeof useTranslations<'financeOverview.workingCapital'>>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_DECIMAL_PATTERN = /^-?0+(?:\.0+)?$/;
const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';
const ACTION_LINK_CLASS =
  'inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-link whitespace-normal break-words transition-colors motion-reduce:transition-none hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

const BUCKET_BAR_CLASS: Record<AgingBucketKey, string> = {
  not_due: 'bg-success',
  overdue_1_30: 'bg-primary',
  overdue_31_60: 'bg-warning/70',
  overdue_61_90: 'bg-warning',
  overdue_over_90: 'bg-destructive',
};

export interface WorkingCapitalPeriodOption {
  value: string;
  key: 'currentMonth' | 'previousMonth' | 'currentQuarter' | 'previousQuarter' | 'currentYear';
  periodLabel: string;
}

export function isZeroMoney(raw: string | null | undefined): boolean {
  if (!raw) return true;
  return ZERO_DECIMAL_PATTERN.test(raw.trim());
}

export function isNegativeDecimal(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  return trimmed.startsWith('-') && !isZeroMoney(trimmed);
}

export function isPositiveDecimal(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  return !trimmed.startsWith('-') && !isZeroMoney(trimmed);
}

export function clampBarWidthPct(sharePct: string): number {
  const parsed = Number.parseFloat(sharePct);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  if (parsed >= 100) return 100;
  return Math.round(parsed * 10) / 10;
}

/**
 * Ensures every displayed party name is human-readable and NEVER leaks a raw Postgres UUID.
 */
export function resolvePartyDisplayName(
  partyName: string | null | undefined,
  fallbackLabel: string,
): string {
  const trimmed = partyName?.trim() ?? '';
  if (!trimmed || UUID_PATTERN.test(trimmed)) return fallbackLabel;
  return trimmed;
}

export function isEmptyWorkingCapital(data: FinanceWorkingCapitalOut): boolean {
  return (
    isZeroMoney(data.arAging.totalOpen) &&
    isZeroMoney(data.apAging.totalOpen) &&
    isZeroMoney(data.arAging.advances) &&
    isZeroMoney(data.apAging.advances) &&
    isZeroMoney(data.ratios.closingInventory) &&
    data.ratios.cashConversionCycleDays === null
  );
}

/**
 * Deterministic fingerprint of the loaded Working Capital snapshot so the opt-in Ly commentary
 * query cache stays strictly bound to (legalEntityId, period, asOf, aggregate metrics) and never
 * displays stale commentary after switching legal entity, period, or underlying ledger balances.
 */
export function workingCapitalFingerprint(data: FinanceWorkingCapitalOut): string {
  return [
    data.legalEntityId,
    data.period,
    data.asOf,
    String(data.ratios.periodDays),
    data.arAging.totalOpen,
    data.arAging.buckets.not_due,
    data.arAging.buckets.overdue_1_30,
    data.arAging.buckets.overdue_31_60,
    data.arAging.buckets.overdue_61_90,
    data.arAging.buckets.overdue_over_90,
    data.arAging.overdueTotal,
    data.arAging.overdueSharePct,
    data.apAging.totalOpen,
    data.apAging.buckets.not_due,
    data.apAging.buckets.overdue_1_30,
    data.apAging.buckets.overdue_31_60,
    data.apAging.buckets.overdue_61_90,
    data.apAging.buckets.overdue_over_90,
    data.apAging.overdueTotal,
    data.apAging.overdueSharePct,
    data.ratios.dsoDays ?? 'null',
    data.ratios.dpoDays ?? 'null',
    data.ratios.dioDays ?? 'null',
    data.ratios.netWorkingCapitalGapDays ?? 'null',
    data.ratios.cashConversionCycleDays ?? 'null',
    String(data.topSlowPayingCustomers.length),
    String(data.topUpcomingSupplierPayables.length),
    data.concentration.customerAr.top1SharePct,
    data.concentration.customerAr.top3SharePct,
    data.concentration.customerAr.highConcentration ? '1' : '0',
    data.concentration.customerRevenue.top1SharePct,
    data.concentration.customerRevenue.top3SharePct,
    data.concentration.customerRevenue.highConcentration ? '1' : '0',
    data.concentration.supplierAp.top1SharePct,
    data.concentration.supplierAp.top3SharePct,
    data.concentration.supplierAp.highConcentration ? '1' : '0',
    String(data.watchlistSummary.totalCount),
    String(data.watchlistSummary.criticalCount),
    String(data.watchlistSummary.marginPressureCount),
    data.watchlistSummary.totalOverdueVnd,
    data.truncated ? '1' : '0',
  ].join('|');
}

export function buildPeriodOptions(today: string = vietnamToday()): WorkingCapitalPeriodOption[] {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(today);
  const year = match ? Number(match[1]) : 2026;
  const month = match ? Number(match[2]) : 1;

  const currentMonth = `${String(year)}-${String(month).padStart(2, '0')}`;
  const prevMonthYear = month === 1 ? year - 1 : year;
  const prevMonthNum = month === 1 ? 12 : month - 1;
  const previousMonth = `${String(prevMonthYear)}-${String(prevMonthNum).padStart(2, '0')}`;

  const quarter = Math.floor((month - 1) / 3) + 1;
  const currentQuarter = `${String(year)}-Q${String(quarter)}`;
  const prevQuarterYear = quarter === 1 ? year - 1 : year;
  const prevQuarterNum = quarter === 1 ? 4 : quarter - 1;
  const previousQuarter = `${String(prevQuarterYear)}-Q${String(prevQuarterNum)}`;

  const currentYear = String(year);

  return [
    { value: '', key: 'currentMonth', periodLabel: currentMonth },
    { value: previousMonth, key: 'previousMonth', periodLabel: previousMonth },
    { value: currentQuarter, key: 'currentQuarter', periodLabel: currentQuarter },
    { value: previousQuarter, key: 'previousQuarter', periodLabel: previousQuarter },
    { value: currentYear, key: 'currentYear', periodLabel: currentYear },
  ];
}

export function buildDeterministicFallbackCommentary(
  data: FinanceWorkingCapitalOut,
  locale: Locale,
  t: WorkingCapitalTranslator,
  bookCurrency: string = 'VND',
  isGlobal: boolean = false,
): string {
  const useGlobalCopy = isGlobal || isInternationalRegime(data.regime);
  const parts: string[] = [
    t(useGlobalCopy ? 'intl.commentary.fallbackLead' : 'commentary.fallbackLead', {
      asOf: formatDate(data.asOf, locale),
      ar: formatMoney(data.ratios.closingAr, locale, bookCurrency),
      ap: formatMoney(data.ratios.closingAp, locale, bookCurrency),
    }),
  ];

  const { dsoDays, dpoDays, netWorkingCapitalGapDays } = data.ratios;
  if (dsoDays !== null && dpoDays !== null && netWorkingCapitalGapDays !== null) {
    const dsoFormatted = formatDecimal(dsoDays, locale, 1);
    const dpoFormatted = formatDecimal(dpoDays, locale, 1);
    const absGap = formatDecimal(netWorkingCapitalGapDays.replace(/^-/, ''), locale, 1);
    if (isPositiveDecimal(netWorkingCapitalGapDays)) {
      parts.push(
        t('commentary.fallbackGapPositive', {
          dso: dsoFormatted,
          dpo: dpoFormatted,
          gap: absGap,
        }),
      );
    } else if (isNegativeDecimal(netWorkingCapitalGapDays)) {
      parts.push(
        t('commentary.fallbackGapNegative', {
          dso: dsoFormatted,
          dpo: dpoFormatted,
          gap: absGap,
        }),
      );
    } else {
      parts.push(
        t('commentary.fallbackGapZero', {
          dso: dsoFormatted,
          dpo: dpoFormatted,
        }),
      );
    }
  } else if (dsoDays !== null) {
    parts.push(t('commentary.fallbackDsoOnly', { dso: formatDecimal(dsoDays, locale, 1) }));
  } else if (dpoDays !== null) {
    parts.push(t('commentary.fallbackDpoOnly', { dpo: formatDecimal(dpoDays, locale, 1) }));
  }

  if (!isZeroMoney(data.arAging.overdueTotal)) {
    parts.push(
      t('commentary.fallbackOverdueAr', {
        pct: formatDecimal(data.arAging.overdueSharePct, locale, 1),
        amount: formatMoney(data.arAging.overdueTotal, locale, bookCurrency),
      }),
    );
  }

  if (data.concentration.anyHighConcentration) {
    parts.push(t('commentary.fallbackConcentration'));
  }

  if (data.watchlistSummary.totalCount > 0) {
    parts.push(
      t('commentary.fallbackWatchlist', {
        count: String(data.watchlistSummary.totalCount),
        amount: formatMoney(data.watchlistSummary.totalOverdueVnd, locale, bookCurrency),
      }),
    );
  } else if (!data.concentration.anyHighConcentration && isZeroMoney(data.arAging.overdueTotal)) {
    parts.push(t('commentary.fallbackHealthy'));
  }

  return parts.join(' ');
}

function concentrationBadge(
  metric: WorkingCapitalConcentrationMetricOut,
  t: WorkingCapitalTranslator,
): { label: string; variant: 'destructive' | 'warning' | 'success' | 'secondary' } {
  if (metric.partyCount === 0 || isZeroMoney(metric.totalAmount)) {
    return { label: t('concentration.flagEmpty'), variant: 'secondary' };
  }
  if (metric.flagReason === 'both') {
    return { label: t('concentration.flagBoth'), variant: 'destructive' };
  }
  if (metric.flagReason === 'single_party_50pct') {
    return { label: t('concentration.flagSingle'), variant: 'destructive' };
  }
  if (metric.flagReason === 'top3_75pct') {
    return { label: t('concentration.flagTop3'), variant: 'warning' };
  }
  return { label: t('concentration.flagSafe'), variant: 'success' };
}

function riskLevelVariant(level: CreditRiskWatchlistRowOut['riskLevel']): 'destructive' | 'warning' | 'secondary' {
  if (level === 'critical') return 'destructive';
  if (level === 'high') return 'warning';
  return 'secondary';
}

function marginBadgeVariant(
  status: CreditRiskWatchlistRowOut['marginStatus'],
): 'destructive' | 'warning' | 'success' | 'secondary' {
  if (status === 'loss') return 'destructive';
  if (status === 'thin') return 'warning';
  if (status === 'healthy') return 'success';
  return 'secondary';
}

function AgingBreakdownCard({
  side,
  kind,
  locale,
  t,
  isGlobal = false,
}: {
  side: WorkingCapitalAgingSideOut;
  kind: 'ar' | 'ap';
  locale: Locale;
  t: WorkingCapitalTranslator;
  isGlobal?: boolean | undefined;
}) {
  const headingId = useId();
  const bookCurrency = useOrgCurrency();
  const hasOverdue = !isZeroMoney(side.overdueTotal);
  const overdueShareNum = Number.parseFloat(side.overdueSharePct);
  const overdueBadgeVariant = !hasOverdue
    ? 'success'
    : Number.isFinite(overdueShareNum) && overdueShareNum >= 30
      ? 'destructive'
      : 'warning';
  const hasUndated = !isZeroMoney(side.undated);
  const hasAdvances = !isZeroMoney(side.advances);
  const hasDated = !isZeroMoney(side.datedTotal);

  return (
    <Card className="p-4 space-y-3" data-testid={`working-capital-aging-${kind}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h4 id={headingId} className="text-sm font-semibold text-foreground">
            {kind === 'ar'
              ? t(isGlobal ? 'intl.aging.arTitle' : 'aging.arTitle')
              : t(isGlobal ? 'intl.aging.apTitle' : 'aging.apTitle')}
          </h4>
          <p className="text-xs text-muted-foreground">
            {t('aging.totalOpen')}:{' '}
            <span className="font-semibold text-foreground">
              <MoneyText>{formatMoney(side.totalOpen, locale, bookCurrency)}</MoneyText>
            </span>
          </p>
        </div>
        <Badge
          variant={overdueBadgeVariant}
          className={WRAP_BADGE_CLASS}
          data-testid={`working-capital-aging-${kind}-overdue-badge`}
        >
          {hasOverdue
            ? t('aging.overdueBadge', {
                pct: formatDecimal(side.overdueSharePct, locale, 1),
                amount: formatMoney(side.overdueTotal, locale, bookCurrency),
              })
            : t('aging.noOverdueBadge')}
        </Badge>
      </div>

      {/* Stacked proportional summary bar */}
      {hasDated ? (
        <div
          className="flex h-3 w-full overflow-hidden rounded-full bg-muted"
          aria-hidden="true"
          data-testid={`working-capital-aging-${kind}-stacked-bar`}
        >
          {WORKING_CAPITAL_AGING_BUCKET_KEYS.map((bucketKey) => {
            const pct = clampBarWidthPct(side.bucketSharesPct[bucketKey]);
            if (pct <= 0) return null;
            return (
              <div
                key={bucketKey}
                className={cn('h-full transition-all motion-reduce:transition-none', BUCKET_BAR_CLASS[bucketKey])}
                style={{ width: `${pct}%` }}
              />
            );
          })}
        </div>
      ) : null}

      {isZeroMoney(side.totalOpen) && !hasAdvances ? (
        <p className="text-xs text-muted-foreground">{t('aging.emptySide')}</p>
      ) : (
        <div
          tabIndex={0}
          role="region"
          aria-labelledby={headingId}
          className="max-w-full overflow-x-auto rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Table container={{ className: 'overflow-visible' }}>
            <caption className="sr-only">
              {kind === 'ar'
                ? t(isGlobal ? 'intl.aging.captionAr' : 'aging.captionAr')
                : t(isGlobal ? 'intl.aging.captionAp' : 'aging.captionAp')}
            </caption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('aging.colBucket')}</TableHead>
                <TableHead scope="col" className="hidden sm:table-cell sm:w-32">
                  {t('aging.colBar')}
                </TableHead>
                <TableHead scope="col" className="text-right">
                  {t('aging.colAmount')}
                </TableHead>
                <TableHead scope="col" className="text-right">
                  {t('aging.colShare')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {WORKING_CAPITAL_AGING_BUCKET_KEYS.map((bucketKey) => {
                const amount = side.buckets[bucketKey];
                const shareStr = side.bucketSharesPct[bucketKey];
                const barWidth = clampBarWidthPct(shareStr);
                return (
                  <TableRow key={bucketKey} data-testid={`working-capital-aging-${kind}-row-${bucketKey}`}>
                    <TableCell className="font-medium text-foreground">
                      <span className="inline-flex items-center gap-2">
                        <span
                          className={cn('size-2.5 shrink-0 rounded-full', BUCKET_BAR_CLASS[bucketKey])}
                          aria-hidden="true"
                        />
                        <span>{t(`aging.buckets.${bucketKey}`)}</span>
                      </span>
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">
                      <div className="h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                        <div
                          className={cn('h-full rounded-full', BUCKET_BAR_CLASS[bucketKey])}
                          style={{ width: `${barWidth}%` }}
                        />
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <MoneyText>{formatMoney(amount, locale, bookCurrency)}</MoneyText>
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {formatDecimal(shareStr, locale, 1)}%
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {(hasUndated || hasAdvances) && (
        <dl
          className="space-y-1.5 rounded-lg border border-border bg-muted/25 p-3 text-xs"
          data-testid={`working-capital-aging-${kind}-disclosures`}
        >
          {hasUndated && (
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">
                {kind === 'ar' ? t('aging.undatedAr') : t('aging.undatedAp')}
              </dt>
              <dd className="font-medium text-foreground">
                <MoneyText>{formatMoney(side.undated, locale, bookCurrency)}</MoneyText>
              </dd>
            </div>
          )}
          {hasAdvances && (
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">
                {kind === 'ar'
                  ? t(isGlobal ? 'intl.aging.advancesAr' : 'aging.advancesAr')
                  : t(isGlobal ? 'intl.aging.advancesAp' : 'aging.advancesAp')}
              </dt>
              <dd className="font-medium text-foreground">
                <MoneyText>{formatMoney(side.advances, locale, bookCurrency)}</MoneyText>
              </dd>
            </div>
          )}
        </dl>
      )}
    </Card>
  );
}

function ConcentrationCard({
  testId,
  title,
  metric,
  role,
  slug,
  locale,
  t,
}: {
  testId: string;
  title: string;
  metric: WorkingCapitalConcentrationMetricOut;
  role: 'customer' | 'supplier';
  slug: string;
  locale: Locale;
  t: WorkingCapitalTranslator;
}) {
  const badge = concentrationBadge(metric, t);
  const bookCurrency = useOrgCurrency();
  const unnamedFallback =
    role === 'supplier' ? t('concentration.unnamedSupplier') : t('concentration.unnamedCustomer');

  return (
    <Card className="flex h-full flex-col justify-between gap-3 p-4" data-testid={testId}>
      <div className="space-y-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h4 className="min-w-0 flex-1 text-sm font-semibold text-foreground">{title}</h4>
            <Badge variant={badge.variant} className={WRAP_BADGE_CLASS} data-testid={`${testId}-badge`}>
              {badge.label}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('concentration.summaryLine', {
              top1: formatDecimal(metric.top1SharePct, locale, 1),
              top3: formatDecimal(metric.top3SharePct, locale, 1),
              count: String(metric.partyCount),
            })}
          </p>
          <p className="text-xs text-subtle-foreground">
            {t('concentration.totalLabel', {
              amount: formatMoney(metric.totalAmount, locale, bookCurrency),
            })}
          </p>
        </div>

        {metric.topParties.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('concentration.emptyMetric')}</p>
        ) : (
          <ol className="space-y-2.5">
            {metric.topParties.map((party, index) => {
              const displayName = resolvePartyDisplayName(party.partyName, unnamedFallback);
              const barWidth = clampBarWidthPct(party.sharePct);
              const barTone = party.highSingleParty
                ? 'bg-destructive'
                : metric.highTop3
                  ? 'bg-warning'
                  : 'bg-primary';
              return (
                <li key={`${party.partyId}-${index}`} className="space-y-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="shrink-0 font-mono text-subtle-foreground">{index + 1}.</span>
                      <span className="min-w-0 break-words font-medium text-foreground">
                        {displayName}
                      </span>
                      {party.highSingleParty ? (
                        <Badge variant="destructive" className={WRAP_BADGE_CLASS}>
                          {t('concentration.singlePartyChip')}
                        </Badge>
                      ) : null}
                    </div>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      <MoneyText>{formatMoney(party.amount, locale, bookCurrency)}</MoneyText>{' '}
                      <span>({formatDecimal(party.sharePct, locale, 1)}%)</span>
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                    <div className={cn('h-full rounded-full', barTone)} style={{ width: `${barWidth}%` }} />
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>

      <div className="pt-1">
        {role === 'supplier' ? (
          <Link
            to="/$slug/vendors"
            params={{ slug }}
            className={ACTION_LINK_CLASS}
            data-testid={`${testId}-open-vendors`}
          >
            <NavIcon name="vendors" className="size-3.5" />
            <span>{t('concentration.openVendors')}</span>
          </Link>
        ) : (
          <Link
            to="/$slug/customers"
            params={{ slug }}
            className={ACTION_LINK_CLASS}
            data-testid={`${testId}-open-customers`}
          >
            <NavIcon name="customers" className="size-3.5" />
            <span>{t('concentration.openCustomers')}</span>
          </Link>
        )}
      </div>
    </Card>
  );
}

export function buildWorkingCapitalAgingCsvLabels(
  t: WorkingCapitalTranslator,
  isGlobal: boolean = false,
): WorkingCapitalAgingCsvLabels {
  return {
    headers: {
      period: t('export.agingCsv.colPeriod'),
      asOf: t('export.agingCsv.colAsOf'),
      currency: t('export.agingCsv.colCurrency'),
      lineItem: t('export.agingCsv.colLineItem'),
      arAmount: t(isGlobal ? 'intl.export.agingCsv.colArAmount' : 'export.agingCsv.colArAmount'),
      arSharePct: t(isGlobal ? 'intl.export.agingCsv.colArSharePct' : 'export.agingCsv.colArSharePct'),
      apAmount: t(isGlobal ? 'intl.export.agingCsv.colApAmount' : 'export.agingCsv.colApAmount'),
      apSharePct: t(isGlobal ? 'intl.export.agingCsv.colApSharePct' : 'export.agingCsv.colApSharePct'),
      notes: t('export.agingCsv.colNotes'),
    },
    buckets: {
      not_due: t('aging.buckets.not_due'),
      overdue_1_30: t('aging.buckets.overdue_1_30'),
      overdue_31_60: t('aging.buckets.overdue_31_60'),
      overdue_61_90: t('aging.buckets.overdue_61_90'),
      overdue_over_90: t('aging.buckets.overdue_over_90'),
    },
    rows: {
      datedSubtotal: t('export.agingCsv.rowDatedSubtotal'),
      overdueTotal: t('export.agingCsv.rowOverdueTotal'),
      undatedBalance: t('export.agingCsv.rowUndatedBalance'),
      totalOpenBalance: t('export.agingCsv.rowTotalOpenBalance'),
      advances: t(isGlobal ? 'intl.export.agingCsv.rowAdvances' : 'export.agingCsv.rowAdvances'),
      metadataTruncated: t('export.agingCsv.rowMetadataTruncated'),
      metadataEstimatedDueDates: t('export.agingCsv.rowMetadataEstimatedDueDates'),
    },
    notes: {
      truncatedBody: t('export.agingCsv.truncatedBody'),
      estimatedDueDatesBody: t('export.agingCsv.estimatedDueDatesBody'),
      scopeAr: t(isGlobal ? 'intl.export.agingCsv.scopeAr' : 'export.agingCsv.scopeAr'),
      scopeAp: t(isGlobal ? 'intl.export.agingCsv.scopeAp' : 'export.agingCsv.scopeAp'),
      scopeBoth: t(isGlobal ? 'intl.export.agingCsv.scopeBoth' : 'export.agingCsv.scopeBoth'),
    },
  };
}

export function buildCreditWatchlistCsvLabels(
  t: WorkingCapitalTranslator,
  isGlobal: boolean = false,
): CreditWatchlistCsvLabels {
  return {
    headers: {
      period: t('export.watchlistCsv.colPeriod'),
      asOf: t('export.watchlistCsv.colAsOf'),
      customerName: t('export.watchlistCsv.colCustomer'),
      riskLevel: t('export.watchlistCsv.colRiskLevel'),
      overdueAmount: t('export.watchlistCsv.colOverdueAmount'),
      openBalance: t('export.watchlistCsv.colOpenBalance'),
      oldestOverdueDays: t('export.watchlistCsv.colOldestOverdueDays'),
      grossMarginPct: t('export.watchlistCsv.colGrossMarginPct'),
      riskReasons: t('export.watchlistCsv.colRiskReasons'),
      currency: t('export.watchlistCsv.colCurrency'),
    },
    unnamedCustomer: t('concentration.unnamedCustomer'),
    riskLevels: {
      critical: t('watchlist.riskLevel.critical'),
      high: t('watchlist.riskLevel.high'),
      elevated: t('watchlist.riskLevel.elevated'),
    },
    reasons: {
      overdue_over_30d: t('watchlist.reasons.overdue_over_30d'),
      high_overdue_ratio: t('watchlist.reasons.high_overdue_ratio'),
      negative_margin: t('watchlist.reasons.negative_margin'),
      thin_margin: t('watchlist.reasons.thin_margin'),
    },
    truncatedRowLabel: t('export.watchlistCsv.rowMetadataTruncated'),
    truncatedNotice: t('export.watchlistCsv.truncatedBody'),
    arScanTruncatedRowLabel: t('export.watchlistCsv.rowMetadataArScanTruncated'),
    arScanTruncatedNotice: t(
      isGlobal ? 'intl.export.watchlistCsv.arScanTruncatedBody' : 'export.watchlistCsv.arScanTruncatedBody',
    ),
  };
}

export function buildWorkingCapitalExecutiveCsvLabels(
  t: WorkingCapitalTranslator,
  isGlobal: boolean = false,
): WorkingCapitalExecutiveCsvLabels {
  return {
    headers: {
      section: t('export.executiveCsv.colSection'),
      item: t('export.executiveCsv.colItem'),
      amount: t('export.executiveCsv.colAmount'),
      daysOrShare: t('export.executiveCsv.colDaysOrShare'),
      statusOrDue: t('export.executiveCsv.colStatusOrDue'),
      currency: t('export.executiveCsv.colCurrency'),
    },
    sections: {
      kpi: t('export.executiveCsv.sectionKpi'),
      slowPayers: t('export.executiveCsv.sectionSlowPayers'),
      upcomingPayables: t('export.executiveCsv.sectionUpcomingPayables'),
      metadata: t('export.executiveCsv.sectionMetadata'),
    },
    kpis: {
      period: t('export.executiveCsv.kpiPeriod'),
      asOf: t('export.executiveCsv.kpiAsOf'),
      openAr: t(isGlobal ? 'intl.kpi.openAr' : 'kpi.openAr'),
      openAp: t(isGlobal ? 'intl.kpi.openAp' : 'kpi.openAp'),
      netArMinusAp: t('export.executiveCsv.kpiNetArMinusAp'),
      closingInventory: t('export.executiveCsv.kpiClosingInventory'),
      dsoDays: t('kpi.dso'),
      dpoDays: t('kpi.dpo'),
      dioDays: t('export.executiveCsv.kpiDio'),
      cccDays: t('kpi.ccc'),
      arOverdue: t('export.executiveCsv.kpiArOverdue'),
      apOverdue: t('export.executiveCsv.kpiApOverdue'),
    },
    unnamedCustomer: t('concentration.unnamedCustomer'),
    unnamedSupplier: t('concentration.unnamedSupplier'),
    notAvailable: t('kpi.noData'),
    cccWithInventoryNote: t('export.executiveCsv.cccWithInventoryNote'),
    cccServiceNote: t('export.executiveCsv.cccServiceNote'),
    truncatedNote: t('export.agingCsv.truncatedBody'),
    estimatedDueDatesNote: t('export.agingCsv.estimatedDueDatesBody'),
  };
}

export interface WorkingCapitalWorkbenchProps {
  slug: string;
  legalEntityId?: string | undefined;
  ready: boolean;
  initialPeriod?: string | undefined;
  isGlobalPack?: boolean | undefined;
  activeRegime?: InternationalAccountingRegime | null | undefined;
}

export function WorkingCapitalWorkbench({
  slug,
  legalEntityId,
  ready,
  initialPeriod = '',
  isGlobalPack: isGlobalPackProp,
  activeRegime: activeRegimeProp,
}: WorkingCapitalWorkbenchProps) {
  const t = useTranslations('financeOverview.workingCapital');
  const locale: Locale = useLocale() === 'en' ? 'en' : 'vi';
  const bookCurrency = useOrgCurrency();
  const periodSelectId = useId();
  const watchlistHeadingId = useId();

  const [selectedPeriod, setSelectedPeriod] = useState(initialPeriod);
  const periodOptions = useMemo(() => buildPeriodOptions(), []);

  const org = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: isGlobalPackProp === undefined,
  });

  const queryInput = useMemo(
    () => ({
      ...(selectedPeriod ? { period: selectedPeriod } : {}),
      ...(legalEntityId ? { legalEntityId } : {}),
    }),
    [selectedPeriod, legalEntityId],
  );

  const live = useStreamLive();
  const workbenchQuery = useQuery<FinanceWorkingCapitalOut>({
    ...orpc.financeWorkingCapital.workbench.queryOptions({ input: queryInput }),
    enabled: ready,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const data = workbenchQuery.data;
  // Guard against stale cached org pack during an org switch; honor explicit caller prop when supplied.
  const orgIsGlobal = isGlobalPackProp ?? (org.data?.slug === slug && isGlobalPack(org.data));
  const isGlobal = orgIsGlobal || (data !== undefined && isInternationalRegime(data.regime));
  const activeIntlRegime: InternationalAccountingRegime | null =
    activeRegimeProp && isInternationalRegime(activeRegimeProp)
      ? activeRegimeProp
      : data && isInternationalRegime(data.regime)
        ? data.regime
        : null;
  const regimeBadgeLabel = activeIntlRegime
    ? ACCOUNTING_STANDARD_META[activeIntlRegime].shortLabel
    : !isGlobal && data && (data.regime === 'tt133' || data.regime === 'tt99')
      ? t(`regimeLabel.${data.regime}`)
      : null;
  const isEmpty = data ? isEmptyWorkingCapital(data) : false;

  // Deterministic fingerprint + strict scope guard so switching legalEntityId or period
  // never displays stale AI commentary from a previous scope.
  const fingerprint = useMemo(() => (data ? workingCapitalFingerprint(data) : ''), [data]);
  const ai = useAiAvailability('finance', { enabled: ready });
  const scopeMatches =
    data !== undefined &&
    (!legalEntityId || data.legalEntityId === legalEntityId) &&
    (!selectedPeriod || data.period === selectedPeriod);

  const shouldFetchCommentary =
    ready &&
    ai.status === 'ready' &&
    data !== undefined &&
    !isEmpty &&
    scopeMatches &&
    fingerprint !== '';

  const commentaryBase = orpc.financeWorkingCapital.commentary.queryOptions({
    input: {
      ...queryInput,
      lang: locale,
    },
  });

  const commentaryQuery = useQuery<FinanceWorkingCapitalCommentaryOut>({
    ...commentaryBase,
    queryKey: [...commentaryBase.queryKey, fingerprint] as const,
    enabled: shouldFetchCommentary,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const liveCommentary =
    shouldFetchCommentary && !commentaryQuery.isFetching && !commentaryQuery.isError
      ? commentaryQuery.data
      : undefined;
  const aiUsed = liveCommentary?.ai === 'used' && Boolean(liveCommentary.summary.trim());

  const fallbackCommentary = useMemo(
    () => (data && !isEmpty ? buildDeterministicFallbackCommentary(data, locale, t, bookCurrency, isGlobal) : ''),
    [data, isEmpty, locale, t, bookCurrency, isGlobal],
  );
  const commentaryText = aiUsed ? (liveCommentary?.summary.trim() ?? fallbackCommentary) : fallbackCommentary;

  const showTruncationAlert = Boolean(
    data &&
      (data.truncated ||
        data.arAging.truncated ||
        data.apAging.truncated ||
        data.watchlistSummary.truncated),
  );
  const showEstimatedDueDatesNotice = Boolean(
    data && (data.arAging.estimatedDueDates || data.apAging.estimatedDueDates),
  );

  const isPending = !workbenchQuery.isError && (!ready || workbenchQuery.isPending);
  const canExportAging = Boolean(data && !isEmpty);
  const canExportWatchlist = Boolean(data && !isEmpty && data.watchlist.length > 0);

  const handleExportAgingCsv = () => {
    if (!data || isEmpty) return;
    const csv = buildWorkingCapitalAgingCsv(data, bookCurrency, buildWorkingCapitalAgingCsvLabels(t, isGlobal));
    const filename = workingCapitalAgingCsvFilename(data.period, data.asOf, slug);
    downloadWorkingCapitalCsv(filename, csv);
  };

  const handleExportWatchlistCsv = () => {
    if (!data || isEmpty || data.watchlist.length === 0) return;
    const csv = buildCreditWatchlistCsv(data, bookCurrency, buildCreditWatchlistCsvLabels(t, isGlobal));
    const filename = creditWatchlistCsvFilename(data.period, data.asOf, slug);
    downloadWorkingCapitalCsv(filename, csv);
  };

  const handleExportExecutiveCsv = () => {
    if (!data || isEmpty) return;
    const csv = buildWorkingCapitalExecutiveCsv(
      data,
      bookCurrency,
      buildWorkingCapitalExecutiveCsvLabels(t, isGlobal),
    );
    const filename = workingCapitalExecutiveCsvFilename(data.period, data.asOf, slug);
    downloadWorkingCapitalCsv(filename, csv);
  };

  return (
    <section className="space-y-6" data-testid="working-capital-workbench">
      {/* Header & Period Picker */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            {regimeBadgeLabel ? (
              <Badge variant="outline" className="font-mono text-xs" data-testid="working-capital-regime-badge">
                {regimeBadgeLabel}
              </Badge>
            ) : null}
          </div>
          <p className="text-sm text-muted-foreground">{t(isGlobal ? 'intl.subtitle' : 'subtitle')}</p>
          {data ? (
            <p className="text-xs text-subtle-foreground" data-testid="working-capital-period-meta">
              {t('asOfMeta', {
                asOf: formatDate(data.asOf, locale),
                from: formatDate(data.from, locale),
                to: formatDate(data.flowTo, locale),
              })}
            </p>
          ) : null}
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 gap-1.5 px-3 text-xs"
            disabled={!canExportAging}
            onClick={handleExportExecutiveCsv}
            data-testid="working-capital-export-executive-csv"
          >
            <ProjectIcon name="download" className="size-3.5 shrink-0" />
            <span>{t('export.executiveButton')}</span>
          </Button>
          <Link
            to="/$slug/stock"
            params={{ slug }}
            hash="health"
            className={ACTION_LINK_CLASS}
            data-testid="working-capital-open-inventory-health"
          >
            <NavIcon name="stock" className="size-3.5" />
            <span>{t('inventoryHealthLink')}</span>
          </Link>
          <label
            htmlFor={periodSelectId}
            className="text-xs font-medium whitespace-nowrap text-muted-foreground"
          >
            {t('periodLabel')}
          </label>
          <NativeSelect
            id={periodSelectId}
            value={selectedPeriod}
            onChange={(e) => setSelectedPeriod(e.target.value)}
            className="w-48 max-w-full text-xs"
            data-testid="working-capital-period-select"
          >
            {periodOptions.map((opt) => (
              <NativeSelectOption key={opt.key} value={opt.value}>
                {t(`periodOptions.${opt.key}`, { period: opt.periodLabel })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      {isPending ? (
        <div className="space-y-4" aria-busy="true" data-testid="working-capital-loading">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {Array.from({ length: 5 }, (_, idx) => (
              <Skeleton key={idx} className="h-28 w-full rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-24 w-full rounded-xl" />
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <Skeleton className="h-64 w-full rounded-xl" />
            <Skeleton className="h-64 w-full rounded-xl" />
          </div>
        </div>
      ) : workbenchQuery.isError ? (
        <LoadError
          error={workbenchQuery.error}
          refetch={workbenchQuery.refetch}
          isFetching={workbenchQuery.isFetching}
        />
      ) : !data || isEmpty ? (
        <div data-testid="working-capital-empty">
          <Empty
            title={t('emptyTitle')}
            hint={t(isGlobal ? 'intl.emptyHint' : 'emptyHint')}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Link
                  to="/$slug/sales-invoices"
                  params={{ slug }}
                  className={cn(buttonVariants({ variant: 'default' }), 'min-h-11')}
                >
                  <NavIcon name="salesInvoices" className="size-4" />
                  <span>{t('emptyActions.salesInvoices')}</span>
                </Link>
                <Link
                  to="/$slug/documents"
                  params={{ slug }}
                  className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
                >
                  <NavIcon name="documents" className="size-4" />
                  <span>{t('emptyActions.documents')}</span>
                </Link>
              </div>
            }
          />
        </div>
      ) : (
        <div className="space-y-6">
          {showTruncationAlert && (
            <Alert
              className="border-warning/40 bg-warning/10 text-foreground"
              data-testid="working-capital-truncated-warning"
            >
              <AlertTitle>{t('truncationTitle')}</AlertTitle>
              <AlertDescription className="text-foreground">{t('truncationBody')}</AlertDescription>
            </Alert>
          )}

          {showEstimatedDueDatesNotice && (
            <Alert className="border-border bg-muted/30 text-foreground" data-testid="working-capital-estimated-due-dates">
              <AlertTitle>{t('estimatedDueDatesTitle')}</AlertTitle>
              <AlertDescription className="text-muted-foreground">
                {t('estimatedDueDatesBody')}
              </AlertDescription>
            </Alert>
          )}

          {/* 1. KPI Strip: Open AR (131), Open AP (331), DSO, DPO, Net Cash-Gap (DSO - DPO) */}
          <div
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5"
            data-testid="working-capital-kpi-strip"
          >
            {/* Open AR */}
            <Card className="flex flex-col justify-between gap-2 p-4" data-testid="working-capital-kpi-ar">
              <div className="flex items-start justify-between gap-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {t(isGlobal ? 'intl.kpi.openAr' : 'kpi.openAr')}
                </span>
                <InfoPopover
                  label={t(isGlobal ? 'intl.kpi.openAr' : 'kpi.openAr')}
                  title={t(isGlobal ? 'intl.kpi.openAr' : 'kpi.openAr')}
                >
                  <p>{t(isGlobal ? 'intl.kpi.openArInfo' : 'kpi.openArInfo')}</p>
                </InfoPopover>
              </div>
              <p className="text-xl font-semibold text-foreground">
                <MoneyText>{formatMoney(data.ratios.closingAr, locale, bookCurrency)}</MoneyText>
              </p>
              <p className="text-xs text-subtle-foreground">
                {t('kpi.partyCount', { count: String(data.arAging.openPartyCount) })}
              </p>
            </Card>

            {/* Open AP */}
            <Card className="flex flex-col justify-between gap-2 p-4" data-testid="working-capital-kpi-ap">
              <div className="flex items-start justify-between gap-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {t(isGlobal ? 'intl.kpi.openAp' : 'kpi.openAp')}
                </span>
                <InfoPopover
                  label={t(isGlobal ? 'intl.kpi.openAp' : 'kpi.openAp')}
                  title={t(isGlobal ? 'intl.kpi.openAp' : 'kpi.openAp')}
                >
                  <p>{t(isGlobal ? 'intl.kpi.openApInfo' : 'kpi.openApInfo')}</p>
                </InfoPopover>
              </div>
              <p className="text-xl font-semibold text-foreground">
                <MoneyText>{formatMoney(data.ratios.closingAp, locale, bookCurrency)}</MoneyText>
              </p>
              <p className="text-xs text-subtle-foreground">
                {t('kpi.partyCount', { count: String(data.apAging.openPartyCount) })}
              </p>
            </Card>

            {/* DSO */}
            <Card className="flex flex-col justify-between gap-2 p-4" data-testid="working-capital-kpi-dso">
              <div className="flex items-start justify-between gap-1">
                <span className="text-xs font-medium text-muted-foreground">{t('kpi.dso')}</span>
                <InfoPopover label={t('kpi.dso')} title={t('kpi.dso')}>
                  <p>{t(isGlobal ? 'intl.kpi.dsoInfo' : 'kpi.dsoInfo')}</p>
                </InfoPopover>
              </div>
              <p className="text-xl font-semibold tabular-nums text-foreground">
                {data.ratios.dsoDays !== null
                  ? t('kpi.daysValue', { days: formatDecimal(data.ratios.dsoDays, locale, 1) })
                  : t('kpi.noData')}
              </p>
              <p className="text-xs text-subtle-foreground">
                {data.ratios.dsoDays !== null
                  ? t('kpi.dsoBasis', {
                      amount: formatMoney(data.ratios.periodRevenue, locale, bookCurrency),
                    })
                  : t('kpi.noDataHint')}
              </p>
            </Card>

            {/* DPO */}
            <Card className="flex flex-col justify-between gap-2 p-4" data-testid="working-capital-kpi-dpo">
              <div className="flex items-start justify-between gap-1">
                <span className="text-xs font-medium text-muted-foreground">{t('kpi.dpo')}</span>
                <InfoPopover label={t('kpi.dpo')} title={t('kpi.dpo')}>
                  <p>{t(isGlobal ? 'intl.kpi.dpoInfo' : 'kpi.dpoInfo')}</p>
                </InfoPopover>
              </div>
              <p className="text-xl font-semibold tabular-nums text-foreground">
                {data.ratios.dpoDays !== null
                  ? t('kpi.daysValue', { days: formatDecimal(data.ratios.dpoDays, locale, 1) })
                  : t('kpi.noData')}
              </p>
              <p className="text-xs text-subtle-foreground">
                {data.ratios.dpoDenominatorSource === 'cogs'
                  ? t(isGlobal ? 'intl.kpi.dpoBasisCogs' : 'kpi.dpoBasisCogs', {
                      amount: formatMoney(data.ratios.dpoDenominator, locale, bookCurrency),
                    })
                  : data.ratios.dpoDenominatorSource === 'purchases'
                    ? t('kpi.dpoBasisPurchases', {
                        amount: formatMoney(data.ratios.dpoDenominator, locale, bookCurrency),
                      })
                    : t('kpi.dpoBasisNone')}
              </p>
            </Card>

            {/* Cash Conversion Cycle (CCC = DIO + DSO - DPO, or DSO - DPO for service SMEs) */}
            <Card className="flex flex-col justify-between gap-2 p-4" data-testid="working-capital-kpi-gap">
              <div className="flex items-start justify-between gap-1">
                <span className="text-xs font-medium text-muted-foreground">{t('kpi.ccc')}</span>
                <InfoPopover label={t('kpi.ccc')} title={t('kpi.ccc')}>
                  <p>{t('kpi.cccInfo')}</p>
                </InfoPopover>
              </div>
              <p
                className={cn(
                  'text-xl font-semibold tabular-nums',
                  data.ratios.cashConversionCycleDays === null
                    ? 'text-muted-foreground'
                    : isPositiveDecimal(data.ratios.cashConversionCycleDays)
                      ? 'text-warning'
                      : isNegativeDecimal(data.ratios.cashConversionCycleDays)
                        ? 'text-success'
                        : 'text-foreground',
                )}
                data-testid="working-capital-kpi-ccc"
              >
                {data.ratios.cashConversionCycleDays === null
                  ? t('kpi.noData')
                  : isPositiveDecimal(data.ratios.cashConversionCycleDays)
                    ? t('kpi.signedDaysPositive', {
                        days: formatDecimal(data.ratios.cashConversionCycleDays, locale, 1),
                      })
                    : isNegativeDecimal(data.ratios.cashConversionCycleDays)
                      ? t('kpi.signedDaysNegative', {
                          days: formatDecimal(
                            data.ratios.cashConversionCycleDays.replace(/^-/, ''),
                            locale,
                            1,
                          ),
                        })
                      : t('kpi.daysValue', {
                          days: formatDecimal(data.ratios.cashConversionCycleDays, locale, 1),
                        })}
              </p>
              <p className="text-xs text-subtle-foreground">
                {data.ratios.cashConversionCycleDays === null
                  ? t('kpi.noDataHint')
                  : data.ratios.cccIncludesInventory && data.ratios.dioDays !== null
                    ? t('kpi.cccBasisWithDio', {
                        dio: formatDecimal(data.ratios.dioDays, locale, 1),
                      })
                    : isPositiveDecimal(data.ratios.cashConversionCycleDays)
                      ? t('kpi.cashGapFunding')
                      : isNegativeDecimal(data.ratios.cashConversionCycleDays)
                        ? t('kpi.cashGapFloat')
                        : t('kpi.cashGapBalanced')}
              </p>
            </Card>
          </div>

          {/* 2. Autonomous Ly PII-free Commentary Card (DESIGN.md 1.1: zero "Hoi Ly" chat controls) */}
          <ProposalSurface
            as="section"
            proposed={aiUsed}
            aria-live="polite"
            data-testid="working-capital-ly-commentary"
            data-ai-mode={aiUsed ? 'ai' : 'fallback'}
          >
            <CoworkerAttribution
              coworker="finance"
              title={t('commentary.title')}
              titleAs="h3"
              badgeLabel={aiUsed ? t('commentary.aiBadge') : t('commentary.fallbackBadge')}
              badgeVariant={aiUsed ? 'proposal' : 'secondary'}
              source={aiUsed ? t('commentary.aiSource') : t('commentary.fallbackSource')}
              tag={aiUsed ? 'ai' : 'rule'}
            />
            <p
              className="mt-2 text-sm leading-relaxed text-foreground"
              data-testid="working-capital-ly-commentary-text"
            >
              {commentaryText}
            </p>
          </ProposalSurface>

          {/* 2.5 Prioritized Overdue Cash-Action Hub: Top-5 Slow-Paying Customers & Top-5 Upcoming Supplier Payables */}
          <section className="space-y-3" data-testid="working-capital-cash-action-hub">
            <div>
              <h3 className="text-sm font-semibold text-foreground">{t('actionHub.sectionTitle')}</h3>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('actionHub.sectionSubtitle')}</p>
            </div>
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              {/* Top-5 Slow-Paying Customers */}
              <Card
                className="flex h-full flex-col justify-between gap-3 p-4"
                data-testid="working-capital-top-slow-payers"
              >
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <h4 className="text-sm font-semibold text-foreground">
                        {t('actionHub.slowPayersTitle')}
                      </h4>
                      <p className="text-xs text-muted-foreground">
                        {t(isGlobal ? 'intl.actionHub.slowPayersSubtitle' : 'actionHub.slowPayersSubtitle')}
                      </p>
                    </div>
                    <Badge
                      variant={data.topSlowPayingCustomers.length > 0 ? 'warning' : 'success'}
                      className={WRAP_BADGE_CLASS}
                    >
                      {t('actionHub.countBadge', { count: String(data.topSlowPayingCustomers.length) })}
                    </Badge>
                  </div>

                  {data.topSlowPayingCustomers.length === 0 ? (
                    <p className="text-xs text-muted-foreground" data-testid="working-capital-top-slow-payers-empty">
                      {t('actionHub.slowPayersEmpty')}
                    </p>
                  ) : (
                    <ol className="divide-y divide-border">
                      {data.topSlowPayingCustomers.map((row, idx) => {
                        const displayName = resolvePartyDisplayName(
                          row.partyName,
                          t('concentration.unnamedCustomer'),
                        );
                        return (
                          <li
                            key={`${row.partyId}-${idx}`}
                            className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0"
                            data-testid={`working-capital-slow-payer-row-${idx}`}
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="shrink-0 font-mono text-xs text-subtle-foreground">
                                  {idx + 1}.
                                </span>
                                <span className="min-w-0 break-words text-sm font-medium text-foreground">
                                  {displayName}
                                </span>
                              </div>
                              <p className="text-xs tabular-nums text-muted-foreground">
                                {t('actionHub.slowPayerMeta', {
                                  days: String(row.maxDaysOverdue),
                                  count: String(row.overdueInvoiceCount),
                                  pct: formatDecimal(row.overdueSharePct, locale, 1),
                                })}
                              </p>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-2">
                              <div className="text-right">
                                <div className="text-sm font-semibold tabular-nums text-destructive">
                                  <MoneyText>{formatMoney(row.overdueTotal, locale, bookCurrency)}</MoneyText>
                                </div>
                                <div className="text-xs tabular-nums text-subtle-foreground">
                                  {t('watchlist.openArSub', {
                                    amount: formatMoney(row.totalOpenAr, locale, bookCurrency),
                                  })}
                                </div>
                              </div>
                              <Link
                                to="/$slug/payment-reminders"
                                params={{ slug }}
                                className={ACTION_LINK_CLASS}
                                data-testid={`working-capital-slow-payer-remind-${idx}`}
                              >
                                <NavIcon name="notifications" className="size-3.5 shrink-0" />
                                <span>{t('actionHub.remindAction')}</span>
                              </Link>
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </div>

                <div className="pt-1">
                  <Link
                    to="/$slug/payment-reminders"
                    params={{ slug }}
                    className={ACTION_LINK_CLASS}
                    data-testid="working-capital-slow-payers-reminders-link"
                  >
                    <NavIcon name="notifications" className="size-3.5 shrink-0" />
                    <span>
                      {t(isGlobal ? 'intl.actionHub.openRemindersAction' : 'actionHub.openRemindersAction')}
                    </span>
                  </Link>
                </div>
              </Card>

              {/* Top-5 Upcoming Supplier Payables */}
              <Card
                className="flex h-full flex-col justify-between gap-3 p-4"
                data-testid="working-capital-top-upcoming-payables"
              >
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <h4 className="text-sm font-semibold text-foreground">
                        {t('actionHub.upcomingPayablesTitle')}
                      </h4>
                      <p className="text-xs text-muted-foreground">
                        {t('actionHub.upcomingPayablesSubtitle')}
                      </p>
                    </div>
                    <Badge variant="secondary" className={WRAP_BADGE_CLASS}>
                      {t('actionHub.countBadge', { count: String(data.topUpcomingSupplierPayables.length) })}
                    </Badge>
                  </div>

                  {data.topUpcomingSupplierPayables.length === 0 ? (
                    <p
                      className="text-xs text-muted-foreground"
                      data-testid="working-capital-top-upcoming-payables-empty"
                    >
                      {t('actionHub.upcomingPayablesEmpty')}
                    </p>
                  ) : (
                    <ol className="divide-y divide-border">
                      {data.topUpcomingSupplierPayables.map((row, idx) => {
                        const displayName = resolvePartyDisplayName(
                          row.partyName,
                          t('concentration.unnamedSupplier'),
                        );
                        const hasSearchableName =
                          Boolean(row.partyName?.trim()) && !UUID_PATTERN.test(row.partyName?.trim() ?? '');
                        const dueBadgeVariant: 'destructive' | 'warning' | 'secondary' | 'outline' =
                          row.daysUntilDue === null
                            ? 'outline'
                            : row.daysUntilDue < 0
                              ? 'destructive'
                              : row.daysUntilDue <= 7
                                ? 'warning'
                                : 'secondary';
                        const dueBadgeLabel =
                          row.daysUntilDue === null
                            ? t('actionHub.dueUndated')
                            : row.daysUntilDue < 0
                              ? t('actionHub.dueOverdue', { days: String(Math.abs(row.daysUntilDue)) })
                              : row.daysUntilDue === 0
                                ? t('actionHub.dueToday')
                                : t('actionHub.dueInDays', { days: String(row.daysUntilDue) });

                        return (
                          <li
                            key={`${row.partyId}-${idx}`}
                            className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0"
                            data-testid={`working-capital-upcoming-payable-row-${idx}`}
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="shrink-0 font-mono text-xs text-subtle-foreground">
                                  {idx + 1}.
                                </span>
                                <span className="min-w-0 break-words text-sm font-medium text-foreground">
                                  {displayName}
                                </span>
                                <Badge variant={dueBadgeVariant} className={WRAP_BADGE_CLASS}>
                                  {dueBadgeLabel}
                                </Badge>
                              </div>
                              <p className="text-xs tabular-nums text-muted-foreground">
                                {row.earliestDueDate !== null
                                  ? t('actionHub.upcomingPayableMeta', {
                                      date: formatDate(row.earliestDueDate, locale),
                                      count: String(row.openInvoiceCount),
                                    })
                                  : t('actionHub.upcomingPayableUndatedMeta', {
                                      count: String(row.openInvoiceCount),
                                    })}
                              </p>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-2">
                              <div className="text-right">
                                <div className="text-sm font-semibold tabular-nums text-foreground">
                                  <MoneyText>{formatMoney(row.totalOpenAp, locale, bookCurrency)}</MoneyText>
                                </div>
                                {!isZeroMoney(row.dueSoonAmount) && (
                                  <div className="text-xs tabular-nums text-subtle-foreground">
                                    {t('actionHub.dueSoonSub', {
                                      amount: formatMoney(row.dueSoonAmount, locale, bookCurrency),
                                    })}
                                  </div>
                                )}
                              </div>
                              <Link
                                to="/$slug/vendors"
                                params={{ slug }}
                                search={hasSearchableName ? { q: displayName } : {}}
                                className={ACTION_LINK_CLASS}
                                data-testid={`working-capital-upcoming-payable-pay-${idx}`}
                              >
                                <NavIcon name="vendors" className="size-3.5 shrink-0" />
                                <span>{t('actionHub.payAction')}</span>
                              </Link>
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </div>

                <div className="pt-1">
                  <Link
                    to="/$slug/vendors"
                    params={{ slug }}
                    className={ACTION_LINK_CLASS}
                    data-testid="working-capital-upcoming-payables-advisor-link"
                  >
                    <NavIcon name="vendors" className="size-3.5 shrink-0" />
                    <span>{t('actionHub.openAdvisorAction')}</span>
                  </Link>
                </div>
              </Card>
            </div>
          </section>

          {/* 3. Visual AR vs AP Aging Breakdown */}
          <section className="space-y-3" data-testid="working-capital-aging-section">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-semibold text-foreground">
                  {t(isGlobal ? 'intl.aging.sectionTitle' : 'aging.sectionTitle')}
                </h3>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('aging.sectionSubtitle')}</p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 gap-1.5 px-3 text-xs"
                disabled={!canExportAging}
                onClick={handleExportAgingCsv}
                data-testid="working-capital-export-aging-csv"
              >
                <ProjectIcon name="download" className="size-3.5 shrink-0" />
                <span>{t('export.agingButton')}</span>
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              <AgingBreakdownCard side={data.arAging} kind="ar" locale={locale} t={t} isGlobal={isGlobal} />
              <AgingBreakdownCard side={data.apAging} kind="ap" locale={locale} t={t} isGlobal={isGlobal} />
            </div>
          </section>

          {/* 4. Top-3 Concentration Risk Cards */}
          <section className="space-y-3" data-testid="working-capital-concentration-section">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {t('concentration.sectionTitle')}
              </h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t('concentration.sectionSubtitle')}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <ConcentrationCard
                testId="working-capital-concentration-customer-ar"
                title={t(isGlobal ? 'intl.concentration.customerArTitle' : 'concentration.customerArTitle')}
                metric={data.concentration.customerAr}
                role="customer"
                slug={slug}
                locale={locale}
                t={t}
              />
              <ConcentrationCard
                testId="working-capital-concentration-customer-revenue"
                title={t('concentration.customerRevenueTitle')}
                metric={data.concentration.customerRevenue}
                role="customer"
                slug={slug}
                locale={locale}
                t={t}
              />
              <ConcentrationCard
                testId="working-capital-concentration-supplier-ap"
                title={t(isGlobal ? 'intl.concentration.supplierApTitle' : 'concentration.supplierApTitle')}
                metric={data.concentration.supplierAp}
                role="supplier"
                slug={slug}
                locale={locale}
                t={t}
              />
            </div>
          </section>

          {/* 5. Credit-Risk Watchlist Table */}
          <section className="space-y-3" data-testid="working-capital-watchlist-section">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <h3 id={watchlistHeadingId} className="text-sm font-semibold text-foreground">
                  {t('watchlist.sectionTitle')}
                </h3>
                <p className="text-xs text-muted-foreground">{t('watchlist.sectionSubtitle')}</p>
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <Badge
                    variant={data.watchlistSummary.totalCount > 0 ? 'warning' : 'success'}
                    className={WRAP_BADGE_CLASS}
                    data-testid="working-capital-watchlist-count-badge"
                  >
                    {t('watchlist.summaryTotal', { count: String(data.watchlistSummary.totalCount) })}
                  </Badge>
                  {data.watchlistSummary.criticalCount > 0 && (
                    <Badge variant="destructive" className={WRAP_BADGE_CLASS}>
                      {t('watchlist.summaryCritical', {
                        count: String(data.watchlistSummary.criticalCount),
                      })}
                    </Badge>
                  )}
                  {data.watchlistSummary.marginPressureCount > 0 && (
                    <Badge variant="warning" className={WRAP_BADGE_CLASS}>
                      {t('watchlist.summaryMargin', {
                        count: String(data.watchlistSummary.marginPressureCount),
                      })}
                    </Badge>
                  )}
                  {!isZeroMoney(data.watchlistSummary.totalOverdueVnd) && (
                    <Badge variant="outline" className={WRAP_BADGE_CLASS}>
                      {t('watchlist.summaryOverdue', {
                        amount: formatMoney(data.watchlistSummary.totalOverdueVnd, locale, bookCurrency),
                      })}
                    </Badge>
                  )}
                </div>
              </div>
              <div className="flex max-w-full flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 gap-1.5 px-3 text-xs"
                  disabled={!canExportWatchlist}
                  onClick={handleExportWatchlistCsv}
                  data-testid="working-capital-export-watchlist-csv"
                >
                  <ProjectIcon name="download" className="size-3.5 shrink-0" />
                  <span>{t('export.watchlistButton')}</span>
                </Button>
                <Link
                  to="/$slug/payment-reminders"
                  params={{ slug }}
                  className={ACTION_LINK_CLASS}
                  data-testid="working-capital-open-reminders-hub"
                >
                  <NavIcon name="notifications" className="size-3.5" />
                  <span>{t('watchlist.actions.openRemindersHub')}</span>
                </Link>
                <Link
                  to="/$slug/vendors"
                  params={{ slug }}
                  className={ACTION_LINK_CLASS}
                  data-testid="working-capital-open-vendors-hub"
                >
                  <NavIcon name="vendors" className="size-3.5" />
                  <span>{t('watchlist.actions.openVendorsHub')}</span>
                </Link>
              </div>
            </div>

            {data.watchlist.length === 0 ? (
              <Card className="p-4" data-testid="working-capital-watchlist-empty">
                <p className="text-sm font-medium text-foreground">{t('watchlist.emptyTitle')}</p>
                <p className="mt-1 text-xs text-muted-foreground">{t('watchlist.emptyHint')}</p>
              </Card>
            ) : (
              <Card className="overflow-hidden">
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={watchlistHeadingId}
                  className="max-w-full overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Table container={{ className: 'overflow-visible' }}>
                    <caption className="sr-only">{t('watchlist.caption')}</caption>
                    <TableHeader>
                      <TableRow>
                        <TableHead scope="col">{t('watchlist.colCustomer')}</TableHead>
                        <TableHead scope="col" className="text-right">
                          {t(isGlobal ? 'intl.watchlist.colAmounts' : 'watchlist.colAmounts')}
                        </TableHead>
                        <TableHead scope="col" className="text-right">
                          {t('watchlist.colOverdue')}
                        </TableHead>
                        <TableHead scope="col">{t('watchlist.colMargin')}</TableHead>
                        <TableHead scope="col">{t('watchlist.colActions')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.watchlist.map((row, idx) => {
                        const displayName = resolvePartyDisplayName(
                          row.partyName,
                          t('concentration.unnamedCustomer'),
                        );
                        const hasSearchableName =
                          Boolean(row.partyName?.trim()) && !UUID_PATTERN.test(row.partyName?.trim() ?? '');

                        return (
                          <TableRow
                            key={`${row.partyId}-${idx}`}
                            data-testid={`working-capital-watchlist-row-${idx}`}
                          >
                            <TableCell className="min-w-44 align-top whitespace-normal">
                              <div className="space-y-1.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="break-words text-sm font-medium text-foreground">
                                    {displayName}
                                  </span>
                                  <Badge
                                    variant={riskLevelVariant(row.riskLevel)}
                                    className={WRAP_BADGE_CLASS}
                                  >
                                    {t(`watchlist.riskLevel.${row.riskLevel}`)}
                                  </Badge>
                                </div>
                                <div className="flex flex-wrap gap-1">
                                  {row.reasons.map((reason) => (
                                    <Badge
                                      key={reason}
                                      variant="outline"
                                      className={WRAP_BADGE_CLASS}
                                    >
                                      {t(`watchlist.reasons.${reason}`)}
                                    </Badge>
                                  ))}
                                </div>
                              </div>
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-right align-top">
                              <div className="font-semibold text-destructive">
                                <MoneyText>{formatMoney(row.overdueTotal, locale, bookCurrency)}</MoneyText>
                              </div>
                              <div className="text-xs text-muted-foreground">
                                {t('watchlist.openArSub', {
                                  amount: formatMoney(row.totalOpenAr, locale, bookCurrency),
                                })}
                              </div>
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-right align-top tabular-nums text-xs text-foreground">
                              {t('watchlist.overdueRatioDays', {
                                ratio: formatDecimal(row.overdueRatioPct, locale, 1),
                                days: String(row.maxDaysOverdue),
                              })}
                            </TableCell>
                            <TableCell className="align-top whitespace-normal">
                              {row.grossMarginPct !== null && row.marginStatus !== 'unknown' ? (
                                <div className="space-y-1">
                                  <Badge
                                    variant={marginBadgeVariant(row.marginStatus)}
                                    className={WRAP_BADGE_CLASS}
                                    data-testid={`working-capital-watchlist-margin-${idx}`}
                                  >
                                    {t(`watchlist.margin.${row.marginStatus}`, {
                                      pct: formatDecimal(row.grossMarginPct, locale, 1),
                                    })}
                                  </Badge>
                                  {row.grossProfit !== null ? (
                                    <div className="text-xs text-muted-foreground">
                                      {t('watchlist.margin.grossProfitSub', {
                                        amount: formatMoney(row.grossProfit, locale, bookCurrency),
                                      })}
                                    </div>
                                  ) : null}
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  {t('watchlist.margin.unknown')}
                                </span>
                              )}
                            </TableCell>
                            <TableCell className="align-top">
                              <div className="flex flex-wrap items-center gap-2">
                                <Link
                                  to="/$slug/payment-reminders"
                                  params={{ slug }}
                                  className={ACTION_LINK_CLASS}
                                  data-testid={`working-capital-watchlist-remind-${idx}`}
                                >
                                  <NavIcon name="notifications" className="size-3.5" />
                                  <span>{t('watchlist.actions.remind')}</span>
                                </Link>
                                <Link
                                  to="/$slug/customers"
                                  params={{ slug }}
                                  search={hasSearchableName ? { q: displayName } : {}}
                                  className={ACTION_LINK_CLASS}
                                  data-testid={`working-capital-watchlist-customer-${idx}`}
                                >
                                  <NavIcon name="customers" className="size-3.5" />
                                  <span>{t('watchlist.actions.inspectCustomer')}</span>
                                </Link>
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </Card>
            )}
          </section>
        </div>
      )}
    </section>
  );
}
