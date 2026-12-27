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
import { BrowserWindow, Notification, shell } from 'electron';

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

describe('Workspace window session fence and Unicode hygiene (#11719)', () => {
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

  const SHOW = 'workspace-show-notification';

  function eventOf(win: MockWindow) {
    return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  }

  async function openSession(config: DesktopConfig = configA): Promise<MockWindow> {
    await ensureWorkspaceWindow(config);
    setupWorkspaceHandlers(config);
    return asMockWindow(getWorkspaceWindow());
  }

  function lastClick(): (() => void) | undefined {
    const instance = mockState.mockNotification.mock.instances.at(-1);
    const handler = instance?.on.mock.calls.find((call) => call[0] === 'click')?.[1];
    return handler as (() => void) | undefined;
  }

  function notify(win: MockWindow, title: unknown, options: unknown = {}): { title: string; body?: string } {
    mockState.mockNotification.mockClear();
    mockState.mockIpcMain.emit(SHOW, eventOf(win), title, options);
    return mockState.mockNotification.mock.calls[0]?.[0] as { title: string; body?: string };
  }

  function raiseClick(win: MockWindow): () => void {
    notify(win, 'Notice', { route: '/meetings/42' });
    const click = lastClick();
    expect(click).toBeDefined();
    return click!;
  }

  async function openOffline(): Promise<MockWindow> {
    mockState.mockBrowserWindow.mockImplementationOnce(function () {
      const win = mockState.createMockWindow();
      mockState.createdWindows.push(win);
      win.loadURL.mockImplementationOnce(() => Promise.reject(new Error('ERR_INTERNET_DISCONNECTED')));
      return win;
    });
    return openSession();
  }

  describe('1. Notification clicks belong to the window session that raised them', () => {
    it('ignores a click from before closeWorkspaceWindow once a new window is open on the same origin', async () => {
      const click = raiseClick(await openSession());
      closeWorkspaceWindow();
      const next = await openSession();
      next.show.mockClear();

      click();
      expect(next.show).not.toHaveBeenCalled();
      expect(next.focus).not.toHaveBeenCalled();
      expect(next.webContents.send).not.toHaveBeenCalled();
    });

    it('ignores a click from before teardown, with or without a new session', async () => {
      const click = raiseClick(await openSession());
      teardownWorkspaceHandlers();
      expect(click).not.toThrow();

      // A window is open but no handlers are registered
      await ensureWorkspaceWindow(configA);
      const next = asMockWindow(getWorkspaceWindow());
      click();
      expect(next.webContents.send).not.toHaveBeenCalled();

      setupWorkspaceHandlers(configA);
      click();
      expect(next.webContents.send).not.toHaveBeenCalled();
    });

    it('ignores a click whose window the user closed and reopened', async () => {
      const first = await openSession();
      const click = raiseClick(first);
      first.close();
      first.emit('closed');
      const next = await openSession();
      expect(next).not.toBe(first);

      click();
      expect(next.webContents.send).not.toHaveBeenCalled();
    });

    it('still opens the route after the same window was brought back to the front', async () => {
      const win = await openSession();
      const click = raiseClick(win);
      await ensureWorkspaceWindow(configA);
      expect(BrowserWindow).toHaveBeenCalledTimes(1);

      click();
      expect(win.webContents.send).toHaveBeenCalledWith('workspace-navigate-route', '/meetings/42');
    });
  });

  describe('2. One config.ludyUrl read per IPC event', () => {
    it('binds the notification to the origin it validated, and fails closed on a throwing getter', async () => {
      const win = await openSession();
      let reads = 0;
      let throws = false;
      const shifting: DesktopConfig = {
        ...configA,
        get ludyUrl() {
          reads += 1;
          if (throws) throw new Error('ludyUrl boom');
          return reads === 1 ? 'https://app.ludy.vn' : 'https://staging.ludy.vn';
        },
      };
      setupWorkspaceHandlers(shifting);

      notify(win, 'Notice', { route: '/meetings/42' });
      expect(reads).toBe(1);
      expect(Notification).toHaveBeenCalledTimes(1);

      // The active origin is now another one: the click must not navigate
      lastClick()?.();
      expect(win.webContents.send).not.toHaveBeenCalled();

      reads = 0;
      mockState.mockIpcMain.emit('workspace-set-badge-count', eventOf(win), 3);
      expect(reads).toBe(1);
      expect(mockState.mockApp.setBadgeCount).toHaveBeenCalledWith(3);

      throws = true;
      mockState.mockNotification.mockClear();
      expect(() => mockState.mockIpcMain.emit(SHOW, eventOf(win), 'Notice', {})).not.toThrow();
      expect(Notification).not.toHaveBeenCalled();
    });
  });

  describe('3. Offline fallback, superseded loads and destroyed windows', () => {
    it('never opens an external URL from the offline page, and does again once the page recovers', async () => {
      const win = await openOffline();
      const preventDefault = vi.fn();
      win.webContents.emit('will-navigate', { preventDefault }, 'https://example.com/');
      win.webContents.invokeWindowOpen({ url: 'https://example.com/' });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(shell.openExternal).not.toHaveBeenCalled();

      // Recovery is still seen after a retry from the tray that failed again
      win.loadURL.mockImplementationOnce(() => Promise.reject(new Error('ERR_INTERNET_DISCONNECTED')));
      await ensureWorkspaceWindow(configA);
      win.webContents.mainFrame!.url = 'https://app.ludy.vn/';
      win.webContents.emit('did-finish-load');
      win.webContents.emit('will-navigate', { preventDefault }, 'https://example.com/');
      expect(shell.openExternal).toHaveBeenCalledTimes(1);
    });

    it('does not leave the offline state on a load that finishes after a switch of origin began', async () => {
      const win = await openOffline();
      // Hold a retry open so the switch to B queues behind it while this window is still current
      let release!: () => void;
      win.loadURL.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
      const retry = ensureWorkspaceWindow(configA);
      const change = ensureWorkspaceWindow(configB);
      expect(getWorkspaceWindow()).toBe(win);

      win.webContents.mainFrame!.url = 'https://app.ludy.vn/';
      win.webContents.emit('did-finish-load');
      win.webContents.emit('will-navigate', { preventDefault: vi.fn() }, 'https://example.com/');
      expect(shell.openExternal).not.toHaveBeenCalled();

      release();
      await Promise.all([retry, change]);
      expect(asMockWindow(getWorkspaceWindow()).loadURL).toHaveBeenCalledWith('https://staging.ludy.vn/');
    });

    it('resolves when the reused window is destroyed while it is being shown', async () => {
      const win = await openSession();
      for (const method of [win.isMinimized, win.show, win.focus]) {
        method.mockImplementationOnce(() => {
          throw new Error('Object has been destroyed');
        });
        await expect(ensureWorkspaceWindow(configA)).resolves.toBeUndefined();
      }
    });
  });

  describe('4. Invisible characters and line breaks', () => {
    const invisible = [
      0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180e, 0x2800, 0x3164, 0xfe00, 0xfe0f, 0xffa0, 0xe0000,
      0xe0041, 0xe007f, 0xe0100, 0xe01ef,
    ].map((cp) => String.fromCodePoint(cp));

    it('strips invisible characters from text, and treats text made only of them as empty', async () => {
      const win = await openSession();
      for (const ch of invisible) {
        const label = `U+${ch.codePointAt(0)!.toString(16)}`;
        expect(notify(win, `Cuộc${ch} họp`, { body: ch }), label).toEqual({ title: 'Cuộc họp' });
        expect(notify(win, ch), label).toEqual({ title: 'Ludy' });
      }
      expect(notify(win, 'e\u034f\u0302\u0301').title).toBe('ế');
    });

    it('refuses routes and URLs that carry them, raw or percent-encoded', async () => {
      const win = await openSession();
      for (const ch of invisible) {
        const label = `U+${ch.codePointAt(0)!.toString(16)}`;
        for (const route of [`/chat${ch}`, `/chat${encodeURIComponent(ch)}`]) {
          notify(win, 'Bad', { route });
          expect(lastClick(), label).toBeUndefined();
        }
        const preventDefault = vi.fn();
        win.webContents.emit('will-navigate', { preventDefault }, `https://app.ludy.vn/a${ch}`);
        expect(preventDefault, label).toHaveBeenCalledTimes(1);
      }
    });

    it('keeps words apart when a line break or tab sat between them', async () => {
      const win = await openSession();
      expect(notify(win, 'Họp\tquý 4', { body: 'Dòng 1\r\nDòng 2\n\n  Dòng 3\u0085Dòng 4\v\f' })).toEqual({
        title: 'Họp quý 4',
        body: 'Dòng 1 Dòng 2 Dòng 3 Dòng 4',
      });
      expect(notify(win, 'A \u200b B').title).toBe('A B');
    });
  });
});
