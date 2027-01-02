// Browser push in the SPA (#1238): the one Trusted Types policy passes only the service worker's own URL, the policy is
// created once and only when push is turned on, and the service worker shows a push and opens only a Ludy path of
// its own origin, with no fetch handler and no imported script.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SW_POLICY, SW_SCOPE, SW_URL, deviceOf, keyBytes, swScriptUrl } from '../src/lib/push.ts';

const SW_SOURCE = readFileSync(new URL('../public/assets/sw.js', import.meta.url), 'utf8');

describe('the ludy-sw Trusted Types policy', () => {
  it('passes the service worker URL exactly and refuses anything else', () => {
    expect(SW_URL).toBe('/assets/sw.js');
    expect(SW_SCOPE).toBe('/assets/');
    expect(SW_POLICY).toBe('ludy-sw');
    expect(swScriptUrl('/assets/sw.js')).toBe('/assets/sw.js');
    for (const url of ['/assets/sw.js?x', '/assets/sw.js#x', '//evil/sw.js', 'https://evil.example/assets/sw.js', 'javascript:alert(1)', 'data:text/javascript,1', '/assets/../sw.js', '/assets/SW.js', ' /assets/sw.js', '']) {
      expect(() => swScriptUrl(url), url).toThrow(TypeError);
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('is created once, lazily, by turning push on, with createScriptURL as its only rule', async () => {
    const created: { name: string; rules: Record<string, unknown> }[] = [];
    vi.stubGlobal('trustedTypes', {
      createPolicy: (name: string, rules: Record<string, unknown>) => {
        if (created.some((c) => c.name === name)) throw new TypeError('duplicate policy');
        created.push({ name, rules });
        return { createScriptURL: (u: string) => (rules.createScriptURL as (s: string) => string)(u) };
      },
    });
    const registered: unknown[] = [];
    const sub = { endpoint: 'https://push.example/1', options: { applicationServerKey: null }, toJSON: () => ({ endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } }), unsubscribe: async () => true };
    const reg = { active: {}, pushManager: { getSubscription: async () => null, subscribe: async () => sub } };
    vi.stubGlobal('Notification', { requestPermission: async () => 'granted', permission: 'default' });
    vi.stubGlobal('navigator', { serviceWorker: { register: async (url: unknown) => (registered.push(url), reg), getRegistration: async () => reg } });
    const push = await import('../src/lib/push.ts');
    // Importing the module creates nothing.
    expect(created).toEqual([]);
    await push.enablePush('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
    await push.enablePush('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
    expect(created.map((c) => c.name)).toEqual(['ludy-sw']);
    expect(Object.keys(created[0]?.rules ?? {})).toEqual(['createScriptURL']);
    expect(registered).toEqual(['/assets/sw.js', '/assets/sw.js']);
  });

  it('shares ensureNotificationServiceWorker across local notifications and Web Push, awaiting activation and handling redundant/already-settled states', async () => {
    const created: string[] = [];
    vi.stubGlobal('trustedTypes', {
      createPolicy: (name: string, rules: Record<string, unknown>) => {
        if (created.includes(name)) throw new TypeError('duplicate policy');
        created.push(name);
        return { createScriptURL: (u: string) => (rules.createScriptURL as (s: string) => string)(u) };
      },
    });
    const listeners = new Set<() => void>();
    const installingWorker = {
      state: 'installing',
      addEventListener: (_type: string, cb: () => void) => listeners.add(cb),
      removeEventListener: (_type: string, cb: () => void) => listeners.delete(cb),
    };
    const reg: { active: object | null; installing: typeof installingWorker | null; waiting: null; pushManager: object } = {
      active: null,
      installing: installingWorker,
      waiting: null,
      pushManager: {
        getSubscription: async () => null,
        subscribe: async () => ({
          endpoint: 'https://push.example/2',
          options: { applicationServerKey: null },
          toJSON: () => ({ endpoint: 'https://push.example/2', keys: { p256dh: 'p', auth: 'a' } }),
          unsubscribe: async () => true,
        }),
      },
    };
    const register = vi.fn(async () => reg);
    vi.stubGlobal('Notification', { requestPermission: async () => 'granted', permission: 'granted' });
    vi.stubGlobal('window', { isSecureContext: true });
    vi.stubGlobal('navigator', { serviceWorker: { register, getRegistration: async () => reg } });

    const push = await import('../src/lib/push.ts');
    expect(push.notificationServiceWorkerSupported()).toBe(true);

    let settled = false;
    const ensurePromise = push.ensureNotificationServiceWorker().then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(register).toHaveBeenCalledWith('/assets/sw.js', { scope: '/assets/' });

    installingWorker.state = 'activated';
    reg.active = installingWorker;
    reg.installing = null;
    for (const cb of Array.from(listeners)) cb();
    expect(await ensurePromise).toBe(reg);
    expect(listeners.size).toBe(0);

    // Calling enablePush afterwards reuses the same ludy-sw policy without throwing duplicate policy error.
    await push.enablePush('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
    expect(created).toEqual(['ludy-sw']);

    // Already-redundant worker rejects immediately.
    const redundantWorker = { state: 'redundant', addEventListener: vi.fn(), removeEventListener: vi.fn() };
    register.mockResolvedValueOnce({ active: null, installing: redundantWorker, waiting: null, pushManager: {} });
    await expect(push.ensureNotificationServiceWorker()).rejects.toThrow('service worker not installed');

    // installing -> redundant transition rejects and cleans up listener.
    const redundantListeners = new Set<() => void>();
    const failingWorker = {
      state: 'installing',
      addEventListener: (_type: string, cb: () => void) => redundantListeners.add(cb),
      removeEventListener: (_type: string, cb: () => void) => redundantListeners.delete(cb),
    };
    register.mockResolvedValueOnce({ active: null, installing: failingWorker, waiting: null, pushManager: {} });
    const failingPromise = push.ensureNotificationServiceWorker();
    await Promise.resolve();
    failingWorker.state = 'redundant';
    for (const cb of Array.from(redundantListeners)) cb();
    await expect(failingPromise).rejects.toThrow('service worker not installed');
    expect(redundantListeners.size).toBe(0);

    // active worker still in 'activating' state waits for 'activated'.
    const activatingListeners = new Set<() => void>();
    const activatingWorker = {
      state: 'activating',
      addEventListener: (_type: string, cb: () => void) => activatingListeners.add(cb),
      removeEventListener: (_type: string, cb: () => void) => activatingListeners.delete(cb),
    };
    const activatingReg = { active: activatingWorker, installing: null, waiting: null, pushManager: {} };
    register.mockResolvedValueOnce(activatingReg);
    let activatingSettled = false;
    const activatingPromise = push.ensureNotificationServiceWorker().then((result) => {
      activatingSettled = true;
      return result;
    });
    await Promise.resolve();
    expect(activatingSettled).toBe(false);
    activatingWorker.state = 'activated';
    for (const cb of Array.from(activatingListeners)) cb();
    expect(await activatingPromise).toBe(activatingReg);
    expect(activatingListeners.size).toBe(0);

    // Stalled activation times out cleanly and removes its listener.
    vi.useFakeTimers();
    try {
      const stalledListeners = new Set<() => void>();
      const stalledWorker = {
        state: 'installing',
        addEventListener: (_type: string, cb: () => void) => stalledListeners.add(cb),
        removeEventListener: (_type: string, cb: () => void) => stalledListeners.delete(cb),
      };
      register.mockResolvedValueOnce({ active: null, installing: stalledWorker, waiting: null, pushManager: {} });
      const stalledPromise = push.ensureNotificationServiceWorker();
      const rejection = expect(stalledPromise).rejects.toThrow('service worker activation timed out');
      await vi.advanceTimersByTimeAsync(10_000);
      await rejection;
      expect(stalledListeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    // Non-secure context reports unsupported.
    vi.stubGlobal('window', { isSecureContext: false });
    expect(push.notificationServiceWorkerSupported()).toBe(false);
  });
});

describe('forgetting this device on sign-out', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function withSubscription(endpoint: string | null) {
    let unsubscribed = 0;
    const sub = endpoint ? { endpoint, unsubscribe: async () => (unsubscribed++, true) } : null;
    vi.stubGlobal('Notification', { permission: 'granted' });
    vi.stubGlobal('PushManager', class {});
    vi.stubGlobal('window', { isSecureContext: true, PushManager: class {}, Notification: {} });
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => sub } }) } });
    const push = await import('../src/lib/push.ts');
    return { push, unsubscribed: () => unsubscribed };
  }

  it("removes this device's row, then ends the browser's subscription, even when the row cannot be removed", async () => {
    const ok = await withSubscription('https://push.example/1');
    const removed: string[] = [];
    await ok.push.forgetPushDevice(async (e) => removed.push(e));
    expect(removed).toEqual(['https://push.example/1']);
    expect(ok.unsubscribed()).toBe(1);
    vi.resetModules();
    const failing = await withSubscription('https://push.example/2');
    await failing.push.forgetPushDevice(() => Promise.reject(new Error('offline')));
    expect(failing.unsubscribed()).toBe(1);
    vi.resetModules();
    const slow = await withSubscription('https://push.example/3');
    await slow.push.forgetPushDevice(() => new Promise(() => undefined), 10);
    expect(slow.unsubscribed()).toBe(1);
  });

  it('does nothing without a subscription', async () => {
    const none = await withSubscription(null);
    const removed: string[] = [];
    await none.push.forgetPushDevice(async (e) => removed.push(e));
    expect(removed).toEqual([]);
  });
});

describe('push helpers', () => {
  it('names the browser and the system of a user agent', () => {
    expect(deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36')).toEqual({ browser: 'Chrome', os: 'Windows' });
    expect(deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0')).toEqual({ browser: 'Edge', os: 'Windows' });
    expect(deviceOf('Mozilla/5.0 (X11; Linux x86_64; rv:144.0) Gecko/20100101 Firefox/144.0')).toEqual({ browser: 'Firefox', os: 'Linux' });
    expect(deviceOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1')).toEqual({ browser: 'Safari', os: 'iOS' });
    expect(deviceOf('Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36')).toEqual({ browser: 'Chrome', os: 'Android' });
    expect(deviceOf('curl/8')).toEqual({ browser: null, os: null });
  });

  it('reads a base64url key into bytes', () => {
    expect([...keyBytes('AQID_-8')]).toEqual([1, 2, 3, 255, 239]);
  });
});

// The service worker run in a sandbox with a fake ServiceWorkerGlobalScope.
function loadWorker() {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const self = {
    location: { origin: 'https://ludy.example' },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    skipWaiting: () => undefined,
    clients: { claim: async () => undefined, openWindow: async (url: string) => (opened.push(url), null) },
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => (shown.push({ title, options }), undefined) },
  };
  runInNewContext(SW_SOURCE, { self, URL });
  const fire = async (type: string, event: Record<string, unknown>) => {
    let wait: Promise<unknown> = Promise.resolve();
    listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
  };
  return { listeners, shown, opened, fire };
}

describe('the service worker', () => {
  const POST = '/acme/social/0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b';

  it('handles push, notification clicks, and capability ping only: no fetch handler, no imported script', () => {
    const w = loadWorker();
    expect([...w.listeners.keys()].sort()).toEqual(['activate', 'install', 'message', 'notificationclick', 'push']);
    // The code, without its comments (which name what it does not do).
    const code = SW_SOURCE.replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/importScripts|addEventListener\(\s*['"]fetch|caches\b|\bfetch\s*\(|\beval\b|new Function/);
  });

  it('answers the notifications capability handshake message (#14120)', () => {
    const w = loadWorker();
    const replies: unknown[] = [];
    w.listeners.get('message')?.({
      data: { type: 'ludy-sw-capabilities' },
      ports: [{ postMessage: (msg: unknown) => replies.push(msg) }],
    });
    expect(replies).toEqual([{ version: 2, notifications: true }]);
  });

  it('shows the push and opens a Ludy path of its own origin', async () => {
    const w = loadWorker();
    await w.fire('push', { data: { json: () => ({ title: 'Ludy', body: 'Có bài đang chờ bạn duyệt', url: POST, tag: 'review_requested:x' }) } });
    expect(w.shown).toEqual([{ title: 'Ludy', options: { body: 'Có bài đang chờ bạn duyệt', tag: 'review_requested:x', icon: '/assets/icon-192.png', data: { path: POST } } }]);
    let closed = false;
    await w.fire('notificationclick', { notification: { data: w.shown[0]?.options.data, close: () => (closed = true) } });
    expect(closed).toBe(true);
    expect(w.opened).toEqual([`https://ludy.example${POST}`]);
  });

  it('opens the posts assigned to the reader (#1359)', async () => {
    const w = loadWorker();
    await w.fire('push', { data: { json: () => ({ title: 'Ludy', body: 'Bạn được giao 3 bài mới', url: '/acme/social?assignee=me', tag: 'assigned:x' }) } });
    await w.fire('notificationclick', { notification: { data: w.shown[0]?.options.data, close: () => undefined } });
    expect(w.opened).toEqual(['https://ludy.example/acme/social?assignee=me']);
  });

  it('opens a meeting and the meetings list (#3736)', async () => {
    const w = loadWorker();
    const MEETING = '/acme/meetings/0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b';
    for (const url of [MEETING, '/acme/meetings']) {
      await w.fire('push', { data: { json: () => ({ title: 'Ludy', body: 'Bản nháp biên bản đã sẵn sàng để bạn xem', url, tag: 'meetings.summary_ready:x' }) } });
    }
    for (const shown of w.shown) await w.fire('notificationclick', { notification: { data: shown.options.data, close: () => undefined } });
    expect(w.opened).toEqual([`https://ludy.example${MEETING}`, 'https://ludy.example/acme/meetings']);
  });

  it('opens the work and Social notifications routes and rejects variants (#14120)', async () => {
    const w = loadWorker();
    for (const path of ['/acme/notifications', '/o/acme/notifications', '/acme/social/notifications', '/o/acme/social/notifications']) {
      await w.fire('notificationclick', { notification: { data: { path }, close: () => undefined } });
    }
    expect(w.opened).toEqual([
      'https://ludy.example/acme/notifications',
      'https://ludy.example/o/acme/notifications',
      'https://ludy.example/acme/social/notifications',
      'https://ludy.example/o/acme/social/notifications',
    ]);
    w.opened.length = 0;
    for (const path of ['/notifications', '/acme/notifications?x=1', '/acme/notifications#x', '/acme/notifications/extra', '/acme/social/notifications/extra', 'https://evil.example/acme/notifications', '/ACME/notifications']) {
      await w.fire('notificationclick', { notification: { data: { path }, close: () => undefined } });
    }
    expect(w.opened).toEqual([]);
  });

  it('focuses an acknowledging workspace tab (skipping public pages) and falls back to openWindow (#14120)', async () => {
    class FakeMessageChannel {
      port1: { onmessage: ((event: unknown) => void) | null; close: () => void };
      port2: { sendAck: () => void };
      constructor() {
        this.port1 = { onmessage: null, close: () => undefined };
        this.port2 = { sendAck: () => this.port1.onmessage?.({ data: { ack: true } }) };
      }
    }

    const runClick = async (clientsList: Array<{ url: string; focus: () => Promise<void>; postMessage: (msg: unknown, transfer?: unknown[]) => void }>) => {
      const listeners = new Map<string, (event: unknown) => void>();
      const opened: string[] = [];
      const self = {
        location: { origin: 'https://ludy.example' },
        MessageChannel: FakeMessageChannel,
        addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
        skipWaiting: () => undefined,
        clients: {
          claim: async () => undefined,
          openWindow: async (url: string) => (opened.push(url), null),
          matchAll: async () => clientsList,
        },
        registration: { showNotification: async () => undefined },
      };
      runInNewContext(SW_SOURCE, { self, URL, setTimeout, clearTimeout });
      let wait: Promise<unknown> = Promise.resolve();
      listeners.get('notificationclick')?.({
        notification: { data: { path: '/acme/notifications' }, close: () => undefined },
        waitUntil: (p: Promise<unknown>) => (wait = p),
      });
      await wait;
      return opened;
    };

    // Public-page client alone: skipped, opens new window.
    let publicFocused = 0;
    const publicClient = {
      url: 'https://ludy.example/-/quote/abc',
      focus: async () => {
        publicFocused += 1;
      },
      postMessage: (_msg: unknown, transfer?: unknown[]) => (transfer?.[0] as { sendAck: () => void } | undefined)?.sendAck(),
    };
    expect(await runClick([publicClient])).toEqual(['https://ludy.example/acme/notifications']);
    expect(publicFocused).toBe(0);

    // Public-page client ahead of workspace client: skips public, probes and clicks only workspace.
    const posted: unknown[] = [];
    let wsFocused = 0;
    const wsClient = {
      url: 'https://ludy.example/acme/overview',
      focus: async () => {
        wsFocused += 1;
      },
      postMessage: (msg: unknown, transfer?: unknown[]) => {
        posted.push(msg);
        (transfer?.[0] as { sendAck: () => void } | undefined)?.sendAck();
      },
    };
    expect(await runClick([publicClient, wsClient])).toEqual([]);
    expect(publicFocused).toBe(0);
    expect(wsFocused).toBe(1);
    expect(posted).toEqual([
      { type: 'ludy-notification-ping', path: '/acme/notifications' },
      { type: 'ludy-notification-click', path: '/acme/notifications' },
    ]);

    // Workspace client that never acknowledges: falls back to openWindow.
    let silentFocused = 0;
    const silentClient = {
      url: 'https://ludy.example/acme/overview',
      focus: async () => {
        silentFocused += 1;
      },
      postMessage: () => undefined,
    };
    expect(await runClick([silentClient])).toEqual(['https://ludy.example/acme/notifications']);
    expect(silentFocused).toBe(0);
  });

  it('opens nothing for a meetings link that is not a notification path (#3736)', async () => {
    const w = loadWorker();
    for (const url of ['/meetings/x', '/acme/meetings?x=1', '/acme/meetings/x', '/acme/meetings/0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b#x', '/acme/meetings/0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b/edit', 'https://evil.example/acme/meetings']) {
      await w.fire('push', { data: { json: () => ({ title: 'Ludy', body: 'x', url }) } });
    }
    for (const shown of w.shown) await w.fire('notificationclick', { notification: { data: shown.options.data, close: () => undefined } });
    expect(w.opened).toEqual([]);
  });

  it('opens nothing for a link that is not a Ludy notification path', async () => {
    const w = loadWorker();
    for (const url of ['https://evil.example/acme/social/channels', '//evil.example/o/acme/social/channels', 'javascript:alert(1)', '/acme/settings', '/acme/social/channels?x=1', `${POST}#x`, '/acme/social/new?channel=x', '/acme/social?assignee=other', '/acme/social?assignee=me&x=1', '/acme/social']) {
      await w.fire('push', { data: { json: () => ({ title: 'Ludy', body: 'x', url }) } });
      await w.fire('notificationclick', { notification: { data: w.shown.at(-1)?.options.data, close: () => undefined } });
    }
    expect(w.shown.every((s) => (s.options.data as { path: unknown }).path === null)).toBe(true);
    expect(w.opened).toEqual([]);
    // A push that is not JSON still shows, with no link.
    await w.fire('push', { data: { json: () => JSON.parse('not json') } });
    expect(w.shown.at(-1)).toMatchObject({ title: 'Ludy', options: { body: '', data: { path: null } } });
  });
});
