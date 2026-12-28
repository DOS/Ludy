// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for per-query granular IndexedDB cache persister (#13280):
// strict allowlist/denylist, user+org+version namespace isolation, 24h TTL & LRU/byte eviction,
// pre-render boot hydration + timeout safety, BroadcastChannel cross-tab wipe, and graceful fallback.
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VY_CACHED_EVENT_THREADS_MAX_PER_ORG,
  clearLastActiveVyThreadIds,
  readLastActiveVyThreadId,
  writeLastActiveVyThreadId,
} from '../src/lib/coworker-chat-cache.ts';
import {
  QUERY_CACHE_BUILD_TAG,
  QUERY_CACHE_CHANNEL_NAME,
  QUERY_CACHE_DB_NAME,
  QUERY_CACHE_MAX_ENTRY_BYTES,
  QUERY_CACHE_PENDING_WIPE_KEY,
  QUERY_CACHE_STORAGE_SYNC_KEY,
  QUERY_CACHE_STORE_NAME,
  QUERY_CACHE_TTL_MS,
  QUERY_CACHE_VERSION,
  USER_CACHE_SCOPE,
  applyPersistedQueryDefaults,
  attachQueryCachePersister,
  classifyPersistableQuery,
  confirmOrgAccess,
  consumeBootHydratedOrg,
  estimateCloneableBytes,
  evictOrgScopedQueriesFromMemory,
  fingerprintCacheUserId,
  getHydratedQueryUpdatedAt,
  getSessionValidationToken,
  hydrateOrgContentQueryCache,
  hydrateOrgQueryCache,
  hydrateQueryCacheForBoot,
  isOrgAccessConfirmed,
  isPersistableQueryKey,
  isSessionValidationTokenCurrent,
  purgeOtherUsersQueryCache,
  readAuthSessionFingerprint,
  reconcileQueryCacheSession,
  resetQueryCacheRuntimeForTest,
  resolveKnownOrgId,
  revokeOrgAccessConfirmation,
  startQueryCacheSync,
  sweepExpiredQueryCacheEntries,
  verifyBootHydratedSession,
  wipeQueryCache,
  type BroadcastChannelLike,
  type CacheSyncWipeMessage,
  type PersistedQueryEntry,
  type StorageLike,
} from '../src/lib/query-cache-idb.ts';

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function makeAuthStorage(userId: string | null): MemoryStorage {
  const storage = new MemoryStorage();
  if (userId) {
    storage.setItem(
      'ludy-auth',
      JSON.stringify({
        access_token: 'header.payload.sig',
        user: { id: userId },
      }),
    );
  }
  return storage;
}

// Lightweight spec-compatible in-memory IDBFactory using structuredClone so every record
// is verified to survive real IndexedDB Structured Clone semantics.
function createFakeIndexedDB(
  options: {
    hangOpen?: boolean;
    throwOnOpen?: boolean;
    openDelayMs?: number;
    abortClearTransaction?: boolean;
  } = {},
) {
  const records = new Map<string, PersistedQueryEntry>();
  const putLog: string[] = [];
  const storeNames = new Set<string>();
  const indexNames = new Set<string>();

  const makeRequest = <T,>(execute: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    } as unknown as IDBRequest<T>;
    queueMicrotask(() => {
      try {
        (req as unknown as { result: T }).result = execute();
        req.onsuccess?.({ target: req } as unknown as Event);
      } catch (err) {
        (req as unknown as { error: unknown }).error = err;
        req.onerror?.({ target: req } as unknown as Event);
      }
    });
    return req;
  };

  const makeStore = (): IDBObjectStore => {
    const store = {
      indexNames: {
        contains: (name: string) => indexNames.has(name),
      },
      createIndex: (name: string) => {
        indexNames.add(name);
        return {} as IDBIndex;
      },
      get: (id: string) =>
        makeRequest(() => {
          const found = records.get(id);
          return found ? structuredClone(found) : undefined;
        }),
      put: (value: PersistedQueryEntry) => {
        const cloned = structuredClone(value);
        records.set(cloned.id, cloned);
        putLog.push(cloned.id);
        return makeRequest(() => cloned.id);
      },
      delete: (id: string) => {
        records.delete(id);
        return makeRequest(() => undefined);
      },
      clear: () => {
        records.clear();
        return makeRequest(() => undefined);
      },
      getAll: () => makeRequest(() => Array.from(records.values()).map((entry) => structuredClone(entry))),
      index: (name: string) =>
        ({
          getAll: (query?: string) =>
            makeRequest(() =>
              Array.from(records.values())
                .filter((entry) => {
                  if (query === undefined) return true;
                  if (name === 'by_scope') return entry.scopeKey === query;
                  if (name === 'by_user') return entry.userFingerprint === query;
                  return false;
                })
                .map((entry) => structuredClone(entry)),
            ),
        }) as unknown as IDBIndex,
    };
    return store as unknown as IDBObjectStore;
  };

  const fakeDb = {
    objectStoreNames: {
      contains: (name: string) => storeNames.has(name),
    },
    createObjectStore: (name: string) => {
      storeNames.add(name);
      return makeStore();
    },
    transaction: (_storeName: string, mode?: IDBTransactionMode) => {
      const tx = {
        error: null as DOMException | null,
        oncomplete: null as ((ev: Event) => void) | null,
        onabort: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        objectStore: () => {
          const baseStore = makeStore();
          if (!options.abortClearTransaction || mode !== 'readwrite') return baseStore;
          return {
            ...baseStore,
            clear: () => makeRequest(() => undefined),
            delete: () => makeRequest(() => undefined),
          } as unknown as IDBObjectStore;
        },
      } as unknown as IDBTransaction;
      // Fire oncomplete (or onabort when simulating an aborted clear transaction) after microtasks finish.
      queueMicrotask(() => {
        queueMicrotask(() => {
          if (options.abortClearTransaction && mode === 'readwrite') {
            (tx as unknown as { error: Error }).error = new Error('QuotaExceededError: transaction aborted');
            tx.onabort?.({ target: tx } as unknown as Event);
          } else {
            tx.oncomplete?.({ target: tx } as unknown as Event);
          }
        });
      });
      return tx;
    },
    close: () => undefined,
    onversionchange: null,
  } as unknown as IDBDatabase;

  const factory = {
    open: (name: string, _version?: number) => {
      if (options.throwOnOpen) {
        throw new Error('SecurityError: IndexedDB disabled');
      }
      expect(name).toBe(QUERY_CACHE_DB_NAME);
      const req = {
        result: fakeDb,
        error: null,
        transaction: fakeDb.transaction(QUERY_CACHE_STORE_NAME, 'readwrite'),
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onblocked: null as ((ev: Event) => void) | null,
      } as unknown as IDBOpenDBRequest;
      if (!options.hangOpen) {
        const finishOpen = () => {
          if (!storeNames.has(QUERY_CACHE_STORE_NAME)) {
            req.onupgradeneeded?.({ target: req } as unknown as IDBVersionChangeEvent);
          }
          req.onsuccess?.({ target: req } as unknown as Event);
        };
        if (options.openDelayMs && options.openDelayMs > 0) {
          setTimeout(finishOpen, options.openDelayMs);
        } else {
          queueMicrotask(finishOpen);
        }
      }
      return req;
    },
  } as unknown as IDBFactory;

  return { factory, records, putLog };
}

function createFakeBroadcastHub() {
  const channels = new Set<{ name: string; channel: BroadcastChannelLike; closed: boolean }>();
  const createChannel = (name: string): BroadcastChannelLike => {
    const entry: { name: string; channel: BroadcastChannelLike; closed: boolean } = {
      name,
      closed: false,
      channel: {
        onmessage: null,
        postMessage: (message: unknown) => {
          for (const target of channels) {
            if (target === entry || target.closed || target.name !== name) continue;
            target.channel.onmessage?.({ data: structuredClone(message) } as MessageEvent);
          }
        },
        close: () => {
          entry.closed = true;
          channels.delete(entry);
        },
      },
    };
    channels.add(entry);
    return entry.channel;
  };
  return { createChannel, channels };
}

async function flushAsync(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function fetchIntoCache<T>(queryClient: QueryClient, queryKey: readonly unknown[], data: T): Promise<T> {
  return queryClient.fetchQuery({
    queryKey,
    queryFn: async () => data,
    staleTime: 0,
  });
}

beforeEach(() => {
  resetQueryCacheRuntimeForTest();
});

afterEach(() => {
  resetQueryCacheRuntimeForTest();
});

describe('query-cache-idb strict allowlist and denylist (#13280, #13315)', () => {
  it('classifies allowlisted user, shell, content, and Vy chat queries accurately with tiers', () => {
    expect(classifyPersistableQuery([['me', 'get'], { type: 'query' }])).toEqual({
      scope: 'user',
      tier: 'shell',
      path: 'me.get',
    });
    expect(classifyPersistableQuery([['org', 'apps'], { type: 'query' }])).toEqual({
      scope: 'org',
      tier: 'shell',
      path: 'org.apps',
    });
    expect(classifyPersistableQuery([['navPrefs', 'get'], { type: 'query' }])).toEqual({
      scope: 'org',
      tier: 'shell',
      path: 'navPrefs.get',
    });
    expect(classifyPersistableQuery([['today', 'list'], { type: 'query' }])).toEqual({
      scope: 'org',
      tier: 'content',
      path: 'today.list',
    });
    expect(
      classifyPersistableQuery([['tasks', 'list'], { type: 'query', input: { mine: true } }]),
    ).toEqual({
      scope: 'org',
      tier: 'content',
      path: 'tasks.list',
    });
    expect(
      classifyPersistableQuery([['conversations', 'list'], { type: 'query', input: { status: 'open' } }]),
    ).toEqual({
      scope: 'org',
      tier: 'content',
      path: 'conversations.list',
    });
    expect(
      classifyPersistableQuery([
        ['calendar', 'unifiedRange'],
        { type: 'query', input: { layers: ['my_calendar', 'my_tasks'] } },
      ]),
    ).toEqual({
      scope: 'org',
      tier: 'content',
      path: 'calendar.unifiedRange',
    });
    expect(classifyPersistableQuery(['coworker-chat', 'coworkers', 'org-1'])).toEqual({
      scope: 'org',
      tier: 'content',
      path: 'coworker-chat.coworkers',
      orgIdInKey: 'org-1',
    });
    expect(classifyPersistableQuery(['coworker-chat', 'threads', 'org-1', 'gm'])).toEqual({
      scope: 'org',
      tier: 'content',
      path: 'coworker-chat.threads',
      orgIdInKey: 'org-1',
    });
    expect(classifyPersistableQuery(['coworker-chat', 'events', 'org-1', 'gm', 'th-1'])).toEqual({
      scope: 'org',
      tier: 'content',
      path: 'coworker-chat.events',
      orgIdInKey: 'org-1',
    });
  });

  it('strictly rejects sensitive, org.get, hr_events calendar, PII, payroll, eSign, bank, auth, attachment, paginated, and unknown keys', () => {
    const forbiddenKeys: ReadonlyArray<readonly unknown[]> = [
      [['org', 'get'], { type: 'query' }],
      [['calendar', 'unifiedRange'], { type: 'query', input: { layers: ['my_calendar', 'hr_events'] } }],
      [['calendar', 'unifiedRange'], { type: 'query', input: { layers: ['hr_leave'] } }],
      [['calendar', 'unifiedRange'], { type: 'query', input: { sources: ['hr_events'] } }],
      [['calendar', 'unifiedRange'], { type: 'query', input: { includeHrEvents: true } }],
      [['hr', 'payroll', 'list'], { type: 'query' }],
      [['hr', 'employees', 'list'], { type: 'query' }],
      [['hr', 'today', 'actionFeed'], { type: 'query' }],
      [['auth', 'session'], { type: 'query' }],
      [['sessions', 'list'], { type: 'query' }],
      [['oauth', 'tokens'], { type: 'query' }],
      [['mfa', 'status'], { type: 'query' }],
      [['credentials', 'list'], { type: 'query' }],
      [['sign', 'envelopes', 'get'], { type: 'query' }],
      [['sign', 'links', 'get'], { type: 'query' }],
      [['bank', 'accounts', 'list'], { type: 'query' }],
      [['bankFeeds', 'list'], { type: 'query' }],
      [['ledger', 'entries'], { type: 'query' }],
      [['vat', 'returns'], { type: 'query' }],
      [['journal', 'list'], { type: 'query' }],
      [['vouchers', 'list'], { type: 'query' }],
      [['documents', 'get'], { type: 'query' }],
      [['files', 'list'], { type: 'query' }],
      [['audit', 'list'], { type: 'query' }],
      [['personalData', 'export'], { type: 'query' }],
      [['aiConnections', 'list'], { type: 'query' }],
      [['mcp', 'tokens'], { type: 'query' }],
      [['conversations', 'list'], { type: 'query', input: { olderPage: 'cursor-2' } }],
      [['conversations', 'list'], { type: 'query', input: { q: 'secret search' } }],
      [['conversations', 'list'], { type: 'infinite', input: { status: 'open' } }],
      [['today', 'list'], { type: 'infinite' }],
      [['unlisted', 'feature'], { type: 'query' }],
      ['coworker-chat', 'attachments', 'org-1', 'th-1'],
      ['coworker-chat', 'threads', 'org-1', 'finance'],
      ['coworker-chat', 'events', 'org-1', 'gm', ''],
    ];
    for (const key of forbiddenKeys) {
      expect(isPersistableQueryKey(key), JSON.stringify(key)).toBe(false);
    }
  });

  it('rejects binary payloads, functions, and oversized objects in estimateCloneableBytes', () => {
    expect(estimateCloneableBytes({ ok: true, items: ['a', 'b'] })).toBeGreaterThan(0);
    expect(estimateCloneableBytes({ fn: () => 1 })).toBeNull();
    expect(estimateCloneableBytes({ buf: new ArrayBuffer(16) })).toBeNull();
    expect(estimateCloneableBytes({ bytes: new Uint8Array(8) })).toBeNull();
    expect(estimateCloneableBytes({ map: new Map() })).toBeNull();
    expect(estimateCloneableBytes({ huge: 'x'.repeat(QUERY_CACHE_MAX_ENTRY_BYTES) })).toBeNull();
  });

  it('applies 24h gcTime defaults only to static allowlisted prefixes and excludes input-restricted paths (#13315)', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: 5 * 60_000 } } });
    applyPersistedQueryDefaults(qc);
    expect(qc.getQueryDefaults([['me', 'get']])?.gcTime).toBe(QUERY_CACHE_TTL_MS);
    expect(qc.getQueryDefaults([['org', 'apps']])?.gcTime).toBe(QUERY_CACHE_TTL_MS);
    expect(qc.getQueryDefaults([['navPrefs', 'get']])?.gcTime).toBe(QUERY_CACHE_TTL_MS);
    expect(qc.getQueryDefaults([['today', 'list']])?.gcTime).toBe(QUERY_CACHE_TTL_MS);
    expect(qc.getQueryDefaults(['coworker-chat', 'events'])?.gcTime).toBe(QUERY_CACHE_TTL_MS);

    // Non-persistable / input-restricted paths must keep default React Query RAM gcTime (never blanket 24h).
    expect(qc.getQueryDefaults([['org', 'get']])?.gcTime).toBeUndefined();
    expect(qc.getQueryDefaults([['conversations', 'list']])?.gcTime).toBeUndefined();
    expect(qc.getQueryDefaults([['conversations', 'list'], { type: 'query', input: { q: 'abc' } }])?.gcTime).toBeUndefined();
    expect(qc.getQueryDefaults([['conversations', 'list'], { type: 'query', input: { olderPage: 'c2' } }])?.gcTime).toBeUndefined();
    expect(qc.getQueryDefaults([['conversations', 'list'], { type: 'infinite' }])?.gcTime).toBeUndefined();
    expect(qc.getQueryDefaults([['calendar', 'unifiedRange']])?.gcTime).toBeUndefined();
    expect(qc.getQueryDefaults([['hr', 'payroll', 'list']])?.gcTime).toBeUndefined();
  });
});

describe('query-cache-idb granular persistence, isolation, TTL, LRU, and boot hydration (#13280)', () => {
  it('persists allowlisted queries individually (no monolithic blob) and ignores forbidden queries', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-1');
    const now = Date.now();
    const qc = new QueryClient();
    const stop = attachQueryCachePersister({
      queryClient: qc,
      getActiveOrgSlug: () => 'acme',
      deps: { indexedDB: fakeIdb.factory, storage, now: () => now, isIsolated: () => false, pathname: () => '/acme/vy' },
    });

    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-1',
      orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Acme' }],
    });
    await flushAsync();

    await fetchIntoCache(qc, [['today', 'list'], { type: 'query' }], { items: [{ id: 't1' }] });
    await fetchIntoCache(qc, [['tasks', 'list'], { type: 'query', input: { mine: true } }], [{ id: 'task-1' }]);
    await fetchIntoCache(qc, [['hr', 'payroll', 'list'], { type: 'query' }], [{ salary: '99999999' }]);
    await fetchIntoCache(qc, ['coworker-chat', 'attachments', 'org-1', 'th-1'], { attachments: [{ id: 'att-1' }] });
    await fetchIntoCache(qc, ['coworker-chat', 'events', 'org-1', 'gm', 'th-1'], {
      events: [{ type: 'agent.message', text: 'Hi' }],
    });
    await flushAsync();

    // 4 allowlisted records stored individually; 0 forbidden records persisted.
    expect(fakeIdb.records.size).toBe(4);
    const storedPaths = Array.from(fakeIdb.records.values()).map((r) => classifyPersistableQuery(r.queryKey)?.path);
    expect(storedPaths.sort()).toEqual(['coworker-chat.events', 'me.get', 'tasks.list', 'today.list']);

    // Updating a single query writes ONLY that 1 record (not the whole cache).
    const putsBefore = fakeIdb.putLog.length;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await fetchIntoCache(qc, [['today', 'list'], { type: 'query' }], { items: [{ id: 't1' }, { id: 't2' }] });
    await flushAsync();
    expect(fakeIdb.putLog.length - putsBefore).toBe(1);

    stop();
  });

  it('hydrates Tier 1 shell chrome at boot, gates Tier 2 content behind org access confirmation, isolates users/orgs, and busts stale versions', async () => {
    const fakeIdb = createFakeIndexedDB();
    const now = 1_750_000_100_000;
    const fpA = fingerprintCacheUserId('user-a');
    const fpB = fingerprintCacheUserId('user-b');

    // Seed User A (org-1 + org-2) and User B (org-1), plus stale v1 and forbidden org.get records.
    const seedEntries: PersistedQueryEntry[] = [
      {
        id: `${fpA}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`,
        scopeKey: `${fpA}:${USER_CACHE_SCOPE}`,
        userFingerprint: fpA,
        orgScope: USER_CACHE_SCOPE,
        version: QUERY_CACHE_VERSION,
        buildTag: QUERY_CACHE_BUILD_TAG,
        queryHash: 'me',
        queryKey: [['me', 'get'], { type: 'query' }],
        data: {
          userId: 'user-a',
          displayName: 'An',
          orgs: [
            { orgId: 'org-1', slug: 'acme', name: 'Acme' },
            { orgId: 'org-2', slug: 'beta', name: 'Beta' },
          ],
        },
        dataUpdatedAt: now - 5_000,
        persistedAt: now - 5_000,
        lastAccessedAt: now - 5_000,
        approxBytes: 120,
      },
      {
        id: `${fpA}:org-1:v${QUERY_CACHE_VERSION}:apps`,
        scopeKey: `${fpA}:org-1`,
        userFingerprint: fpA,
        orgScope: 'org-1',
        version: QUERY_CACHE_VERSION,
        buildTag: QUERY_CACHE_BUILD_TAG,
        queryHash: 'apps',
        queryKey: [['org', 'apps'], { type: 'query' }],
        data: { apps: [{ id: 'tasks', effective: true }] },
        dataUpdatedAt: now - 4_500,
        persistedAt: now - 4_500,
        lastAccessedAt: now - 4_500,
        approxBytes: 80,
      },
      {
        id: `${fpA}:org-1:v${QUERY_CACHE_VERSION}:today`,
        scopeKey: `${fpA}:org-1`,
        userFingerprint: fpA,
        orgScope: 'org-1',
        version: QUERY_CACHE_VERSION,
        buildTag: QUERY_CACHE_BUILD_TAG,
        queryHash: 'today',
        queryKey: [['today', 'list'], { type: 'query' }],
        data: { items: [{ id: 'acme-item' }] },
        dataUpdatedAt: now - 4_000,
        persistedAt: now - 4_000,
        lastAccessedAt: now - 4_000,
        approxBytes: 80,
      },
      {
        id: `${fpA}:org-2:v${QUERY_CACHE_VERSION}:apps`,
        scopeKey: `${fpA}:org-2`,
        userFingerprint: fpA,
        orgScope: 'org-2',
        version: QUERY_CACHE_VERSION,
        buildTag: QUERY_CACHE_BUILD_TAG,
        queryHash: 'apps',
        queryKey: [['org', 'apps'], { type: 'query' }],
        data: { apps: [{ id: 'projects', effective: true }] },
        dataUpdatedAt: now - 4_500,
        persistedAt: now - 4_500,
        lastAccessedAt: now - 4_500,
        approxBytes: 80,
      },
      {
        id: `${fpA}:org-2:v${QUERY_CACHE_VERSION}:today`,
        scopeKey: `${fpA}:org-2`,
        userFingerprint: fpA,
        orgScope: 'org-2',
        version: QUERY_CACHE_VERSION,
        buildTag: QUERY_CACHE_BUILD_TAG,
        queryHash: 'today',
        queryKey: [['today', 'list'], { type: 'query' }],
        data: { items: [{ id: 'beta-item' }] },
        dataUpdatedAt: now - 4_000,
        persistedAt: now - 4_000,
        lastAccessedAt: now - 4_000,
        approxBytes: 80,
      },
      {
        id: `${fpA}:org-1:v1:old`,
        scopeKey: `${fpA}:org-1`,
        userFingerprint: fpA,
        orgScope: 'org-1',
        version: 1,
        buildTag: QUERY_CACHE_BUILD_TAG,
        queryHash: 'old',
        queryKey: [['tasks', 'list'], { type: 'query' }],
        data: [{ id: 'stale-version-task' }],
        dataUpdatedAt: now - 1_000,
        persistedAt: now - 1_000,
        lastAccessedAt: now - 1_000,
        approxBytes: 80,
      },
      {
        id: `${fpA}:org-1:v${QUERY_CACHE_VERSION}:org-get`,
        scopeKey: `${fpA}:org-1`,
        userFingerprint: fpA,
        orgScope: 'org-1',
        version: QUERY_CACHE_VERSION,
        buildTag: QUERY_CACHE_BUILD_TAG,
        queryHash: 'org-get',
        queryKey: [['org', 'get'], { type: 'query' }],
        data: { inboundAddress: 'secret-token@example.com', conversationAddress: 'conv-token@example.com' },
        dataUpdatedAt: now - 1_000,
        persistedAt: now - 1_000,
        lastAccessedAt: now - 1_000,
        approxBytes: 120,
      },
      {
        id: `${fpB}:org-1:v${QUERY_CACHE_VERSION}:today`,
        scopeKey: `${fpB}:org-1`,
        userFingerprint: fpB,
        orgScope: 'org-1',
        version: QUERY_CACHE_VERSION,
        buildTag: QUERY_CACHE_BUILD_TAG,
        queryHash: 'today',
        queryKey: [['today', 'list'], { type: 'query' }],
        data: { items: [{ id: 'user-b-secret' }] },
        dataUpdatedAt: now - 1_000,
        persistedAt: now - 1_000,
        lastAccessedAt: now - 1_000,
        approxBytes: 80,
      },
    ];
    for (const entry of seedEntries) fakeIdb.records.set(entry.id, entry);

    const depsA = {
      indexedDB: fakeIdb.factory,
      storage: makeAuthStorage('user-a'),
      now: () => now,
      isIsolated: () => false,
    };

    // Boot as User A on /acme/vy -> hydrates ONLY Tier 1 shell chrome (me.get + org.apps),
    // never Tier 2 content (today.list), never org-2, never User B, never v1, never org.get (#13315).
    const qcA = new QueryClient();
    const resA = await hydrateQueryCacheForBoot({
      queryClient: qcA,
      pathname: '/acme/vy',
      deps: depsA,
    });
    expect(resA.timedOut).toBe(false);
    expect(resA.orgId).toBe('org-1');
    expect(resA.hydratedCount).toBe(2);
    expect(qcA.getQueryData([['org', 'apps'], { type: 'query' }])).toEqual({ apps: [{ id: 'tasks', effective: true }] });
    expect(qcA.getQueryData([['today', 'list'], { type: 'query' }])).toBeUndefined();
    expect(qcA.getQueryData([['tasks', 'list'], { type: 'query' }])).toBeUndefined();
    expect(qcA.getQueryData([['org', 'get'], { type: 'query' }])).toBeUndefined();
    expect(getHydratedQueryUpdatedAt(qcA, [['org', 'apps'], { type: 'query' }])).toBe(now - 4_500);
    // Hydrated Tier 1 entries younger than staleTime must be marked invalidated so mount/fetch triggers SWR (#13280).
    expect(qcA.getQueryState([['org', 'apps'], { type: 'query' }])?.isInvalidated).toBe(true);
    const liveFetcher = vi.fn(async () => ({ apps: [{ id: 'tasks', effective: true }, { id: 'notes', effective: true }] }));
    const fetched = await qcA.fetchQuery({
      queryKey: [['org', 'apps'], { type: 'query' }],
      queryFn: liveFetcher,
      staleTime: 60_000,
    });
    expect(liveFetcher).toHaveBeenCalledTimes(1);
    expect(fetched).toEqual({ apps: [{ id: 'tasks', effective: true }, { id: 'notes', effective: true }] });
    expect(consumeBootHydratedOrg('acme')).toBe('matched_org');
    expect(consumeBootHydratedOrg('acme')).toBe('none');

    await flushAsync();
    // Stale v1 record and forbidden org.get record were purged automatically, while Tier 2 today.list stays on disk.
    expect(fakeIdb.records.has(`${fpA}:org-1:v1:old`)).toBe(false);
    expect(fakeIdb.records.has(`${fpA}:org-1:v${QUERY_CACHE_VERSION}:org-get`)).toBe(false);
    expect(fakeIdb.records.has(`${fpA}:org-1:v${QUERY_CACHE_VERSION}:today`)).toBe(true);

    // Once the live server confirms org-1 access (paired slug + orgId), Tier 2 content hydrates cleanly.
    expect(confirmOrgAccess(qcA, { orgSlug: 'acme', orgId: 'org-1', deps: depsA })).toBe(true);
    const contentCount = await hydrateOrgContentQueryCache({
      queryClient: qcA,
      orgSlug: 'acme',
      orgId: 'org-1',
      deps: depsA,
    });
    expect(contentCount).toBe(1);
    expect(qcA.getQueryData([['today', 'list'], { type: 'query' }])).toEqual({ items: [{ id: 'acme-item' }] });

    // Switching to org-2 hydrates Tier 1 shell first, then Tier 2 after org-2 confirmation.
    revokeOrgAccessConfirmation(qcA);
    qcA.clear();
    const org2ShellCount = await hydrateOrgQueryCache({
      queryClient: qcA,
      orgSlug: 'beta',
      deps: depsA,
    });
    expect(org2ShellCount).toBe(2);
    expect(qcA.getQueryData([['org', 'apps'], { type: 'query' }])).toEqual({ apps: [{ id: 'projects', effective: true }] });
    expect(qcA.getQueryData([['today', 'list'], { type: 'query' }])).toBeUndefined();
    expect(confirmOrgAccess(qcA, { orgSlug: 'beta', orgId: 'org-2', deps: depsA })).toBe(true);
    const org2ContentCount = await hydrateOrgContentQueryCache({
      queryClient: qcA,
      orgSlug: 'beta',
      orgId: 'org-2',
      deps: depsA,
    });
    expect(org2ContentCount).toBe(1);
    expect(qcA.getQueryData([['today', 'list'], { type: 'query' }])).toEqual({ items: [{ id: 'beta-item' }] });

    // Ceremony isolated tabs never read auth fingerprint or hydrate cache.
    expect(
      readAuthSessionFingerprint({
        storage: makeAuthStorage('user-a'),
        isIsolated: () => true,
        pathname: () => '/acme/vy',
      }),
    ).toBeNull();
  });

  it('suppresses redundant IndexedDB write-back during hydrateOrgQueryCache when persister is attached (#13280)', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-wb');
    const now = 1_750_000_000_000;
    const fp = fingerprintCacheUserId('user-wb');
    fakeIdb.records.set(`${fp}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`, {
      id: `${fp}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`,
      scopeKey: `${fp}:${USER_CACHE_SCOPE}`,
      userFingerprint: fp,
      orgScope: USER_CACHE_SCOPE,
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'me',
      queryKey: [['me', 'get'], { type: 'query' }],
      data: { userId: 'user-wb', orgs: [{ orgId: 'org-wb', slug: 'acme', name: 'Acme' }] },
      dataUpdatedAt: now - 5_000,
      persistedAt: now - 5_000,
      lastAccessedAt: now - 5_000,
      approxBytes: 120,
    });
    fakeIdb.records.set(`${fp}:org-wb:v${QUERY_CACHE_VERSION}:apps`, {
      id: `${fp}:org-wb:v${QUERY_CACHE_VERSION}:apps`,
      scopeKey: `${fp}:org-wb`,
      userFingerprint: fp,
      orgScope: 'org-wb',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'apps',
      queryKey: [['org', 'apps'], { type: 'query' }],
      data: { apps: [{ id: 'tasks', effective: true }] },
      dataUpdatedAt: now - 4_500,
      persistedAt: now - 4_500,
      lastAccessedAt: now - 4_500,
      approxBytes: 80,
    });
    fakeIdb.records.set(`${fp}:org-wb:v${QUERY_CACHE_VERSION}:today`, {
      id: `${fp}:org-wb:v${QUERY_CACHE_VERSION}:today`,
      scopeKey: `${fp}:org-wb`,
      userFingerprint: fp,
      orgScope: 'org-wb',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'today',
      queryKey: [['today', 'list'], { type: 'query' }],
      data: { items: [{ id: 'item-1' }] },
      dataUpdatedAt: now - 4_000,
      persistedAt: now - 4_000,
      lastAccessedAt: now - 4_000,
      approxBytes: 80,
    });

    const deps = { indexedDB: fakeIdb.factory, storage, now: () => now, isIsolated: () => false, pathname: () => '/acme/vy' };
    const qc = new QueryClient();
    const stop = attachQueryCachePersister({
      queryClient: qc,
      getActiveOrgSlug: () => 'acme',
      deps,
    });

    const putsBefore = fakeIdb.putLog.length;
    const shellCount = await hydrateOrgQueryCache({
      queryClient: qc,
      orgSlug: 'acme',
      deps,
    });
    await flushAsync();
    expect(shellCount).toBe(2);
    expect(confirmOrgAccess(qc, { orgSlug: 'acme', orgId: 'org-wb', deps })).toBe(true);
    const contentCount = await hydrateOrgContentQueryCache({
      queryClient: qc,
      orgSlug: 'acme',
      orgId: 'org-wb',
      deps,
    });
    await flushAsync();
    expect(contentCount).toBe(1);
    // Persister did not write back hydrated entries (persistedAt remains unchanged);
    // only the lightweight LRU lastAccessedAt touch updated each hydrated record once.
    expect(fakeIdb.putLog.length).toBe(putsBefore + 3);
    expect(fakeIdb.records.get(`${fp}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`)?.persistedAt).toBe(now - 5_000);
    expect(fakeIdb.records.get(`${fp}:org-wb:v${QUERY_CACHE_VERSION}:apps`)?.persistedAt).toBe(now - 4_500);
    expect(fakeIdb.records.get(`${fp}:org-wb:v${QUERY_CACHE_VERSION}:today`)?.persistedAt).toBe(now - 4_000);
    expect(fakeIdb.records.get(`${fp}:org-wb:v${QUERY_CACHE_VERSION}:today`)?.lastAccessedAt).toBe(now);
    stop();
  });

  it('evicts entries when per-scope byte budget is exceeded even under max entry count (#13280)', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-bytes');
    let now = Date.now();
    const qc = new QueryClient();
    const stop = attachQueryCachePersister({
      queryClient: qc,
      getActiveOrgSlug: () => 'acme',
      maxEntriesPerScope: 50,
      maxBytesPerScope: 500,
      deps: { indexedDB: fakeIdb.factory, storage, now: () => now, isIsolated: () => false, pathname: () => '/acme/vy' },
    });

    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-bytes',
      orgs: [{ orgId: 'org-bytes', slug: 'acme', name: 'Acme' }],
    });
    await flushAsync();

    now += 1_000;
    await fetchIntoCache(qc, [['today', 'list'], { type: 'query' }], { payload: 'a'.repeat(180) });
    await flushAsync();

    now += 1_000;
    await fetchIntoCache(qc, [['tasks', 'list'], { type: 'query' }], { payload: 'b'.repeat(180) });
    await flushAsync();

    const orgRecords = Array.from(fakeIdb.records.values()).filter((r) => r.orgScope === 'org-bytes');
    expect(orgRecords).toHaveLength(1);
    expect(classifyPersistableQuery(orgRecords[0]!.queryKey)?.path).toBe('tasks.list');
    stop();
  });

  it('evicts entries older than 24h TTL and enforces per-scope LRU count and byte budgets', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-lru');
    let now = Date.now();
    const qc = new QueryClient();
    const stop = attachQueryCachePersister({
      queryClient: qc,
      getActiveOrgSlug: () => 'acme',
      maxEntriesPerScope: 2,
      maxBytesPerScope: 4_000,
      deps: { indexedDB: fakeIdb.factory, storage, now: () => now, isIsolated: () => false, pathname: () => '/acme/vy' },
    });

    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-lru',
      orgs: [{ orgId: 'org-lru', slug: 'acme', name: 'Acme' }],
    });
    await flushAsync();

    // Write 3 org-scoped entries sequentially with maxEntriesPerScope=2 -> oldest ('today.list') evicted.
    now += 1_000;
    await fetchIntoCache(qc, [['today', 'list'], { type: 'query' }], { items: ['first'] });
    await flushAsync();

    now += 1_000;
    await fetchIntoCache(qc, [['tasks', 'list'], { type: 'query' }], [{ id: 'second' }]);
    await flushAsync();

    now += 1_000;
    await fetchIntoCache(qc, [['projects', 'list'], { type: 'query' }], [{ id: 'third' }]);
    await flushAsync();

    const orgRecords = Array.from(fakeIdb.records.values()).filter((r) => r.orgScope === 'org-lru');
    expect(orgRecords).toHaveLength(2);
    expect(orgRecords.map((r) => classifyPersistableQuery(r.queryKey)?.path).sort()).toEqual([
      'projects.list',
      'tasks.list',
    ]);

    // Advance past 24h TTL -> boot hydration skips expired entries and purges them.
    const futureNow = now + QUERY_CACHE_TTL_MS + 10_000;
    const freshQc = new QueryClient();
    const res = await hydrateQueryCacheForBoot({
      queryClient: freshQc,
      pathname: '/acme/vy',
      deps: { indexedDB: fakeIdb.factory, storage, now: () => futureNow, isIsolated: () => false },
    });
    expect(res.hydratedCount).toBe(0);
    expect(freshQc.getQueryData([['me', 'get'], { type: 'query' }])).toBeUndefined();

    stop();
  });

  it('bounds boot hydration with a tight timeout, cancels late writes, and wipes if post-auth session mismatches', async () => {
    const slowIdb = createFakeIndexedDB({ openDelayMs: 50 });
    const fpSlow = fingerprintCacheUserId('user-1');
    const now = 1_750_000_000_000;
    slowIdb.records.set(`${fpSlow}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`, {
      id: `${fpSlow}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`,
      scopeKey: `${fpSlow}:${USER_CACHE_SCOPE}`,
      userFingerprint: fpSlow,
      orgScope: USER_CACHE_SCOPE,
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'me',
      queryKey: [['me', 'get'], { type: 'query' }],
      data: { userId: 'user-1', orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Acme' }] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 120,
    });
    const qc = new QueryClient();
    const start = Date.now();
    const result = await hydrateQueryCacheForBoot({
      queryClient: qc,
      pathname: '/acme/vy',
      timeoutMs: 15,
      deps: {
        indexedDB: slowIdb.factory,
        storage: makeAuthStorage('user-1'),
        now: () => now,
        isIsolated: () => false,
      },
    });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(250);
    // Even after the slow IDB open finally finishes, the cancelled hydration must NOT mutate queryClient.
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(qc.getQueryData([['me', 'get'], { type: 'query' }])).toBeUndefined();
    expect(consumeBootHydratedOrg('acme')).toBe('none');

    // Post-auth session verification wipes if live user changed or signed out, and stays bounded even if IDB hangs.
    resetQueryCacheRuntimeForTest();
    const hangingIdb = createFakeIndexedDB({ hangOpen: true });
    const fpA = fingerprintCacheUserId('user-a');
    qc.setQueryData([['me', 'get'], { type: 'query' }], { userId: 'user-a', orgs: [] });
    const wipeStart = Date.now();
    await expect(
      wipeQueryCache({
        reason: 'logout',
        queryClient: qc,
        timeoutMs: 20,
        deps: { indexedDB: hangingIdb.factory, createChannel: null, storage: makeAuthStorage('user-a') },
      }),
    ).resolves.toBeUndefined();
    expect(Date.now() - wipeStart).toBeLessThan(250);
    expect(qc.getQueryData([['me', 'get'], { type: 'query' }])).toBeUndefined();

    qc.setQueryData([['me', 'get'], { type: 'query' }], { userId: 'user-a', orgs: [] });
    const verifyStart = Date.now();
    const verified = await verifyBootHydratedSession({
      queryClient: qc,
      hydratedUserFingerprint: fpA,
      deps: {
        indexedDB: hangingIdb.factory,
        storage: makeAuthStorage('user-b'),
        createChannel: null,
        isIsolated: () => false,
      },
    });
    expect(verified).toBe(false);
    expect(Date.now() - verifyStart).toBeLessThan(500);
    expect(qc.getQueryData([['me', 'get'], { type: 'query' }])).toBeUndefined();
  });

  it('persists org queries resolved before me.get once me.get settles, sweeps expired scopes, and purges other users safely (#13280)', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-race');
    const now = Date.now();
    const fpRace = fingerprintCacheUserId('user-race');
    const fpOther = fingerprintCacheUserId('user-other');
    const qc = new QueryClient();
    const stop = attachQueryCachePersister({
      queryClient: qc,
      getActiveOrgSlug: () => 'acme',
      deps: { indexedDB: fakeIdb.factory, storage, now: () => now, isIsolated: () => false, pathname: () => '/acme/vy' },
    });

    // org.apps arrives BEFORE me.get on a cold deep link.
    await fetchIntoCache(qc, [['org', 'apps'], { type: 'query' }], { apps: [{ id: 'finance', effective: true }] });
    await flushAsync();
    expect(fakeIdb.records.size).toBe(0);

    // Once me.get settles, the rescan persists both me.get and org.apps.
    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-race',
      orgs: [{ orgId: 'org-race', slug: 'acme', name: 'Acme' }],
    });
    await flushAsync();
    const paths = Array.from(fakeIdb.records.values()).map((r) => classifyPersistableQuery(r.queryKey)?.path).sort();
    expect(paths).toEqual(['me.get', 'org.apps']);

    // Subsequent me.get refetch must NOT rewrite unchanged org queries or reset their LRU timestamps (#13280).
    const orgAppsRecord = Array.from(fakeIdb.records.values()).find(
      (r) => classifyPersistableQuery(r.queryKey)?.path === 'org.apps',
    )!;
    const putsBeforeMeRefetch = fakeIdb.putLog.length;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-race',
      orgs: [{ orgId: 'org-race', slug: 'acme', name: 'Acme' }],
    });
    await flushAsync();
    // Only me.get (1 entry) was written; org.apps was skipped.
    expect(fakeIdb.putLog.length - putsBeforeMeRefetch).toBe(1);
    expect(fakeIdb.records.get(orgAppsRecord.id)?.lastAccessedAt).toBe(orgAppsRecord.lastAccessedAt);

    // Seed another user's entry and an expired entry in an untouched org scope.
    fakeIdb.records.set(`${fpOther}:org-x:v1:today`, {
      id: `${fpOther}:org-x:v1:today`,
      scopeKey: `${fpOther}:org-x`,
      userFingerprint: fpOther,
      orgScope: 'org-x',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'today',
      queryKey: [['today', 'list'], { type: 'query' }],
      data: { items: [] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 50,
    });
    fakeIdb.records.set(`${fpRace}:org-old:v1:today`, {
      id: `${fpRace}:org-old:v1:today`,
      scopeKey: `${fpRace}:org-old`,
      userFingerprint: fpRace,
      orgScope: 'org-old',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'today',
      queryKey: [['today', 'list'], { type: 'query' }],
      data: { items: [] },
      dataUpdatedAt: now - QUERY_CACHE_TTL_MS - 1_000,
      persistedAt: now - QUERY_CACHE_TTL_MS - 1_000,
      lastAccessedAt: now - QUERY_CACHE_TTL_MS - 1_000,
      approxBytes: 50,
    });

    const swept = await sweepExpiredQueryCacheEntries({
      deps: { indexedDB: fakeIdb.factory, now: () => now, isIsolated: () => false, pathname: () => '/acme/vy' },
    });
    expect(swept).toBe(1);
    expect(fakeIdb.records.has(`${fpRace}:org-old:v1:today`)).toBe(false);

    // Simulate kernel user_account.id ('kernel-user-uuid') differing from auth provider subject ('user-race'):
    // purgeOtherUsersQueryCache must preserve records keyed by the auth session fingerprint (#13280).
    const purged = await purgeOtherUsersQueryCache({
      keepUserFingerprint: readAuthSessionFingerprint({ storage, isIsolated: () => false, pathname: () => '/acme/vy' }),
      deps: { indexedDB: fakeIdb.factory, isIsolated: () => false, pathname: () => '/acme/vy' },
    });
    expect(purged).toBe(1);
    expect(fakeIdb.records.has(`${fpOther}:org-x:v1:today`)).toBe(false);
    expect(fingerprintCacheUserId('kernel-user-uuid')).not.toBe(fpRace);
    // Active auth user's own entries remain intact.
    expect(Array.from(fakeIdb.records.values()).every((r) => r.userFingerprint === fpRace)).toBe(true);
    stop();
  });

  it('wipes IndexedDB and in-memory QueryClient across tabs via BroadcastChannel and supports org_revoked scoping', async () => {
    const fakeIdb = createFakeIndexedDB();
    const hub = createFakeBroadcastHub();
    const storage = makeAuthStorage('user-sync');
    const now = 1_750_000_000_000;
    const fp = fingerprintCacheUserId('user-sync');

    fakeIdb.records.set(`${fp}:org-1:v1:today`, {
      id: `${fp}:org-1:v1:today`,
      scopeKey: `${fp}:org-1`,
      userFingerprint: fp,
      orgScope: 'org-1',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'today',
      queryKey: [['today', 'list'], { type: 'query' }],
      data: { items: ['org-1'] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 60,
    });
    fakeIdb.records.set(`${fp}:org-2:v1:today`, {
      id: `${fp}:org-2:v1:today`,
      scopeKey: `${fp}:org-2`,
      userFingerprint: fp,
      orgScope: 'org-2',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'today',
      queryKey: [['today', 'list'], { type: 'query' }],
      data: { items: ['org-2'] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 60,
    });

    // Also seed me.get under USER_CACHE_SCOPE for both the active user and another user
    // so org_revoked proves membership cache is cleared ONLY for the active user (#13280).
    const fpOther = fingerprintCacheUserId('user-other-sync');
    fakeIdb.records.set(`${fp}:${USER_CACHE_SCOPE}:v1:me`, {
      id: `${fp}:${USER_CACHE_SCOPE}:v1:me`,
      scopeKey: `${fp}:${USER_CACHE_SCOPE}`,
      userFingerprint: fp,
      orgScope: USER_CACHE_SCOPE,
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'me',
      queryKey: [['me', 'get'], { type: 'query' }],
      data: { userId: 'user-sync', orgs: [{ orgId: 'org-1', slug: 'one', name: 'One' }] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 90,
    });
    fakeIdb.records.set(`${fpOther}:${USER_CACHE_SCOPE}:v1:me`, {
      id: `${fpOther}:${USER_CACHE_SCOPE}:v1:me`,
      scopeKey: `${fpOther}:${USER_CACHE_SCOPE}`,
      userFingerprint: fpOther,
      orgScope: USER_CACHE_SCOPE,
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'me',
      queryKey: [['me', 'get'], { type: 'query' }],
      data: { userId: 'user-other-sync', orgs: [{ orgId: 'org-9', slug: 'nine', name: 'Nine' }] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 90,
    });

    const qcTabA = new QueryClient();
    const qcTabB = new QueryClient();
    const qcTabC = new QueryClient();
    qcTabA.setQueryData([['today', 'list'], { type: 'query' }], { items: ['org-1'] });
    qcTabB.setQueryData([['today', 'list'], { type: 'query' }], { items: ['org-1'] });
    qcTabC.setQueryData([['me', 'get'], { type: 'query' }], {
      userId: 'user-sync',
      orgs: [
        { orgId: 'org-1', slug: 'one', name: 'One' },
        { orgId: 'org-2', slug: 'two', name: 'Two' },
      ],
    });
    qcTabC.setQueryData([['today', 'list'], { type: 'query' }], { items: ['org-2'] });

    const remoteWipes: CacheSyncWipeMessage[] = [];
    const stopSyncB = startQueryCacheSync({
      queryClient: qcTabB,
      getActiveOrgSlug: () => 'one',
      onRemoteWipe: (msg) => remoteWipes.push(msg),
      deps: { indexedDB: fakeIdb.factory, createChannel: hub.createChannel, storage, senderId: 'tab-b' },
    });
    const stopSyncC = startQueryCacheSync({
      queryClient: qcTabC,
      getActiveOrgSlug: () => 'two',
      deps: { indexedDB: fakeIdb.factory, createChannel: hub.createChannel, storage, senderId: 'tab-c' },
    });

    expect(Array.from(hub.channels).some((c) => c.name === QUERY_CACHE_CHANNEL_NAME)).toBe(true);

    // Scoped org_revoked wipes org-1 and USER_CACHE_SCOPE (me.get) in IndexedDB while preserving org-2,
    // and keeps Tab C (working in healthy org-2) intact while invalidating only its me.get membership.
    await wipeQueryCache({
      reason: 'org_revoked',
      orgId: 'org-1',
      queryClient: qcTabA,
      deps: { indexedDB: fakeIdb.factory, createChannel: hub.createChannel, storage, senderId: 'tab-a', now: () => now },
    });
    await flushAsync();

    expect(qcTabA.getQueryData([['today', 'list'], { type: 'query' }])).toBeUndefined();
    expect(qcTabB.getQueryData([['today', 'list'], { type: 'query' }])).toBeUndefined();
    expect(qcTabC.getQueryData([['today', 'list'], { type: 'query' }])).toEqual({ items: ['org-2'] });
    expect(qcTabC.getQueryState([['me', 'get'], { type: 'query' }])?.isInvalidated).toBe(true);
    expect(remoteWipes).toHaveLength(1);
    expect(remoteWipes[0]?.reason).toBe('org_revoked');
    expect(fakeIdb.records.has(`${fp}:org-1:v1:today`)).toBe(false);
    expect(fakeIdb.records.has(`${fp}:${USER_CACHE_SCOPE}:v1:me`)).toBe(false);
    expect(fakeIdb.records.has(`${fpOther}:${USER_CACHE_SCOPE}:v1:me`)).toBe(true);
    expect(fakeIdb.records.has(`${fp}:org-2:v1:today`)).toBe(true);

    // Logout wipe clears remaining IndexedDB entries and all tabs completely.
    await wipeQueryCache({
      reason: 'logout',
      queryClient: qcTabA,
      deps: { indexedDB: fakeIdb.factory, createChannel: hub.createChannel, senderId: 'tab-a', now: () => now },
    });
    await flushAsync();
    expect(fakeIdb.records.size).toBe(0);
    expect(qcTabC.getQueryData([['today', 'list'], { type: 'query' }])).toBeUndefined();
    expect(remoteWipes).toHaveLength(2);
    expect(remoteWipes[1]?.reason).toBe('logout');

    // Storage fallback leaves zero lingering sync keys in localStorage.
    const spySet = vi.spyOn(storage, 'setItem');
    const spyRemove = vi.spyOn(storage, 'removeItem');
    await wipeQueryCache({
      reason: 'session_expired',
      deps: { indexedDB: fakeIdb.factory, createChannel: null, storage, senderId: 'tab-a', now: () => now },
    });
    expect(spySet).toHaveBeenCalledWith(QUERY_CACHE_STORAGE_SYNC_KEY, expect.any(String));
    expect(spyRemove).toHaveBeenCalledWith(QUERY_CACHE_STORAGE_SYNC_KEY);
    expect(storage.getItem(QUERY_CACHE_STORAGE_SYNC_KEY)).toBeNull();

    stopSyncB();
    stopSyncC();
  });

  it('degrades silently when IndexedDB is unavailable or throws SecurityError', async () => {
    const qc = new QueryClient();
    const storage = makeAuthStorage('user-offline');

    const resNull = await hydrateQueryCacheForBoot({
      queryClient: qc,
      pathname: '/acme/vy',
      deps: { indexedDB: null, storage, isIsolated: () => false },
    });
    expect(resNull.hydratedCount).toBe(0);
    expect(resNull.timedOut).toBe(false);

    resetQueryCacheRuntimeForTest();
    const throwingIdb = createFakeIndexedDB({ throwOnOpen: true });
    const resThrow = await hydrateQueryCacheForBoot({
      queryClient: qc,
      pathname: '/acme/vy',
      deps: { indexedDB: throwingIdb.factory, storage, isIsolated: () => false },
    });
    expect(resThrow.hydratedCount).toBe(0);

    await expect(
      wipeQueryCache({
        reason: 'logout',
        queryClient: qc,
        deps: { indexedDB: throwingIdb.factory, createChannel: null, storage },
      }),
    ).resolves.toBeUndefined();
  });

  it('completes wipe after a slow IndexedDB open past timeoutMs and honors pending wipe marker on next boot (#13280)', async () => {
    const slowIdb = createFakeIndexedDB({ openDelayMs: 45 });
    const storage = makeAuthStorage('user-slow-wipe');
    const fp = fingerprintCacheUserId('user-slow-wipe');
    const now = 1_750_000_000_000;
    slowIdb.records.set(`${fp}:org-1:v${QUERY_CACHE_VERSION}:events`, {
      id: `${fp}:org-1:v${QUERY_CACHE_VERSION}:events`,
      scopeKey: `${fp}:org-1`,
      userFingerprint: fp,
      orgScope: 'org-1',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'events',
      queryKey: ['coworker-chat', 'events', 'org-1', 'gm', 'th-1'],
      data: { events: [{ type: 'agent.message', text: 'private' }] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 90,
    });

    const qc = new QueryClient();
    const start = Date.now();
    await wipeQueryCache({
      reason: 'logout',
      queryClient: qc,
      timeoutMs: 10,
      deps: { indexedDB: slowIdb.factory, createChannel: null, storage, now: () => now },
    });
    expect(Date.now() - start).toBeLessThan(200);
    // Marker stays durably recorded while slow open is still pending.
    expect(storage.getItem(QUERY_CACHE_PENDING_WIPE_KEY)).not.toBeNull();

    // Once the slow IndexedDB open completes, wipe finishes on disk and clears the pending marker.
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(slowIdb.records.size).toBe(0);
    expect(storage.getItem(QUERY_CACHE_PENDING_WIPE_KEY)).toBeNull();

    // Simulate navigation cutting off the previous tab before IDB opened: marker still set with stale records on disk.
    resetQueryCacheRuntimeForTest();
    const nextTabIdb = createFakeIndexedDB();
    nextTabIdb.records.set(`${fp}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`, {
      id: `${fp}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`,
      scopeKey: `${fp}:${USER_CACHE_SCOPE}`,
      userFingerprint: fp,
      orgScope: USER_CACHE_SCOPE,
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'me',
      queryKey: [['me', 'get'], { type: 'query' }],
      data: { userId: 'user-slow-wipe', orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Acme' }] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 90,
    });
    storage.setItem(QUERY_CACHE_PENDING_WIPE_KEY, JSON.stringify({ all: true, orgIds: [] }));

    const nextQc = new QueryClient();
    const bootRes = await hydrateQueryCacheForBoot({
      queryClient: nextQc,
      pathname: '/acme/vy',
      deps: { indexedDB: nextTabIdb.factory, storage, now: () => now, isIsolated: () => false },
    });
    expect(bootRes.hydratedCount).toBe(0);
    expect(nextQc.getQueryData([['me', 'get'], { type: 'query' }])).toBeUndefined();
    expect(nextTabIdb.records.size).toBe(0);
    expect(storage.getItem(QUERY_CACHE_PENDING_WIPE_KEY)).toBeNull();

    // If the IndexedDB clear transaction aborts, keep the durable pending-wipe marker so next boot retries (#13280).
    resetQueryCacheRuntimeForTest();
    const abortingIdb = createFakeIndexedDB({ abortClearTransaction: true });
    abortingIdb.records.set(`${fp}:org-1:v${QUERY_CACHE_VERSION}:events`, {
      id: `${fp}:org-1:v${QUERY_CACHE_VERSION}:events`,
      scopeKey: `${fp}:org-1`,
      userFingerprint: fp,
      orgScope: 'org-1',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'events',
      queryKey: ['coworker-chat', 'events', 'org-1', 'gm', 'th-1'],
      data: { events: [{ type: 'agent.message', text: 'must-retry-wipe' }] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 90,
    });
    await wipeQueryCache({
      reason: 'logout',
      queryClient: nextQc,
      deps: { indexedDB: abortingIdb.factory, createChannel: null, storage, now: () => now },
    });
    expect(abortingIdb.records.size).toBe(1);
    expect(storage.getItem(QUERY_CACHE_PENDING_WIPE_KEY)).not.toBeNull();

    // If draining an org-scoped pending wipe fails (aborted clear transaction), hydration MUST fail closed
    // and never hydrate stale org or me.get entries (#13280).
    resetQueryCacheRuntimeForTest();
    const failingOrgWipeIdb = createFakeIndexedDB({ abortClearTransaction: true });
    failingOrgWipeIdb.records.set(`${fp}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`, {
      id: `${fp}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`,
      scopeKey: `${fp}:${USER_CACHE_SCOPE}`,
      userFingerprint: fp,
      orgScope: USER_CACHE_SCOPE,
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'me',
      queryKey: [['me', 'get'], { type: 'query' }],
      data: { userId: 'user-slow-wipe', orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Acme' }] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 90,
    });
    failingOrgWipeIdb.records.set(`${fp}:org-1:v${QUERY_CACHE_VERSION}:today`, {
      id: `${fp}:org-1:v${QUERY_CACHE_VERSION}:today`,
      scopeKey: `${fp}:org-1`,
      userFingerprint: fp,
      orgScope: 'org-1',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'today',
      queryKey: [['today', 'list'], { type: 'query' }],
      data: { items: ['revoked-org-data'] },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 90,
    });
    storage.setItem(QUERY_CACHE_PENDING_WIPE_KEY, JSON.stringify({ all: false, orgIds: ['org-1'] }));
    const failClosedQc = new QueryClient();
    const failClosedBoot = await hydrateQueryCacheForBoot({
      queryClient: failClosedQc,
      pathname: '/acme/vy',
      deps: { indexedDB: failingOrgWipeIdb.factory, storage, now: () => now, isIsolated: () => false },
    });
    expect(failClosedBoot.hydratedCount).toBe(0);
    expect(failClosedQc.getQueryData([['me', 'get'], { type: 'query' }])).toBeUndefined();
    expect(failClosedQc.getQueryData([['today', 'list'], { type: 'query' }])).toBeUndefined();
    expect(storage.getItem(QUERY_CACHE_PENDING_WIPE_KEY)).not.toBeNull();

    const failClosedOrg = await hydrateOrgQueryCache({
      queryClient: failClosedQc,
      orgSlug: 'acme',
      deps: { indexedDB: failingOrgWipeIdb.factory, storage, now: () => now, isIsolated: () => false },
    });
    expect(failClosedOrg).toBe(0);
    expect(failClosedQc.getQueryData([['today', 'list'], { type: 'query' }])).toBeUndefined();
  });

  it('auto-busts and purges entries from an older app build tag on deploy (#13280)', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-deploy');
    const fp = fingerprintCacheUserId('user-deploy');
    const now = 1_750_000_000_000;

    fakeIdb.records.set(`${fp}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:build-old:me`, {
      id: `${fp}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:build-old:me`,
      scopeKey: `${fp}:${USER_CACHE_SCOPE}`,
      userFingerprint: fp,
      orgScope: USER_CACHE_SCOPE,
      version: QUERY_CACHE_VERSION,
      buildTag: 'build-old',
      queryHash: 'me',
      queryKey: [['me', 'get'], { type: 'query' }],
      data: { userId: 'user-deploy', legacyShape: true, orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Acme' }] },
      dataUpdatedAt: now - 1_000,
      persistedAt: now - 1_000,
      lastAccessedAt: now - 1_000,
      approxBytes: 120,
    });

    const qc = new QueryClient();
    const res = await hydrateQueryCacheForBoot({
      queryClient: qc,
      pathname: '/acme/vy',
      deps: { indexedDB: fakeIdb.factory, storage, now: () => now, isIsolated: () => false, buildTag: 'build-new' },
    });
    expect(res.hydratedCount).toBe(0);
    expect(qc.getQueryData([['me', 'get'], { type: 'query' }])).toBeUndefined();
    await flushAsync();
    // Stale entry from old build is purged automatically.
    expect(fakeIdb.records.size).toBe(0);
  });

  it('keeps other healthy tabs QueryClient and shell prefs intact on a local crash-recovery wipe (#13280)', async () => {
    const fakeIdb = createFakeIndexedDB();
    const hub = createFakeBroadcastHub();
    const storage = makeAuthStorage('user-crash');
    storage.setItem('ludy-shell-chrome-v1', JSON.stringify({ sidebarCollapsed: true }));
    const fp = fingerprintCacheUserId('user-crash');
    const now = 1_750_000_000_000;

    fakeIdb.records.set(`${fp}:org-1:v${QUERY_CACHE_VERSION}:${QUERY_CACHE_BUILD_TAG}:today`, {
      id: `${fp}:org-1:v${QUERY_CACHE_VERSION}:${QUERY_CACHE_BUILD_TAG}:today`,
      scopeKey: `${fp}:org-1`,
      userFingerprint: fp,
      orgScope: 'org-1',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'today',
      queryKey: [['today', 'list'], { type: 'query' }],
      data: { badPayload: true },
      dataUpdatedAt: now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes: 60,
    });

    const qcTabHealthy = new QueryClient();
    qcTabHealthy.setQueryData([['today', 'list'], { type: 'query' }], { items: ['healthy-tab-data'] });
    const remoteWipes: CacheSyncWipeMessage[] = [];
    const stopSync = startQueryCacheSync({
      queryClient: qcTabHealthy,
      getActiveOrgSlug: () => 'acme',
      onRemoteWipe: (msg) => remoteWipes.push(msg),
      deps: { indexedDB: fakeIdb.factory, createChannel: hub.createChannel, senderId: 'tab-healthy' },
    });

    // ErrorPage crash recovery wipes shared IndexedDB locally with broadcast: false.
    await wipeQueryCache({
      reason: 'manual',
      broadcast: false,
      deps: { indexedDB: fakeIdb.factory, createChannel: hub.createChannel, storage, senderId: 'tab-crashed', now: () => now },
    });
    await flushAsync();

    // Shared IndexedDB is wiped so reload starts fresh, while the healthy tab keeps live memory & shell prefs.
    expect(fakeIdb.records.size).toBe(0);
    expect(remoteWipes).toHaveLength(0);
    expect(qcTabHealthy.getQueryData([['today', 'list'], { type: 'query' }])).toEqual({ items: ['healthy-tab-data'] });
    expect(storage.getItem('ludy-shell-chrome-v1')).toBe(JSON.stringify({ sidebarCollapsed: true }));
    stopSync();
  });
});

describe('query-cache-idb security hardening (#13315)', () => {
  it('prevents cross-account IndexedDB cache poisoning when Account B signs in on another tab without SIGNED_OUT', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-a');
    const now = Date.now();
    const fpA = fingerprintCacheUserId('user-a');
    const fpB = fingerprintCacheUserId('user-b');
    const switchEvents: number[] = [];
    const deps = {
      indexedDB: fakeIdb.factory,
      storage,
      now: () => now,
      isIsolated: () => false,
      pathname: () => '/shared/vy',
    };

    const qc = new QueryClient();
    const stop = attachQueryCachePersister({
      queryClient: qc,
      getActiveOrgSlug: () => 'shared',
      onSessionSwitch: () => {
        switchEvents.push(Date.now());
      },
      deps,
    });

    // Account A populates me.get + Vy coworker-chat events in shared org-1, plus starts an in-flight fetch.
    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-a',
      orgs: [{ orgId: 'org-1', slug: 'shared', name: 'Shared' }],
    });
    await fetchIntoCache(qc, ['coworker-chat', 'events', 'org-1', 'gm', 'th-secret-a'], {
      events: [{ type: 'agent.message', text: 'Account A private Vy thread' }],
    });
    await flushAsync();
    expect(Array.from(fakeIdb.records.values()).every((r) => r.userFingerprint === fpA)).toBe(true);
    expect(fakeIdb.records.size).toBe(2);

    let resolveInflightA!: (val: { items: Array<{ id: string }> }) => void;
    const inflightPromiseA = qc.fetchQuery({
      queryKey: [['today', 'list'], { type: 'query' }],
      queryFn: () =>
        new Promise<{ items: Array<{ id: string }> }>((resolve) => {
          resolveInflightA = resolve;
        }),
    });

    // Account B signs in on another tab -> ludy-auth silently flips to user-b (no SIGNED_OUT event).
    storage.setItem(
      'ludy-auth',
      JSON.stringify({
        access_token: 'header.payload.sig',
        user: { id: 'user-b' },
      }),
    );

    // Account A's in-flight fetch resolves AFTER storage switched to Account B.
    resolveInflightA({ items: [{ id: 'account-a-inflight-secret' }] });
    await inflightPromiseA.catch(() => undefined);
    await flushAsync();

    // Session switch was detected: Account A's in-memory queries were cleared, Account A's IDB entries purged,
    // and ZERO records were persisted under Account B's fingerprint.
    expect(switchEvents.length).toBeGreaterThanOrEqual(1);
    expect(qc.getQueryData(['coworker-chat', 'events', 'org-1', 'gm', 'th-secret-a'])).toBeUndefined();
    expect(qc.getQueryData([['today', 'list'], { type: 'query' }])).toBeUndefined();
    expect(Array.from(fakeIdb.records.values()).filter((r) => r.userFingerprint === fpB)).toHaveLength(0);
    expect(Array.from(fakeIdb.records.values()).filter((r) => r.userFingerprint === fpA)).toHaveLength(0);

    // Scenario 2: Account A has resolved coworker-chat in RAM when Account B signs in and fetches me.get
    // for the SAME shared org-1. me.get rescan MUST NOT persist Account A's Vy history under fpB.
    storage.setItem(
      'ludy-auth',
      JSON.stringify({
        access_token: 'header.payload.sig',
        user: { id: 'user-a' },
      }),
    );
    reconcileQueryCacheSession({ queryClient: qc, deps });
    await fetchIntoCache(qc, ['coworker-chat', 'events', 'org-1', 'gm', 'th-secret-a2'], {
      events: [{ type: 'agent.message', text: 'Account A secret 2' }],
    });
    await flushAsync();

    // Switch localStorage to Account B without calling reconcile first.
    storage.setItem(
      'ludy-auth',
      JSON.stringify({
        access_token: 'header.payload.sig',
        user: { id: 'user-b' },
      }),
    );

    // Account B fetches me.get in the same QueryClient (shared org-1).
    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-b',
      orgs: [{ orgId: 'org-1', slug: 'shared', name: 'Shared' }],
    });
    await flushAsync();

    // Only Account B's me.get may exist under fpB; Account A's coworker-chat was evicted and never cross-persisted.
    const fpBRecords = Array.from(fakeIdb.records.values()).filter((r) => r.userFingerprint === fpB);
    expect(fpBRecords).toHaveLength(1);
    expect(classifyPersistableQuery(fpBRecords[0]!.queryKey)?.path).toBe('me.get');
    expect(qc.getQueryData(['coworker-chat', 'events', 'org-1', 'gm', 'th-secret-a2'])).toBeUndefined();

    // Scenario 3: Stale manual setQueryData rollback from Account A (e.g. mutation onError restoring
    // notifications.list) MUST NEVER be persisted under Account B directly or via me.get rescan.
    qc.setQueryData(
      [['notifications', 'list'], { type: 'query' }],
      { items: [{ id: 'account-a-rollback-notification' }] },
      { updatedAt: now + 2_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-b',
      orgs: [{ orgId: 'org-1', slug: 'shared', name: 'Shared' }],
    });
    await flushAsync();
    const fpBPathsAfterRollback = Array.from(fakeIdb.records.values())
      .filter((r) => r.userFingerprint === fpB)
      .map((r) => classifyPersistableQuery(r.queryKey)?.path);
    expect(fpBPathsAfterRollback).toEqual(['me.get']);

    stop();
  });

  it('cancels queries, clears memory, and aborts pending microtask writes on ludy-auth storage event switch', async () => {
    const fakeIdb = createFakeIndexedDB({ openDelayMs: 15 });
    const storage = makeAuthStorage('user-a');
    const now = Date.now();
    const fpA = fingerprintCacheUserId('user-a');
    const fpB = fingerprintCacheUserId('user-b');
    const listeners = new Map<string, Set<(ev: StorageEvent) => void>>();
    const fakeWindow = {
      addEventListener: (type: string, cb: (ev: StorageEvent) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(cb);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, cb: (ev: StorageEvent) => void) => {
        listeners.get(type)?.delete(cb);
      },
    };
    vi.stubGlobal('window', fakeWindow);

    try {
      const deps = {
        indexedDB: fakeIdb.factory,
        storage,
        now: () => now,
        isIsolated: () => false,
        pathname: () => '/acme/vy',
      };
      const qc = new QueryClient();
      const onSwitch = vi.fn();
      const stop = attachQueryCachePersister({
        queryClient: qc,
        getActiveOrgSlug: () => 'acme',
        onSessionSwitch: onSwitch,
        deps,
      });

      // Resolve Account A fetches while IDB open is delayed so flush() is pending in flight.
      await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
        userId: 'user-a',
        orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Acme' }],
      });
      await fetchIntoCache(qc, ['coworker-chat', 'events', 'org-1', 'gm', 'th-1'], {
        events: [{ type: 'agent.message', text: 'Queued A write' }],
      });

      // Before IDB open/flush completes, another tab writes Account B to ludy-auth and fires storage event.
      storage.setItem(
        'ludy-auth',
        JSON.stringify({
          access_token: 'header.payload.sig',
          user: { id: 'user-b' },
        }),
      );
      for (const cb of listeners.get('storage') ?? []) {
        cb({ key: 'ludy-auth' } as StorageEvent);
      }

      await new Promise((resolve) => setTimeout(resolve, 40));
      await flushAsync();
      expect(onSwitch).toHaveBeenCalledTimes(1);
      expect(qc.getQueryData(['coworker-chat', 'events', 'org-1', 'gm', 'th-1'])).toBeUndefined();
      // Neither Account A's queued write nor anything under Account B was written.
      expect(Array.from(fakeIdb.records.values()).filter((r) => r.userFingerprint === fpA)).toHaveLength(0);
      expect(Array.from(fakeIdb.records.values()).filter((r) => r.userFingerprint === fpB)).toHaveLength(0);
      stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('blocks revoked org members from seeing cached Vy/Inbox content prior to live server org confirmation, binds slug+orgId pairs, and purges on revocation', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-revoked');
    const fp = fingerprintCacheUserId('user-revoked');
    const now = Date.now();
    const deps = {
      indexedDB: fakeIdb.factory,
      storage,
      now: () => now,
      isIsolated: () => false,
      pathname: () => '/acme/vy',
    };

    const seed = (
      id: string,
      orgScope: string,
      queryKey: readonly unknown[],
      data: unknown,
    ): PersistedQueryEntry => ({
      id,
      scopeKey: `${fp}:${orgScope}`,
      userFingerprint: fp,
      orgScope,
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: id,
      queryKey,
      data,
      dataUpdatedAt: now - 2_000,
      persistedAt: now - 2_000,
      lastAccessedAt: now - 2_000,
      approxBytes: 120,
    });

    fakeIdb.records.set(
      'me',
      seed('me', USER_CACHE_SCOPE, [['me', 'get'], { type: 'query' }], {
        userId: 'user-revoked',
        orgs: [
          { orgId: 'org-revoked', slug: 'acme', name: 'Acme' },
          { orgId: 'org-healthy', slug: 'healthy', name: 'Healthy' },
        ],
      }),
    );
    fakeIdb.records.set(
      'apps',
      seed('apps', 'org-revoked', [['org', 'apps'], { type: 'query' }], {
        apps: [{ id: 'inbox', effective: true }],
      }),
    );
    fakeIdb.records.set(
      'nav',
      seed('nav', 'org-revoked', [['navPrefs', 'get'], { type: 'query' }], { pinned: ['/inbox'] }),
    );
    fakeIdb.records.set(
      'vy',
      seed('vy', 'org-revoked', ['coworker-chat', 'events', 'org-revoked', 'gm', 'th-1'], {
        events: [{ type: 'agent.message', text: 'Confidential Vy thread' }],
      }),
    );
    fakeIdb.records.set(
      'conv',
      seed('conv', 'org-revoked', [['conversations', 'list'], { type: 'query', input: { status: 'open' } }], {
        items: [{ id: 'conv-1', subject: 'Confidential customer thread' }],
      }),
    );
    fakeIdb.records.set(
      'inbox',
      seed('inbox', 'org-revoked', [['inbox', 'list'], { type: 'query' }], {
        items: [{ id: 'msg-1' }],
      }),
    );
    fakeIdb.records.set(
      'healthy-vy',
      seed('healthy-vy', 'org-healthy', ['coworker-chat', 'events', 'org-healthy', 'gm', 'th-2'], {
        events: [{ type: 'agent.message', text: 'Healthy org Vy thread' }],
      }),
    );

    const qc = new QueryClient();
    const bootRes = await hydrateQueryCacheForBoot({
      queryClient: qc,
      pathname: '/acme/vy',
      deps,
    });

    // Boot hydrates ONLY Tier 1 shell chrome (me.get, org.apps, navPrefs.get) and ZERO Tier 2 content.
    expect(bootRes.hydratedCount).toBe(3);
    expect(qc.getQueryData([['me', 'get'], { type: 'query' }])).toBeDefined();
    expect(qc.getQueryData([['org', 'apps'], { type: 'query' }])).toBeDefined();
    expect(qc.getQueryData([['navPrefs', 'get'], { type: 'query' }])).toBeDefined();
    expect(qc.getQueryData(['coworker-chat', 'events', 'org-revoked', 'gm', 'th-1'])).toBeUndefined();
    expect(
      qc.getQueryData([['conversations', 'list'], { type: 'query', input: { status: 'open' } }]),
    ).toBeUndefined();
    expect(qc.getQueryData([['inbox', 'list'], { type: 'query' }])).toBeUndefined();
    expect(isOrgAccessConfirmed(qc, { orgSlug: 'acme', orgId: 'org-revoked', deps })).toBe(false);

    // confirmOrgAccess without live me.get or explicit orgId MUST NOT trust hydrated me.get (prevents slug-rename leak).
    expect(confirmOrgAccess(qc, { orgSlug: 'acme', deps })).toBe(false);
    // Attempting Tier 2 hydration before server confirmation fails closed.
    expect(await hydrateOrgContentQueryCache({ queryClient: qc, orgSlug: 'acme', deps })).toBe(0);
    expect(qc.getQueryData(['coworker-chat', 'events', 'org-revoked', 'gm', 'th-1'])).toBeUndefined();

    // Even after live me.get drops the revoked org, resolveKnownOrgId still resolves org-revoked for targeted purging.
    qc.setQueryData(
      [['me', 'get'], { type: 'query' }],
      { userId: 'user-revoked', orgs: [{ orgId: 'org-healthy', slug: 'healthy', name: 'Healthy' }] },
      { updatedAt: now },
    );
    expect(resolveKnownOrgId(qc, 'acme')).toBe('org-revoked');

    // Evicting org-scoped queries from RAM removes cached org.apps & navPrefs while keeping me.get intact,
    // preventing 403 NOT_A_MEMBER from re-applying stale cached org.apps in a router.invalidate() loop (#13315).
    evictOrgScopedQueriesFromMemory(qc);
    expect(qc.getQueryData([['org', 'apps'], { type: 'query' }])).toBeUndefined();
    expect(qc.getQueryData([['navPrefs', 'get'], { type: 'query' }])).toBeUndefined();
    expect(qc.getQueryData([['me', 'get'], { type: 'query' }])).toBeDefined();

    // Slug-rename protection: confirming ('acme', 'org-new') must NOT confirm ('acme', 'org-revoked') or hydrate org-revoked.
    expect(confirmOrgAccess(qc, { orgSlug: 'acme', orgId: 'org-new', deps })).toBe(true);
    expect(isOrgAccessConfirmed(qc, { orgSlug: 'acme', orgId: 'org-new', deps })).toBe(true);
    expect(isOrgAccessConfirmed(qc, { orgSlug: 'acme', orgId: 'org-revoked', deps })).toBe(false);
    expect(await hydrateOrgContentQueryCache({ queryClient: qc, orgSlug: 'acme', orgId: 'org-revoked', deps })).toBe(0);
    // Revoking by orgId atomically removes the paired orgSlug entry too.
    revokeOrgAccessConfirmation(qc, 'org-new');
    expect(isOrgAccessConfirmed(qc, { orgSlug: 'acme', deps })).toBe(false);
    expect(isOrgAccessConfirmed(qc, { orgId: 'org-new', deps })).toBe(false);

    // Session validation tokens become invalid immediately upon wipe or session change.
    const tokenBeforeWipe = getSessionValidationToken(qc, deps);
    expect(isSessionValidationTokenCurrent(qc, tokenBeforeWipe, deps)).toBe(true);

    // Server returns SESSION_REVOKED_IN_ORG / 403 -> revoke confirmation & purge org-revoked + me.get,
    // while keeping healthy org intact.
    revokeOrgAccessConfirmation(qc, 'acme');
    await wipeQueryCache({
      reason: 'org_revoked',
      orgId: 'org-revoked',
      queryClient: qc,
      deps: { ...deps, createChannel: null },
    });
    expect(isSessionValidationTokenCurrent(qc, tokenBeforeWipe, deps)).toBe(false);
    // A denial token captured right AFTER the targeted org_revoked wipe stays current within the same session
    // (blocking 403 reload loops) until a subsequent logout/session switch invalidates it (unblocking re-login).
    const postWipeDeniedToken = getSessionValidationToken(qc, deps);
    expect(isSessionValidationTokenCurrent(qc, postWipeDeniedToken, deps)).toBe(true);
    expect(fakeIdb.records.has('vy')).toBe(false);
    expect(fakeIdb.records.has('conv')).toBe(false);
    expect(fakeIdb.records.has('inbox')).toBe(false);
    expect(fakeIdb.records.has('apps')).toBe(false);
    expect(fakeIdb.records.has('me')).toBe(false);
    expect(fakeIdb.records.has('healthy-vy')).toBe(true);

    // If a live query errored (e.g. role downgrade 403) before content hydration, hydration must not overwrite it.
    const qcHealthy = new QueryClient();
    qcHealthy.setQueryData(
      [['me', 'get'], { type: 'query' }],
      { userId: 'user-revoked', orgs: [{ orgId: 'org-healthy', slug: 'healthy', name: 'Healthy' }] },
      { updatedAt: now },
    );
    await qcHealthy
      .fetchQuery({
        queryKey: ['coworker-chat', 'events', 'org-healthy', 'gm', 'th-2'],
        queryFn: async () => {
          throw new Error('403 FORBIDDEN');
        },
        retry: false,
      })
      .catch(() => undefined);
    expect(confirmOrgAccess(qcHealthy, { orgSlug: 'healthy', orgId: 'org-healthy', deps })).toBe(true);
    expect(
      await hydrateOrgContentQueryCache({ queryClient: qcHealthy, orgSlug: 'healthy', orgId: 'org-healthy', deps }),
    ).toBe(0);
    expect(qcHealthy.getQueryState(['coworker-chat', 'events', 'org-healthy', 'gm', 'th-2'])?.status).toBe('error');

    // A subsequent logout wipe invalidates postWipeDeniedToken so same-tab re-login to 'acme' revalidates cleanly.
    await wipeQueryCache({
      reason: 'logout',
      queryClient: qc,
      deps: { ...deps, createChannel: null },
    });
    expect(isSessionValidationTokenCurrent(qc, postWipeDeniedToken, deps)).toBe(false);
  });

  it('replays pending org_revoked wipes using the original account fingerprint when another account boots next', async () => {
    const storage = makeAuthStorage('user-a');
    const fpA = fingerprintCacheUserId('user-a');
    const fpB = fingerprintCacheUserId('user-b');
    const now = Date.now();

    // User A's org_revoked wipe aborts -> durable pending wipe marker stores fpA + org-1.
    const abortingIdb = createFakeIndexedDB({ abortClearTransaction: true });
    await wipeQueryCache({
      reason: 'org_revoked',
      orgId: 'org-1',
      deps: { indexedDB: abortingIdb.factory, createChannel: null, storage, now: () => now },
    });
    expect(storage.getItem(QUERY_CACHE_PENDING_WIPE_KEY)).not.toBeNull();

    // Next boot is Account B in shared org-1: draining the pending wipe MUST delete Account A's org-1
    // and preserve Account B's org-1 and me.get entries.
    resetQueryCacheRuntimeForTest();
    const nextIdb = createFakeIndexedDB();
    nextIdb.records.set(`${fpA}:org-1:v${QUERY_CACHE_VERSION}:vy`, {
      id: `${fpA}:org-1:v${QUERY_CACHE_VERSION}:vy`,
      scopeKey: `${fpA}:org-1`,
      userFingerprint: fpA,
      orgScope: 'org-1',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'vy',
      queryKey: ['coworker-chat', 'events', 'org-1', 'gm', 'th-a'],
      data: { events: [{ text: 'User A revoked org data' }] },
      dataUpdatedAt: now - 1_000,
      persistedAt: now - 1_000,
      lastAccessedAt: now - 1_000,
      approxBytes: 90,
    });
    nextIdb.records.set(`${fpB}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`, {
      id: `${fpB}:${USER_CACHE_SCOPE}:v${QUERY_CACHE_VERSION}:me`,
      scopeKey: `${fpB}:${USER_CACHE_SCOPE}`,
      userFingerprint: fpB,
      orgScope: USER_CACHE_SCOPE,
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'me',
      queryKey: [['me', 'get'], { type: 'query' }],
      data: { userId: 'user-b', orgs: [{ orgId: 'org-1', slug: 'shared', name: 'Shared' }] },
      dataUpdatedAt: now - 1_000,
      persistedAt: now - 1_000,
      lastAccessedAt: now - 1_000,
      approxBytes: 90,
    });
    nextIdb.records.set(`${fpB}:org-1:v${QUERY_CACHE_VERSION}:apps`, {
      id: `${fpB}:org-1:v${QUERY_CACHE_VERSION}:apps`,
      scopeKey: `${fpB}:org-1`,
      userFingerprint: fpB,
      orgScope: 'org-1',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'apps',
      queryKey: [['org', 'apps'], { type: 'query' }],
      data: { apps: [{ id: 'tasks', effective: true }] },
      dataUpdatedAt: now - 1_000,
      persistedAt: now - 1_000,
      lastAccessedAt: now - 1_000,
      approxBytes: 90,
    });

    storage.setItem(
      'ludy-auth',
      JSON.stringify({
        access_token: 'header.payload.sig',
        user: { id: 'user-b' },
      }),
    );

    const qcB = new QueryClient();
    const resB = await hydrateQueryCacheForBoot({
      queryClient: qcB,
      pathname: '/shared/vy',
      deps: { indexedDB: nextIdb.factory, storage, now: () => now, isIsolated: () => false },
    });
    expect(resB.hydratedCount).toBe(2);
    expect(nextIdb.records.has(`${fpA}:org-1:v${QUERY_CACHE_VERSION}:vy`)).toBe(false);
    expect(nextIdb.records.has(`${fpB}:org-1:v${QUERY_CACHE_VERSION}:apps`)).toBe(true);
    expect(storage.getItem(QUERY_CACHE_PENDING_WIPE_KEY)).toBeNull();
  });

  it('never persists org.get tokens/PII or calendar.unifiedRange hr_events and purges tampered IDB records', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-scrub');
    const fp = fingerprintCacheUserId('user-scrub');
    const now = Date.now();
    const deps = {
      indexedDB: fakeIdb.factory,
      storage,
      now: () => now,
      isIsolated: () => false,
      pathname: () => '/acme/calendar',
    };

    const qc = new QueryClient();
    const stop = attachQueryCachePersister({
      queryClient: qc,
      getActiveOrgSlug: () => 'acme',
      deps,
    });

    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-scrub',
      orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Acme' }],
    });
    // org.get carries sensitive inboundAddress / conversationAddress tokens and member emails: must NEVER persist.
    await fetchIntoCache(qc, [['org', 'get'], { type: 'query' }], {
      id: 'org-1',
      inboundAddress: 'tok-inbound-123@example.com',
      conversationAddress: 'tok-conv-456@example.com',
      taxCode: '0000000000',
      members: [{ email: 'owner@example.com' }],
    });
    // calendar.unifiedRange with hr_events layer must NEVER persist.
    await fetchIntoCache(
      qc,
      [['calendar', 'unifiedRange'], { type: 'query', input: { layers: ['my_calendar', 'hr_events'] } }],
      { items: [{ id: 'hr-1', layer: 'hr_events', title: 'Leave request' }] },
    );
    // Defense-in-depth: even without layers in input, a payload containing hr_events items or layerMeta must NEVER persist.
    await fetchIntoCache(
      qc,
      [['calendar', 'unifiedRange'], { type: 'query', input: { from: '2026-12-01', to: '2026-12-31' } }],
      { items: [{ id: 'hr-2', layer: 'hr_events', title: 'Employee birthday' }] },
    );
    await fetchIntoCache(
      qc,
      [['calendar', 'unifiedRange'], { type: 'query', input: { from: '2026-11-01', to: '2026-11-30' } }],
      { items: [], layerMeta: { hr_events: { count: 2 } } },
    );
    // Safe calendar.unifiedRange without hr_events IS persisted, including non-HR labels starting with "hr" letters
    // (such as "hours", "hourly", "href") that must not trigger false-positive HR scrubbing.
    await fetchIntoCache(
      qc,
      [['calendar', 'unifiedRange'], { type: 'query', input: { layers: ['my_calendar', 'my_tasks'] } }],
      {
        items: [
          { id: 'cal-1', layer: 'my_calendar', source: 'hours', title: 'Team standup' },
          { id: 'cal-2', layer: 'hourly', source: 'href', title: 'Billable review' },
        ],
        layerMeta: { hours: { count: 1 } },
      },
    );
    // Conversations list with `before` cursor pagination must NEVER persist (#13315).
    expect(
      classifyPersistableQuery([['conversations', 'list'], { type: 'query', input: { before: 'cursor-123' } }]),
    ).toBeNull();
    await flushAsync();

    const persistedPaths = Array.from(fakeIdb.records.values())
      .map((r) => classifyPersistableQuery(r.queryKey)?.path)
      .sort();
    expect(persistedPaths).toEqual(['calendar.unifiedRange', 'me.get']);
    const persistedCal = Array.from(fakeIdb.records.values()).find(
      (r) => classifyPersistableQuery(r.queryKey)?.path === 'calendar.unifiedRange',
    );
    expect(persistedCal?.data).toEqual({
      items: [
        { id: 'cal-1', layer: 'my_calendar', source: 'hours', title: 'Team standup' },
        { id: 'cal-2', layer: 'hourly', source: 'href', title: 'Billable review' },
      ],
      layerMeta: { hours: { count: 1 } },
    });

    // Seed a tampered calendar entry with hr_events items in IDB: hydration must reject & delete it.
    fakeIdb.records.set('tampered-hr-cal', {
      id: 'tampered-hr-cal',
      scopeKey: `${fp}:org-1`,
      userFingerprint: fp,
      orgScope: 'org-1',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'tampered-hr-cal',
      queryKey: [['calendar', 'unifiedRange'], { type: 'query', input: { from: '2026-12-01' } }],
      data: { items: [{ id: 'hr-tampered', source: 'hr_leave', title: 'Sick leave' }] },
      dataUpdatedAt: now - 1_000,
      persistedAt: now - 1_000,
      lastAccessedAt: now - 1_000,
      approxBytes: 120,
    });
    // Also seed a disallowed org.get entry in an untouched org scope: sweepExpiredQueryCacheEntries purges it.
    fakeIdb.records.set('untouched-org-get', {
      id: 'untouched-org-get',
      scopeKey: `${fp}:org-untouched`,
      userFingerprint: fp,
      orgScope: 'org-untouched',
      version: QUERY_CACHE_VERSION,
      buildTag: QUERY_CACHE_BUILD_TAG,
      queryHash: 'org-get',
      queryKey: [['org', 'get'], { type: 'query' }],
      data: { inboundAddress: 'untouched-token@example.com' },
      dataUpdatedAt: now - 1_000,
      persistedAt: now - 1_000,
      lastAccessedAt: now - 1_000,
      approxBytes: 120,
    });

    const qcFresh = new QueryClient();
    qcFresh.setQueryData(
      [['me', 'get'], { type: 'query' }],
      { userId: 'user-scrub', orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Acme' }] },
      { updatedAt: now },
    );
    expect(confirmOrgAccess(qcFresh, { orgSlug: 'acme', orgId: 'org-1', deps })).toBe(true);
    const hydratedCount = await hydrateOrgContentQueryCache({
      queryClient: qcFresh,
      orgSlug: 'acme',
      orgId: 'org-1',
      deps,
    });
    await flushAsync();
    expect(hydratedCount).toBe(1);
    expect(
      qcFresh.getQueryData([['calendar', 'unifiedRange'], { type: 'query', input: { from: '2026-12-01' } }]),
    ).toBeUndefined();
    expect(fakeIdb.records.has('tampered-hr-cal')).toBe(false);

    const sweptDisallowed = await sweepExpiredQueryCacheEntries({ deps });
    expect(sweptDisallowed).toBe(1);
    expect(fakeIdb.records.has('untouched-org-get')).toBe(false);

    stop();
  });

  it('enforces a bounded 20-thread LRU cap on coworker-chat.events per org without evicting core org queries (#13507)', async () => {
    const fakeIdb = createFakeIndexedDB();
    const storage = makeAuthStorage('user-vy-lru');
    let now = 1_767_000_000_000;
    const deps = {
      indexedDB: fakeIdb.factory,
      storage,
      now: () => now,
      isIsolated: () => false,
      pathname: () => '/acme/vy',
    };

    const qc = new QueryClient();
    const stop = attachQueryCachePersister({
      queryClient: qc,
      getActiveOrgSlug: () => 'acme',
      deps,
    });

    await fetchIntoCache(qc, [['me', 'get'], { type: 'query' }], {
      userId: 'user-vy-lru',
      orgs: [{ orgId: 'org-vy', slug: 'acme', name: 'Acme' }],
    });
    await fetchIntoCache(qc, ['coworker-chat', 'coworkers', 'org-vy'], {
      enabled: true,
      coworkers: [{ id: 'ent-1', coworkerKey: 'gm', status: 'active' }],
    });
    await fetchIntoCache(qc, ['coworker-chat', 'threads', 'org-vy', 'gm'], {
      threads: [{ id: 'thread-23', coworkerKey: 'gm', title: 'Latest' }],
    });
    await flushAsync();

    // Persist 23 distinct Vy threads in ascending timestamp order; only the 20 most recent must survive.
    for (let i = 1; i <= 23; i += 1) {
      now += 1_000;
      await fetchIntoCache(qc, ['coworker-chat', 'events', 'org-vy', 'gm', `thread-${String(i).padStart(2, '0')}`], {
        events: [
          {
            type: 'agent.message',
            sessionId: `sess-${i}`,
            messageId: `msg-${i}`,
            role: 'coworker',
            text: `Reply ${i}`,
          },
        ],
        nextCursor: null,
      });
      await flushAsync();
    }

    const orgRecords = Array.from(fakeIdb.records.values()).filter((r) => r.orgScope === 'org-vy');
    const eventRecords = orgRecords.filter((r) => classifyPersistableQuery(r.queryKey)?.path === 'coworker-chat.events');
    const persistedThreadIds = eventRecords.map((r) => String(r.queryKey[4])).sort();

    expect(eventRecords).toHaveLength(VY_CACHED_EVENT_THREADS_MAX_PER_ORG);
    expect(persistedThreadIds).not.toContain('thread-01');
    expect(persistedThreadIds).not.toContain('thread-02');
    expect(persistedThreadIds).not.toContain('thread-03');
    expect(persistedThreadIds).toContain('thread-04');
    expect(persistedThreadIds).toContain('thread-23');

    // Non-event Vy metadata queries in the same org must stay intact.
    expect(orgRecords.some((r) => classifyPersistableQuery(r.queryKey)?.path === 'coworker-chat.coworkers')).toBe(true);
    expect(orgRecords.some((r) => classifyPersistableQuery(r.queryKey)?.path === 'coworker-chat.threads')).toBe(true);

    // Wiping or purging other users also clears Vy active-thread pointers alongside IDB entries.
    const authUserA = makeAuthStorage('user-vy-lru');
    const authUserB = makeAuthStorage('user-vy-other');
    writeLastActiveVyThreadId('org-vy', 'thread-23', { authStorage: authUserA, isIsolated: () => false, pathname: () => '/acme/vy' });
    writeLastActiveVyThreadId('org-vy', 'thread-other', { authStorage: authUserB, isIsolated: () => false, pathname: () => '/acme/vy' });
    expect(readLastActiveVyThreadId('org-vy', { authStorage: authUserA, isIsolated: () => false, pathname: () => '/acme/vy' })).toBe('thread-23');

    await purgeOtherUsersQueryCache({
      keepUserFingerprint: fingerprintCacheUserId('user-vy-other'),
      deps,
    });
    expect(readLastActiveVyThreadId('org-vy', { authStorage: authUserA, isIsolated: () => false, pathname: () => '/acme/vy' })).toBeNull();
    expect(readLastActiveVyThreadId('org-vy', { authStorage: authUserB, isIsolated: () => false, pathname: () => '/acme/vy' })).toBe('thread-other');

    await wipeQueryCache({ queryClient: qc, reason: 'logout', deps });
    expect(readLastActiveVyThreadId('org-vy', { authStorage: authUserB, isIsolated: () => false, pathname: () => '/acme/vy' })).toBeNull();
    clearLastActiveVyThreadIds();
    stop();
  });
});
