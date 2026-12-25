// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Closed Shadow-DOM Floating Capture Bar (#12817):
// secret-free config, CSP-safe inline DOM construction, Closed Shadow DOM, drag/collapse/timer/markers/Alt+1..5 IME-safe shortcuts,
// optional permission gating with graceful fallback, and background.ts trust-boundary & lifecycle integration.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildFloatingBarConfig,
  FLOATING_BAR_HOST_ID,
  mountFloatingBarIfPermitted,
  mountFloatingBarInTab,
  parseFloatingBarMessage,
  unmountFloatingBarInTab,
  type FloatingBarHostApis,
} from '../src/floating-bar.ts';
import { LIVE_NOTE_QUEUE_SESSION_KEY } from '../src/live-note-queue.ts';
import { LIVE_NOTES_SESSION_KEY } from '../src/live-notes-session.ts';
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
  value: string;
  title: string;
  placeholder: string;
  maxLength: number;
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
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  setPointerCapture(id: number): void;
  dispatch(type: string, ev?: Record<string, unknown>): void;
}

interface FakeShadowRoot {
  mode: 'open' | 'closed';
  adoptedStyleSheets: unknown[];
  children: FakeEl[];
  append(...items: FakeEl[]): void;
}

function makeFakeTabDom() {
  const byId = new Map<string, FakeEl>();
  const shadowModeByHost = new Map<FakeEl, 'open' | 'closed'>();
  const closedShadowByHost = new Map<FakeEl, FakeShadowRoot>();
  const windowListeners = new Map<string, Array<(ev: unknown) => void>>();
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
      value: '',
      title: '',
      placeholder: '',
      maxLength: 0,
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
      // Closed shadow DOM always exposes host.shadowRoot === null to page JS.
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
        const idx = docEl.children.indexOf(el);
        if (idx !== -1) docEl.children.splice(idx, 1);
      },
      attachShadow(init) {
        const shadow: FakeShadowRoot = {
          mode: init.mode,
          adoptedStyleSheets: [],
          children: [],
          append(...items) {
            for (const item of items) shadow.children.push(item);
          },
        };
        el.shadow = shadow;
        shadowModeByHost.set(el, init.mode);
        closedShadowByHost.set(el, shadow);
        return shadow;
      },
      addEventListener(type, cb) {
        const list = el.listeners.get(type) ?? [];
        list.push(cb);
        el.listeners.set(type, list);
      },
      getBoundingClientRect() {
        return { left: 900, top: 600, width: 320, height: 80 };
      },
      setPointerCapture() {},
      dispatch(type, ev = {}) {
        for (const cb of el.listeners.get(type) ?? []) cb(ev);
      },
    };
    return el;
  };

  const docEl = makeEl('html');
  docEl.isConnected = true;

  vi.stubGlobal('document', {
    documentElement: docEl,
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => byId.get(id) ?? null,
  });
  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener(type: string, cb: (ev: unknown) => void) {
      const list = windowListeners.get(type) ?? [];
      list.push(cb);
      windowListeners.set(type, list);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      const list = windowListeners.get(type) ?? [];
      const idx = list.indexOf(cb);
      if (idx !== -1) list.splice(idx, 1);
    },
  });
  let nextSendMessageReply: unknown = { ok: true, status: 'saved', pendingCount: 0 };
  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: async (msg: unknown) => {
        sentMessages.push(msg);
        return nextSendMessageReply;
      },
      onMessage: {
        addListener(cb: (msg: unknown) => void) {
          runtimeListeners.push(cb);
        },
        removeListener(cb: (msg: unknown) => void) {
          const idx = runtimeListeners.indexOf(cb);
          if (idx !== -1) runtimeListeners.splice(idx, 1);
        },
      },
    },
  });

  const walkShadow = (root: FakeShadowRoot): FakeEl[] => {
    const out: FakeEl[] = [];
    const visit = (el: FakeEl) => {
      out.push(el);
      for (const child of el.children) visit(child);
    };
    for (const top of root.children) visit(top);
    return out;
  };

  return {
    docEl,
    byId,
    shadowModeByHost,
    closedShadowByHost,
    windowListeners,
    runtimeListeners,
    sentMessages,
    walkShadow,
    dispatchWindow(type: string, ev: Record<string, unknown>) {
      for (const cb of Array.from(windowListeners.get(type) ?? [])) cb(ev);
    },
    emitRuntimeMessage(msg: unknown) {
      for (const cb of Array.from(runtimeListeners)) cb(msg);
    },
    setNextReply(reply: unknown) {
      nextSendMessageReply = reply;
    },
  };
}

afterEach(() => {
  try {
    unmountFloatingBarInTab();
  } catch {
    // ignore
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('floating-bar trust boundary and config (#12817)', () => {
  it('builds a strictly secret-free config with 5 canonical markers and zero tokens/URLs/IDs', () => {
    const config = buildFloatingBarConfig({
      recording: {
        startedAt: 1_700_000_000_000,
        elapsedMs: 15_000,
        paused: false,
      },
      lang: 'vi',
      strings: VIETNAMESE,
      pendingCount: 2,
    });
    expect(config.markers.map((m) => [m.id, m.label, m.shortcutDigit])).toEqual([
      ['decision', 'Quyết định', 1],
      ['pricing', 'Giá/Chốt', 2],
      ['action', 'Việc cần làm', 3],
      ['risk', 'Rủi ro', 4],
      ['question', 'Câu hỏi', 5],
    ]);
    const serialized = JSON.stringify(config);
    expect(serialized).not.toContain('crx_');
    expect(serialized).not.toContain('api.ludy');
    expect(serialized).not.toContain('app.ludy');
    expect(serialized).not.toContain('tokenId');
    expect(serialized).not.toContain('orgId');
    expect(serialized).not.toContain('meetingId');
    expect(serialized).not.toContain('\u2014');
  });

  it('validates untrusted floating-bar:* messages strictly', () => {
    expect(parseFloatingBarMessage({ type: 'floating-bar:marker', tagId: 'risk', elapsedSeconds: 42 })).toEqual({
      type: 'floating-bar:marker',
      tagId: 'risk',
      elapsedSeconds: 42,
    });
    expect(parseFloatingBarMessage({ type: 'floating-bar:marker', tagId: 'important' })).toBeNull();
    expect(parseFloatingBarMessage({ type: 'floating-bar:note', text: '  Chốt\u202E hợp đồng  ', elapsedSeconds: 9 })).toEqual({
      type: 'floating-bar:note',
      text: 'Chốt hợp đồng',
      elapsedSeconds: 9,
    });
    expect(parseFloatingBarMessage({ type: 'floating-bar:note', text: '   ' })).toBeNull();
    expect(parseFloatingBarMessage({ type: 'floating-bar:pause' })).toEqual({ type: 'floating-bar:pause' });
    expect(parseFloatingBarMessage({ type: 'floating-bar:resume' })).toEqual({ type: 'floating-bar:resume' });
    expect(parseFloatingBarMessage({ type: 'floating-bar:stop' })).toEqual({ type: 'floating-bar:stop' });
    expect(parseFloatingBarMessage({ type: 'unknown' })).toBeNull();
  });
});

describe('floating-bar Closed Shadow DOM, CSP resilience, controls, and shortcuts (#12817)', () => {
  it('mounts Closed Shadow DOM with inline styles even when CSSStyleSheet fails under strict CSP, supports drag/collapse/markers/Alt+1..5 IME-safe shortcuts, and unmounts cleanly', async () => {
    const dom = makeFakeTabDom();
    // Simulate strict page CSP blocking constructable stylesheet creation.
    vi.stubGlobal('CSSStyleSheet', function ThrowingSheet() {
      throw new Error('CSP style-src blocked');
    });

    const config = buildFloatingBarConfig({
      recording: { startedAt: Date.now() - 65_000, elapsedMs: 0, paused: false },
      lang: 'vi',
      strings: VIETNAMESE,
      pendingCount: 0,
    });

    expect(mountFloatingBarInTab(config)).toBe(true);
    const host = dom.byId.get(FLOATING_BAR_HOST_ID)!;
    expect(host).toBeDefined();
    expect(host.shadowRoot).toBeNull();
    expect(dom.shadowModeByHost.get(host)).toBe('closed');

    const shadow = dom.closedShadowByHost.get(host)!;
    const nodes = dom.walkShadow(shadow);
    // Zero <style> tags or external <img>/<link> assets.
    expect(nodes.some((n) => n.tagName === 'STYLE' || n.tagName === 'LINK' || n.tagName === 'IMG')).toBe(false);

    const byRole = (role: string) => nodes.find((n) => n.getAttribute('data-role') === role)!;
    const byMarker = (id: string) => nodes.find((n) => n.getAttribute('data-marker') === id)!;

    expect(byRole('timer').textContent).toMatch(/^REC 01:0[56]$/);
    expect(byMarker('decision')).toBeDefined();
    expect(byMarker('pricing')).toBeDefined();
    expect(byMarker('action')).toBeDefined();
    expect(byMarker('risk')).toBeDefined();
    expect(byMarker('question')).toBeDefined();

    // 1-click marker dispatches floating-bar:marker.
    byMarker('risk').dispatch('click');
    await Promise.resolve();
    expect(dom.sentMessages[0]).toMatchObject({ type: 'floating-bar:marker', tagId: 'risk' });

    // Untrusted synthetic keydown dispatched by a page script is rejected.
    dom.dispatchWindow('keydown', {
      isTrusted: false,
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 50,
      code: 'Digit2',
      key: '2',
      preventDefault: () => undefined,
    });
    expect(dom.sentMessages).toHaveLength(1);

    // Trusted IME-safe Alt+2 dispatches pricing marker (works on macOS via event.code = 'Digit2').
    let prevented = false;
    dom.dispatchWindow('keydown', {
      isTrusted: true,
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 50,
      code: 'Digit2',
      key: '™',
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(dom.sentMessages[1]).toMatchObject({ type: 'floating-bar:marker', tagId: 'pricing' });

    // IME composition (isComposing / keyCode 229) and Ctrl+Alt+1 are ignored.
    dom.dispatchWindow('keydown', {
      isTrusted: true,
      altKey: true,
      isComposing: true,
      code: 'Digit1',
      key: '1',
      preventDefault: () => undefined,
    });
    dom.dispatchWindow('keydown', {
      isTrusted: true,
      altKey: true,
      ctrlKey: true,
      code: 'Digit1',
      key: '1',
      preventDefault: () => undefined,
    });
    expect(dom.sentMessages).toHaveLength(2);

    // Quick-note Enter ignores IME composition, submits on real Enter, clears only on ok, and preserves draft on error.
    const input = byRole('note-input');
    input.value = 'Gửi hợp đồng hôm nay';
    input.dispatch('keydown', { key: 'Enter', isComposing: true, keyCode: 229, preventDefault: () => undefined });
    expect(dom.sentMessages).toHaveLength(2);
    input.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13, preventDefault: () => undefined });
    expect(dom.sentMessages[2]).toMatchObject({ type: 'floating-bar:note', text: 'Gửi hợp đồng hôm nay' });
    await vi.waitFor(() => {
      expect(input.value).toBe('');
    });

    dom.setNextReply({ ok: false, code: 'QUEUE_FULL', pendingCount: 50 });
    input.value = 'Bản nháp không bị mất';
    input.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13, preventDefault: () => undefined });
    await vi.waitFor(() => {
      expect(byRole('sync').textContent).toBe('Chờ gửi (50)');
    });
    expect(input.value).toBe('Bản nháp không bị mất');
    dom.setNextReply({ ok: true, status: 'saved', pendingCount: 0 });

    // Collapse / expand toggle.
    const collapseBtn = byRole('collapse');
    const body = byRole('body');
    collapseBtn.dispatch('click');
    expect(body.style.props.display).toBe('none');
    expect(collapseBtn.getAttribute('aria-expanded')).toBe('false');
    collapseBtn.dispatch('click');
    expect(body.style.props.display).toBe('flex');
    expect(collapseBtn.getAttribute('aria-expanded')).toBe('true');

    // Drag clamps within viewport bounds.
    byRole('drag').dispatch('pointerdown', { clientX: 910, clientY: 610, pointerId: 1 });
    dom.dispatchWindow('pointermove', { clientX: -50, clientY: -50 });
    expect(host.style.props.left).toBe('8px');
    expect(host.style.props.top).toBe('8px');
    dom.dispatchWindow('pointerup', {});

    // Pause, Stop, and runtime sync message update timer & badge.
    byRole('pause').dispatch('click');
    byRole('stop').dispatch('click');
    expect(dom.sentMessages.some((m) => (m as { type?: string }).type === 'floating-bar:pause')).toBe(true);
    expect(dom.sentMessages.some((m) => (m as { type?: string }).type === 'floating-bar:stop')).toBe(true);

    dom.emitRuntimeMessage({
      type: 'floating-bar:sync',
      paused: false,
      elapsedMs: 65_000,
      resumedAt: Date.now(),
      pendingCount: 0,
      syncState: 'saved',
    });
    expect(byRole('timer').textContent).toBe('REC 01:05');

    dom.emitRuntimeMessage({
      type: 'floating-bar:sync',
      paused: true,
      elapsedMs: 90_000,
      resumedAt: null,
      pendingCount: 3,
      syncState: 'queued',
    });
    expect(byRole('timer').textContent).toBe('PAUSE 01:30');
    expect(byRole('sync').textContent).toBe('Chờ gửi (3)');

    // Interrupted drag via pointercancel cleanly stops dragging (position stays at 8px).
    byRole('drag').dispatch('pointerdown', { clientX: 50, clientY: 50, pointerId: 1 });
    dom.dispatchWindow('pointercancel', {});
    dom.dispatchWindow('pointermove', { clientX: 400, clientY: 400 });
    expect(host.style.props.left).toBe('8px');

    // Unmount removes host and detaches all window + runtime listeners.
    dom.emitRuntimeMessage({ type: 'floating-bar:unmount' });
    expect(dom.byId.get(FLOATING_BAR_HOST_ID)).toBeUndefined();
    expect(dom.windowListeners.get('keydown') ?? []).toHaveLength(0);
    expect(dom.windowListeners.get('pointercancel') ?? []).toHaveLength(0);
    expect(dom.runtimeListeners).toHaveLength(0);
  });

  it('gracefully skips mounting with zero console errors when scripting or pinned host permission is missing', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const executeScriptCalls: unknown[] = [];
    const executeScript: NonNullable<FloatingBarHostApis['scripting']>['executeScript'] = async (injection) => {
      executeScriptCalls.push(injection);
      return [{ result: true as never }];
    };
    const config = buildFloatingBarConfig({
      recording: { startedAt: Date.now(), elapsedMs: 0, paused: false },
      lang: 'en',
      strings: ENGLISH,
      pendingCount: 0,
    });

    // Missing scripting permission -> returns false, never calls executeScript.
    const deniedScripting = await mountFloatingBarIfPermitted(10, 'https://meet.google.com/abc-defg-hij', config, {
      permissions: { contains: async (req) => !req.permissions?.includes('scripting') },
      scripting: { executeScript },
    });
    expect(deniedScripting).toBe(false);
    expect(executeScriptCalls).toHaveLength(0);

    // Missing host origin permission -> returns false, never calls executeScript.
    const deniedOrigin = await mountFloatingBarIfPermitted(10, 'https://meet.google.com/abc-defg-hij', config, {
      permissions: { contains: async (req) => !req.origins?.length },
      scripting: { executeScript },
    });
    expect(deniedOrigin).toBe(false);
    expect(executeScriptCalls).toHaveLength(0);

    // Non-call URL -> returns false.
    const nonCall = await mountFloatingBarIfPermitted(10, 'https://example.com/blog', config, {
      permissions: { contains: async () => true },
      scripting: { executeScript },
    });
    expect(nonCall).toBe(false);
    expect(executeScriptCalls).toHaveLength(0);

    // Permitted Zoom tab -> injects cleanly.
    const allowedZoom = await mountFloatingBarIfPermitted(10, 'https://us05web.zoom.us/wc/123456789/join', config, {
      permissions: { contains: async () => true },
      scripting: { executeScript },
    });
    expect(allowedZoom).toBe(true);
    expect(executeScriptCalls).toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('background.ts floating-bar trust boundary, pre-stop flush, and cleanup (#12817)', () => {
  it('enforces sender.id, activeRecordingTabId, verified scope, flushes queued markers BEFORE capture-stop, and unmounts on stop/org-switch', async () => {
    vi.resetModules();
    const EXT_ID = 'ext-floating-bar-test';
    const MEETING_ID = '33333333-3333-4333-8333-333333333333';
    const ACTIVE_TAB_ID = 42;
    const OTHER_TAB_ID = 99;
    const TAB_URL = 'https://meet.google.com/abc-defg-hij';

    const localData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        activeOrg: 'org-1',
        accounts: {
          'org-1': {
            orgId: 'org-1',
            orgSlug: 'demo',
            orgName: 'Demo',
            token: `crx_${'d'.repeat(43)}`,
            tokenId: 'tok-1',
            expiresAt: '2028-01-01T00:00:00.000Z',
          },
          'org-2': {
            orgId: 'org-2',
            orgSlug: 'other',
            orgName: 'Other',
            token: `crx_${'e'.repeat(43)}`,
            tokenId: 'tok-2',
            expiresAt: '2028-01-01T00:00:00.000Z',
          },
        },
        enabled: { meetings: true },
      },
    };
    const sessionData: Record<string, unknown> = {};
    const events: string[] = [];
    const tabMessages: Array<{ tabId: number; msg: unknown }> = [];
    const executedScripts: Array<{ tabId: number; funcName: string; args: unknown[] }> = [];
    let failNotesAppend = true;
    let onMessageListener:
      | ((raw: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | undefined)
      | null = null;
    const storageChangedListeners: Array<
      (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
    > = [];

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/config')) {
        return new Response(JSON.stringify({ uploads: 'direct', modules: ['meetings'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/extension/me')) {
        return new Response(
          JSON.stringify({
            tokenId: 'tok-1',
            orgId: 'org-1',
            orgSlug: 'demo',
            orgName: 'Demo',
            scopes: ['meetings'],
            expiresAt: '2028-01-01T00:00:00.000Z',
            features: { meetings: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/rpc/meetings/notesAppend')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: { text?: string } };
        if (failNotesAppend) {
          events.push(`notesAppend:fail:${parsed.json.text ?? ''}`);
          return new Response(JSON.stringify({ code: 'UNAVAILABLE', message: 'Offline' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        events.push(`notesAppend:ok:${parsed.json.text ?? ''}`);
        return new Response(
          JSON.stringify({ json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-25T09:00:00.000Z' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        id: EXT_ID,
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        sendMessage: async (msg: { type?: string }) => {
          if (msg.type === 'capture-start') {
            return { ok: true, meetingId: MEETING_ID, startedAt: Date.now(), micMissing: false };
          }
          if (msg.type === 'capture-stop') {
            events.push('capture-stop');
            return { ok: true, uploaded: true, meetingId: MEETING_ID };
          }
          if (msg.type === 'capture-status') {
            return { active: Boolean(localData[RECORDING_KEY]) };
          }
          return { ok: false, reason: 'idle' };
        },
        onMessage: {
          addListener(cb: (raw: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | undefined) {
            onMessageListener = cb;
          },
          removeListener() {},
        },
      },
      offscreen: {
        createDocument: async () => undefined,
        closeDocument: async () => undefined,
      },
      action: {
        setBadgeText: async () => undefined,
        setBadgeBackgroundColor: async () => undefined,
        setTitle: async () => undefined,
      },
      permissions: {
        contains: async () => true,
        onAdded: { addListener() {} },
        onRemoved: { addListener() {} },
      },
      tabs: {
        query: async () => [{ id: ACTIVE_TAB_ID, url: TAB_URL, active: true }],
        get: async (tabId: number) => ({ id: tabId, url: TAB_URL }),
        sendMessage: async (tabId: number, msg: unknown) => {
          tabMessages.push({ tabId, msg });
          return { ok: true };
        },
        onUpdated: { addListener() {} },
        onActivated: { addListener() {} },
        onRemoved: { addListener() {} },
      },
      windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener() {} } },
      scripting: {
        executeScript: async (inj: { target: { tabId: number }; func: { name: string }; args?: unknown[] }) => {
          executedScripts.push({ tabId: inj.target.tabId, funcName: inj.func.name, args: inj.args ?? [] });
          return [{ result: true }];
        },
      },
      storage: {
        local: {
          setAccessLevel: async () => undefined,
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in localData).map((k) => [k, localData[k]]));
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(localData, items);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete localData[k];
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
        onChanged: {
          addListener(cb: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) {
            storageChangedListeners.push(cb);
          },
          removeListener() {},
        },
      },
    });

    await import('../src/background.ts');
    expect(onMessageListener).not.toBeNull();

    const invokeMessage = (raw: unknown, sender: unknown): Promise<unknown> =>
      new Promise((resolve) => {
        let replied = false;
        const ret = onMessageListener!(raw, sender, (res) => {
          replied = true;
          resolve(res);
        });
        if (!ret && !replied) resolve(undefined);
      });

    // 1. Start recording on ACTIVE_TAB_ID -> mounts floating bar with strictly secret-free config.
    const startReply = await invokeMessage(
      {
        type: 'start',
        title: 'Họp khách hàng',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        keepVideo: false,
        liveNotes: false,
        streamId: 'stream-1',
        joinUrl: TAB_URL,
        tabId: ACTIVE_TAB_ID,
      },
      { id: EXT_ID },
    );
    expect(startReply).toMatchObject({ ok: true, meetingId: MEETING_ID });
    await vi.waitFor(() => {
      expect(executedScripts.some((s) => s.funcName === 'mountFloatingBarInTab' && s.tabId === ACTIVE_TAB_ID)).toBe(true);
    });
    const mountArgsJson = JSON.stringify(executedScripts[0]?.args ?? []);
    expect(mountArgsJson).not.toContain('crx_');
    expect(mountArgsJson).not.toContain('api.ludy');

    // 2. Trust boundary: foreign extension sender is ignored.
    const foreignRes = await invokeMessage(
      { type: 'floating-bar:marker', tagId: 'decision' },
      { id: 'evil-ext', tab: { id: ACTIVE_TAB_ID, url: TAB_URL } },
    );
    expect(foreignRes).toBeUndefined();

    // 3. Trust boundary: wrong tab id is rejected with UNAUTHORIZED.
    const wrongTabRes = await invokeMessage(
      { type: 'floating-bar:marker', tagId: 'decision' },
      { id: EXT_ID, tab: { id: OTHER_TAB_ID, url: TAB_URL } },
    );
    expect(wrongTabRes).toEqual({ ok: false, code: 'UNAUTHORIZED' });

    // 4. Trust boundary: tab context cannot call popup-only live-note:enqueue.
    const spoofedPopupRes = await invokeMessage(
      { type: 'live-note:enqueue', meetingId: MEETING_ID, elapsedSeconds: 5, text: 'spoof', isBookmark: false },
      { id: EXT_ID, tab: { id: ACTIVE_TAB_ID, url: TAB_URL } },
    );
    expect(spoofedPopupRes).toMatchObject({ ok: false, handled: true, code: 'INVALID' });

    // 5. Valid floating-bar marker while offline -> queued in chrome.storage.session (NOT local!).
    const markerReply = await invokeMessage(
      { type: 'floating-bar:marker', tagId: 'decision', elapsedSeconds: 18 },
      { id: EXT_ID, tab: { id: ACTIVE_TAB_ID, url: TAB_URL } },
    );
    expect(markerReply).toEqual({ ok: true, status: 'queued', pendingCount: 1 });
    expect(sessionData[LIVE_NOTE_QUEUE_SESSION_KEY]).toBeDefined();
    expect(localData[LIVE_NOTE_QUEUE_SESSION_KEY]).toBeUndefined();

    // 6. Server recovers -> stopping recording flushes queued marker BEFORE capture-stop, then wipes session queue & unmounts bar!
    failNotesAppend = false;
    const stopReply = await invokeMessage({ type: 'stop' }, { id: EXT_ID });
    expect(stopReply).toMatchObject({ ok: true, meetingId: MEETING_ID });

    const okNoteIndex = events.indexOf('notesAppend:ok:[Quyết định]');
    const captureStopIndex = events.indexOf('capture-stop');
    expect(okNoteIndex).toBeGreaterThan(-1);
    expect(captureStopIndex).toBeGreaterThan(okNoteIndex);
    expect(sessionData[LIVE_NOTE_QUEUE_SESSION_KEY]).toBeUndefined();
    expect(sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
    expect(tabMessages.some((m) => m.tabId === ACTIVE_TAB_ID && (m.msg as { type?: string }).type === 'floating-bar:unmount')).toBe(true);

    // 7. Org switch storage event also wipes session queue and unmounts cleanly.
    sessionData[LIVE_NOTE_QUEUE_SESSION_KEY] = { meetingId: MEETING_ID, orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1', items: [] };
    for (const listener of storageChangedListeners) {
      listener(
        {
          'ludy-extension-state': {
            oldValue: localData['ludy-extension-state'],
            newValue: { ...(localData['ludy-extension-state'] as Record<string, unknown>), activeOrg: 'org-2' },
          },
        },
        'local',
      );
    }
    await vi.waitFor(() => {
      expect(sessionData[LIVE_NOTE_QUEUE_SESSION_KEY]).toBeUndefined();
    });
  });
});
