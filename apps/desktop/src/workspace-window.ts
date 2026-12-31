// SPDX-License-Identifier: AGPL-3.0-only
import {
  app,
  BrowserWindow,
  shell,
  ipcMain,
  Notification,
  globalShortcut,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type NotificationConstructorOptions,
} from 'electron';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { isLoopbackHost, resolveDesktopApiUrl, type DesktopConfig } from './config.ts';
import { isExpectedUiOrigin, isWindowMainFrameSender } from './capture/ui-bundle.ts';
import {
  closeOauthWindow,
  fetchOauthAuthorizeConfig,
  getCachedOauthAuthorizeUrl,
  isCandidateOauthAuthorizeUrl,
  isMatchingOauthAuthorizeUrl,
  openOauthWindow,
  prefetchOauthAuthorizeUrl,
} from './oauth-window.ts';

const FOCUS_SHORTCUT = 'CommandOrControl+Shift+Space';
const MAX_URL_LENGTH = 2048;
const MAX_NOTIFICATION_CODE_POINTS = 256;
const MAX_RAW_NOTIFICATION_INPUT = 4096;
const MAX_NOTIFICATION_ROUTE_LENGTH = 256;
const MAX_NOTETAKER_ELAPSED_MS = 86_400_000;
const MAX_NOTETAKER_PENDING_RECORDINGS = 9999;

export type WorkspaceNotetakerPhase =
  | 'idle'
  | 'consent'
  | 'preparing'
  | 'recording'
  | 'paused'
  | 'uploading';

export type WorkspaceNotetakerAction =
  | 'openRecordConsent'
  | 'pauseRecording'
  | 'resumeRecording'
  | 'stopRecording'
  | 'openQuickAdd'
  | 'openSettings'
  | 'retryPendingRecordings';

export interface WorkspaceNotetakerState {
  readonly phase: WorkspaceNotetakerPhase;
  readonly elapsedMs: number;
  readonly pendingRecordings: number;
  readonly meetingsEnabled: boolean;
  readonly reconnectNeeded: boolean;
  readonly canRecord: boolean;
  readonly desktopSignedIn: boolean;
  readonly quickAddAvailable: boolean;
  readonly retryingRecordings: boolean;
  readonly orgMismatch: boolean;
}

export interface WorkspaceNotetakerBridge {
  getState: () => WorkspaceNotetakerState;
  runAction: (action: WorkspaceNotetakerAction) => boolean | Promise<boolean>;
}

const ALLOWED_NOTETAKER_PHASES = new Set<WorkspaceNotetakerPhase>([
  'idle',
  'consent',
  'preparing',
  'recording',
  'paused',
  'uploading',
]);

const ALLOWED_NOTETAKER_ACTIONS = new Set<WorkspaceNotetakerAction>([
  'openRecordConsent',
  'pauseRecording',
  'resumeRecording',
  'stopRecording',
  'openQuickAdd',
  'openSettings',
  'retryPendingRecordings',
]);

export function isAllowedNotetakerAction(action: unknown): action is WorkspaceNotetakerAction {
  return typeof action === 'string' && ALLOWED_NOTETAKER_ACTIONS.has(action as WorkspaceNotetakerAction);
}

function clampNonNegativeInt(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(max, Math.floor(value));
}

export function sanitizeNotetakerState(raw: unknown): WorkspaceNotetakerState {
  const record = isPlainRecord(raw) ? raw : null;
  const rawPhase = readOwnPropertySafe(record, 'phase');
  const phase: WorkspaceNotetakerPhase =
    typeof rawPhase === 'string' && ALLOWED_NOTETAKER_PHASES.has(rawPhase as WorkspaceNotetakerPhase)
      ? (rawPhase as WorkspaceNotetakerPhase)
      : 'idle';
  return {
    phase,
    elapsedMs: clampNonNegativeInt(readOwnPropertySafe(record, 'elapsedMs'), MAX_NOTETAKER_ELAPSED_MS),
    pendingRecordings: clampNonNegativeInt(
      readOwnPropertySafe(record, 'pendingRecordings'),
      MAX_NOTETAKER_PENDING_RECORDINGS,
    ),
    meetingsEnabled: readOwnPropertySafe(record, 'meetingsEnabled') === true,
    reconnectNeeded: readOwnPropertySafe(record, 'reconnectNeeded') === true,
    canRecord: readOwnPropertySafe(record, 'canRecord') === true,
    desktopSignedIn: readOwnPropertySafe(record, 'desktopSignedIn') === true,
    quickAddAvailable: readOwnPropertySafe(record, 'quickAddAvailable') === true,
    retryingRecordings: readOwnPropertySafe(record, 'retryingRecordings') === true,
    orgMismatch: readOwnPropertySafe(record, 'orgMismatch') === true,
  };
}

// Mirrors packages/kernel-contract/src/org-slug.ts RESERVED_ORG_SLUGS (desktop has zero runtime deps).
const RESERVED_TOP_LEVEL_SLUGS = new Set([
  '-',
  'o',
  'api',
  'auth',
  'auth-templates',
  'oauth',
  'oauth-login',
  'connect',
  'login',
  'logout',
  'signup',
  'mfa',
  'reset-password',
  'onboarding',
  'clients',
  'careers',
  'channels',
  'calendar',
  'meetings',
  'marketplace',
  'mcp',
  'cal',
  'l',
  'b',
  's',
  'p',
  'assets',
  'healthz',
  'readyz',
  'version',
  'status',
  'favicon.svg',
  'manifest.webmanifest',
  'robots.txt',
  'sitemap.xml',
  '.well-known',
  'admin',
  'app',
  'org',
  'orgs',
  'settings',
  'overview',
  'inbox',
  'notifications',
  'home',
  'dashboard',
  'help',
  'support',
  'docs',
  'legal',
  'privacy',
  'terms',
  'public',
  'static',
  'www',
  'system',
  // Unified public org subdomain reservations (#13922, #13954).
  'beta',
  'beta-api',
  'beta-app',
  'billing',
  'cdn',
  'cloud',
  'dev',
  'mail',
  'preview',
  'staging',
  'test',
  'ws',
]);

export function extractWorkspaceOrgSlug(url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0) return null;
  try {
    const parsed = new URL(url);
    const first = parsed.pathname.split('/').find((seg) => seg.length > 0);
    if (!first) return null;
    const decoded = decodeURIComponent(first);
    if (RESERVED_TOP_LEVEL_SLUGS.has(decoded.toLowerCase())) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function getWorkspaceOrgSlug(): string | null {
  const win = getWorkspaceWindow();
  if (!win || workspaceOfflineFallbackActive) return null;
  try {
    const wc = win.webContents as { mainFrame?: { url?: string } | null; getURL?: () => string };
    return extractWorkspaceOrgSlug(wc.mainFrame?.url ?? wc.getURL?.());
  } catch {
    return null;
  }
}
// \p{DI} (Default_Ignorable_Code_Point) covers what \p{Cf} misses: the combining grapheme joiner, Hangul and
// Khmer fillers, variation selectors and the whole Unicode Tags block. Braille blank U+2800 is in neither.
const UNSAFE_URL_CHAR_RE = /[\p{Cc}\p{Cf}\u2028\u2029\p{DI}\u2800]/u;
const UNSAFE_NOTIFICATION_TEXT_RE = /[\p{Cc}\p{Cf}\u2028\u2029\p{DI}\u2800]/gu;
// U+2028 and U+2029 are stripped, not folded: workspace-shell.test.ts pins that.
const INLINE_BREAK_RE = /[\t\n\v\f\r\u0085]+/g;
const REPEATED_SPACE_RE = / {2,}/g;
const TRAILING_COMBINING_OR_SPACE_RE = /(?:\p{Mn}|\s)+$/u;
const ORPHAN_TRAILING_COMBINING_RE = /(?:^|\s)\p{Mn}+$/u;
const UNSAFE_ROUTE_CHAR_RE = /[\p{Cc}\p{Cf}\s\u2028\u2029\p{DI}\u2800]/u;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ENCODED_TRAVERSAL_OR_SEP_RE = /%(?:2f|5c|2e)/i;

const OFFLINE_FALLBACK_HTML =
  '<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Mất kết nối - Ludy</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box;color:#1f2937;background:#f9fafb;}main{max-width:440px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;box-shadow:0 1px 2px rgba(0,0,0,0.05);}h1{font-size:20px;margin:0 0 8px;}p{margin:0 0 8px;line-height:1.5;color:#374151;}.sub{font-size:13px;color:#4b5563;margin-top:12px;}</style></head><body><main><div role="alert"><h1>Không thể kết nối tới Ludy</h1><p>Vui lòng kiểm tra kết nối mạng rồi mở lại cửa sổ Ludy từ khay hệ thống.</p><p class="sub" lang="en">Offline: Unable to reach the Ludy server. Check your connection and reopen Ludy from the system tray.</p></div></main></body></html>';
const OFFLINE_FALLBACK_URL = `data:text/html;charset=utf-8,${encodeURIComponent(OFFLINE_FALLBACK_HTML)}`;

interface ParsedWorkspaceUrl {
  readonly url: string;
  readonly origin: string;
}

function parseNavigationUrl(rawUrl: unknown): URL | null {
  if (typeof rawUrl !== 'string') return null;
  if (rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) return null;
  if (UNSAFE_URL_CHAR_RE.test(rawUrl) || LONE_SURROGATE_RE.test(rawUrl)) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.href.length > MAX_URL_LENGTH) return null;
  if (UNSAFE_URL_CHAR_RE.test(parsed.href) || LONE_SURROGATE_RE.test(parsed.href)) return null;
  return parsed;
}

function isValidOriginUrl(rawUrl: unknown, allowedOrigin: string): boolean {
  const parsed = parseNavigationUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  return isExpectedUiOrigin(parsed.href, allowedOrigin);
}

function parseWorkspaceUrl(rawUrl: string | null | undefined): ParsedWorkspaceUrl | null {
  if (typeof rawUrl !== 'string') return null;
  if (rawUrl.length > MAX_URL_LENGTH) return null;
  if (UNSAFE_URL_CHAR_RE.test(rawUrl) || LONE_SURROGATE_RE.test(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.href.length > MAX_URL_LENGTH) return null;
  const isAllowedProtocol =
    parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
  if (!isAllowedProtocol) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.origin === 'null') return null;
  return { url: parsed.href, origin: parsed.origin };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnPropertySafe(record: Record<string, unknown> | null, key: string): unknown {
  if (!record) return undefined;
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return record[key];
  } catch {
    return undefined;
  }
}

function sanitizeNotificationText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const rawTruncated = value.length > MAX_RAW_NOTIFICATION_INPUT;
  const bounded = rawTruncated ? value.slice(0, MAX_RAW_NOTIFICATION_INPUT) : value;
  const cleaned = bounded
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(INLINE_BREAK_RE, ' ')
    .replace(UNSAFE_NOTIFICATION_TEXT_RE, '')
    .replace(REPEATED_SPACE_RE, ' ')
    .normalize('NFC')
    .trim();
  if (cleaned.length === 0) return '';
  let result = '';
  let count = 0;
  let codePointTruncated = false;
  for (const cp of cleaned) {
    if (count >= MAX_NOTIFICATION_CODE_POINTS) {
      codePointTruncated = true;
      break;
    }
    result += cp;
    count += 1;
  }
  if (rawTruncated || codePointTruncated) {
    return result.replace(TRAILING_COMBINING_OR_SPACE_RE, '');
  }
  return result.replace(ORPHAN_TRAILING_COMBINING_RE, '').trimEnd();
}

function hasTraversalSegment(candidate: string): boolean {
  const pathOnly = candidate.split(/[?#]/, 1)[0] ?? '';
  if (pathOnly.includes('..') || pathOnly.includes('\\') || pathOnly.includes('//')) return true;
  const segments = pathOnly.split('/');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return true;
  }
  return false;
}

function isSafeNotificationRoute(route: unknown): route is string {
  if (typeof route !== 'string') return false;
  if (route.length === 0 || route.length > MAX_NOTIFICATION_ROUTE_LENGTH) return false;
  if (!route.startsWith('/') || route.startsWith('//')) return false;
  if (route.includes('\\') || route.includes('..') || route.includes('//')) return false;
  if (UNSAFE_ROUTE_CHAR_RE.test(route) || LONE_SURROGATE_RE.test(route)) return false;
  if (ENCODED_TRAVERSAL_OR_SEP_RE.test(route)) return false;
  if (hasTraversalSegment(route)) return false;

  let decoded = route;
  for (let pass = 0; pass < 3; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return false;
    }
    if (next === decoded) break;
    decoded = next;
    if (!decoded.startsWith('/') || decoded.startsWith('//')) return false;
    if (decoded.includes('\\') || decoded.includes('..') || decoded.includes('//')) return false;
    if (UNSAFE_ROUTE_CHAR_RE.test(decoded) || LONE_SURROGATE_RE.test(decoded)) return false;
    if (ENCODED_TRAVERSAL_OR_SEP_RE.test(decoded)) return false;
    if (hasTraversalSegment(decoded)) return false;
    if (pass === 2) {
      try {
        if (decodeURIComponent(decoded) !== decoded) return false;
      } catch {
        return false;
      }
    }
  }

  try {
    const parsed = new URL(route, 'https://ludy.invalid');
    if (parsed.origin !== 'https://ludy.invalid') return false;
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return false;
  } catch {
    return false;
  }

  return true;
}

let workspaceWindow: BrowserWindow | null = null;
let workspaceWindowOrigin: string | null = null;
let workspaceOfflineFallbackActive = false;
let workspaceNavigateListenerReady = false;
let openingWorkspace: Promise<void> | null = null;
let openingWorkspaceOrigin: string | null = null;
let workspaceGen = 0;

function clearOsBadgeCount(): void {
  try {
    if (typeof app.setBadgeCount === 'function') app.setBadgeCount(0);
  } catch {
    // Ignore platform badge reset errors during teardown or window close.
  }
}

function disposeWindow(win: BrowserWindow): void {
  try {
    if (win.isDestroyed()) return;
  } catch {
    return;
  }
  try {
    if (typeof (win as { destroy?: () => void }).destroy === 'function') {
      win.destroy();
    } else {
      win.close();
    }
  } catch {
    try {
      if (!win.isDestroyed()) win.close();
    } catch {
      // Ignore cleanup errors while disposing a superseded or closed window.
    }
  }
}

function hasExpectedWindowOrigin(win: BrowserWindow, allowedOrigin: string): boolean {
  try {
    const wc = win.webContents as {
      getURL?: () => string;
      mainFrame?: { url?: string } | null;
    };
    if (typeof wc.getURL !== 'function') return false;
    return isValidOriginUrl(wc.getURL(), allowedOrigin) && isValidOriginUrl(wc.mainFrame?.url, allowedOrigin);
  } catch {
    return false;
  }
}

function isWindowAtOrigin(win: BrowserWindow, allowedOrigin: string): boolean {
  if (workspaceOfflineFallbackActive) return false;
  return hasExpectedWindowOrigin(win, allowedOrigin);
}

export function ensureWorkspaceWindow(config: DesktopConfig): Promise<void> {
  let rawLudyUrl: string | null | undefined;
  let apiOrigin: string | null = null;
  try {
    rawLudyUrl = config?.ludyUrl;
    apiOrigin = resolveDesktopApiUrl(config);
  } catch {
    return Promise.resolve();
  }
  const parsed = parseWorkspaceUrl(rawLudyUrl);
  if (!parsed) return Promise.resolve();
  if (openingWorkspace && openingWorkspaceOrigin === parsed.origin) return openingWorkspace;

  const previousOpening = openingWorkspace;
  const allowedOrigin = parsed.origin;
  if (apiOrigin) {
    void prefetchOauthAuthorizeUrl(apiOrigin, allowedOrigin);
  }
  // Bringing the open window back to the front is the same window session: only a new window or a switch of
  // origin starts a new generation, so notifications the open window raised keep working.
  const reusesOpenWindow =
    !previousOpening && workspaceWindowOrigin === allowedOrigin && getWorkspaceWindow() !== null;
  if (!reusesOpenWindow) workspaceGen += 1;
  const gen = workspaceGen;

  const run = async () => {
    if (previousOpening) {
      await previousOpening.catch(() => undefined);
    }
    if (gen !== workspaceGen) return;

    if (workspaceWindow && !workspaceWindow.isDestroyed()) {
      if (workspaceWindowOrigin === allowedOrigin) {
        try {
          if (workspaceWindow.isMinimized()) workspaceWindow.restore();
          workspaceWindow.show();
          workspaceWindow.focus();
        } catch {
          // The window can be destroyed between the check above and these calls.
        }
        if (workspaceOfflineFallbackActive) {
          const existing = workspaceWindow;
          try {
            await existing.loadURL(parsed.url);
            if (
              gen === workspaceGen &&
              workspaceWindow === existing &&
              !existing.isDestroyed() &&
              hasExpectedWindowOrigin(existing, allowedOrigin)
            ) {
              workspaceOfflineFallbackActive = false;
            }
          } catch {
            if (gen === workspaceGen && workspaceWindow === existing && !existing.isDestroyed()) {
              workspaceOfflineFallbackActive = true;
              await existing.loadURL(OFFLINE_FALLBACK_URL).catch(() => undefined);
            }
          }
        }
        return;
      }
      const staleWindow = workspaceWindow;
      closeOauthWindow();
      workspaceWindow = null;
      workspaceWindowOrigin = null;
      workspaceOfflineFallbackActive = false;
      try {
        staleWindow.close();
      } catch {
        // Ignore errors while closing a window bound to a previous origin.
      }
    }

    if (gen !== workspaceGen) return;

    const distDir = fileURLToPath(new URL('.', import.meta.url));
    const preloadPath = resolve(distDir, 'workspace-preload.cjs');

    const win = new BrowserWindow({
      width: 1200,
      height: 800,
      minWidth: 800,
      minHeight: 600,
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webviewTag: false,
        preload: preloadPath,
      },
    });
    if (gen !== workspaceGen) {
      disposeWindow(win);
      return;
    }
    workspaceWindow = win;
    workspaceWindowOrigin = allowedOrigin;
    workspaceOfflineFallbackActive = false;

    win.webContents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    const canInteractWithWorkspace = (): boolean =>
      gen === workspaceGen &&
      !workspaceOfflineFallbackActive &&
      workspaceWindow === win &&
      workspaceWindowOrigin === allowedOrigin &&
      !win.isDestroyed();

    const launchOauthWindow = (authorizeUrl: string): void => {
      if (!canInteractWithWorkspace()) return;
      openOauthWindow({
        parent: win,
        authorizeUrl,
        allowedOrigin,
        onCallback: (callbackUrl) => {
          if (!canInteractWithWorkspace()) return;
          try {
            if (win.isMinimized()) win.restore();
            win.show();
            win.focus();
          } catch {
            // Ignore focus errors if the window is closing during callback delivery.
          }
          void win.loadURL(callbackUrl).catch(() => undefined);
        },
        onCancel: () => {
          if (!canInteractWithWorkspace()) return;
          void win.loadURL(`${allowedOrigin}/login`).catch(() => undefined);
        },
      });
    };

    win.webContents.on('will-navigate', (event, rawUrl) => {
      try {
        const target = parseNavigationUrl(rawUrl);
        if (!target) {
          event.preventDefault();
          return;
        }
        if (target.origin !== allowedOrigin || target.username !== '' || target.password !== '') {
          event.preventDefault();
          if (canInteractWithWorkspace()) {
            const trustedAuthorizeUrl = apiOrigin ? getCachedOauthAuthorizeUrl(apiOrigin, allowedOrigin) : null;
            if (isMatchingOauthAuthorizeUrl(target.href, trustedAuthorizeUrl, allowedOrigin)) {
              launchOauthWindow(target.href);
              return;
            }
            if (
              apiOrigin !== null &&
              isCandidateOauthAuthorizeUrl(target.href, allowedOrigin)
            ) {
              void fetchOauthAuthorizeConfig(apiOrigin, allowedOrigin, {
                bypassCooldown: true,
                ...(trustedAuthorizeUrl !== null ? { refreshOnMismatch: true } : {}),
              }).then((result) => {
                if (!canInteractWithWorkspace()) return;
                if (result.status === 'ok' && isMatchingOauthAuthorizeUrl(target.href, result.authorizeUrl, allowedOrigin)) {
                  launchOauthWindow(target.href);
                } else if (result.status === 'error') {
                  // Do not bounce a PKCE OAuth URL to Chrome on config fetch failure; reset /login so the user can retry.
                  void win.loadURL(`${allowedOrigin}/login`).catch(() => undefined);
                } else if (target.protocol === 'https:') {
                  void shell.openExternal(target.href).catch(() => undefined);
                }
              });
              return;
            }
            if (target.protocol === 'https:') {
              if (target.username === '' && target.password === '') {
                void shell.openExternal(target.href).catch(() => undefined);
              }
            }
          }
        }
      } catch {
        event.preventDefault();
      }
    });

    win.webContents.on('will-redirect', (event, rawUrl) => {
      try {
        const target = parseNavigationUrl(rawUrl);
        if (!target || target.origin !== allowedOrigin || target.username !== '' || target.password !== '') {
          event.preventDefault();
        }
      } catch {
        event.preventDefault();
      }
    });

    win.webContents.setWindowOpenHandler((details) => {
      try {
        if (workspaceOfflineFallbackActive || workspaceWindow !== win || win.isDestroyed()) {
          return { action: 'deny' };
        }
        const target = parseNavigationUrl(details?.url);
        if (target && target.username === '' && target.password === '') {
          const url = target.href;
          if (target.origin === allowedOrigin) {
            void win.loadURL(url).catch(() => undefined);
          } else if (target.protocol === 'https:') {
            void shell.openExternal(url).catch(() => undefined);
          }
        }
      } catch {
        // ignore
      }
      return { action: 'deny' };
    });

    const syncNotetakerOnNav = (): void => {
      if (gen !== workspaceGen) return;
      if (workspaceWindow !== win || workspaceWindowOrigin !== allowedOrigin || win.isDestroyed()) return;
      if (hasExpectedWindowOrigin(win, allowedOrigin)) {
        workspaceOfflineFallbackActive = false;
        lastPushedNotetakerStateJson = '';
        if (activeNotetakerBridge) {
          pushWorkspaceNotetakerState(activeNotetakerBridge.getState());
        }
      }
    };

    win.webContents.on('did-finish-load', syncNotetakerOnNav);
    win.webContents.on('did-navigate', () => {
      // Cross-document navigation unloads the previous SPA listener and badge owner until the new document mounts.
      workspaceNavigateListenerReady = false;
      clearOsBadgeCount();
      syncNotetakerOnNav();
    });
    win.webContents.on('did-navigate-in-page', syncNotetakerOnNav);

    let shownOnInitialLoad = false;
    const showInitialWindow = (): void => {
      if (gen !== workspaceGen) return;
      if (!shownOnInitialLoad && workspaceWindow === win && !win.isDestroyed()) {
        shownOnInitialLoad = true;
        win.show();
      }
    };

    win.on('ready-to-show', () => {
      showInitialWindow();
    });

    win.on('closed', () => {
      if (workspaceWindow === win) {
        closeOauthWindow();
        workspaceWindow = null;
        workspaceWindowOrigin = null;
        workspaceOfflineFallbackActive = false;
        workspaceNavigateListenerReady = false;
        clearOsBadgeCount();
      }
    });

    const abortIfStale = (): boolean => {
      if (gen === workspaceGen) return false;
      if (workspaceWindow === win) {
        workspaceWindow = null;
        workspaceWindowOrigin = null;
        workspaceOfflineFallbackActive = false;
      }
      disposeWindow(win);
      return true;
    };

    try {
      await win.loadURL(parsed.url);
      if (abortIfStale()) return;
      showInitialWindow();
    } catch {
      if (abortIfStale()) return;
      if (!win.isDestroyed() && workspaceWindow === win) {
        workspaceOfflineFallbackActive = true;
        await win.loadURL(OFFLINE_FALLBACK_URL).catch(() => undefined);
        if (abortIfStale()) return;
        showInitialWindow();
      }
    }
  };

  const tracked = run().finally(() => {
    if (openingWorkspace === tracked) {
      openingWorkspace = null;
      openingWorkspaceOrigin = null;
    }
  });
  openingWorkspace = tracked;
  openingWorkspaceOrigin = allowedOrigin;
  return tracked;
}

export function closeWorkspaceWindow(): void {
  closeOauthWindow();
  workspaceGen += 1;
  openingWorkspace = null;
  openingWorkspaceOrigin = null;
  const win = workspaceWindow;
  workspaceWindow = null;
  workspaceWindowOrigin = null;
  workspaceOfflineFallbackActive = false;
  workspaceNavigateListenerReady = false;
  if (win && !win.isDestroyed()) {
    clearOsBadgeCount();
    try {
      win.close();
    } catch {
      // Ignore close errors during teardown.
    }
  }
}

export function navigateWorkspaceRoute(rawUrl: string): boolean {
  try {
    if (!workspaceHandlersRegistered || workspaceOfflineFallbackActive || !workspaceNavigateListenerReady) {
      return false;
    }
    const parsedConfig = parseWorkspaceUrl(activeConfig?.ludyUrl);
    const win = getWorkspaceWindow();
    if (!parsedConfig || !win) return false;
    if (workspaceWindowOrigin !== parsedConfig.origin) return false;
    if (!isWindowAtOrigin(win, parsedConfig.origin)) return false;
    const target = parseNavigationUrl(rawUrl);
    if (!target || target.origin !== parsedConfig.origin) return false;
    if (target.username !== '' || target.password !== '') return false;
    const route = `${target.pathname}${target.search}${target.hash}`;
    if (!isSafeNotificationRoute(route)) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents.send('workspace-navigate-route', route);
    return true;
  } catch {
    return false;
  }
}

export function getWorkspaceWindow(): BrowserWindow | null {
  return workspaceWindow && !workspaceWindow.isDestroyed() ? workspaceWindow : null;
}

interface WorkspaceSender {
  readonly origin: string;
  readonly window: BrowserWindow;
  readonly gen: number;
}

let workspaceHandlersRegistered = false;
let badgeCountListener: ((event: IpcMainEvent, count: unknown) => void) | null = null;
let showNotificationListener: ((event: IpcMainEvent, title: unknown, options: unknown) => void) | null = null;
let navigateListenerStateListener: ((event: IpcMainEvent, ready: unknown) => void) | null = null;
let notetakerHandlersRegistered = false;
let activeNotetakerBridge: WorkspaceNotetakerBridge | null = null;
let lastPushedNotetakerStateJson = '';
let focusShortcutOwned = false;
let willQuitListener: (() => void) | null = null;
let activeConfig: DesktopConfig | null = null;

export function pushWorkspaceNotetakerState(rawState: WorkspaceNotetakerState): void {
  try {
    if (!workspaceHandlersRegistered || workspaceOfflineFallbackActive) return;
    const parsed = parseWorkspaceUrl(activeConfig?.ludyUrl);
    const win = getWorkspaceWindow();
    if (!parsed || !win) return;
    if (workspaceWindowOrigin !== parsed.origin) return;
    if (!isWindowAtOrigin(win, parsed.origin)) return;
    const safeState = sanitizeNotetakerState(rawState);
    const json = JSON.stringify(safeState);
    if (json === lastPushedNotetakerStateJson) return;
    win.webContents.send('workspace-notetaker-state', safeState);
    // Record cache after send succeeds so a transient IPC error does not suppress the next identical snapshot.
    lastPushedNotetakerStateJson = json;
  } catch {
    // Ignore IPC errors if the window closes between checks and send.
  }
}

export function teardownWorkspaceHandlers(): void {
  if (badgeCountListener) {
    if (typeof ipcMain.removeListener === 'function') {
      ipcMain.removeListener('workspace-set-badge-count', badgeCountListener);
    }
    badgeCountListener = null;
  }
  if (showNotificationListener) {
    if (typeof ipcMain.removeListener === 'function') {
      ipcMain.removeListener('workspace-show-notification', showNotificationListener);
    }
    showNotificationListener = null;
  }
  if (navigateListenerStateListener) {
    if (typeof ipcMain.removeListener === 'function') {
      ipcMain.removeListener('workspace-navigate-listener-state', navigateListenerStateListener);
    }
    navigateListenerStateListener = null;
  }
  if (notetakerHandlersRegistered) {
    notetakerHandlersRegistered = false;
    if (typeof ipcMain.removeHandler === 'function') {
      ipcMain.removeHandler('workspace-notetaker-get-state');
      ipcMain.removeHandler('workspace-notetaker-action');
    }
  }
  if (willQuitListener) {
    if (typeof app.removeListener === 'function') {
      app.removeListener('will-quit', willQuitListener);
    }
    willQuitListener = null;
  }
  if (focusShortcutOwned) {
    focusShortcutOwned = false;
    try {
      globalShortcut.unregister(FOCUS_SHORTCUT);
    } catch {
      // Ignore shortcut unregister errors during shutdown or teardown.
    }
  }
  activeConfig = null;
  activeNotetakerBridge = null;
  lastPushedNotetakerStateJson = '';
  workspaceNavigateListenerReady = false;
  workspaceHandlersRegistered = false;
  closeWorkspaceWindow();
}

export function __resetWorkspaceHandlersForTest(): void {
  teardownWorkspaceHandlers();
}

export function setupWorkspaceHandlers(
  config: DesktopConfig,
  notetakerBridge?: WorkspaceNotetakerBridge,
): void {
  activeConfig = config;
  if (notetakerBridge !== undefined) {
    activeNotetakerBridge = notetakerBridge;
    lastPushedNotetakerStateJson = '';
  }
  if (workspaceHandlersRegistered) return;
  workspaceHandlersRegistered = true;

  const getActiveConfig = (): DesktopConfig | null => activeConfig;

  // Reads config.ludyUrl once, so what was validated and what the caller binds to cannot differ.
  const readValidSender = (event: IpcMainEvent | IpcMainInvokeEvent): WorkspaceSender | null => {
    try {
      if (!event || typeof event !== 'object') return null;
      const parsed = parseWorkspaceUrl(getActiveConfig()?.ludyUrl);
      if (!parsed) return null;
      const allowedOrigin = parsed.origin;
      if (workspaceWindowOrigin !== null && workspaceWindowOrigin !== allowedOrigin) return null;
      if (!event.sender || typeof event.sender !== 'object') return null;
      if (!isWindowMainFrameSender(event, getWorkspaceWindow(), allowedOrigin)) return null;
      const window = getWorkspaceWindow();
      if (!window) return null;
      return { origin: allowedOrigin, window, gen: workspaceGen };
    } catch {
      return null;
    }
  };

  if (typeof ipcMain.handle === 'function') {
    notetakerHandlersRegistered = true;
    ipcMain.handle('workspace-notetaker-get-state', (event: IpcMainInvokeEvent) => {
      try {
        if (workspaceOfflineFallbackActive) return null;
        const sender = readValidSender(event);
        if (!sender || !isWindowAtOrigin(sender.window, sender.origin)) return null;
        if (!activeNotetakerBridge) return null;
        return sanitizeNotetakerState(activeNotetakerBridge.getState());
      } catch {
        return null;
      }
    });
    ipcMain.handle('workspace-notetaker-action', async (event: IpcMainInvokeEvent, action: unknown) => {
      try {
        if (workspaceOfflineFallbackActive) return false;
        const sender = readValidSender(event);
        if (!sender || !isWindowAtOrigin(sender.window, sender.origin)) return false;
        if (!isAllowedNotetakerAction(action)) return false;
        // Resuming a paused recording requires the Workspace window to be visible, restored, and focused.
        if (action === 'resumeRecording') {
          const w = sender.window;
          if (typeof w.isMinimized === 'function' && w.isMinimized()) return false;
          if (typeof w.isVisible === 'function' && !w.isVisible()) return false;
          if (typeof w.isFocused === 'function' && !w.isFocused()) return false;
        }
        if (!activeNotetakerBridge) return false;
        return (await activeNotetakerBridge.runAction(action)) === true;
      } catch {
        return false;
      }
    });
  }

  badgeCountListener = (event: IpcMainEvent, count: unknown) => {
    try {
      if (!readValidSender(event)) return;
      if (typeof count === 'number' && count >= 0 && count <= 9999 && Number.isInteger(count)) {
        app.setBadgeCount(count);
      }
    } catch {
      // Ignore platform badge failures or malformed IPC payloads.
    }
  };
  ipcMain.on('workspace-set-badge-count', badgeCountListener);

  navigateListenerStateListener = (event: IpcMainEvent, ready: unknown) => {
    try {
      if (workspaceOfflineFallbackActive) return;
      const sender = readValidSender(event);
      if (!sender || !isWindowAtOrigin(sender.window, sender.origin)) return;
      workspaceNavigateListenerReady = ready === true;
    } catch {
      // Ignore malformed listener-state IPC payloads.
    }
  };
  ipcMain.on('workspace-navigate-listener-state', navigateListenerStateListener);

  showNotificationListener = (event: IpcMainEvent, title: unknown, options: unknown) => {
    try {
      const sender = readValidSender(event);
      if (!sender) return;
      const { origin: createdOrigin, window: targetWin, gen: createdGen } = sender;
      if (!Notification.isSupported()) return;

      const safeOptions = isPlainRecord(options) ? options : null;
      const sanitizedTitle = sanitizeNotificationText(title);
      const safeTitle = sanitizedTitle.length > 0 ? sanitizedTitle : 'Ludy';
      const rawBody = readOwnPropertySafe(safeOptions, 'body');
      const sanitizedBody = sanitizeNotificationText(rawBody);
      const safeBody = sanitizedBody.length > 0 ? sanitizedBody : undefined;
      const rawRoute = readOwnPropertySafe(safeOptions, 'route');

      const notificationOptions: NotificationConstructorOptions = {
        title: safeTitle,
        ...(safeBody !== undefined ? { body: safeBody } : {}),
      };

      const notification = new Notification(notificationOptions);
      if (isSafeNotificationRoute(rawRoute)) {
        const route = rawRoute;
        notification.on('click', () => {
          try {
            // A click may come long after its window was closed or torn down: only the window that raised it may answer.
            if (!workspaceHandlersRegistered || workspaceGen !== createdGen) return;
            const currentParsed = parseWorkspaceUrl(getActiveConfig()?.ludyUrl);
            const w = getWorkspaceWindow();
            if (!currentParsed || currentParsed.origin !== createdOrigin || !w || w !== targetWin) return;
            if (workspaceWindowOrigin !== null && workspaceWindowOrigin !== createdOrigin) return;
            if (!isWindowAtOrigin(w, createdOrigin)) return;
            if (w.isMinimized()) w.restore();
            w.show();
            w.focus();
            w.webContents.send('workspace-navigate-route', route);
          } catch {
            // Ignore navigation errors when clicking a stale notification.
          }
        });
      }
      notification.show();
    } catch {
      // Ignore OS notification errors or malformed IPC payloads.
    }
  };
  ipcMain.on('workspace-show-notification', showNotificationListener);

  let registered = false;
  try {
    if (!globalShortcut.isRegistered(FOCUS_SHORTCUT)) {
      registered =
        globalShortcut.register(FOCUS_SHORTCUT, () => {
          try {
            const currentConfig = getActiveConfig();
            if (!currentConfig) return;
            const parsed = parseWorkspaceUrl(currentConfig.ludyUrl);
            if (!parsed) return;
            const win = getWorkspaceWindow();
            if (
              win &&
              !win.isDestroyed() &&
              workspaceWindowOrigin === parsed.origin &&
              !workspaceOfflineFallbackActive
            ) {
              if (win.isMinimized()) win.restore();
              win.show();
              win.focus();
            } else {
              void ensureWorkspaceWindow(currentConfig);
            }
          } catch {
            // Ignore shortcut activation errors.
          }
        }) === true;
    }
  } catch {
    registered = false;
  }

  if (registered) {
    focusShortcutOwned = true;
  }

  willQuitListener = () => {
    willQuitListener = null;
    teardownWorkspaceHandlers();
  };
  try {
    app.once('will-quit', willQuitListener);
  } catch {
    willQuitListener = null;
  }
}
