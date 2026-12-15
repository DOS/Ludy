// SPDX-License-Identifier: AGPL-3.0-only
// Popup rendering tests for the Extension "Sắp họp" Pre-Meeting Prep Card (#8914):
// lazy fetch when agenda scope + upcoming events exist, safe DOM rendering (no innerHTML), and 1-click Ludy deep link.
import { describe, expect, it, vi } from 'vitest';

const AGENDA_ID = '11111111-1111-4111-8111-111111111111';
const PREV_MEETING_ID = '22222222-2222-4222-8222-222222222222';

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
  setAttribute(k: string, v: string): void;
  removeAttribute(k: string): void;
  append(...items: Array<FakeNode | string>): void;
  replaceChildren(...items: Array<FakeNode | string>): void;
  addEventListener(event: string, cb: () => void): void;
  after(...items: Array<FakeNode | string>): void;
  remove(): void;
  focus(): void;
  click(): void;
  textContent: string;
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
      for (const item of items) node.children.push(item);
    },
    replaceChildren(...items) {
      node.children = [];
      for (const item of items) node.children.push(item);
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

async function mountPopup(opts: {
  agendaNextEvents: unknown[];
  agendaPrepItems?: unknown[];
}) {
  vi.resetModules();
  const idMap = new Map<string, FakeNode>();
  const root = makeFakeNode('div', idMap);
  root.isConnected = true;
  root.setAttribute('id', 'root');

  const openedTabs: string[] = [];
  const fetchedPaths: string[] = [];
  const storageData: Record<string, unknown> = {
    'ludy-extension-state': {
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      accounts: {
        org1: {
          orgId: 'org1',
          orgSlug: 'dos',
          orgName: 'DOS',
          token: `crx_${'b'.repeat(43)}`,
          expiresAt: '2028-01-01T00:00:00Z',
          tokenId: 'tok-1',
        },
      },
      activeOrg: 'org1',
      enabled: { meetings: true },
    },
  };

  vi.stubGlobal('document', {
    documentElement: { lang: '' },
    activeElement: null,
    getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
    createElement: (tag: string) => makeFakeNode(tag, idMap),
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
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
        close: () => undefined,
        onversionchange: null as null | (() => void),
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
  vi.stubGlobal('fetch', async (url: string) => {
    fetchedPaths.push(new URL(url).pathname);
    if (url.endsWith('/api/extension/me')) {
      return new Response(
        JSON.stringify({
          tokenId: 'tok-1',
          orgId: 'org1',
          scopes: ['meetings', 'agenda'],
          expiresAt: '2028-01-01T00:00:00Z',
          features: { meetings: true, agenda: true, notes: false },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/config')) {
      return new Response(JSON.stringify({ uploads: 'direct', modules: ['meetings'] }), { status: 200 });
    }
    if (url.endsWith('/api/rpc/meetings/agenda/next')) {
      return new Response(
        JSON.stringify({
          json: {
            enabled: true,
            events: opts.agendaNextEvents,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/rpc/meetings/agenda/prep')) {
      return new Response(
        JSON.stringify({
          json: {
            enabled: true,
            items: opts.agendaPrepItems ?? [],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('chrome', {
    i18n: { getUILanguage: () => 'vi' },
    runtime: {
      getURL: (path: string) => `chrome-extension://test/${path}`,
      getManifest: () => ({ web_accessible_resources: [] }),
      sendMessage: async () => ({ ok: true }),
    },
    tabCapture: { getMediaStreamId: async () => 'stream-1' },
    identity: { getRedirectURL: () => 'https://test.chromiumapp.org/connect', launchWebAuthFlow: async () => '' },
    action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
    permissions: { contains: async () => true, request: async () => true, remove: async () => true },
    tabs: {
      query: async () => [],
      create: async ({ url }: { url: string }) => {
        openedTabs.push(url);
      },
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(storageData, items);
        },
        remove: async (key: string) => {
          delete storageData[key];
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
  await vi.waitFor(
    () => {
      expect(root.children.length).toBeGreaterThan(0);
    },
    { timeout: 3_000, interval: 5 },
  );
  return { root, openedTabs, fetchedPaths };
}

describe('extension popup Sắp họp Pre-Meeting Prep Card (#8914)', () => {
  it('lazily fetches agendaPrep, renders safe prep card under matching event, and opens validated Ludy URL', async () => {
    try {
      const { root, openedTabs, fetchedPaths } = await mountPopup({
        agendaNextEvents: [
          {
            id: AGENDA_ID,
            title: 'Họp giao ban',
            startsAt: '2026-12-15T03:00:00.000Z',
            endsAt: '2026-12-15T03:30:00.000Z',
            joinHost: 'meet.google.com',
          },
        ],
        agendaPrepItems: [
          {
            agendaId: AGENDA_ID,
            previousMeetingId: PREV_MEETING_ID,
            previousMeetingTitle: 'Họp giao ban tuần trước',
            previousMeetingDate: '2026-12-08T03:00:00.000Z',
            decisions: ['<script>alert(1)</script> Chốt báo giá'],
            openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-12-20' }],
          },
        ],
      });

      expect(fetchedPaths).toContain('/api/rpc/meetings/agenda/next');
      expect(fetchedPaths).toContain('/api/rpc/meetings/agenda/prep');

      const allNodes = walkNodes(root);
      const prepDetails = allNodes.find((n) => n.tag === 'details' && n.className === 'agenda-prep');
      expect(prepDetails).toBeDefined();
      expect(prepDetails?.open).toBe(true);
      const text = prepDetails?.textContent ?? '';
      expect(text).toContain('Chuẩn bị họp');
      expect(text).toContain('Họp giao ban tuần trước');
      expect(text).toContain('Việc còn dở');
      expect(text).toContain('Gửi hợp đồng');
      expect(text).toContain('Hạn 20/12');
      expect(text).toContain('Quyết định buổi trước');
      expect(text).toContain('<script>alert(1)</script> Chốt báo giá');
      expect(allNodes.some((n) => n.tag === 'script')).toBe(false);

      const openBtn = allNodes.find((n) => n.className.includes('agenda-prep-open'));
      expect(openBtn).toBeDefined();
      expect(openBtn?.textContent).toBe('Mở trên Ludy');
      openBtn?.click();
      await vi.waitFor(() => {
        expect(openedTabs).toEqual([`https://app.ludy.vn/dos/meetings/${PREV_MEETING_ID}`]);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('skips fetching agendaPrep lazily when there are no upcoming events', async () => {
    try {
      const { fetchedPaths } = await mountPopup({ agendaNextEvents: [] });
      expect(fetchedPaths).toContain('/api/rpc/meetings/agenda/next');
      expect(fetchedPaths).not.toContain('/api/rpc/meetings/agenda/prep');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
