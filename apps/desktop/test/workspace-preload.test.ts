// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the sandboxed workspace preload IPC bridge (#10439).
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const PRELOAD_PATH = fileURLToPath(new URL('../src/workspace-preload.cjs', import.meta.url));
const PRELOAD_SOURCE = readFileSync(PRELOAD_PATH, 'utf8').replace(/\r\n/g, '\n');

interface NotetakerStateSnapshot {
  readonly phase: string;
  readonly elapsedMs: number;
  readonly pendingRecordings: number;
  readonly meetingsEnabled: boolean;
  readonly reconnectNeeded: boolean;
  readonly canRecord: boolean;
  readonly desktopSignedIn: boolean;
  readonly quickAddAvailable: boolean;
  readonly retryingRecordings: boolean;
  readonly orgMismatch: boolean;
}

interface WorkspaceBridgeApi {
  readonly hasInsetTitleBar: boolean;
  readonly setBadgeCount: (count: unknown) => void;
  readonly showNotification: (title: unknown, options?: unknown) => void;
  readonly onNavigateRoute: (callback: unknown) => () => void;
  readonly getNotetakerState: () => Promise<NotetakerStateSnapshot | null>;
  readonly onNotetakerState: (callback: unknown) => () => void;
  readonly openRecordConsent: () => Promise<boolean>;
  readonly pauseRecording: () => Promise<boolean>;
  readonly resumeRecording: () => Promise<boolean>;
  readonly stopRecording: () => Promise<boolean>;
  readonly openQuickAdd: () => Promise<boolean>;
  readonly openSettings: () => Promise<boolean>;
  readonly retryPendingRecordings: () => Promise<boolean>;
}

type IpcListener = (event: unknown, ...args: unknown[]) => void;

interface LoadedPreload {
  readonly exposedName: string;
  readonly api: WorkspaceBridgeApi;
  readonly requiredModules: readonly string[];
  readonly exposeInMainWorld: ReturnType<typeof vi.fn<(name: string, api: unknown) => void>>;
  readonly send: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => void>>;
  readonly invoke: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>;
  readonly on: ReturnType<typeof vi.fn<(channel: string, listener: IpcListener) => void>>;
  readonly removeListener: ReturnType<typeof vi.fn<(channel: string, listener: IpcListener) => void>>;
  readonly emitIpc: (channel: string, ...args: unknown[]) => void;
  readonly listenerCount: (channel: string) => number;
}

function loadWorkspacePreload(options?: { userActive?: boolean; platform?: string }): LoadedPreload {
  const emitter = new EventEmitter();
  const requiredModules: string[] = [];
  let exposedName = '';
  let exposedApi: unknown = null;

  const exposeInMainWorld = vi.fn<(name: string, api: unknown) => void>((name, api) => {
    exposedName = name;
    exposedApi = api;
  });

  const send = vi.fn<(channel: string, ...args: unknown[]) => void>();
  const invoke = vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>(() => Promise.resolve(true));
  const on = vi.fn<(channel: string, listener: IpcListener) => void>((channel, listener) => {
    emitter.on(channel, listener);
  });
  const removeListener = vi.fn<(channel: string, listener: IpcListener) => void>((channel, listener) => {
    emitter.removeListener(channel, listener);
  });

  const mockRequire = (id: string): unknown => {
    requiredModules.push(id);
    if (id !== 'electron') {
      throw new Error(`Unexpected require in sandboxed preload: ${id}`);
    }
    return {
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { send, invoke, on, removeListener },
    };
  };

  vm.runInNewContext(
    PRELOAD_SOURCE,
    {
      require: mockRequire,
      URL: globalThis.URL,
      ...(options?.userActive !== undefined
        ? { navigator: { userActivation: { isActive: options.userActive } } }
        : {}),
      ...(options?.platform !== undefined ? { process: { platform: options.platform } } : {}),
    },
    { filename: PRELOAD_PATH },
  );

  if (exposedApi === null || typeof exposedApi !== 'object') {
    throw new Error('Expected workspace-preload.cjs to expose an API object');
  }

  return {
    exposedName,
    api: exposedApi as WorkspaceBridgeApi,
    requiredModules,
    exposeInMainWorld,
    send,
    invoke,
    on,
    removeListener,
    emitIpc: (channel, ...args) => {
      emitter.emit(channel, {}, ...args);
    },
    listenerCount: (channel) => emitter.listenerCount(channel),
  };
}

describe('workspace-preload.cjs', () => {
  it('exposes a frozen ludyWorkspace bridge and imports only electron', () => {
    expect(PRELOAD_SOURCE.startsWith('// SPDX-License-Identifier: AGPL-3.0-only\n')).toBe(true);
    expect(PRELOAD_SOURCE).not.toContain('\u2014');

    const codeWithoutComments = PRELOAD_SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(
      /\/\/.*$/gm,
      '',
    );
    const requireCalls = codeWithoutComments.match(/\brequire\([^)]*\)/g) ?? [];
    expect(requireCalls).toEqual(["require('electron')"]);

    const loaded = loadWorkspacePreload();
    expect(loaded.requiredModules).toEqual(['electron']);
    expect(loaded.exposeInMainWorld).toHaveBeenCalledTimes(1);
    expect(loaded.exposedName).toBe('ludyWorkspace');
    expect(Object.keys(loaded.api).sort()).toEqual([
      'getNotetakerState',
      'hasInsetTitleBar',
      'oauthRedirectUri',
      'onNavigateRoute',
      'onNotetakerState',
      'openQuickAdd',
      'openRecordConsent',
      'openSettings',
      'pauseRecording',
      'resumeRecording',
      'retryPendingRecordings',
      'setBadgeCount',
      'showNotification',
      'stopRecording',
    ]);
    expect(loaded.api.hasInsetTitleBar).toBe(false);
    expect((loaded.api as unknown as Record<string, unknown>).oauthRedirectUri).toBe(
      'vn.ludy.desktop://oauth-login/callback',
    );
    expect(Object.isFrozen(loaded.api)).toBe(true);

    expect(() => {
      (loaded.api as unknown as Record<string, unknown>).hasInsetTitleBar = true;
    }).toThrow(TypeError);
    expect(() => {
      (loaded.api as unknown as Record<string, unknown>).setBadgeCount = () => undefined;
    }).toThrow(TypeError);
    expect(() => {
      (loaded.api as unknown as Record<string, unknown>).injected = true;
    }).toThrow(TypeError);
  });

  it('exposes frozen hasInsetTitleBar true only on macOS (#14199)', () => {
    const mac = loadWorkspacePreload({ platform: 'darwin' });
    expect(mac.api.hasInsetTitleBar).toBe(true);
    expect(Object.isFrozen(mac.api)).toBe(true);
    expect(() => {
      (mac.api as unknown as Record<string, unknown>).hasInsetTitleBar = false;
    }).toThrow(TypeError);

    expect(loadWorkspacePreload({ platform: 'win32' }).api.hasInsetTitleBar).toBe(false);
    expect(loadWorkspacePreload({ platform: 'linux' }).api.hasInsetTitleBar).toBe(false);
    expect(loadWorkspacePreload().api.hasInsetTitleBar).toBe(false);
  });

  it('enforces setBadgeCount integer bounds and normalizes -0 to 0', () => {
    const loaded = loadWorkspacePreload();

    loaded.api.setBadgeCount(0);
    loaded.api.setBadgeCount(-0);
    loaded.api.setBadgeCount(1);
    loaded.api.setBadgeCount(42);
    loaded.api.setBadgeCount(9999);

    expect(loaded.send).toHaveBeenCalledTimes(5);
    expect(loaded.send).toHaveBeenNthCalledWith(1, 'workspace-set-badge-count', 0);
    expect(loaded.send).toHaveBeenNthCalledWith(2, 'workspace-set-badge-count', 0);
    expect(loaded.send).toHaveBeenNthCalledWith(3, 'workspace-set-badge-count', 1);
    expect(loaded.send).toHaveBeenNthCalledWith(4, 'workspace-set-badge-count', 42);
    expect(loaded.send).toHaveBeenNthCalledWith(5, 'workspace-set-badge-count', 9999);

    const negZeroCall = loaded.send.mock.calls[1];
    expect(negZeroCall).toBeDefined();
    expect(Object.is(negZeroCall?.[1], 0)).toBe(true);
    expect(Object.is(negZeroCall?.[1], -0)).toBe(false);

    loaded.send.mockClear();
    const rejectedCounts: unknown[] = [
      -1,
      10000,
      1e20,
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      '5',
      null,
      undefined,
      {},
      [],
      true,
      5n,
    ];
    for (const badCount of rejectedCounts) {
      loaded.api.setBadgeCount(badCount);
    }
    expect(loaded.send).not.toHaveBeenCalled();
  });

  it('sanitizes and bounds showNotification title, body, and tag while dropping blank titles', () => {
    const loaded = loadWorkspacePreload();

    // Valid Vietnamese text and safe options pass through intact; unknown keys are stripped.
    loaded.api.showNotification('Cuộc họp mới', {
      body: 'Kế hoạch quý 4',
      tag: 'meeting-42',
      route: '/meetings/42',
      extra: 'ignored',
    });
    expect(loaded.send).toHaveBeenCalledTimes(1);
    expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'Cuộc họp mới', {
      body: 'Kế hoạch quý 4',
      tag: 'meeting-42',
      route: '/meetings/42',
    });

    // Rejects non-string, blank, whitespace-only, control-only, bidi-only, and lone-surrogate-only titles.
    loaded.send.mockClear();
    for (const badTitle of [
      null,
      undefined,
      123,
      {},
      '',
      '   \t\r\n  ',
      '\u0000\u0007\u001f\u007f\u009f',
      '\u200e\u200f\u202e\u2066\u2028\u2029',
      '\uD800',
      '\uDC00',
      '\uDC00\uD800',
      ' \uDC00 \uD800 ',
    ]) {
      loaded.api.showNotification(badTitle, { body: 'Should not send' });
    }
    expect(loaded.send).not.toHaveBeenCalled();

    // Strips C0, C1, bidi, line/paragraph separators, and lone surrogates while keeping valid surrogate pairs.
    loaded.send.mockClear();
    loaded.api.showNotification('  Hi\u0005\u007f\u0085\u202e\u2066\uD800\u2028🎉\uDC00  ', {
      body: '\u0007\u200fHello\u2029\uD800!',
      tag: '\u0000tag\u202a-\uDC001\u009f',
    });
    expect(loaded.send).toHaveBeenCalledTimes(1);
    expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'Hi🎉', {
      body: 'Hello!',
      tag: 'tag-1',
    });

    // Blank/control-only body and tag are omitted from safeOptions.
    loaded.send.mockClear();
    loaded.api.showNotification('Title', {
      body: '   \u202e\u0007  ',
      tag: '\uD800\u0000 ',
    });
    const blankOptsCall = loaded.send.mock.calls[0];
    const blankOpts = blankOptsCall?.[2] as Record<string, unknown> | undefined;
    expect(blankOptsCall?.[1]).toBe('Title');
    expect(blankOpts).toEqual({});
    expect(blankOpts !== undefined && 'body' in blankOpts).toBe(false);
    expect(blankOpts !== undefined && 'tag' in blankOpts).toBe(false);

    // Enforces Unicode code-point caps without splitting surrogate pairs (title: 256, body: 256, tag: 128).
    loaded.send.mockClear();
    const longTitle = `a${'🎉'.repeat(300)}`;
    const longBody = `b${'🚀'.repeat(300)}`;
    const longTag = `t${'🔥'.repeat(200)}`;
    loaded.api.showNotification(longTitle, { body: longBody, tag: longTag });
    expect(loaded.send).toHaveBeenCalledTimes(1);
    const boundedCall = loaded.send.mock.calls[0];
    const sentTitle = boundedCall?.[1] as string;
    const sentOpts = boundedCall?.[2] as { body?: string; tag?: string };
    expect(Array.from(sentTitle)).toHaveLength(256);
    expect(sentTitle).toBe(`a${'🎉'.repeat(255)}`);
    expect(Array.from(sentOpts.body ?? '')).toHaveLength(256);
    expect(sentOpts.body).toBe(`b${'🚀'.repeat(255)}`);
    expect(Array.from(sentOpts.tag ?? '')).toHaveLength(128);
    expect(sentOpts.tag).toBe(`t${'🔥'.repeat(127)}`);

    // Handles oversized raw input (> 4096 chars) safely, including stripping a dangling high surrogate at index 4095.
    loaded.send.mockClear();
    const boundarySurrogateTitle = `${'\u0000'.repeat(4094)}a🎉extra`;
    loaded.api.showNotification(boundarySurrogateTitle);
    expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'a', {});
  });

  it('guards showNotification options against non-plain objects, inherited properties, prototype pollution, and throwing traps', () => {
    const loaded = loadWorkspacePreload();

    // Non-plain objects and inherited-only objects produce empty options without throwing.
    class CustomOptions {
      body = 'class-body';
      tag = 'class-tag';
      route = '/meetings/1';
    }
    const inheritedProto = { body: 'inherited-body', tag: 'inherited-tag', route: '/inherited' };
    const derivedOptions = Object.create(inheritedProto) as Record<string, unknown>;
    const nullProtoParent = Object.create(null) as Record<string, unknown>;
    nullProtoParent.body = 'null-inherited';
    nullProtoParent.route = '/null-inherited';
    const derivedFromNullParent = Object.create(nullProtoParent) as Record<string, unknown>;

    for (const badOptions of [
      undefined,
      null,
      'body',
      123,
      true,
      ['arr'],
      new Date(),
      new Map([['body', 'map']]),
      new CustomOptions(),
      derivedOptions,
      derivedFromNullParent,
    ]) {
      loaded.send.mockClear();
      expect(() => loaded.api.showNotification('Safe title', badOptions)).not.toThrow();
      expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'Safe title', {});
    }

    // Null-prototype plain objects with own properties are accepted cleanly.
    loaded.send.mockClear();
    const nullProtoOwn = Object.create(null) as Record<string, unknown>;
    nullProtoOwn.body = 'Own body';
    nullProtoOwn.tag = 'own-tag';
    nullProtoOwn.route = '/meetings/7';
    loaded.api.showNotification('Null proto', nullProtoOwn);
    expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'Null proto', {
      body: 'Own body',
      tag: 'own-tag',
      route: '/meetings/7',
    });

    // Defends against prototype pollution on Object.prototype via Object.hasOwn.
    loaded.send.mockClear();
    const protoRecord = Object.prototype as unknown as Record<string, unknown>;
    try {
      Object.defineProperty(protoRecord, 'body', {
        value: 'polluted-body',
        configurable: true,
        writable: true,
      });
      Object.defineProperty(protoRecord, 'route', {
        value: '/polluted',
        configurable: true,
        writable: true,
      });
      loaded.api.showNotification('Clean title', {});
      expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'Clean title', {});
    } finally {
      delete protoRecord.body;
      delete protoRecord.route;
    }

    // Throwing getters are isolated per property so remaining valid options still pass.
    loaded.send.mockClear();
    const throwingOptions: Record<string, unknown> = { route: '/meetings/8' };
    Object.defineProperty(throwingOptions, 'body', {
      enumerable: true,
      get() {
        throw new Error('body getter trap');
      },
    });
    Object.defineProperty(throwingOptions, 'tag', {
      enumerable: true,
      get() {
        throw new Error('tag getter trap');
      },
    });
    expect(() => loaded.api.showNotification('Trap title', throwingOptions)).not.toThrow();
    expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'Trap title', {
      route: '/meetings/8',
    });

    // Hostile and revoked Proxy traps fail closed without throwing.
    loaded.send.mockClear();
    const hostileProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('getPrototypeOf trap');
        },
      },
    );
    const hostileHasOwnProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('getOwnPropertyDescriptor trap');
        },
      },
    );
    const { proxy: revokedProxy, revoke } = Proxy.revocable({ body: 'revoked' }, {});
    revoke();
    expect(() => loaded.api.showNotification('Proxy 1', hostileProtoProxy)).not.toThrow();
    expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'Proxy 1', {});
    loaded.send.mockClear();
    expect(() => loaded.api.showNotification('Proxy 2', hostileHasOwnProxy)).not.toThrow();
    expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'Proxy 2', {});
    loaded.send.mockClear();
    expect(() => loaded.api.showNotification('Proxy 3', revokedProxy)).not.toThrow();
    expect(loaded.send).toHaveBeenCalledWith('workspace-show-notification', 'Proxy 3', {});
  });

  it('validates showNotification routes with isSafeRoute matching workspace-window parity', () => {
    const loaded = loadWorkspacePreload();

    const invalidRoutes = [
      '',
      '../admin',
      '/../admin',
      '/./admin',
      '/\\evil',
      '/%2e%2e/admin',
      '/%2E%2E/admin',
      '/foo/%2e%2e/bar',
      '/foo%2f..%2fadmin',
      '/foo%5cadmin',
      '/%252e%252e/admin',
      '/%25252520',
      '/bad%ZZ',
      '/chat\x05',
      '/chat\u2028',
      '/chat\u2029',
      '/chat\u202e',
      '/chat\u2066',
      '/chat with space',
      '/chat\uD800',
      '/chat%05',
      '/chat%e2%80%ae',
      'https://evil.com',
      'chat',
      '//evil.com',
      '/a//b',
      `/${'a'.repeat(256)}`,
    ];

    for (const route of invalidRoutes) {
      loaded.send.mockClear();
      loaded.api.showNotification('Bad route', { route });
      expect(loaded.send, `route should be rejected: ${route}`).toHaveBeenCalledWith(
        'workspace-show-notification',
        'Bad route',
        {},
      );
    }

    const validRoutes = [
      '/',
      '/chat',
      '/meetings/123?tab=notes#top',
      '/docs/v1.0',
      '/meetings/cu%E1%BB%99c-h%E1%BB%8Dp',
      `/${'a'.repeat(255)}`,
    ];

    for (const route of validRoutes) {
      loaded.send.mockClear();
      loaded.api.showNotification('Good route', { route });
      expect(loaded.send, `route should be accepted: ${route}`).toHaveBeenCalledWith(
        'workspace-show-notification',
        'Good route',
        { route },
      );
    }
  });

  it('validates onNavigateRoute callbacks, filters unsafe incoming routes, and isolates throwing listeners', () => {
    const loaded = loadWorkspacePreload();

    // Non-function callbacks return a no-op unsubscribe without attaching an IPC listener.
    for (const invalidCallback of [null, undefined, 'cb', 123, {}, []]) {
      const unsub = loaded.api.onNavigateRoute(invalidCallback);
      expect(typeof unsub).toBe('function');
      expect(() => unsub()).not.toThrow();
    }
    expect(loaded.on).not.toHaveBeenCalled();
    expect(loaded.listenerCount('workspace-navigate-route')).toBe(0);

    // Valid subscribers receive safe routes and ignore unsafe incoming routes.
    const throwingFirst = vi.fn<(route: string) => void>(() => {
      throw new Error('subscriber failure');
    });
    const throwingNonError = vi.fn<(route: string) => void>(() => {
      throw 'non-error-throw';
    });
    const healthyReceiver = vi.fn<(route: string) => void>();

    const unsub1 = loaded.api.onNavigateRoute(throwingFirst);
    const unsub2 = loaded.api.onNavigateRoute(throwingNonError);
    const unsub3 = loaded.api.onNavigateRoute(healthyReceiver);

    expect(() => loaded.emitIpc('workspace-navigate-route', '/meetings/42')).not.toThrow();
    expect(throwingFirst).toHaveBeenCalledWith('/meetings/42');
    expect(throwingNonError).toHaveBeenCalledWith('/meetings/42');
    expect(healthyReceiver).toHaveBeenCalledWith('/meetings/42');

    // Unsafe incoming routes (including non-strings and encoded traversals) never reach callbacks.
    healthyReceiver.mockClear();
    for (const badRoute of [
      null,
      undefined,
      123,
      {},
      '//evil.com',
      'https://evil.com',
      '/../admin',
      '/%2e%2e/admin',
      '/chat\u202e',
      '/chat\x07',
      '/chat\uD800',
      `/${'a'.repeat(256)}`,
    ]) {
      loaded.emitIpc('workspace-navigate-route', badRoute);
    }
    expect(healthyReceiver).not.toHaveBeenCalled();

    // Unsubscribing another listener during dispatch prevents that listener from running.
    let unsubLate: (() => void) | null = null;
    const lateReceiver = vi.fn<(route: string) => void>();
    const unsubTrigger = loaded.api.onNavigateRoute(() => {
      unsubLate?.();
    });
    unsubLate = loaded.api.onNavigateRoute(lateReceiver);

    loaded.emitIpc('workspace-navigate-route', '/chat');
    expect(lateReceiver).not.toHaveBeenCalled();

    unsub1();
    unsub2();
    unsub3();
    unsubTrigger();
    unsubLate();
    expect(loaded.listenerCount('workspace-navigate-route')).toBe(0);
  });

  it('enforces idempotent unsubscribe and caps active onNavigateRoute listeners at 16', () => {
    const loaded = loadWorkspacePreload();

    const callbacks: Array<ReturnType<typeof vi.fn<(route: string) => void>>> = [];
    const unsubscribes: Array<() => void> = [];

    for (let i = 0; i < 16; i += 1) {
      const cb = vi.fn<(route: string) => void>();
      callbacks.push(cb);
      unsubscribes.push(loaded.api.onNavigateRoute(cb));
    }

    // 17th subscriber hits cap and receives a no-op unsubscribe.
    const seventeenth = vi.fn<(route: string) => void>();
    const unsubSeventeenth = loaded.api.onNavigateRoute(seventeenth);
    expect(typeof unsubSeventeenth).toBe('function');

    loaded.emitIpc('workspace-navigate-route', '/meetings/cap');
    for (const cb of callbacks) {
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith('/meetings/cap');
    }
    expect(seventeenth).not.toHaveBeenCalled();

    // Calling the over-cap no-op unsubscribe does not remove or corrupt active subscriptions.
    unsubSeventeenth();
    unsubSeventeenth();
    const stillBlocked = vi.fn<(route: string) => void>();
    loaded.api.onNavigateRoute(stillBlocked);
    loaded.emitIpc('workspace-navigate-route', '/meetings/still-full');
    expect(stillBlocked).not.toHaveBeenCalled();

    // Repeated calls to the same unsubscribe are idempotent and only free one slot.
    const firstUnsub = unsubscribes[0];
    expect(firstUnsub).toBeDefined();
    firstUnsub?.();
    firstUnsub?.();
    firstUnsub?.();

    const replacement = vi.fn<(route: string) => void>();
    const unsubReplacement = loaded.api.onNavigateRoute(replacement);
    const overCapAgain = vi.fn<(route: string) => void>();
    loaded.api.onNavigateRoute(overCapAgain);

    loaded.emitIpc('workspace-navigate-route', '/meetings/reused-slot');
    expect(callbacks[0]).toHaveBeenCalledTimes(2);
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(replacement).toHaveBeenCalledWith('/meetings/reused-slot');
    expect(overCapAgain).not.toHaveBeenCalled();

    // Unsubscribing all remaining listeners detaches the underlying IPC listener cleanly.
    const removeCallsBefore = loaded.removeListener.mock.calls.length;
    for (let i = 1; i < unsubscribes.length; i += 1) {
      unsubscribes[i]?.();
    }
    expect(loaded.listenerCount('workspace-navigate-route')).toBe(1);
    unsubReplacement();
    expect(loaded.listenerCount('workspace-navigate-route')).toBe(0);
    expect(loaded.removeListener).toHaveBeenCalledTimes(removeCallsBefore + 1);

    // Extra idempotent calls after full teardown do not call removeListener again.
    unsubReplacement();
    unsubscribes[1]?.();
    expect(loaded.removeListener).toHaveBeenCalledTimes(removeCallsBefore + 1);

    // Re-registering after full teardown re-attaches cleanly and handles duplicate callbacks independently.
    loaded.send.mockClear();
    const sharedCb = vi.fn<(route: string) => void>();
    const dupA = loaded.api.onNavigateRoute(sharedCb);
    const dupB = loaded.api.onNavigateRoute(sharedCb);
    expect(loaded.listenerCount('workspace-navigate-route')).toBe(1);
    expect(loaded.send).toHaveBeenCalledTimes(1);
    expect(loaded.send).toHaveBeenCalledWith('workspace-navigate-listener-state', true);

    dupA();
    loaded.emitIpc('workspace-navigate-route', '/meetings/after-dup-a');
    expect(sharedCb).toHaveBeenCalledTimes(1);
    expect(sharedCb).toHaveBeenCalledWith('/meetings/after-dup-a');

    dupB();
    expect(loaded.listenerCount('workspace-navigate-route')).toBe(0);
    expect(loaded.send).toHaveBeenCalledTimes(2);
    expect(loaded.send).toHaveBeenNthCalledWith(2, 'workspace-navigate-listener-state', false);
  });

  it('sanitizes getNotetakerState and enforces onNotetakerState validation, isolation, and 16-listener cap', async () => {
    const loaded = loadWorkspacePreload();

    loaded.invoke.mockResolvedValueOnce({
      phase: 'recording',
      elapsedMs: 12345.9,
      pendingRecordings: 2.7,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      meetingTitle: 'secret meeting title',
      token: 'crx_secret',
    });
    const state = await loaded.api.getNotetakerState();
    expect(loaded.invoke).toHaveBeenCalledWith('workspace-notetaker-get-state');
    expect(state).toEqual({
      phase: 'recording',
      elapsedMs: 12345,
      pendingRecordings: 2,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      desktopSignedIn: false,
      quickAddAvailable: false,
      retryingRecordings: false,
      orgMismatch: false,
    });
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.keys(state ?? {}).sort()).toEqual([
      'canRecord',
      'desktopSignedIn',
      'elapsedMs',
      'meetingsEnabled',
      'orgMismatch',
      'pendingRecordings',
      'phase',
      'quickAddAvailable',
      'reconnectNeeded',
      'retryingRecordings',
    ]);

    // Clamps out-of-range numbers and falls back unknown phase to idle.
    loaded.invoke.mockResolvedValueOnce({
      phase: 'bogus',
      elapsedMs: 999_999_999,
      pendingRecordings: 999_999,
      meetingsEnabled: 1,
      reconnectNeeded: 'true',
      canRecord: true,
      desktopSignedIn: true,
      quickAddAvailable: true,
      retryingRecordings: false,
      orgMismatch: false,
    });
    expect(await loaded.api.getNotetakerState()).toEqual({
      phase: 'idle',
      elapsedMs: 86_400_000,
      pendingRecordings: 9999,
      meetingsEnabled: false,
      reconnectNeeded: false,
      canRecord: true,
      desktopSignedIn: true,
      quickAddAvailable: true,
      retryingRecordings: false,
      orgMismatch: false,
    });

    // Rejections and non-plain payloads resolve to null.
    loaded.invoke.mockRejectedValueOnce(new Error('ipc failed'));
    expect(await loaded.api.getNotetakerState()).toBeNull();
    loaded.invoke.mockResolvedValueOnce(['not-an-object']);
    expect(await loaded.api.getNotetakerState()).toBeNull();

    // Invalid callbacks return no-op unsubscribe without attaching listener.
    expect(() => loaded.api.onNotetakerState(null)()).not.toThrow();
    expect(loaded.listenerCount('workspace-notetaker-state')).toBe(0);

    // Malformed push events are dropped; throwing listener does not block others.
    const badCb = vi.fn(() => {
      throw new Error('boom');
    });
    const goodCb = vi.fn();
    const unsubs: Array<() => void> = [
      loaded.api.onNotetakerState(badCb),
      loaded.api.onNotetakerState(goodCb),
    ];
    loaded.emitIpc('workspace-notetaker-state', null);
    loaded.emitIpc('workspace-notetaker-state', 'invalid');
    expect(goodCb).not.toHaveBeenCalled();

    loaded.emitIpc('workspace-notetaker-state', {
      phase: 'paused',
      elapsedMs: -10,
      pendingRecordings: Number.NaN,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      extraSecret: 'drop-me',
    });
    expect(goodCb).toHaveBeenCalledTimes(1);
    expect(goodCb).toHaveBeenCalledWith({
      phase: 'paused',
      elapsedMs: 0,
      pendingRecordings: 0,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      desktopSignedIn: false,
      quickAddAvailable: false,
      retryingRecordings: false,
      orgMismatch: false,
    });

    // Fill to cap 16 and verify 17th is ignored.
    for (let i = 2; i < 16; i += 1) {
      unsubs.push(loaded.api.onNotetakerState(vi.fn()));
    }
    const overflow = vi.fn();
    const unsubOverflow = loaded.api.onNotetakerState(overflow);
    loaded.emitIpc('workspace-notetaker-state', { phase: 'idle' });
    expect(overflow).not.toHaveBeenCalled();
    unsubOverflow();

    for (const unsub of unsubs) unsub();
    expect(loaded.listenerCount('workspace-notetaker-state')).toBe(0);
  });

  it('invokes only the 7 allowlisted Notetaker actions, gates resumeRecording on user activation, and coerces failures to false', async () => {
    const loaded = loadWorkspacePreload({ userActive: true });
    const calls: Array<[string, () => Promise<boolean>]> = [
      ['openRecordConsent', loaded.api.openRecordConsent],
      ['pauseRecording', loaded.api.pauseRecording],
      ['resumeRecording', loaded.api.resumeRecording],
      ['stopRecording', loaded.api.stopRecording],
      ['openQuickAdd', loaded.api.openQuickAdd],
      ['openSettings', loaded.api.openSettings],
      ['retryPendingRecordings', loaded.api.retryPendingRecordings],
    ];

    for (const [name, fn] of calls) {
      loaded.invoke.mockResolvedValueOnce(true);
      expect(await fn()).toBe(true);
      expect(loaded.invoke).toHaveBeenLastCalledWith('workspace-notetaker-action', name);
    }

    // Without transient user activation (or missing navigator.userActivation), resumeRecording fails closed.
    const inactive = loadWorkspacePreload({ userActive: false });
    expect(await inactive.api.resumeRecording()).toBe(false);
    expect(inactive.invoke).not.toHaveBeenCalled();

    const missingActivation = loadWorkspacePreload();
    expect(await missingActivation.api.resumeRecording()).toBe(false);
    expect(missingActivation.invoke).not.toHaveBeenCalled();

    loaded.invoke.mockResolvedValueOnce('not-boolean');
    expect(await loaded.api.openSettings()).toBe(false);

    loaded.invoke.mockRejectedValueOnce(new Error('rejected'));
    expect(await loaded.api.stopRecording()).toBe(false);
  });
});
