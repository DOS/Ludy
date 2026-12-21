// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi, beforeEach, type Mock } from 'vitest';
import {
  getWorkspaceWindow,
  setupWorkspaceHandlers,
  teardownWorkspaceHandlers,
  ensureWorkspaceWindow,
  closeWorkspaceWindow,
  __resetWorkspaceHandlersForTest,
} from '../src/workspace-window.ts';
import type { DesktopConfig } from '../src/config.ts';
import { BrowserWindow, Notification, globalShortcut, shell } from 'electron';

type Listener = (...args: unknown[]) => unknown;
type TaggedListener = Listener & { __original?: Listener };

interface MockNotificationInstance {
  show: Mock<() => void>;
  on: Mock<(event: string, handler: Listener) => void>;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: Error) => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockState = vi.hoisted(() => {
  let nextWebContentsId = 1;

  const ipcHandlers = new Map<string, Listener[]>();
  const appListeners = new Map<string, TaggedListener[]>();
  const globalShortcuts = new Map<string, Listener>();

  function removeAppListener(event: string, handler: Listener): void {
    const list = appListeners.get(event);
    if (!list) return;
    const filtered = list.filter((fn) => fn !== handler && fn.__original !== handler);
    if (filtered.length > 0) appListeners.set(event, filtered);
    else appListeners.delete(event);
  }

  function createMockWindow() {
    const winListeners = new Map<string, Listener[]>();
    const webContentsListeners = new Map<string, Listener[]>();
    let windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null;
    let destroyed = false;
    const mockMainFrame: { url?: string } = { url: 'https://app.ludy.vn/' };
    const id = nextWebContentsId++;

    const mockWebContents = {
      id,
      on: vi.fn((event: string, handler: Listener) => {
        const list = webContentsListeners.get(event) ?? [];
        list.push(handler);
        webContentsListeners.set(event, list);
      }),
      setWindowOpenHandler: vi.fn((handler: (details: { url: string }) => { action: string }) => {
        windowOpenHandler = handler;
      }),
      send: vi.fn(),
      getURL: vi.fn(() => mockMainFrame.url ?? ''),
      emit: (event: string, ...args: unknown[]) => {
        for (const handler of (webContentsListeners.get(event) ?? []).slice()) {
          handler(...args);
        }
      },
      invokeWindowOpen: (details: { url: string }) =>
        windowOpenHandler ? windowOpenHandler(details) : { action: 'deny' },
      mainFrame: mockMainFrame as { url?: string } | null,
    };

    const mockWin = {
      isDestroyed: vi.fn(() => destroyed),
      isMinimized: vi.fn(() => false),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(() => {
        destroyed = true;
      }),
      destroy: vi.fn(() => {
        destroyed = true;
      }),
      loadURL: vi.fn((url: string): Promise<void> => {
        if (mockWebContents.mainFrame) {
          mockWebContents.mainFrame.url = url;
        }
        return Promise.resolve();
      }),
      loadFile: vi.fn((): Promise<void> => Promise.resolve()),
      webContents: mockWebContents,
      on: vi.fn((event: string, handler: Listener) => {
        const list = winListeners.get(event) ?? [];
        list.push(handler);
        winListeners.set(event, list);
      }),
      emit: (event: string, ...args: unknown[]) => {
        for (const handler of (winListeners.get(event) ?? []).slice()) {
          handler(...args);
        }
      },
    };

    return mockWin;
  }

  const createdWindows: ReturnType<typeof createMockWindow>[] = [];

  const mockBrowserWindow = vi.fn(function (_options?: unknown) {
    const win = createMockWindow();
    createdWindows.push(win);
    return win;
  });

  const mockApp = {
    setBadgeCount: vi.fn((_count?: number): boolean => true),
    once: vi.fn((event: string, handler: Listener) => {
      const wrapped: TaggedListener = (...args: unknown[]) => {
        removeAppListener(event, wrapped);
        return handler(...args);
      };
      wrapped.__original = handler;
      const list = appListeners.get(event) ?? [];
      list.push(wrapped);
      appListeners.set(event, list);
    }),
    on: vi.fn((event: string, handler: Listener) => {
      const list = appListeners.get(event) ?? [];
      list.push(handler);
      appListeners.set(event, list);
    }),
    removeListener: vi.fn((event: string, handler: Listener) => {
      removeAppListener(event, handler);
    }),
    emit: (event: string, ...args: unknown[]) => {
      for (const handler of (appListeners.get(event) ?? []).slice()) {
        handler(...args);
      }
    },
    listenerCount: (event: string) => (appListeners.get(event) ?? []).length,
    __resetForTest: () => {
      appListeners.clear();
    },
  };

  const mockIpcMain = {
    on: vi.fn((channel: string, handler: Listener) => {
      const list = ipcHandlers.get(channel) ?? [];
      list.push(handler);
      ipcHandlers.set(channel, list);
    }),
    removeListener: vi.fn((channel: string, handler: Listener) => {
      const list = ipcHandlers.get(channel);
      if (!list) return;
      const filtered = list.filter((fn) => fn !== handler);
      if (filtered.length > 0) ipcHandlers.set(channel, filtered);
      else ipcHandlers.delete(channel);
    }),
    emit: (channel: string, ...args: unknown[]) => {
      for (const handler of (ipcHandlers.get(channel) ?? []).slice()) {
        handler(...args);
      }
    },
    listenerCount: (channel: string) => (ipcHandlers.get(channel) ?? []).length,
    __resetForTest: () => {
      ipcHandlers.clear();
    },
  };

  const mockNotificationCtor = vi.fn(function (this: MockNotificationInstance, _options?: unknown) {
    this.show = vi.fn<() => void>();
    this.on = vi.fn<(event: string, handler: Listener) => void>();
  });
  const mockNotification = Object.assign(mockNotificationCtor, {
    isSupported: vi.fn(() => true),
  });

  const mockGlobalShortcut = {
    isRegistered: vi.fn((_shortcut: string) => false),
    register: vi.fn((shortcut: string, handler: Listener): boolean => {
      globalShortcuts.set(shortcut, handler);
      return true;
    }),
    unregister: vi.fn((shortcut: string) => {
      globalShortcuts.delete(shortcut);
    }),
    emit: (shortcut: string) => {
      globalShortcuts.get(shortcut)?.();
    },
    __resetForTest: () => {
      globalShortcuts.clear();
    },
  };

  return {
    createdWindows,
    createMockWindow,
    mockBrowserWindow,
    mockApp,
    mockIpcMain,
    mockNotification,
    mockGlobalShortcut,
  };
});

type MockWindow = ReturnType<typeof mockState.createMockWindow>;

vi.mock('electron', () => ({
  app: mockState.mockApp,
  BrowserWindow: mockState.mockBrowserWindow,
  shell: {
    openExternal: vi.fn(() => Promise.resolve()),
  },
  ipcMain: mockState.mockIpcMain,
  Notification: mockState.mockNotification,
  globalShortcut: mockState.mockGlobalShortcut,
}));

function asMockWindow(win: ReturnType<typeof getWorkspaceWindow>): MockWindow {
  expect(win).not.toBeNull();
  return win as unknown as MockWindow;
}

describe('Workspace Window Hardening (#10934)', () => {
  const configA: DesktopConfig = {
    ludyUrl: 'https://app.ludy.vn',
    ludyApiUrl: 'https://api.ludy.vn',
    updateUrl: null,
    problems: [],
  };
  const configB: DesktopConfig = {
    ludyUrl: 'https://staging.ludy.vn',
    ludyApiUrl: 'https://api-staging.ludy.vn',
    updateUrl: null,
    problems: [],
  };

  beforeEach(() => {
    closeWorkspaceWindow();
    __resetWorkspaceHandlersForTest();
    mockState.createdWindows.length = 0;
    mockState.mockIpcMain.__resetForTest();
    mockState.mockApp.__resetForTest();
    mockState.mockGlobalShortcut.__resetForTest();
    vi.clearAllMocks();
    mockState.mockNotification.isSupported.mockReturnValue(true);
    mockState.mockGlobalShortcut.isRegistered.mockReturnValue(false);
  });

  describe('1. Monotonic generation fence and initial show', () => {
    it('shows window once after loadURL completes even when ready-to-show never fires, and avoids double-show', async () => {
      await ensureWorkspaceWindow(configA);
      const win = asMockWindow(getWorkspaceWindow());
      expect(win.show).toHaveBeenCalledTimes(1);

      // Late ready-to-show must not call show() a second time
      win.emit('ready-to-show');
      expect(win.show).toHaveBeenCalledTimes(1);
    });

    it('prevents window resurrection when closeWorkspaceWindow is called mid-loadURL (resolve and reject)', async () => {
      const deferredResolve = createDeferred();
      mockState.mockBrowserWindow.mockImplementationOnce(function () {
        const win = mockState.createMockWindow();
        mockState.createdWindows.push(win);
        win.loadURL.mockImplementationOnce(() => deferredResolve.promise);
        return win;
      });

      const openPromise = ensureWorkspaceWindow(configA);
      const createdWin = mockState.createdWindows[0]!;
      expect(createdWin).toBeDefined();

      closeWorkspaceWindow();
      expect(getWorkspaceWindow()).toBeNull();

      deferredResolve.resolve();
      await openPromise;

      expect(getWorkspaceWindow()).toBeNull();
      expect(createdWin.show).not.toHaveBeenCalled();

      // Also verify rejection mid-close never loads offline fallback or shows window
      const deferredReject = createDeferred();
      mockState.mockBrowserWindow.mockImplementationOnce(function () {
        const win = mockState.createMockWindow();
        mockState.createdWindows.push(win);
        win.loadURL.mockImplementationOnce(() => deferredReject.promise);
        return win;
      });

      const openPromise2 = ensureWorkspaceWindow(configA);
      const createdWin2 = mockState.createdWindows[1]!;
      closeWorkspaceWindow();

      deferredReject.reject(new Error('ERR_ABORTED'));
      await openPromise2;

      expect(getWorkspaceWindow()).toBeNull();
      expect(createdWin2.loadURL).toHaveBeenCalledTimes(1);
      expect(createdWin2.show).not.toHaveBeenCalled();
    });

    it('aborts stale-origin window creation when a superseding ensureWorkspaceWindow call arrives', async () => {
      const deferredA = createDeferred();
      mockState.mockBrowserWindow.mockImplementationOnce(function () {
        const win = mockState.createMockWindow();
        mockState.createdWindows.push(win);
        // Simulate a window that stays alive until explicitly destroyed
        win.close.mockImplementation(() => undefined);
        win.loadURL.mockImplementationOnce(() => deferredA.promise);
        return win;
      });

      const pA = ensureWorkspaceWindow(configA);
      const winA = mockState.createdWindows[0]!;

      const pB = ensureWorkspaceWindow(configB);

      deferredA.resolve();
      await Promise.all([pA, pB]);

      expect(winA.destroy).toHaveBeenCalledTimes(1);
      expect(winA.show).not.toHaveBeenCalled();

      const activeWin = asMockWindow(getWorkspaceWindow());
      expect(activeWin).not.toBe(winA);
      expect(activeWin.loadURL).toHaveBeenCalledWith('https://staging.ludy.vn/');
      expect(activeWin.show).toHaveBeenCalledTimes(1);
    });

    it('aborts queued ensureWorkspaceWindow waiting on previousOpening when closeWorkspaceWindow fires', async () => {
      const deferredA = createDeferred();
      mockState.mockBrowserWindow.mockImplementationOnce(function () {
        const win = mockState.createMockWindow();
        mockState.createdWindows.push(win);
        win.loadURL.mockImplementationOnce(() => deferredA.promise);
        return win;
      });

      const pA = ensureWorkspaceWindow(configA);
      const pB = ensureWorkspaceWindow(configB);

      // Close while pB is awaiting pA
      closeWorkspaceWindow();
      deferredA.resolve();
      await Promise.all([pA, pB]);

      // Only winA was ever created; winB must never have been constructed
      expect(BrowserWindow).toHaveBeenCalledTimes(1);
      expect(getWorkspaceWindow()).toBeNull();
    });
  });

  describe('2. Getter-safe IPC handling and Vietnamese NFC truncation', () => {
    it('survives throwing getters on event, sender, senderFrame, and options without crashing ipcMain', async () => {
      await ensureWorkspaceWindow(configA);
      setupWorkspaceHandlers(configA);
      const win = asMockWindow(getWorkspaceWindow());
      win.webContents.mainFrame!.url = 'https://app.ludy.vn/meetings';
      const validEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };

      // Throwing sender / senderFrame / url getters
      const throwingSenderEvent = {
        get sender() {
          throw new Error('sender boom');
        },
      };
      const throwingSenderIdEvent = {
        sender: {
          get id() {
            throw new Error('id boom');
          },
        },
        senderFrame: win.webContents.mainFrame,
      };
      const throwingFrameUrlEvent = {
        sender: win.webContents,
        senderFrame: {
          get url() {
            throw new Error('frame url boom');
          },
        },
      };

      for (const badEvent of [null, undefined, {}, throwingSenderEvent, throwingSenderIdEvent, throwingFrameUrlEvent]) {
        expect(() => mockState.mockIpcMain.emit('workspace-set-badge-count', badEvent, 1)).not.toThrow();
        expect(() => mockState.mockIpcMain.emit('workspace-show-notification', badEvent, 'Hi', {})).not.toThrow();
      }
      expect(mockState.mockApp.setBadgeCount).not.toHaveBeenCalled();
      expect(Notification).not.toHaveBeenCalled();

      // Throwing options.body getter: omits body safely and still displays notification
      const throwingBodyOptions: Record<string, unknown> = { route: '/meetings' };
      Object.defineProperty(throwingBodyOptions, 'body', {
        enumerable: true,
        get() {
          throw new Error('body getter boom');
        },
      });
      expect(() =>
        mockState.mockIpcMain.emit('workspace-show-notification', validEvent, 'Thông báo', throwingBodyOptions),
      ).not.toThrow();
      expect(Notification).toHaveBeenCalledWith({ title: 'Thông báo' });

      // Throwing options.route getter: skips route safely and still displays notification with body
      mockState.mockNotification.mockClear();
      const throwingRouteOptions: Record<string, unknown> = { body: 'Nội dung' };
      Object.defineProperty(throwingRouteOptions, 'route', {
        enumerable: true,
        get() {
          throw new Error('route getter boom');
        },
      });
      expect(() =>
        mockState.mockIpcMain.emit('workspace-show-notification', validEvent, 'Thông báo', throwingRouteOptions),
      ).not.toThrow();
      expect(Notification).toHaveBeenCalledWith({ title: 'Thông báo', body: 'Nội dung' });

      // Proxy with throwing getPrototypeOf trap and revoked Proxy
      mockState.mockNotification.mockClear();
      const hostileProxy = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('proto trap boom');
          },
        },
      );
      expect(() =>
        mockState.mockIpcMain.emit('workspace-show-notification', validEvent, 'An toàn', hostileProxy),
      ).not.toThrow();
      expect(Notification).toHaveBeenCalledWith({ title: 'An toàn' });

      mockState.mockNotification.mockClear();
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      expect(() =>
        mockState.mockIpcMain.emit('workspace-show-notification', validEvent, 'Thu hồi', revocable.proxy),
      ).not.toThrow();
      expect(Notification).toHaveBeenCalledWith({ title: 'Thu hồi' });
    });

    it('normalizes Vietnamese NFD to NFC before bounding to 256 code points and trims dangling combining marks', async () => {
      await ensureWorkspaceWindow(configA);
      setupWorkspaceHandlers(configA);
      const win = asMockWindow(getWorkspaceWindow());
      win.webContents.mainFrame!.url = 'https://app.ludy.vn/meetings';
      const validEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };

      // 256 Vietnamese characters supplied in NFD (3 code points each = 768 raw code points)
      const nfdTitle = 'e\u0302\u0301'.repeat(256);
      const nfdBody = 'Cuo\u0323\u0302c ho\u0323p Tie\u0302\u0301ng Vie\u0323\u0302t';
      mockState.mockIpcMain.emit('workspace-show-notification', validEvent, nfdTitle, { body: nfdBody });

      const firstArg = mockState.mockNotification.mock.calls[0]?.[0] as { title: string; body?: string };
      expect(firstArg.title).toBe('ế'.repeat(256));
      expect(Array.from(firstArg.title)).toHaveLength(256);
      expect(firstArg.body).toBe(nfdBody.normalize('NFC'));

      // Non-composing stacked marks cut at code-point boundary must strip trailing dangling \p{Mn},
      // while non-truncated text with legitimate trailing combining marks (e.g. Devanagari) stays intact
      mockState.mockNotification.mockClear();
      const stackedInput = `${'a'.repeat(254)}q\u0323\u0301`;
      mockState.mockIpcMain.emit('workspace-show-notification', validEvent, stackedInput, {
        body: 'नमस्ते',
      });
      const secondArg = mockState.mockNotification.mock.calls[0]?.[0] as { title: string; body?: string };
      expect(secondArg.title).toBe(`${'a'.repeat(254)}q`);
      expect(/\p{Mn}$/u.test(secondArg.title)).toBe(false);
      expect(secondArg.body).toBe('नमस्ते');

      // Combining-mark-only title falls back to 'Ludy', combining-mark-only body is omitted
      mockState.mockNotification.mockClear();
      mockState.mockIpcMain.emit('workspace-show-notification', validEvent, '\u0301\u0302', {
        body: '   \u0301\u0323  ',
      });
      const thirdArg = mockState.mockNotification.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(thirdArg).toEqual({ title: 'Ludy' });
      expect('body' in thirdArg).toBe(false);
    });
  });

  describe('3. Origin-safe global shortcut focus and leak-free will-quit / teardown', () => {
    it('switches to new activeConfig origin when FOCUS_SHORTCUT triggers instead of focusing stale-origin window', async () => {
      await ensureWorkspaceWindow(configA);
      setupWorkspaceHandlers(configA);
      const winA = asMockWindow(getWorkspaceWindow());
      winA.show.mockClear();
      winA.focus.mockClear();

      // Update activeConfig to origin B without calling ensureWorkspaceWindow yet
      setupWorkspaceHandlers(configB);

      mockState.mockGlobalShortcut.emit('CommandOrControl+Shift+Space');
      await Promise.resolve();
      await Promise.resolve();

      // Must NOT focus stale-origin winA; must close winA and open winB at origin B
      expect(winA.focus).not.toHaveBeenCalled();
      expect(winA.close).toHaveBeenCalledTimes(1);

      const winB = asMockWindow(getWorkspaceWindow());
      expect(winB).not.toBe(winA);
      expect(winB.loadURL).toHaveBeenCalledWith('https://staging.ludy.vn/');
    });

    it('attaches will-quit cleanup even when globalShortcut.register returns false and cleans up IPC + in-flight open', async () => {
      mockState.mockGlobalShortcut.register.mockReturnValueOnce(false);
      setupWorkspaceHandlers(configA);

      expect(mockState.mockApp.listenerCount('will-quit')).toBe(1);
      expect(mockState.mockIpcMain.listenerCount('workspace-set-badge-count')).toBe(1);
      expect(mockState.mockIpcMain.listenerCount('workspace-show-notification')).toBe(1);

      const deferred = createDeferred();
      mockState.mockBrowserWindow.mockImplementationOnce(function () {
        const win = mockState.createMockWindow();
        mockState.createdWindows.push(win);
        win.loadURL.mockImplementationOnce(() => deferred.promise);
        return win;
      });
      const openPromise = ensureWorkspaceWindow(configA);

      // Emit will-quit while open is in-flight
      mockState.mockApp.emit('will-quit');

      expect(globalShortcut.unregister).not.toHaveBeenCalled();
      expect(mockState.mockIpcMain.listenerCount('workspace-set-badge-count')).toBe(0);
      expect(mockState.mockIpcMain.listenerCount('workspace-show-notification')).toBe(0);
      expect(mockState.mockApp.listenerCount('will-quit')).toBe(0);

      deferred.resolve();
      await openPromise;
      expect(getWorkspaceWindow()).toBeNull();
    });

    it('teardownWorkspaceHandlers increments workspaceGen, resets openingWorkspace, and closes any stale window', async () => {
      await ensureWorkspaceWindow(configA);
      setupWorkspaceHandlers(configA);
      const win = asMockWindow(getWorkspaceWindow());

      teardownWorkspaceHandlers();

      expect(win.close).toHaveBeenCalledTimes(1);
      expect(getWorkspaceWindow()).toBeNull();
      expect(mockState.mockIpcMain.listenerCount('workspace-set-badge-count')).toBe(0);
      expect(mockState.mockIpcMain.listenerCount('workspace-show-notification')).toBe(0);
    });
  });

  describe('4. Canonical bounded URLs in will-navigate, will-redirect, and setWindowOpenHandler', () => {
    it('rejects control/format chars, lone surrogates, and >2048 URLs and passes canonical target.href only', async () => {
      await ensureWorkspaceWindow(configA);
      const win = asMockWindow(getWorkspaceWindow());
      win.loadURL.mockClear();

      const badUrls = [
        'https://app.ludy.vn/path\x00evil',
        'https://app.ludy.vn/path\nfoo',
        'https://app.ludy.vn/path\u202efoo',
        'https://app.ludy.vn/path\u200bfoo',
        'https://app.ludy.vn/path\uD800',
        'https://app.ludy.vn/path\uDC00',
        `https://app.ludy.vn/${'a'.repeat(2040)}`,
        'https://external.example/\x07bad',
        'https://external.example/\u202ebad',
        'https://external.example/\uD800',
        `https://external.example/${'b'.repeat(2040)}`,
      ];

      for (const badUrl of badUrls) {
        const preventNav = vi.fn();
        win.webContents.emit('will-navigate', { preventDefault: preventNav }, badUrl);
        expect(preventNav, `will-navigate must reject: ${badUrl}`).toHaveBeenCalledTimes(1);

        const preventRedir = vi.fn();
        win.webContents.emit('will-redirect', { preventDefault: preventRedir }, badUrl);
        expect(preventRedir, `will-redirect must reject: ${badUrl}`).toHaveBeenCalledTimes(1);

        const openRes = win.webContents.invokeWindowOpen({ url: badUrl });
        expect(openRes).toEqual({ action: 'deny' });
      }
      expect(shell.openExternal).not.toHaveBeenCalled();
      expect(win.loadURL).not.toHaveBeenCalled();

      // Canonical target.href is passed (normalized host casing, dot segments, trailing slash)
      const preventExt = vi.fn();
      win.webContents.emit('will-navigate', { preventDefault: preventExt }, 'HTTPS://EXAMPLE.COM/a/../b');
      expect(preventExt).toHaveBeenCalledTimes(1);
      expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/b');

      vi.mocked(shell.openExternal).mockClear();
      win.webContents.invokeWindowOpen({ url: 'HTTPS://APP.LUDY.VN/meetings/../inbox' });
      expect(win.loadURL).toHaveBeenCalledWith('https://app.ludy.vn/inbox');

      win.webContents.invokeWindowOpen({ url: 'HTTPS://DOCS.EXAMPLE.ORG' });
      expect(shell.openExternal).toHaveBeenCalledWith('https://docs.example.org/');
    });

    it('skips win.loadURL in setWindowOpenHandler when window is stale, destroyed, or on offline fallback', async () => {
      // Offline fallback active: skip win.loadURL
      mockState.mockBrowserWindow.mockImplementationOnce(function () {
        const win = mockState.createMockWindow();
        mockState.createdWindows.push(win);
        win.loadURL.mockImplementationOnce(() => Promise.reject(new Error('ERR_INTERNET_DISCONNECTED')));
        return win;
      });
      await ensureWorkspaceWindow(configA);
      const offlineWin = asMockWindow(getWorkspaceWindow());
      offlineWin.loadURL.mockClear();

      expect(offlineWin.webContents.invokeWindowOpen({ url: 'https://app.ludy.vn/inbox' })).toEqual({
        action: 'deny',
      });
      expect(offlineWin.loadURL).not.toHaveBeenCalled();

      // Stale window after closeWorkspaceWindow: skip win.loadURL
      await ensureWorkspaceWindow(configB);
      const staleWin = asMockWindow(getWorkspaceWindow());
      staleWin.loadURL.mockClear();
      closeWorkspaceWindow();
      expect(staleWin.webContents.invokeWindowOpen({ url: 'https://staging.ludy.vn/inbox' })).toEqual({
        action: 'deny',
      });
      expect(staleWin.loadURL).not.toHaveBeenCalled();

      // Destroyed window: skip win.loadURL
      await ensureWorkspaceWindow(configA);
      const destroyedWin = asMockWindow(getWorkspaceWindow());
      destroyedWin.loadURL.mockClear();
      destroyedWin.isDestroyed.mockReturnValue(true);
      expect(destroyedWin.webContents.invokeWindowOpen({ url: 'https://app.ludy.vn/inbox' })).toEqual({
        action: 'deny',
      });
      expect(destroyedWin.loadURL).not.toHaveBeenCalled();
    });
  });

  describe('5. Strict parseWorkspaceUrl and mainFrame.url verification on did-finish-load', () => {
    it('rejects control/format chars, lone surrogates, and oversized URLs (>2048) in parseWorkspaceUrl', async () => {
      const invalidWorkspaceUrls = [
        'https://app.ludy.vn/\x00',
        'https://app.ludy.vn/\n',
        'https://app.ludy.vn/\u200b',
        'https://app.ludy.vn/\u202e',
        'https://app.ludy.vn/\uD800',
        'https://app.ludy.vn/\uDC00',
        `https://app.ludy.vn/${'x'.repeat(2029)}`,
      ];

      for (const badUrl of invalidWorkspaceUrls) {
        await ensureWorkspaceWindow({ ...configA, ludyUrl: badUrl });
        expect(BrowserWindow, `should reject ludyUrl: ${badUrl}`).not.toHaveBeenCalled();
        expect(getWorkspaceWindow()).toBeNull();
      }

      // Boundary: exactly 2048 chars is accepted
      const exact2048 = `https://app.ludy.vn/${'x'.repeat(2028)}`;
      expect(exact2048.length).toBe(2048);
      await ensureWorkspaceWindow({ ...configA, ludyUrl: exact2048 });
      expect(BrowserWindow).toHaveBeenCalledTimes(1);
    });

    it('requires both wc.getURL() and wc.mainFrame.url to match expected origin before clearing offline fallback', async () => {
      mockState.mockBrowserWindow.mockImplementationOnce(function () {
        const win = mockState.createMockWindow();
        mockState.createdWindows.push(win);
        win.loadURL.mockImplementationOnce(() => Promise.reject(new Error('ERR_INTERNET_DISCONNECTED')));
        return win;
      });
      await ensureWorkspaceWindow(configA);
      const win = asMockWindow(getWorkspaceWindow());
      win.loadURL.mockClear();

      // getURL matches, but mainFrame.url is still offline data: URI -> stays offline
      win.webContents.getURL.mockReturnValue('https://app.ludy.vn/');
      win.webContents.mainFrame = { url: 'data:text/html;charset=utf-8,<h1>Offline</h1>' };
      win.webContents.emit('did-finish-load');
      win.webContents.invokeWindowOpen({ url: 'https://app.ludy.vn/after-mismatch' });
      expect(win.loadURL).not.toHaveBeenCalled();

      // getURL matches, but mainFrame is null -> stays offline
      win.webContents.mainFrame = null;
      win.webContents.emit('did-finish-load');
      win.webContents.invokeWindowOpen({ url: 'https://app.ludy.vn/after-null-frame' });
      expect(win.loadURL).not.toHaveBeenCalled();

      // getURL matches, but mainFrame.url is different origin -> stays offline
      win.webContents.mainFrame = { url: 'https://evil.example/' };
      win.webContents.emit('did-finish-load');
      win.webContents.invokeWindowOpen({ url: 'https://app.ludy.vn/after-evil-frame' });
      expect(win.loadURL).not.toHaveBeenCalled();

      // Both getURL() and mainFrame.url match expected origin -> clears offline fallback
      win.webContents.mainFrame = { url: 'https://app.ludy.vn/meetings' };
      win.webContents.emit('did-finish-load');
      win.webContents.invokeWindowOpen({ url: 'https://app.ludy.vn/recovered' });
      expect(win.loadURL).toHaveBeenCalledWith('https://app.ludy.vn/recovered');
    });
  });
});
