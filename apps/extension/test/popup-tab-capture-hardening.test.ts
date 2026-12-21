// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11047: tabCapture active-stream / restricted-tab / activeTab error classification,
// scope-safe activeTab.onCaptureSucceeded() ordering, strict tokenId equality in sameActiveAccountScope,
// and render-rejection recovery in togglePauseRecording and stopRecording.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_NOTE_QUICK_TAGS } from '../src/live-notes-session.ts';
import { RECORDING_KEY, type RecordingState } from '../src/messages.ts';
import {
  classifyTabCaptureError,
  isUnsupportedTabCaptureUrl,
  sameActiveAccountScope,
  type ActiveAccountScope,
} from '../src/popup-guards.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

const STATE_KEY = 'ludy-extension-state';
const MEETING_A = '11047000-0000-4000-8000-000000000001';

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
  parent: FakeNode | null;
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
  scrollIntoView(options?: unknown): void;
  click(): void;
  setValue(next: string): void;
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
    parent: null,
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
        if (typeof item !== 'string') {
          item.parent = node;
          markConnected(item, node.isConnected);
        }
      }
    },
    replaceChildren(...items) {
      for (const child of node.children) {
        if (typeof child !== 'string') {
          child.parent = null;
          markConnected(child, false);
        }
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
    remove() {
      if (node.parent) {
        const idx = node.parent.children.indexOf(node);
        if (idx >= 0) node.parent.children.splice(idx, 1);
        node.parent = null;
      }
      if (node.id && idMap.get(node.id) === node) idMap.delete(node.id);
      markConnected(node, false);
    },
    focus() {},
    scrollIntoView() {},
    click() {
      for (const cb of node.listeners.get('click') ?? []) cb();
    },
    setValue(next) {
      node.value = next;
      for (const cb of node.listeners.get('input') ?? []) cb();
    },
    selectOption(next) {
      node.value = next;
      for (const cb of node.listeners.get('change') ?? []) cb();
    },
  };
  return node;
}

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

async function waitForUi(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 2_000, interval: 5 });
}

interface MountOptions {
  multiOrg?: boolean;
  recording?: RecordingState;
  activeTabs?: Array<{ id?: number; url?: string; title?: string }>;
  getMediaStreamId?: (opts: { targetTabId?: number }) => Promise<string>;
  sendMessage?: (msg: unknown) => Promise<unknown>;
  storageGetInterceptor?: (
    keys: string | string[],
    baseGet: (keys: string | string[]) => Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  onCaptureSucceededSpy?: () => void;
}

const mountedRoots: FakeNode[] = [];

async function mountPopup(opts: MountOptions = {}) {
  vi.resetModules();
  const idMap = new Map<string, FakeNode>();
  const root = makeFakeNode('div', idMap);
  root.isConnected = true;
  root.setAttribute('id', 'root');
  mountedRoots.push(root);

  const accounts: Record<string, { orgId: string; orgSlug: string; orgName: string; token: string; expiresAt: string; tokenId?: string }> = {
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
      activeOrg: 'org1',
      enabled: { meetings: true },
    },
    ...(opts.recording ? { [RECORDING_KEY]: opts.recording } : {}),
  };

  const streamIdCalls: Array<{ targetTabId?: number }> = [];
  const sentMessages: unknown[] = [];

  if (opts.onCaptureSucceededSpy) {
    const actualGuards = await vi.importActual<typeof import('../src/popup-guards.ts')>('../src/popup-guards.ts');
    vi.doMock('../src/popup-guards.ts', () => ({
      ...actualGuards,
      createActiveTabTracker: () => {
        const tracker = actualGuards.createActiveTabTracker();
        return {
          ...tracker,
          onCaptureSucceeded: () => {
            opts.onCaptureSucceededSpy!();
            tracker.onCaptureSucceeded();
          },
        };
      },
    }));
  } else {
    vi.doUnmock('../src/popup-guards.ts');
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
            objectStore: () => ({
              getAll: () => {
                const req = {
                  result: [] as unknown[],
                  onsuccess: null as null | (() => void),
                  onerror: null as null | (() => void),
                };
                queueMicrotask(() => {
                  req.onsuccess?.();
                  tx.oncomplete?.();
                });
                return req;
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
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const stateObj = storageData[STATE_KEY] as {
      accounts: Record<string, { orgId: string; orgSlug: string; orgName: string; token: string; tokenId?: string }>;
    };
    const matched =
      Object.values(stateObj.accounts).find((acc) => auth === `Bearer ${acc.token}`) ??
      Object.values(stateObj.accounts)[0];
    if (url.endsWith('/api/extension/me')) {
      return new Response(
        JSON.stringify({
          tokenId: matched?.tokenId ?? 'tok-1',
          orgId: matched?.orgId ?? 'org1',
          orgSlug: matched?.orgSlug ?? 'dos',
          orgName: matched?.orgName ?? 'DOS',
          scopes: ['meetings'],
          expiresAt: '2028-01-01T00:00:00Z',
          features: { meetings: true, agenda: false, notes: false },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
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
      sendMessage: async (msg: unknown) => {
        sentMessages.push(msg);
        if (opts.sendMessage) return opts.sendMessage(msg);
        return { ok: true, meetingId: MEETING_A, startedAt: Date.now(), micMissing: false };
      },
    },
    tabCapture: {
      getMediaStreamId: async (details: { targetTabId?: number }) => {
        streamIdCalls.push(details);
        if (opts.getMediaStreamId) return opts.getMediaStreamId(details);
        return 'stream-1';
      },
    },
    identity: { getRedirectURL: () => 'https://test.chromiumapp.org/connect', launchWebAuthFlow: async () => '' },
    action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
    permissions: { contains: async () => true, request: async () => true, remove: async () => true },
    tabs: {
      query: async () =>
        opts.activeTabs ?? [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet' }],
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
          for (const k of list) delete storageData[k];
        },
      },
      session: {
        get: async () => ({}),
        set: async () => undefined,
        remove: async () => undefined,
      },
    },
  });

  await import('../src/popup.ts');
  await settle();

  return {
    root,
    idMap,
    storageData,
    streamIdCalls,
    sentMessages,
  };
}

describe('tabCapture error classification and account-scope helpers (#11047)', () => {
  it('detects browser-internal and extension-store URLs in isUnsupportedTabCaptureUrl', () => {
    for (const restricted of [
      'chrome://settings',
      'CHROME://EXTENSIONS/',
      '  chrome://newtab  ',
      'chrome-extension://abcdefghijklmnop/popup.html',
      'chrome-untrusted://media-app/',
      'edge://settings/privacy',
      'brave://flags',
      'about:blank',
      'devtools://devtools/bundled/inspector.html',
      'view-source:https://meet.google.com/abc-defg-hij',
      'https://chromewebstore.google.com/detail/ludy/abcdef',
      'https://chromewebstore.google.com./detail/ludy/abcdef',
      'https://chrome.google.com/webstore',
      'https://chrome.google.com/webstore/detail/ludy/abcdef',
      'https://microsoftedge.microsoft.com/addons/detail/ludy',
    ]) {
      expect(isUnsupportedTabCaptureUrl(restricted)).toBe(true);
    }

    for (const allowed of [
      'https://meet.google.com/abc-defg-hij',
      'https://zoom.us/wc/123456789/join',
      'https://teams.microsoft.com/v2/',
      'http://localhost:3000/call',
      'https://chrome.google.com/webstore-docs',
      '',
      '   ',
      'not a valid url',
      null,
      undefined,
    ]) {
      expect(isUnsupportedTabCaptureUrl(allowed)).toBe(false);
    }
  });

  it('classifies active-stream, unsupported-tab, uninvoked activeTab, and fallback device errors safely', () => {
    expect(
      classifyTabCaptureError(
        new Error('Cannot capture a tab with an active stream.'),
        'https://meet.google.com/abc-defg-hij',
      ),
    ).toBe('tabActiveStream');
    expect(classifyTabCaptureError('Cannot capture a tab with an active stream.')).toBe('tabActiveStream');
    expect(classifyTabCaptureError(new Error('Tab already has an active media stream'))).toBe('tabActiveStream');
    expect(classifyTabCaptureError(new Error('Tab is already being captured by another extension'))).toBe(
      'tabActiveStream',
    );

    // Chrome's combined activeTab grant error maps to tabUnsupported on restricted tabs and reopenRequired on normal tabs.
    const chromeGrantError = new Error(
      'Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.',
    );
    expect(classifyTabCaptureError(chromeGrantError, 'chrome://settings')).toBe('tabUnsupported');
    expect(classifyTabCaptureError(chromeGrantError, 'https://meet.google.com/abc-defg-hij')).toBe('reopenRequired');
    expect(classifyTabCaptureError(chromeGrantError)).toBe('reopenRequired');
    expect(classifyTabCaptureError(new Error('Extension has not been invoked for the current page'))).toBe(
      'reopenRequired',
    );

    // Restricted-page errors classify as tabUnsupported even when tabUrl is absent.
    expect(classifyTabCaptureError(new Error('Chrome pages cannot be captured.'))).toBe('tabUnsupported');
    expect(classifyTabCaptureError(new Error('Cannot access a chrome:// URL'))).toBe('tabUnsupported');
    expect(classifyTabCaptureError(new Error('The extensions gallery cannot be scripted.'))).toBe('tabUnsupported');
    expect(classifyTabCaptureError(new Error('generic failure'), 'about:blank')).toBe('tabUnsupported');

    // Unknown or missing-tab errors fall back to device.
    expect(classifyTabCaptureError(new Error('no tab'))).toBe('device');
    expect(classifyTabCaptureError(new Error('Audio device unavailable'), 'https://meet.google.com/abc-defg-hij')).toBe(
      'device',
    );
    expect(classifyTabCaptureError(null)).toBe('device');
    expect(classifyTabCaptureError(undefined)).toBe('device');

    // Hostile getter and overlong error messages are handled safely and bounded.
    const hostileErr = {
      get message(): string {
        throw new Error('hostile getter');
      },
    };
    expect(classifyTabCaptureError(hostileErr, 'https://meet.google.com/abc-defg-hij')).toBe('device');
    expect(classifyTabCaptureError(hostileErr, 'chrome://settings')).toBe('tabUnsupported');

    const paddedBeyondBound = `${'x'.repeat(600)} Cannot capture a tab with an active stream.`;
    expect(classifyTabCaptureError(new Error(paddedBeyondBound), 'https://meet.google.com/abc-defg-hij')).toBe(
      'device',
    );
  });

  it('enforces strict tokenId equality in sameActiveAccountScope (null vs populated never matches)', () => {
    const withTok1: ActiveAccountScope = {
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org1',
      tokenId: 'tok-1',
    };
    const withTok2: ActiveAccountScope = { ...withTok1, tokenId: 'tok-2' };
    const withNullTok: ActiveAccountScope = { ...withTok1, tokenId: null };

    expect(sameActiveAccountScope(null, null)).toBe(true);
    expect(sameActiveAccountScope(withTok1, { ...withTok1 })).toBe(true);
    expect(sameActiveAccountScope(withNullTok, { ...withNullTok })).toBe(true);
    expect(sameActiveAccountScope(withTok1, withNullTok)).toBe(false);
    expect(sameActiveAccountScope(withNullTok, withTok1)).toBe(false);
    expect(sameActiveAccountScope(withTok1, withTok2)).toBe(false);
    expect(sameActiveAccountScope(withTok1, null)).toBe(false);
    expect(sameActiveAccountScope(null, withTok1)).toBe(false);
    expect(sameActiveAccountScope(withTok1, { ...withTok1, orgId: 'org2' })).toBe(false);
    expect(sameActiveAccountScope(withTok1, { ...withTok1, apiAddress: 'https://other.ludy.vn' })).toBe(false);
  });

  it('exposes frozen, em-dash-free tabActiveStream and tabUnsupported blocker strings in both languages', () => {
    for (const catalog of [VIETNAMESE, ENGLISH]) {
      expect(Object.isFrozen(catalog.blockers)).toBe(true);
      expect(Object.getPrototypeOf(catalog.blockers)).toBeNull();
      expect(Object.hasOwn(catalog.blockers, 'tabActiveStream')).toBe(true);
      expect(Object.hasOwn(catalog.blockers, 'tabUnsupported')).toBe(true);
      expect(catalog.blockers.tabActiveStream.trim().length).toBeGreaterThan(20);
      expect(catalog.blockers.tabUnsupported.trim().length).toBeGreaterThan(20);
      expect(catalog.blockers.tabActiveStream).not.toContain('\u2014');
      expect(catalog.blockers.tabUnsupported).not.toContain('\u2014');
    }
    expect(VIETNAMESE.blockers.tabActiveStream).not.toBe(ENGLISH.blockers.tabActiveStream);
    expect(VIETNAMESE.blockers.tabUnsupported).not.toBe(ENGLISH.blockers.tabUnsupported);
    expect(VIETNAMESE.blockers.tabActiveStream).toMatch(/dừng/i);
  });
});

describe('popup.ts tabCapture classification, scope-safe activeTab, and pause/stop render guards (#11047)', () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) {
      root.replaceChildren();
    }
    vi.doUnmock('../src/popup-guards.ts');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('surfaces tabActiveStream, tabUnsupported (fail-fast), meetingsReopenRequired, and device fallback in startRecording()', async () => {
    // 1. Active stream error -> T.blockers.tabActiveStream.
    const uiActiveStream = await mountPopup({
      getMediaStreamId: async () => {
        throw new Error('Cannot capture a tab with an active stream.');
      },
    });
    await waitForUi(() => {
      expect(uiActiveStream.idMap.get('start')).toBeDefined();
    });
    uiActiveStream.idMap.get('title')!.setValue('Weekly Sync');
    uiActiveStream.idMap.get('start')!.click();
    await waitForUi(() => {
      expect(uiActiveStream.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.blockers.tabActiveStream);
    });
    expect(uiActiveStream.sentMessages).toEqual([]);
    expect(uiActiveStream.idMap.get('start')?.disabled).toBe(false);

    // 2. Restricted browser tab fails fast with T.blockers.tabUnsupported without calling getMediaStreamId.
    const uiRestricted = await mountPopup({
      activeTabs: [{ id: 2, url: 'chrome://settings', title: 'Settings' }],
    });
    await waitForUi(() => {
      expect(uiRestricted.idMap.get('start')).toBeDefined();
    });
    uiRestricted.idMap.get('title')!.setValue('Settings Tab');
    uiRestricted.idMap.get('start')!.click();
    await waitForUi(() => {
      expect(uiRestricted.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.blockers.tabUnsupported);
    });
    expect(uiRestricted.streamIdCalls).toEqual([]);
    expect(uiRestricted.sentMessages).toEqual([]);
    expect(uiRestricted.idMap.get('start')?.disabled).toBe(false);
    expect(uiRestricted.idMap.get('start')?.textContent).toBe(VIETNAMESE.start);

    // 3. Uninvoked activeTab error on a normal tab -> T.meetingsReopenRequired.
    const uiReopen = await mountPopup({
      getMediaStreamId: async () => {
        throw new Error(
          'Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.',
        );
      },
    });
    await waitForUi(() => {
      expect(uiReopen.idMap.get('start')).toBeDefined();
    });
    uiReopen.idMap.get('title')!.setValue('Uninvoked Tab');
    uiReopen.idMap.get('start')!.click();
    await waitForUi(() => {
      expect(uiReopen.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.meetingsReopenRequired);
    });
    expect(uiReopen.sentMessages).toEqual([]);
    expect(uiReopen.idMap.get('start')?.disabled).toBe(false);

    // 4. Generic device error -> T.blockers.device.
    const uiDevice = await mountPopup({
      getMediaStreamId: async () => {
        throw new Error('Unexpected media backend failure');
      },
    });
    await waitForUi(() => {
      expect(uiDevice.idMap.get('start')).toBeDefined();
    });
    uiDevice.idMap.get('title')!.setValue('Generic Failure');
    uiDevice.idMap.get('start')!.click();
    await waitForUi(() => {
      expect(uiDevice.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.blockers.device);
    });
    expect(uiDevice.sentMessages).toEqual([]);
    expect(uiDevice.idMap.get('start')?.disabled).toBe(false);
  });

  it('calls activeTab.onCaptureSucceeded() only when opSeq and strict tokenId scope still match', async () => {
    // Part 1: tokenId cleared to undefined/null mid-flight prevents onCaptureSucceeded() and start sendMessage.
    const streamDeferred = createDeferred<string>();
    const captureSucceededCalls: number[] = [];
    const uiTokenCleared = await mountPopup({
      getMediaStreamId: () => streamDeferred.promise,
      onCaptureSucceededSpy: () => captureSucceededCalls.push(1),
    });
    await waitForUi(() => {
      expect(uiTokenCleared.idMap.get('start')).toBeDefined();
    });
    uiTokenCleared.idMap.get('title')!.setValue('Token Cleared Mid-Flight');
    uiTokenCleared.idMap.get('start')!.click();
    await waitForUi(() => {
      expect(uiTokenCleared.streamIdCalls).toHaveLength(1);
    });

    const stateObj = uiTokenCleared.storageData[STATE_KEY] as {
      accounts: Record<string, { tokenId?: string }>;
    };
    delete stateObj.accounts.org1!.tokenId;
    streamDeferred.resolve('stream-stale');
    await settle();

    expect(captureSucceededCalls).toEqual([]);
    expect(uiTokenCleared.sentMessages).toEqual([]);

    // Part 2: org switch mid-flight prevents onCaptureSucceeded() and start sendMessage.
    const switchDeferred = createDeferred<string>();
    const switchCaptureCalls: number[] = [];
    const uiOrgSwitch = await mountPopup({
      multiOrg: true,
      getMediaStreamId: () => switchDeferred.promise,
      onCaptureSucceededSpy: () => switchCaptureCalls.push(1),
    });
    await waitForUi(() => {
      expect(uiOrgSwitch.idMap.get('start')).toBeDefined();
    });
    uiOrgSwitch.idMap.get('title')!.setValue('Org Switch Mid-Flight');
    uiOrgSwitch.idMap.get('start')!.click();
    await waitForUi(() => {
      expect(uiOrgSwitch.streamIdCalls).toHaveLength(1);
    });

    uiOrgSwitch.idMap.get('org')!.selectOption('org2');
    await settle();
    switchDeferred.resolve('stream-superseded');
    await settle();

    expect(switchCaptureCalls).toEqual([]);
    expect(uiOrgSwitch.sentMessages).toEqual([]);

    // Part 3: matching scope calls onCaptureSucceeded() and dispatches start.
    const okCaptureCalls: number[] = [];
    const uiOk = await mountPopup({
      onCaptureSucceededSpy: () => okCaptureCalls.push(1),
    });
    await waitForUi(() => {
      expect(uiOk.idMap.get('start')).toBeDefined();
    });
    uiOk.idMap.get('title')!.setValue('Normal Start');
    uiOk.idMap.get('start')!.click();
    await waitForUi(() => {
      expect(uiOk.sentMessages).toHaveLength(1);
    });
    expect(okCaptureCalls).toEqual([1]);
  });

  it('guards mountShellAfterStorageRead() and render() rejections in togglePauseRecording and stopRecording and restores button state', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // Part 1: togglePauseRecording when both mountShellAfterStorageRead() and render() reject.
      let failRecordingStorageReads = false;
      const recording: RecordingState = {
        meetingId: MEETING_A,
        title: 'Active Sync',
        startedAt: Date.now() - 15_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      };
      const uiPause = await mountPopup({
        recording,
        sendMessage: async (msg) => {
          const req = msg as { type?: string };
          if (req.type === 'pause') {
            failRecordingStorageReads = true;
            return { ok: true, paused: true, elapsedMs: 15_000 };
          }
          if (req.type === 'resume') {
            return { ok: true, paused: false, elapsedMs: 15_000 };
          }
          return { ok: false, reason: 'idle' };
        },
        storageGetInterceptor: async (keys, baseGet) => {
          const list = Array.isArray(keys) ? keys : [keys];
          if (failRecordingStorageReads && list.includes(RECORDING_KEY)) {
            throw new Error('transient storage error');
          }
          return baseGet(keys);
        },
      });
      await waitForUi(() => {
        expect(uiPause.idMap.get('pause-recording')).toBeDefined();
        expect(uiPause.idMap.get('stop-recording')).toBeDefined();
      });

      uiPause.idMap.get('pause-recording')!.click();
      await settle();

      expect(unhandled).toEqual([]);
      expect(uiPause.idMap.get('pause-recording')?.disabled).toBe(false);
      expect(uiPause.idMap.get('pause-recording')?.textContent).toBe(VIETNAMESE.resume);
      expect(uiPause.idMap.get('pause-recording')?.className).toBe('primary btn-block');
      expect(uiPause.idMap.get('pause-recording')?.attributes['aria-pressed']).toBe('true');
      expect(uiPause.idMap.get('stop-recording')?.disabled).toBe(false);
      expect(uiPause.idMap.get('rec-bookmark')?.disabled).toBe(false);
      expect(uiPause.idMap.get('rec-note-input')?.disabled).toBe(false);
      expect(uiPause.idMap.get('rec-note-save')?.disabled).toBe(false);
      for (const tag of LIVE_NOTE_QUICK_TAGS) {
        expect(uiPause.idMap.get(tag.elementId)?.disabled).toBe(false);
      }

      // Clicking the recovered Resume button dispatches { type: 'resume' } (not stale 'pause') and restores Pause label.
      uiPause.idMap.get('pause-recording')!.click();
      await settle();

      expect(unhandled).toEqual([]);
      expect(uiPause.sentMessages).toEqual([{ type: 'pause' }, { type: 'resume' }]);
      expect(uiPause.idMap.get('pause-recording')?.disabled).toBe(false);
      expect(uiPause.idMap.get('pause-recording')?.textContent).toBe(VIETNAMESE.pause);
      expect(uiPause.idMap.get('pause-recording')?.className).toBe('btn-secondary btn-block');
      expect(uiPause.idMap.get('pause-recording')?.attributes['aria-pressed']).toBe('false');

      // Part 1b: failed pause + storage failure still renders #popup-notice alert and re-enables controls.
      let failPauseErrorStorage = false;
      const uiPauseErr = await mountPopup({
        recording,
        sendMessage: async (msg) => {
          if ((msg as { type?: string }).type === 'pause') {
            failPauseErrorStorage = true;
            return { ok: false, reason: 'error' };
          }
          return { ok: false, reason: 'idle' };
        },
        storageGetInterceptor: async (keys, baseGet) => {
          const list = Array.isArray(keys) ? keys : [keys];
          if (failPauseErrorStorage && list.includes(RECORDING_KEY)) {
            throw new Error('transient storage error');
          }
          return baseGet(keys);
        },
      });
      await waitForUi(() => {
        expect(uiPauseErr.idMap.get('pause-recording')).toBeDefined();
      });

      uiPauseErr.idMap.get('pause-recording')!.click();
      await settle();

      expect(unhandled).toEqual([]);
      expect(uiPauseErr.idMap.get('pause-recording')?.disabled).toBe(false);
      expect(uiPauseErr.idMap.get('pause-recording')?.textContent).toBe(VIETNAMESE.pause);
      expect(uiPauseErr.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.pauseFailed);
      expect(uiPauseErr.idMap.get('popup-notice')?.attributes.role).toBe('alert');

      // Part 2: stopRecording when both mountShellAfterStorageRead() and render() reject.
      let failStopStorageReads = false;
      const uiStop = await mountPopup({
        recording,
        sendMessage: async (msg) => {
          if ((msg as { type?: string }).type === 'stop') {
            failStopStorageReads = true;
            return { ok: false, reason: 'error' };
          }
          return { ok: false, reason: 'idle' };
        },
        storageGetInterceptor: async (keys, baseGet) => {
          const list = Array.isArray(keys) ? keys : [keys];
          if (failStopStorageReads && list.includes(RECORDING_KEY)) {
            throw new Error('transient storage error');
          }
          return baseGet(keys);
        },
      });
      await waitForUi(() => {
        expect(uiStop.idMap.get('pause-recording')).toBeDefined();
        expect(uiStop.idMap.get('stop-recording')).toBeDefined();
      });

      uiStop.idMap.get('stop-recording')!.click();
      await settle();

      expect(unhandled).toEqual([]);
      expect(uiStop.idMap.get('pause-recording')?.disabled).toBe(false);
      expect(uiStop.idMap.get('stop-recording')?.disabled).toBe(false);
      expect(uiStop.idMap.get('rec-bookmark')?.disabled).toBe(false);
      expect(uiStop.idMap.get('rec-note-input')?.disabled).toBe(false);
      expect(uiStop.idMap.get('rec-note-save')?.disabled).toBe(false);
      expect(uiStop.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.stopFailed);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
