// SPDX-License-Identifier: AGPL-3.0-only
// The overdue receivables by invoice, for the year-end review of doubtful debts (#6881; Global pack parity, search/filter, decimal.js KPI, and formula-safe CSV #12571), on the Kế toán Tổng quan of a company:
// the longer bands (under 6 months, 6 months to under 1 year, 1 to under 2 years, 2 to under 3 years, 3 years or more) and each overdue invoice, read from the books (finance.receivable.review).
// A deterministic review aid (works 100% with AI off; zero coworker chat UI): nothing is posted or provided for, Vietnam orgs keep Circular 48/2019/TT-BTC Art. 6 reference wording while Global orgs see
// international allowance-review framing (ASC 326 / FRS 102 / IFRS for SMEs), and a person (the accountant) decides which debts to provide for. Every role reads. A household has no such list.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import {
  isGlobalPack,
  RECEIVABLE_REVIEW_BANDS,
  type ReceivableReview,
  type ReceivableReviewBand,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, ErrorText, LoadError, TableSkeleton } from '../components/ui.tsx';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { apiFetch, errorMessage, orpc } from '../lib/api.ts';
import {
  arCollectionPriorityCsvFilename,
  buildArCollectionPriorityCsv,
  buildCustomerFollowUpQueue,
  customerPriorityKey,
  downloadArCollectionPriorityCsv,
  filterCustomerFollowUpQueue,
  summarizeCustomerFollowUpQueue,
  type CollectionPriorityTier,
} from '../lib/ar-collection-intelligence.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';
import { sanitizeDownloadFilename } from '../lib/save-file.ts';
import {
  buildReceivableReviewCsv,
  downloadReceivableReviewCsv,
  filterReceivableReviewInvoices,
  RECEIVABLE_REVIEW_FILTER_BANDS,
  receivableReviewCsvFilename,
  summarizeReceivableReviewInvoices,
  type ReceivableReviewBandFilter,
  type ReceivableReviewInvoiceRow,
} from '../lib/receivable-review-csv.ts';

// How many invoices are past their due date, over every band (the list itself may be cut short).
const overdueInvoices = (data: ReceivableReview): number =>
  data.bands.filter((b) => b.band !== 'not_due').reduce((sum, b) => sum + b.count, 0);

export type ReceivableReviewViewMode = 'invoices' | 'priority_queue';

const PRIORITY_TIER_BADGE_VARIANT: Record<CollectionPriorityTier, 'destructive' | 'warning' | 'brand' | 'outline'> = {
  critical: 'destructive',
  high: 'warning',
  standard: 'brand',
  watch: 'outline',
};

interface ReceivableReviewTableProps {
  data: ReceivableReview;
  slug?: string | undefined;
  isGlobalOrg?: boolean | undefined;
  bookCurrency?: string | undefined;
  searchQuery?: string | undefined;
  onSearchQueryChange?: ((value: string) => void) | undefined;
  searchInputRef?: RefObject<HTMLInputElement | null> | undefined;
  bandFilter?: ReceivableReviewBandFilter | undefined;
  onBandFilterChange?: ((band: ReceivableReviewBandFilter) => void) | undefined;
  onClearFilters?: (() => void) | undefined;
  viewMode?: ReceivableReviewViewMode | undefined;
  onViewModeChange?: ((mode: ReceivableReviewViewMode) => void) | undefined;
}

// The bands, interactive search/filter/KPI strip, priority queue toggle, and overdue receivables of one read.
export function ReceivableReviewTable({
  data,
  slug,
  isGlobalOrg,
  bookCurrency,
  searchQuery = '',
  onSearchQueryChange,
  searchInputRef,
  bandFilter = 'all',
  onBandFilterChange,
  onClearFilters,
  viewMode = 'invoices',
  onViewModeChange,
}: ReceivableReviewTableProps) {
  const t = useTranslations('financeOverview.receivableReview');
  const f = useFormat();
  const isGlobal = isGlobalOrg ?? data.localizationPack === 'global';
  const currency = bookCurrency ?? data.currency;
  const formatMoney = (value: string) => (currency ? f.money(value, currency) : f.money(value));
  const formatInvoiceLabel = useCallback(
    (invoice: ReceivableReviewInvoiceRow) =>
      invoice.opening ? t('openingInvoiceName', { number: invoice.number }) : `${invoice.series} ${invoice.number}`.trim(),
    [t],
  );

  const overdueCount = overdueInvoices(data);
  const filteredInvoices = useMemo(
    () =>
      filterReceivableReviewInvoices(data.invoices, {
        query: searchQuery,
        band: bandFilter,
        formatInvoiceLabel,
      }),
    [data.invoices, searchQuery, bandFilter, formatInvoiceLabel],
  );
  const summary = useMemo(
    () => summarizeReceivableReviewInvoices(filteredInvoices, data.bands),
    [filteredInvoices, data.bands],
  );
  // Score customers once over ALL loaded invoices so active search/aging-band filters never downgrade a customer's risk profile.
  const allPriorityRows = useMemo(
    () => buildCustomerFollowUpQueue(data.invoices, { isGlobal, asOf: data.asOf }),
    [data.invoices, isGlobal, data.asOf],
  );
  const priorityRows = useMemo(
    () => filterCustomerFollowUpQueue(allPriorityRows, filteredInvoices),
    [allPriorityRows, filteredInvoices],
  );
  const prioritySummary = useMemo(
    () => (viewMode === 'priority_queue' ? summarizeCustomerFollowUpQueue(priorityRows) : null),
    [priorityRows, viewMode],
  );
  const bandCounts = useMemo(() => {
    const counts = new Map<ReceivableReviewBandFilter, number>();
    counts.set('all', data.invoices.length);
    for (const invoice of data.invoices) {
      if (invoice.band === 'not_due') continue;
      counts.set(invoice.band, (counts.get(invoice.band) ?? 0) + 1);
    }
    return counts;
  }, [data.invoices]);
  const hasActiveFilters = searchQuery.trim() !== '' || bandFilter !== 'all';

  return (
    <>
      <p className="mb-3 text-xs text-warning" data-testid="receivable-review-caution">
        {isGlobal ? t('cautionGlobal') : t('caution')}
      </p>
      <div className="accounting-table-region accounting-stacked-cv">
        <DataTable head={[t('colBand'), t('colCount'), t('colAmount'), t('colReference')]} stacked>
          {RECEIVABLE_REVIEW_BANDS.map((band) => {
            const row = data.bands.find((b) => b.band === band);
            if (!row) return null;
            return (
              <TableRow key={band} data-testid={`receivable-review-band-${band}`}>
                <TableCell className="font-medium" data-label={t('colBand')}>
                  {t(`band.${band}`)}
                </TableCell>
                <TableCell className="tabular-nums" data-label={t('colCount')}>
                  {row.count}
                </TableCell>
                <TableCell className="tabular-nums" data-label={t('colAmount')}>
                  {formatMoney(row.amount)}
                </TableCell>
                <TableCell className="tabular-nums text-muted-foreground" data-label={t('colReference')}>
                  {row.referencePercent === null || row.referenceAmount === null
                    ? t('noReference')
                    : t('reference', { percent: row.referencePercent, amount: formatMoney(row.referenceAmount) })}
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      </div>
      <p className="mt-2 text-xs text-muted-foreground" data-testid="receivable-review-totals">
        {t('totals', { overdue: formatMoney(data.overdueTotal), reference: formatMoney(data.referenceTotal) })}
      </p>
      {!isZeroAmount(data.undated) && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="receivable-review-undated">
          {t('undated', { amount: formatMoney(data.undated) })}
        </p>
      )}
      {overdueCount === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="receivable-review-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <h3 className="text-xs font-semibold text-muted-foreground">{t('listTitle')}</h3>
              {data.invoices.length > 0 && onViewModeChange && (
                <div
                  role="group"
                  aria-label={t('collectionIntelligence.viewToggleLabel')}
                  className="flex flex-wrap items-center gap-2"
                  data-testid="receivable-review-view-toggle"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant={viewMode === 'invoices' ? 'default' : 'outline'}
                    aria-pressed={viewMode === 'invoices'}
                    className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onViewModeChange('invoices')}
                    data-testid="receivable-review-view-invoices"
                  >
                    {t('collectionIntelligence.viewInvoices')} ({filteredInvoices.length})
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={viewMode === 'priority_queue' ? 'default' : 'outline'}
                    aria-pressed={viewMode === 'priority_queue'}
                    className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onViewModeChange('priority_queue')}
                    data-testid="receivable-review-view-priority"
                  >
                    {t('collectionIntelligence.viewPriorityQueue')} ({priorityRows.length})
                  </Button>
                </div>
              )}
            </div>
            {data.invoices.length > 0 && (
              <p className="text-xs text-subtle-foreground tabular-nums" data-testid="receivable-review-showing-count">
                {t('kpi.showing', {
                  shown: String(filteredInvoices.length),
                  total: String(data.invoices.length),
                })}
              </p>
            )}
          </div>
          {data.invoices.length > 0 && (
            <>
              <div className="flex flex-wrap items-end gap-3" data-testid="receivable-review-controls">
                <div className="min-w-56 flex-1 sm:max-w-xs">
                  <Label htmlFor="receivable-review-search-input" className="text-xs text-subtle-foreground">
                    {t('searchLabel')}
                  </Label>
                  <Input
                    ref={searchInputRef}
                    id="receivable-review-search-input"
                    type="search"
                    placeholder={t('searchPlaceholder')}
                    className="mt-1 w-full min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    value={searchQuery}
                    onChange={(e) => onSearchQueryChange?.(e.target.value)}
                    data-testid="receivable-review-search"
                  />
                </div>
                {hasActiveFilters && onClearFilters && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={onClearFilters}
                    data-testid="receivable-review-clear-filters"
                  >
                    {t('clearFilters')}
                  </Button>
                )}
              </div>
              <div
                role="group"
                aria-label={t('bandFilterLabel')}
                className="flex flex-wrap items-center gap-2"
                data-testid="receivable-review-band-chips"
              >
                {RECEIVABLE_REVIEW_FILTER_BANDS.map((chip) => {
                  const selected = bandFilter === chip;
                  const count = bandCounts.get(chip) ?? 0;
                  const label = chip === 'all' ? t('bandAll') : t(`band.${chip}`);
                  return (
                    <Button
                      key={chip}
                      type="button"
                      size="sm"
                      variant={selected ? 'default' : 'outline'}
                      aria-pressed={selected}
                      className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => onBandFilterChange?.(chip)}
                      data-testid={`receivable-review-chip-${chip}`}
                    >
                      {label} ({count})
                    </Button>
                  );
                })}
              </div>
              <section
                aria-label={t('kpi.label')}
                className="rounded-lg border border-border bg-muted/25 px-4 py-3"
                data-testid="receivable-review-kpi-strip"
              >
                <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
                  <div className="flex items-baseline gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('kpi.invoices')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="receivable-review-kpi-count">
                      {f.number(summary.invoiceCount)}
                    </dd>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('kpi.customers')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="receivable-review-kpi-customers">
                      {f.number(summary.customerCount)}
                    </dd>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('kpi.overdueExposure')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="receivable-review-kpi-exposure">
                      {formatMoney(summary.overdueExposure)}
                    </dd>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('kpi.referenceAllowance')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="receivable-review-kpi-reference">
                      {formatMoney(summary.referenceAllowance)}
                    </dd>
                  </div>
                </dl>
              </section>
            </>
          )}
          {filteredInvoices.length === 0 ? (
            <div className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground" data-testid="receivable-review-filtered-empty">
              <p>{t('filteredEmpty')}</p>
              {hasActiveFilters && onClearFilters && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-2 min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={onClearFilters}
                >
                  {t('clearFilters')}
                </Button>
              )}
            </div>
          ) : viewMode === 'priority_queue' && prioritySummary ? (
            <div className="space-y-3" data-testid="ar-collection-priority-queue">
              <section
                aria-label={t('collectionIntelligence.summaryLabel')}
                className="rounded-lg border border-border bg-muted/25 px-4 py-3"
                data-testid="ar-collection-priority-summary"
              >
                <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
                  <div className="flex items-baseline gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('collectionIntelligence.summaryCustomers')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="ar-priority-summary-customers">
                      {f.number(prioritySummary.customerCount)}
                    </dd>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('collectionIntelligence.summaryCriticalHigh')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="ar-priority-summary-urgent">
                      {f.number(prioritySummary.criticalCount + prioritySummary.highCount)}
                    </dd>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('collectionIntelligence.summaryChronic')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="ar-priority-summary-chronic">
                      {f.number(prioritySummary.chronicLatePayerCount)}
                    </dd>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('collectionIntelligence.summaryWeightedDays')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="ar-priority-summary-weighted-days">
                      {t('collectionIntelligence.daysUnit', {
                        days: f.decimal(prioritySummary.portfolioWeightedAvgDaysOverdue, 1),
                      })}
                    </dd>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('collectionIntelligence.summaryExposure')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="ar-priority-summary-exposure">
                      {formatMoney(prioritySummary.totalOverdueExposure)}
                    </dd>
                  </div>
                </dl>
                <p className="mt-2 text-xs text-subtle-foreground" data-testid="ar-collection-cadence-scope">
                  {isGlobal ? t('collectionIntelligence.cadenceScopeGlobal') : t('collectionIntelligence.cadenceScopeVn')}
                </p>
                {data.truncated && (
                  <p className="mt-1.5 text-xs text-warning" data-testid="ar-collection-priority-truncated">
                    {t('collectionIntelligence.truncatedPriorityNotice')}
                  </p>
                )}
              </section>
              <div className="accounting-table-region accounting-stacked-cv">
                <DataTable
                  head={[
                    t('collectionIntelligence.colCustomer'),
                    t('collectionIntelligence.colPriority'),
                    t('collectionIntelligence.colWeightedDays'),
                    t('collectionIntelligence.colExposure'),
                    t('collectionIntelligence.colCadence'),
                    t('collectionIntelligence.colAction'),
                  ]}
                  stacked
                >
                  {priorityRows.map((row) => (
                    <TableRow key={customerPriorityKey(row)} data-testid="ar-collection-priority-row">
                      <TableCell className="font-medium" data-label={t('collectionIntelligence.colCustomer')}>
                        <div>{row.partyName}</div>
                        <div className="text-xs font-normal text-subtle-foreground">
                          {row.overdueInvoiceCount === 1
                            ? t('collectionIntelligence.invoiceCountSingle')
                            : t('collectionIntelligence.invoiceCount', { count: String(row.overdueInvoiceCount) })}
                        </div>
                      </TableCell>
                      <TableCell data-label={t('collectionIntelligence.colPriority')}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={PRIORITY_TIER_BADGE_VARIANT[row.priorityTier]}
                            data-testid={`ar-collection-tier-${row.priorityTier}`}
                          >
                            {t(`collectionIntelligence.tier.${row.priorityTier}`)}
                          </Badge>
                          {row.collectionPaused && row.pausedUntil && (
                            <Badge variant="outline" data-testid="ar-collection-paused-badge">
                              {t('collectionIntelligence.pausedUntil', { date: f.date(row.pausedUntil) })}
                            </Badge>
                          )}
                          {row.chronicLatePayer && (
                            <Badge variant="destructive" data-testid="ar-collection-chronic-badge">
                              {t('collectionIntelligence.chronicLatePayer')}
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="tabular-nums" data-label={t('collectionIntelligence.colWeightedDays')}>
                        <div>
                          {t('collectionIntelligence.weightedDaysValue', {
                            days: f.decimal(row.weightedAvgDaysOverdue, 1),
                          })}
                        </div>
                        <div className="text-xs text-subtle-foreground">
                          {t('collectionIntelligence.oldestDaysValue', { days: String(row.oldestDaysOverdue) })}
                        </div>
                      </TableCell>
                      <TableCell className="tabular-nums font-medium" data-label={t('collectionIntelligence.colExposure')}>
                        {formatMoney(row.totalOverdueExposure)}
                      </TableCell>
                      <TableCell data-label={t('collectionIntelligence.colCadence')}>
                        <div className="text-xs font-medium text-foreground">
                          {row.collectionPaused && row.pausedUntil
                            ? t('collectionIntelligence.pausedUntil', { date: f.date(row.pausedUntil) })
                            : t(`collectionIntelligence.cadence.${row.cadenceStep}`)}
                        </div>
                        <div className="text-xs text-subtle-foreground">
                          {t(isGlobal ? 'collectionIntelligence.channelGlobal' : 'collectionIntelligence.channelVn')}
                        </div>
                      </TableCell>
                      <TableCell data-label={t('collectionIntelligence.colAction')}>
                        {slug ? (
                          <Link
                            to="/$slug/payment-reminders"
                            params={{ slug }}
                            aria-label={t('collectionIntelligence.openRemindersAria', { customer: row.partyName })}
                            className={buttonVariants({
                              variant: 'outline',
                              size: 'sm',
                              className: 'min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring',
                            })}
                            data-testid="ar-collection-open-reminders"
                          >
                            {t('collectionIntelligence.openReminders')}
                          </Link>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              </div>
            </div>
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
              <DataTable head={[t('colCustomer'), t('colInvoice'), t('colDue'), t('colOverdue'), t('colAmount'), t('colBand')]} stacked>
                {filteredInvoices.map((i) => (
                  <TableRow key={i.documentId} data-testid="receivable-review-row">
                    <TableCell className="font-medium" data-label={t('colCustomer')}>
                      {i.partyName}
                    </TableCell>
                    <TableCell data-label={t('colInvoice')}>{formatInvoiceLabel(i)}</TableCell>
                    <TableCell className="tabular-nums" data-label={t('colDue')}>
                      {f.date(i.dueDate)}
                    </TableCell>
                    <TableCell className="tabular-nums" data-label={t('colOverdue')}>
                      {t('overdueFor', { days: String(i.daysOverdue), months: String(i.monthsOverdue) })}
                    </TableCell>
                    <TableCell className="tabular-nums" data-label={t('colAmount')}>
                      {formatMoney(i.amountDue)}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground" data-label={t('colBand')}>
                      {t(`band.${i.band}`)}
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          )}
        </div>
      )}
      {data.truncated && (
        <p className="mt-2 text-xs text-warning" data-testid="receivable-review-truncated">
          {t('truncated')}
        </p>
      )}
    </>
  );
}

export function ReceivableReviewCard({
  slug,
  legalEntityId,
  ready,
}: {
  slug?: string | undefined;
  legalEntityId?: string | undefined;
  ready: boolean;
}) {
  const t = useTranslations('financeOverview.receivableReview');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const activeSlug = slug ?? params?.slug ?? '';
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [bandFilter, setBandFilter] = useState<ReceivableReviewBandFilter>('all');
  const [viewMode, setViewMode] = useState<ReceivableReviewViewMode>('invoices');
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  const [exportedPriorityCount, setExportedPriorityCount] = useState<number | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug: activeSlug, legalEntityId }));
  if (seenScope.slug !== activeSlug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug: activeSlug, legalEntityId });
    setSearchQuery('');
    setBandFilter('all');
    setViewMode('invoices');
    setExportedCount(null);
    setExportedPriorityCount(null);
  }

  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak a previous org's Global pack, book currency, rows, or exports across a tenant switch.
  const orgMatchesSlug = Boolean(activeSlug) && org.data?.slug === activeSlug;
  const read = useQuery({
    ...orpc.financeReceivableReview.get.queryOptions({ input: legalEntityId ? { legalEntityId } : {} }),
    enabled: ready && orgMatchesSlug,
  });
  const scopedData = orgMatchesSlug ? read.data : undefined;
  const isGlobalOrg = orgMatchesSlug && (isGlobalPack(org.data) || scopedData?.localizationPack === 'global');
  const bookCurrency = orgMatchesSlug
    ? normalizeOrgCurrency(scopedData?.currency ?? org.data?.baseCurrency ?? orgCurrency)
    : 'VND';

  const formatInvoiceLabel = useCallback(
    (invoice: ReceivableReviewInvoiceRow) =>
      invoice.opening ? t('openingInvoiceName', { number: invoice.number }) : `${invoice.series} ${invoice.number}`.trim(),
    [t],
  );

  const filteredInvoices = useMemo(
    () =>
      scopedData
        ? filterReceivableReviewInvoices(scopedData.invoices, {
            query: searchQuery,
            band: bandFilter,
            formatInvoiceLabel,
          })
        : [],
    [scopedData, searchQuery, bandFilter, formatInvoiceLabel],
  );
  const allPriorityCustomers = useMemo(
    () =>
      scopedData
        ? buildCustomerFollowUpQueue(scopedData.invoices, { isGlobal: isGlobalOrg, asOf: scopedData.asOf })
        : [],
    [scopedData, isGlobalOrg],
  );
  const filteredPriorityCustomers = useMemo(
    () => filterCustomerFollowUpQueue(allPriorityCustomers, filteredInvoices),
    [allPriorityCustomers, filteredInvoices],
  );

  // The whole list as an Excel file for the year-end working papers (#6894, #12571); it carries the same reference-only caution.
  const download = useMutation({
    mutationFn: async () => {
      if (!orgMatchesSlug) return;
      const response = await apiFetch(`/api/export/receivable-review.xlsx?${exportQuery({}, legalEntityId)}`);
      const url = URL.createObjectURL(await response.blob());
      let anchor: HTMLAnchorElement | null = null;
      let clicked = false;
      let revokeScheduled = false;
      try {
        anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = sanitizeDownloadFilename(
          t(isGlobalOrg ? 'exportFileGlobal' : 'exportFile', { org: activeSlug || 'org' }),
        );
        anchor.rel = 'noopener noreferrer';
        if (anchor.style && typeof anchor.style === 'object') {
          anchor.style.display = 'none';
        }
        // Attached for the click and revoked a moment later: some browsers start the download asynchronously.
        document.body.appendChild(anchor);
        anchor.click();
        clicked = true;
      } finally {
        try {
          if (anchor && typeof anchor.remove === 'function') {
            anchor.remove();
          } else if (anchor?.parentNode && typeof anchor.parentNode.removeChild === 'function') {
            anchor.parentNode.removeChild(anchor);
          }
        } catch {
          // Best-effort DOM cleanup so click errors are not masked.
        }
        if (clicked && typeof setTimeout === 'function') {
          try {
            setTimeout(() => {
              URL.revokeObjectURL(url);
            }, 100);
            revokeScheduled = true;
          } catch {
            // Fall through to immediate revoke below.
          }
        }
        if (!revokeScheduled) {
          URL.revokeObjectURL(url);
        }
      }
    },
  });
  const resetDownload = download.reset;
  useEffect(() => {
    resetDownload();
  }, [activeSlug, legalEntityId, resetDownload]);

  function handleSearchChange(next: string) {
    setSearchQuery(next);
    setExportedCount(null);
    setExportedPriorityCount(null);
  }

  function handleBandChange(next: ReceivableReviewBandFilter) {
    setBandFilter(next);
    setExportedCount(null);
    setExportedPriorityCount(null);
  }

  function handleViewModeChange(next: ReceivableReviewViewMode) {
    setViewMode(next);
    setExportedCount(null);
    setExportedPriorityCount(null);
  }

  function handleClearFilters() {
    setSearchQuery('');
    setBandFilter('all');
    setExportedCount(null);
    setExportedPriorityCount(null);
  }

  function handleExportPriorityCsv() {
    if (!orgMatchesSlug || !scopedData) return;
    // Evaluate synchronously against the live input value while preserving full customer scores from all loaded invoices.
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : searchQuery;
    const liveInvoices = filterReceivableReviewInvoices(scopedData.invoices, {
      query: liveQuery,
      band: bandFilter,
      formatInvoiceLabel,
    });
    const livePriorityRows = filterCustomerFollowUpQueue(allPriorityCustomers, liveInvoices);
    if (livePriorityRows.length === 0) return;
    const csv = buildArCollectionPriorityCsv(livePriorityRows, {
      asOf: scopedData.asOf,
      currency: bookCurrency,
      labels: {
        headers: {
          asOf: t('collectionIntelligence.csvHeaders.asOf'),
          customer: t('collectionIntelligence.csvHeaders.customer'),
          priorityTier: t('collectionIntelligence.csvHeaders.priorityTier'),
          chronicLatePayer: t('collectionIntelligence.csvHeaders.chronicLatePayer'),
          collectionStatus: t('collectionIntelligence.csvHeaders.collectionStatus'),
          overdueInvoices: t('collectionIntelligence.csvHeaders.overdueInvoices'),
          oldestDaysOverdue: t('collectionIntelligence.csvHeaders.oldestDaysOverdue'),
          weightedAvgDaysOverdue: t('collectionIntelligence.csvHeaders.weightedAvgDaysOverdue'),
          earliestDueDate: t('collectionIntelligence.csvHeaders.earliestDueDate'),
          currency: t('collectionIntelligence.csvHeaders.currency'),
          totalOverdueExposure: t('collectionIntelligence.csvHeaders.totalOverdueExposure'),
          recommendedCadence: t('collectionIntelligence.csvHeaders.recommendedCadence'),
          recommendedChannel: t('collectionIntelligence.csvHeaders.recommendedChannel'),
        },
        tierLabel: (tier) => t(`collectionIntelligence.tier.${tier}`),
        cadenceLabel: (step) => t(`collectionIntelligence.cadence.${step}`),
        channelLabel: (mode) =>
          t(mode === 'email_wire' ? 'collectionIntelligence.channelGlobal' : 'collectionIntelligence.channelVn'),
        booleanLabel: (flag) =>
          t(flag ? 'collectionIntelligence.booleanYes' : 'collectionIntelligence.booleanNo'),
        statusActiveLabel: t('collectionIntelligence.statusActive'),
        pausedUntilLabel: (date) => t('collectionIntelligence.pausedUntil', { date }),
      },
    });
    const filename = arCollectionPriorityCsvFilename({
      orgSlug: activeSlug,
      asOf: scopedData.asOf,
      band: bandFilter,
      filtered: liveQuery.trim().length > 0,
      partial: scopedData.truncated,
    });
    if (downloadArCollectionPriorityCsv(filename, csv)) {
      setExportedPriorityCount(livePriorityRows.length);
      setExportedCount(null);
    }
  }

  function handleExportCsv() {
    if (!orgMatchesSlug || !scopedData) return;
    // Evaluate synchronously against the live input value so there is zero deferred-query lag.
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : searchQuery;
    const liveRows = filterReceivableReviewInvoices(scopedData.invoices, {
      query: liveQuery,
      band: bandFilter,
      formatInvoiceLabel,
    });
    if (liveRows.length === 0) return;
    const csv = buildReceivableReviewCsv(liveRows, {
      asOf: scopedData.asOf,
      currency: bookCurrency,
      bands: scopedData.bands,
      labels: {
        headers: {
          asOf: t('csvHeaders.asOf'),
          customer: t('csvHeaders.customer'),
          invoice: t('csvHeaders.invoice'),
          invoiceDate: t('csvHeaders.invoiceDate'),
          dueDate: t('csvHeaders.dueDate'),
          daysOverdue: t('csvHeaders.daysOverdue'),
          monthsOverdue: t('csvHeaders.monthsOverdue'),
          band: t('csvHeaders.band'),
          currency: t('csvHeaders.currency'),
          amountDue: t('csvHeaders.amountDue'),
          referencePercent: t('csvHeaders.referencePercent'),
          referenceAllowance: t('csvHeaders.referenceAllowance'),
        },
        bandLabel: (band: ReceivableReviewBand) => t(`band.${band}`),
        invoiceLabel: formatInvoiceLabel,
      },
    });
    const filename = receivableReviewCsvFilename({
      orgSlug: activeSlug,
      asOf: scopedData.asOf,
      band: bandFilter,
      partial: scopedData.truncated,
    });
    if (downloadReceivableReviewCsv(filename, csv)) {
      setExportedCount(liveRows.length);
      setExportedPriorityCount(null);
    }
  }

  const csvDisabled = !orgMatchesSlug || !scopedData || filteredInvoices.length === 0;
  const priorityCsvDisabled = !orgMatchesSlug || !scopedData || filteredPriorityCustomers.length === 0;
  const excelDisabled = !orgMatchesSlug || download.isPending || !scopedData || scopedData.invoices.length === 0;
  const isTruncated = Boolean(scopedData?.truncated);
  const csvButtonLabel = isTruncated ? t('exportCsvPartial') : t('exportCsv');
  const csvButtonAria = isTruncated
    ? t('exportCsvPartialAria', {
        count: String(filteredInvoices.length),
        total: String(scopedData?.invoices.length ?? 0),
      })
    : t('exportCsvAria', { count: String(filteredInvoices.length) });
  const priorityCsvButtonLabel = isTruncated
    ? t('collectionIntelligence.exportPriorityCsvPartial')
    : t('collectionIntelligence.exportPriorityCsv');
  const priorityCsvButtonAria = isTruncated
    ? t('collectionIntelligence.exportPriorityCsvPartialAria', {
        count: String(filteredPriorityCustomers.length),
        total: String(allPriorityCustomers.length),
      })
    : t('collectionIntelligence.exportPriorityCsvAria', {
        count: String(filteredPriorityCustomers.length),
      });

  const liveStatusText = !orgMatchesSlug
    ? t('loading')
    : read.isError
      ? ''
      : exportedPriorityCount !== null
        ? t('collectionIntelligence.exportedPriorityCsvStatus', { count: String(exportedPriorityCount) })
        : exportedCount !== null
          ? t('exportedCsvStatus', { count: String(exportedCount) })
          : scopedData
            ? `${t('title')}: ${f.number(overdueInvoices(scopedData))}`
            : t('loading');

  return (
    <section aria-labelledby="overview-receivable-review" className="mt-8" data-testid="receivable-review">
      <h2 id="overview-receivable-review" className="text-sm font-semibold">
        {t('title')}
      </h2>
      <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
      <Card className="mt-3 block p-4">
        {/* Always on the page, so a screen reader hears that the read is running, how many invoices are overdue, and CSV export confirmation. */}
        <p className="sr-only" role="status" aria-live="polite" data-testid="receivable-review-live-status">
          {liveStatusText}
        </p>
        {orgMatchesSlug && read.isError ? (
          <LoadError error={read.error} refetch={read.refetch} isFetching={read.isFetching} />
        ) : !scopedData ? (
          <div aria-busy="true" className="accounting-shimmer" data-testid="receivable-review-skeleton">
            <Skeleton className="mb-3 h-4 w-3/4" />
            <TableSkeleton columns={4} rows={RECEIVABLE_REVIEW_BANDS.length} rowClassName="min-h-11 py-2" />
            <Skeleton className="mt-2 h-3 w-1/2" />
          </div>
        ) : (
          <div className="accounting-entry-reveal">
            <ReceivableReviewTable
              data={scopedData}
              slug={activeSlug}
              isGlobalOrg={isGlobalOrg}
              bookCurrency={bookCurrency}
              searchQuery={searchQuery}
              onSearchQueryChange={handleSearchChange}
              searchInputRef={searchInputRef}
              bandFilter={bandFilter}
              onBandFilterChange={handleBandChange}
              onClearFilters={handleClearFilters}
              viewMode={viewMode}
              onViewModeChange={handleViewModeChange}
            />
            <div className="mt-3 flex flex-wrap items-center gap-3">
              {viewMode === 'priority_queue' ? (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={priorityCsvDisabled}
                  aria-label={priorityCsvButtonAria}
                  onClick={handleExportPriorityCsv}
                  data-testid="receivable-review-export-priority-csv"
                >
                  {priorityCsvButtonLabel}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={csvDisabled}
                  aria-label={csvButtonAria}
                  onClick={handleExportCsv}
                  data-testid="receivable-review-export-csv"
                >
                  {csvButtonLabel}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                loading={download.isPending}
                disabled={excelDisabled}
                onClick={() => download.mutate()}
                data-testid="receivable-review-export"
              >
                {t('export')}
              </Button>
              {download.error && (
                <div className="accounting-panel-reveal">
                  <ErrorText>{errorMessage(download.error)}</ErrorText>
                </div>
              )}
            </div>
          </div>
        )}
      </Card>
    </section>
  );
}
