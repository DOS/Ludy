// SPDX-License-Identifier: AGPL-3.0-only
// The unusual entries card on the Kế toán Tổng quan (#5182; Wave 20-3 spend anomaly intelligence #12690):
// for one ended month of the chosen legal entity, the posted entries that five rules found unusual, with
// deterministic rule-type filter chips, live search, unreviewed-only filter, decimal.js exposure summary in
// explicit bookCurrency, 1-click Journal & Ledger drilldowns, fail-closed orgMatchesSlug guard,
// [slug, legalEntityId] state reset, and synchronous live-query formula-safe CSV export. Works 100% with AI off;
// optional coworker notes appear only when returned by the model, labelled as a possibility.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  UNUSUAL_ENTRY_RULES,
  UNUSUAL_NEW_ACCOUNT_MONTHS,
  vietnamToday,
  type FinanceUnusualEntries,
  type UnusualEntryHit,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { client, orpc } from '../lib/api.ts';
import { defaultMonth, pickerMonths } from '../lib/expense-variance.ts';
import {
  UNUSUAL_ENTRY_RULE_FILTERS,
  buildUnusualEntriesCsv,
  collectUnusualEntryItems,
  countUnusualEntryItemsByRule,
  downloadSpendAnomalyCsv,
  filterUnusualEntryItems,
  summarizeUnusualEntryExposure,
  unusualEntriesCsvFilename,
  type UnusualEntryDisplayItem,
  type UnusualEntryRuleFilter,
} from '../lib/spend-anomaly-intelligence.ts';
import { accountText, canReviewEntries, detailKind, noteFor } from '../lib/unusual-entries.ts';
import { ErrorText, LoadError } from '../components/ui.tsx';

function formatHitDetail(
  hit: UnusualEntryHit,
  t: ReturnType<typeof useTranslations<'financeOverview.unusual'>>,
  f: ReturnType<typeof useFormat>,
  bookCurrency: string,
): string {
  const kind = detailKind(hit);
  if (kind === 'duplicate') {
    return t('detail.duplicate', {
      number: hit.invoiceNumber ?? '',
      date: hit.otherEntryDate ? f.date(hit.otherEntryDate) : '',
    });
  }
  if (kind === 'control') {
    return t('detail.control', {
      account: hit.control ? t(`control.${hit.control}`) : accountText(hit),
    });
  }
  if (kind === 'amount') {
    return t('detail.amount', {
      groupAmount: f.money(hit.groupAmount ?? '0', bookCurrency),
      account: accountText(hit),
      usual: f.money(hit.usual ?? '0', bookCurrency),
      count: hit.historyCount ?? 0,
      ratio: f.decimal(hit.ratio ?? '0', 1),
    });
  }
  if (kind === 'newParty' || kind === 'newKind') {
    return t(`detail.${kind}`, {
      account: accountText(hit),
      months: String(UNUSUAL_NEW_ACCOUNT_MONTHS),
    });
  }
  return t(`detail.${kind}`, { date: f.date(hit.entryDate) });
}

function HitRow({
  item,
  note,
  slug,
  canMark,
  legalEntityId,
  month,
  bookCurrency,
}: {
  item: UnusualEntryDisplayItem;
  note: string | undefined;
  slug: string;
  canMark: boolean;
  legalEntityId: string;
  month: string;
  bookCurrency: string;
}) {
  const { hit, reviewed, reviewedByName, reviewedAt } = item;
  const t = useTranslations('financeOverview.unusual');
  const f = useFormat();
  const queryClient = useQueryClient();
  const mark = useMutation({
    mutationFn: () => client.financeUnusualEntries.review({ legalEntityId, entryId: hit.entryId, rule: hit.rule }),
    // Only the read is invalidated: the notes are asked again by themselves when the hits change (one model call, not two), and the focus goes to the heading because the marked row leaves the list.
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeUnusualEntries.get.key() });
      document.getElementById('overview-unusual')?.focus();
    },
  });
  const detail = formatHitDetail(hit, t, f, bookCurrency);
  const date = f.date(hit.entryDate);
  return (
    <li className="border-b py-3" data-testid={`unusual-hit-${hit.rule}-${hit.entryId}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <p className="text-sm font-medium text-foreground">{t(`rules.${hit.rule}`)}</p>
        {reviewed && <Badge variant="secondary">{t('intelligence.reviewedBadge')}</Badge>}
      </div>
      <p className="mt-0.5 text-xs text-subtle-foreground">
        {t('voucherOf', { date })} · {t(`sourceKind.${hit.sourceKind}`)}
        {hit.partyName ? ` · ${t('partyName', { name: hit.partyName })}` : ''}
      </p>
      {hit.description && <p className="mt-0.5 text-xs text-muted-foreground">{hit.description}</p>}
      <p className="mt-1 text-sm tabular-nums">
        <span className="text-xs text-subtle-foreground">{t('amountLabel')}: </span>
        {f.money(hit.amount, bookCurrency)}
      </p>
      <p className="mt-1 text-sm text-foreground">{detail}</p>
      {reviewed && reviewedAt && (
        <p className="mt-1 text-xs text-muted-foreground">
          {reviewedByName
            ? t('reviewedList.by', { name: reviewedByName, date: f.date(reviewedAt) })
            : t('reviewedList.on', { date: f.date(reviewedAt) })}
        </p>
      )}
      {note && (
        <div className="accounting-panel-reveal mt-2" data-testid={`unusual-note-${hit.rule}-${hit.entryId}`}>
          <p className="text-xs font-medium text-muted-foreground">{t('note.by')}</p>
          <p className="mt-0.5 text-sm text-foreground">{note}</p>
          <p className="mt-0.5 text-xs text-subtle-foreground">{t('note.caution')}</p>
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Link
          to="/$slug/journal"
          params={{ slug }}
          search={{ from: hit.entryDate, to: hit.entryDate }}
          hash={`entry-${hit.entryId}`}
          aria-label={t('openLabel', { date })}
          className={
            buttonVariants({ variant: 'outline', size: 'sm' }) +
            ' min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring'
          }
        >
          {t('open')}
        </Link>
        {hit.accountCode && (
          <Link
            to="/$slug/ledger"
            params={{ slug }}
            search={{ period: month, report: 'generalLedger', account: hit.accountCode }}
            aria-label={t('intelligence.openLedgerLabel', { code: hit.accountCode })}
            className={
              buttonVariants({ variant: 'outline', size: 'sm' }) +
              ' min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring'
            }
            data-testid={`unusual-open-ledger-${hit.rule}-${hit.entryId}`}
          >
            {t('intelligence.openLedger')}
          </Link>
        )}
        {canMark && !reviewed && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={mark.isPending}
            aria-label={t('markLabel', { date })}
            onClick={() => mark.mutate()}
          >
            {mark.isPending ? t('marking') : t('mark')}
          </Button>
        )}
      </div>
      {mark.isError && (
        <div className="accounting-panel-reveal mt-2">
          <ErrorText>{t('markError')}</ErrorText>
        </div>
      )}
    </li>
  );
}

export interface UnusualEntriesListProps {
  data: FinanceUnusualEntries;
  notes: ReadonlyArray<{ key: string; text: string }>;
  slug: string;
  canMark: boolean;
  bookCurrency?: string | undefined;
  ruleFilter?: UnusualEntryRuleFilter | undefined;
  onRuleFilterChange?: ((next: UnusualEntryRuleFilter) => void) | undefined;
  searchQuery?: string | undefined;
  onSearchQueryChange?: ((next: string) => void) | undefined;
  searchInputRef?: RefObject<HTMLInputElement | null> | undefined;
  unreviewedOnly?: boolean | undefined;
  onUnreviewedOnlyChange?: ((next: boolean) => void) | undefined;
  onClearFilters?: (() => void) | undefined;
  onExportCsv?: (() => void) | undefined;
  csvDisabled?: boolean | undefined;
}

// The hits of a read, with deterministic rule-type filters, exposure summary in bookCurrency, search, and optional coworker notes.
export function UnusualEntriesList({
  data,
  notes,
  slug,
  canMark,
  bookCurrency,
  ruleFilter: controlledRuleFilter,
  onRuleFilterChange,
  searchQuery: controlledQuery,
  onSearchQueryChange,
  searchInputRef,
  unreviewedOnly: controlledUnreviewedOnly,
  onUnreviewedOnlyChange,
  onClearFilters,
  onExportCsv,
  csvDisabled,
}: UnusualEntriesListProps) {
  const t = useTranslations('financeOverview.unusual');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const searchId = useId();
  const currency = normalizeOrgCurrency(bookCurrency ?? orgCurrency);

  const [internalRuleFilter, setInternalRuleFilter] = useState<UnusualEntryRuleFilter>('all');
  const [internalQuery, setInternalQuery] = useState('');
  const [internalUnreviewedOnly, setInternalUnreviewedOnly] = useState(true);

  const activeRuleFilter = controlledRuleFilter ?? internalRuleFilter;
  const activeQuery = controlledQuery ?? internalQuery;
  const activeUnreviewedOnly = controlledUnreviewedOnly ?? internalUnreviewedOnly;

  const handleRuleChange = onRuleFilterChange ?? setInternalRuleFilter;
  const handleQueryChange = onSearchQueryChange ?? setInternalQuery;
  const handleUnreviewedOnlyChange = onUnreviewedOnlyChange ?? setInternalUnreviewedOnly;
  const handleClear = useCallback(() => {
    if (onClearFilters) {
      onClearFilters();
    } else {
      setInternalRuleFilter('all');
      setInternalQuery('');
      setInternalUnreviewedOnly(true);
      if (searchInputRef?.current) searchInputRef.current.value = '';
    }
  }, [onClearFilters, searchInputRef]);

  const scopeItems = useMemo(
    () => collectUnusualEntryItems(data, activeUnreviewedOnly),
    [data, activeUnreviewedOnly],
  );
  const ruleCounts = useMemo(() => countUnusualEntryItemsByRule(scopeItems), [scopeItems]);
  const filteredItems = useMemo(
    () =>
      filterUnusualEntryItems(data, {
        ruleFilter: activeRuleFilter,
        query: activeQuery,
        unreviewedOnly: activeUnreviewedOnly,
      }),
    [data, activeRuleFilter, activeQuery, activeUnreviewedOnly],
  );
  const exposure = useMemo(
    () => summarizeUnusualEntryExposure(filteredItems, currency),
    [filteredItems, currency],
  );
  const hasAnyItems = data.hits.length > 0 || data.reviewedHits.length > 0;
  const hasActiveFilters = activeRuleFilter !== 'all' || activeQuery.trim() !== '' || !activeUnreviewedOnly;
  const omittedReviewed = activeUnreviewedOnly ? 0 : Math.max(0, data.reviewed - data.reviewedHits.length);
  const isTruncated = data.moreHits > 0 || omittedReviewed > 0;
  const totalAvailableItems = scopeItems.length + data.moreHits + omittedReviewed;
  const exportLabel = isTruncated ? t('intelligence.exportCsvPartial') : t('intelligence.exportCsv');
  const exportAria = isTruncated
    ? t('intelligence.exportCsvPartialAria', {
        count: String(filteredItems.length),
        total: String(totalAvailableItems),
      })
    : t('intelligence.exportCsvAria', { count: String(filteredItems.length) });

  return (
    <>
      <p className="mb-2 text-xs text-subtle-foreground">{t('books', { regime: t(`regimes.${data.regime}`) })}</p>
      {data.empty ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : !hasAnyItems ? (
        <p className="text-sm text-muted-foreground">{t('none')}</p>
      ) : (
        <div className="space-y-3">
          {data.hits.length === 0 && activeUnreviewedOnly && (
            <p className="text-sm text-muted-foreground">{t('none')}</p>
          )}
          <section
            aria-label={t('intelligence.exposure.label')}
            className="rounded-lg border border-border bg-muted/25 px-4 py-3"
            data-testid="unusual-exposure-summary"
          >
            <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">{t('intelligence.exposure.totalHits')}</dt>
                <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="unusual-exposure-count">
                  {f.number(exposure.totalCount)}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">{t('intelligence.exposure.unreviewed')}</dt>
                <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="unusual-exposure-unreviewed">
                  {f.number(exposure.unreviewedCount)}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">
                  {t('intelligence.exposure.totalExposure', { currency: exposure.bookCurrency })}
                </dt>
                <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="unusual-exposure-total">
                  {f.money(exposure.totalExposure, exposure.bookCurrency)}
                </dd>
              </div>
            </dl>
            <div className="mt-2 flex flex-wrap gap-1.5" data-testid="unusual-exposure-by-rule">
              {UNUSUAL_ENTRY_RULES.filter((rule) => exposure.byRule[rule].count > 0).map((rule) => (
                <Badge key={rule} variant="outline" className="tabular-nums">
                  {t('intelligence.exposure.ruleExposure', {
                    rule: t(`intelligence.filters.${rule}`),
                    count: String(exposure.byRule[rule].count),
                    amount: f.money(exposure.byRule[rule].exposure, exposure.bookCurrency),
                  })}
                </Badge>
              ))}
            </div>
          </section>

          <div className="flex flex-wrap items-end justify-between gap-3" data-testid="unusual-controls">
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
                data-testid="unusual-search-input"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={activeUnreviewedOnly ? 'default' : 'outline'}
                aria-pressed={activeUnreviewedOnly}
                className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => handleUnreviewedOnlyChange(!activeUnreviewedOnly)}
                data-testid="unusual-unreviewed-only"
              >
                {t('intelligence.unreviewedOnly')}
              </Button>
              {hasActiveFilters && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={handleClear}
                  data-testid="unusual-clear-filters"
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
                  disabled={csvDisabled || filteredItems.length === 0}
                  aria-label={exportAria}
                  onClick={onExportCsv}
                  data-testid="unusual-export-csv"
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
              data-testid="unusual-rule-chips"
            >
              {UNUSUAL_ENTRY_RULE_FILTERS.map((chip) => {
                const selected = activeRuleFilter === chip;
                return (
                  <Button
                    key={chip}
                    type="button"
                    size="sm"
                    variant={selected ? 'default' : 'outline'}
                    aria-pressed={selected}
                    className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => handleRuleChange(chip)}
                    data-testid={`unusual-chip-${chip}`}
                  >
                    {`${t(`intelligence.filters.${chip}`)} (${String(ruleCounts[chip])})`}
                  </Button>
                );
              })}
            </div>
            <p className="text-xs text-subtle-foreground tabular-nums" data-testid="unusual-showing-count">
              {t('intelligence.showing', {
                shown: String(filteredItems.length),
                total: String(scopeItems.length),
              })}
            </p>
          </div>

          {filteredItems.length === 0 ? (
            scopeItems.length > 0 ? (
              <div
                className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground"
                data-testid="unusual-filtered-empty"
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
            ) : null
          ) : (
            <div className="accounting-table-region -mx-1 px-1">
              <ul>
                {filteredItems.map((item) => (
                  <HitRow
                    key={`${item.reviewed ? 'rev:' : ''}${item.hit.rule}:${item.hit.entryId}`}
                    item={item}
                    note={item.reviewed ? undefined : noteFor(notes, item.hit)}
                    slug={slug}
                    canMark={canMark}
                    legalEntityId={data.legalEntityId}
                    month={data.month}
                    bookCurrency={currency}
                  />
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {data.moreHits > 0 && <p className="mt-2 text-xs text-subtle-foreground">{t('more', { count: data.moreHits })}</p>}
      {data.reviewed > 0 && <p className="mt-2 text-xs text-subtle-foreground">{t('reviewed', { count: data.reviewed })}</p>}
      {data.reviewedHits.length > 0 && (
        <DisclosureCard title={t('reviewedList.title')} keepMounted className="mt-2" data-testid="unusual-reviewed">
          <ul className="space-y-2">
            {data.reviewedHits.map(({ hit, reviewedByName, reviewedAt }) => (
              <li key={`${hit.rule}:${hit.entryId}`} className="text-xs" data-testid={`unusual-reviewed-${hit.rule}-${hit.entryId}`}>
                <span className="text-foreground">{t(`rules.${hit.rule}`)}</span>
                <span className="text-subtle-foreground">
                  {' · '}
                  {t('voucherOf', { date: f.date(hit.entryDate) })}
                  {hit.description ? ` · ${hit.description}` : ''}
                </span>
                <span className="block text-muted-foreground">
                  {reviewedByName
                    ? t('reviewedList.by', { name: reviewedByName, date: f.date(reviewedAt) })
                    : t('reviewedList.on', { date: f.date(reviewedAt) })}
                </span>
              </li>
            ))}
          </ul>
        </DisclosureCard>
      )}
      <div className="mt-3 flex items-center gap-1.5 text-xs text-subtle-foreground">
        <p>
          {t('threshold', {
            factor: String(data.thresholds.amountFactor),
            months: String(data.thresholds.historyMonths),
            history: String(data.thresholds.minHistory),
            minDiff: f.money(data.thresholds.amountMinDiff, currency),
            offDay: f.money(data.thresholds.offDayMinAmount, currency),
          })}
        </p>
        <InfoPopover label={t('title')} side="top" align="start">
          {t('thresholdInfo', {
            factor: String(data.thresholds.amountFactor),
            months: String(data.thresholds.historyMonths),
            history: String(data.thresholds.minHistory),
            minDiff: f.money(data.thresholds.amountMinDiff, currency),
            offDay: f.money(data.thresholds.offDayMinAmount, currency),
          })}
        </InfoPopover>
      </div>
      <p className="mt-1 text-xs text-subtle-foreground">{t('calendar')}</p>
    </>
  );
}

// The coworker's notes: none at all unless they came back used, so with AI off the card has no gap and no notice. `version` is when the hits on screen were read: the notes are asked again whenever they are, so
// they never sit beside hits they were not written from (the server keeps them by their facts, so asking again over the same hits costs no model call).
function useNotes(input: { month: string; legalEntityId?: string }, enabled: boolean, version: number) {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeUnusualEntries.explain.queryOptions({ input: { ...input, lang } });
  const explain = useQuery({ ...base, queryKey: [...base.queryKey, version], enabled, staleTime: Infinity, retry: false });
  return explain.data?.ai === 'used' ? explain.data.notes : [];
}

export function UnusualEntriesCard({
  slug,
  legalEntityId,
  ready,
}: {
  slug: string;
  legalEntityId?: string | undefined;
  ready: boolean;
}) {
  const t = useTranslations('financeOverview.unusual');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const today = vietnamToday();
  const [month, setMonth] = useState(() => defaultMonth(today));
  const [ruleFilter, setRuleFilter] = useState<UnusualEntryRuleFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [unreviewedOnly, setUnreviewedOnly] = useState(true);
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId }));

  if (seenScope.slug !== slug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug, legalEntityId });
    setRuleFilter('all');
    setSearchQuery('');
    setUnreviewedOnly(true);
    setExportedCount(null);
  }

  useEffect(() => {
    if (searchInputRef.current) {
      searchInputRef.current.value = '';
    }
  }, [slug, legalEntityId]);

  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak a previous org's book currency, role, hits, or CSV export across tenant switch.
  const orgMatchesSlug = Boolean(slug) && org.data?.slug === slug;
  const input = { month, ...(legalEntityId ? { legalEntityId } : {}) };
  const read = useQuery({
    ...orpc.financeUnusualEntries.get.queryOptions({ input }),
    enabled: ready && orgMatchesSlug,
  });
  const scopedData = orgMatchesSlug ? read.data : undefined;
  const notes = useNotes(
    input,
    ready && orgMatchesSlug && scopedData !== undefined && scopedData.hits.length > 0,
    read.dataUpdatedAt,
  );
  const bookCurrency = orgMatchesSlug
    ? normalizeOrgCurrency(org.data?.baseCurrency ?? orgCurrency)
    : 'VND';
  const canMark = orgMatchesSlug && canReviewEntries(org.data?.role);

  const handleMonthChange = (nextMonth: string) => {
    setMonth(nextMonth);
    setExportedCount(null);
  };

  const handleRuleFilterChange = (next: UnusualEntryRuleFilter) => {
    setRuleFilter(next);
    setExportedCount(null);
  };

  const handleSearchChange = (next: string) => {
    setSearchQuery(next);
    setExportedCount(null);
  };

  const handleUnreviewedOnlyChange = (next: boolean) => {
    setUnreviewedOnly(next);
    setExportedCount(null);
  };

  const handleClearFilters = () => {
    setRuleFilter('all');
    setSearchQuery('');
    setUnreviewedOnly(true);
    setExportedCount(null);
    if (searchInputRef.current) {
      searchInputRef.current.value = '';
    }
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug || !scopedData) return;
    // Evaluate synchronously against the live input DOM value so there is zero deferred-query lag.
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : searchQuery;
    const liveItems = filterUnusualEntryItems(scopedData, {
      ruleFilter,
      query: liveQuery,
      unreviewedOnly,
    });
    if (liveItems.length === 0) return;

    const csv = buildUnusualEntriesCsv({
      month: scopedData.month,
      bookCurrency,
      items: liveItems,
      labels: {
        headers: {
          period: t('intelligence.csvHeaders.period'),
          rule: t('intelligence.csvHeaders.rule'),
          status: t('intelligence.csvHeaders.status'),
          entryDate: t('intelligence.csvHeaders.entryDate'),
          sourceKind: t('intelligence.csvHeaders.sourceKind'),
          account: t('intelligence.csvHeaders.account'),
          counterparty: t('intelligence.csvHeaders.counterparty'),
          description: t('intelligence.csvHeaders.description'),
          currency: t('intelligence.csvHeaders.currency'),
          amount: t('intelligence.csvHeaders.amount'),
          detail: t('intelligence.csvHeaders.detail'),
          reviewedBy: t('intelligence.csvHeaders.reviewedBy'),
          reviewedAt: t('intelligence.csvHeaders.reviewedAt'),
        },
        ruleLabel: (rule) => t(`rules.${rule}`),
        sourceKindLabel: (sourceKind) => t(`sourceKind.${sourceKind}`),
        statusLabel: (reviewed) => (reviewed ? t('intelligence.statusReviewed') : t('intelligence.statusUnreviewed')),
        detailText: (hit) => formatHitDetail(hit, t, f, bookCurrency),
      },
    });
    const omittedReviewed = unreviewedOnly
      ? 0
      : Math.max(0, scopedData.reviewed - scopedData.reviewedHits.length);
    const filename = unusualEntriesCsvFilename({
      orgSlug: slug,
      month: scopedData.month,
      ruleFilter,
      partial: scopedData.moreHits > 0 || omittedReviewed > 0,
    });
    if (downloadSpendAnomalyCsv(filename, csv)) {
      setExportedCount(liveItems.length);
    }
  };

  return (
    <section aria-labelledby="overview-unusual" className="mt-8" data-testid="unusual-entries">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-1.5">
            <h2
              id="overview-unusual"
              tabIndex={-1}
              className="rounded-sm text-sm font-semibold focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('title')}
            </h2>
            <InfoPopover label={t('title')} side="bottom" align="start">
              {t('subtitleInfo')}
            </InfoPopover>
          </div>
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
        {/* Always on the page, so a screen reader hears that the read is running, then the month and how many hits it has (again when a hit is marked as reviewed). */}
        <p className="sr-only" role="status" aria-live="polite" data-testid="unusual-entries-live-status">
          {org.isError && !org.data
            ? ''
            : !orgMatchesSlug
              ? t('loading')
              : read.isError
                ? ''
                : scopedData
                  ? `${t('month.option', { month: scopedData.month.slice(5), year: scopedData.month.slice(0, 4) })}, ${t('title')}: ${f.number(scopedData.hits.length + scopedData.moreHits)}`
                  : t('loading')}
        </p>
        <p className="sr-only" role="status" aria-live="polite" data-testid="unusual-entries-export-status">
          {exportedCount !== null ? t('intelligence.exportedCsvStatus', { count: String(exportedCount) }) : ''}
        </p>
        {org.isError && !org.data ? (
          <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />
        ) : orgMatchesSlug && read.isError ? (
          <LoadError error={read.error} refetch={read.refetch} isFetching={read.isFetching} />
        ) : !scopedData ? (
          <div aria-busy="true" className="accounting-shimmer" data-testid="unusual-entries-skeleton">
            <Skeleton className="mb-2 h-3 w-1/3" />
            {[0, 1, 2].map((i) => (
              <div key={i} className="space-y-2 border-b py-3">
                <Skeleton className="h-4 w-1/2" />
                <Skeleton className="h-3 w-2/3" />
                <Skeleton className="h-4 w-1/4" />
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-11 w-32 rounded-md md:h-8" />
              </div>
            ))}
          </div>
        ) : (
          <div className="accounting-entry-reveal flex flex-col gap-(--card-spacing)">
            <UnusualEntriesList
              data={scopedData}
              notes={notes}
              slug={slug}
              canMark={canMark}
              bookCurrency={bookCurrency}
              ruleFilter={ruleFilter}
              onRuleFilterChange={handleRuleFilterChange}
              searchQuery={searchQuery}
              onSearchQueryChange={handleSearchChange}
              searchInputRef={searchInputRef}
              unreviewedOnly={unreviewedOnly}
              onUnreviewedOnlyChange={handleUnreviewedOnlyChange}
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
