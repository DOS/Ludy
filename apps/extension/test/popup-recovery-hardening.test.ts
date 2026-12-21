// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11208: popup.ts recovery, legacy verify, lost-banner, NFC title, and session storage hardening:
// 1. retryPendingRecording releases retryBusyId & inFlightRetryIds on rejected render() and aborts upload on mid-render org switch.
// 2. verifyLegacyPending isolates throwing extensionMeetingOwned calls, releases queued verifiedLegacyInFlight keys, clears flushTimer,
//    caps per-pass checks, and guards runFlush storage reads and render().
// 3. Rejecting chrome.storage.session during org switch (render) or post-exchangeCode (signIn) neither blanks the popup nor discards sign-in;
//    finally render() calls do not leak unhandled rejections.
// 4. lostView handles unknown/prototype lost.reason safely, sets type="button" on both #lost-dismiss buttons, and dismissLost fences
//    active account scope + target meetingId before removing LOST_KEY.
// 5. sanitizeFillTitle folds line breaks/tabs into spaces, strips lone surrogates/controls/bidi, normalizes Vietnamese NFD to NFC,
//    and caps by Unicode code points.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOST_KEY, pendingScopeKey, RECORDING_KEY, type LostState } from '../src/messages.ts';
import { VIETNAMESE } from '../src/strings.ts';

const MEETING_A = '11208000-0000-4000-8000-000000000001';
const MEETING_B = '11208000-0000-4000-8000-000000000002';
const MEETING_C = '11208000-0000-4000-8000-000000000003';
const AGENDA_1 = '11208000-0000-4000-8000-000000000011';
const STATE_KEY = 'ludy-extension-state';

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
  setValue(next: string): void;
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
    setValue(next) {
      node.value = next;
      for (const cb of node.listeners.get('input') ?? []) cb();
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

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 15));
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

async function waitForUi(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 2_000, interval: 5 });
}

interface PendingFixture {
  id: string;
  scope: string;
  address?: string;
  tokenId?: string;
  meetingId: string;
  title: string;
  kind: 'audio' | 'video';
  mimeType: string;
  startedAt: number;
  elapsedMs: number;
  chunkCount: number;
  updatedAt: number;
  scoped?: boolean;
}

interface MountOptions {
  signedOut?: boolean;
  multiOrg?: boolean;
  activeOrg?: string | null;
  meScopes?: string[];
  meFeatures?: Record<string, boolean>;
  pendingRecordings?: PendingFixture[];
  lost?: LostState | Record<string, unknown>;
  agendaNextEvents?: unknown[];
  storageGetInterceptor?: (
    keys: string | string[],
    baseGet: (keys: string | string[]) => Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  sessionGet?: (keys: string | string[]) => Promise<Record<string, unknown>>;
  sessionSet?: (items: Record<string, unknown>) => Promise<void>;
  sessionRemove?: (keys: string | string[]) => Promise<void>;
  clearSessionLiveNotesOverride?: () => Promise<void>;
  setBadgeTextHook?: (details: { text: string }) => Promise<void> | void;
  launchWebAuthFlow?: (details: { url: string; interactive?: boolean }) => Promise<string>;
  uploadSavedMock?: (
    ctx: unknown,
    client: unknown,
    uploads: unknown,
    meta: { id: string; meetingId: string },
  ) => Promise<{ ok: boolean }>;
  extensionMeetingOwnedMock?: (
    meetingId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<'owned' | 'not_owned' | 'unknown'>;
  readLostOverride?: (raw: unknown) => LostState | null;
}

async function mountPopup(opts: MountOptions = {}) {
  vi.resetModules();
  const idMap = new Map<string, FakeNode>();
  const root = makeFakeNode('div', idMap);
  root.isConnected = true;
  root.setAttribute('id', 'root');

  const accounts = opts.signedOut
    ? {}
    : {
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
      activeOrg: opts.signedOut ? null : (opts.activeOrg ?? 'org1'),
      enabled: { meetings: true },
    },
    ...(opts.lost ? { [LOST_KEY]: opts.lost } : {}),
    ...(opts.pendingRecordings
      ? Object.fromEntries(
          opts.pendingRecordings
            .filter((r) => r.scoped !== false && r.address && r.tokenId)
            .map((r) => [
              pendingScopeKey(r.meetingId),
              { orgId: r.scope, address: r.address, tokenId: r.tokenId },
            ]),
        )
      : {}),
  };

  const sessionData: Record<string, unknown> = {};
  const pendingItems = [...(opts.pendingRecordings ?? [])].map(
    ({ address: _a, tokenId: _t, scoped: _s, ...meta }) => meta,
  );
  const removedStorageKeys: string[] = [];
  const fetchedPaths: string[] = [];
  const badgeTexts: string[] = [];

  if (opts.uploadSavedMock) {
    const actual = await vi.importActual<typeof import('../src/capture-run.ts')>('../src/capture-run.ts');
    vi.doMock('../src/capture-run.ts', () => ({
      ...actual,
      uploadSaved: opts.uploadSavedMock!,
    }));
  } else {
    vi.doUnmock('../src/capture-run.ts');
  }

  if (opts.extensionMeetingOwnedMock) {
    const actualApi = await vi.importActual<typeof import('../src/api.ts')>('../src/api.ts');
    vi.doMock('../src/api.ts', () => ({
      ...actualApi,
      createClient: (address: string, token: string | null) => {
        const client = actualApi.createClient(address, token);
        return {
          ...client,
          extensionMeetingOwned: opts.extensionMeetingOwnedMock!,
        };
      },
    }));
  } else {
    vi.doUnmock('../src/api.ts');
  }

  if (opts.clearSessionLiveNotesOverride) {
    const actualLive = await vi.importActual<typeof import('../src/live-notes-session.ts')>(
      '../src/live-notes-session.ts',
    );
    vi.doMock('../src/live-notes-session.ts', () => ({
      ...actualLive,
      clearSessionLiveNotes: opts.clearSessionLiveNotesOverride!,
    }));
  } else {
    vi.doUnmock('../src/live-notes-session.ts');
  }

  if (opts.readLostOverride) {
    const actualMessages = await vi.importActual<typeof import('../src/messages.ts')>('../src/messages.ts');
    vi.doMock('../src/messages.ts', () => ({
      ...actualMessages,
      readLost: opts.readLostOverride!,
    }));
  } else {
    vi.doUnmock('../src/messages.ts');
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
                  const idx = pendingItems.findIndex((m) => m.id === key);
                  if (idx >= 0) pendingItems.splice(idx, 1);
                }
                queueMicrotask(() => tx.oncomplete?.());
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
    clipboard: { writeText: async () => undefined },
  });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const pathname = new URL(url).pathname;
    fetchedPaths.push(pathname);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const stateObj = storageData[STATE_KEY] as {
      accounts: Record<string, { orgId: string; orgSlug: string; orgName?: string; token: string; tokenId?: string }>;
    };
    const matched =
      Object.values(stateObj.accounts).find((acc) => auth === `Bearer ${acc.token}`) ??
      Object.values(stateObj.accounts)[0];
    if (pathname === '/api/extension/me') {
      return new Response(
        JSON.stringify({
          tokenId: matched?.tokenId ?? 'tok-1',
          orgId: matched?.orgId ?? 'org1',
          orgSlug: matched?.orgSlug ?? 'dos',
          orgName: matched?.orgName ?? 'DOS',
          scopes: opts.meScopes ?? ['meetings', 'agenda'],
          expiresAt: '2028-01-01T00:00:00Z',
          features: opts.meFeatures ?? { meetings: true, agenda: true, notes: false },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (pathname === '/api/extension/token') {
      return new Response(
        JSON.stringify({
          token: `crx_${'z'.repeat(43)}`,
          tokenId: 'tok-signed-in',
          orgId: 'org1',
          scopes: ['meetings'],
          expiresAt: '2028-01-01T00:00:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (pathname === '/api/config') {
      return new Response(JSON.stringify({ uploads: 'direct', modules: ['meetings', 'notes'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (pathname === '/api/rpc/meetings/linkTargets') {
      return new Response(JSON.stringify({ json: { projects: [], parties: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (pathname === '/api/rpc/meetings/agenda/next') {
      return new Response(JSON.stringify({ json: { enabled: true, events: opts.agendaNextEvents ?? [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (pathname === '/api/rpc/meetings/agenda/prep') {
      return new Response(JSON.stringify({ json: { enabled: true, items: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (pathname === '/api/rpc/meetings/extensionStatus') {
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
      sendMessage: async () => ({ ok: true }),
    },
    tabCapture: { getMediaStreamId: async () => 'stream-1' },
    identity: {
      getRedirectURL: () => 'https://test.chromiumapp.org/connect',
      launchWebAuthFlow: async (details: { url: string; interactive?: boolean }) =>
        opts.launchWebAuthFlow ? opts.launchWebAuthFlow(details) : '',
    },
    action: {
      setBadgeText: async (details: { text: string }) => {
        if (opts.setBadgeTextHook) await opts.setBadgeTextHook(details);
        badgeTexts.push(details.text);
      },
      setTitle: async () => undefined,
    },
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
          if (opts.sessionGet) return opts.sessionGet(keys);
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => k in sessionData).map((k) => [k, sessionData[k]]));
        },
        set: async (items: Record<string, unknown>) => {
          if (opts.sessionSet) return opts.sessionSet(items);
          Object.assign(sessionData, items);
        },
        remove: async (keys: string | string[]) => {
          if (opts.sessionRemove) return opts.sessionRemove(keys);
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete sessionData[k];
        },
      },
    },
  });

  const popupMod = await import('../src/popup.ts');
  await settle();

  return {
    popupMod,
    root,
    idMap,
    storageData,
    sessionData,
    pendingItems,
    fetchedPaths,
    removedStorageKeys,
    badgeTexts,
  };
}

describe('popup.ts recovery, legacy verify, lost-banner, NFC title, and session storage hardening (#11208)', () => {
  afterEach(() => {
    vi.doUnmock('../src/capture-run.ts');
    vi.doUnmock('../src/api.ts');
    vi.doUnmock('../src/live-notes-session.ts');
    vi.doUnmock('../src/messages.ts');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('releases retryBusyId and inFlightRetryIds when render() rejects inside retryPendingRecording', async () => {
    const now = Date.now();
    const pending: PendingFixture = {
      id: 'rec-retry-err-1',
      scope: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
      meetingId: MEETING_A,
      title: 'Cuộc họp lỗi render',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: now - 60_000,
      elapsedMs: 30_000,
      chunkCount: 2,
      updatedAt: now - 10_000,
    };

    let failNextRecordingRead = false;
    let uploadCalls = 0;
    const ui = await mountPopup({
      pendingRecordings: [pending],
      storageGetInterceptor: async (keys, baseGet) => {
        if (failNextRecordingRead && keys === RECORDING_KEY) {
          failNextRecordingRead = false;
          throw new Error('transient storage read failure during render');
        }
        return baseGet(keys);
      },
      uploadSavedMock: async (_ctx, _client, _uploads, meta) => {
        uploadCalls += 1;
        const idx = ui.pendingItems.findIndex((m) => m.id === meta.id);
        if (idx >= 0) ui.pendingItems.splice(idx, 1);
        return { ok: true };
      },
    });

    await waitForUi(() => {
      expect(ui.idMap.get('pending-retry-rec-retry-err-1')).toBeDefined();
    });

    // First click hits a rejected render() inside retryPendingRecording: must not strand Retry/Discard disabled.
    failNextRecordingRead = true;
    ui.idMap.get('pending-retry-rec-retry-err-1')!.click();
    await settle();

    expect(uploadCalls).toBe(0);
    expect(ui.idMap.get('pending-retry-rec-retry-err-1')?.disabled).toBe(false);
    expect(ui.idMap.get('pending-discard-rec-retry-err-1')?.disabled).toBe(false);
    expect(ui.idMap.get('popup-notice')).toBeUndefined();

    // Second click succeeds because both retryBusyId and inFlightRetryIds were released cleanly.
    ui.idMap.get('pending-retry-rec-retry-err-1')!.click();
    await waitForUi(() => {
      expect(uploadCalls).toBe(1);
      expect(ui.idMap.get('pending-retry-rec-retry-err-1')).toBeUndefined();
    });
    expect(ui.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.uploaded);
  });

  it('aborts retryPendingRecording before client.config() and uploadSaved() when active org changes mid-render', async () => {
    const now = Date.now();
    const pending: PendingFixture = {
      id: 'rec-retry-org-1',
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

    let armOrgFlip = false;
    let stateReadsDuringRetry = 0;
    let uploadCalls = 0;
    const ui = await mountPopup({
      multiOrg: true,
      pendingRecordings: [pending],
      storageGetInterceptor: async (keys, baseGet) => {
        if (armOrgFlip && keys === STATE_KEY) {
          stateReadsDuringRetry += 1;
          // Read #1 is render()'s loadState (returns org1 so opSeq stays unchanged); read #2 is readActiveAccountScope()
          // immediately after await render() and observes org2.
          if (stateReadsDuringRetry >= 2) {
            const st = baseGet(keys)[STATE_KEY] as Record<string, unknown>;
            return { [STATE_KEY]: { ...st, activeOrg: 'org2' } };
          }
        }
        return baseGet(keys);
      },
      uploadSavedMock: async () => {
        uploadCalls += 1;
        return { ok: true };
      },
    });

    await waitForUi(() => {
      expect(ui.idMap.get('pending-retry-rec-retry-org-1')).toBeDefined();
    });

    const configCallsBefore = ui.fetchedPaths.filter((p) => p === '/api/config').length;
    armOrgFlip = true;
    ui.idMap.get('pending-retry-rec-retry-org-1')!.click();
    await settle();

    expect(stateReadsDuringRetry).toBeGreaterThanOrEqual(2);
    expect(ui.fetchedPaths.filter((p) => p === '/api/config').length).toBe(configCallsBefore);
    expect(uploadCalls).toBe(0);
    expect(ui.removedStorageKeys).not.toContain(pendingScopeKey(MEETING_A));
    expect(ui.idMap.get('popup-notice')).toBeUndefined();
  });

  it('isolates throwing extensionMeetingOwned calls in verifyLegacyPending, releases queued keys, clears flushTimer, and caps per-pass checks', async () => {
    const now = Date.now();
    const failId = '11208000-0000-4000-8000-000000000101';
    const ownedId = '11208000-0000-4000-8000-000000000102';
    const siblingId = '11208000-0000-4000-8000-000000000103';

    let failFirstPass = true;
    const ownedCalls: string[] = [];
    const ui = await mountPopup({
      pendingRecordings: [
        {
          id: 'rec-leg-fail',
          scope: 'org1',
          meetingId: failId,
          title: 'Bản ghi lỗi tạm',
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: now - 90_000,
          elapsedMs: 15_000,
          chunkCount: 1,
          updatedAt: now - 80_000,
          scoped: false,
        },
        {
          id: 'rec-leg-owned',
          scope: 'org1',
          meetingId: ownedId,
          title: 'Bản ghi hợp lệ 1',
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: now - 80_000,
          elapsedMs: 15_000,
          chunkCount: 1,
          updatedAt: now - 70_000,
          scoped: false,
        },
        {
          id: 'rec-leg-sibling',
          scope: 'org1',
          meetingId: siblingId,
          title: 'Bản ghi hợp lệ 2',
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: now - 70_000,
          elapsedMs: 15_000,
          chunkCount: 1,
          updatedAt: now - 60_000,
          scoped: false,
        },
      ],
      extensionMeetingOwnedMock: async (meetingId) => {
        ownedCalls.push(meetingId);
        if (meetingId === failId && failFirstPass) {
          throw new Error('unexpected extensionMeetingOwned exception');
        }
        return 'owned';
      },
    });

    // Sibling items still recover despite the throwing item.
    await waitForUi(() => {
      expect(ui.idMap.get('pending-retry-rec-leg-owned')).toBeDefined();
      expect(ui.idMap.get('pending-retry-rec-leg-sibling')).toBeDefined();
    });
    expect(ui.idMap.get('pending-retry-rec-leg-fail')).toBeUndefined();

    // Re-triggering render via Discard -> Cancel on sibling recovers the previously failing item (proving verifiedLegacyInFlight was released).
    failFirstPass = false;
    ui.idMap.get('pending-discard-rec-leg-owned')!.click();
    await waitForUi(() => {
      expect(ui.idMap.get('pending-retry-rec-leg-fail')).toBeDefined();
    });
    expect(ownedCalls.filter((id) => id === failId).length).toBeGreaterThanOrEqual(2);

    // Per-pass cap: 60 unscoped legacy items must query at most 50 in one pass, and a failing runFlush storage read must not throw unhandled.
    const bulkPending: PendingFixture[] = Array.from({ length: 60 }, (_, idx) => ({
      id: `rec-bulk-${idx}`,
      scope: 'org1',
      meetingId: `11208000-0000-4000-8000-${String(idx + 1000).padStart(12, '0')}`,
      title: `Bulk ${idx}`,
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: now - (60 - idx) * 1000,
      elapsedMs: 10_000,
      chunkCount: 1,
      updatedAt: now - 1000,
      scoped: false,
    }));
    const bulkQueried: string[] = [];
    let failFlushRead = true;
    await mountPopup({
      pendingRecordings: bulkPending,
      extensionMeetingOwnedMock: async (meetingId) => {
        bulkQueried.push(meetingId);
        return bulkQueried.length === 1 ? 'owned' : 'not_owned';
      },
      storageGetInterceptor: async (keys, baseGet) => {
        if (failFlushRead && Array.isArray(keys) && keys.length === 1 && keys[0]?.startsWith('ludy-extension-pending-scope:')) {
          failFlushRead = false;
          throw new Error('transient flush storage read error');
        }
        return baseGet(keys);
      },
    });
    await settle();
    expect(bulkQueried.length).toBeLessThanOrEqual(50);
  });

  it('survives chrome.storage.session failures on org switch and preserves freshly exchanged sign-in tokens', async () => {
    // Part 1: org switch must not blank the popup when chrome.storage.session and clearSessionLiveNotes reject.
    const uiOrg = await mountPopup({
      multiOrg: true,
      sessionGet: async () => {
        throw new Error('session storage unavailable');
      },
      sessionSet: async () => {
        throw new Error('session storage unavailable');
      },
      sessionRemove: async () => {
        throw new Error('session storage unavailable');
      },
      clearSessionLiveNotesOverride: async () => {
        throw new Error('clearSessionLiveNotes failed');
      },
    });

    await waitForUi(() => {
      expect(uiOrg.idMap.get('org')).toBeDefined();
    });

    uiOrg.idMap.get('org')!.selectOption('org2');
    await waitForUi(() => {
      const state = uiOrg.storageData[STATE_KEY] as { activeOrg: string | null };
      expect(state.activeOrg).toBe('org2');
      expect(uiOrg.idMap.get('org')).toBeDefined();
      expect(uiOrg.idMap.get('start')).toBeDefined();
    });

    // Part 2: signIn() post-exchangeCode must not discard the new token when chrome.storage.session rejects in rememberNotesExcluded.
    const uiSignIn = await mountPopup({
      signedOut: true,
      sessionGet: async () => {
        throw new Error('session storage unavailable');
      },
      sessionSet: async () => {
        throw new Error('session storage unavailable');
      },
      sessionRemove: async () => {
        throw new Error('session storage unavailable');
      },
      launchWebAuthFlow: async ({ url }) => {
        const parsed = new URL(url);
        const state = parsed.searchParams.get('state') ?? '';
        const redirect = parsed.searchParams.get('redirect_uri') ?? 'https://test.chromiumapp.org/connect';
        return `${redirect}?code=one-time-code&state=${encodeURIComponent(state)}&org=dos&org_name=DOS`;
      },
    });

    await waitForUi(() => {
      expect(uiSignIn.idMap.get('sign-in')).toBeDefined();
    });

    uiSignIn.idMap.get('sign-in')!.click();
    await waitForUi(() => {
      const state = uiSignIn.storageData[STATE_KEY] as {
        activeOrg: string | null;
        accounts: Record<string, { token: string }>;
      };
      expect(state.activeOrg).toBe('org1');
      expect(state.accounts.org1?.token).toBe(`crx_${'z'.repeat(43)}`);
      expect(uiSignIn.idMap.get('org')).toBeDefined();
    });
    expect(uiSignIn.idMap.get('popup-notice')).toBeUndefined();
  });

  it('hardens lostView reason lookup, adds type="button" on #lost-dismiss, and fences dismissLost against newer or cross-org lost banners', async () => {
    // Part 1: unknown/prototype lost.reason falls back safely to T.lostReasons.unknown and #lost-dismiss has type="button".
    const protoLost = {
      meetingId: MEETING_A,
      title: 'Cuộc họp lỗi lý do',
      reason: 'constructor' as unknown as LostState['reason'],
      at: Date.now() - 15_000,
      uploaded: false,
      orgId: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    };
    const uiProto = await mountPopup({
      lost: protoLost,
      readLostOverride: (raw) => (raw ? (raw as LostState) : null),
    });
    await waitForUi(() => {
      expect(uiProto.idMap.get('lost-dismiss')).toBeDefined();
    });
    expect(uiProto.idMap.get('lost')?.textContent).toContain(VIETNAMESE.lostReasons.unknown);
    expect(uiProto.idMap.get('lost')?.textContent).not.toContain('function Object');
    expect(uiProto.idMap.get('lost-dismiss')?.attributes.type).toBe('button');

    // Part 2: unscoped legacy #lost-dismiss also has type="button".
    const legacyLost: LostState = {
      meetingId: MEETING_C,
      title: 'Bản rớt cũ',
      reason: 'tab_closed',
      at: Date.now() - 20_000,
      uploaded: false,
    };
    const uiLegacy = await mountPopup({
      lost: legacyLost,
      extensionMeetingOwnedMock: async () => 'not_owned',
    });
    await waitForUi(() => {
      expect(uiLegacy.idMap.get('lost-dismiss')).toBeDefined();
    });
    expect(uiLegacy.idMap.get('lost-dismiss')?.attributes.type).toBe('button');

    // Part 3: dismissLost does NOT delete a newer lost banner (different meetingId) that arrived before click or during badge clear.
    const lostOld: LostState = {
      meetingId: MEETING_A,
      title: 'Cuộc họp cũ A',
      reason: 'tab_closed',
      at: Date.now() - 60_000,
      uploaded: false,
      orgId: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    };
    const lostNew: LostState = {
      meetingId: MEETING_B,
      title: 'Cuộc họp mới B',
      reason: 'mic_lost',
      at: Date.now() - 5_000,
      uploaded: false,
      orgId: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    };
    const badgeGate = createDeferred<void>();
    const uiNewer = await mountPopup({
      lost: lostOld,
      setBadgeTextHook: async () => {
        uiNewer.storageData[LOST_KEY] = lostNew;
        badgeGate.resolve();
      },
    });
    await waitForUi(() => {
      expect(uiNewer.idMap.get('lost-dismiss')).toBeDefined();
    });
    uiNewer.idMap.get('lost-dismiss')!.click();
    await badgeGate.promise;
    await settle();

    expect((uiNewer.storageData[LOST_KEY] as LostState | undefined)?.meetingId).toBe(MEETING_B);
    expect(uiNewer.removedStorageKeys).not.toContain(LOST_KEY);
    expect(uiNewer.idMap.get('lost')?.textContent).toContain('Cuộc họp mới B');

    // Part 4: dismissLost does NOT delete LOST_KEY when active org switched before dismissal.
    const uiCrossOrg = await mountPopup({
      multiOrg: true,
      lost: lostOld,
    });
    await waitForUi(() => {
      expect(uiCrossOrg.idMap.get('lost-dismiss')).toBeDefined();
    });
    const st = uiCrossOrg.storageData[STATE_KEY] as { activeOrg: string | null };
    st.activeOrg = 'org2';
    uiCrossOrg.idMap.get('lost-dismiss')!.click();
    await settle();

    expect((uiCrossOrg.storageData[LOST_KEY] as LostState | undefined)?.meetingId).toBe(MEETING_A);
    expect(uiCrossOrg.removedStorageKeys).not.toContain(LOST_KEY);
    expect(uiCrossOrg.badgeTexts).toEqual([]);

    // Part 5: dismissLost clears disabled and aria-busy on the live button even if finally render() rejects transiently.
    let failDismissFinallyRender = false;
    const uiDismissRenderErr = await mountPopup({
      lost: lostOld,
      storageGetInterceptor: async (keys, baseGet) => {
        if (failDismissFinallyRender && keys === RECORDING_KEY) {
          throw new Error('transient storage error during dismissLost finally render');
        }
        return baseGet(keys);
      },
    });
    await waitForUi(() => {
      expect(uiDismissRenderErr.idMap.get('lost-dismiss')).toBeDefined();
    });
    failDismissFinallyRender = true;
    const dismissBtnBefore = uiDismissRenderErr.idMap.get('lost-dismiss')!;
    dismissBtnBefore.click();
    await settle();

    expect(dismissBtnBefore.disabled).toBe(false);
    expect(dismissBtnBefore.attributes['aria-busy']).toBeUndefined();
  });

  it('folds line breaks/tabs to spaces and normalizes Vietnamese NFD to NFC before applying TITLE_MAX_CODE_POINTS in sanitizeFillTitle', async () => {
    const nfdWord = 'Ho\u0323p\nQ4\t\r\nKe\u0302\u0301 hoa\u0323ch';
    const startsAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const endsAt = new Date(Date.now() + 40 * 60_000).toISOString();

    const ui = await mountPopup({
      agendaNextEvents: [
        {
          id: AGENDA_1,
          title: nfdWord,
          startsAt,
          endsAt,
          joinHost: 'meet.google.com',
        },
      ],
    });

    const { sanitizeFillTitle } = ui.popupMod;
    expect(sanitizeFillTitle('Họp\nQ4')).toBe('Họp Q4');
    expect(sanitizeFillTitle('  Họp\r\n\t  Q4\u20282026  ')).toBe('Họp Q4 2026');
    expect(sanitizeFillTitle('\u0000\u202EHo\u0323p\nQ4\uD800\u200B')).toBe('Họp Q4');

    // 200 Vietnamese NFD characters ('o' + U+0302 + U+0301 = 600 NFD code points) must normalize to 200 NFC 'ố' without truncation.
    const nfd200 = 'o\u0302\u0301'.repeat(200);
    const normalized200 = sanitizeFillTitle(nfd200);
    expect(normalized200).toBe('ố'.repeat(200));
    expect(Array.from(normalized200)).toHaveLength(200);

    // 205 Vietnamese NFD characters normalize first and then cap cleanly at 200 code points.
    const nfd205 = 'o\u0302\u0301'.repeat(205);
    const normalized205 = sanitizeFillTitle(nfd205);
    expect(normalized205).toBe('ố'.repeat(200));
    expect(Array.from(normalized205)).toHaveLength(200);

    // End-to-end agenda fill button applies sanitizeFillTitle cleanly into #title.
    await waitForUi(() => {
      expect(findByClass(ui.root, 'agenda-record')).toHaveLength(1);
    });
    findByClass(ui.root, 'agenda-record')[0]!.click();
    await waitForUi(() => {
      expect(ui.idMap.get('title')?.value).toBe('Họp Q4 Kế hoạch');
    });
  });
});
