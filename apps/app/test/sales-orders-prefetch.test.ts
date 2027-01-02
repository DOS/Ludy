// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Sales Orders hover/focus-intent and idle top-2 `crm.salesOrders.get` prefetching (#14186).
import { readFileSync } from 'node:fs';
import { createLudyClient } from '@ludy/client';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SALES_ORDERS_IDLE_WARM_FALLBACK_MS,
  SALES_ORDERS_IDLE_WARM_TIMEOUT_MS,
  createHoverPrefetchScheduler,
  defaultSalesOrderGetInput,
  normalizeSalesOrderId,
  opensOrderDetailDialog,
  prefetchSalesOrder,
  scheduleIdleSalesOrderWarm,
  selectIdleWarmSalesOrderIds,
} from '../src/lib/sales-orders-prefetch.ts';
import { ROUTE_PREFETCH_DELAY_MS, ROUTE_PREFETCH_MIN_STALE_TIME_MS } from '../src/lib/route-prefetch.ts';

function stubBrowserEnv(
  options: {
    hasWindow?: boolean;
    saveData?: boolean;
    visibilityState?: 'visible' | 'hidden';
    windowExtra?: Record<string, unknown>;
  } = {},
) {
  const { hasWindow = true, saveData = false, visibilityState = 'visible', windowExtra = {} } = options;
  vi.stubGlobal('window', hasWindow ? { ...windowExtra } : undefined);
  vi.stubGlobal('navigator', { connection: { saveData } });
  vi.stubGlobal('document', { visibilityState });
}

const ORDER_A = '11111111-1111-4111-8111-111111111111';
const ORDER_B = '22222222-2222-4222-8222-222222222222';
const ORDER_C = '33333333-3333-4333-8333-333333333333';

function salesOrderQueryKey(orderId: string) {
  return [['crm', 'salesOrders', 'get'], { input: { orderId }, type: 'query' }] as const;
}

describe('Sales Orders query-key parity with SalesOrdersPage detail dialog (#14186)', () => {
  it('reuses the exact queryKey shape read by SalesOrdersPage detail dialog', () => {
    const salesOrdersSource = readFileSync(
      new URL('../src/routes/sales-orders.tsx', import.meta.url),
      'utf8',
    );
    const orpc = createTanstackQueryUtils(
      createLudyClient({ origin: 'http://localhost:3000', headers: () => ({}) }),
    );

    const detailOptions = orpc.crm.salesOrders.get.queryOptions({ input: { orderId: ORDER_A } });
    const detailKey = orpc.crm.salesOrders.get.queryKey({ input: { orderId: ORDER_A } });
    const prefetchOptions = orpc.crm.salesOrders.get.queryOptions({
      input: defaultSalesOrderGetInput(ORDER_A.toUpperCase()),
    });

    expect(prefetchOptions.queryKey).toEqual(detailOptions.queryKey);
    expect(prefetchOptions.queryKey).toEqual(detailKey);
    expect(salesOrdersSource).toContain("orpc.crm.salesOrders.get.queryOptions({ input: { orderId: detailOrderId ?? '' } })");
    expect(salesOrdersSource).toContain('orpc.crm.salesOrders.get.queryOptions({ input: defaultSalesOrderGetInput(id) })');
    expect(salesOrdersSource).toContain('onPointerEnter=');
    expect(salesOrdersSource).toContain('onPointerLeave=');
    expect(salesOrdersSource).toContain('onFocus=');
    expect(salesOrdersSource).toContain('onBlur=');
    expect(salesOrdersSource).toContain('scheduleIdleSalesOrderWarm(');
  });
});

describe('normalizeSalesOrderId and selectIdleWarmSalesOrderIds (#14186)', () => {
  it('accepts valid UUIDs normalized to lowercase and rejects blanks or non-UUIDs', () => {
    expect(normalizeSalesOrderId(ORDER_A.toUpperCase())).toBe(ORDER_A);
    expect(normalizeSalesOrderId(`  ${ORDER_B}  `)).toBe(ORDER_B);
    expect(normalizeSalesOrderId('order-1')).toBeNull();
    expect(normalizeSalesOrderId('')).toBeNull();
    expect(normalizeSalesOrderId('   ')).toBeNull();
    expect(normalizeSalesOrderId(null)).toBeNull();
  });

  it('caps idle warming at top 2 unique valid direct orders, skipping deal-linked and chat-linked rows', () => {
    expect(opensOrderDetailDialog({})).toBe(true);
    expect(opensOrderDetailDialog({ dealId: null, conversationId: null })).toBe(true);
    expect(opensOrderDetailDialog({ dealId: ORDER_A, conversationId: null })).toBe(false);
    expect(opensOrderDetailDialog({ dealId: null, conversationId: ORDER_B })).toBe(false);

    const items = [
      { id: ORDER_A, dealId: 'deal-1' },
      { id: ORDER_B, conversationId: 'conv-1' },
      { id: 'not-a-uuid' },
      { id: ORDER_A.toUpperCase() },
      { id: ORDER_A },
      { id: ORDER_B },
      { id: ORDER_C },
    ];

    expect(selectIdleWarmSalesOrderIds(items)).toEqual([ORDER_A, ORDER_B]);
    expect(selectIdleWarmSalesOrderIds(items, 3)).toEqual([ORDER_A, ORDER_B, ORDER_C]);
    expect(selectIdleWarmSalesOrderIds([])).toEqual([]);
    expect(selectIdleWarmSalesOrderIds([{ id: ORDER_A }], 0)).toEqual([]);
    expect(selectIdleWarmSalesOrderIds([{ id: ORDER_A }], -1)).toEqual([]);
  });
});

describe('createHoverPrefetchScheduler (#14186)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces hover intent, cancels on pointer leave, replaces on sweep, and stops on dispose', () => {
    vi.useFakeTimers();
    const triggered: string[] = [];
    const scheduler = createHoverPrefetchScheduler((id) => triggered.push(id));

    scheduler.schedule(ORDER_A);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);

    scheduler.cancel(ORDER_A);
    vi.advanceTimersByTime(50);
    expect(triggered).toEqual([]);

    scheduler.schedule(ORDER_A);
    vi.advanceTimersByTime(40);
    scheduler.schedule(ORDER_B);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(triggered).toEqual([ORDER_B]);

    scheduler.schedule(ORDER_C);
    scheduler.dispose();
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS * 2);
    expect(triggered).toEqual([ORDER_B]);
  });
});

describe('prefetchSalesOrder (#14186)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR, empty org, org mismatch, cancelled, invalid id, hidden tab, and Save-Data', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: ORDER_A });

    stubBrowserEnv({ hasWindow: false });
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );

    stubBrowserEnv();
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        isCancelled: () => true,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      'not-a-uuid',
    );

    stubBrowserEnv({ visibilityState: 'hidden' });
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );

    stubBrowserEnv({ saveData: true });
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('normalizes id, enforces staleTime >= 30s, and avoids duplicate fetches within staleTime', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const payload = { id: ORDER_A, number: 'DH-2027-0001' };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A.toUpperCase(),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: salesOrderQueryKey(ORDER_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(qc.getQueryData(salesOrderQueryKey(ORDER_A))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips invalidated entries within staleTime only when ignoreInvalidatedWithinStaleTime is true', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ id: ORDER_A });
    let nowMs = 1_000_000;

    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: salesOrderQueryKey(ORDER_A), exact: true });
    const state = qc.getQueryState(salesOrderQueryKey(ORDER_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('swallows failures silently, cools down error retries for staleTime, and honors retries when an observer joins', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
    });
    let nowMs = 2_000_000;
    const failingQueryFn = vi.fn().mockRejectedValue(new Error('forbidden'));

    await expect(
      prefetchSalesOrder(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          now: () => nowMs,
          getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn: failingQueryFn }),
        },
        ORDER_A,
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(salesOrderQueryKey(ORDER_A));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn: failingQueryFn }),
      },
      ORDER_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn: failingQueryFn }),
      },
      ORDER_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(2);

    // Observer joins an in-flight prefetch before it rejects: retry policy is honored.
    let rejectJoined!: (err: Error) => void;
    let joinedAttempts = 0;
    const joinedQueryFn = vi.fn(() => {
      joinedAttempts += 1;
      if (joinedAttempts === 1) {
        return new Promise<{ id: string; ok: boolean }>((_resolve, reject) => {
          rejectJoined = reject;
        });
      }
      return Promise.resolve({ id: ORDER_B, ok: true });
    });
    const prefetchPromise = prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn: joinedQueryFn }),
      },
      ORDER_B,
    );
    await Promise.resolve();
    const observer = new QueryObserver(qc, {
      queryKey: salesOrderQueryKey(ORDER_B),
      queryFn: joinedQueryFn,
      retry: 1,
      retryDelay: 0,
    });
    const unsub = observer.subscribe(() => undefined);
    rejectJoined(new Error('transient'));
    await prefetchPromise;
    expect(joinedAttempts).toBe(2);
    expect(qc.getQueryData(salesOrderQueryKey(ORDER_B))).toEqual({ id: ORDER_B, ok: true });
    unsub();
  });

  it('re-applies mid-flight invalidation only in the same org and epoch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = salesOrderQueryKey(ORDER_A);
    let resolveFetch!: (value: { id: string }) => void;
    const queryFn = vi.fn(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const pending = prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => 7,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    resolveFetch({ id: ORDER_A });
    await pending;
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const keyOther = salesOrderQueryKey(ORDER_B);
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let activeOrg = 'acme';
    let resolveOther!: (value: { id: string }) => void;
    const otherPending = prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getEpoch: () => 7,
        getQueryOptions: (id) => ({
          queryKey: salesOrderQueryKey(id),
          queryFn: () =>
            new Promise<{ id: string }>((resolve) => {
              resolveOther = resolve;
            }),
        }),
      },
      ORDER_B,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyOther, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    resolveOther({ id: ORDER_B });
    await otherPending;
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('refetches within staleTime only when cached detail version is older than expectedVersion', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    let version = 1;
    const queryFn = vi.fn(async () => ({ id: ORDER_A, version }));
    let nowMs = 3_000_000;

    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(salesOrderQueryKey(ORDER_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    // Matching version still skips within staleTime.
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    // Older cached version bypasses staleTime (even with ignoreInvalidatedWithinStaleTime) and updates cache.
    version = 2;
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 2,
        ignoreInvalidatedWithinStaleTime: true,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(salesOrderQueryKey(ORDER_A))).toEqual({ id: ORDER_A, version: 2 });

    // Newer cached version than the list row must not trigger a redundant refetch within staleTime.
    await prefetchSalesOrder(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: salesOrderQueryKey(id), queryFn }),
      },
      ORDER_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('swallows synchronous throws from option builders', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();

    await expect(
      prefetchSalesOrder(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: () => {
            throw new Error('builder failed');
          },
        },
        ORDER_A,
      ),
    ).resolves.toBeUndefined();
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = salesOrderQueryKey(ORDER_A);
      qc.setQueryData(key, { id: ORDER_A, title: 'Initial' });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchSalesOrder(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: salesOrderQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { id, title: 'Refreshed' };
            },
          }),
        },
        ORDER_A,
      );

      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      const keyCancel = salesOrderQueryKey(ORDER_B);
      qc.setQueryData(keyCancel, { id: ORDER_B, title: 'Initial B' });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchSalesOrder(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: salesOrderQueryKey(id),
            queryFn: async () => ({ id, title: 'Never' }),
          }),
        },
        ORDER_B,
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);

      // Directly exercise the dataUpdateCount > dataUpdateCountBefore guard and restore branch
      // when prefetchQuery settles with status 'success', isInvalidated false, and unchanged dataUpdateCount.
      onlineManager.setOnline(true);
      const keyNoOp = salesOrderQueryKey(ORDER_C);
      qc.setQueryData(keyNoOp, { id: ORDER_C, title: 'Initial C' });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchSalesOrder(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: salesOrderQueryKey(id),
              queryFn: async () => ({ id, title: 'Never' }),
            }),
          },
          ORDER_C,
        );
      } finally {
        prefetchSpy.mockRestore();
      }
      expect(qc.getQueryState(keyNoOp)?.status).toBe('success');
      expect(qc.getQueryState(keyNoOp)?.dataUpdateCount).toBe(dataUpdateCountBefore);
      expect(qc.getQueryState(keyNoOp)?.isInvalidated).toBe(true);
    } finally {
      onlineManager.setOnline(true);
      qc.unmount();
    }
  });
});

describe('scheduleIdleSalesOrderWarm (#14186)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips scheduling when empty, tab is hidden, or Save-Data is enabled', () => {
    const requestIdleCallback = vi.fn(() => 99);
    const onWarm = vi.fn();

    stubBrowserEnv({ windowExtra: { requestIdleCallback } });
    scheduleIdleSalesOrderWarm({ ids: [], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ visibilityState: 'hidden', windowExtra: { requestIdleCallback } });
    scheduleIdleSalesOrderWarm({ ids: [ORDER_A], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ saveData: true, windowExtra: { requestIdleCallback } });
    scheduleIdleSalesOrderWarm({ ids: [ORDER_A], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();
  });

  it('uses requestIdleCallback when available, caps at 2 orders, and cancels cleanly', async () => {
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(SALES_ORDERS_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const handle = scheduleIdleSalesOrderWarm({
      ids: [ORDER_A, ORDER_B, ORDER_C],
      onWarm,
    });
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(onWarm).not.toHaveBeenCalled();

    const idleCb = requestIdleCallback.mock.calls[0]?.[0];
    idleCb?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(onWarm).toHaveBeenCalledTimes(2);
    expect(onWarm.mock.calls.map((c) => c[0])).toEqual([ORDER_A, ORDER_B]);

    const handle2 = scheduleIdleSalesOrderWarm({ ids: [ORDER_A], onWarm });
    handle2.cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(43);
    handle.cancel();
  });

  it('falls back to setTimeout(300) and stops if cancelled, hidden, or Save-Data enables', async () => {
    vi.useFakeTimers();
    stubBrowserEnv();
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const cancelledHandle = scheduleIdleSalesOrderWarm({
      ids: [ORDER_A, ORDER_B],
      onWarm,
    });
    vi.advanceTimersByTime(SALES_ORDERS_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const visHandle = scheduleIdleSalesOrderWarm({
      ids: [ORDER_A, ORDER_B],
      isVisible: () => visible,
      onWarm: async (id) => {
        onWarm(id);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(SALES_ORDERS_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith(ORDER_A);
    visHandle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const sdHandle = scheduleIdleSalesOrderWarm({
      ids: [ORDER_A, ORDER_B],
      isSaveData: () => saveData,
      onWarm: async (id) => {
        saveDataWarm(id);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(SALES_ORDERS_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith(ORDER_A);
    sdHandle.cancel();
  });
});
