// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Meetings hover/focus-intent and idle top-2 `meetings.get` prefetching (#14148).
import { readFileSync } from 'node:fs';
import { createLudyClient } from '@ludy/client';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MEETINGS_IDLE_WARM_FALLBACK_MS,
  MEETINGS_IDLE_WARM_TIMEOUT_MS,
  createHoverPrefetchScheduler,
  defaultMeetingGetInput,
  normalizeMeetingId,
  prefetchMeeting,
  scheduleIdleMeetingWarm,
  selectIdleWarmMeetingIds,
} from '../src/lib/meetings-prefetch.ts';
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

function meetingQueryKey(meetingId: string) {
  return [['meetings', 'get'], { input: { meetingId }, type: 'query' }] as const;
}

describe('Meetings query-key parity with meeting-detail.tsx (#14148)', () => {
  it('reuses the exact queryKey shape read by MeetingDetailPage', () => {
    const detailSource = readFileSync(
      new URL('../src/routes/meeting-detail.tsx', import.meta.url),
      'utf8',
    );
    const listSource = readFileSync(
      new URL('../src/routes/meetings.tsx', import.meta.url),
      'utf8',
    );
    const orpc = createTanstackQueryUtils(
      createLudyClient({ origin: 'http://localhost:3000', headers: () => ({}) }),
    );

    const detailOptions = orpc.meetings.get.queryOptions({ input: { meetingId: UUID_A } });
    const prefetchOptions = orpc.meetings.get.queryOptions({
      input: defaultMeetingGetInput(UUID_A.toUpperCase()),
    });

    expect(prefetchOptions.queryKey).toEqual(detailOptions.queryKey);
    expect(detailSource).toContain('orpc.meetings.get.queryOptions({');
    expect(detailSource).toContain('input: { meetingId: id }');
    expect(listSource).toContain('orpc.meetings.get.queryOptions({ input: defaultMeetingGetInput(id) })');
    expect(listSource).toContain('onPointerEnter=');
    expect(listSource).toContain('onPointerLeave=');
    expect(listSource).toContain('onFocus=');
    expect(listSource).toContain('onBlur=');
    expect(listSource).toContain('scheduleIdleMeetingWarm(');
  });
});

describe('normalizeMeetingId and selectIdleWarmMeetingIds (#14148)', () => {
  it('accepts valid UUIDs normalized to lowercase and rejects blanks or non-UUIDs', () => {
    expect(normalizeMeetingId(UUID_A.toUpperCase())).toBe(UUID_A);
    expect(normalizeMeetingId(`  ${UUID_B}  `)).toBe(UUID_B);
    expect(normalizeMeetingId('sample')).toBeNull();
    expect(normalizeMeetingId('record')).toBeNull();
    expect(normalizeMeetingId('')).toBeNull();
    expect(normalizeMeetingId('   ')).toBeNull();
    expect(normalizeMeetingId(null)).toBeNull();
  });

  it('caps idle warming at top 2 unique valid meetings in visible order', () => {
    const items = [
      { id: 'not-a-uuid' },
      { id: UUID_A.toUpperCase() },
      { id: UUID_A },
      { id: UUID_B },
      { id: UUID_C },
    ];

    expect(selectIdleWarmMeetingIds(items)).toEqual([UUID_A, UUID_B]);
    expect(selectIdleWarmMeetingIds(items, 3)).toEqual([UUID_A, UUID_B, UUID_C]);
    expect(selectIdleWarmMeetingIds([])).toEqual([]);
    expect(selectIdleWarmMeetingIds([{ id: UUID_A }], 0)).toEqual([]);
    expect(selectIdleWarmMeetingIds([{ id: UUID_A }], -1)).toEqual([]);
  });
});

describe('createHoverPrefetchScheduler (#14148)', () => {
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

describe('prefetchMeeting (#14148)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR, empty org, org mismatch, invalid id, hidden tab, and Save-Data', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: UUID_A });

    stubBrowserEnv({ hasWindow: false });
    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv();
    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      'not-a-uuid',
    );

    stubBrowserEnv({ visibilityState: 'hidden' });
    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv({ saveData: true });
    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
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
    const payload = { id: UUID_A, title: 'Weekly Sync' };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A.toUpperCase(),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: meetingQueryKey(UUID_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(qc.getQueryData(meetingQueryKey(UUID_A))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips invalidated entries within staleTime only when ignoreInvalidatedWithinStaleTime is true', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ id: UUID_A });
    let nowMs = 1_000_000;

    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: meetingQueryKey(UUID_A), exact: true });
    const state = qc.getQueryState(meetingQueryKey(UUID_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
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
      prefetchMeeting(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          now: () => nowMs,
          getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn: failingQueryFn }),
        },
        UUID_A,
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(meetingQueryKey(UUID_A));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn: failingQueryFn }),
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
        return new Promise<{ id: string; ok: boolean }>((_resolve, reject) => {
          rejectJoined = reject;
        });
      }
      return Promise.resolve({ id: UUID_B, ok: true });
    });
    const prefetchPromise = prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn: joinedQueryFn }),
      },
      UUID_B,
    );
    await Promise.resolve();
    const observer = new QueryObserver(qc, {
      queryKey: meetingQueryKey(UUID_B),
      queryFn: joinedQueryFn,
      retry: 1,
      retryDelay: 0,
    });
    const unsub = observer.subscribe(() => undefined);
    rejectJoined(new Error('transient'));
    await prefetchPromise;
    expect(joinedAttempts).toBe(2);
    expect(qc.getQueryData(meetingQueryKey(UUID_B))).toEqual({ id: UUID_B, ok: true });
    unsub();
  });

  it('re-applies mid-flight invalidation only in the same org and epoch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = meetingQueryKey(UUID_A);
    let resolveFetch!: (value: { id: string }) => void;
    const queryFn = vi.fn(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const pending = prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => 7,
        getQueryOptions: (id) => ({ queryKey: meetingQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    resolveFetch({ id: UUID_A });
    await pending;
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const keyOther = meetingQueryKey(UUID_B);
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let activeOrg = 'acme';
    let resolveOther!: (value: { id: string }) => void;
    const otherPending = prefetchMeeting(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getEpoch: () => 7,
        getQueryOptions: (id) => ({
          queryKey: meetingQueryKey(id),
          queryFn: () =>
            new Promise<{ id: string }>((resolve) => {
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
    resolveOther({ id: UUID_B });
    await otherPending;
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = meetingQueryKey(UUID_A);
      qc.setQueryData(key, { id: UUID_A, title: 'Initial' });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchMeeting(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: meetingQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { id: UUID_A, title: 'Refreshed' };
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

      const keyCancel = meetingQueryKey(UUID_B);
      qc.setQueryData(keyCancel, { id: UUID_B, title: 'Initial B' });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchMeeting(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: meetingQueryKey(id),
            queryFn: async () => ({ id: UUID_B, title: 'Never' }),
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
      const keyNoOp = meetingQueryKey(UUID_C);
      qc.setQueryData(keyNoOp, { id: UUID_C, title: 'Initial C' });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchMeeting(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: meetingQueryKey(id),
              queryFn: async () => ({ id: UUID_C, title: 'Never' }),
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

describe('scheduleIdleMeetingWarm (#14148)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips scheduling when empty, tab is hidden, or Save-Data is enabled', () => {
    const requestIdleCallback = vi.fn(() => 99);
    const onWarm = vi.fn();

    stubBrowserEnv({ windowExtra: { requestIdleCallback } });
    scheduleIdleMeetingWarm({ ids: [], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ visibilityState: 'hidden', windowExtra: { requestIdleCallback } });
    scheduleIdleMeetingWarm({ ids: [UUID_A], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ saveData: true, windowExtra: { requestIdleCallback } });
    scheduleIdleMeetingWarm({ ids: [UUID_A], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();
  });

  it('uses requestIdleCallback when available, caps at 2 meetings, and cancels cleanly', async () => {
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(MEETINGS_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const handle = scheduleIdleMeetingWarm({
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

    const handle2 = scheduleIdleMeetingWarm({ ids: [UUID_A], onWarm });
    handle2.cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(43);
    handle.cancel();
  });

  it('falls back to setTimeout(300) and stops if cancelled, hidden, or Save-Data enables', async () => {
    vi.useFakeTimers();
    stubBrowserEnv();
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const cancelledHandle = scheduleIdleMeetingWarm({
      ids: [UUID_A, UUID_B],
      onWarm,
    });
    vi.advanceTimersByTime(MEETINGS_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const visHandle = scheduleIdleMeetingWarm({
      ids: [UUID_A, UUID_B],
      isVisible: () => visible,
      onWarm: async (id) => {
        onWarm(id);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(MEETINGS_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith(UUID_A);
    visHandle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const sdHandle = scheduleIdleMeetingWarm({
      ids: [UUID_A, UUID_B],
      isSaveData: () => saveData,
      onWarm: async (id) => {
        saveDataWarm(id);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(MEETINGS_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith(UUID_A);
    sdHandle.cancel();
  });
});
