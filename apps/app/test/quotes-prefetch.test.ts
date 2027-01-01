// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Quotes hover/focus-intent and idle top-2 prefetching (#14217).
import { readFileSync } from 'node:fs';
import { createLudyClient } from '@ludy/client';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QUOTES_IDLE_WARM_FALLBACK_MS,
  QUOTES_IDLE_WARM_TIMEOUT_MS,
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
} from '../src/lib/quotes-prefetch.ts';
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

const QUOTE_A = '11111111-1111-4111-8111-111111111111';
const QUOTE_B = '22222222-2222-4222-8222-222222222222';
const QUOTE_C = '33333333-3333-4333-8333-333333333333';
const DEAL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEAL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PARTY_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PARTY_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function quoteQueryKey(quoteId: string) {
  return [['crm', 'quotes', 'get'], { input: { quoteId }, type: 'query' }] as const;
}

describe('Quotes query-key parity with DealQuotes, DealDetailPage, and ContactDetailPage (#14217)', () => {
  it('matches exact queryKey shapes read by destination screens and router loaders', () => {
    const quotesSource = readFileSync(
      new URL('../src/routes/quotes.tsx', import.meta.url),
      'utf8',
    );
    const dealQuotesSource = readFileSync(
      new URL('../src/components/deal-quotes.tsx', import.meta.url),
      'utf8',
    );
    const dealDetailSource = readFileSync(
      new URL('../src/routes/deal-detail.tsx', import.meta.url),
      'utf8',
    );
    const routerSource = readFileSync(
      new URL('../src/router.tsx', import.meta.url),
      'utf8',
    );
    const orpc = createTanstackQueryUtils(
      createLudyClient({ origin: 'http://localhost:3000', headers: () => ({}) }),
    );

    expect(
      orpc.crm.quotes.get.queryOptions({ input: defaultQuoteGetInput(QUOTE_A.toUpperCase()) }).queryKey,
    ).toEqual(orpc.crm.quotes.get.queryKey({ input: { quoteId: QUOTE_A } }));
    expect(
      orpc.crm.deals.get.queryOptions({ input: defaultDealGetInput(DEAL_A.toUpperCase()) }).queryKey,
    ).toEqual(orpc.crm.deals.get.queryKey({ input: { dealId: DEAL_A } }));
    expect(
      orpc.crm.contacts.get.queryOptions({ input: defaultContactGetInput(PARTY_A.toUpperCase()) }).queryKey,
    ).toEqual(orpc.crm.contacts.get.queryKey({ input: { partyId: PARTY_A } }));

    expect(dealQuotesSource).toContain("orpc.crm.quotes.get.queryOptions({ input: { quoteId: openId ?? '' } })");
    expect(dealDetailSource).toContain('orpc.crm.deals.get.queryOptions({ input: { dealId: validDealId ? dealId :');
    expect(routerSource).toContain('orpc.crm.contacts.get.queryOptions({ input: { partyId: params.contactId.toLowerCase() } })');
    expect(routerSource).toContain('orpc.crm.deals.get.queryOptions({ input: { dealId: params.dealId } })');

    expect(quotesSource).toContain('orpc.crm.quotes.get.queryOptions({ input: defaultQuoteGetInput(id) })');
    expect(quotesSource).toContain('orpc.crm.deals.get.queryOptions({ input: defaultDealGetInput(id) })');
    expect(quotesSource).toContain('orpc.crm.contacts.get.queryOptions({ input: defaultContactGetInput(id) })');
    expect(quotesSource).toContain('scheduleIdleQuoteWarm(');
    expect(quotesSource).toContain('onPointerEnter:');
    expect(quotesSource).toContain('onPointerLeave:');
    expect(quotesSource).toContain('onFocus:');
    expect(quotesSource).toContain('onBlur:');
  });
});

describe('normalizeQuoteUuid, hover keys, and selectIdleWarmQuoteTargets (#14217)', () => {
  it('normalizes valid UUIDs to lowercase and rejects blanks or non-UUIDs', () => {
    expect(normalizeQuoteUuid(QUOTE_A.toUpperCase())).toBe(QUOTE_A);
    expect(normalizeQuoteUuid(`  ${DEAL_A}  `)).toBe(DEAL_A);
    expect(normalizeQuoteUuid('quote-1')).toBeNull();
    expect(normalizeQuoteUuid('')).toBeNull();
    expect(normalizeQuoteUuid('   ')).toBeNull();
    expect(normalizeQuoteUuid(null)).toBeNull();

    expect(quoteHoverKey(QUOTE_A.toUpperCase())).toBe(`quote:${QUOTE_A}`);
    expect(quoteHoverKey('bad-id')).toBeNull();
    expect(contactHoverKey(PARTY_A.toUpperCase())).toBe(`contact:${PARTY_A}`);
    expect(contactHoverKey('bad-id')).toBeNull();
  });

  it('caps idle warming at top 2 unique valid quote targets with normalized nested IDs', () => {
    const items = [
      { id: 'not-a-uuid', dealId: DEAL_A, partyId: PARTY_A },
      { id: QUOTE_A.toUpperCase(), dealId: DEAL_A.toUpperCase(), partyId: PARTY_A.toUpperCase(), version: 2 },
      { id: QUOTE_A, dealId: DEAL_B, partyId: PARTY_B, version: 3 },
      { id: QUOTE_B, dealId: 'invalid-deal', partyId: null, version: 1 },
      { id: QUOTE_C, dealId: DEAL_B, partyId: PARTY_B, version: 4 },
    ];

    expect(selectIdleWarmQuoteTargets(items)).toEqual([
      { quoteId: QUOTE_A, dealId: DEAL_A, partyId: PARTY_A, version: 2 },
      { quoteId: QUOTE_B, dealId: null, partyId: null, version: 1 },
    ]);
    expect(selectIdleWarmQuoteTargets(items, 3).map((t) => t.quoteId)).toEqual([QUOTE_A, QUOTE_B, QUOTE_C]);
    expect(selectIdleWarmQuoteTargets([])).toEqual([]);
    expect(selectIdleWarmQuoteTargets([{ id: QUOTE_A }], 0)).toEqual([]);
    expect(selectIdleWarmQuoteTargets([{ id: QUOTE_A }], -1)).toEqual([]);
  });
});

describe('createHoverPrefetchScheduler (#14217)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces hover intent, cancels on pointer leave, replaces on sweep, and stops on dispose', () => {
    vi.useFakeTimers();
    const triggered: string[] = [];
    const scheduler = createHoverPrefetchScheduler((key) => triggered.push(key));
    const keyA = quoteHoverKey(QUOTE_A)!;
    const keyContact = contactHoverKey(PARTY_A)!;
    const keyC = quoteHoverKey(QUOTE_C)!;

    scheduler.schedule(keyA);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);

    scheduler.cancel(keyA);
    vi.advanceTimersByTime(50);
    expect(triggered).toEqual([]);

    scheduler.schedule(keyA);
    vi.advanceTimersByTime(40);
    scheduler.schedule(keyContact);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(triggered).toEqual([keyContact]);

    scheduler.schedule(keyC);
    scheduler.dispose();
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS * 2);
    expect(triggered).toEqual([keyContact]);
  });
});

describe('prefetchQuoteEntity (#14217)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR, empty org, org mismatch, cancelled, invalid id, hidden tab, and Save-Data', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: QUOTE_A });

    stubBrowserEnv({ hasWindow: false });
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );

    stubBrowserEnv();
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        isCancelled: () => true,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      'not-a-uuid',
    );

    stubBrowserEnv({ visibilityState: 'hidden' });
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );

    stubBrowserEnv({ saveData: true });
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('normalizes id, enforces staleTime >= 30s, and avoids duplicate fetches within staleTime', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const payload = { id: QUOTE_A, number: 'BG-2027-0001' };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A.toUpperCase(),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: quoteQueryKey(QUOTE_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(qc.getQueryData(quoteQueryKey(QUOTE_A))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips invalidated entries within staleTime only when ignoreInvalidatedWithinStaleTime is true', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ id: QUOTE_A });
    let nowMs = 1_000_000;

    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: quoteQueryKey(QUOTE_A), exact: true });
    const state = qc.getQueryState(quoteQueryKey(QUOTE_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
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
      prefetchQuoteEntity(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          now: () => nowMs,
          getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn: failingQueryFn }),
        },
        QUOTE_A,
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(quoteQueryKey(QUOTE_A));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn: failingQueryFn }),
      },
      QUOTE_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn: failingQueryFn }),
      },
      QUOTE_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(2);

    let rejectJoined!: (err: Error) => void;
    let joinedAttempts = 0;
    const joinedQueryFn = vi.fn(() => {
      joinedAttempts += 1;
      if (joinedAttempts === 1) {
        return new Promise<{ id: string; ok: boolean }>((_resolve, reject) => {
          rejectJoined = reject;
        });
      }
      return Promise.resolve({ id: QUOTE_B, ok: true });
    });
    const prefetchPromise = prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn: joinedQueryFn }),
      },
      QUOTE_B,
    );
    await Promise.resolve();
    const observer = new QueryObserver(qc, {
      queryKey: quoteQueryKey(QUOTE_B),
      queryFn: joinedQueryFn,
      retry: 1,
      retryDelay: 0,
    });
    const unsub = observer.subscribe(() => undefined);
    rejectJoined(new Error('transient'));
    await prefetchPromise;
    expect(joinedAttempts).toBe(2);
    expect(qc.getQueryData(quoteQueryKey(QUOTE_B))).toEqual({ id: QUOTE_B, ok: true });
    unsub();
  });

  it('re-applies mid-flight invalidation only in the same org and epoch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = quoteQueryKey(QUOTE_A);
    let resolveFetch!: (value: { id: string }) => void;
    const queryFn = vi.fn(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const pending = prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => 7,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    resolveFetch({ id: QUOTE_A });
    await pending;
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const keyOther = quoteQueryKey(QUOTE_B);
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let activeOrg = 'acme';
    let resolveOther!: (value: { id: string }) => void;
    const otherPending = prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getEpoch: () => 7,
        getQueryOptions: (id) => ({
          queryKey: quoteQueryKey(id),
          queryFn: () =>
            new Promise<{ id: string }>((resolve) => {
              resolveOther = resolve;
            }),
        }),
      },
      QUOTE_B,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyOther, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    resolveOther({ id: QUOTE_B });
    await otherPending;
    expect(invalidateSpy).not.toHaveBeenCalled();

    const keyEpoch = quoteQueryKey(QUOTE_C);
    let epoch = 7;
    let resolveEpoch!: (value: { id: string }) => void;
    const epochPending = prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => epoch,
        getQueryOptions: (id) => ({
          queryKey: quoteQueryKey(id),
          queryFn: () =>
            new Promise<{ id: string }>((resolve) => {
              resolveEpoch = resolve;
            }),
        }),
      },
      QUOTE_C,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyEpoch, exact: true });
    invalidateSpy.mockClear();
    epoch = 8;
    resolveEpoch({ id: QUOTE_C });
    await epochPending;
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('refetches within staleTime when expectedVersion differs from cached detail version', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    let version = 1;
    const queryFn = vi.fn(async () => ({ id: QUOTE_A, version }));
    let nowMs = 3_000_000;

    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(quoteQueryKey(QUOTE_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    version = 2;
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 2,
        ignoreInvalidatedWithinStaleTime: true,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(quoteQueryKey(QUOTE_A))).toEqual({ id: QUOTE_A, version: 2 });

    // A newer cached version than the list row must not trigger an unnecessary refetch within staleTime.
    await prefetchQuoteEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: quoteQueryKey(id), queryFn }),
      },
      QUOTE_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('swallows synchronous throws from option builders', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();

    await expect(
      prefetchQuoteEntity(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: () => {
            throw new Error('builder failed');
          },
        },
        QUOTE_A,
      ),
    ).resolves.toBeUndefined();
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = quoteQueryKey(QUOTE_A);
      qc.setQueryData(key, { id: QUOTE_A, title: 'Initial' });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchQuoteEntity(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: quoteQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { id, title: 'Refreshed' };
            },
          }),
        },
        QUOTE_A,
      );

      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      const keyCancel = quoteQueryKey(QUOTE_B);
      qc.setQueryData(keyCancel, { id: QUOTE_B, title: 'Initial B' });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchQuoteEntity(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: quoteQueryKey(id),
            queryFn: async () => ({ id, title: 'Never' }),
          }),
        },
        QUOTE_B,
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);

      // Directly exercise the dataUpdateCount > dataUpdateCountBefore guard and restore branch
      // when prefetchQuery settles with status 'success', isInvalidated false, and unchanged dataUpdateCount.
      onlineManager.setOnline(true);
      const keyNoOp = quoteQueryKey(QUOTE_C);
      qc.setQueryData(keyNoOp, { id: QUOTE_C, title: 'Initial C' });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchQuoteEntity(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: quoteQueryKey(id),
              queryFn: async () => ({ id, title: 'Never' }),
            }),
          },
          QUOTE_C,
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

describe('scheduleIdleQuoteWarm (#14217)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips scheduling when empty, tab is hidden, or Save-Data is enabled', () => {
    const requestIdleCallback = vi.fn(() => 99);
    const onWarm = vi.fn();

    stubBrowserEnv({ windowExtra: { requestIdleCallback } });
    scheduleIdleQuoteWarm({ targets: [], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    const target = { quoteId: QUOTE_A, dealId: DEAL_A, partyId: PARTY_A, version: 1 };
    stubBrowserEnv({ visibilityState: 'hidden', windowExtra: { requestIdleCallback } });
    scheduleIdleQuoteWarm({ targets: [target], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ saveData: true, windowExtra: { requestIdleCallback } });
    scheduleIdleQuoteWarm({ targets: [target], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();
  });

  it('uses requestIdleCallback when available, caps at 2 quotes, and cancels cleanly', async () => {
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(QUOTES_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);
    const targets = [
      { quoteId: QUOTE_A, dealId: DEAL_A, partyId: PARTY_A, version: 1 },
      { quoteId: QUOTE_B, dealId: DEAL_A, partyId: PARTY_B, version: 1 },
      { quoteId: QUOTE_C, dealId: DEAL_B, partyId: PARTY_B, version: 1 },
    ];

    const handle = scheduleIdleQuoteWarm({ targets, onWarm });
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(onWarm).not.toHaveBeenCalled();

    const idleCb = requestIdleCallback.mock.calls[0]?.[0];
    idleCb?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(onWarm).toHaveBeenCalledTimes(2);
    expect(onWarm.mock.calls.map((c) => c[0].quoteId)).toEqual([QUOTE_A, QUOTE_B]);

    const handle2 = scheduleIdleQuoteWarm({ targets: [targets[0]!], onWarm });
    handle2.cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(43);
    handle.cancel();
  });

  it('falls back to setTimeout(300) and stops if cancelled, hidden, or Save-Data enables', async () => {
    vi.useFakeTimers();
    stubBrowserEnv();
    const onWarm = vi.fn().mockResolvedValue(undefined);
    const targets = [
      { quoteId: QUOTE_A, dealId: DEAL_A, partyId: PARTY_A, version: 1 },
      { quoteId: QUOTE_B, dealId: DEAL_B, partyId: PARTY_B, version: 1 },
    ];

    const cancelledHandle = scheduleIdleQuoteWarm({ targets, onWarm });
    vi.advanceTimersByTime(QUOTES_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const visHandle = scheduleIdleQuoteWarm({
      targets,
      isVisible: () => visible,
      onWarm: async (target) => {
        onWarm(target.quoteId);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(QUOTES_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith(QUOTE_A);
    visHandle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const sdHandle = scheduleIdleQuoteWarm({
      targets,
      isSaveData: () => saveData,
      onWarm: async (target) => {
        saveDataWarm(target.quoteId);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(QUOTES_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith(QUOTE_A);
    sdHandle.cancel();
  });
});
