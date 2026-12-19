// SPDX-License-Identifier: AGPL-3.0-only
import {
  app,
  BrowserWindow,
  shell,
  ipcMain,
  Notification,
  globalShortcut,
  type IpcMainEvent,
  type NotificationConstructorOptions,
} from 'electron';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { isLoopbackHost, type DesktopConfig } from './config.ts';
import { isExpectedUiOrigin, isWindowMainFrameSender } from './capture/ui-bundle.ts';

const FOCUS_SHORTCUT = 'CommandOrControl+Shift+Space';
const MAX_NOTIFICATION_CODE_POINTS = 256;
const MAX_RAW_NOTIFICATION_INPUT = 4096;
const MAX_NOTIFICATION_ROUTE_LENGTH = 256;
const UNSAFE_NOTIFICATION_TEXT_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const UNSAFE_ROUTE_CHAR_RE = /[\p{Cc}\p{Cf}\s\u2028\u2029]/u;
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

function parseWorkspaceUrl(rawUrl: string | null | undefined): ParsedWorkspaceUrl | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const isAllowedProtocol =
    parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
  if (!isAllowedProtocol) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.origin === 'null') return null;
  return { url: parsed.href, origin: parsed.origin };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeNotificationText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_NOTIFICATION_INPUT ? value.slice(0, MAX_RAW_NOTIFICATION_INPUT) : value;
  const cleaned = bounded
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(UNSAFE_NOTIFICATION_TEXT_RE, '')
    .trim();
  if (cleaned.length === 0) return '';
  let result = '';
  let count = 0;
  for (const cp of cleaned) {
    if (count >= MAX_NOTIFICATION_CODE_POINTS) break;
    result += cp;
    count += 1;
  }
  return result.trimEnd();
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
let openingWorkspace: Promise<void> | null = null;
let openingWorkspaceOrigin: string | null = null;

function isWindowAtOrigin(win: BrowserWindow, allowedOrigin: string): boolean {
  if (workspaceOfflineFallbackActive) return false;
  let sawUrl = false;
  try {
    const wc = win.webContents as {
      getURL?: () => string;
      mainFrame?: { url?: string } | null;
    };
    if (typeof wc.getURL === 'function') {
      const currentUrl = wc.getURL();
      if (typeof currentUrl !== 'string' || currentUrl.length === 0) return false;
      sawUrl = true;
      if (!isExpectedUiOrigin(currentUrl, allowedOrigin)) return false;
    }
    const frameUrl = wc.mainFrame?.url;
    if (typeof frameUrl === 'string' && frameUrl.length > 0) {
      sawUrl = true;
      if (!isExpectedUiOrigin(frameUrl, allowedOrigin)) return false;
    }
  } catch {
    return false;
  }
  return sawUrl;
}

export function ensureWorkspaceWindow(config: DesktopConfig): Promise<void> {
  const parsed = parseWorkspaceUrl(config.ludyUrl);
  if (!parsed) return Promise.resolve();
  if (openingWorkspace && openingWorkspaceOrigin === parsed.origin) return openingWorkspace;

  const previousOpening = openingWorkspace;
  const allowedOrigin = parsed.origin;

  const run = async () => {
    if (previousOpening) {
      await previousOpening.catch(() => undefined);
    }

    if (workspaceWindow && !workspaceWindow.isDestroyed()) {
      if (workspaceWindowOrigin === allowedOrigin) {
        if (workspaceWindow.isMinimized()) workspaceWindow.restore();
        workspaceWindow.show();
        workspaceWindow.focus();
        if (workspaceOfflineFallbackActive) {
          const existing = workspaceWindow;
          try {
            await existing.loadURL(parsed.url);
            if (workspaceWindow === existing && !existing.isDestroyed()) {
              workspaceOfflineFallbackActive = false;
            }
          } catch {
            if (workspaceWindow === existing && !existing.isDestroyed()) {
              workspaceOfflineFallbackActive = true;
              await existing.loadURL(OFFLINE_FALLBACK_URL).catch(() => undefined);
            }
          }
        }
        return;
      }
      const staleWindow = workspaceWindow;
      workspaceWindow = null;
      workspaceWindowOrigin = null;
      workspaceOfflineFallbackActive = false;
      try {
        staleWindow.close();
      } catch {
        // Ignore errors while closing a window bound to a previous origin.
      }
    }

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
    workspaceWindow = win;
    workspaceWindowOrigin = allowedOrigin;
    workspaceOfflineFallbackActive = false;

    win.webContents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    win.webContents.on('will-navigate', (event, url) => {
      try {
        const target = new URL(url);
        if (target.origin !== allowedOrigin || target.username !== '' || target.password !== '') {
          event.preventDefault();
          if (target.protocol === 'https:') {
            if (target.username === '' && target.password === '') {
              void shell.openExternal(url).catch(() => undefined);
            }
          }
        }
      } catch {
        event.preventDefault();
      }
    });

    win.webContents.on('will-redirect', (event, url) => {
      try {
        const target = new URL(url);
        if (target.origin !== allowedOrigin || target.username !== '' || target.password !== '') {
          event.preventDefault();
        }
      } catch {
        event.preventDefault();
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const target = new URL(url);
        if (target.username === '' && target.password === '') {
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

    win.webContents.on('did-finish-load', () => {
      if (workspaceWindow !== win || win.isDestroyed()) return;
      try {
        const wc = win.webContents as { getURL?: () => string };
        if (typeof wc.getURL === 'function' && isExpectedUiOrigin(wc.getURL(), allowedOrigin)) {
          workspaceOfflineFallbackActive = false;
        }
      } catch {
        // ignore
      }
    });

    let shownOnInitialLoad = false;
    const showInitialWindow = (): void => {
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
        workspaceWindow = null;
        workspaceWindowOrigin = null;
        workspaceOfflineFallbackActive = false;
      }
    });

    try {
      await win.loadURL(parsed.url);
    } catch {
      if (!win.isDestroyed() && workspaceWindow === win) {
        workspaceOfflineFallbackActive = true;
        await win.loadURL(OFFLINE_FALLBACK_URL).catch(() => undefined);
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
  const win = workspaceWindow;
  workspaceWindow = null;
  workspaceWindowOrigin = null;
  workspaceOfflineFallbackActive = false;
  if (win && !win.isDestroyed()) {
    try {
      win.close();
    } catch {
      // Ignore close errors during teardown.
    }
  }
}

export function getWorkspaceWindow(): BrowserWindow | null {
  return workspaceWindow && !workspaceWindow.isDestroyed() ? workspaceWindow : null;
}

let workspaceHandlersRegistered = false;
let badgeCountListener: ((event: IpcMainEvent, count: unknown) => void) | null = null;
let showNotificationListener: ((event: IpcMainEvent, title: unknown, options: unknown) => void) | null = null;
let focusShortcutOwned = false;
let willQuitShortcutListener: (() => void) | null = null;
let activeConfig: DesktopConfig | null = null;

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
  if (willQuitShortcutListener) {
    if (typeof app.removeListener === 'function') {
      app.removeListener('will-quit', willQuitShortcutListener);
    }
    willQuitShortcutListener = null;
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
  workspaceHandlersRegistered = false;
}

export function __resetWorkspaceHandlersForTest(): void {
  teardownWorkspaceHandlers();
}

export function setupWorkspaceHandlers(config: DesktopConfig): void {
  activeConfig = config;
  if (workspaceHandlersRegistered) return;
  workspaceHandlersRegistered = true;

  const getActiveConfig = (): DesktopConfig => activeConfig ?? config;

  const isSenderValid = (event: IpcMainEvent): boolean => {
    const parsed = parseWorkspaceUrl(getActiveConfig().ludyUrl);
    if (!parsed) return false;
    const allowedOrigin = parsed.origin;
    if (workspaceWindowOrigin !== null && workspaceWindowOrigin !== allowedOrigin) return false;
    return isWindowMainFrameSender(event, getWorkspaceWindow(), allowedOrigin);
  };

  badgeCountListener = (event: IpcMainEvent, count: unknown) => {
    if (!isSenderValid(event)) return;
    if (typeof count === 'number' && count >= 0 && count <= 9999 && Number.isInteger(count)) {
      try {
        app.setBadgeCount(count);
      } catch {
        // Ignore platform badge failures.
      }
    }
  };
  ipcMain.on('workspace-set-badge-count', badgeCountListener);

  showNotificationListener = (event: IpcMainEvent, title: unknown, options: unknown) => {
    if (!isSenderValid(event)) return;
    const createdOrigin = parseWorkspaceUrl(getActiveConfig().ludyUrl)?.origin;
    if (!createdOrigin) return;
    let supported = false;
    try {
      supported = Notification.isSupported();
    } catch {
      return;
    }
    if (!supported) return;

    const safeOptions = isPlainRecord(options) ? options : null;
    const sanitizedTitle = sanitizeNotificationText(title);
    const safeTitle = sanitizedTitle.length > 0 ? sanitizedTitle : 'Ludy';
    const sanitizedBody =
      safeOptions && Object.hasOwn(safeOptions, 'body')
        ? sanitizeNotificationText(safeOptions.body)
        : '';
    const safeBody = sanitizedBody.length > 0 ? sanitizedBody : undefined;

    const notificationOptions: NotificationConstructorOptions = {
      title: safeTitle,
      ...(safeBody !== undefined ? { body: safeBody } : {}),
    };

    try {
      const notification = new Notification(notificationOptions);
      const rawRoute =
        safeOptions && Object.hasOwn(safeOptions, 'route') ? safeOptions.route : undefined;
      if (isSafeNotificationRoute(rawRoute)) {
        const route = rawRoute;
        notification.on('click', () => {
          try {
            const currentParsed = parseWorkspaceUrl(getActiveConfig().ludyUrl);
            const w = getWorkspaceWindow();
            if (!currentParsed || currentParsed.origin !== createdOrigin || !w || w.isDestroyed()) return;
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
      // Ignore OS notification errors.
    }
  };
  ipcMain.on('workspace-show-notification', showNotificationListener);

  let registered = false;
  try {
    if (!globalShortcut.isRegistered(FOCUS_SHORTCUT)) {
      registered =
        globalShortcut.register(FOCUS_SHORTCUT, () => {
          const win = getWorkspaceWindow();
          if (win && !win.isDestroyed()) {
            if (win.isMinimized()) win.restore();
            win.show();
            win.focus();
          } else {
            void ensureWorkspaceWindow(getActiveConfig());
          }
        }) === true;
    }
  } catch {
    registered = false;
  }

  if (registered) {
    focusShortcutOwned = true;
    willQuitShortcutListener = () => {
      willQuitShortcutListener = null;
      teardownWorkspaceHandlers();
    };
    app.once('will-quit', willQuitShortcutListener);
  }
}
