// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for popup resilience and Vietnamese IME typing (#9977):
// 1. IME Enter guard (isComposing / keyCode 229) on #rec-note-input.
// 2. Pending Retry/Discard concurrency lock, throwing uploadSaved recovery, and cross-org notice isolation.
// 3. Live quick-note sequence token (liveNoteOpSeq) across recording resets/switches.
// 4. Stopping/pauseBusy immediate live-note control lock and cross-org Stop/Pause notice isolation.
import { describe, expect, it, vi } from 'vitest';
import { LIVE_NOTE_QUICK_TAGS } from '../src/live-notes-session.ts';
import { pendingScopeKey, RECORDING_KEY, type RecordingState } from '../src/messages.ts';
import { VIETNAMESE } from '../src/strings.ts';

const MEETING_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEETING_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface FakeEvent {
  key: string;
  isComposing: boolean;
  keyCode: number;
  prevented: boolean;
  preventDefault: () => void;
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
  attributes: Record<string, string>;
  parent: FakeNode | null;
  children: Array<FakeNode | string>;
  listeners: Map<string, Array<(event?: FakeEvent) => void>>;
  isConnected: boolean;
  textContent: string;
  setAttribute: (k: string, v: string) => void;
  removeAttribute: (k: string) => void;
  append: (...items: Array<FakeNode | string>) => void;
  replaceChildren: (...items: Array<FakeNode | string>) => void;
  addEventListener: (event: string, cb: (event?: FakeEvent) => void) => void;
  after: (...items: Array<FakeNode | string>) => void;
  remove: () => void;
  focus: () => void;
  setSelectionRange: (start: number, end: number) => void;
  click: () => void;
  pressKey: (key: string, opts?: { isComposing?: boolean; keyCode?: number }) => FakeEvent;
  setValue: (next: string) => void;
  selectOption: (next: string) => void;
  textContentValue: () => string;
}

function makeFakeNode(
  tag: string,
  idMap: Map<string, FakeNode>,
  focusState: { active: FakeNode | null },
): FakeNode {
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
    parent: null,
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
      let top = node;
      while (top.parent) top = top.parent;
      if (top.isConnected) rebuildIds(top, idMap);
    },
    addEventListener(event, cb) {
      const list = node.listeners.get(event) ?? [];
      list.push(cb);
      node.listeners.set(event, list);
    },
    after() {},
    remove() {
      if (!node.parent) return;
      const idx = node.parent.children.indexOf(node);
      if (idx >= 0) node.parent.children.splice(idx, 1);
      const oldParent = node.parent;
      node.parent = null;
      markConnected(node, false);
      let top = oldParent;
      while (top.parent) top = top.parent;
      if (top.isConnected) rebuildIds(top, idMap);
    },
    focus() {
      focusState.active = node;
    },
    setSelectionRange() {},
    click() {
      for (const cb of node.listeners.get('click') ?? []) cb();
    },
    pressKey(key, opts) {
      const event: FakeEvent = {
        key,
        isComposing: opts?.isComposing ?? false,
        keyCode: opts?.keyCode ?? (key === 'Enter' ? 13 : 0),
        prevented: false,
        preventDefault() {
          event.prevented = true;
        },
      };
      for (const cb of node.listeners.get('keydown') ?? []) cb(event);
      return event;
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
      return node.children
        .map((c) => (typeof c === 'string' ? c : c.textContentValue()))
        .join('');
    },
  };
  return node;
}

function markConnected(node: FakeNode, connected: boolean): void {
  node.isConnected = connected;
  for (const c of node.children) {
    if (typeof c !== 'string') markConnected(c, connected);
  }
}

function rebuildIds(root: FakeNode, idMap: Map<string, FakeNode>): void {
  idMap.clear();
  const visit = (n: FakeNode) => {
    if (n.id) idMap.set(n.id, n);
    for (const c of n.children) {
      if (typeof c !== 'string') visit(c);
    }
  };
  visit(root);
}

function findButtonsByText(root: FakeNode, label: string): FakeNode[] {
  const out: FakeNode[] = [];
  const visit = (n: FakeNode) => {
    if (n.tag === 'button' && n.textContentValue() === label) out.push(n);
    for (const c of n.children) {
      if (typeof c !== 'string') visit(c);
    }
  };
  visit(root);
  return out;
}

function findAlerts(root: FakeNode): FakeNode[] {
  const out: FakeNode[] = [];
  const visit = (n: FakeNode) => {
    if (n.attributes.role === 'alert') out.push(n);
    for (const c of n.children) {
      if (typeof c !== 'string') visit(c);
    }
  };
  visit(root);
  return out;
}

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 15));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

async function waitForUi(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 2_000, interval: 5 });
}

interface PendingRecordingFixture {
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

interface MountContext {
  pendingItems: Array<Omit<PendingRecordingFixture, 'address' | 'tokenId'>>;
  storageData: Record<string, unknown>;
}

describe('popup resilience & Vietnamese IME fixes (#9977)', () => {
  async function mountPopup(opts: {
    multiOrg?: boolean;
    recording?: RecordingState;
    pendingRecordings?: PendingRecordingFixture[];
    notesAppendHandler?: (payload: Record<string, unknown>) => Promise<Response>;
    sendMessage?: (msg: unknown, ctx: MountContext) => Promise<unknown>;
    uploadSavedMock?: (
      deps: unknown,
      client: unknown,
      uploads: unknown,
      meta: { id: string; meetingId: string },
      ctx: MountContext,
    ) => Promise<{ ok: true } | { ok: false; message: string }>;
    reportEndedMock?: (client: unknown, meta: { id: string; meetingId: string }) => Promise<void>;
  }) {
    vi.resetModules();

    const pendingItems = [...(opts.pendingRecordings ?? [])].map(({ address: _a, tokenId: _t, ...meta }) => meta);
    const removedIds: string[] = [];
    const sentMessages: unknown[] = [];

    const storageData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        accounts: {
          org1: {
            orgId: 'org1',
            orgSlug: 'cong-ty',
            orgName: 'Công ty A',
            token: 'crx_test_1',
            expiresAt: '2027-01-01T00:00:00Z',
            tokenId: 'tok-1',
          },
          ...(opts.multiOrg
            ? {
                org2: {
                  orgId: 'org2',
                  orgSlug: 'chi-nhanh',
                  orgName: 'Chi nhánh B',
                  token: 'crx_test_2',
                  expiresAt: '2027-01-01T00:00:00Z',
                  tokenId: 'tok-2',
                },
              }
            : {}),
        },
        activeOrg: 'org1',
        enabled: { meetings: true },
      },
      ...(opts.recording ? { [RECORDING_KEY]: opts.recording } : {}),
      ...(opts.pendingRecordings
        ? Object.fromEntries(
            opts.pendingRecordings.map((r) => [
              pendingScopeKey(r.meetingId),
              { orgId: r.scope, address: r.address, tokenId: r.tokenId },
            ]),
          )
        : {}),
    };
    const mountCtx: MountContext = { pendingItems, storageData };

    if (opts.uploadSavedMock || opts.reportEndedMock) {
      const uploadSavedHandler = opts.uploadSavedMock;
      vi.doMock('../src/capture-run.ts', () => ({
        uploadSaved: uploadSavedHandler
          ? (deps: unknown, client: unknown, uploads: unknown, meta: { id: string; meetingId: string }) =>
              uploadSavedHandler(deps, client, uploads, meta, mountCtx)
          : async (_deps: unknown, _client: unknown, _uploads: unknown, meta: { id: string }) => {
              const idx = pendingItems.findIndex((m) => m.id === meta.id);
              if (idx >= 0) pendingItems.splice(idx, 1);
              return { ok: true as const };
            },
        reportEnded: opts.reportEndedMock ?? (async () => undefined),
      }));
    } else {
      vi.doUnmock('../src/capture-run.ts');
    }
    const sessionData: Record<string, unknown> = {};

    const idMap = new Map<string, FakeNode>();
    const focusState: { active: FakeNode | null } = { active: null };
    const root = makeFakeNode('div', idMap, focusState);
    root.isConnected = true;
    root.setAttribute('id', 'root');

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
      createElement: (tag: string) => makeFakeNode(tag, idMap, focusState),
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
                  queueMicrotask(() => req.onsuccess?.());
                  return req;
                },
                delete: (key: unknown) => {
                  if (name === 'recordings' && typeof key === 'string') {
                    removedIds.push(key);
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
      clipboard: { writeText: async () => undefined },
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/extension/me')) {
        const auth = new Headers(init?.headers).get('authorization');
        const isSecond = auth === 'Bearer crx_test_2';
        return jsonResponse(200, {
          tokenId: isSecond ? 'tok-2' : 'tok-1',
          orgId: isSecond ? 'org2' : 'org1',
          orgSlug: isSecond ? 'chi-nhanh' : 'cong-ty',
          orgName: isSecond ? 'Chi nhánh B' : 'Công ty A',
          scopes: ['meetings'],
          expiresAt: '2027-01-01T00:00:00Z',
          features: { meetings: true, agenda: false, notes: false },
        });
      }
      if (url.endsWith('/api/config')) {
        return jsonResponse(200, { uploads: 'direct', modules: ['meetings'] });
      }
      if (url.endsWith('/api/rpc/meetings/notesAppend')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> };
        if (opts.notesAppendHandler) return opts.notesAppendHandler(parsed.json);
        return jsonResponse(200, {
          json: {
            meetingId: String(parsed.json.meetingId ?? MEETING_A),
            saved: true,
            updatedAt: '2026-12-18T18:30:00.000Z',
          },
        });
      }
      return jsonResponse(200, { json: {} });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        getURL: (path: string) => `chrome-extension://test/${path}`,
        getManifest: () => ({ web_accessible_resources: [] }),
        sendMessage: async (msg: unknown) => {
          sentMessages.push(msg);
          if (opts.sendMessage) return opts.sendMessage(msg, mountCtx);
          return { ok: true, meetingId: MEETING_B, startedAt: Date.now(), micMissing: false };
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
        session: {
          get: async (key: string) => (key in sessionData ? { [key]: sessionData[key] } : {}),
          set: async (items: Record<string, unknown>) => {
            Object.assign(sessionData, items);
          },
          remove: async (key: string) => {
            delete sessionData[key];
          },
        },
      },
      permissions: {
        contains: async () => true,
        request: async () => true,
        remove: async () => true,
      },
      tabs: {
        query: async () => [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet - Sync' }],
        create: async () => undefined,
      },
    });

    await import('../src/popup.ts');
    return {
      root,
      storageData,
      sessionData,
      pendingItems,
      removedIds,
      sentMessages,
      getById: (id: string) => idMap.get(id),
      buttonsNamed: (label: string) => findButtonsByText(root, label),
      alerts: () => findAlerts(root).map((a) => a.textContentValue()),
      cleanup: async () => {
        root.replaceChildren();
        await settle();
        vi.doUnmock('../src/capture-run.ts');
        vi.unstubAllGlobals();
      },
    };
  }

  it('ignores Enter during Vietnamese IME composition (isComposing or keyCode 229) and submits on normal Enter', async () => {
    const appendedPayloads: Array<Record<string, unknown>> = [];
    const ui = await mountPopup({
      recording: {
        meetingId: MEETING_A,
        title: 'Họp khách hàng',
        startedAt: Date.now() - 30_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
      notesAppendHandler: async (payload) => {
        appendedPayloads.push(payload);
        return jsonResponse(200, {
          json: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T18:30:00.000Z' },
        });
      },
    });
    try {
      await waitForUi(() => {
        expect(ui.getById('rec-note-input')).toBeDefined();
      });

      const noteInput = ui.getById('rec-note-input')!;
      noteInput.setValue('Chốt hợp đồng tiếng Việt');

      const composingEv = noteInput.pressKey('Enter', { isComposing: true, keyCode: 13 });
      expect(composingEv.prevented).toBe(false);
      await settle();
      expect(appendedPayloads).toHaveLength(0);
      expect(noteInput.value).toBe('Chốt hợp đồng tiếng Việt');

      const keyCode229Ev = noteInput.pressKey('Enter', { isComposing: false, keyCode: 229 });
      expect(keyCode229Ev.prevented).toBe(false);
      await settle();
      expect(appendedPayloads).toHaveLength(0);
      expect(noteInput.value).toBe('Chốt hợp đồng tiếng Việt');

      const normalEv = noteInput.pressKey('Enter', { isComposing: false, keyCode: 13 });
      expect(normalEv.prevented).toBe(true);
      await waitForUi(() => {
        expect(appendedPayloads).toHaveLength(1);
        expect(noteInput.value).toBe('');
      });
      expect(appendedPayloads[0]).toMatchObject({
        meetingId: MEETING_A,
        text: 'Chốt hợp đồng tiếng Việt',
      });
    } finally {
      await ui.cleanup();
    }
  });

  it('guards pending Retry/Discard concurrency, recovers from throwing uploadSaved, and isolates notice across org switch', async () => {
    const firstRetry = createDeferred<{ ok: true } | { ok: false; message: string }>();
    let uploadCalls = 0;
    const reportEndedCalls: string[] = [];
    const fixture: PendingRecordingFixture = {
      id: 'rec-1',
      scope: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
      meetingId: MEETING_A,
      title: 'Bản ghi chờ tải',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: Date.now() - 120_000,
      elapsedMs: 45_000,
      chunkCount: 3,
      updatedAt: Date.now() - 60_000,
    };

    // Case 1: overlapping Retry clicks and Discard during Retry run only 1 upload and block Discard.
    const ui1 = await mountPopup({
      pendingRecordings: [fixture],
      uploadSavedMock: async (_deps, _client, _uploads, meta, ctx) => {
        uploadCalls += 1;
        const result = await firstRetry.promise;
        if (result.ok) {
          const idx = ctx.pendingItems.findIndex((m) => m.id === meta.id);
          if (idx >= 0) ctx.pendingItems.splice(idx, 1);
        }
        return result;
      },
      reportEndedMock: async (_client, meta) => {
        reportEndedCalls.push(meta.id);
      },
    });
    try {
      await waitForUi(() => {
        expect(ui1.getById('pending-retry-rec-1')).toBeDefined();
        expect(ui1.getById('pending-discard-rec-1')).toBeDefined();
      });

      ui1.getById('pending-retry-rec-1')!.click();
      // Immediate second Retry click + Discard click while first Retry is still in flight.
      ui1.getById('pending-retry-rec-1')!.click();
      ui1.getById('pending-discard-rec-1')!.click();

      await waitForUi(() => {
        expect(uploadCalls).toBe(1);
        expect(ui1.getById('pending-retry-rec-1')?.disabled).toBe(true);
        expect(ui1.getById('pending-discard-rec-1')?.disabled).toBe(true);
      });

      // Clicking disabled Retry and Discard again remains blocked.
      ui1.getById('pending-retry-rec-1')!.click();
      ui1.getById('pending-discard-rec-1')!.click();
      await settle();
      expect(uploadCalls).toBe(1);
      expect(ui1.buttonsNamed(VIETNAMESE.discardConfirmAction)).toHaveLength(0);
      expect(reportEndedCalls).toEqual([]);
      expect(ui1.removedIds).toEqual([]);

      firstRetry.resolve({ ok: true });
      await waitForUi(() => {
        expect(ui1.alerts()).toContain(VIETNAMESE.uploaded);
        expect(ui1.getById('pending-retry-rec-1')).toBeUndefined();
      });
      expect(ui1.storageData[pendingScopeKey(MEETING_A)]).toBeUndefined();
    } finally {
      await ui1.cleanup();
    }

    // Case 2: throwing uploadSaved() clears retryBusyId cleanly so Retry/Discard re-enable.
    let throwCalls = 0;
    const ui2 = await mountPopup({
      pendingRecordings: [fixture],
      uploadSavedMock: async (_deps, _client, _uploads, _meta, ctx) => {
        throwCalls += 1;
        if (throwCalls === 1) throw new Error('unexpected upload failure');
        const idx = ctx.pendingItems.findIndex((m) => m.id === fixture.id);
        if (idx >= 0) ctx.pendingItems.splice(idx, 1);
        return { ok: true };
      },
    });
    try {
      await waitForUi(() => {
        expect(ui2.getById('pending-retry-rec-1')).toBeDefined();
      });
      ui2.getById('pending-retry-rec-1')!.click();
      await waitForUi(() => {
        expect(ui2.alerts()).toContain(VIETNAMESE.uploadFailed);
        expect(ui2.getById('pending-retry-rec-1')?.disabled).toBe(false);
        expect(ui2.getById('pending-discard-rec-1')?.disabled).toBe(false);
      });

      // Subsequent Retry works after busy state was cleared.
      ui2.getById('pending-retry-rec-1')!.click();
      await waitForUi(() => {
        expect(throwCalls).toBe(2);
        expect(ui2.alerts()).toContain(VIETNAMESE.uploaded);
      });
    } finally {
      await ui2.cleanup();
    }

    // Case 3: switching org mid-retry does not overwrite global notice on org2.
    const crossOrgRetry = createDeferred<{ ok: true } | { ok: false; message: string }>();
    let crossOrgStarted = false;
    const ui3 = await mountPopup({
      multiOrg: true,
      pendingRecordings: [fixture],
      uploadSavedMock: async () => {
        crossOrgStarted = true;
        return crossOrgRetry.promise;
      },
    });
    try {
      await waitForUi(() => {
        expect(ui3.getById('pending-retry-rec-1')).toBeDefined();
        expect(ui3.getById('org')).toBeDefined();
      });

      ui3.getById('pending-retry-rec-1')!.click();
      await waitForUi(() => {
        expect(crossOrgStarted).toBe(true);
      });

      ui3.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        expect(ui3.getById('pending-retry-rec-1')).toBeUndefined();
        expect(ui3.alerts()).toEqual([]);
      });

      crossOrgRetry.resolve({ ok: false, message: 'network error' });
      await settle();
      expect(ui3.alerts()).toEqual([]);
    } finally {
      await ui3.cleanup();
    }
  });

  it('prevents a stale submitAppend from recording A from clearing recording B liveNoteBusy lock', async () => {
    const appendA = createDeferred<Response>();
    const appendB = createDeferred<Response>();
    const callsByMeeting: Record<string, number> = {};

    const ui = await mountPopup({
      recording: {
        meetingId: MEETING_A,
        title: 'Cuộc họp A',
        startedAt: Date.now() - 40_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
      notesAppendHandler: async (payload) => {
        const id = String(payload.meetingId ?? '');
        callsByMeeting[id] = (callsByMeeting[id] ?? 0) + 1;
        if (id === MEETING_A) return appendA.promise;
        return appendB.promise;
      },
      sendMessage: async (msg, ctx) => {
        const req = msg as { type?: string };
        if (req.type === 'stop') {
          delete ctx.storageData[RECORDING_KEY];
          return { ok: true, uploaded: true, meetingId: MEETING_A };
        }
        if (req.type === 'start') {
          ctx.storageData[RECORDING_KEY] = {
            meetingId: MEETING_B,
            title: 'Cuộc họp B',
            startedAt: Date.now(),
            keepVideo: false,
            micMissing: false,
            orgId: 'org1',
            address: 'https://api.ludy.vn',
            tokenId: 'tok-1',
          };
          return { ok: true, meetingId: MEETING_B, startedAt: Date.now(), micMissing: false };
        }
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(ui.getById('rec-note-input')).toBeDefined();
      });

      // Start slow submitAppend on recording A.
      const inputA = ui.getById('rec-note-input')!;
      inputA.setValue('Ghi chú cũ A');
      inputA.pressKey('Enter');
      await waitForUi(() => {
        expect(callsByMeeting[MEETING_A]).toBe(1);
        expect(inputA.disabled).toBe(true);
      });

      // Stop recording A (runs resetLiveNoteState) and start recording B.
      ui.getById('stop-recording')!.click();
      await waitForUi(() => {
        expect(ui.getById('start')).toBeDefined();
      });

      ui.getById('title')!.setValue('Cuộc họp B');
      ui.getById('start')!.click();
      await waitForUi(() => {
        expect(ui.getById('rec-note-input')).toBeDefined();
        expect(ui.getById('rec-note-input')!.disabled).toBe(false);
      });

      // Start submitAppend on recording B while A's request is still in flight.
      const inputB = ui.getById('rec-note-input')!;
      const saveB = ui.getById('rec-note-save')!;
      const bookmarkB = ui.getById('rec-bookmark')!;
      inputB.setValue('Ghi chú mới B');
      inputB.pressKey('Enter');
      await waitForUi(() => {
        expect(callsByMeeting[MEETING_B]).toBe(1);
        expect(inputB.disabled).toBe(true);
        expect(saveB.disabled).toBe(true);
        expect(bookmarkB.disabled).toBe(true);
      });

      // Now resolve slow request A: it must NOT unlock B or mutate B's state/DOM.
      appendA.resolve(
        jsonResponse(200, {
          json: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T18:30:01.000Z' },
        }),
      );
      await settle();

      expect(inputB.disabled).toBe(true);
      expect(saveB.disabled).toBe(true);
      expect(bookmarkB.disabled).toBe(true);
      expect(inputB.value).toBe('Ghi chú mới B');
      expect(ui.getById('rec-notes-list')?.textContentValue() ?? '').not.toContain('Ghi chú cũ A');

      // Attempting another submit on B while B is still locked must be ignored.
      bookmarkB.click();
      await settle();
      expect(callsByMeeting[MEETING_B]).toBe(1);

      // Resolving B unlocks B cleanly and renders B's note.
      appendB.resolve(
        jsonResponse(200, {
          json: { meetingId: MEETING_B, saved: true, updatedAt: '2026-12-18T18:30:05.000Z' },
        }),
      );
      await waitForUi(() => {
        expect(inputB.disabled).toBe(false);
        expect(inputB.value).toBe('');
      });
      expect(ui.getById('rec-notes-list')?.textContentValue()).toContain('Ghi chú mới B');
      expect(ui.getById('rec-notes-list')?.textContentValue()).not.toContain('Ghi chú cũ A');
    } finally {
      await ui.cleanup();
    }
  });

  it('immediately disables live-note controls on Pause/Stop and isolates Stop/Pause notice across org switches', async () => {
    // Part 1: Pause and Stop immediately disable live-note input, save, bookmark, and quick-tag chips.
    const pauseDeferred = createDeferred<unknown>();
    const stopDeferred = createDeferred<unknown>();
    const ui1 = await mountPopup({
      recording: {
        meetingId: MEETING_A,
        title: 'Họp nội bộ',
        startedAt: Date.now() - 20_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'pause') return pauseDeferred.promise;
        if (req.type === 'stop') return stopDeferred.promise;
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(ui1.getById('rec-note-input')).toBeDefined();
        expect(ui1.getById('pause-recording')).toBeDefined();
        expect(ui1.getById('stop-recording')).toBeDefined();
      });

      const assertLiveNoteControlsDisabled = (expected: boolean) => {
        expect(ui1.getById('rec-note-input')?.disabled).toBe(expected);
        expect(ui1.getById('rec-note-save')?.disabled).toBe(expected);
        expect(ui1.getById('rec-bookmark')?.disabled).toBe(expected);
        for (const tag of LIVE_NOTE_QUICK_TAGS) {
          expect(ui1.getById(tag.elementId)?.disabled).toBe(expected);
        }
      };

      assertLiveNoteControlsDisabled(false);

      // Pause disables immediately (synchronously).
      ui1.getById('pause-recording')!.click();
      assertLiveNoteControlsDisabled(true);

      ui1.storageData[RECORDING_KEY] = {
        ...(ui1.storageData[RECORDING_KEY] as RecordingState),
        paused: true,
        elapsedMs: 20_000,
      };
      pauseDeferred.resolve({ ok: true, paused: true, elapsedMs: 20_000 });
      await waitForUi(() => {
        expect(ui1.getById('pause-recording')?.disabled).toBe(false);
        expect(ui1.getById('rec-note-input')?.disabled).toBe(false);
      });

      // Stop disables immediately (synchronously).
      ui1.getById('stop-recording')!.click();
      assertLiveNoteControlsDisabled(true);

      delete ui1.storageData[RECORDING_KEY];
      stopDeferred.resolve({ ok: true, uploaded: true, meetingId: MEETING_A });
      await waitForUi(() => {
        expect(ui1.alerts()).toContain(VIETNAMESE.uploaded);
      });
    } finally {
      await ui1.cleanup();
    }

    // Part 2: Org switch during Pause sendMessage does not pollute org2's notice.
    const crossOrgPause = createDeferred<unknown>();
    let pauseDispatched = false;
    const ui2 = await mountPopup({
      multiOrg: true,
      recording: {
        meetingId: MEETING_A,
        title: 'Họp tổ chức 1',
        startedAt: Date.now() - 20_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'pause') {
          pauseDispatched = true;
          return crossOrgPause.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(ui2.getById('pause-recording')).toBeDefined();
        expect(ui2.getById('org')).toBeDefined();
      });

      ui2.getById('pause-recording')!.click();
      await waitForUi(() => {
        expect(pauseDispatched).toBe(true);
      });

      ui2.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        expect(ui2.root.textContentValue()).toContain(VIETNAMESE.recordingOtherOrg);
        expect(ui2.alerts()).toEqual([]);
      });

      crossOrgPause.resolve({ ok: false, reason: 'error' });
      await settle();
      expect(ui2.alerts()).toEqual([]);
    } finally {
      await ui2.cleanup();
    }

    // Part 3: Org switch during Stop sendMessage does not pollute org2's notice.
    const crossOrgStop = createDeferred<unknown>();
    let stopDispatched = false;
    const ui3 = await mountPopup({
      multiOrg: true,
      recording: {
        meetingId: MEETING_A,
        title: 'Họp tổ chức 1',
        startedAt: Date.now() - 20_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'stop') {
          stopDispatched = true;
          return crossOrgStop.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(ui3.getById('stop-recording')).toBeDefined();
        expect(ui3.getById('org')).toBeDefined();
      });

      ui3.getById('stop-recording')!.click();
      await waitForUi(() => {
        expect(stopDispatched).toBe(true);
      });

      ui3.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        expect(ui3.root.textContentValue()).toContain(VIETNAMESE.recordingOtherOrg);
        expect(ui3.alerts()).toEqual([]);
      });

      delete ui3.storageData[RECORDING_KEY];
      crossOrgStop.resolve({ ok: false, reason: 'error' });
      await settle();
      expect(ui3.alerts()).toEqual([]);
    } finally {
      await ui3.cleanup();
    }
  });
});
