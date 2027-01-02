// SPDX-License-Identifier: AGPL-3.0-only
// Org-wide Quotes workspace (/$slug/quotes, #10657):
// - Full-bleed layout grouped under Deals TAB_GROUPS (Deals | Quotes | Sales Orders).
// - Interactive 4-card StatStrip from orpc.crm.quotes.report (sent, accepted, draft, declined; clicking toggles status).
// - Embedded FilterBar with accent-insensitive search and status pills, stacked mobile-friendly DataTable linking to
//   /$slug/deals/$dealId?tab=quotes&quote=<id> and /$slug/contacts/$contactId, quick PDF download, QuotePresetsDialog,
//   and cursor pagination. Works fully with Finance off and AI off; zero coworker chat buttons.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent, type PointerEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  QUOTE_STATUSES,
  type QuoteReport,
  type QuoteStatus,
  type QuoteSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';
import { DealsWorkspaceTabs } from '../components/deals-workspace-tabs.tsx';
import { QuoteCreateDialog } from '../components/quote-create-dialog.tsx';
import {
  QuotePdfPreviewDialog,
  quotePdfFilename,
  type QuotePdfPreviewTarget,
} from '../components/quote-pdf-preview.tsx';
import { QuotePresetsDialog } from '../components/quote-presets-dialog.tsx';
import { quoteLabel } from '../components/quote-send.tsx';
import { CodeText, DataTable, Empty, ErrorText, LoadError, MoneyText, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { apiFetch, errorMessage, orpc } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import type { Locale } from '../i18n/locale.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import {
  contactHoverKey,
  createHoverPrefetchScheduler,
  defaultContactGetInput,
  defaultDealGetInput,
  defaultQuoteGetInput,
  normalizeQuoteUuid,
  prefetchQuoteEntity,
  quoteHoverKey,
  scheduleIdleQuoteWarm,
  selectIdleWarmQuoteTargets,
  type HoverPrefetchScheduler,
  type QuoteWarmTarget,
} from '../lib/quotes-prefetch.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import { foldWord } from '../lib/search-fold.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';

type QuoteCursor = { createdAt: string; id: string };
type QuoteStatKey = 'sent' | 'accepted' | 'draft' | 'declined';

export interface QuoteReportBucket {
  count: number;
  total: string;
}

export interface QuoteReportSummary {
  sent: QuoteReportBucket;
  accepted: QuoteReportBucket;
  draft: QuoteReportBucket;
  declined: QuoteReportBucket;
}

function isFocusMovingWithin(e: FocusEvent<HTMLAnchorElement>): boolean {
  return (
    typeof Node !== 'undefined' &&
    e.relatedTarget instanceof Node &&
    typeof e.currentTarget.contains === 'function' &&
    e.currentTarget.contains(e.relatedTarget)
  );
}

const ZERO_BUCKET: QuoteReportBucket = { count: 0, total: '0' };
const KPI_STATUS_ORDER: readonly QuoteStatKey[] = ['sent', 'accepted', 'draft', 'declined'];
const SEARCH_WORD_RE = /[\p{L}\p{N}]+/gu;

function normalizeSearch(raw: string): string {
  return foldWord(raw).trim().replace(/\s+/g, ' ');
}

function matchesSearch(parts: ReadonlyArray<string | null | undefined>, query: string): boolean {
  const normalized = normalizeSearch(query);
  if (normalized === '') return true;
  const haystack = normalizeSearch(parts.filter((part): part is string => Boolean(part)).join(' '));
  if (haystack.includes(normalized)) return true;
  const tokens = normalized.match(SEARCH_WORD_RE) ?? [];
  if (tokens.length === 0) return false;
  const words = haystack.match(SEARCH_WORD_RE) ?? [];
  return tokens.every((token) => words.some((word) => word.startsWith(token)));
}

export interface QuoteReportCurrencyAmount {
  currency: string;
  count: number;
  total: string;
}

export interface QuoteReportMultiCurrencyBucket {
  count: number;
  entries: QuoteReportCurrencyAmount[];
}

export interface QuoteReportMultiCurrencySummary {
  sent: QuoteReportMultiCurrencyBucket;
  accepted: QuoteReportMultiCurrencyBucket;
  draft: QuoteReportMultiCurrencyBucket;
  declined: QuoteReportMultiCurrencyBucket;
}

/** Extracts the 4 status KPI buckets from `crm.quotes.report` with safe zero fallbacks. */
export function summarizeQuoteReport(report: QuoteReport | undefined): QuoteReportSummary {
  const byStatus = new Map<QuoteStatus, QuoteReportBucket>();
  for (const row of report?.byStatus ?? []) {
    byStatus.set(row.status, { count: row.count, total: row.total });
  }
  return {
    sent: byStatus.get('sent') ?? ZERO_BUCKET,
    accepted: byStatus.get('accepted') ?? ZERO_BUCKET,
    draft: byStatus.get('draft') ?? ZERO_BUCKET,
    declined: byStatus.get('declined') ?? ZERO_BUCKET,
  };
}

/** Groups status KPI totals by currency so mixed-currency orgs never sum amounts across currencies. */
export function summarizeQuoteReportByCurrency(
  report: QuoteReport | undefined,
  fallbackCurrency = 'VND',
): QuoteReportMultiCurrencySummary {
  const defaultCurrency = report?.currency ?? fallbackCurrency;
  const groups = report?.byCurrency;
  if (!groups || groups.length === 0) {
    const legacy = summarizeQuoteReport(report);
    const wrap = (b: QuoteReportBucket): QuoteReportMultiCurrencyBucket => ({
      count: b.count,
      entries: [{ currency: defaultCurrency, count: b.count, total: b.total }],
    });
    return {
      sent: wrap(legacy.sent),
      accepted: wrap(legacy.accepted),
      draft: wrap(legacy.draft),
      declined: wrap(legacy.declined),
    };
  }
  const build = (status: QuoteStatKey): QuoteReportMultiCurrencyBucket => {
    let count = 0;
    const entries: QuoteReportCurrencyAmount[] = [];
    for (const group of groups) {
      const row = group.byStatus.find((s) => s.status === status);
      if (row && row.count > 0) {
        count += row.count;
        entries.push({ currency: group.currency, count: row.count, total: row.total });
      }
    }
    if (entries.length === 0) {
      entries.push({ currency: groups[0]?.currency ?? defaultCurrency, count: 0, total: '0' });
    }
    return { count, entries };
  };
  return {
    sent: build('sent'),
    accepted: build('accepted'),
    draft: build('draft'),
    declined: build('declined'),
  };
}

function formatMultiCurrencyEntries(entries: readonly QuoteReportCurrencyAmount[], locale: Locale): string {
  return entries.map((e) => formatMoney(e.total, locale, e.currency)).join(' · ');
}

/** Filters loaded quotes by accent-insensitive text across quote number, deal title, and customer name. */
export function filterQuotes(items: readonly QuoteSummary[], search: string, status: QuoteStatus | ''): QuoteSummary[] {
  return items.filter((quote) => {
    if (status !== '' && quote.status !== status) return false;
    if (search.trim() !== '') {
      return matchesSearch([quote.number, quoteLabel(quote), quote.dealTitle, quote.partyName], search);
    }
    return true;
  });
}

function statusVariant(status: QuoteStatus, expired: boolean): 'outline' | 'warning' | 'success' | 'destructive' | 'secondary' {
  if (expired) return 'warning';
  if (status === 'accepted') return 'success';
  if (status === 'declined') return 'destructive';
  if (status === 'draft') return 'outline';
  return 'secondary';
}

export async function downloadQuotePdf(
  quote: Pick<QuoteSummary, 'id' | 'number'>,
  isGlobal = false,
  orgSlug?: string,
): Promise<void> {
  const response = await apiFetch(
    `/api/crm/quotes/${encodeURIComponent(quote.id)}/pdf`,
    orgSlug !== undefined ? { orgSlug } : {},
  );
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = quotePdfFilename(quote, isGlobal);
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function QuotesPage() {
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const navigate = useNavigate();
  const routeSearch = useSearch({ strict: false }) as { status?: QuoteStatus; q?: string } | undefined;
  const t = useTranslations('quotes');
  const { locale } = useLocaleSetting();

  const urlStatus = routeSearch?.status ?? '';
  const urlQuery = routeSearch?.q ?? '';
  const [statusFilter, setStatusFilter] = useState<QuoteStatus | ''>(() => urlStatus);
  const [search, setSearch] = useState(() => urlQuery);
  const [createOpen, setCreateOpen] = useState(false);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [previewQuote, setPreviewQuote] = useState<QuotePdfPreviewTarget | null>(null);

  useEffect(() => {
    setStatusFilter(urlStatus);
    setSearch(urlQuery);
    setPreviewQuote(null);
  }, [slug, urlStatus, urlQuery]);

  const org = useQuery(orpc.org.get.queryOptions());
  const role = org.data?.role;
  const orgBaseCurrency = org.data?.baseCurrency ?? 'VND';
  const isGlobalOrg = org.data?.localizationPack === 'global';
  const canEdit = role === 'owner' || role === 'admin' || role === 'member';

  const reportOptions = orpc.crm.quotes.report.queryOptions({ input: { days: null } });
  const reportQuery = useQuery({
    ...reportOptions,
    queryKey: [...reportOptions.queryKey, slug],
    retry: false,
  });
  const reportReady = Boolean(reportQuery.data) && !reportQuery.isError;
  const kpi = useMemo(() => summarizeQuoteReportByCurrency(reportQuery.data, orgBaseCurrency), [reportQuery.data, orgBaseCurrency]);

  const listOptions = orpc.crm.quotes.list.infiniteOptions({
    input: (cursor: QuoteCursor | undefined) => ({
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(cursor ? { cursor } : {}),
    }),
    initialPageParam: undefined as QuoteCursor | undefined,
    getNextPageParam: (page) => page.next ?? undefined,
  });
  const quotesQuery = useInfiniteQuery({
    ...listOptions,
    queryKey: [...listOptions.queryKey, slug],
    placeholderData: (previousData, previousQuery) =>
      slug.length > 0 && previousQuery?.queryKey.at(-1) === slug ? previousData : undefined,
  });

  const pdfMutation = useMutation({
    mutationFn: async (quote: Pick<QuoteSummary, 'id' | 'number'>) => {
      setDownloadingId(quote.id);
      try {
        await downloadQuotePdf(quote, isGlobalOrg, slug);
      } finally {
        setDownloadingId((current) => (current === quote.id ? null : current));
      }
    },
  });

  const loadedRows = useMemo(() => quotesQuery.data?.pages.flatMap((page) => page.items) ?? [], [quotesQuery.data]);
  const rows = useMemo(() => filterQuotes(loadedRows, search, statusFilter), [loadedRows, search, statusFilter]);

  const activeQueryClient = useQueryClient();
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(activeQueryClient);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const orgMatchesSlugRef = useRef(orgMatchesSlug);
  orgMatchesSlugRef.current = orgMatchesSlug;

  const visibleQuotesById = useMemo(() => {
    const map = new Map<string, QuoteSummary>();
    for (const item of rows) {
      const normalized = normalizeQuoteUuid(item.id);
      if (normalized && !map.has(normalized)) map.set(normalized, item);
    }
    return map;
  }, [rows]);
  const visibleQuotesByIdRef = useRef<ReadonlyMap<string, QuoteSummary>>(visibleQuotesById);
  visibleQuotesByIdRef.current = visibleQuotesById;

  const visiblePartyIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of rows) {
      const normalized = normalizeQuoteUuid(item.partyId);
      if (normalized) set.add(normalized);
    }
    return set;
  }, [rows]);
  const visiblePartyIdsRef = useRef<ReadonlySet<string>>(visiblePartyIds);
  visiblePartyIdsRef.current = visiblePartyIds;

  type PendingHoverPrefetch =
    | { key: string; kind: 'quote'; id: string; org: string; epoch: number }
    | { key: string; kind: 'contact'; id: string; org: string; epoch: number };
  const pendingPrefetchRef = useRef<PendingHoverPrefetch | null>(null);
  const prefetchSchedulerRef = useRef<HoverPrefetchScheduler | null>(null);

  const buildGuardDeps = useCallback(
    (expectedOrg: string, expectedEpoch: number) => ({
      queryClient: activeQueryClient,
      orgSlug: expectedOrg,
      getCurrentOrg: () => {
        if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return null;
        return captureCurrentOrg();
      },
      isCancelled: () => {
        if (activeSlugRef.current !== expectedOrg) return true;
        if (!orgMatchesSlugRef.current) return true;
        if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return true;
        return captureCurrentOrg() !== expectedOrg;
      },
      getEpoch: () => getCacheEpoch(activeQueryClient),
    }),
    [activeQueryClient],
  );

  const triggerQuoteTargetPrefetch = useCallback(
    (
      target: QuoteWarmTarget,
      expectedOrg: string,
      expectedEpoch: number,
      opts?: { ignoreInvalidatedWithinStaleTime?: boolean | undefined },
    ) => {
      if (!expectedOrg || activeSlugRef.current !== expectedOrg) return Promise.resolve();
      if (!orgMatchesSlugRef.current) return Promise.resolve();
      if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return Promise.resolve();
      const baseDeps = buildGuardDeps(expectedOrg, expectedEpoch);
      const quotePromise = prefetchQuoteEntity(
        {
          ...baseDeps,
          getQueryOptions: (id) =>
            orpc.crm.quotes.get.queryOptions({ input: defaultQuoteGetInput(id) }),
          expectedVersion: target.version,
          ignoreInvalidatedWithinStaleTime: opts?.ignoreInvalidatedWithinStaleTime,
        },
        target.quoteId,
      );
      const dealPromise = target.dealId
        ? prefetchQuoteEntity(
            {
              ...baseDeps,
              getQueryOptions: (id) =>
                orpc.crm.deals.get.queryOptions({ input: defaultDealGetInput(id) }),
              ignoreInvalidatedWithinStaleTime: opts?.ignoreInvalidatedWithinStaleTime,
            },
            target.dealId,
          )
        : Promise.resolve();
      return Promise.all([quotePromise, dealPromise]).then(() => undefined);
    },
    [activeQueryClient, buildGuardDeps],
  );

  const triggerContactPrefetch = useCallback(
    (partyId: string, expectedOrg: string, expectedEpoch: number) => {
      const normalizedId = normalizeQuoteUuid(partyId);
      if (!normalizedId || !visiblePartyIdsRef.current.has(normalizedId)) return Promise.resolve();
      if (!expectedOrg || activeSlugRef.current !== expectedOrg) return Promise.resolve();
      if (!orgMatchesSlugRef.current) return Promise.resolve();
      if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return Promise.resolve();
      const baseDeps = buildGuardDeps(expectedOrg, expectedEpoch);
      return prefetchQuoteEntity(
        {
          ...baseDeps,
          getQueryOptions: (id) =>
            orpc.crm.contacts.get.queryOptions({ input: defaultContactGetInput(id) }),
        },
        normalizedId,
      );
    },
    [activeQueryClient, buildGuardDeps],
  );

  const warmFilterKey = JSON.stringify({
    slug,
    statusFilter,
    search: search.trim(),
  });

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((key) => {
      const pending = pendingPrefetchRef.current;
      pendingPrefetchRef.current = null;
      if (!pending || pending.key !== key) return;
      if (pending.kind === 'quote') {
        const quote = visibleQuotesByIdRef.current.get(pending.id);
        if (!quote) return;
        void triggerQuoteTargetPrefetch(
          {
            quoteId: pending.id,
            dealId: normalizeQuoteUuid(quote.dealId),
            partyId: normalizeQuoteUuid(quote.partyId),
            version: quote.version,
          },
          pending.org,
          pending.epoch,
        );
      } else {
        void triggerContactPrefetch(pending.id, pending.org, pending.epoch);
      }
    });
    prefetchSchedulerRef.current = scheduler;
    return () => {
      pendingPrefetchRef.current = null;
      scheduler.dispose();
      if (prefetchSchedulerRef.current === scheduler) {
        prefetchSchedulerRef.current = null;
      }
    };
  }, [triggerQuoteTargetPrefetch, triggerContactPrefetch]);

  useEffect(() => {
    return () => {
      pendingPrefetchRef.current = null;
      prefetchSchedulerRef.current?.cancel();
    };
  }, [slug, cacheEpoch, warmFilterKey]);

  const scheduleQuotePrefetch = useCallback(
    (quoteId: string) => {
      if (!orgMatchesSlugRef.current) return;
      const key = quoteHoverKey(quoteId);
      const normalizedId = normalizeQuoteUuid(quoteId);
      if (!key || !normalizedId || !visibleQuotesByIdRef.current.has(normalizedId)) return;
      const originOrg = activeSlugRef.current;
      if (!originOrg || captureCurrentOrg() !== originOrg) return;
      pendingPrefetchRef.current = {
        key,
        kind: 'quote',
        id: normalizedId,
        org: originOrg,
        epoch: getCacheEpoch(activeQueryClient),
      };
      prefetchSchedulerRef.current?.schedule(key);
    },
    [activeQueryClient],
  );

  const cancelQuotePrefetch = useCallback((quoteId?: string) => {
    const key = quoteId !== undefined ? quoteHoverKey(quoteId) : undefined;
    if (quoteId !== undefined && !key) return;
    if (key === undefined || pendingPrefetchRef.current?.key === key) {
      pendingPrefetchRef.current = null;
    }
    prefetchSchedulerRef.current?.cancel(key ?? undefined);
  }, []);

  const scheduleContactPrefetch = useCallback(
    (partyId: string) => {
      if (!orgMatchesSlugRef.current) return;
      const key = contactHoverKey(partyId);
      const normalizedId = normalizeQuoteUuid(partyId);
      if (!key || !normalizedId || !visiblePartyIdsRef.current.has(normalizedId)) return;
      const originOrg = activeSlugRef.current;
      if (!originOrg || captureCurrentOrg() !== originOrg) return;
      pendingPrefetchRef.current = {
        key,
        kind: 'contact',
        id: normalizedId,
        org: originOrg,
        epoch: getCacheEpoch(activeQueryClient),
      };
      prefetchSchedulerRef.current?.schedule(key);
    },
    [activeQueryClient],
  );

  const cancelContactPrefetch = useCallback((partyId?: string) => {
    const key = partyId !== undefined ? contactHoverKey(partyId) : undefined;
    if (partyId !== undefined && !key) return;
    if (key === undefined || pendingPrefetchRef.current?.key === key) {
      pendingPrefetchRef.current = null;
    }
    prefetchSchedulerRef.current?.cancel(key ?? undefined);
  }, []);

  const listReadyForWarm =
    orgMatchesSlug &&
    !quotesQuery.isPending &&
    !quotesQuery.isFetching &&
    !quotesQuery.isPlaceholderData &&
    !quotesQuery.error &&
    rows.length > 0;
  const idleWarmTargets = useMemo(() => selectIdleWarmQuoteTargets(rows), [rows]);
  const idleWarmKey = idleWarmTargets
    .map((target) => `${target.quoteId}@${target.version ?? ''}:${target.dealId ?? ''}`)
    .join(',');
  const idleWarmTargetsRef = useRef(idleWarmTargets);
  idleWarmTargetsRef.current = idleWarmTargets;

  // Idle-warm `crm.quotes.get` (and `crm.deals.get` when missing/stale) for up to 2 visible quotes
  // using the exact query options read by DealQuotes and DealDetailPage, skipping hidden tabs and Save-Data.
  useEffect(() => {
    if (!listReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmTargetsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(activeQueryClient);
    if (!originSlug || captureCurrentOrg() !== originSlug) return;

    const handle = scheduleIdleQuoteWarm({
      targets,
      isCancelled: () => {
        if (activeSlugRef.current !== originSlug) return true;
        if (!orgMatchesSlugRef.current) return true;
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return true;
        return captureCurrentOrg() !== originSlug;
      },
      onWarm: (target) =>
        triggerQuoteTargetPrefetch(target, originSlug, originEpoch, {
          ignoreInvalidatedWithinStaleTime: true,
        }),
    });
    return () => handle.cancel();
  }, [
    activeQueryClient,
    listReadyForWarm,
    pageVisible,
    slug,
    cacheEpoch,
    warmFilterKey,
    idleWarmKey,
    triggerQuoteTargetPrefetch,
  ]);

  const hasActiveFilters = statusFilter !== '' || search.trim() !== '';
  const clearFilters = () => {
    setStatusFilter('');
    setSearch('');
  };
  const toggleKpiStatus = (status: QuoteStatKey) => {
    setStatusFilter((current) => (current === status ? '' : status));
  };

  const head = [
    t('workspace.columns.quote'),
    t('workspace.columns.deal'),
    t('workspace.columns.customer'),
    t('workspace.columns.status'),
    t('workspace.columns.validUntil'),
    t('workspace.columns.total'),
    t('workspace.columns.actions'),
  ];

  return (
    <div className="px-4 py-3 md:px-6" data-testid="quotes-workspace">
      <ScreenTitle name={t('workspace.title')} />
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{t('workspace.title')}</h1>
          <DealsWorkspaceTabs active="quotes" slug={slug} />
        </div>
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/deals"
              params={{ slug }}
              search={{ tab: 'pricing' }}
              className={`inline-flex items-center justify-center rounded-md border border-input bg-background px-3 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground ${PHONE_TARGET}`}
              data-testid="quotes-workspace-pricing-link"
            >
              {t('bundles.manageLink')}
            </Link>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`shrink-0 ${PHONE_TARGET}`}
              onClick={() => setPresetsOpen(true)}
              data-testid="quotes-workspace-presets-btn"
            >
              {t('presets.button')}
            </Button>
            <Button
              type="button"
              size="sm"
              className={`shrink-0 ${PHONE_TARGET}`}
              onClick={() => setCreateOpen(true)}
              data-testid="quotes-workspace-create-btn"
            >
              {t('workspace.createButton')}
            </Button>
          </div>
        )}
      </header>

      <StatStrip columns={4} className="mb-4" aria-label={t('workspace.kpiLabel')} data-testid="quotes-stat-strip">
        {KPI_STATUS_ORDER.map((status) => {
          const bucket = kpi[status];
          return (
            <StatCard
              key={status}
              density="compact"
              data-testid={`quotes-stat-${status}`}
              label={t(`status.${status}`)}
              value={reportReady ? <MoneyText>{formatMultiCurrencyEntries(bucket.entries, locale)}</MoneyText> : '-'}
              hint={
                reportReady
                  ? t('workspace.quoteCount', { count: String(bucket.count) })
                  : reportQuery.isError
                    ? t('workspace.kpiUnavailable')
                    : t('workspace.kpiLoading')
              }
              active={statusFilter === status}
              onClick={() => toggleKpiStatus(status)}
            />
          );
        })}
      </StatStrip>

      {reportQuery.isError && (
        <div
          role="alert"
          data-testid="quotes-report-error"
          className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
        >
          <span>{t('workspace.kpiError')}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            loading={reportQuery.isFetching}
            disabled={reportQuery.isFetching}
            onClick={() => void reportQuery.refetch()}
            data-testid="quotes-report-retry"
          >
            {t('workspace.retry')}
          </Button>
        </div>
      )}

      <FilterBar
        variant="embedded"
        className="mb-4 rounded-xl border border-border"
        role="search"
        aria-label={t('workspace.filterLabel')}
        hasActiveFilters={hasActiveFilters}
        onClearAll={clearFilters}
        clearLabel={t('workspace.clearFilters')}
        search={
          <div className="min-w-44 flex-1 sm:max-w-xs">
            <Input
              id="quotes-search"
              type="search"
              aria-label={t('workspace.searchLabel')}
              placeholder={t('workspace.searchPlaceholder')}
              maxLength={100}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-testid="quotes-search-input"
            />
          </div>
        }
        filters={
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={t('workspace.statusFilterLabel')}
            data-testid="quotes-status-pills"
          >
            <Button
              type="button"
              size="sm"
              variant={statusFilter === '' ? 'default' : 'outline'}
              aria-pressed={statusFilter === ''}
              className={PHONE_TARGET}
              onClick={() => setStatusFilter('')}
              data-testid="quotes-status-pill-all"
            >
              {t('workspace.statusAll')}
            </Button>
            {QUOTE_STATUSES.map((status) => {
              const active = statusFilter === status;
              return (
                <Button
                  key={status}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  className={PHONE_TARGET}
                  onClick={() => setStatusFilter(active ? '' : status)}
                  data-testid={`quotes-status-pill-${status}`}
                >
                  {t(`status.${status}`)}
                </Button>
              );
            })}
          </div>
        }
      />

      {pdfMutation.error && (
        <div className="mb-3">
          <ErrorText>{errorMessage(pdfMutation.error)}</ErrorText>
        </div>
      )}

      {quotesQuery.isPending && loadedRows.length === 0 ? (
        <TableSkeleton columns={head.length} />
      ) : quotesQuery.error && loadedRows.length === 0 ? (
        <LoadError error={quotesQuery.error} refetch={quotesQuery.refetch} isFetching={quotesQuery.isFetching} />
      ) : rows.length === 0 ? (
        <>
          <Empty
            title={hasActiveFilters ? t('workspace.noMatch') : t('workspace.empty')}
            hint={
              hasActiveFilters
                ? quotesQuery.hasNextPage
                  ? t('workspace.noMatchLoadMoreHint')
                  : undefined
                : canEdit
                  ? t('workspace.emptyHint')
                  : t('workspace.emptyHintReadOnly')
            }
            action={
              !hasActiveFilters && canEdit ? (
                <Button
                  type="button"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => setCreateOpen(true)}
                  data-testid="quotes-empty-create-btn"
                >
                  {t('workspace.createButton')}
                </Button>
              ) : undefined
            }
          />
          {quotesQuery.hasNextPage && (
            <div className="mt-3 flex justify-center sm:justify-start">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                loading={quotesQuery.isFetchingNextPage}
                disabled={quotesQuery.isFetchingNextPage}
                onClick={() => void quotesQuery.fetchNextPage()}
                data-testid="quotes-load-more"
              >
                {t('workspace.loadMore')}
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          <DataTable head={head} numeric={[5]} stacked>
            {rows.map((quote) => {
              const label = quote.number ? quoteLabel(quote) : t('draftLabel');
              const isDownloading = downloadingId === quote.id && pdfMutation.isPending;
              const linkQuoteId = normalizeQuoteUuid(quote.id) ?? quote.id;
              const linkDealId = normalizeQuoteUuid(quote.dealId) ?? quote.dealId;
              const linkPartyId = normalizeQuoteUuid(quote.partyId) ?? quote.partyId;
              const quoteLinkHandlers = {
                onPointerEnter: (e: PointerEvent<HTMLAnchorElement>) => {
                  if (e.pointerType === 'touch') return;
                  scheduleQuotePrefetch(quote.id);
                },
                onPointerLeave: () => cancelQuotePrefetch(quote.id),
                onFocus: (e: FocusEvent<HTMLAnchorElement>) => {
                  if (isFocusMovingWithin(e)) return;
                  scheduleQuotePrefetch(quote.id);
                },
                onBlur: (e: FocusEvent<HTMLAnchorElement>) => {
                  if (isFocusMovingWithin(e)) return;
                  cancelQuotePrefetch(quote.id);
                },
              };
              const partyLinkHandlers = {
                onPointerEnter: (e: PointerEvent<HTMLAnchorElement>) => {
                  if (e.pointerType === 'touch') return;
                  scheduleContactPrefetch(quote.partyId);
                },
                onPointerLeave: () => cancelContactPrefetch(quote.partyId),
                onFocus: (e: FocusEvent<HTMLAnchorElement>) => {
                  if (isFocusMovingWithin(e)) return;
                  scheduleContactPrefetch(quote.partyId);
                },
                onBlur: (e: FocusEvent<HTMLAnchorElement>) => {
                  if (isFocusMovingWithin(e)) return;
                  cancelContactPrefetch(quote.partyId);
                },
              };
              return (
                <TableRow key={quote.id} data-testid="quote-workspace-row">
                  <TableCell className="text-sm">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Link
                        to="/$slug/deals/$dealId"
                        params={{ slug, dealId: linkDealId }}
                        search={{ tab: 'quotes', quote: linkQuoteId }}
                        className={`inline-flex items-center rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                        data-testid="quote-workspace-open-link"
                        {...quoteLinkHandlers}
                      >
                        {quote.number ? <CodeText>{label}</CodeText> : label}
                      </Link>
                      <AiWrittenBadge actorOrigin={quote.actorOrigin} tainted={quote.tainted} />
                    </div>
                  </TableCell>
                  <TableCell data-label={t('workspace.columns.deal')} className="text-sm">
                    <Link
                      to="/$slug/deals/$dealId"
                      params={{ slug, dealId: linkDealId }}
                      search={{ tab: 'quotes', quote: linkQuoteId }}
                      className={`inline-flex items-center rounded-sm text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                      data-testid="quote-workspace-deal-link"
                      {...quoteLinkHandlers}
                    >
                      {quote.dealTitle}
                    </Link>
                  </TableCell>
                  <TableCell data-label={t('workspace.columns.customer')} className="text-sm">
                    <Link
                      to="/$slug/contacts/$contactId"
                      params={{ slug, contactId: linkPartyId }}
                      className={`inline-flex items-center rounded-sm text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                      data-testid="quote-workspace-party-link"
                      {...partyLinkHandlers}
                    >
                      {quote.partyName}
                    </Link>
                  </TableCell>
                  <TableCell data-label={t('workspace.columns.status')} className="text-sm">
                    <Badge variant={statusVariant(quote.status, quote.expired)} data-testid="quote-workspace-status">
                      {quote.expired ? t('status.expired') : t(`status.${quote.status}`)}
                    </Badge>
                  </TableCell>
                  <TableCell data-label={t('workspace.columns.validUntil')} className="text-sm tabular-nums">
                    {formatDate(quote.validUntil, locale)}
                  </TableCell>
                  <TableCell data-label={t('workspace.columns.total')} className="text-right text-sm">
                    <div className="flex flex-col sm:items-end">
                      <MoneyText className="font-semibold text-foreground">
                        {formatMoney(quote.total, locale, quote.currency ?? orgBaseCurrency)}
                      </MoneyText>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {t('workspace.lineCount', { count: String(quote.lineCount) })}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell data-label={t('workspace.columns.actions')} className="text-sm">
                    <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        aria-label={t('workspace.previewPdfOf', { label })}
                        onClick={() => setPreviewQuote({ id: quote.id, number: quote.number, label })}
                        data-testid="quote-workspace-preview-btn"
                      >
                        {t('row.previewPdf')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={isDownloading}
                        disabled={pdfMutation.isPending}
                        aria-label={t('workspace.downloadPdfOf', { label })}
                        onClick={() => pdfMutation.mutate({ id: quote.id, number: quote.number })}
                        data-testid="quote-workspace-pdf-btn"
                      >
                        {t('row.pdf')}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </DataTable>
          {quotesQuery.hasNextPage && (
            <div className="mt-3 flex justify-center sm:justify-start">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                loading={quotesQuery.isFetchingNextPage}
                disabled={quotesQuery.isFetchingNextPage}
                onClick={() => void quotesQuery.fetchNextPage()}
                data-testid="quotes-load-more"
              >
                {t('workspace.loadMore')}
              </Button>
            </div>
          )}
        </>
      )}

      <QuotePdfPreviewDialog
        open={previewQuote !== null}
        quote={previewQuote}
        orgSlug={slug}
        isGlobal={isGlobalOrg}
        onOpenChange={(open) => {
          if (!open) setPreviewQuote(null);
        }}
      />

      {canEdit && (
        <>
          <QuoteCreateDialog
            open={createOpen}
            onOpenChange={setCreateOpen}
            slug={slug}
            orgBaseCurrency={orgBaseCurrency}
            onCreated={(quote) => {
              void navigate({
                to: '/$slug/deals/$dealId',
                params: { slug, dealId: quote.dealId },
                search: { tab: 'quotes', quote: quote.id },
              });
            }}
          />
          <QuotePresetsDialog
            open={presetsOpen}
            onOpenChange={setPresetsOpen}
            canEdit={canEdit}
            currency={orgBaseCurrency}
            defaultVat={isGlobalOrg ? '0%' : '10%'}
          />
        </>
      )}
    </div>
  );
}
