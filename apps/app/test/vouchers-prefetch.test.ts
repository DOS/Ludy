// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hover/focus-intent and idle top-voucher prefetch helpers (#14236).
import { QueryClient } from '@tanstack/react-query';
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

type TestWindow = typeof globalThis & {
  window?: {
    requestIdleCallback?: ((cb: () => void, opts?: { timeout: number }) => number) | undefined;
    cancelIdleCallback?: ((id: number) => void) | undefined;
  };
  document?: { visibilityState?: string };
};

function installMockWindow(over?: {
  visibilityState?: string;
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
}) {
  const g = globalThis as TestWindow;
  const origWindow = g.window;
  const origDocument = g.document;
  g.window = {
    requestIdleCallback: over?.requestIdleCallback,
    cancelIdleCallback: over?.cancelIdleCallback,
  };
  g.document = { visibilityState: over?.visibilityState ?? 'visible' };
  return () => {
    if (origWindow === undefined) delete g.window;
    else g.window = origWindow;
    if (origDocument === undefined) delete g.document;
    else g.document = origDocument;
  };
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

describe('vouchers-prefetch helpers (#14236)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('normalizes UUIDs, inputs, and hover keys', () => {
    expect(normalizeVoucherUuid(`  ${V1.toUpperCase()}  `)).toBe(V1);
    expect(normalizeVoucherUuid('not-a-uuid')).toBeNull();
    expect(normalizeVoucherUuid('')).toBeNull();
    expect(normalizeVoucherUuid(null)).toBeNull();

    expect(defaultVoucherGetInput(` ${V2.toUpperCase()} `)).toEqual({ id: V2 });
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
        warmVoucher: true,
        warmJournal: true,
        expectedVersion: undefined,
        expectedReversed: false,
      },
      {
        voucherId: V3,
        journalEntryId: J3,
        warmVoucher: true,
        warmJournal: true,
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
        warmVoucher: false,
        warmJournal: true,
        expectedVersion: 3,
        expectedReversed: undefined,
      },
      {
        voucherId: V1,
        journalEntryId: J1,
        warmVoucher: true,
        warmJournal: true,
        expectedVersion: undefined,
        expectedReversed: true,
      },
    ]);

    expect(selectIdleWarmVoucherTargets([{ id: V1, type: 'cash_receipt', journalEntryId: J1 }], { maxCount: 0 })).toEqual([]);
  });

  it('skips prefetch on SSR, hidden tab, Save-Data, org mismatch, cancelled flag, and invalid UUID', async () => {
    const qc = makeQueryClient();
    const queryFn = vi.fn(async () => ({ id: V1, reversal: null }));
    const getQueryOptions = (id: string) => ({ queryKey: ['vouchers', 'get', { id }], queryFn });

    // SSR (window undefined)
    await prefetchVoucherQuery(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', getQueryOptions },
      V1,
    );
    expect(queryFn).not.toHaveBeenCalled();

    const restore = installMockWindow({ visibilityState: 'hidden' });
    try {
      await prefetchVoucherQuery(
        { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', getQueryOptions },
        V1,
      );
      expect(queryFn).not.toHaveBeenCalled();
    } finally {
      restore();
    }

    const restoreVisible = installMockWindow({ visibilityState: 'visible' });
    try {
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
    } finally {
      restoreVisible();
    }
  });

  it('enforces minimum 30s staleTime, error cooldown, and dedups fresh entries', async () => {
    const restore = installMockWindow();
    try {
      const qc = makeQueryClient();
      const now = 100_000;
      const queryFn = vi.fn(async () => ({ id: V1, reversal: null }));
      const getQueryOptions = (id: string) => ({
        queryKey: ['vouchers', 'get', { id }],
        queryFn,
        staleTime: 1_000,
      });

      await prefetchVoucherQuery(
        { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', getQueryOptions, now: () => now },
        V1.toUpperCase(),
      );
      expect(queryFn).toHaveBeenCalledTimes(1);

      // Fresh within 30s minimum staleTime: skipped.
      qc.setQueryData(['vouchers', 'get', { id: V1 }], { id: V1, reversal: null }, { updatedAt: now });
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

      // Past 30s minimum staleTime: refetched.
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
      const errorOpts = (id: string) => ({ queryKey: ['vouchers', 'get', { id }], queryFn: errorFn });
      await prefetchVoucherQuery(
        { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', getQueryOptions: errorOpts, now: () => now },
        V2,
      );
      expect(errorFn).toHaveBeenCalledTimes(1);

      const errorState = qc.getQueryState(['vouchers', 'get', { id: V2 }]);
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
    } finally {
      restore();
    }
  });

  it('uses strict cachedVersion < expectedVersion and never refetches newer cached versions', async () => {
    const restore = installMockWindow();
    try {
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

      // Reversal drift (cached unreversed, list shows reversed) MUST invalidate and refetch.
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
    } finally {
      restore();
    }
  });

  it('aborts mismatch refetch if org or epoch changes during invalidateQueries', async () => {
    const restore = installMockWindow();
    try {
      const qc = makeQueryClient();
      const now = 500_000;
      const queryKey = ['vouchers', 'get', { id: V1 }];
      qc.setQueryData(queryKey, { id: V1, version: 1, reversal: null }, { updatedAt: now });
      const origInvalidate = qc.invalidateQueries.bind(qc);
      vi.spyOn(qc, 'invalidateQueries').mockImplementation(async (filters) => {
        bumpCacheEpoch(qc);
        return origInvalidate(filters);
      });
      const queryFn = vi.fn(async () => ({ id: V1, version: 2, reversal: null }));
      await prefetchVoucherQuery(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => getCacheEpoch(qc),
          getQueryOptions: (id) => ({ queryKey: ['vouchers', 'get', { id }], queryFn }),
          now: () => now + 1_000,
          expectedVersion: 2,
        },
        V1,
      );
      expect(queryFn).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('suppresses opportunistic retries with 0 observers and preserves mid-flight invalidation', async () => {
    const restore = installMockWindow();
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: 2 } } });
      const failFn = vi.fn(async () => {
        throw new Error('temporary');
      });
      await prefetchVoucherQuery(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getQueryOptions: (id) => ({ queryKey: ['vouchers', 'get', { id }], queryFn: failFn }),
        },
        V1,
      );
      expect(failFn).toHaveBeenCalledTimes(1);

      let resolveFetch!: (val: { id: string; reversal: null }) => void;
      const slowFn = vi.fn(
        () =>
          new Promise<{ id: string; reversal: null }>((resolve) => {
            resolveFetch = resolve;
          }),
      );
      const queryKey = ['vouchers', 'get', { id: V2 }];
      const promise = prefetchVoucherQuery(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => getCacheEpoch(qc),
          getQueryOptions: (id) => ({ queryKey: ['vouchers', 'get', { id }], queryFn: slowFn }),
        },
        V2,
      );
      await qc.invalidateQueries({ queryKey, exact: true });
      resolveFetch({ id: V2, reversal: null });
      await promise;
      expect(qc.getQueryState(queryKey)?.isInvalidated).toBe(true);
    } finally {
      restore();
    }
  });

  it('prefetchVoucherDetail runs only requested read-only queries and omits expectedReversed on journal.get', async () => {
    const restore = installMockWindow();
    try {
      const qc = makeQueryClient();
      const voucherFn = vi.fn(async () => ({ id: V1, reversal: { id: J2, entryDate: '2026-12-01' } }));
      const journalFn = vi.fn(async () => ({ id: J1, reversal: null }));
      const now = 700_000;
      qc.setQueryData(['vouchers', 'get', { id: V1 }], { id: V1, reversal: null }, { updatedAt: now });
      qc.setQueryData(['journal', 'get', { id: J1 }], { id: J1, reversal: null }, { updatedAt: now });

      await prefetchVoucherDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          now: () => now + 1_000,
          getVoucherGetQueryOptions: (id) => ({ queryKey: ['vouchers', 'get', { id }], queryFn: voucherFn }),
          getJournalGetQueryOptions: (id) => ({ queryKey: ['journal', 'get', { id }], queryFn: journalFn }),
        },
        {
          voucherId: V1,
          journalEntryId: J1,
          warmVoucher: true,
          warmJournal: true,
          expectedVersion: undefined,
          expectedReversed: true,
        },
      );
      expect(voucherFn).toHaveBeenCalledTimes(1);
      expect(journalFn).not.toHaveBeenCalled();

      // Copy-only target skips vouchers.get.
      voucherFn.mockClear();
      await prefetchVoucherDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getVoucherGetQueryOptions: (id) => ({ queryKey: ['vouchers', 'get', { id }], queryFn: voucherFn }),
          getJournalGetQueryOptions: (id) => ({ queryKey: ['journal', 'get', { id }], queryFn: journalFn }),
        },
        {
          voucherId: V2,
          journalEntryId: J2,
          warmVoucher: false,
          warmJournal: true,
          expectedVersion: undefined,
          expectedReversed: undefined,
        },
      );
      expect(voucherFn).not.toHaveBeenCalled();
      expect(journalFn).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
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

  it('scheduleIdleVoucherWarm uses requestIdleCallback with 1500ms timeout, 300ms fallback, cap of 2, and cancels cleanly', async () => {
    vi.useFakeTimers();
    let capturedCb: (() => void) | null = null;
    let capturedTimeout: number | undefined;
    const cancelIdle = vi.fn();
    const restoreIdle = installMockWindow({
      requestIdleCallback: (cb, opts) => {
        capturedCb = cb;
        capturedTimeout = opts?.timeout;
        return 42;
      },
      cancelIdleCallback: cancelIdle,
    });

    const t1 = { voucherId: V1, journalEntryId: J1, warmVoucher: true, warmJournal: true, expectedVersion: undefined, expectedReversed: false };
    const t2 = { voucherId: V2, journalEntryId: J2, warmVoucher: true, warmJournal: true, expectedVersion: undefined, expectedReversed: false };
    const t3 = { voucherId: V3, journalEntryId: J3, warmVoucher: true, warmJournal: true, expectedVersion: undefined, expectedReversed: false };

    try {
      const warmed: string[] = [];
      const handle = scheduleIdleVoucherWarm({
        targets: [t1, t2, t3],
        onWarm: async (t) => {
          warmed.push(t.voucherId);
        },
      });
      expect(capturedTimeout).toBe(VOUCHERS_IDLE_WARM_TIMEOUT_MS);
      capturedCb?.();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(warmed).toEqual([V1, V2]);
      handle.cancel();

      const cancelledHandle = scheduleIdleVoucherWarm({
        targets: [t1],
        onWarm: () => undefined,
      });
      cancelledHandle.cancel();
      expect(cancelIdle).toHaveBeenCalledWith(42);
    } finally {
      restoreIdle();
    }

    const restoreFallback = installMockWindow({ requestIdleCallback: undefined });
    try {
      const warmed: string[] = [];
      scheduleIdleVoucherWarm({
        targets: [t1, t2],
        onWarm: async (t) => {
          warmed.push(t.voucherId);
        },
      });
      vi.advanceTimersByTime(VOUCHERS_IDLE_WARM_FALLBACK_MS - 1);
      expect(warmed).toEqual([]);
      vi.advanceTimersByTime(1);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(warmed).toEqual([V1, V2]);

      const hiddenWarm = vi.fn();
      const hiddenRestore = installMockWindow({ visibilityState: 'hidden' });
      try {
        scheduleIdleVoucherWarm({ targets: [t1], onWarm: hiddenWarm });
        vi.advanceTimersByTime(1_000);
        expect(hiddenWarm).not.toHaveBeenCalled();
      } finally {
        hiddenRestore();
      }
    } finally {
      restoreFallback();
    }
  });
});
