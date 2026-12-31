// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Messenger hover-intent channel prefetch and idle top-channel warming (#14116).
import { QueryClient } from '@tanstack/react-query';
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR when window is undefined', async () => {
    stubBrowserEnv({ hasWindow: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchInfiniteQuery');
    const fetchPage = vi.fn().mockResolvedValue(EMPTY_PAGE);

    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', currentOrg: 'acme', fetchPage },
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
      { queryClient: qc, orgSlug: '', currentOrg: '', fetchPage },
      'ch-1',
    );
    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', currentOrg: 'other', fetchPage },
      'ch-1',
    );
    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', currentOrg: null, fetchPage },
      'ch-1',
    );
    await prefetchMessengerChannel(
      { queryClient: qc, orgSlug: 'acme', currentOrg: 'acme', fetchPage },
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
      { queryClient: qc, orgSlug: 'acme', currentOrg: 'acme', fetchPage },
      'ch-1',
    );

    stubBrowserEnv({ hasWindow: true, saveData: false });
    await prefetchMessengerChannel(
      {
        queryClient: qc,
        orgSlug: 'acme',
        currentOrg: 'acme',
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
      { queryClient: qc, orgSlug: 'acme', currentOrg: 'acme', fetchPage, staleTime: 5_000 },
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
      { queryClient: qc, orgSlug: 'acme', currentOrg: 'acme', fetchPage, staleTime: 120_000 },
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
      { queryClient: qc, orgSlug: 'acme', currentOrg: 'acme', fetchPage },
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
        currentOrg: 'acme',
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
        currentOrg: 'acme',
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
        currentOrg: 'acme',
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
          currentOrg: 'acme',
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
          currentOrg: 'acme',
          fetchPage: async () => EMPTY_PAGE,
        },
        'ch-2',
      ),
    ).resolves.toBeUndefined();
  });
});
