// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Mail hover/focus-intent and idle top-2 thread detail prefetching (#14292).
import { readFileSync } from 'node:fs';
import { createLudyClient } from '@ludy/client';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bumpCacheEpoch, getCacheEpoch } from '../src/lib/cache-epoch.ts';
import {
  MAIL_IDLE_WARM_FALLBACK_MS,
  MAIL_IDLE_WARM_MAX,
  MAIL_IDLE_WARM_TIMEOUT_MS,
  MAIL_PREFETCH_MAX_ENTRIES,
  MAIL_PREFETCH_TTL_MS,
  createHoverPrefetchScheduler,
  createMailThreadPrefetchCache,
  defaultMailThreadGetInput,
  invalidateAllMailPrefetch,
  invalidateMailPrefetchForEvent,
  invalidateMailPrefetchMailbox,
  invalidateMailPrefetchOrg,
  invalidateMailPrefetchThread,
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

describe('createMailThreadPrefetchCache (#14292)', () => {
  it('enforces bounded LRU eviction and TTL expiry', () => {
    let clock = 1_000;
    const cache = createMailThreadPrefetchCache<string>({
      maxEntries: 2,
      ttlMs: 5_000,
      now: () => clock,
    });

    const s1 = { orgId: 'acme', userId: 'u1', mailboxId: MB_A, threadId: T_1, sessionEpoch: 1 };
    const s2 = { orgId: 'acme', userId: 'u1', mailboxId: MB_A, threadId: T_2, sessionEpoch: 1 };
    const s3 = { orgId: 'acme', userId: 'u1', mailboxId: MB_A, threadId: T_3, sessionEpoch: 1 };

    cache.set(s1, 'one');
    cache.set(s2, 'two');
    // Touch s1 so s2 becomes LRU oldest.
    expect(cache.get(s1)).toBe('one');
    cache.set(s3, 'three');

    expect(cache.size()).toBe(2);
    expect(cache.has(s1)).toBe(true);
    expect(cache.has(s2)).toBe(false);
    expect(cache.has(s3)).toBe(true);

    clock = 6_001;
    expect(cache.get(s1)).toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  it('isolates cache entries across orgId, userId, sessionEpoch, mailboxId, and threadId', () => {
    const cache = createMailThreadPrefetchCache<string>();
    const base = { orgId: 'org-a', userId: 'u1', mailboxId: MB_A, threadId: T_1, sessionEpoch: 1 };
    cache.set(base, 'secret-a');

    expect(cache.get(base)).toBe('secret-a');
    expect(cache.get({ ...base, orgId: 'org-b' })).toBeUndefined();
    expect(cache.get({ ...base, userId: 'u2' })).toBeUndefined();
    expect(cache.get({ ...base, sessionEpoch: 2 })).toBeUndefined();
    expect(cache.get({ ...base, mailboxId: MB_B })).toBeUndefined();
    expect(cache.get({ ...base, threadId: T_2 })).toBeUndefined();
  });

  it('dedupes in-flight fetches and aborts cleanly on invalidation without storing stale values', async () => {
    const cache = createMailThreadPrefetchCache<string>();
    const scope = { orgId: 'acme', userId: 'u1', mailboxId: MB_A, threadId: T_1, sessionEpoch: 1 };

    let resolveFetch!: (val: string) => void;
    let capturedSignal!: AbortSignal;
    let callCount = 0;

    const fetcher = (signal: AbortSignal) => {
      callCount += 1;
      capturedSignal = signal;
      return new Promise<string>((resolve) => {
        resolveFetch = resolve;
      });
    };

    const p1 = cache.getOrFetch(scope, fetcher);
    const p2 = cache.getOrFetch(scope, fetcher);
    expect(callCount).toBe(1);
    expect(cache.inFlightCount()).toBe(1);

    cache.invalidateThread('acme', MB_A, T_1);
    expect(capturedSignal.aborted).toBe(true);
    expect(cache.inFlightCount()).toBe(0);

    resolveFetch('stale-value');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBeUndefined();
    expect(r2).toBeUndefined();
    expect(cache.has(scope)).toBe(false);
  });

  it('supports mailbox, org, user, and global invalidation with AbortController cancellation', async () => {
    const cache = createMailThreadPrefetchCache<string>();
    const sA1 = { orgId: 'org-a', userId: 'u1', mailboxId: MB_A, threadId: T_1, sessionEpoch: 1 };
    const sB1 = { orgId: 'org-a', userId: 'u1', mailboxId: MB_B, threadId: T_2, sessionEpoch: 1 };
    const sOrgB = { orgId: 'org-b', userId: 'u2', mailboxId: MB_A, threadId: T_3, sessionEpoch: 1 };

    cache.set(sA1, 'a1');
    cache.set(sB1, 'b1');
    cache.set(sOrgB, 'orgb');

    cache.invalidateMailbox('org-a', MB_A);
    expect(cache.has(sA1)).toBe(false);
    expect(cache.has(sB1)).toBe(true);
    expect(cache.has(sOrgB)).toBe(true);

    cache.invalidateOrg('org-a');
    expect(cache.has(sB1)).toBe(false);
    expect(cache.has(sOrgB)).toBe(true);

    let abortedOnClear = false;
    const inflightPromise = cache.getOrFetch(
      { orgId: 'org-b', userId: 'u2', mailboxId: MB_A, threadId: T_4, sessionEpoch: 1 },
      (signal) => {
        signal.addEventListener('abort', () => {
          abortedOnClear = true;
        });
        return new Promise<string>(() => undefined);
      },
    );
    expect(cache.inFlightCount()).toBe(1);
    cache.invalidateAll();
    expect(abortedOnClear).toBe(true);
    expect(cache.size()).toBe(0);
    expect(cache.inFlightCount()).toBe(0);
    void inflightPromise;
  });
});

describe('prefetchMailThread (#14292)', () => {
  afterEach(() => {
    invalidateAllMailPrefetch();
    vi.unstubAllGlobals();
  });

  it('guards SSR, org mismatch, mailbox mismatch, hidden tab, save-data, and slow-2g', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryFn = vi.fn(async () => ({ thread: { id: T_1, mailboxId: MB_A } }));
    const getQueryOptions = (threadId: string) => ({ queryKey: mailThreadQueryKey(threadId), queryFn });

    // SSR
    stubBrowserEnv({ hasWindow: false });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();

    // Org mismatch
    stubBrowserEnv({ hasWindow: true });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'other', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();

    // Mailbox mismatch
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget({ mailboxId: MB_B }),
    );
    expect(queryFn).not.toHaveBeenCalled();

    // Hidden tab
    stubBrowserEnv({ visibilityState: 'hidden' });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();

    // Save-data
    stubBrowserEnv({ saveData: true });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();

    // Slow 2g
    stubBrowserEnv({ effectiveType: '2g' });
    await prefetchMailThread(
      { queryClient: qc, orgSlug: 'acme', userId: 'u1', mailboxId: MB_A, getCurrentOrg: () => 'acme', getQueryOptions },
      makeTarget(),
    );
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('reuses fresh cache hits and refetches when thread metadata changes (unread/flag/updatedAt)', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let version = 1;
    const queryFn = vi.fn(async () => ({
      thread: {
        id: T_1,
        mailboxId: MB_A,
        unreadCount: version === 1 ? 1 : 0,
        isFlagged: version >= 3,
        isImportant: false,
        messageCount: 2,
        lastMessageAt: '2026-12-20T10:00:00.000Z',
        updatedAt: `2026-12-20T10:00:0${version}.000Z`,
      },
      messages: [],
    }));
    const deps = {
      queryClient: qc,
      orgSlug: 'acme',
      userId: 'u1',
      mailboxId: MB_A,
      getCurrentOrg: () => 'acme',
      getQueryOptions: (threadId: string) => ({ queryKey: mailThreadQueryKey(threadId), queryFn }),
    };

    const t1 = makeTarget({ updatedAt: '2026-12-20T10:00:01.000Z', unreadCount: 1 });
    await prefetchMailThread(deps, t1);
    expect(queryFn).toHaveBeenCalledTimes(1);

    // Same metadata within TTL -> cache hit, no extra fetch.
    await prefetchMailThread(deps, t1);
    expect(queryFn).toHaveBeenCalledTimes(1);

    // Metadata changed (unreadCount flipped) -> invalidates and refetches.
    version = 2;
    await prefetchMailThread(deps, makeTarget({ updatedAt: '2026-12-20T10:00:02.000Z', unreadCount: 0 }));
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

  it('aborts in-flight fetch on invalidation helpers and SSE mail.* events', async () => {
    stubBrowserEnv();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let capturedSignal: AbortSignal | undefined;
    let resolveFn!: (v: unknown) => void;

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
            return new Promise((resolve) => {
              resolveFn = resolve;
            });
          },
        }),
      },
      makeTarget(),
    );

    // Non-mail event is ignored.
    expect(invalidateMailPrefetchForEvent(qc, 'acme', { type: 'crm.deal.updated', mailboxId: MB_A, threadId: T_1 })).toBe(false);
    expect(capturedSignal?.aborted).toBe(false);

    // Matching mail.* event aborts in-flight request.
    expect(invalidateMailPrefetchForEvent(qc, 'acme', { type: 'mail.message.received', mailboxId: MB_A, threadId: T_1 })).toBe(true);
    expect(capturedSignal?.aborted).toBe(true);

    resolveFn({ thread: { id: T_1, mailboxId: MB_A }, messages: [] });
    await p;
    expect(qc.getQueryState(mailThreadQueryKey(T_1))?.isInvalidated).toBe(true);

    // Already-cached entry is also marked invalidated on matching mail.* event.
    await prefetchMailThread(
      {
        queryClient: qc,
        orgSlug: 'acme',
        userId: 'u1',
        mailboxId: MB_A,
        getCurrentOrg: () => 'acme',
        getQueryOptions: (threadId: string) => ({
          queryKey: mailThreadQueryKey(threadId),
          queryFn: async () => ({ thread: { id: threadId, mailboxId: MB_A }, messages: [] }),
        }),
      },
      makeTarget(),
    );
    expect(qc.getQueryState(mailThreadQueryKey(T_1))?.isInvalidated).toBe(false);
    expect(invalidateMailPrefetchForEvent(qc, 'acme', { type: 'mail.thread.updated', mailboxId: MB_A, threadId: T_1 })).toBe(true);
    expect(qc.getQueryState(mailThreadQueryKey(T_1))?.isInvalidated).toBe(true);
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

    const observer = new QueryObserver(qc, makeOpts(T_1));
    const unsub = observer.subscribe(() => undefined);
    try {
      await prefetchMailThread(deps, makeTarget({ threadId: T_1 }));
      await prefetchMailThread(deps, makeTarget({ threadId: T_2 }));
      await prefetchMailThread(deps, makeTarget({ threadId: T_3 }));

      // T_1 has an active observer so eviction must not delete it from TanStack Query.
      expect(qc.getQueryData(mailThreadQueryKey(T_1))).toBeDefined();
      expect(qc.getQueryData(mailThreadQueryKey(T_3))).toBeDefined();

      // Now verify unobserved oldest (T_2) is evicted when T_4 arrives.
      await prefetchMailThread(deps, makeTarget({ threadId: T_4 }));
      expect(qc.getQueryData(mailThreadQueryKey(T_2))).toBeUndefined();
      expect(qc.getQueryData(mailThreadQueryKey(T_4))).toBeDefined();
    } finally {
      unsub();
    }
  });

  it('drops stale writes when cache epoch bumps mid-flight', async () => {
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
    invalidateMailPrefetchThread(qc, 'acme', MB_A, T_1);
    invalidateMailPrefetchMailbox(qc, 'acme', MB_A);
    invalidateMailPrefetchOrg(qc, 'acme');
    expect(qc.getQueryData(mailThreadQueryKey(T_1))).toBeUndefined();
  });

  it('skips retries while opportunistic (0 observers) and keeps constants sensible', async () => {
    stubBrowserEnv();
    expect(MAIL_PREFETCH_MAX_ENTRIES).toBeGreaterThan(0);
    expect(MAIL_PREFETCH_TTL_MS).toBeGreaterThanOrEqual(30_000);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 0 } } });
    const queryFn = vi.fn(async () => {
      throw new Error('network error');
    });
    await prefetchMailThread(
      {
        queryClient: qc,
        orgSlug: 'acme',
        userId: 'u1',
        mailboxId: MB_A,
        getCurrentOrg: () => 'acme',
        getQueryOptions: (threadId: string) => ({ queryKey: mailThreadQueryKey(threadId), queryFn }),
      },
      makeTarget(),
    );
    expect(queryFn).toHaveBeenCalledTimes(1);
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

    // Cancel before idle fires.
    const cancelledWarm = vi.fn();
    const handle2 = scheduleIdleMailWarm({
      targets: [makeTarget({ threadId: T_1 })],
      onWarm: cancelledWarm,
    });
    handle2.cancel();
    expect(cancelIdle).toHaveBeenCalledWith(7);
    expect(cancelledWarm).not.toHaveBeenCalled();

    // Fallback to setTimeout when requestIdleCallback is missing.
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

    // Skips when saveData is true.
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
