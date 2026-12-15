// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for built-in Vietnamese minutes template selection & local persistence in the Chrome extension (#8979).
import { MEETING_SUMMARY_TEMPLATES } from '@ludy/kernel-contract';
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient, type Client } from '../src/api.ts';
import { startCapture, type CaptureDeps, type CaptureParams } from '../src/capture-run.ts';
import {
  BUILT_IN_SUMMARY_TEMPLATES,
  DEFAULT_SUMMARY_TEMPLATE,
  isBuiltInSummaryTemplate,
  normalizeSummaryTemplate,
  type BuiltInSummaryTemplate,
} from '../src/consent.ts';
import {
  clearLastSummaryTemplate,
  LAST_SUMMARY_TEMPLATE_KEY,
  loadLastSummaryTemplate,
  readLastSummaryTemplate,
  saveLastSummaryTemplate,
} from '../src/meeting-prefill.ts';
import { parseCaptureStart, parseStartRequest } from '../src/messages.ts';
import type { StorageArea } from '../src/state.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

function memoryStorage(initial: Record<string, unknown> = {}): StorageArea & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    async get(keys) {
      if (!keys) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, data[k]]));
    },
    async set(items) {
      Object.assign(data, items);
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
    },
  };
}

class FakeRecorder {
  static isTypeSupported = () => true;
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    queueMicrotask(() => {
      for (const listener of this.listeners.get('stop') ?? []) listener({});
    });
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
}

class FakeStream {
  tracks: Array<{ stop(): void; addEventListener?: (type: string, cb: () => void) => void }>;
  constructor(tracks: Array<{ stop(): void; addEventListener?: (type: string, cb: () => void) => void }> = [{ stop() {} }]) {
    this.tracks = tracks;
  }
  getTracks = () => this.tracks;
  getAudioTracks = () => this.tracks;
  getVideoTracks = () => [];
}

class FakeAudioContext {
  destination = {};
  createMediaStreamDestination = () => ({ stream: new FakeStream() });
  createMediaStreamSource = () => ({ connect() {} });
  close = () => Promise.resolve();
}

function memoryChunkStore(): ChunkStore {
  const metas = new Map<string, RecordingMeta>();
  return {
    put: (m) => Promise.resolve(void metas.set(m.id, m)),
    append: () => Promise.resolve(),
    list: () => Promise.resolve([...metas.values()]),
    chunks: () => Promise.resolve([]),
    remove: (id) => Promise.resolve(void metas.delete(id)),
  };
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
  textContent: string;
  attributes: Record<string, string>;
  children: Array<FakeNode | string>;
  listeners: Map<string, Array<() => void>>;
  isConnected: boolean;
  setAttribute: (k: string, v: string) => void;
  removeAttribute: (k: string) => void;
  append: (...items: Array<FakeNode | string>) => void;
  replaceChildren: (...items: Array<FakeNode | string>) => void;
  addEventListener: (event: string, cb: () => void) => void;
  after: () => void;
  remove: () => void;
  focus: () => void;
  click: () => void;
  setChecked: (next: boolean) => void;
  setValue: (next: string) => void;
  selectOption: (next: string) => void;
  textContentValue: () => string;
}

function markConnected(node: FakeNode, connected: boolean): void {
  node.isConnected = connected;
  for (const c of node.children) {
    if (typeof c !== 'string') markConnected(c, connected);
  }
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
    attributes: {},
    children: [],
    listeners: new Map(),
    isConnected: false,
    get textContent() {
      return node.textContentValue();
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
      idMap.clear();
      const visit = (n: FakeNode) => {
        if (n.id) idMap.set(n.id, n);
        for (const c of n.children) {
          if (typeof c !== 'string') visit(c);
        }
      };
      visit(node);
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
    setChecked(next) {
      node.checked = next;
      for (const cb of node.listeners.get('change') ?? []) cb();
    },
    setValue(next) {
      node.value = next;
      for (const cb of node.listeners.get('input') ?? []) cb();
    },
    selectOption(next) {
      node.value = next;
      for (const cb of node.listeners.get('change') ?? []) cb();
    },
    textContentValue() {
      return node.children.map((c) => (typeof c === 'string' ? c : c.textContentValue())).join('');
    },
  };
  return node;
}

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('extension built-in summary templates contract, strings & validation (#8979)', () => {
  it('matches MEETING_SUMMARY_TEMPLATES from @ludy/kernel-contract and provides labels in both languages', () => {
    expect([...BUILT_IN_SUMMARY_TEMPLATES]).toEqual([...MEETING_SUMMARY_TEMPLATES]);
    expect(DEFAULT_SUMMARY_TEMPLATE).toBe('general');

    for (const strings of [VIETNAMESE, ENGLISH]) {
      expect(strings.summaryTemplate.trim().length).toBeGreaterThan(0);
      expect(Object.keys(strings.summaryTemplates)).toEqual([...MEETING_SUMMARY_TEMPLATES]);
      for (const code of MEETING_SUMMARY_TEMPLATES) {
        expect(strings.summaryTemplates[code].trim().length).toBeGreaterThan(0);
      }
    }
    expect(VIETNAMESE.summaryTemplate).toBe('Mẫu biên bản');
    expect(VIETNAMESE.summaryTemplates).toEqual({
      general: 'Tóm tắt chung',
      briefing: 'Họp giao ban',
      customer: 'Họp khách hàng',
      supplier: 'Họp với nhà cung cấp',
      one_on_one: 'Họp 1:1',
    });
  });

  it('validates strictly against the 5 built-in codes and persists in chrome.storage.local', async () => {
    for (const code of MEETING_SUMMARY_TEMPLATES) {
      expect(isBuiltInSummaryTemplate(code)).toBe(true);
      expect(normalizeSummaryTemplate(code)).toBe(code);
      expect(readLastSummaryTemplate(code)).toBe(code);
    }
    for (const bad of ['custom', 'org:abc', '', '__proto__', 'constructor', null, undefined, 123, ['briefing'], {}]) {
      expect(isBuiltInSummaryTemplate(bad)).toBe(false);
      expect(normalizeSummaryTemplate(bad)).toBe('general');
      expect(readLastSummaryTemplate(bad)).toBe('general');
    }

    const area = memoryStorage();
    expect(await loadLastSummaryTemplate(area)).toBe('general');

    await saveLastSummaryTemplate(area, 'customer');
    expect(area.data[LAST_SUMMARY_TEMPLATE_KEY]).toBe('customer');
    expect(await loadLastSummaryTemplate(area)).toBe('customer');

    // Invalid stored values fall back cleanly to general.
    area.data[LAST_SUMMARY_TEMPLATE_KEY] = 'custom';
    expect(await loadLastSummaryTemplate(area)).toBe('general');

    const failingArea: StorageArea = {
      get: async () => {
        throw new Error('storage read failed');
      },
      set: async () => undefined,
      remove: async () => undefined,
    };
    expect(await loadLastSummaryTemplate(failingArea)).toBe('general');

    await clearLastSummaryTemplate(area);
    expect(await loadLastSummaryTemplate(area)).toBe('general');
  });
});

describe('extension message parsing, API client & capture-run forwarding (#8979)', () => {
  const baseRequest = {
    title: 'Họp tuần',
    consentMethod: 'in_call_chat',
    consentAgreed: true,
    keepVideo: false,
    liveNotes: false,
    streamId: 'stream-1',
  };
  const baseCommand = {
    target: 'offscreen',
    type: 'capture-start',
    address: 'https://api.ludy.vn',
    token: 'crx_test',
    orgId: 'org-1',
    uploads: 'direct',
    ...baseRequest,
  };

  it('keeps valid built-in summaryTemplate in parseStartRequest / parseCaptureStart and drops non-built-in values', () => {
    for (const code of MEETING_SUMMARY_TEMPLATES) {
      expect(parseStartRequest({ ...baseRequest, summaryTemplate: code })).toEqual({ ...baseRequest, summaryTemplate: code });
      expect(parseCaptureStart({ ...baseCommand, summaryTemplate: code })).toEqual({ ...baseCommand, summaryTemplate: code });
    }
    for (const bad of ['custom', 'org:123', '', 99, null]) {
      expect(parseStartRequest({ ...baseRequest, summaryTemplate: bad })).toEqual(baseRequest);
      expect(parseCaptureStart({ ...baseCommand, summaryTemplate: bad })).toEqual(baseCommand);
    }
  });

  it('forwards summaryTemplate in api.createMeeting and capture-run startCapture', async () => {
    const createBodies: Array<Record<string, unknown>> = [];
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (_url, init) => {
      createBodies.push((JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> }).json);
      return new Response(JSON.stringify({ json: { meetingId: 'mtg-api' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    await client.createMeeting({
      title: 'Họp giao ban',
      keepVideo: false,
      consentMethod: 'in_call_chat',
      liveNotes: false,
      summaryTemplate: 'briefing',
    });
    await client.createMeeting({
      title: 'Ép về mặc định',
      keepVideo: false,
      consentMethod: 'in_call_chat',
      liveNotes: false,
      summaryTemplate: 'custom' as unknown as BuiltInSummaryTemplate,
    });
    await client.createMeeting({
      title: 'Không truyền mẫu',
      keepVideo: false,
      consentMethod: 'in_call_chat',
      liveNotes: false,
    });

    expect(createBodies[0]?.summaryTemplate).toBe('briefing');
    expect(createBodies[1]?.summaryTemplate).toBe('general');
    expect('summaryTemplate' in createBodies[2]!).toBe(false);

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal('AudioContext', FakeAudioContext);

    const captureClientCalls: Array<Parameters<Client['createMeeting']>[0]> = [];
    const fakeClient = {
      createMeeting: vi.fn(async (input: Parameters<Client['createMeeting']>[0]) => {
        captureClientCalls.push(input);
        return { meetingId: 'mtg-cap' };
      }),
      captureHeartbeat: vi.fn(async () => ({ open: true })),
      recordingStopped: vi.fn(async () => undefined),
      uploadMedia: vi.fn(async () => ({ fileId: 'f1' })),
    };
    const deps: CaptureDeps = {
      store: memoryChunkStore(),
      client: () => fakeClient as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_700_000_000_000,
    };
    const params: CaptureParams = {
      address: 'https://api.ludy.vn',
      token: 'crx_tok',
      orgId: 'org-1',
      uploads: 'direct',
      title: 'Họp với nhà cung cấp',
      consentMethod: 'in_call_chat',
      consentAgreed: true,
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: 'supplier',
      streamId: 'stream-1',
    };
    const started = await startCapture(params, deps);
    expect(started.ok).toBe(true);
    expect(captureClientCalls[0]?.summaryTemplate).toBe('supplier');
    if (started.ok) {
      await started.running.stop();
    }
  });
});

describe('extension popup template picker & storage persistence (#8979)', () => {
  async function mountPopup(opts: { storedTemplate?: unknown; startReplyOk?: boolean }) {
    vi.resetModules();
    const storageData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        accounts: {
          org1: { orgId: 'org1', orgSlug: 'cong-ty', token: 'crx_test', expiresAt: '2027-01-01T00:00:00Z', tokenId: 'tok-1' },
        },
        activeOrg: 'org1',
        enabled: { meetings: true },
      },
      ...(opts.storedTemplate !== undefined ? { [LAST_SUMMARY_TEMPLATE_KEY]: opts.storedTemplate } : {}),
    };
    const sentMessages: unknown[] = [];
    const idMap = new Map<string, FakeNode>();
    const root = makeFakeNode('div', idMap);
    root.isConnected = true;
    root.setAttribute('id', 'root');

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
      createElement: (tag: string) => makeFakeNode(tag, idMap),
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
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore: () => ({
              getAll: () => {
                const req = { result: [] as unknown[], onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const req = { result: db, onupgradeneeded: null, onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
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
      if (url.endsWith('/api/extension/me')) {
        return new Response(
          JSON.stringify({
            tokenId: 'tok-1',
            orgId: 'org1',
            scopes: ['meetings'],
            expiresAt: '2027-01-01T00:00:00Z',
            features: { meetings: true, agenda: false, notes: false },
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
        sendMessage: async (msg: unknown) => {
          sentMessages.push(msg);
          if (opts.startReplyOk === false) return { ok: false, reason: 'setup' };
          return { ok: true, meetingId: 'mtg-started', startedAt: Date.now(), micMissing: false };
        },
      },
      tabCapture: { getMediaStreamId: async () => 'stream-1' },
      identity: { getRedirectURL: () => 'https://test.chromiumapp.org/connect', launchWebAuthFlow: async () => '' },
      action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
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
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      },
      permissions: { contains: async () => true, request: async () => true, remove: async () => true },
      tabs: { query: async () => [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Họp tuần - Google Meet' }], create: async () => undefined },
    });

    await import('../src/popup.ts');
    return {
      storageData,
      sentMessages,
      getById: (id: string) => idMap.get(id),
      cleanup: async () => {
        await settle();
        vi.unstubAllGlobals();
      },
    };
  }

  it('renders only the 5 built-in options, restores remembered value, forwards on start, and saves on success', async () => {
    const ui = await mountPopup({ storedTemplate: 'customer' });
    try {
      await vi.waitFor(() => {
        expect(ui.getById('summary-template')).toBeDefined();
      });

      const select = ui.getById('summary-template')!;
      const optionValues = select.children.map((c) => (typeof c === 'string' ? '' : c.attributes.value));
      const optionLabels = select.children.map((c) => (typeof c === 'string' ? '' : c.textContentValue()));
      expect(optionValues).toEqual([...MEETING_SUMMARY_TEMPLATES]);
      expect(optionLabels).toEqual(['Tóm tắt chung', 'Họp giao ban', 'Họp khách hàng', 'Họp với nhà cung cấp', 'Họp 1:1']);
      expect(optionValues).not.toContain('custom');
      expect(select.children.some((c) => typeof c !== 'string' && c.attributes.value === 'customer' && (c as unknown as { selected?: boolean }).selected === true)).toBe(true);

      select.selectOption('one_on_one');
      ui.getById('method')!.selectOption('in_call_chat');
      ui.getById('agreed')!.setChecked(true);
      ui.getById('start')!.click();

      await vi.waitFor(() => {
        expect(ui.sentMessages.length).toBe(1);
      });
      expect(ui.sentMessages[0]).toMatchObject({
        type: 'start',
        summaryTemplate: 'one_on_one',
      });
      await vi.waitFor(() => {
        expect(ui.storageData[LAST_SUMMARY_TEMPLATE_KEY]).toBe('one_on_one');
      });
    } finally {
      await ui.cleanup();
    }
  });

  it('falls back to general when stored value is custom/invalid and does not persist failed start', async () => {
    const ui = await mountPopup({ storedTemplate: 'custom', startReplyOk: false });
    try {
      await vi.waitFor(() => {
        expect(ui.getById('summary-template')).toBeDefined();
      });

      const select = ui.getById('summary-template')!;
      expect(select.children.some((c) => typeof c !== 'string' && c.attributes.value === 'general' && (c as unknown as { selected?: boolean }).selected === true)).toBe(true);

      select.selectOption('briefing');
      ui.getById('method')!.selectOption('in_call_chat');
      ui.getById('agreed')!.setChecked(true);
      ui.getById('start')!.click();

      await vi.waitFor(() => {
        expect(ui.sentMessages.length).toBe(1);
      });
      await settle();
      // Start failed -> previous invalid storage value is not overwritten with 'briefing'.
      expect(ui.storageData[LAST_SUMMARY_TEMPLATE_KEY]).toBe('custom');
    } finally {
      await ui.cleanup();
    }
  });
});
