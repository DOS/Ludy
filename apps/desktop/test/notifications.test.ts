// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/exchange.ts';
import {
  createNotificationPoller,
  describeDesktopNotification,
  DESKTOP_NOTIFICATION_POLL_MS,
  resolveNotificationUrl,
  type NotificationTargetSession,
} from '../src/notifications.ts';

const LUDY = 'https://ludy.example.vn';
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('describeDesktopNotification and resolveNotificationUrl', () => {
  it('maps customer messages and approvals to safe web-push-parity Vietnamese copy without PII', () => {
    const conv = describeDesktopNotification(
      {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'kernel.conversation_new',
        subjectType: 'conversation',
        subjectId: '22222222-2222-4222-8222-222222222222',
        createdAt: '2026-11-30T00:00:00.000Z',
        read: false,
      },
      'acme',
    );
    expect(conv).toEqual({
      title: 'Ludy',
      body: 'Có hội thoại mới từ khách hàng cần trả lời',
      path: '/acme/social/inbox?c=22222222-2222-4222-8222-222222222222',
    });

    const appr = describeDesktopNotification(
      {
        id: '33333333-3333-4333-8333-333333333333',
        kind: 'kernel.approval_waiting',
        subjectType: 'proposal',
        subjectId: '44444444-4444-4444-8444-444444444444',
        createdAt: '2026-11-30T00:00:00.000Z',
        read: false,
      },
      'acme',
    );
    expect(appr).toEqual({
      title: 'Ludy',
      body: 'Bạn có đề xuất mới đang chờ duyệt',
      path: '/acme/inbox/44444444-4444-4444-8444-444444444444',
    });
  });

  it('rejects non-UUID subjectIds, invalid org slugs, and non-matching target origins', () => {
    const injected = describeDesktopNotification(
      {
        id: '1',
        kind: 'kernel.approval_waiting',
        subjectType: 'proposal',
        subjectId: 'https://evil.example/steal',
        createdAt: '2026-11-30T00:00:00.000Z',
        read: false,
      },
      'acme',
    );
    expect(injected?.path).toBe('/acme/inbox');
    expect(describeDesktopNotification({ id: '1', kind: 'kernel.approval_waiting', subjectType: null, subjectId: null, createdAt: '2026-11-30T00:00:00.000Z', read: false }, '../evil')).toBeNull();

    expect(resolveNotificationUrl(LUDY, '/acme/inbox/44444444-4444-4444-8444-444444444444')).toBe(
      `${LUDY}/acme/inbox/44444444-4444-4444-8444-444444444444`,
    );
    expect(resolveNotificationUrl(LUDY, '/o/acme/inbox/44444444-4444-4444-8444-444444444444')).toBe(
      `${LUDY}/o/acme/inbox/44444444-4444-4444-8444-444444444444`,
    );
    expect(resolveNotificationUrl(LUDY, 'https://evil.example/phish')).toBeNull();
    expect(resolveNotificationUrl(LUDY, '//evil.example/phish')).toBeNull();
    expect(resolveNotificationUrl(LUDY, '/o/acme/inbox\\bad')).toBeNull();
    expect(resolveNotificationUrl(LUDY, '/o/../../admin')).toBeNull();
    expect(resolveNotificationUrl(LUDY, '/o/acme/../../login')).toBeNull();
  });
});

describe('createNotificationPoller', () => {
  it('stays within 60s latency budget and stays idle when opted out', async () => {
    expect(DESKTOP_NOTIFICATION_POLL_MS).toBeLessThanOrEqual(60_000);
    let calls = 0;
    const poller = createNotificationPoller({
      fetch: async () => {
        calls += 1;
        return json(200, { json: { items: [] } });
      },
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => false,
      showNotification: () => undefined,
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });
    poller.refreshConfig();
    await poller.pollNow();
    expect(calls).toBe(0);
    poller.stop();
  });

  it('baselines existing unread items on first poll, then notifies only newly arrived items and opens validated URL on click', async () => {
    const itemOld = {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'kernel.conversation_new',
      subjectType: 'conversation',
      subjectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      createdAt: '2026-11-30T00:00:00.000Z',
      read: false,
    };
    const itemNew = {
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'kernel.approval_waiting',
      subjectType: 'proposal',
      subjectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      createdAt: '2026-11-30T00:01:00.000Z',
      read: false,
    };
    let feed = [itemOld];
    const shown: Array<{ title: string; body: string; onClick: () => void }> = [];
    const opened: string[] = [];
    const session: NotificationTargetSession = {
      ludyUrl: LUDY,
      token: 'crx_tok',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    const fetchImpl: FetchLike = async (url, init) => {
      expect(String(url)).toBe(`${LUDY}/api/rpc/notifications/desktopFeed`);
      expect(init?.method).toBe('POST');
      return json(200, { json: { items: feed } });
    };

    const poller = createNotificationPoller({
      fetch: fetchImpl,
      getSession: () => session,
      isOptedIn: () => true,
      showNotification: (n) => void shown.push(n),
      openExternal: async (url) => void opened.push(url),
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    poller.refreshConfig();
    await poller.pollNow();
    expect(shown).toHaveLength(0);

    feed = [itemNew, itemOld];
    await poller.pollNow();
    expect(shown).toHaveLength(1);
    expect(shown[0]?.body).toBe('Bạn có đề xuất mới đang chờ duyệt');
    shown[0]!.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(opened).toEqual([`${LUDY}/acme/inbox/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`]);

    // Suspend stops polling until resume.
    poller.suspend();
    feed = [
      {
        id: '33333333-3333-4333-8333-333333333333',
        kind: 'kernel.conversation_new',
        subjectType: 'conversation',
        subjectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        createdAt: '2026-11-30T00:02:00.000Z',
        read: false,
      },
    ];
    await poller.pollNow();
    expect(shown).toHaveLength(1);
    poller.resume();
    await poller.pollNow();
    expect(shown).toHaveLength(2);
    poller.stop();
  });

  it('triggers onUnauthorized when server returns 401', async () => {
    let unauthorized = 0;
    const poller = createNotificationPoller({
      fetch: async () => json(401, { code: 'UNAUTHORIZED' }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: () => undefined,
      openExternal: async () => undefined,
      onUnauthorized: async () => {
        unauthorized += 1;
      },
      setInterval: () => 1,
      clearInterval: () => undefined,
    });
    await poller.pollNow();
    expect(unauthorized).toBe(1);
    poller.stop();
  });

  it('surfaces overflow past MAX_NOTIFICATIONS_PER_POLL on the next poll and starts a fresh baseline on session switch while a poll is in flight', async () => {
    const mkItem = (idx: number) => ({
      id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      kind: 'kernel.approval_waiting',
      subjectType: 'proposal',
      subjectId: `10000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      createdAt: '2026-11-30T00:01:00.000Z',
      read: false,
    });
    let currentFeed: ReturnType<typeof mkItem>[] = [];
    const shown: string[] = [];
    let token = 'crx_a';
    let releaseFirst!: () => void;
    let firstHeld = false;
    const poller = createNotificationPoller({
      fetch: async () => {
        if (!firstHeld && token === 'crx_a') {
          firstHeld = true;
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
        return json(200, { json: { items: currentFeed } });
      },
      getSession: () => ({ ludyUrl: LUDY, token, orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => void shown.push(n.body),
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    poller.refreshConfig();
    await new Promise((r) => setTimeout(r, 0));
    token = 'crx_b';
    currentFeed = [mkItem(1)];
    poller.refreshConfig();
    await new Promise((r) => setTimeout(r, 0));
    releaseFirst();
    await new Promise((r) => setTimeout(r, 0));
    expect(shown).toHaveLength(0);

    currentFeed = [mkItem(2), mkItem(3), mkItem(4), mkItem(5), mkItem(6), mkItem(7)];
    await poller.pollNow();
    expect(shown).toHaveLength(5);
    await poller.pollNow();
    expect(shown).toHaveLength(6);
    poller.stop();
  });

  it('polls apiUrl and opens notification links on ludyUrl in split-origin mode (#7061)', async () => {
    const appOrigin = 'https://app.ludy.vn';
    const apiOrigin = 'https://api.ludy.vn';
    const item = {
      id: '44444444-4444-4444-8444-444444444444',
      kind: 'kernel.approval_waiting',
      subjectType: 'proposal',
      subjectId: '55555555-5555-4555-8555-555555555555',
      createdAt: '2026-11-30T00:01:00.000Z',
      read: false,
    };
    let feed: Array<typeof item> = [];
    const fetchedUrls: string[] = [];
    const opened: string[] = [];
    const shown: Array<{ onClick: () => void }> = [];

    const poller = createNotificationPoller({
      fetch: async (url) => {
        fetchedUrls.push(String(url));
        return json(200, { json: { items: feed } });
      },
      getSession: () => ({
        ludyUrl: appOrigin,
        apiUrl: apiOrigin,
        token: 'crx_tok',
        orgSlug: 'acme',
        notificationsEnabled: true,
      }),
      isOptedIn: () => true,
      showNotification: (n) => void shown.push(n),
      openExternal: async (url) => void opened.push(url),
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    poller.refreshConfig();
    await poller.pollNow();
    feed = [item];
    await poller.pollNow();
    expect(fetchedUrls.every((u) => u === `${apiOrigin}/api/rpc/notifications/desktopFeed`)).toBe(true);
    expect(shown).toHaveLength(1);
    shown[0]!.onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([`${appOrigin}/acme/inbox/55555555-5555-4555-8555-555555555555`]);
    poller.stop();
  });

  it('ignores stale 401 responses after token rotation, account switch, or suspend/resume (#9957)', async () => {
    let session: NotificationTargetSession | null = {
      ludyUrl: LUDY,
      token: 'crx_tok_1',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    let unauthorized = 0;
    let holdNext = false;
    const pollGate: { resolve: ((res: Response) => void) | null } = { resolve: null };

    const poller = createNotificationPoller({
      fetch: async () => {
        if (holdNext) {
          holdNext = false;
          return new Promise<Response>((resolve) => {
            pollGate.resolve = resolve;
          });
        }
        return json(200, { json: { items: [] } });
      },
      getSession: () => session,
      isOptedIn: () => true,
      showNotification: () => undefined,
      openExternal: async () => undefined,
      onUnauthorized: async () => {
        unauthorized += 1;
      },
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    // Case 1: token rotates mid-flight (even before refreshConfig) -> stale 401 ignored.
    holdNext = true;
    const poll1 = poller.pollNow();
    const resolvePoll1 = pollGate.resolve!;
    session = { ludyUrl: LUDY, token: 'crx_tok_2', orgSlug: 'acme', notificationsEnabled: true };
    resolvePoll1(json(401, { code: 'UNAUTHORIZED' }));
    await poll1;
    expect(unauthorized).toBe(0);

    // Case 2: account switches mid-flight with refreshConfig -> stale 401 ignored.
    holdNext = true;
    const poll2 = poller.pollNow();
    const resolvePoll2 = pollGate.resolve!;
    session = { ludyUrl: LUDY, token: 'crx_tok_3', orgSlug: 'beta', notificationsEnabled: true };
    poller.refreshConfig();
    resolvePoll2(json(401, { code: 'UNAUTHORIZED' }));
    await poll2;
    await poller.pollNow();
    expect(unauthorized).toBe(0);

    // Case 3: suspend -> resume starts a newer pollSeq for the same session -> pre-suspend 401 ignored.
    holdNext = true;
    const poll3 = poller.pollNow();
    const resolvePoll3 = pollGate.resolve!;
    poller.suspend();
    poller.resume();
    await poller.pollNow();
    resolvePoll3(json(401, { code: 'UNAUTHORIZED' }));
    await poll3;
    expect(unauthorized).toBe(0);

    poller.stop();
  });

  it('preserves baseline and seenSet across suspend -> refreshConfig -> resume so sleep-time notifications surface (#9957)', async () => {
    const itemBeforeSleep = {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'kernel.conversation_new',
      subjectType: 'conversation',
      subjectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      createdAt: '2026-12-18T09:00:00.000Z',
      read: false,
    };
    const itemDuringSleep = {
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'meetings.summary_ready',
      subjectType: 'meeting',
      subjectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      createdAt: '2026-12-18T09:10:00.000Z',
      read: false,
    };
    const itemOtherAccount = {
      id: '33333333-3333-4333-8333-333333333333',
      kind: 'kernel.approval_waiting',
      subjectType: 'proposal',
      subjectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      createdAt: '2026-12-18T09:15:00.000Z',
      read: false,
    };

    let session: NotificationTargetSession = {
      ludyUrl: LUDY,
      token: 'crx_sleep_a',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    let feed = [itemBeforeSleep];
    const shown: string[] = [];
    let activeTimers = 0;

    const poller = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feed } }),
      getSession: () => session,
      isOptedIn: () => true,
      showNotification: (n) => void shown.push(n.body),
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => {
        activeTimers += 1;
        return activeTimers;
      },
      clearInterval: () => {
        activeTimers = Math.max(0, activeTimers - 1);
      },
    });

    // Establish initial baseline with itemBeforeSleep.
    poller.refreshConfig();
    await poller.pollNow();
    expect(shown).toEqual([]);
    expect(activeTimers).toBe(1);

    // Sleep -> refreshConfig() runs with unchanged session -> must keep baselineDone/seenSet and keep timer stopped.
    poller.suspend();
    expect(activeTimers).toBe(0);
    poller.refreshConfig();
    expect(activeTimers).toBe(0);

    // New notification arrives during sleep -> resume must surface itemDuringSleep without re-showing itemBeforeSleep.
    feed = [itemDuringSleep, itemBeforeSleep];
    poller.resume();
    await poller.pollNow();
    expect(activeTimers).toBe(1);
    expect(shown).toEqual(['Bản nháp biên bản đã sẵn sàng để bạn xem']);

    // Sleep -> account switches during sleep + refreshConfig() -> resets baseline so new account backlog does not flood on resume.
    poller.suspend();
    session = { ludyUrl: LUDY, token: 'crx_sleep_b', orgSlug: 'beta', notificationsEnabled: true };
    feed = [itemOtherAccount];
    poller.refreshConfig();
    expect(activeTimers).toBe(0);
    poller.resume();
    await poller.pollNow();
    expect(shown).toEqual(['Bản nháp biên bản đã sẵn sàng để bạn xem']);

    poller.stop();
  });
});
