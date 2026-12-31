// SPDX-License-Identifier: AGPL-3.0-only
// Browser tab unread badge, PWA App Badging API, and content-free background notifications (#14114).
// Zero PII, message bodies, proposal titles, or amounts leave this module.
import { isSafeWorkspaceRoute } from './desktop-bridge.ts';

export const UNREAD_TITLE_PREFIX_MAX = 99;
export const BACKGROUND_NOTIFICATION_COOLDOWN_MS = 15_000;
export const BROWSER_NOTIFICATIONS_PREF_KEY = 'ludy.browser_notifications.enabled';
export const TAB_VISIBILITY_CHANNEL = 'ludy-tab-visibility';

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
  let observer: MutationObserver | null = null;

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

  try {
    channel.addEventListener('message', onMessage);
  } catch {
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
  }

  announceState();
  if (getVisibilityState() !== 'visible') {
    post({ type: 'query', tabId });
  }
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
  readonly isEnabled?: () => boolean;
  readonly isPushSubscribed?: () => boolean;
  readonly hasOtherVisibleTab?: () => boolean;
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
  const isEnabledFn = options.isEnabled ?? isBrowserNotificationsEnabled;
  const isPushSubscribedFn = options.isPushSubscribed ?? (() => false);
  const hasOtherVisibleTabFn = options.hasOtherVisibleTab ?? (() => false);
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
  let baselineWorkCount = 0;
  let baselineSocialCount = 0;
  let lastObservedWorkCount = 0;
  let lastObservedSocialCount = 0;
  let lastNotifiedAt: number | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingInput: { orgSlug: string; locale: string } | null = null;
  let disposed = false;
  let activeNotification: BrowserNotificationInstance | null = null;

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
    if (pendingTimer !== null) {
      clearPendingTimer();
      if (hasBaseline) {
        syncBaselineToObserved();
      }
    }
  };

  const listenVisibility =
    !options.getVisibilityState &&
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function';
  if (listenVisibility) {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const reset = (): void => {
    clearPendingTimer();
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
      if (listenVisibility && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      reset();
    },
  };
}
