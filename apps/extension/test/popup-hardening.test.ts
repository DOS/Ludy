// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #10896: popup.ts security, tenancy, sanitization, and accessibility hardening:
// 1. No raw bearer token in agendaScopeKey; tokenId-scoped agenda caching and refreshAgenda fencing.
// 2. Prototype-safe accounts lookups in confirmDiscardRecording/retryPendingRecording and post-render scope fence on discard.
// 3. Scope-fenced stopRecording cleanup (live notes + RECORDING_KEY) and strict non-empty meetingId matching.
// 4. Finite positive/bounded timestamp and duration formatting plus untrusted title sanitization (control/bidi/invisible/lone surrogates).
// 5. Explicit type="button" + row-specific aria-label on agenda/pending action buttons and per-card prep copy sequence isolation.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_NOTES_SESSION_KEY } from '../src/live-notes-session.ts';
import { LOST_KEY, pendingScopeKey, RECORDING_KEY, type LostState, type RecordingState } from '../src/messages.ts';
import { RECENT_MEETINGS_KEY, recentMeetingsAccountKey, type RecentMeetingEntry } from '../src/recent-meetings.ts';
import { VIETNAMESE } from '../src/strings.ts';

const MEETING_A = '10896000-0000-4000-8000-000000000001';
const MEETING_B = '10896000-0000-4000-8000-000000000002';
const AGENDA_1 = '10896000-0000-4000-8000-000000000011';
const AGENDA_2 = '10896000-0000-4000-8000-000000000012';
const PREV_1 = '10896000-0000-4000-8000-000000000021';
const PREV_2 = '10896000-0000-4000-8000-000000000022';

const STATE_KEY = 'ludy-extension-state';
const DIRTY_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5)/u;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeNode {
  tag: string;
  id: string;
  className: string;
  type: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  hidden: boolean;
  lang: string;
  open: boolean;
  isConnected: boolean;
  attributes: Record<string, string>;
  children: Array<FakeNode | string>;
  listeners: Map<string, Array<() => void>>;
  textContent: string;
  setAttribute(k: string, v: string): void;
  removeAttribute(k: string): void;
  append(...items: Array<FakeNode | string>): void;
  replaceChildren(...items: Array<FakeNode | string>): void;
  addEventListener(event: string, cb: () => void): void;
  after(...items: Array<FakeNode | string>): void;
  remove(): void;
  focus(): void;
  click(): void;
  selectOption(next: string): void;
}

function markConnected(node: FakeNode, connected: boolean): void {
  node.isConnected = connected;
  for (const child of node.children) {
    if (typeof child !== 'string') markConnected(child, connected);
  }
}

function rebuildIds(root: FakeNode, idMap: Map<string, FakeNode>): void {
  idMap.clear();
  const visit = (n: FakeNode) => {
    if (n.id) idMap.set(n.id, n);
    for (const child of n.children) {
      if (typeof child !== 'string') visit(child);
    }
  };
  visit(root);
}

function makeFakeNode(tag: string, idMap: Map<string, FakeNode>): FakeNode {
  const node: FakeNode = {
    tag,
    id: '',
    className: '',
    type: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    lang: '',
    open: false,
    isConnected: false,
    attributes: {},
    children: [],
    listeners: new Map(),
    get textContent() {
      return node.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
    },
    set textContent(next: string) {
      node.children = next ? [next] : [];
    },
    setAttribute(k, v) {
      node.attributes[k] = v;
      if (k === 'id') {
        node.id = v;
        idMap.set(v, node);
      } else if (k === 'class') {
        node.className = v;
      } else if (k === 'type') {
        node.type = v;
      } else if (k === 'value') {
        node.value = v;
      }
    },
    removeAttribute(k) {
      delete node.attributes[k];
    },
    append(...items) {
      for (const item of items) {
        node.children.push(item);
        if (typeof item !== 'string') markConnected(item, node.isConnected);
      }
    },
    replaceChildren(...items) {
      for (const child of node.children) {
        if (typeof child !== 'string') markConnected(child, false);
      }
      node.children = [];
      node.append(...items);
      if (node.id === 'root') rebuildIds(node, idMap);
    },
    addEventListener(event, cb) {
      const list = node.listeners.get(event) ?? [];
      list.push(cb);
      node.listeners.set(event, list);
    },
    after() {},
    remove() {},
    focus() {},
    click() {
      for (const cb of node.listeners.get('click') ?? []) cb();
    },
    selectOption(next) {
      node.value = next;
      for (const cb of node.listeners.get('change') ?? []) cb();
    },
  };
  return node;
}

function walkNodes(root: FakeNode): FakeNode[] {
  const out: FakeNode[] = [root];
  for (const child of root.children) {
    if (typeof child !== 'string') out.push(...walkNodes(child));
  }
  return out;
}

function findByClass(root: FakeNode, cls: string): FakeNode[] {
  return walkNodes(root).filter((n) => n.className.split(/\s+/).includes(cls));
}

function findButtonsByText(root: FakeNode, text: string): FakeNode[] {
  return walkNodes(root).filter((n) => n.tag === 'button' && n.textContent === text);
}

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

async function waitForUi(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 2_000, interval: 5 });
}

interface PendingFixture {
  id: string;
  scope: string;
  address: string;
  tokenId: string;
  meetingId: string;
  title: string;
  kind: 'audio' | 'video';
  mimeType: string;
  startedAt: number;
  elapsedMs: number;
  chunkCount: number;
  updatedAt: number;
}

interface MountOptions {
  multiOrg?: boolean;
  accountsOverride?: Record<string, { orgId: string; orgSlug: string; orgName?: string; token: string; expiresAt: string; tokenId?: string }>;
  activeOrg?: string;
  meOverride?: (authHeader: string) => Record<string, unknown>;
  agendaNextEvents?: unknown[] | (() => unknown[]);
  agendaPrepItems?: unknown[] | (() => unknown[]);
  agendaPrepOverride?: () => Promise<{ enabled: boolean; items: unknown[] } | null>;
  recentMeetingsOverride?: () => Promise<RecentMeetingEntry[]>;
  pendingRecordings?: PendingFixture[];
  recording?: RecordingState | Record<string, unknown>;
  lost?: LostState | Record<string, unknown>;
  sessionData?: Record<string, unknown>;
  sendMessage?: (msg: unknown) => Promise<unknown>;
  clipboardWriteText?: (text: string) => Promise<void>;
  storageGetInterceptor?: (
    keys: string | string[],
    baseGet: (keys: string | string[]) => Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  reportEndedMock?: (client: unknown, meta: { id: string; meetingId: string }) => Promise<void>;
  uploadSavedMock?: (ctx: unknown, client: unknown, uploads: unknown, meta: { id: string; meetingId: string }) => Promise<{ ok: boolean }>;
}

const mountedRoots: FakeNode[] = [];

async function mountPopup(opts: MountOptions = {}) {
  vi.resetModules();
  const idMap = new Map<string, FakeNode>();
  const root = makeFakeNode('div', idMap);
  root.isConnected = true;
  root.setAttribute('id', 'root');
  mountedRoots.push(root);

  const accounts = opts.accountsOverride ?? {
    org1: {
      orgId: 'org1',
      orgSlug: 'dos',
      orgName: 'DOS',
      token: `crx_${'a'.repeat(43)}`,
      expiresAt: '2028-01-01T00:00:00Z',
      tokenId: 'tok-1',
    },
    ...(opts.multiOrg
      ? {
          org2: {
            orgId: 'org2',
            orgSlug: 'beta',
            orgName: 'Beta',
            token: `crx_${'b'.repeat(43)}`,
            expiresAt: '2028-01-01T00:00:00Z',
            tokenId: 'tok-2',
          },
        }
      : {}),
  };

  const storageData: Record<string, unknown> = {
    [STATE_KEY]: {
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      accounts,
      activeOrg: opts.activeOrg ?? 'org1',
      enabled: { meetings: true },
    },
    ...(opts.recording ? { [RECORDING_KEY]: opts.recording } : {}),
    ...(opts.lost ? { [LOST_KEY]: opts.lost } : {}),
    ...(opts.pendingRecordings
      ? Object.fromEntries(
          opts.pendingRecordings.map((r) => [
            pendingScopeKey(r.meetingId),
            { orgId: r.scope, address: r.address, tokenId: r.tokenId },
          ]),
        )
      : {}),
  };
  const sessionData: Record<string, unknown> = { ...opts.sessionData };
  const pendingItems = [...(opts.pendingRecordings ?? [])].map(({ address: _a, tokenId: _t, ...meta }) => meta);
  const removedPendingIds: string[] = [];
  const removedStorageKeys: string[] = [];
  const removedSessionKeys: string[] = [];
  const fetchedPaths: string[] = [];
  const copiedTexts: string[] = [];
  const recordedRecentCalls: Array<{ key: string; entry: unknown }> = [];

  if (opts.reportEndedMock || opts.uploadSavedMock) {
    const actual = await vi.importActual<typeof import('../src/capture-run.ts')>('../src/capture-run.ts');
    vi.doMock('../src/capture-run.ts', () => ({
      ...actual,
      ...(opts.reportEndedMock ? { reportEnded: opts.reportEndedMock } : {}),
      ...(opts.uploadSavedMock ? { uploadSaved: opts.uploadSavedMock } : {}),
    }));
  } else {
    vi.doUnmock('../src/capture-run.ts');
  }

  if (opts.agendaPrepOverride) {
    const actualApi = await vi.importActual<typeof import('../src/api.ts')>('../src/api.ts');
    vi.doMock('../src/api.ts', () => ({
      ...actualApi,
      createClient: (address: string, token: string | null) => {
        const client = actualApi.createClient(address, token);
        return {
          ...client,
          agendaPrep: opts.agendaPrepOverride!,
        };
      },
    }));
  } else {
    vi.doUnmock('../src/api.ts');
  }

  if (opts.recentMeetingsOverride) {
    const actualRecent = await vi.importActual<typeof import('../src/recent-meetings.ts')>('../src/recent-meetings.ts');
    vi.doMock('../src/recent-meetings.ts', () => ({
      ...actualRecent,
      loadRecentMeetings: opts.recentMeetingsOverride!,
      recordRecentMeeting: async (areaArg: unknown, key: string, entry: unknown) => {
        recordedRecentCalls.push({ key, entry });
        return actualRecent.recordRecentMeeting(
          areaArg as Parameters<typeof actualRecent.recordRecentMeeting>[0],
          key,
          entry as Parameters<typeof actualRecent.recordRecentMeeting>[2],
        );
      },
    }));
  } else {
    vi.doUnmock('../src/recent-meetings.ts');
  }

  vi.stubGlobal('document', {
    documentElement: { lang: '' },
    activeElement: null,
    getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
    createElement: (tag: string) => makeFakeNode(tag, idMap),
    addEventListener: () => undefined,
  });
  vi.stubGlobal('window', {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    close: () => undefined,
  });
  vi.stubGlobal('IDBKeyRange', {
    bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
  });
  vi.stubGlobal('indexedDB', {
    databases: async () => [],
    open: () => {
      const db = {
        objectStoreNames: { contains: () => true },
        onversionchange: null as null | (() => void),
        close: () => undefined,
        transaction: () => {
          let doneScheduled = false;
          const tx = {
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as null | Error,
            objectStore: (name: string) => ({
              getAll: () => {
                const req = {
                  result: name === 'recordings' ? [...pendingItems] : [],
                  onsuccess: null as null | (() => void),
                  onerror: null as null | (() => void),
                };
                queueMicrotask(() => {
                  req.onsuccess?.();
                  tx.oncomplete?.();
                });
                return req;
              },
              delete: (key: unknown) => {
                if (name === 'recordings' && typeof key === 'string') {
                  removedPendingIds.push(key);
                  const idx = pendingItems.findIndex((m) => m.id === key);
                  if (idx >= 0) pendingItems.splice(idx, 1);
                }
                if (!doneScheduled) {
                  doneScheduled = true;
                  queueMicrotask(() => tx.oncomplete?.());
                }
              },
            }),
          };
          return tx;
        },
      };
      const req = {
        result: db,
        onupgradeneeded: null as null | (() => void),
        onsuccess: null as null | (() => void),
        onerror: null as null | (() => void),
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  });
  vi.stubGlobal('navigator', {
    language: 'vi-VN',
    userAgent: 'TestBrowser',
    permissions: { query: async () => ({ state: 'granted' }) },
    clipboard: {
      writeText: async (text: string) => {
        copiedTexts.push(text);
        if (opts.clipboardWriteText) return opts.clipboardWriteText(text);
      },
    },
  });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    fetchedPaths.push(new URL(url).pathname);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const stateObj = storageData[STATE_KEY] as {
      accounts: Record<string, { orgId: string; orgSlug: string; orgName?: string; token: string; tokenId?: string }>;
    };
    const matched =
      Object.values(stateObj.accounts).find((acc) => auth === `Bearer ${acc.token}`) ??
      Object.values(stateObj.accounts)[0];
    if (url.endsWith('/api/extension/me')) {
      const payload = opts.meOverride
        ? opts.meOverride(auth)
        : {
            tokenId: matched?.tokenId ?? 'tok-1',
            orgId: matched?.orgId ?? 'org1',
            orgSlug: matched?.orgSlug ?? 'dos',
            orgName: matched?.orgName ?? 'DOS',
            scopes: ['meetings', 'agenda'],
            expiresAt: '2028-01-01T00:00:00Z',
            features: { meetings: true, agenda: true, notes: false },
          };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/config')) {
      return new Response(JSON.stringify({ uploads: 'direct', modules: ['meetings'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/rpc/meetings/linkTargets')) {
      return new Response(JSON.stringify({ json: { projects: [], parties: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/rpc/meetings/agenda/next')) {
      const events =
        typeof opts.agendaNextEvents === 'function' ? opts.agendaNextEvents() : (opts.agendaNextEvents ?? []);
      return new Response(JSON.stringify({ json: { enabled: true, events } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/rpc/meetings/agenda/prep')) {
      const items = typeof opts.agendaPrepItems === 'function' ? opts.agendaPrepItems() : (opts.agendaPrepItems ?? []);
      return new Response(JSON.stringify({ json: { enabled: true, items } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/rpc/meetings/extensionStatus')) {
      return new Response(JSON.stringify({ json: { status: 'completed', hasAudio: true, hasVideo: false } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  });

  const baseGet = (keys: string | string[]): Record<string, unknown> => {
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
  };

  vi.stubGlobal('chrome', {
    i18n: { getUILanguage: () => 'vi' },
    runtime: {
      getURL: (path: string) => `chrome-extension://test/${path}`,
      getManifest: () => ({ web_accessible_resources: [] }),
      sendMessage: async (msg: unknown) => (opts.sendMessage ? opts.sendMessage(msg) : { ok: true }),
    },
    tabCapture: { getMediaStreamId: async () => 'stream-1' },
    identity: { getRedirectURL: () => 'https://test.chromiumapp.org/connect', launchWebAuthFlow: async () => '' },
    action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
    permissions: { contains: async () => true, request: async () => true, remove: async () => true },
    tabs: {
      query: async () => [],
      create: async () => undefined,
    },
    storage: {
      local: {
        get: async (keys: string | string[]) =>
          opts.storageGetInterceptor ? opts.storageGetInterceptor(keys, baseGet) : baseGet(keys),
        set: async (items: Record<string, unknown>) => {
          Object.assign(storageData, items);
        },
        remove: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            removedStorageKeys.push(k);
            delete storageData[k];
          }
        },
      },
      session: {
        get: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => k in sessionData).map((k) => [k, sessionData[k]]));
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(sessionData, items);
        },
        remove: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            removedSessionKeys.push(k);
            delete sessionData[k];
          }
        },
      },
    },
  });

  await import('../src/popup.ts');
  await settle();

  return {
    root,
    idMap,
    storageData,
    sessionData,
    fetchedPaths,
    copiedTexts,
    removedPendingIds,
    removedStorageKeys,
    removedSessionKeys,
    recordedRecentCalls,
  };
}

describe('popup.ts security, tenancy, sanitization, and accessibility hardening (#10896)', () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) {
      root.replaceChildren();
    }
    vi.doUnmock('../src/capture-run.ts');
    vi.doUnmock('../src/api.ts');
    vi.doUnmock('../src/recent-meetings.ts');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keys agendaScopeKey and refreshAgenda by tokenId rather than raw bearer token and fences tokenId rotation', async () => {
    let currentTokenId = 'tok-1';
    let interceptRefreshRead = false;
    const refreshStorageGate = createDeferred<void>();

    const ui = await mountPopup({
      meOverride: () => ({
        tokenId: currentTokenId,
        orgId: 'org1',
        orgSlug: 'dos',
        orgName: 'DOS',
        scopes: ['meetings', 'agenda'],
        expiresAt: '2028-01-01T00:00:00Z',
        features: { meetings: true, agenda: true, notes: false },
      }),
      agendaNextEvents: [
        {
          id: AGENDA_1,
          title: 'Họp giao ban',
          startsAt: '2026-12-21T03:00:00.000Z',
          endsAt: '2026-12-21T03:30:00.000Z',
          joinHost: 'meet.google.com',
        },
      ],
      agendaPrepItems: [
        {
          agendaId: AGENDA_1,
          previousMeetingId: PREV_1,
          previousMeetingTitle: 'Biên bản tuần trước',
          previousMeetingDate: '2026-12-14T03:00:00.000Z',
          decisions: ['Chốt phạm vi'],
          openActions: [{ title: 'Gửi tài liệu', dueDate: '2026-12-25' }],
        },
      ],
      storageGetInterceptor: async (keys, baseGet) => {
        if (interceptRefreshRead && keys === STATE_KEY) {
          interceptRefreshRead = false;
          await refreshStorageGate.promise;
        }
        return baseGet(keys);
      },
    });

    await waitForUi(() => {
      expect(ui.idMap.get('agenda-refresh')).toBeDefined();
    });
    expect(ui.fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/next')).toHaveLength(1);
    expect(ui.fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/prep')).toHaveLength(1);

    // Re-render triggered by filling title reuses tokenId-keyed cache with zero extra network calls.
    findByClass(ui.root, 'agenda-record')[0]!.click();
    await settle();
    expect(ui.fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/next')).toHaveLength(1);
    expect(ui.fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/prep')).toHaveLength(1);

    // Clicking #agenda-refresh while tokenId rotates in storage must bail without triggering stale render.
    const nextCountBefore = ui.fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/next').length;
    const meCountBefore = ui.fetchedPaths.filter((p) => p === '/api/extension/me').length;
    interceptRefreshRead = true;
    ui.idMap.get('agenda-refresh')!.click();

    const stateObj = ui.storageData[STATE_KEY] as {
      accounts: Record<string, { tokenId?: string }>;
    };
    stateObj.accounts.org1!.tokenId = 'tok-rotated';
    currentTokenId = 'tok-rotated';
    refreshStorageGate.resolve();
    await settle();

    expect(ui.fetchedPaths.filter((p) => p === '/api/extension/me')).toHaveLength(meCountBefore);
    expect(ui.fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/next')).toHaveLength(nextCountBefore);
    expect(ui.idMap.get('agenda-refresh')?.disabled).toBe(false);
  });

  it('fences confirmDiscardRecording with sameActiveAccountScope after render and guards accounts lookups with Object.hasOwn', async () => {
    const endedCalls: string[] = [];
    let flipOrgOnNextStateRead = false;
    const now = Date.now();
    const pending: PendingFixture = {
      id: 'rec-fence-1',
      scope: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
      meetingId: MEETING_A,
      title: 'Bản ghi tổ chức 1',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: now - 60_000,
      elapsedMs: 30_000,
      chunkCount: 2,
      updatedAt: now - 10_000,
    };

    let stateReadsDuringDiscard = 0;
    const ui = await mountPopup({
      multiOrg: true,
      pendingRecordings: [pending],
      reportEndedMock: async (_client, meta) => {
        endedCalls.push(meta.id);
      },
      storageGetInterceptor: async (keys, baseGet) => {
        if (flipOrgOnNextStateRead && keys === STATE_KEY) {
          stateReadsDuringDiscard += 1;
          // Read #1 is loadState() inside render() (keeps opSeq unchanged); subsequent reads (including
          // readActiveAccountScope() immediately after await render() and finally's loadState) see org2.
          if (stateReadsDuringDiscard >= 2) {
            const st = baseGet(keys)[STATE_KEY] as Record<string, unknown>;
            return { [STATE_KEY]: { ...st, activeOrg: 'org2' } };
          }
        }
        return baseGet(keys);
      },
    });

    await waitForUi(() => {
      expect(ui.idMap.get('pending-discard-rec-fence-1')).toBeDefined();
    });
    ui.idMap.get('pending-discard-rec-fence-1')!.click();
    await waitForUi(() => {
      expect(findButtonsByText(ui.root, VIETNAMESE.discardConfirmAction)).toHaveLength(1);
    });

    flipOrgOnNextStateRead = true;
    findButtonsByText(ui.root, VIETNAMESE.discardConfirmAction)[0]!.click();
    await settle();

    expect(stateReadsDuringDiscard).toBeGreaterThanOrEqual(3);
    expect(endedCalls).toEqual([]);
    expect(ui.removedPendingIds).toEqual([]);
    expect(ui.removedStorageKeys).not.toContain(pendingScopeKey(MEETING_A));

    // Prototype-key safety: even if me.orgId were 'toString' (an inherited Object.prototype property),
    // retryPendingRecording must not treat latestState.accounts['toString'] as a signed-in account.
    const retryDeferred = createDeferred<{ ok: boolean }>();
    const protoPending: PendingFixture = {
      ...pending,
      id: 'rec-proto-1',
      scope: 'toString',
      meetingId: MEETING_B,
    };
    const protoUi = await mountPopup({
      accountsOverride: {
        toString: {
          orgId: 'toString',
          orgSlug: 'dos',
          orgName: 'DOS',
          token: `crx_${'p'.repeat(43)}`,
          expiresAt: '2028-01-01T00:00:00Z',
          tokenId: 'tok-1',
        },
      },
      activeOrg: 'toString',
      meOverride: () => ({
        tokenId: 'tok-1',
        orgId: 'toString',
        orgSlug: 'dos',
        orgName: 'DOS',
        scopes: ['meetings'],
        expiresAt: '2028-01-01T00:00:00Z',
        features: { meetings: true, agenda: false, notes: false },
      }),
      pendingRecordings: [protoPending],
      uploadSavedMock: async () => retryDeferred.promise,
      recentMeetingsOverride: async () => [],
    });

    await waitForUi(() => {
      expect(protoUi.idMap.get('pending-retry-rec-proto-1')).toBeDefined();
    });
    protoUi.idMap.get('pending-retry-rec-proto-1')!.click();
    await settle();

    // Remove the own 'toString' entry from accounts before retry finishes: accounts['toString'] still exists on Object.prototype,
    // so only Object.hasOwn prevents recording a recent meeting or setting notice for a signed-out account.
    const protoState = protoUi.storageData[STATE_KEY] as {
      accounts: Record<string, unknown>;
      activeOrg: string | null;
    };
    Reflect.deleteProperty(protoState.accounts, 'toString');
    protoState.activeOrg = null;

    retryDeferred.resolve({ ok: true });
    await settle();

    expect(protoUi.recordedRecentCalls).toEqual([]);
    expect(protoUi.storageData[RECENT_MEETINGS_KEY]).toBeUndefined();
    expect(protoUi.idMap.get('popup-notice')).toBeUndefined();

    // Prototype-key safety in confirmDiscardRecording finally block: deleting own 'toString' entry mid-discard
    // must not match Object.prototype.toString as a signed-in account.
    const discardEndedDeferred = createDeferred<void>();
    let discardEndedCalled = false;
    let countProtoDiscardReads = false;
    let protoDiscardPostResolveStateReads = 0;
    const protoDiscardUi = await mountPopup({
      accountsOverride: {
        toString: {
          orgId: 'toString',
          orgSlug: 'dos',
          orgName: 'DOS',
          token: `crx_${'q'.repeat(43)}`,
          expiresAt: '2028-01-01T00:00:00Z',
          tokenId: 'tok-1',
        },
      },
      activeOrg: 'toString',
      meOverride: () => ({
        tokenId: 'tok-1',
        orgId: 'toString',
        orgSlug: 'dos',
        orgName: 'DOS',
        scopes: ['meetings'],
        expiresAt: '2028-01-01T00:00:00Z',
        features: { meetings: true, agenda: false, notes: false },
      }),
      pendingRecordings: [{ ...protoPending, id: 'rec-proto-discard' }],
      reportEndedMock: async () => {
        discardEndedCalled = true;
        await discardEndedDeferred.promise;
      },
      storageGetInterceptor: async (keys, baseGet) => {
        if (countProtoDiscardReads && keys === STATE_KEY) {
          protoDiscardPostResolveStateReads += 1;
        }
        return baseGet(keys);
      },
    });

    await waitForUi(() => {
      expect(protoDiscardUi.idMap.get('pending-discard-rec-proto-discard')).toBeDefined();
    });
    protoDiscardUi.idMap.get('pending-discard-rec-proto-discard')!.click();
    await waitForUi(() => {
      expect(findButtonsByText(protoDiscardUi.root, VIETNAMESE.discardConfirmAction)).toHaveLength(1);
    });
    findButtonsByText(protoDiscardUi.root, VIETNAMESE.discardConfirmAction)[0]!.click();
    await waitForUi(() => {
      expect(discardEndedCalled).toBe(true);
    });

    const protoDiscardState = protoDiscardUi.storageData[STATE_KEY] as {
      accounts: Record<string, unknown>;
      activeOrg: string | null;
    };
    // Keep activeOrg as 'toString' while deleting the own entry so only Object.hasOwn distinguishes own vs inherited.
    Reflect.deleteProperty(protoDiscardState.accounts, 'toString');
    countProtoDiscardReads = true;

    discardEndedDeferred.resolve();
    await settle();

    // finally reads STATE_KEY once for loadState(area), then bails without calling render() (which would read STATE_KEY again).
    expect(protoDiscardPostResolveStateReads).toBe(1);
  });

  it('fences stopRecording live-note/storage cleanup across org switches and never matches undefined or empty meetingId', async () => {
    // Part 1: org switch while stop is in flight must not clear org2 live notes or org2 RECORDING_KEY.
    const stopDeferred = createDeferred<unknown>();
    const org2LiveNotes = {
      meetingId: MEETING_B,
      entries: [{ elapsedSeconds: 5, stamp: '00:05', text: 'Ghi chú org2', isBookmark: false, savedAt: '2026-12-21T00:00:05Z' }],
    };
    const org1Recording: RecordingState = {
      meetingId: MEETING_A,
      title: 'Họp org1',
      startedAt: Date.now() - 20_000,
      keepVideo: false,
      micMissing: false,
      orgId: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    };
    const uiSwitch = await mountPopup({
      multiOrg: true,
      recording: org1Recording,
      sessionData: {
        [LIVE_NOTES_SESSION_KEY]: {
          meetingId: MEETING_A,
          entries: [{ elapsedSeconds: 3, stamp: '00:03', text: 'Ghi chú org1', isBookmark: false, savedAt: '2026-12-21T00:00:03Z' }],
        },
      },
      sendMessage: async (msg) => {
        if ((msg as { type?: string }).type === 'stop') return stopDeferred.promise;
        return { ok: false, reason: 'idle' };
      },
    });

    await waitForUi(() => {
      expect(uiSwitch.idMap.get('stop-recording')).toBeDefined();
    });
    uiSwitch.idMap.get('stop-recording')!.click();
    await settle();

    // Switch active org in storage to org2 and install org2's active recording + session notes before stop returns.
    const switchState = uiSwitch.storageData[STATE_KEY] as { activeOrg: string };
    switchState.activeOrg = 'org2';
    uiSwitch.storageData[RECORDING_KEY] = {
      ...org1Recording,
      meetingId: MEETING_B,
      title: 'Họp org2',
      orgId: 'org2',
      tokenId: 'tok-2',
    };
    uiSwitch.sessionData[LIVE_NOTES_SESSION_KEY] = org2LiveNotes;

    stopDeferred.resolve({ ok: true, uploaded: true, meetingId: MEETING_A });
    await settle();

    expect(uiSwitch.removedSessionKeys).not.toContain(LIVE_NOTES_SESSION_KEY);
    expect(uiSwitch.sessionData[LIVE_NOTES_SESSION_KEY]).toEqual(org2LiveNotes);
    expect(uiSwitch.removedStorageKeys).not.toContain(RECORDING_KEY);
    expect((uiSwitch.storageData[RECORDING_KEY] as RecordingState | undefined)?.meetingId).toBe(MEETING_B);

    // Part 2: undefined === undefined and '' === '' meetingId must NEVER clear RECORDING_KEY.
    const uiUndef = await mountPopup({
      recording: {
        meetingId: undefined,
        title: 'Bản ghi lỗi thiếu ID',
        startedAt: Date.now() - 10_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
      sendMessage: async (msg) => {
        if ((msg as { type?: string }).type === 'stop') {
          return { ok: true, uploaded: true, meetingId: undefined };
        }
        return { ok: false, reason: 'idle' };
      },
    });
    await waitForUi(() => {
      expect(uiUndef.idMap.get('stop-recording')).toBeDefined();
    });
    uiUndef.idMap.get('stop-recording')!.click();
    await settle();
    expect(uiUndef.removedStorageKeys).not.toContain(RECORDING_KEY);
    expect(uiUndef.storageData[RECORDING_KEY]).toBeDefined();

    const uiEmpty = await mountPopup({
      recording: {
        meetingId: '',
        title: 'Bản ghi rỗng ID',
        startedAt: Date.now() - 10_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
      sendMessage: async (msg) => {
        if ((msg as { type?: string }).type === 'stop') {
          return { ok: true, uploaded: true, meetingId: '' };
        }
        return { ok: false, reason: 'idle' };
      },
    });
    await waitForUi(() => {
      expect(uiEmpty.idMap.get('stop-recording')).toBeDefined();
    });
    uiEmpty.idMap.get('stop-recording')!.click();
    await settle();
    expect(uiEmpty.removedStorageKeys).not.toContain(RECORDING_KEY);
    expect(uiEmpty.storageData[RECORDING_KEY]).toBeDefined();

    // Part 3: valid matching non-empty meetingId in the same scope removes RECORDING_KEY and clears session live notes.
    const uiMatch = await mountPopup({
      recording: org1Recording,
      sessionData: {
        [LIVE_NOTES_SESSION_KEY]: {
          meetingId: MEETING_A,
          entries: [{ elapsedSeconds: 3, stamp: '00:03', text: 'Ghi chú', isBookmark: false, savedAt: '2026-12-21T00:00:03Z' }],
        },
      },
      sendMessage: async (msg) => {
        if ((msg as { type?: string }).type === 'stop') {
          return { ok: true, uploaded: true, meetingId: MEETING_A };
        }
        return { ok: false, reason: 'idle' };
      },
    });
    await waitForUi(() => {
      expect(uiMatch.idMap.get('stop-recording')).toBeDefined();
    });
    uiMatch.idMap.get('stop-recording')!.click();
    await waitForUi(() => {
      expect(uiMatch.removedStorageKeys).toContain(RECORDING_KEY);
    });
    expect(uiMatch.storageData[RECORDING_KEY]).toBeUndefined();
    expect(uiMatch.removedSessionKeys).toContain(LIVE_NOTES_SESSION_KEY);
  });

  it('guards non-finite/non-positive/out-of-range timestamps and durations and sanitizes untrusted titles in DOM and aria-labels', async () => {
    const tagChars = String.fromCodePoint(0xe0001, 0xe007f);
    const dirtyRecentTitle = `\u0000\u202E\u2066Họp\r\nkhách\u200B\uFEFF\uD800 hàng\u2800\u3164\uFFA0${tagChars} 😀`;
    const dirtyPendingTitle = `\u0007\u202A\u200FBiên\t bản\u00AD\u034F\uDC00\uFFF9 Q4`;
    const dirtyPrevTitle = `\u061C\u202E\u2067Cuộc\n họp\u200C\u2060\uD800 trước\u2069`;
    const dirtyActionTitle = `\u001B\u202BGửi\r\nhợp đồng\u200D\uD800\uFEFF`;
    const dirtyDecision = `\u009F\u202CChốt\u200E ngân sách\u3164\uDC00`;
    const onlySpoofTitle = '\u202E\u200B\uFEFF\uD800\u2800';

    const now = Date.now();
    const recentKey = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org1',
      tokenId: 'tok-1',
    });
    expect(recentKey).not.toBeNull();

    const ui = await mountPopup({
      agendaNextEvents: [
        {
          id: AGENDA_1,
          title: 'Họp kế hoạch',
          startsAt: '2026-12-21T03:00:00.000Z',
          endsAt: '2026-12-21T03:30:00.000Z',
          joinHost: 'meet.google.com',
        },
        {
          id: AGENDA_2,
          title: onlySpoofTitle,
          startsAt: '2026-12-21T04:00:00.000Z',
          endsAt: '2026-12-21T04:30:00.000Z',
          joinHost: null,
        },
      ],
      agendaPrepOverride: async () => ({
        enabled: true,
        items: [
          {
            agendaId: AGENDA_1,
            previousMeetingId: PREV_1,
            previousMeetingTitle: dirtyPrevTitle,
            previousMeetingDate: '2026-12-14T03:00:00.000Z',
            decisions: [dirtyDecision],
            openActions: [{ title: dirtyActionTitle, dueDate: '2026-12-25' }],
          },
        ],
      }),
      recentMeetingsOverride: async () => [
        {
          meetingId: MEETING_A,
          title: dirtyRecentTitle,
          recordedAtMs: 0,
          lengthSeconds: Number.POSITIVE_INFINITY,
          status: 'completed',
        },
        {
          meetingId: MEETING_B,
          title: onlySpoofTitle,
          recordedAtMs: Number.NaN,
          lengthSeconds: Number.NaN,
          status: 'uploaded',
        },
        {
          meetingId: PREV_1,
          title: 'Họp quá giới hạn ngày',
          recordedAtMs: 9e15,
          lengthSeconds: -50,
          status: 'error',
        },
        {
          meetingId: PREV_2,
          title: 'Họp số âm',
          recordedAtMs: -1000,
          lengthSeconds: 1e308,
          status: 'processing',
        },
      ],
      pendingRecordings: [
        {
          id: 'rec-dirty-1',
          scope: 'org1',
          address: 'https://api.ludy.vn',
          tokenId: 'tok-1',
          meetingId: MEETING_A,
          title: dirtyPendingTitle,
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: Number.NaN,
          elapsedMs: Number.NaN,
          chunkCount: 1,
          updatedAt: now,
        },
        {
          id: 'rec-dirty-2',
          scope: 'org1',
          address: 'https://api.ludy.vn',
          tokenId: 'tok-1',
          meetingId: MEETING_B,
          title: onlySpoofTitle,
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: now - 5_000,
          elapsedMs: Number.POSITIVE_INFINITY,
          chunkCount: 1,
          updatedAt: now,
        },
      ],
      lost: {
        meetingId: PREV_2,
        title: dirtyPendingTitle,
        reason: 'tab_closed',
        at: 0,
        uploaded: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
    });

    await waitForUi(() => {
      expect(findByClass(ui.root, 'recent-item')).toHaveLength(4);
      expect(findByClass(ui.root, 'pending-row')).toHaveLength(2);
      expect(findByClass(ui.root, 'agenda-prep')).toHaveLength(1);
    });

    const fullText = ui.root.textContent;
    expect(fullText.isWellFormed()).toBe(true);
    expect(fullText).not.toMatch(DIRTY_RE);
    expect(fullText).not.toContain('NaN');
    expect(fullText).not.toContain('Infinity');
    expect(fullText).not.toContain('Invalid Date');
    expect(fullText).not.toContain('1970');
    expect(fullText).not.toContain('01/01');

    // Sanitized recent title preserves Vietnamese and valid emoji while stripping all spoof/control/lone-surrogate chars.
    const recentTitles = findByClass(ui.root, 'recent-title');
    expect(recentTitles[0]?.textContent).toBe('Họp khách hàng 😀');
    expect(recentTitles[0]?.attributes.title).toBe('Họp khách hàng 😀');
    expect(recentTitles[1]?.textContent).toBe(VIETNAMESE.agendaUntitled);

    // Recent copy/open aria-labels use sanitized titles.
    const recentCopyBtns = findByClass(ui.root, 'recent-copy-link');
    const recentOpenBtns = findByClass(ui.root, 'recent-open');
    expect(recentCopyBtns[0]?.attributes['aria-label']).toBe(`${VIETNAMESE.recentCopyLink}: Họp khách hàng 😀`);
    expect(recentOpenBtns[0]?.attributes['aria-label']).toBe(`${VIETNAMESE.recentOpen}: Họp khách hàng 😀`);
    expect(recentCopyBtns[1]?.attributes['aria-label']).toBe(`${VIETNAMESE.recentCopyLink}: ${VIETNAMESE.agendaUntitled}`);

    // Recent meta rows with invalid timestamps/durations omit empty metaParts rather than rendering 1970 or NaN:NaN.
    for (const metaEl of findByClass(ui.root, 'recent-meta')) {
      expect(metaEl.children).toHaveLength(1);
    }

    // Agenda prep card sanitizes previousMeetingTitle, action.title, decisions, and button aria-labels.
    expect(findByClass(ui.root, 'agenda-prep-source')[0]?.textContent).toContain('Cuộc họp trước');
    expect(findByClass(ui.root, 'agenda-prep-text').map((n) => n.textContent)).toEqual([
      'Gửi hợp đồng',
      'Chốt ngân sách',
    ]);
    const prepCopyBtn = findByClass(ui.root, 'agenda-prep-copy')[0]!;
    const prepOpenBtn = findByClass(ui.root, 'agenda-prep-open')[0]!;
    expect(prepCopyBtn.attributes['aria-label']).toBe(`${VIETNAMESE.agendaPrepCopy}: Cuộc họp trước`);
    expect(prepOpenBtn.attributes['aria-label']).toBe(`${VIETNAMESE.agendaPrepOpen}: Cuộc họp trước`);

    // Pending rows sanitize titles and render safe 00:00 clock for NaN/Infinity elapsedMs.
    const pendingRows = findByClass(ui.root, 'pending-row');
    expect(pendingRows.map((r) => r.children[0] && typeof r.children[0] !== 'string' ? r.children[0].textContent : '')).toEqual([
      `${VIETNAMESE.agendaUntitled} (00:00)`,
      'Biên bản Q4 (00:00)',
    ]);

    // Lost banner with at=0 falls back to lostTitle instead of 1970 epoch time and sanitizes title.
    const lostEl = ui.idMap.get('lost');
    expect(lostEl?.textContent).toContain(VIETNAMESE.lostTitle);
    expect(lostEl?.textContent).toContain('Biên bản Q4');

    // Agenda record button falls back to agendaUntitled when event title strips to empty.
    const dirtyAgendaRecordBtns = findByClass(ui.root, 'agenda-record');
    expect(dirtyAgendaRecordBtns[1]?.attributes['aria-label']).toBe(
      `${VIETNAMESE.agendaRecord}: ${VIETNAMESE.agendaUntitled}`,
    );

    // Every aria-label and title attribute in the entire DOM is well-formed and free of control/bidi/invisible chars.
    for (const node of walkNodes(ui.root)) {
      for (const attr of ['aria-label', 'title'] as const) {
        const val = node.attributes[attr];
        if (val !== undefined) {
          expect(val.isWellFormed()).toBe(true);
          expect(val).not.toMatch(DIRTY_RE);
        }
      }
    }
  });

  it('sets explicit type="button" and row-specific aria-label on agenda/pending buttons and isolates per-card prep copy sequences', async () => {
    const clipDeferreds = new Map<string, Deferred<void>>();
    let failSecondCard1Copy = false;

    const now = Date.now();
    const ui = await mountPopup({
      clipboardWriteText: async (text) => {
        if (text.includes('Buổi trước 1')) {
          if (failSecondCard1Copy) throw new Error('clipboard denied');
          const d = createDeferred<void>();
          clipDeferreds.set('card1', d);
          return d.promise;
        }
      },
      agendaNextEvents: [
        {
          id: AGENDA_1,
          title: 'Họp \u202ESprint 1',
          startsAt: '2026-12-21T03:00:00.000Z',
          endsAt: '2026-12-21T03:30:00.000Z',
          joinHost: 'meet.google.com',
        },
        {
          id: AGENDA_2,
          title: 'Họp Sprint 2',
          startsAt: '2026-12-21T04:00:00.000Z',
          endsAt: '2026-12-21T04:30:00.000Z',
          joinHost: 'zoom.us',
        },
      ],
      agendaPrepItems: [
        {
          agendaId: AGENDA_1,
          previousMeetingId: PREV_1,
          previousMeetingTitle: 'Buổi trước 1',
          previousMeetingDate: '2026-12-14T03:00:00.000Z',
          decisions: ['Quyết định 1'],
          openActions: [],
        },
        {
          agendaId: AGENDA_2,
          previousMeetingId: PREV_2,
          previousMeetingTitle: 'Buổi trước 2',
          previousMeetingDate: '2026-12-15T03:00:00.000Z',
          decisions: ['Quyết định 2'],
          openActions: [],
        },
      ],
      pendingRecordings: [
        {
          id: 'rec-a11y-1',
          scope: 'org1',
          address: 'https://api.ludy.vn',
          tokenId: 'tok-1',
          meetingId: MEETING_A,
          title: 'Bản ghi \u202E\u200Bkhách hàng A',
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: now - 30_000,
          elapsedMs: 65_000,
          chunkCount: 2,
          updatedAt: now - 5_000,
        },
      ],
    });

    await waitForUi(() => {
      expect(findByClass(ui.root, 'agenda-record')).toHaveLength(2);
      expect(findByClass(ui.root, 'agenda-prep-copy')).toHaveLength(2);
      expect(ui.idMap.get('pending-retry-rec-a11y-1')).toBeDefined();
    });

    // 1. Agenda record buttons have explicit type="button" and row-specific sanitized aria-labels.
    const agendaRecordBtns = findByClass(ui.root, 'agenda-record');
    expect(agendaRecordBtns[0]?.type).toBe('button');
    expect(agendaRecordBtns[0]?.attributes.type).toBe('button');
    expect(agendaRecordBtns[0]?.attributes['aria-label']).toBe(`${VIETNAMESE.agendaRecord}: Họp Sprint 1`);
    expect(agendaRecordBtns[1]?.type).toBe('button');
    expect(agendaRecordBtns[1]?.attributes['aria-label']).toBe(`${VIETNAMESE.agendaRecord}: Họp Sprint 2`);

    // 2. Pending retry & discard buttons have explicit type="button" and row-specific sanitized aria-labels.
    const retryBtn = ui.idMap.get('pending-retry-rec-a11y-1')!;
    const discardBtn = ui.idMap.get('pending-discard-rec-a11y-1')!;
    expect(retryBtn.attributes.type).toBe('button');
    expect(retryBtn.attributes['aria-label']).toBe(`${VIETNAMESE.retry}: Bản ghi khách hàng A`);
    expect(discardBtn.attributes.type).toBe('button');
    expect(discardBtn.attributes['aria-label']).toBe(`${VIETNAMESE.discard}: Bản ghi khách hàng A`);

    // Open confirmation row and verify confirm + cancel buttons also have type="button" and row-specific aria-labels.
    discardBtn.click();
    await waitForUi(() => {
      expect(ui.idMap.get('pending-confirm-cancel-rec-a11y-1')).toBeDefined();
    });
    const confirmDeleteBtn = findButtonsByText(ui.root, VIETNAMESE.discardConfirmAction)[0]!;
    const cancelDeleteBtn = ui.idMap.get('pending-confirm-cancel-rec-a11y-1')!;
    expect(confirmDeleteBtn.attributes.type).toBe('button');
    expect(confirmDeleteBtn.attributes['aria-label']).toBe(`${VIETNAMESE.discardConfirmAction}: Bản ghi khách hàng A`);
    expect(cancelDeleteBtn.attributes.type).toBe('button');
    expect(cancelDeleteBtn.attributes['aria-label']).toBe(`${VIETNAMESE.discardCancel}: Bản ghi khách hàng A`);

    // 3. Per-card prep copy sequence: copying on Card 2 while Card 1's copy is pending must NOT suppress Card 1's confirmation.
    const prepCopyBtns = findByClass(ui.root, 'agenda-prep-copy');
    const prepCopyStatuses = findByClass(ui.root, 'agenda-prep-copy-status');
    expect(prepCopyBtns).toHaveLength(2);
    expect(prepCopyStatuses).toHaveLength(2);

    prepCopyBtns[0]!.click();
    await waitForUi(() => {
      expect(clipDeferreds.has('card1')).toBe(true);
    });
    prepCopyBtns[1]!.click();
    await waitForUi(() => {
      expect(prepCopyStatuses[1]?.hidden).toBe(false);
      expect(prepCopyStatuses[1]?.textContent).toBe(VIETNAMESE.agendaPrepCopied);
    });

    // Now resolve Card 1's clipboard promise: Card 1 must ALSO show its confirmation!
    clipDeferreds.get('card1')!.resolve();
    await waitForUi(() => {
      expect(prepCopyStatuses[0]?.hidden).toBe(false);
      expect(prepCopyStatuses[0]?.textContent).toBe(VIETNAMESE.agendaPrepCopied);
    });

    // Per-card synchronous in-flight lock (#11467): a rapid 2nd click on Card 1 while its 1st click is still pending is ignored,
    // and once the 1st click settles, a subsequent click proceeds normally (including error handling).
    clipDeferreds.delete('card1');
    const copiesBefore = ui.copiedTexts.filter((text) => text.includes('Buổi trước 1')).length;
    prepCopyBtns[0]!.click();
    await waitForUi(() => {
      expect(clipDeferreds.has('card1')).toBe(true);
    });
    const inFlightCard1Copy = clipDeferreds.get('card1')!;
    failSecondCard1Copy = true;
    prepCopyBtns[0]!.click();
    await settle();
    expect(ui.copiedTexts.filter((text) => text.includes('Buổi trước 1'))).toHaveLength(copiesBefore + 1);
    expect(prepCopyStatuses[0]?.textContent).toBe(VIETNAMESE.agendaPrepCopied);

    inFlightCard1Copy.resolve();
    await settle();
    expect(prepCopyStatuses[0]?.textContent).toBe(VIETNAMESE.agendaPrepCopied);

    // After the in-flight copy settles, the next click runs and reports clipboard failure cleanly.
    prepCopyBtns[0]!.click();
    await waitForUi(() => {
      expect(prepCopyStatuses[0]?.textContent).toBe(VIETNAMESE.agendaPrepCopyFailed);
      expect(prepCopyStatuses[0]?.className).toContain('is-error');
    });
  });
});
