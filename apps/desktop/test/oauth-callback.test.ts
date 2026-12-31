// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_OAUTH_REDIRECT_URI,
  DESKTOP_OAUTH_SCHEME,
  extractDesktopOauthUrlFromArgv,
  parseDesktopOauthCallbackUrl,
} from '../src/oauth-callback.ts';
import {
  __resetWorkspaceHandlersForTest,
  closeWorkspaceWindow,
  ensureWorkspaceWindow,
  getWorkspaceWindow,
  loadWorkspaceOauthCallback,
} from '../src/workspace-window.ts';
import { buildMacExtendInfo } from '../scripts/macos-signing.mjs';
import type { DesktopConfig } from '../src/config.ts';

type Listener = (...args: unknown[]) => unknown;

const mockState = vi.hoisted(() => {
  let nextWebContentsId = 1;

  function createMockWindow() {
    const winListeners = new Map<string, Listener[]>();
    const webContentsListeners = new Map<string, Listener[]>();
    let destroyed = false;
    const mockMainFrame: { url?: string } = { url: 'https://app.ludy.vn/login' };
    const id = nextWebContentsId++;

    const mockWebContents = {
      id,
      on: vi.fn((event: string, handler: Listener) => {
        const list = webContentsListeners.get(event) ?? [];
        list.push(handler);
        webContentsListeners.set(event, list);
      }),
      setWindowOpenHandler: vi.fn(),
      getURL: vi.fn(() => mockMainFrame.url ?? ''),
      send: vi.fn(),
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
      webContents: mockWebContents,
      on: vi.fn((event: string, handler: Listener) => {
        const list = winListeners.get(event) ?? [];
        list.push(handler);
        winListeners.set(event, list);
      }),
    };

    return mockWin;
  }

  const createdWindows: ReturnType<typeof createMockWindow>[] = [];
  const mockBrowserWindow = vi.fn(function () {
    const win = createMockWindow();
    createdWindows.push(win);
    return win;
  });

  return { createdWindows, mockBrowserWindow };
});

type MockWindow = (typeof mockState.createdWindows)[number];

vi.mock('electron', () => ({
  app: {
    setBadgeCount: vi.fn(() => true),
    once: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: mockState.mockBrowserWindow,
  shell: {
    openExternal: vi.fn(() => Promise.resolve()),
  },
  ipcMain: {
    on: vi.fn(),
    handle: vi.fn(),
    removeListener: vi.fn(),
    removeHandler: vi.fn(),
  },
  Notification: Object.assign(
    vi.fn(function () {
      return { show: vi.fn(), on: vi.fn() };
    }),
    { isSupported: vi.fn(() => true) },
  ),
  globalShortcut: {
    isRegistered: vi.fn(() => false),
    register: vi.fn(() => true),
    unregister: vi.fn(),
  },
}));

const APP_ORIGIN = 'https://app.ludy.vn';

describe('Desktop RFC 8252 native OAuth callback (#14141)', () => {
  beforeEach(() => {
    closeWorkspaceWindow();
    __resetWorkspaceHandlersForTest();
    mockState.createdWindows.length = 0;
    vi.clearAllMocks();
  });

  it('registers vn.ludy.desktop URL scheme in macOS Info.plist while keeping ATS strict', () => {
    const info = buildMacExtendInfo();
    expect(info['CFBundleURLTypes']).toEqual([
      {
        CFBundleURLName: 'vn.ludy.desktop',
        CFBundleURLSchemes: [DESKTOP_OAUTH_SCHEME],
      },
    ]);
    const ats = info['NSAppTransportSecurity'] as { NSAllowsArbitraryLoads: boolean };
    expect(ats.NSAllowsArbitraryLoads).toBe(false);
  });

  it('parses valid callbacks and keeps only allowlisted OAuth parameters', () => {
    const code = 'valid_code_1234567890';
    const state = 'A'.repeat(43);
    const parsed = parseDesktopOauthCallbackUrl(
      `${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&state=${state}&evil=drop&redirect_uri=https://evil.example`,
      APP_ORIGIN,
    );
    expect(parsed).toBe(`${APP_ORIGIN}/oauth-login/callback?code=${code}&state=${state}`);

    const denied = parseDesktopOauthCallbackUrl(
      `${DESKTOP_OAUTH_REDIRECT_URI}?error=access_denied&error_description=User%20cancelled&extra=ignored`,
      APP_ORIGIN,
    );
    expect(denied).toBe(
      `${APP_ORIGIN}/oauth-login/callback?error=access_denied&error_description=User+cancelled`,
    );

    const loopback = parseDesktopOauthCallbackUrl(
      `${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&state=${state}`,
      'http://localhost:3000',
    );
    expect(loopback).toBe(`http://localhost:3000/oauth-login/callback?code=${code}&state=${state}`);
  });

  it('rejects wrong scheme, host, path, credentials, duplicates, control chars, lone surrogates, oversized URLs, and incomplete params', () => {
    const code = 'valid_code_1234567890';
    const state = 'A'.repeat(43);
    const invalidUrls: unknown[] = [
      null,
      undefined,
      '',
      123,
      `https://app.ludy.vn/oauth-login/callback?code=${code}&state=${state}`,
      `vn.ludy.app://oauth-login/callback?code=${code}&state=${state}`,
      `vn.ludy.desktop://other/callback?code=${code}&state=${state}`,
      `vn.ludy.desktop://oauth-login/other?code=${code}&state=${state}`,
      `vn.ludy.desktop://oauth-login/callback/?code=${code}&state=${state}`,
      `vn.ludy.desktop://oauth-login/callbackx?code=${code}&state=${state}`,
      `vn.ludy.desktop://user:pass@oauth-login/callback?code=${code}&state=${state}`,
      `${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}`,
      `${DESKTOP_OAUTH_REDIRECT_URI}?state=${state}`,
      `${DESKTOP_OAUTH_REDIRECT_URI}`,
      `${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&code=other&state=${state}`,
      `${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&state=${state}\x00`,
      `${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&state=${state}\u202e`,
      `${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&state=${state}\uD800`,
      `${DESKTOP_OAUTH_REDIRECT_URI}?code=${'a'.repeat(513)}&state=${state}`,
      `${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&state=${state}&error_description=${'x'.repeat(2050)}`,
    ];

    for (const bad of invalidUrls) {
      expect(parseDesktopOauthCallbackUrl(bad, APP_ORIGIN), `should reject ${String(bad)}`).toBeNull();
    }

    // Invalid configured ludyUrl fails closed
    expect(parseDesktopOauthCallbackUrl(`${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&state=${state}`, null)).toBeNull();
    expect(
      parseDesktopOauthCallbackUrl(`${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&state=${state}`, 'http://app.ludy.vn'),
    ).toBeNull();
    expect(
      parseDesktopOauthCallbackUrl(
        `${DESKTOP_OAUTH_REDIRECT_URI}?code=${code}&state=${state}`,
        'https://app.ludy.vn/extra',
      ),
    ).toBeNull();
  });

  it('extracts matching desktop OAuth URLs from argv strictly', () => {
    const valid = `${DESKTOP_OAUTH_REDIRECT_URI}?code=abc123456789012345&state=${'B'.repeat(43)}`;
    expect(extractDesktopOauthUrlFromArgv(['/app/LudyDesktop.exe', '--flag', valid])).toBe(valid);
    expect(extractDesktopOauthUrlFromArgv(['/app/LudyDesktop.exe', 'vn.ludy.desktop://oauth-login/callbackx?code=a'])).toBeNull();
    expect(extractDesktopOauthUrlFromArgv(['/app/LudyDesktop.exe', `--url=${valid}`])).toBeNull();
    expect(extractDesktopOauthUrlFromArgv(['/app/LudyDesktop.exe', 'https://app.ludy.vn/oauth-login/callback'])).toBeNull();
    expect(extractDesktopOauthUrlFromArgv(['/app/LudyDesktop.exe', 'a'.repeat(2049)])).toBeNull();
  });

  it('forwards validated callback URL to workspaceWindow.loadURL and rejects non-callback URLs', async () => {
    const config: DesktopConfig = {
      ludyUrl: APP_ORIGIN,
      ludyApiUrl: 'https://api.ludy.vn',
      updateUrl: null,
      problems: [],
    };
    await ensureWorkspaceWindow(config);
    const win = getWorkspaceWindow() as unknown as MockWindow;
    win.loadURL.mockClear();
    win.show.mockClear();
    win.focus.mockClear();

    const callbackUrl = `${APP_ORIGIN}/oauth-login/callback?code=valid_code_1234567890&state=${'C'.repeat(43)}`;
    expect(await loadWorkspaceOauthCallback(config, callbackUrl)).toBe(true);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(win.loadURL).toHaveBeenCalledWith(callbackUrl);

    win.loadURL.mockClear();
    expect(await loadWorkspaceOauthCallback(config, 'https://evil.example/oauth-login/callback?code=1')).toBe(false);
    expect(await loadWorkspaceOauthCallback(config, `${APP_ORIGIN}/login`)).toBe(false);
    expect(await loadWorkspaceOauthCallback(config, `https://user:pass@app.ludy.vn/oauth-login/callback`)).toBe(false);
    expect(win.loadURL).not.toHaveBeenCalled();
  });
});
