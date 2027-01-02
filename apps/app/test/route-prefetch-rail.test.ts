// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hover-intent route prefetching on Calendar, Mail, Contacts/Companies, and Vy Workspace (#14489).
import { readFileSync } from 'node:fs';
import { QueryClient } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ON_CALENDAR_LAYERS } from '@ludy/kernel-contract';
import { OPEN_TASK_STATUSES } from '../src/lib/agents.ts';
import {
  buildCalendarUnifiedRangeInput,
  canPrefetchCalendarUnifiedRange,
  defaultCalendarUnifiedRangeInput,
  writeCalendarLayerPrefs,
} from '../src/lib/calendar-range.ts';
import { writeStoredCrmView } from '../src/lib/crm-view-prefs.ts';
import {
  MAIL_PREFETCH_MAX_ENTRIES,
  defaultMailThreadGetInput,
  invalidateAllMailPrefetch,
  invalidateMailPrefetchMailbox,
} from '../src/lib/mail-prefetch.ts';
import {
  CRM_PARTY_VIEW_SCOPE,
  MAIL_THREAD_LIST_PAGE_SIZE,
  contactsListOrgQueryKey,
  defaultContactsListFilter,
  defaultContactsListPageInput,
  defaultCrmCustomFieldsListInput,
  defaultCrmLoyaltyTiersInput,
  defaultMailFolderListInput,
  defaultMailMailboxListInput,
  defaultMailProviderStatusInput,
  defaultMailThreadListInput,
  defaultSavedViewsListInput,
  defaultVyActivityListInput,
  defaultVyOutputsListInput,
  defaultVyPendingInboxInput,
  defaultVyRoutinesListInput,
  defaultVyTasksListInput,
  mailQuickFilterToThreadListFlags,
} from '../src/lib/rail-route-prefetch.ts';
import {
  ROUTE_PREFETCH_MIN_STALE_TIME_MS,
  prefetchOrgInfiniteQuery,
} from '../src/lib/route-prefetch.ts';

interface RecordedCall {
  readonly kind: 'query' | 'infinite';
  readonly route: string;
  readonly input: unknown;
  readonly queryKey: readonly unknown[];
}

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  currentOrg: 'acme' as string | null,
  modules: ['kernel', 'crm', 'finance', 'mail', 'hr', 'notes', 'projects', 'meetings'] as string[],
  calls: [] as RecordedCall[],
  failRoutes: new Set<string>(),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  setOrgModules: () => undefined,
  subscribeOrgModules: () => () => undefined,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', async (original) => ({
  ...(await original<typeof import('../src/lib/auth.ts')>()),
  accessToken: async () => 'token',
  needsSecondFactor: async () => false,
  getConfig: () => ({ modules: state.modules, aiEnabled: true, mailEnabled: true }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  const makeNode = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) =>
            opts?.input !== undefined ? [...path, { input: opts.input, type: 'query' }] : path;
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const input = opts?.input;
            const queryKey =
              input === undefined ? [...path] : [...path, { input, type: 'query' }];
            return {
              queryKey,
              queryFn: async () => {
                state.calls.push({ kind: 'query', route, input, queryKey });
                if (state.failRoutes.has(route)) {
                  throw new Error(`Simulated failure for ${route}`);
                }
                return { ok: true, route };
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts: {
            input: (pageParam: unknown) => unknown;
            initialPageParam: unknown;
            getNextPageParam: (lastPage: { items: unknown[]; next: string | null }) => unknown;
          }) => {
            const route = path.join('.');
            const initialInput = opts.input(opts.initialPageParam);
            const queryKey = [...path, { input: initialInput, type: 'infinite' }];
            return {
              queryKey,
              initialPageParam: opts.initialPageParam,
              getNextPageParam: opts.getNextPageParam,
              queryFn: async ({ pageParam }: { pageParam: unknown }) => {
                const input = opts.input(pageParam);
                state.calls.push({ kind: 'infinite', route, input, queryKey });
                if (state.failRoutes.has(route)) {
                  throw new Error(`Simulated failure for ${route}`);
                }
                return { items: [], next: null };
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: async () => ({}) });
        }
        return makeNode([...path, prop]);
      },
    });
  return {
    orpc: makeNode([]),
    client: makeNode([]),
    orglessClient: makeNode([]),
    clientForOrg: () => makeNode([]),
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    fetchStreamTicket: vi.fn(),
    queryClient: state.client,
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (next: string | null) => {
      state.currentOrg = next;
    },
    isUnauthenticated: () => false,
    takeOrgLeftNotice: () => null,
    sendLiveChunk: async () => undefined,
    uploadMeetingMedia: async () => ({}),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

type RouterModule = typeof import('../src/router.tsx');
let routerMod: RouterModule;

const storageMap = new Map<string, string>();
const memoryStorage: Storage = {
  get length() {
    return storageMap.size;
  },
  clear: () => {
    storageMap.clear();
  },
  getItem: (key: string) => storageMap.get(key) ?? null,
  key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
  removeItem: (key: string) => {
    storageMap.delete(key);
  },
  setItem: (key: string, value: string) => {
    storageMap.set(key, value);
  },
};

function stubBrowserGlobals(
  options: {
    hasWindow?: boolean;
    saveData?: boolean;
    effectiveType?: string | undefined;
    visibilityState?: 'visible' | 'hidden' | undefined;
  } = {},
) {
  const {
    hasWindow = true,
    saveData = false,
    effectiveType = '4g',
    visibilityState,
  } = options;
  if (hasWindow) {
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost', hash: '', pathname: '/', search: '' },
      addEventListener() {},
      removeEventListener() {},
      localStorage: memoryStorage,
      sessionStorage: memoryStorage,
    });
  } else {
    vi.stubGlobal('window', undefined);
  }
  if (visibilityState !== undefined) {
    vi.stubGlobal('document', { visibilityState });
  } else {
    vi.stubGlobal('document', undefined);
  }
  vi.stubGlobal('localStorage', memoryStorage);
  vi.stubGlobal('sessionStorage', memoryStorage);
  vi.stubGlobal('navigator', {
    userAgent: '',
    platform: '',
    maxTouchPoints: 0,
    connection: { saveData, effectiveType },
  });
}

async function flushPrefetches(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function runRouteLoader(
  route: {
    readonly options: {
      readonly loaderDeps?: unknown;
      readonly loader?: unknown;
    };
  },
  slug: string,
  search: Record<string, unknown> = {},
): void {
  const loaderDeps = route.options.loaderDeps as
    | ((opts: { search: Record<string, unknown> }) => unknown)
    | undefined;
  const loader = route.options.loader as
    | ((opts: { params: Record<string, string>; deps: unknown }) => unknown)
    | undefined;
  const deps = typeof loaderDeps === 'function' ? loaderDeps({ search }) : {};
  if (typeof loader === 'function') {
    loader({ params: { slug }, deps });
  }
}

beforeAll(async () => {
  stubBrowserGlobals({ hasWindow: true, saveData: false });
  routerMod = await import('../src/router.tsx');
}, 30_000);

beforeEach(() => {
  storageMap.clear();
  invalidateAllMailPrefetch(state.client);
  state.client.clear();
  state.currentOrg = 'acme';
  state.modules = ['kernel', 'crm', 'finance', 'mail', 'hr', 'notes', 'projects', 'meetings'];
  state.calls = [];
  state.failRoutes.clear();
  stubBrowserGlobals({ hasWindow: true, saveData: false, effectiveType: '4g', visibilityState: 'visible' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('prefetchOrgInfiniteQuery (#14489)', () => {
  it('bails during SSR, blank org, and save-data mode', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchInfiniteQuery');
    const queryFn = vi.fn().mockResolvedValue({ items: [], next: null });
    const opts = {
      queryKey: ['crm', 'contacts', 'list', 'acme'] as const,
      queryFn,
      initialPageParam: undefined as string | undefined,
      getNextPageParam: () => undefined,
    };

    stubBrowserGlobals({ hasWindow: false });
    await prefetchOrgInfiniteQuery(qc, 'acme', opts);
    expect(spy).not.toHaveBeenCalled();

    stubBrowserGlobals({ hasWindow: true, saveData: false });
    await prefetchOrgInfiniteQuery(qc, '', opts);
    await prefetchOrgInfiniteQuery(qc, '   ', opts);
    await prefetchOrgInfiniteQuery(qc, null, opts);
    expect(spy).not.toHaveBeenCalled();

    stubBrowserGlobals({ hasWindow: true, saveData: true });
    await prefetchOrgInfiniteQuery(qc, 'acme', opts);
    expect(spy).not.toHaveBeenCalled();
  });

  it('enforces staleTime >= 30_000 ms, skips multi-page caches, and swallows errors', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'prefetchInfiniteQuery').mockResolvedValue(undefined);
    const queryFn = vi.fn().mockResolvedValue({ items: [], next: null });

    await prefetchOrgInfiniteQuery(qc, 'acme', {
      queryKey: ['k1'],
      queryFn,
      initialPageParam: undefined as string | undefined,
      getNextPageParam: () => undefined,
    });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: ['k1'],
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
      }),
    );

    spy.mockClear();
    qc.setQueryData(['multi-page'], {
      pages: [{ items: ['a'] }, { items: ['b'] }],
      pageParams: [undefined, 'c2'],
    });
    await prefetchOrgInfiniteQuery(qc, 'acme', {
      queryKey: ['multi-page'],
      queryFn,
      initialPageParam: undefined as string | undefined,
      getNextPageParam: () => undefined,
    });
    expect(spy).not.toHaveBeenCalled();

    spy.mockRejectedValueOnce(new Error('network boom'));
    await expect(
      prefetchOrgInfiniteQuery(qc, 'acme', {
        queryKey: ['failing'],
        queryFn,
        initialPageParam: undefined as string | undefined,
        getNextPageParam: () => undefined,
      }),
    ).resolves.toBeUndefined();
  });
});

describe('Calendar route loader prefetch (#14489)', () => {
  const USER_ID = '11111111-1111-4111-8111-111111111111';
  const ORG_ID = '22222222-2222-4222-8222-222222222222';
  const LE_ID = '33333333-3333-4333-8333-333333333333';

  it('prefetches connections, providers, and unifiedRange with exact default input when me.get and entities are settled', async () => {
    state.client.setQueryData(['me', 'get'], {
      userId: USER_ID,
      orgs: [{ slug: 'acme', orgId: ORG_ID, role: 'owner' }],
    });
    state.client.setQueryData(['bookEntities', 'list'], [
      { id: LE_ID, name: 'Acme VN', isDefault: true },
    ]);

    runRouteLoader(routerMod.calendarRoute, 'acme', { view: 'month', date: '2027-02-15' });
    await flushPrefetches();

    const routes = state.calls.map((c) => c.route);
    expect(routes).toEqual(['calendar.connections', 'calendar.providers', 'calendar.unifiedRange']);

    const unifiedCall = state.calls.find((c) => c.route === 'calendar.unifiedRange');
    expect(unifiedCall).toBeDefined();
    const expected = defaultCalendarUnifiedRangeInput({
      view: 'month',
      date: '2027-02-15',
      timeZone: (unifiedCall!.input as { timeZone: string }).timeZone,
      enabledLayers: DEFAULT_ON_CALENDAR_LAYERS,
      legalEntityId: LE_ID,
    });
    expect(unifiedCall?.input).toEqual(expected);
    expect(routes).not.toContain('calendar.findOpenSlots');
    expect(routes).not.toContain('calendar.vySchedulePropose');
  });

  it('skips unifiedRange when me.get or finance bookEntities.list is unsettled, and still warms connections/providers', async () => {
    runRouteLoader(routerMod.calendarRoute, 'acme');
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).toEqual(['calendar.connections', 'calendar.providers']);

    state.calls = [];
    state.client.clear();
    state.client.setQueryData(['me', 'get'], {
      userId: USER_ID,
      orgs: [{ slug: 'acme', orgId: ORG_ID, role: 'owner' }],
    });
    // finance is installed, bookEntities.list is not cached yet -> skip unifiedRange
    runRouteLoader(routerMod.calendarRoute, 'acme');
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).toEqual(['calendar.connections', 'calendar.providers']);
  });

  it('prefetches unifiedRange without legalEntityId when finance module is disabled', async () => {
    state.modules = ['kernel', 'crm', 'mail'];
    state.client.setQueryData(['me', 'get'], {
      userId: USER_ID,
      orgs: [{ slug: 'acme', orgId: ORG_ID, role: 'member' }],
    });

    runRouteLoader(routerMod.calendarRoute, 'acme');
    await flushPrefetches();

    const unifiedCall = state.calls.find((c) => c.route === 'calendar.unifiedRange');
    expect(unifiedCall).toBeDefined();
    expect(unifiedCall?.input).not.toHaveProperty('legalEntityId');
  });

  it('never prefetches unifiedRange when hr_events is enabled (audited sensitive HR read) or all layers are off', async () => {
    state.modules = ['kernel', 'hr'];
    state.client.setQueryData(['me', 'get'], {
      userId: USER_ID,
      orgs: [{ slug: 'acme', orgId: ORG_ID, role: 'owner' }],
    });

    writeCalendarLayerPrefs({ orgId: ORG_ID, userId: USER_ID, slug: 'acme' }, [
      'my_calendar',
      'hr_events',
    ]);
    expect(canPrefetchCalendarUnifiedRange(['my_calendar', 'hr_events'])).toBe(false);

    runRouteLoader(routerMod.calendarRoute, 'acme');
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).toEqual(['calendar.connections', 'calendar.providers']);

    state.calls = [];
    state.client.clear();
    state.client.setQueryData(['me', 'get'], {
      userId: USER_ID,
      orgs: [{ slug: 'acme', orgId: ORG_ID, role: 'owner' }],
    });
    writeCalendarLayerPrefs({ orgId: ORG_ID, userId: USER_ID, slug: 'acme' }, []);
    expect(canPrefetchCalendarUnifiedRange([])).toBe(false);

    runRouteLoader(routerMod.calendarRoute, 'acme');
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).toEqual(['calendar.connections', 'calendar.providers']);
  });
});

describe('Mail route loader prefetch (#14489, #14507)', () => {
  const USER_ID = '11111111-1111-4111-8111-111111111111';
  const ORG_ID = '22222222-2222-4222-8222-222222222222';
  const MB_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const MB_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const MB_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const F_INBOX = 'f1111111-1111-4111-8111-111111111111';
  const F_SENT = 'f2222222-2222-4222-8222-222222222222';
  const THREAD_1 = '11111111-1111-4111-8111-111111111111';

  const makeThreadUuid = (index: number) =>
    `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

  const seedMe = () => {
    state.client.setQueryData(['me', 'get'], {
      userId: USER_ID,
      orgs: [{ slug: 'acme', orgId: ORG_ID, role: 'owner' }],
    });
  };

  const seedMailboxAndFolder = (mailboxes: Array<{ id: string }> = [{ id: MB_1 }, { id: MB_2 }]) => {
    state.client.setQueryData(
      ['mail', 'mailboxList', { input: defaultMailMailboxListInput(), type: 'query' }],
      mailboxes,
    );
    for (const mb of mailboxes) {
      state.client.setQueryData(
        ['mail', 'folderList', { input: defaultMailFolderListInput(mb.id), type: 'query' }],
        [
          { id: F_SENT, kind: 'sent' },
          { id: F_INBOX, kind: 'inbox' },
        ],
      );
    }
  };

  it('prefetches mailboxList and providerStatus on cold hover, and skips when mail module is off', async () => {
    runRouteLoader(routerMod.mailRoute, 'acme');
    await flushPrefetches();

    expect(state.calls.map((c) => [c.route, c.input])).toEqual([
      ['mail.mailboxList', defaultMailMailboxListInput()],
      ['mail.providerStatus', defaultMailProviderStatusInput()],
    ]);

    state.calls = [];
    state.client.clear();
    state.modules = ['kernel', 'crm'];
    runRouteLoader(routerMod.mailRoute, 'acme');
    await flushPrefetches();
    expect(state.calls).toEqual([]);
  });

  it('warms folderList, threadList, and requested threadGet via prefetchMailThread when mailbox and user caches are present', async () => {
    seedMe();
    seedMailboxAndFolder();

    runRouteLoader(routerMod.mailRoute, 'acme', {
      mailbox: MB_2,
      filter: 'unread',
      thread: THREAD_1,
    });
    await flushPrefetches();

    const byRoute = new Map(state.calls.map((c) => [c.route, c.input]));
    expect(byRoute.get('mail.providerStatus')).toEqual({});
    expect(byRoute.get('mail.threadList')).toEqual(
      defaultMailThreadListInput({
        mailboxId: MB_2,
        folderId: F_INBOX,
        filter: 'unread',
      }),
    );
    expect(byRoute.get('mail.threadList')).toEqual({
      mailboxId: MB_2,
      folderId: F_INBOX,
      unreadOnly: true,
      limit: MAIL_THREAD_LIST_PAGE_SIZE,
    });
    expect(byRoute.get('mail.threadGet')).toEqual(defaultMailThreadGetInput(THREAD_1));
    expect(byRoute.has('mail.messagePreviewTicket')).toBe(false);
    expect(byRoute.has('mail.attachmentDownload')).toBe(false);

    // Proves the prefetched thread is tracked in prefetchMailThread's per-mailbox registry.
    const threadKey = ['mail', 'threadGet', { input: defaultMailThreadGetInput(THREAD_1), type: 'query' }];
    expect(state.client.getQueryState(threadKey)?.isInvalidated).toBe(false);
    invalidateMailPrefetchMailbox(state.client, 'acme', MB_2);
    expect(state.client.getQueryState(threadKey)?.isInvalidated).toBe(true);
  });

  it('resolves default cached mailbox when ?thread= omits ?mailbox= and defers threadGet when mailbox or user scope is unresolved', async () => {
    // 1. Cold hover without mailboxList cache (with or without explicit ?mailbox=) -> defer threadGet.
    seedMe();
    runRouteLoader(routerMod.mailRoute, 'acme', { thread: THREAD_1 });
    runRouteLoader(routerMod.mailRoute, 'acme', { mailbox: MB_2, thread: THREAD_1 });
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).not.toContain('mail.threadGet');

    // 2. Explicit ?mailbox= not present in cached mailboxList -> defer threadGet (never mis-scope under MB_1).
    state.calls = [];
    seedMailboxAndFolder([{ id: MB_1 }]);
    runRouteLoader(routerMod.mailRoute, 'acme', { mailbox: MB_3, thread: THREAD_1 });
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).not.toContain('mail.threadGet');

    // 3. mailboxList cached without me.get userId -> still warms folderList/threadList, defers threadGet.
    state.calls = [];
    invalidateAllMailPrefetch(state.client);
    state.client.clear();
    seedMailboxAndFolder([{ id: MB_1 }]);
    runRouteLoader(routerMod.mailRoute, 'acme', { mailbox: MB_1, thread: THREAD_1 });
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).toContain('mail.threadList');
    expect(state.calls.map((c) => c.route)).not.toContain('mail.threadGet');

    // 4. Both mailboxList and me.get cached, ?thread= without ?mailbox= -> resolves default MB_1 via prefetchMailThread.
    state.calls = [];
    seedMe();
    runRouteLoader(routerMod.mailRoute, 'acme', { thread: THREAD_1 });
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).toContain('mail.threadGet');
  });

  it('skips ?thread= prefetch on 2g, slow-2g, saveData, and hidden document visibility', async () => {
    seedMe();
    seedMailboxAndFolder([{ id: MB_1 }]);

    stubBrowserGlobals({ hasWindow: true, saveData: false, effectiveType: '2g', visibilityState: 'visible' });
    runRouteLoader(routerMod.mailRoute, 'acme', { mailbox: MB_1, thread: THREAD_1 });
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).not.toContain('mail.threadGet');

    state.calls = [];
    stubBrowserGlobals({ hasWindow: true, saveData: false, effectiveType: 'slow-2g', visibilityState: 'visible' });
    runRouteLoader(routerMod.mailRoute, 'acme', { mailbox: MB_1, thread: THREAD_1 });
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).not.toContain('mail.threadGet');

    state.calls = [];
    stubBrowserGlobals({ hasWindow: true, saveData: true, effectiveType: '4g', visibilityState: 'visible' });
    runRouteLoader(routerMod.mailRoute, 'acme', { mailbox: MB_1, thread: THREAD_1 });
    await flushPrefetches();
    expect(state.calls).toEqual([]);

    state.calls = [];
    stubBrowserGlobals({ hasWindow: true, saveData: false, effectiveType: '4g', visibilityState: 'hidden' });
    runRouteLoader(routerMod.mailRoute, 'acme', { mailbox: MB_1, thread: THREAD_1 });
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).not.toContain('mail.threadGet');
  });

  it('enforces prefetchMailThread bounded LRU cap and cleans up failed threadGet prefetches without throwing', async () => {
    seedMe();
    seedMailboxAndFolder([{ id: MB_1 }]);

    const total = MAIL_PREFETCH_MAX_ENTRIES + 1;
    for (let i = 1; i <= total; i += 1) {
      runRouteLoader(routerMod.mailRoute, 'acme', {
        mailbox: MB_1,
        thread: makeThreadUuid(i),
      });
      await flushPrefetches();
    }

    const oldestKey = ['mail', 'threadGet', { input: defaultMailThreadGetInput(makeThreadUuid(1)), type: 'query' }];
    const newestKey = [
      'mail',
      'threadGet',
      { input: defaultMailThreadGetInput(makeThreadUuid(total)), type: 'query' },
    ];
    expect(state.client.getQueryData(oldestKey)).toBeUndefined();
    expect(state.client.getQueryData(newestKey)).toBeDefined();

    // Error handling: failed threadGet does not throw, removes empty error cache entry, and throttles repeat hover.
    state.calls = [];
    const failingThread = makeThreadUuid(999);
    state.failRoutes.add('mail.threadGet');
    expect(() =>
      runRouteLoader(routerMod.mailRoute, 'acme', { mailbox: MB_1, thread: failingThread }),
    ).not.toThrow();
    await flushPrefetches();

    const failingKey = ['mail', 'threadGet', { input: defaultMailThreadGetInput(failingThread), type: 'query' }];
    expect(state.client.getQueryState(failingKey)).toBeUndefined();
    expect(state.calls.filter((c) => c.route === 'mail.threadGet')).toHaveLength(1);

    // Immediate repeat hover is throttled by prefetchMailThread error backoff.
    runRouteLoader(routerMod.mailRoute, 'acme', { mailbox: MB_1, thread: failingThread });
    await flushPrefetches();
    expect(state.calls.filter((c) => c.route === 'mail.threadGet')).toHaveLength(1);
  });

  it('skips threadList and threadGet when view=attachments', async () => {
    seedMe();
    seedMailboxAndFolder([{ id: MB_1 }]);

    runRouteLoader(routerMod.mailRoute, 'acme', {
      view: 'attachments',
      thread: THREAD_1,
    });
    await flushPrefetches();

    const routes = state.calls.map((c) => c.route);
    expect(routes).not.toContain('mail.threadList');
    expect(routes).not.toContain('mail.threadGet');
  });
});

describe('Contacts & Companies route loader prefetch (#14489)', () => {
  it('prefetches savedViews, customFields, loyaltyTiers, and infinite page 1 with org-scoped query key', async () => {
    runRouteLoader(routerMod.contactsRoute, 'acme');
    await flushPrefetches();

    expect(state.calls.map((c) => [c.kind, c.route, c.input])).toEqual([
      ['query', 'savedViews.list', defaultSavedViewsListInput(CRM_PARTY_VIEW_SCOPE)],
      ['query', 'crm.crmCustomFields.list', defaultCrmCustomFieldsListInput('people')],
      ['query', 'crm.loyalty.tiers', defaultCrmLoyaltyTiersInput()],
      ['infinite', 'crm.contacts.list', defaultContactsListPageInput('people', undefined)],
    ]);

    const expectedListKey = contactsListOrgQueryKey(
      ['crm', 'contacts', 'list', { input: { filters: defaultContactsListFilter('people') }, type: 'infinite' }],
      'acme',
    );
    const cached = state.client.getQueryData<{ pages: unknown[]; pageParams: unknown[] }>(expectedListKey);
    expect(cached).toEqual({ pages: [{ items: [], next: null }], pageParams: [undefined] });
  });

  it('prefetches company entityType and organization kind for companiesRoute', async () => {
    runRouteLoader(routerMod.companiesRoute, 'acme');
    await flushPrefetches();

    expect(state.calls.map((c) => [c.kind, c.route, c.input])).toEqual([
      ['query', 'savedViews.list', { scope: 'crm.party' }],
      ['query', 'crm.crmCustomFields.list', { entityType: 'company' }],
      ['query', 'crm.loyalty.tiers', {}],
      ['infinite', 'crm.contacts.list', { filters: { v: 1, all: [{ field: 'kind', op: 'is', value: 'organization' }] } }],
    ]);
  });

  it('skips crm.contacts.list infinite prefetch when URL ?view= or stored view is active', async () => {
    runRouteLoader(routerMod.contactsRoute, 'acme', { view: 'preset:has-open-deal' });
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).toEqual([
      'savedViews.list',
      'crm.crmCustomFields.list',
      'crm.loyalty.tiers',
    ]);

    state.calls = [];
    state.client.clear();
    writeStoredCrmView('acme', 'contacts', 'preset:has-open-deal');
    runRouteLoader(routerMod.contactsRoute, 'acme');
    await flushPrefetches();
    expect(state.calls.map((c) => c.route)).toEqual([
      'savedViews.list',
      'crm.crmCustomFields.list',
      'crm.loyalty.tiers',
    ]);
  });

  it('skips all prefetches when redirecting deep-link ?c= or when crm module is disabled', async () => {
    runRouteLoader(routerMod.contactsRoute, 'acme', {
      c: '11111111-1111-4111-8111-111111111111',
    });
    await flushPrefetches();
    expect(state.calls).toEqual([]);

    state.modules = ['kernel', 'finance', 'mail'];
    runRouteLoader(routerMod.contactsRoute, 'acme');
    runRouteLoader(routerMod.companiesRoute, 'acme');
    await flushPrefetches();
    expect(state.calls).toEqual([]);
  });
});

describe('Vy Workspace route loader prefetch (#14489)', () => {
  it('prefetches all safe read-only Vy bootstrap queries and never prefetches HR actionFeed or AI generation calls', async () => {
    runRouteLoader(routerMod.vyWorkspaceRoute, 'acme');
    await flushPrefetches();

    expect(state.calls.map((c) => [c.route, c.input])).toEqual([
      ['today.list', undefined],
      ['tasks.list', defaultVyTasksListInput()],
      ['org.get', undefined],
      ['ai.meter', {}],
      ['vy.activity.list', defaultVyActivityListInput('all')],
      ['vy.outputs.list', defaultVyOutputsListInput('all')],
      ['inbox.list', defaultVyPendingInboxInput()],
      ['vy.routines.list', defaultVyRoutinesListInput()],
    ]);
    expect(defaultVyTasksListInput()).toEqual({ mine: true, status: [...OPEN_TASK_STATUSES] });
    const routes = state.calls.map((c) => c.route);
    expect(routes).not.toContain('hr.today.actionFeed');
    expect(routes.some((r) => r.includes('Propose') || r.includes('Suggest') || r.includes('Draft'))).toBe(false);
  });
});

describe('Cross-org, save-data, and non-throwing error guards across all rail loaders (#14489)', () => {
  it('prefetches nothing on cross-org hover and never leaks active org cache into another org', async () => {
    state.currentOrg = 'acme';
    state.client.setQueryData(
      ['mail', 'mailboxList', { input: defaultMailMailboxListInput(), type: 'query' }],
      [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
    );

    runRouteLoader(routerMod.calendarRoute, 'beta');
    runRouteLoader(routerMod.mailRoute, 'beta');
    runRouteLoader(routerMod.contactsRoute, 'beta');
    runRouteLoader(routerMod.companiesRoute, 'beta');
    runRouteLoader(routerMod.vyWorkspaceRoute, 'beta');
    await flushPrefetches();

    expect(state.calls).toEqual([]);
  });

  it('prefetches nothing when navigator.connection.saveData is true', async () => {
    stubBrowserGlobals({ hasWindow: true, saveData: true });
    state.client.setQueryData(['me', 'get'], {
      userId: '11111111-1111-4111-8111-111111111111',
      orgs: [{ slug: 'acme', orgId: '22222222-2222-4222-8222-222222222222', role: 'owner' }],
    });
    state.client.setQueryData(['bookEntities', 'list'], []);

    runRouteLoader(routerMod.calendarRoute, 'acme');
    runRouteLoader(routerMod.mailRoute, 'acme');
    runRouteLoader(routerMod.contactsRoute, 'acme');
    runRouteLoader(routerMod.companiesRoute, 'acme');
    runRouteLoader(routerMod.vyWorkspaceRoute, 'acme');
    await flushPrefetches();

    expect(state.calls).toEqual([]);
  });

  it('swallows network/403 errors from all rail loaders without throwing', async () => {
    state.failRoutes = new Set([
      'calendar.connections',
      'calendar.providers',
      'calendar.unifiedRange',
      'mail.mailboxList',
      'mail.providerStatus',
      'savedViews.list',
      'crm.crmCustomFields.list',
      'crm.loyalty.tiers',
      'crm.contacts.list',
      'today.list',
      'tasks.list',
      'org.get',
      'ai.meter',
      'vy.activity.list',
      'vy.outputs.list',
      'inbox.list',
      'vy.routines.list',
    ]);
    state.client.setQueryData(['me', 'get'], {
      userId: '11111111-1111-4111-8111-111111111111',
      orgs: [{ slug: 'acme', orgId: '22222222-2222-4222-8222-222222222222', role: 'owner' }],
    });
    state.client.setQueryData(['bookEntities', 'list'], []);

    expect(() => runRouteLoader(routerMod.calendarRoute, 'acme')).not.toThrow();
    expect(() => runRouteLoader(routerMod.mailRoute, 'acme')).not.toThrow();
    expect(() => runRouteLoader(routerMod.contactsRoute, 'acme')).not.toThrow();
    expect(() => runRouteLoader(routerMod.vyWorkspaceRoute, 'acme')).not.toThrow();
    await flushPrefetches();

    expect(state.calls.length).toBeGreaterThan(10);
  });
});

describe('Source parity & lazy bundle splitting guards (#14489)', () => {
  it('shares query input builders between router.tsx and the 4 route components without statically importing route bundles or calendar-layout.ts', () => {
    const routerSrc = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');
    const calendarSrc = readFileSync(new URL('../src/routes/calendar.tsx', import.meta.url), 'utf8');
    const mailSrc = readFileSync(new URL('../src/routes/mail.tsx', import.meta.url), 'utf8');
    const contactsSrc = readFileSync(new URL('../src/routes/contacts.tsx', import.meta.url), 'utf8');
    const vySrc = readFileSync(new URL('../src/routes/vy-workspace.tsx', import.meta.url), 'utf8');

    expect(routerSrc).not.toContain('calendar-layout.ts');
    expect(routerSrc).toContain('defaultCalendarUnifiedRangeInput');
    expect(calendarSrc).toContain('buildCalendarUnifiedRangeInput');
    expect(
      buildCalendarUnifiedRangeInput({
        fromIso: '2027-01-04T00:00:00.000Z',
        toIso: '2027-01-11T00:00:00.000Z',
        timeZone: 'UTC',
        enabledLayers: DEFAULT_ON_CALENDAR_LAYERS,
      }),
    ).toEqual(
      defaultCalendarUnifiedRangeInput({
        view: 'week',
        date: '2027-01-06',
        timeZone: 'UTC',
        enabledLayers: DEFAULT_ON_CALENDAR_LAYERS,
      }),
    );

    expect(mailSrc).toContain('defaultMailMailboxListInput');
    expect(mailSrc).toContain('defaultMailProviderStatusInput');
    expect(mailSrc).toContain('defaultMailFolderListInput');
    expect(mailQuickFilterToThreadListFlags('flagged')).toEqual({ flaggedOnly: true });
    expect(routerSrc).toContain('prefetchMailThread(');
    expect(routerSrc).not.toContain('prefetchActiveOrg(params.slug, orpc.mail.threadGet');
    expect(routerSrc).not.toMatch(/^\s*import\s+.*from\s+['"]\.\/routes\/mail\.tsx['"]/m);

    expect(contactsSrc).toContain('contactsListOrgQueryKey');
    expect(contactsSrc).toContain('defaultCrmCustomFieldsListInput');
    expect(contactsSrc).toContain('defaultCrmLoyaltyTiersInput');

    expect(vySrc).toContain('defaultVyActivityListInput');
    expect(vySrc).toContain('defaultVyOutputsListInput');
    expect(vySrc).toContain('defaultVyPendingInboxInput');
    expect(vySrc).toContain('defaultVyRoutinesListInput');
    expect(vySrc).toContain('defaultVyTasksListInput');
  });
});
