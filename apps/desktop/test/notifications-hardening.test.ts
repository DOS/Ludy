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
  createNotificationPoller,
  describeDesktopNotification,
  DESKTOP_NOTIFICATION_POLL_MS,
  MAX_ITEM_ID_LEN,
  MAX_POLL_INTERVAL_MS,
  resolveNotificationUrl,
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
  createdAt: '2026-12-20T00:00:00.000Z',
  read: false,
  ...overrides,
});

describe('notifications hardening (#10703)', () => {
  it('uses token-free hashed session keys across token rotation, org switches, and pipe-containing tokens', async () => {
    let session: NotificationTargetSession = {
      ludyUrl: LUDY,
      token: 'crx_secret_token_a|part1',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    let feed: DesktopNotificationItem[] = [makeItem('11111111-1111-4111-8111-111111111111')];
    const shown: Array<{ title: string; body: string; onClick: () => void }> = [];
    const opened: string[] = [];
    const logs: string[] = [];

    const poller = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feed } }),
      getSession: () => session,
      isOptedIn: () => true,
      showNotification: (n) => {
        shown.push(n);
      },
      openExternal: async (url) => {
        opened.push(url);
      },
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      log: (msg) => {
        logs.push(msg);
      },
    });

    poller.refreshConfig();
    await poller.pollNow();
    expect(shown).toHaveLength(0);

    feed = [makeItem('22222222-2222-4222-8222-222222222222'), ...feed];
    await poller.pollNow();
    expect(shown).toHaveLength(1);
    const toastA = shown[0];
    expect(toastA).toBeDefined();
    expect(toastA!.title).not.toContain('crx_secret_token_a');
    expect(toastA!.body).not.toContain('crx_secret_token_a');

    // Valid click opens the target URL while the session matches.
    toastA!.onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([`${LUDY}/acme/meetings/${MEETING_ID}`]);

    // Token rotation (including pipe-containing token) invalidates stale click and resets baseline.
    session = {
      ludyUrl: LUDY,
      token: 'crx_secret_token_a|part2',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    toastA!.onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toHaveLength(1);

    feed = [makeItem('33333333-3333-4333-8333-333333333333')];
    await poller.pollNow();
    expect(shown).toHaveLength(1);

    feed = [makeItem('44444444-4444-4444-8444-444444444444'), ...feed];
    await poller.pollNow();
    expect(shown).toHaveLength(2);
    const toastB = shown[1];
    expect(toastB).toBeDefined();

    // Org switch invalidates toastB click and triggers a fresh baseline.
    session = {
      ludyUrl: LUDY,
      token: 'crx_secret_token_a|part2',
      orgSlug: 'beta',
      notificationsEnabled: true,
    };
    toastB!.onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toHaveLength(1);

    feed = [makeItem('55555555-5555-4555-8555-555555555555')];
    await poller.pollNow();
    expect(shown).toHaveLength(2);
    expect(logs.join('\n')).not.toContain('crx_secret_token_a');

    poller.stop();
  });

  it('rejects Cc, Cf (ZWSP/LRM/RLM/RLO/BOM/Unicode tags), U+2028/U+2029, and lone surrogates in URLs while allowing valid emoji pairs', () => {
    const badChars = [
      '\u0000',
      '\u0009',
      '\u000a',
      '\u000d',
      '\u001f',
      '\u007f',
      '\u0085',
      '\u009f',
      '\u00ad',
      '\u061c',
      '\u200b',
      '\u200c',
      '\u200d',
      '\u200e',
      '\u200f',
      '\u2028',
      '\u2029',
      '\u202e',
      '\u2060',
      '\u2066',
      '\ufeff',
      '\u{e0000}',
      '\u{e0001}',
      '\u{e0041}',
      '\u{e007f}',
      '\ud800',
      '\udbff',
      '\udc00',
      '\udfff',
      '\udc00\ud800',
      '\ud83d\ude00\ud800',
    ];

    for (const ch of badChars) {
      expect(resolveNotificationUrl(LUDY, `/acme/meetings/${MEETING_ID}${ch}`)).toBeNull();
      expect(resolveNotificationUrl(LUDY, `/acme/meetings/${MEETING_ID}?q=${ch}`)).toBeNull();
      expect(resolveNotificationUrl(`${LUDY}${ch}`, `/acme/meetings/${MEETING_ID}`)).toBeNull();
    }

    // Percent-encoded Cf, line/paragraph separators, Unicode tags, and invalid UTF-8 surrogate bytes in pathname.
    for (const encoded of ['%e2%80%8b', '%e2%80%8e', '%e2%80%8f', '%ef%bb%bf', '%e2%80%a8', '%e2%80%a9', '%f3%a0%80%81', '%ed%a0%80']) {
      expect(resolveNotificationUrl(LUDY, `/acme/meetings/${MEETING_ID}${encoded}`)).toBeNull();
    }

    // Valid surrogate pair (emoji) and Vietnamese text in query remain accepted.
    expect(resolveNotificationUrl(LUDY, `/acme/meetings/${MEETING_ID}?tag=\ud83d\ude00`)).toBe(
      `${LUDY}/acme/meetings/${MEETING_ID}?tag=%F0%9F%98%80`,
    );
  });

  it('rejects bearer tokens containing control, format, separator, or lone-surrogate characters', async () => {
    const badTokens = [
      'crx_tok\r\nX-Injected: 1',
      'crx_tok\n',
      'crx_tok\r',
      'crx_tok\u0000',
      'crx_tok\tpart',
      'crx_tok\u0085',
      'crx_tok\u200b',
      'crx_tok\u200e',
      'crx_tok\u202e',
      '\ufeffcrx_tok',
      'crx_tok\u2028',
      'crx_tok\u2029',
      'crx_tok\u{e0001}',
      'crx_tok\ud800',
      'crx_tok\udc00',
    ];

    let fetchCalls = 0;
    let timerStarts = 0;
    let unauthorizedCalls = 0;

    for (const token of badTokens) {
      const poller = createNotificationPoller({
        fetch: async () => {
          fetchCalls += 1;
          return json(200, { json: { items: [] } });
        },
        getSession: () => ({ ludyUrl: LUDY, token, orgSlug: 'acme', notificationsEnabled: true }),
        isOptedIn: () => true,
        showNotification: () => undefined,
        openExternal: async () => undefined,
        onUnauthorized: async () => {
          unauthorizedCalls += 1;
        },
        setInterval: () => {
          timerStarts += 1;
          return 1;
        },
        clearInterval: () => undefined,
      });

      poller.refreshConfig();
      await poller.pollNow();
      poller.stop();
    }

    expect(fetchCalls).toBe(0);
    expect(timerStarts).toBe(0);
    expect(unauthorizedCalls).toBe(0);
  });

  it('enforces 32-bit signed integer ceiling and >= 1ms floor on pollIntervalMs', () => {
    const invalidIntervals = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -100,
      0,
      0.1,
      0.999,
      MAX_POLL_INTERVAL_MS + 0.5,
      MAX_POLL_INTERVAL_MS + 1,
      1e12,
      Number.MAX_SAFE_INTEGER,
    ];

    for (const pollIntervalMs of invalidIntervals) {
      const captured: number[] = [];
      const poller = createNotificationPoller({
        fetch: async () => json(200, { json: { items: [] } }),
        getSession: () => ({ ludyUrl: LUDY, token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true }),
        isOptedIn: () => true,
        showNotification: () => undefined,
        openExternal: async () => undefined,
        onUnauthorized: async () => undefined,
        pollIntervalMs,
        setInterval: (_cb, ms) => {
          captured.push(ms);
          return 1;
        },
        clearInterval: () => undefined,
      });

      poller.refreshConfig();
      expect(captured).toEqual([DESKTOP_NOTIFICATION_POLL_MS]);
      poller.stop();
    }

    for (const validMs of [1, 1_000, DESKTOP_NOTIFICATION_POLL_MS, MAX_POLL_INTERVAL_MS]) {
      const captured: number[] = [];
      const poller = createNotificationPoller({
        fetch: async () => json(200, { json: { items: [] } }),
        getSession: () => ({ ludyUrl: LUDY, token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true }),
        isOptedIn: () => true,
        showNotification: () => undefined,
        openExternal: async () => undefined,
        onUnauthorized: async () => undefined,
        pollIntervalMs: validMs,
        setInterval: (_cb, ms) => {
          captured.push(ms);
          return 1;
        },
        clearInterval: () => undefined,
      });

      poller.refreshConfig();
      expect(captured).toEqual([validMs]);
      poller.stop();
    }
  });

  it('guards describeDesktopNotification against null, primitive, and array items', () => {
    expect(describeDesktopNotification(null as unknown as DesktopNotificationItem, 'acme')).toBeNull();
    expect(describeDesktopNotification(undefined as unknown as DesktopNotificationItem, 'acme')).toBeNull();
    expect(describeDesktopNotification('bad' as unknown as DesktopNotificationItem, 'acme')).toBeNull();
    expect(describeDesktopNotification(42 as unknown as DesktopNotificationItem, 'acme')).toBeNull();
    expect(describeDesktopNotification([] as unknown as DesktopNotificationItem, 'acme')).toBeNull();
  });

  it('guards pollNow against non-array feeds, null/non-object entries, oversized item IDs, and control-char item IDs', async () => {
    const shown: string[] = [];
    const logs: string[] = [];

    const poller = createNotificationPoller({
      fetch: async () => json(200, { json: { items: [] } }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => {
        shown.push(n.body);
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      log: (msg) => {
        logs.push(msg);
      },
    });

    try {
      // Non-array responses before baseline must not crash and must not prematurely mark baselineDone.
      fetchOverride.impl = async () => null;
      await poller.pollNow();
      fetchOverride.impl = async () => ({ items: [] });
      await poller.pollNow();
      fetchOverride.impl = async () => 'unexpected';
      await poller.pollNow();
      expect(shown).toEqual([]);

      // First valid array response establishes baseline without flooding.
      const baselineItem = makeItem('11111111-1111-4111-8111-111111111111');
      fetchOverride.impl = async () => [baselineItem];
      await poller.pollNow();
      expect(shown).toEqual([]);

      // Mix null, primitives, arrays, oversized (>256) IDs, control/format/surrogate IDs, and valid 256-char ID.
      const exactMaxId = 'a'.repeat(MAX_ITEM_ID_LEN);
      const oversizedId = 'b'.repeat(MAX_ITEM_ID_LEN + 1);
      fetchOverride.impl = async () => [
        null,
        undefined,
        'string-entry',
        123,
        [],
        makeItem(oversizedId),
        makeItem('bad\u0007id'),
        makeItem('bad\u200bid'),
        makeItem('\ufeffbad-bom-id'),
        makeItem('bad\u2028id'),
        makeItem('bad\u2029id'),
        makeItem('bad\u{e0001}id'),
        makeItem('bad\ud800id'),
        makeItem(exactMaxId, { kind: 'meetings.tracker_alert' }),
        baselineItem,
      ];
      await poller.pollNow();
      expect(shown).toEqual(['Từ khóa bạn theo dõi có trong biên bản một cuộc họp mới']);
      expect(logs).toEqual([]);
    } finally {
      fetchOverride.impl = null;
      poller.stop();
    }

    // End-to-end HTTP feed with control-char IDs and null entries also delivers valid items cleanly.
    const e2eShown: string[] = [];
    let httpBody: unknown = { json: { items: [makeItem('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')] } };
    const e2ePoller = createNotificationPoller({
      fetch: async () => json(200, httpBody),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => {
        e2eShown.push(n.body);
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await e2ePoller.pollNow();
    expect(e2eShown).toEqual([]);

    httpBody = {
      json: {
        items: [
          null,
          'not-an-object',
          makeItem('bad\u200bid'),
          makeItem('bad\u202eid'),
          makeItem('bad\ud800id'),
          makeItem('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', { kind: 'meetings.weekly' }),
        ],
      },
    };
    await e2ePoller.pollNow();
    expect(e2eShown).toEqual(['Tổng kết các cuộc họp tuần qua đã sẵn sàng']);
    e2ePoller.stop();
  });

  it('isolates throwing isOptedIn, getSession, log, clearInterval, and setInterval callbacks without leaking timers', async () => {
    let throwOptIn = true;
    let throwSession = false;
    let throwLog = true;
    let throwClear = true;
    let throwSet = false;
    let session: NotificationTargetSession = {
      ludyUrl: LUDY,
      token: 'crx_tok',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    let feed: DesktopNotificationItem[] = [makeItem('11111111-1111-4111-8111-111111111111')];
    let fetchMode: 'ok' | 'error' | '401' = 'ok';
    let setCalls = 0;
    let clearCalls = 0;
    const shown: Array<{ onClick: () => void }> = [];
    const opened: string[] = [];

    const poller = createNotificationPoller({
      fetch: async () => {
        if (fetchMode === 'error') throw new Error('network down');
        if (fetchMode === '401') return json(401, { code: 'UNAUTHORIZED' });
        return json(200, { json: { items: feed } });
      },
      getSession: () => {
        if (throwSession) throw new Error('session store unavailable');
        return session;
      },
      isOptedIn: () => {
        if (throwOptIn) throw new Error('prefs read failed');
        return true;
      },
      showNotification: (n) => {
        shown.push(n);
      },
      openExternal: async (url) => {
        opened.push(url);
      },
      onUnauthorized: async () => {
        throw new Error('onUnauthorized boom');
      },
      setInterval: () => {
        setCalls += 1;
        if (throwSet) throw new Error('timer alloc failed');
        return setCalls;
      },
      clearInterval: () => {
        clearCalls += 1;
        if (throwClear) throw new Error('clearInterval boom');
      },
      log: () => {
        if (throwLog) throw new Error('logger boom');
      },
    });

    // Throwing isOptedIn + throwing log must not throw or reject.
    expect(() => poller.refreshConfig()).not.toThrow();
    await expect(poller.pollNow()).resolves.toBeUndefined();
    expect(() => poller.resume()).not.toThrow();
    expect(setCalls).toBe(0);

    // Recover isOptedIn, throw in getSession -> still isolated.
    throwOptIn = false;
    throwSession = true;
    expect(() => poller.refreshConfig()).not.toThrow();
    await expect(poller.pollNow()).resolves.toBeUndefined();
    expect(setCalls).toBe(0);

    // Recover getSession, throw in setInterval -> isolated and does not leave bogus timer handle.
    throwSession = false;
    throwSet = true;
    expect(() => poller.refreshConfig()).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(setCalls).toBe(1);

    // Recover setInterval -> starts cleanly and establishes baseline.
    throwSet = false;
    expect(() => poller.refreshConfig()).not.toThrow();
    await poller.pollNow();
    expect(setCalls).toBe(2);

    // Deliver a notification, then ensure throwing getSession inside onClick is isolated.
    feed = [makeItem('22222222-2222-4222-8222-222222222222'), ...feed];
    await poller.pollNow();
    expect(shown).toHaveLength(1);
    throwSession = true;
    expect(() => shown[0]!.onClick()).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([]);
    throwSession = false;

    // Fetch error and 401 with throwing log and throwing onUnauthorized must resolve cleanly.
    fetchMode = 'error';
    await expect(poller.pollNow()).resolves.toBeUndefined();
    fetchMode = '401';
    await expect(poller.pollNow()).resolves.toBeUndefined();
    fetchMode = 'ok';

    // Throwing clearInterval during suspend() must not throw and must clear internal timer handle
    // so a subsequent resume() starts a new timer instead of thinking the old timer is still active.
    expect(() => poller.suspend()).not.toThrow();
    expect(clearCalls).toBe(1);

    // Poller can restart cleanly after clearInterval threw during suspend().
    throwLog = false;
    session = { ludyUrl: LUDY, token: 'crx_tok_2', orgSlug: 'acme', notificationsEnabled: true };
    expect(() => poller.resume()).not.toThrow();
    expect(setCalls).toBe(3);

    // Throwing clearInterval during terminal stop() must not throw and must clear internal timer handle.
    expect(() => poller.stop()).not.toThrow();
    expect(clearCalls).toBe(2);

    // Calling stop() again does not re-invoke clearInterval on the already-cleared handle.
    expect(() => poller.stop()).not.toThrow();
    expect(clearCalls).toBe(2);

    // After terminal stop(), refreshConfig() and resume() stay strict no-ops (#11313).
    throwClear = false;
    expect(() => poller.refreshConfig()).not.toThrow();
    expect(() => poller.resume()).not.toThrow();
    expect(setCalls).toBe(3);
  });
});
