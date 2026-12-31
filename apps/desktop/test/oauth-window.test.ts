// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserWindow, shell, type WebContents } from 'electron';
import {
  __resetOauthWindowStateForTest,
  closeOauthWindow,
  fetchOauthAuthorizeConfig,
  getCachedOauthAuthorizeUrl,
  isActiveOauthWindowContents,
  isAllowedOauthNavigationUrl,
  isCandidateOauthAuthorizeUrl,
  isMatchingOauthAuthorizeUrl,
  isOauthCallbackUrl,
  OAUTH_CALLBACK_PATH,
  OAUTH_PARTITION,
  openOauthWindow,
  prefetchOauthAuthorizeUrl,
} from '../src/oauth-window.ts';
import {
  __resetWorkspaceHandlersForTest,
  closeWorkspaceWindow,
  ensureWorkspaceWindow,
  getWorkspaceWindow,
} from '../src/workspace-window.ts';
import type { DesktopConfig } from '../src/config.ts';

type Listener = (...args: unknown[]) => unknown;

interface MockWindowOptions {
  webPreferences?: Record<string, unknown>;
  parent?: unknown;
  modal?: boolean;
}

const mockState = vi.hoisted(() => {
  let nextWebContentsId = 1;

  function createMockWindow(options?: MockWindowOptions) {
    const winListeners = new Map<string, Listener[]>();
    const webContentsListeners = new Map<string, Listener[]>();
    let windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null;
    let destroyed = false;
    let userAgent =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ludy-desktop/0.1.2 Chrome/134.0.0.0 Electron/35.0.0 Safari/537.36';
    const mockMainFrame: { url?: string } = { url: 'https://app.ludy.vn/' };
    const id = nextWebContentsId++;

    let permissionCheckHandler: (() => boolean) | null = null;
    let permissionRequestHandler: ((_wc: unknown, _permission: unknown, callback: (allowed: boolean) => void) => void) | null = null;
    let devicePermissionHandler: (() => boolean) | null = null;
    const mockSession = {
      setPermissionCheckHandler: vi.fn((handler: () => boolean) => {
        permissionCheckHandler = handler;
      }),
      setPermissionRequestHandler: vi.fn(
        (handler: (_wc: unknown, _permission: unknown, callback: (allowed: boolean) => void) => void) => {
          permissionRequestHandler = handler;
        },
      ),
      setDevicePermissionHandler: vi.fn((handler: () => boolean) => {
        devicePermissionHandler = handler;
      }),
      clearStorageData: vi.fn(() => Promise.resolve()),
      checkPermission: () => (permissionCheckHandler ? permissionCheckHandler() : true),
      requestPermission: (permission: string) => {
        let allowed = true;
        if (permissionRequestHandler) {
          permissionRequestHandler(mockWebContents, permission, (res) => {
            allowed = res;
          });
        }
        return allowed;
      },
      checkDevicePermission: () => (devicePermissionHandler ? devicePermissionHandler() : true),
    };

    const mockWebContents = {
      id,
      session: mockSession,
      on: vi.fn((event: string, handler: Listener) => {
        const list = webContentsListeners.get(event) ?? [];
        list.push(handler);
        webContentsListeners.set(event, list);
      }),
      setWindowOpenHandler: vi.fn((handler: (details: { url: string }) => { action: string }) => {
        windowOpenHandler = handler;
      }),
      getUserAgent: vi.fn(() => userAgent),
      setUserAgent: vi.fn((next: string) => {
        userAgent = next;
      }),
      getURL: vi.fn(() => mockMainFrame.url ?? ''),
      send: vi.fn(),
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
      options,
      isDestroyed: vi.fn(() => destroyed),
      isMinimized: vi.fn(() => false),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(() => {
        destroyed = true;
        mockWin.emit('closed');
      }),
      destroy: vi.fn(() => {
        destroyed = true;
        mockWin.emit('closed');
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
      emit: (event: string, ...args: unknown[]) => {
        for (const handler of (winListeners.get(event) ?? []).slice()) {
          handler(...args);
        }
      },
    };

    return mockWin;
  }

  const createdWindows: ReturnType<typeof createMockWindow>[] = [];

  const mockBrowserWindow = vi.fn(function (options?: MockWindowOptions) {
    const win = createMockWindow(options);
    createdWindows.push(win);
    return win;
  });

  return {
    createdWindows,
    createMockWindow,
    mockBrowserWindow,
  };
});

type MockWindow = ReturnType<typeof mockState.createMockWindow>;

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
const API_ORIGIN = 'https://api.ludy.vn';
const IDP_AUTHORIZE_URL = 'https://auth.ludy.vn/auth/v1/oauth/authorize';
const CALLBACK_URL = `${APP_ORIGIN}${OAUTH_CALLBACK_PATH}?code=valid_code_1234567890&state=valid_state_1234567890`;

function makeAuthorizeRequestUrl(overrides?: { base?: string; redirectUri?: string; challenge?: string; method?: string }): string {
  const url = new URL(overrides?.base ?? IDP_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', 'ludy-desktop-client');
  url.searchParams.set('redirect_uri', overrides?.redirectUri ?? `${APP_ORIGIN}${OAUTH_CALLBACK_PATH}`);
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', 'state-123');
  if (overrides?.challenge !== '') {
    url.searchParams.set('code_challenge', overrides?.challenge ?? 'challenge-abc');
  }
  if (overrides?.method !== '') {
    url.searchParams.set('code_challenge_method', overrides?.method ?? 'S256');
  }
  return url.href;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = { 'content-type': 'application/json' }): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

describe('Dedicated OAuth window (#14141)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    closeWorkspaceWindow();
    __resetWorkspaceHandlersForTest();
    __resetOauthWindowStateForTest();
    mockState.createdWindows.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    closeWorkspaceWindow();
    __resetOauthWindowStateForTest();
  });

  describe('prefetchOauthAuthorizeUrl', () => {
    it('fetches, validates, caches, and deduplicates trusted oauthSignIn.authorizeUrl', async () => {
      let resolveFetch!: (res: Response) => void;
      const fetchMock = vi.fn(() => new Promise<Response>((res) => (resolveFetch = res)));

      const p1 = prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, { fetch: fetchMock });
      const p2 = prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, { fetch: fetchMock });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        `${API_ORIGIN}/api/config`,
        expect.objectContaining({
          method: 'GET',
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        }),
      );

      resolveFetch(
        jsonResponse({
          signIn: 'oauth',
          oauthSignIn: {
            clientId: 'client-1',
            authorizeUrl: `${IDP_AUTHORIZE_URL}?ignored=1#frag`,
            tokenUrl: 'https://auth.ludy.vn/auth/v1/oauth/token',
            name: 'DOS ID',
          },
        }),
      );

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe(IDP_AUTHORIZE_URL);
      expect(r2).toBe(IDP_AUTHORIZE_URL);
      expect(getCachedOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN)).toBe(IDP_AUTHORIZE_URL);

      // Cached value returned without extra network request
      const r3 = await prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, { fetch: fetchMock });
      expect(r3).toBe(IDP_AUTHORIZE_URL);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rejects non-oauth configs, non-https authorizeUrl, embedded credentials, unsafe chars, and bad responses', async () => {
      const badPayloads: unknown[] = [
        { signIn: 'password', oauthSignIn: null },
        { signIn: 'oauth', oauthSignIn: null },
        { signIn: 'oauth', oauthSignIn: { authorizeUrl: 'http://auth.ludy.vn/oauth/authorize' } },
        { signIn: 'oauth', oauthSignIn: { authorizeUrl: 'http://127.0.0.1:54321/oauth/authorize' } },
        { signIn: 'oauth', oauthSignIn: { authorizeUrl: 'https://user:pass@auth.ludy.vn/oauth/authorize' } },
        { signIn: 'oauth', oauthSignIn: { authorizeUrl: 'javascript:alert(1)' } },
        { signIn: 'oauth', oauthSignIn: { authorizeUrl: 'https://auth.ludy.vn/oauth/authorize\u202e' } },
        { signIn: 'oauth', oauthSignIn: { authorizeUrl: 'https://auth.ludy.vn/oauth/authorize\uD800' } },
        'not-an-object',
        [],
      ];

      for (const payload of badPayloads) {
        __resetOauthWindowStateForTest();
        const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(payload)));
        const result = await prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, { fetch: fetchMock });
        expect(result, `should reject payload: ${JSON.stringify(payload)}`).toBeNull();
      }

      // Non-200 response
      __resetOauthWindowStateForTest();
      expect(
        await prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, {
          fetch: vi.fn(() => Promise.resolve(new Response('error', { status: 500 }))),
        }),
      ).toBeNull();

      // Non-JSON content-type
      __resetOauthWindowStateForTest();
      expect(
        await prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, {
          fetch: vi.fn(() =>
            Promise.resolve(
              new Response('{"signIn":"oauth"}', { status: 200, headers: { 'content-type': 'text/html' } }),
            ),
          ),
        }),
      ).toBeNull();

      // Oversized response body
      __resetOauthWindowStateForTest();
      expect(
        await prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, {
          fetch: vi.fn(() =>
            Promise.resolve(
              new Response(JSON.stringify({ signIn: 'oauth', pad: 'x'.repeat(70_000) }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            ),
          ),
        }),
      ).toBeNull();

      // Credentials or non-https in apiOrigin
      const unusedFetch = vi.fn();
      expect(await prefetchOauthAuthorizeUrl('http://api.ludy.vn', APP_ORIGIN, { fetch: unusedFetch })).toBeNull();
      expect(
        await prefetchOauthAuthorizeUrl('https://user:pass@api.ludy.vn', APP_ORIGIN, { fetch: unusedFetch }),
      ).toBeNull();
      expect(await prefetchOauthAuthorizeUrl('https://api.ludy.vn/extra', APP_ORIGIN, { fetch: unusedFetch })).toBeNull();
      expect(unusedFetch).not.toHaveBeenCalled();

      // Allows http loopback authorizeUrl ONLY when allowedOrigin is loopback
      __resetOauthWindowStateForTest();
      const loopbackFetch = vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            signIn: 'oauth',
            oauthSignIn: { authorizeUrl: 'http://127.0.0.1:54321/auth/v1/oauth/authorize' },
          }),
        ),
      );
      expect(
        await prefetchOauthAuthorizeUrl('http://127.0.0.1:3001', 'http://localhost:3000', { fetch: loopbackFetch }),
      ).toBe('http://127.0.0.1:54321/auth/v1/oauth/authorize');
    });

    it('applies failure cooldown and supports bypassCooldown recovery', async () => {
      let now = 10_000;
      const fetchMock = vi
        .fn<() => Promise<Response>>()
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValueOnce(
          jsonResponse({ signIn: 'oauth', oauthSignIn: { authorizeUrl: IDP_AUTHORIZE_URL } }),
        );

      expect(await prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, { fetch: fetchMock, now: () => now })).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Inside default 10s cooldown: skipped
      now += 3000;
      expect(await prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, { fetch: fetchMock, now: () => now })).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Explicit candidate retry (bypassCooldown after 2s): recovers
      expect(
        await prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, {
          fetch: fetchMock,
          now: () => now,
          bypassCooldown: true,
        }),
      ).toBe(IDP_AUTHORIZE_URL);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('handles synchronous fetch throws, enforces streaming UTF-8 byte cap, expires cache TTL, and throttles refreshOnMismatch', async () => {
      // Synchronous throw must not trigger TDZ or unhandled rejection
      const throwingFetch = (() => {
        throw new Error('sync boom');
      }) as () => Promise<Response>;
      expect(await fetchOauthAuthorizeConfig(API_ORIGIN, APP_ORIGIN, { fetch: throwingFetch })).toEqual({
        status: 'error',
      });

      // Streaming body exceeding 65,536 bytes is canceled and rejected without reading unbounded data
      __resetOauthWindowStateForTest();
      let canceled = false;
      let reads = 0;
      const bigStream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            reads += 1;
            controller.enqueue(new Uint8Array(40_000).fill(0x61));
          },
          cancel() {
            canceled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const streamRes = new Response(bigStream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
      expect(
        await fetchOauthAuthorizeConfig(API_ORIGIN, APP_ORIGIN, {
          fetch: vi.fn(() => Promise.resolve(streamRes)),
        }),
      ).toEqual({ status: 'error' });
      expect(canceled).toBe(true);
      expect(reads).toBe(2);

      // Cache TTL expires after 5 minutes; refreshOnMismatch throttles within 10s and refreshes after 10s
      __resetOauthWindowStateForTest();
      let now = 100_000;
      const rotatedUrl = 'https://auth-v2.ludy.vn/auth/v1/oauth/authorize';
      const rotatingFetch = vi
        .fn<() => Promise<Response>>()
        .mockResolvedValueOnce(jsonResponse({ signIn: 'oauth', oauthSignIn: { authorizeUrl: IDP_AUTHORIZE_URL } }))
        .mockResolvedValueOnce(jsonResponse({ signIn: 'oauth', oauthSignIn: { authorizeUrl: rotatedUrl } }));

      expect(await prefetchOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, { fetch: rotatingFetch, now: () => now })).toBe(
        IDP_AUTHORIZE_URL,
      );
      expect(getCachedOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, now)).toBe(IDP_AUTHORIZE_URL);

      // Within 10s: refreshOnMismatch keeps cached URL
      now += 5000;
      expect(
        await fetchOauthAuthorizeConfig(API_ORIGIN, APP_ORIGIN, {
          fetch: rotatingFetch,
          now: () => now,
          refreshOnMismatch: true,
        }),
      ).toEqual({ status: 'ok', authorizeUrl: IDP_AUTHORIZE_URL });
      expect(rotatingFetch).toHaveBeenCalledTimes(1);

      // After 10s: refreshOnMismatch picks up rotated IdP
      now += 6000;
      expect(
        await fetchOauthAuthorizeConfig(API_ORIGIN, APP_ORIGIN, {
          fetch: rotatingFetch,
          now: () => now,
          refreshOnMismatch: true,
        }),
      ).toEqual({ status: 'ok', authorizeUrl: rotatedUrl });
      expect(rotatingFetch).toHaveBeenCalledTimes(2);

      // After 5m TTL: cache lookup returns null
      expect(getCachedOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN, now + 5 * 60_000)).toBeNull();
    });
  });

  describe('URL matchers', () => {
    it('matches exact origin, pathname, and single exact redirect_uri', () => {
      const valid = makeAuthorizeRequestUrl();
      expect(isMatchingOauthAuthorizeUrl(valid, IDP_AUTHORIZE_URL, APP_ORIGIN)).toBe(true);

      // Wrong origin
      expect(
        isMatchingOauthAuthorizeUrl(
          makeAuthorizeRequestUrl({ base: 'https://evil.example/auth/v1/oauth/authorize' }),
          IDP_AUTHORIZE_URL,
          APP_ORIGIN,
        ),
      ).toBe(false);

      // Wrong path
      expect(
        isMatchingOauthAuthorizeUrl(
          makeAuthorizeRequestUrl({ base: 'https://auth.ludy.vn/auth/v1/other' }),
          IDP_AUTHORIZE_URL,
          APP_ORIGIN,
        ),
      ).toBe(false);

      // Wrong redirect_uri
      expect(
        isMatchingOauthAuthorizeUrl(
          makeAuthorizeRequestUrl({ redirectUri: 'https://evil.example/oauth-login/callback' }),
          IDP_AUTHORIZE_URL,
          APP_ORIGIN,
        ),
      ).toBe(false);

      // Duplicate redirect_uri (HPP)
      const hppUrl = `${valid}&redirect_uri=${encodeURIComponent('https://evil.example/oauth-login/callback')}`;
      expect(isMatchingOauthAuthorizeUrl(hppUrl, IDP_AUTHORIZE_URL, APP_ORIGIN)).toBe(false);

      // Credentials, non-https, missing cache
      expect(
        isMatchingOauthAuthorizeUrl(
          makeAuthorizeRequestUrl({ base: 'https://user:pass@auth.ludy.vn/auth/v1/oauth/authorize' }),
          IDP_AUTHORIZE_URL,
          APP_ORIGIN,
        ),
      ).toBe(false);
      expect(isMatchingOauthAuthorizeUrl(valid, null, APP_ORIGIN)).toBe(false);
      expect(isMatchingOauthAuthorizeUrl(`http://auth.ludy.vn/auth/v1/oauth/authorize?redirect_uri=${encodeURIComponent(`${APP_ORIGIN}${OAUTH_CALLBACK_PATH}`)}`, IDP_AUTHORIZE_URL, APP_ORIGIN)).toBe(false);
    });

    it('validates allowed OAuth navigation URLs and callback URLs', () => {
      expect(isAllowedOauthNavigationUrl('https://accounts.google.com/o/oauth2/v2/auth', APP_ORIGIN)).toBe(true);
      expect(isAllowedOauthNavigationUrl('http://localhost:54321/auth', APP_ORIGIN)).toBe(false);
      expect(isAllowedOauthNavigationUrl('http://localhost:54321/auth', 'http://localhost:3000')).toBe(true);
      expect(isAllowedOauthNavigationUrl('http://evil.example/auth', 'http://localhost:3000')).toBe(false);
      expect(isAllowedOauthNavigationUrl('https://user:pass@accounts.google.com/', APP_ORIGIN)).toBe(false);
      expect(isAllowedOauthNavigationUrl('javascript:alert(1)', APP_ORIGIN)).toBe(false);
      expect(isAllowedOauthNavigationUrl('file:///etc/passwd', APP_ORIGIN)).toBe(false);
      expect(isAllowedOauthNavigationUrl(`https://auth.ludy.vn/${'a'.repeat(4100)}`, APP_ORIGIN)).toBe(false);
      expect(isAllowedOauthNavigationUrl('https://auth.ludy.vn/\x00bad', APP_ORIGIN)).toBe(false);
      expect(isAllowedOauthNavigationUrl('https://auth.ludy.vn/\uD800', APP_ORIGIN)).toBe(false);

      expect(isOauthCallbackUrl(CALLBACK_URL, APP_ORIGIN)).toBe(true);
      expect(isOauthCallbackUrl(`${APP_ORIGIN}/login`, APP_ORIGIN)).toBe(false);
      expect(isOauthCallbackUrl(`https://evil.example${OAUTH_CALLBACK_PATH}?code=1`, APP_ORIGIN)).toBe(false);

      expect(isCandidateOauthAuthorizeUrl(makeAuthorizeRequestUrl(), APP_ORIGIN)).toBe(true);
      expect(isCandidateOauthAuthorizeUrl('https://google.com/', APP_ORIGIN)).toBe(false);
      expect(isCandidateOauthAuthorizeUrl(makeAuthorizeRequestUrl({ challenge: '' }), APP_ORIGIN)).toBe(false);
      expect(isCandidateOauthAuthorizeUrl(makeAuthorizeRequestUrl({ method: 'plain' }), APP_ORIGIN)).toBe(false);
      expect(
        isCandidateOauthAuthorizeUrl(makeAuthorizeRequestUrl({ redirectUri: 'https://evil.example/cb' }), APP_ORIGIN),
      ).toBe(false);
    });
  });

  describe('openOauthWindow security & lifecycle', () => {
    it('creates a zero-preload, sandboxed window in persist:ludy-auth with stripped Electron UA', async () => {
      const parent = mockState.createMockWindow() as unknown as BrowserWindow;
      const onCallback = vi.fn();
      const onCancel = vi.fn();
      const authorizeUrl = makeAuthorizeRequestUrl();

      const oauthWin = openOauthWindow({
        parent,
        authorizeUrl,
        allowedOrigin: APP_ORIGIN,
        onCallback,
        onCancel,
      }) as unknown as MockWindow;

      expect(BrowserWindow).toHaveBeenCalledTimes(1);
      const opts = oauthWin.options as MockWindowOptions;
      expect(opts.parent).toBe(parent);
      expect(opts.webPreferences).toEqual({
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webviewTag: false,
        partition: OAUTH_PARTITION,
      });
      expect('preload' in (opts.webPreferences ?? {})).toBe(false);

      expect(oauthWin.webContents.setUserAgent).toHaveBeenCalledTimes(1);
      const updatedUa = oauthWin.webContents.setUserAgent.mock.calls[0]?.[0] as string;
      expect(updatedUa).not.toMatch(/Electron\//);
      expect(updatedUa).toContain('Safari/537.36');

      // Isolated persist:ludy-auth session denies all permissions by default
      expect(oauthWin.webContents.session.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
      expect(oauthWin.webContents.session.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
      expect(oauthWin.webContents.session.setDevicePermissionHandler).toHaveBeenCalledTimes(1);
      expect(oauthWin.webContents.session.checkPermission()).toBe(false);
      expect(oauthWin.webContents.session.requestPermission('media')).toBe(false);
      expect(oauthWin.webContents.session.requestPermission('geolocation')).toBe(false);
      expect(oauthWin.webContents.session.checkDevicePermission()).toBe(false);

      // Clears prior IdP cookies/storage before loading authorizeUrl
      expect(oauthWin.webContents.session.clearStorageData).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        expect(oauthWin.loadURL).toHaveBeenCalledWith(authorizeUrl);
      });
      const clearOrder = oauthWin.webContents.session.clearStorageData.mock.invocationCallOrder[0] ?? 0;
      const loadOrder = oauthWin.loadURL.mock.invocationCallOrder[0] ?? 0;
      expect(clearOrder).toBeLessThan(loadOrder);

      expect(isActiveOauthWindowContents(oauthWin.webContents as unknown as WebContents)).toBe(true);

      // Webview attachment blocked
      const preventWebview = vi.fn();
      oauthWin.webContents.emit('will-attach-webview', { preventDefault: preventWebview });
      expect(preventWebview).toHaveBeenCalledTimes(1);

      // Popups denied
      expect(oauthWin.webContents.invokeWindowOpen({ url: 'https://accounts.google.com/' })).toEqual({
        action: 'deny',
      });

      // Disallowed protocol/credentials blocked on will-redirect and will-navigate
      for (const badUrl of ['http://evil.example/', 'javascript:alert(1)', 'https://user:pass@evil.example/']) {
        const p1 = vi.fn();
        oauthWin.webContents.emit('will-redirect', { preventDefault: p1 }, badUrl);
        expect(p1, `will-redirect should block ${badUrl}`).toHaveBeenCalledTimes(1);

        const p2 = vi.fn();
        oauthWin.webContents.emit('will-navigate', { preventDefault: p2 }, badUrl);
        expect(p2, `will-navigate should block ${badUrl}`).toHaveBeenCalledTimes(1);
      }

      // Allowed external IdP HTTPS navigation passes through
      const allowIdp = vi.fn();
      oauthWin.webContents.emit('will-redirect', { preventDefault: allowIdp }, 'https://accounts.google.com/signin');
      expect(allowIdp).not.toHaveBeenCalled();

      expect(onCallback).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();
    });

    it('intercepts callback on will-redirect and will-navigate, closes window, and skips onCancel', () => {
      const parent = mockState.createMockWindow() as unknown as BrowserWindow;

      // 1. will-redirect
      const onCallback1 = vi.fn();
      const onCancel1 = vi.fn();
      const win1 = openOauthWindow({
        parent,
        authorizeUrl: makeAuthorizeRequestUrl(),
        allowedOrigin: APP_ORIGIN,
        onCallback: onCallback1,
        onCancel: onCancel1,
      }) as unknown as MockWindow;

      const prevent1 = vi.fn();
      win1.webContents.emit('will-redirect', { preventDefault: prevent1 }, CALLBACK_URL);
      expect(prevent1).toHaveBeenCalledTimes(1);
      expect(win1.destroy).toHaveBeenCalledTimes(1);
      expect(onCallback1).toHaveBeenCalledTimes(1);
      expect(onCallback1).toHaveBeenCalledWith(CALLBACK_URL);
      expect(onCancel1).not.toHaveBeenCalled();
      expect(isActiveOauthWindowContents(win1.webContents as unknown as WebContents)).toBe(false);

      // 2. will-navigate
      const onCallback2 = vi.fn();
      const onCancel2 = vi.fn();
      const win2 = openOauthWindow({
        parent,
        authorizeUrl: makeAuthorizeRequestUrl(),
        allowedOrigin: APP_ORIGIN,
        onCallback: onCallback2,
        onCancel: onCancel2,
      }) as unknown as MockWindow;

      const prevent2 = vi.fn();
      win2.webContents.emit('will-navigate', { preventDefault: prevent2 }, CALLBACK_URL);
      expect(prevent2).toHaveBeenCalledTimes(1);
      expect(win2.destroy).toHaveBeenCalledTimes(1);
      expect(onCallback2).toHaveBeenCalledWith(CALLBACK_URL);
      expect(onCancel2).not.toHaveBeenCalled();

      // 3. subframe redirect to callback path is blocked without closing window or completing OAuth
      const onCallback3 = vi.fn();
      const onCancel3 = vi.fn();
      const win3 = openOauthWindow({
        parent,
        authorizeUrl: makeAuthorizeRequestUrl(),
        allowedOrigin: APP_ORIGIN,
        onCallback: onCallback3,
        onCancel: onCancel3,
      }) as unknown as MockWindow;

      const preventSubframe = vi.fn();
      win3.webContents.emit('will-redirect', { preventDefault: preventSubframe }, CALLBACK_URL, false, false);
      expect(preventSubframe).toHaveBeenCalledTimes(1);
      expect(win3.destroy).not.toHaveBeenCalled();
      expect(onCallback3).not.toHaveBeenCalled();
      expect(onCancel3).not.toHaveBeenCalled();
      expect(isActiveOauthWindowContents(win3.webContents as unknown as WebContents)).toBe(true);
    });

    it('ignores ERR_ABORTED (-3) on loadURL while cancelling on real load failures', async () => {
      const parent = mockState.createMockWindow() as unknown as BrowserWindow;

      // ERR_ABORTED (-3) must keep window open
      const onCancelAbort = vi.fn();
      mockState.mockBrowserWindow.mockImplementationOnce(function (options?: MockWindowOptions) {
        const win = mockState.createMockWindow(options);
        mockState.createdWindows.push(win);
        win.loadURL.mockRejectedValueOnce(Object.assign(new Error('ERR_ABORTED'), { code: 'ERR_ABORTED', errno: -3 }));
        return win;
      });
      const abortedWin = openOauthWindow({
        parent,
        authorizeUrl: makeAuthorizeRequestUrl(),
        allowedOrigin: APP_ORIGIN,
        onCallback: vi.fn(),
        onCancel: onCancelAbort,
      }) as unknown as MockWindow;
      await vi.waitFor(() => {
        expect(abortedWin.loadURL).toHaveBeenCalledTimes(1);
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(abortedWin.destroy).not.toHaveBeenCalled();
      expect(onCancelAbort).not.toHaveBeenCalled();
      expect(isActiveOauthWindowContents(abortedWin.webContents as unknown as WebContents)).toBe(true);

      // Failure to clear session storage fails closed (does not load authorizeUrl)
      const onCancelClearFail = vi.fn();
      mockState.mockBrowserWindow.mockImplementationOnce(function (options?: MockWindowOptions) {
        const win = mockState.createMockWindow(options);
        mockState.createdWindows.push(win);
        win.webContents.session.clearStorageData.mockRejectedValueOnce(new Error('storage clear failed'));
        return win;
      });
      const clearFailedWin = openOauthWindow({
        parent,
        authorizeUrl: makeAuthorizeRequestUrl(),
        allowedOrigin: APP_ORIGIN,
        onCallback: vi.fn(),
        onCancel: onCancelClearFail,
      }) as unknown as MockWindow;
      await vi.waitFor(() => {
        expect(onCancelClearFail).toHaveBeenCalledTimes(1);
      });
      expect(clearFailedWin.loadURL).not.toHaveBeenCalled();
      expect(clearFailedWin.destroy).toHaveBeenCalledTimes(1);

      // Real load failure closes window and invokes onCancel once
      const onCancelFail = vi.fn();
      mockState.mockBrowserWindow.mockImplementationOnce(function (options?: MockWindowOptions) {
        const win = mockState.createMockWindow(options);
        mockState.createdWindows.push(win);
        win.loadURL.mockRejectedValueOnce(Object.assign(new Error('ERR_NAME_NOT_RESOLVED'), { code: 'ERR_NAME_NOT_RESOLVED', errno: -105 }));
        return win;
      });
      const failedWin = openOauthWindow({
        parent,
        authorizeUrl: makeAuthorizeRequestUrl(),
        allowedOrigin: APP_ORIGIN,
        onCallback: vi.fn(),
        onCancel: onCancelFail,
      }) as unknown as MockWindow;
      await vi.waitFor(() => {
        expect(onCancelFail).toHaveBeenCalledTimes(1);
      });
      expect(failedWin.destroy).toHaveBeenCalledTimes(1);
    });

    it('invokes onCancel on manual close and suppresses onCancel when closed programmatically or replaced', () => {
      const parent = mockState.createMockWindow() as unknown as BrowserWindow;

      // Manual close -> onCancel called once
      const onCancelManual = vi.fn();
      const win1 = openOauthWindow({
        parent,
        authorizeUrl: makeAuthorizeRequestUrl(),
        allowedOrigin: APP_ORIGIN,
        onCallback: vi.fn(),
        onCancel: onCancelManual,
      }) as unknown as MockWindow;

      win1.close();
      expect(onCancelManual).toHaveBeenCalledTimes(1);

      // Replacing previous window closes it silently
      const onCancelReplaced = vi.fn();
      const win2 = openOauthWindow({
        parent,
        authorizeUrl: makeAuthorizeRequestUrl(),
        allowedOrigin: APP_ORIGIN,
        onCallback: vi.fn(),
        onCancel: onCancelReplaced,
      }) as unknown as MockWindow;

      const onCancelActive = vi.fn();
      const win3 = openOauthWindow({
        parent,
        authorizeUrl: makeAuthorizeRequestUrl(),
        allowedOrigin: APP_ORIGIN,
        onCallback: vi.fn(),
        onCancel: onCancelActive,
      }) as unknown as MockWindow;

      expect(win2.destroy).toHaveBeenCalledTimes(1);
      expect(onCancelReplaced).not.toHaveBeenCalled();

      // Explicit closeOauthWindow closes silently
      closeOauthWindow();
      expect(win3.destroy).toHaveBeenCalledTimes(1);
      expect(onCancelActive).not.toHaveBeenCalled();
      expect(isActiveOauthWindowContents(win3.webContents as unknown as WebContents)).toBe(false);
    });

    it('rejects invalid authorizeUrl before creating BrowserWindow', () => {
      const parent = mockState.createMockWindow() as unknown as BrowserWindow;
      expect(() =>
        openOauthWindow({
          parent,
          authorizeUrl: 'http://evil.example/oauth/authorize',
          allowedOrigin: APP_ORIGIN,
          onCallback: vi.fn(),
          onCancel: vi.fn(),
        }),
      ).toThrow();
      expect(BrowserWindow).not.toHaveBeenCalled();
    });
  });

  describe('workspace-window integration', () => {
    const config: DesktopConfig = {
      ludyUrl: APP_ORIGIN,
      ludyApiUrl: API_ORIGIN,
      updateUrl: null,
      problems: [],
    };

    it('opens OAuth window for matching authorizeUrl, forwards callback to workspaceWindow, and resets /login on cancel', async () => {
      globalThis.fetch = vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            signIn: 'oauth',
            oauthSignIn: { authorizeUrl: IDP_AUTHORIZE_URL },
          }),
        ),
      ) as unknown as typeof globalThis.fetch;

      await ensureWorkspaceWindow(config);
      await vi.waitFor(() => {
        expect(getCachedOauthAuthorizeUrl(API_ORIGIN, APP_ORIGIN)).toBe(IDP_AUTHORIZE_URL);
      });
      const workspaceWin = getWorkspaceWindow() as unknown as MockWindow;
      workspaceWin.loadURL.mockClear();
      workspaceWin.show.mockClear();
      workspaceWin.focus.mockClear();

      const authorizeUrl = makeAuthorizeRequestUrl();
      const preventNav = vi.fn();
      workspaceWin.webContents.emit('will-navigate', { preventDefault: preventNav }, authorizeUrl);

      expect(preventNav).toHaveBeenCalledTimes(1);
      expect(shell.openExternal).not.toHaveBeenCalled();
      expect(mockState.createdWindows).toHaveLength(2);
      const oauthWin = mockState.createdWindows[1]!;
      expect(oauthWin.options?.webPreferences?.partition).toBe(OAUTH_PARTITION);
      expect('preload' in (oauthWin.options?.webPreferences ?? {})).toBe(false);

      // Callback loads inside workspaceWindow with focus
      const preventCallback = vi.fn();
      oauthWin.webContents.emit('will-redirect', { preventDefault: preventCallback }, CALLBACK_URL);
      expect(preventCallback).toHaveBeenCalledTimes(1);
      expect(workspaceWin.show).toHaveBeenCalledTimes(1);
      expect(workspaceWin.focus).toHaveBeenCalledTimes(1);
      expect(workspaceWin.loadURL).toHaveBeenCalledWith(CALLBACK_URL);

      // Second attempt canceled by user reloads /login
      workspaceWin.loadURL.mockClear();
      workspaceWin.webContents.emit('will-navigate', { preventDefault: vi.fn() }, authorizeUrl);
      const oauthWin2 = mockState.createdWindows[2]!;
      oauthWin2.close();
      expect(workspaceWin.loadURL).toHaveBeenCalledWith(`${APP_ORIGIN}/login`);
    });

    it('keeps non-OAuth external HTTPS links opening synchronously via shell.openExternal', async () => {
      globalThis.fetch = vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            signIn: 'oauth',
            oauthSignIn: { authorizeUrl: IDP_AUTHORIZE_URL },
          }),
        ),
      ) as unknown as typeof globalThis.fetch;

      await ensureWorkspaceWindow(config);
      const workspaceWin = getWorkspaceWindow() as unknown as MockWindow;

      const preventNav = vi.fn();
      workspaceWin.webContents.emit('will-navigate', { preventDefault: preventNav }, 'https://google.com/docs');
      expect(preventNav).toHaveBeenCalledTimes(1);
      expect(shell.openExternal).toHaveBeenCalledWith('https://google.com/docs');
      expect(mockState.createdWindows).toHaveLength(1);
    });

    it('handles cold-cache candidate OAuth URL by prefetching and opening OAuth window or falling back to openExternal', async () => {
      let resolveFetch!: (res: Response) => void;
      globalThis.fetch = vi.fn(() => new Promise<Response>((res) => (resolveFetch = res))) as unknown as typeof globalThis.fetch;

      await ensureWorkspaceWindow(config);
      const workspaceWin = getWorkspaceWindow() as unknown as MockWindow;

      const authorizeUrl = makeAuthorizeRequestUrl();
      const preventNav = vi.fn();
      workspaceWin.webContents.emit('will-navigate', { preventDefault: preventNav }, authorizeUrl);
      expect(preventNav).toHaveBeenCalledTimes(1);
      expect(shell.openExternal).not.toHaveBeenCalled();

      resolveFetch(
        jsonResponse({
          signIn: 'oauth',
          oauthSignIn: { authorizeUrl: IDP_AUTHORIZE_URL },
        }),
      );
      await vi.waitFor(() => {
        expect(mockState.createdWindows).toHaveLength(2);
      });
      expect(shell.openExternal).not.toHaveBeenCalled();

      // Mismatched candidate URL with wrong IdP origin falls back to openExternal
      __resetOauthWindowStateForTest();
      globalThis.fetch = vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            signIn: 'oauth',
            oauthSignIn: { authorizeUrl: IDP_AUTHORIZE_URL },
          }),
        ),
      ) as unknown as typeof globalThis.fetch;

      const wrongIdpUrl = makeAuthorizeRequestUrl({ base: 'https://other-idp.example/oauth/authorize' });
      workspaceWin.webContents.emit('will-navigate', { preventDefault: vi.fn() }, wrongIdpUrl);
      await vi.waitFor(() => {
        expect(shell.openExternal).toHaveBeenCalledWith(wrongIdpUrl);
      });
      expect(mockState.createdWindows).toHaveLength(2);

      // Config fetch failure on candidate URL must NOT open Chrome; reloads /login instead
      __resetOauthWindowStateForTest();
      vi.mocked(shell.openExternal).mockClear();
      workspaceWin.loadURL.mockClear();
      globalThis.fetch = vi.fn(() => Promise.reject(new Error('network error'))) as unknown as typeof globalThis.fetch;

      workspaceWin.webContents.emit('will-navigate', { preventDefault: vi.fn() }, authorizeUrl);
      await vi.waitFor(() => {
        expect(workspaceWin.loadURL).toHaveBeenCalledWith(`${APP_ORIGIN}/login`);
      });
      expect(shell.openExternal).not.toHaveBeenCalled();

      // Stale cached 'disabled' config refreshes on candidate URL after 10s instead of bouncing to Chrome
      __resetOauthWindowStateForTest();
      vi.mocked(shell.openExternal).mockClear();
      workspaceWin.loadURL.mockClear();
      const baseNow = Date.now() - 15_000;
      await fetchOauthAuthorizeConfig(API_ORIGIN, APP_ORIGIN, {
        fetch: vi.fn(() => Promise.resolve(jsonResponse({ signIn: 'password', oauthSignIn: null }))),
        now: () => baseNow,
      });
      globalThis.fetch = vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            signIn: 'oauth',
            oauthSignIn: { authorizeUrl: IDP_AUTHORIZE_URL },
          }),
        ),
      ) as unknown as typeof globalThis.fetch;

      workspaceWin.webContents.emit('will-navigate', { preventDefault: vi.fn() }, authorizeUrl);
      await vi.waitFor(() => {
        expect(mockState.createdWindows).toHaveLength(3);
      });
      expect(shell.openExternal).not.toHaveBeenCalled();
    });
  });
});
