// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Messenger hover-intent channel prefetch and idle top-channel warming (#14116).
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import type { MessengerMessageListResult } from '@ludy/kernel-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MESSENGER_PAGE_LIMIT,
  createHoverPrefetchScheduler,
  isUnreadCacheStale,
  messengerMessageListQueryKey,
  prefetchMessengerChannel,
  selectIdleWarmChannelIds,
} from '../src/lib/messenger-prefetch.ts';
import {
  ROUTE_PREFETCH_DELAY_MS,
  ROUTE_PREFETCH_MIN_STALE_TIME_MS,
} from '../src/lib/route-prefetch.ts';

function stubBrowserEnv(options: { hasWindow?: boolean; saveData?: boolean } = {}) {
  const { hasWindow = true, saveData = false } = options;
  if (hasWindow) {
    vi.stubGlobal('window', {});
  } else {
    vi.stubGlobal('window', undefined);
  }
  vi.stubGlobal('navigator', {
    connection: { saveData },
  });
}

const EMPTY_PAGE: MessengerMessageListResult = {
  items: [],
  nextCursor: null,
  hasMore: false,
};

describe('messengerMessageListQueryKey (#14116)', () => {
  it('matches the exact infinite query key shape expected by SSE invalidation', () => {
    expect(MESSENGER_PAGE_LIMIT).toBe(50);
    expect(messengerMessageListQueryKey('ch-1')).toEqual([
      ['messenger', 'messageList'],
      { type: 'infinite', input: { channelId: 'ch-1', limit: 50 } },
    ]);
  });
});

describe('selectIdleWarmChannelIds (#14116)', () => {
  it('excludes active channel, prioritizes unread, preserves order, and caps at maxCount', () => {
    const channels = [
      { id: 'active', unreadCount: 5 },
      { id: 'read-1', unreadCount: 0 },
      { id: 'unread-1', unreadCount: 2 },
      { id: 'read-2', unreadCount: null },
      { id: 'unread-2', unreadCount: 1 },
      { id: 'unread-3', unreadCount: 9 },
    ];

    expect(selectIdleWarmChannelIds(channels, 'active')).toEqual(['unread-1', 'unread-2']);
    expect(selectIdleWarmChannelIds(channels, 'active', 4)).toEqual([
      'unread-1',
      'unread-2',
      'unread-3',
      'read-1',
    ]);
  });

  it('fills remaining slots with read channels in original sidebar order', () => {
    const channels = [
      { id: 'active', unreadCount: 0 },
      { id: 'read-1', unreadCount: 0 },
      { id: 'unread-1', unreadCount: 3 },
      { id: 'read-2' },
    ];

    expect(selectIdleWarmChannelIds(channels, 'active', 2)).toEqual(['unread-1', 'read-1']);
  });

  it('deduplicates ids and ignores blank ids or non-positive maxCount', () => {
    const channels = [
      { id: '', unreadCount: 3 },
      { id: '   ', unreadCount: 2 },
      { id: 'ch-a', unreadCount: 1 },
      { id: 'ch-a', unreadCount: 4 },
      { id: 'ch-b', unreadCount: 0 },
    ];

    expect(selectIdleWarmChannelIds(channels, null, 2)).toEqual(['ch-a', 'ch-b']);
    expect(selectIdleWarmChannelIds(channels, null, 0)).toEqual([]);
    expect(selectIdleWarmChannelIds(channels, null, -1)).toEqual([]);
  });
});

describe('createHoverPrefetchScheduler (#14116)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits ROUTE_PREFETCH_DELAY_MS before triggering and replaces previous pending timers', () => {
    vi.useFakeTimers();
    const onTrigger = vi.fn();
    const scheduler = createHoverPrefetchScheduler(onTrigger);

    scheduler.schedule('ch-1');
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(onTrigger).not.toHaveBeenCalled();

    scheduler.schedule('ch-2');
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(onTrigger).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith('ch-2');
  });

  it('cancels pending prefetch on cancel() and ignores blank ids', () => {
    vi.useFakeTimers();
    const onTrigger = vi.fn();
    const scheduler = createHoverPrefetchScheduler(onTrigger, 120);

    scheduler.schedule('ch-1');
    vi.advanceTimersByTime(60);
    scheduler.cancel('ch-other');
    vi.advanceTimersByTime(60);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith('ch-1');

    scheduler.schedule('ch-1');
    vi.advanceTimersByTime(60);
    scheduler.cancel('ch-1');
    vi.advanceTimersByTime(200);
    expect(onTrigger).toHaveBeenCalledTimes(1);

    scheduler.schedule('ch-2');
    vi.advanceTimersByTime(60);
    scheduler.cancel();
    vi.advanceTimersByTime(200);
    expect(onTrigger).toHaveBeenCalledTimes(1);

    scheduler.schedule('ch-3');
    scheduler.schedule('   ');
    vi.advanceTimersByTime(200);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it('cancels pending prefetch on dispose() and ignores subsequent schedule() calls', () => {
    vi.useFakeTimers();
    const onTrigger = vi.fn();
    const scheduler = createHoverPrefetchScheduler(onTrigger, 120);

    scheduler.schedule('ch-1');
    scheduler.dispose();
    vi.advanceTimersByTime(500);
    expect(onTrigger).not.toHaveBeenCalled();

    scheduler.schedule('ch-2');
    vi.advanceTimersByTime(500);
    expect(onTrigger).not.toHaveBeenCalled();
  });
});

describe('isUnreadCacheStale (#14116)', () => {
  it('returns true only when unreadCount > 0 and lastMessageAt is newer than dataUpdatedAt', () => {
    const baseMs = Date.parse('2026-12-31T10:00:00.000Z');
    expect(isUnreadCacheStale(2, '2026-12-31T10:00:05.000Z', baseMs)).toBe(true);
    expect(isUnreadCacheStale(2, '2026-12-31T10:00:00.000Z', baseMs)).toBe(false);
    expect(isUnreadCacheStale(2, '2026-12-31T09:59:55.000Z', baseMs)).toBe(false);
    expect(isUnreadCacheStale(0, '2026-12-31T10:00:05.000Z', baseMs)).toBe(false);
    expect(isUnreadCacheStale(2, null, baseMs)).toBe(false);
    expect(isUnreadCacheStale(2, 'not-a-date', baseMs)).toBe(false);
  });
});

describe('prefetchMessengerChannel (#14116)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR when window is undefined', async () => {
    stubBrowserEnv({ hasWindow: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchInfiniteQuery');
    const fetchPage = vi.fn().mockResolvedValue(EMPTY_PAGE);

    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', fetchPage },
      'ch-1',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('skips when orgSlug is empty, currentOrg mismatches, or channelId is blank', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchInfiniteQuery');
    const fetchPage = vi.fn().mockResolvedValue(EMPTY_PAGE);

    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: '', getCurrentOrg: () => '', fetchPage },
      'ch-1',
    );
    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'other', fetchPage },
      'ch-1',
    );
    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => null, fetchPage },
      'ch-1',
    );
    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', fetchPage },
      '   ',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('skips when Save-Data is enabled via navigator.connection or injected guard', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: true });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchInfiniteQuery');
    const fetchPage = vi.fn().mockResolvedValue(EMPTY_PAGE);

    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', fetchPage },
      'ch-1',
    );

    stubBrowserEnv({ hasWindow: true, saveData: false });
    await prefetchMessengerChannel(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        fetchPage,
        isSaveData: () => true,
      },
      'ch-1',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('stores exact infinite cache shape, enforces staleTime >= 30s, and avoids repeat fetches while fresh', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchInfiniteQuery');
    const fetchPage = vi.fn().mockResolvedValue(EMPTY_PAGE);

    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', fetchPage, staleTime: 5_000 },
      'ch-1',
    );

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: messengerMessageListQueryKey('ch-1'),
        initialPageParam: undefined,
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: false,
      }),
    );
    expect(qc.getQueryData(messengerMessageListQueryKey('ch-1'))).toEqual({
      pages: [EMPTY_PAGE],
      pageParams: [undefined],
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);

    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', fetchPage, staleTime: 120_000 },
      'ch-1',
    );

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        staleTime: 120_000,
      }),
    );
  });

  it('skips stale multi-page caches so cached pages are preserved without entering error state', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = messengerMessageListQueryKey('ch-multi');
    const twoPages = {
      pages: [
        { items: [], nextCursor: 'cursor-1', hasMore: true },
        { items: [], nextCursor: null, hasMore: false },
      ],
      pageParams: [undefined, 'cursor-1'],
    };
    qc.setQueryData(key, twoPages);
    await qc.invalidateQueries({ queryKey: key });

    const spy = vi.spyOn(qc, 'prefetchInfiniteQuery');
    const fetchPage = vi.fn().mockResolvedValue(EMPTY_PAGE);

    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', fetchPage },
      'ch-multi',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(fetchPage).not.toHaveBeenCalled();
    expect(qc.getQueryData(key)).toEqual(twoPages);
    expect(qc.getQueryState(key)?.status).not.toBe('error');
  });

  it('re-invalidates if an invalidation arrives while prefetch is in flight', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = messengerMessageListQueryKey('ch-sse');
    let resolveFetch!: (value: MessengerMessageListResult) => void;
    const fetchPromise = new Promise<MessengerMessageListResult>((resolve) => {
      resolveFetch = resolve;
    });

    const prefetchDone = prefetchMessengerChannel(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        fetchPage: () => fetchPromise,
      },
      'ch-sse',
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    resolveFetch(EMPTY_PAGE);
    await prefetchDone;

    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('re-invalidates when an already-invalidated single-page cache receives a second invalidation mid-prefetch', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = messengerMessageListQueryKey('ch-sse-stale');
    qc.setQueryData(key, { pages: [EMPTY_PAGE], pageParams: [undefined] });
    await qc.invalidateQueries({ queryKey: key, exact: true });
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    let resolveFetch!: (value: MessengerMessageListResult) => void;
    const fetchPromise = new Promise<MessengerMessageListResult>((resolve) => {
      resolveFetch = resolve;
    });

    const prefetchDone = prefetchMessengerChannel(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        fetchPage: () => fetchPromise,
      },
      'ch-sse-stale',
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    resolveFetch(EMPTY_PAGE);
    await prefetchDone;

    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('restores invalidation if refetching an already-invalidated single-page cache fails', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = messengerMessageListQueryKey('ch-sse-fail');
    qc.setQueryData(key, { pages: [EMPTY_PAGE], pageParams: [undefined] });
    await qc.invalidateQueries({ queryKey: key, exact: true });

    await prefetchMessengerChannel(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        fetchPage: async () => {
          throw new Error('500 Boom');
        },
      },
      'ch-sse-fail',
    );

    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('silently swallows fetchPage and prefetchInfiniteQuery rejections without retrying', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } });
    const failingFetch = vi.fn().mockRejectedValue(new Error('403 Forbidden'));

    await expect(
      prefetchMessengerChannel(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          fetchPage: failingFetch,
        },
        'ch-1',
      ),
    ).resolves.toBeUndefined();
    expect(failingFetch).toHaveBeenCalledTimes(1);

    vi.spyOn(qc, 'prefetchInfiniteQuery').mockRejectedValueOnce(new Error('network boom'));
    await expect(
      prefetchMessengerChannel(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          fetchPage: async () => EMPTY_PAGE,
        },
        'ch-2',
      ),
    ).resolves.toBeUndefined();
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = messengerMessageListQueryKey('ch-offline-1');
      qc.setQueryData(key, { pages: [EMPTY_PAGE], pageParams: [undefined] });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchMessengerChannel(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          fetchPage: async () => {
            fetchCalls += 1;
            return EMPTY_PAGE;
          },
        },
        'ch-offline-1',
      );

      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      const keyCancel = messengerMessageListQueryKey('ch-offline-cancel');
      qc.setQueryData(keyCancel, { pages: [EMPTY_PAGE], pageParams: [undefined] });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchMessengerChannel(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          fetchPage: async () => EMPTY_PAGE,
        },
        'ch-offline-cancel',
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);

      // Directly exercise the dataUpdateCount > dataUpdateCountBefore guard and restore branch
      // when prefetchInfiniteQuery settles with status 'success', isInvalidated false, and unchanged dataUpdateCount.
      onlineManager.setOnline(true);
      const keyNoOp = messengerMessageListQueryKey('ch-offline-noop');
      qc.setQueryData(keyNoOp, { pages: [EMPTY_PAGE], pageParams: [undefined] });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchInfiniteQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchMessengerChannel(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            fetchPage: async () => EMPTY_PAGE,
          },
          'ch-offline-noop',
        );
      } finally {
        prefetchSpy.mockRestore();
      }
      expect(qc.getQueryState(keyNoOp)?.status).toBe('success');
      expect(qc.getQueryState(keyNoOp)?.dataUpdateCount).toBe(dataUpdateCountBefore);
      expect(qc.getQueryState(keyNoOp)?.isInvalidated).toBe(true);

      // Default revert cancel (revert: true) with an active observer must preserve isInvalidated
      // without triggering an extra active refetch that could race an optimistic send.
      onlineManager.setOnline(true);
      const keyRevert = messengerMessageListQueryKey('ch-offline-revert');
      qc.setQueryData(keyRevert, { pages: [EMPTY_PAGE], pageParams: [undefined] });
      await qc.invalidateQueries({ queryKey: keyRevert, exact: true });
      let revertFetchCalls = 0;
      let resolveRevert: ((value: MessengerMessageListResult) => void) | undefined;
      const revertPending = prefetchMessengerChannel(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          fetchPage: () => {
            revertFetchCalls += 1;
            return new Promise<MessengerMessageListResult>((resolve) => {
              resolveRevert = resolve;
            });
          },
        },
        'ch-offline-revert',
      );
      expect(qc.getQueryState(keyRevert)?.fetchStatus).toBe('fetching');
      const observerQueryFn = vi.fn(async () => ({
        pages: [EMPTY_PAGE],
        pageParams: [undefined],
      }));
      const observer = new QueryObserver(qc, {
        queryKey: keyRevert,
        queryFn: observerQueryFn,
        staleTime: Infinity,
        refetchOnMount: false,
      });
      const unsubObserver = observer.subscribe(() => undefined);
      try {
        await qc.cancelQueries({ queryKey: keyRevert, exact: true });
        await revertPending;
        expect(qc.getQueryState(keyRevert)?.isInvalidated).toBe(true);
        expect(revertFetchCalls).toBe(1);
        expect(observerQueryFn).not.toHaveBeenCalled();
      } finally {
        resolveRevert?.(EMPTY_PAGE);
        unsubObserver();
      }
    } finally {
      onlineManager.setOnline(true);
      qc.unmount();
    }
  });

  it('skips post-await invalidation and restore when active org or cache epoch changes mid-flight (#14339)', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    // Case 1: invalidatedDuringFetch with org switched mid-flight.
    let activeOrg = 'acme';
    const keyInv = messengerMessageListQueryKey('ch-org-switch-inv');
    let resolveInv!: (value: MessengerMessageListResult) => void;
    const invPromise = new Promise<MessengerMessageListResult>((resolve) => {
      resolveInv = resolve;
    });
    const pendingInv = prefetchMessengerChannel(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        fetchPage: () => invPromise,
      },
      'ch-org-switch-inv',
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyInv, exact: true });
    activeOrg = 'other';
    qc.setQueryData(keyInv, { pages: [EMPTY_PAGE], pageParams: [undefined] });
    invalidateSpy.mockClear();
    resolveInv(EMPTY_PAGE);
    await pendingInv;
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(qc.getQueryState(keyInv)?.isInvalidated).toBe(false);

    // Case 2: wasInvalidated && !fetchSucceeded restore path with org switched mid-flight.
    // Use the no-op prefetchInfiniteQuery pattern so queryAfter stays status='success',
    // isInvalidated=false, and unchanged dataUpdateCount, genuinely gating the restore branch
    // on sameOrg.
    activeOrg = 'acme';
    const keyRestore = messengerMessageListQueryKey('ch-org-switch-restore');
    qc.setQueryData(keyRestore, { pages: [EMPTY_PAGE], pageParams: [undefined] });
    await qc.invalidateQueries({ queryKey: keyRestore, exact: true });
    invalidateSpy.mockClear();
    const restoreSpy = vi.spyOn(qc, 'prefetchInfiniteQuery').mockImplementationOnce(async () => {
      qc.getQueryCache().find({ queryKey: keyRestore, exact: true })?.setState({ isInvalidated: false });
      activeOrg = 'other';
    });
    try {
      await prefetchMessengerChannel(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => activeOrg,
          fetchPage: async () => EMPTY_PAGE,
        },
        'ch-org-switch-restore',
      );
    } finally {
      restoreSpy.mockRestore();
    }
    expect(qc.getQueryState(keyRestore)?.status).toBe('success');
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(qc.getQueryState(keyRestore)?.isInvalidated).toBe(false);

    // Case 3: wasInvalidated && !fetchSucceeded restore path with cache epoch bumped mid-flight.
    let epoch = 1;
    const keyEpoch = messengerMessageListQueryKey('ch-epoch-bump');
    qc.setQueryData(keyEpoch, { pages: [EMPTY_PAGE], pageParams: [undefined] });
    await qc.invalidateQueries({ queryKey: keyEpoch, exact: true });
    invalidateSpy.mockClear();
    const epochSpy = vi.spyOn(qc, 'prefetchInfiniteQuery').mockImplementationOnce(async () => {
      qc.getQueryCache().find({ queryKey: keyEpoch, exact: true })?.setState({ isInvalidated: false });
      epoch = 2;
    });
    try {
      await prefetchMessengerChannel(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => epoch,
          fetchPage: async () => EMPTY_PAGE,
        },
        'ch-epoch-bump',
      );
    } finally {
      epochSpy.mockRestore();
    }
    expect(qc.getQueryState(keyEpoch)?.status).toBe('success');
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(qc.getQueryState(keyEpoch)?.isInvalidated).toBe(false);

    // Case 4: invalidatedDuringFetch with cache epoch bumped mid-flight.
    epoch = 1;
    const keyEpochInv = messengerMessageListQueryKey('ch-epoch-bump-inv');
    let resolveEpochInv!: (value: MessengerMessageListResult) => void;
    const epochInvPromise = new Promise<MessengerMessageListResult>((resolve) => {
      resolveEpochInv = resolve;
    });
    const pendingEpochInv = prefetchMessengerChannel(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => epoch,
        fetchPage: () => epochInvPromise,
      },
      'ch-epoch-bump-inv',
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyEpochInv, exact: true });
    epoch = 2;
    qc.setQueryData(keyEpochInv, { pages: [EMPTY_PAGE], pageParams: [undefined] });
    invalidateSpy.mockClear();
    resolveEpochInv(EMPTY_PAGE);
    await pendingEpochInv;
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(qc.getQueryState(keyEpochInv)?.isInvalidated).toBe(false);
  });
});
