// SPDX-License-Identifier: AGPL-3.0-only
// Browser tab unread badge, PWA App Badging API, and content-free background notifications (#14114).
// Zero PII, message bodies, proposal titles, or amounts leave this module.
import { isSafeWorkspaceRoute } from './desktop-bridge.ts';

export const UNREAD_TITLE_PREFIX_MAX = 99;
export const BACKGROUND_NOTIFICATION_COOLDOWN_MS = 15_000;

const UNREAD_TITLE_PREFIX_RE = /^(?:\(\d+\+?\)\s+)+/;
const GENERIC_NOTIFICATION_TITLE = 'Ludy';
const GENERIC_BODY_EN = 'You have new notifications waiting in Ludy';
const GENERIC_BODY_VI = 'Bạn có thông báo mới trong Ludy';

function normalizeUnreadCount(count: number): number {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

/** Strips one or more leading unread count prefixes such as "(3) " or "(99+) ". */
export function stripUnreadTitlePrefix(title: string): string {
  return title.replace(UNREAD_TITLE_PREFIX_RE, '');
}

/** Formats a tab title with a capped unread prefix, stripping any prior prefix so they never stack. */
export function formatUnreadTabTitle(baseTitle: string, count: number): string {
  const clean = stripUnreadTitlePrefix(baseTitle);
  const normalized = normalizeUnreadCount(count);
  if (normalized <= 0) return clean;
  const label = normalized > UNREAD_TITLE_PREFIX_MAX ? `${UNREAD_TITLE_PREFIX_MAX}+` : String(normalized);
  return clean.length > 0 ? `(${label}) ${clean}` : `(${label})`;
}

export interface TabTitleBadgeController {
  update: (count: number) => void;
  dispose: () => void;
}

/**
 * Keeps document.title prefixed with the current unread count across route title updates.
 * Restores the clean base title when count drops to 0 or on dispose.
 */
export function createTabTitleBadgeController(doc?: Document): TabTitleBadgeController {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc) {
    return {
      update: () => undefined,
      dispose: () => undefined,
    };
  }

  let currentCount = 0;
  let disposed = false;
  let writing = false;
  let barePrefixWritten: string | null = null;
  let observer: MutationObserver | null = null;

  const readBaseTitle = (): string => {
    if (barePrefixWritten !== null && targetDoc.title === barePrefixWritten) {
      return '';
    }
    return targetDoc.title;
  };

  const writeTitle = (next: string, isBarePrefix: boolean): void => {
    barePrefixWritten = isBarePrefix ? next : null;
    if (targetDoc.title === next) return;
    writing = true;
    try {
      targetDoc.title = next;
    } finally {
      writing = false;
    }
  };

  const apply = (): void => {
    if (disposed) return;
    const base = readBaseTitle();
    const clean = stripUnreadTitlePrefix(base);
    const next = formatUnreadTabTitle(clean, currentCount);
    writeTitle(next, clean.length === 0 && next.length > 0);
  };

  const observeTarget =
    targetDoc.head ?? (typeof targetDoc.querySelector === 'function' ? targetDoc.querySelector('title') : null);
  if (observeTarget && typeof MutationObserver === 'function') {
    try {
      observer = new MutationObserver(() => {
        if (disposed || writing) return;
        apply();
      });
      observer.observe(observeTarget, { childList: true, subtree: true, characterData: true });
    } catch {
      observer = null;
    }
  }

  return {
    update: (count: number) => {
      if (disposed) return;
      currentCount = normalizeUnreadCount(count);
      apply();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (observer) {
        try {
          observer.disconnect();
        } catch {
          // Ignore observer teardown errors.
        }
        observer = null;
      }
      writeTitle(stripUnreadTitlePrefix(readBaseTitle()), false);
    },
  };
}

export interface BadgeNavigator {
  readonly setAppBadge?: (count?: number) => Promise<void> | void;
  readonly clearAppBadge?: () => Promise<void> | void;
}

/**
 * Mirrors unread count to the PWA App Badging API when supported outside Ludy Desktop.
 * Silently swallows unsupported environments, sync throws, and rejected promises.
 */
export function syncNavigatorAppBadge(count: number, isDesktop: boolean, nav?: BadgeNavigator): void {
  if (isDesktop) return;
  const target = nav ?? (typeof navigator !== 'undefined' ? (navigator as unknown as BadgeNavigator) : undefined);
  if (!target) return;
  const normalized = normalizeUnreadCount(count);
  try {
    const result =
      normalized > 0
        ? typeof target.setAppBadge === 'function'
          ? target.setAppBadge(normalized)
          : undefined
        : typeof target.clearAppBadge === 'function'
          ? target.clearAppBadge()
          : undefined;
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => undefined);
    }
  } catch {
    // Ignore Badging API errors in unsupported or restricted contexts.
  }
}

export interface BrowserNotificationInstance {
  onclick: (() => unknown) | null;
  close?: () => void;
}

export interface BrowserNotificationConstructor {
  readonly permission: NotificationPermission | string;
  new (title: string, options?: NotificationOptions): BrowserNotificationInstance;
}

export interface BackgroundBrowserNotifierOptions {
  readonly isDesktop?: () => boolean;
  readonly getVisibilityState?: () => DocumentVisibilityState | string | undefined;
  readonly getNotificationApi?: () => BrowserNotificationConstructor | undefined;
  readonly focusWindow?: () => void;
  readonly onNavigate: (route: string) => void;
  readonly now?: () => number;
  readonly cooldownMs?: number;
}

export interface BackgroundNotifierUpdateInput {
  readonly scopeKey: string;
  readonly orgSlug: string;
  readonly count: number;
  readonly locale: string;
  readonly settled: boolean;
}

export interface BackgroundBrowserNotifier {
  update: (input: BackgroundNotifierUpdateInput) => boolean;
  reset: () => void;
  dispose: () => void;
}

function defaultVisibilityState(): DocumentVisibilityState | undefined {
  return typeof document !== 'undefined' ? document.visibilityState : undefined;
}

function defaultNotificationApi(): BrowserNotificationConstructor | undefined {
  return typeof Notification !== 'undefined'
    ? (Notification as unknown as BrowserNotificationConstructor)
    : undefined;
}

function defaultFocusWindow(): void {
  if (typeof window !== 'undefined' && typeof window.focus === 'function') {
    window.focus();
  }
}

function genericNotificationBody(locale: string): string {
  return locale === 'en' ? GENERIC_BODY_EN : GENERIC_BODY_VI;
}

function notificationsRouteForOrg(orgSlug: string): string | null {
  if (!orgSlug) return null;
  const route = `/${encodeURIComponent(orgSlug)}/notifications`;
  return isSafeWorkspaceRoute(route) ? route : null;
}

/**
 * Fires strictly content-free background browser notifications when unread counts rise
 * above a settled per-scope baseline while the tab is hidden and permission is granted.
 */
export function createBackgroundBrowserNotifier(
  options: BackgroundBrowserNotifierOptions,
): BackgroundBrowserNotifier {
  const isDesktopFn = options.isDesktop ?? (() => false);
  const getVisibilityState = options.getVisibilityState ?? defaultVisibilityState;
  const getNotificationApi = options.getNotificationApi ?? defaultNotificationApi;
  const focusWindow = options.focusWindow ?? defaultFocusWindow;
  const nowFn = options.now ?? (() => Date.now());
  const cooldownMs =
    typeof options.cooldownMs === 'number' && Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0
      ? options.cooldownMs
      : BACKGROUND_NOTIFICATION_COOLDOWN_MS;

  let activeScopeKey: string | null = null;
  let hasBaseline = false;
  let baselineCount = 0;
  let lastNotifiedAt: number | null = null;
  let disposed = false;
  let activeNotification: BrowserNotificationInstance | null = null;

  const detachActiveNotification = (shouldClose: boolean): void => {
    const note = activeNotification;
    activeNotification = null;
    if (!note) return;
    try {
      note.onclick = null;
    } catch {
      // Ignore read-only handler failures.
    }
    if (shouldClose) {
      try {
        note.close?.();
      } catch {
        // Ignore notification close failures.
      }
    }
  };

  const reset = (): void => {
    activeScopeKey = null;
    hasBaseline = false;
    baselineCount = 0;
    lastNotifiedAt = null;
    detachActiveNotification(true);
  };

  return {
    update: (input: BackgroundNotifierUpdateInput): boolean => {
      if (disposed) return false;
      const count = normalizeUnreadCount(input.count);

      if (input.scopeKey !== activeScopeKey) {
        activeScopeKey = input.scopeKey;
        hasBaseline = false;
        baselineCount = 0;
        lastNotifiedAt = null;
        detachActiveNotification(true);
      }

      if (!input.scopeKey || !input.settled) {
        return false;
      }

      if (!hasBaseline) {
        hasBaseline = true;
        baselineCount = count;
        return false;
      }

      if (count <= baselineCount) {
        baselineCount = count;
        return false;
      }

      if (isDesktopFn()) {
        baselineCount = count;
        return false;
      }

      if (getVisibilityState() !== 'hidden') {
        baselineCount = count;
        return false;
      }

      const NotificationApi = getNotificationApi();
      if (!NotificationApi || NotificationApi.permission !== 'granted') {
        baselineCount = count;
        return false;
      }

      const route = notificationsRouteForOrg(input.orgSlug);
      if (!route) {
        baselineCount = count;
        return false;
      }

      const now = nowFn();
      if (lastNotifiedAt !== null && now - lastNotifiedAt < cooldownMs) {
        // Keep baselineCount at the last notified value so a deferred update after cooldown can still coalesce.
        return false;
      }

      let note: BrowserNotificationInstance;
      try {
        note = new NotificationApi(GENERIC_NOTIFICATION_TITLE, {
          body: genericNotificationBody(input.locale),
          tag: `ludy-unread-${input.orgSlug}`,
        });
      } catch {
        baselineCount = count;
        return false;
      }

      detachActiveNotification(false);
      activeNotification = note;
      baselineCount = count;
      lastNotifiedAt = now;

      note.onclick = () => {
        try {
          focusWindow();
        } catch {
          // Ignore focus failures.
        }
        try {
          note.close?.();
        } catch {
          // Ignore close failures.
        }
        if (activeNotification === note) {
          activeNotification = null;
        }
        try {
          options.onNavigate(route);
        } catch {
          // Ignore navigation errors from notification clicks.
        }
      };

      return true;
    },
    reset,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      reset();
    },
  };
}
