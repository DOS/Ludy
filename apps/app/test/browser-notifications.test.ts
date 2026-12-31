// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for live browser tab unread badge, PWA App Badging API, and content-free background notifications (#14114).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_NOTIFICATION_COOLDOWN_MS,
  createBackgroundBrowserNotifier,
  createTabTitleBadgeController,
  formatUnreadTabTitle,
  stripUnreadTitlePrefix,
  syncNavigatorAppBadge,
  type BadgeNavigator,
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

describe('createBackgroundBrowserNotifier', () => {
  it('suppresses initial load, unsettled loads, and org/user switches without flooding', () => {
    let currentTime = 1_000;
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => false,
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

  it('respects desktop, visibility, and permission guards', () => {
    let isDesktop = true;
    let visibility: DocumentVisibilityState = 'hidden';
    const { Api, created } = createFakeNotificationApi('granted');
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: () => isDesktop,
      getVisibilityState: () => visibility,
      getNotificationApi: () => Api,
      onNavigate: vi.fn(),
      now: () => 10_000,
    });

    notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 1, locale: 'en', settled: true });

    // Desktop skips.
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 2, locale: 'en', settled: true })).toBe(false);
    isDesktop = false;

    // Visible tab skips.
    visibility = 'visible';
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 3, locale: 'en', settled: true })).toBe(false);
    visibility = 'hidden';

    // Non-granted permissions skip.
    Api.permission = 'default';
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 4, locale: 'en', settled: true })).toBe(false);
    Api.permission = 'denied';
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 5, locale: 'en', settled: true })).toBe(false);
    Api.permission = 'granted';

    expect(created).toHaveLength(0);

    // Subsequent increase while hidden + granted + web fires.
    expect(notifier.update({ scopeKey: 'acme|u1', orgSlug: 'acme', count: 6, locale: 'en', settled: true })).toBe(true);
    expect(created).toHaveLength(1);
  });

  it('enforces 15s cooldown with trailing timer, coalesces via per-org tag, and sends strictly content-free VI/EN copy', () => {
    vi.useFakeTimers();
    try {
      let currentTime = 50_000;
      const { Api, created } = createFakeNotificationApi('granted');
      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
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
      });
      expect(Object.keys(created[1]?.options ?? {}).sort()).toEqual(['body', 'tag']);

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

  it('skips in-page notifications when Web Push is subscribed and cancels pending timer on reset/dispose/visibility', () => {
    vi.useFakeTimers();
    try {
      let currentTime = 1_000;
      let pushSubscribed = true;
      let visibility: DocumentVisibilityState = 'hidden';
      const { Api, created } = createFakeNotificationApi('granted');
      const notifier = createBackgroundBrowserNotifier({
        isDesktop: () => false,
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
});
