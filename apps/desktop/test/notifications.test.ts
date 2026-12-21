// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/exchange.ts';
import {
  buildPrepMeetingUrl,
  createNotificationPoller,
  describeDesktopNotification,
  DESKTOP_NOTIFICATION_POLL_MS,
  MAX_SEEN_IDS,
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

  it('blocks cross-org dot-segment traversal and C1/bidi chars while accepting 64-char org slugs (#10205)', () => {
    const meetingId = '22222222-2222-4222-8222-222222222222';
    const slug64 = `a${'b'.repeat(62)}c`;
    const slug65 = `a${'b'.repeat(63)}c`;

    // Dot-segment traversal (raw, percent-encoded, mixed, double-encoded, and encoded slash) must be rejected.
    expect(resolveNotificationUrl(LUDY, `/acme/../other-org/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/%2e%2e/other-org/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/%2E%2e/other-org/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/.%2e/other-org/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/%252e%252e/other-org/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/%2525252e%2525252e/other-org/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/./meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/%2e/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/o/acme/../other-org/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/meetings%2f..%2fother-org/meetings/${meetingId}`)).toBeNull();

    // C1 controls and Unicode bidi overrides/isolates (raw and percent-encoded) must be rejected.
    expect(resolveNotificationUrl(LUDY, `/acme/meetings/${meetingId}\u0085`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/meetings/${meetingId}\u009f`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/meetings/${meetingId}\u202e`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/meetings/${meetingId}\u2066`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/meetings/${meetingId}%e2%80%ae`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/acme/meetings/${meetingId}%c2%85`)).toBeNull();

    // Valid 1-char, 2-char, and 64-char org slugs work end-to-end; 65-char and trailing-hyphen slugs are rejected.
    expect(resolveNotificationUrl(LUDY, `/a/meetings/${meetingId}`)).toBe(`${LUDY}/a/meetings/${meetingId}`);
    expect(resolveNotificationUrl(LUDY, `/ab/meetings/${meetingId}`)).toBe(`${LUDY}/ab/meetings/${meetingId}`);
    expect(resolveNotificationUrl(LUDY, `/${slug64}/meetings/${meetingId}`)).toBe(`${LUDY}/${slug64}/meetings/${meetingId}`);
    expect(resolveNotificationUrl(LUDY, `/o/${slug64}/meetings/${meetingId}`)).toBe(`${LUDY}/o/${slug64}/meetings/${meetingId}`);
    expect(buildPrepMeetingUrl(LUDY, slug64, meetingId)).toBe(`${LUDY}/${slug64}/meetings/${meetingId}`);
    expect(
      describeDesktopNotification(
        {
          id: '11111111-1111-4111-8111-111111111111',
          kind: 'meetings.summary_ready',
          subjectType: 'meeting',
          subjectId: meetingId,
          createdAt: '2026-12-19T00:00:00.000Z',
          read: false,
        },
        slug64,
      )?.path,
    ).toBe(`/${slug64}/meetings/${meetingId}`);

    expect(resolveNotificationUrl(LUDY, `/${slug65}/meetings/${meetingId}`)).toBeNull();
    expect(buildPrepMeetingUrl(LUDY, slug65, meetingId)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/a-/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/${'a'.repeat(63)}-/meetings/${meetingId}`)).toBeNull();
    expect(buildPrepMeetingUrl(LUDY, 'acme-', meetingId)).toBeNull();
    expect(buildPrepMeetingUrl(LUDY, '-acme', meetingId)).toBeNull();

    // Reserved /o/ prefix must never backtrack to accept invalid or missing org slugs.
    expect(resolveNotificationUrl(LUDY, `/o/a-/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/o/-acme/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/o/${slug65}/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/o/INVALID/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, '/o//login')).toBeNull();
    expect(resolveNotificationUrl(LUDY, '/o/')).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/o/o/meetings/${meetingId}`)).toBeNull();
    expect(resolveNotificationUrl(LUDY, `/o/%61cme/meetings/${meetingId}`)).toBeNull();
    expect(buildPrepMeetingUrl(LUDY, 'o', meetingId)).toBeNull();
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

  it('ignores stale toast clicks after sign-out, opt-out, org switch, or stop and catches sync openExternal throws (#10205)', async () => {
    const mkItem = (id: string, subjectId: string) => ({
      id,
      kind: 'meetings.summary_ready',
      subjectType: 'meeting',
      subjectId,
      createdAt: '2026-12-19T00:00:00.000Z',
      read: false,
    });
    let session: NotificationTargetSession | null = {
      ludyUrl: LUDY,
      token: 'crx_a',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    let optedIn = true;
    let feed: Array<ReturnType<typeof mkItem>> = [];
    const shown: Array<{ onClick: () => void }> = [];
    const opened: string[] = [];
    const logs: string[] = [];
    let throwSyncOnOpen = false;

    const poller = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feed } }),
      getSession: () => session,
      isOptedIn: () => optedIn,
      showNotification: (n) => void shown.push(n),
      openExternal: (url) => {
        if (throwSyncOnOpen) throw new Error('sync openExternal boom');
        opened.push(url);
        return Promise.resolve();
      },
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      log: (msg) => void logs.push(msg),
    });

    poller.refreshConfig();
    await poller.pollNow();

    feed = [mkItem('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')];
    await poller.pollNow();
    expect(shown).toHaveLength(1);
    const toastA = shown[0]!;

    // Sync throw from openExternal while session matches must be caught and logged.
    throwSyncOnOpen = true;
    expect(() => toastA.onClick()).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(logs.some((l) => l.includes('sync openExternal boom'))).toBe(true);
    throwSyncOnOpen = false;

    // After org switch, clicking the old org's toast is a no-op.
    session = { ludyUrl: LUDY, token: 'crx_b', orgSlug: 'other-org', notificationsEnabled: true };
    toastA.onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([]);

    // After opt-out, clicking is a no-op even if session matches.
    session = { ludyUrl: LUDY, token: 'crx_a', orgSlug: 'acme', notificationsEnabled: true };
    optedIn = false;
    toastA.onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([]);

    // After sign-out, clicking is a no-op.
    optedIn = true;
    session = null;
    toastA.onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([]);

    // After stop(), clicking is a no-op even if session is restored.
    session = { ludyUrl: LUDY, token: 'crx_a', orgSlug: 'acme', notificationsEnabled: true };
    poller.stop();
    toastA.onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([]);
  });

  it('isolates per-item showNotification throws so remaining notifications in the batch still deliver (#10205)', async () => {
    const mkItem = (idx: number) => ({
      id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      kind: 'meetings.summary_ready',
      subjectType: 'meeting',
      subjectId: `10000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      createdAt: '2026-12-19T00:00:00.000Z',
      read: false,
    });
    let feed: Array<ReturnType<typeof mkItem>> = [];
    const delivered: string[] = [];
    const logs: string[] = [];
    let attempt = 0;

    const poller = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feed } }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => {
        attempt += 1;
        if (attempt === 1) throw new Error('os notification daemon busy');
        delivered.push(n.body);
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      log: (msg) => void logs.push(msg),
    });

    poller.refreshConfig();
    await poller.pollNow();

    // 6 unseen items: item 1 throws, items 2..6 (5 items = MAX_NOTIFICATIONS_PER_POLL) still deliver.
    feed = [mkItem(1), mkItem(2), mkItem(3), mkItem(4), mkItem(5), mkItem(6)];
    await poller.pollNow();
    expect(delivered).toHaveLength(5);
    expect(logs.some((l) => l.includes('os notification daemon busy'))).toBe(true);

    // Item 1 was not marked seen on throw, so it delivers on the next poll when OS notifications recover.
    await poller.pollNow();
    expect(delivered).toHaveLength(6);
    poller.stop();
  });

  it('clears seenSet, activeKey, baseline, and interval timer when pollNow runs after sign-out (#10205)', async () => {
    const itemA = {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'meetings.summary_ready',
      subjectType: 'meeting',
      subjectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      createdAt: '2026-12-19T00:00:00.000Z',
      read: false,
    };
    const itemB = {
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'meetings.tracker_alert',
      subjectType: 'meeting',
      subjectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      createdAt: '2026-12-19T00:01:00.000Z',
      read: false,
    };
    let session: NotificationTargetSession | null = {
      ludyUrl: LUDY,
      token: 'crx_same',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    let feed = [itemA];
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

    poller.refreshConfig();
    await poller.pollNow();
    expect(activeTimers).toBe(1);
    expect(shown).toEqual([]);

    // Sign out without calling refreshConfig, then pollNow runs (e.g. timer tick) -> must tear down timer and baseline.
    session = null;
    await poller.pollNow();
    expect(activeTimers).toBe(0);

    // Signing back in with the same session must re-baseline rather than treating itemB as a live delta against stale baselineDone.
    session = { ludyUrl: LUDY, token: 'crx_same', orgSlug: 'acme', notificationsEnabled: true };
    feed = [itemB, itemA];
    await poller.pollNow();
    expect(shown).toEqual([]);
    poller.stop();

    // Mid-flight sign-out during an active poll must also stop the timer and clear stale session state.
    let midSession: NotificationTargetSession | null = {
      ludyUrl: LUDY,
      token: 'crx_mid',
      orgSlug: 'acme',
      notificationsEnabled: true,
    };
    let midTimers = 0;
    let releaseMid!: (res: Response) => void;
    let holdMid = false;
    const midPoller = createNotificationPoller({
      fetch: async () => {
        if (holdMid) {
          holdMid = false;
          return new Promise<Response>((resolve) => {
            releaseMid = resolve;
          });
        }
        return json(200, { json: { items: [itemA] } });
      },
      getSession: () => midSession,
      isOptedIn: () => true,
      showNotification: (n) => void shown.push(n.body),
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => {
        midTimers += 1;
        return midTimers;
      },
      clearInterval: () => {
        midTimers = Math.max(0, midTimers - 1);
      },
    });
    midPoller.refreshConfig();
    await midPoller.pollNow();
    expect(midTimers).toBe(1);
    holdMid = true;
    const inFlightPoll = midPoller.pollNow();
    midSession = null;
    releaseMid(json(200, { json: { items: [itemB, itemA] } }));
    await inFlightPoll;
    expect(midTimers).toBe(0);
    expect(shown).toEqual([]);
    midPoller.stop();
  });

  it('refreshes active unread IDs (LRU), prevents >MAX_SEEN_IDS baseline floods, and skips blank item IDs (#10205)', async () => {
    const mkItem = (idx: number, read = false) => ({
      id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      kind: 'meetings.summary_ready',
      subjectType: 'meeting',
      subjectId: `10000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      createdAt: '2026-12-19T00:00:00.000Z',
      read,
    });

    // Part A: >500-item baseline (550 unread items + blank IDs) must not flood on the second poll.
    const baselineItems = Array.from({ length: MAX_SEEN_IDS + 50 }, (_, i) => mkItem(i + 1, false));
    let feed = [
      { ...mkItem(99999, false), id: '' },
      { ...mkItem(99998, false), id: '   ' },
      ...baselineItems,
    ];
    const shownA: string[] = [];

    const pollerA = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feed } }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_base', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: (n) => void shownA.push(n.body),
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await pollerA.pollNow();
    expect(shownA).toEqual([]);
    // Second poll with identical 550 unread items + blank IDs must emit zero notifications.
    await pollerA.pollNow();
    expect(shownA).toEqual([]);
    // Shrinking a >500-item unread baseline in newest-first order (marking newest read, then removing it) must not evict older active unread items.
    const newestFirst = [...baselineItems].reverse();
    feed = [{ ...newestFirst[0]!, read: true }, ...newestFirst.slice(1)];
    await pollerA.pollNow();
    expect(shownA).toEqual([]);
    feed = newestFirst.slice(2);
    await pollerA.pollNow();
    expect(shownA).toEqual([]);
    // Next poll adding one genuinely new item emits exactly that 1 notification.
    feed = [mkItem(MAX_SEEN_IDS + 51, false), ...newestFirst.slice(2)];
    await pollerA.pollNow();
    expect(shownA).toHaveLength(1);
    pollerA.stop();

    // Part B: LRU refresh keeps a persistent unread item in seenSet past MAX_SEEN_IDS newer items.
    const stickyUnread = mkItem(1, false);
    let feedB = [stickyUnread];
    let shownCountB = 0;

    const pollerB = createNotificationPoller({
      fetch: async () => json(200, { json: { items: feedB } }),
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_lru', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: () => {
        shownCountB += 1;
      },
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    // Baseline stickyUnread.
    await pollerB.pollNow();
    expect(shownCountB).toBe(0);

    // Push 520 newer unread items through across batches of 5 while stickyUnread stays in the feed.
    const totalNewBatches = Math.ceil((MAX_SEEN_IDS + 20) / 5);
    let nextId = 2;
    for (let batch = 0; batch < totalNewBatches; batch += 1) {
      const batchItems = Array.from({ length: 5 }, () => mkItem(nextId++, false));
      feedB = [...batchItems, stickyUnread];
      await pollerB.pollNow();
    }
    const expectedNewShown = totalNewBatches * 5;
    expect(shownCountB).toBe(expectedNewShown);

    // Poll with only stickyUnread left: it must NOT re-fire as a phantom duplicate notification.
    feedB = [stickyUnread];
    await pollerB.pollNow();
    expect(shownCountB).toBe(expectedNewShown);
    pollerB.stop();
  });

  it('latches terminal stop(), falls back invalid pollIntervalMs, and skips blank tokens or malformed URLs (#10205, #11313)', async () => {
    const intervals: number[] = [];
    let activeTimers = 0;
    let fetchCalls = 0;
    let unauthorizedCalls = 0;

    // 1. stop() while suspended permanently latches shutdown so subsequent refreshConfig()/resume()/pollNow() stay no-ops (#11313).
    const poller = createNotificationPoller({
      fetch: async () => {
        fetchCalls += 1;
        return json(200, { json: { items: [] } });
      },
      getSession: () => ({ ludyUrl: LUDY, token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true }),
      isOptedIn: () => true,
      showNotification: () => undefined,
      openExternal: async () => undefined,
      onUnauthorized: async () => undefined,
      setInterval: (_cb, ms) => {
        intervals.push(ms);
        activeTimers += 1;
        return activeTimers;
      },
      clearInterval: () => {
        activeTimers = Math.max(0, activeTimers - 1);
      },
    });

    poller.refreshConfig();
    await poller.pollNow();
    expect(activeTimers).toBe(1);
    expect(fetchCalls).toBe(1);

    poller.suspend();
    expect(activeTimers).toBe(0);
    poller.stop();

    poller.refreshConfig();
    poller.resume();
    await poller.pollNow();
    expect(activeTimers).toBe(0);
    expect(fetchCalls).toBe(1);
    expect(intervals).toEqual([DESKTOP_NOTIFICATION_POLL_MS]);
    poller.stop();

    // 2. Invalid pollIntervalMs (0, -5, NaN, Infinity) must fall back to DESKTOP_NOTIFICATION_POLL_MS.
    for (const invalidMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const captured: number[] = [];
      const p = createNotificationPoller({
        fetch: async () => json(200, { json: { items: [] } }),
        getSession: () => ({ ludyUrl: LUDY, token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true }),
        isOptedIn: () => true,
        showNotification: () => undefined,
        openExternal: async () => undefined,
        onUnauthorized: async () => undefined,
        pollIntervalMs: invalidMs,
        setInterval: (_cb, ms) => {
          captured.push(ms);
          return 1;
        },
        clearInterval: () => undefined,
      });
      p.refreshConfig();
      expect(captured).toEqual([DESKTOP_NOTIFICATION_POLL_MS]);
      p.stop();
    }

    // 3. Blank tokens and malformed ludyUrl/apiUrl must not poll or trigger onUnauthorized.
    const badSessions: NotificationTargetSession[] = [
      { ludyUrl: LUDY, token: '', orgSlug: 'acme', notificationsEnabled: true },
      { ludyUrl: LUDY, token: '   \t\n ', orgSlug: 'acme', notificationsEnabled: true },
      { ludyUrl: 'http://evil.example', token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true },
      { ludyUrl: LUDY, apiUrl: 'http://evil.example', token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true },
      { ludyUrl: LUDY, apiUrl: '', token: 'crx_tok', orgSlug: 'acme', notificationsEnabled: true },
      { ludyUrl: LUDY, token: 'crx_tok', orgSlug: '../evil', notificationsEnabled: true },
    ];
    let badFetchCalls = 0;
    for (const badSession of badSessions) {
      let timersStarted = 0;
      const p = createNotificationPoller({
        fetch: async () => {
          badFetchCalls += 1;
          return json(401, { code: 'UNAUTHORIZED' });
        },
        getSession: () => badSession,
        isOptedIn: () => true,
        showNotification: () => undefined,
        openExternal: async () => undefined,
        onUnauthorized: async () => {
          unauthorizedCalls += 1;
        },
        setInterval: () => {
          timersStarted += 1;
          return 1;
        },
        clearInterval: () => undefined,
      });
      p.refreshConfig();
      await p.pollNow();
      expect(timersStarted).toBe(0);
      p.stop();
    }
    expect(badFetchCalls).toBe(0);
    expect(unauthorizedCalls).toBe(0);
  });
});
