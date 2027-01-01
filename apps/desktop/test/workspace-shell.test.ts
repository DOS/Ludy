// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi, beforeEach, type Mock } from 'vitest';
import {
  buildWorkspaceTitleBarOptions,
  getWorkspaceWindow,
  setupWorkspaceHandlers,
  teardownWorkspaceHandlers,
  ensureWorkspaceWindow,
  closeWorkspaceWindow,
  __resetWorkspaceHandlersForTest,
} from '../src/workspace-window.ts';
import type { DesktopConfig } from '../src/config.ts';
import { app, shell, ipcMain, Notification, globalShortcut, BrowserWindow } from 'electron';

type Listener = (...args: unknown[]) => unknown;
type TaggedListener = Listener & { __original?: Listener };

interface MockNotificationInstance {
  show: Mock<() => void>;
  on: Mock<(event: string, handler: Listener) => void>;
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
    const mockMainFrame = { url: 'https://app.ludy.vn' };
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
      getURL: vi.fn(() => mockMainFrame.url),
      emit: (event: string, ...args: unknown[]) => {
        for (const handler of (webContentsListeners.get(event) ?? []).slice()) {
          handler(...args);
        }
      },
      invokeWindowOpen: (details: { url: string }) =>
        windowOpenHandler ? windowOpenHandler(details) : { action: 'deny' },
      mainFrame: mockMainFrame,
    };

    const mockWin = {
      isDestroyed: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
      loadURL: vi.fn((url: string): Promise<void> => {
        mockMainFrame.url = url;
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

function getLastNotificationClickHandler(): (() => void) | undefined {
  const lastResult = mockState.mockNotification.mock.results.at(-1);
  if (!lastResult || lastResult.type !== 'return') return undefined;
  const instance = mockState.mockNotification.mock.instances.at(-1);
  if (!instance) return undefined;
  const clickCall = instance.on.mock.calls.find((call) => call[0] === 'click');
  const handler = clickCall?.[1];
  return typeof handler === 'function' ? (handler as () => void) : undefined;
}

describe('Workspace Shell', () => {
  const config: DesktopConfig = {
    ludyUrl: 'https://app.ludy.vn',
    ludyApiUrl: 'https://api.ludy.vn',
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

  it('webPreferences hardening', async () => {
    await ensureWorkspaceWindow(config);
    expect(BrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        webPreferences: expect.objectContaining({
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webviewTag: false,
        }),
      }),
    );
  });

  it('applies hiddenInset title bar options only on macOS while preserving webPreferences (#14199)', async () => {
    expect(buildWorkspaceTitleBarOptions('darwin')).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 14, y: 12 },
    });
    expect(buildWorkspaceTitleBarOptions('win32')).toEqual({});
    expect(buildWorkspaceTitleBarOptions('linux')).toEqual({});

    await ensureWorkspaceWindow(config);
    const ctorOptions = vi.mocked(BrowserWindow).mock.calls.at(-1)?.[0] as
      | Record<string, unknown>
      | undefined;
    expect(ctorOptions).toBeDefined();
    expect(ctorOptions?.webPreferences).toEqual(
      expect.objectContaining({
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webviewTag: false,
      }),
    );
    if (process.platform === 'darwin') {
      expect(ctorOptions?.titleBarStyle).toBe('hiddenInset');
      expect(ctorOptions?.trafficLightPosition).toEqual({ x: 14, y: 12 });
    } else {
      expect('titleBarStyle' in (ctorOptions ?? {})).toBe(false);
      expect('trafficLightPosition' in (ctorOptions ?? {})).toBe(false);
    }
  });

  it('validates config.ludyUrl before constructing BrowserWindow and accepts loopback http', async () => {
    const invalidUrls = [
      null,
      '',
      '   ',
      'not-a-valid-url',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<h1>x</h1>',
      'http://app.ludy.vn',
      'http://192.168.1.5:3000',
      'https://user:pass@app.ludy.vn',
    ];

    for (const badUrl of invalidUrls) {
      await ensureWorkspaceWindow({ ...config, ludyUrl: badUrl });
      expect(BrowserWindow).not.toHaveBeenCalled();
      expect(getWorkspaceWindow()).toBeNull();
    }

    await ensureWorkspaceWindow({ ...config, ludyUrl: 'http://localhost:3000' });
    expect(BrowserWindow).toHaveBeenCalledTimes(1);
    const win = asMockWindow(getWorkspaceWindow());
    expect(win.loadURL).toHaveBeenCalledWith('http://localhost:3000/');
  });

  it('replaces an existing workspaceWindow when config origin changes', async () => {
    await ensureWorkspaceWindow(config);
    const firstWin = asMockWindow(getWorkspaceWindow());

    // Calling again with same origin reuses window
    await ensureWorkspaceWindow({ ...config, ludyUrl: 'https://app.ludy.vn/inbox' });
    expect(BrowserWindow).toHaveBeenCalledTimes(1);
    expect(firstWin.close).not.toHaveBeenCalled();
    expect(firstWin.focus).toHaveBeenCalledTimes(1);

    // Calling with a different origin closes old window and creates a newly guarded one
    await ensureWorkspaceWindow({ ...config, ludyUrl: 'https://staging.ludy.vn' });
    expect(firstWin.close).toHaveBeenCalledTimes(1);
    expect(BrowserWindow).toHaveBeenCalledTimes(2);
    const secondWin = asMockWindow(getWorkspaceWindow());
    expect(secondWin).not.toBe(firstWin);
    expect(secondWin.loadURL).toHaveBeenCalledWith('https://staging.ludy.vn/');

    const preventOldOrigin = vi.fn();
    secondWin.webContents.emit('will-navigate', { preventDefault: preventOldOrigin }, 'https://app.ludy.vn/home');
    expect(preventOldOrigin).toHaveBeenCalledTimes(1);

    const preventNewOrigin = vi.fn();
    secondWin.webContents.emit('will-navigate', { preventDefault: preventNewOrigin }, 'https://staging.ludy.vn/home');
    expect(preventNewOrigin).not.toHaveBeenCalled();
  });

  it('origin allowlist enforcement', async () => {
    await ensureWorkspaceWindow(config);
    const win = asMockWindow(getWorkspaceWindow());

    // Internal link
    const preventDefault = vi.fn();
    win.webContents.emit('will-navigate', { preventDefault }, 'https://app.ludy.vn/test');
    expect(preventDefault).not.toHaveBeenCalled();

    // External link https (canonical target.href)
    win.webContents.emit('will-navigate', { preventDefault }, 'https://google.com');
    expect(preventDefault).toHaveBeenCalled();
    expect(shell.openExternal).toHaveBeenCalledWith('https://google.com/');

    // External link non-https (should be rejected)
    const preventDefaultHttp = vi.fn();
    win.webContents.emit('will-navigate', { preventDefault: preventDefaultHttp }, 'http://google.com');
    expect(preventDefaultHttp).toHaveBeenCalled();
    expect(shell.openExternal).not.toHaveBeenCalledWith('http://google.com');

    // will-redirect external https (should block and NOT open external)
    vi.mocked(shell.openExternal).mockClear();
    const preventRedirect = vi.fn();
    win.webContents.emit('will-redirect', { preventDefault: preventRedirect }, 'https://google.com');
    expect(preventRedirect).toHaveBeenCalled();
    expect(shell.openExternal).not.toHaveBeenCalled();

    // Window open internal
    const openRes1 = win.webContents.invokeWindowOpen({ url: 'https://app.ludy.vn/test' });
    expect(openRes1).toEqual({ action: 'deny' });
    expect(win.loadURL).toHaveBeenCalledWith('https://app.ludy.vn/test');

    // Window open external https (canonical target.href)
    const openRes2 = win.webContents.invokeWindowOpen({ url: 'https://google.com' });
    expect(openRes2).toEqual({ action: 'deny' });
    expect(shell.openExternal).toHaveBeenCalledWith('https://google.com/');

    // Window open external non-https
    const openRes3 = win.webContents.invokeWindowOpen({ url: 'javascript:alert(1)' });
    expect(openRes3).toEqual({ action: 'deny' });
    expect(shell.openExternal).not.toHaveBeenCalledWith('javascript:alert(1)');
  });

  it('badge validation, malformed config guard, and OS throw safety', async () => {
    await ensureWorkspaceWindow(config);
    setupWorkspaceHandlers(config);

    const setBadge = mockState.mockApp.setBadgeCount;
    const win = asMockWindow(getWorkspaceWindow());
    const fakeValidEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    win.webContents.mainFrame.url = 'https://app.ludy.vn';

    mockState.mockIpcMain.emit('workspace-set-badge-count', fakeValidEvent, 5);
    expect(setBadge).toHaveBeenCalledWith(5);

    setBadge.mockClear();
    mockState.mockIpcMain.emit('workspace-set-badge-count', fakeValidEvent, -1);
    mockState.mockIpcMain.emit('workspace-set-badge-count', fakeValidEvent, 10000);
    mockState.mockIpcMain.emit('workspace-set-badge-count', fakeValidEvent, 1.5);
    mockState.mockIpcMain.emit('workspace-set-badge-count', fakeValidEvent, '5');
    expect(setBadge).not.toHaveBeenCalled();

    // Unauthorized sender rejection
    const fakeInvalidEvent = { sender: win.webContents, senderFrame: { url: 'https://evil.com' } };
    mockState.mockIpcMain.emit('workspace-set-badge-count', fakeInvalidEvent, 5);
    expect(setBadge).not.toHaveBeenCalled();

    // OS setBadgeCount throw must not crash IPC handler
    setBadge.mockImplementationOnce(() => {
      throw new Error('Badge unsupported');
    });
    expect(() => mockState.mockIpcMain.emit('workspace-set-badge-count', fakeValidEvent, 3)).not.toThrow();

    // Malformed config.ludyUrl in isSenderValid must fail closed without throwing
    __resetWorkspaceHandlersForTest();
    setupWorkspaceHandlers({ ...config, ludyUrl: 'not a valid url' });
    setBadge.mockClear();
    expect(() => mockState.mockIpcMain.emit('workspace-set-badge-count', fakeValidEvent, 2)).not.toThrow();
    expect(setBadge).not.toHaveBeenCalled();
  });

  it('notification text sanitization, exactOptionalPropertyTypes body omission, and OS throw guards', async () => {
    await ensureWorkspaceWindow(config);
    setupWorkspaceHandlers(config);

    const win = asMockWindow(getWorkspaceWindow());
    const fakeValidEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    win.webContents.mainFrame.url = 'https://app.ludy.vn';

    const notifMock = mockState.mockNotification;

    // Valid title, body, route; extra unknown keys stripped
    mockState.mockIpcMain.emit('workspace-show-notification', fakeValidEvent, 'Cuộc họp mới', {
      body: 'Kế hoạch quý 4',
      route: '/chat',
      inject: 'bad',
    });
    expect(Notification).toHaveBeenCalledWith({ title: 'Cuộc họp mới', body: 'Kế hoạch quý 4' });
    expect(getLastNotificationClickHandler()).toBeDefined();

    // Strips control, bidi (\p{Cf}), line/paragraph separators, and unpaired surrogates
    notifMock.mockClear();
    mockState.mockIpcMain.emit(
      'workspace-show-notification',
      fakeValidEvent,
      'Hi\u0005\u202e\u2066\uD800\u2028World\uDC00',
      { body: '\u0007\u200fHello\u2029\uD800!' },
    );
    expect(notifMock).toHaveBeenCalledWith({ title: 'HiWorld', body: 'Hello!' });

    // Blank / control-only title falls back to 'Ludy', blank / control-only body omits body key
    notifMock.mockClear();
    mockState.mockIpcMain.emit('workspace-show-notification', fakeValidEvent, '   \u202e\u0007  ', {
      body: '  \u202e\uD800 ',
    });
    const blankCallArg = notifMock.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(blankCallArg).toEqual({ title: 'Ludy' });
    expect(blankCallArg && 'body' in blankCallArg).toBe(false);

    // Non-plain options objects are safely ignored
    for (const badOptions of [null, undefined, 'body', 123, ['arr'], new Date()]) {
      notifMock.mockClear();
      expect(() =>
        mockState.mockIpcMain.emit('workspace-show-notification', fakeValidEvent, 'Title', badOptions),
      ).not.toThrow();
      const arg = notifMock.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
      expect(arg).toEqual({ title: 'Title' });
      expect(arg && 'body' in arg).toBe(false);
    }

    // Caps by 256 Unicode code points without splitting surrogate pairs
    notifMock.mockClear();
    const emojiTitle = `a${'🎉'.repeat(300)}`;
    mockState.mockIpcMain.emit('workspace-show-notification', fakeValidEvent, emojiTitle, {});
    const cappedArg = notifMock.mock.calls[0]?.[0] as { title: string } | undefined;
    expect(cappedArg).toBeDefined();
    expect(Array.from(cappedArg?.title ?? '')).toHaveLength(256);
    expect(cappedArg?.title).toBe(`a${'🎉'.repeat(255)}`);

    // OS notification constructor / show throws are caught safely
    notifMock.mockImplementationOnce(function () {
      throw new Error('Notification daemon unavailable');
    });
    expect(() =>
      mockState.mockIpcMain.emit('workspace-show-notification', fakeValidEvent, 'Safe', { body: 'Test' }),
    ).not.toThrow();

    notifMock.mockImplementationOnce(function (this: MockNotificationInstance) {
      this.on = vi.fn<(event: string, handler: Listener) => void>();
      this.show = vi.fn<() => void>(() => {
        throw new Error('show failed');
      });
    });
    expect(() =>
      mockState.mockIpcMain.emit('workspace-show-notification', fakeValidEvent, 'Safe', { body: 'Test' }),
    ).not.toThrow();
  });

  it('rejects unsafe notification routes including percent-encoded traversal and control/bidi chars', async () => {
    await ensureWorkspaceWindow(config);
    setupWorkspaceHandlers(config);

    const win = asMockWindow(getWorkspaceWindow());
    const fakeValidEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    win.webContents.mainFrame.url = 'https://app.ludy.vn';
    const notifMock = mockState.mockNotification;

    const invalidRoutes = [
      '/../admin',
      '/./admin',
      '/\\evil',
      '/%2e%2e/admin',
      '/%2E%2E/admin',
      '/foo/%2e%2e/bar',
      '/foo%2f..%2fadmin',
      '/foo%5cadmin',
      '/%252e%252e/admin',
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
      notifMock.mockClear();
      mockState.mockIpcMain.emit('workspace-show-notification', fakeValidEvent, 'Bad', { route });
      expect(notifMock).toHaveBeenCalledWith({ title: 'Bad' });
      expect(getLastNotificationClickHandler(), `route should be rejected: ${route}`).toBeUndefined();
    }

    // Valid routes up to 256 chars and UTF-8 percent encoding are accepted
    const validRoutes = [
      '/chat',
      '/meetings/123?tab=notes#top',
      '/docs/v1.0',
      '/meetings/cu%E1%BB%99c-h%E1%BB%8Dp',
      `/${'a'.repeat(255)}`,
    ];
    for (const route of validRoutes) {
      notifMock.mockClear();
      mockState.mockIpcMain.emit('workspace-show-notification', fakeValidEvent, 'Good', { route });
      expect(getLastNotificationClickHandler(), `route should be accepted: ${route}`).toBeDefined();
    }
  });

  it('guards notification clicks against destroyed window, wrong origin, and offline fallback page', async () => {
    await ensureWorkspaceWindow(config);
    setupWorkspaceHandlers(config);

    const win = asMockWindow(getWorkspaceWindow());
    const fakeValidEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    win.webContents.mainFrame.url = 'https://app.ludy.vn/inbox';

    mockState.mockIpcMain.emit('workspace-show-notification', fakeValidEvent, 'Notice', {
      route: '/meetings/42',
    });
    const clickHandler = getLastNotificationClickHandler();
    expect(clickHandler).toBeDefined();

    // Online & matching origin: navigates cleanly
    win.show.mockClear();
    win.isMinimized.mockReturnValueOnce(true);
    clickHandler?.();
    expect(win.restore).toHaveBeenCalledTimes(1);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(win.webContents.send).toHaveBeenCalledWith('workspace-navigate-route', '/meetings/42');

    // Offline data:text/html page: must NOT dispatch workspace-navigate-route
    win.webContents.send.mockClear();
    win.webContents.mainFrame.url = 'data:text/html;charset=utf-8,<h1>Offline</h1>';
    clickHandler?.();
    expect(win.webContents.send).not.toHaveBeenCalled();

    // Different origin via getURL(): must NOT dispatch
    win.webContents.mainFrame.url = 'https://app.ludy.vn/inbox';
    win.webContents.getURL.mockReturnValueOnce('https://evil.example/phish');
    clickHandler?.();
    expect(win.webContents.send).not.toHaveBeenCalled();

    // Destroyed window: must NOT dispatch
    win.isDestroyed.mockReturnValueOnce(true);
    clickHandler?.();
    expect(win.webContents.send).not.toHaveBeenCalled();

    // Origin swap after notification creation: stale click handler pinned to original origin must NOT dispatch
    const mutableConfig: DesktopConfig = { ...config };
    __resetWorkspaceHandlersForTest();
    await ensureWorkspaceWindow(mutableConfig);
    setupWorkspaceHandlers(mutableConfig);
    const originWin = asMockWindow(getWorkspaceWindow());
    originWin.webContents.mainFrame.url = 'https://app.ludy.vn/inbox';
    const originValidEvent = { sender: originWin.webContents, senderFrame: originWin.webContents.mainFrame };
    mockState.mockIpcMain.emit('workspace-show-notification', originValidEvent, 'OriginPinned', {
      route: '/meetings/99',
    });
    const pinnedClick = getLastNotificationClickHandler();
    expect(pinnedClick).toBeDefined();
    mutableConfig.ludyUrl = 'https://other.ludy.vn';
    await ensureWorkspaceWindow(mutableConfig);
    const replacementWin = asMockWindow(getWorkspaceWindow());
    replacementWin.webContents.mainFrame.url = 'https://other.ludy.vn/home';
    pinnedClick?.();
    expect(replacementWin.webContents.send).not.toHaveBeenCalled();
  });

  it('shows Vietnamese offline fallback page when initial loadURL fails before ready-to-show and retries on reopen', async () => {
    const firstLoadError = new Error('ERR_INTERNET_DISCONNECTED');
    let loadCount = 0;

    mockState.mockBrowserWindow.mockImplementationOnce(function () {
      const win = mockState.createMockWindow();
      win.loadURL.mockImplementation((url: string) => {
        loadCount += 1;
        if (loadCount === 1) return Promise.reject(firstLoadError);
        win.webContents.mainFrame.url = url;
        return Promise.resolve();
      });
      return win;
    });

    await ensureWorkspaceWindow(config);
    const win = asMockWindow(getWorkspaceWindow());
    expect(win.loadURL).toHaveBeenCalledTimes(2);
    const fallbackArg = win.loadURL.mock.calls[1]?.[0];
    expect(typeof fallbackArg).toBe('string');
    expect(String(fallbackArg).startsWith('data:text/html;charset=utf-8,')).toBe(true);
    const decodedHtml = decodeURIComponent(String(fallbackArg).slice('data:text/html;charset=utf-8,'.length));
    expect(decodedHtml).toContain('lang="vi"');
    expect(decodedHtml).toContain('Không thể kết nối tới Ludy');
    expect(decodedHtml).toContain('Offline:');
    expect(decodedHtml).toContain('class="titlebar-drag"');
    expect(decodedHtml).toContain('-webkit-app-region:drag');
    // Window is shown even though ready-to-show never fired
    expect(win.show).toHaveBeenCalledTimes(1);

    // Reopening from tray while offline retries loading the configured workspace URL
    await ensureWorkspaceWindow(config);
    expect(win.loadURL).toHaveBeenCalledTimes(3);
    expect(win.loadURL).toHaveBeenLastCalledWith('https://app.ludy.vn/');
  });

  it('shortcut lifecycle, registration failure guards, and clean IPC listener teardown', async () => {
    // 1. Successful registration attaches will-quit and unregisters on quit
    setupWorkspaceHandlers(config);
    expect(globalShortcut.register).toHaveBeenCalledWith('CommandOrControl+Shift+Space', expect.any(Function));
    expect(mockState.mockApp.listenerCount('will-quit')).toBe(1);
    expect(mockState.mockIpcMain.listenerCount('workspace-set-badge-count')).toBe(1);
    expect(mockState.mockIpcMain.listenerCount('workspace-show-notification')).toBe(1);

    mockState.mockApp.emit('will-quit');
    expect(globalShortcut.unregister).toHaveBeenCalledWith('CommandOrControl+Shift+Space');
    expect(mockState.mockIpcMain.listenerCount('workspace-set-badge-count')).toBe(0);
    expect(mockState.mockIpcMain.listenerCount('workspace-show-notification')).toBe(0);

    // 2. Failed registration (returns false) still attaches will-quit for IPC cleanup without unregistering shortcut
    vi.clearAllMocks();
    mockState.mockGlobalShortcut.register.mockReturnValueOnce(false);
    setupWorkspaceHandlers(config);
    expect(mockState.mockApp.listenerCount('will-quit')).toBe(1);
    teardownWorkspaceHandlers();
    expect(globalShortcut.unregister).not.toHaveBeenCalled();
    expect(mockState.mockApp.listenerCount('will-quit')).toBe(0);
    expect(mockState.mockIpcMain.listenerCount('workspace-set-badge-count')).toBe(0);
    expect(mockState.mockIpcMain.listenerCount('workspace-show-notification')).toBe(0);

    // 3. Already registered shortcut attaches will-quit for IPC cleanup without unregistering someone else's shortcut
    vi.clearAllMocks();
    mockState.mockGlobalShortcut.isRegistered.mockReturnValueOnce(true);
    setupWorkspaceHandlers(config);
    expect(globalShortcut.register).not.toHaveBeenCalled();
    expect(mockState.mockApp.listenerCount('will-quit')).toBe(1);
    teardownWorkspaceHandlers();
    expect(globalShortcut.unregister).not.toHaveBeenCalled();
    expect(mockState.mockApp.listenerCount('will-quit')).toBe(0);

    // 4. Throwing registration is caught safely, still attaches will-quit for IPC cleanup without unregistering shortcut
    vi.clearAllMocks();
    mockState.mockGlobalShortcut.register.mockImplementationOnce(() => {
      throw new Error('Shortcut registration failed');
    });
    expect(() => setupWorkspaceHandlers(config)).not.toThrow();
    expect(mockState.mockApp.listenerCount('will-quit')).toBe(1);
    teardownWorkspaceHandlers();
    expect(globalShortcut.unregister).not.toHaveBeenCalled();
    expect(mockState.mockApp.listenerCount('will-quit')).toBe(0);

    // 5. Repeated setup + __resetWorkspaceHandlersForTest never leaks duplicate IPC or will-quit listeners
    vi.clearAllMocks();
    await ensureWorkspaceWindow(config);
    setupWorkspaceHandlers(config);
    __resetWorkspaceHandlersForTest();
    expect(ipcMain.removeListener).toHaveBeenCalledWith('workspace-set-badge-count', expect.any(Function));
    expect(ipcMain.removeListener).toHaveBeenCalledWith('workspace-show-notification', expect.any(Function));
    expect(app.removeListener).toHaveBeenCalledWith('will-quit', expect.any(Function));
    expect(globalShortcut.unregister).toHaveBeenCalledWith('CommandOrControl+Shift+Space');
    expect(mockState.mockIpcMain.listenerCount('workspace-set-badge-count')).toBe(0);
    expect(mockState.mockIpcMain.listenerCount('workspace-show-notification')).toBe(0);
    expect(mockState.mockApp.listenerCount('will-quit')).toBe(0);
    expect(getWorkspaceWindow()).toBeNull();

    await ensureWorkspaceWindow(config);
    setupWorkspaceHandlers(config);
    expect(mockState.mockIpcMain.listenerCount('workspace-set-badge-count')).toBe(1);
    expect(mockState.mockIpcMain.listenerCount('workspace-show-notification')).toBe(1);
    expect(mockState.mockApp.listenerCount('will-quit')).toBe(1);

    // Emit once and confirm handler runs exactly once (no duplicate leaked listeners)
    const win = asMockWindow(getWorkspaceWindow());
    const fakeValidEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    win.webContents.mainFrame.url = 'https://app.ludy.vn';
    mockState.mockApp.setBadgeCount.mockClear();
    mockState.mockIpcMain.emit('workspace-set-badge-count', fakeValidEvent, 7);
    expect(mockState.mockApp.setBadgeCount).toHaveBeenCalledTimes(1);
    expect(mockState.mockApp.setBadgeCount).toHaveBeenCalledWith(7);

    // 6. Calling setupWorkspaceHandlers with an updated config refreshes activeConfig without duplicate listeners
    const updatedConfig: DesktopConfig = { ...config, ludyUrl: 'https://updated.ludy.vn' };
    await ensureWorkspaceWindow(updatedConfig);
    setupWorkspaceHandlers(updatedConfig);
    expect(mockState.mockIpcMain.listenerCount('workspace-set-badge-count')).toBe(1);
    const updatedWin = asMockWindow(getWorkspaceWindow());
    updatedWin.webContents.mainFrame.url = 'https://updated.ludy.vn/home';
    const updatedEvent = { sender: updatedWin.webContents, senderFrame: updatedWin.webContents.mainFrame };
    mockState.mockApp.setBadgeCount.mockClear();
    mockState.mockIpcMain.emit('workspace-set-badge-count', updatedEvent, 9);
    expect(mockState.mockApp.setBadgeCount).toHaveBeenCalledTimes(1);
    expect(mockState.mockApp.setBadgeCount).toHaveBeenCalledWith(9);
  });
});
