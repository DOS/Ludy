// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hover/focus-intent and idle top-voucher prefetch helpers (#14236).
import { QueryClient, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bumpCacheEpoch, getCacheEpoch } from '../src/lib/cache-epoch.ts';
import { ROUTE_PREFETCH_MIN_STALE_TIME_MS } from '../src/lib/route-prefetch.ts';
import {
  VOUCHERS_IDLE_WARM_FALLBACK_MS,
  VOUCHERS_IDLE_WARM_MAX,
  VOUCHERS_IDLE_WARM_TIMEOUT_MS,
  createHoverPrefetchScheduler,
  defaultJournalGetInput,
  defaultVoucherGetInput,
  defaultVoucherPrintPayloadInput,
  normalizeVoucherUuid,
  prefetchVoucherDetail,
  prefetchVoucherQuery,
  scheduleIdleVoucherWarm,
  selectIdleWarmVoucherTargets,
  voucherHoverKey,
} from '../src/lib/vouchers-prefetch.ts';

const V1 = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';
const V3 = '33333333-3333-4333-8333-333333333333';
const J1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const J2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const J3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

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

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

describe('vouchers-prefetch helpers (#14236)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('normalizes UUIDs, inputs, and hover keys', () => {
    expect(normalizeVoucherUuid(`  ${V1.toUpperCase()}  `)).toBe(V1);
    expect(normalizeVoucherUuid('not-a-uuid')).toBeNull();
    expect(normalizeVoucherUuid('')).toBeNull();
    expect(normalizeVoucherUuid(null)).toBeNull();

    expect(defaultVoucherGetInput(` ${V2.toUpperCase()} `)).toEqual({ id: V2 });
    expect(defaultVoucherPrintPayloadInput(` ${V3.toUpperCase()} `)).toEqual({ id: V3 });
    expect(defaultJournalGetInput(` ${J2.toUpperCase()} `)).toEqual({ id: J2 });

    expect(voucherHoverKey('copy', V1.toUpperCase())).toBe(`copy:${V1}`);
    expect(voucherHoverKey('print', V2)).toBe(`print:${V2}`);
    expect(voucherHoverKey('print', 'invalid')).toBeNull();
  });

  it('selects up to 2 unique eligible vouchers and respects allowCopy', () => {
    expect(VOUCHERS_IDLE_WARM_MAX).toBe(2);

    const targets = selectIdleWarmVoucherTargets([
      { id: 'bad-id', type: 'cash_receipt', journalEntryId: J1 },
      { id: V1, type: 'cash_receipt', journalEntryId: null },
      { id: V2, type: 'bank_credit', journalEntryId: J2 },
      { id: V1.toUpperCase(), type: 'cash_receipt', journalEntryId: J1.toUpperCase(), reversal: null },
      { id: V1, type: 'cash_receipt', journalEntryId: J1 },
      { id: V3, type: 'cash_payment', journalEntryId: J3, reversal: { id: J1, entryDate: '2026-12-01' } },
    ], { allowCopy: false });

    expect(targets).toEqual([
      {
        voucherId: V1,
        journalEntryId: J1,
        warmPrintPayload: true,
        warmJournal: false,
        expectedVersion: undefined,
        expectedReversed: false,
      },
      {
        voucherId: V3,
        journalEntryId: J3,
        warmPrintPayload: true,
        warmJournal: false,
        expectedVersion: undefined,
        expectedReversed: true,
      },
    ]);

    const copyAllowedTargets = selectIdleWarmVoucherTargets([
      { id: V2, type: 'bank_credit', journalEntryId: J2, version: 3 },
      { id: V1, type: 'cash_receipt', journalEntryId: J1, isReversed: true },
      { id: V3, type: 'cash_payment', journalEntryId: J3 },
    ], { allowCopy: true });

    expect(copyAllowedTargets).toEqual([
      {
        voucherId: V2,
        journalEntryId: J2,
        warmPrintPayload: false,
        warmJournal: true,
        expectedVersion: 3,
        expectedReversed: undefined,
      },
      {
        voucherId: V1,
        journalEntryId: J1,
        warmPrintPayload: true,
        warmJournal: true,
        expectedVersion: undefined,
        expectedReversed: true,
      },
    ]);

    expect(
      selectIdleWarmVoucherTargets([{ id: V1, type: 'cash_receipt', journalEntryId: J1 }], { maxCount: 0 }),
    ).toEqual([]);
  });

  it('skips prefetch on SSR, hidden tab, Save-Data, org mismatch, cancelled flag, and invalid UUID', async () => {
    const qc = makeQueryClient();
    const queryFn = vi.fn(async () => ({ id: V1, reversal: null }));
    const getQueryOptions = (id: string) => ({ queryKey: ['vouchers', 'printPayload', { id }], queryFn });

    stubBrowserEnv({ hasWindow: false });
    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', getQueryOptions },
      V1,
    );
    expect(queryFn).not.toHaveBeenCalled();

    stubBrowserEnv({ visibilityState: 'hidden' });
    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', getQueryOptions },
      V1,
    );
    expect(queryFn).not.toHaveBeenCalled();

    stubBrowserEnv({ visibilityState: 'visible' });
    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'other', getQueryOptions },
      V1,
    );
    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', isSaveData: () => true, getQueryOptions },
      V1,
    );
    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', isCancelled: () => true, getQueryOptions },
      V1,
    );
    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', getQueryOptions },
      'bad-uuid',
    );
    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: '   ', getCurrentOrg: () => '   ', getQueryOptions },
      V1,
    );
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('enforces minimum 30s staleTime, error cooldown, and dedups fresh entries', async () => {
    stubBrowserEnv();
    const qc = makeQueryClient();
    const now = 100_000;
    const queryFn = vi.fn(async () => ({ draftWatermark: false }));
    const getQueryOptions = (id: string) => ({
      queryKey: ['vouchers', 'printPayload', { id }],
      queryFn,
      staleTime: 1_000,
    });

    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', getQueryOptions, now: () => now },
      V1.toUpperCase(),
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    qc.setQueryData(['vouchers', 'printPayload', { id: V1 }], { draftWatermark: false }, { updatedAt: now });
    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions,
        now: () => now + ROUTE_PREFETCH_MIN_STALE_TIME_MS - 1,
      },
      V1,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions,
        now: () => now + ROUTE_PREFETCH_MIN_STALE_TIME_MS + 1,
      },
      V1,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);

    // Error cooldown suppresses retries inside staleTime even though TanStack sets isInvalidated=true.
    const errorFn = vi.fn(async () => {
      throw new Error('boom');
    });
    const errorOpts = (id: string) => ({ queryKey: ['vouchers', 'printPayload', { id }], queryFn: errorFn });
    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', getQueryOptions: errorOpts, now: () => now },
      V2,
    );
    expect(errorFn).toHaveBeenCalledTimes(1);

    const errorState = qc.getQueryState(['vouchers', 'printPayload', { id: V2 }]);
    expect(errorState?.status).toBe('error');
    const errorAt = errorState?.errorUpdatedAt ?? now;
    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: errorOpts,
        now: () => errorAt + 1_000,
      },
      V2,
    );
    expect(errorFn).toHaveBeenCalledTimes(1);
  });

  it('uses strict cachedVersion < expectedVersion and detects reversal drift for both vouchers.get and printPayload', async () => {
    stubBrowserEnv();
    const qc = makeQueryClient();
    const now = 500_000;
    const queryKey = ['vouchers', 'get', { id: V1 }];
    const queryFn = vi.fn(async () => ({ id: V1, version: 3, reversal: null }));
    const getQueryOptions = (id: string) => ({ queryKey: ['vouchers', 'get', { id }], queryFn });

    // Newer cached version (3 > expected 2) with reversal mismatch must NOT refetch.
    qc.setQueryData(queryKey, { id: V1, version: 3, reversal: { id: J1, entryDate: '2026-12-01' } }, { updatedAt: now });
    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions,
        now: () => now + 1_000,
        expectedVersion: 2,
        expectedReversed: false,
      },
      V1,
    );
    expect(queryFn).not.toHaveBeenCalled();

    // Equal version (2 === 2) does NOT trigger version mismatch refetch.
    qc.setQueryData(queryKey, { id: V1, version: 2, reversal: null }, { updatedAt: now });
    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions,
        now: () => now + 1_000,
        expectedVersion: 2,
        expectedReversed: false,
      },
      V1,
    );
    expect(queryFn).not.toHaveBeenCalled();

    // Older cached version (1 < 2) MUST invalidate and refetch.
    qc.setQueryData(queryKey, { id: V1, version: 1, reversal: null }, { updatedAt: now });
    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions,
        now: () => now + 1_000,
        expectedVersion: 2,
      },
      V1,
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    // Reversal drift on vouchers.get MUST invalidate and refetch.
    qc.setQueryData(queryKey, { id: V1, reversal: null }, { updatedAt: now + 2_000 });
    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions,
        now: () => now + 3_000,
        expectedReversed: true,
      },
      V1,
    );
    expect(queryFn).toHaveBeenCalledTimes(2);

    // Reversal drift on vouchers.printPayload (draftWatermark/watermarkKind) MUST invalidate and refetch.
    const printKey = ['vouchers', 'printPayload', { id: V2 }];
    const printFn = vi.fn(async () => ({ draftWatermark: true, watermarkKind: 'reversed' }));
    qc.setQueryData(printKey, { draftWatermark: false }, { updatedAt: now + 2_000 });
    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: ['vouchers', 'printPayload', { id }], queryFn: printFn }),
        now: () => now + 3_000,
        expectedReversed: true,
      },
      V2,
    );
    expect(printFn).toHaveBeenCalledTimes(1);
  });

  it('aborts mismatch refetch if org or epoch changes during invalidateQueries', async () => {
    stubBrowserEnv();
    const qc = makeQueryClient();
    const now = 500_000;
    const queryKey = ['vouchers', 'printPayload', { id: V1 }];
    qc.setQueryData(queryKey, { draftWatermark: false }, { updatedAt: now });
    const origInvalidate = qc.invalidateQueries.bind(qc);
    vi.spyOn(qc, 'invalidateQueries').mockImplementation(async (filters) => {
      bumpCacheEpoch(qc);
      return origInvalidate(filters);
    });
    const queryFn = vi.fn(async () => ({ draftWatermark: true, watermarkKind: 'reversed' }));
    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => getCacheEpoch(qc),
        getQueryOptions: (id) => ({ queryKey: ['vouchers', 'printPayload', { id }], queryFn }),
        now: () => now + 1_000,
        expectedReversed: true,
      },
      V1,
    );
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('suppresses opportunistic retries with 0 observers and preserves mid-flight invalidation', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 2 } } });
    const failFn = vi.fn(async () => {
      throw new Error('temporary');
    });
    await prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getQueryOptions: (id) => ({ queryKey: ['vouchers', 'printPayload', { id }], queryFn: failFn }),
      },
      V1,
    );
    expect(failFn).toHaveBeenCalledTimes(1);

    let resolveFetch!: (val: { draftWatermark: boolean }) => void;
    const slowFn = vi.fn(
      () =>
        new Promise<{ draftWatermark: boolean }>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const queryKey = ['vouchers', 'printPayload', { id: V2 }];
    const promise = prefetchVoucherQuery(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => getCacheEpoch(qc),
        getQueryOptions: (id) => ({ queryKey: ['vouchers', 'printPayload', { id }], queryFn: slowFn }),
      },
      V2,
    );
    await qc.invalidateQueries({ queryKey, exact: true });
    resolveFetch({ draftWatermark: false });
    await promise;
    expect(qc.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = makeQueryClient();
    qc.mount();
    try {
      const key = ['vouchers', 'printPayload', { id: V1 }];
      qc.setQueryData(key, { draftWatermark: false });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchVoucherQuery(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => getCacheEpoch(qc),
          getQueryOptions: (id) => ({
            queryKey: ['vouchers', 'printPayload', { id }],
            queryFn: async () => {
              fetchCalls += 1;
              return { draftWatermark: true };
            },
          }),
        },
        V1,
      );

      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      const keyCancel = ['vouchers', 'printPayload', { id: V2 }];
      qc.setQueryData(keyCancel, { draftWatermark: false });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchVoucherQuery(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => getCacheEpoch(qc),
          getQueryOptions: (id) => ({
            queryKey: ['vouchers', 'printPayload', { id }],
            queryFn: async () => ({ draftWatermark: true }),
          }),
        },
        V2,
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);

      // Directly exercise the dataUpdateCount > dataUpdateCountBefore guard and restore branch
      // when prefetchQuery settles with status 'success', isInvalidated false, and unchanged dataUpdateCount.
      onlineManager.setOnline(true);
      const keyNoOp = ['vouchers', 'printPayload', { id: V3 }];
      qc.setQueryData(keyNoOp, { draftWatermark: false });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchVoucherQuery(
          {
            queryClient: qc,
            orgSlug: 'acme',
            getCurrentOrg: () => 'acme',
            getEpoch: () => getCacheEpoch(qc),
            getQueryOptions: (id) => ({
              queryKey: ['vouchers', 'printPayload', { id }],
              queryFn: async () => ({ draftWatermark: true }),
            }),
          },
          V3,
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

  it('prefetchVoucherDetail runs only requested read-only queries and omits expectedReversed on journal.get', async () => {
    stubBrowserEnv();
    const qc = makeQueryClient();
    const printFn = vi.fn(async () => ({ draftWatermark: true, watermarkKind: 'reversed' }));
    const journalFn = vi.fn(async () => ({ id: J1, reversal: null }));
    const now = 700_000;
    qc.setQueryData(['vouchers', 'printPayload', { id: V1 }], { draftWatermark: false }, { updatedAt: now });
    qc.setQueryData(['journal', 'get', { id: J1 }], { id: J1, reversal: null }, { updatedAt: now });

    await prefetchVoucherDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => now + 1_000,
        getPrintPayloadQueryOptions: (id) => ({ queryKey: ['vouchers', 'printPayload', { id }], queryFn: printFn }),
        getJournalGetQueryOptions: (id) => ({ queryKey: ['journal', 'get', { id }], queryFn: journalFn }),
      },
      {
        voucherId: V1,
        journalEntryId: J1,
        warmPrintPayload: true,
        warmJournal: true,
        expectedVersion: undefined,
        expectedReversed: true,
      },
    );
    expect(printFn).toHaveBeenCalledTimes(1);
    expect(journalFn).not.toHaveBeenCalled();

    printFn.mockClear();
    await prefetchVoucherDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getPrintPayloadQueryOptions: (id) => ({ queryKey: ['vouchers', 'printPayload', { id }], queryFn: printFn }),
        getJournalGetQueryOptions: (id) => ({ queryKey: ['journal', 'get', { id }], queryFn: journalFn }),
      },
      {
        voucherId: V2,
        journalEntryId: J2,
        warmPrintPayload: false,
        warmJournal: true,
        expectedVersion: undefined,
        expectedReversed: undefined,
      },
    );
    expect(printFn).not.toHaveBeenCalled();
    expect(journalFn).toHaveBeenCalledTimes(1);
  });

  it('hover scheduler cancels early leave, fires after delay, and stops after dispose', () => {
    vi.useFakeTimers();
    const fired: string[] = [];
    const scheduler = createHoverPrefetchScheduler((key) => fired.push(key), 120);

    scheduler.schedule(`copy:${V1}`);
    vi.advanceTimersByTime(60);
    scheduler.cancel(`copy:${V1}`);
    vi.advanceTimersByTime(120);
    expect(fired).toEqual([]);

    scheduler.schedule(`print:${V2}`);
    vi.advanceTimersByTime(120);
    expect(fired).toEqual([`print:${V2}`]);

    scheduler.schedule(`copy:${V3}`);
    scheduler.dispose();
    vi.advanceTimersByTime(200);
    expect(fired).toEqual([`print:${V2}`]);
  });

  it('uses requestIdleCallback with 1500ms timeout, 300ms fallback, cap of 2, and cancels cleanly', async () => {
    vi.useFakeTimers();
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(VOUCHERS_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });

    const t1 = { voucherId: V1, journalEntryId: J1, warmPrintPayload: true, warmJournal: true, expectedVersion: undefined, expectedReversed: false };
    const t2 = { voucherId: V2, journalEntryId: J2, warmPrintPayload: true, warmJournal: true, expectedVersion: undefined, expectedReversed: false };
    const t3 = { voucherId: V3, journalEntryId: J3, warmPrintPayload: true, warmJournal: true, expectedVersion: undefined, expectedReversed: false };

    const onWarm = vi.fn().mockResolvedValue(undefined);
    const handle = scheduleIdleVoucherWarm({ targets: [t1, t2, t3], onWarm });
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(onWarm).not.toHaveBeenCalled();

    const idleCb = requestIdleCallback.mock.calls[0]?.[0];
    idleCb?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(onWarm).toHaveBeenCalledTimes(2);
    expect(onWarm.mock.calls.map((c) => c[0].voucherId)).toEqual([V1, V2]);
    handle.cancel();

    const cancelledHandle = scheduleIdleVoucherWarm({ targets: [t1], onWarm });
    cancelledHandle.cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(43);

    stubBrowserEnv();
    const fallbackWarm = vi.fn().mockResolvedValue(undefined);
    scheduleIdleVoucherWarm({ targets: [t1, t2], onWarm: fallbackWarm });
    vi.advanceTimersByTime(VOUCHERS_IDLE_WARM_FALLBACK_MS - 1);
    expect(fallbackWarm).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(fallbackWarm).toHaveBeenCalledTimes(2);
    expect(fallbackWarm.mock.calls.map((c) => c[0].voucherId)).toEqual([V1, V2]);

    stubBrowserEnv({ visibilityState: 'hidden' });
    const hiddenWarm = vi.fn();
    scheduleIdleVoucherWarm({ targets: [t1], onWarm: hiddenWarm });
    vi.advanceTimersByTime(1_000);
    expect(hiddenWarm).not.toHaveBeenCalled();
  });
});
