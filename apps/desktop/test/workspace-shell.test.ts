// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { setupWorkspaceHandlers, ensureWorkspaceWindow, closeWorkspaceWindow } from '../src/workspace-window.ts';
import { app, BrowserWindow, shell, ipcMain, Notification, globalShortcut } from 'electron';

vi.mock('electron', () => {
  const listeners: Record<string, Function[]> = {};
  const webContentsListeners: Record<string, Function[]> = {};
  let windowOpenHandler: Function | null = null;
  const ipcHandlers: Record<string, Function> = {};
  const globalShortcuts: Record<string, Function> = {};

  const mockWebContents = {
    on: vi.fn((event, handler) => {
      webContentsListeners[event] = webContentsListeners[event] || [];
      webContentsListeners[event].push(handler);
    }),
    setWindowOpenHandler: vi.fn((handler) => {
      windowOpenHandler = handler;
    }),
    send: vi.fn(),
    emit: (event: string, ...args: any[]) => {
      (webContentsListeners[event] || []).forEach((h) => h(...args));
    },
    invokeWindowOpen: (details: any) => windowOpenHandler ? windowOpenHandler(details) : { action: 'deny' },
  };

  const mockWin = {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(),
    loadURL: vi.fn(() => Promise.resolve()),
    loadFile: vi.fn(() => Promise.resolve()),
    webContents: mockWebContents,
    on: vi.fn((event, handler) => {
      listeners[event] = listeners[event] || [];
      listeners[event].push(handler);
    }),
  };

  const mockApp = {
    setBadgeCount: vi.fn(),
    once: vi.fn((event, handler) => {
      listeners[event] = listeners[event] || [];
      listeners[event].push(handler);
    }),
    on: vi.fn((event, handler) => {
      listeners[event] = listeners[event] || [];
      listeners[event].push(handler);
    }),
  };

  const mockBrowserWindow = vi.fn(function() { return mockWin; });

  const mockNotification = vi.fn(function(this: any) {
    this.show = vi.fn();
    this.on = vi.fn();
  });
  Object.assign(mockNotification, { isSupported: vi.fn(() => true) });

  return {
    app: mockApp,
    BrowserWindow: mockBrowserWindow,
    shell: {
      openExternal: vi.fn(() => Promise.resolve()),
    },
    ipcMain: {
      on: vi.fn((channel, handler) => {
        ipcHandlers[channel] = handler;
      }),
      emit: (channel: string, ...args: any[]) => {
        if (ipcHandlers[channel]) ipcHandlers[channel](...args);
      },
    },
    Notification: mockNotification,
    globalShortcut: {
      isRegistered: vi.fn(() => false),
      register: vi.fn((shortcut, handler) => {
        globalShortcuts[shortcut] = handler;
      }),
      unregister: vi.fn(),
      emit: (shortcut: string) => {
        if (globalShortcuts[shortcut]) globalShortcuts[shortcut]();
      }
    },
  };
});

describe('Workspace Shell', () => {
  const config = { ludyUrl: 'https://app.ludy.vn', ludyApiUrl: 'https://api.ludy.vn', updateUrl: null, problems: [] };

  beforeEach(() => {
    vi.clearAllMocks();
    closeWorkspaceWindow();
  });

  it('origin allowlist enforcement', async () => {
    await ensureWorkspaceWindow(config);
    const win = vi.mocked(BrowserWindow).mock.instances[0] || vi.mocked(BrowserWindow).mock.results[0]?.value;
    const preventDefault = vi.fn();
    
    // Internal link
    win?.webContents?.emit('will-navigate', { preventDefault }, 'https://app.ludy.vn/test');
    expect(preventDefault).not.toHaveBeenCalled();

    // External link https
    win?.webContents?.emit('will-navigate', { preventDefault }, 'https://google.com');
    expect(preventDefault).toHaveBeenCalled();
    expect(shell.openExternal).toHaveBeenCalledWith('https://google.com');

    // Window open internal
    const openRes1 = win?.webContents?.invokeWindowOpen({ url: 'https://app.ludy.vn/test' });
    expect(openRes1).toEqual({ action: 'allow', overrideBrowserWindowOptions: expect.anything() });

    // Window open external
    const openRes2 = win?.webContents?.invokeWindowOpen({ url: 'https://google.com' });
    expect(openRes2).toEqual({ action: 'deny' });
  });

  it('badge validation', async () => {
    await ensureWorkspaceWindow(config);
    const win = vi.mocked(BrowserWindow).mock.instances[0] || vi.mocked(BrowserWindow).mock.results[0]?.value;
    setupWorkspaceHandlers(config);
    
    const setBadge = vi.mocked(app.setBadgeCount);
    const fakeEvent = { sender: win!.webContents };

    ipcMain.emit('workspace-set-badge-count', fakeEvent, 5);
    expect(setBadge).toHaveBeenCalledWith(5);

    setBadge.mockClear();
    ipcMain.emit('workspace-set-badge-count', fakeEvent, -1);
    expect(setBadge).not.toHaveBeenCalled();

    ipcMain.emit('workspace-set-badge-count', fakeEvent, 1.5);
    expect(setBadge).not.toHaveBeenCalled();

    ipcMain.emit('workspace-set-badge-count', fakeEvent, '5');
    expect(setBadge).not.toHaveBeenCalled();
  });

  it('notification bridge sanitization', async () => {
    await ensureWorkspaceWindow(config);
    const win = vi.mocked(BrowserWindow).mock.instances[0] || vi.mocked(BrowserWindow).mock.results[0]?.value;
    setupWorkspaceHandlers(config);

    const fakeEvent = { sender: win!.webContents };
    ipcMain.emit('workspace-show-notification', fakeEvent, 'Hello', { body: 'World', route: '/chat', inject: 'bad' });
    
    expect(Notification).toHaveBeenCalledWith({ title: 'Hello', body: 'World' });
  });

  it('shortcut lifecycle', async () => {
    setupWorkspaceHandlers(config);
    expect(globalShortcut.register).toHaveBeenCalledWith('CommandOrControl+Shift+Space', expect.any(Function));
    
    // Simulating app will-quit
    const willQuitHandler = vi.mocked(app.once).mock.calls.find((c: any[]) => c[0] === 'will-quit')?.[1];
    if (willQuitHandler) (willQuitHandler as Function)();
    
    expect(globalShortcut.unregister).toHaveBeenCalledWith('CommandOrControl+Shift+Space');
  });
});
