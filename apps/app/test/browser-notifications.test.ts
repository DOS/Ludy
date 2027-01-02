// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for live browser tab unread badge, PWA App Badging API, and content-free background notifications (#14114).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APP_BADGE_ZERO_CLEAR_GRACE_MS,
  BACKGROUND_NOTIFICATION_COOLDOWN_MS,
  BROWSER_NOTIFICATIONS_PREF_KEY,
  SW_CAPABILITY_PING_MESSAGE,
  SW_NOTIFICATION_CLICK_MESSAGE,
  SW_NOTIFICATION_PING_MESSAGE,
  activateBrowserNotifications,
  createAppBadgeCoordinator,
  createBackgroundBrowserNotifier,
  createTabTitleBadgeController,
  createTabVisibilityTracker,
  formatUnreadTabTitle,
  isAndroidBrowser,
  isBrowserNotificationsEnabled,
  isLocalBrowserNotificationsSupported,
  setBrowserNotificationsEnabled,
  stripUnreadTitlePrefix,
  subscribeBrowserNotificationsEnabled,
  syncNavigatorAppBadge,
  type BadgeNavigator,
  type ServiceWorkerContainerLike,
  type VisibilityChannelLike,
} from '../src/lib/browser-notifications.ts';

function createFakeTitleDocument(initialTitle: string) {
  let titleValue = initialTitle;
  const listeners = new Set<() => void>();
  const head = {} as HTMLElement;
  const doc = {
    head,
    get title(): string {
      return titleValue;
    },
    set title(next: string) {
      titleValue = next;
      for (const listener of Array.from(listeners)) listener();
    },
    querySelector: () => null,
  } as unknown as Document;

  let disconnectCount = 0;
  class FakeMutationObserver {
    private readonly callback: () => void;
    constructor(callback: () => void) {
      this.callback = callback;
    }
    observe(): void {
      listeners.add(this.callback);
    }
    disconnect(): void {
      disconnectCount += 1;
      listeners.delete(this.callback);
    }
    takeRecords(): MutationRecord[] {
      return [];
    }
  }

  return {
    doc,
    FakeMutationObserver,
    getTitle: () => titleValue,
    setExternalTitle: (next: string) => {
      doc.title = next;
    },
    triggerMutation: () => {
      for (const listener of Array.from(listeners)) listener();
    },
    listenerCount: () => listeners.size,
    getDisconnectCount: () => disconnectCount,
  };
}

interface RecordedNotification {
  readonly title: string;
  readonly options: NotificationOptions | undefined;
  readonly instance: {
    onclick: (() => unknown) | null;
    close: ReturnType<typeof vi.fn>;
  };
}

function createFakeNotificationApi(permission: NotificationPermission = 'granted') {
  const created: RecordedNotification[] = [];
  class FakeNotification {
    static permission: NotificationPermission = permission;
    readonly title: string;
    readonly options: NotificationOptions | undefined;
    onclick: (() => unknown) | null = null;
    readonly close = vi.fn();

    constructor(title: string, options?: NotificationOptions) {
      this.title = title;
      this.options = options;
      created.push({ title, options, instance: this });
    }
  }

  return {
    Api: FakeNotification,
    created,
  };
}

function createFakeChannelBus() {
  const channels = new Set<FakeChannel>();
  class FakeChannel implements VisibilityChannelLike {
    private readonly listeners = new Set<(event: MessageEvent) => void>();
    closed = false;

    constructor() {
      channels.add(this);
    }

    postMessage(message: unknown): void {
      for (const other of channels) {
        if (other === this || other.closed) continue;
        for (const listener of other.listeners) {
          listener({ data: message } as MessageEvent);
        }
      }
    }

    addEventListener(_type: 'message', listener: (event: MessageEvent) => void): void {
      this.listeners.add(listener);
    }

    removeEventListener(_type: 'message', listener: (event: MessageEvent) => void): void {
      this.listeners.delete(listener);
    }

    close(): void {
      this.closed = true;
      channels.delete(this);
      this.listeners.clear();
    }
  }

  return {
    createChannel: () => new FakeChannel(),
  };
}

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

describe('browser notification preference', () => {
  it('defaults to false, notifies subscribers, and persists opt-in / opt-out under the per-device key', () => {
    const storage = createMemoryStorage();
    const listener = vi.fn();
    const unsubscribe = subscribeBrowserNotificationsEnabled(listener);
    expect(isBrowserNotificationsEnabled(storage)).toBe(false);

    setBrowserNotificationsEnabled(true, storage);
    expect(storage.getItem(BROWSER_NOTIFICATIONS_PREF_KEY)).toBe('1');
    expect(isBrowserNotificationsEnabled(storage)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    setBrowserNotificationsEnabled(false, storage);
    expect(storage.getItem(BROWSER_NOTIFICATIONS_PREF_KEY)).toBeNull();
    expect(isBrowserNotificationsEnabled(storage)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    setBrowserNotificationsEnabled(true, storage);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('requires service worker support on Android and registers/awaits SW independently of Web Push', async () => {
    const androidUa =
      'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36';
    const desktopUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

    expect(isAndroidBrowser(androidUa)).toBe(true);
    expect(isAndroidBrowser(desktopUa)).toBe(false);
    expect(isLocalBrowserNotificationsSupported({ hasNotification: false, hasServiceWorker: true, userAgent: desktopUa })).toBe(false);
    expect(isLocalBrowserNotificationsSupported({ hasNotification: true, hasServiceWorker: false, userAgent: androidUa })).toBe(false);
    expect(isLocalBrowserNotificationsSupported({ hasNotification: true, hasServiceWorker: true, userAgent: androidUa })).toBe(true);
    expect(isLocalBrowserNotificationsSupported({ hasNotification: true, hasServiceWorker: false, userAgent: desktopUa })).toBe(true);

    const storage = createMemoryStorage();
    // Android without SW stays disabled.
    expect(
      await activateBrowserNotifications({
        hasNotification: true,
        hasServiceWorker: false,
        userAgent: androidUa,
        storage,
      }),
    ).toBe('unsupported');
    expect(isBrowserNotificationsEnabled(storage)).toBe(false);

    // Android SW failure stays disabled.
    expect(
      await activateBrowserNotifications({
        hasNotification: true,
        hasServiceWorker: true,
        userAgent: androidUa,
        ensureServiceWorker: async () => {
          throw new Error('sw failed');
        },
        storage,
      }),
    ).toBe('sw_failed');
    expect(isBrowserNotificationsEnabled(storage)).toBe(false);

    // Android registration without active worker stays disabled.
    expect(
      await activateBrowserNotifications({
        hasNotification: true,
        hasServiceWorker: true,
        userAgent: androidUa,
        ensureServiceWorker: async () => ({ active: null }),
        storage,
      }),
    ).toBe('sw_failed');
    expect(isBrowserNotificationsEnabled(storage)).toBe(false);

    // Android active SW enables cleanly.
    const ensureAndroid = vi.fn(async () => ({ active: {} }));
    expect(
      await activateBrowserNotifications({
        hasNotification: true,
        hasServiceWorker: true,
        userAgent: androidUa,
        ensureServiceWorker: ensureAndroid,
        storage,
      }),
    ).toBe('enabled');
    expect(ensureAndroid).toHaveBeenCalledTimes(1);
    expect(isBrowserNotificationsEnabled(storage)).toBe(true);

    // Desktop falls back to enabled if SW registration fails.
    setBrowserNotificationsEnabled(false, storage);
    expect(
      await activateBrowserNotifications({
        hasNotification: true,
        hasServiceWorker: true,
        userAgent: desktopUa,
        ensureServiceWorker: async () => {
          throw new Error('sw offline');
        },
        storage,
      }),
    ).toBe('enabled');
    expect(isBrowserNotificationsEnabled(storage)).toBe(true);

    // Cancelled attempt (shouldEnable returns false) does not overwrite preference.
    setBrowserNotificationsEnabled(false, storage);
    await activateBrowserNotifications({
      hasNotification: true,
      hasServiceWorker: true,
      userAgent: androidUa,
      ensureServiceWorker: async () => ({ active: {} }),
      shouldEnable: () => false,
      storage,
    });
    expect(isBrowserNotificationsEnabled(storage)).toBe(false);
  });
});

describe('stripUnreadTitlePrefix & formatUnreadTabTitle', () => {
  it('strips single and stacked leading unread prefixes without touching inner parentheses', () => {
    expect(stripUnreadTitlePrefix('(3) Home · Ludy')).toBe('Home · Ludy');
    expect(stripUnreadTitlePrefix('(99+) Home · Ludy')).toBe('Home · Ludy');
    expect(stripUnreadTitlePrefix('(4) (12) (99+) Inbox (2) · Ludy')).toBe('Inbox (2) · Ludy');
    expect(stripUnreadTitlePrefix('Home · Ludy')).toBe('Home · Ludy');
    expect(stripUnreadTitlePrefix('(abc) Home · Ludy')).toBe('(abc) Home · Ludy');
    expect(stripUnreadTitlePrefix('')).toBe('');
  });

  it('formats counts, caps at 99+, handles zero/non-finite values, and never stacks prefixes', () => {
    expect(formatUnreadTabTitle('Home · Ludy', 0)).toBe('Home · Ludy');
    expect(formatUnreadTabTitle('(5) Home · Ludy', 0)).toBe('Home · Ludy');
    expect(formatUnreadTabTitle('(5) Home · Ludy', -2)).toBe('Home · Ludy');
    expect(formatUnreadTabTitle('(5) Home · Ludy', Number.NaN)).toBe('Home · Ludy');
    expect(formatUnreadTabTitle('(5) Home · Ludy', 3.9)).toBe('(3) Home · Ludy');
    expect(formatUnreadTabTitle('(2) (7) Home · Ludy', 99)).toBe('(99) Home · Ludy');
    expect(formatUnreadTabTitle('(99) Home · Ludy', 100)).toBe('(99+) Home · Ludy');
    expect(formatUnreadTabTitle('Home · Ludy', 250)).toBe('(99+) Home · Ludy');
    expect(formatUnreadTabTitle('', 4)).toBe('(4)');
  });
});

describe('createTabTitleBadgeController', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists prefix across dynamic title mutations without looping and restores clean title on dispose', () => {
    const fake = createFakeTitleDocument('Home · Ludy');
    vi.stubGlobal('MutationObserver', fake.FakeMutationObserver);

    let setterCalls = 0;
    const rawDoc = fake.doc;
    const spyDoc = {
      head: rawDoc.head,
      querySelector: () => null,
      get title(): string {
        return rawDoc.title;
      },
      set title(next: string) {
        setterCalls += 1;
        if (setterCalls > 20) throw new Error('infinite title loop');
        rawDoc.title = next;
      },
    } as unknown as Document;

    const controller = createTabTitleBadgeController(spyDoc);
    expect(fake.listenerCount()).toBe(1);

    controller.update(4);
    expect(fake.getTitle()).toBe('(4) Home · Ludy');

    fake.setExternalTitle('Invoices · Ludy');
    expect(fake.getTitle()).toBe('(4) Invoices · Ludy');

    // Simulating an async microtask mutation with the already-prefixed title does not re-write or loop.
    const callsBeforeNoop = setterCalls;
    fake.triggerMutation();
    expect(setterCalls).toBe(callsBeforeNoop);

    controller.update(120);
    expect(fake.getTitle()).toBe('(99+) Invoices · Ludy');

    controller.update(0);
    expect(fake.getTitle()).toBe('Invoices · Ludy');

    controller.update(2);
    expect(fake.getTitle()).toBe('(2) Invoices · Ludy');

    controller.dispose();
    expect(fake.getTitle()).toBe('Invoices · Ludy');
    expect(fake.listenerCount()).toBe(0);
    expect(fake.getDisconnectCount()).toBe(1);

    // Calling update after dispose is a no-op.
    controller.update(9);
    expect(fake.getTitle()).toBe('Invoices · Ludy');
  });

  it('works safely when MutationObserver is unavailable', () => {
    const fake = createFakeTitleDocument('Overview · Ludy');
    vi.stubGlobal('MutationObserver', undefined);

    const controller = createTabTitleBadgeController(fake.doc);
    controller.update(3);
    expect(fake.getTitle()).toBe('(3) Overview · Ludy');
    controller.dispose();
    expect(fake.getTitle()).toBe('Overview · Ludy');
  });

  it('no-ops safely on minimal mock documents without a string title property', () => {
    const minimalDoc = {} as Document;
    const controller = createTabTitleBadgeController(minimalDoc);
    expect(() => controller.update(3)).not.toThrow();
    expect(() => controller.dispose()).not.toThrow();
    expect((minimalDoc as unknown as { title?: unknown }).title).toBeUndefined();
  });

  it('handles microtask MutationObserver callbacks and empty base title without stacking', async () => {
    let titleValue = '';
    const listeners = new Set<() => void>();
    const doc = {
      head: {} as HTMLElement,
      querySelector: () => null,
      get title(): string {
        return titleValue;
      },
      set title(next: string) {
        titleValue = next;
        queueMicrotask(() => {
          for (const listener of Array.from(listeners)) listener();
        });
      },
    } as unknown as Document;

    class AsyncFakeMutationObserver {
      private readonly callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe(): void {
        listeners.add(this.callback);
      }
      disconnect(): void {
        listeners.delete(this.callback);
      }
      takeRecords(): MutationRecord[] {
        return [];
      }
    }

    vi.stubGlobal('MutationObserver', AsyncFakeMutationObserver);
    const controller = createTabTitleBadgeController(doc);

    controller.update(4);
    await Promise.resolve();
    await Promise.resolve();
    expect(titleValue).toBe('(4)');

    controller.update(5);
    await Promise.resolve();
    await Promise.resolve();
    expect(titleValue).toBe('(5)');

    doc.title = 'Home · Ludy';
    await Promise.resolve();
    await Promise.resolve();
    expect(titleValue).toBe('(5) Home · Ludy');

    doc.title = '';
    await Promise.resolve();
    await Promise.resolve();
    expect(titleValue).toBe('(5)');

    controller.dispose();
    expect(titleValue).toBe('');
  });

  it('observes <title> directly, ignores unrelated <head> mutations, and rebinds when <title> is replaced', () => {
    let titleValue = 'Home · Ludy';
    let currentTitleNode: Element | null = { tagName: 'TITLE' } as Element;
    const headNode = { tagName: 'HEAD' } as unknown as HTMLHeadElement;
    const observed: Array<{ target: Node; options: MutationObserverInit | undefined; cb: () => void; disconnected: boolean }> = [];

    class RecordingObserver {
      private readonly cb: () => void;
      private record: { target: Node; options: MutationObserverInit | undefined; cb: () => void; disconnected: boolean } | null = null;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe(target: Node, options?: MutationObserverInit): void {
        this.record = { target, options, cb: this.cb, disconnected: false };
        observed.push(this.record);
      }
      disconnect(): void {
        if (this.record) this.record.disconnected = true;
      }
      takeRecords(): MutationRecord[] {
        return [];
      }
    }

    vi.stubGlobal('MutationObserver', RecordingObserver);
    let titleReads = 0;
    const doc = {
      head: headNode,
      querySelector: (selector: string) => (selector === 'title' ? currentTitleNode : null),
      get title(): string {
        titleReads += 1;
        return titleValue;
      },
      set title(next: string) {
        titleValue = next;
      },
    } as unknown as Document;

    const controller = createTabTitleBadgeController(doc);
    controller.update(3);
    expect(titleValue).toBe('(3) Home · Ludy');

    expect(observed).toHaveLength(2);
    expect(observed[0]?.target).toBe(currentTitleNode);
    expect(observed[0]?.options).toEqual({ childList: true, subtree: true, characterData: true });
    expect(observed[1]?.target).toBe(headNode);
    expect(observed[1]?.options).toEqual({ childList: true });

    // Unrelated <head> child mutation does not read or rewrite document.title.
    const readsBeforeHeadChurn = titleReads;
    observed[1]!.cb();
    expect(titleReads).toBe(readsBeforeHeadChurn);

    // Replacing the <title> element disconnects the old observer, binds to the new one, and re-applies prefix.
    const replacementTitleNode = { tagName: 'TITLE' } as Element;
    currentTitleNode = replacementTitleNode;
    titleValue = 'Settings · Ludy';
    observed[1]!.cb();

    expect(observed[0]?.disconnected).toBe(true);
    expect(observed[2]?.target).toBe(replacementTitleNode);
    expect(titleValue).toBe('(3) Settings · Ludy');

    controller.dispose();
    expect(observed[1]?.disconnected).toBe(true);
    expect(observed[2]?.disconnected).toBe(true);
    expect(titleValue).toBe('Settings · Ludy');
  });
});

describe('syncNavigatorAppBadge', () => {
  it('calls setAppBadge for positive counts and clearAppBadge for zero outside Desktop', () => {
    const setAppBadge = vi.fn(() => Promise.resolve());
    const clearAppBadge = vi.fn(() => Promise.resolve());
    const nav: BadgeNavigator = { setAppBadge, clearAppBadge };

    syncNavigatorAppBadge(5, false, nav);
    expect(setAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).toHaveBeenCalledWith(5);
    expect(clearAppBadge).not.toHaveBeenCalled();

    syncNavigatorAppBadge(0, false, nav);
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
  });

  it('skips completely inside Ludy Desktop', () => {
    const setAppBadge = vi.fn(() => Promise.resolve());
    const clearAppBadge = vi.fn(() => Promise.resolve());
    const nav: BadgeNavigator = { setAppBadge, clearAppBadge };

    syncNavigatorAppBadge(7, true, nav);
    syncNavigatorAppBadge(0, true, nav);
    expect(setAppBadge).not.toHaveBeenCalled();
    expect(clearAppBadge).not.toHaveBeenCalled();
  });

  it('preserves receiver binding and silently swallows sync throws and rejected promises', async () => {
    const navWithThis: BadgeNavigator = {
      setAppBadge(count?: number) {
        if (this !== navWithThis) throw new TypeError('Illegal invocation');
        return count === 1 ? Promise.reject(new Error('denied')) : undefined;
      },
      clearAppBadge() {
        if (this !== navWithThis) throw new TypeError('Illegal invocation');
        throw new Error('clear failed');
      },
    };

    expect(() => syncNavigatorAppBadge(1, false, navWithThis)).not.toThrow();
    expect(() => syncNavigatorAppBadge(0, false, navWithThis)).not.toThrow();
    expect(() => syncNavigatorAppBadge(3, false, {})).not.toThrow();

    await Promise.resolve();
  });
});

describe('createTabVisibilityTracker', () => {
  it('detects visible sibling tabs in both creation orders and expires stale heartbeats', () => {
    vi.useFakeTimers();
    try {
      let now = 1_000;
      const bus = createFakeChannelBus();

      // Hidden tab created after visible tab immediately learns via query reply.
      const firstVisible = createTabVisibilityTracker({
        tabId: 'tab-visible-first',
        getVisibilityState: () => 'visible',
        createChannel: bus.createChannel,
        now: () => now,
      });
      const lateHidden = createTabVisibilityTracker({
        tabId: 'tab-hidden-late',
        getVisibilityState: () => 'hidden',
        createChannel: bus.createChannel,
        now: () => now,
      });
      expect(lateHidden.hasOtherVisibleTab()).toBe(true);
      firstVisible.dispose();
      expect(lateHidden.hasOtherVisibleTab()).toBe(false);

      // Hidden tab created before visible tab hears the announcement.
      const visibleTracker = createTabVisibilityTracker({
        tabId: 'tab-visible',
        getVisibilityState: () => 'visible',
        createChannel: bus.createChannel,
        now: () => now,
      });

      expect(lateHidden.hasOtherVisibleTab()).toBe(true);
      expect(visibleTracker.hasOtherVisibleTab()).toBe(false);

      // Stale tab visibility expires after TTL if no heartbeat arrives.
      now += 95_000;
      expect(lateHidden.hasOtherVisibleTab()).toBe(false);

      visibleTracker.dispose();
      lateHidden.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes BroadcastChannel if addEventListener throws and degrades cleanly', () => {
    const close = vi.fn();
    const faultyChannel: VisibilityChannelLike = {
      postMessage: vi.fn(),
      addEventListener: () => {
        throw new Error('listener unsupported');
      },
      removeEventListener: vi.fn(),
      close,
    };

    const tracker = createTabVisibilityTracker({
      tabId: 'tab-faulty',
      getVisibilityState: () => 'hidden',
      createChannel: () => faultyChannel,
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(tracker.hasOtherVisibleTab()).toBe(false);
    expect(() => tracker.dispose()).not.toThrow();
  });

  it('re-queries sibling visibility when transitioning from visible to hidden', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeChannelBus();
      const docListeners = new Map<string, Set<() => void>>();
      vi.stubGlobal('document', {
        addEventListener: (type: string, cb: () => void) => {
          let set = docListeners.get(type);
          if (!set) {
            set = new Set();
            docListeners.set(type, set);
          }
          set.add(cb);
        },
        removeEventListener: (type: string, cb: () => void) => {
          docListeners.get(type)?.delete(cb);
        },
      });

      const firstVisible = createTabVisibilityTracker({
        tabId: 'tab-a',
        getVisibilityState: () => 'visible',
        createChannel: bus.createChannel,
        now: () => 1_000,
      });

      let tabBState: DocumentVisibilityState = 'visible';
      const secondTab = createTabVisibilityTracker({
        tabId: 'tab-b',
        getVisibilityState: () => tabBState,
        createChannel: bus.createChannel,
        now: () => 1_000,
      });

      // Initially tab B opened while visible, so it missed tab A's initial announcement.
      expect(secondTab.hasOtherVisibleTab()).toBe(false);

      // When tab B transitions to hidden, it immediately queries siblings before the 30s heartbeat.
      tabBState = 'hidden';
      for (const cb of docListeners.get('visibilitychange') ?? []) cb();
      expect(secondTab.hasOtherVisibleTab()).toBe(true);

      firstVisible.dispose();
      secondTab.dispose();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('registers and cleans up window listeners, posts hidden, and closes channel on dispose', () => {
    const winListeners = new Map<string, Set<(event: unknown) => void>>();
    vi.stubGlobal('window', {
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener: (type: string, cb: (event: unknown) => void) => {
        winListeners.get(type)?.delete(cb);
      },
    });
    try {
      const posted: unknown[] = [];
      const close = vi.fn();
      const tracker = createTabVisibilityTracker({
        tabId: 'tab-win',
        getVisibilityState: () => 'visible',
        createChannel: () => ({
          postMessage: (msg) => posted.push(msg),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          close,
        }),
        now: () => 2_000,
      });

      expect(winListeners.get('pagehide')?.size).toBe(1);
      expect(winListeners.get('pageshow')?.size).toBe(1);
      posted.length = 0;

      for (const cb of winListeners.get('pageshow') ?? []) {
        cb({ persisted: true });
      }
      expect(posted).toEqual([{ type: 'visible', tabId: 'tab-win', at: 2_000 }]);

      posted.length = 0;
      expect(() => tracker.dispose()).not.toThrow();
      expect(winListeners.get('pagehide')?.size ?? 0).toBe(0);
      expect(winListeners.get('pageshow')?.size ?? 0).toBe(0);
      expect(posted).toEqual([{ type: 'hidden', tabId: 'tab-win' }]);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('createAppBadgeCoordinator', () => {
  it('skips clearing shared badge when another same-scope window still reports unread items', () => {
    vi.useFakeTimers();
    try {
      let now = 1_000;
      const bus = createFakeChannelBus();
      const setAppBadgeA = vi.fn(() => Promise.resolve());
      const clearAppBadgeA = vi.fn(() => Promise.resolve());
      const setAppBadgeB = vi.fn(() => Promise.resolve());
      const clearAppBadgeB = vi.fn(() => Promise.resolve());

      const winA = createAppBadgeCoordinator({
        tabId: 'win-a',
        isDesktop: () => false,
        nav: { setAppBadge: setAppBadgeA, clearAppBadge: clearAppBadgeA },
        createChannel: bus.createChannel,
        now: () => now,
      });
      winA.update(4, 'user-1');
      expect(setAppBadgeA).toHaveBeenLastCalledWith(4);

      const winB = createAppBadgeCoordinator({
        tabId: 'win-b',
        isDesktop: () => false,
        nav: { setAppBadge: setAppBadgeB, clearAppBadge: clearAppBadgeB },
        createChannel: bus.createChannel,
        now: () => now,
      });
      // Late-opened window learned winA has 4 unread for user-1 via query reply.
      winB.update(0, 'user-1');
      expect(clearAppBadgeB).not.toHaveBeenCalled();

      winB.dispose();
      expect(clearAppBadgeB).not.toHaveBeenCalled();

      // Different user scope does not block clear when winC drops from positive to 0.
      const setAppBadgeC = vi.fn(() => Promise.resolve());
      const clearAppBadgeC = vi.fn(() => Promise.resolve());
      const winC = createAppBadgeCoordinator({
        tabId: 'win-c',
        isDesktop: () => false,
        nav: { setAppBadge: setAppBadgeC, clearAppBadge: clearAppBadgeC },
        createChannel: bus.createChannel,
        now: () => now,
      });
      winC.update(2, 'user-2');
      winC.update(0, 'user-2');
      expect(clearAppBadgeC).toHaveBeenCalledTimes(1);
      winC.dispose();

      // Once winA itself unmounts, the badge clears cleanly.
      winA.dispose();
      expect(clearAppBadgeA).toHaveBeenCalledTimes(1);

      // Stale sibling entries expire after TTL.
      const winD = createAppBadgeCoordinator({
        tabId: 'win-d',
        isDesktop: () => false,
        nav: { setAppBadge: vi.fn() },
        createChannel: bus.createChannel,
        now: () => now,
      });
      winD.update(2, 'user-1');
      const setAppBadgeE = vi.fn(() => Promise.resolve());
      const clearAppBadgeE = vi.fn(() => Promise.resolve());
      const winE = createAppBadgeCoordinator({
        tabId: 'win-e',
        isDesktop: () => false,
        nav: { setAppBadge: setAppBadgeE, clearAppBadge: clearAppBadgeE },
        createChannel: bus.createChannel,
        now: () => now,
      });
      winE.update(1, 'user-1');
      now += 95_000;
      winE.dispose();
      expect(clearAppBadgeE).toHaveBeenCalledTimes(1);
      winD.dispose();

      // A newly opened tab reporting 0 before any async sibling reply never clears the shared badge.
      const clearAppBadgeF = vi.fn(() => Promise.resolve());
      const winF = createAppBadgeCoordinator({
        tabId: 'win-f',
        isDesktop: () => false,
        nav: { clearAppBadge: clearAppBadgeF },
        createChannel: () => ({
          postMessage: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          close: vi.fn(),
        }),
        now: () => now,
      });
      winF.update(0, 'user-1');
      winF.dispose();
      expect(clearAppBadgeF).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes BroadcastChannel if addEventListener throws and falls back to direct badge syncing', () => {
    const close = vi.fn();
    const setAppBadge = vi.fn(() => Promise.resolve());
    const clearAppBadge = vi.fn(() => Promise.resolve());
    const faultyChannel: VisibilityChannelLike = {
      postMessage: vi.fn(),
      addEventListener: () => {
        throw new Error('listener unsupported');
      },
      removeEventListener: vi.fn(),
      close,
    };

    const coordinator = createAppBadgeCoordinator({
      tabId: 'win-faulty',
      isDesktop: () => false,
      nav: { setAppBadge, clearAppBadge },
      createChannel: () => faultyChannel,
    });

    expect(close).toHaveBeenCalledTimes(1);
    coordinator.update(3, 'user-1');
    expect(setAppBadge).toHaveBeenCalledWith(3);
    coordinator.dispose();
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
  });

  it('skips navigator badge calls on Ludy Desktop', () => {
    const setAppBadge = vi.fn();
    const clearAppBadge = vi.fn();
    const coordinator = createAppBadgeCoordinator({
      isDesktop: () => true,
      nav: { setAppBadge, clearAppBadge },
      createChannel: () => null,
    });
    coordinator.update(5, 'user-1');
    coordinator.dispose();
    expect(setAppBadge).not.toHaveBeenCalled();
    expect(clearAppBadge).not.toHaveBeenCalled();
  });

  it('clears a stale badge after grace period in a lone window, and re-evaluates on async sibling remove', () => {
    vi.useFakeTimers();
    try {
      const clearLone = vi.fn(() => Promise.resolve());
      const lone = createAppBadgeCoordinator({
        tabId: 'lone',
        isDesktop: () => false,
        nav: { clearAppBadge: clearLone },
        createChannel: () => ({
          postMessage: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          close: vi.fn(),
        }),
        now: () => 1_000,
      });
      lone.update(0, 'user-1');
      expect(clearLone).not.toHaveBeenCalled();
      vi.advanceTimersByTime(APP_BADGE_ZERO_CLEAR_GRACE_MS);
      expect(clearLone).toHaveBeenCalledTimes(1);
      lone.dispose();

      // Async BroadcastChannel bus reproducing simultaneous 3 -> 0 race across two tabs.
      const listeners = new Map<string, Set<(event: MessageEvent) => void>>();
      const makeAsyncChannel = (id: string): VisibilityChannelLike => ({
        postMessage: (message: unknown) => {
          setTimeout(() => {
            for (const [otherId, set] of listeners) {
              if (otherId === id) continue;
              for (const cb of set) cb({ data: message } as MessageEvent);
            }
          }, 10);
        },
        addEventListener: (_type, cb) => {
          let set = listeners.get(id);
          if (!set) {
            set = new Set();
            listeners.set(id, set);
          }
          set.add(cb);
        },
        removeEventListener: (_type, cb) => {
          listeners.get(id)?.delete(cb);
        },
        close: () => {
          listeners.delete(id);
        },
      });

      const clearA = vi.fn(() => Promise.resolve());
      const clearB = vi.fn(() => Promise.resolve());
      const tabA = createAppBadgeCoordinator({
        tabId: 'async-a',
        isDesktop: () => false,
        nav: { setAppBadge: vi.fn(), clearAppBadge: clearA },
        createChannel: () => makeAsyncChannel('async-a'),
        now: () => 2_000,
      });
      const tabB = createAppBadgeCoordinator({
        tabId: 'async-b',
        isDesktop: () => false,
        nav: { setAppBadge: vi.fn(), clearAppBadge: clearB },
        createChannel: () => makeAsyncChannel('async-b'),
        now: () => 2_000,
      });
      tabA.update(3, 'user-1');
      tabB.update(3, 'user-1');
      vi.advanceTimersByTime(20);

      // Both drop to 0 before either remove message arrives.
      tabA.update(0, 'user-1');
      tabB.update(0, 'user-1');
      expect(clearA).not.toHaveBeenCalled();
      expect(clearB).not.toHaveBeenCalled();

      // Once the async remove messages land, both re-evaluate and clear the badge.
      vi.advanceTimersByTime(20);
      expect(clearA).toHaveBeenCalledTimes(1);
      expect(clearB).toHaveBeenCalledTimes(1);

      tabA.dispose();
      tabB.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels grace-period clear when a sibling replies asynchronously with unread items', () => {
    vi.useFakeTimers();
    try {
      const clearNew = vi.fn(() => Promise.resolve());
      const captured: Array<(event: MessageEvent) => void> = [];
      const winNew = createAppBadgeCoordinator({
        tabId: 'win-new',
        isDesktop: () => false,
        nav: { clearAppBadge: clearNew },
        createChannel: () => ({
          postMessage: vi.fn(),
          addEventListener: (_type, cb) => {
            captured.push(cb);
          },
          removeEventListener: vi.fn(),
          close: vi.fn(),
        }),
        now: () => 1_000,
      });
      winNew.update(0, 'user-1');
      for (const cb of captured) {
        cb({ data: { type: 'state', tabId: 'sibling', scopeKey: 'user-1', count: 5, at: 1_000 } } as MessageEvent);
      }
      vi.advanceTimersByTime(APP_BADGE_ZERO_CLEAR_GRACE_MS);
      expect(clearNew).not.toHaveBeenCalled();

      // Closing the sibling later re-evaluates and clears the badge.
      for (const cb of captured) {
        cb({ data: { type: 'remove', tabId: 'sibling' } } as MessageEvent);
      }
      expect(clearNew).toHaveBeenCalledTimes(1);
      winNew.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-announces and restores the app badge on bfcache pageshow', () => {
    const winListeners = new Map<string, Set<(event: unknown) => void>>();
    vi.stubGlobal('window', {
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener: (type: string, cb: (event: unknown) => void) => {
        winListeners.get(type)?.delete(cb);
      },
    });
    try {
      const posted: unknown[] = [];
      const setAppBadge = vi.fn(() => Promise.resolve());
      const coordinator = createAppBadgeCoordinator({
        tabId: 'win-bfcache',
        isDesktop: () => false,
        nav: { setAppBadge },
        createChannel: () => ({
          postMessage: (msg) => posted.push(msg),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          close: vi.fn(),
        }),
        now: () => 5_000,
      });
      coordinator.update(3, 'user-1');
      posted.length = 0;
      setAppBadge.mockClear();

      for (const cb of winListeners.get('pageshow') ?? []) {
        cb({ persisted: true });
      }
      expect(posted).toEqual([
        { type: 'query', tabId: 'win-bfcache' },
        { type: 'state', tabId: 'win-bfcache', scopeKey: 'user-1', count: 3, at: 5_000 },
      ]);
      expect(setAppBadge).toHaveBeenCalledWith(3);

      coordinator.dispose();
      expect(winListeners.get('pageshow')?.size ?? 0).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prunes expired sibling unread state on heartbeat when local count is 0 and clears orphaned badge', () => {
    vi.useFakeTimers();
    try {
      let now = 1_000;
      const captured: Array<(event: MessageEvent) => void> = [];
      const clearAppBadge = vi.fn(() => Promise.resolve());
      const coordinator = createAppBadgeCoordinator({
        tabId: 'win-survivor',
        isDesktop: () => false,
        nav: { clearAppBadge },
        createChannel: () => ({
          postMessage: vi.fn(),
          addEventListener: (_type, cb) => {
            captured.push(cb);
          },
          removeEventListener: vi.fn(),
          close: vi.fn(),
        }),
        now: () => now,
      });

      coordinator.update(0, 'user-1');
      for (const cb of captured) {
        cb({ data: { type: 'state', tabId: 'crashed-tab', scopeKey: 'user-1', count: 4, at: now } } as MessageEvent);
      }
      vi.advanceTimersByTime(500);
      expect(clearAppBadge).not.toHaveBeenCalled();

      // Advance past the 90s TTL and let the heartbeat prune the dead sibling.
      now += 95_000;
      vi.advanceTimersByTime(30_000);
      expect(clearAppBadge).toHaveBeenCalledTimes(1);
      coordinator.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createBackgroundBrowserNotifier', () => {
  it('suppresses initial load, unsettled loads, and org/user switches without flooding', () => {
    let currentTime = 1_000;
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      onNavigate: vi.fn(),
      now: () => currentTime,
    });

    // Unsettled loads never establish baseline or notify.
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'vi', settled: false })).toBe(false);
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 5, locale: 'vi', settled: false })).toBe(false);
    expect(created).toHaveLength(0);

    // First settled load establishes baseline (5) without notifying.
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 5, locale: 'vi', settled: true })).toBe(false);
    expect(created).toHaveLength(0);

    // Org switch resets baseline cleanly without notifying.
    currentTime += 30_000;
    expect(notifier.update({ scopeKey: 'beta|u1', orgSlug: 'beta', count: 12, locale: 'vi', settled: true })).toBe(false);
    expect(created).toHaveLength(0);

    // User switch in same org also resets baseline cleanly without notifying.
    currentTime += 30_000;
    expect(notifier.update({ scopeKey: 'beta|u2', orgSlug: 'beta', count: 20, locale: 'vi', settled: true })).toBe(false);
    expect(created).toHaveLength(0);

    // Increase after settled baseline fires once.
    currentTime += 30_000;
    expect(notifier.update({ scopeKey: 'beta|u2', orgSlug: 'beta', count: 21, locale: 'vi', settled: true })).toBe(true);
    expect(created).toHaveLength(1);
  });

  it('respects opt-in preference, desktop, visibility, sibling-tab visibility, and permission guards', () => {
    let isDesktop = true;
    let enabled = false;
    let otherVisible = true;
    let visibility: DocumentVisibilityState = 'hidden';
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => isDesktop,
      isEnabled: () => enabled,
      hasOtherVisibleTab: () => otherVisible,
      getVisibilityState: () => visibility,
      getNotificationApi: () => Api,
      onNavigate: vi.fn(),
      now: () => 10_000,
    });

    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });

    // Desktop skips.
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'en', settled: true })).toBe(false);
    isDesktop = false;

    // Opted out (default off) skips even when permission is granted.
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 3, locale: 'en', settled: true })).toBe(false);
    enabled = true;

    // Another visible Ludy tab skips.
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 4, locale: 'en', settled: true })).toBe(false);
    otherVisible = false;

    // Current tab visible skips.
    visibility = 'visible';
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 5, locale: 'en', settled: true })).toBe(false);
    visibility = 'hidden';

    // Non-granted permissions skip.
    Api.permission = 'default';
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 6, locale: 'en', settled: true })).toBe(false);
    Api.permission = 'denied';
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 7, locale: 'en', settled: true })).toBe(false);
    Api.permission = 'granted';

    expect(created).toHaveLength(0);

    // Subsequent increase while opted in + hidden + no sibling visible + granted + web fires.
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 8, locale: 'en', settled: true })).toBe(true);
    expect(created).toHaveLength(1);
  });

  it('enforces 15s cooldown with trailing timer, coalesces via per-org tag, and sends strictly content-free VI/EN copy', () => {
    vi.useFakeTimers();
    try {
      let currentTime = 50_000;
      const { Api, created } = createFakeNotificationApi('granted');
      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
        isEnabled: () => true,
        getVisibilityState: () => 'hidden',
        getNotificationApi: () => Api,
        onNavigate: vi.fn(),
        now: () => currentTime,
      });

      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'vi', settled: true });

      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'vi', settled: true })).toBe(true);
      expect(created[0]?.title).toBe('Ludy');
      expect(created[0]?.options).toEqual({
        body: 'Bạn có thông báo mới trong Ludy',
        tag: 'ludy-unread-acme',
        renotify: true,
      });

      // Within 15s cooldown: suppressed now, trailing timer fires automatically without another update() call.
      currentTime += 5_000;
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 3, locale: 'en', settled: true })).toBe(false);
      expect(created).toHaveLength(1);

      currentTime += BACKGROUND_NOTIFICATION_COOLDOWN_MS - 5_000;
      vi.advanceTimersByTime(BACKGROUND_NOTIFICATION_COOLDOWN_MS - 5_000);
      expect(created).toHaveLength(2);
      expect(created[1]?.title).toBe('Ludy');
      expect(created[1]?.options).toEqual({
        body: 'You have new notifications waiting in Ludy',
        tag: 'ludy-unread-acme',
        renotify: true,
      });
      expect(Object.keys(created[1]?.options ?? {}).sort()).toEqual(['body', 'renotify', 'tag']);

      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels trailing cooldown timer when unread count decreases on another device (no false alert)', () => {
    vi.useFakeTimers();
    try {
      let currentTime = 1_000;
      const { Api, created } = createFakeNotificationApi('granted');
      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
        isEnabled: () => true,
        getVisibilityState: () => 'hidden',
        getNotificationApi: () => Api,
        onNavigate: vi.fn(),
        now: () => currentTime,
      });

      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'en', settled: true })).toBe(true);
      expect(created).toHaveLength(1);

      // Suppressed spike to 5 during cooldown, then read one item on mobile (5 -> 4).
      currentTime += 5_000;
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 5, locale: 'en', settled: true })).toBe(false);
      currentTime += 3_000;
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 4, locale: 'en', settled: true })).toBe(false);

      // Trailing timer was cancelled and baseline moved to 4, so advancing past cooldown fires nothing.
      currentTime += BACKGROUND_NOTIFICATION_COOLDOWN_MS;
      vi.advanceTimersByTime(BACKGROUND_NOTIFICATION_COOLDOWN_MS);
      expect(created).toHaveLength(1);

      // A genuine new rise (4 -> 5) fires cleanly.
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 5, locale: 'en', settled: true })).toBe(true);
      expect(created).toHaveLength(2);

      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('alerts on mixed-direction bucket changes (work rises while social falls)', () => {
    const onNavigate = vi.fn();
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      onNavigate,
      now: () => 10_000,
    });

    notifier.update({
      scopeKey: 'acme|u1|social',
      orgSlug: 'acme',
      count: 4,
      workCount: 1,
      socialCount: 3,
      locale: 'en',
      settled: true,
    });

    // Total drops 4 -> 3, yet work rose 1 -> 2, so the alert still fires to /acme/notifications.
    expect(
      notifier.update({
        scopeKey: 'acme|u1|social',
        orgSlug: 'acme',
        count: 3,
        workCount: 2,
        socialCount: 1,
        locale: 'en',
        settled: true,
      }),
    ).toBe(true);
    expect(created).toHaveLength(1);
    created[0]!.instance.onclick?.();
    expect(onNavigate).toHaveBeenCalledWith('/acme/notifications');
  });

  it('keeps pending alert for one bucket when the other bucket decreases during cooldown', () => {
    vi.useFakeTimers();
    try {
      let currentTime = 10_000;
      const onNavigate = vi.fn();
      const { Api, created } = createFakeNotificationApi('granted');
      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
        isEnabled: () => true,
        getVisibilityState: () => 'hidden',
        getNotificationApi: () => Api,
        onNavigate,
        now: () => currentTime,
      });

      notifier.update({
        scopeKey: 'acme|u1|social',
        orgSlug: 'acme',
        count: 4,
        workCount: 1,
        socialCount: 3,
        locale: 'en',
        settled: true,
      });
      expect(
        notifier.update({
          scopeKey: 'acme|u1|social',
          orgSlug: 'acme',
          count: 5,
          workCount: 2,
          socialCount: 3,
          locale: 'en',
          settled: true,
        }),
      ).toBe(true);
      expect(created).toHaveLength(1);

      // During cooldown: work rises 2 -> 3 (arms trailing timer), then social drops 3 -> 2 on phone.
      currentTime += 5_000;
      expect(
        notifier.update({
          scopeKey: 'acme|u1|social',
          orgSlug: 'acme',
          count: 6,
          workCount: 3,
          socialCount: 3,
          locale: 'en',
          settled: true,
        }),
      ).toBe(false);
      currentTime += 3_000;
      vi.advanceTimersByTime(3_000);
      expect(
        notifier.update({
          scopeKey: 'acme|u1|social',
          orgSlug: 'acme',
          count: 5,
          workCount: 3,
          socialCount: 2,
          locale: 'en',
          settled: true,
        }),
      ).toBe(false);

      // Trailing timer still fires for the new work notification.
      currentTime += BACKGROUND_NOTIFICATION_COOLDOWN_MS - 8_000;
      vi.advanceTimersByTime(BACKGROUND_NOTIFICATION_COOLDOWN_MS - 8_000);
      expect(created).toHaveLength(2);
      created[1]!.instance.onclick?.();
      expect(onNavigate).toHaveBeenCalledWith('/acme/notifications');

      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips in-page notifications when Web Push is subscribed and cancels pending timer on reset/dispose/visibility', () => {
    vi.useFakeTimers();
    try {
      let currentTime = 1_000;
      let pushSubscribed = true;
      let visibility: DocumentVisibilityState = 'hidden';
      const { Api, created } = createFakeNotificationApi('granted');
      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
        isEnabled: () => true,
        isPushSubscribed: () => pushSubscribed,
        getVisibilityState: () => visibility,
        getNotificationApi: () => Api,
        onNavigate: vi.fn(),
        now: () => currentTime,
      });

      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 0, locale: 'en', settled: true });
      // Web Push active: skip duplicate alert.
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true })).toBe(false);
      expect(created).toHaveLength(0);

      // Web Push inactive: first increase fires, second queues trailing timer, tab becoming visible suppresses it.
      pushSubscribed = false;
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'en', settled: true })).toBe(true);
      expect(created).toHaveLength(1);

      currentTime += 4_000;
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 3, locale: 'en', settled: true })).toBe(false);
      visibility = 'visible';
      currentTime += BACKGROUND_NOTIFICATION_COOLDOWN_MS;
      vi.advanceTimersByTime(BACKGROUND_NOTIFICATION_COOLDOWN_MS);
      expect(created).toHaveLength(1);

      // Queued timer is cancelled on dispose as well.
      visibility = 'hidden';
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 4, locale: 'en', settled: true })).toBe(true);
      expect(created).toHaveLength(2);
      currentTime += 2_000;
      expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 5, locale: 'en', settled: true })).toBe(false);
      notifier.dispose();
      currentTime += BACKGROUND_NOTIFICATION_COOLDOWN_MS;
      vi.advanceTimersByTime(BACKGROUND_NOTIFICATION_COOLDOWN_MS);
      expect(created).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes to /<orgSlug>/social/notifications when only Social unread count rose, else /<orgSlug>/notifications', () => {
    let currentTime = 1_000;
    const onNavigate = vi.fn();
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      onNavigate,
      now: () => currentTime,
    });

    notifier.update({
      scopeKey: 'my-org|u1|social',
      orgSlug: 'my-org',
      count: 1,
      workCount: 1,
      socialCount: 0,
      locale: 'en',
      settled: true,
    });

    // Social-only increase routes to Social notifications screen.
    expect(
      notifier.update({
        scopeKey: 'my-org|u1|social',
        orgSlug: 'my-org',
        count: 2,
        workCount: 1,
        socialCount: 1,
        locale: 'en',
        settled: true,
      }),
    ).toBe(true);
    created[0]!.instance.onclick?.();
    expect(onNavigate).toHaveBeenLastCalledWith('/my-org/social/notifications');

    // Both work and social increasing routes to work notifications screen.
    currentTime += BACKGROUND_NOTIFICATION_COOLDOWN_MS;
    expect(
      notifier.update({
        scopeKey: 'my-org|u1|social',
        orgSlug: 'my-org',
        count: 4,
        workCount: 2,
        socialCount: 2,
        locale: 'en',
        settled: true,
      }),
    ).toBe(true);
    created[1]!.instance.onclick?.();
    expect(onNavigate).toHaveBeenLastCalledWith('/my-org/notifications');
  });

  it('does not alert when cached unsettled data precedes the first live baseline', () => {
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      onNavigate: vi.fn(),
      now: () => 10_000,
    });

    // Stale IndexedDB snapshot (settled: false) must not set baseline.
    expect(notifier.update({ scopeKey: 'acme|u1|social', orgSlug: 'acme', count: 2, locale: 'en', settled: false })).toBe(false);
    // Live refetch returning a higher count (5) sets the baseline without firing.
    expect(notifier.update({ scopeKey: 'acme|u1|social', orgSlug: 'acme', count: 5, locale: 'en', settled: true })).toBe(false);
    expect(created).toHaveLength(0);

    // Only a genuine subsequent increase after the live baseline notifies.
    expect(notifier.update({ scopeKey: 'acme|u1|social', orgSlug: 'acme', count: 6, locale: 'en', settled: true })).toBe(true);
    expect(created).toHaveLength(1);
  });

  it('focuses window, closes notification, and navigates to /<orgSlug>/notifications on click', () => {
    const focusWindow = vi.fn();
    const onNavigate = vi.fn();
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      focusWindow,
      onNavigate,
      now: () => 1_000,
    });

    notifier.update({ scopeKey: 'my-org|u1', orgSlug: 'my-org', count: 0, locale: 'en', settled: true });
    expect(notifier.update({ scopeKey: 'my-org|u1', orgSlug: 'my-org', count: 1, locale: 'en', settled: true })).toBe(true);

    const note = created[0]!.instance;
    expect(typeof note.onclick).toBe('function');
    note.onclick?.();

    expect(focusWindow).toHaveBeenCalledTimes(1);
    expect(note.close).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('/my-org/notifications');
  });

  it('rejects unsafe org slugs without firing a notification', () => {
    const onNavigate = vi.fn();
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      onNavigate,
      now: () => 1_000,
    });

    notifier.update({ scopeKey: '..|u1', orgSlug: '..', count: 0, locale: 'en', settled: true });
    expect(notifier.update({ scopeKey: '..|u1', orgSlug: '..', count: 1, locale: 'en', settled: true })).toBe(false);
    expect(created).toHaveLength(0);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('tracks drops below baseline, closes active notifications on reset/dispose, and stops after dispose', () => {
    let currentTime = 1_000;
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      onNavigate: vi.fn(),
      now: () => currentTime,
    });

    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 5, locale: 'en', settled: true });
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'en', settled: true })).toBe(false);
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 3, locale: 'en', settled: true })).toBe(true);
    expect(created).toHaveLength(1);

    const first = created[0]!.instance;
    notifier.reset();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(first.onclick).toBeNull();

    // After reset, the next settled update establishes a new baseline instead of firing.
    currentTime += BACKGROUND_NOTIFICATION_COOLDOWN_MS;
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 10, locale: 'en', settled: true })).toBe(false);
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 11, locale: 'en', settled: true })).toBe(true);
    expect(created).toHaveLength(2);

    const second = created[1]!.instance;
    notifier.dispose();
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(second.onclick).toBeNull();

    currentTime += BACKGROUND_NOTIFICATION_COOLDOWN_MS;
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 20, locale: 'en', settled: true })).toBe(false);
    expect(created).toHaveLength(2);
  });

  it('prefers active /assets/ ServiceWorkerRegistration.showNotification before falling back to new Notification', async () => {
    const showNotification = vi.fn(() => Promise.resolve());
    const activeWorker = {
      postMessage: (msg: { type?: string }, transfer?: Transferable[]) => {
        if (msg.type === SW_CAPABILITY_PING_MESSAGE) {
          const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
          port?.postMessage?.({ version: 2, notifications: true });
        }
      },
    };
    const getRegistration = vi.fn(async () => ({ active: activeWorker, showNotification }));
    const swContainer: ServiceWorkerContainerLike = { getRegistration };
    const { Api, created } = createFakeNotificationApi('granted');

    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      getServiceWorkerContainer: () => swContainer,
      onNavigate: vi.fn(),
      now: () => 1_000,
    });

    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'vi', settled: true });
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'vi', settled: true })).toBe(false);
    await vi.waitFor(() => {
      expect(showNotification).toHaveBeenCalledTimes(1);
    });
    expect(getRegistration).toHaveBeenCalledWith('/assets/');
    expect(showNotification).toHaveBeenCalledWith('Ludy', {
      body: 'Bạn có thông báo mới trong Ludy',
      tag: 'ludy-unread-acme',
      icon: '/assets/icon-192.png',
      renotify: true,
      data: { path: '/acme/notifications' },
    });
    expect(created).toHaveLength(0);
    notifier.dispose();
  });

  it('calls reg.update and falls back to new Notification when active SW fails capability handshake', async () => {
    vi.useFakeTimers();
    try {
      const showNotification = vi.fn(() => Promise.resolve());
      const update = vi.fn(() => Promise.resolve());
      const oldWorker = { postMessage: vi.fn() };
      const { Api, created } = createFakeNotificationApi('granted');

      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
        isEnabled: () => true,
        getVisibilityState: () => 'hidden',
        getNotificationApi: () => Api,
        getServiceWorkerContainer: () => ({
          getRegistration: async () => ({ active: oldWorker, showNotification, update }),
        }),
        onNavigate: vi.fn(),
        now: () => 1_000,
      });

      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'en', settled: true });
      await vi.advanceTimersByTimeAsync(250);

      expect(update).toHaveBeenCalledTimes(1);
      expect(showNotification).not.toHaveBeenCalled();
      expect(created).toHaveLength(1);
      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to new Notification when SW registration is missing or showNotification rejects', async () => {
    const { Api, created } = createFakeNotificationApi('granted');
    const failingShow = vi.fn(() => Promise.reject(new Error('show failed')));
    const capableWorker = {
      postMessage: (msg: { type?: string }, transfer?: Transferable[]) => {
        if (msg.type === SW_CAPABILITY_PING_MESSAGE) {
          const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
          port?.postMessage?.({ version: 2, notifications: true });
        }
      },
    };
    const getRegistration = vi.fn(async () => ({ active: capableWorker, showNotification: failingShow }));

    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      getServiceWorkerContainer: () => ({ getRegistration }),
      onNavigate: vi.fn(),
      now: () => 1_000,
    });

    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'en', settled: true });
    await vi.waitFor(() => {
      expect(created).toHaveLength(1);
    });

    expect(failingShow).toHaveBeenCalledTimes(1);
    expect(created[0]?.options).toEqual({
      body: 'You have new notifications waiting in Ludy',
      tag: 'ludy-unread-acme',
      renotify: true,
    });
    notifier.dispose();
  });

  it('cancels an in-flight SW dispatch when disposed before getRegistration resolves', async () => {
    let resolveReg!: (reg: { active: object; showNotification: () => Promise<void> } | undefined) => void;
    const getRegistration = vi.fn(
      () =>
        new Promise<{ active: object; showNotification: () => Promise<void> } | undefined>((resolve) => {
          resolveReg = resolve;
        }),
    );
    const showNotification = vi.fn(() => Promise.resolve());
    const { Api, created } = createFakeNotificationApi('granted');

    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      getServiceWorkerContainer: () => ({ getRegistration }),
      onNavigate: vi.fn(),
      now: () => 1_000,
    });

    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 0, locale: 'en', settled: true });
    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
    notifier.dispose();

    resolveReg({ active: {}, showNotification });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(showNotification).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it('closes active SW notification on reset/dispose, keeps repeated same-tag SW alerts open, and acks SW click messages', async () => {
    let currentTime = 1_000;
    const shownByTag = new Map<string, Array<{ close: ReturnType<typeof vi.fn<() => void>> }>>();
    const getNotifications = vi.fn(async (filter?: { tag?: string }) =>
      filter?.tag ? (shownByTag.get(filter.tag) ?? []) : [],
    );
    const showNotification = vi.fn(async (_title: string, options?: NotificationOptions) => {
      const tag = options?.tag ?? '';
      const list = [{ close: vi.fn<() => void>() }];
      shownByTag.set(tag, list);
    });
    const swListeners = new Set<(event: MessageEvent) => void>();
    const capableWorker = {
      postMessage: (msg: { type?: string }, transfer?: Transferable[]) => {
        if (msg.type === SW_CAPABILITY_PING_MESSAGE) {
          const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
          port?.postMessage?.({ version: 2, notifications: true });
        }
      },
    };
    const swContainer: ServiceWorkerContainerLike = {
      getRegistration: vi.fn(async () => ({ active: capableWorker, showNotification, getNotifications })),
      addEventListener: (_type, cb) => {
        swListeners.add(cb);
      },
      removeEventListener: (_type, cb) => {
        swListeners.delete(cb);
      },
    };
    const focusWindow = vi.fn();
    const onNavigate = vi.fn();
    const { Api } = createFakeNotificationApi('granted');

    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      getServiceWorkerContainer: () => swContainer,
      focusWindow,
      onNavigate,
      now: () => currentTime,
    });

    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'en', settled: true });
    await vi.waitFor(() => {
      expect(showNotification).toHaveBeenCalledTimes(1);
    });

    // Second alert past cooldown reuses the same tag and must NOT close itself.
    currentTime += BACKGROUND_NOTIFICATION_COOLDOWN_MS;
    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 3, locale: 'en', settled: true });
    await vi.waitFor(() => {
      expect(showNotification).toHaveBeenCalledTimes(2);
    });
    const secondAlert = shownByTag.get('ludy-unread-acme')![0]!;
    expect(secondAlert.close).not.toHaveBeenCalled();

    const pingAck = vi.fn();
    for (const cb of swListeners) {
      cb({
        data: { type: SW_NOTIFICATION_PING_MESSAGE, path: '/acme/notifications' },
        ports: [{ postMessage: pingAck }],
      } as unknown as MessageEvent);
    }
    expect(pingAck).toHaveBeenCalledWith({ ack: true });
    expect(onNavigate).not.toHaveBeenCalled();

    for (const cb of swListeners) {
      cb({
        data: { type: SW_NOTIFICATION_CLICK_MESSAGE, path: '/acme/notifications' },
        ports: [],
      } as unknown as MessageEvent);
    }
    expect(focusWindow).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('/acme/notifications');

    notifier.reset();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getNotifications).toHaveBeenCalledWith({ tag: 'ludy-unread-acme' });
    expect(secondAlert.close).toHaveBeenCalledTimes(1);

    notifier.dispose();
    expect(swListeners.size).toBe(0);
  });

  it('registers and awaits an active SW when missing before dispatching (Chrome Android without new Notification)', async () => {
    const showNotification = vi.fn(() => Promise.resolve());
    const capableWorker = {
      postMessage: (msg: { type?: string }, transfer?: Transferable[]) => {
        if (msg.type === SW_CAPABILITY_PING_MESSAGE) {
          const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
          port?.postMessage?.({ version: 2, notifications: true });
        }
      },
    };
    const ensureServiceWorker = vi.fn(async () => ({ active: capableWorker, showNotification }));
    const getRegistration = vi.fn(async () => undefined);

    class ThrowingNotification {
      static permission: NotificationPermission = 'granted';
      onclick: (() => unknown) | null = null;
      constructor() {
        throw new TypeError('Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.');
      }
    }

    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => ThrowingNotification,
      getServiceWorkerContainer: () => ({ getRegistration }),
      ensureServiceWorker,
      onNavigate: vi.fn(),
      now: () => 1_000,
    });

    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'vi', settled: true });
    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'vi', settled: true });

    await vi.waitFor(() => {
      expect(showNotification).toHaveBeenCalledTimes(1);
    });
    expect(getRegistration).toHaveBeenCalledWith('/assets/');
    expect(ensureServiceWorker).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledWith('Ludy', {
      body: 'Bạn có thông báo mới trong Ludy',
      tag: 'ludy-unread-acme',
      icon: '/assets/icon-192.png',
      renotify: true,
      data: { path: '/acme/notifications' },
    });
    notifier.dispose();
  });

  it('skips ensureServiceWorker when an active SW is already registered', async () => {
    const showNotification = vi.fn(() => Promise.resolve());
    const capableWorker = {
      postMessage: (msg: { type?: string }, transfer?: Transferable[]) => {
        if (msg.type === SW_CAPABILITY_PING_MESSAGE) {
          const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
          port?.postMessage?.({ version: 2, notifications: true });
        }
      },
    };
    const ensureServiceWorker = vi.fn(async () => ({ active: capableWorker, showNotification }));
    const { Api } = createFakeNotificationApi('granted');

    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      getServiceWorkerContainer: () => ({
        getRegistration: vi.fn(async () => ({ active: capableWorker, showNotification })),
      }),
      ensureServiceWorker,
      onNavigate: vi.fn(),
      now: () => 1_000,
    });

    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 0, locale: 'en', settled: true });
    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
    await vi.waitFor(() => {
      expect(showNotification).toHaveBeenCalledTimes(1);
    });
    expect(ensureServiceWorker).not.toHaveBeenCalled();
    notifier.dispose();
  });

  it('falls back to new Notification if ensureServiceWorker rejects and cancels if disposed while registering', async () => {
    const { Api, created } = createFakeNotificationApi('granted');
    const failingEnsure = vi.fn(async () => {
      throw new Error('register failed');
    });
    const notifierFallback = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      getServiceWorkerContainer: () => ({ getRegistration: async () => { throw new Error('getRegistration failed'); } }),
      ensureServiceWorker: failingEnsure,
      onNavigate: vi.fn(),
      now: () => 1_000,
    });

    notifierFallback.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 0, locale: 'en', settled: true });
    notifierFallback.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
    await vi.waitFor(() => {
      expect(created).toHaveLength(1);
    });
    expect(failingEnsure).toHaveBeenCalledTimes(1);
    notifierFallback.dispose();

    let markEnsureStarted!: () => void;
    const ensureStarted = new Promise<void>((resolve) => {
      markEnsureStarted = resolve;
    });
    let resolveEnsure!: (reg: { active: object; showNotification: () => Promise<void> } | undefined) => void;
    const showNotification = vi.fn(() => Promise.resolve());
    const notifierDisposed = createBackgroundBrowserNotifier({
      isDesktop: () => false,
      isEnabled: () => true,
      getVisibilityState: () => 'hidden',
      getNotificationApi: () => Api,
      getServiceWorkerContainer: () => ({ getRegistration: async () => undefined }),
      ensureServiceWorker: () => {
        markEnsureStarted();
        return new Promise((resolve) => {
          resolveEnsure = resolve;
        });
      },
      onNavigate: vi.fn(),
      now: () => 2_000,
    });

    notifierDisposed.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 0, locale: 'en', settled: true });
    notifierDisposed.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
    await ensureStarted;
    notifierDisposed.dispose();
    resolveEnsure({ active: {}, showNotification });
    await Promise.resolve();
    await Promise.resolve();

    expect(showNotification).not.toHaveBeenCalled();
    expect(created).toHaveLength(1);
  });

  it('waits past 200ms for a cold-starting Android SW capability ping instead of dropping on new Notification()', async () => {
    vi.useFakeTimers();
    try {
      const showNotification = vi.fn(() => Promise.resolve());
      const slowWorker = {
        postMessage: (msg: { type?: string }, transfer?: Transferable[]) => {
          if (msg.type === SW_CAPABILITY_PING_MESSAGE) {
            const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
            setTimeout(() => {
              port?.postMessage?.({ version: 2, notifications: true });
            }, 600);
          }
        },
      };

      class ThrowingNotification {
        static permission: NotificationPermission = 'granted';
        onclick: (() => unknown) | null = null;
        constructor() {
          throw new TypeError('Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.');
        }
      }

      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
        isAndroid: () => true,
        isEnabled: () => true,
        getVisibilityState: () => 'hidden',
        getNotificationApi: () => ThrowingNotification,
        getServiceWorkerContainer: () => ({
          getRegistration: async () => ({ active: slowWorker, showNotification }),
        }),
        onNavigate: vi.fn(),
        now: () => 1_000,
      });

      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 0, locale: 'vi', settled: true });
      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'vi', settled: true });
      await vi.advanceTimersByTimeAsync(250);
      expect(showNotification).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(400);
      expect(showNotification).toHaveBeenCalledTimes(1);
      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('awaits SW update and retries showNotification on Android when the active worker is outdated', async () => {
    vi.useFakeTimers();
    try {
      const oldShowNotification = vi.fn(() => Promise.resolve());
      const newShowNotification = vi.fn(() => Promise.resolve());
      const oldWorker = { postMessage: vi.fn() };
      const newWorker = {
        postMessage: (msg: { type?: string }, transfer?: Transferable[]) => {
          if (msg.type === SW_CAPABILITY_PING_MESSAGE) {
            const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
            port?.postMessage?.({ version: 2, notifications: true });
          }
        },
      };
      let updated = false;
      const update = vi.fn(async () => {
        updated = true;
      });
      const ensureServiceWorker = vi.fn(async () => ({
        active: updated ? newWorker : oldWorker,
        showNotification: updated ? newShowNotification : oldShowNotification,
        update,
      }));

      class ThrowingNotification {
        static permission: NotificationPermission = 'granted';
        onclick: (() => unknown) | null = null;
        constructor() {
          throw new TypeError('Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.');
        }
      }

      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
        isAndroid: () => true,
        isEnabled: () => true,
        getVisibilityState: () => 'hidden',
        getNotificationApi: () => ThrowingNotification,
        getServiceWorkerContainer: () => ({
          getRegistration: async () => ({ active: oldWorker, showNotification: oldShowNotification, update }),
        }),
        ensureServiceWorker,
        onNavigate: vi.fn(),
        now: () => 1_000,
      });

      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 0, locale: 'en', settled: true });
      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
      await vi.advanceTimersByTimeAsync(4_100);

      expect(update).toHaveBeenCalledTimes(1);
      expect(ensureServiceWorker).toHaveBeenCalledTimes(1);
      expect(oldShowNotification).not.toHaveBeenCalled();
      expect(newShowNotification).toHaveBeenCalledTimes(1);
      expect(newShowNotification).toHaveBeenCalledWith('Ludy', {
        body: 'You have new notifications waiting in Ludy',
        tag: 'ludy-unread-acme',
        icon: '/assets/icon-192.png',
        renotify: true,
        data: { path: '/acme/notifications' },
      });
      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for an installing replacement worker after reg.update() even while oldWorker is still active', async () => {
    vi.useFakeTimers();
    try {
      const listeners = new Set<() => void>();
      const oldWorker = { postMessage: vi.fn() };
      const newWorker = {
        state: 'installing',
        addEventListener: (_type: string, cb: () => void) => listeners.add(cb),
        removeEventListener: (_type: string, cb: () => void) => listeners.delete(cb),
        postMessage: (msg: { type?: string }, transfer?: Transferable[]) => {
          if (msg.type === SW_CAPABILITY_PING_MESSAGE) {
            const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
            port?.postMessage?.({ version: 2, notifications: true });
          }
        },
      };
      const showNotification = vi.fn(() => Promise.resolve());
      const reg: {
        active: object;
        installing: typeof newWorker | null;
        waiting: null;
        showNotification: typeof showNotification;
        update: () => Promise<void>;
      } = {
        active: oldWorker,
        installing: null,
        waiting: null,
        showNotification,
        update: vi.fn(async () => {
          // Simulates real browser timing: update() resolves while newWorker is still installing
          // and oldWorker remains in reg.active.
          reg.installing = newWorker;
          setTimeout(() => {
            newWorker.state = 'activated';
            reg.active = newWorker;
            reg.installing = null;
            for (const cb of Array.from(listeners)) cb();
          }, 500);
        }),
      };

      class ThrowingNotification {
        static permission: NotificationPermission = 'granted';
        onclick: (() => unknown) | null = null;
        constructor() {
          throw new TypeError('Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.');
        }
      }

      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
        isAndroid: () => true,
        isEnabled: () => true,
        getVisibilityState: () => 'hidden',
        getNotificationApi: () => ThrowingNotification,
        getServiceWorkerContainer: () => ({ getRegistration: async () => reg }),
        ensureServiceWorker: async () => reg,
        onNavigate: vi.fn(),
        now: () => 1_000,
      });

      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 0, locale: 'vi', settled: true });
      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'vi', settled: true });

      // Old worker ping times out at 4000ms, update() kicks off install, activation lands 500ms later.
      await vi.advanceTimersByTimeAsync(4_100);
      expect(reg.update).toHaveBeenCalledTimes(1);
      expect(showNotification).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      expect(showNotification).toHaveBeenCalledTimes(1);
      expect(listeners.size).toBe(0);
      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-pings the same Android active worker once after update() when the first ping times out', async () => {
    vi.useFakeTimers();
    try {
      let pingAttempt = 0;
      const worker = {
        postMessage: (msg: { type?: string }, transfer?: Transferable[]) => {
          if (msg.type !== SW_CAPABILITY_PING_MESSAGE) return;
          pingAttempt += 1;
          if (pingAttempt === 2) {
            const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
            port?.postMessage?.({ version: 2, notifications: true });
          }
        },
      };
      const showNotification = vi.fn(() => Promise.resolve());
      const update = vi.fn(() => Promise.resolve());
      const reg = { active: worker, showNotification, update };

      class ThrowingNotification {
        static permission: NotificationPermission = 'granted';
        onclick: (() => unknown) | null = null;
        constructor() {
          throw new TypeError('Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.');
        }
      }

      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
        isAndroid: () => true,
        isEnabled: () => true,
        getVisibilityState: () => 'hidden',
        getNotificationApi: () => ThrowingNotification,
        getServiceWorkerContainer: () => ({ getRegistration: async () => reg }),
        ensureServiceWorker: async () => reg,
        onNavigate: vi.fn(),
        now: () => 1_000,
      });

      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 0, locale: 'en', settled: true });
      notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });
      await vi.advanceTimersByTimeAsync(4_100);

      expect(update).toHaveBeenCalledTimes(1);
      expect(pingAttempt).toBe(2);
      expect(showNotification).toHaveBeenCalledTimes(1);
      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
