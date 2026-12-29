// SPDX-License-Identifier: AGPL-3.0-only
// Security and lifecycle tests for the Workspace Notetaker IPC bridge (#13825).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetWorkspaceHandlersForTest,
  closeWorkspaceWindow,
  ensureWorkspaceWindow,
  extractWorkspaceOrgSlug,
  getWorkspaceWindow,
  isAllowedNotetakerAction,
  navigateWorkspaceRoute,
  pushWorkspaceNotetakerState,
  sanitizeNotetakerState,
  setupWorkspaceHandlers,
  teardownWorkspaceHandlers,
  type WorkspaceNotetakerAction,
  type WorkspaceNotetakerBridge,
  type WorkspaceNotetakerState,
} from '../../src/workspace-window.ts';
import type { DesktopConfig } from '../../src/config.ts';

type Listener = (...args: unknown[]) => unknown;
type HandleListener = (event: unknown, ...args: unknown[]) => unknown;

const mockState = vi.hoisted(() => {
  let nextWebContentsId = 1;
  const ipcListeners = new Map<string, Listener[]>();
  const ipcHandlers = new Map<string, HandleListener>();
  const appListeners = new Map<string, Listener[]>();

  function createMockWindow() {
    const winListeners = new Map<string, Listener[]>();
    const webContentsListeners = new Map<string, Listener[]>();
    const mainFrame = { url: 'https://app.ludy.vn' };
    const id = nextWebContentsId++;
    const webContents = {
      id,
      on: vi.fn((event: string, handler: Listener) => {
        const list = webContentsListeners.get(event) ?? [];
        list.push(handler);
        webContentsListeners.set(event, list);
      }),
      setWindowOpenHandler: vi.fn(() => undefined),
      send: vi.fn(),
      getURL: vi.fn(() => mainFrame.url),
      emit: (event: string, ...args: unknown[]) => {
        for (const handler of (webContentsListeners.get(event) ?? []).slice()) {
          handler(...args);
        }
      },
      mainFrame,
    };
    return {
      isDestroyed: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      isVisible: vi.fn(() => true),
      isFocused: vi.fn(() => true),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
      loadURL: vi.fn((url: string) => {
        mainFrame.url = url;
        return Promise.resolve();
      }),
      webContents,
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
  }

  return {
    ipcListeners,
    ipcHandlers,
    appListeners,
    createMockWindow,
    mockBrowserWindow: vi.fn(function () {
      return createMockWindow();
    }),
    mockIpcMain: {
      on: vi.fn((ch: string, fn: Listener) => {
        const list = ipcListeners.get(ch) ?? [];
        list.push(fn);
        ipcListeners.set(ch, list);
      }),
      removeListener: vi.fn((ch: string, fn: Listener) => {
        const list = ipcListeners.get(ch);
        if (!list) return;
        ipcListeners.set(
          ch,
          list.filter((item) => item !== fn),
        );
      }),
      handle: vi.fn((ch: string, fn: HandleListener) => {
        ipcHandlers.set(ch, fn);
      }),
      removeHandler: vi.fn((ch: string) => {
        ipcHandlers.delete(ch);
      }),
      invoke: async (ch: string, event: unknown, ...args: unknown[]) => {
        const handler = ipcHandlers.get(ch);
        if (!handler) throw new Error(`No handler for ${ch}`);
        return await handler(event, ...args);
      },
    },
    mockApp: {
      setBadgeCount: vi.fn(() => true),
      once: vi.fn((event: string, fn: Listener) => {
        const list = appListeners.get(event) ?? [];
        list.push(fn);
        appListeners.set(event, list);
      }),
      removeListener: vi.fn((event: string, fn: Listener) => {
        const list = appListeners.get(event);
        if (!list) return;
        appListeners.set(
          event,
          list.filter((item) => item !== fn),
        );
      }),
    },
    mockNotification: Object.assign(
      vi.fn(function () {
        return { show: vi.fn(), on: vi.fn() };
      }),
      { isSupported: vi.fn(() => true) },
    ),
    mockGlobalShortcut: {
      isRegistered: vi.fn(() => false),
      register: vi.fn(() => true),
      unregister: vi.fn(),
    },
  };
});

vi.mock('electron', () => ({
  app: mockState.mockApp,
  BrowserWindow: mockState.mockBrowserWindow,
  shell: { openExternal: vi.fn(() => Promise.resolve()) },
  ipcMain: mockState.mockIpcMain,
  Notification: mockState.mockNotification,
  globalShortcut: mockState.mockGlobalShortcut,
}));

const config: DesktopConfig = {
  ludyUrl: 'https://app.ludy.vn',
  ludyApiUrl: 'https://api.ludy.vn',
  updateUrl: null,
  problems: [],
};

describe('workspace Notetaker IPC bridge', () => {
  beforeEach(() => {
    closeWorkspaceWindow();
    __resetWorkspaceHandlersForTest();
    mockState.ipcListeners.clear();
    mockState.ipcHandlers.clear();
    mockState.appListeners.clear();
    vi.clearAllMocks();
  });

  it('sanitizes state snapshots and strictly allowlists actions', () => {
    const clean = sanitizeNotetakerState({
      phase: 'recording',
      elapsedMs: 42000.8,
      pendingRecordings: 3.2,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      desktopSignedIn: true,
      quickAddAvailable: true,
      retryingRecordings: false,
      orgMismatch: false,
      meetingTitle: 'do not leak',
      token: 'crx_do_not_leak',
    });
    expect(clean).toEqual({
      phase: 'recording',
      elapsedMs: 42000,
      pendingRecordings: 3,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      desktopSignedIn: true,
      quickAddAvailable: true,
      retryingRecordings: false,
      orgMismatch: false,
    });
    expect('meetingTitle' in clean).toBe(false);
    expect('token' in clean).toBe(false);

    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/acme/meetings')).toBe('acme');
    // Valid org slugs not in RESERVED_ORG_SLUGS must never be treated as system paths.
    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/health/meetings')).toBe('health');
    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/invite/meetings')).toBe('invite');
    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/forgot-password/meetings')).toBe('forgot-password');
    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/kiosk/meetings')).toBe('kiosk');
    // Authoritative reserved system paths resolve to null.
    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/login')).toBeNull();
    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/mfa')).toBeNull();
    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/connect')).toBeNull();
    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/-/sign/abc')).toBeNull();
    expect(extractWorkspaceOrgSlug('https://app.ludy.vn/')).toBeNull();

    expect(isAllowedNotetakerAction('openRecordConsent')).toBe(true);
    expect(isAllowedNotetakerAction('pauseRecording')).toBe(true);
    expect(isAllowedNotetakerAction('resumeRecording')).toBe(true);
    expect(isAllowedNotetakerAction('stopRecording')).toBe(true);
    expect(isAllowedNotetakerAction('openQuickAdd')).toBe(true);
    expect(isAllowedNotetakerAction('openSettings')).toBe(true);
    expect(isAllowedNotetakerAction('retryPendingRecordings')).toBe(true);

    for (const bad of ['sign-out', 'quit', 'delete-recordings', '__proto__', 'constructor', '', null, 123]) {
      expect(isAllowedNotetakerAction(bad)).toBe(false);
    }
  });

  it('validates sender, origin, main frame, offline fallback, and action allowlist', async () => {
    let state: WorkspaceNotetakerState = {
      phase: 'idle',
      elapsedMs: 0,
      pendingRecordings: 1,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: true,
      desktopSignedIn: true,
      quickAddAvailable: true,
      retryingRecordings: false,
      orgMismatch: false,
    };
    const runAction = vi.fn<(action: WorkspaceNotetakerAction) => boolean>(() => true);
    const bridge: WorkspaceNotetakerBridge = {
      getState: () => state,
      runAction,
    };

    setupWorkspaceHandlers(config, bridge);
    await ensureWorkspaceWindow(config);
    const win = getWorkspaceWindow() as unknown as ReturnType<typeof mockState.createMockWindow>;
    // Simulate Electron emitting did-finish-load so the initial state push populates the dedup cache.
    win.webContents.emit('did-finish-load');
    expect(win.webContents.send).toHaveBeenCalledTimes(1);
    expect(win.webContents.send).toHaveBeenCalledWith('workspace-notetaker-state', state);
    const validEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };

    // Valid main-frame origin reads sanitized state.
    expect(await mockState.mockIpcMain.invoke('workspace-notetaker-get-state', validEvent)).toEqual(state);

    // Subframe or cross-origin sender is rejected.
    const subframeEvent = {
      sender: win.webContents,
      senderFrame: { url: 'https://app.ludy.vn/embed', parent: win.webContents.mainFrame },
    };
    const evilOriginEvent = {
      sender: win.webContents,
      senderFrame: { url: 'https://evil.example/' },
    };
    const otherWindowEvent = {
      sender: { id: 999 },
      senderFrame: { url: 'https://app.ludy.vn/' },
    };

    for (const badEvent of [subframeEvent, evilOriginEvent, otherWindowEvent]) {
      expect(await mockState.mockIpcMain.invoke('workspace-notetaker-get-state', badEvent)).toBeNull();
      expect(
        await mockState.mockIpcMain.invoke('workspace-notetaker-action', badEvent, 'openRecordConsent'),
      ).toBe(false);
    }
    expect(runAction).not.toHaveBeenCalled();

    // Disallowed action string never reaches bridge.
    expect(await mockState.mockIpcMain.invoke('workspace-notetaker-action', validEvent, 'sign-out')).toBe(false);
    expect(runAction).not.toHaveBeenCalled();

    // Allowed action passes through.
    expect(
      await mockState.mockIpcMain.invoke('workspace-notetaker-action', validEvent, 'openRecordConsent'),
    ).toBe(true);
    expect(runAction).toHaveBeenCalledWith('openRecordConsent');

    // resumeRecording requires the Workspace window to be visible, restored, and focused.
    runAction.mockClear();
    win.isFocused.mockReturnValueOnce(false);
    expect(
      await mockState.mockIpcMain.invoke('workspace-notetaker-action', validEvent, 'resumeRecording'),
    ).toBe(false);
    expect(runAction).not.toHaveBeenCalled();

    win.isFocused.mockReturnValueOnce(true);
    expect(
      await mockState.mockIpcMain.invoke('workspace-notetaker-action', validEvent, 'resumeRecording'),
    ).toBe(true);
    expect(runAction).toHaveBeenCalledWith('resumeRecording');

    // navigateWorkspaceRoute falls back (returns false) when no route listener is attached.
    win.webContents.send.mockClear();
    expect(navigateWorkspaceRoute('https://app.ludy.vn/acme/meetings/42?tab=notes')).toBe(false);
    expect(win.webContents.send).not.toHaveBeenCalled();

    // Once preload reports a live navigate listener, same-origin routes navigate inside Workspace.
    for (const fn of mockState.ipcListeners.get('workspace-navigate-listener-state') ?? []) {
      fn(validEvent, true);
    }
    expect(navigateWorkspaceRoute('https://evil.example/acme/meetings')).toBe(false);
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(navigateWorkspaceRoute('https://app.ludy.vn/acme/meetings/42?tab=notes')).toBe(true);
    expect(win.webContents.send).toHaveBeenCalledWith(
      'workspace-navigate-route',
      '/acme/meetings/42?tab=notes',
    );

    // Cross-document navigation clears listener readiness and OS badge count until the new document mounts.
    mockState.mockApp.setBadgeCount.mockClear();
    win.webContents.emit('did-navigate');
    expect(mockState.mockApp.setBadgeCount).toHaveBeenCalledWith(0);
    win.webContents.send.mockClear();
    expect(navigateWorkspaceRoute('https://app.ludy.vn/acme/meetings/42?tab=notes')).toBe(false);
    expect(win.webContents.send).not.toHaveBeenCalled();

    // Push deduplicates identical states and sends updated snapshots.
    win.webContents.send.mockClear();
    pushWorkspaceNotetakerState(state);
    expect(win.webContents.send).not.toHaveBeenCalled();

    state = { ...state, phase: 'recording', elapsedMs: 5000, canRecord: false };
    pushWorkspaceNotetakerState(state);
    expect(win.webContents.send).toHaveBeenCalledTimes(1);
    expect(win.webContents.send).toHaveBeenCalledWith('workspace-notetaker-state', state);

    // Transient send failure does not poison the dedup cache.
    state = { ...state, elapsedMs: 6000 };
    win.webContents.send.mockImplementationOnce(() => {
      throw new Error('transient send failure');
    });
    pushWorkspaceNotetakerState(state);
    win.webContents.send.mockClear();
    pushWorkspaceNotetakerState(state);
    expect(win.webContents.send).toHaveBeenCalledTimes(1);
    expect(win.webContents.send).toHaveBeenCalledWith('workspace-notetaker-state', state);

    // Emitting 'closed' on the Workspace window clears the OS badge count.
    mockState.mockApp.setBadgeCount.mockClear();
    win.emit('closed');
    expect(mockState.mockApp.setBadgeCount).toHaveBeenCalledWith(0);

    // Offline fallback blocks state reads, pushes, and actions.
    closeWorkspaceWindow();
    const failLoadWin = mockState.createMockWindow();
    failLoadWin.loadURL.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    mockState.mockBrowserWindow.mockImplementationOnce(function () {
      return failLoadWin;
    });
    await ensureWorkspaceWindow(config);
    const offlineEvent = {
      sender: failLoadWin.webContents,
      senderFrame: failLoadWin.webContents.mainFrame,
    };
    expect(await mockState.mockIpcMain.invoke('workspace-notetaker-get-state', offlineEvent)).toBeNull();
    expect(
      await mockState.mockIpcMain.invoke('workspace-notetaker-action', offlineEvent, 'openSettings'),
    ).toBe(false);

    // Teardown removes both invoke handlers cleanly.
    teardownWorkspaceHandlers();
    expect(mockState.ipcHandlers.has('workspace-notetaker-get-state')).toBe(false);
    expect(mockState.ipcHandlers.has('workspace-notetaker-action')).toBe(false);
  });
});
