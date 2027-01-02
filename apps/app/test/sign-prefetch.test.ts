// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Sign idle `sign.envelope.get` prefetch warming (#14137).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SIGN_IDLE_WARM_FALLBACK_MS,
  SIGN_IDLE_WARM_TIMEOUT_MS,
  normalizeSignEnvelopeId,
  prefetchSignEnvelope,
  scheduleIdleSignWarm,
  selectIdleWarmEnvelopeIds,
  signEnvelopeGetQueryKey,
} from '../src/lib/sign-prefetch.ts';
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

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';
const UUID_D = '44444444-4444-4444-8444-444444444444';

describe('Sign query-key parity with sign-envelope-detail.tsx (#14137)', () => {
  it('matches SignEnvelopeDetailPage detailQuery key and router defaultPreload intent', () => {
    const detailSource = readFileSync(
      new URL('../src/routes/sign-envelope-detail.tsx', import.meta.url),
      'utf8',
    );
    const routerSource = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');

    expect(signEnvelopeGetQueryKey(UUID_A.toUpperCase())).toEqual(['sign', 'envelope', UUID_A]);
    expect(detailSource).toContain("queryKey: ['sign', 'envelope', id]");
    expect(detailSource).toContain('queryFn: () => signApi.getEnvelope(id)');
    expect(routerSource).toContain("defaultPreload: 'intent'");
  });
});

describe('normalizeSignEnvelopeId (#14137)', () => {
  it('accepts valid UUIDs normalized to lowercase and rejects blanks or non-UUIDs', () => {
    expect(normalizeSignEnvelopeId(UUID_A.toUpperCase())).toBe(UUID_A);
    expect(normalizeSignEnvelopeId(`  ${UUID_B}  `)).toBe(UUID_B);
    expect(normalizeSignEnvelopeId('new')).toBeNull();
    expect(normalizeSignEnvelopeId('not-a-uuid')).toBeNull();
    expect(normalizeSignEnvelopeId('')).toBeNull();
    expect(normalizeSignEnvelopeId('   ')).toBeNull();
    expect(normalizeSignEnvelopeId(null)).toBeNull();
  });
});

describe('selectIdleWarmEnvelopeIds (#14137)', () => {
  it('prioritizes active/pending envelopes (in_progress, sent, draft), then completed, then other, capped at 2', () => {
    const items = [
      { id: UUID_D, status: 'voided' },
      { id: 'not-a-uuid', status: 'sent' },
      { id: UUID_C, status: 'completed' },
      { id: UUID_A.toUpperCase(), status: 'sent' },
      { id: UUID_A, status: 'draft' },
      { id: UUID_B, status: 'in_progress' },
    ];

    expect(selectIdleWarmEnvelopeIds(items)).toEqual([UUID_A, UUID_B]);
    expect(selectIdleWarmEnvelopeIds(items, 4)).toEqual([UUID_A, UUID_B, UUID_C, UUID_D]);
  });

  it('fills remaining slots with completed before terminal statuses when fewer than 2 active exist', () => {
    const items = [
      { id: UUID_D, status: 'expired' },
      { id: UUID_C, status: 'completed' },
      { id: UUID_A, status: 'draft' },
    ];

    expect(selectIdleWarmEnvelopeIds(items)).toEqual([UUID_A, UUID_C]);
  });

  it('falls back to other valid UUIDs when no active or completed envelopes exist and honors non-positive maxCount', () => {
    expect(
      selectIdleWarmEnvelopeIds([
        { id: 'bad-id', status: 'sent' },
        { id: UUID_A, status: 'declined' },
        { id: UUID_B, status: 'voided' },
        { id: UUID_C, status: 'expired' },
      ]),
    ).toEqual([UUID_A, UUID_B]);
    expect(selectIdleWarmEnvelopeIds([{ id: UUID_A, status: 'sent' }], 0)).toEqual([]);
    expect(selectIdleWarmEnvelopeIds([{ id: UUID_A, status: 'sent' }], -1)).toEqual([]);
  });
});

describe('prefetchSignEnvelope (#14137)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR when window is undefined', async () => {
    stubBrowserEnv({ hasWindow: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ envelope: { id: UUID_A } });

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('skips when orgSlug is empty, current org mismatches, or envelopeId is invalid', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ envelope: { id: UUID_A } });

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: '',
        getCurrentOrg: () => '',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'other',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => null,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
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
    const queryFn = vi.fn().mockResolvedValue({ envelope: { id: UUID_A } });

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv({ visibilityState: 'visible' });
    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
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
    const queryFn = vi.fn().mockResolvedValue({ envelope: { id: UUID_A } });

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    stubBrowserEnv({ saveData: false });
    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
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
    const payload = { envelope: { id: UUID_A, title: 'Service Agreement' } };
    const queryFn = vi.fn().mockResolvedValue(payload);

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A.toUpperCase(),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: signEnvelopeGetQueryKey(UUID_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(qc.getQueryData(signEnvelopeGetQueryKey(UUID_A))).toEqual(payload);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        staleTime: 5_000,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips invalidated entries within staleTime only when ignoreInvalidatedWithinStaleTime is true', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue({ envelope: { id: UUID_A } });
    let nowMs = 1_000_000;

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: signEnvelopeGetQueryKey(UUID_A), exact: true });
    const state = qc.getQueryState(signEnvelopeGetQueryKey(UUID_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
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
    const key = signEnvelopeGetQueryKey(UUID_A);
    let rejectFirst!: (err: Error) => void;
    const queryFn = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ envelope: { id: string } }>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce({ envelope: { id: UUID_A } });

    const prefetchDone = prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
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
    expect(qc.getQueryData(key)).toEqual({ envelope: { id: UUID_A } });
  });

  it('skips when the query is already fetching', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const key = signEnvelopeGetQueryKey(UUID_A);
    let release!: (value: { envelope: { id: string } }) => void;
    const inFlight = qc.fetchQuery({
      queryKey: key,
      queryFn: () =>
        new Promise<{ envelope: { id: string } }>((resolve) => {
          release = resolve;
        }),
    });

    expect(qc.getQueryState(key)?.fetchStatus).toBe('fetching');
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue({ envelope: { id: UUID_A } });

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();

    release({ envelope: { id: UUID_A } });
    await inFlight;
  });

  it('re-invalidates if an invalidation arrives while prefetch is in flight on the same org', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = signEnvelopeGetQueryKey(UUID_A);
    let release!: (value: { envelope: { id: string } }) => void;
    const promise = new Promise<{ envelope: { id: string } }>((resolve) => {
      release = resolve;
    });

    const prefetchDone = prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn: () => promise }),
      },
      UUID_A,
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    release({ envelope: { id: UUID_A } });
    await prefetchDone;

    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('does not re-invalidate when org switches or cache epoch changes mid-flight', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keyOrg = signEnvelopeGetQueryKey(UUID_A);
    let activeOrg = 'acme';
    let releaseOrg!: (value: { envelope: { id: string } }) => void;
    const orgPromise = new Promise<{ envelope: { id: string } }>((resolve) => {
      releaseOrg = resolve;
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const orgPrefetchDone = prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn: () => orgPromise }),
      },
      UUID_A,
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyOrg, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    releaseOrg({ envelope: { id: UUID_A } });
    await orgPrefetchDone;
    expect(invalidateSpy).not.toHaveBeenCalled();

    const keyEpoch = signEnvelopeGetQueryKey(UUID_B);
    let epoch = 1;
    let releaseEpoch!: (value: { envelope: { id: string } }) => void;
    const epochPromise = new Promise<{ envelope: { id: string } }>((resolve) => {
      releaseEpoch = resolve;
    });

    const epochPrefetchDone = prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => epoch,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn: () => epochPromise }),
      },
      UUID_B,
    );

    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyEpoch, exact: true });
    invalidateSpy.mockClear();
    epoch = 2;
    releaseEpoch({ envelope: { id: UUID_B } });
    await epochPrefetchDone;
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('restores prior invalidation with refetchType none on failed retry without active refetch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = signEnvelopeGetQueryKey(UUID_A);
    let shouldFail = false;
    const queryFn = vi.fn().mockImplementation(async () => {
      if (shouldFail) throw new Error('500 Boom');
      return { envelope: { id: UUID_A } };
    });

    await qc.fetchQuery({ queryKey: key, queryFn });
    await qc.invalidateQueries({ queryKey: key, exact: true });
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    shouldFail = true;

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );

    expect(invalidateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ refetchType: 'active' }),
    );
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = signEnvelopeGetQueryKey(UUID_A);
      qc.setQueryData(key, { envelope: { id: UUID_A, status: 'draft' } });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchSignEnvelope(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: signEnvelopeGetQueryKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return { envelope: { id: UUID_A, status: 'sent' } };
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

      const keyCancel = signEnvelopeGetQueryKey(UUID_B);
      qc.setQueryData(keyCancel, { envelope: { id: UUID_B, status: 'draft' } });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchSignEnvelope(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getQueryOptions: (id) => ({
            queryKey: signEnvelopeGetQueryKey(id),
            queryFn: async () => ({ envelope: { id: UUID_B, status: 'voided' } }),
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
      const keyNoOp = signEnvelopeGetQueryKey(UUID_C);
      qc.setQueryData(keyNoOp, { envelope: { id: UUID_C, status: 'draft' } });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchSignEnvelope(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => 1,
            getQueryOptions: (id) => ({
              queryKey: signEnvelopeGetQueryKey(id),
              queryFn: async () => ({ envelope: { id: UUID_C, status: 'voided' } }),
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

  it('invalidating sign envelope prefix after warm forces refetch on detail mount', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = signEnvelopeGetQueryKey(UUID_A);
    const queryFn = vi
      .fn()
      .mockResolvedValueOnce({ envelope: { id: UUID_A, status: 'draft' } })
      .mockResolvedValueOnce({ envelope: { id: UUID_A, status: 'voided' } });

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn }),
      },
      UUID_A,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(key)).toEqual({ envelope: { id: UUID_A, status: 'draft' } });

    // Matches list-side invalidation after void/star/move/in-person/kiosk updates.
    await qc.invalidateQueries({ queryKey: ['sign', 'envelope'] });
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const observer = new QueryObserver(qc, { queryKey: key, queryFn, staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(qc.getQueryData(key)).toEqual({ envelope: { id: UUID_A, status: 'voided' } });
    });
    unsubscribe();
  });

  it('wires list-side void, in-person, and kiosk invalidations to the sign envelope prefix', () => {
    const listSource = readFileSync(
      new URL('../src/routes/sign-envelopes.tsx', import.meta.url),
      'utf8',
    );
    const refreshMatch = listSource.match(/const refreshFoldersAndEnvelopes[\s\S]*?};/);
    expect(refreshMatch?.[0]).toContain("queryKey: ['sign', 'envelope']");
    const queueMatch = listSource.match(/onQueueChanged=\{async \(\) => \{[\s\S]*?\}\}/);
    expect(queueMatch?.[0]).toContain("queryKey: ['sign', 'envelope']");
    expect(listSource).not.toContain("queryKey: ['sign', 'envelope', slug, res.envelopeId]");
  });

  it('skips error entries until staleTime elapses and swallows errors without retrying', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 0 } } });
    const failingQueryFn = vi.fn().mockRejectedValue(new Error('403 Forbidden'));
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let nowMs = 1_000_000;

    await expect(
      prefetchSignEnvelope(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          now: () => nowMs,
          getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn: failingQueryFn }),
        },
        UUID_A,
      ),
    ).resolves.toBeUndefined();
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    const state = qc.getQueryState(signEnvelopeGetQueryKey(UUID_A));
    expect(state?.status).toBe('error');
    nowMs = (state?.errorUpdatedAt ?? 0) + 1_000;

    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(1);

    nowMs = (state?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchSignEnvelope(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getQueryOptions: (id) => ({ queryKey: signEnvelopeGetQueryKey(id), queryFn: failingQueryFn }),
      },
      UUID_A,
    );
    expect(failingQueryFn).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).not.toHaveBeenCalled();

    vi.spyOn(qc, 'prefetchQuery').mockRejectedValueOnce(new Error('network boom'));
    await expect(
      prefetchSignEnvelope(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: (id) => ({
            queryKey: signEnvelopeGetQueryKey(id),
            queryFn: async () => ({ envelope: { id } }),
          }),
        },
        UUID_B,
      ),
    ).resolves.toBeUndefined();
  });
});

describe('scheduleIdleSignWarm (#14137)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses requestIdleCallback when available, caps at 2 records, and cancels cleanly', async () => {
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(SIGN_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const handle = scheduleIdleSignWarm({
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

    const handle2 = scheduleIdleSignWarm({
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

    const cancelledHandle = scheduleIdleSignWarm({
      ids: [UUID_A, UUID_B],
      onWarm,
    });
    vi.advanceTimersByTime(SIGN_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const handle = scheduleIdleSignWarm({
      ids: [UUID_A, UUID_B],
      isVisible: () => visible,
      onWarm: async (id) => {
        onWarm(id);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(SIGN_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith(UUID_A);
    handle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const saveDataHandle = scheduleIdleSignWarm({
      ids: [UUID_A, UUID_B],
      isSaveData: () => saveData,
      onWarm: async (id) => {
        saveDataWarm(id);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(SIGN_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith(UUID_A);
    saveDataHandle.cancel();
  });
});
