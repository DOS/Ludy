import { getWorkspaceWindow } from '../src/workspace-window.ts';
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { setupWorkspaceHandlers, ensureWorkspaceWindow, closeWorkspaceWindow, __resetWorkspaceHandlersForTest } from '../src/workspace-window.ts';
import { app, shell, ipcMain, Notification, globalShortcut, BrowserWindow } from 'electron';

vi.mock('electron', () => {
  const listeners: Record<string, Function[]> = {};
  const webContentsListeners: Record<string, Function[]> = {};
  let windowOpenHandler: Function | null = null;
  const ipcHandlers: Record<string, Function> = {};
  const globalShortcuts: Record<string, Function> = {};

  const mockMainFrame = { url: 'https://app.ludy.vn' };
  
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
    mainFrame: mockMainFrame,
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
    __resetWorkspaceHandlersForTest();
  });

  it('webPreferences hardening', async () => {
    await ensureWorkspaceWindow(config);
    expect(BrowserWindow).toHaveBeenCalledWith(expect.objectContaining({
      webPreferences: expect.objectContaining({
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      })
    }));
  });

  it('origin allowlist enforcement', async () => {
    await ensureWorkspaceWindow(config);
    
    const preventDefault = vi.fn();
    
    // Internal link
    getWorkspaceWindow()?.webContents?.emit('will-navigate', { preventDefault }, 'https://app.ludy.vn/test');
    expect(preventDefault).not.toHaveBeenCalled();

    // External link https
    getWorkspaceWindow()?.webContents?.emit('will-navigate', { preventDefault }, 'https://google.com');
    expect(preventDefault).toHaveBeenCalled();
    expect(shell.openExternal).toHaveBeenCalledWith('https://google.com');

    // External link non-https (should be rejected)
    const preventDefaultHttp = vi.fn();
    getWorkspaceWindow()?.webContents?.emit('will-navigate', { preventDefault: preventDefaultHttp }, 'http://google.com');
    expect(preventDefaultHttp).toHaveBeenCalled();
    expect(shell.openExternal).not.toHaveBeenCalledWith('http://google.com');

    // will-redirect external https (should block and NOT open external)
    const preventRedirect = vi.fn();
    getWorkspaceWindow()?.webContents?.emit('will-redirect', { preventDefault: preventRedirect }, 'https://google.com');
    expect(preventRedirect).toHaveBeenCalled();
    expect(shell.openExternal).not.toHaveBeenCalledWith('https://google.com', expect.anything());

    // Window open internal
    const openRes1 = (getWorkspaceWindow()?.webContents as any)?.invokeWindowOpen({ url: 'https://app.ludy.vn/test' });
    expect(openRes1).toEqual({ action: 'deny' });
    expect(getWorkspaceWindow()?.loadURL).toHaveBeenCalledWith('https://app.ludy.vn/test');

    // Window open external https
    const openRes2 = (getWorkspaceWindow()?.webContents as any)?.invokeWindowOpen({ url: 'https://google.com' });
    expect(openRes2).toEqual({ action: 'deny' });
    expect(shell.openExternal).toHaveBeenCalledWith('https://google.com');

    // Window open external non-https
    const openRes3 = (getWorkspaceWindow()?.webContents as any)?.invokeWindowOpen({ url: 'javascript:alert(1)' });
    expect(openRes3).toEqual({ action: 'deny' });
    expect(shell.openExternal).not.toHaveBeenCalledWith('javascript:alert(1)');
  });

  it('badge validation', async () => {
    await ensureWorkspaceWindow(config);
    
    setupWorkspaceHandlers(config);
    
    const setBadge = vi.mocked(app.setBadgeCount);
    const win = getWorkspaceWindow()!;
    
    const fakeValidEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    (fakeValidEvent.senderFrame as any).url = 'https://app.ludy.vn';

    ipcMain.emit('workspace-set-badge-count', fakeValidEvent, 5);
    expect(setBadge).toHaveBeenCalledWith(5);

    setBadge.mockClear();
    ipcMain.emit('workspace-set-badge-count', fakeValidEvent, -1);
    expect(setBadge).not.toHaveBeenCalled();

    ipcMain.emit('workspace-set-badge-count', fakeValidEvent, 10000);
    expect(setBadge).not.toHaveBeenCalled();

    ipcMain.emit('workspace-set-badge-count', fakeValidEvent, 1.5);
    expect(setBadge).not.toHaveBeenCalled();

    ipcMain.emit('workspace-set-badge-count', fakeValidEvent, '5');
    expect(setBadge).not.toHaveBeenCalled();
    
    // Unauthorized sender rejection
    const fakeInvalidEvent = { sender: win.webContents, senderFrame: { url: 'https://evil.com' } };
    ipcMain.emit('workspace-set-badge-count', fakeInvalidEvent, 5);
    expect(setBadge).not.toHaveBeenCalled();
  });

  it('notification bridge sanitization', async () => {
    await ensureWorkspaceWindow(config);
    
    setupWorkspaceHandlers(config);

    const win = getWorkspaceWindow()!;
    const fakeValidEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    (fakeValidEvent.senderFrame as any).url = 'https://app.ludy.vn';

    const notifMock = vi.mocked(Notification);
    notifMock.mockClear();

    // Valid route
    ipcMain.emit('workspace-show-notification', fakeValidEvent, 'Hello', { body: 'World', route: '/chat', inject: 'bad' });
    expect(notifMock).toHaveBeenCalledWith({ title: 'Hello', body: 'World' });
    let clickHandler = notifMock.mock.results.at(-1)?.value.on.mock.calls.find((c: any[]) => c[0] === 'click')?.[1];
    expect(clickHandler).toBeDefined();
    
    // Invalid route (path traversal)
    notifMock.mockClear();
    ipcMain.emit('workspace-show-notification', fakeValidEvent, 'Bad1', { route: '/../admin' });
    expect(notifMock).toHaveBeenCalledWith({ title: 'Bad1', body: undefined });
    clickHandler = notifMock.mock.results.at(-1)?.value.on.mock.calls.find((c: any[]) => c[0] === 'click')?.[1];
    expect(clickHandler).toBeUndefined();

    // Invalid route (backslash)
    notifMock.mockClear();
    ipcMain.emit('workspace-show-notification', fakeValidEvent, 'Bad2', { route: '/\\evil' });
    expect(notifMock).toHaveBeenCalledWith({ title: 'Bad2', body: undefined });
    clickHandler = notifMock.mock.results.at(-1)?.value.on.mock.calls.find((c: any[]) => c[0] === 'click')?.[1];
    expect(clickHandler).toBeUndefined();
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