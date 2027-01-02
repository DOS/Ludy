// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Tasks hover/focus-intent and idle top-2 `tasks.get` prefetching (#14160).
import { readFileSync } from 'node:fs';
import { createLudyClient } from '@ludy/client';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TASKS_IDLE_WARM_FALLBACK_MS,
  TASKS_IDLE_WARM_TIMEOUT_MS,
  createHoverPrefetchScheduler,
  defaultTaskGetInput,
  normalizeTaskId,
  prefetchTask,
  scheduleIdleTaskWarm,
  selectIdleWarmTaskIds,
} from '../src/lib/tasks-prefetch.ts';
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

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';

function taskQueryKey(id: string) {
  return [['tasks', 'get'], { input: { id }, type: 'query' }] as const;
}

describe('Tasks query-key parity with TaskDetailPage and TaskDetailWorkspace (#14160)', () => {
  it('reuses the exact queryKey shape read by TaskDetailPage and TaskDetailWorkspace', () => {
    const tasksSource = readFileSync(
      new URL('../src/routes/tasks.tsx', import.meta.url),
      'utf8',
    );
    const workspaceSource = readFileSync(
      new URL('../src/components/tasks/task-detail-workspace.tsx', import.meta.url),
      'utf8',
    );
    const orpc = createTanstackQueryUtils(
      createLudyClient({ origin: 'http://localhost:3000', headers: () => ({}) }),
    );

    const detailOptions = orpc.tasks.get.queryOptions({ input: { id: UUID_A } });
    const workspaceKey = orpc.tasks.get.queryKey({ input: { id: UUID_A } });
    const prefetchOptions = orpc.tasks.get.queryOptions({
      input: defaultTaskGetInput(UUID_A.toUpperCase()),
    });

    expect(prefetchOptions.queryKey).toEqual(detailOptions.queryKey);
    expect(prefetchOptions.queryKey).toEqual(workspaceKey);
    expect(tasksSource).toContain('orpc.tasks.get.queryOptions({ input: { id } })');
    expect(workspaceSource).toContain('orpc.tasks.get.queryKey({ input: { id: task.id } })');
    expect(tasksSource).toContain('orpc.tasks.get.queryOptions({ input: defaultTaskGetInput(id) })');
    expect(tasksSource).toContain('onPointerEnter=');
    expect(tasksSource).toContain('onPointerLeave=');
    expect(tasksSource).toContain('onFocus=');
    expect(tasksSource).toContain('onBlur=');
    expect(tasksSource).toContain('scheduleIdleTaskWarm(');
  });
});

describe('normalizeTaskId and selectIdleWarmTaskIds (#14160)', () => {
  it('accepts valid UUIDs normalized to lowercase and rejects blanks or non-UUIDs', () => {
    expect(normalizeTaskId(UUID_A.toUpperCase())).toBe(UUID_A);
    expect(normalizeTaskId(`  ${UUID_B}  `)).toBe(UUID_B);
    expect(normalizeTaskId('sample')).toBeNull();
    expect(normalizeTaskId('task-1')).toBeNull();
    expect(normalizeTaskId('')).toBeNull();
    expect(normalizeTaskId('   ')).toBeNull();
    expect(normalizeTaskId(null)).toBeNull();
  });

  it('caps idle warming at top 2 unique valid tasks in visible order', () => {
    const items = [
      { id: 'not-a-uuid' },
      { id: UUID_A.toUpperCase() },
      { id: UUID_A },
      { id: UUID_B },
      { id: UUID_C },
    ];

    expect(selectIdleWarmTaskIds(items)).toEqual([UUID_A, UUID_B]);
    expect(selectIdleWarmTaskIds(items, 3)).toEqual([UUID_A, UUID_B, UUID_C]);
    expect(selectIdleWarmTaskIds([])).toEqual([]);
    expect(selectIdleWarmTaskIds([{ id: UUID_A }], 0)).toEqual([]);
    expect(selectIdleWarmTaskIds([{ id: UUID_A }], -1)).toEqual([]);
  });
});

describe('createHoverPrefetchScheduler (#14160)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces hover intent, cancels on pointer leave, replaces on sweep, and stops on dispose', () => {
    vi.useFakeTimers();
    const triggered: string[] = [];
    const scheduler = createHoverPrefetchScheduler((id) => triggered.push(id));

    scheduler.schedule(UUID_A);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);

    scheduler.cancel(UUID_A);
    vi.advanceTimersByTime(50);
    expect(triggered).toEqual([]);

    scheduler.schedule(UUID_A);
    vi.advanceTimersByTime(40);
    scheduler.schedule(UUID_B);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(triggered).toEqual([UUID_B]);

    scheduler.schedule(UUID_C);
    scheduler.dispose();
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS * 2);
    expect(triggered).toEqual([UUID_B]);
  });
});

describe('prefetchTask (#14160)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR, empty org, org mismatch, invalid id, hidden tab, and Save-Data', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ task: { id: UUID_A } });

    stubBrowserEnv({ hasWindow: false });
    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv();
    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      'not-a-uuid',
    );

    stubBrowserEnv({ visibilityState: 'hidden' });
    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv({ saveData: true });
    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('normalizes id, enforces staleTime >= 30s, and avoids duplicate fetches within staleTime', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const payload = { task: { id: UUID_A, title: 'Ship prefetch' }, comments: [] };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A.toUpperCase(),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: taskQueryKey(UUID_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(qc.getQueryData(taskQueryKey(UUID_A))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips invalidated entries within staleTime only when ignoreInvalidatedWithinStaleTime is true', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ task: { id: UUID_A } });
    let nowMs = 1_000_000;

    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: taskQueryKey(UUID_A), exact: true });
    const state = qc.getQueryState(taskQueryKey(UUID_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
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
      prefetchTask(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          now: () => nowMs,
          getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn: failingQueryFn }),
        },
        UUID_A,
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(taskQueryKey(UUID_A));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(2);

    // Observer joins an in-flight prefetch before it rejects: retry policy is honored.
    let rejectJoined!: (err: Error) => void;
    let joinedAttempts = 0;
    const joinedQueryFn = vi.fn(() => {
      joinedAttempts += 1;
      if (joinedAttempts === 1) {
        return new Promise<{ task: { id: string; ok: boolean } }>((_resolve, reject) => {
          rejectJoined = reject;
        });
      }
      return Promise.resolve({ task: { id: UUID_B, ok: true } });
    });
    const prefetchPromise = prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn: joinedQueryFn }),
      },
      UUID_B,
    );
    await Promise.resolve();
    const observer = new QueryObserver(qc, {
      queryKey: taskQueryKey(UUID_B),
      queryFn: joinedQueryFn,
      retry: 1,
      retryDelay: 0,
    });
    const unsub = observer.subscribe(() => undefined);
    rejectJoined(new Error('transient'));
    await prefetchPromise;
    expect(joinedAttempts).toBe(2);
    expect(qc.getQueryData(taskQueryKey(UUID_B))).toEqual({ task: { id: UUID_B, ok: true } });
    unsub();
  });

  it('re-applies mid-flight invalidation only in the same org and epoch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = taskQueryKey(UUID_A);
    let resolveFetch!: (value: { task: { id: string } }) => void;
    const queryFn = vi.fn(
      () =>
        new Promise<{ task: { id: string } }>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const pending = prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => 7,
        getQueryOptions: (id) => ({ queryKey: taskQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    resolveFetch({ task: { id: UUID_A } });
    await pending;
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const keyOther = taskQueryKey(UUID_B);
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let activeOrg = 'acme';
    let resolveOther!: (value: { task: { id: string } }) => void;
    const otherPending = prefetchTask(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getEpoch: () => 7,
        getQueryOptions: (id) => ({
          queryKey: taskQueryKey(id),
          queryFn: () =>
            new Promise<{ task: { id: string } }>((resolve) => {
              resolveOther = resolve;
            }),
        }),
      },
      UUID_B,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyOther, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    resolveOther({ task: { id: UUID_B } });
    await otherPending;
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = taskQueryKey(UUID_A);
      qc.setQueryData(key, { task: { id: UUID_A, title: 'Initial' } });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchTask(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: taskQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { task: { id: UUID_A, title: 'Refreshed' } };
            },
          }),
        },
        UUID_A,
      );

      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      const keyCancel = taskQueryKey(UUID_B);
      qc.setQueryData(keyCancel, { task: { id: UUID_B, title: 'Initial B' } });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchTask(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: taskQueryKey(id),
            queryFn: async () => ({ task: { id: UUID_B, title: 'Never' } }),
          }),
        },
        UUID_B,
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);

      // Directly exercise the dataUpdateCount > dataUpdateCountBefore guard and restore branch
      // when prefetchQuery settles with status 'success', isInvalidated false, and unchanged dataUpdateCount.
      onlineManager.setOnline(true);
      const keyNoOp = taskQueryKey(UUID_C);
      qc.setQueryData(keyNoOp, { task: { id: UUID_C, title: 'Initial C' } });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchTask(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: taskQueryKey(id),
              queryFn: async () => ({ task: { id: UUID_C, title: 'Never' } }),
            }),
          },
          UUID_C,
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

describe('scheduleIdleTaskWarm (#14160)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips scheduling when empty, tab is hidden, or Save-Data is enabled', () => {
    const requestIdleCallback = vi.fn(() => 99);
    const onWarm = vi.fn();

    stubBrowserEnv({ windowExtra: { requestIdleCallback } });
    scheduleIdleTaskWarm({ ids: [], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ visibilityState: 'hidden', windowExtra: { requestIdleCallback } });
    scheduleIdleTaskWarm({ ids: [UUID_A], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ saveData: true, windowExtra: { requestIdleCallback } });
    scheduleIdleTaskWarm({ ids: [UUID_A], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();
  });

  it('uses requestIdleCallback when available, caps at 2 tasks, and cancels cleanly', async () => {
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(TASKS_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const handle = scheduleIdleTaskWarm({
      ids: [UUID_A, UUID_B, UUID_C],
      onWarm,
    });
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(onWarm).not.toHaveBeenCalled();

    const idleCb = requestIdleCallback.mock.calls[0]?.[0];
    idleCb?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(onWarm).toHaveBeenCalledTimes(2);
    expect(onWarm.mock.calls.map((c) => c[0])).toEqual([UUID_A, UUID_B]);

    const handle2 = scheduleIdleTaskWarm({ ids: [UUID_A], onWarm });
    handle2.cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(43);
    handle.cancel();
  });

  it('falls back to setTimeout(300) and stops if cancelled, hidden, or Save-Data enables', async () => {
    vi.useFakeTimers();
    stubBrowserEnv();
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const cancelledHandle = scheduleIdleTaskWarm({
      ids: [UUID_A, UUID_B],
      onWarm,
    });
    vi.advanceTimersByTime(TASKS_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const visHandle = scheduleIdleTaskWarm({
      ids: [UUID_A, UUID_B],
      isVisible: () => visible,
      onWarm: async (id) => {
        onWarm(id);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(TASKS_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith(UUID_A);
    visHandle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const sdHandle = scheduleIdleTaskWarm({
      ids: [UUID_A, UUID_B],
      isSaveData: () => saveData,
      onWarm: async (id) => {
        saveDataWarm(id);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(TASKS_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith(UUID_A);
    sdHandle.cancel();
  });
});
