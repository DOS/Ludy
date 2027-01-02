// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Documents hover/focus-intent and idle top-2 detail prefetching (#14173).
import { readFileSync } from 'node:fs';
import { createLudyClient } from '@ludy/client';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DOCUMENTS_IDLE_WARM_FALLBACK_MS,
  DOCUMENTS_IDLE_WARM_TIMEOUT_MS,
  createHoverPrefetchScheduler,
  defaultDocumentExportsInput,
  defaultFilesBatchInput,
  defaultJournalGetInput,
  normalizeDocumentId,
  normalizeDocumentWarmTarget,
  prefetchDocumentDetail,
  scheduleIdleDocumentWarm,
  selectIdleWarmDocumentIds,
} from '../src/lib/documents-prefetch.ts';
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

const DOC_A = '11111111-1111-4111-8111-111111111111';
const DOC_B = '22222222-2222-4222-8222-222222222222';
const DOC_C = '33333333-3333-4333-8333-333333333333';
const FILE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FILE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const JOURNAL_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function filesBatchKey(sourceFileId: string) {
  return [['files', 'batch'], { input: { ids: [sourceFileId] }, type: 'query' }] as const;
}

function journalGetKey(journalEntryId: string) {
  return [['journal', 'get'], { input: { id: journalEntryId }, type: 'query' }] as const;
}

function exportsKey(documentId: string) {
  return [['documents', 'exports'], { input: { documentId }, type: 'query' }] as const;
}

describe('Documents query-key parity with DocumentPeekContent (#14173)', () => {
  it('reuses the exact queryKey shapes read by DocumentsPage preview drawer', () => {
    const documentsSource = readFileSync(
      new URL('../src/routes/documents.tsx', import.meta.url),
      'utf8',
    );
    const orpc = createTanstackQueryUtils(
      createLudyClient({ origin: 'http://localhost:3000', headers: () => ({}) }),
    );

    const drawerFilesOptions = orpc.files.batch.queryOptions({ input: { ids: [FILE_A] } });
    const prefetchFilesOptions = orpc.files.batch.queryOptions({
      input: defaultFilesBatchInput(FILE_A.toUpperCase()),
    });
    expect(prefetchFilesOptions.queryKey).toEqual(drawerFilesOptions.queryKey);

    const drawerJournalOptions = orpc.journal.get.queryOptions({ input: { id: JOURNAL_A } });
    const prefetchJournalOptions = orpc.journal.get.queryOptions({
      input: defaultJournalGetInput(JOURNAL_A.toUpperCase()),
    });
    expect(prefetchJournalOptions.queryKey).toEqual(drawerJournalOptions.queryKey);

    const drawerExportsOptions = orpc.documents.exports.queryOptions({ input: { documentId: DOC_A } });
    const prefetchExportsOptions = orpc.documents.exports.queryOptions({
      input: defaultDocumentExportsInput(DOC_A.toUpperCase()),
    });
    expect(prefetchExportsOptions.queryKey).toEqual(drawerExportsOptions.queryKey);

    expect(documentsSource).toContain('orpc.files.batch.queryOptions({ input: { ids: [activeDoc.sourceFileId] } })');
    expect(documentsSource).toContain('orpc.journal.get.queryOptions({ input: { id: activeDoc.journalEntryId } })');
    expect(documentsSource).toContain('orpc.documents.exports.queryOptions({ input: { documentId: activeDoc.id } })');
    expect(documentsSource).toContain('orpc.files.batch.queryOptions({ input: defaultFilesBatchInput(sourceFileId) })');
    expect(documentsSource).toContain('orpc.journal.get.queryOptions({ input: defaultJournalGetInput(journalEntryId) })');
    expect(documentsSource).toContain('orpc.documents.exports.queryOptions({ input: defaultDocumentExportsInput(documentId) })');
    expect(documentsSource).toContain('filesBatchSupported');
    expect(documentsSource).toContain('journalGetSupported');
    expect(documentsSource).toContain('exportsSupported && financeInstalled');
    expect(documentsSource).toContain('onPointerEnter=');
    expect(documentsSource).toContain('onPointerLeave=');
    expect(documentsSource).toContain('onFocus=');
    expect(documentsSource).toContain('onBlur=');
    expect(documentsSource).toContain('scheduleIdleDocumentWarm(');
  });
});

describe('normalizeDocumentId, normalizeDocumentWarmTarget, and selectIdleWarmDocumentIds (#14173)', () => {
  it('accepts valid UUIDs normalized to lowercase and rejects blanks or non-UUIDs', () => {
    expect(normalizeDocumentId(DOC_A.toUpperCase())).toBe(DOC_A);
    expect(normalizeDocumentId(`  ${DOC_B}  `)).toBe(DOC_B);
    expect(normalizeDocumentId('doc-1')).toBeNull();
    expect(normalizeDocumentId('')).toBeNull();
    expect(normalizeDocumentId('   ')).toBeNull();
    expect(normalizeDocumentId(null)).toBeNull();

    expect(
      normalizeDocumentWarmTarget({
        id: DOC_A.toUpperCase(),
        sourceFileId: 'bad-id',
        journalEntryId: JOURNAL_A.toUpperCase(),
      }),
    ).toEqual({
      id: DOC_A,
      sourceFileId: null,
      journalEntryId: JOURNAL_A,
    });
    expect(normalizeDocumentWarmTarget({ id: 'invalid' })).toBeNull();
  });

  it('caps idle warming at top 2 unique valid documents in visible order', () => {
    const items = [
      { id: 'not-a-uuid' },
      { id: DOC_A.toUpperCase() },
      { id: DOC_A },
      { id: DOC_B },
      { id: DOC_C },
    ];

    expect(selectIdleWarmDocumentIds(items)).toEqual([DOC_A, DOC_B]);
    expect(selectIdleWarmDocumentIds(items, 3)).toEqual([DOC_A, DOC_B, DOC_C]);
    expect(selectIdleWarmDocumentIds([])).toEqual([]);
    expect(selectIdleWarmDocumentIds([{ id: DOC_A }], 0)).toEqual([]);
    expect(selectIdleWarmDocumentIds([{ id: DOC_A }], -1)).toEqual([]);
  });
});

describe('createHoverPrefetchScheduler (#14173)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces hover intent, cancels on pointer leave, replaces on sweep, and stops on dispose', () => {
    vi.useFakeTimers();
    const triggered: string[] = [];
    const scheduler = createHoverPrefetchScheduler((id) => triggered.push(id));

    scheduler.schedule(DOC_A);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);

    scheduler.cancel(DOC_A);
    vi.advanceTimersByTime(50);
    expect(triggered).toEqual([]);

    scheduler.schedule(DOC_A);
    vi.advanceTimersByTime(40);
    scheduler.schedule(DOC_B);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(triggered).toEqual([DOC_B]);

    scheduler.schedule(DOC_C);
    scheduler.dispose();
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS * 2);
    expect(triggered).toEqual([DOC_B]);
  });
});

describe('prefetchDocumentDetail (#14173)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips during SSR, empty org, org mismatch, invalid id, cancelled, hidden tab, and Save-Data', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const fileFn = vi.fn().mockResolvedValue([]);
    const journalFn = vi.fn().mockResolvedValue(null);
    const exportsFn = vi.fn().mockResolvedValue([]);
    const doc = { id: DOC_A, sourceFileId: FILE_A, journalEntryId: JOURNAL_A };
    const optionBuilders = {
      getFileBatchQueryOptions: (id: string) => ({ queryKey: filesBatchKey(id), queryFn: fileFn }),
      getJournalGetQueryOptions: (id: string) => ({ queryKey: journalGetKey(id), queryFn: journalFn }),
      getExportsQueryOptions: (id: string) => ({ queryKey: exportsKey(id), queryFn: exportsFn }),
    };

    stubBrowserEnv({ hasWindow: false });
    await prefetchDocumentDetail(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', ...optionBuilders },
      doc,
    );

    stubBrowserEnv();
    await prefetchDocumentDetail(
      { queryClient: qc, orgSlug: '', getCurrentOrg: () => '', ...optionBuilders },
      doc,
    );
    await prefetchDocumentDetail(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'other', ...optionBuilders },
      doc,
    );
    await prefetchDocumentDetail(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => null, ...optionBuilders },
      doc,
    );
    await prefetchDocumentDetail(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', ...optionBuilders },
      { id: 'not-a-uuid', sourceFileId: FILE_A, journalEntryId: JOURNAL_A },
    );
    await prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        isCancelled: () => true,
        ...optionBuilders,
      },
      doc,
    );

    stubBrowserEnv({ visibilityState: 'hidden' });
    await prefetchDocumentDetail(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', ...optionBuilders },
      doc,
    );

    stubBrowserEnv({ saveData: true });
    await prefetchDocumentDetail(
      { queryClient: qc, orgSlug: 'acme', getCurrentOrg: () => 'acme', ...optionBuilders },
      doc,
    );

    expect(spy).not.toHaveBeenCalled();
    expect(fileFn).not.toHaveBeenCalled();
    expect(journalFn).not.toHaveBeenCalled();
    expect(exportsFn).not.toHaveBeenCalled();
  });

  it('prefetches supported queries with normalized IDs, staleTime >= 30s, and skips duplicate fetches', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const fileFn = vi.fn().mockResolvedValue([{ id: FILE_A }]);
    const journalFn = vi.fn().mockResolvedValue({ id: JOURNAL_A });
    const exportsFn = vi.fn().mockResolvedValue([{ id: 'exp-1' }]);

    const deps = {
      queryClient: qc,
      orgSlug: 'acme',
      getCurrentOrg: () => 'acme',
      staleTime: 5_000,
      getFileBatchQueryOptions: (id: string) => ({ queryKey: filesBatchKey(id), queryFn: fileFn }),
      getJournalGetQueryOptions: (id: string) => ({ queryKey: journalGetKey(id), queryFn: journalFn }),
      getExportsQueryOptions: (id: string) => ({ queryKey: exportsKey(id), queryFn: exportsFn }),
    };

    await prefetchDocumentDetail(deps, {
      id: DOC_A.toUpperCase(),
      sourceFileId: FILE_A.toUpperCase(),
      journalEntryId: JOURNAL_A.toUpperCase(),
    });

    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: filesBatchKey(FILE_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: journalGetKey(JOURNAL_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: exportsKey(DOC_A),
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        retry: expect.any(Function),
      }),
    );
    expect(fileFn).toHaveBeenCalledTimes(1);
    expect(journalFn).toHaveBeenCalledTimes(1);
    expect(exportsFn).toHaveBeenCalledTimes(1);

    await prefetchDocumentDetail(deps, {
      id: DOC_A,
      sourceFileId: FILE_A,
      journalEntryId: JOURNAL_A,
    });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(fileFn).toHaveBeenCalledTimes(1);
    expect(journalFn).toHaveBeenCalledTimes(1);
    expect(exportsFn).toHaveBeenCalledTimes(1);
  });

  it('skips missing optional IDs and unsupported query builders', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const fileFn = vi.fn().mockResolvedValue([]);
    const journalFn = vi.fn().mockResolvedValue(null);
    const exportsFn = vi.fn().mockResolvedValue([]);

    await prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getFileBatchQueryOptions: (id) => ({ queryKey: filesBatchKey(id), queryFn: fileFn }),
        getJournalGetQueryOptions: (id) => ({ queryKey: journalGetKey(id), queryFn: journalFn }),
        getExportsQueryOptions: undefined,
      },
      { id: DOC_A, sourceFileId: FILE_A, journalEntryId: null },
    );

    expect(fileFn).toHaveBeenCalledTimes(1);
    expect(journalFn).not.toHaveBeenCalled();
    expect(exportsFn).not.toHaveBeenCalled();
  });

  it('swallows failures independently, cools down error retries, and honors retries when an observer joins', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
    });
    let nowMs = 2_000_000;
    const failingJournalFn = vi.fn().mockRejectedValue(new Error('forbidden'));
    const fileFn = vi.fn().mockResolvedValue([{ id: FILE_A }]);
    const exportsFn = vi.fn().mockResolvedValue([]);

    await expect(
      prefetchDocumentDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          now: () => nowMs,
          getFileBatchQueryOptions: (id) => ({ queryKey: filesBatchKey(id), queryFn: fileFn }),
          getJournalGetQueryOptions: (id) => ({ queryKey: journalGetKey(id), queryFn: failingJournalFn }),
          getExportsQueryOptions: (id) => ({ queryKey: exportsKey(id), queryFn: exportsFn }),
        },
        { id: DOC_A, sourceFileId: FILE_A, journalEntryId: JOURNAL_A },
      ),
    ).resolves.toBeUndefined();

    expect(fileFn).toHaveBeenCalledTimes(1);
    expect(exportsFn).toHaveBeenCalledTimes(1);
    expect(failingJournalFn).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(filesBatchKey(FILE_A))).toEqual([{ id: FILE_A }]);
    expect(qc.getQueryState(journalGetKey(JOURNAL_A))?.status).toBe('error');

    const errState = qc.getQueryState(journalGetKey(JOURNAL_A));
    nowMs = (errState?.errorUpdatedAt ?? 0) + 1_000;
    await prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getJournalGetQueryOptions: (id) => ({ queryKey: journalGetKey(id), queryFn: failingJournalFn }),
      },
      { id: DOC_A, sourceFileId: null, journalEntryId: JOURNAL_A },
    );
    expect(failingJournalFn).toHaveBeenCalledTimes(1);

    nowMs = (errState?.errorUpdatedAt ?? 0) + ROUTE_PREFETCH_MIN_STALE_TIME_MS;
    await prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getJournalGetQueryOptions: (id) => ({ queryKey: journalGetKey(id), queryFn: failingJournalFn }),
      },
      { id: DOC_A, sourceFileId: null, journalEntryId: JOURNAL_A },
    );
    expect(failingJournalFn).toHaveBeenCalledTimes(2);

    // Observer joins an in-flight prefetch before it rejects: retry policy is honored.
    let rejectJoined!: (err: Error) => void;
    let joinedAttempts = 0;
    const joinedQueryFn = vi.fn(() => {
      joinedAttempts += 1;
      if (joinedAttempts === 1) {
        return new Promise<Array<{ id: string }>>((_resolve, reject) => {
          rejectJoined = reject;
        });
      }
      return Promise.resolve([{ id: FILE_B }]);
    });
    const prefetchPromise = prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getFileBatchQueryOptions: (id) => ({ queryKey: filesBatchKey(id), queryFn: joinedQueryFn }),
      },
      { id: DOC_B, sourceFileId: FILE_B, journalEntryId: null },
    );
    await Promise.resolve();
    const observer = new QueryObserver(qc, {
      queryKey: filesBatchKey(FILE_B),
      queryFn: joinedQueryFn,
      retry: 1,
      retryDelay: 0,
    });
    const unsub = observer.subscribe(() => undefined);
    rejectJoined(new Error('transient'));
    await prefetchPromise;
    expect(joinedAttempts).toBe(2);
    expect(qc.getQueryData(filesBatchKey(FILE_B))).toEqual([{ id: FILE_B }]);
    unsub();
  });

  it('skips invalidated entries within staleTime only when ignoreInvalidatedWithinStaleTime is true', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const exportsFn = vi.fn().mockResolvedValue([]);
    let nowMs = 1_000_000;

    await prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getExportsQueryOptions: (id) => ({ queryKey: exportsKey(id), queryFn: exportsFn }),
      },
      { id: DOC_A },
    );
    expect(exportsFn).toHaveBeenCalledTimes(1);

    await qc.invalidateQueries({ queryKey: exportsKey(DOC_A), exact: true });
    const state = qc.getQueryState(exportsKey(DOC_A));
    nowMs = (state?.dataUpdatedAt ?? 0) + 1_000;

    await prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        ignoreInvalidatedWithinStaleTime: true,
        getExportsQueryOptions: (id) => ({ queryKey: exportsKey(id), queryFn: exportsFn }),
      },
      { id: DOC_A },
    );
    expect(exportsFn).toHaveBeenCalledTimes(1);

    await prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        now: () => nowMs,
        getExportsQueryOptions: (id) => ({ queryKey: exportsKey(id), queryFn: exportsFn }),
      },
      { id: DOC_A },
    );
    expect(exportsFn).toHaveBeenCalledTimes(2);
  });

  it('re-applies mid-flight invalidation only in the same org and epoch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = exportsKey(DOC_A);
    let resolveFetch!: (value: Array<{ id: string }>) => void;

    const pending = prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => 'acme',
        getEpoch: () => 7,
        getExportsQueryOptions: (id) => ({
          queryKey: exportsKey(id),
          queryFn: () =>
            new Promise<Array<{ id: string }>>((resolve) => {
              resolveFetch = resolve;
            }),
        }),
      },
      { id: DOC_A },
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: key, exact: true });
    resolveFetch([{ id: 'exp-1' }]);
    await pending;
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const keyOther = exportsKey(DOC_B);
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let activeOrg = 'acme';
    let resolveOther!: (value: Array<{ id: string }>) => void;
    const otherPending = prefetchDocumentDetail(
      {
        queryClient: qc,
        orgSlug: 'acme',
        getCurrentOrg: () => activeOrg,
        getEpoch: () => 7,
        getExportsQueryOptions: (id) => ({
          queryKey: exportsKey(id),
          queryFn: () =>
            new Promise<Array<{ id: string }>>((resolve) => {
              resolveOther = resolve;
            }),
        }),
      },
      { id: DOC_B },
    );
    await Promise.resolve();
    await qc.invalidateQueries({ queryKey: keyOther, exact: true });
    invalidateSpy.mockClear();
    activeOrg = 'other';
    resolveOther([{ id: 'exp-2' }]);
    await otherPending;
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const key = exportsKey(DOC_A);
      qc.setQueryData(key, [{ id: 'exp-initial' }]);
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchDocumentDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getExportsQueryOptions: (id) => ({
            queryKey: exportsKey(id),
            queryFn: async () => {
              fetchCalls += 1;
              return [{ id: 'exp-refreshed' }];
            },
          }),
        },
        { id: DOC_A },
      );

      // Immediately after starting offline, query-core pauses the fetch and our guard clears
      // isInvalidated so a mid-flight invalidation still dispatches.
      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      // If an offline paused prefetch of an already-invalidated query is cancelled with revert: false,
      // isInvalidated must remain true after the cancellation settles.
      const keyCancel = exportsKey(DOC_B);
      qc.setQueryData(keyCancel, [{ id: 'exp-b-initial' }]);
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchDocumentDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getEpoch: () => 1,
          getExportsQueryOptions: (id) => ({
            queryKey: exportsKey(id),
            queryFn: async () => [{ id: 'exp-b-never' }],
          }),
        },
        { id: DOC_B },
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);
    } finally {
      onlineManager.setOnline(true);
      qc.unmount();
    }
  });

  it('swallows synchronous throws from option builders', async () => {
    stubBrowserEnv();
    const qc = new QueryClient();
    const exportsFn = vi.fn().mockResolvedValue([]);

    await expect(
      prefetchDocumentDetail(
        {
          queryClient: qc,
          orgSlug: 'acme',
          getCurrentOrg: () => 'acme',
          getFileBatchQueryOptions: () => {
            throw new Error('builder failed');
          },
          getExportsQueryOptions: (id) => ({ queryKey: exportsKey(id), queryFn: exportsFn }),
        },
        { id: DOC_A, sourceFileId: FILE_A },
      ),
    ).resolves.toBeUndefined();
    expect(exportsFn).toHaveBeenCalledTimes(1);
  });
});

describe('scheduleIdleDocumentWarm (#14173)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips scheduling when empty, tab is hidden, or Save-Data is enabled', () => {
    const requestIdleCallback = vi.fn(() => 99);
    const onWarm = vi.fn();

    stubBrowserEnv({ windowExtra: { requestIdleCallback } });
    scheduleIdleDocumentWarm({ ids: [], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ visibilityState: 'hidden', windowExtra: { requestIdleCallback } });
    scheduleIdleDocumentWarm({ ids: [DOC_A], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    stubBrowserEnv({ saveData: true, windowExtra: { requestIdleCallback } });
    scheduleIdleDocumentWarm({ ids: [DOC_A], onWarm });
    expect(requestIdleCallback).not.toHaveBeenCalled();
  });

  it('uses requestIdleCallback when available, caps at 2 documents, and cancels cleanly', async () => {
    let nextHandle = 41;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(DOCUMENTS_IDLE_WARM_TIMEOUT_MS);
      nextHandle += 1;
      return nextHandle;
    });
    stubBrowserEnv({ windowExtra: { requestIdleCallback, cancelIdleCallback } });
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const handle = scheduleIdleDocumentWarm({
      ids: [DOC_A, DOC_B, DOC_C],
      onWarm,
    });
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(onWarm).not.toHaveBeenCalled();

    const idleCb = requestIdleCallback.mock.calls[0]?.[0];
    idleCb?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(onWarm).toHaveBeenCalledTimes(2);
    expect(onWarm.mock.calls.map((c) => c[0])).toEqual([DOC_A, DOC_B]);

    const handle2 = scheduleIdleDocumentWarm({ ids: [DOC_A], onWarm });
    handle2.cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(43);
    handle.cancel();
  });

  it('falls back to setTimeout(300) and stops if cancelled, hidden, or Save-Data enables', async () => {
    vi.useFakeTimers();
    stubBrowserEnv();
    const onWarm = vi.fn().mockResolvedValue(undefined);

    const cancelledHandle = scheduleIdleDocumentWarm({
      ids: [DOC_A, DOC_B],
      onWarm,
    });
    vi.advanceTimersByTime(DOCUMENTS_IDLE_WARM_FALLBACK_MS - 1);
    expect(onWarm).not.toHaveBeenCalled();
    cancelledHandle.cancel();
    vi.advanceTimersByTime(50);
    expect(onWarm).not.toHaveBeenCalled();

    let visible = true;
    const visHandle = scheduleIdleDocumentWarm({
      ids: [DOC_A, DOC_B],
      isVisible: () => visible,
      onWarm: async (id) => {
        onWarm(id);
        visible = false;
      },
    });
    await vi.advanceTimersByTimeAsync(DOCUMENTS_IDLE_WARM_FALLBACK_MS);
    expect(onWarm).toHaveBeenCalledTimes(1);
    expect(onWarm).toHaveBeenCalledWith(DOC_A);
    visHandle.cancel();

    const saveDataWarm = vi.fn().mockResolvedValue(undefined);
    let saveData = false;
    const sdHandle = scheduleIdleDocumentWarm({
      ids: [DOC_A, DOC_B],
      isSaveData: () => saveData,
      onWarm: async (id) => {
        saveDataWarm(id);
        saveData = true;
      },
    });
    await vi.advanceTimersByTimeAsync(DOCUMENTS_IDLE_WARM_FALLBACK_MS);
    expect(saveDataWarm).toHaveBeenCalledTimes(1);
    expect(saveDataWarm).toHaveBeenCalledWith(DOC_A);
    sdHandle.cancel();
  });
});
