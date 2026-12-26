// SPDX-License-Identifier: AGPL-3.0-only
// The quarter in plain words, on the Kế toán Tổng quan (#5183, #12787): for one quarter that has ended of the chosen legal entity,
// the figures a small business owner asks for (revenue, costs and profit, cash, receivables and payables, VAT or the household's tax,
// stock) against the previous quarter and the same quarter last year, paired with a deterministic decimal.js CFO ratio strip and
// 1-click formula-safe Comparative CSV export. Every figure and every label comes from the books (finance.quarter_summary); the
// finance coworker's three to five sentences are read from the same figures and shown only when they came back, each beside the name
// of its row, so with AI off the card works 100% with no gap and no notice. A person decides: nothing here writes.
import { useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  isGlobalPack,
  QUARTER_SUMMARY_ROWS,
  type FinanceQuarterSummary,
  type QuarterSummaryFigure,
  type QuarterSummaryRow,
  type QuarterTrend,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import {
  TREND_ARROW,
  hasComparison,
  pickerQuarters,
  quarterParts,
  quarterTodayForOrg,
} from '../lib/quarter-summary.ts';
import {
  QUARTER_RATIO_UNAVAILABLE,
  buildQuarterSummaryComparativeCsv,
  computeQuarterCfoRatios,
  downloadQuarterSummaryCsv,
  quarterSummaryCsvFilename,
  type CashToApTone,
  type QuarterDeltaDirection,
} from '../lib/quarter-summary-csv.ts';
import { LoadError, TableSkeleton } from '../components/ui.tsx';

const LIQUIDITY_TONE_CLASS: Readonly<Record<CashToApTone, string>> = {
  good: 'text-success',
  neutral: 'text-foreground',
  warning: 'text-warning',
  bad: 'text-destructive',
};

function formatSignedDelta(
  value: string,
  direction: QuarterDeltaDirection,
  f: ReturnType<typeof useFormat>,
): string {
  const absFormatted = f.decimal(value.replace(/^-/, ''), 1);
  if (direction === 'up') return `+${absFormatted}`;
  if (direction === 'down') return `-${absFormatted}`;
  return absFormatted;
}

// How a figure moved against one basis, in words as well as a mark (never colour alone).
function Trend({ label, basis }: { label: QuarterTrend; basis: string }) {
  const t = useTranslations('financeOverview.quarter');
  if (label === 'none') return <span className="text-xs text-subtle-foreground">{t('trend.none')}</span>;
  return (
    <span className={cn('text-xs', label === 'steady' ? 'text-muted-foreground' : 'font-semibold text-foreground')} data-trend={label}>
      <span aria-hidden="true">{TREND_ARROW[label]} </span>
      <span className="sr-only">{basis}: </span>
      {t(`trend.${label}`)}
    </span>
  );
}

function FigureRow({
  figure,
  data,
  noted,
  formatMoney,
}: {
  figure: QuarterSummaryFigure;
  data: FinanceQuarterSummary;
  noted: boolean;
  formatMoney: (value: string) => string;
}) {
  const t = useTranslations('financeOverview.quarter');
  const row = figure.key;
  const cell = (value: string | null, label: QuarterTrend, basis: string) =>
    value === null ? (
      <span className="text-xs text-subtle-foreground">{t('trend.none')}</span>
    ) : (
      <>
        {formatMoney(value)}
        <div>
          <Trend label={label} basis={basis} />
        </div>
      </>
    );
  return (
    <TableRow className="align-top" data-testid={`quarter-row-${row}`} data-has-note={noted} aria-describedby={noted ? `quarter-note-${row}` : undefined}>
      <TableHead scope="row" className="h-auto py-3 pr-3 pl-0 text-left text-sm font-medium whitespace-normal">
        <span className="block text-foreground">
          {noted && <span aria-hidden="true">◆ </span>}
          {t(`rows.${row}`)}
        </span>
        {row === 'cash' && figure.previous !== null && <span className="mt-0.5 block text-xs font-normal text-subtle-foreground">{t('cashStart', { amount: formatMoney(figure.previous) })}</span>}
        {row === 'stock' && data.stockProvisional === true && <span className="mt-0.5 block text-xs font-normal text-warning">{t('stockProvisional')}</span>}
      </TableHead>
      <TableCell className="px-2 py-3 text-right font-sans text-sm tabular-nums whitespace-nowrap">{formatMoney(figure.amount)}</TableCell>
      <TableCell className="px-2 py-3 text-right text-sm tabular-nums">{cell(figure.previous, figure.vsPrevious, t('columns.previous'))}</TableCell>
      <TableCell className="px-2 py-3 text-right text-sm tabular-nums">{row === 'stock' ? <span className="text-xs text-subtle-foreground">{t('stockNoLastYear')}</span> : cell(figure.lastYear, figure.vsLastYear, t('columns.lastYear'))}</TableCell>
    </TableRow>
  );
}

// The state lines: the period lock and, for a company, the VAT return, shown whatever they are.
function StateLines({ data }: { data: FinanceQuarterSummary }) {
  const t = useTranslations('financeOverview.quarter');
  const f = useFormat();
  return (
    <ul className="mb-3 space-y-0.5 text-xs text-subtle-foreground" data-testid="quarter-state">
      <li>{data.lock.state === 'open' ? t('lock.open') : data.lock.state === 'partly' ? t('lock.partly', { date: f.date(data.lock.lockedThrough ?? data.to) }) : t('lock.locked')}</li>
      {data.vat && <li>{data.vat.filed ? t('vat.filed') : t('vat.notFiled')}</li>}
    </ul>
  );
}

// Whether a decimal string is exactly zero, read without turning it into a JS number.
const money0 = (value: string): boolean => /^-?0+(\.0+)?$/.test(value);

// Deterministic decimal.js CFO ratio strip: Net Profit Margin (with QoQ/YoY pp deltas),
// Cost-to-Revenue %, Cash-to-AP Liquidity ratio, and Net Working Balance.
function QuarterCfoRatioStrip({
  data,
  bookCurrency,
  formatMoney,
}: {
  data: FinanceQuarterSummary;
  bookCurrency: string;
  formatMoney: (value: string) => string;
}) {
  const t = useTranslations('financeOverview.quarter.ratios');
  const f = useFormat();
  const ratios = useMemo(() => computeQuarterCfoRatios(data, bookCurrency), [data, bookCurrency]);

  const { netProfitMargin: npm, costToRevenue: ctr, cashToAp, netWorkingBalance: nwb } = ratios;

  const npmDisplay =
    npm.currentPct !== null ? `${f.decimal(npm.currentPct, 1)}%` : QUARTER_RATIO_UNAVAILABLE;
  const npmDeltaParts: string[] = [];
  if (npm.qoqDeltaPp !== null && npm.qoqDirection !== null) {
    npmDeltaParts.push(t('netProfitMargin.qoqLabel', { delta: formatSignedDelta(npm.qoqDeltaPp, npm.qoqDirection, f) }));
  }
  if (npm.yoyDeltaPp !== null && npm.yoyDirection !== null) {
    npmDeltaParts.push(t('netProfitMargin.yoyLabel', { delta: formatSignedDelta(npm.yoyDeltaPp, npm.yoyDirection, f) }));
  }
  const npmStatus =
    npm.currentPct === null
      ? npm.unavailableReason === 'missing_input'
        ? t('unavailableReasons.missing_input')
        : t('netProfitMargin.noRevenue')
      : npmDeltaParts.length > 0
        ? npmDeltaParts.join(' · ')
        : t('netProfitMargin.noPrior');

  const ctrDisplay =
    ctr.currentPct !== null ? `${f.decimal(ctr.currentPct, 1)}%` : QUARTER_RATIO_UNAVAILABLE;
  const ctrStatus =
    ctr.currentPct === null
      ? ctr.unavailableReason === 'missing_input'
        ? t('unavailableReasons.missing_input')
        : t('costToRevenue.noRevenue')
      : ctr.qoqDeltaPp !== null && ctr.qoqDirection !== null
        ? t('costToRevenue.qoqLabel', { delta: formatSignedDelta(ctr.qoqDeltaPp, ctr.qoqDirection, f) })
        : ctr.exceedsRevenue
          ? t('costToRevenue.exceedsRevenue')
          : t('costToRevenue.withinRevenue');

  const cashToApDisplay =
    cashToAp.currentRatio !== null
      ? `${f.decimal(cashToAp.currentRatio, 2)}x`
      : QUARTER_RATIO_UNAVAILABLE;
  const cashToApStatusKey =
    cashToAp.status === 'no_payables'
      ? 'cashToAp.status.noPayables'
      : cashToAp.status === 'negative_payables'
        ? 'cashToAp.status.negativePayables'
        : (`cashToAp.status.${cashToAp.status}` as const);
  const cashToApStatus = t(cashToApStatusKey);

  const nwbDisplay =
    nwb.currentAmount !== null ? formatMoney(nwb.currentAmount) : QUARTER_RATIO_UNAVAILABLE;
  const nwbStatus =
    nwb.currentAmount === null
      ? t('netWorkingBalance.unavailable')
      : nwb.sign === 'negative'
        ? t('netWorkingBalance.negative')
        : nwb.previousAmount !== null
          ? t('netWorkingBalance.priorQuarter', { amount: formatMoney(nwb.previousAmount) })
          : t('netWorkingBalance.basis');

  return (
    <div className="mb-4 space-y-2" data-testid="quarter-cfo-ratios" data-currency={ratios.currency}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-muted-foreground">{t('title')}</h3>
        <span className="font-mono text-xs text-subtle-foreground" data-testid="quarter-cfo-ratios-currency">
          {ratios.currency}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div
          className="flex min-w-0 flex-col justify-between gap-1.5 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="quarter-ratio-net-profit-margin"
        >
          <div className="flex items-start justify-between gap-1.5">
            <span className="text-xs font-medium leading-snug text-muted-foreground">
              {t('netProfitMargin.label')}
            </span>
            <InfoPopover label={t('netProfitMargin.infoLabel')} title={t('netProfitMargin.label')} side="top" align="end">
              <p>{t('netProfitMargin.formulaInfo')}</p>
            </InfoPopover>
          </div>
          <p
            className={cn(
              'text-lg font-semibold leading-tight tabular-nums',
              npm.currentPct === null
                ? 'text-muted-foreground'
                : npm.currentPct.startsWith('-')
                  ? 'text-destructive'
                  : 'text-foreground',
            )}
            data-testid="quarter-ratio-value-net-profit-margin"
          >
            {npmDisplay}
          </p>
          <p className="text-xs leading-snug tabular-nums text-subtle-foreground" data-testid="quarter-ratio-status-net-profit-margin">
            {npmStatus}
          </p>
        </div>

        <div
          className="flex min-w-0 flex-col justify-between gap-1.5 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="quarter-ratio-cost-to-revenue"
        >
          <div className="flex items-start justify-between gap-1.5">
            <span className="text-xs font-medium leading-snug text-muted-foreground">
              {t('costToRevenue.label')}
            </span>
            <InfoPopover label={t('costToRevenue.infoLabel')} title={t('costToRevenue.label')} side="top" align="end">
              <p>{t('costToRevenue.formulaInfo')}</p>
            </InfoPopover>
          </div>
          <p
            className={cn(
              'text-lg font-semibold leading-tight tabular-nums',
              ctr.currentPct === null
                ? 'text-muted-foreground'
                : ctr.exceedsRevenue
                  ? 'text-destructive'
                  : 'text-foreground',
            )}
            data-testid="quarter-ratio-value-cost-to-revenue"
          >
            {ctrDisplay}
          </p>
          <p className="text-xs leading-snug tabular-nums text-subtle-foreground" data-testid="quarter-ratio-status-cost-to-revenue">
            {ctrStatus}
          </p>
        </div>

        <div
          className="flex min-w-0 flex-col justify-between gap-1.5 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="quarter-ratio-cash-to-ap"
        >
          <div className="flex items-start justify-between gap-1.5">
            <span className="text-xs font-medium leading-snug text-muted-foreground">
              {t('cashToAp.label')}
            </span>
            <InfoPopover label={t('cashToAp.infoLabel')} title={t('cashToAp.label')} side="top" align="end">
              <p>{t('cashToAp.formulaInfo')}</p>
            </InfoPopover>
          </div>
          <p
            className={cn(
              'text-lg font-semibold leading-tight tabular-nums',
              cashToAp.currentRatio === null
                ? 'text-muted-foreground'
                : LIQUIDITY_TONE_CLASS[cashToAp.tone],
            )}
            data-testid="quarter-ratio-value-cash-to-ap"
          >
            {cashToApDisplay}
          </p>
          <p className="text-xs leading-snug text-subtle-foreground" data-testid="quarter-ratio-status-cash-to-ap">
            {cashToApStatus}
          </p>
        </div>

        <div
          className="flex min-w-0 flex-col justify-between gap-1.5 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="quarter-ratio-net-working-balance"
        >
          <div className="flex items-start justify-between gap-1.5">
            <span className="text-xs font-medium leading-snug text-muted-foreground">
              {t('netWorkingBalance.label')}
            </span>
            <InfoPopover label={t('netWorkingBalance.infoLabel')} title={t('netWorkingBalance.label')} side="top" align="end">
              <p>{t('netWorkingBalance.formulaInfo')}</p>
            </InfoPopover>
          </div>
          <p
            className={cn(
              'break-words text-lg font-semibold leading-tight tabular-nums',
              nwb.sign === 'unavailable'
                ? 'text-muted-foreground'
                : nwb.sign === 'negative'
                  ? 'text-destructive'
                  : 'text-foreground',
            )}
            data-testid="quarter-ratio-value-net-working-balance"
          >
            {nwbDisplay}
          </p>
          <p className="text-xs leading-snug tabular-nums text-subtle-foreground" data-testid="quarter-ratio-status-net-working-balance">
            {nwbStatus}
          </p>
        </div>
      </div>
    </div>
  );
}

// The oldest overdue sales invoice, the VAT working and the household's tax: facts of the books, in fixed words.
function Facts({ data, formatMoney }: { data: FinanceQuarterSummary; formatMoney: (value: string) => string }) {
  const t = useTranslations('financeOverview.quarter');
  const f = useFormat();
  const tax = data.householdTax;
  return (
    <dl className="mt-3 space-y-2 text-sm" data-testid="quarter-facts">
      <div>
        <dt className="text-xs font-medium text-muted-foreground">{t('overdue.title')}</dt>
        <dd className="text-foreground">
          {data.overdue.count === 0 || data.overdue.oldestDueOn === null ? t('overdue.none') : t('overdue.some', { date: f.date(data.overdue.oldestDueOn), count: data.overdue.count, amount: formatMoney(data.overdue.amount) })}
          {data.overdue.truncated && <span className="block text-xs text-subtle-foreground">{t('overdue.truncated')}</span>}
        </dd>
      </div>
      {data.vat && (
        <div>
          <dt className="text-xs font-medium text-muted-foreground">{t('vat.title')}</dt>
          <dd className="text-foreground">
            {t('vat.figures', { output: formatMoney(data.vat.output), input: formatMoney(data.vat.input), difference: formatMoney(data.vat.difference) })}
            <span className="block text-xs text-subtle-foreground">{t('vat.caution')}</span>
          </dd>
        </div>
      )}
      {tax && (
        <div>
          <dt className="text-xs font-medium text-muted-foreground">{t('tax.title')}</dt>
          <dd className="text-foreground">
            {tax.state === 'ready' && tax.tax !== null ? t('tax.ready', { tax: formatMoney(tax.tax) }) : tax.state === 'held' ? t('tax.held') : t('tax.notRequired')}
            {tax.state === 'ready' && tax.due !== null && tax.overpaid !== null && (
              <span className="block text-xs text-subtle-foreground">{!money0(tax.due) ? t('tax.due', { amount: formatMoney(tax.due) }) : !money0(tax.overpaid) ? t('tax.overpaid', { amount: formatMoney(tax.overpaid) }) : t('tax.settled')}</span>
            )}
            {tax.commentary && <span className="block text-xs text-warning">{t('tax.commentary')}</span>}
          </dd>
        </div>
      )}
    </dl>
  );
}

// The figures of a read, with deterministic CFO ratios and the coworker's sentences by row (none with AI off).
export function QuarterSummaryTable({
  data,
  notes,
  bookCurrency,
}: {
  data: FinanceQuarterSummary;
  notes: ReadonlyArray<{ row: QuarterSummaryRow; text: string }>;
  bookCurrency?: string | undefined;
}) {
  const t = useTranslations('financeOverview.quarter');
  const f = useFormat();
  const contextCurrency = useOrgCurrency();
  const resolvedCurrency = normalizeOrgCurrency(bookCurrency ?? contextCurrency);
  const formatMoney = (value: string) => (bookCurrency ? f.money(value, resolvedCurrency) : f.money(value));
  const noted = new Set(notes.map((n) => n.row));
  const named = (key: 'previous' | 'lastYear', quarter: string | null) => (quarter === null ? t(`columns.${key}`) : t(`columns.${key}Named`, { quarter: t('quarterName', quarterParts(quarter)) }));
  return (
    <>
      <p className="mb-2 text-xs text-subtle-foreground">{t('books', { regime: t(`regimes.${data.regime}`), kind: t(`kinds.${data.kind}`) })}</p>
      <StateLines data={data} />
      {notes.length > 0 && (
        <div className="accounting-panel-reveal mb-4 rounded-md border bg-muted/40 p-3" data-testid="quarter-notes">
          <p className="text-xs font-medium text-muted-foreground">{t('notes.by')}</p>
          <ul className="mt-1 space-y-1.5">
            {notes.map((n) => (
              <li key={n.row} id={`quarter-note-${n.row}`} className="text-sm" data-testid={`quarter-note-${n.row}`}>
                <span className="font-medium text-foreground">{`${t(`rows.${n.row}`)}: `}</span>
                {n.text}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-subtle-foreground">{t('notes.caution')}</p>
        </div>
      )}
      {!data.empty && (
        <QuarterCfoRatioStrip data={data} bookCurrency={resolvedCurrency} formatMoney={formatMoney} />
      )}
      {data.empty ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        // The table scrolls sideways on a phone and holds nothing a keyboard can focus, so the scroller itself is focusable and named (axe: scrollable-region-focusable). It is a group, not a region: the
        // section around it is already the landmark with this name, and a second landmark of the same name fails axe (landmark-unique).
        <div className="accounting-table-region">
          <Table
            container={{ role: 'group', tabIndex: 0, 'aria-label': t('title'), className: 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring' }}
            className="min-w-[34rem] [&_td]:whitespace-normal"
          >
            <TableCaption className="sr-only">{t('title')}</TableCaption>
            <TableHeader>
              <TableRow className="text-xs text-muted-foreground hover:bg-transparent">
                <TableHead scope="col" className="h-auto py-2 pr-3 pl-0 text-left font-medium text-muted-foreground">
                  {t('columns.figure')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-2 text-right font-medium text-muted-foreground">
                  {t('columns.amount')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-2 text-right font-medium text-muted-foreground">
                  {named('previous', data.previousQuarter)}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-2 text-right font-medium text-muted-foreground">
                  {named('lastYear', data.lastYearQuarter)}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.figures.map((figure) => (
                <FigureRow key={figure.key} figure={figure} data={data} noted={noted.has(figure.key)} formatMoney={formatMoney} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {data.partialBasis && !data.empty && (
        <p className="mt-2 text-xs text-warning" data-testid="quarter-partial">
          {t('partial', { date: f.date(data.booksStart ?? data.from) })}
        </p>
      )}
      {data.includesUnmapped && (
        <p className="mt-2 text-xs text-warning" data-testid="quarter-unmapped">
          {t('unmapped')}
        </p>
      )}
      {!data.empty && data.figures.some((x) => x.key === 'stock') && <p className="mt-2 text-xs text-subtle-foreground">{t('stockBasis')}</p>}
      {!data.empty && <Facts data={data} formatMoney={formatMoney} />}
      <p className="mt-3 text-xs text-subtle-foreground">{t('steady', { percent: f.decimal(data.steadyPercent, 0) })}</p>
    </>
  );
}

// The coworker's sentences: none at all unless they came back used, so with AI off the card has no gap and no notice. `version` is when the figures on screen were read: the sentences are asked again whenever they
// are, so they never sit beside figures they were not written from (the server keeps them by their labels, so asking again over the same labels costs no model call).
function useNotes(input: { quarter: string; legalEntityId?: string }, enabled: boolean, version: number) {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeQuarterSummary.explain.queryOptions({ input: { ...input, lang } });
  const explain = useQuery({ ...base, queryKey: [...base.queryKey, version], enabled, staleTime: Infinity, retry: false });
  return explain.data?.ai === 'used' ? explain.data.notes : [];
}

export function QuarterSummaryCard({
  slug,
  legalEntityId,
  ready,
}: {
  slug?: string | undefined;
  legalEntityId?: string | undefined;
  ready: boolean;
}) {
  const t = useTranslations('financeOverview.quarter');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const activeSlug = slug ?? params?.slug ?? '';

  const [selectedQuarter, setSelectedQuarter] = useState<string | null>(null);
  const [exportedFilename, setExportedFilename] = useState<string | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug: activeSlug, legalEntityId }));

  // Synchronous render-time reset on [slug, legalEntityId] so stale quarter choices never flash or trigger extra RPCs across tenant/entity switches.
  const scopeChanged = seenScope.slug !== activeSlug || seenScope.legalEntityId !== legalEntityId;
  if (scopeChanged) {
    setSeenScope({ slug: activeSlug, legalEntityId });
    setSelectedQuarter(null);
    setExportedFilename(null);
  }
  const effectiveSelectedQuarter = scopeChanged ? null : selectedQuarter;
  const effectiveExportedFilename = scopeChanged ? null : exportedFilename;

  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak a previous org's Global pack, book currency, quarter figures, or CSV across a tenant switch.
  const orgMatchesSlug = Boolean(activeSlug) && org.data?.slug === activeSlug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const bookCurrency = orgMatchesSlug
    ? normalizeOrgCurrency(org.data?.baseCurrency ?? orgCurrency)
    : 'VND';

  const today = quarterTodayForOrg(isGlobalOrg);
  const quarters = pickerQuarters(today);
  const quarter =
    effectiveSelectedQuarter !== null && quarters.includes(effectiveSelectedQuarter)
      ? effectiveSelectedQuarter
      : (quarters[0] as string);

  const queryEnabled = ready && orgMatchesSlug && !scopeChanged;
  const input = { quarter, ...(legalEntityId ? { legalEntityId } : {}) };
  const read = useQuery({ ...orpc.financeQuarterSummary.get.queryOptions({ input }), enabled: queryEnabled });
  const scopedData = queryEnabled ? read.data : undefined;
  const notes = useNotes(
    input,
    queryEnabled && scopedData !== undefined && !scopedData.empty && scopedData.figures.some(hasComparison),
    read.dataUpdatedAt,
  );

  const formatMoney = (value: string) => f.money(value, bookCurrency);

  function handleExportCsv() {
    if (!queryEnabled || read.isError || !scopedData || scopedData.empty) return;
    const quarterDisplay = t('quarterName', quarterParts(scopedData.quarter));
    const prevDisplay = scopedData.previousQuarter
      ? t('quarterName', quarterParts(scopedData.previousQuarter))
      : null;
    const lastYearDisplay = scopedData.lastYearQuarter
      ? t('quarterName', quarterParts(scopedData.lastYearQuarter))
      : null;

    const lockStatusText =
      scopedData.lock.state === 'open'
        ? t('lock.open')
        : scopedData.lock.state === 'partly'
          ? t('lock.partly', { date: f.date(scopedData.lock.lockedThrough ?? scopedData.to) })
          : t('lock.locked');

    const overdueBase =
      scopedData.overdue.count === 0 || scopedData.overdue.oldestDueOn === null
        ? t('overdue.none')
        : t('overdue.some', {
            date: f.date(scopedData.overdue.oldestDueOn),
            count: scopedData.overdue.count,
            amount: formatMoney(scopedData.overdue.amount),
          });
    const overdueStatusText = scopedData.overdue.truncated
      ? `${overdueBase} ${t('overdue.truncated')}`
      : overdueBase;

    const vatStatusText = scopedData.vat
      ? scopedData.vat.filed
        ? t('vat.filed')
        : t('vat.notFiled')
      : null;
    const vatNotesText = scopedData.vat
      ? `${t('vat.figures', {
          output: formatMoney(scopedData.vat.output),
          input: formatMoney(scopedData.vat.input),
          difference: formatMoney(scopedData.vat.difference),
        })} ${t('vat.caution')}`
      : null;

    const tax = scopedData.householdTax;
    const householdTaxStatusText = tax
      ? tax.state === 'ready' && tax.tax !== null
        ? t('tax.ready', { tax: formatMoney(tax.tax) })
        : tax.state === 'held'
          ? t('tax.held')
          : t('tax.notRequired')
      : null;
    const householdTaxNoteParts: string[] = [];
    if (tax && tax.state === 'ready' && tax.due !== null && tax.overpaid !== null) {
      householdTaxNoteParts.push(
        !money0(tax.due)
          ? t('tax.due', { amount: formatMoney(tax.due) })
          : !money0(tax.overpaid)
            ? t('tax.overpaid', { amount: formatMoney(tax.overpaid) })
            : t('tax.settled'),
      );
    }
    if (tax?.commentary) householdTaxNoteParts.push(t('tax.commentary'));

    const csv = buildQuarterSummaryComparativeCsv(scopedData, bookCurrency, {
      headers: {
        section: t('csv.headers.section'),
        metric: t('csv.headers.metric'),
        unit: t('csv.headers.unit'),
        currentQuarter: t('csv.headers.currentQuarter', { quarter: quarterDisplay }),
        previousQuarter: prevDisplay
          ? t('csv.headers.previousQuarter', { quarter: prevDisplay })
          : t('csv.headers.previousQuarterGeneric'),
        qoqDelta: t('csv.headers.qoqDelta'),
        qoqDeltaPct: t('csv.headers.qoqDeltaPct'),
        qoqTrend: t('csv.headers.qoqTrend'),
        lastYearQuarter: lastYearDisplay
          ? t('csv.headers.lastYearQuarter', { quarter: lastYearDisplay })
          : t('csv.headers.lastYearQuarterGeneric'),
        yoyDelta: t('csv.headers.yoyDelta'),
        yoyDeltaPct: t('csv.headers.yoyDeltaPct'),
        yoyTrend: t('csv.headers.yoyTrend'),
        notes: t('csv.headers.notes'),
      },
      sections: {
        metadata: t('csv.sections.metadata'),
        figures: t('csv.sections.figures'),
        ratios: t('csv.sections.ratios'),
        status: t('csv.sections.status'),
      },
      metadata: {
        quarter: t('csv.metadata.quarter'),
        period: t('csv.metadata.period'),
        currency: t('csv.metadata.currency'),
        books: t('csv.metadata.books'),
        partialBasis: t('csv.metadata.partialBasis'),
        unmappedAccounts: t('csv.metadata.unmappedAccounts'),
      },
      status: {
        periodLock: t('csv.status.periodLock'),
        overdueReceivables: t('csv.status.overdueReceivables'),
        vatReturn: t('csv.status.vatReturn'),
        householdTax: t('csv.status.householdTax'),
      },
      units: {
        percent: t('csv.units.percent'),
        ratio: t('csv.units.ratio'),
        text: t('csv.units.text'),
      },
      quarterLabel: quarterDisplay,
      booksDescription: t('books', {
        regime: t(`regimes.${scopedData.regime}`),
        kind: t(`kinds.${scopedData.kind}`),
      }),
      partialBasisNote: t('partial', { date: f.date(scopedData.booksStart ?? scopedData.from) }),
      unmappedAccountsNote: t('unmapped'),
      lockStatusText,
      overdueStatusText,
      vatStatusText,
      vatNotesText,
      householdTaxStatusText,
      householdTaxNotesText: householdTaxNoteParts.length > 0 ? householdTaxNoteParts.join(' ') : null,
      rowName: (key) => t(`rows.${key}`),
      trendLabel: (trend) => t(`trend.${trend}`),
      cashStartNote: (amount) => t('cashStart', { amount: formatMoney(amount) }),
      stockProvisionalNote: t('stockProvisional'),
      stockNoLastYearNote: t('stockNoLastYear'),
      stockBasisNote: t('stockBasis'),
      ratioNames: {
        netProfitMargin: t('ratios.netProfitMargin.label'),
        costToRevenue: t('ratios.costToRevenue.label'),
        cashToAp: t('ratios.cashToAp.label'),
        netWorkingBalance: t('ratios.netWorkingBalance.label'),
      },
      ratioFormulas: {
        netProfitMargin: t('ratios.netProfitMargin.formulaInfo'),
        costToRevenue: t('ratios.costToRevenue.formulaInfo'),
        cashToAp: t('ratios.cashToAp.formulaInfo'),
        netWorkingBalance: t('ratios.netWorkingBalance.formulaInfo'),
      },
      unavailableLabel: t('csv.unavailable'),
      unavailableReasonLabels: {
        zero_denominator: t('ratios.unavailableReasons.zero_denominator'),
        negative_denominator: t('ratios.unavailableReasons.negative_denominator'),
        missing_input: t('ratios.unavailableReasons.missing_input'),
      },
    });
    const filename = quarterSummaryCsvFilename({
      orgSlug: activeSlug,
      quarter: scopedData.quarter,
    });
    if (downloadQuarterSummaryCsv(filename, csv)) {
      setExportedFilename(filename);
    }
  }

  const csvDisabled = !queryEnabled || !scopedData || scopedData.empty || read.isError;
  const csvButtonLabel = t('csv.exportButton');
  // WCAG 2.5.3: aria-label begins verbatim with the visible button text in both EN and VI.
  const csvButtonAriaLabel = t('csv.exportButtonAria', {
    quarter: t('quarterName', quarterParts(quarter)),
    currency: bookCurrency,
  });

  const liveStatusText =
    ready && org.isError
      ? ''
      : !queryEnabled
        ? t('loading')
        : read.isError
          ? ''
          : effectiveExportedFilename
            ? t('csv.exportedStatus', { filename: effectiveExportedFilename })
            : scopedData
              ? `${t('title')}: ${t('quarterName', quarterParts(scopedData.quarter))}`
              : t('loading');

  return (
    <section aria-labelledby="overview-quarter" className="mt-8" data-testid="quarter-summary" data-currency={bookCurrency}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 id="overview-quarter" className="text-sm font-semibold">
            {t('title')}
          </h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex items-center gap-2 text-xs text-subtle-foreground">
            <span className="whitespace-nowrap">{t('quarter.label')}</span>
            <NativeSelect
              className="min-h-11 w-44 md:min-h-8 pointer-coarse:[&_select]:min-h-11"
              value={quarter}
              disabled={!queryEnabled}
              onChange={(e) => {
                setSelectedQuarter(e.target.value);
                setExportedFilename(null);
              }}
              data-testid="quarter-summary-picker"
            >
              {quarters.map((value) => (
                <NativeSelectOption key={value} value={value}>
                  {t('quarterName', quarterParts(value))}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={csvDisabled}
            aria-label={csvButtonAriaLabel}
            className="min-h-11 gap-1.5 px-3 text-xs md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={handleExportCsv}
            data-testid="quarter-summary-export-csv"
          >
            <ProjectIcon name="download" className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{csvButtonLabel}</span>
          </Button>
        </div>
      </div>
      <Card className="mt-3 p-4">
        {/* Always on the page, so a screen reader hears that the read is running, which quarter is shown, and CSV export confirmation. */}
        <p className="sr-only" role="status" aria-live="polite" data-testid="quarter-summary-live-status">
          {liveStatusText}
        </p>
        {ready && org.isError ? (
          <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />
        ) : queryEnabled && read.isError ? (
          <LoadError error={read.error} refetch={read.refetch} isFetching={read.isFetching} />
        ) : !scopedData ? (
          <div aria-busy="true" className="accounting-shimmer" data-testid="quarter-summary-skeleton">
            <Skeleton className="mb-2 h-3 w-1/2" />
            <Skeleton className="mb-3 h-3 w-1/3" />
            <TableSkeleton columns={4} rows={QUARTER_SUMMARY_ROWS.length} className="rounded-none border-0" rowClassName="min-h-16 py-3" />
          </div>
        ) : (
          <div className="accounting-entry-reveal flex flex-col gap-(--card-spacing)">
            <QuarterSummaryTable data={scopedData} notes={notes} bookCurrency={bookCurrency} />
          </div>
        )}
      </Card>
    </section>
  );
}
