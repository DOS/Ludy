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
// 9. Popup concurrency & teardown hardening (#10179): per-ID inFlightDiscardIds + discardOpSeq, toggleWebClipper lock/catch/org check,
//    redetectMeetingTitle starting guard + catch, queued manual refreshRecentMeetings + per-item isolation, signIn/stopRecording live-note teardown.
// 10. Popup account-scope fencing, linkTargets key hygiene, fillTitle/redetect races, and startRecording error/finally hardening (#10291).
import { describe, expect, it, vi } from 'vitest';
import { LIVE_NOTES_SESSION_KEY, LIVE_NOTE_QUICK_TAGS } from '../src/live-notes-session.ts';
import { LAST_CONSENT_METHOD_KEY, LAST_SUMMARY_TEMPLATE_KEY } from '../src/meeting-prefill.ts';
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
  toggleChecked: (next: boolean) => void;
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
    toggleChecked(next) {
      node.checked = next;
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
    clipperEnabled?: boolean;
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
    storageGetHook?: (keys: string | string[]) => Promise<void> | void;
    storageSetHook?: (items: Record<string, unknown>) => Promise<void> | void;
    storageRemoveHook?: (key: string) => Promise<void> | void;
    sessionSetHook?: (items: Record<string, unknown>) => Promise<void> | void;
    sessionRemoveHook?: (key: string) => Promise<void> | void;
    setBadgeTextHook?: (details: { text: string }) => Promise<void> | void;
    setTitleHook?: (details: { title: string }) => Promise<void> | void;
    tabsQuery?: () => Promise<Array<{ id?: number; url?: string; title?: string }>>;
    scriptingExecute?: () => Promise<Array<{ result?: unknown }>>;
    launchWebAuthFlow?: (details: { url: string; interactive?: boolean }) => Promise<string>;
    getMediaStreamId?: (opts: { targetTabId?: number }) => Promise<string>;
    agendaNextOverride?: () => Promise<unknown>;
    extensionMeetingStatusOverride?: (
      meetingId: string,
      realFn: (meetingId: string, options?: { signal?: AbortSignal }) => Promise<unknown>,
      options?: { signal?: AbortSignal },
    ) => Promise<unknown>;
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
        enabled: {
          meetings: opts.meetingsEnabled ?? true,
          ...(opts.clipperEnabled !== undefined ? { clipper: opts.clipperEnabled } : {}),
        },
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
    if (opts.extensionMeetingStatusOverride || opts.agendaNextOverride) {
      const statusOverride = opts.extensionMeetingStatusOverride;
      const agendaOverride = opts.agendaNextOverride;
      vi.doMock('../src/api.ts', async () => {
        const actual = await vi.importActual<typeof import('../src/api.ts')>('../src/api.ts');
        return {
          ...actual,
          createClient: (apiAddress: string, token: string | null) => {
            const client = actual.createClient(apiAddress, token);
            const realStatus = client.extensionMeetingStatus.bind(client);
            return {
              ...client,
              ...(statusOverride
                ? {
                    extensionMeetingStatus: (meetingId: string, options?: { signal?: AbortSignal }) =>
                      statusOverride(meetingId, realStatus, options) as ReturnType<typeof client.extensionMeetingStatus>,
                  }
                : {}),
              ...(agendaOverride
                ? {
                    agendaNext: () => agendaOverride() as ReturnType<typeof client.agendaNext>,
                  }
                : {}),
            };
          },
        };
      });
    } else {
      vi.doUnmock('../src/api.ts');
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
      tabCapture: {
        getMediaStreamId: async (details: { targetTabId?: number }) =>
          opts.getMediaStreamId ? opts.getMediaStreamId(details) : 'stream-1',
      },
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
        setTitle: async (details: { title: string }) => {
          if (opts.setTitleHook) await opts.setTitleHook(details);
          badgeTitles.push(details.title);
        },
      },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            if (opts.storageGetHook) await opts.storageGetHook(keys);
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
          },
          set: async (items: Record<string, unknown>) => {
            if (opts.storageSetHook) await opts.storageSetHook(items);
            Object.assign(storageData, items);
          },
          remove: async (key: string) => {
            if (opts.storageRemoveHook) await opts.storageRemoveHook(key);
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
        query: () =>
          opts.tabsQuery
            ? opts.tabsQuery()
            : Promise.resolve([{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet - Sync' }]),
        create: async (details?: { url?: string }) => {
          if (details?.url) createdTabs.push(details.url);
        },
      },
      ...(opts.scriptingExecute
        ? {
            scripting: {
              executeScript: () => opts.scriptingExecute!(),
            },
          }
        : {}),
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
        vi.doUnmock('../src/api.ts');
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

  it('tracks concurrent pending discards per ID with inFlightDiscardIds and skips stale discard cleanup after org switch (#10179)', async () => {
    const discard1 = createDeferred<void>();
    const discard2 = createDeferred<void>();
    const endedCalls: string[] = [];
    const now = Date.now();
    const rec1: PendingRecordingFixture = {
      id: 'rec-1',
      scope: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
      meetingId: MEETING_A,
      title: 'Bản ghi 1',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: now - 180_000,
      elapsedMs: 30_000,
      chunkCount: 2,
      updatedAt: now - 120_000,
    };
    const rec2: PendingRecordingFixture = {
      id: 'rec-2',
      scope: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
      meetingId: MEETING_B,
      title: 'Bản ghi 2',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: now - 90_000,
      elapsedMs: 45_000,
      chunkCount: 3,
      updatedAt: now - 60_000,
    };

    // Part 1: discarding rec-1 and rec-2 concurrently keeps each recording locked independently.
    const ui1 = await mountPopup({
      pendingRecordings: [rec1, rec2],
      reportEndedMock: async (_client, meta) => {
        endedCalls.push(meta.id);
        if (meta.id === 'rec-1') await discard1.promise;
        if (meta.id === 'rec-2') await discard2.promise;
      },
    });
    try {
      await waitForUi(() => {
        expect(ui1.getById('pending-discard-rec-1')).toBeDefined();
        expect(ui1.getById('pending-discard-rec-2')).toBeDefined();
      });

      // Confirm discard on rec-1.
      ui1.getById('pending-discard-rec-1')!.click();
      await waitForUi(() => {
        expect(ui1.buttonsNamed(VIETNAMESE.discardConfirmAction)).toHaveLength(1);
      });
      ui1.buttonsNamed(VIETNAMESE.discardConfirmAction)[0]!.click();
      await waitForUi(() => {
        expect(endedCalls).toEqual(['rec-1']);
      });

      // While rec-1 discard is still in flight, start discarding rec-2 too.
      ui1.getById('pending-discard-rec-2')!.click();
      await waitForUi(() => {
        expect(ui1.getById('pending-confirm-cancel-rec-2')).toBeDefined();
        expect(ui1.getById('pending-retry-rec-1')?.disabled).toBe(true);
        expect(ui1.getById('pending-discard-rec-1')?.disabled).toBe(true);
      });
      ui1.buttonsNamed(VIETNAMESE.discardConfirmAction)[0]!.click();
      await waitForUi(() => {
        expect(endedCalls).toEqual(['rec-1', 'rec-2']);
        expect(ui1.getById('pending-retry-rec-1')?.disabled).toBe(true);
        expect(ui1.getById('pending-discard-rec-1')?.disabled).toBe(true);
        expect(ui1.buttonsNamed(VIETNAMESE.discardConfirmAction)[0]?.disabled).toBe(true);
        expect(ui1.getById('pending-confirm-cancel-rec-2')?.disabled).toBe(true);
      });

      // Duplicate clicks on rec-1 while rec-2 is also discarding must remain blocked.
      ui1.getById('pending-discard-rec-1')!.click();
      await settle();
      expect(endedCalls).toEqual(['rec-1', 'rec-2']);

      // Finish rec-2 first: rec-2 disappears while rec-1 stays locked until its own discard completes.
      discard2.resolve();
      await waitForUi(() => {
        expect(ui1.getById('pending-discard-rec-2')).toBeUndefined();
        expect(ui1.getById('pending-confirm-cancel-rec-2')).toBeUndefined();
        expect(ui1.getById('pending-retry-rec-1')?.disabled).toBe(true);
        expect(ui1.getById('pending-discard-rec-1')?.disabled).toBe(true);
      });

      discard1.resolve();
      await waitForUi(() => {
        expect(ui1.getById('pending-discard-rec-1')).toBeUndefined();
      });
      expect(endedCalls).toEqual(['rec-1', 'rec-2']);
    } finally {
      await ui1.cleanup();
    }

    // Part 2: org switch mid-discard bumps discardOpSeq so stale completion does not mutate org2 confirmation state.
    const crossOrgDiscard = createDeferred<void>();
    let crossOrgEnded = false;
    const org2Rec: PendingRecordingFixture = {
      id: 'rec-org2',
      scope: 'org2',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-2',
      meetingId: MEETING_C,
      title: 'Bản ghi tổ chức 2',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: now - 60_000,
      elapsedMs: 25_000,
      chunkCount: 1,
      updatedAt: now - 30_000,
    };
    const ui2 = await mountPopup({
      multiOrg: true,
      pendingRecordings: [rec1, org2Rec],
      reportEndedMock: async (_client, meta) => {
        if (meta.id === 'rec-1') {
          crossOrgEnded = true;
          await crossOrgDiscard.promise;
        }
      },
    });
    try {
      await waitForUi(() => {
        expect(ui2.getById('pending-discard-rec-1')).toBeDefined();
        expect(ui2.getById('org')).toBeDefined();
      });
      ui2.getById('pending-discard-rec-1')!.click();
      await waitForUi(() => {
        expect(ui2.buttonsNamed(VIETNAMESE.discardConfirmAction)).toHaveLength(1);
      });
      ui2.buttonsNamed(VIETNAMESE.discardConfirmAction)[0]!.click();
      await waitForUi(() => {
        expect(crossOrgEnded).toBe(true);
      });

      // Switch to org2 and open confirmation for org2's pending recording.
      ui2.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        expect(ui2.getById('pending-discard-rec-org2')).toBeDefined();
      });
      ui2.getById('pending-discard-rec-org2')!.click();
      await waitForUi(() => {
        expect(ui2.getById('pending-confirm-cancel-rec-org2')).toBeDefined();
      });

      // Resolve stale org1 discard: org2's confirmation UI must remain intact and enabled.
      crossOrgDiscard.resolve();
      await settle();
      expect(ui2.getById('pending-confirm-cancel-rec-org2')).toBeDefined();
      expect(ui2.getById('pending-confirm-cancel-rec-org2')?.disabled).toBe(false);
    } finally {
      await ui2.cleanup();
    }
  });

  it('serializes toggleWebClipper with permissionActionBusy, recovers with fallback notice on throw, and isolates cross-org notices (#10179)', async () => {
    // Part 1: overlapping #clipper-toggle and #meetings-off clicks share permissionActionBusy.
    const clipperPermDeferred = createDeferred<boolean>();
    let clipperGranted = false;
    let requestCalls = 0;
    let removeCalls = 0;
    const ui1 = await mountPopup({
      meScopes: ['meetings', 'notes'],
      meFeatures: { meetings: true, agenda: false, notes: true },
      clipperEnabled: false,
      permissionsContains: async ({ permissions = [] }) => {
        if (permissions.includes('scripting')) return clipperGranted;
        return true;
      },
      permissionsRequest: async () => {
        requestCalls += 1;
        const ok = await clipperPermDeferred.promise;
        if (ok) clipperGranted = true;
        return ok;
      },
      permissionsRemove: async () => {
        removeCalls += 1;
        return true;
      },
    });
    try {
      await waitForUi(() => {
        expect(ui1.getById('clipper-toggle')).toBeDefined();
        expect(ui1.getById('meetings-off')).toBeDefined();
      });
      const toggle = ui1.getById('clipper-toggle')!;
      const meetingsOff = ui1.getById('meetings-off')!;
      expect(toggle.checked).toBe(false);

      toggle.toggleChecked(true);
      expect(toggle.disabled).toBe(true);
      expect(toggle.attributes['aria-busy']).toBe('true');
      expect(meetingsOff.disabled).toBe(true);

      // Overlapping toggle and turnOff clicks are ignored while permissionActionBusy is held.
      toggle.toggleChecked(false);
      meetingsOff.click();
      await waitForUi(() => {
        expect(requestCalls).toBe(1);
      });
      expect(removeCalls).toBe(0);

      clipperPermDeferred.resolve(true);
      await waitForUi(() => {
        expect(ui1.getById('clipper-toggle')?.checked).toBe(true);
        expect(ui1.getById('clipper-toggle')?.disabled).toBe(false);
        expect(ui1.getById('clip-now')).toBeDefined();
      });
      expect(requestCalls).toBe(1);
      expect(removeCalls).toBe(0);
    } finally {
      await ui1.cleanup();
    }

    // Part 2: storage write throw during toggleWebClipper shows fallback notice, unlocks controls, and re-syncs checkbox to false.
    let failStorageSet = true;
    const ui2 = await mountPopup({
      meScopes: ['meetings', 'notes'],
      meFeatures: { meetings: true, agenda: false, notes: true },
      clipperEnabled: false,
      permissionsContains: async ({ permissions = [] }) => !permissions.includes('scripting'),
      permissionsRequest: async () => true,
      storageSetHook: () => {
        if (failStorageSet) {
          failStorageSet = false;
          throw new Error('storage write failed');
        }
      },
    });
    try {
      await waitForUi(() => {
        expect(ui2.getById('clipper-toggle')).toBeDefined();
      });
      ui2.getById('clipper-toggle')!.toggleChecked(true);
      await waitForUi(() => {
        expect(ui2.alerts()).toContain(VIETNAMESE.clipperPermissionDenied);
        expect(ui2.getById('clipper-toggle')?.disabled).toBe(false);
        expect(ui2.getById('clipper-toggle')?.checked).toBe(false);
      });
    } finally {
      await ui2.cleanup();
    }

    // Part 3: org switch while toggleWebClipper awaits permission denial does not pollute org2's notice.
    const crossOrgClipper = createDeferred<boolean>();
    let crossOrgRequested = false;
    const ui3 = await mountPopup({
      multiOrg: true,
      meScopes: ['meetings', 'notes'],
      meFeatures: { meetings: true, agenda: false, notes: true },
      clipperEnabled: false,
      permissionsContains: async ({ permissions = [] }) => !permissions.includes('scripting'),
      permissionsRequest: async () => {
        crossOrgRequested = true;
        return crossOrgClipper.promise;
      },
    });
    try {
      await waitForUi(() => {
        expect(ui3.getById('clipper-toggle')).toBeDefined();
        expect(ui3.getById('org')).toBeDefined();
      });
      ui3.getById('clipper-toggle')!.toggleChecked(true);
      await waitForUi(() => {
        expect(crossOrgRequested).toBe(true);
      });

      ui3.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        const saved = ui3.storageData['ludy-extension-state'] as { activeOrg: string | null };
        expect(saved.activeOrg).toBe('org2');
      });

      crossOrgClipper.resolve(false);
      await waitForUi(() => {
        expect(ui3.getById('clipper-toggle')?.disabled).toBe(false);
      });
      await settle();
      expect(ui3.alerts()).toEqual([]);
    } finally {
      await ui3.cleanup();
    }
  });

  it('guards redetectMeetingTitle against starting === true and handles thrown errors cleanly via catch (#10179)', async () => {
    // Part 1: starting === true blocks new redetect calls and prevents in-flight redetect from mutating draft or re-enabling #start.
    const startDeferred = createDeferred<unknown>();
    const scriptDeferred = createDeferred<Array<{ result?: unknown }>>();
    let scriptCalls = 0;
    const ui1 = await mountPopup({
      tabsQuery: async () => [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet - Sync' }],
      scriptingExecute: async () => {
        scriptCalls += 1;
        if (scriptCalls === 2) return scriptDeferred.promise;
        return [{ result: 'Sync' }];
      },
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'start') return startDeferred.promise;
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(ui1.getById('live-redetect')).toBeDefined();
        expect(ui1.getById('start')).toBeDefined();
        expect(ui1.getById('title')?.value).toBe('Sync');
      });

      // Start an in-flight redetect, then immediately click #start while redetect is awaiting scriptingExecute.
      ui1.getById('live-redetect')!.click();
      await waitForUi(() => {
        expect(scriptCalls).toBe(2);
      });

      ui1.getById('start')!.click();
      expect(ui1.getById('start')?.disabled).toBe(true);
      expect(ui1.getById('start')?.textContentValue()).toBe(VIETNAMESE.starting);
      expect(ui1.getById('live-redetect')?.disabled).toBe(true);

      // Clicking #live-redetect again while starting === true must bail early without invoking scriptingExecute.
      ui1.getById('live-redetect')!.click();
      await settle();
      expect(scriptCalls).toBe(2);

      // Resolving the stale in-flight redetect must NOT overwrite title or re-enable #start.
      scriptDeferred.resolve([{ result: 'Late Overwrite Title' }]);
      await settle();
      expect(ui1.getById('title')?.value).toBe('Sync');
      expect(ui1.getById('start')?.disabled).toBe(true);
      expect(ui1.getById('start')?.textContentValue()).toBe(VIETNAMESE.starting);

      startDeferred.resolve({ ok: false, reason: 'device' });
      await waitForUi(() => {
        expect(ui1.alerts()).toContain(VIETNAMESE.blockers.device);
        expect(ui1.getById('title')?.value).toBe('Sync');
        expect(ui1.getById('live-redetect')?.disabled).toBe(false);
      });
    } finally {
      await ui1.cleanup();
    }

    // Part 2: synchronous throw in chrome.tabs.query during redetect is caught and sets localized not-found status cleanly.
    let failTabsQuery = false;
    const ui2 = await mountPopup({
      tabsQuery: () => {
        if (failTabsQuery) {
          failTabsQuery = false;
          throw new Error('tabs query exploded');
        }
        return Promise.resolve([{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet - Sync' }]);
      },
      scriptingExecute: async () => [{ result: 'Sync' }],
    });
    try {
      await waitForUi(() => {
        expect(ui2.getById('live-redetect')).toBeDefined();
      });

      failTabsQuery = true;
      ui2.getById('live-redetect')!.click();
      await waitForUi(() => {
        expect(ui2.getById('live-redetect')?.disabled).toBe(false);
        expect(ui2.getById('live-redetect-status')?.hidden).toBe(false);
        expect(ui2.getById('live-redetect-status')?.textContentValue()).toBe(VIETNAMESE.liveRedetectNotFound);
      });
    } finally {
      await ui2.cleanup();
    }
  });

  it('queues manual forceAll refresh behind in-flight auto-refresh, isolates per-item status rejections, and clears queue on org switch (#10179)', async () => {
    const now = Date.now();
    const autoDeferredA = createDeferred<unknown>();
    const callsByMeeting: Record<string, number> = {};
    let failMeetingBOnce = true;

    // Part 1: per-item rejection on MEETING_B does not abort sibling MEETING_C, and repeated manual Refresh clicks coalesce into one follow-up forceAll pass.
    const ui1 = await mountPopup({
      recentMeetings: [
        {
          meetingId: MEETING_A,
          title: 'Cuộc họp A',
          recordedAtMs: now - 60_000,
          lengthSeconds: 120,
          status: 'processing',
        },
        {
          meetingId: MEETING_B,
          title: 'Cuộc họp B',
          recordedAtMs: now - 120_000,
          lengthSeconds: 90,
          status: 'processing',
        },
        {
          meetingId: MEETING_C,
          title: 'Cuộc họp C',
          recordedAtMs: now - 180_000,
          lengthSeconds: 60,
          status: 'processing',
        },
      ],
      extensionMeetingStatusOverride: async (meetingId) => {
        callsByMeeting[meetingId] = (callsByMeeting[meetingId] ?? 0) + 1;
        if (meetingId === MEETING_A && callsByMeeting[meetingId] === 1) {
          return autoDeferredA.promise;
        }
        if (meetingId === MEETING_B && failMeetingBOnce) {
          failMeetingBOnce = false;
          throw new Error('simulated per-item rejection');
        }
        return {
          state: 'found',
          meetingId,
          status: 'completed',
          keepVideo: false,
          liveNotes: false,
          hasAudio: true,
          hasVideo: false,
          lengthSeconds: 150,
        };
      },
    });
    try {
      // Wait for initial auto-refresh to hit all 3 items: MEETING_B throws, MEETING_C succeeds, MEETING_A stays pending.
      await waitForUi(() => {
        expect(ui1.getById('recent-refresh')).toBeDefined();
        expect(callsByMeeting[MEETING_A]).toBe(1);
        expect(callsByMeeting[MEETING_B]).toBe(1);
        expect(callsByMeeting[MEETING_C]).toBe(1);
      });

      // Click manual Refresh twice while auto-refresh is still awaiting MEETING_A.
      const refreshBtn = ui1.getById('recent-refresh')!;
      expect(refreshBtn.disabled).toBe(false);
      refreshBtn.click();
      expect(refreshBtn.disabled).toBe(true);
      expect(refreshBtn.textContentValue()).toBe(VIETNAMESE.recentRefreshing);
      refreshBtn.click();

      // Finish pass 1 for MEETING_A (still processing): queued manual forceAll pass must run once for all 3 items.
      autoDeferredA.resolve({
        state: 'found',
        meetingId: MEETING_A,
        status: 'processing',
        keepVideo: false,
        liveNotes: false,
        hasAudio: true,
        hasVideo: false,
        lengthSeconds: 120,
      });

      await waitForUi(() => {
        expect(callsByMeeting[MEETING_A]).toBe(2);
        expect(callsByMeeting[MEETING_B]).toBe(2);
        expect(callsByMeeting[MEETING_C]).toBe(2);
        expect(ui1.getById('recent-refresh')?.disabled).toBe(false);
        expect(ui1.getById('recent-refresh')?.textContentValue()).toBe(VIETNAMESE.recentRefresh);
      });
      await settle();
      // Coalesced repeated clicks into exactly one follow-up pass.
      expect(callsByMeeting[MEETING_A]).toBe(2);
      expect(callsByMeeting[MEETING_B]).toBe(2);
      expect(callsByMeeting[MEETING_C]).toBe(2);
      expect(ui1.root.textContentValue()).toContain(VIETNAMESE.recentStatus.completed);
    } finally {
      await ui1.cleanup();
    }

    // Part 2: org switch while auto-refresh + queued manual refresh are pending cancels follow-up for old account.
    const crossOrgAuto = createDeferred<unknown>();
    let crossOrgCalls = 0;
    const ui2 = await mountPopup({
      multiOrg: true,
      recentMeetings: [
        {
          meetingId: MEETING_A,
          title: 'Cuộc họp tổ chức 1',
          recordedAtMs: now - 60_000,
          lengthSeconds: 120,
          status: 'processing',
        },
      ],
      extensionMeetingStatusOverride: async () => {
        crossOrgCalls += 1;
        return crossOrgAuto.promise;
      },
    });
    try {
      await waitForUi(() => {
        expect(ui2.getById('recent-refresh')).toBeDefined();
        expect(ui2.getById('org')).toBeDefined();
        expect(crossOrgCalls).toBe(1);
      });

      ui2.getById('recent-refresh')!.click();
      ui2.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        expect(ui2.getById('recent-meetings')).toBeUndefined();
      });

      crossOrgAuto.resolve({
        state: 'found',
        meetingId: MEETING_A,
        status: 'completed',
        keepVideo: false,
        liveNotes: false,
        hasAudio: true,
        hasVideo: false,
        lengthSeconds: 120,
      });
      await settle();
      expect(crossOrgCalls).toBe(1);
    } finally {
      await ui2.cleanup();
    }
  });

  it('clears live-note state on signIn org switch and bumps liveNoteOpSeq at start of stopRecording (#10179)', async () => {
    // Part 1: signIn switching to org2 clears org1 live notes from memory & session storage (and survives session.remove throw).
    let failSessionRemove = false;
    const uiSignIn = await mountPopup({
      recording: {
        meetingId: MEETING_A,
        title: 'Họp tổ chức 1',
        startedAt: Date.now() - 30_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
      launchWebAuthFlow: async ({ url }) => {
        const parsed = new URL(url);
        const stateParam = parsed.searchParams.get('state') ?? '';
        return `https://test.chromiumapp.org/connect?code=code_org2&state=${encodeURIComponent(stateParam)}&org=chi-nhanh&org_name=${encodeURIComponent('Chi nhánh B')}`;
      },
      fetchHandler: (url) => {
        if (url.endsWith('/api/extension/token')) {
          return Promise.resolve(
            jsonResponse(200, {
              token: 'crx_test_2',
              tokenId: 'tok-2',
              orgId: 'org2',
              scopes: ['meetings'],
              expiresAt: '2027-01-01T00:00:00Z',
            }),
          );
        }
        return null;
      },
      sessionRemoveHook: () => {
        if (failSessionRemove) {
          failSessionRemove = false;
          throw new Error('session remove transient error');
        }
      },
    });
    try {
      await waitForUi(() => {
        expect(uiSignIn.getById('rec-note-input')).toBeDefined();
        expect(uiSignIn.getById('add-org')).toBeDefined();
      });

      // Append a live note under org1 so both memory and chrome.storage.session hold org1's note.
      uiSignIn.getById('rec-note-input')!.setValue('Ghi chú bí mật tổ chức 1');
      uiSignIn.getById('rec-note-input')!.pressKey('Enter');
      await waitForUi(() => {
        expect(uiSignIn.sessionData[LIVE_NOTES_SESSION_KEY]).toBeDefined();
        expect(uiSignIn.getById('rec-notes-list')?.textContentValue()).toContain('Ghi chú bí mật tổ chức 1');
      });

      // Sign into org2 via #add-org: session live notes must be cleared and org2 must not show org1's notes.
      uiSignIn.getById('add-org')!.click();
      await waitForUi(() => {
        const saved = uiSignIn.storageData['ludy-extension-state'] as { activeOrg: string | null };
        expect(saved.activeOrg).toBe('org2');
        expect(uiSignIn.root.textContentValue()).toContain(VIETNAMESE.recordingOtherOrg);
      });
      expect(uiSignIn.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
      expect(uiSignIn.root.textContentValue()).not.toContain('Ghi chú bí mật tổ chức 1');
      expect(uiSignIn.alerts()).toEqual([]);

      // Even if chrome.storage.session.remove throws synchronously during signIn, signIn still succeeds cleanly.
      failSessionRemove = true;
      uiSignIn.getById('add-org')!.click();
      await waitForUi(() => {
        expect(failSessionRemove).toBe(false);
        expect(uiSignIn.getById('add-org')?.disabled).toBe(false);
        expect(uiSignIn.alerts()).toEqual([]);
      });
    } finally {
      await uiSignIn.cleanup();
    }

    // Part 2: clicking Stop immediately bumps liveNoteOpSeq so in-flight live-note appends cannot write after stop begins,
    // and failed Stop leaves live-note controls recoverable instead of permanently stuck busy.
    const appendDeferred = createDeferred<Response>();
    const stopDeferred = createDeferred<unknown>();
    let appendCount = 0;
    const uiStop = await mountPopup({
      recording: {
        meetingId: MEETING_A,
        title: 'Họp đang dừng',
        startedAt: Date.now() - 25_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
      notesAppendHandler: async () => {
        appendCount += 1;
        if (appendCount === 1) return appendDeferred.promise;
        return jsonResponse(200, {
          json: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T18:35:00.000Z' },
        });
      },
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'stop') return stopDeferred.promise;
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(uiStop.getById('rec-note-input')).toBeDefined();
        expect(uiStop.getById('stop-recording')).toBeDefined();
      });

      // Start an in-flight live-note append.
      const input = uiStop.getById('rec-note-input')!;
      input.setValue('Ghi chú đang gửi trước khi dừng');
      input.pressKey('Enter');
      await waitForUi(() => {
        expect(appendCount).toBe(1);
        expect(input.disabled).toBe(true);
      });

      // Click Stop while append is still in flight (stop itself pauses on stopDeferred).
      uiStop.getById('stop-recording')!.click();
      expect(input.disabled).toBe(true);

      // Resolve the in-flight append BEFORE stop finishes: bumped liveNoteOpSeq must block session write & DOM mutation.
      appendDeferred.resolve(
        jsonResponse(200, {
          json: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T18:31:00.000Z' },
        }),
      );
      await settle();
      expect(uiStop.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
      expect(uiStop.getById('rec-notes-list')?.textContentValue() ?? '').not.toContain('Ghi chú đang gửi trước khi dừng');
      expect(input.disabled).toBe(true);

      // Simulate Stop failing with error: controls must re-enable cleanly so the user can still append notes.
      stopDeferred.resolve({ ok: false, reason: 'error' });
      await waitForUi(() => {
        expect(uiStop.alerts()).toContain(VIETNAMESE.stopFailed);
        expect(uiStop.getById('rec-note-input')?.disabled).toBe(false);
      });

      const recoveredInput = uiStop.getById('rec-note-input')!;
      recoveredInput.setValue('Ghi chú sau khi dừng lỗi');
      recoveredInput.pressKey('Enter');
      await waitForUi(() => {
        expect(appendCount).toBe(2);
        expect(uiStop.getById('rec-notes-list')?.textContentValue()).toContain('Ghi chú sau khi dừng lỗi');
      });
    } finally {
      await uiStop.cleanup();
    }
  });

  it('keys linkTargetsRead by tokenId (never raw bearer token) and fences cross-org or stale responses from clearing draft links (#10291)', async () => {
    // Part 1: linkTargetsRead uses me.tokenId (reuses cache when only raw token rotates with same tokenId, refreshes when tokenId changes).
    let currentTokenId = 'tok-1';
    let linkTargetsCalls = 0;
    const uiKey = await mountPopup({
      meScopes: ['meetings', 'notes'],
      meFeatures: { meetings: true, agenda: false, notes: true },
      fetchHandler: (url) => {
        if (url.endsWith('/api/extension/me')) {
          return Promise.resolve(
            jsonResponse(200, {
              tokenId: currentTokenId,
              orgId: 'org1',
              orgSlug: 'cong-ty',
              orgName: 'Công ty A',
              scopes: ['meetings', 'notes'],
              expiresAt: '2027-01-01T00:00:00Z',
              features: { meetings: true, agenda: false, notes: true },
            }),
          );
        }
        if (url.endsWith('/api/rpc/meetings/linkTargets')) {
          linkTargetsCalls += 1;
          return Promise.resolve(
            jsonResponse(200, {
              json: {
                projects: [{ id: PROJECT_ID, name: 'Dự án A' }],
                parties: [{ id: PARTY_ID, name: 'Khách hàng A' }],
              },
            }),
          );
        }
        return null;
      },
    });
    try {
      await waitForUi(() => {
        expect(uiKey.getById('link-project')).toBeDefined();
        expect(linkTargetsCalls).toBe(1);
      });

      // Change raw bearer token string while keeping the same tokenId: cache key must match and NOT refetch.
      const stateRef = uiKey.storageData['ludy-extension-state'] as {
        accounts: Record<string, { token: string; tokenId?: string }>;
      };
      stateRef.accounts.org1!.token = 'crx_test_1_different_secret';
      uiKey.getById('mode-todo')!.click();
      await settle();
      expect(linkTargetsCalls).toBe(1);

      // Rotate tokenId on /me: cache key must change and refetch linkTargets.
      currentTokenId = 'tok-1-rotated';
      stateRef.accounts.org1!.tokenId = 'tok-1-rotated';
      uiKey.getById('mode-note')!.click();
      await waitForUi(() => {
        expect(linkTargetsCalls).toBe(2);
      });
    } finally {
      await uiKey.cleanup();
    }

    // Part 2: late org1 linkTargets response after switching to org2 cannot clear org2's selected projectId/partyId.
    const org1LinkDeferred = createDeferred<Response>();
    let org1LinkCalls = 0;
    const uiCrossOrg = await mountPopup({
      multiOrg: true,
      meScopes: ['meetings', 'notes'],
      meFeatures: { meetings: true, agenda: false, notes: true },
      fetchHandler: (url, init) => {
        if (url.endsWith('/api/rpc/meetings/linkTargets')) {
          const auth = new Headers(init?.headers).get('authorization');
          if (auth === 'Bearer crx_test_1') {
            org1LinkCalls += 1;
            // Fail first org1 request transiently so initial DOM mounts #org/#mode-todo, then hold the 2nd org1 request.
            if (org1LinkCalls === 1) return Promise.resolve(jsonResponse(500, {}));
            return org1LinkDeferred.promise;
          }
          return Promise.resolve(
            jsonResponse(200, {
              json: {
                projects: [{ id: PROJECT_ID, name: 'Dự án Org 2' }],
                parties: [{ id: PARTY_ID, name: 'Khách hàng Org 2' }],
              },
            }),
          );
        }
        return null;
      },
    });
    try {
      await waitForUi(() => {
        expect(org1LinkCalls).toBe(1);
        expect(uiCrossOrg.getById('org')).toBeDefined();
        expect(uiCrossOrg.getById('mode-todo')).toBeDefined();
      });

      // Trigger a 2nd org1 render whose linkTargets stays in flight while we switch to org2.
      uiCrossOrg.getById('mode-todo')!.click();
      await waitForUi(() => {
        expect(org1LinkCalls).toBe(2);
      });

      uiCrossOrg.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        expect(uiCrossOrg.getById('link-project')).toBeDefined();
        expect(uiCrossOrg.getById('link-party')).toBeDefined();
      });

      uiCrossOrg.getById('link-project')!.selectOption(PROJECT_ID);
      uiCrossOrg.getById('link-party')!.selectOption(PARTY_ID);

      // Resolve org1's late linkTargets (which lacks org2's IDs): org2's draft links must remain intact.
      org1LinkDeferred.resolve(
        jsonResponse(200, {
          json: {
            projects: [{ id: '99999999-9999-4999-8999-999999999999', name: 'Dự án Org 1' }],
            parties: [],
          },
        }),
      );
      await settle();

      uiCrossOrg.getById('title')!.setValue('Cuộc họp Org 2');
      uiCrossOrg.getById('start')!.click();
      await waitForUi(() => {
        expect(uiCrossOrg.sentMessages).toHaveLength(1);
      });
      expect(uiCrossOrg.sentMessages[0]).toMatchObject({
        type: 'start',
        projectId: PROJECT_ID,
        partyId: PARTY_ID,
      });
    } finally {
      await uiCrossOrg.cleanup();
    }

    // Part 3: external storage switch mid-linkTargets prevents stale org1 targets from rendering into the active render pass.
    const extSwitchLinkDeferred = createDeferred<Response>();
    let extSwitchCalled = false;
    const uiExternalSwitch = await mountPopup({
      multiOrg: true,
      fetchHandler: (url) => {
        if (url.endsWith('/api/rpc/meetings/linkTargets')) {
          extSwitchCalled = true;
          return extSwitchLinkDeferred.promise;
        }
        return null;
      },
    });
    try {
      await waitForUi(() => {
        expect(extSwitchCalled).toBe(true);
      });

      const stored = uiExternalSwitch.storageData['ludy-extension-state'] as { activeOrg: string | null };
      stored.activeOrg = 'org2';
      extSwitchLinkDeferred.resolve(
        jsonResponse(200, {
          json: {
            projects: [{ id: PROJECT_ID, name: 'Dự án Org 1 không được lộ' }],
            parties: [{ id: PARTY_ID, name: 'Khách hàng Org 1 không được lộ' }],
          },
        }),
      );
      await waitForUi(() => {
        expect(uiExternalSwitch.getById('start')).toBeDefined();
      });
      expect(uiExternalSwitch.getById('link-project')).toBeUndefined();
      expect(uiExternalSwitch.getById('link-party')).toBeUndefined();
    } finally {
      await uiExternalSwitch.cleanup();
    }
  });

  it('guards turnOn and enableAutoDetect against starting === true and fences turnOn/enableAutoDetect/turnOff across account switches (#10291)', async () => {
    // Part 1: enableAutoDetect is blocked while startRecording is in flight (starting === true).
    const startDeferred = createDeferred<unknown>();
    let autoDetectRequestCalls = 0;
    const uiStarting = await mountPopup({
      permissionsContains: async ({ permissions = [] }) => !permissions.includes('scripting'),
      permissionsRequest: async () => {
        autoDetectRequestCalls += 1;
        return true;
      },
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'start') return startDeferred.promise;
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(uiStarting.getById('enable-auto-detect')).toBeDefined();
        expect(uiStarting.getById('start')).toBeDefined();
      });
      uiStarting.getById('title')!.setValue('Cuộc họp đang khởi động');
      uiStarting.getById('start')!.click();
      expect(uiStarting.getById('enable-auto-detect')?.disabled).toBe(true);

      uiStarting.getById('enable-auto-detect')!.click();
      await settle();
      expect(autoDetectRequestCalls).toBe(0);

      startDeferred.resolve({ ok: false, reason: 'device' });
      await waitForUi(() => {
        expect(uiStarting.getById('enable-auto-detect')?.disabled).toBe(false);
      });
    } finally {
      await uiStarting.cleanup();
    }

    // Part 2: turnOn drops saveState, mic.html tab creation, and denied notices when org switches mid-prompt.
    const turnOnGrantDeferred = createDeferred<boolean>();
    const turnOnDenyDeferred = createDeferred<boolean>();
    let turnOnPromptCount = 0;
    const uiTurnOn = await mountPopup({
      multiOrg: true,
      meetingsEnabled: false,
      micPermissionState: 'prompt',
      permissionsContains: async () => false,
      permissionsRequest: async () => {
        turnOnPromptCount += 1;
        return turnOnPromptCount === 1 ? turnOnGrantDeferred.promise : turnOnDenyDeferred.promise;
      },
    });
    try {
      await waitForUi(() => {
        expect(uiTurnOn.getById('meetings-on')).toBeDefined();
        expect(uiTurnOn.getById('org')).toBeDefined();
      });

      // Grant path: switch org1 -> org2 mid-prompt; storage must stay disabled and mic.html must NOT open.
      uiTurnOn.getById('meetings-on')!.click();
      await waitForUi(() => {
        expect(turnOnPromptCount).toBe(1);
      });
      uiTurnOn.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        const saved = uiTurnOn.storageData['ludy-extension-state'] as { activeOrg: string | null };
        expect(saved.activeOrg).toBe('org2');
      });

      turnOnGrantDeferred.resolve(true);
      await waitForUi(() => {
        expect(uiTurnOn.getById('meetings-on')?.disabled).toBe(false);
      });
      await settle();
      const afterGrantState = uiTurnOn.storageData['ludy-extension-state'] as { enabled: { meetings?: boolean } };
      expect(Boolean(afterGrantState.enabled.meetings)).toBe(false);
      expect(uiTurnOn.createdTabs).toEqual([]);
      expect(uiTurnOn.alerts()).toEqual([]);

      // Deny path: switch org2 -> org1 mid-prompt; denied notice must NOT leak to org1.
      uiTurnOn.getById('meetings-on')!.click();
      await waitForUi(() => {
        expect(turnOnPromptCount).toBe(2);
      });
      uiTurnOn.getById('org')!.selectOption('org1');
      await waitForUi(() => {
        const saved = uiTurnOn.storageData['ludy-extension-state'] as { activeOrg: string | null };
        expect(saved.activeOrg).toBe('org1');
      });

      turnOnDenyDeferred.resolve(false);
      await waitForUi(() => {
        expect(uiTurnOn.getById('meetings-on')?.disabled).toBe(false);
      });
      await settle();
      expect(uiTurnOn.alerts()).toEqual([]);
    } finally {
      await uiTurnOn.cleanup();
    }

    // Part 3: enableAutoDetect drops stale denial notice when org switches mid-prompt.
    const autoDetectDeferred = createDeferred<boolean>();
    let autoDetectPrompted = false;
    const uiAutoDetect = await mountPopup({
      multiOrg: true,
      permissionsContains: async ({ permissions = [] }) => !permissions.includes('scripting'),
      permissionsRequest: async () => {
        autoDetectPrompted = true;
        return autoDetectDeferred.promise;
      },
    });
    try {
      await waitForUi(() => {
        expect(uiAutoDetect.getById('enable-auto-detect')).toBeDefined();
        expect(uiAutoDetect.getById('org')).toBeDefined();
      });
      uiAutoDetect.getById('enable-auto-detect')!.click();
      await waitForUi(() => {
        expect(autoDetectPrompted).toBe(true);
      });
      uiAutoDetect.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        const saved = uiAutoDetect.storageData['ludy-extension-state'] as { activeOrg: string | null };
        expect(saved.activeOrg).toBe('org2');
      });
      autoDetectDeferred.resolve(false);
      await waitForUi(() => {
        expect(uiAutoDetect.getById('enable-auto-detect')?.disabled).toBe(false);
      });
      await settle();
      expect(uiAutoDetect.alerts()).toEqual([]);
    } finally {
      await uiAutoDetect.cleanup();
    }

    // Part 4: turnOff drops storage clears and feature disable when org switches mid-permission-remove.
    const turnOffDeferred = createDeferred<boolean>();
    let turnOffRemoveCalled = false;
    const removedStorageKeys: string[] = [];
    const uiTurnOff = await mountPopup({
      multiOrg: true,
      meetingsEnabled: true,
      permissionsRemove: async () => {
        turnOffRemoveCalled = true;
        return turnOffDeferred.promise;
      },
      storageRemoveHook: (key) => {
        removedStorageKeys.push(key);
      },
    });
    try {
      uiTurnOff.storageData[LAST_CONSENT_METHOD_KEY] = 'in_writing';
      uiTurnOff.storageData[LAST_SUMMARY_TEMPLATE_KEY] = 'customer';
      await waitForUi(() => {
        expect(uiTurnOff.getById('meetings-off')).toBeDefined();
        expect(uiTurnOff.getById('org')).toBeDefined();
      });

      uiTurnOff.getById('meetings-off')!.click();
      await waitForUi(() => {
        expect(turnOffRemoveCalled).toBe(true);
      });

      uiTurnOff.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        const saved = uiTurnOff.storageData['ludy-extension-state'] as { activeOrg: string | null };
        expect(saved.activeOrg).toBe('org2');
      });

      turnOffDeferred.resolve(true);
      await waitForUi(() => {
        expect(uiTurnOff.getById('meetings-off')?.disabled).toBe(false);
      });
      await settle();
      const afterTurnOffState = uiTurnOff.storageData['ludy-extension-state'] as { enabled: { meetings?: boolean } };
      expect(afterTurnOffState.enabled.meetings).toBe(true);
      expect(uiTurnOff.storageData[LAST_CONSENT_METHOD_KEY]).toBe('in_writing');
      expect(uiTurnOff.storageData[LAST_SUMMARY_TEMPLATE_KEY]).toBe('customer');
      expect(removedStorageKeys).not.toContain(LAST_CONSENT_METHOD_KEY);
      expect(removedStorageKeys).not.toContain(LAST_SUMMARY_TEMPLATE_KEY);
    } finally {
      await uiTurnOff.cleanup();
    }
  });

  it('guards fillTitle against starting === true, strips control/bidi chars, and clamps by Unicode code points without splitting surrogate pairs (#10291)', async () => {
    const startDeferred = createDeferred<unknown>();
    const rawDirtyTitle = `\u0000\u202E${'a'.repeat(198)}\r\n😀\u2066TRAILING_OVERFLOW`;
    const expectedCleanTitle = `${'a'.repeat(198)} 😀`;
    const startsAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const endsAt = new Date(Date.now() + 40 * 60_000).toISOString();

    const ui = await mountPopup({
      meScopes: ['meetings', 'agenda'],
      meFeatures: { meetings: true, agenda: true, notes: false },
      agendaNextOverride: async () => ({
        enabled: true,
        events: [
          {
            id: AGENDA_ID,
            title: rawDirtyTitle,
            startsAt,
            endsAt,
            joinHost: 'meet.google.com',
          },
          {
            id: PREV_MEETING_ID,
            title: 'Cuộc họp khác không được ghi đè',
            startsAt,
            endsAt,
            joinHost: 'meet.google.com',
          },
        ],
      }),
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'start') return startDeferred.promise;
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(ui.findByClass('agenda-record')).toHaveLength(2);
      });

      const [firstAgendaBtn] = ui.findByClass('agenda-record');
      firstAgendaBtn!.click();
      await waitForUi(() => {
        expect(ui.getById('title')?.value).toBe(expectedCleanTitle);
      });

      const filled = ui.getById('title')!.value;
      expect(Array.from(filled)).toHaveLength(200);
      expect(filled.length).toBe(201);
      expect(filled.isWellFormed()).toBe(true);
      expect(filled.endsWith('😀')).toBe(true);
      expect(filled).not.toMatch(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);

      // Start recording (hold in flight) and click the second agenda fill button: must bail cleanly.
      ui.getById('start')!.click();
      expect(ui.getById('start')?.disabled).toBe(true);
      const [, secondAgendaBtn] = ui.findByClass('agenda-record');
      secondAgendaBtn!.click();
      await settle();

      expect(ui.getById('title')?.value).toBe(expectedCleanTitle);
      expect(ui.getById('start')?.disabled).toBe(true);
      expect(ui.getById('start')?.textContentValue()).toBe(VIETNAMESE.starting);

      startDeferred.resolve({ ok: false, reason: 'device' });
      await waitForUi(() => {
        expect(ui.getById('start')?.disabled).toBe(false);
      });
    } finally {
      await ui.cleanup();
    }
  });

  it('cancels in-flight redetectMeetingTitle on manual #title edits, clearing, #quick-title clicks, and cross-org switches (#10291)', async () => {
    // Part 1: typing, clearing, and clicking #quick-title cancel an in-flight redetect without stranding #live-redetect disabled.
    const d1 = createDeferred<Array<{ result?: unknown }>>();
    const d2 = createDeferred<Array<{ result?: unknown }>>();
    const d3 = createDeferred<Array<{ result?: unknown }>>();
    let scriptCalls = 0;
    const ui1 = await mountPopup({
      tabsQuery: async () => [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet - Sync' }],
      scriptingExecute: async () => {
        scriptCalls += 1;
        if (scriptCalls === 1) return [{ result: 'Sync' }];
        if (scriptCalls === 2) return d1.promise;
        if (scriptCalls === 3) return d2.promise;
        return d3.promise;
      },
    });
    try {
      await waitForUi(() => {
        expect(ui1.getById('live-redetect')).toBeDefined();
        expect(ui1.getById('title')?.value).toBe('Sync');
      });

      // Manual typing cancels in-flight redetect #1 and restores #live-redetect immediately.
      ui1.getById('live-redetect')!.click();
      await waitForUi(() => {
        expect(scriptCalls).toBe(2);
        expect(ui1.getById('live-redetect')?.disabled).toBe(true);
      });
      ui1.getById('title')!.setValue('Tên tự nhập');
      expect(ui1.getById('live-redetect')?.disabled).toBe(false);
      expect(ui1.getById('live-redetect')?.textContentValue()).toBe(VIETNAMESE.liveRedetect);

      d1.resolve([{ result: 'Phòng trễ 1' }]);
      await settle();
      expect(ui1.getById('title')?.value).toBe('Tên tự nhập');
      expect(ui1.getById('live-redetect-status')?.hidden).toBe(true);

      // Clearing #title cancels in-flight redetect #2.
      ui1.getById('live-redetect')!.click();
      await waitForUi(() => {
        expect(scriptCalls).toBe(3);
      });
      ui1.getById('title')!.setValue('');
      expect(ui1.getById('live-redetect')?.disabled).toBe(false);

      d2.resolve([{ result: 'Phòng trễ 2' }]);
      await settle();
      expect(ui1.getById('title')?.value).toBe('');
      expect(ui1.getById('live-redetect-status')?.hidden).toBe(true);

      // Clicking #quick-title cancels in-flight redetect #3.
      ui1.getById('live-redetect')!.click();
      await waitForUi(() => {
        expect(scriptCalls).toBe(4);
      });
      ui1.getById('quick-title')!.click();
      const quickValue = ui1.getById('title')!.value;
      expect(quickValue.startsWith('Cuộc họp ')).toBe(true);
      expect(ui1.getById('live-redetect')?.disabled).toBe(false);

      d3.resolve([{ result: 'Phòng trễ 3' }]);
      await settle();
      expect(ui1.getById('title')?.value).toBe(quickValue);
      expect(ui1.getById('live-redetect-status')?.hidden).toBe(true);
    } finally {
      await ui1.cleanup();
    }

    // Part 2: external account switch mid-redetect prevents stale org1 room title/status/cache from leaking into org2.
    const crossOrgDeferred = createDeferred<Array<{ result?: unknown }>>();
    let crossOrgCalls = 0;
    const ui2 = await mountPopup({
      multiOrg: true,
      tabsQuery: async () => [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet - Sync' }],
      scriptingExecute: async () => {
        crossOrgCalls += 1;
        if (crossOrgCalls === 1) return [{ result: 'Org 1 Initial' }];
        if (crossOrgCalls === 2) return crossOrgDeferred.promise;
        return [{ result: 'Org 2 Fresh Room' }];
      },
    });
    try {
      await waitForUi(() => {
        expect(ui2.getById('live-redetect')).toBeDefined();
        expect(ui2.getById('title')?.value).toBe('Org 1 Initial');
      });

      ui2.getById('live-redetect')!.click();
      await waitForUi(() => {
        expect(crossOrgCalls).toBe(2);
      });

      // Simulate external storage switch to org2 without bumping redetectOpSeq first.
      const stored = ui2.storageData['ludy-extension-state'] as { activeOrg: string | null };
      stored.activeOrg = 'org2';
      crossOrgDeferred.resolve([{ result: 'Org 1 Stale Secret' }]);

      await waitForUi(() => {
        expect(ui2.getById('title')?.value).toBe('Org 2 Fresh Room');
      });
      expect(ui2.getById('title')?.value).not.toBe('Org 1 Stale Secret');
      expect(ui2.getById('live-redetect-status')?.hidden).toBe(true);
    } finally {
      await ui2.cleanup();
    }
  });

  it('fences startRecording across external account switches, falls back cleanly on unknown held.kind, and catches finally render rejections (#10291)', async () => {
    // Part 1: external org switch mid-startRecording drops strictOrg flip and consentPolicy notice.
    const consentPolicyDeferred = createDeferred<unknown>();
    let consentStartCalled = false;
    const uiPolicy = await mountPopup({
      multiOrg: true,
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'start') {
          consentStartCalled = true;
          return consentPolicyDeferred.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(uiPolicy.getById('start')).toBeDefined();
      });
      uiPolicy.getById('title')!.setValue('Cuộc họp Org 1');
      uiPolicy.getById('start')!.click();
      await waitForUi(() => {
        expect(consentStartCalled).toBe(true);
      });

      const stored = uiPolicy.storageData['ludy-extension-state'] as { activeOrg: string | null };
      stored.activeOrg = 'org2';
      consentPolicyDeferred.resolve({ ok: false, reason: 'consentPolicy' });

      await waitForUi(() => {
        expect(uiPolicy.getById('start')?.textContentValue()).toBe(VIETNAMESE.start);
        expect(uiPolicy.getById('start')?.disabled).toBe(false);
      });
      expect(uiPolicy.getById('method')).toBeUndefined();
      expect(uiPolicy.getById('strict-note')).toBeUndefined();
      expect(uiPolicy.alerts()).toEqual([]);
    } finally {
      await uiPolicy.cleanup();
    }

    // Part 2: external org switch mid-startRecording drops lastConsentMethod/lastSummaryTemplate persistence on reply.ok === true.
    const okStartDeferred = createDeferred<unknown>();
    let okStartCalled = false;
    const uiPersist = await mountPopup({
      multiOrg: true,
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'start') {
          okStartCalled = true;
          return okStartDeferred.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(uiPersist.getById('summary-template')).toBeDefined();
      });
      uiPersist.getById('title')!.setValue('Họp khách hàng Org 1');
      uiPersist.getById('summary-template')!.selectOption('customer');
      uiPersist.getById('start')!.click();
      await waitForUi(() => {
        expect(okStartCalled).toBe(true);
      });

      const stored = uiPersist.storageData['ludy-extension-state'] as { activeOrg: string | null };
      stored.activeOrg = 'org2';
      okStartDeferred.resolve({ ok: true, meetingId: MEETING_B, startedAt: Date.now(), micMissing: false });
      await settle();

      expect(uiPersist.storageData[LAST_SUMMARY_TEMPLATE_KEY]).toBeUndefined();
      expect(uiPersist.storageData[LAST_CONSENT_METHOD_KEY]).toBeUndefined();
    } finally {
      await uiPersist.cleanup();
    }

    // Part 3: unknown reply.held.kind (including prototype keys) renders captureRunningUnknown and never "undefined".
    let heldKindToReturn = 'mobile';
    let unknownKindCalls = 0;
    const uiUnknownKind = await mountPopup({
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'start') {
          unknownKindCalls += 1;
          return {
            ok: false,
            reason: 'captureRunning',
            held: { kind: heldKindToReturn, since: '2026-12-19T10:30:00Z' },
          };
        }
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(uiUnknownKind.getById('start')).toBeDefined();
      });
      uiUnknownKind.getById('title')!.setValue('Họp kiểm tra kind lạ');
      uiUnknownKind.getById('start')!.click();
      await waitForUi(() => {
        expect(unknownKindCalls).toBe(1);
        expect(uiUnknownKind.getById('start')?.disabled).toBe(false);
        expect(uiUnknownKind.alerts()).toEqual([VIETNAMESE.blockers.captureRunningUnknown]);
      });
      expect(uiUnknownKind.alerts()[0]).not.toContain('undefined');

      heldKindToReturn = 'toString';
      uiUnknownKind.getById('start')!.click();
      await waitForUi(() => {
        expect(unknownKindCalls).toBe(2);
        expect(uiUnknownKind.getById('start')?.disabled).toBe(false);
      });
      expect(uiUnknownKind.alerts()).toEqual([VIETNAMESE.blockers.captureRunningUnknown]);
      expect(uiUnknownKind.alerts()[0]).not.toContain('function');
    } finally {
      await uiUnknownKind.cleanup();
    }

    // Part 4: rejected render() inside startRecording finally does not trigger an unhandledRejection.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    let failFinallyRender = false;
    let renderGetThrew = 0;
    const uiFinally = await mountPopup({
      storageGetHook: (keys) => {
        if (failFinallyRender && keys === RECORDING_KEY) {
          renderGetThrew += 1;
          throw new Error('simulated finally render storage failure');
        }
      },
      sendMessage: async (msg) => {
        const req = msg as { type?: string };
        if (req.type === 'start') {
          failFinallyRender = true;
          return { ok: false, reason: 'device' };
        }
        return { ok: false, reason: 'idle' };
      },
    });
    try {
      await waitForUi(() => {
        expect(uiFinally.getById('start')).toBeDefined();
      });
      uiFinally.getById('title')!.setValue('Họp lỗi render finally');
      uiFinally.getById('start')!.click();
      await waitForUi(() => {
        expect(renderGetThrew).toBeGreaterThanOrEqual(1);
      });
      await settle();
      expect(unhandled).toEqual([]);
      expect(uiFinally.getById('start')?.disabled).toBe(false);
      expect(uiFinally.getById('start')?.textContentValue()).toBe(VIETNAMESE.start);
      expect(uiFinally.getById('start')?.attributes['aria-busy']).toBeUndefined();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await uiFinally.cleanup();
    }
  });
});
