// SPDX-License-Identifier: AGPL-3.0-only
// Org-wide Sales Orders workspace (/$slug/orders, #10657):
// - Full-bleed layout grouped under Deals TAB_GROUPS (Deals | Quotes | Sales Orders).
// - Interactive StatStrip using Decimal (@ludy/l10n-vn) for exact confirmed money totals and cancelled counts.
// - Embedded FilterBar (accent-insensitive search + status pills), stacked mobile-friendly DataTable with deal and
//   customer links, OrderSettlementChip, conditional Finance invoice status badge (gracefully hidden when Finance is
//   off or unavailable), and cursor pagination. Works fully with Finance off and AI off; zero coworker chat buttons.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  ORDER_LINE_INVOICE_ORDERS_MAX,
  RETAINER_LIST_LIMIT_MAX,
  SALES_ORDER_REASON_MAX,
  SALES_ORDER_STATUSES,
  type RetainerView,
  type SalesOrderStatus,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DealsWorkspaceTabs } from '../components/deals-workspace-tabs.tsx';
import { DeliveryPanel } from '../components/deal-orders.tsx';
import { LoyaltyTierBadge } from '../components/loyalty-badge.tsx';
import { OrderPaymentPanel } from '../components/order-payment-panel.tsx';
import { OrderShippingPanel } from '../components/order-shipping-card.tsx';
import { OrderSettlementChip, financeModuleEnabled, useOrderSettlements } from '../components/order-settlement-chip.tsx';
import { useOrderInvoiceDraft } from '../components/quote-sign-handoff.tsx';
import { OrderRetainerTrigger } from '../components/retainer-drawer.tsx';
import { GrantServicePackDialog } from '../components/service-pack-dialogs.tsx';
import { CodeText, DataTable, Empty, ErrorText, Field, LoadError, MoneyText, RowsSkeleton, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import type { Locale } from '../i18n/locale.ts';
import { useModulesVersion } from '../lib/org-modules.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import {
  createHoverPrefetchScheduler,
  defaultSalesOrderGetInput,
  normalizeSalesOrderId,
  opensOrderDetailDialog,
  prefetchSalesOrder,
  scheduleIdleSalesOrderWarm,
  selectIdleWarmSalesOrderIds,
  type HoverPrefetchScheduler,
} from '../lib/sales-orders-prefetch.ts';
import { foldWord } from '../lib/search-fold.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';

function OrderWorkspaceInvoiceAction({
  orderId,
  slug,
  held,
}: {
  orderId: string;
  slug: string;
  held: ReadonlyMap<number, 'draft' | 'issued'> | undefined;
}) {
  const tOrders = useTranslations('quotes.orders');
  // Keep handoff lazy (enabled = false); clicking fetches fresh order handoff + lines inside draft.invoice.mutate().
  const draft = useOrderInvoiceDraft(orderId, false, held);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          loading={draft.invoice.isPending}
          disabled={draft.allSkipped}
          onClick={() => draft.invoice.mutate()}
          data-testid="order-detail-invoice-btn"
        >
          {tOrders('invoice')}
        </Button>
      </div>
      {draft.invoice.isSuccess && (
        <p className="text-xs text-muted-foreground" data-testid="order-detail-invoice-done">
          {tOrders('invoiceDone')}{' '}
          <Link to="/$slug/sales-invoices" params={{ slug }} className="text-link hover:underline">
            {tOrders('invoiceOpen')}
          </Link>
        </p>
      )}
      {draft.invoice.error && <ErrorText>{errorMessage(draft.invoice.error)}</ErrorText>}
    </div>
  );
}

type SalesOrderCursor = { createdAt: string; id: string };

export interface SalesOrdersKpi {
  confirmedCount: number;
  confirmedTotal: string;
  cancelledCount: number;
  cancelledTotal: string;
}

export interface SalesOrderCurrencyBucket {
  currency: string;
  count: number;
  total: string;
}

export interface SalesOrdersMultiCurrencyKpi {
  confirmedCount: number;
  confirmedByCurrency: SalesOrderCurrencyBucket[];
  cancelledCount: number;
  cancelledByCurrency: SalesOrderCurrencyBucket[];
}

export type OrderInvoiceSummaryState = 'none' | 'draft' | 'partial' | 'issued';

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

/** Aggregates confirmed and cancelled sales orders strictly via Decimal (never JS Number). */
export function summarizeSalesOrders(items: readonly SalesOrderSummary[]): SalesOrdersKpi {
  let confirmedCount = 0;
  let confirmedTotal = new Decimal(0);
  let cancelledCount = 0;
  let cancelledTotal = new Decimal(0);

  for (const order of items) {
    let amount: InstanceType<typeof Decimal> | null = null;
    try {
      const parsed = new Decimal(order.total);
      if (parsed.isFinite()) amount = parsed;
    } catch {
      amount = null;
    }
    if (order.status === 'confirmed') {
      confirmedCount += 1;
      if (amount !== null) confirmedTotal = confirmedTotal.plus(amount);
    } else if (order.status === 'cancelled') {
      cancelledCount += 1;
      if (amount !== null) cancelledTotal = cancelledTotal.plus(amount);
    }
  }

  return {
    confirmedCount,
    confirmedTotal: confirmedTotal.toFixed(),
    cancelledCount,
    cancelledTotal: cancelledTotal.toFixed(),
  };
}

/** Aggregates confirmed and cancelled sales orders per currency using Decimal (never sums mixed currencies). */
export function summarizeSalesOrdersByCurrency(
  items: readonly SalesOrderSummary[],
  fallbackCurrency = 'VND',
): SalesOrdersMultiCurrencyKpi {
  const confirmed = new Map<string, { count: number; total: InstanceType<typeof Decimal> }>();
  const cancelled = new Map<string, { count: number; total: InstanceType<typeof Decimal> }>();
  let confirmedCount = 0;
  let cancelledCount = 0;

  for (const order of items) {
    const currency = order.currency ?? fallbackCurrency;
    let amount: InstanceType<typeof Decimal> | null = null;
    try {
      const parsed = new Decimal(order.total);
      if (parsed.isFinite()) amount = parsed;
    } catch {
      amount = null;
    }
    if (order.status === 'confirmed') {
      confirmedCount += 1;
      const entry = confirmed.get(currency) ?? { count: 0, total: new Decimal(0) };
      entry.count += 1;
      if (amount !== null) entry.total = entry.total.plus(amount);
      confirmed.set(currency, entry);
    } else if (order.status === 'cancelled') {
      cancelledCount += 1;
      const entry = cancelled.get(currency) ?? { count: 0, total: new Decimal(0) };
      entry.count += 1;
      if (amount !== null) entry.total = entry.total.plus(amount);
      cancelled.set(currency, entry);
    }
  }

  const toBuckets = (map: Map<string, { count: number; total: InstanceType<typeof Decimal> }>): SalesOrderCurrencyBucket[] => {
    if (map.size === 0) return [];
    return [...map.entries()]
      .sort(([a], [b]) => (a === fallbackCurrency ? -1 : b === fallbackCurrency ? 1 : a.localeCompare(b)))
      .map(([currency, entry]) => ({ currency, count: entry.count, total: entry.total.toFixed() }));
  };

  return {
    confirmedCount,
    confirmedByCurrency: toBuckets(confirmed),
    cancelledCount,
    cancelledByCurrency: toBuckets(cancelled),
  };
}

function summarizePendingSalesOrdersByCurrency(
  items: readonly SalesOrderSummary[],
  fallbackCurrency = 'VND',
): { count: number; byCurrency: SalesOrderCurrencyBucket[] } {
  const pending = new Map<string, { count: number; total: InstanceType<typeof Decimal> }>();
  let count = 0;
  for (const order of items) {
    if (order.status !== 'pending_confirmation') continue;
    count += 1;
    const currency = order.currency ?? fallbackCurrency;
    let amount: InstanceType<typeof Decimal> | null = null;
    try {
      const parsed = new Decimal(order.total);
      if (parsed.isFinite()) amount = parsed;
    } catch {
      amount = null;
    }
    const entry = pending.get(currency) ?? { count: 0, total: new Decimal(0) };
    entry.count += 1;
    if (amount !== null) entry.total = entry.total.plus(amount);
    pending.set(currency, entry);
  }
  const byCurrency = [...pending.entries()]
    .sort(([a], [b]) => (a === fallbackCurrency ? -1 : b === fallbackCurrency ? 1 : a.localeCompare(b)))
    .map(([currency, entry]) => ({ currency, count: entry.count, total: entry.total.toFixed() }));
  return { count, byCurrency };
}

function formatOrderCurrencyBuckets(buckets: readonly SalesOrderCurrencyBucket[], locale: Locale, fallbackCurrency: string): string {
  if (buckets.length === 0) return formatMoney('0', locale, fallbackCurrency);
  return buckets.map((b) => formatMoney(b.total, locale, b.currency)).join(' · ');
}

/** Filters loaded sales orders by status and accent-insensitive text across order number, quote number, deal title, and customer name. */
export function filterSalesOrders(
  items: readonly SalesOrderSummary[],
  search: string,
  status: SalesOrderStatus | '',
): SalesOrderSummary[] {
  return items.filter((order) => {
    if (status !== '' && order.status !== status) return false;
    if (search.trim() !== '') {
      return matchesSearch([order.number, order.quoteNumber, order.dealTitle, order.buyerName, order.sourceChannel], search);
    }
    return true;
  });
}

/** Summarizes per-line Finance e-invoice status into one compact badge state for an order row. */
export function summarizeOrderInvoiceState(
  lines: ReadonlyArray<{ lineNo: number; state: 'draft' | 'issued' }> | undefined,
  lineCount: number,
): OrderInvoiceSummaryState {
  if (!lines || lines.length === 0) return 'none';
  const issuedCount = lines.filter((line) => line.state === 'issued').length;
  const draftCount = lines.filter((line) => line.state === 'draft').length;
  if (issuedCount > 0) {
    if (draftCount === 0 && (lineCount <= 0 || issuedCount >= lineCount)) return 'issued';
    return 'partial';
  }
  return draftCount > 0 ? 'draft' : 'none';
}

function invoiceBadgeVariant(state: OrderInvoiceSummaryState): 'success' | 'secondary' | 'warning' | 'outline' {
  if (state === 'issued') return 'success';
  if (state === 'partial') return 'secondary';
  if (state === 'draft') return 'warning';
  return 'outline';
}

export function SalesOrdersPage() {
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const routeSearch = useSearch({ strict: false }) as { status?: SalesOrderStatus; q?: string } | undefined;
  const t = useTranslations('quotes');
  const { locale } = useLocaleSetting();

  const urlStatus = routeSearch?.status ?? '';
  const urlQuery = routeSearch?.q ?? '';
  const [statusFilter, setStatusFilter] = useState<SalesOrderStatus | ''>(() => urlStatus);
  const [search, setSearch] = useState(() => urlQuery);
  const [copiedOrderId, setCopiedOrderId] = useState<string | null>(null);
  const [copyingOrderId, setCopyingOrderId] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<{ orderId: string; message: string } | null>(null);
  const [grantPackOrder, setGrantPackOrder] = useState<SalesOrderSummary | null>(null);
  const [storeCreditOrder, setStoreCreditOrder] = useState<SalesOrderSummary | null>(null);
  const [storeCreditAmount, setStoreCreditAmount] = useState('');
  const [storeCreditNote, setStoreCreditNote] = useState('');
  const [storeCreditError, setStoreCreditError] = useState<string | null>(null);
  const [orderGiftCardCode, setOrderGiftCardCode] = useState('');
  const [orderGiftCardError, setOrderGiftCardError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<{ orderId: string; message: string } | null>(null);
  const [detailOrderId, setDetailOrderId] = useState<string | null>(null);
  const [cancellingInDialog, setCancellingInDialog] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const detailOrderQuery = useQuery({
    ...orpc.crm.salesOrders.get.queryOptions({ input: { orderId: detailOrderId ?? '' } }),
    enabled: Boolean(detailOrderId),
  });
  const confirmOrderMutation = useMutation({
    mutationFn: (vars: { orderId: string; version: number }) =>
      client.crm.salesOrders.confirm({ orderId: vars.orderId, version: vars.version }),
    onMutate: () => setConfirmError(null),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
    },
    onError: (err, vars) => {
      setConfirmError({ orderId: vars.orderId, message: errorMessage(err) });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
    },
  });
  const cancelOrderMutation = useMutation(
    orpc.crm.salesOrders.cancel.mutationOptions({
      onSuccess: () => {
        setCancellingInDialog(false);
        setCancelReason('');
        void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
      },
      onError: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
      },
    }),
  );
  const applyOrderGiftCardMutation = useMutation({
    mutationFn: (vars: { orderId: string; code: string }) =>
      client.crm.giftCards.redeem({ code: vars.code, salesOrderId: vars.orderId }),
    onSuccess: () => {
      setOrderGiftCardCode('');
      setOrderGiftCardError(null);
      void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.giftCards.key() });
      toast(t('ordersWorkspace.giftCardAppliedToast'), 'success');
    },
    onError: (err) => setOrderGiftCardError(errorMessage(err)),
  });
  const issueStoreCreditMutation = useMutation({
    mutationFn: () => {
      if (!storeCreditOrder) throw new Error('missing order');
      const cleaned = storeCreditAmount.trim();
      if (!cleaned) throw new Error(t('ordersWorkspace.storeCreditAmountInvalid'));
      return client.crm.giftCards.issue({
        kind: 'store_credit',
        amount: cleaned,
        currency: storeCreditOrder.currency ?? orgBaseCurrency,
        partyId: storeCreditOrder.partyId,
        sourceOrderId: storeCreditOrder.id,
        ...(storeCreditNote.trim() !== '' ? { note: storeCreditNote.trim() } : {}),
      });
    },
    onSuccess: () => {
      setStoreCreditOrder(null);
      setStoreCreditAmount('');
      setStoreCreditNote('');
      setStoreCreditError(null);
      void queryClient.invalidateQueries({ queryKey: orpc.crm.giftCards.key() });
      toast(t('ordersWorkspace.storeCreditIssuedToast'), 'success');
    },
    onError: (err) => setStoreCreditError(errorMessage(err)),
  });
  const [cachedLinkPaths, setCachedLinkPaths] = useState<Record<string, { linkId: string; path: string }>>({});
  const [unfilteredSnapshot, setUnfilteredSnapshot] = useState<{
    slug: string;
    items: readonly SalesOrderSummary[];
    hasMore: boolean;
    capturedAt: number;
  } | null>(null);

  useEffect(() => {
    setStatusFilter(urlStatus);
    setSearch(urlQuery);
  }, [slug, urlStatus, urlQuery]);

  useEffect(() => {
    setCachedLinkPaths({});
    setCopiedOrderId(null);
    setCopyError(null);
    setDetailOrderId(null);
    setCancellingInDialog(false);
    setCancelReason('');
  }, [slug]);

  useModulesVersion();
  const withFinance = financeModuleEnabled();
  const org = useQuery(orpc.org.get.queryOptions());
  const role = org.data?.role;
  const canEdit = role === 'owner' || role === 'admin' || role === 'member';
  const canManage = role === 'owner' || role === 'admin';
  const orgBaseCurrency = org.data?.baseCurrency ?? 'VND';

  const listOptions = orpc.crm.salesOrders.list.infiniteOptions({
    input: (cursor: SalesOrderCursor | undefined) => ({
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(cursor ? { cursor } : {}),
    }),
    initialPageParam: undefined as SalesOrderCursor | undefined,
    getNextPageParam: (page) => page.next ?? undefined,
  });
  const ordersQuery = useInfiniteQuery({
    ...listOptions,
    queryKey: [...listOptions.queryKey, slug],
    placeholderData: (previousData, previousQuery) =>
      slug.length > 0 && previousQuery?.queryKey.at(-1) === slug ? previousData : undefined,
  });

  const loadedRows = useMemo(() => ordersQuery.data?.pages.flatMap((page) => page.items) ?? [], [ordersQuery.data]);

  useEffect(() => {
    if (statusFilter === '' && !ordersQuery.isPlaceholderData && ordersQuery.data) {
      const hasMore = Boolean(ordersQuery.hasNextPage);
      const capturedAt = ordersQuery.dataUpdatedAt;
      setUnfilteredSnapshot((prev) =>
        prev &&
        prev.slug === slug &&
        prev.items === loadedRows &&
        prev.hasMore === hasMore &&
        prev.capturedAt === capturedAt
          ? prev
          : { slug, items: loadedRows, hasMore, capturedAt },
      );
    } else if (statusFilter !== '' && !ordersQuery.isPlaceholderData && ordersQuery.data) {
      const updatedAt = ordersQuery.dataUpdatedAt;
      setUnfilteredSnapshot((prev) => (prev && updatedAt > prev.capturedAt ? null : prev));
    }
  }, [
    slug,
    statusFilter,
    ordersQuery.isPlaceholderData,
    ordersQuery.data,
    ordersQuery.hasNextPage,
    ordersQuery.dataUpdatedAt,
    loadedRows,
  ]);

  const currentUnfiltered =
    statusFilter === '' && !ordersQuery.isPlaceholderData && ordersQuery.data
      ? {
          slug,
          items: loadedRows,
          hasMore: Boolean(ordersQuery.hasNextPage),
          capturedAt: ordersQuery.dataUpdatedAt,
        }
      : null;
  const snapshotFresh =
    unfilteredSnapshot !== null &&
    unfilteredSnapshot.slug === slug &&
    !(
      statusFilter !== '' &&
      Boolean(ordersQuery.data) &&
      !ordersQuery.isPlaceholderData &&
      ordersQuery.dataUpdatedAt > unfilteredSnapshot.capturedAt
    );
  const activeUnfiltered = currentUnfiltered ?? (snapshotFresh ? unfilteredSnapshot : null);
  const kpiSource = activeUnfiltered ? activeUnfiltered.items : loadedRows;
  const kpi = useMemo(() => summarizeSalesOrdersByCurrency(kpiSource, orgBaseCurrency), [kpiSource, orgBaseCurrency]);
  const pendingKpi = useMemo(
    () => summarizePendingSalesOrdersByCurrency(kpiSource, orgBaseCurrency),
    [kpiSource, orgBaseCurrency],
  );
  const pendingComplete = activeUnfiltered
    ? !activeUnfiltered.hasMore
    : statusFilter === 'pending_confirmation' && Boolean(ordersQuery.data) && !ordersQuery.isPlaceholderData && !ordersQuery.hasNextPage;
  const pendingKnown = Boolean(activeUnfiltered) || statusFilter === 'pending_confirmation';
  const confirmedComplete = activeUnfiltered
    ? !activeUnfiltered.hasMore
    : statusFilter === 'confirmed' && Boolean(ordersQuery.data) && !ordersQuery.isPlaceholderData && !ordersQuery.hasNextPage;
  const confirmedKnown = Boolean(activeUnfiltered) || statusFilter === 'confirmed';
  const cancelledComplete = activeUnfiltered
    ? !activeUnfiltered.hasMore
    : statusFilter === 'cancelled' && Boolean(ordersQuery.data) && !ordersQuery.isPlaceholderData && !ordersQuery.hasNextPage;
  const cancelledKnown = Boolean(activeUnfiltered) || statusFilter === 'cancelled';
  const rows = useMemo(() => filterSalesOrders(loadedRows, search, statusFilter), [loadedRows, search, statusFilter]);

  const activeQueryClient = useQueryClient();
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(activeQueryClient);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const orgMatchesSlugRef = useRef(orgMatchesSlug);
  orgMatchesSlugRef.current = orgMatchesSlug;
  const detailRows = useMemo(() => rows.filter(opensOrderDetailDialog), [rows]);
  const visibleOrdersById = useMemo(() => {
    const map = new Map<string, SalesOrderSummary>();
    for (const item of detailRows) {
      const normalized = normalizeSalesOrderId(item.id);
      if (normalized && !map.has(normalized)) map.set(normalized, item);
    }
    return map;
  }, [detailRows]);
  const visibleOrdersByIdRef = useRef<ReadonlyMap<string, SalesOrderSummary>>(visibleOrdersById);
  visibleOrdersByIdRef.current = visibleOrdersById;
  const pendingPrefetchRef = useRef<{ id: string; org: string; epoch: number } | null>(null);
  const prefetchSchedulerRef = useRef<HoverPrefetchScheduler | null>(null);

  const triggerSalesOrderPrefetch = useCallback(
    (
      orderId: string,
      expectedOrg: string,
      expectedEpoch: number,
      opts?: { ignoreInvalidatedWithinStaleTime?: boolean | undefined },
    ) => {
      const normalizedId = normalizeSalesOrderId(orderId);
      if (!normalizedId) return Promise.resolve();
      const targetOrder = visibleOrdersByIdRef.current.get(normalizedId);
      if (!targetOrder) return Promise.resolve();
      if (!expectedOrg || activeSlugRef.current !== expectedOrg) return Promise.resolve();
      if (!orgMatchesSlugRef.current) return Promise.resolve();
      if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return Promise.resolve();
      return prefetchSalesOrder(
        {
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
          getQueryOptions: (id) =>
            orpc.crm.salesOrders.get.queryOptions({ input: defaultSalesOrderGetInput(id) }),
          getEpoch: () => getCacheEpoch(activeQueryClient),
          expectedVersion: targetOrder.version,
          ignoreInvalidatedWithinStaleTime: opts?.ignoreInvalidatedWithinStaleTime,
        },
        normalizedId,
      );
    },
    [activeQueryClient],
  );

  const warmFilterKey = JSON.stringify({
    slug,
    statusFilter,
    search: search.trim(),
  });

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((orderId) => {
      const pending = pendingPrefetchRef.current;
      pendingPrefetchRef.current = null;
      if (!pending || pending.id !== orderId) return;
      if (!visibleOrdersByIdRef.current.has(orderId)) return;
      void triggerSalesOrderPrefetch(orderId, pending.org, pending.epoch);
    });
    prefetchSchedulerRef.current = scheduler;
    return () => {
      pendingPrefetchRef.current = null;
      scheduler.dispose();
      if (prefetchSchedulerRef.current === scheduler) {
        prefetchSchedulerRef.current = null;
      }
    };
  }, [triggerSalesOrderPrefetch]);

  useEffect(() => {
    return () => {
      pendingPrefetchRef.current = null;
      prefetchSchedulerRef.current?.cancel();
    };
  }, [slug, cacheEpoch, warmFilterKey]);

  const scheduleSalesOrderPrefetch = useCallback(
    (orderId: string) => {
      if (!orgMatchesSlugRef.current) return;
      const normalizedId = normalizeSalesOrderId(orderId);
      if (!normalizedId || !visibleOrdersByIdRef.current.has(normalizedId)) return;
      const originOrg = activeSlugRef.current;
      if (!originOrg || captureCurrentOrg() !== originOrg) return;
      pendingPrefetchRef.current = {
        id: normalizedId,
        org: originOrg,
        epoch: getCacheEpoch(activeQueryClient),
      };
      prefetchSchedulerRef.current?.schedule(normalizedId);
    },
    [activeQueryClient],
  );

  const cancelSalesOrderPrefetch = useCallback((orderId?: string) => {
    const normalizedId = orderId !== undefined ? normalizeSalesOrderId(orderId) : undefined;
    if (orderId !== undefined && !normalizedId) return;
    if (normalizedId === undefined || pendingPrefetchRef.current?.id === normalizedId) {
      pendingPrefetchRef.current = null;
    }
    prefetchSchedulerRef.current?.cancel(normalizedId ?? undefined);
  }, []);

  const openOrderDetail = useCallback(
    (order: SalesOrderSummary) => {
      const normalizedId = normalizeSalesOrderId(order.id);
      const targetId = normalizedId ?? order.id;
      cancelSalesOrderPrefetch(order.id);
      const detailKey = orpc.crm.salesOrders.get.queryOptions({
        input: defaultSalesOrderGetInput(targetId),
      }).queryKey;
      const cached = activeQueryClient.getQueryData(detailKey) as { version?: unknown } | undefined;
      if (typeof cached?.version === 'number' && cached.version !== order.version) {
        void activeQueryClient.invalidateQueries({ queryKey: detailKey, exact: true });
      }
      setCancellingInDialog(false);
      setCancelReason('');
      setDetailOrderId(targetId);
    },
    [activeQueryClient, cancelSalesOrderPrefetch],
  );

  const listReadyForWarm =
    orgMatchesSlug &&
    !ordersQuery.isPending &&
    !ordersQuery.isFetching &&
    !ordersQuery.isPlaceholderData &&
    !ordersQuery.error &&
    detailRows.length > 0;
  const idleWarmIds = useMemo(() => selectIdleWarmSalesOrderIds(detailRows), [detailRows]);
  const idleWarmKey = idleWarmIds
    .map((id) => `${id}@${visibleOrdersById.get(id)?.version ?? ''}`)
    .join(',');
  const idleWarmIdsRef = useRef(idleWarmIds);
  idleWarmIdsRef.current = idleWarmIds;

  // Idle-warm `crm.salesOrders.get` for up to 2 visible sales orders using the exact query options
  // read by the detail dialog, skipping hidden tabs, Save-Data, and empty lists.
  useEffect(() => {
    if (!listReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmIdsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(activeQueryClient);
    if (!originSlug || captureCurrentOrg() !== originSlug) return;

    const handle = scheduleIdleSalesOrderWarm({
      ids: targets,
      isCancelled: () => {
        if (activeSlugRef.current !== originSlug) return true;
        if (!orgMatchesSlugRef.current) return true;
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return true;
        return captureCurrentOrg() !== originSlug;
      },
      onWarm: (targetId) =>
        triggerSalesOrderPrefetch(targetId, originSlug, originEpoch, {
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
    triggerSalesOrderPrefetch,
  ]);

  const confirmedOrderIds = useMemo(
    () => loadedRows.filter((order) => order.status === 'confirmed').map((order) => order.id),
    [loadedRows],
  );
  const retainerOrderIds = useMemo(
    () => confirmedOrderIds.slice(0, RETAINER_LIST_LIMIT_MAX),
    [confirmedOrderIds],
  );
  const retainersQuery = useQuery({
    ...orpc.crm.retainers.list.queryOptions({ input: { sourceOrderIds: retainerOrderIds, limit: RETAINER_LIST_LIMIT_MAX } }),
    enabled: retainerOrderIds.length > 0,
    retry: false,
  });
  const retainerByOrderId = useMemo(() => {
    const map = new Map<string, RetainerView>();
    for (const r of retainersQuery.data?.retainers ?? []) {
      if (r.sourceOrderId && !map.has(r.sourceOrderId)) map.set(r.sourceOrderId, r);
    }
    return map;
  }, [retainersQuery.data]);
  const settlements = useOrderSettlements(confirmedOrderIds, { enabled: withFinance });

  const invoiceOrderIds = useMemo(
    () => confirmedOrderIds.slice(0, ORDER_LINE_INVOICE_ORDERS_MAX),
    [confirmedOrderIds],
  );
  const invoiceOptions = orpc.einvoice.drafts.orderLines.queryOptions({ input: { orderIds: invoiceOrderIds } });
  const invoiceStates = useQuery({
    ...invoiceOptions,
    queryKey: [...invoiceOptions.queryKey, slug],
    enabled: withFinance && invoiceOrderIds.length > 0,
    retry: false,
  });

  const showFinanceColumn =
    withFinance && !(invoiceStates.isError && (settlements.isError || !settlements.enabled));

  const invoiceStateByOrder = useMemo(() => {
    const map = new Map<string, ReadonlyArray<{ lineNo: number; state: 'draft' | 'issued' }>>();
    for (const entry of invoiceStates.data?.orders ?? []) {
      map.set(entry.orderId, entry.lines);
    }
    return map;
  }, [invoiceStates.data]);
  const askedInvoiceOrderIds = useMemo(() => new Set(invoiceOrderIds), [invoiceOrderIds]);

  const hasActiveFilters = statusFilter !== '' || search.trim() !== '';
  const clearFilters = () => {
    setStatusFilter('');
    setSearch('');
  };
  const toggleStatus = (status: SalesOrderStatus) => {
    setStatusFilter((current) => (current === status ? '' : status));
  };

  const head = [
    t('ordersWorkspace.columns.order'),
    t('ordersWorkspace.columns.deal'),
    t('ordersWorkspace.columns.customer'),
    t('ordersWorkspace.columns.status'),
    t('ordersWorkspace.columns.orderDate'),
    t('ordersWorkspace.columns.total'),
    ...(showFinanceColumn ? [t('ordersWorkspace.columns.finance')] : []),
  ];

  return (
    <div className="px-4 py-3 md:px-6" data-testid="sales-orders-workspace">
      <ScreenTitle name={t('ordersWorkspace.title')} />
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{t('ordersWorkspace.title')}</h1>
          <DealsWorkspaceTabs active="orders" slug={slug} />
        </div>
        <Link
          to="/$slug/orders/returns"
          params={{ slug }}
          className={`${buttonVariants({ variant: 'outline', size: 'sm' })} ${PHONE_TARGET}`}
          data-testid="orders-workspace-returns-link"
        >
          {t('ordersWorkspace.returnsQueueButton')}
        </Link>
      </header>

      <StatStrip columns={3} className="mb-4" aria-label={t('ordersWorkspace.kpiLabel')} data-testid="orders-stat-strip">
        <StatCard
          density="compact"
          data-testid="orders-stat-pending"
          label={t('ordersWorkspace.pendingConfirmation')}
          value={
            !pendingKnown
              ? t('ordersWorkspace.notLoaded')
              : pendingComplete
                ? pendingKpi.count
                : t('ordersWorkspace.loadedCountPlus', { count: String(pendingKpi.count) })
          }
          hint={
            !pendingKnown
              ? t('ordersWorkspace.selectAllToView')
              : pendingComplete
                ? formatOrderCurrencyBuckets(pendingKpi.byCurrency, locale, orgBaseCurrency)
                : t('ordersWorkspace.loadAllForTotal')
          }
          active={statusFilter === 'pending_confirmation'}
          onClick={() => toggleStatus('pending_confirmation')}
        />
        <StatCard
          density="compact"
          data-testid="orders-stat-confirmed"
          label={t('ordersWorkspace.confirmed')}
          value={
            !confirmedKnown ? (
              t('ordersWorkspace.notLoaded')
            ) : confirmedComplete ? (
              <MoneyText>{formatOrderCurrencyBuckets(kpi.confirmedByCurrency, locale, orgBaseCurrency)}</MoneyText>
            ) : (
              t('ordersWorkspace.loadedCountPlus', { count: String(kpi.confirmedCount) })
            )
          }
          hint={
            !confirmedKnown
              ? t('ordersWorkspace.selectAllToView')
              : confirmedComplete
                ? t('ordersWorkspace.orderCount', { count: String(kpi.confirmedCount) })
                : t('ordersWorkspace.loadAllForTotal')
          }
          active={statusFilter === 'confirmed'}
          onClick={() => toggleStatus('confirmed')}
        />
        <StatCard
          density="compact"
          data-testid="orders-stat-cancelled"
          label={t('ordersWorkspace.cancelled')}
          value={
            !cancelledKnown
              ? t('ordersWorkspace.notLoaded')
              : cancelledComplete
                ? kpi.cancelledCount
                : t('ordersWorkspace.loadedCountPlus', { count: String(kpi.cancelledCount) })
          }
          hint={
            !cancelledKnown
              ? t('ordersWorkspace.selectAllToView')
              : cancelledComplete
                ? formatOrderCurrencyBuckets(kpi.cancelledByCurrency, locale, orgBaseCurrency)
                : t('ordersWorkspace.loadAllForTotal')
          }
          active={statusFilter === 'cancelled'}
          onClick={() => toggleStatus('cancelled')}
        />
      </StatStrip>

      <FilterBar
        variant="embedded"
        className="mb-4 rounded-xl border border-border"
        role="search"
        aria-label={t('ordersWorkspace.filterLabel')}
        hasActiveFilters={hasActiveFilters}
        onClearAll={clearFilters}
        clearLabel={t('ordersWorkspace.clearFilters')}
        search={
          <div className="min-w-44 flex-1 sm:max-w-xs">
            <Input
              id="orders-search"
              type="search"
              aria-label={t('ordersWorkspace.searchLabel')}
              placeholder={t('ordersWorkspace.searchPlaceholder')}
              maxLength={100}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-testid="orders-search-input"
            />
          </div>
        }
        filters={
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={t('ordersWorkspace.statusFilterLabel')}
            data-testid="orders-status-pills"
          >
            <Button
              type="button"
              size="sm"
              variant={statusFilter === '' ? 'default' : 'outline'}
              aria-pressed={statusFilter === ''}
              className={PHONE_TARGET}
              onClick={() => setStatusFilter('')}
              data-testid="orders-status-pill-all"
            >
              {t('ordersWorkspace.statusAll')}
            </Button>
            {SALES_ORDER_STATUSES.map((status) => {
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
                  data-testid={`orders-status-pill-${status}`}
                >
                  {t(`orders.status.${status}`)}
                </Button>
              );
            })}
          </div>
        }
      />

      {ordersQuery.isPending && loadedRows.length === 0 ? (
        <TableSkeleton columns={head.length} />
      ) : ordersQuery.error && loadedRows.length === 0 ? (
        <LoadError error={ordersQuery.error} refetch={ordersQuery.refetch} isFetching={ordersQuery.isFetching} />
      ) : rows.length === 0 ? (
        <>
          <Empty
            title={hasActiveFilters ? t('ordersWorkspace.noMatch') : t('ordersWorkspace.empty')}
            hint={
              hasActiveFilters
                ? ordersQuery.hasNextPage
                  ? t('ordersWorkspace.noMatchLoadMoreHint')
                  : undefined
                : t('ordersWorkspace.emptyHint')
            }
          />
          {ordersQuery.hasNextPage && (
            <div className="mt-3 flex justify-center sm:justify-start">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                loading={ordersQuery.isFetchingNextPage}
                disabled={ordersQuery.isFetchingNextPage}
                onClick={() => void ordersQuery.fetchNextPage()}
                data-testid="orders-load-more"
              >
                {t('ordersWorkspace.loadMore')}
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          <DataTable head={head} numeric={[5]} stacked>
            {rows.map((order) => {
              const settlement = settlements.itemsByOrderId.get(order.id) ?? null;
              const showInvoiceBadge =
                withFinance &&
                order.status === 'confirmed' &&
                askedInvoiceOrderIds.has(order.id) &&
                Boolean(invoiceStates.data) &&
                !invoiceStates.isError;
              const invoiceState = showInvoiceBadge
                ? summarizeOrderInvoiceState(invoiceStateByOrder.get(order.id), order.lineCount)
                : null;
              const invoiceBadgeLabel =
                invoiceState === 'partial'
                  ? t('ordersWorkspace.invoicePartial')
                  : invoiceState
                    ? t(`orders.invoiceState.${invoiceState}`)
                    : null;

              const rowOpensDetail = opensOrderDetailDialog(order);

              return (
                <TableRow
                  key={order.id}
                  data-testid="order-workspace-row"
                  onPointerEnter={
                    rowOpensDetail
                      ? (e) => {
                          if (e.pointerType === 'touch') return;
                          scheduleSalesOrderPrefetch(order.id);
                        }
                      : undefined
                  }
                  onPointerLeave={rowOpensDetail ? () => cancelSalesOrderPrefetch(order.id) : undefined}
                  onFocus={
                    rowOpensDetail
                      ? (e) => {
                          if (
                            typeof Node !== 'undefined' &&
                            e.relatedTarget instanceof Node &&
                            typeof e.currentTarget.contains === 'function' &&
                            e.currentTarget.contains(e.relatedTarget)
                          ) {
                            return;
                          }
                          const targetEl =
                            typeof Element !== 'undefined' && e.target instanceof Element ? e.target : null;
                          if (targetEl?.closest?.('[data-slot="popover-content"]')) return;
                          scheduleSalesOrderPrefetch(order.id);
                        }
                      : undefined
                  }
                  onBlur={
                    rowOpensDetail
                      ? (e) => {
                          if (
                            typeof Node !== 'undefined' &&
                            e.relatedTarget instanceof Node &&
                            typeof e.currentTarget.contains === 'function' &&
                            e.currentTarget.contains(e.relatedTarget)
                          ) {
                            return;
                          }
                          cancelSalesOrderPrefetch(order.id);
                        }
                      : undefined
                  }
                >
                  <TableCell className="text-sm">
                    <div className="flex flex-col gap-0.5">
                      {order.dealId ? (
                        <Link
                          to="/$slug/deals/$dealId"
                          params={{ slug, dealId: order.dealId }}
                          search={{ tab: 'quotes', ...(order.quoteId ? { quote: order.quoteId } : {}) }}
                          className={`inline-flex w-fit items-center rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                          data-testid="order-workspace-open-link"
                        >
                          <CodeText>{order.number}</CodeText>
                        </Link>
                      ) : order.conversationId ? (
                        <Link
                          to="/$slug/social/inbox"
                          params={{ slug }}
                          search={{ c: order.conversationId }}
                          className={`inline-flex w-fit items-center rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                          data-testid="order-workspace-open-link"
                        >
                          <CodeText>{order.number}</CodeText>
                        </Link>
                      ) : (
                        <button
                          type="button"
                          onClick={() => openOrderDetail(order)}
                          className={`inline-flex w-fit items-center rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                          data-testid="order-workspace-open-link"
                        >
                          <CodeText>{order.number}</CodeText>
                        </button>
                      )}
                      {order.quoteNumber ? (
                        <span className="text-xs text-muted-foreground">
                          {t('orders.fromQuote', { quote: order.quoteNumber })}
                        </span>
                      ) : order.sourceChannel ? (
                        <Badge variant="outline" className="w-fit" data-testid="order-workspace-source-channel">
                          {t(`orders.sourceChannel.${order.sourceChannel}`)}
                        </Badge>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('ordersWorkspace.columns.deal')} className="text-sm">
                    {order.dealId && order.dealTitle ? (
                      <Link
                        to="/$slug/deals/$dealId"
                        params={{ slug, dealId: order.dealId }}
                        search={{ tab: 'quotes', ...(order.quoteId ? { quote: order.quoteId } : {}) }}
                        className={`inline-flex items-center rounded-sm text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                        data-testid="order-workspace-deal-link"
                      >
                        {order.dealTitle}
                      </Link>
                    ) : order.conversationId ? (
                      <Link
                        to="/$slug/social/inbox"
                        params={{ slug }}
                        search={{ c: order.conversationId }}
                        className={`inline-flex items-center rounded-sm text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                        data-testid="order-workspace-chat-link"
                      >
                        {t('ordersWorkspace.directFromChat')}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground" data-testid="order-workspace-direct-label">
                        {t('ordersWorkspace.directOrder')}
                      </span>
                    )}
                  </TableCell>
                  <TableCell data-label={t('ordersWorkspace.columns.customer')} className="text-sm">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Link
                        to="/$slug/contacts/$contactId"
                        params={{ slug, contactId: order.partyId }}
                        className={`inline-flex items-center rounded-sm text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                        data-testid="order-workspace-party-link"
                      >
                        {order.buyerName}
                      </Link>
                      {order.partyLoyalty && (
                        <LoyaltyTierBadge loyalty={order.partyLoyalty} testId={`order-workspace-loyalty-${order.id}`} />
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('ordersWorkspace.columns.status')} className="text-sm">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant={
                          order.status === 'confirmed'
                            ? 'success'
                            : order.status === 'pending_confirmation'
                              ? 'warning'
                              : 'outline'
                        }
                        data-testid="order-workspace-status"
                      >
                        {t(`orders.status.${order.status}`)}
                      </Badge>
                      {order.status === 'pending_confirmation' && canEdit && (
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          className={PHONE_TARGET}
                          loading={confirmOrderMutation.isPending && confirmOrderMutation.variables?.orderId === order.id}
                          disabled={confirmOrderMutation.isPending && confirmOrderMutation.variables?.orderId === order.id}
                          onClick={() => confirmOrderMutation.mutate({ orderId: order.id, version: order.version })}
                          data-testid="order-workspace-confirm-btn"
                        >
                          {t('orders.confirmOrder')}
                        </Button>
                      )}
                      {(order.status === 'confirmed' || order.status === 'pending_confirmation') && order.paymentStatus === 'paid' && (
                        <Badge variant="success" data-testid="order-workspace-payment-paid">
                          {t('orders.paymentLink.paidBadge')}
                        </Badge>
                      )}
                      {(order.status === 'confirmed' || order.status === 'pending_confirmation') && order.paymentStatus === 'proposed' && (
                        <Badge variant="warning" data-testid="order-workspace-payment-proposed">
                          {t('orders.paymentLink.proposedBadge')}
                        </Badge>
                      )}
                      {order.milestoneSummary && (
                        <Badge variant="secondary" data-testid="order-workspace-milestone-progress">
                          {t('orders.milestones.progressShort', {
                            paid: String(order.milestoneSummary.paidCount),
                            count: String(order.milestoneSummary.count),
                          })}
                        </Badge>
                      )}
                      {order.milestoneSummary?.depositPending && order.status === 'confirmed' && (
                        <Badge variant="warning" data-testid="order-workspace-deposit-pending">
                          {t('orders.milestones.depositPendingBadge')}
                        </Badge>
                      )}
                      {(order.milestoneSummary?.overdueCount ?? 0) > 0 && order.status === 'confirmed' && (
                        <Badge variant="destructive" data-testid="order-workspace-milestone-overdue">
                          {t('orders.milestones.overdueBadge')}
                        </Badge>
                      )}
                      {(order.status === 'confirmed' || order.status === 'pending_confirmation') && canEdit && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          loading={copyingOrderId === order.id}
                          disabled={copyingOrderId === order.id}
                          onClick={async () => {
                            setCopyingOrderId(order.id);
                            setCopyError(null);
                            try {
                              const cached = cachedLinkPaths[order.id];
                              let path: string | null = null;
                              if (cached) {
                                const info = await client.crm.salesOrders.paymentInfo({ orderId: order.id });
                                if (info.links.some((l) => l.id === cached.linkId && l.active)) {
                                  path = cached.path;
                                }
                              }
                              if (!path) {
                                const created = await client.crm.salesOrders.createLink({ orderId: order.id });
                                path = created.path;
                                setCachedLinkPaths((prev) => ({
                                  ...prev,
                                  [order.id]: { linkId: created.linkId, path: created.path },
                                }));
                              }
                              const ok = await copyTextToClipboard(`${window.location.origin}${path}`);
                              if (ok) {
                                setCopiedOrderId(order.id);
                              } else {
                                setCopyError({ orderId: order.id, message: t('orders.paymentLink.copyFailed') });
                              }
                            } catch (err) {
                              setCopyError({ orderId: order.id, message: errorMessage(err) });
                            } finally {
                              setCopyingOrderId(null);
                            }
                          }}
                          data-testid="order-workspace-copy-link"
                        >
                          {copiedOrderId === order.id ? t('orders.paymentLink.copiedShort') : t('orders.paymentLink.copyLinkShort')}
                        </Button>
                      )}
                      {rowOpensDetail && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => openOrderDetail(order)}
                          data-testid="order-workspace-detail-btn"
                        >
                          {t('ordersWorkspace.openDetails')}
                        </Button>
                      )}
                      {order.status === 'confirmed' && (
                        <OrderRetainerTrigger
                          orderId={order.id}
                          orderNumber={order.number}
                          orderSubtotal={order.subtotal}
                          orderCurrency={order.currency ?? orgBaseCurrency}
                          retainer={retainerByOrderId.get(order.id) ?? null}
                          canEdit={canEdit}
                        />
                      )}
                      {order.status === 'confirmed' && canEdit && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          onClick={() => setGrantPackOrder(order)}
                          data-testid="order-workspace-grant-pack"
                        >
                          {t('ordersWorkspace.grantServicePack')}
                        </Button>
                      )}
                      {order.status === 'cancelled' && canManage && new Decimal(order.total).minus(new Decimal(order.giftCardAppliedAmount ?? '0')).gt(0) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          onClick={() => {
                            const netRefundable = Decimal.max(
                              new Decimal(order.total).minus(new Decimal(order.giftCardAppliedAmount ?? '0')),
                              new Decimal(0),
                            );
                            setStoreCreditOrder(order);
                            setStoreCreditAmount(netRefundable.toFixed());
                            setStoreCreditNote('');
                            setStoreCreditError(null);
                          }}
                          data-testid="order-workspace-issue-store-credit"
                        >
                          {t('ordersWorkspace.issueStoreCredit')}
                        </Button>
                      )}
                    </div>
                    {confirmError?.orderId === order.id && (
                      <p className="mt-1 text-xs text-destructive" role="alert">
                        {confirmError.message}
                      </p>
                    )}
                    {copyError?.orderId === order.id && copyingOrderId !== order.id && (
                      <p className="mt-1 text-xs text-destructive" role="alert">
                        {copyError.message}
                      </p>
                    )}
                  </TableCell>
                  <TableCell data-label={t('ordersWorkspace.columns.orderDate')} className="text-sm tabular-nums">
                    {formatDate(order.orderDate, locale)}
                  </TableCell>
                  <TableCell data-label={t('ordersWorkspace.columns.total')} className="text-right text-sm">
                    <div className="flex flex-col sm:items-end">
                      <MoneyText className="font-semibold text-foreground">
                        {formatMoney(order.total, locale, order.currency ?? orgBaseCurrency)}
                      </MoneyText>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {t('workspace.lineCount', { count: String(order.lineCount) })}
                      </span>
                    </div>
                  </TableCell>
                  {showFinanceColumn && (
                    <TableCell data-label={t('ordersWorkspace.columns.finance')} className="text-sm">
                      {order.status === 'confirmed' && (invoiceBadgeLabel || settlement) ? (
                        <div className="flex flex-wrap items-center gap-1.5" data-testid="order-workspace-finance-cell">
                          {invoiceBadgeLabel && invoiceState && (
                            <Badge
                              variant={invoiceBadgeVariant(invoiceState)}
                              data-testid="order-workspace-invoice-badge"
                              data-invoice-state={invoiceState}
                            >
                              {invoiceBadgeLabel}
                            </Badge>
                          )}
                          <OrderSettlementChip settlement={settlement} />
                        </div>
                      ) : null}
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </DataTable>
          {ordersQuery.hasNextPage && (
            <div className="mt-3 flex justify-center sm:justify-start">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                loading={ordersQuery.isFetchingNextPage}
                disabled={ordersQuery.isFetchingNextPage}
                onClick={() => void ordersQuery.fetchNextPage()}
                data-testid="orders-load-more"
              >
                {t('ordersWorkspace.loadMore')}
              </Button>
            </div>
          )}
        </>
      )}
      {grantPackOrder && (
        <GrantServicePackDialog
          open={true}
          onOpenChange={(open) => {
            if (!open) setGrantPackOrder(null);
          }}
          partyId={grantPackOrder.partyId}
          partyName={grantPackOrder.buyerName}
          salesOrderId={grantPackOrder.id}
          orderNumber={grantPackOrder.number}
          quoteId={grantPackOrder.quoteId}
          baseCurrency={grantPackOrder.currency ?? orgBaseCurrency}
        />
      )}

      {storeCreditOrder && (
        <Dialog
          open={true}
          onOpenChange={(open) => {
            if (!open) {
              setStoreCreditOrder(null);
              setStoreCreditError(null);
            }
          }}
        >
          <DialogContent className="sm:max-w-md" closeLabel={t('ordersWorkspace.closeDetails')} data-testid="order-store-credit-dialog">
            <DialogHeader>
              <DialogTitle>{t('ordersWorkspace.storeCreditTitle')}</DialogTitle>
              <DialogDescription>
                {t('ordersWorkspace.storeCreditDescription', {
                  number: storeCreditOrder.number,
                  customer: storeCreditOrder.buyerName,
                })}
              </DialogDescription>
            </DialogHeader>
            <form
              className="space-y-3"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                setStoreCreditError(null);
                issueStoreCreditMutation.mutate();
              }}
            >
              <Field label={t('ordersWorkspace.storeCreditAmount')}>
                {(c) => (
                  <Input
                    {...c}
                    inputMode="decimal"
                    required
                    value={storeCreditAmount}
                    onChange={(e) => setStoreCreditAmount(e.target.value)}
                  />
                )}
              </Field>
              <Field label={t('ordersWorkspace.storeCreditNote')}>
                {(c) => (
                  <Input
                    {...c}
                    maxLength={500}
                    value={storeCreditNote}
                    onChange={(e) => setStoreCreditNote(e.target.value)}
                  />
                )}
              </Field>
              {storeCreditError && <ErrorText>{storeCreditError}</ErrorText>}
              <DialogFooter>
                <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setStoreCreditOrder(null)}>
                  {t('ordersWorkspace.closeDetails')}
                </Button>
                <Button type="submit" size="sm" className={PHONE_TARGET} loading={issueStoreCreditMutation.isPending}>
                  {t('ordersWorkspace.issueStoreCredit')}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}

      <Dialog
        open={Boolean(detailOrderId)}
        onOpenChange={(open) => {
          if (!open) {
            setDetailOrderId(null);
            setCancellingInDialog(false);
            setCancelReason('');
            cancelOrderMutation.reset();
          }
        }}
      >
        <DialogContent
          className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
          closeLabel={t('ordersWorkspace.closeDetails')}
          data-testid="order-workspace-detail-dialog"
        >
          {detailOrderQuery.isPending ? (
            <div className="py-4">
              <RowsSkeleton rows={4} />
            </div>
          ) : detailOrderQuery.error ? (
            <ErrorText>{errorMessage(detailOrderQuery.error)}</ErrorText>
          ) : detailOrderQuery.data ? (
            (() => {
              const detail = detailOrderQuery.data;
              const detailCurrency = detail.currency ?? orgBaseCurrency;
              const detailInvoiceLines = invoiceStateByOrder.get(detail.id) ?? [];
              const detailHeldMap = new Map(detailInvoiceLines.map((l) => [l.lineNo, l.state] as const));
              const detailInvoiceHeld =
                withFinance &&
                detail.status === 'confirmed' &&
                detailInvoiceLines.length > 0;
              const detailItemLineNos = detail.lines.filter((l) => l.kind === 'item').map((l) => l.lineNo);
              const detailAllInvoiced =
                detailItemLineNos.length > 0 && detailItemLineNos.every((lineNo) => detailHeldMap.has(lineNo));
              const handleCancelSubmit = (e: FormEvent) => {
                e.preventDefault();
                if (!cancelReason.trim()) return;
                cancelOrderMutation.mutate({
                  orderId: detail.id,
                  version: detail.version,
                  reason: cancelReason.trim(),
                });
              };
              return (
                <>
                  <DialogHeader>
                    <DialogTitle className="flex flex-wrap items-center gap-2">
                      <CodeText>{detail.number}</CodeText>
                      <Badge
                        variant={
                          detail.status === 'confirmed'
                            ? 'success'
                            : detail.status === 'pending_confirmation'
                              ? 'warning'
                              : 'outline'
                        }
                      >
                        {t(`orders.status.${detail.status}`)}
                      </Badge>
                    </DialogTitle>
                    <DialogDescription>{t('ordersWorkspace.detailDescription')}</DialogDescription>
                  </DialogHeader>

                  <div className="space-y-4 text-sm">
                    <div className="rounded-lg border border-border bg-muted/20 p-3 text-xs space-y-1">
                      <p className="font-medium text-foreground">{detail.buyer.name}</p>
                      {detail.buyer.email && <p className="text-muted-foreground">{detail.buyer.email}</p>}
                      {detail.buyer.address && <p className="text-muted-foreground">{detail.buyer.address}</p>}
                      <p className="text-muted-foreground tabular-nums">{formatDate(detail.orderDate, locale)}</p>
                    </div>

                    <div className="divide-y divide-border rounded-lg border border-border">
                      {detail.lines.map((line) => (
                        <div key={line.lineNo} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                          <div className="min-w-0">
                            <p className="font-medium text-foreground">{line.description}</p>
                            {line.kind === 'item' && line.quantity !== null && line.unitPrice !== null && (
                              <p className="text-muted-foreground tabular-nums">
                                {line.quantity} {line.unit ?? ''} × {formatMoney(line.unitPrice, locale, detailCurrency)}
                              </p>
                            )}
                          </div>
                          {line.kind === 'item' && (
                            <MoneyText className="shrink-0 font-medium text-foreground">
                              {formatMoney(line.amount, locale, detailCurrency)}
                            </MoneyText>
                          )}
                        </div>
                      ))}
                      <div className="flex items-center justify-between px-3 py-2 text-sm font-semibold">
                        <span>{t('ordersWorkspace.columns.total')}</span>
                        <MoneyText>{formatMoney(detail.total, locale, detailCurrency)}</MoneyText>
                      </div>
                      {detail.giftCardCode && detail.giftCardAppliedAmount && (
                        <>
                          <div className="flex items-center justify-between px-3 py-2 text-xs text-muted-foreground" data-testid="order-detail-gift-card">
                            <span>{t('ordersWorkspace.giftCardApplied', { code: detail.giftCardCode })}</span>
                            <MoneyText>-{formatMoney(detail.giftCardAppliedAmount, locale, detailCurrency)}</MoneyText>
                          </div>
                          <div className="flex items-center justify-between px-3 py-2 text-sm font-semibold text-foreground">
                            <span>{t('ordersWorkspace.amountDue')}</span>
                            <MoneyText>
                              {formatMoney(
                                Decimal.max(0, new Decimal(detail.total).minus(detail.giftCardAppliedAmount)).toFixed(),
                                locale,
                                detailCurrency,
                              )}
                            </MoneyText>
                          </div>
                        </>
                      )}
                    </div>

                    {(detail.status === 'pending_confirmation' || detail.status === 'confirmed') &&
                      detail.paymentStatus === 'unpaid' &&
                      !detail.giftCardCode &&
                      canEdit && (
                        <div className="space-y-1.5 rounded-lg border border-border p-3" data-testid="order-detail-gift-card-form">
                          <div className="flex flex-wrap items-center gap-2">
                            <Input
                              aria-label={t('ordersWorkspace.giftCardInputLabel')}
                              placeholder={t('ordersWorkspace.giftCardPlaceholder')}
                              maxLength={32}
                              className="flex-1"
                              value={orderGiftCardCode}
                              onChange={(e) => setOrderGiftCardCode(e.target.value.toUpperCase())}
                            />
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={PHONE_TARGET}
                              loading={applyOrderGiftCardMutation.isPending}
                              disabled={orderGiftCardCode.trim().length < 4 || applyOrderGiftCardMutation.isPending}
                              onClick={() =>
                                applyOrderGiftCardMutation.mutate({
                                  orderId: detail.id,
                                  code: orderGiftCardCode.trim().toUpperCase(),
                                })
                              }
                            >
                              {t('ordersWorkspace.giftCardApply')}
                            </Button>
                          </div>
                          {orderGiftCardError && <ErrorText>{orderGiftCardError}</ErrorText>}
                        </div>
                      )}

                    {detail.status === 'pending_confirmation' && canEdit && (
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            className={PHONE_TARGET}
                            loading={confirmOrderMutation.isPending}
                            disabled={confirmOrderMutation.isPending}
                            onClick={() => confirmOrderMutation.mutate({ orderId: detail.id, version: detail.version })}
                            data-testid="order-detail-confirm-btn"
                          >
                            {t('orders.confirmOrder')}
                          </Button>
                        </div>
                        {confirmError?.orderId === detail.id && <ErrorText>{confirmError.message}</ErrorText>}
                      </div>
                    )}

                    {(detail.status === 'pending_confirmation' || detail.status === 'confirmed') && (
                      <OrderPaymentPanel
                        orderId={detail.id}
                        orderNumber={detail.number}
                        orderStatus={detail.status}
                        version={detail.version}
                        canEdit={canEdit}
                      />
                    )}

                    {detail.status === 'confirmed' && (
                      <>
                        {withFinance && canEdit && !detailAllInvoiced && (
                          <OrderWorkspaceInvoiceAction orderId={detail.id} slug={slug} held={detailHeldMap} />
                        )}
                        <DeliveryPanel orderId={detail.id} canEdit={canEdit} />
                        <OrderShippingPanel orderId={detail.id} orderNumber={detail.number} canEdit={canEdit} />
                      </>
                    )}

                    {(detail.status === 'pending_confirmation' || detail.status === 'confirmed') && canEdit && (
                      <div className="space-y-2 border-t border-border pt-3">
                        {detailInvoiceHeld ? (
                          <p className="text-xs text-muted-foreground">{t('orders.cancelBlocked')}</p>
                        ) : cancellingInDialog ? (
                          <form
                            onSubmit={handleCancelSubmit}
                            className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3.5"
                            data-testid="order-detail-cancel-form"
                          >
                            <h4 className="text-sm font-medium text-foreground">{t('orders.cancelTitle')}</h4>
                            <p className="text-xs text-muted-foreground">{t('orders.cancelHint')}</p>
                            <Field label={t('orders.cancelReason')}>
                              {(c) => (
                                <Input
                                  {...c}
                                  required
                                  maxLength={SALES_ORDER_REASON_MAX}
                                  autoComplete="off"
                                  value={cancelReason}
                                  onChange={(e) => setCancelReason(e.target.value)}
                                />
                              )}
                            </Field>
                            {cancelOrderMutation.error && <ErrorText>{errorMessage(cancelOrderMutation.error)}</ErrorText>}
                            <div className="flex flex-wrap gap-2">
                              <Button
                                type="submit"
                                size="sm"
                                variant="destructive"
                                className={PHONE_TARGET}
                                loading={cancelOrderMutation.isPending}
                                disabled={cancelReason.trim() === '' || cancelOrderMutation.isPending}
                                data-testid="order-detail-cancel-confirm-btn"
                              >
                                {t('orders.cancelYes')}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className={PHONE_TARGET}
                                onClick={() => {
                                  setCancellingInDialog(false);
                                  setCancelReason('');
                                  cancelOrderMutation.reset();
                                }}
                              >
                                {t('decision.back')}
                              </Button>
                            </div>
                          </form>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            onClick={() => setCancellingInDialog(true)}
                            data-testid="order-detail-cancel-btn"
                          >
                            {t('orders.cancelTitle')}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>

                  <DialogFooter>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => setDetailOrderId(null)}
                    >
                      {t('ordersWorkspace.closeDetails')}
                    </Button>
                  </DialogFooter>
                </>
              );
            })()
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
