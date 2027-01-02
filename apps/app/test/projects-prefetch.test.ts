// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Projects idle `projects.board` prefetch warming (#14127).
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECTS_IDLE_WARM_FALLBACK_MS,
  PROJECTS_IDLE_WARM_TIMEOUT_MS,
  defaultProjectBoardInput,
  normalizeProjectId,
  prefetchProject,
  scheduleIdleProjectWarm,
  selectIdleWarmProjectIds,
} from '../src/lib/projects-prefetch.ts';
import { ROUTE_PREFETCH_MIN_STALE_TIME_MS } from '../src/lib/route-prefetch.ts';

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: new QC(),
    errorMessage: String,
    getCurrentOrg: () => 'acme',
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: 'acme', id: '11111111-1111-4111-8111-111111111111' }),
  useNavigate: () => () => Promise.resolve(),
  useSearch: () => ({}),
}));

const { buildProjectBoardInput } = await import('../src/routes/projects.tsx');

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

function projectBoardQueryKey(projectId: string) {
  return [['projects', 'board'], { input: defaultProjectBoardInput(projectId), type: 'query' }] as const;
}

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';

describe('defaultProjectBoardInput (#14127)', () => {
  it('matches ProjectDetailPage default buildProjectBoardInput with lowercase projectId', () => {
    const defaultDetailInput = buildProjectBoardInput({
      projectId: UUID_A,
      positionId: '',
      includeCancelled: false,
      cycleFilter: { mode: 'all' },
      filters: { v: 1, all: [] },
      sort: null,
    });

    expect(defaultProjectBoardInput(UUID_A.toUpperCase())).toEqual(defaultDetailInput);
  });
});

describe('normalizeProjectId (#14127)', () => {
  it('accepts valid UUIDs normalized to lowercase and rejects blanks or non-UUIDs', () => {
    expect(normalizeProjectId(UUID_A.toUpperCase())).toBe(UUID_A);
    expect(normalizeProjectId(`  ${UUID_B}  `)).toBe(UUID_B);
    expect(normalizeProjectId('new')).toBeNull();
    expect(normalizeProjectId('not-a-uuid')).toBeNull();
    expect(normalizeProjectId('')).toBeNull();
    expect(normalizeProjectId('   ')).toBeNull();
    expect(normalizeProjectId(null)).toBeNull();
  });
});

describe('selectIdleWarmProjectIds (#14127)', () => {
  it('selects only active projects in list order, deduplicates case-insensitively, and caps at 2', () => {
    const items = [
      { id: 'done-1', status: 'done' },
      { id: 'hold-1', status: 'on_hold' },
      { id: UUID_A.toUpperCase(), status: 'active' },
      { id: 'archived-1', status: 'archived' },
      { id: UUID_A, status: 'active' },
      { id: UUID_B, status: 'active' },
      { id: UUID_C, status: 'active' },
    ];

    expect(selectIdleWarmProjectIds(items)).toEqual([UUID_A, UUID_B]);
    expect(selectIdleWarmProjectIds(items, 3)).toEqual([UUID_A, UUID_B, UUID_C]);
  });

  it('returns empty array when no active projects, blank ids, or non-positive maxCount', () => {
    expect(
      selectIdleWarmProjectIds([
        { id: UUID_A, status: 'on_hold' },
        { id: UUID_B, status: 'done' },
        { id: UUID_C, status: 'archived' },
        { id: '   ', status: 'active' },
      ]),
    ).toEqual([]);
    expect(selectIdleWarmProjectIds([{ id: UUID_A, status: 'active' }], 0)).toEqual([]);
    expect(selectIdleWarmProjectIds([{ id: UUID_A, status: 'active' }], -1)).toEqual([]);
  });
});

describe('prefetchProject (#14127)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR when window is undefined', async () => {
    stubBrowserEnv({ hasWindow: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ project: { id: UUID_A } });

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when orgSlug is empty, current org mismatches, or projectId is blank', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ project: { id: UUID_A } });

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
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
    const queryFn = vi.fn().mockResolvedValue({ project: { id: UUID_A } });

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv({ visibilityState: 'visible' });
    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
        isVisible: () => false,
      },
      UUID_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when Save-Data is enabled via navigator.connection or injected guard', async () => {
    stubBrowserEnv({ saveData: true });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ project: { id: UUID_A } });

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv({ saveData: false });
    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
        isSaveData: () => true,
      },
      UUID_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('normalizes id to lowercase, enforces staleTime >= 30s and observer-aware retry, and skips fresh cache hits', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const payload = { project: { id: UUID_A, name: 'Alpha' } };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A.toUpperCase(),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: projectBoardQueryKey(UUID_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(qc.getQueryData(projectBoardQueryKey(UUID_A))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips invalidated entries within staleTime only when ignoreInvalidatedWithinStaleTime is true', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ project: { id: UUID_A, name: 'Cached' } });
    let nowMs = 1_000_000;

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: projectBoardQueryKey(UUID_A), exact: true });
    const state = qc.getQueryState(projectBoardQueryKey(UUID_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('retries once when an observer joins an in-flight prefetch before a transient failure', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
    });
    const key = projectBoardQueryKey(UUID_A);
    let rejectFirst!: (err: Error) => void;
    const queryFn = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ project: { id: string } }>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce({ project: { id: UUID_A } });

    const prefetchDone = prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    await Promise.resolve();
    const observer = new QueryObserver(qc, { queryKey: key, queryFn });
    const unsubscribe = observer.subscribe(() => undefined);
    rejectFirst(new Error('transient blip'));
    await prefetchDone;
    unsubscribe();

    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(key)).toEqual({ project: { id: UUID_A } });
  });

  it('skips when the query is already fetching', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const key = projectBoardQueryKey(UUID_A);
    let release!: (value: { project: { id: string } }) => void;
    const inFlight = qc.fetchQuery({
      queryKey: key,
      queryFn: () =>
        new Promise<{ project: { id: string } }>((resolve) => {
          release = resolve;
        }),
    });

    expect(qc.getQueryState(key)?.fetchStatus).toBe('fetching');
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ project: { id: UUID_A } });

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();

    release({ project: { id: UUID_A } });
    await inFlight;
  });

  it('re-invalidates if an invalidation arrives while prefetch is in flight on the same org', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = projectBoardQueryKey(UUID_A);
    let release!: (value: { project: { id: string } }) => void;
    const promise = new Promise<{ project: { id: string } }>((resolve) => {
      release = resolve;
    });

    const prefetchDone = prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn: () => promise }),
      },
      UUID_A,
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    release({ project: { id: UUID_A } });
    await prefetchDone;

    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('does not re-invalidate when org switches or cache epoch changes mid-flight', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keyOrg = projectBoardQueryKey(UUID_A);
    let activeOrg = 'acme';
    let releaseOrg!: (value: { project: { id: string } }) => void;
    const orgPromise = new Promise<{ project: { id: string } }>((resolve) => {
      releaseOrg = resolve;
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const orgPrefetchDone = prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn: () => orgPromise }),
      },
      UUID_A,
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyOrg, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    releaseOrg({ project: { id: UUID_A } });
    await orgPrefetchDone;
    expect(invalidateSpy).not.toHaveBeenCalled();

    const keyEpoch = projectBoardQueryKey(UUID_B);
    let epoch = 1;
    let releaseEpoch!: (value: { project: { id: string } }) => void;
    const epochPromise = new Promise<{ project: { id: string } }>((resolve) => {
      releaseEpoch = resolve;
    });

    const epochPrefetchDone = prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => epoch,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn: () => epochPromise }),
      },
      UUID_B,
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyEpoch, exact: true });
    invalidateSpy.mockClear();
    epoch = 2;
    releaseEpoch({ project: { id: UUID_B } });
    await epochPrefetchDone;
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('skips error entries until staleTime elapses and does not force active refetch on failed retry', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const failingQueryFn = vi.fn().mockRejectedValue(new Error('403 Forbidden'));
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let nowMs = 1_000_000;

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(projectBoardQueryKey(UUID_A));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchProject(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('silently swallows queryFn and prefetchQuery errors without retrying', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 0 } } });
    const failingQueryFn = vi.fn().mockRejectedValue(new Error('403 Forbidden'));

    await expect(
      prefetchProject(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: (id) => ({ queryKey: projectBoardQueryKey(id), queryFn: failingQueryFn }),
        },
        UUID_A,
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    vi.spyOn(qc, 'prefetchQuery').mockRejectedValueOnce(new Error('network boom'));
    await expect(
      prefetchProject(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: (id) => ({
            queryKey: projectBoardQueryKey(id),
            queryFn: async () => ({ project: { id } }),
          }),
        },
        UUID_B,
      ),
    ).resolves.toBeUndefined();
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = projectBoardQueryKey(UUID_A);
      qc.setQueryData(key, { project: { id: UUID_A, name: 'Initial' } });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchProject(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: projectBoardQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { project: { id, name: 'Refreshed' } };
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

      const keyCancel = projectBoardQueryKey(UUID_B);
      qc.setQueryData(keyCancel, { project: { id: UUID_B, name: 'Initial B' } });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchProject(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: projectBoardQueryKey(id),
            queryFn: async () => ({ project: { id, name: 'Never' } }),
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
      const keyNoOp = projectBoardQueryKey(UUID_C);
      qc.setQueryData(keyNoOp, { project: { id: UUID_C, name: 'Initial C' } });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchProject(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: projectBoardQueryKey(id),
              queryFn: async () => ({ project: { id, name: 'Never' } }),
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

describe('scheduleIdleProjectWarm (#14127)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses requestIdleCallback when available, caps at 2 projects, and cancels cleanly', async () => {
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(PROJECTS_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const handle = scheduleIdleProjectWarm({
      projectIds: [UUID_A, UUID_B, UUID_C],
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
    expect(onWarm.mock.calls.map((c) => c[0])).toEqual([UUID_A, UUID_B]);

    const handle2 = scheduleIdleProjectWarm({
      projectIds: [UUID_A],
      onWarm,
    });
    handle2.cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(43);
    handle.cancel();
  });

  it('falls back to setTimeout(300) and stops when cancelled, hidden, or Save-Data enables', async () => {
    vi.useFakeTimers();
    stubBrowserEnv();
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const cancelledHandle = scheduleIdleProjectWarm({
      projectIds: [UUID_A, UUID_B],
      onWarm,
    });
    vi.advanceTimersByTime(PROJECTS_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const handle = scheduleIdleProjectWarm({
      projectIds: [UUID_A, UUID_B],
      isVisible: () => visible,
      onWarm: async (id) => {
        onWarm(id);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(PROJECTS_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith(UUID_A);
    handle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const saveDataHandle = scheduleIdleProjectWarm({
      projectIds: [UUID_A, UUID_B],
      isSaveData: () => saveData,
      onWarm: async (id) => {
        saveDataWarm(id);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(PROJECTS_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith(UUID_A);
    saveDataHandle.cancel();
  });
});
