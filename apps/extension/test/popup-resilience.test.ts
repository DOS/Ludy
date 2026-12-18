// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for popup resilience, Vietnamese IME typing (#9977), and cache/concurrency fixes (#10009):
// 1. IME Enter guard (isComposing / keyCode 229) on #rec-note-input.
// 2. Pending Retry/Discard concurrency lock, throwing uploadSaved recovery, and cross-org notice isolation.
// 3. Live quick-note sequence token (liveNoteOpSeq) across recording resets/switches.
// 4. Stopping/pauseBusy immediate live-note control lock and cross-org Stop/Pause notice isolation.
// 5. Transient failure recovery on agendaNext, agendaPrep, and linkTargets without permanent cache poisoning.
// 6. Recent-status and legacy-pending checks retry transient 'unknown' while caching definitive 'not_found'/'not_owned'.
// 7. In-flight locks on #sign-in, #meetings-on (turnOn), #enable-auto-detect, and #meetings-off (turnOff).
// 8. dismissLost badge protection when RECORDING_KEY is active and serialized org-switch/sign-out without account resurrection.
import { describe, expect, it, vi } from 'vitest';
import { LIVE_NOTE_QUICK_TAGS } from '../src/live-notes-session.ts';
import { LOST_KEY, pendingScopeKey, RECORDING_KEY, type LostState, type RecordingState } from '../src/messages.ts';
import {
  RECENT_MEETINGS_KEY,
  recentMeetingsAccountKey,
  type RecentMeetingEntry,
} from '../src/recent-meetings.ts';
import { PENDING_KEY, type PendingSignIn } from '../src/signin.ts';
import { VIETNAMESE } from '../src/strings.ts';

const MEETING_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEETING_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEETING_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MEETING_D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const AGENDA_ID = '11111111-1111-4111-8111-111111111111';
const PREV_MEETING_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const PARTY_ID = '44444444-4444-4444-8444-444444444444';
const VALID_EXT_ID = 'a'.repeat(32);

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
  open: boolean;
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
    open: false,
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

function findByClass(root: FakeNode, className: string): FakeNode[] {
  const out: FakeNode[] = [];
  const visit = (n: FakeNode) => {
    if (n.className.split(/\s+/).includes(className)) out.push(n);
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
    signedOut?: boolean;
    multiOrg?: boolean;
    meetingsEnabled?: boolean;
    meScopes?: string[];
    meFeatures?: { meetings: boolean; agenda: boolean; notes: boolean };
    recording?: RecordingState;
    lost?: LostState;
    recentMeetings?: RecentMeetingEntry[];
    pendingRecordings?: PendingRecordingFixture[];
    unscopedPendingRecordings?: Array<Omit<PendingRecordingFixture, 'address' | 'tokenId'>>;
    micPermissionState?: 'granted' | 'prompt' | 'denied';
    tabSignInEnabled?: boolean;
    fetchHandler?: (url: string, init?: RequestInit) => Promise<Response> | null;
    notesAppendHandler?: (payload: Record<string, unknown>) => Promise<Response>;
    sendMessage?: (msg: unknown, ctx: MountContext) => Promise<unknown>;
    permissionsContains?: (query: { permissions?: string[]; origins?: string[] }) => Promise<boolean>;
    permissionsRequest?: (query: { permissions?: string[]; origins?: string[] }) => Promise<boolean>;
    permissionsRemove?: (query: { permissions?: string[]; origins?: string[] }) => Promise<boolean>;
    sessionSetHook?: (items: Record<string, unknown>) => Promise<void> | void;
    sessionRemoveHook?: (key: string) => Promise<void> | void;
    setBadgeTextHook?: (details: { text: string }) => Promise<void> | void;
    setTitleHook?: (details: { title: string }) => Promise<void> | void;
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

    const pendingItems = [
      ...(opts.pendingRecordings ?? []).map(({ address: _a, tokenId: _t, ...meta }) => meta),
      ...(opts.unscopedPendingRecordings ?? []).map((meta) => ({ ...meta })),
    ];
    const removedIds: string[] = [];
    const sentMessages: unknown[] = [];
    const createdTabs: string[] = [];
    const badgeTexts: string[] = [];
    const badgeTitles: string[] = [];

    const org1RecentKey = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org1',
      tokenId: 'tok-1',
    });

    const accounts = opts.signedOut
      ? {}
      : {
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
        };

    const storageData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        accounts,
        activeOrg: opts.signedOut ? null : 'org1',
        enabled: { meetings: opts.meetingsEnabled ?? true },
      },
      ...(opts.recording ? { [RECORDING_KEY]: opts.recording } : {}),
      ...(opts.lost ? { [LOST_KEY]: opts.lost } : {}),
      ...(opts.recentMeetings && org1RecentKey
        ? {
            [RECENT_MEETINGS_KEY]: {
              v: 1,
              accounts: {
                [org1RecentKey]: opts.recentMeetings.map((entry) => ({ ...entry })),
              },
            },
          }
        : {}),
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
      permissions: { query: async () => ({ state: opts.micPermissionState ?? 'granted' }) },
      clipboard: { writeText: async () => undefined },
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (opts.fetchHandler) {
        const custom = opts.fetchHandler(url, init);
        if (custom !== null) return custom;
      }
      if (url.endsWith('/api/extension/me')) {
        const auth = new Headers(init?.headers).get('authorization');
        const isSecond = auth === 'Bearer crx_test_2';
        return jsonResponse(200, {
          tokenId: isSecond ? 'tok-2' : 'tok-1',
          orgId: isSecond ? 'org2' : 'org1',
          orgSlug: isSecond ? 'chi-nhanh' : 'cong-ty',
          orgName: isSecond ? 'Chi nhánh B' : 'Công ty A',
          scopes: opts.meScopes ?? ['meetings'],
          expiresAt: '2027-01-01T00:00:00Z',
          features: opts.meFeatures ?? { meetings: true, agenda: false, notes: false },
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
        getURL: (path: string) =>
          `chrome-extension://${opts.tabSignInEnabled ? VALID_EXT_ID : 'test'}/${path}`,
        getManifest: () => ({
          web_accessible_resources: opts.tabSignInEnabled
            ? [{ resources: ['connected.html'], matches: ['https://app.ludy.vn/*'] }]
            : [],
        }),
        sendMessage: async (msg: unknown) => {
          sentMessages.push(msg);
          if (opts.sendMessage) return opts.sendMessage(msg, mountCtx);
          return { ok: true, meetingId: MEETING_B, startedAt: Date.now(), micMissing: false };
        },
      },
      tabCapture: { getMediaStreamId: async () => 'stream-1' },
      identity: { getRedirectURL: () => 'https://test.chromiumapp.org/connect', launchWebAuthFlow: async () => '' },
      action: {
        setBadgeText: async (details: { text: string }) => {
          if (opts.setBadgeTextHook) await opts.setBadgeTextHook(details);
          badgeTexts.push(details.text);
        },
        setTitle: async (details: { title: string }) => {
          if (opts.setTitleHook) await opts.setTitleHook(details);
          badgeTitles.push(details.title);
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
          get: async (key: string) => (key in sessionData ? { [key]: sessionData[key] } : {}),
          set: async (items: Record<string, unknown>) => {
            if (opts.sessionSetHook) await opts.sessionSetHook(items);
            Object.assign(sessionData, items);
          },
          remove: async (key: string) => {
            if (opts.sessionRemoveHook) await opts.sessionRemoveHook(key);
            delete sessionData[key];
          },
        },
      },
      permissions: {
        contains: async (query: { permissions?: string[]; origins?: string[] }) =>
          opts.permissionsContains ? opts.permissionsContains(query) : true,
        request: async (query: { permissions?: string[]; origins?: string[] }) =>
          opts.permissionsRequest ? opts.permissionsRequest(query) : true,
        remove: async (query: { permissions?: string[]; origins?: string[] }) =>
          opts.permissionsRemove ? opts.permissionsRemove(query) : true,
      },
      tabs: {
        query: async () => [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet - Sync' }],
        create: async (details?: { url?: string }) => {
          if (details?.url) createdTabs.push(details.url);
        },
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
      createdTabs,
      badgeTexts,
      badgeTitles,
      getById: (id: string) => idMap.get(id),
      buttonsNamed: (label: string) => findButtonsByText(root, label),
      alerts: () => findAlerts(root).map((a) => a.textContentValue()),
      findByClass: (className: string) => findByClass(root, className),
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

  it('recovers agendaNext, agendaPrep, and linkTargets after transient failures on subsequent re-renders (#10009)', async () => {
    let agendaNextCalls = 0;
    let agendaPrepCalls = 0;
    let linkTargetsCalls = 0;
    const now = Date.now();

    const ui = await mountPopup({
      meScopes: ['meetings', 'agenda', 'notes'],
      meFeatures: { meetings: true, agenda: true, notes: true },
      fetchHandler: (url) => {
        if (url.endsWith('/api/rpc/meetings/agenda/next')) {
          agendaNextCalls += 1;
          if (agendaNextCalls === 1) {
            return Promise.resolve(jsonResponse(503, { code: 'UNAVAILABLE', message: 'temporary error' }));
          }
          return Promise.resolve(
            jsonResponse(200, {
              json: {
                enabled: true,
                events: [
                  {
                    id: AGENDA_ID,
                    title: 'Họp triển khai Q1',
                    startsAt: new Date(now + 10 * 60_000).toISOString(),
                    endsAt: new Date(now + 40 * 60_000).toISOString(),
                    joinHost: 'meet.google.com',
                  },
                ],
              },
            }),
          );
        }
        if (url.endsWith('/api/rpc/meetings/agenda/prep')) {
          agendaPrepCalls += 1;
          if (agendaPrepCalls === 1) {
            return Promise.resolve(jsonResponse(503, { code: 'UNAVAILABLE', message: 'temporary prep error' }));
          }
          return Promise.resolve(
            jsonResponse(200, {
              json: {
                enabled: true,
                items: [
                  {
                    agendaId: AGENDA_ID,
                    previousMeetingId: PREV_MEETING_ID,
                    previousMeetingTitle: 'Họp tuần trước',
                    previousMeetingDate: '2026-12-11T09:00:00.000Z',
                    decisions: ['Chốt ngân sách triển khai'],
                    openActions: [{ title: 'Gửi hợp đồng cho khách', dueDate: '2026-12-20' }],
                  },
                ],
              },
            }),
          );
        }
        if (url.endsWith('/api/rpc/meetings/linkTargets')) {
          linkTargetsCalls += 1;
          if (linkTargetsCalls === 1) {
            return Promise.resolve(jsonResponse(503, { code: 'UNAVAILABLE', message: 'temporary link error' }));
          }
          return Promise.resolve(
            jsonResponse(200, {
              json: {
                projects: [{ id: PROJECT_ID, name: 'Dự án Alpha' }],
                parties: [{ id: PARTY_ID, name: 'Khách hàng Beta' }],
              },
            }),
          );
        }
        return null;
      },
    });

    try {
      // Initial render: agendaNext and linkTargets failed transiently -> neither card nor link pickers appear.
      await waitForUi(() => {
        expect(ui.getById('start')).toBeDefined();
        expect(ui.getById('mode-todo')).toBeDefined();
        expect(agendaNextCalls).toBe(1);
        expect(linkTargetsCalls).toBe(1);
      });
      expect(ui.getById('agenda')).toBeUndefined();
      expect(ui.getById('link-project')).toBeUndefined();
      expect(ui.getById('link-party')).toBeUndefined();
      expect(agendaPrepCalls).toBe(0);

      // Second render: agendaNext and linkTargets recover, while agendaPrep fails transiently.
      ui.getById('mode-todo')!.click();
      await waitForUi(() => {
        expect(ui.getById('agenda')).toBeDefined();
        expect(ui.getById('link-project')).toBeDefined();
        expect(ui.getById('link-party')).toBeDefined();
        expect(agendaPrepCalls).toBe(1);
      });
      expect(ui.root.textContentValue()).toContain('Họp triển khai Q1');
      expect(ui.root.textContentValue()).toContain('Dự án Alpha');
      expect(ui.root.textContentValue()).toContain('Khách hàng Beta');
      expect(ui.findByClass('agenda-prep')).toHaveLength(0);

      // Third render: agendaPrep retries and recovers, while succeeded agendaNext and linkTargets stay cached.
      ui.getById('mode-note')!.click();
      await waitForUi(() => {
        expect(ui.findByClass('agenda-prep')).toHaveLength(1);
      });
      expect(ui.root.textContentValue()).toContain('Chốt ngân sách triển khai');
      expect(agendaNextCalls).toBe(2);
      expect(linkTargetsCalls).toBe(2);
      expect(agendaPrepCalls).toBe(2);

      // Fourth render: succeeded agendaPrep is now cached and not refetched.
      ui.getById('mode-todo')!.click();
      await settle();
      expect(agendaNextCalls).toBe(2);
      expect(linkTargetsCalls).toBe(2);
      expect(agendaPrepCalls).toBe(2);
    } finally {
      await ui.cleanup();
    }
  });

  it('retries transient unknown results for recent meetings and legacy pending recordings while caching definitive not_found/not_owned (#10009)', async () => {
    const statusCalls: Record<string, number> = {};
    let allowRecovery = false;
    const now = Date.now();

    const ui = await mountPopup({
      meScopes: ['meetings', 'notes'],
      meFeatures: { meetings: true, agenda: false, notes: true },
      recentMeetings: [
        {
          meetingId: MEETING_A,
          title: 'Cuộc họp gần đây A',
          recordedAtMs: now - 60_000,
          lengthSeconds: 120,
          status: 'processing',
        },
        {
          meetingId: MEETING_C,
          title: 'Cuộc họp đã xóa C',
          recordedAtMs: now - 120_000,
          lengthSeconds: 90,
          status: 'processing',
        },
      ],
      unscopedPendingRecordings: [
        {
          id: 'rec-legacy-b',
          scope: 'org1',
          meetingId: MEETING_B,
          title: 'Bản lưu cũ B',
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: now - 300_000,
          elapsedMs: 60_000,
          chunkCount: 2,
          updatedAt: now - 240_000,
        },
        {
          id: 'rec-legacy-d',
          scope: 'org1',
          meetingId: MEETING_D,
          title: 'Bản lưu không thuộc org D',
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: now - 360_000,
          elapsedMs: 45_000,
          chunkCount: 1,
          updatedAt: now - 300_000,
        },
      ],
      fetchHandler: (url, init) => {
        if (!url.endsWith('/api/rpc/meetings/extensionStatus')) return null;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { json?: { meetingId?: string } };
        const meetingId = parsed.json?.meetingId ?? '';
        statusCalls[meetingId] = (statusCalls[meetingId] ?? 0) + 1;

        if (meetingId === MEETING_C || meetingId === MEETING_D) {
          return Promise.resolve(jsonResponse(404, { code: 'NOT_FOUND', message: 'not found' }));
        }
        if (!allowRecovery) {
          return Promise.resolve(jsonResponse(500, { code: 'INTERNAL', message: 'transient outage' }));
        }
        return Promise.resolve(
          jsonResponse(200, {
            json: {
              meetingId,
              status: 'completed',
              keepVideo: false,
              liveNotes: false,
              hasAudio: true,
              hasVideo: false,
              lengthSeconds: 185,
            },
          }),
        );
      },
    });

    try {
      await waitForUi(() => {
        expect(statusCalls[MEETING_A]).toBeGreaterThanOrEqual(1);
        expect(statusCalls[MEETING_B]).toBeGreaterThanOrEqual(1);
        expect(statusCalls[MEETING_C]).toBe(1);
        expect(statusCalls[MEETING_D]).toBe(1);
        expect(ui.getById('mode-todo')).toBeDefined();
        expect(ui.root.textContentValue()).not.toContain('Cuộc họp đã xóa C');
      });
      await settle();

      // Definitive 404 removed MEETING_C from recent list and cached MEETING_D as not_owned; transient 500 kept MEETING_A visible and MEETING_B pending verification.
      expect(ui.root.textContentValue()).toContain('Cuộc họp gần đây A');
      expect(ui.getById('pending-retry-rec-legacy-b')).toBeUndefined();
      expect(ui.getById('pending-retry-rec-legacy-d')).toBeUndefined();
      const callsBeforeRecoveryA = statusCalls[MEETING_A] ?? 0;
      const callsBeforeRecoveryB = statusCalls[MEETING_B] ?? 0;

      // Trigger re-render after transient outage clears: unknown items retry and recover, while definitive 404 items stay cached.
      allowRecovery = true;
      ui.getById('mode-todo')!.click();
      await waitForUi(() => {
        expect(statusCalls[MEETING_A]).toBe(callsBeforeRecoveryA + 1);
        expect(statusCalls[MEETING_B]).toBe(callsBeforeRecoveryB + 1);
        expect(ui.getById('pending-retry-rec-legacy-b')).toBeDefined();
      });
      await waitForUi(() => {
        expect(ui.root.textContentValue()).toContain(VIETNAMESE.recentStatus.completed);
      });
      expect(statusCalls[MEETING_C]).toBe(1);
      expect(statusCalls[MEETING_D]).toBe(1);
      expect(ui.getById('pending-retry-rec-legacy-d')).toBeUndefined();

      // Another re-render does not re-query MEETING_A (cached after definitive 'found') or MEETING_D (cached 'not_owned').
      ui.getById('mode-note')!.click();
      await settle();
      expect(statusCalls[MEETING_A]).toBe(callsBeforeRecoveryA + 1);
      expect(statusCalls[MEETING_C]).toBe(1);
      expect(statusCalls[MEETING_D]).toBe(1);
    } finally {
      await ui.cleanup();
    }
  });

  it('locks overlapping clicks on #sign-in and #meetings-on (turnOn) to one PKCE /connect tab and one permissions request / mic tab (#10009)', async () => {
    // Part 1: overlapping #sign-in clicks write PENDING_KEY once and open only one /connect tab.
    const configDeferred = createDeferred<Response>();
    let pendingWrites = 0;
    const uiSignIn = await mountPopup({
      signedOut: true,
      tabSignInEnabled: true,
      fetchHandler: (url) => {
        if (url.endsWith('/api/config')) return configDeferred.promise;
        if (url.endsWith('/assets/connect-meta.json')) {
          return Promise.resolve(jsonResponse(200, { connectPath: '/connect', donePath: '/connect/done' }));
        }
        return null;
      },
      sessionSetHook: (items) => {
        if (PENDING_KEY in items) pendingWrites += 1;
      },
    });
    try {
      await waitForUi(() => {
        expect(uiSignIn.getById('sign-in')).toBeDefined();
      });
      const signInBtn = uiSignIn.getById('sign-in')!;
      signInBtn.click();
      expect(signInBtn.disabled).toBe(true);
      expect(signInBtn.attributes['aria-busy']).toBe('true');
      // Overlapping second and third clicks while signIn is still in flight.
      signInBtn.click();
      await settle();
      uiSignIn.getById('sign-in')!.click();

      configDeferred.resolve(jsonResponse(200, { uploads: 'direct', modules: ['meetings'] }));
      await waitForUi(() => {
        expect(uiSignIn.createdTabs).toHaveLength(1);
        expect(uiSignIn.getById('sign-in')?.disabled).toBe(false);
      });
      expect(pendingWrites).toBe(1);
      const pending = uiSignIn.sessionData[PENDING_KEY] as PendingSignIn | undefined;
      expect(pending).toBeDefined();
      const tabUrl = new URL(uiSignIn.createdTabs[0]!);
      expect(tabUrl.pathname).toBe('/connect');
      expect(tabUrl.searchParams.get('state')).toBe(pending?.state);
    } finally {
      await uiSignIn.cleanup();
    }

    // Part 2: overlapping #meetings-on (turnOn) clicks request permissions once and open only one mic.html tab.
    const permDeferred = createDeferred<boolean>();
    let permRequestCalls = 0;
    let grantedCore = false;
    const uiTurnOn = await mountPopup({
      meetingsEnabled: false,
      micPermissionState: 'prompt',
      tabSignInEnabled: true,
      permissionsContains: async ({ permissions = [] }) => {
        if (permissions.includes('tabCapture')) return grantedCore;
        return false;
      },
      permissionsRequest: async () => {
        permRequestCalls += 1;
        const ok = await permDeferred.promise;
        if (ok) grantedCore = true;
        return ok;
      },
    });
    try {
      await waitForUi(() => {
        expect(uiTurnOn.getById('meetings-on')).toBeDefined();
      });
      const turnOnBtn = uiTurnOn.getById('meetings-on')!;
      turnOnBtn.click();
      expect(turnOnBtn.disabled).toBe(true);
      expect(turnOnBtn.attributes['aria-busy']).toBe('true');
      turnOnBtn.click();
      await waitForUi(() => {
        expect(permRequestCalls).toBe(1);
      });
      turnOnBtn.click();
      await settle();
      expect(permRequestCalls).toBe(1);

      permDeferred.resolve(true);
      await waitForUi(() => {
        expect(uiTurnOn.getById('meetings-off')).toBeDefined();
        expect(uiTurnOn.getById('enable-auto-detect')).toBeDefined();
      });
      expect(permRequestCalls).toBe(1);
      expect(uiTurnOn.createdTabs).toEqual([`chrome-extension://${VALID_EXT_ID}/mic.html`]);
    } finally {
      await uiTurnOn.cleanup();
    }

    // Part 3: overlapping clicks on #enable-auto-detect and #meetings-off (turnOff) share permissionActionBusy.
    const autoDetectDeferred = createDeferred<boolean>();
    const turnOffDeferred = createDeferred<boolean>();
    let autoDetectRequestCalls = 0;
    let permRemoveCalls = 0;
    let autoDetectGranted = false;
    const uiPermOps = await mountPopup({
      meetingsEnabled: true,
      permissionsContains: async ({ permissions = [], origins = [] }) => {
        if (origins.length > 0 || permissions.includes('scripting')) return autoDetectGranted;
        return true;
      },
      permissionsRequest: async () => {
        autoDetectRequestCalls += 1;
        const ok = await autoDetectDeferred.promise;
        if (ok) autoDetectGranted = true;
        return ok;
      },
      permissionsRemove: async () => {
        permRemoveCalls += 1;
        return turnOffDeferred.promise;
      },
    });
    try {
      await waitForUi(() => {
        expect(uiPermOps.getById('enable-auto-detect')).toBeDefined();
        expect(uiPermOps.getById('meetings-off')).toBeDefined();
      });
      const autoDetectBtn = uiPermOps.getById('enable-auto-detect')!;
      const turnOffBtn = uiPermOps.getById('meetings-off')!;
      autoDetectBtn.click();
      expect(autoDetectBtn.disabled).toBe(true);
      expect(turnOffBtn.disabled).toBe(true);
      // Duplicate click on #enable-auto-detect and concurrent click on #meetings-off are ignored while busy.
      autoDetectBtn.click();
      turnOffBtn.click();
      await waitForUi(() => {
        expect(autoDetectRequestCalls).toBe(1);
      });
      expect(permRemoveCalls).toBe(0);

      autoDetectDeferred.resolve(true);
      await waitForUi(() => {
        expect(uiPermOps.getById('enable-auto-detect')).toBeUndefined();
        expect(uiPermOps.getById('meetings-off')?.disabled).toBe(false);
      });
      expect(autoDetectRequestCalls).toBe(1);
      expect(permRemoveCalls).toBe(0);

      // Overlapping clicks on #meetings-off issue only one chrome.permissions.remove call.
      const freshOffBtn = uiPermOps.getById('meetings-off')!;
      freshOffBtn.click();
      expect(freshOffBtn.disabled).toBe(true);
      freshOffBtn.click();
      await waitForUi(() => {
        expect(permRemoveCalls).toBe(1);
      });
      turnOffDeferred.resolve(true);
      await waitForUi(() => {
        expect(uiPermOps.getById('meetings-on')).toBeDefined();
      });
      expect(permRemoveCalls).toBe(1);
    } finally {
      await uiPermOps.cleanup();
    }
  });

  it('preserves active recording badge on dismissLost and serializes rapid org-switch + sign-out without resurrecting removed account (#10009)', async () => {
    // Part 1: dismissLost while RECORDING_KEY is present removes LOST_KEY without clearing the active badge.
    const lostSample: LostState = {
      meetingId: MEETING_C,
      title: 'Cuộc họp đã rớt trước đó',
      reason: 'tab_closed',
      at: Date.now() - 30_000,
      uploaded: false,
      orgId: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    };
    const uiLost = await mountPopup({
      lost: lostSample,
    });
    try {
      await waitForUi(() => {
        expect(uiLost.getById('lost-dismiss')).toBeDefined();
      });
      // A new recording starts before the user clicks Dismiss on the stale lost banner.
      uiLost.storageData[RECORDING_KEY] = {
        meetingId: MEETING_A,
        title: 'Cuộc họp mới đang ghi',
        startedAt: Date.now(),
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      } satisfies RecordingState;

      const dismissBtn = uiLost.getById('lost-dismiss')!;
      dismissBtn.click();
      expect(dismissBtn.disabled).toBe(true);
      dismissBtn.click();

      await waitForUi(() => {
        expect(uiLost.getById('lost')).toBeUndefined();
        expect(uiLost.getById('stop-recording')).toBeDefined();
      });
      expect(uiLost.storageData[LOST_KEY]).toBeUndefined();
      expect(uiLost.badgeTexts).toEqual([]);
      expect(uiLost.badgeTitles).toEqual([]);
    } finally {
      await uiLost.cleanup();
    }

    // Part 2: dismissLost without RECORDING_KEY still clears LOST_KEY even if badge clearing throws.
    const uiLostError = await mountPopup({
      lost: lostSample,
      setBadgeTextHook: () => {
        throw new Error('transient action error');
      },
    });
    try {
      await waitForUi(() => {
        expect(uiLostError.getById('lost-dismiss')).toBeDefined();
      });
      uiLostError.getById('lost-dismiss')!.click();
      await waitForUi(() => {
        expect(uiLostError.getById('lost')).toBeUndefined();
      });
      expect(uiLostError.storageData[LOST_KEY]).toBeUndefined();
    } finally {
      await uiLostError.cleanup();
    }

    // Part 3: rapid org-switch + sign-out serializes cleanly and never resurrects the signed-out org1 account.
    const firstSwitchPause = createDeferred<void>();
    let armSwitchPause = false;
    let pausedSwitchOnce = false;
    const uiAccount = await mountPopup({
      multiOrg: true,
      sessionRemoveHook: async () => {
        if (armSwitchPause && !pausedSwitchOnce) {
          pausedSwitchOnce = true;
          await firstSwitchPause.promise;
        }
      },
    });
    try {
      await waitForUi(() => {
        expect(uiAccount.getById('org')).toBeDefined();
        expect(uiAccount.getById('sign-out')).toBeDefined();
      });
      await settle();

      const orgSelect = uiAccount.getById('org')!;
      const signOutBtn = uiAccount.getById('sign-out')!;
      armSwitchPause = true;
      // Trigger org switch (pauses inside clearSessionLiveNotes), then immediately click sign-out for org1.
      orgSelect.selectOption('org2');
      expect(orgSelect.disabled).toBe(true);
      expect(signOutBtn.disabled).toBe(true);
      signOutBtn.click();

      await waitForUi(() => {
        expect(pausedSwitchOnce).toBe(true);
      });
      firstSwitchPause.resolve();
      await waitForUi(() => {
        const saved = uiAccount.storageData['ludy-extension-state'] as {
          accounts: Record<string, unknown>;
          activeOrg: string | null;
        };
        expect(saved.accounts.org1).toBeUndefined();
        expect(saved.accounts.org2).toBeDefined();
        expect(saved.activeOrg).toBe('org2');
        expect(uiAccount.getById('org')?.disabled).toBe(false);
        expect(uiAccount.getById('sign-out')?.disabled).toBe(false);
      });
    } finally {
      await uiAccount.cleanup();
    }

    // Part 4: reverse order (sign-out org1 in flight, then stale org-switch back to org1) never resurrects org1.
    const signOutPause = createDeferred<void>();
    let armSignOutPause = false;
    let pausedSignOutOnce = false;
    const uiReverse = await mountPopup({
      multiOrg: true,
      sessionRemoveHook: async () => {
        if (armSignOutPause && !pausedSignOutOnce) {
          pausedSignOutOnce = true;
          await signOutPause.promise;
        }
      },
    });
    try {
      await waitForUi(() => {
        expect(uiReverse.getById('org')).toBeDefined();
        expect(uiReverse.getById('sign-out')).toBeDefined();
      });
      await settle();

      const orgSelect = uiReverse.getById('org')!;
      const signOutBtn = uiReverse.getById('sign-out')!;
      armSignOutPause = true;
      signOutBtn.click();
      expect(orgSelect.disabled).toBe(true);
      expect(signOutBtn.disabled).toBe(true);
      orgSelect.selectOption('org1');

      await waitForUi(() => {
        expect(pausedSignOutOnce).toBe(true);
      });
      signOutPause.resolve();
      await waitForUi(() => {
        const saved = uiReverse.storageData['ludy-extension-state'] as {
          accounts: Record<string, unknown>;
          activeOrg: string | null;
        };
        expect(saved.accounts.org1).toBeUndefined();
        expect(saved.accounts.org2).toBeDefined();
        expect(saved.activeOrg).toBe('org2');
        expect(uiReverse.getById('org')?.disabled).toBe(false);
        expect(uiReverse.getById('sign-out')?.disabled).toBe(false);
      });
    } finally {
      await uiReverse.cleanup();
    }
  });
});
