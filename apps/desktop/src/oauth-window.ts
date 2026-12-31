// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated zero-preload, sandboxed OAuth window for Desktop AUTH_SIGN_IN=oauth flows (#14141).
// Keeps workspaceWindow locked to config.ludyUrl while preserving PKCE sessionStorage across the redirect.
import { BrowserWindow, type WebContents } from 'electron';
import { isLoopbackHost } from './config.ts';

export const OAUTH_PARTITION = 'persist:ludy-auth';
export const OAUTH_CALLBACK_PATH = '/oauth-login/callback';
const OAUTH_CONFIG_TIMEOUT_MS = 5000;
const OAUTH_CONFIG_CACHE_TTL_MS = 5 * 60_000;
const OAUTH_CONFIG_FAILURE_COOLDOWN_MS = 10_000;
const OAUTH_CANDIDATE_RETRY_COOLDOWN_MS = 2000;
const MAX_OAUTH_URL_LENGTH = 4096;
const MAX_CONFIG_RESPONSE_BYTES = 65_536;

// Matches workspace-window.ts URL hygiene: reject control, format, line/paragraph separators,
// default-ignorable code points, Braille blank U+2800, and unpaired UTF-16 surrogates.
const UNSAFE_URL_CHAR_RE = /[\p{Cc}\p{Cf}\u2028\u2029\p{DI}\u2800]/u;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface OpenOauthWindowOptions {
  parent: BrowserWindow;
  authorizeUrl: string;
  allowedOrigin: string;
  onCallback: (callbackUrl: string) => void;
  onCancel: () => void;
}

export type OauthFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PrefetchOauthOptions {
  fetch?: OauthFetchLike;
  now?: () => number;
  force?: boolean;
  bypassCooldown?: boolean;
  refreshOnMismatch?: boolean;
}

export type OauthConfigFetchResult =
  | { readonly status: 'ok'; readonly authorizeUrl: string }
  | { readonly status: 'disabled' }
  | { readonly status: 'error' };

let cachedKey: string | null = null;
let cachedAuthorizeUrl: string | null = null;
let cachedAt = 0;
let cachedDisabled = false;
let inFlightGen = 0;
let inFlightKey: string | null = null;
let inFlightPromise: Promise<OauthConfigFetchResult> | null = null;
let lastFailedKey: string | null = null;
let lastFailedAt = 0;
let prefetchSeq = 0;

let activeOauthWindow: BrowserWindow | null = null;
let activeOauthContents: WebContents | null = null;
let closeActiveOauthWindow: (() => void) | null = null;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseSafeUrl(rawUrl: unknown): URL | null {
  if (typeof rawUrl !== 'string') return null;
  if (rawUrl.length === 0 || rawUrl.length > MAX_OAUTH_URL_LENGTH) return null;
  if (UNSAFE_URL_CHAR_RE.test(rawUrl) || LONE_SURROGATE_RE.test(rawUrl)) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.href.length > MAX_OAUTH_URL_LENGTH) return null;
  if (UNSAFE_URL_CHAR_RE.test(parsed.href) || LONE_SURROGATE_RE.test(parsed.href)) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.origin === 'null') return null;
  return parsed;
}

function isAllowedLoopbackOrigin(allowedOrigin: string | null): boolean {
  if (allowedOrigin === null) return false;
  const parsed = parseSafeUrl(allowedOrigin);
  return parsed !== null && isLoopbackHost(parsed.hostname);
}

function isSafeOauthProtocol(parsed: URL, allowedOrigin: string | null): boolean {
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') {
    return isAllowedLoopbackOrigin(allowedOrigin) && isLoopbackHost(parsed.hostname);
  }
  return false;
}

function normalizeCacheKey(apiOrigin: string | null, allowedOrigin: string): { key: string; apiOrigin: string; allowedOrigin: string } | null {
  if (!apiOrigin) return null;
  const allowedParsed = parseSafeUrl(allowedOrigin);
  if (!allowedParsed || !isSafeOauthProtocol(allowedParsed, allowedOrigin)) return null;
  const apiParsed = parseSafeUrl(apiOrigin);
  if (!apiParsed || !isSafeOauthProtocol(apiParsed, allowedParsed.origin)) return null;
  if (apiParsed.pathname !== '/' || apiParsed.search !== '' || apiParsed.hash !== '') return null;
  return {
    key: `${apiParsed.origin}|${allowedParsed.origin}`,
    apiOrigin: apiParsed.origin,
    allowedOrigin: allowedParsed.origin,
  };
}

type ExtractedOauthConfig =
  | { readonly status: 'ok'; readonly authorizeUrl: string }
  | { readonly status: 'disabled' }
  | { readonly status: 'error' };

function extractOauthConfigFromPayload(payload: unknown, allowedOrigin: string): ExtractedOauthConfig {
  if (!isPlainRecord(payload)) return { status: 'error' };
  if (payload['signIn'] !== 'oauth') return { status: 'disabled' };
  const oauthSignIn = payload['oauthSignIn'];
  if (!isPlainRecord(oauthSignIn)) return { status: 'error' };
  const rawAuthorizeUrl = oauthSignIn['authorizeUrl'];
  const authorizeParsed = parseSafeUrl(rawAuthorizeUrl);
  if (!authorizeParsed || !isSafeOauthProtocol(authorizeParsed, allowedOrigin)) return { status: 'error' };
  return { status: 'ok', authorizeUrl: `${authorizeParsed.origin}${authorizeParsed.pathname}` };
}

function isCacheFresh(now: number): boolean {
  return now >= cachedAt && now - cachedAt < OAUTH_CONFIG_CACHE_TTL_MS;
}

export function getCachedOauthAuthorizeUrl(apiOrigin: string | null, allowedOrigin: string, now = Date.now()): string | null {
  const normalized = normalizeCacheKey(apiOrigin, allowedOrigin);
  if (!normalized) return null;
  if (cachedKey !== normalized.key || cachedDisabled || cachedAuthorizeUrl === null) return null;
  return isCacheFresh(now) ? cachedAuthorizeUrl : null;
}

async function readBoundedResponseJson(response: Response): Promise<{ ok: true; payload: unknown } | { ok: false }> {
  const contentLengthHeader = response.headers?.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_CONFIG_RESPONSE_BYTES) {
      return { ok: false };
    }
  }
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_CONFIG_RESPONSE_BYTES) {
            void reader.cancel().catch(() => undefined);
            return { ok: false };
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(merged);
    return { ok: true, payload: JSON.parse(text) };
  }
  if (typeof response.text === 'function') {
    const rawText = await response.text();
    if (Buffer.byteLength(rawText, 'utf8') > MAX_CONFIG_RESPONSE_BYTES) {
      return { ok: false };
    }
    return { ok: true, payload: JSON.parse(rawText) };
  }
  return { ok: true, payload: await response.json() };
}

export function isAllowedOauthNavigationUrl(rawUrl: unknown, allowedOrigin: string | null): boolean {
  const parsed = parseSafeUrl(rawUrl);
  if (!parsed) return false;
  return isSafeOauthProtocol(parsed, allowedOrigin);
}

export function isOauthCallbackUrl(rawUrl: unknown, allowedOrigin: string): boolean {
  const parsed = parseSafeUrl(rawUrl);
  const allowed = parseSafeUrl(allowedOrigin);
  if (!parsed || !allowed) return false;
  if (!isSafeOauthProtocol(parsed, allowedOrigin)) return false;
  return parsed.origin === allowed.origin && parsed.pathname === OAUTH_CALLBACK_PATH;
}

export function isMatchingOauthAuthorizeUrl(
  rawUrl: unknown,
  trustedAuthorizeUrl: string | null,
  allowedOrigin: string,
): boolean {
  if (!trustedAuthorizeUrl) return false;
  const target = parseSafeUrl(rawUrl);
  const trusted = parseSafeUrl(trustedAuthorizeUrl);
  const allowed = parseSafeUrl(allowedOrigin);
  if (!target || !trusted || !allowed) return false;
  if (!isSafeOauthProtocol(target, allowed.origin)) return false;
  if (!isSafeOauthProtocol(trusted, allowed.origin)) return false;
  if (target.origin !== trusted.origin || target.pathname !== trusted.pathname) return false;
  const expectedRedirectUri = `${allowed.origin}${OAUTH_CALLBACK_PATH}`;
  const redirectUris = target.searchParams.getAll('redirect_uri');
  return redirectUris.length === 1 && redirectUris[0] === expectedRedirectUri;
}

export function isCandidateOauthAuthorizeUrl(rawUrl: unknown, allowedOrigin: string): boolean {
  const target = parseSafeUrl(rawUrl);
  const allowed = parseSafeUrl(allowedOrigin);
  if (!target || !allowed) return false;
  if (!isSafeOauthProtocol(target, allowed.origin)) return false;
  if (target.origin === allowed.origin) return false;
  const expectedRedirectUri = `${allowed.origin}${OAUTH_CALLBACK_PATH}`;
  const redirectUris = target.searchParams.getAll('redirect_uri');
  if (redirectUris.length !== 1 || redirectUris[0] !== expectedRedirectUri) return false;
  const challenge = target.searchParams.get('code_challenge');
  const method = target.searchParams.get('code_challenge_method');
  return typeof challenge === 'string' && challenge.length > 0 && method === 'S256';
}

export function fetchOauthAuthorizeConfig(
  apiOrigin: string,
  allowedOrigin: string,
  options?: PrefetchOauthOptions,
): Promise<OauthConfigFetchResult> {
  const normalized = normalizeCacheKey(apiOrigin, allowedOrigin);
  if (!normalized) return Promise.resolve({ status: 'error' });

  const { key, apiOrigin: safeApiOrigin, allowedOrigin: safeAllowedOrigin } = normalized;
  const nowFn = options?.now ?? Date.now;
  const now = nowFn();

  const mismatchRefreshEligible =
    options?.refreshOnMismatch === true && now >= cachedAt && now - cachedAt >= OAUTH_CONFIG_FAILURE_COOLDOWN_MS;
  if (!options?.force && !mismatchRefreshEligible && cachedKey === key && isCacheFresh(now)) {
    if (cachedDisabled) return Promise.resolve({ status: 'disabled' });
    if (cachedAuthorizeUrl !== null) return Promise.resolve({ status: 'ok', authorizeUrl: cachedAuthorizeUrl });
  }
  if (inFlightPromise !== null && inFlightKey === key) {
    return inFlightPromise;
  }

  const cooldownMs = options?.bypassCooldown ? OAUTH_CANDIDATE_RETRY_COOLDOWN_MS : OAUTH_CONFIG_FAILURE_COOLDOWN_MS;
  if (!options?.force && lastFailedKey === key && now >= lastFailedAt && now - lastFailedAt < cooldownMs) {
    return Promise.resolve({ status: 'error' });
  }

  const fetchFn = options?.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return Promise.resolve({ status: 'error' });
  }

  // Assign a monotonic generation before invoking the async task so synchronous throws never hit a TDZ.
  const myGen = ++prefetchSeq;
  const recordFailure = (): OauthConfigFetchResult => {
    if (inFlightGen === myGen) {
      lastFailedKey = key;
      lastFailedAt = nowFn();
    }
    return { status: 'error' };
  };

  inFlightGen = myGen;
  inFlightKey = key;

  const task: Promise<OauthConfigFetchResult> = (async (): Promise<OauthConfigFetchResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, OAUTH_CONFIG_TIMEOUT_MS);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    try {
      const response = await fetchFn(`${safeApiOrigin}/api/config`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      if (!response || !response.ok || response.redirected === true) {
        return recordFailure();
      }
      const contentType = response.headers?.get('content-type');
      if (contentType && !contentType.toLowerCase().includes('application/json')) {
        return recordFailure();
      }
      const bodyResult = await readBoundedResponseJson(response);
      if (!bodyResult.ok) {
        return recordFailure();
      }
      const extracted = extractOauthConfigFromPayload(bodyResult.payload, safeAllowedOrigin);
      if (extracted.status === 'error') {
        return recordFailure();
      }
      if (inFlightGen === myGen) {
        cachedKey = key;
        cachedAt = nowFn();
        cachedDisabled = extracted.status === 'disabled';
        cachedAuthorizeUrl = extracted.status === 'ok' ? extracted.authorizeUrl : null;
        lastFailedKey = null;
        lastFailedAt = 0;
      }
      return extracted;
    } catch {
      return recordFailure();
    } finally {
      clearTimeout(timer);
      if (inFlightGen === myGen) {
        inFlightPromise = null;
        inFlightKey = null;
      }
    }
  })();

  inFlightPromise = task;
  return task;
}

export function prefetchOauthAuthorizeUrl(
  apiOrigin: string,
  allowedOrigin: string,
  options?: PrefetchOauthOptions,
): Promise<string | null> {
  return fetchOauthAuthorizeConfig(apiOrigin, allowedOrigin, options).then((result) =>
    result.status === 'ok' ? result.authorizeUrl : null,
  );
}

export function isActiveOauthWindowContents(contents: WebContents): boolean {
  if (activeOauthWindow === null || activeOauthContents === null) return false;
  try {
    if (activeOauthWindow.isDestroyed()) return false;
  } catch {
    return false;
  }
  return contents === activeOauthContents;
}

function disposeOauthWindow(win: BrowserWindow): void {
  try {
    if (win.isDestroyed()) return;
  } catch {
    return;
  }
  try {
    // Use destroy() for programmatic dismissal so a page's beforeunload handler cannot strand the window.
    if (typeof (win as { destroy?: () => void }).destroy === 'function') {
      win.destroy();
    } else {
      win.close();
    }
  } catch {
    try {
      if (!win.isDestroyed()) win.close();
    } catch {
      // Ignore close errors during teardown.
    }
  }
}

function isAbortLoadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; errno?: unknown };
  return record.code === 'ERR_ABORTED' || record.errno === -3;
}

function lockDownOauthSession(win: BrowserWindow): void {
  const oauthSession = (win.webContents as {
    session?: {
      setPermissionCheckHandler?: (handler: () => boolean) => void;
      setPermissionRequestHandler?: (handler: (_wc: unknown, _permission: unknown, callback: (allowed: boolean) => void) => void) => void;
      setDevicePermissionHandler?: (handler: () => boolean) => void;
    };
  }).session;
  if (!oauthSession) return;
  // Electron approves permissions when a partition session has no handler; deny all requests by default.
  if (typeof oauthSession.setPermissionCheckHandler === 'function') {
    oauthSession.setPermissionCheckHandler(() => false);
  }
  if (typeof oauthSession.setPermissionRequestHandler === 'function') {
    oauthSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
  }
  if (typeof oauthSession.setDevicePermissionHandler === 'function') {
    oauthSession.setDevicePermissionHandler(() => false);
  }
}

export function closeOauthWindow(): void {
  const close = closeActiveOauthWindow;
  closeActiveOauthWindow = null;
  if (close) {
    close();
    return;
  }
  const win = activeOauthWindow;
  activeOauthWindow = null;
  activeOauthContents = null;
  if (!win) return;
  disposeOauthWindow(win);
}

export function openOauthWindow(options: OpenOauthWindowOptions): BrowserWindow {
  const parsedAuthorize = parseSafeUrl(options.authorizeUrl);
  const parsedAllowed = parseSafeUrl(options.allowedOrigin);
  if (!parsedAuthorize || !parsedAllowed || !isSafeOauthProtocol(parsedAuthorize, parsedAllowed.origin)) {
    throw new Error('OAuth authorize URL is not allowed');
  }

  closeOauthWindow();

  let settled = false;
  const oauthWin = new BrowserWindow({
    parent: options.parent,
    // Keep a visible close button on macOS (modal sheets hide traffic-light buttons).
    modal: process.platform !== 'darwin',
    width: 520,
    height: 700,
    minWidth: 420,
    minHeight: 560,
    resizable: true,
    minimizable: false,
    maximizable: false,
    autoHideMenuBar: true,
    title: 'Đăng nhập Ludy',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: false,
      partition: OAUTH_PARTITION,
    },
  });

  const clearIfActive = (): void => {
    if (activeOauthWindow === oauthWin) {
      activeOauthWindow = null;
      activeOauthContents = null;
      closeActiveOauthWindow = null;
    }
  };

  const closeSilently = (): void => {
    if (settled) return;
    settled = true;
    clearIfActive();
    disposeOauthWindow(oauthWin);
  };

  activeOauthWindow = oauthWin;
  activeOauthContents = oauthWin.webContents;
  closeActiveOauthWindow = closeSilently;

  lockDownOauthSession(oauthWin);

  if (typeof oauthWin.webContents.getUserAgent === 'function' && typeof oauthWin.webContents.setUserAgent === 'function') {
    const currentUa = oauthWin.webContents.getUserAgent();
    const cleanedUa = currentUa.replace(/\s*Electron\/\S+/g, '').replace(/\s{2,}/g, ' ').trim();
    if (cleanedUa.length > 0 && cleanedUa !== currentUa) {
      oauthWin.webContents.setUserAgent(cleanedUa);
    }
  }

  oauthWin.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  oauthWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const handleNavigation = (
    event: { preventDefault: () => void },
    rawUrl: string,
    isMainFrame?: boolean,
  ): void => {
    const parsed = parseSafeUrl(rawUrl);
    if (!parsed || !isSafeOauthProtocol(parsed, parsedAllowed.origin)) {
      event.preventDefault();
      return;
    }
    if (parsed.origin === parsedAllowed.origin && parsed.pathname === OAUTH_CALLBACK_PATH) {
      event.preventDefault();
      // Ignore subframe redirects/navigations targeting the callback path so an iframe cannot cancel login.
      if (isMainFrame === false) return;
      if (settled) return;
      settled = true;
      clearIfActive();
      disposeOauthWindow(oauthWin);
      options.onCallback(parsed.href);
    }
  };

  oauthWin.webContents.on('will-redirect', (event, rawUrl, _isInPlace, isMainFrame) => {
    handleNavigation(event, rawUrl, isMainFrame);
  });
  oauthWin.webContents.on('will-navigate', (event, rawUrl) => {
    handleNavigation(event, rawUrl, (event as { isMainFrame?: boolean }).isMainFrame);
  });

  oauthWin.on('closed', () => {
    clearIfActive();
    if (!settled) {
      settled = true;
      options.onCancel();
    }
  });

  const startLoad = async (): Promise<void> => {
    const oauthSession = (oauthWin.webContents as {
      session?: { clearStorageData?: () => Promise<void> };
    }).session;
    if (oauthSession && typeof oauthSession.clearStorageData === 'function') {
      try {
        // Clear any prior IdP cookies/storage before each sign-in so sign-out and account switching never reuse a previous user's session.
        await oauthSession.clearStorageData();
      } catch {
        if (settled || activeOauthWindow !== oauthWin) return;
        settled = true;
        clearIfActive();
        disposeOauthWindow(oauthWin);
        options.onCancel();
        return;
      }
    }
    if (settled || activeOauthWindow !== oauthWin) return;
    try {
      if (oauthWin.isDestroyed()) return;
    } catch {
      return;
    }
    try {
      await oauthWin.loadURL(parsedAuthorize.href);
    } catch (error: unknown) {
      // Electron rejects loadURL with ERR_ABORTED (-3) when a JS redirect or user navigation supersedes the first load.
      if (isAbortLoadError(error)) return;
      if (settled || activeOauthWindow !== oauthWin) return;
      settled = true;
      clearIfActive();
      disposeOauthWindow(oauthWin);
      options.onCancel();
    }
  };
  void startLoad();

  return oauthWin;
}

export function __resetOauthWindowStateForTest(): void {
  closeOauthWindow();
  cachedKey = null;
  cachedAuthorizeUrl = null;
  cachedAt = 0;
  cachedDisabled = false;
  inFlightGen = 0;
  inFlightKey = null;
  inFlightPromise = null;
  lastFailedKey = null;
  lastFailedAt = 0;
}
