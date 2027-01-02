// SPDX-License-Identifier: AGPL-3.0-only
// Browser tab unread badge, PWA App Badging API, and content-free background notifications (#14114).
// Zero PII, message bodies, proposal titles, or amounts leave this module.
import { isSafeWorkspaceRoute } from './desktop-bridge.ts';
import {
  SW_SCOPE,
  deviceOf,
  ensureNotificationServiceWorker,
  notificationServiceWorkerSupported,
  waitForServiceWorkerUpdate,
} from './push.ts';

export const UNREAD_TITLE_PREFIX_MAX = 99;
export const BACKGROUND_NOTIFICATION_COOLDOWN_MS = 15_000;
export const BROWSER_NOTIFICATIONS_PREF_KEY = 'ludy.browser_notifications.enabled';
export const TAB_VISIBILITY_CHANNEL = 'ludy-tab-visibility';
export const APP_BADGE_CHANNEL = 'ludy-app-badge';
export const APP_BADGE_ZERO_CLEAR_GRACE_MS = 500;
export const SW_CAPABILITY_PING_MESSAGE = 'ludy-sw-capabilities';
export const SW_NOTIFICATION_PING_MESSAGE = 'ludy-notification-ping';
export const SW_NOTIFICATION_CLICK_MESSAGE = 'ludy-notification-click';
const SW_CAPABILITY_TIMEOUT_MS = 200;
const SW_CAPABILITY_TIMEOUT_MS_ANDROID = 4_000;
const SW_CAPABILITY_MIN_VERSION = 2;

const TAB_VISIBILITY_HEARTBEAT_MS = 30_000;
const TAB_VISIBILITY_TTL_MS = 90_000;
const UNREAD_TITLE_PREFIX_RE = /^(?:\(\d+\+?\)\s+)+/;
const GENERIC_NOTIFICATION_TITLE = 'Ludy';
const GENERIC_BODY_EN = 'You have new notifications waiting in Ludy';
const GENERIC_BODY_VI = 'Bạn có thông báo mới trong Ludy';

function normalizeUnreadCount(count: number): number {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

/** Reads the explicit per-device preference for background tab notifications (defaults to false). */
export function isBrowserNotificationsEnabled(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    return target?.getItem(BROWSER_NOTIFICATIONS_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

const prefListeners = new Set<() => void>();

function notifyPrefListeners(): void {
  for (const listener of Array.from(prefListeners)) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

/** Subscribes to same-tab and cross-tab changes to the browser notification preference. */
export function subscribeBrowserNotificationsEnabled(listener: () => void): () => void {
  prefListeners.add(listener);
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key === BROWSER_NOTIFICATIONS_PREF_KEY) {
      listener();
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage);
  }
  return () => {
    prefListeners.delete(listener);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage);
    }
  };
}

export type EnableBrowserNotificationsResult = 'enabled' | 'sw_failed' | 'unsupported';

/** Returns true when the user agent identifies an Android device (Chrome Android requires SW notifications). */
export function isAndroidBrowser(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  return deviceOf(ua).os === 'Android';
}

/**
 * Returns true when this browser can show local notifications.
 * Chrome Android throws on `new Notification()`, so Android requires Service Worker support.
 */
export function isLocalBrowserNotificationsSupported(options?: {
  readonly hasNotification?: boolean;
  readonly hasServiceWorker?: boolean;
  readonly userAgent?: string;
}): boolean {
  const hasNotification = options?.hasNotification ?? typeof Notification !== 'undefined';
  if (!hasNotification) return false;
  if (isAndroidBrowser(options?.userAgent)) {
    return options?.hasServiceWorker ?? notificationServiceWorkerSupported();
  }
  return true;
}

/**
 * Persists local browser notifications after permission is granted, registering and awaiting the
 * `/assets/` service worker independently of Web Push. On Android, refuses to persist enabled if
 * SW registration is unsupported or fails to produce an active worker.
 */
export async function activateBrowserNotifications(options?: {
  readonly hasNotification?: boolean;
  readonly hasServiceWorker?: boolean;
  readonly userAgent?: string;
  readonly ensureServiceWorker?: () => Promise<{ readonly active?: unknown } | undefined>;
  readonly shouldEnable?: () => boolean;
  readonly storage?: Pick<Storage, 'setItem' | 'removeItem'>;
}): Promise<EnableBrowserNotificationsResult> {
  const canEnable = options?.shouldEnable ?? (() => true);
  const hasNotification = options?.hasNotification ?? typeof Notification !== 'undefined';
  if (!hasNotification) {
    setBrowserNotificationsEnabled(false, options?.storage);
    return 'unsupported';
  }
  const android = isAndroidBrowser(options?.userAgent);
  const hasSw = options?.hasServiceWorker ?? notificationServiceWorkerSupported();
  if (!hasSw) {
    if (android) {
      setBrowserNotificationsEnabled(false, options?.storage);
      return 'unsupported';
    }
    if (canEnable()) setBrowserNotificationsEnabled(true, options?.storage);
    return 'enabled';
  }
  const ensure = options?.ensureServiceWorker ?? ensureNotificationServiceWorker;
  try {
    const reg = await ensure();
    if (!canEnable()) return 'enabled';
    if (!reg || !reg.active) {
      if (android) {
        setBrowserNotificationsEnabled(false, options?.storage);
        return 'sw_failed';
      }
      setBrowserNotificationsEnabled(true, options?.storage);
      return 'enabled';
    }
    setBrowserNotificationsEnabled(true, options?.storage);
    return 'enabled';
  } catch {
    if (!canEnable()) return 'enabled';
    if (android) {
      setBrowserNotificationsEnabled(false, options?.storage);
      return 'sw_failed';
    }
    setBrowserNotificationsEnabled(true, options?.storage);
    return 'enabled';
  }
}

/** Persists the explicit per-device preference for background tab notifications. */
export function setBrowserNotificationsEnabled(
  enabled: boolean,
  storage?: Pick<Storage, 'setItem' | 'removeItem'>,
): void {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    if (!target) return;
    if (enabled) target.setItem(BROWSER_NOTIFICATIONS_PREF_KEY, '1');
    else target.removeItem(BROWSER_NOTIFICATIONS_PREF_KEY);
    notifyPrefListeners();
  } catch {
    // Ignore storage failures in private browsing or restricted contexts.
  }
}

/** Strips one or more leading unread count prefixes such as "(3) " or "(99+) ". */
export function stripUnreadTitlePrefix(title: string): string {
  return typeof title === 'string' ? title.replace(UNREAD_TITLE_PREFIX_RE, '') : '';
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
  let titleObserver: MutationObserver | null = null;
  let headObserver: MutationObserver | null = null;
  let observedTitleEl: Element | null = null;

  const readTitleElement = (): Element | null =>
    typeof targetDoc.querySelector === 'function' ? targetDoc.querySelector('title') : null;

  const readBaseTitle = (): string => {
    const raw = targetDoc.title;
    if (typeof raw !== 'string') return '';
    if (barePrefixWritten !== null && raw === barePrefixWritten) {
      return '';
    }
    return raw;
  };

  const writeTitle = (next: string, isBarePrefix: boolean): void => {
    if (typeof targetDoc.title !== 'string') {
      barePrefixWritten = null;
      return;
    }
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

  const detachTitleObserver = (): void => {
    if (!titleObserver) return;
    try {
      titleObserver.disconnect();
    } catch {
      // Ignore observer teardown errors.
    }
    titleObserver = null;
  };

  const detachHeadObserver = (): void => {
    if (!headObserver) return;
    try {
      headObserver.disconnect();
    } catch {
      // Ignore observer teardown errors.
    }
    headObserver = null;
  };

  const attachTitleObserver = (titleEl: Element): void => {
    detachTitleObserver();
    if (typeof MutationObserver !== 'function') return;
    try {
      titleObserver = new MutationObserver(() => {
        if (disposed || writing) return;
        apply();
      });
      titleObserver.observe(titleEl, { childList: true, subtree: true, characterData: true });
    } catch {
      titleObserver = null;
    }
  };

  const attachHeadObserver = (shallow: boolean): void => {
    detachHeadObserver();
    if (!targetDoc.head || typeof MutationObserver !== 'function') return;
    try {
      headObserver = new MutationObserver(() => {
        if (disposed || writing) return;
        const nextTitleEl = readTitleElement();
        if (shallow) {
          if (nextTitleEl === observedTitleEl) return;
          observedTitleEl = nextTitleEl;
          if (nextTitleEl) {
            attachTitleObserver(nextTitleEl);
            apply();
          } else {
            detachTitleObserver();
            attachHeadObserver(false);
          }
          return;
        }
        if (nextTitleEl) {
          observedTitleEl = nextTitleEl;
          attachTitleObserver(nextTitleEl);
          attachHeadObserver(true);
        }
        apply();
      });
      headObserver.observe(
        targetDoc.head,
        shallow ? { childList: true } : { childList: true, subtree: true, characterData: true },
      );
    } catch {
      headObserver = null;
    }
  };

  const initialTitleEl = readTitleElement();
  if (initialTitleEl) {
    observedTitleEl = initialTitleEl;
    attachTitleObserver(initialTitleEl);
    attachHeadObserver(true);
  } else {
    attachHeadObserver(false);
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
      detachTitleObserver();
      detachHeadObserver();
      observedTitleEl = null;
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

export interface VisibilityChannelLike {
  postMessage: (message: unknown) => void;
  addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
  removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
  close: () => void;
}

export interface TabVisibilityTracker {
  hasOtherVisibleTab: () => boolean;
  dispose: () => void;
}

interface TabVisibilityMessage {
  readonly type: 'visible' | 'hidden' | 'query';
  readonly tabId: string;
  readonly at?: number;
}

function isTabVisibilityMessage(value: unknown): value is TabVisibilityMessage {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.type === 'visible' || candidate.type === 'hidden' || candidate.type === 'query') &&
    typeof candidate.tabId === 'string' &&
    candidate.tabId.length > 0 &&
    (candidate.at === undefined || (typeof candidate.at === 'number' && Number.isFinite(candidate.at)))
  );
}

/**
 * Shares tab visibility across same-origin Ludy tabs via BroadcastChannel so a hidden tab
 * stays quiet while another Ludy tab is actively visible.
 */
export function createTabVisibilityTracker(options?: {
  readonly getVisibilityState?: () => DocumentVisibilityState | string | undefined;
  readonly createChannel?: () => VisibilityChannelLike | null;
  readonly now?: () => number;
  readonly tabId?: string;
}): TabVisibilityTracker {
  const getVisibilityState = options?.getVisibilityState ?? defaultVisibilityState;
  const nowFn = options?.now ?? (() => Date.now());
  const tabId = options?.tabId ?? `${nowFn().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  let channel: VisibilityChannelLike | null = null;
  try {
    channel = options?.createChannel
      ? options.createChannel()
      : typeof BroadcastChannel === 'function'
        ? new BroadcastChannel(TAB_VISIBILITY_CHANNEL)
        : null;
  } catch {
    channel = null;
  }

  if (!channel) {
    return {
      hasOtherVisibleTab: () => false,
      dispose: () => undefined,
    };
  }

  const visibleTabs = new Map<string, number>();
  let disposed = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const post = (message: TabVisibilityMessage): void => {
    try {
      channel?.postMessage(message);
    } catch {
      // Ignore closed or unsupported BroadcastChannel errors.
    }
  };

  const announceState = (): void => {
    if (disposed) return;
    if (getVisibilityState() === 'visible') {
      post({ type: 'visible', tabId, at: nowFn() });
    } else {
      post({ type: 'hidden', tabId });
      post({ type: 'query', tabId });
    }
  };

  const onMessage = (event: MessageEvent): void => {
    if (disposed || !isTabVisibilityMessage(event.data)) return;
    const msg = event.data;
    if (msg.tabId === tabId) return;
    if (msg.type === 'visible') {
      visibleTabs.set(msg.tabId, msg.at ?? nowFn());
    } else if (msg.type === 'query') {
      if (getVisibilityState() === 'visible') {
        post({ type: 'visible', tabId, at: nowFn() });
      }
    } else {
      visibleTabs.delete(msg.tabId);
    }
  };

  const onPageHide = (): void => {
    post({ type: 'hidden', tabId });
  };

  const onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) announceState();
  };

  try {
    channel.addEventListener('message', onMessage);
  } catch {
    try {
      channel.close();
    } catch {
      // Ignore close errors during fallback cleanup.
    }
    channel = null;
    return {
      hasOtherVisibleTab: () => false,
      dispose: () => undefined,
    };
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', announceState);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
  }

  announceState();
  heartbeatTimer = setInterval(() => {
    if (getVisibilityState() === 'visible') {
      post({ type: 'visible', tabId, at: nowFn() });
    }
  }, TAB_VISIBILITY_HEARTBEAT_MS);

  return {
    hasOtherVisibleTab: () => {
      const now = nowFn();
      for (const [id, seenAt] of visibleTabs) {
        if (now - seenAt > TAB_VISIBILITY_TTL_MS) {
          visibleTabs.delete(id);
        }
      }
      return visibleTabs.size > 0;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', announceState);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
      }
      post({ type: 'hidden', tabId });
      try {
        channel?.removeEventListener('message', onMessage);
        channel?.close();
      } catch {
        // Ignore teardown errors.
      }
      channel = null;
      visibleTabs.clear();
    },
  };
}

export interface AppBadgeCoordinatorOptions {
  readonly isDesktop?: () => boolean;
  readonly nav?: BadgeNavigator;
  readonly createChannel?: () => VisibilityChannelLike | null;
  readonly now?: () => number;
  readonly tabId?: string;
}

export interface AppBadgeCoordinator {
  update: (count: number, scopeKey?: string) => void;
  dispose: () => void;
}

interface AppBadgeMessage {
  readonly type: 'state' | 'remove' | 'query';
  readonly tabId: string;
  readonly scopeKey?: string;
  readonly count?: number;
  readonly at?: number;
}

function isAppBadgeMessage(value: unknown): value is AppBadgeMessage {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.type === 'state' || candidate.type === 'remove' || candidate.type === 'query') &&
    typeof candidate.tabId === 'string' &&
    candidate.tabId.length > 0 &&
    (candidate.scopeKey === undefined || typeof candidate.scopeKey === 'string') &&
    (candidate.count === undefined || (typeof candidate.count === 'number' && Number.isFinite(candidate.count))) &&
    (candidate.at === undefined || (typeof candidate.at === 'number' && Number.isFinite(candidate.at)))
  );
}

/**
 * Coordinates the shared PWA app icon badge across same-origin Ludy windows via BroadcastChannel
 * so unmounting or clearing one window does not wipe the badge while another window for the same
 * scope still reports unread items.
 */
export function createAppBadgeCoordinator(options?: AppBadgeCoordinatorOptions): AppBadgeCoordinator {
  const isDesktopFn = options?.isDesktop ?? (() => false);
  const nav = options?.nav;
  const nowFn = options?.now ?? (() => Date.now());
  const tabId = options?.tabId ?? `${nowFn().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  let myCount = 0;
  let myScopeKey = '';
  let hasPositiveLocalBadge = false;
  let disposed = false;
  let pendingZeroClearTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingZeroTimer = (): void => {
    if (pendingZeroClearTimer !== null) {
      clearTimeout(pendingZeroClearTimer);
      pendingZeroClearTimer = null;
    }
  };

  const fallbackController = (): AppBadgeCoordinator => ({
    update: (count: number, scopeKey = '') => {
      if (disposed) return;
      myCount = normalizeUnreadCount(count);
      myScopeKey = scopeKey;
      syncNavigatorAppBadge(myCount, isDesktopFn(), nav);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      syncNavigatorAppBadge(0, isDesktopFn(), nav);
    },
  });

  if (!options?.createChannel && isDesktopFn()) {
    return {
      update: () => undefined,
      dispose: () => undefined,
    };
  }

  let channel: VisibilityChannelLike | null = null;
  try {
    channel = options?.createChannel
      ? options.createChannel()
      : typeof BroadcastChannel === 'function'
        ? new BroadcastChannel(APP_BADGE_CHANNEL)
        : null;
  } catch {
    channel = null;
  }

  if (!channel) {
    return fallbackController();
  }

  const siblingUnread = new Map<string, { scopeKey: string; count: number; at: number }>();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const post = (message: AppBadgeMessage): void => {
    try {
      channel?.postMessage(message);
    } catch {
      // Ignore closed or unsupported BroadcastChannel errors.
    }
  };

  const hasOtherUnreadTab = (scopeKey: string): boolean => {
    const now = nowFn();
    for (const [id, entry] of siblingUnread) {
      if (now - entry.at > TAB_VISIBILITY_TTL_MS || entry.count <= 0) {
        siblingUnread.delete(id);
        continue;
      }
      if (!scopeKey || !entry.scopeKey || entry.scopeKey === scopeKey) {
        return true;
      }
    }
    return false;
  };

  const onMessage = (event: MessageEvent): void => {
    if (disposed || !isAppBadgeMessage(event.data)) return;
    const msg = event.data;
    if (msg.tabId === tabId) return;
    if (msg.type === 'state') {
      const count = normalizeUnreadCount(msg.count ?? 0);
      if (count > 0) {
        siblingUnread.set(msg.tabId, {
          scopeKey: msg.scopeKey ?? '',
          count,
          at: msg.at ?? nowFn(),
        });
        const incomingScope = msg.scopeKey ?? '';
        if (!myScopeKey || !incomingScope || incomingScope === myScopeKey) {
          clearPendingZeroTimer();
        }
      } else {
        const removed = siblingUnread.delete(msg.tabId);
        if (removed && !isDesktopFn()) {
          if (myCount > 0) {
            syncNavigatorAppBadge(myCount, false, nav);
          } else if (!hasOtherUnreadTab(myScopeKey)) {
            clearPendingZeroTimer();
            syncNavigatorAppBadge(0, false, nav);
          }
        }
      }
    } else if (msg.type === 'query') {
      if (myCount > 0) {
        post({ type: 'state', tabId, scopeKey: myScopeKey, count: myCount, at: nowFn() });
      }
    } else {
      const removed = siblingUnread.delete(msg.tabId);
      if (removed && !isDesktopFn()) {
        if (myCount > 0) {
          syncNavigatorAppBadge(myCount, false, nav);
        } else if (!hasOtherUnreadTab(myScopeKey)) {
          clearPendingZeroTimer();
          syncNavigatorAppBadge(0, false, nav);
        }
      }
    }
  };

  const onPageHide = (): void => {
    post({ type: 'remove', tabId });
  };

  const onPageShow = (event: PageTransitionEvent): void => {
    if (disposed || !event.persisted || isDesktopFn()) return;
    siblingUnread.clear();
    post({ type: 'query', tabId });
    if (myCount > 0) {
      post({ type: 'state', tabId, scopeKey: myScopeKey, count: myCount, at: nowFn() });
      syncNavigatorAppBadge(myCount, false, nav);
    }
  };

  try {
    channel.addEventListener('message', onMessage);
  } catch {
    try {
      channel.close();
    } catch {
      // Ignore close errors during fallback cleanup.
    }
    channel = null;
    return fallbackController();
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
  }

  post({ type: 'query', tabId });
  heartbeatTimer = setInterval(() => {
    if (disposed || isDesktopFn()) return;
    if (myCount > 0) {
      post({ type: 'state', tabId, scopeKey: myScopeKey, count: myCount, at: nowFn() });
    } else if (siblingUnread.size > 0 && !hasOtherUnreadTab(myScopeKey)) {
      clearPendingZeroTimer();
      syncNavigatorAppBadge(0, false, nav);
    }
  }, TAB_VISIBILITY_HEARTBEAT_MS);

  return {
    update: (count: number, scopeKey = '') => {
      if (disposed) return;
      const normalized = normalizeUnreadCount(count);
      const hadPositive = hasPositiveLocalBadge;
      myCount = normalized;
      myScopeKey = scopeKey;
      if (isDesktopFn()) {
        clearPendingZeroTimer();
        return;
      }
      if (normalized > 0) {
        hasPositiveLocalBadge = true;
        clearPendingZeroTimer();
        post({ type: 'state', tabId, scopeKey: myScopeKey, count: normalized, at: nowFn() });
        syncNavigatorAppBadge(normalized, false, nav);
      } else {
        hasPositiveLocalBadge = false;
        post({ type: 'remove', tabId });
        if (hadPositive) {
          clearPendingZeroTimer();
          if (!hasOtherUnreadTab(myScopeKey)) {
            syncNavigatorAppBadge(0, false, nav);
          }
        } else if (pendingZeroClearTimer === null) {
          // Defer the initial zero clear briefly after query so a newly opened tab cannot wipe
          // another tab's badge before async BroadcastChannel replies arrive, while still clearing
          // stale badges left over from an earlier closed session.
          pendingZeroClearTimer = setTimeout(() => {
            pendingZeroClearTimer = null;
            if (disposed || myCount > 0 || isDesktopFn()) return;
            if (!hasOtherUnreadTab(myScopeKey)) {
              syncNavigatorAppBadge(0, false, nav);
            }
          }, APP_BADGE_ZERO_CLEAR_GRACE_MS);
        }
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearPendingZeroTimer();
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
      }
      post({ type: 'remove', tabId });
      try {
        channel?.removeEventListener('message', onMessage);
        channel?.close();
      } catch {
        // Ignore teardown errors.
      }
      channel = null;
      const hadPositive = hasPositiveLocalBadge;
      hasPositiveLocalBadge = false;
      const keepBadge = hasOtherUnreadTab(myScopeKey);
      siblingUnread.clear();
      if (hadPositive && !keepBadge && !isDesktopFn()) {
        syncNavigatorAppBadge(0, false, nav);
      }
    },
  };
}

export interface BrowserNotificationInstance {
  onclick: (() => unknown) | null;
  close?: () => void;
}

export interface BrowserNotificationConstructor {
  readonly permission: NotificationPermission | string;
  new (title: string, options?: NotificationOptions): BrowserNotificationInstance;
}

export interface ServiceWorkerActiveLike {
  readonly postMessage?: (message: unknown, transfer?: Transferable[]) => void;
}

export interface ServiceWorkerRegistrationLike {
  readonly active?: ServiceWorkerActiveLike | unknown;
  readonly installing?: ServiceWorkerActiveLike | unknown;
  readonly waiting?: ServiceWorkerActiveLike | unknown;
  readonly showNotification?: (title: string, options?: NotificationOptions) => Promise<void> | void;
  readonly getNotifications?: (filter?: { tag?: string }) => Promise<ReadonlyArray<{ close?: () => void }>>;
  readonly update?: () => Promise<void> | void;
}

const swCapabilityCache = new WeakMap<object, boolean>();

function verifySwNotificationsCapability(
  activeWorker: unknown,
  timeoutMs = SW_CAPABILITY_TIMEOUT_MS,
): Promise<boolean> {
  if (!activeWorker || typeof activeWorker !== 'object') return Promise.resolve(false);
  const cached = swCapabilityCache.get(activeWorker);
  if (cached === true) return Promise.resolve(true);
  const worker = activeWorker as ServiceWorkerActiveLike;
  const postMessage = worker.postMessage;
  if (typeof postMessage !== 'function' || typeof MessageChannel !== 'function') {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const channel = new MessageChannel();
    let done = false;
    const finish = (supported: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        channel.port1.close();
      } catch {
        // Ignore port close errors.
      }
      if (supported) swCapabilityCache.set(activeWorker, true);
      resolve(supported);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    channel.port1.onmessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      const ok =
        Boolean(data) &&
        typeof data === 'object' &&
        data?.notifications === true &&
        typeof data.version === 'number' &&
        data.version >= SW_CAPABILITY_MIN_VERSION;
      finish(ok);
    };
    try {
      postMessage.call(worker, { type: SW_CAPABILITY_PING_MESSAGE }, [channel.port2]);
    } catch {
      finish(false);
    }
  });
}

export interface ServiceWorkerContainerLike {
  readonly getRegistration?: (scope?: string) => Promise<ServiceWorkerRegistrationLike | undefined>;
  readonly addEventListener?: (type: 'message', listener: (event: MessageEvent) => void) => void;
  readonly removeEventListener?: (type: 'message', listener: (event: MessageEvent) => void) => void;
}

export interface BackgroundBrowserNotifierOptions {
  readonly isDesktop?: () => boolean;
  readonly isAndroid?: () => boolean;
  readonly isEnabled?: () => boolean;
  readonly isPushSubscribed?: () => boolean;
  readonly hasOtherVisibleTab?: () => boolean;
  readonly getVisibilityState?: () => DocumentVisibilityState | string | undefined;
  readonly getNotificationApi?: () => BrowserNotificationConstructor | undefined;
  readonly getServiceWorkerContainer?: () => ServiceWorkerContainerLike | undefined;
  readonly ensureServiceWorker?: () => Promise<ServiceWorkerRegistrationLike | undefined>;
  readonly focusWindow?: () => void;
  readonly onNavigate: (route: string) => void;
  readonly now?: () => number;
  readonly cooldownMs?: number;
}

export interface BackgroundNotifierUpdateInput {
  readonly scopeKey: string;
  readonly orgSlug: string;
  readonly count: number;
  readonly workCount?: number;
  readonly socialCount?: number;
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

function defaultServiceWorkerContainer(): ServiceWorkerContainerLike | undefined {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator
    ? (navigator.serviceWorker as unknown as ServiceWorkerContainerLike)
    : undefined;
}

async function defaultEnsureServiceWorker(): Promise<ServiceWorkerRegistrationLike | undefined> {
  if (!notificationServiceWorkerSupported()) return undefined;
  return (await ensureNotificationServiceWorker()) as unknown as ServiceWorkerRegistrationLike;
}

function defaultFocusWindow(): void {
  if (typeof window !== 'undefined' && typeof window.focus === 'function') {
    window.focus();
  }
}

function genericNotificationBody(locale: string): string {
  return locale === 'en' ? GENERIC_BODY_EN : GENERIC_BODY_VI;
}

function notificationsRouteForOrg(orgSlug: string, socialOnly: boolean): string | null {
  if (!orgSlug) return null;
  const suffix = socialOnly ? 'social/notifications' : 'notifications';
  const route = `/${encodeURIComponent(orgSlug)}/${suffix}`;
  return isSafeWorkspaceRoute(route) ? route : null;
}

/**
 * Fires strictly content-free background browser notifications when unread counts rise
 * above a settled per-scope baseline while the user opted in on this device, no Ludy tab
 * is visible, permission is granted, and Web Push is not already subscribed for the org.
 * Tracks work and social buckets separately so mixed-direction updates never hide a rise,
 * and uses a trailing cooldown timer while cancelling false alerts on decreases.
 */
export function createBackgroundBrowserNotifier(
  options: BackgroundBrowserNotifierOptions,
): BackgroundBrowserNotifier {
  const isDesktopFn = options.isDesktop ?? (() => false);
  const isAndroidFn = options.isAndroid ?? isAndroidBrowser;
  const isEnabledFn = options.isEnabled ?? isBrowserNotificationsEnabled;
  const isPushSubscribedFn = options.isPushSubscribed ?? (() => false);
  const hasOtherVisibleTabFn = options.hasOtherVisibleTab ?? (() => false);
  const getVisibilityState = options.getVisibilityState ?? defaultVisibilityState;
  const getNotificationApi = options.getNotificationApi ?? defaultNotificationApi;
  const getServiceWorkerContainer = options.getServiceWorkerContainer ?? defaultServiceWorkerContainer;
  const ensureServiceWorker =
    options.ensureServiceWorker ??
    (!options.getServiceWorkerContainer ? defaultEnsureServiceWorker : undefined);
  const focusWindow = options.focusWindow ?? defaultFocusWindow;
  const nowFn = options.now ?? (() => Date.now());
  const cooldownMs =
    typeof options.cooldownMs === 'number' && Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0
      ? options.cooldownMs
      : BACKGROUND_NOTIFICATION_COOLDOWN_MS;

  let activeScopeKey: string | null = null;
  let hasBaseline = false;
  let baselineWorkCount = 0;
  let baselineSocialCount = 0;
  let lastObservedWorkCount = 0;
  let lastObservedSocialCount = 0;
  let lastNotifiedAt: number | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingInput: { orgSlug: string; locale: string } | null = null;
  let swDispatchSeq = 0;
  let swDispatchInFlight = false;
  let latestSwTarget: { orgSlug: string; locale: string } | null = null;
  let disposed = false;
  let activeNotification: BrowserNotificationInstance | null = null;
  let activeSwNotification: { reg: ServiceWorkerRegistrationLike; tag: string } | null = null;

  const closeSwNotificationsByTag = (reg: ServiceWorkerRegistrationLike, tag: string): void => {
    if (typeof reg.getNotifications !== 'function') return;
    try {
      const pending = reg.getNotifications({ tag });
      if (pending && typeof pending.then === 'function') {
        void pending
          .then((list) => {
            for (const note of list) {
              try {
                note.close?.();
              } catch {
                // Ignore individual notification close errors.
              }
            }
          })
          .catch(() => undefined);
      }
    } catch {
      // Ignore getNotifications failures.
    }
  };

  const syncBaselineToObserved = (): void => {
    baselineWorkCount = lastObservedWorkCount;
    baselineSocialCount = lastObservedSocialCount;
  };

  const hasPendingBucketIncrease = (): boolean =>
    lastObservedWorkCount > baselineWorkCount || lastObservedSocialCount > baselineSocialCount;

  const isSuppressedByGuards = (): boolean =>
    isDesktopFn() ||
    !isEnabledFn() ||
    isPushSubscribedFn() ||
    getVisibilityState() !== 'hidden' ||
    hasOtherVisibleTabFn();

  const clearPendingTimer = (): void => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    pendingInput = null;
  };

  const cancelInFlightSwDispatch = (): void => {
    swDispatchSeq += 1;
    swDispatchInFlight = false;
    latestSwTarget = null;
  };

  const detachActiveNotification = (shouldClose: boolean): void => {
    const note = activeNotification;
    activeNotification = null;
    if (note) {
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
    }
    const swNote = activeSwNotification;
    activeSwNotification = null;
    if (shouldClose && swNote) {
      closeSwNotificationsByTag(swNote.reg, swNote.tag);
    }
  };

  const showViaConstructor = (orgSlug: string, locale: string, route: string): boolean => {
    const NotificationApi = getNotificationApi();
    if (!NotificationApi || NotificationApi.permission !== 'granted') {
      syncBaselineToObserved();
      clearPendingTimer();
      return false;
    }

    let note: BrowserNotificationInstance;
    try {
      const notificationOptions = {
        body: genericNotificationBody(locale),
        tag: `ludy-unread-${orgSlug}`,
        renotify: true,
      } as NotificationOptions;
      note = new NotificationApi(GENERIC_NOTIFICATION_TITLE, notificationOptions);
    } catch {
      syncBaselineToObserved();
      clearPendingTimer();
      return false;
    }

    clearPendingTimer();
    detachActiveNotification(false);
    activeNotification = note;
    syncBaselineToObserved();
    lastNotifiedAt = nowFn();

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
  };

  const fireNotification = (orgSlug: string, locale: string): boolean => {
    if (disposed || !hasBaseline) return false;

    if (isSuppressedByGuards()) {
      syncBaselineToObserved();
      clearPendingTimer();
      return false;
    }

    const NotificationApi = getNotificationApi();
    if (!NotificationApi || NotificationApi.permission !== 'granted') {
      syncBaselineToObserved();
      clearPendingTimer();
      return false;
    }

    const socialOnly =
      lastObservedSocialCount > baselineSocialCount && lastObservedWorkCount <= baselineWorkCount;
    const route = notificationsRouteForOrg(orgSlug, socialOnly);
    if (!route) {
      syncBaselineToObserved();
      clearPendingTimer();
      return false;
    }

    const swContainer = getServiceWorkerContainer();
    if (!swContainer || typeof swContainer.getRegistration !== 'function') {
      return showViaConstructor(orgSlug, locale, route);
    }

    latestSwTarget = { orgSlug, locale };
    if (swDispatchInFlight) return false;
    swDispatchInFlight = true;
    const seq = ++swDispatchSeq;

    let regPromise: Promise<ServiceWorkerRegistrationLike | undefined>;
    try {
      regPromise = Promise.resolve(swContainer.getRegistration(SW_SCOPE)).catch(() => undefined);
    } catch {
      regPromise = Promise.resolve(undefined);
    }

    const fallbackFromAsync = (): void => {
      if (seq !== swDispatchSeq || disposed || !hasBaseline) return;
      if (isSuppressedByGuards() || !hasPendingBucketIncrease()) {
        syncBaselineToObserved();
        clearPendingTimer();
        return;
      }
      const target = latestSwTarget ?? { orgSlug, locale };
      const latestSocialOnly =
        lastObservedSocialCount > baselineSocialCount && lastObservedWorkCount <= baselineWorkCount;
      const latestRoute = notificationsRouteForOrg(target.orgSlug, latestSocialOnly);
      if (!latestRoute) {
        syncBaselineToObserved();
        clearPendingTimer();
        return;
      }
      showViaConstructor(target.orgSlug, target.locale, latestRoute);
    };

    void regPromise
      .then(async (reg) => {
        if (seq !== swDispatchSeq || disposed || !hasBaseline) return;
        if (isSuppressedByGuards() || !hasPendingBucketIncrease()) {
          syncBaselineToObserved();
          clearPendingTimer();
          return;
        }
        const latestApi = getNotificationApi();
        if (!latestApi || latestApi.permission !== 'granted') {
          syncBaselineToObserved();
          clearPendingTimer();
          return;
        }
        let activeReg = reg;
        if ((!activeReg || !activeReg.active) && ensureServiceWorker) {
          try {
            activeReg = await ensureServiceWorker();
          } catch {
            activeReg = reg;
          }
          if (seq !== swDispatchSeq || disposed || !hasBaseline) return;
          if (isSuppressedByGuards() || !hasPendingBucketIncrease()) {
            syncBaselineToObserved();
            clearPendingTimer();
            return;
          }
          const postRegisterApi = getNotificationApi();
          if (!postRegisterApi || postRegisterApi.permission !== 'granted') {
            syncBaselineToObserved();
            clearPendingTimer();
            return;
          }
        }
        const target = latestSwTarget ?? { orgSlug, locale };
        const latestSocialOnly =
          lastObservedSocialCount > baselineSocialCount && lastObservedWorkCount <= baselineWorkCount;
        const latestRoute = notificationsRouteForOrg(target.orgSlug, latestSocialOnly);
        if (!latestRoute) {
          syncBaselineToObserved();
          clearPendingTimer();
          return;
        }
        let notifyReg = activeReg;
        if (notifyReg && notifyReg.active && typeof notifyReg.showNotification === 'function') {
          const isAndroid = isAndroidFn();
          const pingTimeoutMs = isAndroid ? SW_CAPABILITY_TIMEOUT_MS_ANDROID : SW_CAPABILITY_TIMEOUT_MS;
          let supportsClick = await verifySwNotificationsCapability(notifyReg.active, pingTimeoutMs);
          if (seq !== swDispatchSeq || disposed || !hasBaseline) return;
          if (isSuppressedByGuards() || !hasPendingBucketIncrease()) {
            syncBaselineToObserved();
            clearPendingTimer();
            return;
          }
          if (!supportsClick) {
            if (isAndroid && typeof notifyReg.update === 'function') {
              try {
                await Promise.resolve(notifyReg.update());
              } catch {
                // Ignore update failures; try refreshing the registration once before falling back.
              }
              if (seq !== swDispatchSeq || disposed || !hasBaseline) return;
              if (isSuppressedByGuards() || !hasPendingBucketIncrease()) {
                syncBaselineToObserved();
                clearPendingTimer();
                return;
              }
              let refreshedReg: ServiceWorkerRegistrationLike | undefined;
              try {
                refreshedReg = ensureServiceWorker
                  ? await ensureServiceWorker()
                  : await Promise.resolve(swContainer.getRegistration?.(SW_SCOPE));
              } catch {
                refreshedReg = undefined;
              }
              if (seq !== swDispatchSeq || disposed || !hasBaseline) return;
              if (isSuppressedByGuards() || !hasPendingBucketIncrease()) {
                syncBaselineToObserved();
                clearPendingTimer();
                return;
              }
              const candidateReg = refreshedReg ?? notifyReg;
              try {
                await waitForServiceWorkerUpdate(candidateReg);
              } catch {
                // Ignore update activation failure/timeout; fall through cleanly below.
              }
              if (seq !== swDispatchSeq || disposed || !hasBaseline) return;
              if (isSuppressedByGuards() || !hasPendingBucketIncrease()) {
                syncBaselineToObserved();
                clearPendingTimer();
                return;
              }
              // Re-ping once even if candidateReg.active matches the prior worker so a slow cold-start
              // worker that missed the first ping or a waiting/swapped registration can still deliver.
              if (candidateReg.active && typeof candidateReg.showNotification === 'function') {
                notifyReg = candidateReg;
                supportsClick = await verifySwNotificationsCapability(notifyReg.active, pingTimeoutMs);
                if (seq !== swDispatchSeq || disposed || !hasBaseline) return;
                if (isSuppressedByGuards() || !hasPendingBucketIncrease()) {
                  syncBaselineToObserved();
                  clearPendingTimer();
                  return;
                }
              }
            } else if (typeof notifyReg.update === 'function') {
              try {
                void Promise.resolve(notifyReg.update()).catch(() => undefined);
              } catch {
                // Ignore update failures; fall back to constructor now.
              }
            }
            if (!supportsClick) {
              fallbackFromAsync();
              return;
            }
          }
          const postPingApi = getNotificationApi();
          if (!postPingApi || postPingApi.permission !== 'granted') {
            syncBaselineToObserved();
            clearPendingTimer();
            return;
          }
          const latestTarget = latestSwTarget ?? target;
          const postPingSocialOnly =
            lastObservedSocialCount > baselineSocialCount && lastObservedWorkCount <= baselineWorkCount;
          const postPingRoute = notificationsRouteForOrg(latestTarget.orgSlug, postPingSocialOnly);
          if (!postPingRoute) {
            syncBaselineToObserved();
            clearPendingTimer();
            return;
          }
          const tag = `ludy-unread-${latestTarget.orgSlug}`;
          const showNotification = notifyReg.showNotification;
          if (typeof showNotification !== 'function') {
            fallbackFromAsync();
            return;
          }
          try {
            await showNotification.call(notifyReg, GENERIC_NOTIFICATION_TITLE, {
              body: genericNotificationBody(latestTarget.locale),
              tag,
              icon: '/assets/icon-192.png',
              renotify: true,
              data: { path: postPingRoute },
            } as NotificationOptions);
            if (seq !== swDispatchSeq || disposed) {
              // Scope changed or notifier disposed while showNotification was resolving: close the stale alert.
              closeSwNotificationsByTag(notifyReg, tag);
              return;
            }
            clearPendingTimer();
            const prevSw = activeSwNotification;
            activeSwNotification = null;
            // Only close the previous SW alert if it used a different tag; reusing the same tag
            // already replaces it in place, and getNotifications({ tag }) would close the new alert.
            if (prevSw && prevSw.tag !== tag) {
              closeSwNotificationsByTag(prevSw.reg, prevSw.tag);
            }
            detachActiveNotification(true);
            activeSwNotification = { reg: notifyReg, tag };
            syncBaselineToObserved();
            lastNotifiedAt = nowFn();
            return;
          } catch {
            fallbackFromAsync();
            return;
          }
        }
        showViaConstructor(target.orgSlug, target.locale, latestRoute);
      })
      .catch(() => {
        fallbackFromAsync();
      })
      .finally(() => {
        if (seq === swDispatchSeq) {
          swDispatchInFlight = false;
          latestSwTarget = null;
        }
      });

    return false;
  };

  const scheduleTrailingTimer = (remainingMs: number, orgSlug: string, locale: string): void => {
    pendingInput = { orgSlug, locale };
    if (pendingTimer !== null) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      const target = pendingInput;
      pendingInput = null;
      if (disposed || !target || !hasBaseline) return;
      if (!hasPendingBucketIncrease()) {
        syncBaselineToObserved();
        return;
      }
      fireNotification(target.orgSlug, target.locale);
    }, Math.max(0, remainingMs));
  };

  const onVisibilityChange = (): void => {
    if (disposed || getVisibilityState() === 'hidden') return;
    if (pendingTimer !== null || swDispatchInFlight) {
      clearPendingTimer();
      cancelInFlightSwDispatch();
      if (hasBaseline) {
        syncBaselineToObserved();
      }
    }
  };

  const onSwMessage = (event: MessageEvent): void => {
    if (disposed || isDesktopFn()) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return;
    const path = data.path;
    if (typeof path !== 'string' || !isSafeWorkspaceRoute(path)) return;
    if (data.type === SW_NOTIFICATION_PING_MESSAGE) {
      try {
        event.ports?.[0]?.postMessage({ ack: true });
      } catch {
        // Ignore acknowledgement port errors.
      }
      return;
    }
    if (data.type !== SW_NOTIFICATION_CLICK_MESSAGE) return;
    try {
      event.ports?.[0]?.postMessage({ ack: true });
    } catch {
      // Ignore acknowledgement port errors.
    }
    try {
      focusWindow();
    } catch {
      // Ignore focus failures.
    }
    try {
      options.onNavigate(path);
    } catch {
      // Ignore navigation errors from service worker notification clicks.
    }
  };

  const swMessageContainer = getServiceWorkerContainer();
  const listenSwMessages =
    swMessageContainer !== undefined &&
    typeof swMessageContainer.addEventListener === 'function' &&
    typeof swMessageContainer.removeEventListener === 'function';
  if (listenSwMessages && swMessageContainer?.addEventListener) {
    try {
      swMessageContainer.addEventListener('message', onSwMessage);
    } catch {
      // Ignore unsupported serviceWorker message listener errors.
    }
  }

  const listenVisibility =
    !options.getVisibilityState &&
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function';
  if (listenVisibility) {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const reset = (): void => {
    clearPendingTimer();
    cancelInFlightSwDispatch();
    activeScopeKey = null;
    hasBaseline = false;
    baselineWorkCount = 0;
    baselineSocialCount = 0;
    lastObservedWorkCount = 0;
    lastObservedSocialCount = 0;
    lastNotifiedAt = null;
    detachActiveNotification(true);
  };

  return {
    update: (input: BackgroundNotifierUpdateInput): boolean => {
      if (disposed) return false;
      const hasSplitCounts = input.workCount !== undefined || input.socialCount !== undefined;
      const workCount = hasSplitCounts
        ? normalizeUnreadCount(input.workCount ?? 0)
        : normalizeUnreadCount(input.count);
      const socialCount = hasSplitCounts ? normalizeUnreadCount(input.socialCount ?? 0) : 0;

      if (input.scopeKey !== activeScopeKey) {
        clearPendingTimer();
        cancelInFlightSwDispatch();
        activeScopeKey = input.scopeKey;
        hasBaseline = false;
        baselineWorkCount = 0;
        baselineSocialCount = 0;
        lastObservedWorkCount = 0;
        lastObservedSocialCount = 0;
        lastNotifiedAt = null;
        detachActiveNotification(true);
      }

      if (!input.scopeKey || !input.settled) {
        return false;
      }

      if (!hasBaseline) {
        hasBaseline = true;
        lastObservedWorkCount = workCount;
        lastObservedSocialCount = socialCount;
        syncBaselineToObserved();
        clearPendingTimer();
        return false;
      }

      const workDecreasedFromObserved = workCount < lastObservedWorkCount;
      const socialDecreasedFromObserved = socialCount < lastObservedSocialCount;

      lastObservedWorkCount = workCount;
      lastObservedSocialCount = socialCount;

      // Lower only the bucket that decreased so reading one bucket never cancels a pending alert for the other.
      if (workDecreasedFromObserved) {
        baselineWorkCount = workCount;
      }
      if (socialDecreasedFromObserved) {
        baselineSocialCount = socialCount;
      }

      if (!hasPendingBucketIncrease()) {
        syncBaselineToObserved();
        clearPendingTimer();
        return false;
      }

      if (swDispatchInFlight) {
        latestSwTarget = { orgSlug: input.orgSlug, locale: input.locale };
        return false;
      }

      const now = nowFn();
      if (lastNotifiedAt !== null && now - lastNotifiedAt < cooldownMs) {
        if (isSuppressedByGuards()) {
          syncBaselineToObserved();
          clearPendingTimer();
          return false;
        }
        const NotificationApi = getNotificationApi();
        if (!NotificationApi || NotificationApi.permission !== 'granted') {
          syncBaselineToObserved();
          clearPendingTimer();
          return false;
        }
        scheduleTrailingTimer(cooldownMs - (now - lastNotifiedAt), input.orgSlug, input.locale);
        return false;
      }

      return fireNotification(input.orgSlug, input.locale);
    },
    reset,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (listenSwMessages && swMessageContainer?.removeEventListener) {
        try {
          swMessageContainer.removeEventListener('message', onSwMessage);
        } catch {
          // Ignore teardown errors.
        }
      }
      if (listenVisibility && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      reset();
    },
  };
}
