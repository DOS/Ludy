// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import type { DesktopNotificationItem } from '../src/server-api.ts';

const fetchOverride = vi.hoisted(() => ({
  impl: null as ((...args: unknown[]) => Promise<unknown>) | null,
}));

vi.mock('../src/server-api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/server-api.ts')>();
  return {
    ...actual,
    fetchDesktopNotifications: (
      ...args: Parameters<typeof actual.fetchDesktopNotifications>
    ): Promise<DesktopNotificationItem[]> => {
      if (fetchOverride.impl) {
        return fetchOverride.impl(...args) as Promise<DesktopNotificationItem[]>;
      }
      return actual.fetchDesktopNotifications(...args);
    },
  };
});

import {
  buildPrepMeetingUrl,
  createNotificationPoller,
  describeDesktopNotification,
  DESKTOP_NOTIFICATION_POLL_MS,
  MAX_POLL_INTERVAL_MS,
  type NotificationTargetSession,
} from '../src/notifications.ts';

const LUDY = 'https://ludy.example.vn';
const MEETING_ID = '22222222-2222-4222-8222-222222222222';
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const makeItem = (id: string, overrides: Partial<DesktopNotificationItem> = {}): DesktopNotificationItem => ({
  id,
  kind: 'meetings.summary_ready',
  subjectType: 'meeting',
  subjectId: MEETING_ID,
  createdAt: '2026-12-21T00:00:00.000Z',
  read: false,
  ...overrides,
});

const flushMicrotasks = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const hasForbiddenLogChar = (value: string): boolean => {
  if (/[\p{Cc}\p{Cf}\u2028\u2029\u{E0000}-\u{E007F}]/u.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
};

describe('notifications lifecycle hardening (#11313)', () => {
  it('latches terminal stop() permanently so refreshConfig, resume, pollNow, timers, and clicks stay strict no-ops', async () => {
    const baseItem = makeItem('11111111-1111-4111-8111-111111111111');
    const liveItem = makeItem('22222222-2222-4222-8222-222222222222', { kind: 'meetings.tracker_alert' });
    let feed: DesktopNotificationItem[] = [baseItem];
    let fetchCalls = 0;
    let isOptedInCalls = 0;
    let getSessionCalls = 0;
    let timerStarts = 0;
    let activeTimers = 0;
    const tickBox: { cb: (() => void) | null } = { cb: null };
    const shown: Array<{ title: string; body: string; onClick: () => void }> = [];
    const opened: string[] = [];

    const poller = createNotificationPoller({
      fetch: async () => {
        fetchCalls += 1;
        return json(200, { json: { items: feed } });
      },
      getSession: () => {
        getSessionCalls += 1;
        return { ludyUrl: LUDY, token: 'crx_stop_latch', orgSlug: 'acme', notificationsEnabled: true };
      },
      isOptedIn: () => {
        isOptedInCalls += 1;
        return true;
      },
      showNotification: (n) => {
        shown.push(n);
      },
      openExternal: async (url) => {
        opened.push(url);
      },
      onUnauthorized: async () => undefined,
      setInterval: (cb) => {
        timerStarts += 1;
        activeTimers += 1;
        tickBox.cb = cb;
        return timerStarts;
      },
      clearInterval: () => {
        activeTimers = Math.max(0, activeTimers - 1);
      },
    });

    poller.refreshConfig();
    await poller.pollNow();
    feed = [liveItem, baseItem];
    await poller.pollNow();
    expect(shown).toHaveLength(1);
    expect(activeTimers).toBe(1);

    // Clicking before stop() works; clicking and immediately calling stop() before microtask resolves is cancelled.
    shown[0]!.onClick();
    poller.stop();
    await flushMicrotasks();
    expect(opened).toEqual([]);
    expect(activeTimers).toBe(0);

    const fetchAtStop = fetchCalls;
    const optInAtStop = isOptedInCalls;
    const sessionAtStop = getSessionCalls;
    const timerStartsAtStop = timerStarts;

    poller.refreshConfig();
    poller.resume();
    poller.suspend();
    await poller.pollNow();
    expect(tickBox.cb).not.toBeNull();
    tickBox.cb!();
    shown[0]!.onClick();
    poller.stop();
    await flushMicrotasks();

    expect(timerStarts).toBe(timerStartsAtStop);
    expect(activeTimers).toBe(0);
    expect(fetchCalls).toBe(fetchAtStop);
    expect(isOptedInCalls).toBe(optInAtStop);
    expect(getSessionCalls).toBe(sessionAtStop);
    expect(opened).toEqual([]);
  });

  it('clears timer handle immediately if setInterval re-entrantly triggers stop()', () => {
    let activeTimers = 0;
    let clearedHandles: unknown[] = [];
    let poller!: ReturnType<typeof createNotificationPoller>;
    let fetchCalls = 0;

    poller = createNotificationPoller({
      fetch: async () => {
        fetchCalls += 1;
        return json(200, { json: { items: [] } });
      },
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_reentrant_timer', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: () => undefined,
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => {
        activeTimers += 1;
        const handle = 77;
        poller.stop();
        return handle;
      },
      clearInterval: (handle) => {
        activeTimers = Math.max(0, activeTimers - 1);
        clearedHandles.push(handle);
      },
    });

    poller.refreshConfig();
    expect(activeTimers).toBe(0);
    expect(clearedHandles).toEqual([77]);
    expect(fetchCalls).toBe(0);
  });

  it('halts remaining batch notifications when showNotification triggers session switch, stop(), suspend(), or sign-out', async () => {
    const baseItem = makeItem('10000000-0000-4000-8000-000000000000');
    const batch = [
      makeItem('20000000-0000-4000-8000-000000000001', { kind: 'meetings.summary_ready' }),
      makeItem('20000000-0000-4000-8000-000000000002', { kind: 'meetings.tracker_alert' }),
      makeItem('20000000-0000-4000-8000-000000000003', { kind: 'meetings.morning' }),
    ];

    // Case 1: Backing session switches mid-loop without calling refreshConfig().
    let sessionA: NotificationTargetSession | null = {
      ludyUrl: LUDY,
      token: 'crx_sess_a',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    let feedA: DesktopNotificationItem[] = [baseItem];
    const shownA: string[] = [];
    const pollerA = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feedA } }),
      getSession: () => sessionA,
      isOptedIn: () => true,
      showNotification: (n) => {
        shownA.push(n.body);
        sessionA = { ludyUrl: LUDY, token: 'crx_sess_b', orgSlug: 'beta', notificationsEnabled: true };
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });
    await pollerA.pollNow();
    feedA = [...batch, baseItem];
    await pollerA.pollNow();
    expect(shownA).toHaveLength(1);
    pollerA.stop();

    // Case 2: stop() triggered inside showNotification() stops remaining items and latches shutdown.
    let feedB: DesktopNotificationItem[] = [baseItem];
    const shownB: string[] = [];
    let pollerB!: ReturnType<typeof createNotificationPoller>;
    pollerB = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feedB } }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_stop_mid', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => {
        shownB.push(n.body);
        pollerB.stop();
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });
    await pollerB.pollNow();
    feedB = [...batch, baseItem];
    await pollerB.pollNow();
    expect(shownB).toHaveLength(1);
    pollerB.refreshConfig();
    await pollerB.pollNow();
    expect(shownB).toHaveLength(1);

    // Case 3: suspend() triggered inside showNotification() halts remaining items and delivers them on resume().
    let feedC: DesktopNotificationItem[] = [baseItem];
    const shownC: string[] = [];
    let shouldSuspend = true;
    let pollerC!: ReturnType<typeof createNotificationPoller>;
    pollerC = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feedC } }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_susp_mid', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => {
        shownC.push(n.body);
        if (shouldSuspend) {
          shouldSuspend = false;
          pollerC.suspend();
        }
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });
    await pollerC.pollNow();
    feedC = [...batch, baseItem];
    await pollerC.pollNow();
    expect(shownC).toEqual(['Bản nháp biên bản đã sẵn sàng để bạn xem']);
    pollerC.resume();
    await pollerC.pollNow();
    expect(shownC).toEqual([
      'Bản nháp biên bản đã sẵn sàng để bạn xem',
      'Từ khóa bạn theo dõi có trong biên bản một cuộc họp mới',
      'Hôm nay bạn có sự kiện trong lịch',
    ]);
    pollerC.stop();

    // Case 4: Sign-out (session = null) inside showNotification() halts remaining items and tears down timer.
    let sessionD: NotificationTargetSession | null = {
      ludyUrl: LUDY,
      token: 'crx_signout_mid',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    let feedD: DesktopNotificationItem[] = [baseItem];
    const shownD: string[] = [];
    let timersD = 0;
    const pollerD = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feedD } }),
      getSession: () => sessionD,
      isOptedIn: () => true,
      showNotification: (n) => {
        shownD.push(n.body);
        sessionD = null;
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => {
        timersD += 1;
        return timersD;
      },
      clearInterval: () => {
        timersD = Math.max(0, timersD - 1);
      },
    });
    pollerD.refreshConfig();
    await pollerD.pollNow();
    expect(timersD).toBe(1);
    feedD = [...batch, baseItem];
    await pollerD.pollNow();
    expect(shownD).toHaveLength(1);
    expect(timersD).toBe(0);
    pollerD.stop();
  });

  it('guards onUnauthorized against stopped state and overlapping 401 re-entrancy', async () => {
    let unauthorizedCalls = 0;
    const unauthGate: { release: (() => void) | null; notifyEntered: (() => void) | null } = {
      release: null,
      notifyEntered: null,
    };
    let entered = new Promise<void>((resolve) => {
      unauthGate.notifyEntered = resolve;
    });
    let poller!: ReturnType<typeof createNotificationPoller>;

    poller = createNotificationPoller({
      fetch: async () => json(401, { code: 'UNAUTHORIZED' }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_401_guard', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: () => undefined,
      openExternal: async () => undefined,
      onUnauthorized: async () => {
        unauthorizedCalls += 1;
        unauthGate.notifyEntered?.();
        await new Promise<void>((resolve) => {
          unauthGate.release = resolve;
        });
      },
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    const firstPoll = poller.pollNow();
    await entered;
    expect(unauthorizedCalls).toBe(1);

    // While first onUnauthorized() is still in flight, suspend -> resume triggers a second 401 poll.
    poller.suspend();
    poller.resume();
    await poller.pollNow();
    expect(unauthorizedCalls).toBe(1);

    // Once first onUnauthorized() resolves, a subsequent 401 invokes it cleanly again.
    expect(unauthGate.release).not.toBeNull();
    unauthGate.release!();
    await firstPoll;
    unauthGate.release = null;
    entered = new Promise<void>((resolve) => {
      unauthGate.notifyEntered = resolve;
    });

    const thirdPoll = poller.pollNow();
    await entered;
    expect(unauthorizedCalls).toBe(2);
    expect(unauthGate.release).not.toBeNull();
    unauthGate.release!();
    await thirdPoll;

    // Stopping while 401 fetch is in flight prevents onUnauthorized() from firing.
    const fetchGate: { resolve: ((res: Response) => void) | null } = { resolve: null };
    let stoppedUnauthorizedCalls = 0;
    const stopPoller = createNotificationPoller({
      fetch: () =>
        new Promise<Response>((resolve) => {
          fetchGate.resolve = resolve;
        }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_401_stop', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: () => undefined,
      openExternal: async () => undefined,
      onUnauthorized: async () => {
        stoppedUnauthorizedCalls += 1;
      },
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    const pending401 = stopPoller.pollNow();
    stopPoller.stop();
    expect(fetchGate.resolve).not.toBeNull();
    fetchGate.resolve!(json(401, { code: 'UNAUTHORIZED' }));
    await pending401;
    expect(stoppedUnauthorizedCalls).toBe(0);
    poller.stop();
  });

  it('re-checks stopped and suspended after session reads during refreshConfig() and resume()', async () => {
    const runReentrancyCase = async (
      action: 'suspend' | 'stop',
      entry: 'refreshConfig' | 'resume',
    ): Promise<{ timers: number; fetches: number }> => {
      let timers = 0;
      let fetches = 0;
      let armed = false;
      let poller!: ReturnType<typeof createNotificationPoller>;

      poller = createNotificationPoller({
        fetch: async () => {
          fetches += 1;
          return json(200, { json: { items: [] } });
        },
        getSession: () => {
          if (armed) {
            armed = false;
            if (action === 'suspend') poller.suspend();
            else poller.stop();
          }
          return { ludyUrl: LUDY, token: 'crx_reentrant', orgSlug: 'acme', notificationsEnabled: true };
        },
        isOptedIn: () => true,
        showNotification: () => undefined,
        openExternal: async () => undefined,
        onUnauthorized: async () => undefined,
        setInterval: () => {
          timers += 1;
          return timers;
        },
        clearInterval: () => {
          timers = Math.max(0, timers - 1);
        },
      });

      if (entry === 'resume') {
        poller.suspend();
      }
      armed = true;
      if (entry === 'refreshConfig') {
        poller.refreshConfig();
      } else {
        poller.resume();
      }
      await flushMicrotasks();
      poller.stop();
      return { timers, fetches };
    };

    expect(await runReentrancyCase('suspend', 'refreshConfig')).toEqual({ timers: 0, fetches: 0 });
    expect(await runReentrancyCase('stop', 'refreshConfig')).toEqual({ timers: 0, fetches: 0 });
    expect(await runReentrancyCase('suspend', 'resume')).toEqual({ timers: 0, fetches: 0 });
    expect(await runReentrancyCase('stop', 'resume')).toEqual({ timers: 0, fetches: 0 });
  });

  it('safely formats null-prototype and throwing-getter errors while stripping control/BiDi/lone-surrogate chars and clamping length', async () => {
    const makeThrowingMessageError = (): Error => {
      const err = new Error('unused');
      Object.defineProperty(err, 'message', {
        get() {
          throw Object.create(null);
        },
      });
      return err;
    };

    const makeNullProtoWithThrowingMessage = (): unknown => {
      const obj = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(obj, 'message', {
        get() {
          throw new Error('inner getter throw');
        },
      });
      return obj;
    };

    const hostilePayloads: unknown[] = [
      Object.create(null),
      makeNullProtoWithThrowingMessage(),
      makeThrowingMessageError(),
      new Error(
        `evil\r\nFAKE_LINE\t\x00\x07\x1b[31m\x7f\x85\x9f\u202e\u2066\u200e\u200f\u061c\u2028\u2029\u{e0041}A\ud800B\udc00C\udc00\ud800\ud83d\ude00${'x'.repeat(1_000)}\ud800`,
      ),
    ];

    const logs: string[] = [];
    let fetchError: unknown = null;
    let showError: unknown = null;
    let unauthError: unknown = null;
    let openError: unknown = null;
    let force401 = false;
    let feed: DesktopNotificationItem[] = [makeItem('11111111-1111-4111-8111-111111111111')];
    const shown: Array<{ onClick: () => void }> = [];

    const poller = createNotificationPoller({
      fetch: async () => {
        if (fetchError !== null) throw fetchError;
        if (force401) return json(401, { code: 'UNAUTHORIZED' });
        return json(200, { json: { items: feed } });
      },
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_err_fmt', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => {
        if (showError !== null) throw showError;
        shown.push(n);
      },
      openExternal: () => {
        if (openError !== null) throw openError;
        return Promise.resolve();
      },
      onUnauthorized: async () => {
        if (unauthError !== null) throw unauthError;
      },
      setInterval: () => 1,
      clearInterval: () => undefined,
      log: (msg) => {
        logs.push(msg);
      },
    });

    // Establish baseline and get a valid toast for openExternal tests.
    await poller.pollNow();
    feed = [makeItem('22222222-2222-4222-8222-222222222222'), ...feed];
    await poller.pollNow();
    expect(shown).toHaveLength(1);
    const toast = shown[0]!;

    let nextIdx = 3;
    for (const payload of hostilePayloads) {
      // 1. fetch throws hostile error
      fetchError = payload;
      await expect(poller.pollNow()).resolves.toBeUndefined();
      fetchError = null;

      // 2. onUnauthorized throws hostile error
      force401 = true;
      unauthError = payload;
      await expect(poller.pollNow()).resolves.toBeUndefined();
      force401 = false;
      unauthError = null;

      // 3. showNotification throws hostile error
      showError = payload;
      feed = [makeItem(`00000000-0000-4000-8000-${String(nextIdx++).padStart(12, '0')}`), ...feed];
      await expect(poller.pollNow()).resolves.toBeUndefined();
      showError = null;

      // 4. openExternal throws hostile error
      openError = payload;
      expect(() => toast.onClick()).not.toThrow();
      await flushMicrotasks();
      openError = null;
    }

    expect(logs.length).toBeGreaterThanOrEqual(hostilePayloads.length * 4);
    for (const entry of logs) {
      expect(entry.length).toBeLessThanOrEqual(512);
      expect(hasForbiddenLogChar(entry)).toBe(false);
    }
    expect(logs.some((entry) => entry.includes('unknown error'))).toBe(true);
    expect(logs.some((entry) => entry.includes('evil FAKE_LINE') && entry.includes('ABC\ud83d\ude00'))).toBe(true);
    poller.stop();
  });

  it('guards property reads in describeDesktopNotification, configuredSession, and validItems loop without blocking baselineDone or valid items', async () => {
    // 1. describeDesktopNotification returns null on throwing getters and keeps all meeting kinds + prep deep link working (AI off).
    const throwingKindItem = {} as DesktopNotificationItem;
    Object.defineProperty(throwingKindItem, 'kind', {
      get() {
        throw new Error('hostile kind getter');
      },
    });
    const throwingSubjectItem = { kind: 'meetings.summary_ready' } as DesktopNotificationItem;
    Object.defineProperty(throwingSubjectItem, 'subjectId', {
      get() {
        throw Object.create(null);
      },
    });
    expect(describeDesktopNotification(throwingKindItem, 'acme')).toBeNull();
    expect(describeDesktopNotification(throwingSubjectItem, 'acme')).toBeNull();
    expect(describeDesktopNotification(makeItem('m1', { kind: 'meetings.morning' }), 'acme')).toEqual({
      title: 'Ludy',
      body: 'Hôm nay bạn có sự kiện trong lịch',
      path: '/acme/meetings',
    });
    expect(describeDesktopNotification(makeItem('m2', { kind: 'meetings.weekly' }), 'acme')).toEqual({
      title: 'Ludy',
      body: 'Tổng kết các cuộc họp tuần qua đã sẵn sàng',
      path: '/acme/meetings?tool=digest',
    });
    expect(buildPrepMeetingUrl(LUDY, 'acme', MEETING_ID)).toBe(`${LUDY}/acme/meetings/${MEETING_ID}`);

    // 2. configuredSession rejects Array.isArray(sess) and throwing session property getters.
    const arraySession = Object.assign([], {
      ludyUrl: LUDY,
      token: 'crx_array_sess',
      orgSlug: 'acme',
      notificationsEnabled: true,
    }) as unknown as NotificationTargetSession;

    const throwingSession = {
      ludyUrl: LUDY,
      token: 'crx_throw_sess',
      orgSlug: 'acme',
      notificationsEnabled: true,
    } as NotificationTargetSession;
    Object.defineProperty(throwingSession, 'token', {
      get() {
        throw Object.create(null);
      },
    });

    let currentSession: NotificationTargetSession | null = arraySession;
    let fetchCalls = 0;
    const logs: string[] = [];
    const sessionPoller = createNotificationPoller({
      fetch: async () => {
        fetchCalls += 1;
        return json(200, { json: { items: [] } });
      },
      getSession: () => currentSession,
      isOptedIn: () => true,
      showNotification: () => undefined,
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      log: (msg) => {
        logs.push(msg);
      },
    });

    sessionPoller.refreshConfig();
    await sessionPoller.pollNow();
    expect(fetchCalls).toBe(0);

    currentSession = throwingSession;
    sessionPoller.refreshConfig();
    await sessionPoller.pollNow();
    expect(fetchCalls).toBe(0);
    expect(logs.some((entry) => entry.includes('notification session read failed'))).toBe(true);
    sessionPoller.stop();

    // 3. Malformed/throwing items in a poll batch do not abort baselineDone or block valid items.
    const throwingIdItem = {} as DesktopNotificationItem;
    Object.defineProperty(throwingIdItem, 'id', {
      get() {
        throw new Error('bad id getter');
      },
    });
    const throwingReadItem = {
      id: '33333333-3333-4333-8333-333333333333',
      kind: 'meetings.summary_ready',
      subjectType: 'meeting',
      subjectId: MEETING_ID,
      createdAt: '2026-12-21T00:00:00.000Z',
    } as DesktopNotificationItem;
    Object.defineProperty(throwingReadItem, 'read', {
      get() {
        throw Object.create(null);
      },
    });

    const baselineValid = makeItem('44444444-4444-4444-8444-444444444444');
    const liveValid = makeItem('55555555-5555-4555-8555-555555555555', { kind: 'meetings.tracker_alert' });
    const shown: string[] = [];
    const batchPoller = createNotificationPoller({
      fetch: async () => json(200, { json: { items: [] } }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_batch_guard', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => {
        shown.push(n.body);
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    try {
      // First poll mixes throwing index getter, throwing id/read getters, and baselineValid -> baselineDone still latches.
      const hostileBaselineFeed: unknown[] = [null, throwingIdItem, throwingReadItem, baselineValid];
      Object.defineProperty(hostileBaselineFeed, 0, {
        get() {
          throw new Error('hostile array index');
        },
        enumerable: true,
        configurable: true,
      });
      fetchOverride.impl = async () => hostileBaselineFeed;
      await batchPoller.pollNow();
      expect(shown).toEqual([]);

      // Second poll mixes throwing items + throwingKindItem + liveValid -> liveValid still delivers, baselineValid does not re-fire.
      fetchOverride.impl = async () => [throwingIdItem, throwingReadItem, throwingKindItem, liveValid, baselineValid];
      await batchPoller.pollNow();
      expect(shown).toEqual(['Từ khóa bạn theo dõi có trong biên bản một cuộc họp mới']);
    } finally {
      fetchOverride.impl = null;
      batchPoller.stop();
    }
  });

  it('rejects invisible blank filler characters in item IDs and floors fractional pollIntervalMs', async () => {
    const invisibleFillers = [
      '\u034f',
      '\u115f',
      '\u1160',
      '\u17b4',
      '\u17b5',
      '\u180e',
      '\u2800',
      '\u3164',
      '\uffa0',
    ];

    const baselineItem = makeItem('66666666-6666-4666-8666-666666666666');
    const validAfterFillers = makeItem('77777777-7777-4777-8777-777777777777', { kind: 'meetings.weekly' });
    let feed: DesktopNotificationItem[] = [baselineItem];
    const shown: string[] = [];

    const poller = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feed } }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_fillers', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => {
        shown.push(n.body);
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await poller.pollNow();
    expect(shown).toEqual([]);

    feed = [
      ...invisibleFillers.map((ch) => makeItem(ch)),
      ...invisibleFillers.map((ch, idx) => makeItem(`id-${idx}-${ch}-suffix`)),
      validAfterFillers,
      baselineItem,
    ];
    await poller.pollNow();
    expect(shown).toEqual(['Tổng kết các cuộc họp tuần qua đã sẵn sàng']);
    poller.stop();

    // Fractional pollIntervalMs values within [1, MAX_POLL_INTERVAL_MS] are floored; out-of-range values fall back.
    const intervalCases: Array<[number, number]> = [
      [1.9, 1],
      [50.7, 50],
      [45_000.99, 45_000],
      [MAX_POLL_INTERVAL_MS - 0.1, MAX_POLL_INTERVAL_MS - 1],
      [0.999, DESKTOP_NOTIFICATION_POLL_MS],
      [MAX_POLL_INTERVAL_MS + 0.5, DESKTOP_NOTIFICATION_POLL_MS],
    ];
    for (const [input, expected] of intervalCases) {
      const captured: number[] = [];
      const intervalPoller = createNotificationPoller({
        fetch: async () => json(200, { json: { items: [] } }),
        getSession: () => ({ ludyUrl: LUDY, token: 'crx_floor', orgSlug: 'acme', notificationsEnabled: true }),
        isOptedIn: () => true,
        showNotification: () => undefined,
        openExternal: async () => undefined,
        onUnauthorized: async () => undefined,
        pollIntervalMs: input,
        setInterval: (_cb, ms) => {
          captured.push(ms);
          return 1;
        },
        clearInterval: () => undefined,
      });
      intervalPoller.refreshConfig();
      expect(captured).toEqual([expected]);
      intervalPoller.stop();
    }
  });
});
