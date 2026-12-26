// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for popup UX & accessibility fixes (#6545): two-step discard confirmation,
// transient /me retry vs 401 sign-in, no internal issue IDs in noticeDraft, ARIA tablist keyboard navigation,
// and accessible inline consent blocker hint near #start.
import { describe, expect, it, vi } from 'vitest';
import { LAST_CONSENT_METHOD_KEY } from '../src/meeting-prefill.ts';
import { pendingScopeKey, RECORDING_KEY } from '../src/messages.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

interface FakeEvent {
  key: string;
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
  click: () => void;
  pressKey: (key: string) => FakeEvent;
  setChecked: (next: boolean) => void;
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
      rebuildIds(node, idMap);
    },
    addEventListener(event, cb) {
      const list = node.listeners.get(event) ?? [];
      list.push(cb);
      node.listeners.set(event, list);
    },
    after() {},
    remove() {},
    focus() {
      focusState.active = node;
    },
    click() {
      for (const cb of node.listeners.get('click') ?? []) cb();
    },
    pressKey(key) {
      const event: FakeEvent = {
        key,
        prevented: false,
        preventDefault() {
          event.prevented = true;
        },
      };
      for (const cb of node.listeners.get('keydown') ?? []) cb(event);
      return event;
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

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

async function waitForUi(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 2_000, interval: 5 });
}

describe('popup UX & accessibility fixes (#6545)', () => {
  async function mountPopup(opts: {
    meHandler?: () => Promise<Response>;
    linkTargetsHandler?: () => Promise<Response>;
    sendMessage?: (msg: unknown) => Promise<unknown>;
    multiOrg?: boolean;
    initialPermissions?: string[];
    initialEnabled?: Record<string, boolean>;
    failRemove?: boolean;
    activeTab?: { id?: number; url?: string; title?: string };
    micState?: 'granted' | 'prompt' | 'denied' | 'missing';
    extraStorage?: Record<string, unknown>;
    pendingRecordings?: Array<{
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
    }>;
  }) {
    vi.resetModules();
    const held = new Set<string>(opts.initialPermissions ?? ['offscreen', 'tabCapture', 'activeTab']);
    const storageData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        accounts: {
          org1: {
            orgId: 'org1',
            orgSlug: 'cong-ty',
            token: 'crx_test',
            expiresAt: '2027-01-01T00:00:00Z',
            tokenId: 'tok-1',
          },
          ...(opts.multiOrg
            ? {
                org2: {
                  orgId: 'org2',
                  orgSlug: 'chi-nhanh',
                  token: 'crx_test_2',
                  expiresAt: '2027-01-01T00:00:00Z',
                  tokenId: 'tok-2',
                },
              }
            : {}),
        },
        activeOrg: 'org1',
        enabled: opts.initialEnabled ?? { meetings: true },
      },
      ...(opts.pendingRecordings
        ? Object.fromEntries(
            opts.pendingRecordings.map((r) => [
              pendingScopeKey(r.meetingId),
              { orgId: r.scope, address: r.address, tokenId: r.tokenId },
            ]),
          )
        : {}),
      ...opts.extraStorage,
    };
    const pendingItems = [...(opts.pendingRecordings ?? [])].map(({ address: _a, tokenId: _t, ...meta }) => meta);
    const removedIds: string[] = [];
    const stoppedMeetingIds: string[] = [];
    const sentMessages: unknown[] = [];
    const createdTabs: string[] = [];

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
                  if (opts.failRemove) {
                    if (!doneScheduled) {
                      doneScheduled = true;
                      tx.error = new Error('IDB delete failed');
                      queueMicrotask(() => tx.onerror?.());
                    }
                    return;
                  }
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
    const micState = opts.micState ?? 'granted';
    vi.stubGlobal('navigator', {
      language: 'vi-VN',
      userAgent: 'TestBrowser',
      ...(micState === 'missing'
        ? {}
        : { permissions: { query: async () => ({ state: micState }) } }),
      clipboard: { writeText: async () => undefined },
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/extension/me')) {
        if (opts.meHandler) return opts.meHandler();
        const auth = new Headers(init?.headers).get('authorization');
        const isSecond = auth === 'Bearer crx_test_2';
        return new Response(
          JSON.stringify({
            tokenId: isSecond ? 'tok-2' : 'tok-1',
            orgId: isSecond ? 'org2' : 'org1',
            scopes: ['meetings', 'notes'],
            expiresAt: '2027-01-01T00:00:00Z',
            features: { meetings: true, agenda: false, notes: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/rpc/meetings/recordingStopped')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { json?: { meetingId?: string } };
        if (parsed.json?.meetingId) stoppedMeetingIds.push(parsed.json.meetingId);
        return new Response(JSON.stringify({ json: {} }), { status: 200 });
      }
      if (url.endsWith('/api/rpc/meetings/linkTargets') && opts.linkTargetsHandler) {
        return opts.linkTargetsHandler();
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
        session: {
          get: async () => ({}),
          set: async () => undefined,
          remove: async () => undefined,
        },
      },
      permissions: {
        contains: async ({ permissions = [] }: { permissions?: string[] }) => permissions.every((p) => held.has(p)),
        request: async () => true,
        remove: async () => true,
      },
      tabs: {
        query: async () => [opts.activeTab ?? { id: 1, url: 'https://meet.google.com/abc' }],
        create: async (createProps?: { url?: string }) => {
          if (createProps?.url) createdTabs.push(createProps.url);
          return undefined;
        },
      },
    });

    await import('../src/popup.ts');
    return {
      root,
      storageData,
      removedIds,
      stoppedMeetingIds,
      sentMessages,
      createdTabs,
      getActiveElement: () => focusState.active,
      getById: (id: string) => idMap.get(id),
      buttonsNamed: (label: string) => findButtonsByText(root, label),
      alerts: () => findAlerts(root).map((a) => a.textContentValue()),
      cleanup: async () => {
        await settle();
        vi.unstubAllGlobals();
      },
    };
  }

  it('requires two-step inline confirmation before discarding a pending local recording', async () => {
    const discardMeetingId = '40000000-0000-4000-8000-000000000001';
    const failMeetingId = '40000000-0000-4000-8000-000000000002';
    const ui = await mountPopup({
      pendingRecordings: [
        {
          id: 'rec-1',
          scope: 'org1',
          address: 'https://api.ludy.vn',
          tokenId: 'tok-1',
          meetingId: discardMeetingId,
          title: 'Cuộc họp quan trọng',
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: Date.now() - 60_000,
          elapsedMs: 30_000,
          chunkCount: 2,
          updatedAt: Date.now() - 30_000,
        },
      ],
    });
    try {
      await waitForUi(() => {
        expect(ui.buttonsNamed(VIETNAMESE.discard)).toHaveLength(1);
      });

      // Step 1: clicking Discard opens inline confirmation and deletes nothing yet.
      ui.buttonsNamed(VIETNAMESE.discard)[0]!.click();
      await waitForUi(() => {
        expect(ui.buttonsNamed(VIETNAMESE.discardConfirmAction)).toHaveLength(1);
        expect(ui.buttonsNamed(VIETNAMESE.discardCancel)).toHaveLength(1);
      });
      expect(ui.getActiveElement()?.id).toBe('pending-confirm-cancel-rec-1');
      expect(ui.root.textContentValue()).toContain(VIETNAMESE.discardConfirm);
      expect(ui.removedIds).toEqual([]);
      expect(ui.stoppedMeetingIds).toEqual([]);

      // Step 2a: clicking Keep cancels without deleting and returns focus to Discard.
      ui.buttonsNamed(VIETNAMESE.discardCancel)[0]!.click();
      await waitForUi(() => {
        expect(ui.buttonsNamed(VIETNAMESE.discard)).toHaveLength(1);
      });
      expect(ui.getActiveElement()?.id).toBe('pending-discard-rec-1');
      expect(ui.removedIds).toEqual([]);
      expect(ui.stoppedMeetingIds).toEqual([]);

      // Step 2b: clicking Discard then confirming removes the local recording and notifies the server.
      ui.buttonsNamed(VIETNAMESE.discard)[0]!.click();
      await waitForUi(() => {
        expect(ui.buttonsNamed(VIETNAMESE.discardConfirmAction)).toHaveLength(1);
      });
      ui.buttonsNamed(VIETNAMESE.discardConfirmAction)[0]!.click();
      await waitForUi(() => {
        expect(ui.removedIds).toEqual(['rec-1']);
      });
      expect(ui.stoppedMeetingIds).toEqual([discardMeetingId]);
      expect(ui.root.textContentValue()).not.toContain('Cuộc họp quan trọng');
    } finally {
      await ui.cleanup();
    }

    // Step 3: IndexedDB delete failure resets busy/confirm state cleanly without stranding disabled buttons.
    const failUi = await mountPopup({
      failRemove: true,
      pendingRecordings: [
        {
          id: 'rec-fail',
          scope: 'org1',
          address: 'https://api.ludy.vn',
          tokenId: 'tok-1',
          meetingId: failMeetingId,
          title: 'Cuộc họp lỗi xóa',
          kind: 'audio',
          mimeType: 'audio/webm',
          startedAt: Date.now() - 60_000,
          elapsedMs: 15_000,
          chunkCount: 1,
          updatedAt: Date.now() - 15_000,
        },
      ],
    });
    try {
      await waitForUi(() => {
        expect(failUi.buttonsNamed(VIETNAMESE.discard)).toHaveLength(1);
      });
      failUi.buttonsNamed(VIETNAMESE.discard)[0]!.click();
      await waitForUi(() => {
        expect(failUi.buttonsNamed(VIETNAMESE.discardConfirmAction)).toHaveLength(1);
      });
      failUi.buttonsNamed(VIETNAMESE.discardConfirmAction)[0]!.click();
      await waitForUi(() => {
        expect(failUi.buttonsNamed(VIETNAMESE.discard)).toHaveLength(1);
      });
      expect(failUi.buttonsNamed(VIETNAMESE.discard)[0]!.disabled).toBe(false);
    } finally {
      await failUi.cleanup();
    }
  });

  it('distinguishes transient /me failures (with Retry + Sign-in) from 401 auth expiry', async () => {
    let mode: 'network' | '500' | 'ok' | '401' = 'network';
    const transientUi = await mountPopup({
      meHandler: async () => {
        if (mode === 'network') throw new TypeError('Failed to fetch');
        if (mode === '500') return new Response('{}', { status: 500 });
        if (mode === '401') return new Response('{}', { status: 401 });
        return new Response(
          JSON.stringify({
            tokenId: 'tok-1',
            orgId: 'org1',
            scopes: ['meetings', 'notes'],
            expiresAt: '2027-01-01T00:00:00Z',
            features: { meetings: true, agenda: false, notes: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    try {
      // Network error shows transient notice + Retry + Sign in again without dropping account.
      await waitForUi(() => {
        expect(transientUi.getById('me-load-error')).toBeDefined();
      });
      expect(transientUi.alerts()).toContain(VIETNAMESE.loadFailedTransient);
      expect(transientUi.alerts()).not.toContain(VIETNAMESE.loadFailed);
      expect(transientUi.getById('retry-load')).toBeDefined();
      expect(transientUi.getById('reauth-sign-in')).toBeDefined();

      // HTTP 500 also stays on transient error path.
      mode = '500';
      transientUi.getById('retry-load')!.click();
      await waitForUi(() => {
        expect(transientUi.alerts()).toContain(VIETNAMESE.loadFailedTransient);
        expect(transientUi.getById('retry-load')?.disabled).toBe(false);
      });

      // Retry succeeds when server recovers, clearing the transient alert.
      mode = 'ok';
      transientUi.getById('retry-load')!.click();
      await waitForUi(() => {
        expect(transientUi.getById('tab-meetings')).toBeDefined();
      });
      expect(transientUi.getById('me-load-error')).toBeUndefined();
      expect(transientUi.alerts()).toEqual([]);
    } finally {
      await transientUi.cleanup();
    }

    // 401 drops the account and shows auth loadFailed + Sign-in view (no #me-load-error retry card).
    mode = '401';
    const authUi = await mountPopup({
      meHandler: async () => new Response('{}', { status: 401 }),
    });
    try {
      await waitForUi(() => {
        expect(authUi.buttonsNamed(VIETNAMESE.signIn)).toHaveLength(1);
      });
      expect(authUi.alerts()).toContain(VIETNAMESE.loadFailed);
      expect(authUi.getById('me-load-error')).toBeUndefined();
    } finally {
      await authUi.cleanup();
    }
  });

  it('supports ARIA tablist arrow/Home/End keyboard navigation and shows #start consent blocker hints', async () => {
    const ui = await mountPopup({});
    try {
      await waitForUi(() => {
        expect(ui.getById('tab-meetings')).toBeDefined();
        expect(ui.getById('start')).toBeDefined();
      });

      const tabMeetings = ui.getById('tab-meetings')!;
      const tabNotes = ui.getById('tab-notes')!;
      const panelMeetings = ui.getById('panel-meetings')!;
      const panelNotes = ui.getById('panel-notes')!;

      expect(tabMeetings.attributes.tabindex).toBe('0');
      expect(tabNotes.attributes.tabindex).toBe('-1');
      expect(panelMeetings.hidden).toBe(false);
      expect(panelNotes.hidden).toBe(true);

      const evRight = tabMeetings.pressKey('ArrowRight');
      expect(evRight.prevented).toBe(true);
      expect(ui.getActiveElement()).toBe(tabNotes);
      expect(tabNotes.attributes['aria-selected']).toBe('true');
      expect(tabNotes.attributes.tabindex).toBe('0');
      expect(tabMeetings.attributes['aria-selected']).toBe('false');
      expect(tabMeetings.attributes.tabindex).toBe('-1');
      expect(panelMeetings.hidden).toBe(true);
      expect(panelNotes.hidden).toBe(false);

      const evLeft = tabNotes.pressKey('ArrowLeft');
      expect(evLeft.prevented).toBe(true);
      expect(ui.getActiveElement()).toBe(tabMeetings);
      expect(tabMeetings.attributes['aria-selected']).toBe('true');
      expect(panelMeetings.hidden).toBe(false);

      tabMeetings.pressKey('End');
      expect(ui.getActiveElement()).toBe(tabNotes);
      expect(tabNotes.attributes['aria-selected']).toBe('true');

      tabNotes.pressKey('Home');
      expect(ui.getActiveElement()).toBe(tabMeetings);
      expect(tabMeetings.attributes['aria-selected']).toBe('true');

      // Default standard org hides the consent box completely: #start blocker hint tracks only missing title (1-click start, #9906).
      expect(ui.getById('method')).toBeUndefined();
      expect(ui.getById('agreed')).toBeUndefined();
      expect(ui.getById('strict-note')).toBeUndefined();
      const startBtn = ui.getById('start')!;
      const startHint = ui.getById('start-hint')!;
      expect(startBtn.disabled).toBe(true);
      expect(startBtn.attributes['aria-describedby']).toBe('start-hint');
      expect(startHint.hidden).toBe(false);
      expect(startHint.textContentValue()).toBe(VIETNAMESE.blockers.title);

      ui.getById('title')!.setValue('Họp sản phẩm');
      expect(startBtn.disabled).toBe(false);
      expect(startBtn.attributes['aria-describedby']).toBeUndefined();
      expect(startHint.hidden).toBe(true);
      expect(startHint.textContentValue()).toBe('');
    } finally {
      await ui.cleanup();
    }
  });

  it('displays sanitized orgName from /me on first open, persists it, and falls back to orgSlug when absent', async () => {
    const ui = await mountPopup({
      meHandler: async () =>
        new Response(
          JSON.stringify({
            tokenId: 'tok-1',
            orgId: 'org1',
            orgName: '  Công ty\u0000 TNHH\u001f Ludy\u007f  ',
            scopes: ['meetings', 'notes'],
            expiresAt: '2027-01-01T00:00:00Z',
            features: { meetings: true, agenda: false, notes: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    try {
      await waitForUi(() => {
        expect(ui.getById('org')).toBeDefined();
        expect(ui.getById('tab-meetings')).toBeDefined();
      });
      const picker = ui.getById('org')!;
      expect(picker.textContentValue()).toBe('Công ty TNHH Ludy');
      const saved = ui.storageData['ludy-extension-state'] as {
        accounts: Record<string, { orgSlug: string; orgName?: string }>;
      };
      expect(saved.accounts.org1?.orgName).toBe('Công ty TNHH Ludy');
    } finally {
      await ui.cleanup();
    }

    const fallbackUi = await mountPopup({
      meHandler: async () =>
        new Response(
          JSON.stringify({
            tokenId: 'tok-1',
            orgId: 'org1',
            orgName: null,
            scopes: ['meetings', 'notes'],
            expiresAt: '2027-01-01T00:00:00Z',
            features: { meetings: true, agenda: false, notes: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    try {
      await waitForUi(() => {
        expect(fallbackUi.getById('org')).toBeDefined();
        expect(fallbackUi.getById('tab-meetings')).toBeDefined();
      });
      expect(fallbackUi.getById('org')!.textContentValue()).toBe('cong-ty');
    } finally {
      await fallbackUi.cleanup();
    }
  });

  it('excludes internal issue reference #2585 from noticeDraft in both EN and VI', () => {
    for (const strings of [ENGLISH, VIETNAMESE]) {
      expect(strings.noticeDraft).not.toContain('#2585');
      expect(strings.noticeDraft.length).toBeGreaterThan(0);
    }
  });

  it('places #start-hint above #start, supports 1-click #quick-title, and enables 1-click start on auto-filled meeting tabs with consent box hidden (#7919, #9906)', async () => {
    const ui = await mountPopup({
      activeTab: { id: 1, url: 'https://meet.google.com/qxp-egvu-cfr?pli=1', title: 'Meet - qxp-egvu-cfr' },
      extraStorage: { [LAST_CONSENT_METHOD_KEY]: 'in_call_chat' },
    });
    try {
      await waitForUi(() => {
        expect(ui.getById('start')).toBeDefined();
        expect(ui.getById('start-hint')).toBeDefined();
      });

      const titleInput = ui.getById('title')!;
      const startBtn = ui.getById('start')!;
      const startHint = ui.getById('start-hint')!;

      // Auto-filled clean Google Meet title enables 1-click start immediately; consent box is completely hidden in standard orgs.
      expect(titleInput.value).toMatch(/^Họp Google Meet \d{2}:\d{2} \d{2}\/\d{2}$/);
      expect(ui.getById('method')).toBeUndefined();
      expect(ui.getById('agreed')).toBeUndefined();
      expect(ui.getById('strict-note')).toBeUndefined();
      expect(startBtn.disabled).toBe(false);
      expect(startHint.hidden).toBe(true);

      // Verify #start-hint sits immediately before #start inside the card.
      let hintIdx = -1;
      let startIdx = -1;
      const walk = (node: FakeNode) => {
        const hi = node.children.indexOf(startHint);
        const si = node.children.indexOf(startBtn);
        if (hi >= 0 && si >= 0) {
          hintIdx = hi;
          startIdx = si;
        }
        for (const child of node.children) {
          if (typeof child !== 'string') walk(child);
        }
      };
      walk(ui.root);
      expect(hintIdx).toBeGreaterThanOrEqual(0);
      expect(hintIdx).toBeLessThan(startIdx);

      // Clearing title disables #start and shows title blocker; #quick-title restores title and enables #start again.
      titleInput.setValue('');
      expect(startBtn.disabled).toBe(true);
      expect(startHint.hidden).toBe(false);
      expect(startHint.textContentValue()).toBe(VIETNAMESE.blockers.title);

      const quickBtn = ui.getById('quick-title')!;
      quickBtn.click();
      expect(titleInput.value).toMatch(/^Cuộc họp \d{2}:\d{2} \d{2}\/\d{2}$/);
      expect(ui.getActiveElement()).toBe(titleInput);
      expect(startBtn.disabled).toBe(false);
      expect(startHint.hidden).toBe(true);

      // 1-click start sends told_at_start + consentAgreed: true and does not overwrite a remembered written method.
      startBtn.click();
      await waitForUi(() => {
        expect(ui.sentMessages.length).toBe(1);
      });
      expect(ui.sentMessages[0]).toMatchObject({
        type: 'start',
        consentMethod: 'told_at_start',
        consentAgreed: true,
      });
      expect(ui.storageData[LAST_CONSENT_METHOD_KEY]).toBe('in_call_chat');
    } finally {
      await ui.cleanup();
    }
  });

  it('reveals written-only consent box fail-closed on consentPolicy and resets strictOrg on org switch and sign-out (#9906)', async () => {
    let replyStrict = true;
    const ui = await mountPopup({
      multiOrg: true,
      activeTab: { id: 1, url: 'https://meet.google.com/qxp-egvu-cfr?pli=1', title: 'Meet - qxp-egvu-cfr' },
      extraStorage: { [LAST_CONSENT_METHOD_KEY]: 'told_at_start' },
      sendMessage: async (msg) => {
        const req = msg as { consentMethod?: string };
        if (replyStrict && req.consentMethod === 'told_at_start') {
          return { ok: false, reason: 'consentPolicy' };
        }
        return { ok: true, meetingId: 'mtg-strict', startedAt: Date.now(), micMissing: false };
      },
    });
    try {
      await waitForUi(() => {
        expect(ui.getById('start')).toBeDefined();
      });

      // Initially hidden for standard assumption: 1-click start sends told_at_start.
      expect(ui.getById('method')).toBeUndefined();
      expect(ui.getById('agreed')).toBeUndefined();
      expect(ui.getById('start')!.disabled).toBe(false);

      ui.getById('start')!.click();
      await waitForUi(() => {
        expect(ui.getById('method')).toBeDefined();
        expect(ui.getById('agreed')).toBeDefined();
        expect(ui.getById('strict-note')).toBeDefined();
      });

      // Legacy told_at_start was cleared; dropdown shows only written methods (no told_at_start).
      expect(ui.storageData[LAST_CONSENT_METHOD_KEY]).toBeUndefined();
      const methodSelect = ui.getById('method')!;
      const optionValues = methodSelect.children.map((c) => (typeof c === 'string' ? '' : c.attributes.value));
      expect(optionValues).toEqual(['', 'in_invite', 'in_writing', 'in_call_chat']);
      expect(optionValues).not.toContain('told_at_start');
      expect(ui.getById('strict-note')!.textContentValue()).toBe(VIETNAMESE.strictNote);
      expect(ui.getById('consent-remembered')?.hidden).toBe(true);
      expect(ui.getById('popup-notice')!.textContentValue()).toBe(VIETNAMESE.blockers.consentPolicy);
      expect(ui.getById('agreed')!.checked).toBe(false);
      expect(ui.getById('start')!.disabled).toBe(true);
      expect(ui.getById('start-hint')!.textContentValue()).toBe(VIETNAMESE.blockers.consentMethod);

      // Selecting a written method + ticking confirmation enables #start and submits written consent.
      methodSelect.selectOption('in_call_chat');
      expect(ui.getById('start')!.disabled).toBe(true);
      expect(ui.getById('start-hint')!.textContentValue()).toBe(VIETNAMESE.blockers.consentAgreed);

      ui.getById('agreed')!.setChecked(true);
      expect(ui.getById('start')!.disabled).toBe(false);
      expect(ui.getById('start-hint')!.hidden).toBe(true);

      ui.getById('start')!.click();
      await waitForUi(() => {
        expect(ui.sentMessages.length).toBe(2);
      });
      expect(ui.sentMessages[1]).toMatchObject({
        type: 'start',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
      });
      await waitForUi(() => {
        expect(ui.storageData[LAST_CONSENT_METHOD_KEY]).toBe('in_call_chat');
      });

      // Switching from strict org1 to standard org2 resets strictOrg and hides the consent box immediately.
      replyStrict = false;
      ui.getById('org')!.selectOption('org2');
      await waitForUi(() => {
        expect(ui.getById('start')).toBeDefined();
        expect(ui.getById('method')).toBeUndefined();
      });
      expect(ui.getById('agreed')).toBeUndefined();
      expect(ui.getById('strict-note')).toBeUndefined();
      expect(ui.getById('consent-remembered')).toBeUndefined();
      expect(ui.getById('start')!.disabled).toBe(false);

      // Trigger strict mode on org2 and verify sign-out resets strictOrg back to 1-click on org1.
      replyStrict = true;
      ui.getById('start')!.click();
      await waitForUi(() => {
        expect(ui.getById('method')).toBeDefined();
      });
      // Remembered written method ('in_call_chat') is restored with subtle hint while #agreed stays strictly unchecked.
      const restoredMethod = ui.getById('method')!;
      expect(
        restoredMethod.children.some(
          (c) => typeof c !== 'string' && c.attributes.value === 'in_call_chat' && (c as unknown as { selected?: boolean }).selected === true,
        ),
      ).toBe(true);
      const rememberedHint = ui.getById('consent-remembered')!;
      expect(rememberedHint.hidden).toBe(false);
      expect(rememberedHint.textContentValue()).toBe(VIETNAMESE.consentRemembered);
      expect(ui.getById('agreed')!.checked).toBe(false);
      expect(ui.getById('start')!.disabled).toBe(true);

      // Changing the method manually hides the remembered hint while keeping #agreed unchecked.
      restoredMethod.selectOption('in_writing');
      expect(rememberedHint.hidden).toBe(true);
      expect(ui.getById('agreed')!.checked).toBe(false);
      expect(ui.getById('start')!.disabled).toBe(true);

      ui.getById('sign-out')!.click();
      await waitForUi(() => {
        expect(ui.getById('start')).toBeDefined();
        expect(ui.getById('method')).toBeUndefined();
      });
      expect(ui.getById('agreed')).toBeUndefined();
      expect(ui.getById('strict-note')).toBeUndefined();
      expect(ui.getById('consent-remembered')).toBeUndefined();
      expect(ui.getById('start')!.disabled).toBe(false);
    } finally {
      await ui.cleanup();
    }
  });

  it('renders optional #link-project and #link-party pickers, sends chosen UUIDs on start, and resets draft (#8723)', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111';
    const partyId = '22222222-2222-4222-8222-222222222222';
    const ui = await mountPopup({
      linkTargetsHandler: async () =>
        new Response(
          JSON.stringify({
            json: {
              projects: [{ id: projectId, name: 'Dự án Alpha' }],
              parties: [{ id: partyId, name: 'Công ty Beta' }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    try {
      await waitForUi(() => {
        expect(ui.getById('link-project')).toBeDefined();
        expect(ui.getById('link-party')).toBeDefined();
      });

      const projectSelect = ui.getById('link-project')!;
      const partySelect = ui.getById('link-party')!;
      expect(projectSelect.children.map((c) => (typeof c === 'string' ? c : c.textContentValue()))).toEqual([
        VIETNAMESE.linkNone,
        'Dự án Alpha',
      ]);
      expect(partySelect.children.map((c) => (typeof c === 'string' ? c : c.textContentValue()))).toEqual([
        VIETNAMESE.linkNone,
        'Công ty Beta',
      ]);

      ui.getById('title')!.setValue('Họp dự án Alpha');
      projectSelect.selectOption(projectId);
      partySelect.selectOption(partyId);
      ui.getById('start')!.click();

      await waitForUi(() => {
        expect(ui.sentMessages.length).toBe(1);
      });
      expect(ui.sentMessages[0]).toMatchObject({
        type: 'start',
        title: 'Họp dự án Alpha',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        projectId,
        partyId,
      });

      // After start succeeds, project/party pickers reset to unselected.
      await waitForUi(() => {
        const nextProject = ui.getById('link-project');
        expect(nextProject).toBeDefined();
        const selectedOpt = nextProject!.children.find(
          (c) => typeof c !== 'string' && (c as unknown as { selected?: boolean }).selected === true,
        );
        expect(selectedOpt).toBeUndefined();
      });
    } finally {
      await ui.cleanup();
    }
  });

  it('shows pre-recording mic readiness pills, 1-click Allow Mic page open, and restricted tab warning (#9840)', async () => {
    // 1. Mic granted on a normal meeting tab: green pill, no Allow button, no restricted warning.
    const grantedUi = await mountPopup({
      micState: 'granted',
      activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij' },
    });
    try {
      await waitForUi(() => {
        expect(grantedUi.getById('readiness-mic-pill')).toBeDefined();
      });
      expect(grantedUi.getById('readiness-mic-pill')!.textContentValue()).toBe(VIETNAMESE.readinessMicReady);
      expect(grantedUi.getById('readiness-mic-allow')).toBeUndefined();
      expect(grantedUi.getById('readiness-tab-warning')).toBeUndefined();
    } finally {
      await grantedUi.cleanup();
    }

    // 2. Mic prompt: amber pill + Allow Mic button opening mic.html in a new tab.
    const promptUi = await mountPopup({
      micState: 'prompt',
      activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij' },
    });
    try {
      await waitForUi(() => {
        expect(promptUi.getById('readiness-mic-allow')).toBeDefined();
      });
      expect(promptUi.getById('readiness-mic-pill')!.textContentValue()).toBe(VIETNAMESE.readinessMicPrompt);
      promptUi.getById('readiness-mic-allow')!.click();
      await waitForUi(() => {
        expect(promptUi.createdTabs).toEqual(['chrome-extension://test/mic.html']);
      });
    } finally {
      await promptUi.cleanup();
    }

    // 3. Mic denied + restricted chrome:// tab: danger mic pill (no Allow button) + restricted tab status warning.
    const deniedRestrictedUi = await mountPopup({
      micState: 'denied',
      activeTab: { id: 2, url: 'chrome://extensions' },
    });
    try {
      await waitForUi(() => {
        expect(deniedRestrictedUi.getById('readiness-tab-warning')).toBeDefined();
      });
      expect(deniedRestrictedUi.getById('readiness-mic-pill')!.textContentValue()).toBe(VIETNAMESE.readinessMicBlocked);
      expect(deniedRestrictedUi.getById('readiness-mic-allow')).toBeUndefined();
      const warning = deniedRestrictedUi.getById('readiness-tab-warning')!;
      expect(warning.attributes.role).toBe('status');
      expect(warning.textContentValue()).toBe(VIETNAMESE.readinessTabRestricted);
    } finally {
      await deniedRestrictedUi.cleanup();
    }

    // 4. Permissions API missing on a capturable tab: readiness strip omitted cleanly.
    const missingUi = await mountPopup({
      micState: 'missing',
      activeTab: { id: 3, url: 'https://meet.google.com/abc-defg-hij' },
    });
    try {
      await waitForUi(() => {
        expect(missingUi.getById('start')).toBeDefined();
      });
      expect(missingUi.getById('readiness-strip')).toBeUndefined();
    } finally {
      await missingUi.cleanup();
    }
  });

  it('shows active capture-mode pills inside the recording card and hides them for other-org recordings (#9840)', async () => {
    const baseRecording = {
      meetingId: 'mtg-active-1',
      title: 'BD Weekly Sync',
      startedAt: Date.now() - 15_000,
      orgId: 'org1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    };

    // 1. Tab + Mic with video active.
    const fullUi = await mountPopup({
      extraStorage: {
        [RECORDING_KEY]: { ...baseRecording, keepVideo: true, micMissing: false },
      },
    });
    try {
      await waitForUi(() => {
        expect(fullUi.getById('rec-mode-pills')).toBeDefined();
      });
      expect(fullUi.getById('rec-mode-audio')!.textContentValue()).toBe(VIETNAMESE.recModeTabAndMic);
      expect(fullUi.getById('rec-mode-media')!.textContentValue()).toBe(VIETNAMESE.recModeWithVideo);
    } finally {
      await fullUi.cleanup();
    }

    // 2. Tab-only audio + videoMissing fallback shows Audio only even when keepVideo was requested.
    const fallbackUi = await mountPopup({
      extraStorage: {
        [RECORDING_KEY]: { ...baseRecording, keepVideo: true, micMissing: true, videoMissing: true },
      },
    });
    try {
      await waitForUi(() => {
        expect(fallbackUi.getById('rec-mode-pills')).toBeDefined();
      });
      expect(fallbackUi.getById('rec-mode-audio')!.textContentValue()).toBe(VIETNAMESE.recModeTabOnly);
      expect(fallbackUi.getById('rec-mode-media')!.textContentValue()).toBe(VIETNAMESE.recModeAudioOnly);
    } finally {
      await fallbackUi.cleanup();
    }

    // 3. Other-org recording: no capture-mode pills leaked across tenant boundary.
    const otherOrgUi = await mountPopup({
      extraStorage: {
        [RECORDING_KEY]: { ...baseRecording, orgId: 'org-other', keepVideo: true, micMissing: false },
      },
    });
    try {
      await waitForUi(() => {
        expect(otherOrgUi.getById('stop-recording')).toBeDefined();
      });
      expect(otherOrgUi.getById('rec-mode-pills')).toBeUndefined();
    } finally {
      await otherOrgUi.cleanup();
    }
  });
});
