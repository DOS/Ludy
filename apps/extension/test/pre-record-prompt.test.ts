// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Closed Shadow-DOM pre-record prompt (#13814):
// secret-free config, default-ON preference storage, per-call-tab session dismissal,
// idempotent Closed Shadow DOM injection, CSP-safe inline DOM construction,
// optional permission gating, and background.ts trust-boundary integration (never auto-records).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPreRecordPromptConfig,
  clearPreRecordPromptDismissedForTab,
  isPreRecordPromptDismissed,
  loadPreRecordPromptEnabled,
  markPreRecordPromptDismissed,
  mountPreRecordPromptIfPermitted,
  mountPreRecordPromptInTab,
  parsePreRecordPromptMessage,
  PRE_RECORD_DISMISSED_KEY,
  PRE_RECORD_PROMPT_ENABLED_KEY,
  PRE_RECORD_PROMPT_HOST_ID,
  PRE_RECORD_PROMPTED_TABS_KEY,
  preRecordCallSessionKey,
  readDismissedEntries,
  readPreRecordPromptEnabled,
  readPromptedTabIds,
  savePreRecordPromptEnabled,
  unmountPreRecordPromptFromTab,
  unmountPreRecordPromptInTab,
  type PreRecordPromptHostApis,
} from '../src/pre-record-prompt.ts';
import { RECORDING_KEY } from '../src/messages.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

interface FakeStyle {
  props: Record<string, string>;
  setProperty(name: string, value: string): void;
}

interface FakeEl {
  tagName: string;
  id: string;
  type: string;
  title: string;
  disabled: boolean;
  hidden: boolean;
  isConnected: boolean;
  textContent: string;
  style: FakeStyle;
  attributes: Record<string, string>;
  children: FakeEl[];
  shadow: FakeShadowRoot | null;
  shadowRoot: null;
  listeners: Map<string, Array<(ev: unknown) => void>>;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  append(...items: FakeEl[]): void;
  remove(): void;
  attachShadow(init: { mode: 'open' | 'closed' }): FakeShadowRoot;
  addEventListener(type: string, cb: (ev: unknown) => void): void;
  dispatch(type: string, ev?: Record<string, unknown>): void;
}

interface FakeShadowRoot {
  mode: 'open' | 'closed';
  adoptedStyleSheets: unknown[];
  children: FakeEl[];
  append(...items: FakeEl[]): void;
}

function makeFakeTabDom(opts?: { sendMessageReply?: (msg: unknown) => unknown }) {
  const byId = new Map<string, FakeEl>();
  const shadowModeByHost = new Map<FakeEl, 'open' | 'closed'>();
  const closedShadowByHost = new Map<FakeEl, FakeShadowRoot>();
  const runtimeListeners: Array<(msg: unknown) => void> = [];
  const sentMessages: unknown[] = [];

  const markConnected = (el: FakeEl, connected: boolean): void => {
    el.isConnected = connected;
    for (const child of el.children) markConnected(child, connected);
  };

  const makeEl = (tag: string): FakeEl => {
    const props: Record<string, string> = {};
    let idVal = '';
    const el: FakeEl = {
      tagName: tag.toUpperCase(),
      get id() {
        return idVal;
      },
      set id(next: string) {
        if (idVal) byId.delete(idVal);
        idVal = next;
        if (next) byId.set(next, el);
      },
      type: '',
      title: '',
      disabled: false,
      hidden: false,
      isConnected: false,
      textContent: '',
      style: {
        props,
        setProperty(name: string, value: string) {
          props[name] = value;
        },
      },
      attributes: {},
      children: [],
      shadow: null,
      shadowRoot: null,
      listeners: new Map(),
      setAttribute(k, v) {
        el.attributes[k] = v;
        if (k === 'id') el.id = v;
      },
      getAttribute(k) {
        return k in el.attributes ? el.attributes[k]! : null;
      },
      append(...items) {
        for (const item of items) {
          el.children.push(item);
          markConnected(item, el.isConnected);
        }
      },
      remove() {
        if (el.id) byId.delete(el.id);
        markConnected(el, false);
        const idx = docElement.children.indexOf(el);
        if (idx >= 0) docElement.children.splice(idx, 1);
      },
      attachShadow(init) {
        const shadow: FakeShadowRoot = {
          mode: init.mode,
          adoptedStyleSheets: [],
          children: [],
          append(...items) {
            for (const item of items) {
              shadow.children.push(item);
              markConnected(item, el.isConnected);
            }
          },
        };
        el.shadow = shadow;
        shadowModeByHost.set(el, init.mode);
        if (init.mode === 'closed') closedShadowByHost.set(el, shadow);
        return shadow;
      },
      addEventListener(type, cb) {
        const list = el.listeners.get(type) ?? [];
        list.push(cb);
        el.listeners.set(type, list);
      },
      dispatch(type, ev = {}) {
        const list = el.listeners.get(type) ?? [];
        for (const cb of list) cb(ev);
      },
    };
    return el;
  };

  const docElement = makeEl('html');
  docElement.isConnected = true;

  vi.stubGlobal('document', {
    documentElement: docElement,
    createElement: makeEl,
    getElementById: (id: string) => byId.get(id) ?? null,
  });

  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: async (msg: unknown) => {
        sentMessages.push(msg);
        return opts?.sendMessageReply ? opts.sendMessageReply(msg) : { ok: true };
      },
      onMessage: {
        addListener: (cb: (msg: unknown) => void) => runtimeListeners.push(cb),
        removeListener: (cb: (msg: unknown) => void) => {
          const idx = runtimeListeners.indexOf(cb);
          if (idx >= 0) runtimeListeners.splice(idx, 1);
        },
      },
    },
  });

  const walkShadow = (root: FakeShadowRoot): FakeEl[] => {
    const out: FakeEl[] = [];
    const visit = (el: FakeEl): void => {
      out.push(el);
      for (const child of el.children) visit(child);
    };
    for (const child of root.children) visit(child);
    return out;
  };

  const findByRole = (host: FakeEl, role: string): FakeEl | undefined => {
    const shadow = closedShadowByHost.get(host);
    if (!shadow) return undefined;
    return walkShadow(shadow).find((el) => el.getAttribute('data-role') === role);
  };

  return {
    byId,
    docElement,
    sentMessages,
    shadowModeByHost,
    closedShadowByHost,
    runtimeListeners,
    findByRole,
    emitRuntimeMessage(msg: unknown) {
      for (const cb of runtimeListeners.slice()) cb(msg);
    },
  };
}

describe('pre-record-prompt config, preference, and dismissal helpers (#13814)', () => {
  it('builds a strictly secret-free config with localized strings and no em dashes', () => {
    const configVi = buildPreRecordPromptConfig({
      detected: { platform: 'google_meet', roomCode: 'abc-defg-hij', url: 'https://meet.google.com/abc-defg-hij' },
      strings: VIETNAMESE,
    });
    const configEn = buildPreRecordPromptConfig({
      detected: { platform: 'teams', roomCode: '123456', url: 'https://teams.microsoft.com/meet/123456' },
      strings: ENGLISH,
    });
    expect(configVi.callKey).toBe('google_meet:abc-defg-hij');
    expect(configVi.labels.title).toContain('Google Meet');
    expect(configEn.callKey).toBe('teams:123456');
    expect(configEn.labels.title).toContain('Microsoft Teams');
    // Distinct Teams /v2?meetingjoin=true or hash calls get distinct hashed keys without leaking raw query/hash.
    const teamsUrl1 = 'https://teams.microsoft.com/v2/?meetingjoin=true&anon=call-alpha';
    const teamsUrl2 = 'https://teams.microsoft.com/v2/?meetingjoin=true&anon=call-beta';
    const teamsKey1 = preRecordCallSessionKey(
      { platform: 'teams', roomCode: null, url: 'https://teams.microsoft.com/v2/' },
      teamsUrl1,
    );
    const teamsKey2 = preRecordCallSessionKey(
      { platform: 'teams', roomCode: null, url: 'https://teams.microsoft.com/v2/' },
      teamsUrl2,
    );
    expect(teamsKey1).not.toBe(teamsKey2);
    expect(teamsKey1).not.toContain('call-alpha');
    expect(teamsKey2).not.toContain('call-beta');
    // Teams pre-join -> in-call transitions sharing a 19:meeting_ thread ID map to the same dismissal key.
    const teamsPreJoin = preRecordCallSessionKey(
      { platform: 'teams', roomCode: null, url: 'https://teams.microsoft.com/_' },
      'https://teams.microsoft.com/_#/pre-join-calling/19%3ameeting_abc123%40thread.v2',
    );
    const teamsInCall = preRecordCallSessionKey(
      { platform: 'teams', roomCode: null, url: 'https://teams.microsoft.com/_' },
      'https://teams.microsoft.com/_#/calling/19%3ameeting_abc123%40thread.v2',
    );
    const teamsOtherThread = preRecordCallSessionKey(
      { platform: 'teams', roomCode: null, url: 'https://teams.microsoft.com/_' },
      'https://teams.microsoft.com/_#/calling/19%3ameeting_xyz999%40thread.v2',
    );
    expect(teamsPreJoin).toBe(teamsInCall);
    expect(teamsInCall).not.toBe(teamsOtherThread);
    expect(teamsPreJoin).not.toContain('abc123');
    const serialized = JSON.stringify({ configVi, configEn });
    expect(serialized).not.toContain('token');
    expect(serialized).not.toContain('orgId');
    expect(serialized).not.toContain('meetingId');
    expect(serialized).not.toContain('api.ludy.vn');
    expect(serialized).not.toContain('\u2014');
  });

  it('defaults pre-record prompt enabled to true unless explicitly false', async () => {
    expect(readPreRecordPromptEnabled(undefined)).toBe(true);
    expect(readPreRecordPromptEnabled(null)).toBe(true);
    expect(readPreRecordPromptEnabled('false')).toBe(true);
    expect(readPreRecordPromptEnabled(true)).toBe(true);
    expect(readPreRecordPromptEnabled(false)).toBe(false);

    const store: Record<string, unknown> = {};
    const area = {
      get: async (keys?: string | string[] | null) => {
        const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(store);
        return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]]));
      },
      set: async (items: Record<string, unknown>) => {
        Object.assign(store, items);
      },
    };
    expect(await loadPreRecordPromptEnabled(area)).toBe(true);
    await savePreRecordPromptEnabled(area, false);
    expect(store[PRE_RECORD_PROMPT_ENABLED_KEY]).toBe(false);
    expect(await loadPreRecordPromptEnabled(area)).toBe(false);
    await savePreRecordPromptEnabled(area, true);
    expect(await loadPreRecordPromptEnabled(area)).toBe(true);
  });

  it('persists per-call-tab session dismissals and clears only the closed tab', async () => {
    const sessionStore: Record<string, unknown> = {};
    const sessionArea = {
      get: async (keys?: string | string[] | null) => {
        const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(sessionStore);
        return Object.fromEntries(list.filter((k) => k in sessionStore).map((k) => [k, sessionStore[k]]));
      },
      set: async (items: Record<string, unknown>) => {
        Object.assign(sessionStore, items);
      },
    };
    const fallback = new Set<string>();
    const callA = preRecordCallSessionKey({
      platform: 'google_meet',
      roomCode: 'abc-defg-hij',
      url: 'https://meet.google.com/abc-defg-hij',
    });
    const callB = preRecordCallSessionKey({
      platform: 'zoom',
      roomCode: '123456789',
      url: 'https://zoom.us/wc/join/123456789',
    });

    await markPreRecordPromptDismissed(sessionArea, 7, callA, fallback);
    await markPreRecordPromptDismissed(sessionArea, 9, callB, fallback);

    // Cold worker fallback set cleared -> chrome.storage.session still suppresses re-prompting.
    const coldFallback = new Set<string>();
    expect(await isPreRecordPromptDismissed(sessionArea, 7, callA, coldFallback)).toBe(true);
    expect(await isPreRecordPromptDismissed(sessionArea, 7, callB, coldFallback)).toBe(false);
    expect(await isPreRecordPromptDismissed(sessionArea, 9, callB, coldFallback)).toBe(true);

    await clearPreRecordPromptDismissedForTab(sessionArea, 7, fallback);
    expect(await isPreRecordPromptDismissed(sessionArea, 7, callA, new Set())).toBe(false);
    expect(await isPreRecordPromptDismissed(sessionArea, 9, callB, new Set())).toBe(true);
    expect(readDismissedEntries(sessionStore[PRE_RECORD_DISMISSED_KEY])).toHaveLength(1);
  });

  it('validates untrusted pre-record-prompt:* messages strictly', () => {
    expect(parsePreRecordPromptMessage({ type: 'pre-record-prompt:dismiss' })).toEqual({
      type: 'pre-record-prompt:dismiss',
    });
    expect(parsePreRecordPromptMessage({ type: 'pre-record-prompt:open-popup' })).toEqual({
      type: 'pre-record-prompt:open-popup',
    });
    expect(parsePreRecordPromptMessage({ type: 'pre-record-prompt:start' })).toBeNull();
    expect(parsePreRecordPromptMessage({ type: 'start' })).toBeNull();
    expect(parsePreRecordPromptMessage(null)).toBeNull();
  });
});

describe('pre-record-prompt Closed Shadow DOM, idempotency, and permission gating (#13814)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('mounts once inside a Closed Shadow DOM, handles dismiss & open-popup fallback safely', async () => {
    let openOpened = false;
    const dom = makeFakeTabDom({
      sendMessageReply: (msg) => {
        if ((msg as { type?: string }).type === 'pre-record-prompt:open-popup') {
          return { ok: true, opened: openOpened };
        }
        return { ok: true };
      },
    });
    const config = buildPreRecordPromptConfig({
      detected: { platform: 'google_meet', roomCode: 'abc-defg-hij', url: 'https://meet.google.com/abc-defg-hij' },
      strings: ENGLISH,
    });

    expect(mountPreRecordPromptInTab(config)).toBe(true);
    const host = dom.byId.get(PRE_RECORD_PROMPT_HOST_ID);
    expect(host).toBeDefined();
    expect(host?.shadowRoot).toBeNull();
    expect(dom.shadowModeByHost.get(host!)).toBe('closed');
    expect(dom.runtimeListeners).toHaveLength(1);

    // Idempotent remount with same callKey does not duplicate listeners or remove host.
    expect(mountPreRecordPromptInTab(config)).toBe(true);
    expect(dom.runtimeListeners).toHaveLength(1);
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBe(host);

    // Start recording when openPopup is unavailable shows fallback guidance instead of silently failing.
    const startBtn = dom.findByRole(host!, 'start')!;
    const statusEl = dom.findByRole(host!, 'status')!;
    startBtn.dispatch('click');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dom.sentMessages).toEqual([{ type: 'pre-record-prompt:open-popup' }]);
    expect(statusEl.hidden).toBe(false);
    expect(statusEl.textContent).toBe(ENGLISH.preRecordPromptOpenFallback);

    // When openPopup succeeds, prompt unmounts cleanly.
    openOpened = true;
    startBtn.dispatch('click');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBeUndefined();
    expect(dom.runtimeListeners).toHaveLength(0);

    // Remount and dismiss sends pre-record-prompt:dismiss and unmounts immediately.
    expect(mountPreRecordPromptInTab(config)).toBe(true);
    const host2 = dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)!;
    dom.findByRole(host2, 'dismiss')!.dispatch('click');
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBeUndefined();
    expect(dom.sentMessages.at(-1)).toEqual({ type: 'pre-record-prompt:dismiss' });

    // Close button (x) dismisses cleanly too.
    expect(mountPreRecordPromptInTab(config)).toBe(true);
    const hostClose = dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)!;
    dom.findByRole(hostClose, 'close')!.dispatch('click');
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBeUndefined();
    expect(dom.sentMessages.at(-1)).toEqual({ type: 'pre-record-prompt:dismiss' });

    // UNAUTHORIZED reply from open-popup unmounts instead of showing fallback guidance.
    expect(mountPreRecordPromptInTab(config)).toBe(true);
    const hostUnauth = dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)!;
    const origSendReply = dom.sentMessages.length;
    openOpened = false;
    // Override response via runtime message spy for this click.
    const prevSend = (globalThis as unknown as { chrome: { runtime: { sendMessage: (m: unknown) => Promise<unknown> } } }).chrome.runtime.sendMessage;
    (globalThis as unknown as { chrome: { runtime: { sendMessage: (m: unknown) => Promise<unknown> } } }).chrome.runtime.sendMessage = async () => ({
      ok: false,
      opened: false,
      code: 'UNAUTHORIZED',
    });
    dom.findByRole(hostUnauth, 'start')!.dispatch('click');
    await new Promise((resolve) => setTimeout(resolve, 0));
    (globalThis as unknown as { chrome: { runtime: { sendMessage: (m: unknown) => Promise<unknown> } } }).chrome.runtime.sendMessage = prevSend;
    expect(dom.sentMessages.length).toBe(origSendReply);
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBeUndefined();

    // Runtime unmount message ignores mismatched callKey and honors matching callKey.
    expect(mountPreRecordPromptInTab(config)).toBe(true);
    dom.emitRuntimeMessage({ type: 'pre-record-prompt:unmount', callKey: 'zoom:other-call' });
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBeDefined();
    dom.emitRuntimeMessage({ type: 'pre-record-prompt:unmount', callKey: config.callKey });
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBeUndefined();

    // Remounting with a different callKey replaces the old host cleanly.
    expect(mountPreRecordPromptInTab(config)).toBe(true);
    const configB = buildPreRecordPromptConfig({
      detected: { platform: 'zoom', roomCode: '999999999', url: 'https://zoom.us/wc/join/999999999' },
      strings: ENGLISH,
    });
    expect(mountPreRecordPromptInTab(configB)).toBe(true);
    expect(dom.runtimeListeners).toHaveLength(1);
    expect(unmountPreRecordPromptInTab('google_meet:abc-defg-hij')).toBe(true);
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBeDefined();
    expect(unmountPreRecordPromptInTab(configB.callKey)).toBe(true);
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBeUndefined();

    // Orphaned host with no controller in a fresh isolated world is removed even when expectedCallKey is provided.
    const orphanHost = dom.docElement.children.length;
    expect(mountPreRecordPromptInTab(configB)).toBe(true);
    delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for('ludy.preRecordPrompt.v1')];
    expect(unmountPreRecordPromptInTab(configB.callKey)).toBe(true);
    expect(dom.byId.get(PRE_RECORD_PROMPT_HOST_ID)).toBeUndefined();
    expect(dom.docElement.children.length).toBe(orphanHost);
  });

  it('refuses injection without scripting + pinned meeting host permission', async () => {
    const config = buildPreRecordPromptConfig({
      detected: { platform: 'google_meet', roomCode: 'abc-defg-hij', url: 'https://meet.google.com/abc-defg-hij' },
      strings: VIETNAMESE,
    });
    const executeScriptCalls: unknown[] = [];
    const executeScript: NonNullable<PreRecordPromptHostApis['scripting']>['executeScript'] = async (injection) => {
      executeScriptCalls.push(injection);
      return [{ result: true as never }];
    };
    const apisNoOrigin: PreRecordPromptHostApis = {
      permissions: {
        contains: async (req) => Boolean(req.permissions?.includes('scripting')),
      },
      scripting: { executeScript },
    };
    expect(await mountPreRecordPromptIfPermitted(11, 'https://meet.google.com/abc-defg-hij', config, apisNoOrigin)).toBe(false);
    expect(executeScriptCalls).toHaveLength(0);

    const apisNonMeeting: PreRecordPromptHostApis = {
      permissions: { contains: async () => true },
      scripting: { executeScript },
    };
    expect(await mountPreRecordPromptIfPermitted(11, 'https://example.com/call', config, apisNonMeeting)).toBe(false);
    expect(executeScriptCalls).toHaveLength(0);

    const sendMessage = vi.fn(async () => {
      throw new Error('no receiver');
    });
    await unmountPreRecordPromptFromTab(11, {
      permissions: { contains: async () => true },
      scripting: { executeScript },
      tabs: { sendMessage },
    }, config.callKey);
    expect(executeScriptCalls).toHaveLength(1);
    expect(executeScriptCalls[0]).toEqual({
      target: { tabId: 11 },
      func: unmountPreRecordPromptInTab,
      args: [config.callKey],
    });
  });
});

describe('background.ts pre-record prompt lifecycle and trust boundary (#13814)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('prompts once per call session when signed in and idle, never auto-records, and respects toggle + dismissal', async () => {
    vi.resetModules();
    const EXT_ID = 'ext-pre-record-test';
    const MEET_URL = 'https://meet.google.com/abc-defg-hij';
    const storageLocal: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        activeOrg: 'org-1',
        accounts: {
          'org-1': {
            orgId: 'org-1',
            orgSlug: 'dos',
            token: 'crx_secret',
            tokenId: 'tok-1',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        },
        enabled: { meetings: true },
      },
    };
    const storageSession: Record<string, unknown> = {};
    const runtimeListeners: Array<(msg: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | undefined> = [];
    const storageListeners: Array<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void> = [];
    const tabUpdatedListeners: Array<(tabId: number, changeInfo: { url?: string; title?: string; status?: string }, tab: { id?: number; url?: string; active?: boolean }) => void> = [];
    const tabRemovedListeners: Array<(tabId: number) => void> = [];
    const executeScript = vi.fn<(injection: { target: { tabId: number }; func: unknown; args?: unknown[] }) => Promise<Array<{ result: boolean }>>>(
      async () => [{ result: true }],
    );
    const openPopup = vi.fn(async () => undefined);
    const sendTabMessage = vi.fn(async () => undefined);
    let currentTabUrl = MEET_URL;

    vi.stubGlobal('navigator', { language: 'en-US' });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'en' },
      permissions: {
        contains: async () => true,
        onAdded: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
      },
      scripting: { executeScript },
      tabs: {
        query: async () => [{ id: 42, url: currentTabUrl, active: true }],
        get: async (tabId: number) => ({ id: tabId, url: currentTabUrl, active: true }),
        sendMessage: sendTabMessage,
        onUpdated: { addListener: (cb: (tabId: number, changeInfo: { url?: string; title?: string; status?: string }, tab: { id?: number; url?: string; active?: boolean }) => void) => tabUpdatedListeners.push(cb) },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: (cb: (tabId: number) => void) => tabRemovedListeners.push(cb) },
      },
      windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener: () => undefined } },
      action: {
        setBadgeText: async () => undefined,
        setBadgeBackgroundColor: async () => undefined,
        setTitle: async () => undefined,
        openPopup,
      },
      storage: {
        local: {
          setAccessLevel: async () => undefined,
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in storageLocal).map((k) => [k, storageLocal[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(storageLocal, items),
          remove: async (key: string) => {
            delete storageLocal[key];
          },
        },
        session: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in storageSession).map((k) => [k, storageSession[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(storageSession, items),
          remove: async (key: string) => {
            delete storageSession[key];
          },
        },
        onChanged: {
          addListener: (cb: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) =>
            storageListeners.push(cb),
        },
      },
      runtime: {
        id: EXT_ID,
        onMessage: {
          addListener: (cb: (msg: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | undefined) =>
            runtimeListeners.push(cb),
        },
      },
    });

    await import('../src/background.ts');
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Initial startup detected active Google Meet tab and mounted prompt (never wrote RECORDING_KEY).
    expect(executeScript).toHaveBeenCalledTimes(1);
    expect(storageLocal[RECORDING_KEY]).toBeUndefined();
    const injectedConfig = (executeScript.mock.calls[0]?.[0] as { args?: [unknown] } | undefined)?.args?.[0];
    expect(JSON.stringify(injectedConfig)).not.toContain('crx_secret');

    // Title-only update while already prompted does not re-inject executeScript.
    for (const cb of tabUpdatedListeners) cb(42, { title: 'Updated title' }, { id: 42, url: currentTabUrl, active: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(executeScript).toHaveBeenCalledTimes(1);

    // Navigating to a second call followed immediately by a title update still triggers a fresh full mount.
    currentTabUrl = 'https://teams.microsoft.com/v2/?meetingjoin=true&call=second';
    for (const cb of tabUpdatedListeners) {
      cb(42, { url: currentTabUrl }, { id: 42, url: currentTabUrl, active: true });
      cb(42, { title: 'Teams call' }, { id: 42, url: currentTabUrl, active: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(executeScript).toHaveBeenCalledTimes(2);
    currentTabUrl = MEET_URL;

    const callMsg = (msg: unknown, sender: unknown) =>
      new Promise<unknown>((resolve) => {
        const handled = runtimeListeners[0]!(msg, sender, resolve);
        if (!handled) resolve(undefined);
      });

    // Rejects sub-frame sender and non-meeting tab URL.
    expect(
      await callMsg({ type: 'pre-record-prompt:dismiss' }, { id: EXT_ID, tab: { id: 42, url: MEET_URL }, frameId: 2 }),
    ).toEqual({ ok: false, code: 'UNAUTHORIZED' });
    expect(
      await callMsg({ type: 'pre-record-prompt:open-popup' }, { id: EXT_ID, tab: { id: 42, url: 'https://evil.example/' }, frameId: 0 }),
    ).toEqual({ ok: false, code: 'UNAUTHORIZED' });

    // Valid Start click returns opened: false (toolbar-icon guidance, never calls openPopup or writes RECORDING_KEY).
    expect(
      await callMsg({ type: 'pre-record-prompt:open-popup' }, { id: EXT_ID, tab: { id: 42, url: MEET_URL }, frameId: 0 }),
    ).toEqual({ ok: true, opened: false });
    expect(openPopup).not.toHaveBeenCalled();
    expect(storageLocal[RECORDING_KEY]).toBeUndefined();
    expect(readPromptedTabIds(storageSession[PRE_RECORD_PROMPTED_TABS_KEY])).toEqual([42]);

    // Dismiss persists per-(tabId, callKey) and removes tab from prompted set.
    expect(
      await callMsg({ type: 'pre-record-prompt:dismiss' }, { id: EXT_ID, tab: { id: 42, url: MEET_URL }, frameId: 0 }),
    ).toEqual({ ok: true });
    expect(readDismissedEntries(storageSession[PRE_RECORD_DISMISSED_KEY])).toHaveLength(1);
    expect(readPromptedTabIds(storageSession[PRE_RECORD_PROMPTED_TABS_KEY])).toEqual([]);

    // Same-document navigation: A (dismissed) -> B (mounts) -> back to A forces unmount of B's prompt.
    const CALL_B = 'https://teams.microsoft.com/v2/?meetingjoin=true&call=b-return';
    currentTabUrl = CALL_B;
    for (const cb of tabUpdatedListeners) cb(42, { url: CALL_B }, { id: 42, url: CALL_B, active: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    sendTabMessage.mockClear();
    currentTabUrl = MEET_URL;
    for (const cb of tabUpdatedListeners) cb(42, { url: MEET_URL }, { id: 42, url: MEET_URL, active: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sendTabMessage).toHaveBeenCalledWith(42, { type: 'pre-record-prompt:unmount' });

    // Toggling off unmounts any active prompt cleanly (even across persisted prompted tabs).
    storageSession[PRE_RECORD_PROMPTED_TABS_KEY] = [42];
    storageLocal[PRE_RECORD_PROMPT_ENABLED_KEY] = false;
    for (const cb of storageListeners) {
      cb({ [PRE_RECORD_PROMPT_ENABLED_KEY]: { oldValue: true, newValue: false } }, 'local');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sendTabMessage).toHaveBeenCalledWith(42, { type: 'pre-record-prompt:unmount' });
    expect(readPromptedTabIds(storageSession[PRE_RECORD_PROMPTED_TABS_KEY])).toEqual([]);

    // Closing the tab clears its dismissed session entries.
    for (const cb of tabRemovedListeners) cb(42);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(readDismissedEntries(storageSession[PRE_RECORD_DISMISSED_KEY])).toHaveLength(0);
  });
});
