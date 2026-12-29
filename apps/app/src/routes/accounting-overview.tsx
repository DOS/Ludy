// SPDX-License-Identifier: AGPL-3.0-only
// The Tổng quan of the Kế toán app (#2631), the first screen of the app: four cards (cash, profit before tax, receivables, payables) against the period before,
// a period picker, the last six months' results, the period's costs by account group, and one or two sentences from the finance coworker on what changed
// most. Every figure comes from the books (finance.overview); the sentence is read from the same figures by the model and hidden when there is no model, the
// AI budget is spent or its text was refused, so the cards and charts never wait for it.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useLocation, useParams } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  OVERVIEW_RANGES,
  isGlobalPack,
  isInternationalRegime,
  type AccountingBasis,
  type FinanceOverview,
  type InternationalAccountingRegime,
  type OverviewComparison,
  type OverviewFigure,
  type OverviewRange,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CollapsibleAlertBar } from '@ludy/ui/components/collapsible-alert-bar';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { BooksHealthCard } from '../components/books-health-card.tsx';
import { AccountingWorkbench } from '../components/accounting-workbench.tsx';
import { AskBooksPanel } from '../components/ask-books-card.tsx';
import { CashForecastCard } from '../components/cash-forecast-card.tsx';
import { CashVsAccrualBridgeCard } from '../components/cash-vs-accrual-bridge.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { FrequentReportsCard } from '../components/frequent-reports-card.tsx';
import { MonthCloseCard } from '../components/month-close-card.tsx';
import { YearEndCard } from '../components/year-end-card.tsx';
import { BadDebtProvisionCard } from '../components/bad-debt-provision-card.tsx';
import { GlobalFinanceSetupCard } from '../components/finance/global-finance-setup-card.tsx';
import { ExecutiveKpiStrip } from '../components/finance/executive-kpi-strip.tsx';
import { CfoFlashReportCard } from '../components/finance/cfo-flash-report-card.tsx';
import { ClosingDossierPdfCard } from '../components/finance/closing-dossier-pdf-card.tsx';
import { ReceiptCaptureCard } from '../components/finance/receipt-capture.tsx';
import { SimpleOwnerView } from '../components/finance/simple-owner-view.tsx';
import { PartnerRequestsPanel } from '../components/finance/partner-requests-panel.tsx';
import { WorkingCapitalWorkbench } from '../components/finance/working-capital-workbench.tsx';
import { LyAutopilotControlCenter } from '../components/finance/ly-autopilot-control-center.tsx';
import { MisaCatalogSyncPanel } from '../components/finance/misa-catalog-sync-panel.tsx';
import { VnComplianceFluxPanel } from '../components/finance/vn-compliance-flux-panel.tsx';
import { FxRevaluationCard } from '../components/fx-revaluation-card.tsx';
import { ExpenseVarianceCard } from './expense-variance-card.tsx';
import { UnusualEntriesCard } from './unusual-entries-card.tsx';
import { QuarterSummaryCard } from './quarter-summary-card.tsx';
import { CitEstimateCard } from './cit-estimate-card.tsx';
import { ReceivableReviewCard } from './receivable-review-card.tsx';
import { StaffAdvancesCard } from './staff-advances-card.tsx';
import { CashCountCard } from '../components/cash-count-card.tsx';
import { CardSkeleton, Empty, LoadError, PageCanvas, PageHeader } from '../components/ui.tsx';
import { GlobalFinanceInfoNote } from '../components/vn-only-guard.tsx';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { OVERVIEW_CARDS, OVERVIEW_TABS, chartBars, chartHasData, directionOf, monthNumber, percentSize, toneOf, type Direction, type OverviewCard, type OverviewTab } from '../lib/finance-overview.ts';
import { useUrlTab } from '../lib/finance-nav-prefs.ts';
import { useOverviewScreenView, type OverviewView } from '../lib/finance-owner-view.ts';

const TONE_CLASS = { good: 'text-success', bad: 'text-destructive', neutral: 'text-muted-foreground' } as const;
const ARROW: Record<Direction, string> = { up: '▲', down: '▼', flat: '■' };
const INTL_CARD_COA_HINT: Readonly<Partial<Record<OverviewCard, string>>> = {
  cash: '1000/1010',
  receivables: '1100',
  payables: '2000',
};
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
type MonthNum = (typeof MONTHS)[number];

function toMonthKey(month: number): `months.m${MonthNum}` {
  const safe = (month >= 1 && month <= 12 ? Math.trunc(month) : 12) as MonthNum;
  return `months.m${safe}`;
}

export function InternationalOverviewBanner({
  slug,
  regime,
  fiscalYearEndMonth,
  chartVersion,
}: {
  slug: string;
  regime: InternationalAccountingRegime;
  fiscalYearEndMonth: number;
  chartVersion: string;
}) {
  const t = useTranslations('financeOverview');
  const tg = useTranslations('globalBooks');
  const meta = ACCOUNTING_STANDARD_META[regime];
  return (
    <Card className="accounting-panel-reveal mb-6 p-4" data-testid="overview-intl-banner">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="accounting-status-badge" data-testid="overview-intl-standard-badge">
              {meta.displayLabel}
            </Badge>
            <span className="text-xs text-muted-foreground">
              {t('intl.metaSummary', {
                version: chartVersion,
                month: tg(toMonthKey(fiscalYearEndMonth)),
              })}
            </span>
          </div>
          <p className="text-sm font-medium text-foreground">{t('intl.bannerTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('intl.bannerSubtitle', { standard: meta.shortLabel })}</p>
          <div className="flex flex-wrap items-center gap-1.5 pt-1" data-testid="overview-intl-coa-hints">
            <span className="text-xs text-subtle-foreground">{t('intl.coaHintsLabel')}</span>
            <Badge variant="outline" className="font-mono text-xs">
              1000/1010 · {t('intl.coaCashBank')}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              1100 · {t('intl.coaAr')}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              2000 · {t('intl.coaAp')}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              4000 · {t('intl.coaRevenue')}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              5000 · {t('intl.coaCogs')}
            </Badge>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/$slug/ledger"
            params={{ slug }}
            search={{ report: 'statements' }}
            className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring')}
            data-testid="overview-intl-statements-link"
          >
            {t('intl.openStatements')}
          </Link>
          <Link
            to="/$slug/accounting/reports"
            params={{ slug }}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring')}
            data-testid="overview-intl-reports-link"
          >
            {t('intl.openReportsHub')}
          </Link>
          <Link
            to="/$slug/accounting/tax-calendar"
            params={{ slug }}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring')}
            data-testid="overview-intl-tax-calendar-link"
          >
            {t('intl.openFilingReminders')}
          </Link>
          <Link
            to="/$slug/settings/accounting"
            params={{ slug }}
            hash="books-regime"
            className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring')}
            data-testid="overview-intl-settings-link"
          >
            {t('intl.openSettings')}
          </Link>
        </div>
      </div>
    </Card>
  );
}

// What a card links to: the screen behind its figure.
function CardLink({ card, slug, label }: { card: OverviewCard; slug: string; label: string }) {
  if (card === 'cash') {
    return (
      <Link to="/$slug/bank" params={{ slug }} className="mt-auto inline-flex min-h-11 items-center rounded-sm text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11">
        {label}
      </Link>
    );
  }
  if (card === 'profit') {
    return (
      <Link to="/$slug/ledger" params={{ slug }} search={{ report: 'statements' }} className="mt-auto inline-flex min-h-11 items-center rounded-sm text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11">
        {label}
      </Link>
    );
  }
  if (card === 'receivables') {
    return (
      <Link to="/$slug/customers" params={{ slug }} className="mt-auto inline-flex min-h-11 items-center rounded-sm text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11">
        {label}
      </Link>
    );
  }
  return (
    <Link to="/$slug/vendors" params={{ slug }} className="mt-auto inline-flex min-h-11 items-center rounded-sm text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11">
      {label}
    </Link>
  );
}

export function FigureCard({
  card,
  figure,
  slug,
  comparison,
  isInternational = false,
  basis = 'accrual',
}: {
  card: OverviewCard;
  figure: OverviewFigure;
  slug: string;
  comparison: OverviewComparison;
  isInternational?: boolean | undefined;
  basis?: AccountingBasis | undefined;
}) {
  const t = useTranslations('financeOverview');
  const f = useFormat();
  const direction = directionOf(figure);
  const percent = percentSize(figure);
  const tone = TONE_CLASS[toneOf(card, direction)];
  const coaHint = isInternational ? INTL_CARD_COA_HINT[card] : undefined;
  const labelKey = card === 'profit' && basis === 'cash' ? 'profitCash' : card;
  // The change in words: the size in percent of the period it is compared with (named: the 30 days before, last month, last quarter, the same period last year), or the
  // amount when that period was 0.
  const against = t(`against.${comparison}`);
  const was = t(`was.${comparison}`);
  const change =
    direction === 'flat'
      ? t('change.flat', { against })
      : percent !== null
        ? t(`change.${direction}`, { percent: f.decimal(percent, 1), against })
        : t(`change.${direction}New`, { amount: f.money(figure.change.replace(/^-/, '')), was });
  return (
    <Card className="flex h-full flex-col gap-1.5 p-4 accounting-card-hover" data-testid={`overview-card-${card}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-muted-foreground">{t(`cards.${labelKey}.label`)}</span>
        {coaHint && (
          <Badge variant="outline" className="accounting-status-badge shrink-0 font-mono text-xs" data-testid={`overview-card-coa-${card}`}>
            {coaHint}
          </Badge>
        )}
      </div>
      <span className="text-2xl font-semibold tabular-nums whitespace-nowrap text-foreground">{f.money(figure.amount)}</span>
      <span className={cn('text-xs tabular-nums', tone)}>
        <span aria-hidden="true">{ARROW[direction]} </span>
        {change}
      </span>
      <span className="text-xs text-subtle-foreground">{t('before', { label: t(`wasCap.${comparison}`), amount: f.money(figure.previous) })}</span>
      <CardLink card={card} slug={slug} label={t(`cards.${labelKey}.open`)} />
    </Card>
  );
}

// A new org: every card is 0, so the screen points at the first steps instead of empty charts.
function FirstSteps({ slug }: { slug: string }) {
  const t = useTranslations('financeOverview');
  return (
    <Empty
      title={t('empty.title')}
      hint={t('empty.hint')}
      action={
        <div className="flex flex-wrap justify-center gap-2">
          <Link to="/$slug/inbox" params={{ slug }} className={cn(buttonVariants(), 'min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring')}>
            {t('empty.upload')}
          </Link>
          <Link to="/$slug/bank" params={{ slug }} className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring')}>
            {t('empty.statement')}
          </Link>
        </div>
      }
    />
  );
}

// Revenue and costs as two bars a month; the profit under each month. The figures are also in a table for a screen reader.
function ResultsChart({ months }: { months: FinanceOverview['months'] }) {
  const t = useTranslations('financeOverview');
  const f = useFormat();
  const bars = chartBars(months);
  return (
    <section aria-labelledby="overview-results" className="mt-8">
      <h2 id="overview-results" className="text-sm font-semibold">
        {t('results.title')}
      </h2>
      <p className="mt-1 text-xs text-subtle-foreground">{t('results.subtitle')}</p>
      <Card className="mt-3 p-4">
        {chartHasData(months) ? (
          <>
            <div className="mb-3 flex gap-4 text-xs text-muted-foreground" aria-hidden="true">
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-sm bg-primary" />
                {t('results.revenue')}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-sm bg-muted-foreground/40" />
                {t('results.costs')}
              </span>
              {bars.some((bar) => bar.revenueNegative || bar.costsNegative) && (
                <span className="flex items-center gap-1.5">
                  <span className="size-2.5 rounded-sm bg-destructive" />
                  {t('results.negative')}
                </span>
              )}
            </div>
            <div className="grid grid-cols-6 gap-2" aria-hidden="true">
              {bars.map((bar, i) => (
                <div key={bar.month} className="flex flex-col items-center gap-1.5">
                  <div className="flex h-32 w-full items-end justify-center gap-1">
                    <div className={cn('w-1/3 rounded-t-sm', bar.revenueNegative ? 'bg-destructive' : 'bg-primary')} style={{ height: `${bar.revenue}%` }} />
                    <div className={cn('w-1/3 rounded-t-sm', bar.costsNegative ? 'bg-destructive/60' : 'bg-muted-foreground/40')} style={{ height: `${bar.costs}%` }} />
                  </div>
                  <span className="text-xs text-muted-foreground">{t('results.month', { month: String(monthNumber(bar.month)) })}</span>
                  <span className={cn('text-xs tabular-nums whitespace-nowrap', bar.profitNegative ? 'text-destructive' : 'text-foreground')}>{f.money(months[i]?.profit ?? '0')}</span>
                </div>
              ))}
            </div>
            <div className="sr-only">
              <Table container={{ className: 'overflow-visible' }}>
                <caption>{t('results.title')}</caption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('results.monthHead')}</TableHead>
                    <TableHead scope="col">{t('results.revenue')}</TableHead>
                    <TableHead scope="col">{t('results.costs')}</TableHead>
                    <TableHead scope="col">{t('results.profit')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {months.map((m) => (
                    <TableRow key={m.month}>
                      <TableHead scope="row">{t('results.month', { month: String(monthNumber(m.month)) })}</TableHead>
                      <TableCell>{f.money(m.revenue)}</TableCell>
                      <TableCell>{f.money(m.costs)}</TableCell>
                      <TableCell>{f.money(m.profit)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{t('results.none')}</p>
        )}
      </Card>
    </section>
  );
}

function ExpenseMix({ expenses }: { expenses: FinanceOverview['expenses'] }) {
  const t = useTranslations('financeOverview');
  const f = useFormat();
  const shown = expenses.filter((e) => !/^-?0(\.0*)?$/.test(e.amount) && !e.amount.startsWith('-'));
  return (
    <section aria-labelledby="overview-expenses" className="mt-8">
      <h2 id="overview-expenses" className="text-sm font-semibold">
        {t('expenses.title')}
      </h2>
      <p className="mt-1 text-xs text-subtle-foreground">{t('expenses.subtitle')}</p>
      <Card className="mt-3 p-4">
        {shown.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('expenses.none')}</p>
        ) : (
          <ul className="space-y-3">
            {shown.map((e) => (
              <li key={e.group}>
                <div className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="text-foreground">{t(`expenses.groups.${e.group}`)}</span>
                  <span className="tabular-nums whitespace-nowrap text-muted-foreground">
                    {f.money(e.amount)} <span className="text-xs">({f.decimal(e.percent, 1)}%)</span>
                  </span>
                </div>
                <div className="mt-1 h-2 rounded-full bg-muted" aria-hidden="true">
                  <div className="h-2 rounded-full bg-primary" style={{ width: `${Math.min(100, Number(e.percent))}%` }} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </section>
  );
}

// The coworker's sentence: nothing at all unless it came back used, so with AI off the screen has no gap and no notice.
// `version` is when the figures on screen were read: the sentence is asked again whenever they are, so it never sits beside figures it was not written from
// (the server keeps a sentence by its figures, so asking again over unchanged figures costs no model call).
function Explanation({ input, ready, version }: { input: { range: OverviewRange; legalEntityId?: string }; ready: boolean; version: number }) {
  const t = useTranslations('financeOverview');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeOverview.explain.queryOptions({ input: { ...input, lang } });
  const explain = useQuery({ ...base, queryKey: [...base.queryKey, version], enabled: ready, staleTime: Infinity, retry: false });
  if (explain.data?.ai !== 'used' || !explain.data.text) return null;
  return (
    <Card className="accounting-panel-reveal mt-6 p-4" data-testid="overview-explanation">
      <p className="text-xs font-medium text-muted-foreground">{t('explain.title')}</p>
      <p className="mt-1 text-sm text-foreground">{explain.data.text}</p>
      <p className="mt-2 text-xs text-subtle-foreground">{t('explain.note')}</p>
    </Card>
  );
}

export function OverviewCards({
  data,
  slug,
  isInternational = false,
  basis = 'accrual',
}: {
  data: FinanceOverview;
  slug: string;
  isInternational?: boolean | undefined;
  basis?: AccountingBasis | undefined;
}) {
  const t = useTranslations('financeOverview');
  if (data.empty) return null;
  return (
    <>
      <StatStrip columns={4}>
        {OVERVIEW_CARDS.map((card) => (
          <FigureCard
            key={card}
            card={card}
            figure={data[card]}
            slug={slug}
            comparison={data.comparison}
            isInternational={isInternational}
            basis={data.basis ?? basis}
          />
        ))}
      </StatStrip>
      {data.unmapped > 0 && (
        <CollapsibleAlertBar
          tone="warning"
          count={data.unmapped}
          title={t('unmappedTitle')}
          defaultOpen
          className="accounting-panel-reveal mt-3"
        >
          <p>{t('unmapped', { count: data.unmapped })}</p>
        </CollapsibleAlertBar>
      )}
      {data.mixedCharts === true && (
        <CollapsibleAlertBar
          tone="warning"
          title={t('mixedChartsTitle')}
          defaultOpen
          role="status"
          className="accounting-panel-reveal mt-3"
          data-testid="overview-mixed-charts"
        >
          <p>{t('mixedCharts')}</p>
        </CollapsibleAlertBar>
      )}
    </>
  );
}

// Simple for an owner, Accountant for the full screen (#13865).
function ViewToggle({ value, disabled, onChange }: { value: OverviewView; disabled: boolean; onChange: (next: OverviewView) => void }) {
  const t = useTranslations('financeOverview.view');
  return (
    <SegmentedControl value={value} disabled={disabled} onValueChange={onChange} size="sm" className="pointer-coarse:h-auto" aria-label={t('label')} data-testid="overview-view-toggle">
      <SegmentedControlItem value="simple" className="pointer-coarse:min-h-11" data-testid="overview-view-simple">
        {t('simple')}
      </SegmentedControlItem>
      <SegmentedControlItem value="detailed" className="pointer-coarse:min-h-11" data-testid="overview-view-detailed">
        {t('detailed')}
      </SegmentedControlItem>
    </SegmentedControl>
  );
}

function RangePicker({ value, onChange }: { value: OverviewRange; onChange: (next: OverviewRange) => void }) {
  const t = useTranslations('financeOverview');
  return (
    <label className="flex items-center gap-2 text-xs text-subtle-foreground">
      <span className="whitespace-nowrap">{t('range.label')}</span>
      <NativeSelect className="w-auto min-w-44 min-h-11 text-xs md:min-h-8 pointer-coarse:[&_select]:min-h-11" value={value} onChange={(e) => onChange(e.target.value as OverviewRange)}>
        {OVERVIEW_RANGES.map((r) => (
          <NativeSelectOption key={r} value={r}>
            {t(`range.${r}`)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </label>
  );
}

export function AccountingOverviewPage() {
  const t = useTranslations('financeOverview');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();
  const chosenKind = (entity.entities.find((e) => e.id === entity.legalEntityId) ?? (entity.entities.length === 1 ? entity.entities[0] : undefined))?.kind;
  const [rangeChoice, setRangeChoice] = useState<OverviewRange | null>(null);
  const [basis, setBasis] = useState<AccountingBasis>('accrual');
  const location = useLocation();
  const [activeTab, setActiveTab] = useUrlTab(OVERVIEW_TABS, 'overview', 'tab', location);
  useEffect(() => {
    setBasis('accrual');
  }, [slug, entity.legalEntityId]);
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug) && org.data?.slug === slug;
  const me = useQuery({ ...orpc.me.get.queryOptions(), staleTime: 60_000 });
  const [view, chooseView] = useOverviewScreenView({ orgId: orgMatchesSlug ? org.data?.orgId : undefined, userId: me.data?.userId }, activeTab, 'overview', setActiveTab);
  // The choice is kept per org and user, so the toggle waits for both.
  const viewReady = orgMatchesSlug && me.data !== undefined;
  // Money in and out exist for a calendar period only, so the simple view starts on this month.
  const range = rangeChoice ?? (view === 'simple' ? 'this_month' : 'last_30_days');
  const input = { range, basis: view === 'simple' ? 'accrual' as const : basis, ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}) };
  const live = useStreamLive();
  const orgCurrency = useOrgCurrency();
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const bookCurrency = orgMatchesSlug
    ? normalizeOrgCurrency(org.data?.baseCurrency ?? orgCurrency)
    : 'VND';
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {},
    }),
    enabled: isGlobalOrg && entity.ready,
  });
  const activeIntlRegime: InternationalAccountingRegime | null =
    isGlobalOrg && booksEffective.data && isInternationalRegime(booksEffective.data.regime)
      ? booksEffective.data.regime
      : null;
  const isInternational = activeIntlRegime !== null;
  const overview = useQuery({ ...orpc.financeOverview.get.queryOptions({ input }), enabled: entity.ready, refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS) });
  const data = overview.data;

  // Who may add documents to intake: the same roles as the intake screen, hidden until the role is known.
  const role = orgMatchesSlug ? org.data?.role : undefined;
  const receiptCapture = entity.ready && (role === 'owner' || role === 'admin' || role === 'member') && (
    <ReceiptCaptureCard key={`${slug}:${entity.legalEntityId ?? 'default'}`} slug={slug} legalEntityId={entity.legalEntityId} />
  );

  if (view === 'simple') {
    return (
      <PageCanvas>
        <PageHeader
          title={t('title')}
          subtitle={t('simple.subtitle')}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <ViewToggle value={view} disabled={!viewReady} onChange={chooseView} />
              <RangePicker value={range} onChange={setRangeChoice} />
            </div>
          }
        />
        {overview.isError && <LoadError error={overview.error} refetch={overview.refetch} isFetching={overview.isFetching} />}
        {!data && !overview.isError && (
          <div aria-busy="true" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="simple-owner-skeleton">
            {[0, 1, 2, 3, 4].map((i) => (
              <CardSkeleton key={i} className="min-h-32" />
            ))}
          </div>
        )}
        {data && (data.empty ? <FirstSteps slug={slug} /> : <SimpleOwnerView data={data} slug={slug} legalEntityId={entity.legalEntityId} />)}
        {receiptCapture}
      </PageCanvas>
    );
  }

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <ViewToggle value={view} disabled={!viewReady} onChange={chooseView} />
            <SegmentedControl
              value={basis}
              onValueChange={setBasis}
              size="sm"
              className="pointer-coarse:h-auto"
              aria-label={t('basis.label')}
              data-testid="overview-basis-toggle"
            >
              <SegmentedControlItem
                value="accrual"
                className="pointer-coarse:min-h-11"
                data-testid="overview-basis-accrual"
              >
                {t('basis.accrual')}
              </SegmentedControlItem>
              <SegmentedControlItem
                value="cash"
                className="pointer-coarse:min-h-11"
                data-testid="overview-basis-cash"
              >
                {t('basis.cash')}
              </SegmentedControlItem>
            </SegmentedControl>
            <RangePicker value={range} onChange={setRangeChoice} />
          </div>
        }
      />
      {receiptCapture}
      <BooksHealthCard slug={slug} isGlobalPack={isGlobalOrg} />
      {isGlobalOrg && !activeIntlRegime && <GlobalFinanceInfoNote className="mb-4" />}
      {activeIntlRegime && booksEffective.data && (
        <InternationalOverviewBanner
          slug={slug}
          regime={activeIntlRegime}
          fiscalYearEndMonth={booksEffective.data.fiscalYearEndMonth}
          chartVersion={booksEffective.data.version}
        />
      )}
      {isGlobalOrg && (
        <GlobalFinanceSetupCard
          key={`global-finance-setup:${slug}:${entity.legalEntityId ?? 'default'}`}
          isGlobalOrg={isGlobalOrg}
          role={org.data?.role}
          slug={slug}
          countryCode={org.data?.countryCode}
          legalEntityId={entity.legalEntityId}
          entityKind={chosenKind}
          hasOtherEntities={entity.entities.length > 1}
          ready={entity.ready}
        />
      )}
      <AccountingWorkbench slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} isGlobalPack={isGlobalOrg} />
      <PartnerRequestsPanel slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} role={org.data?.role} />
      {overview.isError && <LoadError error={overview.error} refetch={overview.refetch} isFetching={overview.isFetching} />}
      <p
        role="status"
        aria-live="polite"
        data-testid="accounting-overview-live-status"
        className={data ? 'mb-3 text-xs text-subtle-foreground' : 'sr-only'}
      >
        {data ? t('period', { from: f.date(data.from), to: f.date(data.to), previousFrom: f.date(data.previousFrom), previousTo: f.date(data.previousTo) }) : ''}
      </p>
      {!data && !overview.isError && (
        <div aria-busy="true" className="accounting-shimmer space-y-3" data-testid="accounting-overview-skeleton">
          <Skeleton className="h-4 w-72 max-w-full" />
          <StatStrip columns={4}>
            {OVERVIEW_CARDS.map((card) => (
              <CardSkeleton key={card} className="min-h-[156px]" />
            ))}
          </StatStrip>
        </div>
      )}
      {data && (
        <>
          {/* With no ledger data the next steps stand alone: four cards of 0 and "no change" say nothing (#3602). */}
          <OverviewCards data={data} slug={slug} isInternational={isInternational} basis={basis} />
          <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as OverviewTab)} className="mt-2">
            <div className="-mb-1 overflow-x-auto pb-1">
              <TabsList variant="line" className="w-max min-w-full justify-start border-b border-border">
                <TabsTrigger value="overview" className="flex-none min-h-11 px-3 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" data-testid="overview-tab-overview">
                  {t('tabs.overview')}
                </TabsTrigger>
                <TabsTrigger
                  value="workingCapital"
                  className="flex-none min-h-11 px-3 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="overview-tab-workingCapital"
                >
                  {t('tabs.workingCapital')}
                </TabsTrigger>
                <TabsTrigger value="books" className="flex-none min-h-11 px-3 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" data-testid="overview-tab-books">
                  {t('tabs.books')}
                </TabsTrigger>
                <TabsTrigger value="autopilot" className="flex-none min-h-11 px-3 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" data-testid="overview-tab-autopilot">
                  {t('tabs.autopilot')}
                </TabsTrigger>
              </TabsList>
            </div>
            <TabsContent value="overview" className="pt-2 accounting-entry-reveal">
              {data.empty ? (
                <div className="mt-6">
                  <FirstSteps slug={slug} />
                </div>
              ) : (
                <>
                  <ExecutiveKpiStrip
                    data={data}
                    slug={slug}
                    legalEntityId={entity.legalEntityId}
                    orgMatchesSlug={orgMatchesSlug}
                    bookCurrency={bookCurrency}
                    activeRegime={activeIntlRegime}
                  />
                  <CfoFlashReportCard
                    legalEntityId={entity.legalEntityId}
                    ready={entity.ready && orgMatchesSlug}
                    defaultCurrency={bookCurrency}
                    className="mb-4"
                  />
                  {orgMatchesSlug && data.cashBridge && (
                    <CashVsAccrualBridgeCard bridge={data.cashBridge} activeBasis={data.basis ?? basis} />
                  )}
                  <Explanation input={input} ready={entity.ready} version={overview.dataUpdatedAt} />
                  <AskBooksPanel slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} />
                  <CashForecastCard slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} />
                  <ResultsChart months={data.months} />
                  <ExpenseMix expenses={data.expenses} />
                  <ExpenseVarianceCard legalEntityId={entity.legalEntityId} ready={entity.ready} />
                  <UnusualEntriesCard slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} />
                  <FrequentReportsCard slug={slug} isGlobalPack={isGlobalOrg} activeRegime={activeIntlRegime} />
                </>
              )}
            </TabsContent>
            <TabsContent value="workingCapital" className="pt-4 accounting-entry-reveal">
              <WorkingCapitalWorkbench slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} isGlobalPack={isGlobalOrg} activeRegime={activeIntlRegime} />
            </TabsContent>
            <TabsContent value="books" className="pt-2 accounting-entry-reveal">
              {data.empty ? (
                <div className="mt-6 space-y-6">
                  <FirstSteps slug={slug} />
                  {!isGlobalOrg && (
                    <MisaCatalogSyncPanel
                      key={`misa-catalog:${slug}:${entity.legalEntityId ?? 'default'}`}
                      slug={slug}
                      legalEntityId={entity.legalEntityId}
                      role={orgMatchesSlug ? org.data?.role : undefined}
                      ready={entity.ready}
                    />
                  )}
                </div>
              ) : (
                <>
                  <MonthCloseCard slug={slug} />
                  <ClosingDossierPdfCard
                    slug={slug}
                    legalEntityId={entity.legalEntityId}
                    ready={entity.ready && orgMatchesSlug && Boolean(org.data)}
                    isOwner={orgMatchesSlug && org.data ? org.data.role === 'owner' : true}
                    showMonthEndLink
                    className="mb-4"
                  />
                  <YearEndCard slug={slug} />
                  {/* A household keeps no foreign-currency balances to revalue (#6896); a company's worksheet follows the year end. */}
                  {chosenKind !== 'household' && <FxRevaluationCard slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} />}
                  <QuarterSummaryCard legalEntityId={entity.legalEntityId} ready={entity.ready} />
                  {/* A household pays no CIT (#6710); a company's estimate worksheet follows the quarter. Hidden for Global orgs (#11156). */}
                  {!isGlobalOrg && chosenKind !== 'household' && <CitEstimateCard slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} />}
                  {/* The overdue receivables by invoice for the year-end review of doubtful debts (#6881); a household has no such list. */}
                  {chosenKind !== 'household' && <ReceivableReviewCard legalEntityId={entity.legalEntityId} ready={entity.ready} />}
                  {/* The year-end bad-debt provision worksheet and its draft entry (#8159); a household has no such list. */}
                  {chosenKind !== 'household' && <BadDebtProvisionCard slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} />}
                  {/* The staff advances (account 141) still open per person (#6916); a household has none. */}
                  {chosenKind !== 'household' && <StaffAdvancesCard slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} />}
                  {/* The cash count worksheet (#8158): a company starts the voucher for a gap; a household gets the record and no voucher. */}
                  <CashCountCard slug={slug} legalEntityId={entity.legalEntityId} ready={entity.ready} />
                  {/* MISA 5-catalog master sync & Smart Pro / EasyBooks quick export presets (#13538). */}
                  {!isGlobalOrg && (
                    <MisaCatalogSyncPanel
                      key={`misa-catalog:${slug}:${entity.legalEntityId ?? 'default'}`}
                      slug={slug}
                      legalEntityId={entity.legalEntityId}
                      role={orgMatchesSlug ? org.data?.role : undefined}
                      ready={entity.ready}
                    />
                  )}
                </>
              )}
            </TabsContent>
            <TabsContent value="autopilot" className="space-y-8 pt-4 accounting-entry-reveal">
              <LyAutopilotControlCenter slug={slug} />
              <VnComplianceFluxPanel slug={slug} isGlobalOrg={isGlobalOrg} />
            </TabsContent>
          </Tabs>
        </>
      )}
    </PageCanvas>
  );
}
