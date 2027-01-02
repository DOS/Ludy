// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Notes hover-intent note prefetch and idle warming (#14125).
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NOTES_IDLE_WARM_FALLBACK_MS,
  NOTES_IDLE_WARM_TIMEOUT_MS,
  createHoverPrefetchScheduler,
  extractNoteIdFromRowHref,
  prefetchNote,
  scheduleIdleNoteWarm,
  selectIdleWarmNoteIds,
} from '../src/lib/notes-prefetch.ts';
import {
  ROUTE_PREFETCH_DELAY_MS,
  ROUTE_PREFETCH_MIN_STALE_TIME_MS,
} from '../src/lib/route-prefetch.ts';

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

function noteQueryKey(noteId: string) {
  return [['notes', 'get'], { input: { noteId }, type: 'query' }] as const;
}

describe('selectIdleWarmNoteIds (#14125)', () => {
  it('excludes active note, prioritizes pinned, preserves order, and caps at 2', () => {
    const items = [
      { id: 'active', pinned: true },
      { id: 'recent-1', pinned: false },
      { id: 'pinned-1', pinned: true },
      { id: 'recent-2', pinned: null },
      { id: 'pinned-2', pinned: true },
      { id: 'pinned-3', pinned: true },
    ];

    expect(selectIdleWarmNoteIds(items, 'active')).toEqual(['pinned-1', 'pinned-2']);
    expect(selectIdleWarmNoteIds(items, 'active', 4)).toEqual([
      'pinned-1',
      'pinned-2',
      'pinned-3',
      'recent-1',
    ]);
  });

  it('fills remaining slots with unpinned notes in original list order', () => {
    const items = [
      { id: 'active', pinned: false },
      { id: 'recent-1', pinned: false },
      { id: 'pinned-1', pinned: true },
      { id: 'recent-2' },
    ];

    expect(selectIdleWarmNoteIds(items, 'active', 2)).toEqual(['pinned-1', 'recent-1']);
  });

  it('deduplicates ids and ignores blank ids or non-positive maxCount', () => {
    const items = [
      { id: '', pinned: true },
      { id: '   ', pinned: true },
      { id: 'note-a', pinned: true },
      { id: 'note-a', pinned: false },
      { id: 'note-b', pinned: false },
    ];

    expect(selectIdleWarmNoteIds(items, null, 2)).toEqual(['note-a', 'note-b']);
    expect(selectIdleWarmNoteIds(items, null, 0)).toEqual([]);
    expect(selectIdleWarmNoteIds(items, null, -1)).toEqual([]);
  });
});

describe('extractNoteIdFromRowHref (#14125)', () => {
  it('extracts note query parameter from relative and absolute hrefs', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(extractNoteIdFromRowHref(`/acme/notes?list=mine&note=${id}`)).toBe(id);
    expect(extractNoteIdFromRowHref(`https://app.ludy.vn/acme/notes?note=${id}&tag=ops`)).toBe(id);
    expect(extractNoteIdFromRowHref('/acme/notes?list=mine')).toBeNull();
    expect(extractNoteIdFromRowHref('/acme/notes?note=%20%20')).toBeNull();
    expect(extractNoteIdFromRowHref(null)).toBeNull();
    expect(extractNoteIdFromRowHref('')).toBeNull();
  });
});

describe('createHoverPrefetchScheduler re-export (#14125)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces by ROUTE_PREFETCH_DELAY_MS and cancels cleanly on leave or dispose', () => {
    vi.useFakeTimers();
    const onTrigger = vi.fn();
    const scheduler = createHoverPrefetchScheduler(onTrigger);

    scheduler.schedule('note-1');
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(onTrigger).not.toHaveBeenCalled();

    scheduler.cancel('note-other');
    vi.advanceTimersByTime(1);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith('note-1');

    scheduler.schedule('note-2');
    scheduler.cancel('note-2');
    vi.advanceTimersByTime(200);
    expect(onTrigger).toHaveBeenCalledTimes(1);

    scheduler.schedule('note-3');
    scheduler.dispose();
    vi.advanceTimersByTime(200);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });
});

describe('prefetchNote (#14125)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR when window is undefined', async () => {
    stubBrowserEnv({ hasWindow: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: 'note-1' });

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-1',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when orgSlug is empty, current org mismatches, or noteId is blank', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: 'note-1' });

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-1',
    );
    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-1',
    );
    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-1',
    );
    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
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
    const queryFn = vi.fn().mockResolvedValue({ id: 'note-1' });

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-1',
    );

    stubBrowserEnv({ visibilityState: 'visible' });
    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
        isVisible: () => false,
      },
      'note-1',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when Save-Data is enabled via navigator.connection or injected guard', async () => {
    stubBrowserEnv({ saveData: true });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: 'note-1' });

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-1',
    );

    stubBrowserEnv({ saveData: false });
    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
        isSaveData: () => true,
      },
      'note-1',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('uses exact queryKey, enforces retry: false and staleTime >= 30s, and skips fresh cache hits', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const payload = { id: 'note-1', body: 'hello' };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-1',
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: noteQueryKey('note-1'),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(qc.getQueryData(noteQueryKey('note-1'))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-1',
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips invalidated entries within staleTime only when ignoreInvalidatedWithinStaleTime is true', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ id: 'note-inv-idle', body: 'cached' });
    let nowMs = 1_000_000;

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-inv-idle',
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: noteQueryKey('note-inv-idle'), exact: true });
    const state = qc.getQueryState(noteQueryKey('note-inv-idle'));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-inv-idle',
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-inv-idle',
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('retries once when an observer joins an in-flight prefetch before a transient failure', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
    });
    const key = noteQueryKey('note-join');
    let rejectFirst!: (err: Error) => void;
    const queryFn = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ id: string }>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce({ id: 'note-join' });

    const prefetchDone = prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-join',
    );

    await Promise.resolve();
    const observer = new QueryObserver(qc, { queryKey: key, queryFn });
    const unsubscribe = observer.subscribe(() => undefined);
    rejectFirst(new Error('transient blip'));
    await prefetchDone;
    unsubscribe();

    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(key)).toEqual({ id: 'note-join' });
  });

  it('skips when the query is already fetching', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const key = noteQueryKey('note-inflight');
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
    const queryFn = vi.fn().mockResolvedValue({ id: 'note-inflight' });

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn }),
      },
      'note-inflight',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();

    release({ id: 'note-inflight' });
    await inFlight;
  });

  it('re-invalidates if an invalidation arrives while prefetch is in flight on the same org', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = noteQueryKey('note-inv');
    let release!: (value: { id: string }) => void;
    const promise = new Promise<{ id: string }>((resolve) => {
      release = resolve;
    });

    const prefetchDone = prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn: () => promise }),
      },
      'note-inv',
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    release({ id: 'note-inv' });
    await prefetchDone;

    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('does not re-invalidate when org switches mid-flight', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = noteQueryKey('note-switch');
    let activeOrg = 'acme';
    let release!: (value: { id: string }) => void;
    const promise = new Promise<{ id: string }>((resolve) => {
      release = resolve;
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const prefetchDone = prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn: () => promise }),
      },
      'note-switch',
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    release({ id: 'note-switch' });
    await prefetchDone;

    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('does not re-invalidate when cache epoch changes mid-flight', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = noteQueryKey('note-epoch');
    let epoch = 1;
    let release!: (value: { id: string }) => void;
    const promise = new Promise<{ id: string }>((resolve) => {
      release = resolve;
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const prefetchDone = prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => epoch,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn: () => promise }),
      },
      'note-epoch',
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    invalidateSpy.mockClear();
    epoch = 2;
    release({ id: 'note-epoch' });
    await prefetchDone;

    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('skips error entries until staleTime elapses and does not force active refetch on failed retry', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const failingQueryFn = vi.fn().mockRejectedValue(new Error('403 Forbidden'));
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let nowMs = 1_000_000;

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn: failingQueryFn }),
      },
      'note-403',
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(noteQueryKey('note-403'));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn: failingQueryFn }),
      },
      'note-403',
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchNote(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn: failingQueryFn }),
      },
      'note-403',
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('silently swallows queryFn and prefetchQuery errors without retrying', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 0 } } });
    const failingQueryFn = vi.fn().mockRejectedValue(new Error('403 Forbidden'));

    await expect(
      prefetchNote(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: (id) => ({ queryKey: noteQueryKey(id), queryFn: failingQueryFn }),
        },
        'note-err-1',
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    vi.spyOn(qc, 'prefetchQuery').mockRejectedValueOnce(new Error('network boom'));
    await expect(
      prefetchNote(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: (id) => ({
            queryKey: noteQueryKey(id),
            queryFn: async () => ({ id }),
          }),
        },
        'note-err-2',
      ),
    ).resolves.toBeUndefined();
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = noteQueryKey('note-offline-1');
      qc.setQueryData(key, { id: 'note-offline-1', title: 'Initial' });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchNote(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: noteQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { id, title: 'Refreshed' };
            },
          }),
        },
        'note-offline-1',
      );

      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      const keyCancel = noteQueryKey('note-offline-cancel');
      qc.setQueryData(keyCancel, { id: 'note-offline-cancel', title: 'Initial B' });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchNote(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: noteQueryKey(id),
            queryFn: async () => ({ id, title: 'Never' }),
          }),
        },
        'note-offline-cancel',
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);

      // Directly exercise the dataUpdateCount > dataUpdateCountBefore guard and restore branch
      // when prefetchQuery settles with status 'success', isInvalidated false, and unchanged dataUpdateCount.
      onlineManager.setOnline(true);
      const keyNoOp = noteQueryKey('note-offline-noop');
      qc.setQueryData(keyNoOp, { id: 'note-offline-noop', title: 'Initial C' });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchNote(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: noteQueryKey(id),
              queryFn: async () => ({ id, title: 'Never' }),
            }),
          },
          'note-offline-noop',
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

describe('scheduleIdleNoteWarm (#14125)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses requestIdleCallback when available, caps at 2 notes, and cancels cleanly', async () => {
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(NOTES_IDLE_WARM_TIMEOUT_MS);
      return 42;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const handle = scheduleIdleNoteWarm({
      noteIds: ['n1', 'n2', 'n3'],
      onWarm,
    });
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(onWarm).not.toHaveBeenCalled();

    const idleCb = requestIdleCallback.mock.calls[0]?.[0];
    expect(idleCb).toBeTypeOf('function');
    idleCb?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(onWarm).toHaveBeenCalledTimes(2);
    expect(onWarm.mock.calls.map((c) => c[0])).toEqual(['n1', 'n2']);

    const handle2 = scheduleIdleNoteWarm({
      noteIds: ['n1'],
      onWarm,
    });
    handle2.cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(42);
    handle.cancel();
  });

  it('falls back to setTimeout(300) and stops when cancelled, hidden, or Save-Data enables', async () => {
    vi.useFakeTimers();
    stubBrowserEnv();
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const cancelledHandle = scheduleIdleNoteWarm({
      noteIds: ['n1', 'n2'],
      onWarm,
    });
    vi.advanceTimersByTime(NOTES_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const handle = scheduleIdleNoteWarm({
      noteIds: ['n1', 'n2'],
      isVisible: () => visible,
      onWarm: async (id) => {
        onWarm(id);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(NOTES_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith('n1');
    handle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const saveDataHandle = scheduleIdleNoteWarm({
      noteIds: ['n1', 'n2'],
      isSaveData: () => saveData,
      onWarm: async (id) => {
        saveDataWarm(id);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(NOTES_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith('n1');
    saveDataHandle.cancel();
  });
});
