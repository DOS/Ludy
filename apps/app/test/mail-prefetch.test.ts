// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Mail hover/focus-intent and idle top-2 thread detail prefetching (#14292).
import { readFileSync } from 'node:fs';
import { createLudyClient } from '@ludy/client';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bumpCacheEpoch, getCacheEpoch } from '../src/lib/cache-epoch.ts';
import {
  MAIL_IDLE_WARM_FALLBACK_MS,
  MAIL_IDLE_WARM_MAX,
  MAIL_IDLE_WARM_TIMEOUT_MS,
  MAIL_PREFETCH_MAX_ENTRIES,
  MAIL_PREFETCH_TTL_MS,
  createHoverPrefetchScheduler,
  defaultMailThreadGetInput,
  invalidateAllMailPrefetch,
  invalidateMailPrefetchMailbox,
  invalidateMailPrefetchOrg,
  mailThreadHoverKey,
  mailThreadScopeKey,
  normalizeMailUuid,
  prefetchMailThread,
  scheduleIdleMailWarm,
  selectIdleWarmMailTargets,
  shouldSkipMailPrefetchForConnection,
  type MailThreadWarmTarget,
} from '../src/lib/mail-prefetch.ts';
import { ROUTE_PREFETCH_DELAY_MS } from '../src/lib/route-prefetch.ts';

function stubBrowserEnv(
  options: {
    hasWindow?: boolean;
    saveData?: boolean;
    effectiveType?: string | undefined;
    visibilityState?: 'visible' | 'hidden';
    windowExtra?: Record<string, unknown>;
  } = {},
) {
  const {
    hasWindow = true,
    saveData = false,
    effectiveType = '4g',
    visibilityState = 'visible',
    windowExtra = {},
  } = options;
  vi.stubGlobal('window', hasWindow ? { ...windowExtra } : undefined);
  vi.stubGlobal('navigator', {
    connection: { saveData, effectiveType },
  });
  vi.stubGlobal('document', { visibilityState });
}

const MB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const T_1 = '11111111-1111-4111-8111-111111111111';
const T_2 = '22222222-2222-4222-8222-222222222222';
const T_3 = '33333333-3333-4333-8333-333333333333';
const T_4 = '44444444-4444-4444-8444-444444444444';

function makeTarget(
  overrides: Partial<MailThreadWarmTarget> = {},
): MailThreadWarmTarget {
  return {
    threadId: T_1,
    mailboxId: MB_A,
    unreadCount: 1,
    isFlagged: false,
    isImportant: false,
    messageCount: 2,
    lastMessageAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
    ...overrides,
  };
}

function mailThreadQueryKey(threadId: string) {
  return [['mail', 'threadGet'], { input: { threadId }, type: 'query' }] as const;
}

describe('Mail query-key parity and security boundary (#14292)', () => {
  it('matches mail.tsx threadGet queryKey and never references preview tickets, remote images, or attachment downloads', () => {
    const mailPrefetchSource = readFileSync(
      new URL('../src/lib/mail-prefetch.ts', import.meta.url),
      'utf8',
    );
    const mailRouteSource = readFileSync(
      new URL('../src/routes/mail.tsx', import.meta.url),
      'utf8',
    );
    const threadListSource = readFileSync(
      new URL('../src/components/mail/mail-thread-list.tsx', import.meta.url),
      'utf8',
    );
    const routerSource = readFileSync(
      new URL('../src/router.tsx', import.meta.url),
      'utf8',
    );
    const cacheIdbSource = readFileSync(
      new URL('../src/lib/query-cache-idb.ts', import.meta.url),
      'utf8',
    );

    const orpc = createTanstackQueryUtils(
      createLudyClient({ origin: 'http://localhost:3000', headers: () => ({}) }),
    );
    expect(
      orpc.mail.threadGet.queryOptions({ input: defaultMailThreadGetInput(T_1.toUpperCase()) })
        .queryKey,
    ).toEqual(orpc.mail.threadGet.queryKey({ input: { threadId: T_1 } }));

    // Only code (strip comments) must never touch preview tickets, remote image flags, or attachment downloads.
    const codeOnly = mailPrefetchSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(codeOnly).not.toContain('messagePreviewTicket');
    expect(codeOnly).not.toContain('allowRemoteImages');
    expect(codeOnly).not.toContain('attachmentDownload');
    expect(codeOnly).not.toContain('/api/mail/message-preview');

    expect(mailRouteSource).toContain('orpc.mail.threadGet.queryOptions({ input: defaultMailThreadGetInput(threadId) })');
    expect(mailRouteSource).toContain('scheduleIdleMailWarm(');
    expect(mailRouteSource).toContain('invalidateMailPrefetchMailbox(');
    expect(mailRouteSource).toContain('invalidateMailPrefetchOrg(');
    expect(threadListSource).toContain('onThreadPrefetchStart');
    expect(threadListSource).toContain('onThreadPrefetchCancel');
    expect(threadListSource).toContain('onPointerEnter');
    expect(threadListSource).toContain('onPointerLeave');
    expect(threadListSource).toContain('onFocus');
    expect(threadListSource).toContain('onBlur');
    expect(routerSource).toContain('invalidateAllMailPrefetch(queryClient)');
    expect(cacheIdbSource).toContain('invalidateAllMailPrefetch(');
  });
});

describe('UUID normalization, scope keys, connection checks, and idle target selection (#14292)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes valid UUIDs and builds collision-free scoped keys', () => {
    expect(normalizeMailUuid(T_1.toUpperCase())).toBe(T_1);
    expect(normalizeMailUuid(`  ${T_2}  `)).toBe(T_2);
    expect(normalizeMailUuid('bad-id')).toBeNull();
    expect(normalizeMailUuid('')).toBeNull();
    expect(normalizeMailUuid(null)).toBeNull();

    expect(mailThreadHoverKey(MB_A.toUpperCase(), T_1.toUpperCase())).toBe(`mail:${MB_A}:${T_1}`);
    expect(mailThreadHoverKey('bad', T_1)).toBeNull();
    expect(mailThreadHoverKey(MB_A, 'bad')).toBeNull();

    const keyA = mailThreadScopeKey({ orgId: 'org:1', userId: 'u1', mailboxId: MB_A, threadId: T_1, sessionEpoch: 1 });
    const keyB = mailThreadScopeKey({ orgId: 'org', userId: '1:u1', mailboxId: MB_A, threadId: T_1, sessionEpoch: 1 });
    const keyC = mailThreadScopeKey({ orgId: 'org:1', userId: 'u1', mailboxId: MB_A, threadId: T_1, sessionEpoch: 2 });
    const keyD = mailThreadScopeKey({ orgId: 'org:1', userId: 'u1', mailboxId: MB_B, threadId: T_1, sessionEpoch: 1 });
    expect(new Set([keyA, keyB, keyC, keyD]).size).toBe(4);
  });

  it('skips prefetch on save-data and slow-2g / 2g connections', () => {
    stubBrowserEnv({ saveData: true, effectiveType: '4g' });
    expect(shouldSkipMailPrefetchForConnection()).toBe(true);

    stubBrowserEnv({ saveData: false, effectiveType: 'slow-2g' });
    expect(shouldSkipMailPrefetchForConnection()).toBe(true);

    stubBrowserEnv({ saveData: false, effectiveType: '2g' });
    expect(shouldSkipMailPrefetchForConnection()).toBe(true);

    stubBrowserEnv({ saveData: false, effectiveType: '3g' });
    expect(shouldSkipMailPrefetchForConnection()).toBe(false);

    stubBrowserEnv({ saveData: false, effectiveType: '4g' });
    expect(shouldSkipMailPrefetchForConnection()).toBe(false);
  });

  it('selects at most top 2 visible unopened valid threads', () => {
    expect(MAIL_IDLE_WARM_MAX).toBe(2);
    const items = [
      { id: 'not-a-uuid', mailboxId: MB_A },
      { id: T_1, mailboxId: MB_A, unreadCount: 1 },
      { id: T_2.toUpperCase(), mailboxId: MB_A.toUpperCase(), unreadCount: 0, isFlagged: true },
      { id: T_2, mailboxId: MB_A, unreadCount: 3 },
      { id: T_3, mailboxId: MB_A, unreadCount: 0 },
      { id: T_4, mailboxId: MB_A, unreadCount: 2 },
    ];

    expect(selectIdleWarmMailTargets(items, T_1).map((t) => t.threadId)).toEqual([T_2, T_3]);
    expect(selectIdleWarmMailTargets(items, null).map((t) => t.threadId)).toEqual([T_1, T_2]);
    expect(selectIdleWarmMailTargets(items, null, 0)).toEqual([]);
  });
});

describe('prefetchMailThread (#14292)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    invalidateAllMailPrefetch();
    vi.unstubAllGlobals();
  });

  it('guards SSR, org mismatch, mailbox mismatch, hidden tab, save-data, and slow-2g', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryFn = vi.fn(async () => ({ thread: { id: T_1, mailboxId: MB_A } }));
    const getQueryOptions = (threadId: string) => ({ queryKey: mailThreadQueryKey(threadId), queryFn });

    stubBrowserEnv({ hasWindow: false });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();

    stubBrowserEnv({ hasWindow: true });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'other', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();

    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget({ mailboxId: MB_B }),
    );
    expect(queryFn).not.toHaveBeenCalled();

    stubBrowserEnv({ visibilityState: 'hidden' });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();

    stubBrowserEnv({ saveData: true });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();

    stubBrowserEnv({ effectiveType: '2g' });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('dedupes in-flight requests, reuses fresh cache hits, and refetches on metadata mismatch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let version = 1;
    let resolveFirst!: (v: unknown) => void;
    const queryFn = vi.fn(() => {
      if (version === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        thread: {
          id: T_1,
          mailboxId: MB_A,
          unreadCount: 0,
          isFlagged: true,
          isImportant: false,
          messageCount: 2,
          lastMessageAt: '2026-12-20T10:00:00.000Z',
          updatedAt: '2026-12-20T10:00:02.000Z',
        },
        messages: [],
      });
    });
    const deps = {
      queryClient: qc,
      orgSlug: 'acme',
      userId: 'u1',
      mailboxId: MB_A,
      getCurrentOrg: () => 'acme',
      getQueryOptions: (threadId: string) => ({ queryKey: mailThreadQueryKey(threadId), queryFn }),
    };

    const t1 = makeTarget({ updatedAt: '2026-12-20T10:00:01.000Z', unreadCount: 1 });
    const p1 = prefetchMailThread(deps, t1);
    const p2 = prefetchMailThread(deps, t1);
    expect(queryFn).toHaveBeenCalledTimes(1);

    resolveFirst({
      thread: {
        id: T_1,
        mailboxId: MB_A,
        unreadCount: 1,
        isFlagged: false,
        isImportant: false,
        messageCount: 2,
        lastMessageAt: '2026-12-20T10:00:00.000Z',
        updatedAt: '2026-12-20T10:00:01.000Z',
      },
      messages: [],
    });
    await Promise.all([p1, p2]);

    // Same metadata within TTL -> cache hit, no extra fetch.
    await prefetchMailThread(deps, t1);
    expect(queryFn).toHaveBeenCalledTimes(1);

    // Metadata changed -> invalidates and refetches.
    version = 2;
    await prefetchMailThread(deps, makeTarget({ updatedAt: '2026-12-20T10:00:02.000Z', unreadCount: 0, isFlagged: true }));
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('never leaks cached data across userId changes on the same threadId', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let callUser = 'user-1';
    const queryFn = vi.fn(async () => ({
      thread: { id: T_1, mailboxId: MB_A, owner: callUser },
      messages: [],
    }));

    await prefetchMailThread(
      {
        queryClient: qc,
        orgSlug: 'acme',
        userId: 'user-1',
        mailboxId: MB_A,
        getCurrentOrg: () => 'acme',
        getQueryOptions: (threadId: string) => ({ queryKey: mailThreadQueryKey(threadId), queryFn }),
      },
      makeTarget(),
    );
    expect(queryFn).toHaveBeenCalledTimes(1);

    callUser = 'user-2';
    await prefetchMailThread(
      {
        queryClient: qc,
        orgSlug: 'acme',
        userId: 'user-2',
        mailboxId: MB_A,
        getCurrentOrg: () => 'acme',
        getQueryOptions: (threadId: string) => ({ queryKey: mailThreadQueryKey(threadId), queryFn }),
      },
      makeTarget(),
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData<{ thread: { owner: string } }>(mailThreadQueryKey(T_1))?.thread.owner).toBe('user-2');
  });

  it('aborts unobserved in-flight prefetch on mailbox invalidation without leaving empty error state', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let capturedSignal: AbortSignal | undefined;
    let rejectFn!: (err: unknown) => void;

    const p = prefetchMailThread(
      {
        queryClient: qc,
        orgSlug: 'acme',
        userId: 'u1',
        mailboxId: MB_A,
        getCurrentOrg: () => 'acme',
        getQueryOptions: (threadId: string) => ({
          queryKey: mailThreadQueryKey(threadId),
          queryFn: ({ signal }: { signal: AbortSignal }) => {
            capturedSignal = signal;
            return new Promise((_resolve, reject) => {
              rejectFn = reject;
              signal.addEventListener('abort', () => {
                reject(new DOMException('aborted', 'AbortError'));
              });
            });
          },
        }),
      },
      makeTarget(),
    );

    invalidateMailPrefetchMailbox(qc, 'acme', MB_A);
    expect(capturedSignal?.aborted).toBe(true);
    rejectFn(new DOMException('aborted', 'AbortError'));
    await p;

    // Empty aborted query must be removed (errorUpdateCount === 0 / undefined state).
    expect(qc.getQueryState(mailThreadQueryKey(T_1))).toBeUndefined();
  });

  it('does NOT abort an in-flight prefetch if an observer joined mid-flight', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let capturedSignal: AbortSignal | undefined;
    let resolveFirst!: (v: unknown) => void;
    let callCount = 0;

    const makeOpts = (threadId: string) => ({
      queryKey: mailThreadQueryKey(threadId),
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        callCount += 1;
        if (callCount === 1) {
          capturedSignal = signal;
          return new Promise((resolve, reject) => {
            resolveFirst = resolve;
            signal.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'));
            });
          });
        }
        return Promise.resolve({ thread: { id: T_1, mailboxId: MB_A, refreshed: true }, messages: [] });
      },
    });

    const p = prefetchMailThread(
      {
        queryClient: qc,
        orgSlug: 'acme',
        userId: 'u1',
        mailboxId: MB_A,
        getCurrentOrg: () => 'acme',
        getQueryOptions: makeOpts,
      },
      makeTarget(),
    );

    // User opens the thread and joins the in-flight fetch before invalidation fires.
    const observer = new QueryObserver(qc, makeOpts(T_1));
    const unsub = observer.subscribe(() => undefined);
    try {
      invalidateMailPrefetchMailbox(qc, 'acme', MB_A);
      expect(capturedSignal?.aborted).toBe(false);

      resolveFirst({ thread: { id: T_1, mailboxId: MB_A }, messages: [] });
      await p;
      expect(qc.getQueryData(mailThreadQueryKey(T_1))).toMatchObject({
        thread: { id: T_1, mailboxId: MB_A },
        messages: [],
      });
    } finally {
      unsub();
    }
  });

  it('removes empty errored query after failed opportunistic prefetch and throttles retry for staleTime', async () => {
    stubBrowserEnv();
    let clock = 10_000;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 0 } } });
    const queryFn = vi.fn(async () => {
      throw new Error('network error');
    });
    const deps = {
      queryClient: qc,
      orgSlug: 'acme',
      userId: 'u1',
      mailboxId: MB_A,
      now: () => clock,
      getCurrentOrg: () => 'acme',
      getQueryOptions: (threadId: string) => ({ queryKey: mailThreadQueryKey(threadId), queryFn }),
    };

    await prefetchMailThread(deps, makeTarget());
    expect(queryFn).toHaveBeenCalledTimes(1);
    // Removed so opening the thread later shows loading instead of errorUpdateCount > 0 dead link.
    expect(qc.getQueryState(mailThreadQueryKey(T_1))).toBeUndefined();

    // Retry suppressed during backoff window.
    await prefetchMailThread(deps, makeTarget());
    expect(queryFn).toHaveBeenCalledTimes(1);

    // Allowed again once TTL backoff expires.
    clock += MAIL_PREFETCH_TTL_MS + 1;
    await prefetchMailThread(deps, makeTarget());
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('does not record error backoff when an observer cancels and reverts the query to pending mid-flight', async () => {
    stubBrowserEnv();
    const clock = 10_000;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let callCount = 0;
    const queryFn = vi.fn(({ signal }: { signal: AbortSignal }) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      }
      return Promise.resolve({ thread: { id: T_1, mailboxId: MB_A }, messages: [] });
    });
    const makeOpts = (threadId: string) => ({ queryKey: mailThreadQueryKey(threadId), queryFn });
    const deps = {
      queryClient: qc,
      orgSlug: 'acme',
      userId: 'u1',
      mailboxId: MB_A,
      now: () => clock,
      getCurrentOrg: () => 'acme',
      getQueryOptions: makeOpts,
    };

    const p = prefetchMailThread(deps, makeTarget());
    const observer = new QueryObserver(qc, makeOpts(T_1));
    const unsub = observer.subscribe(() => undefined);
    const cancelPromise = qc.cancelQueries(
      { queryKey: mailThreadQueryKey(T_1), exact: true },
      { revert: true },
    );
    // Detach synchronously so hasObservers is false when prefetchMailThread resumes after abort.
    unsub();
    await cancelPromise;
    await p;

    expect(qc.getQueryState(mailThreadQueryKey(T_1))?.status).toBe('pending');
    expect(queryFn).toHaveBeenCalledTimes(1);

    // No error backoff was recorded, so an immediate retry proceeds without waiting for TTL.
    await prefetchMailThread(deps, makeTarget());
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(mailThreadQueryKey(T_1))?.status).toBe('success');
  });

  it('invalidates cached entries on mailbox switch and removes unobserved entries on org switch', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const makeOpts = (threadId: string) => ({
      queryKey: mailThreadQueryKey(threadId),
      queryFn: async () => ({ thread: { id: threadId, mailboxId: MB_A }, messages: [] }),
    });
    const deps = {
      queryClient: qc,
      orgSlug: 'acme',
      userId: 'u1',
      mailboxId: MB_A,
      getCurrentOrg: () => 'acme',
      getQueryOptions: makeOpts,
    };

    await prefetchMailThread(deps, makeTarget({ threadId: T_1 }));
    expect(qc.getQueryState(mailThreadQueryKey(T_1))?.isInvalidated).toBe(false);
    invalidateMailPrefetchMailbox(qc, 'acme', MB_A);
    expect(qc.getQueryState(mailThreadQueryKey(T_1))?.isInvalidated).toBe(true);

    await prefetchMailThread(deps, makeTarget({ threadId: T_2 }));
    expect(qc.getQueryData(mailThreadQueryKey(T_2))).toBeDefined();
    invalidateMailPrefetchOrg(qc, 'acme');
    expect(qc.getQueryData(mailThreadQueryKey(T_2))).toBeUndefined();
  });

  it('evicts oldest unobserved entries past maxEntries while keeping observed entries', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const makeOpts = (threadId: string) => ({
      queryKey: mailThreadQueryKey(threadId),
      queryFn: async () => ({ thread: { id: threadId, mailboxId: MB_A }, messages: [] }),
    });
    const deps = {
      queryClient: qc,
      orgSlug: 'acme',
      userId: 'u1',
      mailboxId: MB_A,
      maxEntries: 2,
      getCurrentOrg: () => 'acme',
      getQueryOptions: makeOpts,
    };

    // Prefetch T_1 first so it enters state.lru, then attach an observer without triggering a refetch.
    await prefetchMailThread(deps, makeTarget({ threadId: T_1 }));
    const observer = new QueryObserver(qc, { ...makeOpts(T_1), staleTime: Infinity });
    const unsub = observer.subscribe(() => undefined);
    try {
      await prefetchMailThread(deps, makeTarget({ threadId: T_2 }));
      await prefetchMailThread(deps, makeTarget({ threadId: T_3 }));

      expect(qc.getQueryData(mailThreadQueryKey(T_1))).toBeDefined();
      expect(qc.getQueryData(mailThreadQueryKey(T_3))).toBeDefined();

      await prefetchMailThread(deps, makeTarget({ threadId: T_4 }));
      expect(qc.getQueryData(mailThreadQueryKey(T_2))).toBeUndefined();
      expect(qc.getQueryData(mailThreadQueryKey(T_4))).toBeDefined();
    } finally {
      unsub();
    }
  });

  it('removes unobserved expired queries from QueryClient while keeping observed and still-referenced entries', async () => {
    stubBrowserEnv();
    let clock = 10_000;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const makeOpts = (threadId: string) => ({
      queryKey: mailThreadQueryKey(threadId),
      queryFn: async () => ({ thread: { id: threadId, mailboxId: MB_A }, messages: [] }),
    });
    const baseDeps = {
      queryClient: qc,
      orgSlug: 'acme',
      mailboxId: MB_A,
      maxEntries: 10,
      now: () => clock,
      getCurrentOrg: () => 'acme',
      getQueryOptions: makeOpts,
    };

    // T_1 is prefetched by user-1 (expires at 10_000 + TTL).
    await prefetchMailThread({ ...baseDeps, userId: 'user-1' }, makeTarget({ threadId: T_1 }));
    // T_2 is prefetched first so it enters state.lru, then observed with staleTime: Infinity so
    // expiry hits the !hasObservers guard rather than the dataUpdatedAt refresh guard.
    await prefetchMailThread({ ...baseDeps, userId: 'user-1' }, makeTarget({ threadId: T_2 }));
    const observer = new QueryObserver(qc, { ...makeOpts(T_2), staleTime: Infinity });
    const unsub = observer.subscribe(() => undefined);
    try {
      // T_3 is prefetched by user-1 and has no observer (should be evicted once expired).
      await prefetchMailThread({ ...baseDeps, userId: 'user-1' }, makeTarget({ threadId: T_3 }));

      // user-2 refreshes T_1 later so T_1 shares a live lru ref after user-1's entry expires.
      clock += 10_000;
      await prefetchMailThread({ ...baseDeps, userId: 'user-2' }, makeTarget({ threadId: T_1 }));

      // Advance past user-1's expiry while user-2's T_1 entry is still unexpired.
      clock = 10_000 + MAIL_PREFETCH_TTL_MS + 1;
      await prefetchMailThread({ ...baseDeps, userId: 'user-2' }, makeTarget({ threadId: T_4 }));

      expect(qc.getQueryState(mailThreadQueryKey(T_3))).toBeUndefined();
      expect(qc.getQueryData(mailThreadQueryKey(T_2))).toBeDefined();
      expect(qc.getQueryData(mailThreadQueryKey(T_1))).toBeDefined();
      expect(qc.getQueryData(mailThreadQueryKey(T_4))).toBeDefined();
    } finally {
      unsub();
    }
  });

  it('skips expiry eviction when QueryClient data was refreshed after the prefetch completed', async () => {
    stubBrowserEnv();
    let clock = 10_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const makeOpts = (threadId: string) => ({
      queryKey: mailThreadQueryKey(threadId),
      queryFn: async () => ({ thread: { id: threadId, mailboxId: MB_A }, messages: [] }),
    });
    const deps = {
      queryClient: qc,
      orgSlug: 'acme',
      userId: 'user-1',
      mailboxId: MB_A,
      maxEntries: 10,
      now: () => clock,
      getCurrentOrg: () => 'acme',
      getQueryOptions: makeOpts,
    };

    try {
      await prefetchMailThread(deps, makeTarget({ threadId: T_1 }));

      // Simulate an observer opening T_1, refetching newer data, and closing T_1.
      const observer = new QueryObserver(qc, makeOpts(T_1));
      const unsub = observer.subscribe(() => undefined);
      clock += 10_000;
      await qc.refetchQueries({ queryKey: mailThreadQueryKey(T_1), exact: true });
      unsub();

      // Registry entry is now expired, but QueryClient holds newer dataUpdatedAt.
      clock = 10_000 + MAIL_PREFETCH_TTL_MS + 1;
      await prefetchMailThread(deps, makeTarget({ threadId: T_2 }));

      expect(qc.getQueryData(mailThreadQueryKey(T_1))).toBeDefined();
      expect(qc.getQueryData(mailThreadQueryKey(T_2))).toBeDefined();
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('removes unobserved query started before a mid-flight cache epoch bump', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolveFn!: (v: unknown) => void;
    const startEpoch = getCacheEpoch(qc);

    const p = prefetchMailThread(
      {
        queryClient: qc,
        orgSlug: 'acme',
        userId: 'u1',
        mailboxId: MB_A,
        getCurrentOrg: () => 'acme',
        getEpoch: () => getCacheEpoch(qc),
        getQueryOptions: (threadId: string) => ({
          queryKey: mailThreadQueryKey(threadId),
          queryFn: () =>
            new Promise((resolve) => {
              resolveFn = resolve;
            }),
        }),
      },
      makeTarget(),
    );

    expect(bumpCacheEpoch(qc)).toBeGreaterThan(startEpoch);
    resolveFn({ thread: { id: T_1, mailboxId: MB_A }, messages: [] });
    await p;
    expect(qc.getQueryData(mailThreadQueryKey(T_1))).toBeUndefined();
  });

  it('keeps constants bounded and sensible', () => {
    expect(MAIL_PREFETCH_MAX_ENTRIES).toBeGreaterThan(0);
    expect(MAIL_PREFETCH_TTL_MS).toBeGreaterThanOrEqual(30_000);
  });

  it('tracks mid-flight invalidation and restores prior invalidation when an invalidated query starts paused offline (#14339)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      const targetA = makeTarget({ threadId: T_1 });
      const key = mailThreadQueryKey(T_1);
      qc.setQueryData(key, {
        thread: {
          id: T_1,
          mailboxId: MB_A,
          unreadCount: 1,
          isFlagged: false,
          isImportant: false,
          messageCount: 2,
          lastMessageAt: '2026-12-20T10:00:00.000Z',
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
        messages: [],
      });
      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(false);
      let fetchCalls = 0;
      const pending = prefetchMailThread(
        {
          queryClient: qc,
          orgSlug: 'acme',
          userId: 'u1',
          mailboxId: MB_A,
          getCurrentOrg: () => 'acme',
          getEpoch: () => getCacheEpoch(qc),
          getQueryOptions: (threadId: string) => ({
            queryKey: mailThreadQueryKey(threadId),
            queryFn: async () => {
              fetchCalls += 1;
              return { thread: { id: T_1, mailboxId: MB_A }, messages: [] };
            },
          }),
        },
        targetA,
      );

      expect(qc.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

      await qc.invalidateQueries({ queryKey: key, exact: true });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      onlineManager.setOnline(true);
      await pending;
      expect(fetchCalls).toBe(1);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

      const targetB = makeTarget({ threadId: T_2 });
      const keyCancel = mailThreadQueryKey(T_2);
      qc.setQueryData(keyCancel, {
        thread: {
          id: T_2,
          mailboxId: MB_A,
          unreadCount: 1,
          isFlagged: false,
          isImportant: false,
          messageCount: 2,
          lastMessageAt: '2026-12-20T10:00:00.000Z',
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
        messages: [],
      });
      await qc.invalidateQueries({ queryKey: keyCancel, exact: true });
      onlineManager.setOnline(false);
      const cancelledPending = prefetchMailThread(
        {
          queryClient: qc,
          orgSlug: 'acme',
          userId: 'u1',
          mailboxId: MB_A,
          getCurrentOrg: () => 'acme',
          getEpoch: () => getCacheEpoch(qc),
          getQueryOptions: (threadId: string) => ({
            queryKey: mailThreadQueryKey(threadId),
            queryFn: async () => ({ thread: { id: T_2, mailboxId: MB_A }, messages: [] }),
          }),
        },
        targetB,
      );
      expect(qc.getQueryState(keyCancel)?.fetchStatus).toBe('paused');
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(false);
      await qc.cancelQueries({ queryKey: keyCancel, exact: true }, { revert: false });
      await cancelledPending;
      expect(qc.getQueryState(keyCancel)?.isInvalidated).toBe(true);

      // Directly exercise the dataUpdateCount > dataUpdateCountBefore guard and restore branch
      // when prefetchQuery settles with status 'success', isInvalidated false, and unchanged dataUpdateCount.
      onlineManager.setOnline(true);
      const targetC = makeTarget({ threadId: T_3 });
      const keyNoOp = mailThreadQueryKey(T_3);
      qc.setQueryData(keyNoOp, {
        thread: {
          id: T_3,
          mailboxId: MB_A,
          unreadCount: 1,
          isFlagged: false,
          isImportant: false,
          messageCount: 2,
          lastMessageAt: '2026-12-20T10:00:00.000Z',
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
        messages: [],
      });
      await qc.invalidateQueries({ queryKey: keyNoOp, exact: true });
      const dataUpdateCountBefore = qc.getQueryState(keyNoOp)?.dataUpdateCount ?? 0;
      const prefetchSpy = vi.spyOn(qc, 'prefetchQuery').mockImplementationOnce(async () => {
        qc.getQueryCache().find({ queryKey: keyNoOp, exact: true })?.setState({ isInvalidated: false });
      });
      try {
        await prefetchMailThread(
          {
            queryClient: qc,
            orgSlug: 'acme',
            userId: 'u1',
            mailboxId: MB_A,
            getCurrentOrg: () => 'acme',
            getEpoch: () => getCacheEpoch(qc),
            getQueryOptions: (threadId: string) => ({
              queryKey: mailThreadQueryKey(threadId),
              queryFn: async () => ({ thread: { id: T_3, mailboxId: MB_A }, messages: [] }),
            }),
          },
          targetC,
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

  it('skips expiry and LRU eviction while an unobserved query is paused offline without leaking registry entries (#14339)', async () => {
    stubBrowserEnv();
    let clock = 10_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    try {
      let t1Calls = 0;
      let t4Calls = 0;
      const makeOpts = (threadId: string, extra?: { networkMode?: 'always' | 'online' }) => ({
        queryKey: mailThreadQueryKey(threadId),
        queryFn: async () => {
          if (threadId === T_1) t1Calls += 1;
          if (threadId === T_4) t4Calls += 1;
          return { thread: { id: threadId, mailboxId: MB_A }, messages: [] };
        },
        ...(extra?.networkMode ? { networkMode: extra.networkMode } : {}),
      });

      // Expiry path: T_1 enters LRU, then an external (non-prefetch) refetch pauses offline.
      await prefetchMailThread(
        {
          queryClient: qc,
          orgSlug: 'acme',
          userId: 'user-1',
          mailboxId: MB_A,
          maxEntries: 10,
          now: () => clock,
          getCurrentOrg: () => 'acme',
          getQueryOptions: (threadId) => makeOpts(threadId),
        },
        makeTarget({ threadId: T_1 }),
      );
      expect(t1Calls).toBe(1);

      onlineManager.setOnline(false);
      await qc.invalidateQueries({
        queryKey: mailThreadQueryKey(T_1),
        exact: true,
        refetchType: 'none',
      });
      const pausedExpiryFetch = qc.fetchQuery(makeOpts(T_1));
      expect(qc.getQueryState(mailThreadQueryKey(T_1))?.fetchStatus).toBe('paused');
      expect(
        qc.getQueryCache().find({ queryKey: mailThreadQueryKey(T_1), exact: true })?.getObserversCount(),
      ).toBe(0);

      // Advance past TTL and complete T_2 with networkMode: 'always' to trigger pruneAndEvictRegistry
      // while T_1 remains paused offline and absent from state.inFlight.
      const removeSpy = vi.spyOn(qc, 'removeQueries');
      clock = 10_000 + MAIL_PREFETCH_TTL_MS + 1;
      await prefetchMailThread(
        {
          queryClient: qc,
          orgSlug: 'acme',
          userId: 'user-1',
          mailboxId: MB_A,
          maxEntries: 10,
          now: () => clock,
          getCurrentOrg: () => 'acme',
          getQueryOptions: (threadId) => makeOpts(threadId, { networkMode: 'always' }),
        },
        makeTarget({ threadId: T_2 }),
      );

      expect(removeSpy).not.toHaveBeenCalled();
      expect(qc.getQueryState(mailThreadQueryKey(T_1))?.fetchStatus).toBe('paused');
      expect(qc.getQueryData(mailThreadQueryKey(T_1))).toBeDefined();

      // Resuming online lets the paused query finish cleanly without any lingering registry lock.
      onlineManager.setOnline(true);
      await pausedExpiryFetch;
      expect(t1Calls).toBe(2);
      expect(qc.getQueryState(mailThreadQueryKey(T_1))?.fetchStatus).toBe('idle');

      // LRU-cap path (unexpired, independent thread T_4): T_4 paused offline must also be skipped
      // during maxEntries eviction, and its evicted registry slot must already be dropped.
      await prefetchMailThread(
        {
          queryClient: qc,
          orgSlug: 'acme',
          userId: 'user-1',
          mailboxId: MB_A,
          maxEntries: 1,
          now: () => clock,
          getCurrentOrg: () => 'acme',
          getQueryOptions: (threadId) => makeOpts(threadId),
        },
        makeTarget({ threadId: T_4 }),
      );
      expect(t4Calls).toBe(1);

      onlineManager.setOnline(false);
      await qc.invalidateQueries({
        queryKey: mailThreadQueryKey(T_4),
        exact: true,
        refetchType: 'none',
      });
      const pausedLruFetch = qc.fetchQuery(makeOpts(T_4));
      expect(qc.getQueryState(mailThreadQueryKey(T_4))?.fetchStatus).toBe('paused');

      removeSpy.mockClear();
      await prefetchMailThread(
        {
          queryClient: qc,
          orgSlug: 'acme',
          userId: 'user-1',
          mailboxId: MB_A,
          maxEntries: 1,
          now: () => clock,
          getCurrentOrg: () => 'acme',
          getQueryOptions: (threadId) => makeOpts(threadId, { networkMode: 'always' }),
        },
        makeTarget({ threadId: T_3 }),
      );

      expect(removeSpy).not.toHaveBeenCalled();
      expect(qc.getQueryState(mailThreadQueryKey(T_4))?.fetchStatus).toBe('paused');
      expect(qc.getQueryData(mailThreadQueryKey(T_4))).toBeDefined();

      // Cancel with revert: true so T_4 reverts to its prior success+invalidated state
      // (avoiding TanStack Query's error throttle on revert: false) and verify no lingering
      // in-flight lock prevents a subsequent online prefetch.
      // Note: state.lru/byThreadId removal happens unconditionally before the fetchStatus check.
      await qc.cancelQueries({ queryKey: mailThreadQueryKey(T_4), exact: true }, { revert: true });
      await pausedLruFetch.catch(() => undefined);
      expect(qc.getQueryState(mailThreadQueryKey(T_4))?.fetchStatus).toBe('idle');
      onlineManager.setOnline(true);
      await prefetchMailThread(
        {
          queryClient: qc,
          orgSlug: 'acme',
          userId: 'user-1',
          mailboxId: MB_A,
          maxEntries: 1,
          now: () => clock,
          getCurrentOrg: () => 'acme',
          getQueryOptions: (threadId) => makeOpts(threadId),
        },
        makeTarget({ threadId: T_4 }),
      );
      expect(t4Calls).toBe(2);
      removeSpy.mockRestore();
    } finally {
      onlineManager.setOnline(true);
      dateNowSpy.mockRestore();
      qc.unmount();
    }
  });
});

describe('createHoverPrefetchScheduler and scheduleIdleMailWarm (#14292)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('debounces hover intent and cancels on leave or dispose', () => {
    vi.useFakeTimers();
    const triggered: string[] = [];
    const scheduler = createHoverPrefetchScheduler((key) => triggered.push(key));
    const key = mailThreadHoverKey(MB_A, T_1)!;

    scheduler.schedule(key);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
    expect(triggered).toEqual([]);
    scheduler.cancel(key);
    vi.advanceTimersByTime(10);
    expect(triggered).toEqual([]);

    scheduler.schedule(key);
    vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS);
    expect(triggered).toEqual([key]);
    scheduler.dispose();
  });

  it('uses requestIdleCallback when available, falls back to setTimeout, respects cancel and connection guards', async () => {
    vi.useFakeTimers();
    const requestIdleCallback = vi.fn((_cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(MAIL_IDLE_WARM_TIMEOUT_MS);
      return 7;
    });
    const cancelIdle = vi.fn();
    stubBrowserEnv({
      windowExtra: {
        requestIdleCallback,
        cancelIdleCallback: cancelIdle,
      },
    });

    const warmed: string[] = [];
    const handle = scheduleIdleMailWarm({
      targets: [makeTarget({ threadId: T_1 }), makeTarget({ threadId: T_2 }), makeTarget({ threadId: T_3 })],
      onWarm: (t) => {
        warmed.push(t.threadId);
      },
    });
    const idleCb = requestIdleCallback.mock.calls[0]?.[0];
    expect(idleCb).toBeDefined();
    idleCb?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(warmed).toEqual([T_1, T_2]);
    handle.cancel();

    const cancelledWarm = vi.fn();
    const handle2 = scheduleIdleMailWarm({
      targets: [makeTarget({ threadId: T_1 })],
      onWarm: cancelledWarm,
    });
    handle2.cancel();
    expect(cancelIdle).toHaveBeenCalledWith(7);
    expect(cancelledWarm).not.toHaveBeenCalled();

    stubBrowserEnv();
    const fallbackWarmed: string[] = [];
    scheduleIdleMailWarm({
      targets: [makeTarget({ threadId: T_2 })],
      onWarm: (t) => {
        fallbackWarmed.push(t.threadId);
      },
    });
    vi.advanceTimersByTime(MAIL_IDLE_WARM_FALLBACK_MS - 1);
    expect(fallbackWarmed).toEqual([]);
    vi.advanceTimersByTime(1);
    await Promise.resolve();
    expect(fallbackWarmed).toEqual([T_2]);

    stubBrowserEnv({ saveData: true });
    const skippedWarm = vi.fn();
    scheduleIdleMailWarm({
      targets: [makeTarget({ threadId: T_1 })],
      onWarm: skippedWarm,
    });
    vi.advanceTimersByTime(MAIL_IDLE_WARM_FALLBACK_MS + 100);
    expect(skippedWarm).not.toHaveBeenCalled();
  });
});
