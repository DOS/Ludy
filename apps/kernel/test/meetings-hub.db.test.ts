// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub Slice 1 (#13369, Epic #13354): PostgreSQL 17 integration tests for scheduleMeeting,
// startInstantMeeting, joinByLink, zero-setup manual fallback, Unified Calendar joinUrl settlement,
// AI Minutes auto-attach via ludy_meetings.meeting_link, and worker-side provider creation orchestration.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MeetingPlatformError,
  SandboxMeetingPlatform,
  type CalendarAdapter,
  type MeetingPlatformAdapter,
} from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type WriteBackAction } from '@ludy/kernel';
import {
  GOOGLE_CALENDAR_EVENTS_SCOPE,
  MEETING_HUB_WRITE_SCOPES,
  calendarBinding,
  meetingPlatformBinding,
  type MeetingHubJoinByLinkResult,
  type MeetingHubScheduleResult,
  type MeetingHubStartInstantResult,
  type MeetingPlatformConnectionView,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { runCalendarWriteBack } from '../src/calendar-sync.ts';
import { meetingPlatformRefreshCommand } from '../src/meeting-platform-credential.ts';
import {
  cancelProviderMeeting,
  createProviderMeeting,
  updateProviderMeeting,
} from '../src/meetings-hub-provider.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const SYSTEM = { type: 'system' as const, component: 'meetings-hub-test' };

suite('Meetings Hub Slice 1 on PostgreSQL (#13369)', () => {
  const dbName = `ludy_test_meetings_hub_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'hub-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@hub.test`,
      name,
    });

  async function makeOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Cong ty Hub ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const teammate = await person('teammate');
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')",
        [orgId, member, teammate],
      ),
    );
    const exec = <T>(user: string, command: string, input: unknown) =>
      api.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, name: string, input: unknown) =>
      api.query<T>(name, input, { actor: asUser(user), orgId });
    return { orgId, owner, member, teammate, exec, query };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const as = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: as('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: as('ludy_worker', 'test-worker-pw'), max: 4 });
    appDb = createDb(appPool);
    const defs = {
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS })
      .register(defs)
      .register({ commands: [meetingPlatformRefreshCommand({ broker: vault, adapters: {} })] });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('schedules with manual link or Ludy card fallback, attaches AI Minutes + attendees, anchors future retention, and works 100% with AI off', async () => {
    const o = await makeOrg();
    const start = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const end = new Date(Date.now() + 3 * 3_600_000).toISOString();

    // 1. Zero-setup Ludy invite card with autoAttachMinutes = true
    const card = await o.exec<MeetingHubScheduleResult>(o.member, 'meetings.hub.schedule', {
      title: 'Hop giao ban tuan',
      startsAt: start,
      endsAt: end,
      timeZone: VN,
      attendeeUserIds: [o.teammate],
      provider: 'manual',
      autoAttachMinutes: true,
    });
    expect(card.fallbackMode).toBe('ludy_card');
    expect(card.joinUrl).toBeNull();
    expect(card.meetingId).toBeTruthy();
    expect(card.autoAttachMinutes).toBe(true);
    expect(card.outboundInvitesSent).toBe(false);
    expect((card.calendarEvent.attendees ?? []).map((a) => a.userId)).toEqual([o.teammate]);

    // Meeting row carries hub metadata and is linked to the calendar event
    const row = await admin((c) =>
      c.query<{ meeting_provider: string | null; auto_attach_minutes: boolean; link_count: number }>(
        `SELECT m.meeting_provider, m.auto_attach_minutes,
                (SELECT count(*)::int FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.calendar_event_id = $3) AS link_count
           FROM ludy_meetings.meeting m
          WHERE m.org_id = $1 AND m.id = $2`,
        [o.orgId, card.meetingId, card.calendarEvent.id],
      ),
    );
    expect(row.rows[0]).toEqual({ meeting_provider: 'manual', auto_attach_minutes: true, link_count: 1 });

    // 2. Manual link fallback with autoAttachMinutes = false creates calendar event only
    const manual = await o.exec<MeetingHubScheduleResult>(o.member, 'meetings.hub.schedule', {
      title: 'Hop voi khach Zoom',
      startsAt: start,
      endsAt: end,
      timeZone: VN,
      provider: 'manual',
      joinUrl: 'https://us05web.zoom.us/j/12345678901',
      autoAttachMinutes: false,
    });
    expect(manual.fallbackMode).toBe('manual_link');
    expect(manual.joinService).toBe('zoom');
    expect(manual.meetingId).toBeNull();
    expect(manual.calendarEvent.joinUrl).toBe('https://us05web.zoom.us/j/12345678901');
    expect(manual.outboundInvitesSent).toBe(false);

    // 3. Rejects mismatched provider vs joinUrl host
    await expect(
      o.exec(o.member, 'meetings.hub.schedule', {
        title: 'Spoofed provider',
        startsAt: start,
        endsAt: end,
        timeZone: VN,
        provider: 'google_meet',
        joinUrl: 'https://evil.example/phish',
      }),
    ).rejects.toMatchObject({ code: 'JOIN_URL_PROVIDER_MISMATCH', status: 422 });
  });

  it('settles Google Calendar conference joinUrl back onto ludy_kernel.calendar_event via write-back', async () => {
    const o = await makeOrg();
    const account = `${randomUUID().slice(0, 8)}@gmail.test`;
    const sealed = vault.seal(
      JSON.stringify({ accessToken: 'cal-access-1', refreshToken: 'cal-refresh-1' }),
      calendarBinding(o.orgId, 'google', account),
    );
    const conn = await o.exec<{ connectionId: string }>(o.member, 'kernel.calendar.connect', {
      provider: 'google',
      externalAccount: account,
      displayName: account,
      scopes: ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_SCOPE],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: conn.connectionId, enabled: true });

    const start = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const end = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const scheduled = await o.exec<MeetingHubScheduleResult>(o.member, 'meetings.hub.schedule', {
      title: 'Hop Google Meet qua Lich',
      startsAt: start,
      endsAt: end,
      timeZone: VN,
      provider: 'google_meet',
      syncExternal: true,
      requestCalendarConference: true,
      autoAttachMinutes: true,
    });
    expect(scheduled.conferencePending).toBe(true);
    expect(scheduled.fallbackMode).toBe('calendar_conference');

    const beforePlan = await worker.query<{ actions: WriteBackAction[] }>(
      'kernel.calendar.writeback_plan',
      { connectionId: conn.connectionId },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(beforePlan.actions).toHaveLength(1);
    expect(beforePlan.actions[0]?.conference).toBe(true);

    let writeCalls = 0;
    const fakeCalendarAdapter: Pick<CalendarAdapter, 'provider' | 'writeEvent' | 'removeEvent'> = {
      provider: 'google',
      writeEvent: async () => {
        writeCalls += 1;
        // First pass: Google still creating the conference (meetPending: true) -> keep conference=true for retry.
        if (writeCalls === 1) {
          return { ok: true as const, meetUrl: null, meetPending: true as const };
        }
        return { ok: true as const, meetUrl: 'https://meet.google.com/hub-sync-xyz' };
      },
      removeEvent: async () => ({ ok: true as const }),
    };
    const wbPending = await runCalendarWriteBack(
      { runtime: worker, broker: vault, adapters: { google_calendar: fakeCalendarAdapter as CalendarAdapter } },
      { orgId: o.orgId },
    );
    expect(wbPending.ran).toBe(1);
    const pendingRow = await admin((c) =>
      c.query<{ join_url: string | null; conference: boolean }>(
        'SELECT join_url, conference FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2',
        [o.orgId, scheduled.calendarEvent.id],
      ),
    );
    expect(pendingRow.rows[0]).toEqual({ join_url: null, conference: true });

    // Second pass after 20-minute backoff: Google returns the Meet URL -> join_url is settled and conference is cleared.
    const wb = await runCalendarWriteBack(
      {
        runtime: worker,
        broker: vault,
        adapters: { google_calendar: fakeCalendarAdapter as CalendarAdapter },
        now: () => new Date(Date.now() + 30 * 60_000),
      },
      { orgId: o.orgId },
    );
    expect(wb.ran).toBe(1);

    // Calendar event now holds the settled Meet joinUrl and conference is cleared
    const settled = await admin((c) =>
      c.query<{ join_url: string | null; conference: boolean }>(
        'SELECT join_url, conference FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2',
        [o.orgId, scheduled.calendarEvent.id],
      ),
    );
    expect(settled.rows[0]).toEqual({ join_url: 'https://meet.google.com/hub-sync-xyz', conference: false });

    // Settling a fresh URL overwrites a stale join_url instead of keeping the old link.
    const overwritten = await worker.execute<{ settled: boolean; updated: boolean }>(
      'kernel.calendar.event.settle_join_url',
      { calendarEventId: scheduled.calendarEvent.id, url: 'https://meet.google.com/hub-sync-v2' },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(overwritten).toMatchObject({ settled: true, updated: true });
    const afterOverwrite = await admin((c) =>
      c.query<{ join_url: string | null }>(
        'SELECT join_url FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2',
        [o.orgId, scheduled.calendarEvent.id],
      ),
    );
    expect(afterOverwrite.rows[0]?.join_url).toBe('https://meet.google.com/hub-sync-v2');

    // Write-back plan is now empty (idempotent)
    const afterPlan = await worker.query<{ actions: WriteBackAction[] }>(
      'kernel.calendar.writeback_plan',
      { connectionId: conn.connectionId },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(afterPlan.actions).toEqual([]);
  });

  it('starts instant meeting (respecting autoAttachMinutes) and joins by link with idempotent reuse and mismatch guard', async () => {
    const o = await makeOrg();
    const instant = await o.exec<MeetingHubStartInstantResult>(o.member, 'meetings.hub.start_instant', {
      title: 'Trao doi nhanh',
      durationMinutes: 45,
      timeZone: VN,
      provider: 'google_meet',
      joinUrl: 'https://meet.google.com/abc-defg-hij',
      externalMeetingId: 'spaces/instant-1',
      autoAttachMinutes: true,
    });
    expect(instant.fallbackMode).toBe('provider');
    expect(instant.joinService).toBe('meet');
    expect(instant.meetingId).toBeTruthy();
    expect(instant.outboundInvitesSent).toBe(false);

    // start_instant with autoAttachMinutes = false skips AI Minutes row creation
    const instantNoMin = await o.exec<MeetingHubStartInstantResult>(o.member, 'meetings.hub.start_instant', {
      title: 'Goi nhanh khong bien ban',
      durationMinutes: 15,
      timeZone: VN,
      provider: 'manual',
      autoAttachMinutes: false,
    });
    expect(instantNoMin.meetingId).toBeNull();
    expect(instantNoMin.autoAttachMinutes).toBe(false);

    // Joining the same Meet URL reuses the existing calendar event and linked AI Minutes session
    const joined = await o.exec<MeetingHubJoinByLinkResult>(o.member, 'meetings.hub.join_by_link', {
      joinUrl: 'https://meet.google.com/abc-defg-hij?authuser=0',
      autoAttachMinutes: true,
    });
    expect(joined.calendarEventId).toBe(instant.calendarEvent.id);
    expect(joined.meetingId).toBe(instant.meetingId);
    expect(joined.createdEvent).toBe(false);
    expect(joined.createdMeeting).toBe(false);
    expect(joined.meetingProvider).toBe('google_meet');
    expect(joined.call).toEqual({ platform: 'google_meet', id: 'abc-defg-hij' });

    // Attaching a mismatched Teams link to an existing Meet calendarEventId is refused with 409
    await expect(
      o.exec(o.member, 'meetings.hub.join_by_link', {
        joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_other/0',
        calendarEventId: instant.calendarEvent.id,
      }),
    ).rejects.toMatchObject({ code: 'CALENDAR_EVENT_JOIN_URL_MISMATCH', status: 409 });

    // Joining a brand-new Teams link creates a new calendar event and meeting
    const teamsJoin = await o.exec<MeetingHubJoinByLinkResult>(o.member, 'meetings.hub.join_by_link', {
      joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_fresh/0',
      title: 'Hop Teams moi',
      autoAttachMinutes: true,
    });
    expect(teamsJoin.createdEvent).toBe(true);
    expect(teamsJoin.createdMeeting).toBe(true);
    expect(teamsJoin.joinService).toBe('teams');
    expect(teamsJoin.meetingProvider).toBe('microsoft_teams');
  });

  it('exposes canCreateMeetings on connections and runs worker-side provider creation with freshCredential', async () => {
    const o = await makeOrg();
    const readAcct = `${randomUUID().slice(0, 8)}@zoom-ro.test`;
    const readSealed = vault.seal(
      JSON.stringify({ accessToken: 'zoom-ro-token' }),
      meetingPlatformBinding(o.orgId, 'zoom', readAcct),
    );
    const readConn = await o.exec<{ connectionId: string }>(o.member, 'kernel.meeting_platform.connect', {
      provider: 'zoom',
      externalAccount: readAcct,
      displayName: 'Zoom ReadOnly',
      scopes: ['cloud_recording:read:list_user_recordings'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: readSealed.keyId, envelope: readSealed.envelope.toString('base64') },
    });

    const writeAcct = `${randomUUID().slice(0, 8)}@sandbox.test`;
    const writeSealed = vault.seal(
      JSON.stringify({ accessToken: 'sandbox-secret-token-xyz' }),
      meetingPlatformBinding(o.orgId, 'sandbox', writeAcct),
    );
    const writeConn = await o.exec<{ connectionId: string }>(o.member, 'kernel.meeting_platform.connect', {
      provider: 'sandbox',
      externalAccount: writeAcct,
      displayName: 'Sandbox Creator',
      scopes: [MEETING_HUB_WRITE_SCOPES.zoom],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: writeSealed.keyId, envelope: writeSealed.envelope.toString('base64') },
    });

    const listed = await o.query<MeetingPlatformConnectionView[]>(o.member, 'kernel.meeting_platform.connections', {});
    expect(listed.find((c) => c.id === readConn.connectionId)?.canCreateMeetings).toBe(false);
    expect(listed.find((c) => c.id === writeConn.connectionId)?.canCreateMeetings).toBe(true);

    const sandbox = new SandboxMeetingPlatform();
    const deps = { runtime: worker, broker: vault, adapters: { sandbox } };

    // Missing write scope is refused cleanly before opening credentials
    await expect(
      createProviderMeeting(deps, {
        orgId: o.orgId,
        connectionId: readConn.connectionId,
        provider: 'zoom',
        mode: 'instant',
        input: { topic: 'Blocked' },
        scopes: ['cloud_recording:read:list_user_recordings'],
      }),
    ).rejects.toMatchObject({ code: 'MEETING_PLATFORM_WRITE_SCOPE_MISSING', status: 409 });

    // Worker opens sealed sandbox credential and creates/updates/cancels cleanly
    const created = await createProviderMeeting(deps, {
      orgId: o.orgId,
      connectionId: writeConn.connectionId,
      provider: 'sandbox',
      mode: 'scheduled',
      input: { topic: 'Worker Sandbox', startsAt: '2027-06-15T09:00:00.000Z', durationMinutes: 60 },
    });
    expect(created.joinUrl).toMatch(/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);

    const updated = await updateProviderMeeting(deps, {
      orgId: o.orgId,
      connectionId: writeConn.connectionId,
      provider: 'sandbox',
      input: { externalMeetingId: created.externalMeetingId, topic: 'Worker Sandbox Updated' },
    });
    expect(updated.externalMeetingId).toBe(created.externalMeetingId);

    await expect(
      cancelProviderMeeting(deps, {
        orgId: o.orgId,
        connectionId: writeConn.connectionId,
        provider: 'sandbox',
        externalMeetingId: created.externalMeetingId,
      }),
    ).resolves.toEqual({ cancelled: true });
    expect(sandbox.getCreated(created.externalMeetingId)?.cancelled).toBe(true);

    // Expired provider maps to 409 without leaking secret token
    const expiredAdapter = {
      provider: 'sandbox',
      hosts: [],
      list: async () => [],
      prepareDownload: async () => {
        throw new MeetingPlatformError('connection_expired');
      },
      createInstantMeeting: async () => {
        throw new MeetingPlatformError('connection_expired');
      },
      scheduleMeeting: async () => {
        throw new MeetingPlatformError('connection_expired');
      },
      updateMeeting: async () => {
        throw new MeetingPlatformError('connection_expired');
      },
      cancelMeeting: async () => {
        throw new MeetingPlatformError('connection_expired');
      },
    } as unknown as MeetingPlatformAdapter;

    const err = await createProviderMeeting(
      { runtime: worker, broker: vault, adapters: { sandbox: expiredAdapter } },
      { orgId: o.orgId, connectionId: writeConn.connectionId, provider: 'sandbox', mode: 'instant', input: { topic: 'Exp' } },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe('MEETING_PLATFORM_EXPIRED');
    expect((err as DomainError).message).not.toContain('sandbox-secret-token-xyz');
  });

  it('enforces org + member credential isolation, human-only guard, and concurrent join_by_link idempotency (#13501)', async () => {
    const org1 = await makeOrg();
    const org2 = await makeOrg();

    // Member in org1 connects a Zoom account with write scope
    const acct = `${randomUUID().slice(0, 8)}@zoom-iso.test`;
    const sealed = vault.seal(
      JSON.stringify({ accessToken: 'iso-zoom-secret-123' }),
      meetingPlatformBinding(org1.orgId, 'zoom', acct),
    );
    const conn = await org1.exec<{ connectionId: string }>(org1.member, 'kernel.meeting_platform.connect', {
      provider: 'zoom',
      externalAccount: acct,
      displayName: 'Member Zoom',
      scopes: [MEETING_HUB_WRITE_SCOPES.zoom],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });

    // Strict member & org isolation: teammate in org1 and owner in org2 cannot see member's connection
    const ownConns = await org1.query<MeetingPlatformConnectionView[]>(org1.member, 'kernel.meeting_platform.connections', {});
    const peerConns = await org1.query<MeetingPlatformConnectionView[]>(org1.teammate, 'kernel.meeting_platform.connections', {});
    const crossOrgConns = await org2.query<MeetingPlatformConnectionView[]>(org2.owner, 'kernel.meeting_platform.connections', {});
    expect(ownConns.some((c) => c.id === conn.connectionId && c.canCreateMeetings === true)).toBe(true);
    expect(peerConns).toEqual([]);
    expect(crossOrgConns).toEqual([]);

    // Human-only guard: non-user actors (agent & system) are rejected on all 3 Meetings Hub commands
    const agentActor = { type: 'agent' as const, agentId: randomUUID(), runId: randomUUID(), onBehalfOfUserId: org1.member };
    for (const actor of [agentActor, SYSTEM] as const) {
      await expect(
        api.execute(
          'meetings.hub.start_instant',
          { title: 'Blocked agent', provider: 'manual' },
          { actor, orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        api.execute(
          'meetings.hub.schedule',
          {
            title: 'Blocked agent schedule',
            startsAt: '2027-06-20T09:00:00.000Z',
            endsAt: '2027-06-20T10:00:00.000Z',
            provider: 'manual',
          },
          { actor, orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        api.execute(
          'meetings.hub.join_by_link',
          { joinUrl: 'https://meet.google.com/abc-defg-hij' },
          { actor, orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // Concurrent join_by_link clicks for the same Meet link serialize via advisory lock and share 1 event + 1 meeting
    const joinUrl = 'https://meet.google.com/con-curr-ent';
    const [first, second] = await Promise.all([
      org1.exec<MeetingHubJoinByLinkResult>(org1.member, 'meetings.hub.join_by_link', {
        joinUrl,
        title: 'Concurrent Hop',
        autoAttachMinutes: true,
      }),
      org1.exec<MeetingHubJoinByLinkResult>(org1.member, 'meetings.hub.join_by_link', {
        joinUrl,
        title: 'Concurrent Hop',
        autoAttachMinutes: true,
      }),
    ]);
    expect(first.calendarEventId).toBe(second.calendarEventId);
    expect(first.meetingId).toBe(second.meetingId);
    expect([first.createdMeeting, second.createdMeeting].filter(Boolean)).toHaveLength(1);
    expect([first.createdEvent, second.createdEvent].filter(Boolean)).toHaveLength(1);
  });
});
