// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Inbox hover/focus-intent and idle top-2 prefetching (#14226).
import { readFileSync } from 'node:fs';
import { createLudyClient } from '@ludy/client';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INBOX_IDLE_WARM_FALLBACK_MS,
  INBOX_IDLE_WARM_TIMEOUT_MS,
  createHoverPrefetchScheduler,
  defaultInboxGetInput,
  inboxHoverKey,
  normalizeInboxUuid,
  prefetchInboxDetail,
  scheduleIdleInboxWarm,
  selectIdleWarmInboxTargets,
} from '../src/lib/inbox-prefetch.ts';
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

const ITEM_A = '11111111-1111-4111-8111-111111111111';
const ITEM_B = '22222222-2222-4222-8222-222222222222';
const ITEM_C = '33333333-3333-4333-8333-333333333333';

function inboxQueryKey(id: string) {
  return [['inbox', 'get'], { input: { id }, type: 'query' }] as const;
}

describe('Inbox query-key parity with ProposalDetail, InboxDetailPage, and router.tsx (#14226)', () => {
  it('matches exact queryKey shapes read by destination screen and router loader', () => {
    const inboxSource = readFileSync(
      new URL('../src/routes/inbox.tsx', import.meta.url),
      'utf8',
    );
    const proposalDetailSource = readFileSync(
      new URL('../src/components/proposal-detail.tsx', import.meta.url),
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
      orpc.inbox.get.queryOptions({ input: defaultInboxGetInput(ITEM_A.toUpperCase()) }).queryKey,
    ).toEqual(orpc.inbox.get.queryKey({ input: { id: ITEM_A } }));

    expect(proposalDetailSource).toContain('orpc.inbox.get.queryOptions({ input: { id } })');
    expect(routerSource).toContain('orpc.inbox.get.queryOptions({ input: defaultInboxGetInput(id) })');
    expect(inboxSource).toContain('orpc.inbox.get.queryOptions({ input: defaultInboxGetInput(id) })');
    expect(inboxSource).toContain('scheduleIdleInboxWarm(');
    expect(inboxSource).toContain('onPointerEnter:');
    expect(inboxSource).toContain('onPointerLeave:');
    expect(inboxSource).toContain('onFocus:');
    expect(inboxSource).toContain('onBlur:');
    expect(inboxSource.match(/preload=\{false\}/g) ?? []).toHaveLength(4);
    expect(inboxSource).not.toContain('ignoreInvalidatedWithinStaleTime: true');
  });
});

describe('normalizeInboxUuid, inboxHoverKey, and selectIdleWarmInboxTargets (#14226)', () => {
  it('normalizes valid UUIDs to lowercase and rejects blanks or non-UUIDs', () => {
    expect(normalizeInboxUuid(ITEM_A.toUpperCase())).toBe(ITEM_A);
    expect(normalizeInboxUuid(`  ${ITEM_B}  `)).toBe(ITEM_B);
    expect(normalizeInboxUuid('p1')).toBeNull();
    expect(normalizeInboxUuid('')).toBeNull();
    expect(normalizeInboxUuid('   ')).toBeNull();
    expect(normalizeInboxUuid(null)).toBeNull();

    expect(inboxHoverKey(ITEM_A.toUpperCase())).toBe(`inbox:${ITEM_A}`);
    expect(inboxHoverKey('bad-id')).toBeNull();
  });

  it('caps idle warming at top 2 unique valid inbox targets', () => {
    const items = [
      { id: 'not-a-uuid', revision: 1, status: 'pending' },
      { id: ITEM_A.toUpperCase(), revision: 2, status: 'pending' },
      { id: ITEM_A, revision: 3, status: 'approved' },
      { id: ITEM_B, revision: 1, status: 'pending' },
      { id: ITEM_C, revision: 4, status: 'pending' },
    ];

    expect(selectIdleWarmInboxTargets(items)).toEqual([
      { id: ITEM_A, revision: 2, status: 'pending' },
      { id: ITEM_B, revision: 1, status: 'pending' },
    ]);
    expect(selectIdleWarmInboxTargets(items, 3).map((t) => t.id)).toEqual([ITEM_A, ITEM_B, ITEM_C]);
    expect(selectIdleWarmInboxTargets([])).toEqual([]);
    expect(selectIdleWarmInboxTargets([{ id: ITEM_A }], 0)).toEqual([]);
    expect(selectIdleWarmInboxTargets([{ id: ITEM_A }], -1)).toEqual([]);
  });
});

describe('createHoverPrefetchScheduler (#14226)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces hover intent, cancels on pointer leave, replaces on sweep, and stops on dispose', () => {
    vi.useFakeTimers();
    const triggered: string[] = [];
    const scheduler = createHoverPrefetchScheduler((key) => triggered.push(key));
    const keyA = inboxHoverKey(ITEM_A)!;
    const keyB = inboxHoverKey(ITEM_B)!;
    const keyC = inboxHoverKey(ITEM_C)!;

    scheduler.schedule(keyA);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);

    scheduler.cancel(keyA);
    vi.advanceTimersByTime(50);
    expect(triggered).toEqual([]);

    scheduler.schedule(keyA);
    vi.advanceTimersByTime(40);
    scheduler.schedule(keyB);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(triggered).toEqual([keyB]);

    scheduler.schedule(keyC);
    scheduler.dispose();
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS * 2);
    expect(triggered).toEqual([keyB]);
  });
});

describe('prefetchInboxDetail (#14226)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR, empty org, org mismatch, cancelled, invalid id, hidden tab, and Save-Data', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: ITEM_A, revision: 1, status: 'pending' });

    stubBrowserEnv({ hasWindow: false });
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );

    stubBrowserEnv();
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        isCancelled: () => true,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      'not-a-uuid',
    );

    stubBrowserEnv({ visibilityState: 'hidden' });
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );

    stubBrowserEnv({ saveData: true });
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('normalizes id, enforces staleTime >= 30s, and avoids duplicate fetches within staleTime', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const payload = { id: ITEM_A, revision: 1, status: 'pending' };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A.toUpperCase(),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: inboxQueryKey(ITEM_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(qc.getQueryData(inboxQueryKey(ITEM_A))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('refetches invalidated approval entries by default so stale decisions never linger', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ id: ITEM_A, revision: 1, status: 'pending' });
    let nowMs = 1_000_000;

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: inboxQueryKey(ITEM_A), exact: true });
    const state = qc.getQueryState(inboxQueryKey(ITEM_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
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
      prefetchInboxDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          now: () => nowMs,
          getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn: failingQueryFn }),
        },
        ITEM_A,
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(inboxQueryKey(ITEM_A));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn: failingQueryFn }),
      },
      ITEM_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn: failingQueryFn }),
      },
      ITEM_A,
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
      return Promise.resolve({ id: ITEM_B, ok: true });
    });
    const prefetchPromise = prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn: joinedQueryFn }),
      },
      ITEM_B,
    );
    await Promise.resolve();
    const observer = new QueryObserver(qc, {
      queryKey: inboxQueryKey(ITEM_B),
      queryFn: joinedQueryFn,
      retry: 1,
      retryDelay: 0,
    });
    const unsub = observer.subscribe(() => undefined);
    rejectJoined(new Error('transient'));
    await prefetchPromise;
    expect(joinedAttempts).toBe(2);
    expect(qc.getQueryData(inboxQueryKey(ITEM_B))).toEqual({ id: ITEM_B, ok: true });
    unsub();
  });

  it('re-applies mid-flight invalidation only in the same org and epoch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = inboxQueryKey(ITEM_A);
    let resolveFetch!: (value: { id: string }) => void;
    const queryFn = vi.fn(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const pending = prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => 7,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    resolveFetch({ id: ITEM_A });
    await pending;
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const keyOther = inboxQueryKey(ITEM_B);
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let activeOrg = 'acme';
    let resolveOther!: (value: { id: string }) => void;
    const otherPending = prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getEpoch: () => 7,
        getQueryOptions: (id) => ({
          queryKey: inboxQueryKey(id),
          queryFn: () =>
            new Promise<{ id: string }>((resolve) => {
              resolveOther = resolve;
            }),
        }),
      },
      ITEM_B,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyOther, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    resolveOther({ id: ITEM_B });
    await otherPending;
    expect(invalidateSpy).not.toHaveBeenCalled();

    const keyEpoch = inboxQueryKey(ITEM_C);
    let epoch = 7;
    let resolveEpoch!: (value: { id: string }) => void;
    const epochPending = prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => epoch,
        getQueryOptions: (id) => ({
          queryKey: inboxQueryKey(id),
          queryFn: () =>
            new Promise<{ id: string }>((resolve) => {
              resolveEpoch = resolve;
            }),
        }),
      },
      ITEM_C,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyEpoch, exact: true });
    invalidateSpy.mockClear();
    epoch = 8;
    resolveEpoch({ id: ITEM_C });
    await epochPending;
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('refetches only when cached revision < expectedVersion or status differs, never when cached revision is newer', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    let revision = 1;
    let status = 'pending';
    const queryFn = vi.fn(async () => ({ id: ITEM_A, revision, status }));
    let nowMs = 3_000_000;

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        expectedStatus: 'pending',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(inboxQueryKey(ITEM_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        expectedStatus: 'pending',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    revision = 2;
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 2,
        expectedStatus: 'pending',
        ignoreInvalidatedWithinStaleTime: true,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(inboxQueryKey(ITEM_A))).toEqual({ id: ITEM_A, revision: 2, status: 'pending' });

    // A newer cached revision than the list row must not trigger an unnecessary refetch within staleTime.
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        expectedStatus: 'pending',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);

    // Status transition with unchanged revision must refetch so stale approval decisions never linger.
    status = 'approved';
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 2,
        expectedStatus: 'approved',
        ignoreInvalidatedWithinStaleTime: true,
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(3);
    expect(qc.getQueryData(inboxQueryKey(ITEM_A))).toEqual({ id: ITEM_A, revision: 2, status: 'approved' });

    // A stale list row with an older revision and older status must not refetch over a strictly newer cached revision.
    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        expectedStatus: 'pending',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(3);
  });

  it('aborts after version-mismatch invalidation if org switches or request is cancelled mid-await', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ id: ITEM_A, revision: 1, status: 'pending' });

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 1,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    let cancelled = false;
    const origInvalidate = qc.invalidateQueries.bind(qc);
    vi.spyOn(qc, 'invalidateQueries').mockImplementation(async (filters) => {
      cancelled = true;
      await origInvalidate(filters);
    });

    await prefetchInboxDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        expectedVersion: 2,
        isCancelled: () => cancelled,
        getQueryOptions: (id) => ({ queryKey: inboxQueryKey(id), queryFn }),
      },
      ITEM_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('swallows synchronous throws from option builders', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();

    await expect(
      prefetchInboxDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: () => {
            throw new Error('builder failed');
          },
        },
        ITEM_A,
      ),
    ).resolves.toBeUndefined();
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = inboxQueryKey(ITEM_A);
      qc.setQueryData(key, { id: ITEM_A, title: 'Initial' });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchInboxDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: inboxQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { id, title: 'Refreshed' };
            },
          }),
        },
        ITEM_A,
      );

      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      const keyCancel = inboxQueryKey(ITEM_B);
      qc.setQueryData(keyCancel, { id: ITEM_B, title: 'Initial B' });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchInboxDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: inboxQueryKey(id),
            queryFn: async () => ({ id, title: 'Never' }),
          }),
        },
        ITEM_B,
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);

      // Directly exercise the dataUpdateCount > dataUpdateCountBefore guard and restore branch
      // when prefetchQuery settles with status 'success', isInvalidated false, and unchanged dataUpdateCount.
      onlineManager.setOnline(true);
      const keyNoOp = inboxQueryKey(ITEM_C);
      qc.setQueryData(keyNoOp, { id: ITEM_C, title: 'Initial C' });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchInboxDetail(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: inboxQueryKey(id),
              queryFn: async () => ({ id, title: 'Never' }),
            }),
          },
          ITEM_C,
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

describe('scheduleIdleInboxWarm (#14226)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips scheduling when empty, tab is hidden, or Save-Data is enabled', () => {
    const requestIdleCallback = vi.fn(() => 99);
    const onWarm = vi.fn();

    stubBrowserEnv({ windowExtra: { requestIdleCallback } });
    scheduleIdleInboxWarm({ targets: [], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    const target = { id: ITEM_A, revision: 1, status: 'pending' };
    stubBrowserEnv({ visibilityState: 'hidden', windowExtra: { requestIdleCallback } });
    scheduleIdleInboxWarm({ targets: [target], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ saveData: true, windowExtra: { requestIdleCallback } });
    scheduleIdleInboxWarm({ targets: [target], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();
  });

  it('uses requestIdleCallback when available, caps at 2 items, and cancels cleanly', async () => {
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(INBOX_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);
    const targets = [
      { id: ITEM_A, revision: 1, status: 'pending' },
      { id: ITEM_B, revision: 1, status: 'pending' },
      { id: ITEM_C, revision: 1, status: 'pending' },
    ];

    const handle = scheduleIdleInboxWarm({ targets, onWarm });
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(onWarm).not.toHaveBeenCalled();

    const idleCb = requestIdleCallback.mock.calls[0]?.[0];
    idleCb?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(onWarm).toHaveBeenCalledTimes(2);
    expect(onWarm.mock.calls.map((c) => c[0].id)).toEqual([ITEM_A, ITEM_B]);

    const handle2 = scheduleIdleInboxWarm({ targets: [targets[0]!], onWarm });
    handle2.cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(43);
    handle.cancel();
  });

  it('falls back to setTimeout(300) and stops if cancelled, hidden, or Save-Data enables', async () => {
    vi.useFakeTimers();
    stubBrowserEnv();
    const onWarm = vi.fn().mockResolvedValue(undefined);
    const targets = [
      { id: ITEM_A, revision: 1, status: 'pending' },
      { id: ITEM_B, revision: 1, status: 'pending' },
    ];

    const cancelledHandle = scheduleIdleInboxWarm({ targets, onWarm });
    vi.advanceTimersByTime(INBOX_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const visHandle = scheduleIdleInboxWarm({
      targets,
      isVisible: () => visible,
      onWarm: async (target) => {
        onWarm(target.id);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(INBOX_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith(ITEM_A);
    visHandle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const sdHandle = scheduleIdleInboxWarm({
      targets,
      isSaveData: () => saveData,
      onWarm: async (target) => {
        saveDataWarm(target.id);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(INBOX_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith(ITEM_A);
    sdHandle.cancel();
  });
});
