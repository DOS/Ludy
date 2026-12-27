// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11467: popup quick capture/clipper hardening, source-URL substitution and button types,
// agenda prep filtering/date rendering/copy lock/collapsedPrepIds cap, and recent meetings clock/status/tab-open guards.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LudyError } from '../src/api.ts';
import type { RecentMeetingEntry } from '../src/recent-meetings.ts';
import { VIETNAMESE } from '../src/strings.ts';

const STATE_KEY = 'ludy-extension-state';
const DIRTY_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5)/u;

const MEETING_1 = '11467000-0000-4000-8000-000000000001';
const MEETING_2 = '11467000-0000-4000-8000-000000000002';
const MEETING_3 = '11467000-0000-4000-8000-000000000003';
const MEETING_4 = '11467000-0000-4000-8000-000000000004';
const MEETING_5 = '11467000-0000-4000-8000-000000000005';
const MEETING_6 = '11467000-0000-4000-8000-000000000006';
const AGENDA_1 = '11467000-0000-4000-8000-000000000011';
const AGENDA_2 = '11467000-0000-4000-8000-000000000012';
const PREV_1 = '11467000-0000-4000-8000-000000000021';
const PREV_2 = '11467000-0000-4000-8000-000000000022';

function makeUuid(index: number): string {
  return `11467000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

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
  setValue(next: string): void;
  setChecked(next: boolean): void;
  selectOption(next: string): void;
  toggleOpen(next: boolean): void;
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
    setValue(next) {
      node.value = next;
      for (const cb of node.listeners.get('input') ?? []) cb();
    },
    setChecked(next) {
      node.checked = next;
      for (const cb of node.listeners.get('change') ?? []) cb();
    },
    selectOption(next) {
      node.value = next;
      for (const cb of node.listeners.get('change') ?? []) cb();
    },
    toggleOpen(next) {
      node.open = next;
      for (const cb of node.listeners.get('toggle') ?? []) cb();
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
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

async function waitForUi(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 2_000, interval: 5 });
}

interface MountOptions {
  multiOrg?: boolean;
  scopes?: string[];
  features?: Record<string, boolean>;
  enabled?: Record<string, boolean>;
  initialPermissions?: string[];
  clipPageResult?: { url: string; title: string; contentHtml?: string; textFallback?: string };
  captureActiveTabOverride?: () => Promise<{
    ok: true;
    clip: { title: string; body: string; sourceUrl: string };
  }>;
  beforeExecuteScript?: () => Promise<void> | void;
  clipNoteHandler?: (input: unknown) => Promise<{ noteId: string; revision: number }>;
  quickCaptureTodoHandler?: (input: unknown) => Promise<{ todoId: string; revision: number }>;
  agendaNextOverride?: () => Promise<{ enabled: boolean; events: unknown[] } | null>;
  agendaPrepOverride?: () => Promise<{ enabled: boolean; items: unknown[] } | null>;
  recentMeetingsOverride?: () => Promise<RecentMeetingEntry[]>;
  clipboardMode?: 'ok' | 'missing' | 'nonFunction' | 'throwingGetter';
  clipboardWriteText?: (text: string) => Promise<void>;
  tabsCreate?: (opts: { url: string }) => unknown;
  storageGetInterceptor?: (
    keys: string | string[],
    baseGet: (keys: string | string[]) => Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
}

const mountedRoots: FakeNode[] = [];

async function mountPopup(opts: MountOptions = {}) {
  vi.resetModules();
  const idMap = new Map<string, FakeNode>();
  const root = makeFakeNode('div', idMap);
  root.isConnected = true;
  root.setAttribute('id', 'root');
  mountedRoots.push(root);

  const accounts: Record<
    string,
    { orgId: string; orgSlug: string; orgName: string; token: string; expiresAt: string; tokenId: string }
  > = {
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
      enabled: opts.enabled ?? { meetings: true, clipper: true },
    },
  };
  const sessionData: Record<string, unknown> = {};
  const heldPermissions = new Set<string>(opts.initialPermissions ?? ['offscreen', 'tabCapture', 'activeTab', 'scripting']);
  const clipNoteCalls: unknown[] = [];
  const quickCaptureTodoCalls: unknown[] = [];
  const copiedTexts: string[] = [];
  const openedTabs: string[] = [];

  if (opts.clipNoteHandler || opts.quickCaptureTodoHandler || opts.agendaNextOverride || opts.agendaPrepOverride) {
    const actualApi = await vi.importActual<typeof import('../src/api.ts')>('../src/api.ts');
    vi.doMock('../src/api.ts', () => ({
      ...actualApi,
      LudyError,
      createClient: (address: string, token: string | null) => {
        const client = actualApi.createClient(address, token);
        return {
          ...client,
          ...(opts.clipNoteHandler
            ? {
                clipNote: async (input: unknown) => {
                  clipNoteCalls.push(input);
                  return opts.clipNoteHandler!(input);
                },
              }
            : {
                clipNote: async (input: unknown) => {
                  clipNoteCalls.push(input);
                  return client.clipNote(input as Parameters<typeof client.clipNote>[0]);
                },
              }),
          ...(opts.quickCaptureTodoHandler
            ? {
                quickCaptureTodo: async (input: unknown) => {
                  quickCaptureTodoCalls.push(input);
                  return opts.quickCaptureTodoHandler!(input);
                },
              }
            : {
                quickCaptureTodo: async (input: unknown) => {
                  quickCaptureTodoCalls.push(input);
                  return client.quickCaptureTodo(input as Parameters<typeof client.quickCaptureTodo>[0]);
                },
              }),
          ...(opts.agendaNextOverride ? { agendaNext: opts.agendaNextOverride } : {}),
          ...(opts.agendaPrepOverride ? { agendaPrep: opts.agendaPrepOverride } : {}),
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
    }));
  } else {
    vi.doUnmock('../src/recent-meetings.ts');
  }

  if (opts.captureActiveTabOverride) {
    const actualPageCapture = await vi.importActual<typeof import('../src/page-capture.ts')>('../src/page-capture.ts');
    vi.doMock('../src/page-capture.ts', () => ({
      ...actualPageCapture,
      captureActiveTab: opts.captureActiveTabOverride!,
    }));
  } else {
    vi.doUnmock('../src/page-capture.ts');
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
                  result: [],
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

  const navStub: Record<string, unknown> = {
    language: 'vi-VN',
    userAgent: 'TestBrowser',
    permissions: { query: async () => ({ state: 'granted' }) },
  };
  if (opts.clipboardMode === 'throwingGetter') {
    Object.defineProperty(navStub, 'clipboard', {
      configurable: true,
      get() {
        throw new Error('clipboard getter blocked');
      },
    });
  } else if (opts.clipboardMode === 'missing') {
    navStub.clipboard = undefined;
  } else if (opts.clipboardMode === 'nonFunction') {
    navStub.clipboard = { writeText: 'not-a-fn' };
  } else {
    navStub.clipboard = {
      writeText: async (text: string) => {
        copiedTexts.push(text);
        if (opts.clipboardWriteText) return opts.clipboardWriteText(text);
      },
    };
  }
  vi.stubGlobal('navigator', navStub);

  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const stateObj = storageData[STATE_KEY] as {
      accounts: Record<string, { orgId: string; orgSlug: string; orgName: string; token: string; tokenId: string }>;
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
          scopes: opts.scopes ?? ['meetings', 'notes', 'agenda'],
          expiresAt: '2028-01-01T00:00:00Z',
          features: opts.features ?? { meetings: true, notes: true, agenda: true },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/config')) {
      return new Response(JSON.stringify({ uploads: 'direct', modules: ['meetings', 'notes'] }), {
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
      return new Response(JSON.stringify({ json: { enabled: true, events: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/rpc/meetings/agenda/prep')) {
      return new Response(JSON.stringify({ json: { enabled: true, items: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/rpc/notes/clip')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: unknown };
      clipNoteCalls.push(parsed.json);
      return new Response(
        JSON.stringify({ json: { noteId: '99999999-9999-4999-8999-999999999991', revision: 1 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/rpc/notes/todos/quickCapture')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: unknown };
      quickCaptureTodoCalls.push(parsed.json);
      return new Response(
        JSON.stringify({ json: { todoId: '99999999-9999-4999-8999-999999999992', revision: 1 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/rpc/meetings/extensionStatus')) {
      return new Response(JSON.stringify({ code: 'INTERNAL', message: 'skip' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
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
    identity: { getRedirectURL: () => 'https://test.chromiumapp.org/connect', launchWebAuthFlow: async () => '' },
    action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
    storage: {
      local: {
        get: async (keys: string | string[]) =>
          opts.storageGetInterceptor ? opts.storageGetInterceptor(keys, baseGet) : baseGet(keys),
        set: async (items: Record<string, unknown>) => {
          Object.assign(storageData, items);
        },
        remove: async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete storageData[k];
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
          for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionData[k];
        },
      },
    },
    permissions: {
      contains: async ({ permissions = [] }: { permissions?: string[] }) =>
        permissions.every((p) => heldPermissions.has(p)),
      request: async ({ permissions = [] }: { permissions?: string[] }) => {
        for (const p of permissions) heldPermissions.add(p);
        return true;
      },
      remove: async ({ permissions = [] }: { permissions?: string[] }) => {
        for (const p of permissions) heldPermissions.delete(p);
        return true;
      },
    },
    tabs: {
      query: async () => [{ id: 10, url: opts.clipPageResult?.url ?? 'https://example.com/article' }],
      create: (arg: { url: string }) => {
        openedTabs.push(arg.url);
        if (opts.tabsCreate) return opts.tabsCreate(arg);
        return Promise.resolve(undefined);
      },
    },
    scripting: {
      executeScript: async () => {
        if (opts.beforeExecuteScript) await opts.beforeExecuteScript();
        return [
          {
            result: {
              url: opts.clipPageResult?.url ?? 'https://example.com/article',
              title: opts.clipPageResult?.title ?? 'Bài viết mẫu',
              selectedHtml: '',
              selectedText: '',
              contentHtml: opts.clipPageResult?.contentHtml ?? '<p>Nội dung chuẩn</p>',
              textFallback: opts.clipPageResult?.textFallback ?? 'Nội dung chuẩn',
            },
          },
        ];
      },
    },
  });

  await import('../src/popup.ts');

  return {
    root,
    idMap,
    storageData,
    clipNoteCalls,
    quickCaptureTodoCalls,
    copiedTexts,
    openedTabs,
  };
}

afterEach(async () => {
  for (const r of mountedRoots.splice(0)) {
    r.replaceChildren();
  }
  await settle();
  vi.doUnmock('../src/api.ts');
  vi.doUnmock('../src/recent-meetings.ts');
  vi.doUnmock('../src/page-capture.ts');
  vi.unstubAllGlobals();
});

describe('popup Quick Capture & Clipper hardening (#11467)', () => {
  it('rejects invisible-only titles with captureTitleRequired and sanitizes/normalizes NFC titles before save', async () => {
    const ui = await mountPopup({
      scopes: ['notes'],
      features: { meetings: false, notes: true, agenda: false },
    });

    await waitForUi(() => {
      expect(ui.idMap.get('capture-title')).toBeDefined();
    });

    // Invisible/BiDi/control/lone-surrogate-only title must fail validation without network write.
    ui.idMap.get('capture-title')!.setValue('  \u200B\u200C\u200D\uFEFF\u202E\u0007\uD800\u2800\u3164  ');
    ui.idMap.get('capture-save')!.click();
    await waitForUi(() => {
      expect(ui.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.captureTitleRequired);
    });
    expect(ui.clipNoteCalls).toHaveLength(0);

    // NFD Vietnamese title with stray BiDi/control chars is normalized to NFC and stripped before clipNote.
    const nfdDirty = `Ho\u0323p\u202E \u0007tua\u0302\u0300n\u200B\r\nquy\u0301`;
    ui.idMap.get('capture-title')!.setValue(nfdDirty);
    ui.idMap.get('capture-save')!.click();
    await waitForUi(() => {
      expect(ui.clipNoteCalls).toHaveLength(1);
    });
    expect(ui.clipNoteCalls[0]).toMatchObject({
      title: 'Họp tuần quý'.normalize('NFC'),
    });
    expect(ui.idMap.get('capture-title')?.value).toBe('');
  });

  it('validates dueOn as a real Gregorian YYYY-MM-DD date in saveQuickCapture, rejecting invalid dates with notice while keeping draft intact', async () => {
    const ui = await mountPopup({
      scopes: ['notes'],
      features: { meetings: false, notes: true, agenda: false },
    });

    await waitForUi(() => {
      expect(ui.idMap.get('mode-todo')).toBeDefined();
    });

    ui.idMap.get('mode-todo')!.click();
    await waitForUi(() => {
      expect(ui.idMap.get('capture-due')).toBeDefined();
    });
    expect(ui.idMap.get('capture-due')?.attributes.min).toBe('0001-01-01');
    expect(ui.idMap.get('capture-due')?.attributes.max).toBe('9999-12-31');

    // Invalid calendar dates (5-digit year typo, non-leap Feb 29, Apr 31, malformed) must be rejected with a visible notice and keep draft intact.
    const invalidDates = [
      '20261-12-25',
      '2026-02-29',
      '2026-04-31',
      '2026-13-01',
      '0000-01-01',
      'not-a-date',
      '2026-12-25T09:00:00Z',
    ];
    for (let i = 0; i < invalidDates.length; i += 1) {
      const badDate = invalidDates[i]!;
      const draftTitle = `Việc invalid ${i}`;
      ui.idMap.get('capture-title')!.setValue(draftTitle);
      ui.idMap.get('capture-due')!.setValue(badDate);
      ui.idMap.get('capture-save')!.click();
      await waitForUi(() => {
        expect(ui.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.blockers.invalid);
        expect(ui.idMap.get('capture-save')?.disabled).toBe(false);
      });
      expect(ui.quickCaptureTodoCalls).toHaveLength(0);
      expect(ui.idMap.get('capture-title')?.value).toBe(draftTitle);
      expect(ui.idMap.get('capture-due')?.value).toBe(badDate);
    }

    // Blank dueOn saves normally with dueOn omitted.
    ui.idMap.get('capture-title')!.setValue('Việc không hạn');
    ui.idMap.get('capture-due')!.setValue('   ');
    ui.idMap.get('capture-save')!.click();
    await waitForUi(() => {
      expect(ui.quickCaptureTodoCalls).toHaveLength(1);
      expect(ui.idMap.get('capture-save')?.disabled).toBe(false);
      expect(ui.idMap.get('capture-title')?.value).toBe('');
    });
    expect(ui.quickCaptureTodoCalls[0]).not.toHaveProperty('dueOn');

    // Real leap-day Gregorian date passes through trimmed.
    ui.idMap.get('capture-title')!.setValue('Việc năm nhuận');
    ui.idMap.get('capture-due')!.setValue('2024-02-29');
    ui.idMap.get('capture-save')!.click();
    await waitForUi(() => {
      expect(ui.quickCaptureTodoCalls).toHaveLength(2);
      expect(ui.idMap.get('capture-save')?.disabled).toBe(false);
    });
    expect(ui.quickCaptureTodoCalls[1]).toMatchObject({
      title: 'Việc năm nhuận',
      dueOn: '2024-02-29',
    });
  });

  it('sanitizes and code-point-bounds LudyError.message in both saveQuickCapture and clipCurrentPage', async () => {
    let errorToThrow: Error = new LudyError(
      'SERVER_ERR',
      422,
      `Lỗi\r\n\u202E\u0007\u200B\uD800 máy chủ ${'🔥'.repeat(280)}`,
    );
    const ui = await mountPopup({
      scopes: ['notes'],
      features: { meetings: false, notes: true, agenda: false },
      clipNoteHandler: async () => {
        throw errorToThrow;
      },
      quickCaptureTodoHandler: async () => {
        throw errorToThrow;
      },
    });

    await waitForUi(() => {
      expect(ui.idMap.get('capture-save')).toBeDefined();
      expect(ui.idMap.get('clip-now')).toBeDefined();
    });

    // 1. saveQuickCapture (note) bounds code points without splitting surrogate pairs and strips BiDi/controls.
    ui.idMap.get('capture-title')!.setValue('Ghi chú lỗi');
    ui.idMap.get('capture-save')!.click();
    await waitForUi(() => {
      expect(ui.idMap.get('popup-notice')).toBeDefined();
    });
    const noteErr = ui.idMap.get('popup-notice')!.textContent;
    expect(noteErr.isWellFormed()).toBe(true);
    expect(noteErr).not.toMatch(DIRTY_RE);
    expect(Array.from(noteErr).length).toBeLessThanOrEqual(240);
    expect(noteErr.startsWith('Lỗi máy chủ 🔥')).toBe(true);

    // 2. Invisible-only LudyError.message falls back to captureSaveFailed in clipCurrentPage.
    errorToThrow = new LudyError('SERVER_ERR', 500, '\u202E\u200B\u0007\uFEFF   ');
    ui.idMap.get('clip-now')!.click();
    await waitForUi(() => {
      expect(ui.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.captureSaveFailed);
    });

    // 3. saveQuickCapture (todo) sanitizes BiDi/control LudyError.message.
    errorToThrow = new LudyError('VALIDATION', 400, 'Hạn\u202E không\u0007 hợp lệ\u200F');
    ui.idMap.get('mode-todo')!.click();
    await waitForUi(() => {
      expect(ui.idMap.get('capture-due')).toBeDefined();
    });
    ui.idMap.get('capture-title')!.setValue('Việc lỗi');
    ui.idMap.get('capture-save')!.click();
    await waitForUi(() => {
      expect(ui.idMap.get('popup-notice')?.textContent).toBe('Hạn không hợp lệ');
    });
  });

  it('re-verifies readActiveAccountScope before client.clipNote and client.quickCaptureTodo and fails closed on mid-op org switch', async () => {
    // Part 1: clipCurrentPage aborts fail-closed if activeOrg changes during captureActiveTab.
    let switchDuringScript = false;
    let uiRef!: Awaited<ReturnType<typeof mountPopup>>;
    uiRef = await mountPopup({
      multiOrg: true,
      scopes: ['notes'],
      features: { meetings: false, notes: true, agenda: false },
      beforeExecuteScript: () => {
        if (switchDuringScript) {
          (uiRef.storageData[STATE_KEY] as { activeOrg: string }).activeOrg = 'org2';
        }
      },
    });

    await waitForUi(() => {
      expect(uiRef.idMap.get('clip-now')).toBeDefined();
    });

    switchDuringScript = true;
    uiRef.idMap.get('clip-now')!.click();
    await settle();
    expect(uiRef.clipNoteCalls).toHaveLength(0);

    // Part 2: saveQuickCapture (todo) aborts fail-closed if storage switches org right before quickCaptureTodo.
    let storageReadsAfterClick = 0;
    let triggerSwitchOnSecondRead = false;
    let uiTodo!: Awaited<ReturnType<typeof mountPopup>>;
    uiTodo = await mountPopup({
      multiOrg: true,
      scopes: ['notes'],
      features: { meetings: false, notes: true, agenda: false },
      storageGetInterceptor: async (keys, baseGet) => {
        const list = Array.isArray(keys) ? keys : [keys];
        if (triggerSwitchOnSecondRead && list.includes(STATE_KEY)) {
          storageReadsAfterClick += 1;
          // 1st read is render()'s loadState; 2nd read is readActiveAccountScope() right before quickCaptureTodo.
          if (storageReadsAfterClick >= 2) {
            (uiTodo.storageData[STATE_KEY] as { activeOrg: string }).activeOrg = 'org2';
          }
        }
        return baseGet(keys);
      },
    });

    await waitForUi(() => {
      expect(uiTodo.idMap.get('mode-todo')).toBeDefined();
    });
    uiTodo.idMap.get('mode-todo')!.click();
    await waitForUi(() => {
      expect(uiTodo.idMap.get('capture-due')).toBeDefined();
    });

    uiTodo.idMap.get('capture-title')!.setValue('Việc bị chuyển org');
    triggerSwitchOnSecondRead = true;
    uiTodo.idMap.get('capture-save')!.click();
    await settle();
    expect(storageReadsAfterClick).toBeGreaterThanOrEqual(2);
    expect(uiTodo.quickCaptureTodoCalls).toHaveLength(0);

    // Part 3: transient storage failure during scope check fails closed on write AND shows captureSaveFailed notice.
    let failSecondScopeRead = false;
    let scopeReadCount = 0;
    const uiStorageErr = await mountPopup({
      scopes: ['notes'],
      features: { meetings: false, notes: true, agenda: false },
      storageGetInterceptor: async (keys, baseGet) => {
        const list = Array.isArray(keys) ? keys : [keys];
        if (failSecondScopeRead && list.includes(STATE_KEY)) {
          scopeReadCount += 1;
          if (scopeReadCount === 2) throw new Error('transient storage error');
        }
        return baseGet(keys);
      },
    });
    await waitForUi(() => {
      expect(uiStorageErr.idMap.get('capture-save')).toBeDefined();
    });
    uiStorageErr.idMap.get('capture-title')!.setValue('Ghi chú lỗi storage');
    failSecondScopeRead = true;
    uiStorageErr.idMap.get('capture-save')!.click();
    await waitForUi(() => {
      expect(uiStorageErr.idMap.get('popup-notice')?.textContent).toBe(VIETNAMESE.captureSaveFailed);
    });
    expect(uiStorageErr.clipNoteCalls).toHaveLength(0);
  });

  it('preserves $&/$$ replacement sequences verbatim in capture source chip and sets type="button" on capture buttons', async () => {
    const specialUrl = 'https://example.com/item?q=$&&price=$$100&ref=$1';
    const ui = await mountPopup({
      scopes: ['notes'],
      features: { meetings: false, notes: true, agenda: false },
      clipPageResult: {
        url: specialUrl,
        title: 'Trang giá đặc biệt',
        contentHtml: '<p>Chi tiết</p>',
        textFallback: 'Chi tiết',
      },
    });

    await waitForUi(() => {
      expect(ui.idMap.get('clip-fill')).toBeDefined();
    });

    // Explicit type="button" on mode toggles and capture action buttons.
    expect(ui.idMap.get('mode-note')?.attributes.type).toBe('button');
    expect(ui.idMap.get('mode-todo')?.attributes.type).toBe('button');
    expect(ui.idMap.get('clip-now')?.attributes.type).toBe('button');
    expect(ui.idMap.get('clip-fill')?.attributes.type).toBe('button');
    expect(ui.idMap.get('capture-save')?.attributes.type).toBe('button');

    // Fill from active tab containing $& and $$ in URL.
    ui.idMap.get('clip-fill')!.click();
    await waitForUi(() => {
      expect(ui.idMap.get('capture-source')).toBeDefined();
    });

    const sourceChip = ui.idMap.get('capture-source')!;
    const expectedText = VIETNAMESE.captureSourceLabel.replace('{url}', () => specialUrl);
    expect(sourceChip.textContent).toContain(expectedText);
    expect(sourceChip.textContent).not.toContain('{url}');
    expect(sourceChip.textContent).not.toMatch(DIRTY_RE);
    expect(ui.idMap.get('capture-source-clear')?.attributes.type).toBe('button');

    // Defense-in-depth: even if captureActiveTab returned BiDi/control characters in sourceUrl, popup sanitizes them.
    const dirtyUi = await mountPopup({
      scopes: ['notes'],
      features: { meetings: false, notes: true, agenda: false },
      captureActiveTabOverride: async () => ({
        ok: true,
        clip: {
          title: 'Trang dirty',
          body: 'Nội dung',
          sourceUrl: `${specialUrl}\u202E\u0007`,
        },
      }),
    });
    await waitForUi(() => {
      expect(dirtyUi.idMap.get('clip-fill')).toBeDefined();
    });
    dirtyUi.idMap.get('clip-fill')!.click();
    await waitForUi(() => {
      expect(dirtyUi.idMap.get('capture-source')).toBeDefined();
    });
    const dirtyChip = dirtyUi.idMap.get('capture-source')!;
    expect(dirtyChip.textContent).toContain(expectedText);
    expect(dirtyChip.textContent).not.toMatch(DIRTY_RE);
  });
});

describe('popup Agenda Prep card hardening (#11467)', () => {
  it('filters invisible-only actions/decisions before slicing to 3 and omits due chips for invalid dates', async () => {
    const ui = await mountPopup({
      scopes: ['meetings', 'agenda'],
      features: { meetings: true, notes: false, agenda: true },
      agendaNextOverride: async () => ({
        enabled: true,
        events: [
          {
            id: AGENDA_1,
            title: 'Họp giao ban',
            startsAt: '2026-12-22T03:00:00.000Z',
            endsAt: '2026-12-22T03:30:00.000Z',
            joinHost: 'meet.google.com',
          },
        ],
      }),
      agendaPrepOverride: async () => ({
        enabled: true,
        items: [
          {
            agendaId: AGENDA_1,
            previousMeetingId: PREV_1,
            previousMeetingTitle: 'Họp tuần trước',
            previousMeetingDate: '2026-12-15T03:00:00.000Z',
            openActions: [
              { title: '   \u200B\u202E  ', dueDate: '2026-12-25' },
              { title: '\uFEFF\u0007', dueDate: '2026-12-26' },
              { title: 'Việc hợp lệ 1', dueDate: '2026-02-30' },
              { title: 'Việc hợp lệ 2', dueDate: '\u202E\u0007' },
              { title: 'Việc hợp lệ 3', dueDate: '2026-12-25' },
              { title: 'Việc thứ 4 bị cắt', dueDate: '2026-12-28' },
            ],
            decisions: [
              '\u200B\u202E',
              '   ',
              'Quyết định 1',
              'Quyết định 2',
              'Quyết định 3',
              'Quyết định 4 bị cắt',
            ],
          },
        ],
      }),
    });

    await waitForUi(() => {
      expect(findByClass(ui.root, 'agenda-prep')).toHaveLength(1);
    });

    expect(findByClass(ui.root, 'agenda-prep-text').map((n) => n.textContent)).toEqual([
      'Việc hợp lệ 1',
      'Việc hợp lệ 2',
      'Việc hợp lệ 3',
      'Quyết định 1',
      'Quyết định 2',
      'Quyết định 3',
    ]);
    expect(findByClass(ui.root, 'agenda-prep-counts')[0]?.textContent).toBe('3 việc · 3 quyết định');

    // Only the 1 valid due date renders a due chip; invalid Gregorian and invisible-only dates render no empty chip.
    const dueChips = findByClass(ui.root, 'agenda-prep-due');
    expect(dueChips).toHaveLength(1);
    expect(dueChips[0]?.textContent).toBe(VIETNAMESE.agendaPrepDue.replace('{date}', '25/12'));
    expect(findByClass(ui.root, 'agenda-prep-due-group')).toHaveLength(1);
  });

  it('caps collapsedPrepIds at 64 entries with oldest eviction across re-renders', async () => {
    const count = 65;
    const events = Array.from({ length: count }, (_, i) => ({
      id: makeUuid(i + 1),
      title: `Họp ${i + 1}`,
      startsAt: '2026-12-22T03:00:00.000Z',
      endsAt: '2026-12-22T03:30:00.000Z',
      joinHost: 'meet.google.com',
    }));
    const prepItems = Array.from({ length: count }, (_, i) => ({
      agendaId: makeUuid(i + 1),
      previousMeetingId: PREV_1,
      previousMeetingTitle: `Buổi trước ${i + 1}`,
      previousMeetingDate: '2026-12-15T03:00:00.000Z',
      decisions: [`Quyết định ${i + 1}`],
      openActions: [],
    }));

    const ui = await mountPopup({
      scopes: ['meetings', 'notes', 'agenda'],
      features: { meetings: true, notes: true, agenda: true },
      agendaNextOverride: async () => ({ enabled: true, events }),
      agendaPrepOverride: async () => ({ enabled: true, items: prepItems }),
    });

    await waitForUi(() => {
      expect(findByClass(ui.root, 'agenda-prep')).toHaveLength(count);
    });

    // Collapse all 65 prep cards in order 0..64: entry 0 must be evicted when entry 64 is added.
    const initialCards = findByClass(ui.root, 'agenda-prep');
    for (const card of initialCards) {
      card.toggleOpen(false);
    }

    // Trigger a same-scope re-render (switching capture mode invokes render()).
    ui.idMap.get('mode-todo')!.click();
    await waitForUi(() => {
      const nextCards = findByClass(ui.root, 'agenda-prep');
      expect(nextCards).toHaveLength(count);
      expect(nextCards[0]).not.toBe(initialCards[0]);
    });

    const rerenderedCards = findByClass(ui.root, 'agenda-prep');
    // Oldest collapsed card (index 0) was evicted -> re-opens by default.
    expect(rerenderedCards[0]?.open).toBe(true);
    // Remaining 64 most recently collapsed cards stay collapsed.
    for (let i = 1; i < count; i += 1) {
      expect(rerenderedCards[i]?.open).toBe(false);
    }
  });

  it('guards copyPrepBrief against missing clipboard API and catches sync/async chrome.tabs.create errors', async () => {
    let tabCreateMode: 'syncThrow' | 'reject' = 'syncThrow';
    const ui = await mountPopup({
      scopes: ['meetings', 'agenda'],
      features: { meetings: true, notes: false, agenda: true },
      clipboardMode: 'missing',
      tabsCreate: () => {
        if (tabCreateMode === 'syncThrow') throw new Error('tabs.create sync throw');
        return Promise.reject(new Error('tabs.create rejected'));
      },
      agendaNextOverride: async () => ({
        enabled: true,
        events: [
          {
            id: AGENDA_2,
            title: 'Họp tuần',
            startsAt: '2026-12-22T03:00:00.000Z',
            endsAt: '2026-12-22T03:30:00.000Z',
            joinHost: 'meet.google.com',
          },
        ],
      }),
      agendaPrepOverride: async () => ({
        enabled: true,
        items: [
          {
            agendaId: AGENDA_2,
            previousMeetingId: PREV_2,
            previousMeetingTitle: 'Buổi trước',
            previousMeetingDate: '2026-12-15T03:00:00.000Z',
            decisions: ['Chốt phạm vi'],
            openActions: [],
          },
        ],
      }),
    });

    await waitForUi(() => {
      expect(findByClass(ui.root, 'agenda-prep-copy')).toHaveLength(1);
      expect(findByClass(ui.root, 'agenda-prep-open')).toHaveLength(1);
    });

    const copyBtn = findByClass(ui.root, 'agenda-prep-copy')[0]!;
    const copyStatus = findByClass(ui.root, 'agenda-prep-copy-status')[0]!;
    copyBtn.click();
    await waitForUi(() => {
      expect(copyStatus.hidden).toBe(false);
      expect(copyStatus.textContent).toBe(VIETNAMESE.agendaPrepCopyFailed);
      expect(copyStatus.className).toContain('is-error');
    });

    const openBtn = findByClass(ui.root, 'agenda-prep-open')[0]!;
    expect(() => openBtn.click()).not.toThrow();
    tabCreateMode = 'reject';
    expect(() => openBtn.click()).not.toThrow();
    await settle();
    expect(ui.openedTabs).toHaveLength(2);
  });
});

describe('popup Recent Meetings hardening (#11467)', () => {
  it('clamps huge durations via formatSafeClock, guards prototype/unknown status keys, and catches sync/async tab-open errors', async () => {
    let tabCreateMode: 'syncThrow' | 'reject' | 'void' = 'syncThrow';
    const now = Date.parse('2026-12-22T03:00:00.000Z');
    const ui = await mountPopup({
      scopes: ['meetings'],
      features: { meetings: true, notes: false, agenda: false },
      tabsCreate: () => {
        if (tabCreateMode === 'syncThrow') throw new Error('sync tab error');
        if (tabCreateMode === 'reject') return Promise.reject(new Error('async tab error'));
        return undefined;
      },
      recentMeetingsOverride: async () =>
        [
          {
            meetingId: MEETING_1,
            title: 'Họp siêu dài',
            recordedAtMs: 0,
            lengthSeconds: 1_000_000,
            status: 'completed',
          },
          {
            meetingId: MEETING_2,
            title: 'Họp MAX_SAFE_INTEGER',
            recordedAtMs: 0,
            lengthSeconds: Number.MAX_SAFE_INTEGER,
            status: 'toString' as unknown as RecentMeetingEntry['status'],
          },
          {
            meetingId: MEETING_3,
            title: 'Họp overflow 1e308',
            recordedAtMs: 0,
            lengthSeconds: 1e308,
            status: '__proto__' as unknown as RecentMeetingEntry['status'],
          },
          {
            meetingId: MEETING_4,
            title: 'Họp constructor',
            recordedAtMs: now,
            lengthSeconds: 90,
            status: 'constructor' as unknown as RecentMeetingEntry['status'],
          },
          {
            meetingId: MEETING_5,
            title: 'Họp status lạ',
            recordedAtMs: 0,
            lengthSeconds: -10,
            status: 'evil status' as unknown as RecentMeetingEntry['status'],
          },
        ] as RecentMeetingEntry[],
    });

    await waitForUi(() => {
      expect(findByClass(ui.root, 'recent-item')).toHaveLength(5);
    });

    const items = findByClass(ui.root, 'recent-item');
    // Huge finite durations clamp cleanly to 24:00:00 via formatSafeClock.
    expect(items[0]?.textContent).toContain('24:00:00');
    expect(items[1]?.textContent).toContain('24:00:00');
    // Overflow (1e308 * 1000 === Infinity) and negative durations omit duration text (no Infinity/NaN).
    const meta3 = findByClass(items[2]!, 'recent-meta')[0]!;
    expect(meta3.children).toHaveLength(1);
    const meta5 = findByClass(items[4]!, 'recent-meta')[0]!;
    expect(meta5.children).toHaveLength(1);
    expect(ui.root.textContent).not.toContain('Infinity');
    expect(ui.root.textContent).not.toContain('NaN');

    // Prototype/unknown statuses fall back to uploaded class and label.
    const pills = findByClass(ui.root, 'recent-pill');
    expect(pills[0]?.className).toBe('recent-pill recent-pill--completed');
    expect(pills[0]?.textContent).toBe(VIETNAMESE.recentStatus.completed);
    for (const idx of [1, 2, 3, 4]) {
      expect(pills[idx]?.className).toBe('recent-pill recent-pill--uploaded');
      expect(pills[idx]?.textContent).toBe(VIETNAMESE.recentStatus.uploaded);
    }

    // Safe tab open handles synchronous throw, rejected promise, and non-Promise undefined return.
    const openBtns = findByClass(ui.root, 'recent-open');
    expect(() => openBtns[0]!.click()).not.toThrow();
    tabCreateMode = 'reject';
    expect(() => openBtns[1]!.click()).not.toThrow();
    tabCreateMode = 'void';
    expect(() => openBtns[2]!.click()).not.toThrow();
    await settle();
    expect(ui.openedTabs).toHaveLength(3);
  });

  it('serializes copyRecentLink with a synchronous in-flight lock and handles unavailable clipboard safely', async () => {
    const firstCopyDeferred = createDeferred<void>();
    let firstCopyStarted = false;
    const ui = await mountPopup({
      scopes: ['meetings'],
      features: { meetings: true, notes: false, agenda: false },
      clipboardWriteText: async () => {
        if (!firstCopyStarted) {
          firstCopyStarted = true;
          return firstCopyDeferred.promise;
        }
      },
      recentMeetingsOverride: async () => [
        {
          meetingId: MEETING_6,
          title: 'Họp chốt đơn',
          recordedAtMs: Date.parse('2026-12-22T02:00:00.000Z'),
          lengthSeconds: 120,
          status: 'completed',
        },
      ],
    });

    await waitForUi(() => {
      expect(findByClass(ui.root, 'recent-copy-link')).toHaveLength(1);
    });

    const copyBtn = findByClass(ui.root, 'recent-copy-link')[0]!;
    // Rapid double-tap while first clipboard write is still in-flight: only 1 writeText call occurs.
    copyBtn.click();
    copyBtn.click();
    await waitForUi(() => {
      expect(firstCopyStarted).toBe(true);
    });
    expect(ui.copiedTexts).toHaveLength(1);

    firstCopyDeferred.resolve();
    await waitForUi(() => {
      expect(ui.idMap.get('recent-copy-status')?.textContent).toBe(VIETNAMESE.recentLinkCopied);
    });

    // After first copy settles, subsequent click runs normally.
    copyBtn.click();
    await waitForUi(() => {
      expect(ui.copiedTexts).toHaveLength(2);
    });

    // Unavailable clipboard (non-function writeText) announces failure cleanly without throwing.
    const noClipUi = await mountPopup({
      scopes: ['meetings'],
      features: { meetings: true, notes: false, agenda: false },
      clipboardMode: 'nonFunction',
      recentMeetingsOverride: async () => [
        {
          meetingId: MEETING_6,
          title: 'Họp không clipboard',
          recordedAtMs: Date.parse('2026-12-22T02:00:00.000Z'),
          lengthSeconds: 60,
          status: 'completed',
        },
      ],
    });

    await waitForUi(() => {
      expect(findByClass(noClipUi.root, 'recent-copy-link')).toHaveLength(1);
    });

    const noClipBtn = findByClass(noClipUi.root, 'recent-copy-link')[0]!;
    noClipBtn.click();
    await waitForUi(() => {
      const status = noClipUi.idMap.get('recent-copy-status');
      expect(status?.hidden).toBe(false);
      expect(status?.textContent).toBe(VIETNAMESE.recentLinkCopyFailed);
      expect(status?.className).toContain('is-error');
    });
  });

  it('routes popup live markers through background live-note:enqueue, shows queued badge, and maps QUEUE_FULL (#12817)', async () => {
    vi.resetModules();
    const idMap = new Map<string, FakeNode>();
    const root = makeFakeNode('div', idMap);
    root.isConnected = true;
    root.setAttribute('id', 'root');
    mountedRoots.push(root);

    const docKeyListeners: Array<(ev: unknown) => void> = [];
    const sentToBg: Array<Record<string, unknown>> = [];
    let nextQueueReply: Record<string, unknown> = {
      ok: true,
      handled: true,
      status: 'queued',
      elapsedSeconds: 30,
      stamp: '[00:30]',
      text: '[Rủi ro]',
      isBookmark: false,
      savedAt: '2026-12-25T09:00:00.000Z',
      pendingCount: 2,
    };

    const storageData: Record<string, unknown> = {
      [STATE_KEY]: {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        activeOrg: 'org1',
        accounts: {
          org1: {
            orgId: 'org1',
            orgSlug: 'dos',
            orgName: 'DOS',
            token: `crx_${'a'.repeat(43)}`,
            expiresAt: '2028-01-01T00:00:00Z',
            tokenId: 'tok-1',
          },
        },
        enabled: { meetings: true },
      },
      'ludy-extension-recording': {
        meetingId: MEETING_1,
        title: 'Họp triển khai 4I',
        startedAt: Date.now() - 30_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
    };
    const sessionData: Record<string, unknown> = {};

    vi.stubGlobal('document', {
      documentElement: { lang: '' },
      activeElement: null,
      getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
      createElement: (tag: string) => makeFakeNode(tag, idMap),
      addEventListener: (event: string, cb: (ev: unknown) => void) => {
        if (event === 'keydown') docKeyListeners.push(cb);
      },
      removeEventListener: (event: string, cb: (ev: unknown) => void) => {
        if (event === 'keydown') {
          const idx = docKeyListeners.indexOf(cb);
          if (idx !== -1) docKeyListeners.splice(idx, 1);
        }
      },
    });
    vi.stubGlobal('window', {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      close: () => undefined,
    });
    vi.stubGlobal('IDBKeyRange', { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) });
    vi.stubGlobal('indexedDB', {
      databases: async () => [],
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          onversionchange: null,
          close: () => undefined,
          transaction: () => ({
            oncomplete: null as null | (() => void),
            onerror: null,
            onabort: null,
            error: null,
            objectStore: () => ({
              getAll: () => {
                const req = { result: [], onsuccess: null as null | (() => void), onerror: null };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const req = { result: db, onupgradeneeded: null, onsuccess: null as null | (() => void), onerror: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });
    vi.stubGlobal('navigator', {
      language: 'vi-VN',
      userAgent: 'TestBrowser',
      clipboard: { writeText: async () => undefined },
    });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/api/extension/me')) {
        return new Response(
          JSON.stringify({
            tokenId: 'tok-1',
            orgId: 'org1',
            orgSlug: 'dos',
            orgName: 'DOS',
            scopes: ['meetings'],
            expiresAt: '2028-01-01T00:00:00Z',
            features: { meetings: true, notes: false, agenda: false },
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
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        getURL: (path: string) => `chrome-extension://test/${path}`,
        getManifest: () => ({ web_accessible_resources: [] }),
        sendMessage: async (msg: Record<string, unknown>) => {
          sentToBg.push(msg);
          if (msg.type === 'live-note:queue-status') {
            return { ok: true, handled: true, pendingCount: 0, syncState: 'idle' };
          }
          if (msg.type === 'live-note:enqueue') {
            return nextQueueReply;
          }
          return { ok: true };
        },
      },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(storageData, items),
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete storageData[k];
          },
        },
        session: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in sessionData).map((k) => [k, sessionData[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(sessionData, items),
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionData[k];
          },
        },
      },
      permissions: { contains: async () => true, request: async () => true, remove: async () => true },
      tabs: { query: async () => [{ id: 10, url: 'https://meet.google.com/abc-defg-hij' }], create: async () => undefined },
    });

    await import('../src/popup.ts');
    await waitForUi(() => {
      expect(idMap.get('rec-tag-risk')).toBeDefined();
      expect(docKeyListeners.length).toBeGreaterThan(0);
    });

    // Alt+4 triggers Risk marker via live-note:enqueue and updates the queued badge.
    let prevented = false;
    docKeyListeners[0]!({
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      code: 'Digit4',
      key: '4',
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    await waitForUi(() => {
      expect(idMap.get('rec-sync-badge')?.hidden).toBe(false);
      expect(idMap.get('rec-sync-badge')?.textContent).toBe('Đang chờ gửi (2)');
    });
    expect(sentToBg.some((m) => m.type === 'live-note:enqueue' && m.text === '[Rủi ro]')).toBe(true);

    // QUEUE_FULL reply displays recQueueFull error cleanly.
    nextQueueReply = { ok: false, handled: true, code: 'QUEUE_FULL', pendingCount: 50 };
    idMap.get('rec-tag-question')!.click();
    await waitForUi(() => {
      expect(idMap.get('rec-note-status')?.textContent).toBe(VIETNAMESE.recQueueFull);
      expect(idMap.get('rec-note-status')?.className).toContain('is-error');
    });
  });
});
