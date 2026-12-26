// SPDX-License-Identifier: AGPL-3.0-only
// The expense variance card on the Kế toán Tổng quan (#4392; Wave 20-3 spend anomaly intelligence #12690):
// for one ended month of the chosen legal entity, the expense lines that moved against the month before and
// against the average of the three months before it, with supplier/voucher drift badges, instant search and
// filter chips, 1-click Ledger/Journal drilldown, explicit bookCurrency, fail-closed orgMatchesSlug guard,
// [slug, legalEntityId] state reset, and synchronous live-query formula-safe CSV export. Every figure and
// classification is deterministic via decimal.js (100% functional with AI off); the finance coworker's
// optional possible reason is shown only when returned by the model, labelled as a possibility.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type ExpenseVarianceCompare,
  type ExpenseVarianceContributor,
  type ExpenseVarianceLine,
  type FinanceExpenseVariance,
  type FinanceRecurringExpenseGenerateDraftsResult,
  type RecurringExpenseVarianceItem,
  type RecurringExpenseVarianceSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { changeKind, defaultMonth, monthText, pickerMonths, sizeOf, startsAfterBasis } from '../lib/expense-variance.ts';
import {
  EXPENSE_VARIANCE_FILTERS,
  buildExpenseVarianceCsv,
  buildRecurringExpenseVarianceCsv,
  classifyVarianceContributor,
  countExpenseVarianceLinesByFilter,
  downloadSpendAnomalyCsv,
  expenseVarianceCsvFilename,
  filterExpenseVarianceLines,
  monthDateRange,
  recurringExpenseVarianceCsvFilename,
  sanitizeSpendDisplayText,
  summarizeExpenseVarianceLines,
  type ContributorDriftKind,
  type ContributorDriftResult,
  type ExpenseVarianceFilter,
} from '../lib/spend-anomaly-intelligence.ts';
import { LoadError, TableSkeleton } from '../components/ui.tsx';

const ARROW = { up: '▲', down: '▼', flat: '■' } as const;

function driftBadgeVariant(kind: ContributorDriftKind): 'destructive' | 'warning' | 'secondary' {
  if (kind === 'vendor_price_hike') return 'destructive';
  if (kind === 'new_recurring_vendor' || kind === 'volume_spike') return 'warning';
  return 'secondary';
}

function formatDriftText(
  drift: ContributorDriftResult,
  t: ReturnType<typeof useTranslations<'financeOverview.variance'>>,
  f: ReturnType<typeof useFormat>,
): string {
  if (drift.kind === 'vendor_price_hike') {
    return drift.percent !== null
      ? t('intelligence.drift.vendor_price_hike', { percent: f.decimal(drift.percent, 1) })
      : t('intelligence.drift.vendor_price_hikeNoPct');
  }
  if (drift.kind === 'volume_spike') {
    return drift.percent !== null
      ? t('intelligence.drift.volume_spike', { percent: f.decimal(drift.percent, 1) })
      : t('intelligence.drift.volume_spikeNoPct');
  }
  if (drift.kind === 'new_recurring_vendor') {
    return t('intelligence.drift.new_recurring_vendor');
  }
  return t('intelligence.drift.one_off_jump');
}

// One comparison as text: its direction and size (the percent when there is one), or that it could not be made. A flagged one is marked in words as well as in weight.
function Change({
  compare,
  label,
  bookCurrency,
}: {
  compare: ExpenseVarianceCompare;
  label: string;
  bookCurrency: string;
}) {
  const t = useTranslations('financeOverview.variance');
  const f = useFormat();
  const kind = changeKind(compare);
  if (kind === 'none') return <span className="text-xs text-subtle-foreground">{t('change.none')}</span>;
  if (kind === 'flat' || compare.change === null) return <span className="text-xs text-muted-foreground">{t('change.flat')}</span>;
  const amount = f.money(sizeOf(compare.change), bookCurrency);
  const text =
    compare.percent === null
      ? t(`change.${kind}New`, { amount })
      : t(`change.${kind}`, { amount, percent: f.decimal(compare.percent, 1) });
  return (
    <span
      className={cn('text-xs tabular-nums', compare.flagged ? 'font-semibold text-foreground' : 'text-muted-foreground')}
      data-flagged={compare.flagged}
    >
      <span aria-hidden="true">{ARROW[kind]} </span>
      <span className="sr-only">{label}: </span>
      {text}
      {compare.flagged && <span className="ml-1 text-warning">{t('change.over')}</span>}
    </span>
  );
}

function Contributor({
  contributor,
  against,
  bookCurrency,
  slug,
}: {
  contributor: ExpenseVarianceContributor;
  against: ExpenseVarianceLine['against'];
  bookCurrency: string;
  slug?: string | undefined;
}) {
  const t = useTranslations('financeOverview.variance');
  const f = useFormat();
  const who =
    contributor.kind === 'supplier'
      ? contributor.name !== null
        ? t('contributors.supplier', { name: contributor.name })
        : t('contributors.supplierUnknown')
      : contributor.description
        ? t('contributors.voucher', { date: f.date(contributor.entryDate), description: contributor.description })
        : t('contributors.voucherNoText', { date: f.date(contributor.entryDate) });
  const kind = changeKind({ change: contributor.change });
  const drift = classifyVarianceContributor(contributor, { against });
  const formattedEntryDate = contributor.entryDate ? f.date(contributor.entryDate) : '';
  return (
    <li className="text-xs" data-testid={`variance-contributor-${contributor.partyId ?? contributor.entryId ?? 'item'}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-foreground">{who}</span>
        <span className="text-subtle-foreground">· {t(`sourceKind.${contributor.sourceKind}`)}</span>
        {drift && (
          <Badge variant={driftBadgeVariant(drift.kind)} data-testid={`variance-drift-${drift.kind}`}>
            {formatDriftText(drift, t, f)}
          </Badge>
        )}
      </div>
      <span className="block tabular-nums text-muted-foreground">
        {t('contributors.figures', {
          amount: f.money(contributor.amount, bookCurrency),
          basis: f.money(contributor.basis, bookCurrency),
          count: contributor.vouchers,
        })}
        {kind === 'up' || kind === 'down'
          ? ` · ${t(`contributors.${kind}`, { amount: f.money(sizeOf(contributor.change), bookCurrency) })}`
          : ''}
      </span>
      {slug && contributor.entryId && contributor.entryDate && (
        <div className="mt-1">
          <Link
            to="/$slug/journal"
            params={{ slug }}
            search={{ from: contributor.entryDate, to: contributor.entryDate }}
            hash={`entry-${contributor.entryId}`}
            aria-label={t('intelligence.drilldown.openVoucherLabel', { date: formattedEntryDate })}
            className={
              buttonVariants({ variant: 'ghost', size: 'sm' }) +
              ' h-auto min-h-11 px-2 py-1 text-xs md:min-h-7 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring'
            }
            data-testid={`variance-voucher-link-${contributor.entryId}`}
          >
            {t('intelligence.drilldown.openVoucher')}
          </Link>
        </div>
      )}
    </li>
  );
}

function LineRow({
  line,
  note,
  month,
  bookCurrency,
  slug,
}: {
  line: ExpenseVarianceLine;
  note: string | undefined;
  month: string;
  bookCurrency: string;
  slug?: string | undefined;
}) {
  const t = useTranslations('financeOverview.variance');
  const f = useFormat();
  const kind = line.isNew ? 'new' : line.direction;
  const journalRange = monthDateRange(month);
  const formattedMonth = monthText(month);
  return (
    <>
      <TableRow className="align-top" data-testid={`variance-line-${line.code}`}>
        <TableHead scope="row" className="py-3 whitespace-normal text-sm font-medium">
          <span className="block text-foreground">{line.name ? `${line.code} ${line.name}` : line.code}</span>
          <span className={cn('mt-0.5 block text-xs font-normal', line.direction === 'up' ? 'text-destructive' : 'text-success')}>
            <span aria-hidden="true">{ARROW[line.direction]} </span>
            {t(`direction.${kind}`)}
          </span>
          {slug && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 font-normal">
              <Link
                to="/$slug/ledger"
                params={{ slug }}
                search={{ period: month, report: 'generalLedger', account: line.code }}
                aria-label={t('intelligence.drilldown.openLedgerLabel', { code: line.code })}
                className={
                  buttonVariants({ variant: 'outline', size: 'sm' }) +
                  ' min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring'
                }
                data-testid={`variance-open-ledger-${line.code}`}
              >
                {t('intelligence.drilldown.openLedger')}
              </Link>
              {journalRange && (
                <Link
                  to="/$slug/journal"
                  params={{ slug }}
                  search={{ from: journalRange.from, to: journalRange.to }}
                  aria-label={t('intelligence.drilldown.openJournalLabel', { code: line.code, month: formattedMonth })}
                  className={
                    buttonVariants({ variant: 'outline', size: 'sm' }) +
                    ' min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring'
                  }
                  data-testid={`variance-open-journal-${line.code}`}
                >
                  {t('intelligence.drilldown.openJournal')}
                </Link>
              )}
            </div>
          )}
          {line.contributors.length > 0 && (
            <DisclosureCard title={t('contributors.title')} defaultOpen className="mt-2 font-normal">
              <ul className="space-y-2">
                {line.contributors.map((c, idx) => (
                  <Contributor
                    key={`${c.partyId ?? ''}-${c.entryId ?? ''}-${String(idx)}`}
                    contributor={c}
                    against={line.against}
                    bookCurrency={bookCurrency}
                    slug={slug}
                  />
                ))}
              </ul>
            </DisclosureCard>
          )}
        </TableHead>
        <TableCell className="py-3 text-right font-sans text-sm tabular-nums whitespace-nowrap">
          {f.money(line.amount, bookCurrency)}
        </TableCell>
        <TableCell className="py-3 text-right text-sm tabular-nums">
          {line.previous.basis === null ? (
            <span className="text-xs text-subtle-foreground">{t('change.none')}</span>
          ) : (
            <>
              {f.money(line.previous.basis, bookCurrency)}
              <div>
                <Change compare={line.previous} label={t('columns.vsPrevious')} bookCurrency={bookCurrency} />
              </div>
            </>
          )}
        </TableCell>
        <TableCell className="py-3 text-right text-sm tabular-nums">
          {line.average.basis === null ? (
            <span className="text-xs text-subtle-foreground">{t('change.none')}</span>
          ) : (
            <>
              {f.money(line.average.basis, bookCurrency)}
              <div>
                <Change compare={line.average} label={t('columns.vsAverage')} bookCurrency={bookCurrency} />
              </div>
            </>
          )}
        </TableCell>
      </TableRow>
      {note && (
        <TableRow data-testid={`variance-note-${line.code}`}>
          <TableCell colSpan={4} className="whitespace-normal pb-3 pt-1 text-sm">
            <p className="text-xs font-medium text-muted-foreground">{t('note.by')}</p>
            <p className="mt-0.5 text-foreground">{note}</p>
            <p className="mt-0.5 text-xs text-subtle-foreground">{t('note.caution')}</p>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export interface VarianceTableProps {
  data: FinanceExpenseVariance;
  notes: ReadonlyArray<{ code: string; text: string }>;
  slug?: string | undefined;
  bookCurrency?: string | undefined;
  filter?: ExpenseVarianceFilter | undefined;
  onFilterChange?: ((next: ExpenseVarianceFilter) => void) | undefined;
  searchQuery?: string | undefined;
  onSearchQueryChange?: ((next: string) => void) | undefined;
  searchInputRef?: RefObject<HTMLInputElement | null> | undefined;
  onClearFilters?: (() => void) | undefined;
  onExportCsv?: (() => void) | undefined;
  csvDisabled?: boolean | undefined;
}

// The flagged lines of a read, with deterministic drift classification, filters, search, drilldowns, and optional coworker notes.
export function VarianceTable({
  data,
  notes,
  slug,
  bookCurrency,
  filter: controlledFilter,
  onFilterChange,
  searchQuery: controlledQuery,
  onSearchQueryChange,
  searchInputRef,
  onClearFilters,
  onExportCsv,
  csvDisabled,
}: VarianceTableProps) {
  const t = useTranslations('financeOverview.variance');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const searchId = useId();
  const currency = normalizeOrgCurrency(bookCurrency ?? orgCurrency);

  const [internalFilter, setInternalFilter] = useState<ExpenseVarianceFilter>('all');
  const [internalQuery, setInternalQuery] = useState('');
  const activeFilter = controlledFilter ?? internalFilter;
  const activeQuery = controlledQuery ?? internalQuery;
  const handleFilterChange = onFilterChange ?? setInternalFilter;
  const handleQueryChange = onSearchQueryChange ?? setInternalQuery;
  const handleClear = useCallback(() => {
    if (onClearFilters) {
      onClearFilters();
    } else {
      setInternalFilter('all');
      setInternalQuery('');
      if (searchInputRef?.current) searchInputRef.current.value = '';
    }
  }, [onClearFilters, searchInputRef]);

  const noteOf = (code: string) => notes.find((n) => n.code === code)?.text;
  const filterCounts = useMemo(() => countExpenseVarianceLinesByFilter(data.lines), [data.lines]);
  const filteredLines = useMemo(
    () => filterExpenseVarianceLines(data.lines, { filter: activeFilter, query: activeQuery }),
    [data.lines, activeFilter, activeQuery],
  );
  const summary = useMemo(() => summarizeExpenseVarianceLines(filteredLines), [filteredLines]);
  const hasActiveFilters = activeFilter !== 'all' || activeQuery.trim() !== '';
  const isTruncated = data.moreFlagged > 0;
  const totalAvailableLines = data.lines.length + data.moreFlagged;
  const exportLabel = isTruncated ? t('intelligence.exportCsvPartial') : t('intelligence.exportCsv');
  const exportAria = isTruncated
    ? t('intelligence.exportCsvPartialAria', {
        count: String(filteredLines.length),
        total: String(totalAvailableLines),
      })
    : t('intelligence.exportCsvAria', { count: String(filteredLines.length) });

  return (
    <>
      <p className="mb-2 text-xs text-subtle-foreground">{t('books', { regime: t(`regimes.${data.regime}`) })}</p>
      {(data.missing.previous || data.missing.average) && startsAfterBasis(data) && (
        <p className="mb-2 text-xs text-warning">{t('missing.start', { date: f.date(data.booksStart) })}</p>
      )}
      {data.missing.previous && !startsAfterBasis(data) && (
        <p className="mb-2 text-xs text-warning">{t('missing.previous')}</p>
      )}
      {data.missing.average && !startsAfterBasis(data) && (
        <p className="mb-2 text-xs text-warning">{t('missing.average')}</p>
      )}
      {data.empty ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : data.lines.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('none')}</p>
      ) : (
        <div className="space-y-3">
          <section
            aria-label={t('intelligence.kpi.label')}
            className="rounded-lg border border-border bg-muted/25 px-4 py-3"
            data-testid="variance-kpi-strip"
          >
            <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">{t('intelligence.kpi.lines')}</dt>
                <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="variance-kpi-lines">
                  {f.number(summary.lineCount)}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">{t('intelligence.kpi.priceHikes')}</dt>
                <dd className="text-sm font-semibold text-destructive tabular-nums" data-testid="variance-kpi-hikes">
                  {f.number(summary.vendorPriceHikeContributorCount)}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">{t('intelligence.kpi.totalIncrease')}</dt>
                <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="variance-kpi-increase">
                  {f.money(summary.totalIncreaseAmount, currency)}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">{t('intelligence.kpi.totalDecrease')}</dt>
                <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="variance-kpi-decrease">
                  {f.money(summary.totalDecreaseAmount, currency)}
                </dd>
              </div>
            </dl>
          </section>

          <div className="flex flex-wrap items-end justify-between gap-3" data-testid="variance-controls">
            <div className="min-w-56 flex-1 sm:max-w-xs">
              <Label htmlFor={searchId} className="text-xs text-subtle-foreground">
                {t('intelligence.searchLabel')}
              </Label>
              <Input
                ref={searchInputRef}
                id={searchId}
                type="search"
                placeholder={t('intelligence.searchPlaceholder')}
                className="mt-1 w-full min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                value={activeQuery}
                onChange={(e) => handleQueryChange(e.target.value)}
                data-testid="variance-search-input"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {hasActiveFilters && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={handleClear}
                  data-testid="variance-clear-filters"
                >
                  {t('intelligence.clearFilters')}
                </Button>
              )}
              {onExportCsv && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={csvDisabled || filteredLines.length === 0}
                  aria-label={exportAria}
                  onClick={onExportCsv}
                  data-testid="variance-export-csv"
                >
                  {exportLabel}
                </Button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label={t('intelligence.filterGroupLabel')}
              className="flex flex-wrap items-center gap-2"
              data-testid="variance-filter-chips"
            >
              {EXPENSE_VARIANCE_FILTERS.map((chip) => {
                const selected = activeFilter === chip;
                return (
                  <Button
                    key={chip}
                    type="button"
                    size="sm"
                    variant={selected ? 'default' : 'outline'}
                    aria-pressed={selected}
                    className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => handleFilterChange(chip)}
                    data-testid={`variance-chip-${chip}`}
                  >
                    {`${t(`intelligence.filters.${chip}`)} (${String(filterCounts[chip])})`}
                  </Button>
                );
              })}
            </div>
            <p className="text-xs text-subtle-foreground tabular-nums" data-testid="variance-showing-count">
              {t('intelligence.showing', {
                shown: String(filteredLines.length),
                total: String(data.lines.length),
              })}
            </p>
          </div>

          {filteredLines.length === 0 ? (
            <div
              className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground"
              data-testid="variance-filtered-empty"
            >
              <p>{t('intelligence.filteredEmpty')}</p>
              {hasActiveFilters && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-2 min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={handleClear}
                >
                  {t('intelligence.clearFilters')}
                </Button>
              )}
            </div>
          ) : (
            <div className="accounting-table-region">
              <Table className="min-w-[34rem]">
                <caption className="sr-only">{t('title')}</caption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('columns.line')}</TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('columns.amount')}
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('columns.previous')}
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('columns.average')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredLines.map((line) => (
                    <LineRow
                      key={line.code}
                      line={line}
                      note={noteOf(line.code)}
                      month={data.month}
                      bookCurrency={currency}
                      slug={slug}
                    />
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}
      {data.moreFlagged > 0 && <p className="mt-2 text-xs text-subtle-foreground">{t('more', { count: data.moreFlagged })}</p>}
      <p className="mt-3 text-xs text-subtle-foreground">
        {t('threshold', {
          amount: f.money(data.thresholds.amount, currency),
          percent: f.decimal(data.thresholds.percent, 0),
        })}
      </p>
    </>
  );
}

// The coworker's notes: none at all unless they came back used, so with AI off the card has no gap and no notice. `version` is when the figures on screen were read: the notes are asked again whenever they are,
// so they never sit beside figures they were not written from (the server keeps them by their facts, so asking again over the same lines costs no model call).
function useNotes(input: { month: string; legalEntityId?: string }, enabled: boolean, version: number) {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeExpenseVariance.explain.queryOptions({ input: { ...input, lang } });
  const explain = useQuery({ ...base, queryKey: [...base.queryKey, version], enabled, staleTime: Infinity, retry: false });
  return explain.data?.ai === 'used' ? explain.data.notes : [];
}

export interface RecurringVarianceAdvisorStripProps {
  summary: RecurringExpenseVarianceSummary;
  bookCurrency: string;
  slug?: string | undefined;
  canRequestDrafts?: boolean | undefined;
  isPreparing?: boolean | undefined;
  preparingTemplateId?: string | null | undefined;
  lastResult?: FinanceRecurringExpenseGenerateDraftsResult | null | undefined;
  prepareError?: unknown;
  onPrepareDrafts?: ((templateIds?: string[]) => void) | undefined;
  onExportCsv?: (() => void) | undefined;
  csvDisabled?: boolean | undefined;
}

function recurringStatusLabel(
  item: RecurringExpenseVarianceItem,
  t: ReturnType<typeof useTranslations<'financeOverview.variance.recurringAdvisor'>>,
  f: ReturnType<typeof useFormat>,
): string {
  if (item.status === 'price_spike') {
    return item.variancePercent !== null
      ? t('status.price_spike', { percent: f.decimal(item.variancePercent, 1) })
      : t('status.price_spikeNoPct');
  }
  return t(`status.${item.status}`);
}

/**
 * Deterministic recurring operating expense variance & month-end accrual proposal strip (Wave 28-5, #13051).
 * Works 100% with AI off; strictly proposal-only (human approves every draft in Approvals, zero auto-posting).
 */
export function RecurringVarianceAdvisorStrip({
  summary,
  bookCurrency,
  slug,
  canRequestDrafts = true,
  isPreparing = false,
  preparingTemplateId = null,
  lastResult = null,
  prepareError = null,
  onPrepareDrafts,
  onExportCsv,
  csvDisabled = false,
}: RecurringVarianceAdvisorStripProps) {
  const t = useTranslations('financeOverview.variance.recurringAdvisor');
  const f = useFormat();
  const currency = normalizeOrgCurrency(bookCurrency);

  if (summary.activeCount === 0) return null;

  const flaggedItems = summary.items.filter(
    (item) => item.status === 'missing_bill' || item.status === 'price_spike',
  );
  const actionableMissingIds = flaggedItems
    .filter(
      (item) =>
        item.status === 'missing_bill' &&
        item.accrualNeeded &&
        (item.generationStatus === 'not_generated' || item.generationStatus === 'rejected'),
    )
    .map((item) => item.templateId);
  const thresholdText = f.decimal(summary.spikeThresholdPercent, 0);

  return (
    <section
      aria-label={t('kpiLabel')}
      className="rounded-lg border border-border bg-muted/20 p-4"
      data-testid="recurring-variance-advisor"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-foreground break-words">{t('title')}</h3>
          <p className="mt-1 text-xs text-subtle-foreground break-words">
            {t('subtitle', { threshold: thresholdText })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canRequestDrafts && actionableMissingIds.length > 0 && onPrepareDrafts && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              disabled={isPreparing}
              aria-label={t('prepareAllDraftsAria', { count: String(actionableMissingIds.length) })}
              onClick={() => onPrepareDrafts(actionableMissingIds)}
              data-testid="recurring-prepare-all-accruals"
            >
              {isPreparing && preparingTemplateId === null
                ? t('preparingDraft')
                : t('prepareAllDrafts', { count: String(actionableMissingIds.length) })}
            </Button>
          )}
          {onExportCsv && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              disabled={csvDisabled || summary.items.length === 0}
              aria-label={t('exportCsvAria', { count: String(summary.items.length) })}
              onClick={onExportCsv}
              data-testid="recurring-variance-export-csv"
            >
              {t('exportCsv')}
            </Button>
          )}
        </div>
      </div>

      <dl className="mt-3 flex flex-wrap items-baseline gap-x-6 gap-y-2 border-t border-border/60 pt-3">
        <div className="flex items-baseline gap-2">
          <dt className="text-xs text-subtle-foreground">{t('kpiMissing')}</dt>
          <dd
            className={cn(
              'text-sm font-semibold tabular-nums',
              summary.missingBillCount > 0 ? 'text-warning' : 'text-foreground',
            )}
            data-testid="recurring-kpi-missing"
          >
            {f.number(summary.missingBillCount)}
          </dd>
        </div>
        <div className="flex items-baseline gap-2">
          <dt className="text-xs text-subtle-foreground">{t('kpiSpikes', { threshold: thresholdText })}</dt>
          <dd
            className={cn(
              'text-sm font-semibold tabular-nums',
              summary.priceSpikeCount > 0 ? 'text-destructive' : 'text-foreground',
            )}
            data-testid="recurring-kpi-spikes"
          >
            {f.number(summary.priceSpikeCount)}
          </dd>
        </div>
        <div className="flex items-baseline gap-2">
          <dt className="text-xs text-subtle-foreground">{t('kpiOnTrack')}</dt>
          <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="recurring-kpi-ontrack">
            {f.number(summary.onTrackCount)}
          </dd>
        </div>
        {summary.missingBillCount > 0 && (
          <div className="flex items-baseline gap-2">
            <dt className="text-xs text-subtle-foreground">{t('kpiAccrualTotal')}</dt>
            <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="recurring-kpi-accrual-total">
              {f.money(summary.totalMissingAmount, currency)}
            </dd>
          </div>
        )}
        {summary.priceSpikeCount > 0 && (
          <div className="flex items-baseline gap-2">
            <dt className="text-xs text-subtle-foreground">{t('kpiSpikeExcess')}</dt>
            <dd className="text-sm font-semibold text-destructive tabular-nums" data-testid="recurring-kpi-spike-excess">
              {f.money(summary.totalSpikeExcessAmount, currency)}
            </dd>
          </div>
        )}
      </dl>

      {!canRequestDrafts && actionableMissingIds.length > 0 && (
        <p className="mt-2 text-xs text-subtle-foreground">{t('viewerNote')}</p>
      )}

      {lastResult && (
        <div
          role="status"
          aria-live="polite"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs"
          data-testid="recurring-accrual-result"
        >
          <div className="min-w-0 space-y-0.5 break-words">
            {lastResult.created.length > 0 && (
              <p className="font-medium text-foreground">
                {t('draftsCreated', { count: lastResult.created.length })}
              </p>
            )}
            {lastResult.skipped.length > 0 && (
              <p className="text-muted-foreground">{t('draftsSkipped', { count: lastResult.skipped.length })}</p>
            )}
            {lastResult.failed.length > 0 && (
              <p className="text-destructive">{t('draftsFailed', { count: lastResult.failed.length })}</p>
            )}
          </div>
          {slug && lastResult.created.length > 0 && (
            <Link
              to="/$slug/inbox"
              params={{ slug }}
              className={
                buttonVariants({ variant: 'outline', size: 'sm' }) +
                ' min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring'
              }
              data-testid="recurring-open-approvals"
            >
              {t('openApprovalsLink')}
            </Link>
          )}
        </div>
      )}

      {prepareError != null && (
        <p role="alert" className="mt-2 text-xs text-destructive" data-testid="recurring-accrual-error">
          {errorMessage(prepareError)}
        </p>
      )}

      {flaggedItems.length === 0 ? (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="recurring-all-on-track">
          {t('allOnTrack', { count: String(summary.activeCount), threshold: thresholdText })}
        </p>
      ) : (
        <ul className="mt-3 space-y-2" data-testid="recurring-variance-list">
          {flaggedItems.map((item) => {
            const cleanLabel = sanitizeSpendDisplayText(item.label, item.expenseAccount);
            const cleanParty = sanitizeSpendDisplayText(item.partyName);
            const canPrepareItem =
              canRequestDrafts &&
              item.status === 'missing_bill' &&
              item.accrualNeeded &&
              (item.generationStatus === 'not_generated' || item.generationStatus === 'rejected');
            const isItemPreparing = isPreparing && preparingTemplateId === item.templateId;
            return (
              <li
                key={item.templateId}
                className="flex flex-col gap-2 rounded-md border border-border bg-background p-3 sm:flex-row sm:items-center sm:justify-between"
                data-testid={`recurring-variance-item-${item.templateId}`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium text-foreground break-words">{cleanLabel}</span>
                    <Badge
                      variant={item.status === 'price_spike' ? 'destructive' : 'warning'}
                      data-testid={`recurring-status-badge-${item.status}`}
                    >
                      {recurringStatusLabel(item, t, f)}
                    </Badge>
                    {item.generationStatus === 'pending_approval' && (
                      <Badge variant="secondary" data-testid={`recurring-draft-pending-${item.templateId}`}>
                        {t('draftStatus.pending_approval')}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs text-subtle-foreground break-words">
                    {`${t(`categories.${item.category}`)} · ${item.expenseAccount}`}
                    {cleanParty ? ` · ${cleanParty}` : ''}
                    {` · ${t('dueDate', { date: f.date(item.voucherDate) })}`}
                  </p>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {t('amountsLine', {
                      expected: f.money(item.expectedAmount, currency),
                      posted: f.money(item.postedAmount, currency),
                    })}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                  {canPrepareItem && onPrepareDrafts && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={isPreparing}
                      aria-label={t('prepareDraftAria', { label: cleanLabel })}
                      onClick={() => onPrepareDrafts([item.templateId])}
                      data-testid={`recurring-prepare-draft-${item.templateId}`}
                    >
                      {isItemPreparing ? t('preparingDraft') : t('prepareDraft')}
                    </Button>
                  )}
                  {slug && item.generationStatus === 'pending_approval' && (
                    <Link
                      to="/$slug/inbox"
                      params={{ slug }}
                      aria-label={t('reviewInInboxAria', { label: cleanLabel })}
                      className={
                        buttonVariants({ variant: 'outline', size: 'sm' }) +
                        ' min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring'
                      }
                      data-testid={`recurring-review-inbox-${item.templateId}`}
                    >
                      {t('reviewInInbox')}
                    </Link>
                  )}
                  {slug && item.status === 'price_spike' && (
                    <Link
                      to="/$slug/ledger"
                      params={{ slug }}
                      search={{ period: summary.month, report: 'generalLedger', account: item.expenseAccount }}
                      aria-label={t('openLedgerAria', { code: item.expenseAccount })}
                      className={
                        buttonVariants({ variant: 'outline', size: 'sm' }) +
                        ' min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring'
                      }
                      data-testid={`recurring-open-ledger-${item.templateId}`}
                    >
                      {t('openLedger')}
                    </Link>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function ExpenseVarianceCard({
  slug,
  legalEntityId,
  ready,
}: {
  slug?: string | undefined;
  legalEntityId?: string | undefined;
  ready: boolean;
}) {
  const t = useTranslations('financeOverview.variance');
  const tRec = useTranslations('financeOverview.variance.recurringAdvisor');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const qc = useQueryClient();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const activeSlug = slug ?? params?.slug ?? '';
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const today = vietnamToday();
  const [month, setMonth] = useState(() => defaultMonth(today));
  const [filter, setFilter] = useState<ExpenseVarianceFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  const [recurringExportedCount, setRecurringExportedCount] = useState<number | null>(null);
  const [preparingTemplateId, setPreparingTemplateId] = useState<string | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug: activeSlug, legalEntityId }));

  const prepareAccrualsMutation = useMutation({
    mutationFn: async (templateIds?: string[]) => {
      setPreparingTemplateId(templateIds && templateIds.length === 1 ? (templateIds[0] ?? null) : null);
      return orpc.financeExpenseBudgets.generateDrafts.call({
        month,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(templateIds && templateIds.length > 0 ? { templateIds } : {}),
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.templatesList.key() });
    },
    onSettled: () => {
      setPreparingTemplateId(null);
    },
  });

  if (seenScope.slug !== activeSlug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug: activeSlug, legalEntityId });
    setFilter('all');
    setSearchQuery('');
    setExportedCount(null);
    setRecurringExportedCount(null);
    setPreparingTemplateId(null);
  }

  const resetPrepareAccruals = prepareAccrualsMutation.reset;
  useEffect(() => {
    resetPrepareAccruals();
    if (searchInputRef.current) {
      searchInputRef.current.value = '';
    }
  }, [activeSlug, legalEntityId, month, resetPrepareAccruals]);

  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak a previous tenant's book currency, variance lines, or CSV export across org switch.
  const orgMatchesSlug = Boolean(activeSlug) && org.data?.slug === activeSlug;
  const canRequestDrafts = orgMatchesSlug && org.data?.role !== 'viewer';
  const input = { month, ...(legalEntityId ? { legalEntityId } : {}) };
  const read = useQuery({
    ...orpc.financeExpenseVariance.get.queryOptions({ input }),
    enabled: ready && orgMatchesSlug,
  });
  const recurringRead = useQuery({
    ...orpc.financeExpenseBudgets.templatesList.queryOptions({ input }),
    enabled: ready && orgMatchesSlug,
  });
  const scopedData = orgMatchesSlug ? read.data : undefined;
  const scopedRecurringSummary = orgMatchesSlug ? recurringRead.data?.varianceSummary : undefined;
  const notes = useNotes(
    input,
    ready && orgMatchesSlug && scopedData !== undefined && scopedData.lines.length > 0,
    read.dataUpdatedAt,
  );
  const bookCurrency = orgMatchesSlug
    ? normalizeOrgCurrency(org.data?.baseCurrency ?? orgCurrency)
    : 'VND';

  const handleMonthChange = (nextMonth: string) => {
    setMonth(nextMonth);
    setExportedCount(null);
    setRecurringExportedCount(null);
  };

  const handleExportRecurringCsv = () => {
    if (!orgMatchesSlug || !scopedRecurringSummary || scopedRecurringSummary.items.length === 0) return;
    const csv = buildRecurringExpenseVarianceCsv({
      summary: scopedRecurringSummary,
      bookCurrency,
      labels: {
        headers: {
          month: tRec('csvHeaders.month'),
          template: tRec('csvHeaders.template'),
          category: tRec('csvHeaders.category'),
          account: tRec('csvHeaders.account'),
          supplier: tRec('csvHeaders.supplier'),
          currency: tRec('csvHeaders.currency'),
          expectedAmount: tRec('csvHeaders.expectedAmount'),
          postedAmount: tRec('csvHeaders.postedAmount'),
          varianceAmount: tRec('csvHeaders.varianceAmount'),
          variancePercent: tRec('csvHeaders.variancePercent'),
          status: tRec('csvHeaders.status'),
          draftStatus: tRec('csvHeaders.draftStatus'),
          dueDate: tRec('csvHeaders.dueDate'),
        },
        categoryLabel: (cat) => tRec(`categories.${cat}`),
        statusLabel: (status) => {
          if (status === 'price_spike') return tRec('status.price_spikeNoPct');
          return tRec(`status.${status}`);
        },
        draftStatusLabel: (draftStatus) => tRec(`draftStatus.${draftStatus}`),
      },
    });
    const filename = recurringExpenseVarianceCsvFilename({
      orgSlug: activeSlug,
      month: scopedRecurringSummary.month,
    });
    if (downloadSpendAnomalyCsv(filename, csv)) {
      setRecurringExportedCount(scopedRecurringSummary.items.length);
    }
  };

  const handleFilterChange = (next: ExpenseVarianceFilter) => {
    setFilter(next);
    setExportedCount(null);
  };

  const handleSearchChange = (next: string) => {
    setSearchQuery(next);
    setExportedCount(null);
  };

  const handleClearFilters = () => {
    setFilter('all');
    setSearchQuery('');
    setExportedCount(null);
    if (searchInputRef.current) {
      searchInputRef.current.value = '';
    }
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug || !scopedData) return;
    // Evaluate synchronously against the live input DOM value so there is zero deferred-query lag.
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : searchQuery;
    const liveLines = filterExpenseVarianceLines(scopedData.lines, {
      filter,
      query: liveQuery,
    });
    if (liveLines.length === 0) return;

    const csv = buildExpenseVarianceCsv({
      month: scopedData.month,
      bookCurrency,
      lines: liveLines,
      labels: {
        headers: {
          period: t('intelligence.csvHeaders.period'),
          accountCode: t('intelligence.csvHeaders.accountCode'),
          accountName: t('intelligence.csvHeaders.accountName'),
          direction: t('intelligence.csvHeaders.direction'),
          currency: t('intelligence.csvHeaders.currency'),
          currentAmount: t('intelligence.csvHeaders.currentAmount'),
          previousBasis: t('intelligence.csvHeaders.previousBasis'),
          previousChange: t('intelligence.csvHeaders.previousChange'),
          previousPercent: t('intelligence.csvHeaders.previousPercent'),
          averageBasis: t('intelligence.csvHeaders.averageBasis'),
          averageChange: t('intelligence.csvHeaders.averageChange'),
          averagePercent: t('intelligence.csvHeaders.averagePercent'),
          vouchers: t('intelligence.csvHeaders.vouchers'),
          driftClassification: t('intelligence.csvHeaders.driftClassification'),
          topContributors: t('intelligence.csvHeaders.topContributors'),
        },
        directionLabel: (line) => t(`direction.${line.isNew ? 'new' : line.direction}`),
        driftLabel: (kind, percent) => formatDriftText({ kind, percent, change: '0' }, t, f),
        contributorSummary: (contributor, drift) => {
          const cleanName = sanitizeSpendDisplayText(contributor.name);
          const cleanDescription = sanitizeSpendDisplayText(contributor.description);
          const who =
            contributor.kind === 'supplier'
              ? cleanName || t('contributors.supplierUnknown')
              : cleanDescription || (contributor.entryDate ? f.date(contributor.entryDate) : '');
          const driftSuffix = drift ? ` [${formatDriftText(drift, t, f)}]` : '';
          return `${who} (${contributor.amount})${driftSuffix}`;
        },
      },
    });
    const filename = expenseVarianceCsvFilename({
      orgSlug: activeSlug,
      month: scopedData.month,
      filter,
      partial: scopedData.moreFlagged > 0,
    });
    if (downloadSpendAnomalyCsv(filename, csv)) {
      setExportedCount(liveLines.length);
    }
  };

  return (
    <section aria-labelledby="overview-variance" className="mt-8" data-testid="expense-variance">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="overview-variance" className="text-sm font-semibold">
            {t('title')}
          </h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <label className="flex items-center gap-2 text-xs text-subtle-foreground">
          <span className="whitespace-nowrap">{t('month.label')}</span>
          <NativeSelect
            className="min-h-11 w-40 md:min-h-8 pointer-coarse:[&_select]:min-h-11"
            value={month}
            onChange={(e) => handleMonthChange(e.target.value)}
          >
            {pickerMonths(today).map((m) => (
              <NativeSelectOption key={m} value={m}>
                {t('month.option', { month: m.slice(5), year: m.slice(0, 4) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
      </div>
      <Card className="mt-3 p-4">
        {/* Always on the page: a new month is announced when its figures are in. The line is what the card compares, and says it is reading until then. */}
        <p
          className={scopedData && !read.isError ? 'mb-2 text-xs text-subtle-foreground' : 'sr-only'}
          role="status"
          aria-live="polite"
          data-testid="expense-variance-live-status"
        >
          {org.isError && !org.data
            ? ''
            : !orgMatchesSlug
              ? t('loading')
              : read.isError
                ? ''
                : scopedData
                  ? t('compared', {
                      month: monthText(scopedData.month),
                      previous: monthText(scopedData.previousMonth),
                      from: monthText(scopedData.averageMonths[0] ?? scopedData.previousMonth),
                      to: monthText(scopedData.averageMonths[2] ?? scopedData.previousMonth),
                    })
                  : t('loading')}
        </p>
        <p className="sr-only" role="status" aria-live="polite" data-testid="expense-variance-export-status">
          {exportedCount !== null ? t('intelligence.exportedCsvStatus', { count: String(exportedCount) }) : ''}
        </p>
        <p className="sr-only" role="status" aria-live="polite" data-testid="recurring-variance-export-status">
          {recurringExportedCount !== null
            ? tRec('exportedCsvStatus', { count: String(recurringExportedCount) })
            : ''}
        </p>
        {org.isError && !org.data ? (
          <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />
        ) : orgMatchesSlug && read.isError ? (
          <LoadError error={read.error} refetch={read.refetch} isFetching={read.isFetching} />
        ) : !scopedData ? (
          <div aria-busy="true" className="accounting-shimmer" data-testid="expense-variance-skeleton">
            <Skeleton className="mb-2 h-3 w-2/3" />
            <Skeleton className="mb-2 h-3 w-1/3" />
            <TableSkeleton columns={4} rows={4} className="rounded-none border-0" rowClassName="min-h-16 py-3" />
          </div>
        ) : (
          <div className="accounting-entry-reveal flex flex-col gap-(--card-spacing)">
            {scopedRecurringSummary && scopedRecurringSummary.activeCount > 0 && (
              <RecurringVarianceAdvisorStrip
                summary={scopedRecurringSummary}
                bookCurrency={bookCurrency}
                slug={activeSlug}
                canRequestDrafts={canRequestDrafts}
                isPreparing={prepareAccrualsMutation.isPending}
                preparingTemplateId={preparingTemplateId}
                lastResult={orgMatchesSlug ? (prepareAccrualsMutation.data ?? null) : null}
                prepareError={orgMatchesSlug ? prepareAccrualsMutation.error : null}
                onPrepareDrafts={(ids) => prepareAccrualsMutation.mutate(ids)}
                onExportCsv={handleExportRecurringCsv}
                csvDisabled={!orgMatchesSlug}
              />
            )}
            <VarianceTable
              data={scopedData}
              notes={notes}
              slug={activeSlug}
              bookCurrency={bookCurrency}
              filter={filter}
              onFilterChange={handleFilterChange}
              searchQuery={searchQuery}
              onSearchQueryChange={handleSearchChange}
              searchInputRef={searchInputRef}
              onClearFilters={handleClearFilters}
              onExportCsv={handleExportCsv}
              csvDisabled={!orgMatchesSlug}
            />
          </div>
        )}
      </Card>
    </section>
  );
}
