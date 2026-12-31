// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated zero-preload, sandboxed OAuth window for Desktop AUTH_SIGN_IN=oauth flows (#14141).
// Keeps workspaceWindow locked to config.ludyUrl while preserving PKCE sessionStorage across the redirect.
import { BrowserWindow, type WebContents } from 'electron';
import { isLoopbackHost } from './config.ts';

export const OAUTH_PARTITION = 'persist:ludy-auth';
export const OAUTH_CALLBACK_PATH = '/oauth-login/callback';
const OAUTH_CONFIG_TIMEOUT_MS = 5000;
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
}

let cachedKey: string | null = null;
let cachedAuthorizeUrl: string | null = null;
let inFlightKey: string | null = null;
let inFlightPromise: Promise<string | null> | null = null;
let lastFailedKey: string | null = null;
let lastFailedAt = 0;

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

function extractAuthorizeUrlFromConfigPayload(payload: unknown, allowedOrigin: string): string | null {
  if (!isPlainRecord(payload)) return null;
  if (payload['signIn'] !== 'oauth') return null;
  const oauthSignIn = payload['oauthSignIn'];
  if (!isPlainRecord(oauthSignIn)) return null;
  const rawAuthorizeUrl = oauthSignIn['authorizeUrl'];
  const authorizeParsed = parseSafeUrl(rawAuthorizeUrl);
  if (!authorizeParsed || !isSafeOauthProtocol(authorizeParsed, allowedOrigin)) return null;
  return `${authorizeParsed.origin}${authorizeParsed.pathname}`;
}

export function getCachedOauthAuthorizeUrl(apiOrigin: string | null, allowedOrigin: string): string | null {
  const normalized = normalizeCacheKey(apiOrigin, allowedOrigin);
  if (!normalized) return null;
  return cachedKey === normalized.key ? cachedAuthorizeUrl : null;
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

export function prefetchOauthAuthorizeUrl(
  apiOrigin: string,
  allowedOrigin: string,
  options?: PrefetchOauthOptions,
): Promise<string | null> {
  const normalized = normalizeCacheKey(apiOrigin, allowedOrigin);
  if (!normalized) return Promise.resolve(null);

  const { key, apiOrigin: safeApiOrigin, allowedOrigin: safeAllowedOrigin } = normalized;
  if (!options?.force && cachedKey === key && cachedAuthorizeUrl !== null) {
    return Promise.resolve(cachedAuthorizeUrl);
  }
  if (inFlightPromise !== null && inFlightKey === key) {
    return inFlightPromise;
  }

  const nowFn = options?.now ?? Date.now;
  const now = nowFn();
  const cooldownMs = options?.bypassCooldown ? OAUTH_CANDIDATE_RETRY_COOLDOWN_MS : OAUTH_CONFIG_FAILURE_COOLDOWN_MS;
  if (!options?.force && lastFailedKey === key && now >= lastFailedAt && now - lastFailedAt < cooldownMs) {
    return Promise.resolve(null);
  }

  const fetchFn = options?.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return Promise.resolve(null);
  }

  const currentPromise: Promise<string | null> = (async () => {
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
        if (inFlightPromise === currentPromise) {
          lastFailedKey = key;
          lastFailedAt = nowFn();
        }
        return null;
      }
      const contentType = response.headers?.get('content-type');
      if (contentType && !contentType.toLowerCase().includes('application/json')) {
        if (inFlightPromise === currentPromise) {
          lastFailedKey = key;
          lastFailedAt = nowFn();
        }
        return null;
      }
      const contentLengthHeader = response.headers?.get('content-length');
      if (contentLengthHeader) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > MAX_CONFIG_RESPONSE_BYTES) {
          if (inFlightPromise === currentPromise) {
            lastFailedKey = key;
            lastFailedAt = nowFn();
          }
          return null;
        }
      }
      let payload: unknown;
      if (typeof response.text === 'function') {
        const rawText = await response.text();
        if (rawText.length > MAX_CONFIG_RESPONSE_BYTES) {
          if (inFlightPromise === currentPromise) {
            lastFailedKey = key;
            lastFailedAt = nowFn();
          }
          return null;
        }
        payload = JSON.parse(rawText);
      } else {
        payload = await response.json();
      }
      const authorizeUrl = extractAuthorizeUrlFromConfigPayload(payload, safeAllowedOrigin);
      if (authorizeUrl === null) {
        if (inFlightPromise === currentPromise) {
          lastFailedKey = key;
          lastFailedAt = nowFn();
        }
        return null;
      }
      if (inFlightPromise === currentPromise) {
        cachedKey = key;
        cachedAuthorizeUrl = authorizeUrl;
        lastFailedKey = null;
        lastFailedAt = 0;
      }
      return authorizeUrl;
    } catch {
      if (inFlightPromise === currentPromise) {
        lastFailedKey = key;
        lastFailedAt = nowFn();
      }
      return null;
    } finally {
      clearTimeout(timer);
      if (inFlightPromise === currentPromise) {
        inFlightPromise = null;
        inFlightKey = null;
      }
    }
  })();

  inFlightKey = key;
  inFlightPromise = currentPromise;
  return currentPromise;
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
  try {
    if (!win.isDestroyed()) win.close();
  } catch {
    // Ignore close errors during teardown.
  }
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
    try {
      if (!oauthWin.isDestroyed()) oauthWin.close();
    } catch {
      // Ignore close errors while dismissing the OAuth window.
    }
  };

  activeOauthWindow = oauthWin;
  activeOauthContents = oauthWin.webContents;
  closeActiveOauthWindow = closeSilently;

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

  const handleNavigation = (event: { preventDefault: () => void }, rawUrl: string): void => {
    const parsed = parseSafeUrl(rawUrl);
    if (!parsed || !isSafeOauthProtocol(parsed, parsedAllowed.origin)) {
      event.preventDefault();
      return;
    }
    if (parsed.origin === parsedAllowed.origin && parsed.pathname === OAUTH_CALLBACK_PATH) {
      event.preventDefault();
      if (settled) return;
      settled = true;
      clearIfActive();
      try {
        if (!oauthWin.isDestroyed()) oauthWin.close();
      } catch {
        // Ignore close errors after callback interception.
      }
      options.onCallback(parsed.href);
    }
  };

  oauthWin.webContents.on('will-redirect', handleNavigation);
  oauthWin.webContents.on('will-navigate', handleNavigation);

  oauthWin.on('closed', () => {
    clearIfActive();
    if (!settled) {
      settled = true;
      options.onCancel();
    }
  });

  void oauthWin.loadURL(parsedAuthorize.href).catch(() => {
    if (settled) return;
    settled = true;
    clearIfActive();
    try {
      if (!oauthWin.isDestroyed()) oauthWin.close();
    } catch {
      // Ignore close errors after load failure.
    }
    options.onCancel();
  });

  return oauthWin;
}

export function __resetOauthWindowStateForTest(): void {
  closeOauthWindow();
  cachedKey = null;
  cachedAuthorizeUrl = null;
  inFlightKey = null;
  inFlightPromise = null;
  lastFailedKey = null;
  lastFailedAt = 0;
}
