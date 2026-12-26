// SPDX-License-Identifier: AGPL-3.0-only
// Reversed & Voided Voucher Recovery Hub (/$slug/accounting/recovery, Wave 70c, Refs #8127, #12876):
// Lists voided purchase/sales documents and reversed cash/bank/journal vouchers within 1-365 days,
// with fail-closed tenant gating, multi-currency decimal.js exposure KPIs, synced exposure/date sort,
// and safe 1-click "Recreate as new draft" preserving 100% ledger immutability and human approval.
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  isGlobalPack,
  type LyActionDraftContract,
  type VoucherRecoveryFilterKind,
  type VoucherRecoveryItem,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { Empty, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { saveLyVoucherPrefill } from '../lib/ly-action-prefill.ts';
import {
  VOUCHER_RECOVERY_SORT_KEYS,
  buildVoucherRecoveryCsv,
  downloadVoucherRecoveryCsv,
  filterVoucherRecoveryItems,
  normalizeVoucherRecoveryCurrency,
  sortVoucherRecoveryItems,
  summarizeVoucherRecoveryExposure,
  voucherRecoveryCsvFilename,
  type VoucherRecoveryCsvLabels,
  type VoucherRecoveryCurrencyExposure,
  type VoucherRecoverySortKey,
} from '../lib/voucher-recovery-csv.ts';

const DAY_WINDOW_OPTIONS = [30, 90, 180, 365] as const;
const VOUCHER_RECOVERY_QUERY_LIMIT = 200;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FILTER_TABS: readonly VoucherRecoveryFilterKind[] = [
  'all',
  'document',
  'cash_voucher',
  'journal_voucher',
];

function buildCashVoucherRecoveryDraft(item: VoucherRecoveryItem): LyActionDraftContract {
  const prefill: LyActionDraftContract['prefill'] = {
    voucherType: item.voucherType ?? 'cash_payment',
    amount: item.amount,
    memo: item.recoveryMemo,
    ...(item.partyId ? { partyId: item.partyId } : {}),
    ...(item.partyName ? { partyName: item.partyName } : {}),
  };
  return {
    intent: 'prefill_cash_voucher',
    targetPath: '/vouchers',
    prefill,
    summaryVi: item.recoveryMemo,
    summaryEn: item.recoveryMemo,
    confidence: 'high',
    source: 'deterministic',
  };
}

function renderStatValue(count: number | undefined, isLoading: boolean, isError: boolean) {
  if (isLoading) {
    return <Skeleton className="h-7 w-12" />;
  }
  if (isError) {
    return (
      <span className="font-mono text-destructive tabular-nums" data-testid="recovery-stat-error">
        -
      </span>
    );
  }
  return <span className="font-mono tabular-nums">{String(count ?? 0)}</span>;
}

function renderExposureValue(options: {
  entries: readonly VoucherRecoveryCurrencyExposure[];
  locale: 'vi' | 'en';
  primaryCurrency: string;
  isLoading: boolean;
  isError: boolean;
  currencyCountLabel: (count: number) => string;
  testIdPrefix: string;
}) {
  const { entries, locale, primaryCurrency, isLoading, isError, currencyCountLabel, testIdPrefix } = options;
  if (isLoading) {
    return <Skeleton className="h-7 w-28" />;
  }
  if (isError) {
    return (
      <span
        className="font-mono text-destructive tabular-nums"
        data-testid={`${testIdPrefix}-error`}
      >
        -
      </span>
    );
  }
  if (entries.length === 0) {
    return (
      <span
        className="font-mono text-lg font-semibold text-muted-foreground tabular-nums sm:text-xl"
        data-testid={`${testIdPrefix}-zero`}
      >
        {formatMoney('0', locale, primaryCurrency)}
      </span>
    );
  }
  if (entries.length === 1) {
    const only = entries[0]!;
    return (
      <span
        className="break-words font-mono text-lg font-semibold text-foreground tabular-nums sm:text-xl"
        data-testid={`${testIdPrefix}-currency-${only.currency}`}
      >
        {formatMoney(only.totalAmount, locale, only.currency)}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
      {entries.map((entry) => (
        <span
          key={entry.currency}
          className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-1.5"
          data-testid={`${testIdPrefix}-currency-${entry.currency}`}
        >
          <Badge variant="outline" className="shrink-0 font-mono text-xs tabular-nums">
            {entry.currency}
          </Badge>
          <span className="break-words font-mono text-base font-semibold text-foreground tabular-nums">
            {formatMoney(entry.totalAmount, locale, entry.currency)}
          </span>
          <span className="text-xs font-normal text-muted-foreground tabular-nums">
            ({currencyCountLabel(entry.count)})
          </span>
        </span>
      ))}
    </span>
  );
}

export function VoucherRecoveryPage() {
  const t = useTranslations('voucherRecovery');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const slug = typeof params?.slug === 'string' ? params.slug.trim() : '';
  const entity = useChosenEntity();

  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed tenant guard: never query, render, prefill, or export another org's vouchers across a slug switch.
  const orgMatchesSlug = Boolean(slug) && org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const primaryCurrency = normalizeVoucherRecoveryCurrency(
    orgMatchesSlug ? org.data?.baseCurrency : undefined,
  );

  const [days, setDays] = useState<number>(90);
  const [activeKind, setActiveKind] = useState<VoucherRecoveryFilterKind>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<VoucherRecoverySortKey>('newestReversed');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [csvStatus, setCsvStatus] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchInputId = useId();
  const sortSelectId = useId();

  // Synchronous render-time reset on [slug, entity.legalEntityId] so stale filters, sort, copy,
  // or CSV status never leak across tenant or legal-entity switches.
  const currentLegalEntityId = entity.legalEntityId ?? '';
  const [seenScope, setSeenScope] = useState(() => ({
    slug,
    legalEntityId: currentLegalEntityId,
  }));
  const scopeChanged = seenScope.slug !== slug || seenScope.legalEntityId !== currentLegalEntityId;
  if (scopeChanged) {
    setSeenScope({ slug, legalEntityId: currentLegalEntityId });
    setDays(90);
    setActiveKind('all');
    setSearchQuery('');
    setSortBy('newestReversed');
    setCopiedId(null);
    setCsvStatus(null);
  }
  const effectiveDays = scopeChanged ? 90 : days;
  const effectiveActiveKind = scopeChanged ? 'all' : activeKind;
  const effectiveSearchQuery = scopeChanged ? '' : searchQuery;
  const effectiveSortBy = scopeChanged ? 'newestReversed' : sortBy;
  const effectiveCopiedId = scopeChanged ? null : copiedId;
  const effectiveCsvStatus = scopeChanged ? null : csvStatus;

  useEffect(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (searchInputRef.current) {
      searchInputRef.current.value = '';
    }
  }, [slug, currentLegalEntityId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const queryInput = entity.legalEntityId
    ? {
        days: effectiveDays,
        kind: 'all' as const,
        limit: VOUCHER_RECOVERY_QUERY_LIMIT,
        legalEntityId: entity.legalEntityId,
      }
    : {
        days: effectiveDays,
        kind: 'all' as const,
        limit: VOUCHER_RECOVERY_QUERY_LIMIT,
      };

  const queryEnabled = entity.ready && orgMatchesSlug && !scopeChanged;
  const recoveryQuery = useQuery({
    ...orpc.financeRecovery.voidedList.queryOptions({ input: queryInput }),
    enabled: queryEnabled,
  });

  const orgLoadError = !orgMatchesSlug && org.isError;
  const isWaitingForOrg = !orgMatchesSlug && !orgLoadError;
  const isErrorState = orgLoadError || (orgMatchesSlug && recoveryQuery.isError);
  const isLoadingState =
    !isErrorState &&
    (isWaitingForOrg || scopeChanged || !entity.ready || (queryEnabled && recoveryQuery.isPending));

  const data = queryEnabled ? recoveryQuery.data : undefined;
  const counts = data?.counts;
  const allItems = useMemo(() => data?.items ?? [], [data?.items]);
  const totalWindowCount = Math.max(counts?.total ?? 0, allItems.length);
  const isExplicitlyTruncated =
    !isLoadingState && !isErrorState && totalWindowCount > allItems.length;
  const isAtQueryCap =
    !isLoadingState &&
    !isErrorState &&
    !isExplicitlyTruncated &&
    allItems.length >= VOUCHER_RECOVERY_QUERY_LIMIT;

  const hasSearch = effectiveSearchQuery.trim() !== '';
  const hasActiveFilters = hasSearch || effectiveActiveKind !== 'all';

  const visibleItems = useMemo(() => {
    const filtered = filterVoucherRecoveryItems(allItems, effectiveActiveKind, effectiveSearchQuery);
    return sortVoucherRecoveryItems(filtered, effectiveSortBy);
  }, [allItems, effectiveActiveKind, effectiveSearchQuery, effectiveSortBy]);

  const exposureSummary = useMemo(
    () =>
      summarizeVoucherRecoveryExposure(allItems, visibleItems, {
        primaryCurrency,
        isFiltered: hasActiveFilters,
      }),
    [allItems, visibleItems, primaryCurrency, hasActiveFilters],
  );

  const canExportCsv =
    orgMatchesSlug && !scopeChanged && !isLoadingState && !isErrorState && visibleItems.length > 0;

  const handleExportCsv = () => {
    if (!orgMatchesSlug || scopeChanged || isLoadingState || isErrorState) return;
    const liveSearch = searchInputRef.current ? searchInputRef.current.value : effectiveSearchQuery;
    const exportItems = sortVoucherRecoveryItems(
      filterVoucherRecoveryItems(allItems, effectiveActiveKind, liveSearch),
      effectiveSortBy,
    );
    if (exportItems.length === 0) return;

    const labels: VoucherRecoveryCsvLabels = {
      headers: {
        reference: t('csv.headers.reference'),
        kind: t('csv.headers.kind'),
        voucherDate: t('csv.headers.voucherDate'),
        reversedDate: t('csv.headers.reversedDate'),
        reversedAt: t('csv.headers.reversedAt'),
        partyName: t('csv.headers.partyName'),
        amount: t('csv.headers.amount'),
        currency: t('csv.headers.currency'),
        cashAccount: t('csv.headers.cashAccount'),
        originalMemo: t('csv.headers.originalMemo'),
        reason: t('csv.headers.reason'),
        originalEntryId: t('csv.headers.originalEntryId'),
        reversalEntryId: t('csv.headers.reversalEntryId'),
        voucherId: t('csv.headers.voucherId'),
      },
      itemKind: {
        purchaseDocument: t('itemKind.purchaseDocument'),
        saleDocument: t('itemKind.saleDocument'),
        cashVoucher: t('itemKind.cashVoucher'),
        journalVoucher: t('itemKind.journalVoucher'),
      },
    };
    const csv = buildVoucherRecoveryCsv(exportItems, labels);
    const filename = voucherRecoveryCsvFilename({
      orgSlug: slug,
      days: effectiveDays,
      kind: effectiveActiveKind,
      isGlobalPack: isGlobalOrg,
    });
    downloadVoucherRecoveryCsv(filename, csv);
    setCsvStatus(t('csvExportedStatus', { count: String(exportItems.length) }));
  };

  const handleRecreate = (item: VoucherRecoveryItem) => {
    if (!orgMatchesSlug || scopeChanged) return;

    if (item.kind === 'cash_voucher') {
      const note = t('prefillNote', {
        reference: item.reference,
        date: f.date(item.reversedDate),
      });
      saveLyVoucherPrefill(slug, buildCashVoucherRecoveryDraft(item), note);
      void navigate({ to: '/$slug/vouchers', params: { slug } });
      return;
    }

    if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
      void globalThis.navigator.clipboard.writeText(item.recoveryMemo).catch(() => {});
      setCopiedId(item.id);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedId(null);
        copyTimerRef.current = null;
      }, 2500);
    }

    if (item.kind === 'document') {
      if (item.direction === 'sale') {
        void navigate({ to: '/$slug/sales-invoices', params: { slug } });
        return;
      }
      void navigate({ to: '/$slug/documents', params: { slug } });
      return;
    }

    void navigate({ to: '/$slug/journal', params: { slug } });
  };

  const handleRetry = () => {
    if (orgLoadError) {
      void org.refetch();
      return;
    }
    void recoveryQuery.refetch();
  };

  const handleSelectKind = (nextKind: VoucherRecoveryFilterKind) => {
    if (!orgMatchesSlug) return;
    setActiveKind(nextKind);
    setCsvStatus(null);
  };

  const kindLabel = (item: VoucherRecoveryItem): string => {
    if (item.kind === 'document') {
      return item.direction === 'sale' ? t('itemKind.saleDocument') : t('itemKind.purchaseDocument');
    }
    if (item.kind === 'cash_voucher') {
      return t('itemKind.cashVoucher');
    }
    return t('itemKind.journalVoucher');
  };

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <label htmlFor="voucher-recovery-days" className="text-xs font-medium text-muted-foreground">
              {t('windowLabel')}
            </label>
            <NativeSelect
              id="voucher-recovery-days"
              className="w-44 [&_select]:min-h-11"
              value={String(effectiveDays)}
              disabled={!orgMatchesSlug}
              onChange={(event) => {
                setDays(Number(event.target.value));
                setCsvStatus(null);
              }}
              data-testid="recovery-days-select"
            >
              {DAY_WINDOW_OPTIONS.map((option) => (
                <NativeSelectOption key={option} value={String(option)}>
                  {t('windowDays', { days: String(option) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 max-md:min-h-11"
              disabled={!canExportCsv}
              aria-label={t('exportCsvAria', { count: String(visibleItems.length) })}
              onClick={handleExportCsv}
              data-testid="recovery-export-csv"
            >
              {t('exportCsvAction')}
            </Button>
            <Link
              to="/$slug/accounting"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-md border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="recovery-back-workbench"
            >
              {t('backToWorkbench')}
            </Link>
          </div>
        }
      />

      <Card className="accounting-panel-reveal mb-4 border-border bg-muted/30 p-3.5" data-testid="recovery-immutability-notice">
        <p className="text-xs leading-relaxed text-muted-foreground">{t('immutabilityNotice')}</p>
      </Card>

      <StatStrip columns={4} className="mb-4" data-testid="recovery-stat-strip">
        <StatCard
          className="min-w-0"
          label={t('stats.total')}
          value={renderStatValue(counts?.total, isLoadingState, isErrorState)}
          hint={t('stats.windowHint', { days: String(effectiveDays) })}
          onClick={() => handleSelectKind('all')}
          active={effectiveActiveKind === 'all'}
        />
        <StatCard
          className="min-w-0"
          label={t('stats.document')}
          value={renderStatValue(counts?.document, isLoadingState, isErrorState)}
          hint={t('stats.documentHint')}
          onClick={() => handleSelectKind('document')}
          active={effectiveActiveKind === 'document'}
        />
        <StatCard
          className="min-w-0"
          label={t('stats.cashVoucher')}
          value={renderStatValue(counts?.cashVoucher, isLoadingState, isErrorState)}
          hint={t('stats.cashVoucherHint')}
          onClick={() => handleSelectKind('cash_voucher')}
          active={effectiveActiveKind === 'cash_voucher'}
        />
        <StatCard
          className="min-w-0"
          label={t('stats.journalVoucher')}
          value={renderStatValue(counts?.journalVoucher, isLoadingState, isErrorState)}
          hint={t('stats.journalVoucherHint')}
          onClick={() => handleSelectKind('journal_voucher')}
          active={effectiveActiveKind === 'journal_voucher'}
        />
      </StatStrip>

      <StatStrip
        columns={2}
        className="mb-4 grid-cols-1 sm:grid-cols-2"
        data-testid="recovery-exposure-strip"
      >
        <StatCard
          className="min-w-0"
          label={t('exposure.totalLabel')}
          value={renderExposureValue({
            entries: exposureSummary.totalByCurrency,
            locale,
            primaryCurrency,
            isLoading: isLoadingState,
            isError: isErrorState,
            currencyCountLabel: (count) => t('exposure.currencyCount', { count: String(count) }),
            testIdPrefix: 'recovery-exposure-total',
          })}
          hint={
            isExplicitlyTruncated
              ? t('exposure.totalTruncatedHint', {
                  loaded: String(allItems.length),
                  total: String(totalWindowCount),
                })
              : t('exposure.totalHint', { count: String(exposureSummary.totalCount) })
          }
          data-testid="recovery-exposure-total-card"
        />
        <StatCard
          className="min-w-0"
          label={t('exposure.filteredLabel')}
          value={renderExposureValue({
            entries: exposureSummary.filteredByCurrency,
            locale,
            primaryCurrency,
            isLoading: isLoadingState,
            isError: isErrorState,
            currencyCountLabel: (count) => t('exposure.currencyCount', { count: String(count) }),
            testIdPrefix: 'recovery-exposure-filtered',
          })}
          hint={
            hasActiveFilters
              ? t('exposure.filteredHint', {
                  shown: String(exposureSummary.filteredCount),
                  loaded: String(exposureSummary.totalCount),
                })
              : t('exposure.filteredAllHint')
          }
          data-testid="recovery-exposure-filtered-card"
        />
      </StatStrip>

      <div className="mb-4 flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <label htmlFor={searchInputId} className="sr-only">
            {t('searchLabel')}
          </label>
          <Input
            ref={searchInputRef}
            id={searchInputId}
            type="search"
            value={effectiveSearchQuery}
            disabled={!orgMatchesSlug}
            onChange={(event) => {
              setSearchQuery(event.target.value);
              setCsvStatus(null);
            }}
            placeholder={t('searchPlaceholder')}
            className="min-h-11 w-full min-w-0 basis-full sm:w-auto sm:flex-1 sm:basis-0 sm:min-w-56 max-md:min-h-11"
            data-testid="recovery-search-input"
          />
          {effectiveSearchQuery !== '' && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 max-md:min-h-11"
              onClick={() => {
                setSearchQuery('');
                setCsvStatus(null);
                if (searchInputRef.current) searchInputRef.current.value = '';
              }}
              data-testid="recovery-search-clear"
            >
              {t('clearSearch')}
            </Button>
          )}
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
            <label
              htmlFor={sortSelectId}
              className="whitespace-nowrap text-xs font-medium text-muted-foreground"
            >
              {t('sortLabel')}
            </label>
            <NativeSelect
              id={sortSelectId}
              className="min-w-0 flex-1 sm:w-52 sm:flex-none [&_select]:min-h-11"
              value={effectiveSortBy}
              disabled={!orgMatchesSlug}
              onChange={(event) => {
                setSortBy(event.target.value as VoucherRecoverySortKey);
                setCsvStatus(null);
              }}
              data-testid="recovery-sort-select"
            >
              {VOUCHER_RECOVERY_SORT_KEYS.map((option) => (
                <NativeSelectOption key={option} value={option}>
                  {t(`sort.${option}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
        {!isLoadingState && !isErrorState && (
          <div className="flex flex-col items-start gap-0.5 lg:items-end">
            <p
              className="text-xs text-muted-foreground tabular-nums"
              role="status"
              aria-live="polite"
              data-testid="recovery-result-count"
            >
              {t('resultCount', {
                shown: String(visibleItems.length),
                total: String(totalWindowCount),
              })}
            </p>
            {effectiveCsvStatus && (
              <p
                className="text-xs text-muted-foreground tabular-nums"
                role="status"
                aria-live="polite"
                data-testid="recovery-csv-status"
              >
                {effectiveCsvStatus}
              </p>
            )}
          </div>
        )}
      </div>

      {(isExplicitlyTruncated || isAtQueryCap) && (
        <Alert className="accounting-panel-reveal mb-4" data-testid="recovery-truncated-notice">
          <AlertDescription className="text-xs">
            {isExplicitlyTruncated
              ? t('truncatedNotice', {
                  loaded: String(allItems.length),
                  total: String(totalWindowCount),
                })
              : t('truncatedCapNotice', { loaded: String(allItems.length) })}
          </AlertDescription>
        </Alert>
      )}

      <Tabs
        className="gap-4"
        value={effectiveActiveKind}
        onValueChange={(value) => handleSelectKind(value as VoucherRecoveryFilterKind)}
      >
        <div className="-mb-1 overflow-x-auto pb-1">
          <TabsList
            variant="line"
            aria-label={t('tabsAria')}
            className="h-auto w-max min-w-full justify-start border-b group-data-horizontal/tabs:h-auto"
            data-testid="recovery-kind-tabs"
          >
            {FILTER_TABS.map((tab) => {
              const isSelected = effectiveActiveKind === tab;
              const tabCount =
                tab === 'all'
                  ? counts?.total
                  : tab === 'document'
                    ? counts?.document
                    : tab === 'cash_voucher'
                      ? counts?.cashVoucher
                      : counts?.journalVoucher;

              return (
                <TabsTrigger
                  key={tab}
                  value={tab}
                  className="min-h-11 flex-none px-3 max-md:min-h-11"
                  data-testid={`recovery-tab-${tab}`}
                >
                  <span>{t(`tabs.${tab}`)}</span>
                  <Badge
                    variant={isSelected ? 'secondary' : 'outline'}
                    className="tabular-nums"
                  >
                    {isErrorState ? '-' : String(tabCount ?? 0)}
                  </Badge>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </div>

        {FILTER_TABS.map((tab) => (
          <TabsContent key={tab} value={tab} className="accounting-entry-reveal">
            {tab !== effectiveActiveKind ? null : isErrorState ? (
              <Card className="accounting-panel-reveal border-destructive/40 bg-destructive/5 p-5" data-testid="recovery-error-state">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-sm text-destructive">
                    {orgLoadError ? t('errorLoadingOrg') : t('errorLoading')}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11"
                    onClick={handleRetry}
                    data-testid="recovery-retry-btn"
                  >
                    {t('retryAction')}
                  </Button>
                </div>
              </Card>
            ) : isLoadingState ? (
              <div className="space-y-3" data-testid="recovery-loading-state" aria-busy="true">
                <Skeleton className="h-24 w-full rounded-lg" />
                <Skeleton className="h-24 w-full rounded-lg" />
                <Skeleton className="h-24 w-full rounded-lg" />
              </div>
            ) : visibleItems.length === 0 ? (
              hasActiveFilters && allItems.length > 0 ? (
                <div className="accounting-panel-reveal space-y-3" data-testid="recovery-empty-filtered">
                  <Empty
                    title={t('emptyFiltered.title')}
                    hint={t('emptyFiltered.description')}
                  />
                  <div className="flex justify-center">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 max-md:min-h-11"
                      onClick={() => {
                        setSearchQuery('');
                        setActiveKind('all');
                        setCsvStatus(null);
                        if (searchInputRef.current) searchInputRef.current.value = '';
                      }}
                      data-testid="recovery-clear-filters"
                    >
                      {t('clearFilters')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="accounting-panel-reveal">
                  <Empty
                    title={t('empty.title')}
                    hint={t('empty.description', { days: String(effectiveDays) })}
                  />
                </div>
              )
            ) : (
              <div className="accounting-table-region space-y-3" data-testid="recovery-items-list">
                {visibleItems.map((item) => {
                  const displayReference = item.reference || item.id.slice(0, 8);
                  const isCopied = effectiveCopiedId === item.id;
                  return (
                    <Card
                      key={`${item.kind}-${item.id}-${item.reversalEntryId}`}
                      className="p-4"
                      data-testid={`recovery-item-${item.kind}-${item.id}`}
                    >
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant="outline">{kindLabel(item)}</Badge>
                            <span className="break-words font-mono text-sm font-semibold text-foreground">
                              {displayReference}
                            </span>
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {t('voucherDateLabel', { date: f.date(item.voucherDate) })}
                            </span>
                            <Badge variant="secondary" className="tabular-nums">
                              {t('reversedDateBadge', { date: f.date(item.reversedDate) })}
                            </Badge>
                          </div>

                          {item.partyName && (
                            <p className="break-words text-sm font-medium text-foreground">
                              {item.partyName}
                            </p>
                          )}

                          {item.originalMemo && (
                            <p className="break-words text-xs text-muted-foreground">
                              <span className="font-medium text-foreground">{t('originalMemoLabel')}:</span>{' '}
                              {item.originalMemo}
                            </p>
                          )}

                          {item.reason && (
                            <p className="break-words text-xs text-muted-foreground">
                              <span className="font-medium text-foreground">{t('reasonLabel')}:</span>{' '}
                              {item.reason}
                            </p>
                          )}
                        </div>

                        <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
                          <span className="font-mono text-sm font-semibold text-foreground tabular-nums">
                            {formatMoney(
                              item.amount,
                              locale,
                              normalizeVoucherRecoveryCurrency(item.currency, primaryCurrency),
                            )}
                          </span>

                          <div className="flex flex-wrap items-center gap-2">
                            <Link
                              to="/$slug/journal"
                              params={{ slug }}
                              {...(ISO_DATE_RE.test(item.reversedDate)
                                ? { search: { from: item.reversedDate, to: item.reversedDate } }
                                : {})}
                              {...(item.reversalEntryId ? { hash: `entry-${item.reversalEntryId}` } : {})}
                              aria-label={t('inspectLedgerAria', {
                                reference: displayReference,
                              })}
                              className="inline-flex min-h-11 items-center rounded-md border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              data-testid={`recovery-inspect-${item.id}`}
                            >
                              {t('inspectLedgerAction')}
                            </Link>
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11"
                              disabled={!orgMatchesSlug}
                              aria-label={
                                isCopied
                                  ? t('recreateCopiedAria', { reference: displayReference })
                                  : t('recreateAria', { reference: displayReference })
                              }
                              onClick={() => handleRecreate(item)}
                              data-testid={`recovery-recreate-${item.id}`}
                            >
                              {isCopied ? t('recreateCopied') : t('recreateAction')}
                            </Button>
                          </div>
                        </div>
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </TabsContent>
        ))}
      </Tabs>
    </PageCanvas>
  );
}
