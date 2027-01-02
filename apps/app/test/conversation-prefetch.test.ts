// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Social Inbox hover-intent conversation prefetch and idle warming (#14123).
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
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
    onlineManager.setOnline(true);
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

  it('skips error entries until staleTime elapses', async () => {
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

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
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

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = conversationQueryKey('conv-offline-1');
      qc.setQueryData(key, { id: 'conv-offline-1', status: 'open' });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchSocialConversation(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: conversationQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { id, status: 'refreshed' };
            },
          }),
        },
        'conv-offline-1',
      );

      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      const keyCancel = conversationQueryKey('conv-offline-cancel');
      qc.setQueryData(keyCancel, { id: 'conv-offline-cancel', status: 'open' });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchSocialConversation(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: conversationQueryKey(id),
            queryFn: async () => ({ id, status: 'never' }),
          }),
        },
        'conv-offline-cancel',
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);

      // Directly exercise the dataUpdateCount > dataUpdateCountBefore guard and restore branch
      // when prefetchQuery settles with status 'success', isInvalidated false, and unchanged dataUpdateCount.
      onlineManager.setOnline(true);
      const keyNoOp = conversationQueryKey('conv-offline-noop');
      qc.setQueryData(keyNoOp, { id: 'conv-offline-noop', status: 'open' });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchSocialConversation(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: conversationQueryKey(id),
              queryFn: async () => ({ id, status: 'never' }),
            }),
          },
          'conv-offline-noop',
        );
      } finally {
        prefetchSpy.mockRestore();
      }
      expect(qc.getQueryState(keyNoOp)?.status).toBe('success');
      expect(qc.getQueryState(keyNoOp)?.dataUpdateCount).toBe(dataUpdateCountBefore);
      expect(qc.getQueryState(keyNoOp)?.isInvalidated).toBe(true);

      // Default revert cancel (revert: true) with an active observer must preserve isInvalidated
      // without triggering an extra active refetch.
      onlineManager.setOnline(true);
      const keyRevert = conversationQueryKey('conv-offline-revert');
      qc.setQueryData(keyRevert, { id: 'conv-offline-revert', status: 'open' });
      await qc.invalidateQueries({ queryKey: keyRevert, exact: true });
      let revertFetchCalls = 0;
      let resolveRevert: ((value: { id: string; status: string }) => void) | undefined;
      const revertPending = prefetchSocialConversation(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: conversationQueryKey(id),
            queryFn: () => {
              revertFetchCalls += 1;
              return new Promise<{ id: string; status: string }>((resolve) => {
                resolveRevert = resolve;
              });
            },
          }),
        },
        'conv-offline-revert',
      );
      expect(qc.getQueryState(keyRevert)?.fetchStatus).toBe('fetching');
      const observerQueryFn = vi.fn(async () => ({ id: 'conv-offline-revert', status: 'observer' }));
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
        resolveRevert?.({ id: 'conv-offline-revert', status: 'cancelled' });
        unsubObserver();
      }
    } finally {
      onlineManager.setOnline(true);
      qc.unmount();
    }
  });
});
