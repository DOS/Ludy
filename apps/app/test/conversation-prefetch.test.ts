// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Social Inbox hover-intent conversation prefetch and idle warming (#14123).
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHoverPrefetchScheduler,
  prefetchSocialConversation,
  selectIdleWarmConversationIds,
} from '../src/lib/conversation-prefetch.ts';
import {
  ROUTE_PREFETCH_DELAY_MS,
  ROUTE_PREFETCH_MIN_STALE_TIME_MS,
} from '../src/lib/route-prefetch.ts';

function stubBrowserEnv(
  options: { hasWindow?: boolean; saveData?: boolean; visibilityState?: 'visible' | 'hidden' } = {},
) {
  const { hasWindow = true, saveData = false, visibilityState = 'visible' } = options;
  vi.stubGlobal('window', hasWindow ? {} : undefined);
  vi.stubGlobal('navigator', { connection: { saveData } });
  vi.stubGlobal('document', { visibilityState });
}

function conversationQueryKey(conversationId: string) {
  return [['conversations', 'get'], { input: { conversationId }, type: 'query' }] as const;
}

describe('selectIdleWarmConversationIds (#14123)', () => {
  it('excludes active conversation, prioritizes unread, preserves order, and caps at 2', () => {
    const items = [
      { id: 'active', unread: true },
      { id: 'read-1', unread: false },
      { id: 'unread-1', unread: true },
      { id: 'read-2', unread: null },
      { id: 'unread-2', unread: true },
      { id: 'unread-3', unread: true },
    ];

    expect(selectIdleWarmConversationIds(items, 'active')).toEqual(['unread-1', 'unread-2']);
    expect(selectIdleWarmConversationIds(items, 'active', 4)).toEqual([
      'unread-1',
      'unread-2',
      'unread-3',
      'read-1',
    ]);
  });

  it('fills remaining slots with read conversations in original list order', () => {
    const items = [
      { id: 'active', unread: false },
      { id: 'read-1', unread: false },
      { id: 'unread-1', unread: true },
      { id: 'read-2' },
    ];

    expect(selectIdleWarmConversationIds(items, 'active', 2)).toEqual(['unread-1', 'read-1']);
  });

  it('deduplicates ids and ignores blank ids or non-positive maxCount', () => {
    const items = [
      { id: '', unread: true },
      { id: '   ', unread: true },
      { id: 'conv-a', unread: true },
      { id: 'conv-a', unread: false },
      { id: 'conv-b', unread: false },
    ];

    expect(selectIdleWarmConversationIds(items, null, 2)).toEqual(['conv-a', 'conv-b']);
    expect(selectIdleWarmConversationIds(items, null, 0)).toEqual([]);
    expect(selectIdleWarmConversationIds(items, null, -1)).toEqual([]);
  });
});

describe('createHoverPrefetchScheduler re-export (#14123)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces by ROUTE_PREFETCH_DELAY_MS and cancels cleanly on leave or dispose', () => {
    vi.useFakeTimers();
    const onTrigger = vi.fn();
    const scheduler = createHoverPrefetchScheduler(onTrigger);

    scheduler.schedule('conv-1');
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(onTrigger).not.toHaveBeenCalled();

    scheduler.cancel('conv-other');
    vi.advanceTimersByTime(1);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith('conv-1');

    scheduler.schedule('conv-2');
    scheduler.cancel('conv-2');
    vi.advanceTimersByTime(200);
    expect(onTrigger).toHaveBeenCalledTimes(1);

    scheduler.schedule('conv-3');
    scheduler.dispose();
    vi.advanceTimersByTime(200);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });
});

describe('prefetchSocialConversation (#14123)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR when window is undefined', async () => {
    stubBrowserEnv({ hasWindow: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: 'conv-1' });

    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      'conv-1',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when orgSlug is empty, current org mismatches, or conversationId is blank', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: 'conv-1' });

    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      'conv-1',
    );
    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      'conv-1',
    );
    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      'conv-1',
    );
    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      '   ',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when tab is hidden via document.visibilityState or injected isVisible guard', async () => {
    stubBrowserEnv({ visibilityState: 'hidden' });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: 'conv-1' });

    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      'conv-1',
    );

    stubBrowserEnv({ visibilityState: 'visible' });
    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
        isVisible: () => false,
      },
      'conv-1',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when Save-Data is enabled via navigator.connection or injected guard', async () => {
    stubBrowserEnv({ saveData: true });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: 'conv-1' });

    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      'conv-1',
    );

    stubBrowserEnv({ saveData: false });
    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
        isSaveData: () => true,
      },
      'conv-1',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('uses exact queryKey, enforces retry: false and staleTime >= 30s, and skips fresh cache hits', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const payload = { id: 'conv-1', messages: [] };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      'conv-1',
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: conversationQueryKey('conv-1'),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: false,
      }),
    );
    expect(qc.getQueryData(conversationQueryKey('conv-1'))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      'conv-1',
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips when the query is already fetching', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const key = conversationQueryKey('conv-inflight');
    let release!: (value: { id: string }) => void;
    const inFlight = qc.fetchQuery({
      queryKey: key,
      queryFn: () =>
        new Promise<{ id: string }>((resolve) => {
          release = resolve;
        }),
    });

    expect(qc.getQueryState(key)?.fetchStatus).toBe('fetching');
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: 'conv-inflight' });

    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn }),
      },
      'conv-inflight',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();

    release({ id: 'conv-inflight' });
    await inFlight;
  });

  it('re-invalidates if an SSE invalidation arrives while prefetch is in flight on the same org', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = conversationQueryKey('conv-sse');
    let release!: (value: { id: string }) => void;
    const promise = new Promise<{ id: string }>((resolve) => {
      release = resolve;
    });

    const prefetchDone = prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn: () => promise }),
      },
      'conv-sse',
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    release({ id: 'conv-sse' });
    await prefetchDone;

    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('does not re-invalidate when org switches mid-flight', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = conversationQueryKey('conv-switch');
    let activeOrg = 'acme';
    let release!: (value: { id: string }) => void;
    const promise = new Promise<{ id: string }>((resolve) => {
      release = resolve;
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const prefetchDone = prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn: () => promise }),
      },
      'conv-switch',
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    release({ id: 'conv-switch' });
    await prefetchDone;

    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('skips fresh error entries until staleTime elapses or invalidated', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const failingQueryFn = vi.fn().mockRejectedValue(new Error('403 Forbidden'));
    let nowMs = 1_000_000;

    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn: failingQueryFn }),
      },
      'conv-403',
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(conversationQueryKey('conv-403'));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn: failingQueryFn }),
      },
      'conv-403',
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: conversationQueryKey('conv-403'), exact: true });
    await prefetchSocialConversation(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn: failingQueryFn }),
      },
      'conv-403',
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(2);
  });

  it('silently swallows queryFn and prefetchQuery errors without retrying', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 0 } } });
    const failingQueryFn = vi.fn().mockRejectedValue(new Error('403 Forbidden'));

    await expect(
      prefetchSocialConversation(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: (id) => ({ queryKey: conversationQueryKey(id), queryFn: failingQueryFn }),
        },
        'conv-err-1',
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    vi.spyOn(qc, 'prefetchQuery').mockRejectedValueOnce(new Error('network boom'));
    await expect(
      prefetchSocialConversation(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: (id) => ({
            queryKey: conversationQueryKey(id),
            queryFn: async () => ({ id }),
          }),
        },
        'conv-err-2',
      ),
    ).resolves.toBeUndefined();
  });
});
