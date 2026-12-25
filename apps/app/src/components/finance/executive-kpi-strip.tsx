// SPDX-License-Identifier: AGPL-3.0-only
// Executive Runway, Net Burn-Rate, Pre-Tax Profit Margin, and Quick Liquidity Coverage Cockpit Strip (#12739).
// Computed 100% deterministically via decimal.js from existing Accounting Overview query data (zero extra RPCs,
// 100% functional with AI off). Renders accessible InfoPopovers, deterministic CoworkerAttribution with tag="rule"
// (zero "Hoi Ly" chat controls per DESIGN.md 1.1 / #1210), fail-closed orgMatchesSlug guard, [slug, legalEntityId]
// state reset, and formula-safe UTF-8 BOM Snapshot CSV export.
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  type FinanceOverview,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat, useOrgCurrency } from '../../i18n/provider.tsx';
import {
  EXECUTIVE_KPI_WINDOWS,
  buildExecutiveKpiSnapshotCsv,
  computeExecutiveKpis,
  downloadExecutiveKpiCsv,
  executiveKpiCsvFilename,
  normalizeExecutiveCurrency,
  type ExecutiveKpiCsvLabels,
  type ExecutiveKpiCsvRowDisplay,
  type ExecutiveKpiSnapshot,
  type ExecutiveKpiWindowMonths,
  type LiquidityTone,
  type RunwayTone,
} from '../../lib/executive-kpi.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { MoneyText } from '../ui.tsx';

const RUNWAY_TONE_CLASS: Readonly<Record<RunwayTone, string>> = {
  critical: 'text-destructive',
  warning: 'text-warning',
  healthy: 'text-foreground',
  positive: 'text-success',
  neutral: 'text-muted-foreground',
};

const LIQUIDITY_TONE_CLASS: Readonly<Record<LiquidityTone, string>> = {
  good: 'text-success',
  neutral: 'text-foreground',
  warning: 'text-warning',
  bad: 'text-destructive',
};

const DASH_FALLBACK = '--';

export interface ExecutiveKpiStripProps {
  data: FinanceOverview | null | undefined;
  slug: string;
  legalEntityId?: string | undefined;
  /** Fail-closed tenancy guard: must be true only when org.get matches route slug. */
  orgMatchesSlug: boolean;
  /** Explicit org book currency (ISO 4217). Falls back to OrgCurrencyContext when omitted. */
  bookCurrency?: string | undefined;
  activeRegime?: InternationalAccountingRegime | null | undefined;
}

function buildDeterministicBrief(
  snapshot: ExecutiveKpiSnapshot,
  t: ReturnType<typeof useTranslations<'financeOverview.executiveKpi'>>,
  f: ReturnType<typeof useFormat>,
  currency: string,
): string {
  const parts: string[] = [];

  if (snapshot.runway.status === 'burning' && snapshot.runway.months !== null && snapshot.netBurn.averageMonthlyBurn !== null) {
    parts.push(
      t('summary.runwayBurning', {
        months: f.decimal(snapshot.runway.months, 1),
        burn: f.money(snapshot.netBurn.averageMonthlyBurn, currency),
        periods: String(snapshot.runway.spanPeriods),
      }),
    );
  } else if (snapshot.runway.status === 'cash_positive' && snapshot.netBurn.averageMonthlyNetFlow !== null) {
    parts.push(
      snapshot.runway.tone === 'warning'
        ? t('summary.runwayPositiveLowCash', {
            cash: f.money(snapshot.runway.cashBalance, currency),
            periods: String(snapshot.runway.spanPeriods),
          })
        : snapshot.netBurn.status === 'break_even'
          ? t('summary.runwayBreakEven', {
              periods: String(snapshot.runway.spanPeriods),
            })
          : t('summary.runwayPositive', {
              flow: f.money(snapshot.netBurn.averageMonthlyNetFlow, currency),
              periods: String(snapshot.runway.spanPeriods),
            }),
    );
  } else {
    parts.push(t('summary.runwaySparse'));
  }

  if (snapshot.profitMargin.marginPct !== null) {
    if (snapshot.profitMargin.momDeltaPp !== null && snapshot.profitMargin.momDirection !== null) {
      const signedDelta =
        snapshot.profitMargin.momDirection === 'up'
          ? `+${f.decimal(snapshot.profitMargin.momDeltaPp, 1)}`
          : snapshot.profitMargin.momDirection === 'down'
            ? `-${f.decimal(snapshot.profitMargin.momDeltaPp.replace(/^-/, ''), 1)}`
            : f.decimal(snapshot.profitMargin.momDeltaPp, 1);
      parts.push(
        t('summary.marginWithDelta', {
          margin: f.decimal(snapshot.profitMargin.marginPct, 1),
          delta: signedDelta,
        }),
      );
    } else {
      parts.push(
        t('summary.marginOnly', {
          margin: f.decimal(snapshot.profitMargin.marginPct, 1),
        }),
      );
    }
  } else {
    parts.push(t('summary.marginUnavailable'));
  }

  if (snapshot.quickLiquidity.ratio !== null) {
    parts.push(
      t('summary.liquidityRatio', {
        ratio: f.decimal(snapshot.quickLiquidity.ratio, 2),
      }),
    );
  } else if (snapshot.quickLiquidity.status === 'no_payables') {
    parts.push(t('summary.liquidityNoPayables'));
  } else {
    parts.push(t('summary.liquidityUnavailable'));
  }

  return parts.join(' ');
}

export function ExecutiveKpiStrip({
  data,
  slug,
  legalEntityId,
  orgMatchesSlug,
  bookCurrency: bookCurrencyProp,
  activeRegime,
}: ExecutiveKpiStripProps) {
  const t = useTranslations('financeOverview.executiveKpi');
  const f = useFormat();
  const contextCurrency = useOrgCurrency();
  const headingId = useId();

  const [windowMonths, setWindowMonths] = useState<ExecutiveKpiWindowMonths>(6);
  const [exportedFilename, setExportedFilename] = useState<string | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId }));
  const periodKey = data ? `${data.from}:${data.to}` : '';
  const [seenPeriodKey, setSeenPeriodKey] = useState(periodKey);

  // Synchronous render-time reset on [slug, legalEntityId] change so no stale state flashes across tenant/entity switches.
  if (seenScope.slug !== slug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug, legalEntityId });
    setSeenPeriodKey(periodKey);
    setWindowMonths(6);
    setExportedFilename(null);
  } else if (seenPeriodKey !== periodKey) {
    setSeenPeriodKey(periodKey);
    setExportedFilename(null);
  }

  const resolvedCurrency = orgMatchesSlug
    ? normalizeExecutiveCurrency(bookCurrencyProp ?? contextCurrency)
    : 'VND';

  const snapshot = useMemo(
    () =>
      orgMatchesSlug && data && !data.empty
        ? computeExecutiveKpis(data, { currency: resolvedCurrency, windowMonths })
        : null,
    [orgMatchesSlug, data, resolvedCurrency, windowMonths],
  );

  // Fail closed when org slug does not match or overview data is empty/missing.
  if (!orgMatchesSlug || !data || data.empty || !snapshot) {
    return null;
  }

  const runwayDisplay =
    snapshot.runway.status === 'burning'
      ? t('runway.monthsValue', { months: f.decimal(snapshot.runway.months, 1) })
      : snapshot.runway.status === 'cash_positive'
        ? snapshot.runway.tone === 'warning'
          ? t('runway.cashDepleted')
          : t('runway.cashPositive')
        : DASH_FALLBACK;

  const runwayCashDisplay = f.money(snapshot.runway.cashBalance, resolvedCurrency);
  const runwayStatusText =
    snapshot.runway.status === 'burning'
      ? snapshot.runway.tone === 'critical'
        ? t('runway.status.critical', { cash: runwayCashDisplay })
        : snapshot.runway.tone === 'warning'
          ? t('runway.status.warning', { cash: runwayCashDisplay })
          : t('runway.status.healthy', { cash: runwayCashDisplay })
      : snapshot.runway.status === 'cash_positive'
        ? snapshot.runway.tone === 'warning'
          ? t('runway.status.positiveLowCash', { cash: runwayCashDisplay })
          : t('runway.status.positive', {
              periods: String(snapshot.runway.spanPeriods),
            })
        : t('runway.status.insufficientHistory', {
            active: String(snapshot.runway.activePeriods),
          });

  const netBurnDisplay =
    snapshot.netBurn.status === 'insufficient_history' || snapshot.netBurn.averageMonthlyNetFlow === null
      ? DASH_FALLBACK
      : snapshot.netBurn.status === 'burning' && snapshot.netBurn.averageMonthlyBurn !== null
        ? t('netBurn.burnValue', {
            amount: f.money(snapshot.netBurn.averageMonthlyBurn, resolvedCurrency),
          })
        : snapshot.netBurn.status === 'generating'
          ? t('netBurn.generateValue', {
              amount: f.money(snapshot.netBurn.averageMonthlyNetFlow, resolvedCurrency),
            })
          : t('netBurn.breakEvenValue', {
              amount: f.money(snapshot.netBurn.averageMonthlyNetFlow, resolvedCurrency),
            });

  const netBurnToneClass =
    snapshot.netBurn.status === 'burning'
      ? 'text-destructive'
      : snapshot.netBurn.status === 'generating'
        ? 'text-success'
        : snapshot.netBurn.status === 'break_even'
          ? 'text-foreground'
          : 'text-muted-foreground';

  const netBurnStatusText =
    snapshot.netBurn.status === 'insufficient_history'
      ? t('netBurn.status.insufficientHistory')
      : snapshot.netBurn.status === 'burning'
        ? t('netBurn.status.burning', { periods: String(snapshot.netBurn.spanPeriods) })
        : snapshot.netBurn.status === 'generating'
          ? t('netBurn.status.generating', { periods: String(snapshot.netBurn.spanPeriods) })
          : t('netBurn.status.break_even', { periods: String(snapshot.netBurn.spanPeriods) });

  const marginDisplay =
    snapshot.profitMargin.marginPct !== null
      ? t('profitMargin.percentValue', { percent: f.decimal(snapshot.profitMargin.marginPct, 1) })
      : DASH_FALLBACK;

  const marginDeltaDisplay =
    snapshot.profitMargin.momDeltaPp !== null && snapshot.profitMargin.momDirection !== null
      ? snapshot.profitMargin.momDirection === 'up'
        ? t('profitMargin.deltaUp', { pp: f.decimal(snapshot.profitMargin.momDeltaPp, 1) })
        : snapshot.profitMargin.momDirection === 'down'
          ? t('profitMargin.deltaDown', {
              pp: f.decimal(snapshot.profitMargin.momDeltaPp.replace(/^-/, ''), 1),
            })
          : t('profitMargin.deltaFlat', { pp: f.decimal(snapshot.profitMargin.momDeltaPp, 1) })
      : null;

  const marginDeltaToneClass =
    snapshot.profitMargin.momDirection === 'up'
      ? 'text-success'
      : snapshot.profitMargin.momDirection === 'down'
        ? 'text-destructive'
        : 'text-subtle-foreground';

  const marginStatusText =
    snapshot.profitMargin.marginPct === null
      ? t('profitMargin.status.noRevenue')
      : marginDeltaDisplay ?? t('profitMargin.status.noPriorRevenue');

  const liquidityDisplay =
    snapshot.quickLiquidity.ratio !== null
      ? t('quickLiquidity.ratioValue', { ratio: f.decimal(snapshot.quickLiquidity.ratio, 2) })
      : DASH_FALLBACK;

  const liquidityAssetsDisplay = f.money(snapshot.quickLiquidity.quickAssets, resolvedCurrency);
  const liquidityPayablesDisplay = f.money(snapshot.quickLiquidity.payables, resolvedCurrency);
  const liquidityStatusText =
    snapshot.quickLiquidity.status === 'no_payables'
      ? t('quickLiquidity.status.no_payables')
      : snapshot.quickLiquidity.status === 'negative_payables'
        ? t('quickLiquidity.status.negative_payables')
        : snapshot.quickLiquidity.status === 'healthy'
          ? t('quickLiquidity.status.healthy', {
              assets: liquidityAssetsDisplay,
              payables: liquidityPayablesDisplay,
            })
          : snapshot.quickLiquidity.status === 'adequate'
            ? t('quickLiquidity.status.adequate', {
                assets: liquidityAssetsDisplay,
                payables: liquidityPayablesDisplay,
              })
            : snapshot.quickLiquidity.status === 'tight'
              ? t('quickLiquidity.status.tight', {
                  assets: liquidityAssetsDisplay,
                  payables: liquidityPayablesDisplay,
                })
              : t('quickLiquidity.status.critical', {
                  assets: liquidityAssetsDisplay,
                  payables: liquidityPayablesDisplay,
                });

  const briefText = buildDeterministicBrief(snapshot, t, f, resolvedCurrency);
  const windowLabel = t(`window.m${windowMonths}`);
  const exportButtonLabel = t('export.button');
  // WCAG 2.5.3: aria-label starts verbatim with the visible button text in both EN and VI.
  const exportButtonAriaLabel = `${exportButtonLabel} (${resolvedCurrency}, ${windowLabel})`;

  const handleWindowChange = (next: ExecutiveKpiWindowMonths) => {
    setWindowMonths(next);
    setExportedFilename(null);
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug || !data || data.empty) return;
    const csvDisplay: ExecutiveKpiCsvRowDisplay = {
      runwayValue: runwayDisplay,
      runwayStatus: runwayStatusText,
      netBurnValue: netBurnDisplay,
      netBurnStatus: netBurnStatusText,
      profitMarginValue: marginDisplay,
      profitMarginStatus: marginStatusText,
      profitMarginDeltaValue: marginDeltaDisplay ?? DASH_FALLBACK,
      profitMarginDeltaStatus:
        snapshot.profitMargin.momDeltaPp !== null &&
        snapshot.profitMargin.previousMonth &&
        snapshot.profitMargin.latestMonth
          ? `${snapshot.profitMargin.previousMonth} -> ${snapshot.profitMargin.latestMonth}`
          : snapshot.profitMargin.marginPct === null
            ? t('profitMargin.status.noRevenue')
            : t('profitMargin.status.noPriorRevenue'),
      quickLiquidityValue: liquidityDisplay,
      quickLiquidityStatus: liquidityStatusText,
      cashBalanceDisplay: f.money(snapshot.quickLiquidity.cashBalance, resolvedCurrency),
      receivablesDisplay: f.money(snapshot.quickLiquidity.receivables, resolvedCurrency),
      payablesDisplay: f.money(snapshot.quickLiquidity.payables, resolvedCurrency),
      latestRevenueDisplay: f.money(snapshot.profitMargin.latestRevenue, resolvedCurrency),
      latestProfitDisplay: f.money(snapshot.profitMargin.latestProfit, resolvedCurrency),
    };
    const csvLabels: ExecutiveKpiCsvLabels = {
      headers: {
        periodFrom: t('csv.headers.periodFrom'),
        periodTo: t('csv.headers.periodTo'),
        trailingWindow: t('csv.headers.trailingWindow'),
        currency: t('csv.headers.currency'),
        metric: t('csv.headers.metric'),
        numericValue: t('csv.headers.numericValue'),
        unit: t('csv.headers.unit'),
        displayValue: t('csv.headers.displayValue'),
        status: t('csv.headers.status'),
        formula: t('csv.headers.formula'),
      },
      trailingWindowLabel:
        snapshot.excludedPartialMonth !== null
          ? t('csv.trailingWindowWithExcluded', {
              span: String(snapshot.runway.spanPeriods),
              active: String(snapshot.runway.activePeriods),
              excluded: snapshot.excludedPartialMonth,
            })
          : t('csv.trailingWindowValue', {
              span: String(snapshot.runway.spanPeriods),
              active: String(snapshot.runway.activePeriods),
            }),
      units: {
        months: t('csv.units.months'),
        currencyPerMonth: t('csv.units.currencyPerMonth', { currency: resolvedCurrency }),
        percent: '%',
        percentagePoints: 'pp',
        ratio: 'x',
        currency: resolvedCurrency,
      },
      metrics: {
        runway: t('runway.label'),
        netBurn: t('netBurn.label'),
        profitMargin: t('profitMargin.label'),
        profitMarginDelta: t('csv.metrics.profitMarginDelta'),
        quickLiquidity: t('quickLiquidity.label'),
        cashBalance: t('csv.metrics.cashBalance'),
        receivables: t('csv.metrics.receivables'),
        payables: t('csv.metrics.payables'),
        latestRevenue: t('csv.metrics.latestRevenue'),
        latestProfit: t('csv.metrics.latestProfit'),
        caveatUnmapped: t('csv.metrics.caveatUnmapped'),
        caveatMixedCharts: t('csv.metrics.caveatMixedCharts'),
      },
      formulas: {
        runway: t('runway.formulaInfo'),
        netBurn: t('netBurn.formulaInfo'),
        profitMargin: t('profitMargin.formulaInfo'),
        profitMarginDelta: t('csv.formulas.profitMarginDelta'),
        quickLiquidity: t('quickLiquidity.formulaInfo'),
        cashBalance: t('csv.formulas.cashBalance'),
        receivables: t('csv.formulas.receivables'),
        payables: t('csv.formulas.payables'),
        latestRevenue: snapshot.profitMargin.latestMonth
          ? t('csv.formulas.latestRevenueMonth', { month: snapshot.profitMargin.latestMonth })
          : t('csv.formulas.latestRevenue'),
        latestProfit: snapshot.profitMargin.latestMonth
          ? t('csv.formulas.latestProfitMonth', { month: snapshot.profitMargin.latestMonth })
          : t('csv.formulas.latestProfit'),
      },
      supportingStatus: t('csv.supportingStatus'),
      caveatUnmappedNote: t('csv.caveatUnmappedNote', { count: String(snapshot.unmappedCount) }),
      caveatMixedChartsNote: t('csv.caveatMixedChartsNote'),
    };
    const csv = buildExecutiveKpiSnapshotCsv(snapshot, csvDisplay, csvLabels);
    const filename = executiveKpiCsvFilename({
      orgSlug: slug,
      from: snapshot.from,
      to: snapshot.to,
      windowMonths: snapshot.windowMonths,
    });
    if (downloadExecutiveKpiCsv(filename, csv)) {
      setExportedFilename(filename);
    }
  };

  return (
    <section
      aria-labelledby={headingId}
      className="accounting-panel-reveal mt-4 space-y-3"
      data-testid="executive-kpi-strip"
      data-currency={resolvedCurrency}
      data-window-months={windowMonths}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} className="text-sm font-semibold text-foreground">
              {t('title')}
            </h2>
            <Badge
              variant="outline"
              className="accounting-status-badge font-mono text-xs"
              data-testid="executive-kpi-currency-badge"
            >
              {resolvedCurrency}
            </Badge>
            {activeRegime ? (
              <Badge
                variant="secondary"
                className="accounting-status-badge font-mono text-xs"
                data-testid="executive-kpi-regime-badge"
              >
                {ACCOUNTING_STANDARD_META[activeRegime].shortLabel}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t('window.groupLabel')}
            className="inline-flex items-center rounded-lg border border-border bg-muted/40 p-0.5"
            data-testid="executive-kpi-window-group"
          >
            {EXECUTIVE_KPI_WINDOWS.map((w) => {
              const selected = windowMonths === w;
              return (
                <Button
                  key={w}
                  type="button"
                  size="sm"
                  variant={selected ? 'default' : 'ghost'}
                  aria-pressed={selected}
                  className="min-h-11 px-3 text-xs md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => handleWindowChange(w)}
                  data-testid={`executive-kpi-window-${w}`}
                >
                  {t(`window.m${w}`)}
                </Button>
              );
            })}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={exportButtonAriaLabel}
            className="min-h-11 gap-1.5 px-3 text-xs md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={handleExportCsv}
            data-testid="executive-kpi-export-csv"
          >
            <ProjectIcon name="download" className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{exportButtonLabel}</span>
          </Button>
        </div>
      </div>

      <p
        role="status"
        aria-live="polite"
        data-testid="executive-kpi-export-status"
        className={exportedFilename ? 'text-xs text-success' : 'sr-only'}
      >
        {exportedFilename ? t('export.done', { filename: exportedFilename }) : ''}
      </p>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="executive-kpi-cards">
        {/* 1. Cash Runway */}
        <Card className="accounting-card-hover flex h-full flex-col justify-between gap-1.5 p-4" data-testid="executive-kpi-card-runway">
          <div className="flex items-start justify-between gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{t('runway.label')}</span>
            <InfoPopover label={t('runway.infoLabel')} title={t('runway.label')}>
              <p>{t('runway.formulaInfo')}</p>
            </InfoPopover>
          </div>
          <p
            className={cn(
              'text-xl font-semibold tabular-nums whitespace-nowrap',
              RUNWAY_TONE_CLASS[snapshot.runway.tone],
            )}
            data-testid="executive-kpi-value-runway"
          >
            {runwayDisplay}
          </p>
          <p className="text-xs text-subtle-foreground" data-testid="executive-kpi-status-runway">
            {runwayStatusText}
          </p>
        </Card>

        {/* 2. Trailing Average Monthly Net Burn / Cash Generation */}
        <Card className="accounting-card-hover flex h-full flex-col justify-between gap-1.5 p-4" data-testid="executive-kpi-card-net-burn">
          <div className="flex items-start justify-between gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{t('netBurn.label')}</span>
            <InfoPopover label={t('netBurn.infoLabel')} title={t('netBurn.label')}>
              <p>{t('netBurn.formulaInfo')}</p>
            </InfoPopover>
          </div>
          <p
            className={cn('text-xl font-semibold tabular-nums whitespace-nowrap', netBurnToneClass)}
            data-testid="executive-kpi-value-net-burn"
          >
            {snapshot.netBurn.status === 'insufficient_history' ? (
              DASH_FALLBACK
            ) : (
              <MoneyText>{netBurnDisplay}</MoneyText>
            )}
          </p>
          <p className="text-xs text-subtle-foreground" data-testid="executive-kpi-status-net-burn">
            {netBurnStatusText}
          </p>
        </Card>

        {/* 3. Pre-Tax Profit Margin (%) + MoM Delta (pp) */}
        <Card className="accounting-card-hover flex h-full flex-col justify-between gap-1.5 p-4" data-testid="executive-kpi-card-profit-margin">
          <div className="flex items-start justify-between gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{t('profitMargin.label')}</span>
            <InfoPopover label={t('profitMargin.infoLabel')} title={t('profitMargin.label')}>
              <p>{t('profitMargin.formulaInfo')}</p>
            </InfoPopover>
          </div>
          <p
            className={cn(
              'text-xl font-semibold tabular-nums whitespace-nowrap',
              snapshot.profitMargin.marginPct === null
                ? 'text-muted-foreground'
                : snapshot.profitMargin.marginPct.startsWith('-')
                  ? 'text-destructive'
                  : 'text-foreground',
            )}
            data-testid="executive-kpi-value-profit-margin"
          >
            {marginDisplay}
          </p>
          <p
            className={cn('text-xs tabular-nums', marginDeltaDisplay ? marginDeltaToneClass : 'text-subtle-foreground')}
            data-testid="executive-kpi-status-profit-margin"
          >
            {marginStatusText}
          </p>
        </Card>

        {/* 4. Quick Liquidity Coverage Ratio */}
        <Card className="accounting-card-hover flex h-full flex-col justify-between gap-1.5 p-4" data-testid="executive-kpi-card-quick-liquidity">
          <div className="flex items-start justify-between gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{t('quickLiquidity.label')}</span>
            <InfoPopover label={t('quickLiquidity.infoLabel')} title={t('quickLiquidity.label')}>
              <p>{t('quickLiquidity.formulaInfo')}</p>
            </InfoPopover>
          </div>
          <p
            className={cn(
              'text-xl font-semibold tabular-nums whitespace-nowrap',
              snapshot.quickLiquidity.ratio === null
                ? 'text-muted-foreground'
                : LIQUIDITY_TONE_CLASS[snapshot.quickLiquidity.tone],
            )}
            data-testid="executive-kpi-value-quick-liquidity"
          >
            {liquidityDisplay}
          </p>
          <p className="text-xs text-subtle-foreground" data-testid="executive-kpi-status-quick-liquidity">
            {liquidityStatusText}
          </p>
        </Card>
      </div>

      {/* Deterministic rule-based finance coworker executive brief (DESIGN.md 1.1: zero "Hoi Ly" chat controls, 100% AI-off). */}
      <ProposalSurface
        as="div"
        proposed={false}
        data-testid="executive-kpi-rule-brief"
      >
        <CoworkerAttribution
          coworker="finance"
          title={t('summary.title')}
          titleAs="h3"
          badgeLabel={t('summary.badge')}
          badgeVariant="secondary"
          source={t('summary.source')}
          tag="rule"
        />
        <p className="mt-2 text-sm leading-relaxed text-foreground" data-testid="executive-kpi-rule-brief-text">
          {briefText}
        </p>
      </ProposalSurface>
    </section>
  );
}
