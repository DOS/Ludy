// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #9537: visible #popup-notice above #start with scrollIntoView,
// starting busy guard + activeTab.isJustGranted() check, offscreen cold-start retry &
// AUDIO_PLAYBACK reason & 401 -> signedOut, offscreen rejection fallback, AudioContext.resume(),
// and MediaRecorder keepVideo fallback + zero-video-track guard.
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '../src/api.ts';
import { capturePlan, recorderMimeCandidates } from '../src/capture-plan.ts';
import { startCapture, type CaptureDeps, type CaptureParams } from '../src/capture-run.ts';
import { RECORDING_KEY } from '../src/messages.ts';
import { RECENT_MEETINGS_KEY, recentMeetingsAccountKey } from '../src/recent-meetings.ts';
import { VIETNAMESE } from '../src/strings.ts';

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
  children: Array<FakeNode | string>;
  listeners: Map<string, Array<(event?: unknown) => void>>;
  isConnected: boolean;
  scrollIntoViewCalls: unknown[];
  textContent: string;
  setAttribute: (k: string, v: string) => void;
  removeAttribute: (k: string) => void;
  append: (...items: Array<FakeNode | string>) => void;
  replaceChildren: (...items: Array<FakeNode | string>) => void;
  addEventListener: (event: string, cb: (event?: unknown) => void) => void;
  after: (...items: Array<FakeNode | string>) => void;
  remove: () => void;
  focus: () => void;
  scrollIntoView: (options?: unknown) => void;
  click: () => void;
  setChecked: (next: boolean) => void;
  setValue: (next: string) => void;
  selectOption: (next: string) => void;
  textContentValue: () => string;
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
    scrollIntoViewCalls: [],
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
      rebuildIds(node, idMap);
    },
    addEventListener(event, cb) {
      const list = node.listeners.get(event) ?? [];
      list.push(cb);
      node.listeners.set(event, list);
    },
    after() {},
    remove() {},
    focus() {},
    scrollIntoView(options) {
      node.scrollIntoViewCalls.push(options);
    },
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

function countById(root: FakeNode, id: string): number {
  let count = 0;
  const visit = (n: FakeNode) => {
    if (n.id === id) count += 1;
    for (const c of n.children) {
      if (typeof c !== 'string') visit(c);
    }
  };
  visit(root);
  return count;
}

function findParentOf(root: FakeNode, target: FakeNode): FakeNode | null {
  for (const child of root.children) {
    if (child === target) return root;
    if (typeof child !== 'string') {
      const nested = findParentOf(child, target);
      if (nested) return nested;
    }
  }
  return null;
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

async function waitForUi(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 2_000, interval: 5 });
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe('popup start recording UX, banner placement, and activeTab guard (#9537)', () => {
  const mountedRoots: FakeNode[] = [];

  afterEach(async () => {
    for (const r of mountedRoots.splice(0)) r.replaceChildren();
    await settle();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function mountPopup(opts: {
    initialPermissions?: string[];
    initialEnabled?: Record<string, boolean>;
    scopes?: string[];
    features?: { meetings?: boolean; notes?: boolean; agenda?: boolean };
    multiOrg?: boolean;
    getMediaStreamId?: () => Promise<string>;
    sendMessage?: (msg: unknown) => Promise<unknown>;
    extraStorage?: Record<string, unknown>;
  }) {
    vi.resetModules();
    const held = new Set<string>(opts.initialPermissions ?? ['offscreen', 'tabCapture', 'activeTab']);
    const accounts: Record<string, unknown> = {
      org1: {
        orgId: 'org1',
        orgSlug: 'cong-ty-1',
        token: 'crx_test_1',
        expiresAt: '2027-01-01T00:00:00Z',
        tokenId: 'tok-1',
      },
      ...(opts.multiOrg
        ? {
            org2: {
              orgId: 'org2',
              orgSlug: 'cong-ty-2',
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
        activeOrg: 'org1',
        enabled: opts.initialEnabled ?? { meetings: true },
      },
      ...opts.extraStorage,
    };
    const idMap = new Map<string, FakeNode>();
    const root = makeFakeNode('div', idMap);
    root.isConnected = true;
    root.setAttribute('id', 'root');
    mountedRoots.push(root);

    const streamIdCalls: number[] = [];
    const sentMessages: unknown[] = [];

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
      createElement: (tag: string) => makeFakeNode(tag, idMap),
    });
    vi.stubGlobal('IDBKeyRange', {
      bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
    });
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
            objectStore: () => ({
              getAll: () => {
                const req = {
                  result: [] as unknown[],
                  onsuccess: null as null | (() => void),
                  onerror: null,
                };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const req = {
          result: db,
          onupgradeneeded: null,
          onsuccess: null as null | (() => void),
          onerror: null,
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
        const isOrg2 = auth === 'Bearer crx_test_2';
        return new Response(
          JSON.stringify({
            tokenId: isOrg2 ? 'tok-2' : 'tok-1',
            orgId: isOrg2 ? 'org2' : 'org1',
            scopes: opts.scopes ?? ['meetings'],
            expiresAt: '2027-01-01T00:00:00Z',
            features: opts.features ?? { meetings: true, agenda: false, notes: false },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/rpc/meetings/extensionStatus')) {
        return new Response(
          JSON.stringify({
            json: {
              meetingId: '11111111-1111-4111-8111-111111111111',
              status: 'completed',
              keepVideo: false,
              liveNotes: false,
              hasAudio: true,
              hasVideo: false,
              lengthSeconds: 120,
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
        sendMessage: async (msg: unknown) => {
          sentMessages.push(msg);
          if (opts.sendMessage) return opts.sendMessage(msg);
          return { ok: false, reason: 'setup' };
        },
      },
      tabCapture: {
        getMediaStreamId: async ({ targetTabId }: { targetTabId: number }) => {
          streamIdCalls.push(targetTabId);
          if (opts.getMediaStreamId) return opts.getMediaStreamId();
          return 'stream-1';
        },
      },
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
          get: async () => ({}),
          set: async () => undefined,
          remove: async () => undefined,
        },
      },
      permissions: {
        contains: async ({ permissions = [] }: { permissions?: string[] }) => permissions.every((p) => held.has(p)),
        request: async ({ permissions = [] }: { permissions?: string[] }) => {
          for (const p of permissions) held.add(p);
          return true;
        },
        remove: async () => true,
      },
      tabs: {
        query: async () => [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet' }],
        create: async () => undefined,
      },
    });

    await import('../src/popup.ts');
    return {
      root,
      held,
      storageData,
      streamIdCalls,
      sentMessages,
      getById: (id: string) => idMap.get(id),
      buttonsNamed: (label: string) => findButtonsByText(root, label),
      countNotices: () => countById(root, 'popup-notice'),
    };
  }

  it('places #popup-notice right above #start (before Turn off, #agenda-ask, and #recent-meetings) and scrolls it into view', async () => {
    const recentKey = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org1',
      tokenId: 'tok-1',
    })!;
    const ui = await mountPopup({
      extraStorage: {
        [RECENT_MEETINGS_KEY]: {
          v: 1,
          accounts: {
            [recentKey]: [
              {
                meetingId: '11111111-1111-4111-8111-111111111111',
                title: 'Recent Call',
                recordedAtMs: Date.now() - 60_000,
                lengthSeconds: 120,
                status: 'completed',
              },
            ],
          },
        },
      },
    });

    await waitForUi(() => {
      expect(ui.getById('start')).toBeDefined();
      expect(ui.getById('recent-meetings')).toBeDefined();
    });

    ui.getById('title')!.setValue('Weekly Sync');
    ui.getById('method')!.selectOption('in_call_chat');
    ui.getById('agreed')!.setChecked(true);
    ui.getById('start')!.click();

    await waitForUi(() => {
      expect(ui.getById('popup-notice')).toBeDefined();
    });

    const noticeEl = ui.getById('popup-notice')!;
    const startBtn = ui.getById('start')!;
    const startHint = ui.getById('start-hint')!;
    const turnOffBtn = ui.buttonsNamed(VIETNAMESE.meetingsOff)[0]!;
    const card = findParentOf(ui.root, startBtn)!;
    const shell = ui.root.children[0] as FakeNode;
    const recentSection = ui.getById('recent-meetings')!;
    const agendaAsk = ui.getById('agenda-ask')!;

    expect(ui.countNotices()).toBe(1);
    expect(noticeEl.textContentValue()).toBe(VIETNAMESE.blockers.setup);
    expect(noticeEl.scrollIntoViewCalls).toEqual([{ block: 'nearest' }]);
    expect(card.children.indexOf(startHint)).toBeLessThan(card.children.indexOf(noticeEl));
    expect(card.children.indexOf(noticeEl)).toBeLessThan(card.children.indexOf(startBtn));
    expect(card.children.indexOf(startBtn)).toBeLessThan(card.children.indexOf(turnOffBtn));
    expect(shell.children.indexOf(card)).toBeLessThan(shell.children.indexOf(agendaAsk));
    expect(shell.children.indexOf(card)).toBeLessThan(shell.children.indexOf(recentSection));
  });

  it('guards startRecording() with disabled loading state on #start, prevents double-click, and resets on org switch', async () => {
    let resolveStart!: (value: unknown) => void;
    const ui = await mountPopup({
      multiOrg: true,
      sendMessage: () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    });

    await waitForUi(() => {
      expect(ui.getById('start')).toBeDefined();
    });

    ui.getById('title')!.setValue('Double Click Guard');
    ui.getById('method')!.selectOption('in_call_chat');
    ui.getById('agreed')!.setChecked(true);

    const startBtn = ui.getById('start')!;
    startBtn.click();
    expect(startBtn.disabled).toBe(true);
    expect(startBtn.textContentValue()).toBe(VIETNAMESE.starting);
    expect(startBtn.attributes['aria-busy']).toBe('true');

    // Second click while in flight must be ignored cleanly.
    startBtn.click();
    await waitForUi(() => {
      expect(ui.sentMessages).toHaveLength(1);
    });
    expect(ui.streamIdCalls).toHaveLength(1);

    // Switching org while start is in flight clears starting state and prevents stale completion from affecting new org.
    ui.getById('org')!.selectOption('org2');
    await waitForUi(() => {
      const nextStart = ui.getById('start');
      expect(nextStart).toBeDefined();
      expect(nextStart?.textContentValue()).toBe(VIETNAMESE.start);
    });

    resolveStart({ ok: false, reason: 'busy' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ui.getById('popup-notice')).toBeUndefined();
    expect(ui.getById('start')?.textContentValue()).toBe(VIETNAMESE.start);
  });

  it('surfaces localized reopen prompt when activeTab was just granted in the same popup open', async () => {
    const ui = await mountPopup({
      initialPermissions: [],
      initialEnabled: {},
    });

    await waitForUi(() => {
      expect(ui.buttonsNamed(VIETNAMESE.meetingsOn)).toHaveLength(1);
    });

    ui.buttonsNamed(VIETNAMESE.meetingsOn)[0]!.click();
    await waitForUi(() => {
      expect(ui.getById('start')).toBeDefined();
    });

    ui.getById('title')!.setValue('First Enable Call');
    ui.getById('method')!.selectOption('in_call_chat');
    ui.getById('agreed')!.setChecked(true);
    ui.getById('start')!.click();

    await waitForUi(() => {
      expect(ui.getById('popup-notice')).toBeDefined();
    });

    expect(ui.getById('popup-notice')!.textContentValue()).toBe(VIETNAMESE.meetingsReopenRequired);
    expect(ui.streamIdCalls).toEqual([]);
    expect(ui.sentMessages).toEqual([]);
    expect(ui.getById('start')!.disabled).toBe(false);
    expect(ui.getById('start')!.textContentValue()).toBe(VIETNAMESE.start);
  });

  it('places #popup-notice inside #notes-capture when Notes tab is active on dual-tab popup', async () => {
    const ui = await mountPopup({
      scopes: ['meetings', 'notes'],
      features: { meetings: true, notes: true },
    });

    await waitForUi(() => {
      expect(ui.getById('tab-notes')).toBeDefined();
    });

    ui.getById('tab-notes')!.click();
    ui.getById('capture-save')!.click();

    await waitForUi(() => {
      expect(ui.getById('popup-notice')).toBeDefined();
    });

    expect(ui.countNotices()).toBe(1);
    const noticeEl = ui.getById('popup-notice')!;
    const notesCapture = ui.getById('notes-capture')!;
    expect(findParentOf(ui.root, noticeEl)).toBe(notesCapture);
    expect(noticeEl.textContentValue()).toBe(VIETNAMESE.captureTitleRequired);
  });

  it('shows active recording banner when org switch occurs mid-start and start still succeeds, and renders videoMissing warning', async () => {
    let resolveStart!: (value: unknown) => void;
    let ui!: Awaited<ReturnType<typeof mountPopup>>;
    ui = await mountPopup({
      multiOrg: true,
      sendMessage: () =>
        new Promise((resolve) => {
          resolveStart = (reply) => {
            if (typeof reply === 'object' && reply !== null && (reply as { ok?: boolean }).ok) {
              ui.storageData[RECORDING_KEY] = {
                meetingId: 'mtg-org1',
                title: 'Org 1 Call',
                startedAt: Date.now(),
                keepVideo: false,
                micMissing: false,
                orgId: 'org1',
                address: 'https://api.ludy.vn',
                tokenId: 'tok-1',
              };
            }
            resolve(reply);
          };
        }),
    });

    await waitForUi(() => {
      expect(ui.getById('start')).toBeDefined();
    });

    ui.getById('title')!.setValue('Org 1 Call');
    ui.getById('method')!.selectOption('in_call_chat');
    ui.getById('agreed')!.setChecked(true);
    ui.getById('start')!.click();

    await waitForUi(() => {
      expect(ui.sentMessages).toHaveLength(1);
    });

    ui.getById('org')!.selectOption('org2');
    await waitForUi(() => {
      expect(ui.getById('start')?.textContentValue()).toBe(VIETNAMESE.start);
    });

    resolveStart({ ok: true, meetingId: 'mtg-org1', startedAt: Date.now(), micMissing: false });
    await waitForUi(() => {
      expect(ui.getById('stop-recording')).toBeDefined();
    });
    expect(ui.root.textContentValue()).toContain(VIETNAMESE.recordingOtherOrg);
  });

  it('renders videoMissing warning inside .rec-card for same-org active recording', async () => {
    const sameOrgUi = await mountPopup({
      extraStorage: {
        [RECORDING_KEY]: {
          meetingId: 'mtg-video-warn',
          title: 'Video Fallback Call',
          startedAt: Date.now(),
          keepVideo: false,
          micMissing: false,
          videoMissing: true,
          orgId: 'org1',
          address: 'https://api.ludy.vn',
          tokenId: 'tok-1',
        },
      },
    });
    await waitForUi(() => {
      expect(sameOrgUi.getById('rec-video-missing')).toBeDefined();
    });
    expect(sameOrgUi.getById('rec-video-missing')!.textContentValue()).toBe(VIETNAMESE.videoMissing);
  });
});

describe('background cold-start retry, AUDIO_PLAYBACK, 401 signedOut, and offscreen rejection (#9537)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../src/capture-run.ts');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns { ok: false, reason: "setup" } from offscreen.ts when startCapture rejects unexpectedly', async () => {
    vi.resetModules();
    const listeners: Array<(raw: unknown, sender: unknown, respond: (res: unknown) => void) => boolean | undefined> = [];
    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => {
        throw new Error('Unexpected offscreen failure');
      },
    }));
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-1',
        sendMessage: async () => undefined,
        onMessage: {
          addListener: (fn: (typeof listeners)[number]) => listeners.push(fn),
        },
      },
    });

    await import('../src/offscreen.ts');
    const reply = await new Promise<unknown>((resolve) => {
      const handled = listeners[0]!(
        {
          target: 'offscreen',
          type: 'capture-start',
          address: 'https://api.ludy.vn',
          token: 'crx_test',
          orgId: 'org1',
          uploads: 'direct',
          title: 'Sync',
          consentMethod: 'in_call_chat',
          consentAgreed: true,
          keepVideo: true,
          liveNotes: false,
          streamId: 'stream-1',
        },
        { id: 'ext-1' },
        resolve,
      );
      expect(handled).toBe(true);
    });
    expect(reply).toEqual({ ok: false, reason: 'setup' });
  });

  it('declares USER_MEDIA + AUDIO_PLAYBACK and retries capture-start on isNoReceiverError during cold start', async () => {
    vi.resetModules();
    vi.useFakeTimers();

    const listeners: Array<(raw: unknown, sender: unknown, respond: (res: unknown) => void) => boolean | undefined> = [];
    const createdParams: Array<{ url: string; reasons: string[]; justification: string }> = [];
    const storageData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        accounts: {
          org1: { orgId: 'org1', orgSlug: 'dos', token: 'crx_test', tokenId: 'tok-1', expiresAt: '2027-01-01T00:00:00Z' },
        },
        activeOrg: 'org1',
        enabled: { meetings: true },
      },
    };
    let captureStartAttempts = 0;

    vi.stubGlobal('navigator', { language: 'vi-VN' });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
      if (url.endsWith('/api/extension/me')) {
        return new Response(
          JSON.stringify({ tokenId: 'tok-1', orgId: 'org1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: { meetings: true } }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      permissions: { contains: async () => true },
      runtime: {
        id: 'ext-1',
        getContexts: async () => [],
        sendMessage: async (msg: { type?: string }) => {
          if (msg.type === 'capture-start') {
            captureStartAttempts += 1;
            if (captureStartAttempts < 3) {
              throw new Error('Could not establish connection. Receiving end does not exist.');
            }
            return { ok: true, meetingId: 'mtg-cold-1', startedAt: 1_700_000_000_000, micMissing: false };
          }
          return undefined;
        },
        onMessage: {
          addListener: (fn: (typeof listeners)[number]) => listeners.push(fn),
        },
      },
      offscreen: {
        createDocument: async (params: { url: string; reasons: string[]; justification: string }) => {
          createdParams.push(params);
        },
        closeDocument: async () => undefined,
      },
      storage: {
        local: {
          get: async (key: string) => (key in storageData ? { [key]: storageData[key] } : {}),
          set: async (items: Record<string, unknown>) => {
            Object.assign(storageData, items);
          },
          remove: async (key: string) => {
            delete storageData[key];
          },
        },
      },
      action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined, setTitle: async () => undefined },
    });

    await import('../src/background.ts');
    const replyPromise = new Promise<unknown>((resolve) => {
      listeners[0]!(
        {
          type: 'start',
          title: 'Cold Start Meet',
          consentMethod: 'in_call_chat',
          consentAgreed: true,
          keepVideo: true,
          liveNotes: false,
          streamId: 'stream-cold',
        },
        { id: 'ext-1' },
        resolve,
      );
    });

    await vi.advanceTimersByTimeAsync(500);
    const reply = await replyPromise;

    expect(createdParams).toHaveLength(1);
    expect(createdParams[0]!.reasons).toEqual(['USER_MEDIA', 'AUDIO_PLAYBACK']);
    expect(captureStartAttempts).toBe(3);
    expect(reply).toEqual({ ok: true, meetingId: 'mtg-cold-1', startedAt: 1_700_000_000_000, micMissing: false });
  });

  it('closes offscreen and returns signedOut when client.me() fails with HTTP 401', async () => {
    vi.resetModules();
    const listeners: Array<(raw: unknown, sender: unknown, respond: (res: unknown) => void) => boolean | undefined> = [];
    let closedOffscreen = 0;
    let captureStartCalls = 0;
    const storageData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        accounts: {
          org1: { orgId: 'org1', orgSlug: 'dos', token: 'crx_expired', tokenId: 'tok-1', expiresAt: '2027-01-01T00:00:00Z' },
        },
        activeOrg: 'org1',
        enabled: { meetings: true },
      },
    };

    vi.stubGlobal('navigator', { language: 'vi-VN' });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
      if (url.endsWith('/api/extension/me')) return new Response(JSON.stringify({ code: 'UNAUTHORIZED', message: 'Expired' }), { status: 401 });
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      permissions: { contains: async () => true },
      runtime: {
        id: 'ext-1',
        getContexts: async () => [],
        sendMessage: async (msg: { type?: string }) => {
          if (msg.type === 'capture-start') captureStartCalls += 1;
          return undefined;
        },
        onMessage: {
          addListener: (fn: (typeof listeners)[number]) => listeners.push(fn),
        },
      },
      offscreen: {
        createDocument: async () => undefined,
        closeDocument: async () => {
          closedOffscreen += 1;
        },
      },
      storage: {
        local: {
          get: async (key: string) => (key in storageData ? { [key]: storageData[key] } : {}),
          set: async (items: Record<string, unknown>) => {
            Object.assign(storageData, items);
          },
          remove: async (key: string) => {
            delete storageData[key];
          },
        },
      },
      action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined, setTitle: async () => undefined },
    });

    await import('../src/background.ts');
    const reply = await new Promise<unknown>((resolve) => {
      listeners[0]!(
        {
          type: 'start',
          title: 'Expired Token Call',
          consentMethod: 'in_call_chat',
          consentAgreed: true,
          keepVideo: false,
          liveNotes: false,
          streamId: 'stream-401',
        },
        { id: 'ext-1' },
        resolve,
      );
    });

    expect(reply).toEqual({ ok: false, reason: 'signedOut' });
    expect(closedOffscreen).toBe(1);
    expect(captureStartCalls).toBe(0);
  });

  it('does not retry non-receiver errors and closes offscreen when cold-start retries exhaust', async () => {
    const runWithError = async (errorMessage: string, advanceMs: number) => {
      vi.resetModules();
      vi.useFakeTimers();
      const listeners: Array<(raw: unknown, sender: unknown, respond: (res: unknown) => void) => boolean | undefined> = [];
      let closedOffscreen = 0;
      let attempts = 0;
      const storageData: Record<string, unknown> = {
        'ludy-extension-state': {
          appAddress: 'https://app.ludy.vn',
          apiAddress: 'https://api.ludy.vn',
          accounts: {
            org1: { orgId: 'org1', orgSlug: 'dos', token: 'crx_test', tokenId: 'tok-1', expiresAt: '2027-01-01T00:00:00Z' },
          },
          activeOrg: 'org1',
          enabled: { meetings: true },
        },
      };

      vi.stubGlobal('navigator', { language: 'vi-VN' });
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
        if (url.endsWith('/api/extension/me')) {
          return new Response(
            JSON.stringify({ tokenId: 'tok-1', orgId: 'org1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: { meetings: true } }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 404 });
      });
      vi.stubGlobal('chrome', {
        i18n: { getUILanguage: () => 'vi' },
        permissions: { contains: async () => true },
        runtime: {
          id: 'ext-1',
          getContexts: async () => [],
          sendMessage: async (msg: { type?: string }) => {
            if (msg.type === 'capture-start') {
              attempts += 1;
              throw new Error(errorMessage);
            }
            return undefined;
          },
          onMessage: {
            addListener: (fn: (typeof listeners)[number]) => listeners.push(fn),
          },
        },
        offscreen: {
          createDocument: async () => undefined,
          closeDocument: async () => {
            closedOffscreen += 1;
          },
        },
        storage: {
          local: {
            get: async (key: string) => (key in storageData ? { [key]: storageData[key] } : {}),
            set: async (items: Record<string, unknown>) => {
              Object.assign(storageData, items);
            },
            remove: async (key: string) => {
              delete storageData[key];
            },
          },
        },
        action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined, setTitle: async () => undefined },
      });

      await import('../src/background.ts');
      const replyPromise = new Promise<unknown>((resolve) => {
        listeners[0]!(
          {
            type: 'start',
            title: 'Retry Bound Check',
            consentMethod: 'in_call_chat',
            consentAgreed: true,
            keepVideo: false,
            liveNotes: false,
            streamId: 'stream-bound',
          },
          { id: 'ext-1' },
          resolve,
        );
      });
      if (advanceMs > 0) await vi.advanceTimersByTimeAsync(advanceMs);
      const reply = await replyPromise;
      vi.useRealTimers();
      return { reply, attempts, closedOffscreen };
    };

    const nonReceiver = await runWithError('Unexpected runtime transport failure', 0);
    expect(nonReceiver).toEqual({ reply: { ok: false, reason: 'setup' }, attempts: 1, closedOffscreen: 1 });

    const exhausted = await runWithError('Could not establish connection. Receiving end does not exist.', 1_600);
    expect(exhausted).toEqual({ reply: { ok: false, reason: 'setup' }, attempts: 6, closedOffscreen: 1 });
  });

  it('locks concurrent background start requests and propagates videoMissing fallback state', async () => {
    vi.resetModules();
    const listeners: Array<(raw: unknown, sender: unknown, respond: (res: unknown) => void) => boolean | undefined> = [];
    let resolveMe!: (res: Response) => void;
    let closedOffscreen = 0;
    const storageData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        accounts: {
          org1: { orgId: 'org1', orgSlug: 'dos', token: 'crx_test', tokenId: 'tok-1', expiresAt: '2027-01-01T00:00:00Z' },
        },
        activeOrg: 'org1',
        enabled: { meetings: true },
      },
    };

    vi.stubGlobal('navigator', { language: 'vi-VN' });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
      if (url.endsWith('/api/extension/me')) {
        return new Promise<Response>((resolve) => {
          resolveMe = resolve;
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      permissions: { contains: async () => true },
      runtime: {
        id: 'ext-1',
        getContexts: async () => [],
        sendMessage: async () => ({
          ok: true,
          meetingId: 'mtg-video-missing',
          startedAt: 1_700_000_000_000,
          micMissing: false,
          videoMissing: true,
        }),
        onMessage: {
          addListener: (fn: (typeof listeners)[number]) => listeners.push(fn),
        },
      },
      offscreen: {
        createDocument: async () => undefined,
        closeDocument: async () => {
          closedOffscreen += 1;
        },
      },
      storage: {
        local: {
          get: async (key: string) => (key in storageData ? { [key]: storageData[key] } : {}),
          set: async (items: Record<string, unknown>) => {
            Object.assign(storageData, items);
          },
          remove: async (key: string) => {
            delete storageData[key];
          },
        },
      },
      action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined, setTitle: async () => undefined },
    });

    await import('../src/background.ts');
    const sendStart = (streamId: string) =>
      new Promise<unknown>((resolve) => {
        listeners[0]!(
          {
            type: 'start',
            title: 'Concurrent Start Check',
            consentMethod: 'in_call_chat',
            consentAgreed: true,
            keepVideo: true,
            liveNotes: false,
            streamId,
          },
          { id: 'ext-1' },
          resolve,
        );
      });

    const firstPromise = sendStart('stream-1');
    await vi.waitFor(() => expect(resolveMe).toBeDefined());
    const secondReply = await sendStart('stream-2');
    expect(secondReply).toEqual({ ok: false, reason: 'busy' });
    expect(closedOffscreen).toBe(0);

    resolveMe(
      new Response(
        JSON.stringify({ tokenId: 'tok-1', orgId: 'org1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: { meetings: true } }),
        { status: 200 },
      ),
    );
    const firstReply = await firstPromise;
    expect(firstReply).toEqual({
      ok: true,
      meetingId: 'mtg-video-missing',
      startedAt: 1_700_000_000_000,
      micMissing: false,
      videoMissing: true,
    });
    expect(closedOffscreen).toBe(0);
    expect(storageData[RECORDING_KEY]).toMatchObject({
      meetingId: 'mtg-video-missing',
      keepVideo: false,
      videoMissing: true,
    });
  });
});

describe('capture-run AudioContext.resume(), keepVideo MediaRecorder fallback, and zero-video guard (#9537)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function memoryStore(): { store: ChunkStore; metas: Map<string, RecordingMeta> } {
    const metas = new Map<string, RecordingMeta>();
    const chunks = new Map<string, Blob[]>();
    return {
      metas,
      store: {
        put: async (m) => void metas.set(m.id, m),
        append: async (id, seq, chunk) => void chunks.set(id, Object.assign(chunks.get(id) ?? [], { [seq]: chunk })),
        list: async () => [...metas.values()],
        chunks: async (id) => chunks.get(id) ?? [],
        remove: async (id) => void (metas.delete(id), chunks.delete(id)),
      },
    };
  }

  class FakeStream {
    audioTracks: Array<{ stop(): void }>;
    videoTracks: Array<{ stop(): void }>;
    constructor(audioTracks: Array<{ stop(): void }> = [{ stop() {} }], videoTracks: Array<{ stop(): void }> = []) {
      this.audioTracks = audioTracks;
      this.videoTracks = videoTracks;
    }
    getTracks = () => [...this.audioTracks, ...this.videoTracks];
    getAudioTracks = () => this.audioTracks;
    getVideoTracks = () => this.videoTracks;
  }

  const baseParams = (keepVideo: boolean): CaptureParams => ({
    address: 'https://api.ludy.vn',
    token: 'crx_test',
    orgId: 'org-1',
    uploads: 'direct',
    title: 'Google Meet Video Call',
    consentMethod: 'in_call_chat',
    consentAgreed: true,
    keepVideo,
    liveNotes: false,
    streamId: 'stream-1',
  });

  it('orders MIME fallback candidates ending with browser default undefined', () => {
    const plan = capturePlan({ streamId: 's1', keepVideo: true, isTypeSupported: () => true });
    expect(plan.mimeCandidates).toEqual([
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4',
      undefined,
    ]);
    expect(recorderMimeCandidates(() => false, 'audio')).toEqual([undefined]);
  });

  it('resumes suspended AudioContext and falls back when vp9,opus throws in MediaRecorder constructor', async () => {
    const constructedOptions: Array<MediaRecorderOptions | undefined> = [];
    let resumeCalls = 0;

    class FallbackCtorRecorder {
      static isTypeSupported = (t: string) =>
        t === 'video/webm;codecs=vp9,opus' || t === 'video/webm;codecs=vp8,opus' || t === 'video/webm';
      state = 'inactive';
      mimeType: string;
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      private listeners = new Map<string, Array<() => void>>();

      constructor(_stream: unknown, options?: MediaRecorderOptions) {
        constructedOptions.push(options);
        if (options?.mimeType === 'video/webm;codecs=vp9,opus') {
          throw new Error('NotSupportedError: vp9 unsupported');
        }
        this.mimeType = options?.mimeType ?? '';
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          for (const fn of this.listeners.get('stop') ?? []) fn();
        });
      }
      addEventListener(type: string, fn: () => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
    }

    vi.stubGlobal('MediaRecorder', FallbackCtorRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal('AudioContext', class {
      state = 'suspended';
      destination = {};
      resume = async () => {
        resumeCalls += 1;
        this.state = 'running';
      };
      createMediaStreamDestination = () => ({ stream: new FakeStream() });
      createMediaStreamSource = () => ({ connect() {} });
      close = async () => undefined;
    });

    const { store, metas } = memoryStore();
    const client = {
      createMeeting: async () => ({ meetingId: 'mtg-vp8' }),
      captureHeartbeat: async () => ({ open: true }),
      recordingStopped: async () => undefined,
      uploadMedia: async () => ({ fileId: 'f-vp8' }),
    };
    const deps: CaptureDeps = {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([{ stop() {} }], [{ stop() {} }]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_700_000_000_000,
    };

    const res = await startCapture(baseParams(true), deps);
    expect(res.ok).toBe(true);
    expect(resumeCalls).toBe(1);
    expect(constructedOptions).toEqual([
      { mimeType: 'video/webm;codecs=vp9,opus', audioBitsPerSecond: 64_000, videoBitsPerSecond: 1_500_000 },
      { mimeType: 'video/webm;codecs=vp8,opus', audioBitsPerSecond: 64_000, videoBitsPerSecond: 1_500_000 },
    ]);
    expect([...metas.values()][0]?.mimeType).toBe('video/webm;codecs=vp8,opus');
    if (res.ok) await res.running.stop();
  });

  it('falls back cleanly when vp9,opus throws inside recorder.start(5000) and updates stored mimeType', async () => {
    const startAttempts: Array<string | undefined> = [];
    const instances: StartFailRecorder[] = [];

    class StartFailRecorder {
      static isTypeSupported = (t: string) =>
        t === 'video/webm;codecs=vp9,opus' || t === 'video/webm;codecs=vp8,opus';
      state = 'inactive';
      mimeType: string;
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      private listeners = new Map<string, Array<() => void>>();

      constructor(_stream: unknown, options?: MediaRecorderOptions) {
        this.mimeType = options?.mimeType ?? '';
        instances.push(this);
      }
      start() {
        startAttempts.push(this.mimeType || undefined);
        if (this.mimeType === 'video/webm;codecs=vp9,opus') {
          throw new Error('NotSupportedError on start');
        }
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          this.ondataavailable?.({ data: new Blob(['video-bytes']) });
          for (const fn of this.listeners.get('stop') ?? []) fn();
        });
      }
      addEventListener(type: string, fn: () => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
    }

    vi.stubGlobal('MediaRecorder', StartFailRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      destination = {};
      createMediaStreamDestination = () => ({ stream: new FakeStream() });
      createMediaStreamSource = () => ({ connect() {} });
      close = async () => undefined;
    });

    const { store, metas } = memoryStore();
    const uploadedTypes: string[] = [];
    const client = {
      createMeeting: async () => ({ meetingId: 'mtg-start-fallback' }),
      captureHeartbeat: async () => ({ open: true }),
      recordingStopped: async () => undefined,
      uploadMedia: async (input: { file: File }) => {
        uploadedTypes.push(input.file.type);
        return { fileId: 'f-ok' };
      },
    };
    const deps: CaptureDeps = {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([{ stop() {} }], [{ stop() {} }]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_700_000_000_000,
    };

    const res = await startCapture(baseParams(true), deps);
    expect(res.ok).toBe(true);
    expect(startAttempts).toEqual(['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus']);
    expect([...metas.values()]).toHaveLength(1);
    expect([...metas.values()][0]?.mimeType).toBe('video/webm;codecs=vp8,opus');
    if (res.ok) {
      const stopped = await res.running.stop();
      expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-start-fallback' });
      expect(uploadedTypes).toEqual(['video/webm']);
    }
  });

  it('cleans up tracks, AudioContext, store row, heartbeat, and meeting when every MediaRecorder start(5000) fails', async () => {
    const tabStop = vi.fn();
    const videoStop = vi.fn();
    const micStop = vi.fn();
    const ctxClose = vi.fn(async () => undefined);
    const heartbeatCalls: Array<{ meetingId: string; end?: boolean }> = [];
    const stoppedCalls: Array<{ meetingId: string; reason?: string }> = [];

    class AlwaysFailStartRecorder {
      static isTypeSupported = () => true;
      state = 'inactive';
      mimeType = 'video/webm;codecs=vp9,opus';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      start() {
        throw new Error('encoder unavailable');
      }
      stop() {}
      addEventListener() {}
    }

    vi.stubGlobal('MediaRecorder', AlwaysFailStartRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      destination = {};
      createMediaStreamDestination = () => ({ stream: new FakeStream() });
      createMediaStreamSource = () => ({ connect() {} });
      close = ctxClose;
    });

    const { store, metas } = memoryStore();
    const client = {
      createMeeting: async () => ({ meetingId: 'mtg-all-fail' }),
      captureHeartbeat: async (input: { meetingId: string; end?: boolean }) => {
        heartbeatCalls.push(input);
        return { open: true };
      },
      recordingStopped: async (input: { meetingId: string; reason?: string }) => {
        stoppedCalls.push(input);
      },
      uploadMedia: async () => ({ fileId: 'never' }),
    };
    const deps: CaptureDeps = {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([{ stop: tabStop }], [{ stop: videoStop }]) as unknown as MediaStream,
      getMicStream: async () => new FakeStream([{ stop: micStop }]) as unknown as MediaStream,
      now: () => 1_700_000_000_000,
    };

    const res = await startCapture(baseParams(true), deps);
    expect(res).toEqual({ ok: false, reason: 'setup' });
    expect(tabStop).toHaveBeenCalled();
    expect(videoStop).toHaveBeenCalled();
    expect(micStop).toHaveBeenCalled();
    expect(ctxClose).toHaveBeenCalled();
    expect([...metas.values()]).toEqual([]);
    expect(heartbeatCalls).toEqual([{ meetingId: 'mtg-all-fail', end: true }]);
    expect(stoppedCalls).toEqual([{ meetingId: 'mtg-all-fail', reason: 'unknown', lengthSeconds: 0 }]);
  });

  it('falls back safely to audio when keepVideo is true but tab provides zero video tracks', async () => {
    const createdMeetings: Array<{ keepVideo: boolean }> = [];
    const recorderOptions: Array<MediaRecorderOptions | undefined> = [];

    class AudioFallbackRecorder {
      static isTypeSupported = () => true;
      state = 'inactive';
      mimeType: string;
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      private listeners = new Map<string, Array<() => void>>();

      constructor(_stream: unknown, options?: MediaRecorderOptions) {
        recorderOptions.push(options);
        this.mimeType = options?.mimeType ?? '';
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          for (const fn of this.listeners.get('stop') ?? []) fn();
        });
      }
      addEventListener(type: string, fn: () => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
    }

    vi.stubGlobal('MediaRecorder', AudioFallbackRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      destination = {};
      createMediaStreamDestination = () => ({ stream: new FakeStream() });
      createMediaStreamSource = () => ({ connect() {} });
      close = async () => undefined;
    });

    const { store, metas } = memoryStore();
    const client = {
      createMeeting: async (input: { keepVideo: boolean }) => {
        createdMeetings.push({ keepVideo: input.keepVideo });
        return { meetingId: 'mtg-audio-fallback' };
      },
      captureHeartbeat: async () => ({ open: true }),
      recordingStopped: async () => undefined,
      uploadMedia: async () => ({ fileId: 'f-audio' }),
    };
    const deps: CaptureDeps = {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([{ stop() {} }], []) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_700_000_000_000,
    };

    const res = await startCapture(baseParams(true), deps);
    expect(res.ok).toBe(true);
    expect(createdMeetings).toEqual([{ keepVideo: false }]);
    expect(recorderOptions).toEqual([{ mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 64_000 }]);
    expect([...metas.values()][0]?.kind).toBe('audio');
    if (res.ok) {
      expect(res.running.videoMissing).toBe(true);
      await res.running.stop();
    }

    // When neither video nor audio tracks exist, fails cleanly as 'device' without creating a meeting.
    const createSpy = vi.fn(async () => ({ meetingId: 'never' }));
    const emptyRes = await startCapture(baseParams(true), {
      store: memoryStore().store,
      client: () => ({ createMeeting: createSpy }) as unknown as Client,
      getTabStream: async () => new FakeStream([], []) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_700_000_000_000,
    });
    expect(emptyRes).toEqual({ ok: false, reason: 'device' });
    expect(createSpy).not.toHaveBeenCalled();

    // When suspended AudioContext.resume() rejects, cleans up tracks/context and fails cleanly as 'device'.
    const tabStop = vi.fn();
    const ctxClose = vi.fn(async () => undefined);
    vi.stubGlobal('AudioContext', class {
      state = 'suspended';
      destination = {};
      resume = async () => {
        throw new Error('Autoplay blocked');
      };
      createMediaStreamDestination = () => ({ stream: new FakeStream() });
      createMediaStreamSource = () => ({ connect() {} });
      close = ctxClose;
    });
    const resumeFailRes = await startCapture(baseParams(false), {
      store: memoryStore().store,
      client: () => ({ createMeeting: createSpy }) as unknown as Client,
      getTabStream: async () => new FakeStream([{ stop: tabStop }], []) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_700_000_000_000,
    });
    expect(resumeFailRes).toEqual({ ok: false, reason: 'device' });
    expect(tabStop).toHaveBeenCalled();
    expect(ctxClose).toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
  });
});
