// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for CRM idle `crm.contacts.get` and `crm.deals.get` prefetch warming (#14134).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CRM_IDLE_WARM_FALLBACK_MS,
  CRM_IDLE_WARM_TIMEOUT_MS,
  defaultContactGetInput,
  defaultDealGetInput,
  normalizeCrmId,
  prefetchCrmEntity,
  scheduleIdleCrmWarm,
  selectIdleWarmContactIds,
  selectIdleWarmDealIds,
  selectIdleWarmDealIdsFromBoard,
} from '../src/lib/crm-prefetch.ts';
import { ROUTE_PREFETCH_MIN_STALE_TIME_MS } from '../src/lib/route-prefetch.ts';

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

function contactGetQueryKey(partyId: string) {
  return [['crm', 'contacts', 'get'], { input: defaultContactGetInput(partyId), type: 'query' }] as const;
}

function dealGetQueryKey(dealId: string) {
  return [['crm', 'deals', 'get'], { input: defaultDealGetInput(dealId), type: 'query' }] as const;
}

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';
const UUID_D = '44444444-4444-4444-8444-444444444444';

describe('CRM query-key parity with router.tsx (#14134)', () => {
  it('matches contactDetailRoute, companyDetailRoute, and dealDetailRoute loader queryOptions inputs', () => {
    const routerSource = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');

    expect(defaultContactGetInput(UUID_A.toUpperCase())).toEqual({ partyId: UUID_A });
    expect(defaultDealGetInput(UUID_B.toUpperCase())).toEqual({ dealId: UUID_B });
    expect(routerSource).toContain(
      'orpc.crm.contacts.get.queryOptions({ input: { partyId: params.contactId.toLowerCase() } })',
    );
    expect(routerSource).toContain(
      'orpc.crm.contacts.get.queryOptions({ input: { partyId: params.companyId.toLowerCase() } })',
    );
    expect(routerSource).toContain(
      'orpc.crm.deals.get.queryOptions({ input: { dealId: params.dealId } })',
    );
    expect(routerSource).toContain("defaultPreload: 'intent'");
  });
});

describe('normalizeCrmId (#14134)', () => {
  it('accepts valid UUIDs normalized to lowercase and rejects blanks or non-UUIDs', () => {
    expect(normalizeCrmId(UUID_A.toUpperCase())).toBe(UUID_A);
    expect(normalizeCrmId(`  ${UUID_B}  `)).toBe(UUID_B);
    expect(normalizeCrmId('new')).toBeNull();
    expect(normalizeCrmId('not-a-uuid')).toBeNull();
    expect(normalizeCrmId('')).toBeNull();
    expect(normalizeCrmId('   ')).toBeNull();
    expect(normalizeCrmId(null)).toBeNull();
  });
});

describe('selectIdleWarmContactIds (#14134)', () => {
  it('skips erased and invalid rows, deduplicates case-insensitively, and caps at 2', () => {
    const items = [
      { id: UUID_D, erasedAt: '2026-12-01T00:00:00.000Z' },
      { id: 'not-a-uuid', erasedAt: null },
      { id: UUID_A.toUpperCase(), erasedAt: null },
      { id: UUID_A, erasedAt: undefined },
      { id: UUID_B },
      { id: UUID_C },
    ];

    expect(selectIdleWarmContactIds(items)).toEqual([UUID_A, UUID_B]);
    expect(selectIdleWarmContactIds(items, 3)).toEqual([UUID_A, UUID_B, UUID_C]);
  });

  it('returns empty array when no eligible contacts or non-positive maxCount', () => {
    expect(
      selectIdleWarmContactIds([
        { id: UUID_A, erasedAt: '2026-12-01T00:00:00.000Z' },
        { id: 'bad-id' },
        { id: '   ' },
      ]),
    ).toEqual([]);
    expect(selectIdleWarmContactIds([{ id: UUID_A }], 0)).toEqual([]);
    expect(selectIdleWarmContactIds([{ id: UUID_A }], -1)).toEqual([]);
  });
});

describe('selectIdleWarmDealIds (#14134)', () => {
  it('selects only open unclosed deals, deduplicates case-insensitively, and caps at 2', () => {
    const items = [
      { id: UUID_D, stageKind: 'won', closedAt: '2026-12-01T00:00:00.000Z' },
      { id: 'not-a-uuid', stageKind: 'open', closedAt: null },
      { id: UUID_C, stageKind: 'lost', closedAt: null },
      { id: UUID_A.toUpperCase(), stageKind: 'open', closedAt: null },
      { id: UUID_A, stageKind: 'open', closedAt: null },
      { id: UUID_B, stageKind: 'open', closedAt: undefined },
      { id: UUID_C, stageKind: 'open', closedAt: null },
    ];

    expect(selectIdleWarmDealIds(items)).toEqual([UUID_A, UUID_B]);
    expect(selectIdleWarmDealIds(items, 3)).toEqual([UUID_A, UUID_B, UUID_C]);
  });

  it('returns empty array when all deals are closed or maxCount <= 0', () => {
    expect(
      selectIdleWarmDealIds([
        { id: UUID_A, stageKind: 'won', closedAt: '2026-12-01T00:00:00.000Z' },
        { id: UUID_B, stageKind: 'lost', closedAt: '2026-12-02T00:00:00.000Z' },
        { id: UUID_C, stageKind: 'open', closedAt: '2026-12-03T00:00:00.000Z' },
      ]),
    ).toEqual([]);
    expect(selectIdleWarmDealIds([{ id: UUID_A, stageKind: 'open' }], 0)).toEqual([]);
  });
});

describe('selectIdleWarmDealIdsFromBoard (#14134)', () => {
  it('scans only open columns in stage order, skips closed/non-open cards, deduplicates, and caps at 2', () => {
    const columns = [
      {
        stage: { kind: 'won' },
        cards: [{ id: UUID_D, stageKind: 'won', closedAt: '2026-12-01T00:00:00.000Z' }],
      },
      {
        stage: { kind: 'open' },
        cards: [
          { id: 'invalid-id', stageKind: 'open', closedAt: null },
          { id: UUID_A.toUpperCase(), stageKind: 'open', closedAt: null },
          { id: UUID_C, stageKind: 'open', closedAt: '2026-12-02T00:00:00.000Z' },
          { id: UUID_C, stageKind: 'lost', closedAt: null },
        ],
      },
      {
        stage: { kind: 'open' },
        cards: [
          { id: UUID_A, stageKind: 'open', closedAt: null },
          { id: UUID_B, stageKind: 'open', closedAt: null },
          { id: UUID_C, stageKind: 'open', closedAt: null },
        ],
      },
    ];

    expect(selectIdleWarmDealIdsFromBoard(columns)).toEqual([UUID_A, UUID_B]);
    expect(selectIdleWarmDealIdsFromBoard(columns, 3)).toEqual([UUID_A, UUID_B, UUID_C]);
    expect(selectIdleWarmDealIdsFromBoard(columns, 0)).toEqual([]);
  });
});

describe('prefetchCrmEntity (#14134)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR when window is undefined', async () => {
    stubBrowserEnv({ hasWindow: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: UUID_A });

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when orgSlug is empty, current org mismatches, or entityId is invalid', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: UUID_A });

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
      },
      'not-a-uuid',
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when tab is hidden via document.visibilityState or injected isVisible guard', async () => {
    stubBrowserEnv({ visibilityState: 'hidden' });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ id: UUID_A });

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: dealGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv({ visibilityState: 'visible' });
    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: dealGetQueryKey(id), queryFn }),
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
    const queryFn = vi.fn().mockResolvedValue({ id: UUID_A });

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv({ saveData: false });
    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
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
    const payload = { id: UUID_A, title: 'Acme Deal' };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: dealGetQueryKey(id), queryFn }),
      },
      UUID_A.toUpperCase(),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: dealGetQueryKey(UUID_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(qc.getQueryData(dealGetQueryKey(UUID_A))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: dealGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips invalidated entries within staleTime only when ignoreInvalidatedWithinStaleTime is true', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ id: UUID_A, name: 'Cached Contact' });
    let nowMs = 1_000_000;

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: contactGetQueryKey(UUID_A), exact: true });
    const state = qc.getQueryState(contactGetQueryKey(UUID_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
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
    const key = contactGetQueryKey(UUID_A);
    let rejectFirst!: (err: Error) => void;
    const queryFn = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ id: string }>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce({ id: UUID_A });

    const prefetchDone = prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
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
    expect(qc.getQueryData(key)).toEqual({ id: UUID_A });
  });

  it('skips when the query is already fetching', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const key = dealGetQueryKey(UUID_A);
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
    const queryFn = vi.fn().mockResolvedValue({ id: UUID_A });

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: dealGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();

    release({ id: UUID_A });
    await inFlight;
  });

  it('re-invalidates if an invalidation arrives while prefetch is in flight on the same org', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = dealGetQueryKey(UUID_A);
    let release!: (value: { id: string }) => void;
    const promise = new Promise<{ id: string }>((resolve) => {
      release = resolve;
    });

    const prefetchDone = prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: dealGetQueryKey(id), queryFn: () => promise }),
      },
      UUID_A,
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    release({ id: UUID_A });
    await prefetchDone;

    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('does not re-invalidate when org switches or cache epoch changes mid-flight', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keyOrg = contactGetQueryKey(UUID_A);
    let activeOrg = 'acme';
    let releaseOrg!: (value: { id: string }) => void;
    const orgPromise = new Promise<{ id: string }>((resolve) => {
      releaseOrg = resolve;
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const orgPrefetchDone = prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn: () => orgPromise }),
      },
      UUID_A,
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyOrg, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    releaseOrg({ id: UUID_A });
    await orgPrefetchDone;
    expect(invalidateSpy).not.toHaveBeenCalled();

    const keyEpoch = contactGetQueryKey(UUID_B);
    let epoch = 1;
    let releaseEpoch!: (value: { id: string }) => void;
    const epochPromise = new Promise<{ id: string }>((resolve) => {
      releaseEpoch = resolve;
    });

    const epochPrefetchDone = prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => epoch,
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn: () => epochPromise }),
      },
      UUID_B,
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyEpoch, exact: true });
    invalidateSpy.mockClear();
    epoch = 2;
    releaseEpoch({ id: UUID_B });
    await epochPrefetchDone;
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('restores prior invalidation with refetchType none on failed retry without active refetch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = contactGetQueryKey(UUID_A);
    let shouldFail = false;
    const queryFn = vi.fn().mockImplementation(async () => {
      if (shouldFail) throw new Error('500 Boom');
      return { id: UUID_A, name: 'Initial' };
    });

    await qc.fetchQuery({ queryKey: key, queryFn });
    await qc.invalidateQueries({ queryKey: key, exact: true });
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    shouldFail = true;

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: contactGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(invalidateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ refetchType: 'active' }),
    );
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('skips error entries until staleTime elapses and swallows errors without retrying', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 0 } } });
    const failingQueryFn = vi.fn().mockRejectedValue(new Error('403 Forbidden'));
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let nowMs = 1_000_000;

    await expect(
      prefetchCrmEntity(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          now: () => nowMs,
          getQueryOptions: (id) => ({ queryKey: dealGetQueryKey(id), queryFn: failingQueryFn }),
        },
        UUID_A,
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(dealGetQueryKey(UUID_A));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: dealGetQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchCrmEntity(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: dealGetQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).not.toHaveBeenCalled();

    vi.spyOn(qc, 'prefetchQuery').mockRejectedValueOnce(new Error('network boom'));
    await expect(
      prefetchCrmEntity(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: (id) => ({
            queryKey: dealGetQueryKey(id),
            queryFn: async () => ({ id }),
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
      const key = dealGetQueryKey(UUID_A);
      qc.setQueryData(key, { id: UUID_A, name: 'Initial' });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchCrmEntity(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: dealGetQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { id, name: 'Refreshed' };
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

      const keyCancel = dealGetQueryKey(UUID_B);
      qc.setQueryData(keyCancel, { id: UUID_B, name: 'Initial B' });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchCrmEntity(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: dealGetQueryKey(id),
            queryFn: async () => ({ id, name: 'Never' }),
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
      const keyNoOp = dealGetQueryKey(UUID_C);
      qc.setQueryData(keyNoOp, { id: UUID_C, name: 'Initial C' });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchCrmEntity(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: dealGetQueryKey(id),
              queryFn: async () => ({ id, name: 'Never' }),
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

describe('scheduleIdleCrmWarm (#14134)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses requestIdleCallback when available, caps at 2 records, and cancels cleanly', async () => {
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(CRM_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const handle = scheduleIdleCrmWarm({
      ids: [UUID_A, UUID_B, UUID_C],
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

    const handle2 = scheduleIdleCrmWarm({
      ids: [UUID_A],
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

    const cancelledHandle = scheduleIdleCrmWarm({
      ids: [UUID_A, UUID_B],
      onWarm,
    });
    vi.advanceTimersByTime(CRM_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const handle = scheduleIdleCrmWarm({
      ids: [UUID_A, UUID_B],
      isVisible: () => visible,
      onWarm: async (id) => {
        onWarm(id);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(CRM_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith(UUID_A);
    handle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const saveDataHandle = scheduleIdleCrmWarm({
      ids: [UUID_A, UUID_B],
      isSaveData: () => saveData,
      onWarm: async (id) => {
        saveDataWarm(id);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(CRM_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith(UUID_A);
    saveDataHandle.cancel();
  });
});
