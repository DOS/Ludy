// SPDX-License-Identifier: AGPL-3.0-only
// A member's own Google Calendar meetings, read to suggest "record this meeting" (Meetings B1, #3165, plan section 5.1) on a real database: the switch (off by default, on only with a grant that
// carries the events-read scope, off deletes the cache at once), the sweep's write through the one definer (a count, never text; nothing for a connection that is off), the cache read by its member
// alone (an owner, an admin, another member and the system context read none), no invitee address, description or attachment anywhere, the suggestion by time overlap only (one event within 15
// minutes), the member's own click that links a meeting to its event, and nothing that starts a recording.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { AGENDA_LIST_MAX, GOOGLE_CALENDAR_EVENTS_READ_SCOPE, MICROSOFT_CALENDAR_READ_SCOPE, type AgendaList, type AgendaNext, type AgendaPrep, type AgendaSuggestion, type MeetingDetail, type MeetingSummary } from '@ludy/kernel-contract';
import { Runtime, defineQuery } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { CALENDAR_AGENDA_STALE_DAYS, pruneStaleCalendarAgenda } from '../src/meetings-retention.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'test.agenda' };
const suite = ADMIN ? describe : describe.skip;

// The test's own count of rows, in the caller's own context: what row security shows that actor.
const rowsQuery = defineQuery({
  name: 'test.agenda.rows',
  input: z.object({}),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx): Promise<number> => (await ctx.trx.selectFrom('ludy_meetings.calendar_agenda').select('id').where('org_id', '=', ctx.orgId).execute()).length,
});
const systemRowsQuery = defineQuery({
  name: 'test.agenda.system_rows',
  input: z.object({}),
  access: 'system',
  handler: async (ctx): Promise<number> => (await ctx.trx.selectFrom('ludy_meetings.calendar_agenda').select('id').where('org_id', '=', ctx.orgId).execute()).length,
});

suite("the member's own calendar meetings (B1, #3165)", () => {
  const dbName = `ludy_test_agenda_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  let worker: Runtime;
  let workerDb: ReturnType<typeof createDb>;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown = {}) => runtime.query<O>(name, input, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  // A connection of a member: the grant either carries the events-read scope or not; the switch is the member's, through the module's command.
  async function connection(who: string, scopes: string[] = ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_READ_SCOPE], account = `${who}-${randomUUID().slice(0, 6)}@gmail.test`, provider = 'google'): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes) VALUES ($1, $2, $3, $6, $4, $4, $5)`, [orgId, id, users[who], account, scopes, provider]);
    return id;
  }
  const on = (who: string, connectionId: string) => exec(who, 'meetings.agenda.set_read_events', { connectionId, enabled: true });
  const off = (who: string, connectionId: string) => exec(who, 'meetings.agenda.set_read_events', { connectionId, enabled: false });
  const iso = (offsetMinutes: number, from = Date.now()) => new Date(from + offsetMinutes * 60_000).toISOString();
  // What the sweep hands over: events as the adapter parsed them.
  const event = (id: string, startMinutes: number, lengthMinutes = 60, over: Record<string, unknown> = {}) => ({
    id,
    title: `Họp ${id}`,
    startsAt: iso(startMinutes),
    endsAt: iso(startMinutes + lengthMinutes),
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: null,
    invitees: 2,
    ...over,
  });
  // An event placed on today's Vietnam calendar day, at a given hour of it (the list is "today's meetings only, Vietnam time"): it is on that day whatever the time of day the test runs,
  // which an event a few minutes from now is not in the half hour before Vietnamese midnight (#3339, #3333).
  const vnDayStartMs = (now = Date.now()) => {
    const vn = new Date(now + 7 * 3_600_000);
    return Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()) - 7 * 3_600_000;
  };
  const todayAt = (id: string, hour: number, over: Record<string, unknown> = {}) => ({
    ...event(id, 0),
    startsAt: new Date(vnDayStartMs() + hour * 3_600_000).toISOString(),
    endsAt: new Date(vnDayStartMs() + (hour + 1) * 3_600_000).toISOString(),
    ...over,
  });
  const sweep = (connectionId: string, events: unknown[], fromMinutes = -24 * 60) => worker.execute<{ written: number }>('meetings.agenda.replace', { connectionId, from: iso(fromMinutes), events }, { actor: SYSTEM, orgId });
  const cached = async (connectionId: string) => (await sqlAdmin<{ external_id: string; meeting_id: string | null }>('SELECT external_id, meeting_id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2 ORDER BY starts_at', [orgId, connectionId])).rows;
  async function meeting(recorder: string, startMinutes: number, lengthMinutes = 60): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Cuộc họp đã ghi', 'vi', $4, $5, $6, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [orgId, id, users[recorder], iso(startMinutes), iso(startMinutes + lengthMinutes), lengthMinutes * 60],
    );
    return id;
  }
  const meetingCount = async () => Number((await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1', [orgId])).rows[0]?.n);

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
    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, rowsQuery, systemRowsQuery] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    workerDb = createDb(workerPool);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of ['owner', 'admin', 'lan', 'nam', 'outsider']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'agenda', subject: key, email: `${key}@agenda.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Lịch')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.admin, users.lan, users.nam]);
  }, 300_000);

  // Each test starts without the members' connections and caches: the list and the suggestion look at all of a member's own events.
  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1', [orgId]);
    // The card hides an event a meeting of the member covers, so meetings of earlier tests would hide this test's events.
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('is off by default: a connection reads busy times only, the sweep writes nothing for it and the list says it is off', async () => {
    const c = await connection('lan');
    expect(await query<AgendaList>('lan', 'meetings.agenda.list')).toEqual({ enabled: false, events: [] });
    expect(await sweep(c, [event('e1', 30)])).toEqual({ connectionId: c, written: 0 });
    expect(await cached(c)).toEqual([]);
    const view = (await sqlAdmin<{ read_events: boolean }>('SELECT read_events FROM ludy_kernel.calendar_connection WHERE id = $1', [c])).rows[0];
    expect(view?.read_events).toBe(false);
  });

  it("turns on only for the member's own active connection whose grant carries the events-read scope; a refusal leaves it as it was", async () => {
    const withoutScope = await connection('lan', ['https://www.googleapis.com/auth/calendar.freebusy']);
    expect(await refuses(on('lan', withoutScope))).toBe('CALENDAR_READ_SCOPE_MISSING');
    const mine = await connection('lan');
    // Another member (an admin included) cannot switch it: it is not found for them.
    for (const who of ['nam', 'admin', 'owner']) expect(await refuses(on(who, mine)), who).toBe('CALENDAR_NOT_FOUND');
    expect((await sqlAdmin<{ read_events: boolean }>('SELECT read_events FROM ludy_kernel.calendar_connection WHERE id = ANY($1)', [[withoutScope, mine]])).rows.every((r) => r.read_events === false)).toBe(true);
    // An expired connection (Google refused the grant) must be connected again first.
    await sqlAdmin("UPDATE ludy_kernel.calendar_connection SET status = 'expired' WHERE id = $1", [mine]);
    expect(await refuses(on('lan', mine))).toBe('CALENDAR_NOT_ACTIVE');
    await sqlAdmin("UPDATE ludy_kernel.calendar_connection SET status = 'active' WHERE id = $1", [mine]);
    expect(await on('lan', mine)).toEqual({ connectionId: mine, readEvents: true });
    expect((await query<AgendaList>('lan', 'meetings.agenda.list')).enabled).toBe(true);
    // The kernel's own view of it: the switch and the grant together.
    const state = await worker.query<{ readEvents: boolean }>('kernel.calendar.connection_state', { connectionId: mine }, { actor: SYSTEM, orgId });
    expect(state?.readEvents).toBe(true);
    await off('lan', mine);
    expect((await worker.query<{ readEvents: boolean }>('kernel.calendar.connection_state', { connectionId: mine }, { actor: SYSTEM, orgId }))?.readEvents).toBe(false);
  });

  it("the sweep writes the member's events through the definer and answers a count; the next sweep replaces them and keeps one linked to a meeting", async () => {
    const c = await connection('lan');
    await on('lan', c);
    expect(await sweep(c, [event('e1', 30), event('e2', 120, 30, { joinUrl: 'https://meet.google.com/abc-defg-hij', invitees: 5 }), event('old', -200)])).toEqual({ connectionId: c, written: 3 });
    expect((await cached(c)).map((r) => r.external_id).sort()).toEqual(['e1', 'e2', 'old']);
    const m = await meeting('lan', 30);
    const e1 = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_meetings.calendar_agenda WHERE connection_id = $1 AND external_id = 'e1'", [c])).rows[0]?.id as string;
    await exec('lan', 'meetings.agenda.link', { agendaId: e1, meetingId: m });
    // Next sweep: e2 moved, e1 is gone from the calendar (but linked, so kept), "old" ended before the window (unlinked, so dropped), a new one appears; a repeated id is written once.
    expect(await sweep(c, [event('e2', 150), event('e3', 300), event('e3', 300)])).toEqual({ connectionId: c, written: 2 });
    expect(await cached(c)).toEqual([
      { external_id: 'e1', meeting_id: m },
      { external_id: 'e2', meeting_id: null },
      { external_id: 'e3', meeting_id: null },
    ]);
    const list = await query<AgendaList>('lan', 'meetings.agenda.list');
    expect(list.events.every((e) => e.invitees >= 0)).toBe(true);
  });

  it('works the same for an Outlook connection (B3): the switch needs the Microsoft read scope, the sweep writes through the same definer, and a grant of the other provider opens nothing', async () => {
    const MS = ['openid', 'profile', 'email', MICROSOFT_CALENDAR_READ_SCOPE];
    // The connection view says what the grant carries.
    const c = await connection('lan', MS, `lan-${randomUUID().slice(0, 6)}@congty.example`, 'microsoft');
    const view = (await query<Array<{ id: string; provider: string; canReadEvents: boolean; readEvents: boolean; canWriteBack: boolean }>>('lan', 'kernel.calendar.connections')).find((v) => v.id === c);
    expect(view).toMatchObject({ provider: 'microsoft', canReadEvents: true, readEvents: false, canWriteBack: false });
    // Off by default; on only with the Microsoft scope.
    expect(await query<AgendaList>('lan', 'meetings.agenda.list')).toEqual({ enabled: false, events: [] });
    expect(await sweep(c, [event('o1', 30)])).toEqual({ connectionId: c, written: 0 });
    expect(await on('lan', c)).toMatchObject({ readEvents: true });
    expect(await sweep(c, [event('o1', 30, 60, { joinUrl: 'https://teams.microsoft.com/l/meetup-join/x' })])).toEqual({ connectionId: c, written: 1 });
    const list = await query<AgendaList>('lan', 'meetings.agenda.list');
    expect(list.enabled).toBe(true);
    // The cache is the member's alone, as for Google.
    expect((await query<AgendaList>('nam', 'meetings.agenda.list')).events).toEqual([]);
    // Switching off deletes it at once.
    await off('lan', c);
    expect(await cached(c)).toEqual([]);
    // A Microsoft connection with Google's scope (or the reverse) cannot turn the read on.
    const wrong = await connection('nam', ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_READ_SCOPE], `nam-${randomUUID().slice(0, 6)}@congty.example`, 'microsoft');
    expect(await refuses(on('nam', wrong))).toBe('CALENDAR_READ_SCOPE_MISSING');
    const wrongGoogle = await connection('nam', MS, `nam-${randomUUID().slice(0, 6)}@gmail.test`, 'google');
    expect(await refuses(on('nam', wrongGoogle))).toBe('CALENDAR_READ_SCOPE_MISSING');
  });

  it('keeps only what the table allows: no plaintext address, description or attachment column, a join address that is https, a bounded title', async () => {
    const columns = (await sqlAdmin<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'ludy_meetings' AND table_name = 'calendar_agenda' ORDER BY column_name")).rows.map((r) => r.column_name);
    expect(columns).toEqual(['all_day', 'attendee_email_hashes', 'connection_id', 'ends_at', 'external_id', 'id', 'invitee_count', 'join_url', 'meeting_id', 'org_id', 'rsvp_status', 'series_id', 'starts_at', 'time_zone', 'title', 'updated_at', 'user_id']);
    const c = await connection('nam');
    await on('nam', c);
    await sweep(c, [
      event('long', 30, 60, { title: 'x'.repeat(200), joinUrl: 'http://zoom.us/j/1', invitees: 1000, attendeeEmails: ['Khach.Hang@Example.Test'] }),
      event('mail', 90, 30, { title: 'khach@congty.example gọi 0912345678' }),
    ]);
    const rows = (await sqlAdmin<{ external_id: string; join_url: string | null; invitee_count: number; title: string; attendee_email_hashes: string[] }>('SELECT external_id, join_url, invitee_count, title, attendee_email_hashes FROM ludy_meetings.calendar_agenda WHERE connection_id = $1 ORDER BY external_id', [c])).rows;
    // A join address that is not https is dropped; the invitee count is bounded; attendee emails are stored only as keyed SHA-256 hashes.
    const longRow = rows.find((r) => r.external_id === 'long');
    expect(longRow).toMatchObject({ join_url: null, invitee_count: 1000 });
    expect(longRow?.attendee_email_hashes).toHaveLength(1);
    expect(longRow?.attendee_email_hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(longRow?.attendee_email_hashes[0]).not.toContain('khach');
    // The command's input refuses an absurd count and a title over the cap before the definer sees it.
    expect(await refuses(sweep(c, [event('big', 10, 30, { invitees: 5000 })]))).toBe('VALIDATION');
    expect(await refuses(sweep(c, [event('wide', 10, 30, { title: 'x'.repeat(201) })]))).toBe('VALIDATION');
    // The title is the member's own text as the calendar wrote it: no address is read from anywhere else.
    expect(rows.find((r) => r.external_id === 'mail')?.title).toBe('khach@congty.example gọi 0912345678');
    await expect(sweep(c, [{ ...event('bad', 10), startsAt: 'not a time' }])).rejects.toBeTruthy();
    expect(await refuses(sweep(c, Array.from({ length: 501 }, (_, i) => event(`n${i}`, 30))))).toBe('VALIDATION');
  });

  it('is read by its member alone: another member, an owner, an admin and the system context see none, and a non-member is refused', async () => {
    const c = await connection('lan');
    await on('lan', c);
    await sweep(c, [todayAt('private-1', 10)]);
    expect(await query<number>('lan', 'test.agenda.rows')).toBeGreaterThan(0);
    // The member's own list shows it, so the others' empty lists below are not empty for want of a day match.
    expect((await query<AgendaList>('lan', 'meetings.agenda.list')).events.map((e) => e.title)).toEqual(['Họp private-1']);
    for (const who of ['nam', 'owner', 'admin']) expect(await query<number>(who, 'test.agenda.rows'), who).toBe(0);
    expect(await refuses(query<number>('outsider', 'test.agenda.rows'))).not.toBeNull();
    expect(await worker.query<number>('test.agenda.system_rows', {}, { actor: SYSTEM, orgId })).toBe(0);
    for (const who of ['nam', 'owner', 'admin']) expect((await query<AgendaList>(who, 'meetings.agenda.list')).events, who).toEqual([]);
    // Nobody else can switch it off, link it or clear it either.
    const row = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_meetings.calendar_agenda WHERE external_id = 'private-1'")).rows[0]?.id as string;
    const m = await meeting('nam', 30);
    expect(await refuses(exec('nam', 'meetings.agenda.link', { agendaId: row, meetingId: m }))).toBe('AGENDA_NOT_FOUND');
    expect(await exec('nam', 'meetings.agenda.clear', { connectionId: c })).toMatchObject({ cleared: 0 });
    expect((await cached(c)).length).toBe(1);
  });

  it('turning the switch off deletes the cache at once, a link with it; clearing and a disconnect do the same', async () => {
    const c = await connection('lan');
    await on('lan', c);
    await sweep(c, [event('a', 30), event('b', 90)]);
    const m = await meeting('lan', 30);
    const a = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_meetings.calendar_agenda WHERE connection_id = $1 AND external_id = 'a'", [c])).rows[0]?.id as string;
    await exec('lan', 'meetings.agenda.link', { agendaId: a, meetingId: m });
    await off('lan', c);
    expect(await cached(c)).toEqual([]);
    // A sweep that was in flight when the switch went off writes nothing.
    expect(await sweep(c, [event('late', 30)])).toMatchObject({ written: 0 });
    expect(await cached(c)).toEqual([]);
    // Clearing (after connecting again without the permission) and the cascade of a disconnect.
    await on('lan', c);
    await sweep(c, [event('c', 30)]);
    expect(await exec('lan', 'meetings.agenda.clear', { connectionId: c })).toMatchObject({ cleared: 1 });
    await sweep(c, [event('d', 30)]);
    expect((await cached(c)).length).toBe(1);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE id = $1', [c]);
    expect(await sqlAdmin('SELECT 1 FROM ludy_meetings.calendar_agenda WHERE connection_id = $1', [c]).then((r) => r.rowCount)).toBe(0);
  });

  it('hides the rows of a connection on its way out or whose grant lost the switch, before anything deletes them', async () => {
    const c = await connection('lan');
    await on('lan', c);
    await sweep(c, [todayAt('a', 10)]);
    expect((await query<AgendaList>('lan', 'meetings.agenda.list')).events.length).toBeGreaterThan(0);
    await sqlAdmin("UPDATE ludy_kernel.calendar_connection SET status = 'disconnecting' WHERE id = $1", [c]);
    expect((await query<AgendaList>('lan', 'meetings.agenda.list')).events.filter((e) => e.title === 'Họp a')).toEqual([]);
    expect(await sweep(c, [event('z', 30)])).toMatchObject({ written: 0 });
    await sqlAdmin("UPDATE ludy_kernel.calendar_connection SET status = 'active' WHERE id = $1", [c]);
    await sqlAdmin('UPDATE ludy_kernel.calendar_connection SET read_events = false WHERE id = $1', [c]);
    expect((await query<AgendaList>('lan', 'meetings.agenda.list')).events.filter((e) => e.title === 'Họp a')).toEqual([]);
  });

  it("lists today's meetings only (Vietnam time), earliest first, with a recorded one marked by its meeting", async () => {
    const c = await connection('nam');
    await on('nam', c);
    const vnMidnight = (() => {
      const now = new Date(Date.now() + 7 * 3_600_000);
      return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 7 * 3_600_000;
    })();
    const at = (hour: number) => new Date(vnMidnight + hour * 3_600_000).toISOString();
    const ev = (id: string, startsAt: string, endsAt: string) => ({ ...event(id, 0), startsAt, endsAt });
    await sweep(c, [ev('late', at(15), at(16)), ev('early', at(8), at(9)), ev('tomorrow', at(30), at(31)), ev('yesterday', at(-5), at(-4))], -48 * 60);
    const list = await query<AgendaList>('nam', 'meetings.agenda.list');
    expect(list.events.map((e) => e.title)).toEqual(['Họp early', 'Họp late']);
  });

  it('lists the day by Vietnam time at the end of that day too: at 23:45 an event 30 minutes away is tomorrow\'s, and one earlier today is still listed (#3339, #3333)', async () => {
    const c = await connection('nam');
    await on('nam', c);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 23:45 on today's Vietnam day.
      const base = vnDayStartMs();
      vi.setSystemTime(new Date(base + 23.75 * 3_600_000));
      const soon = { ...event('soon', 30), startsAt: new Date(base + 24.25 * 3_600_000).toISOString(), endsAt: new Date(base + 25.25 * 3_600_000).toISOString() };
      await sweep(c, [todayAt('morning', 9), soon], -24 * 60);
      expect((await query<AgendaList>('nam', 'meetings.agenda.list')).events.map((e) => e.title)).toEqual(['Họp morning']);
      // Just after midnight the same two swap days: the morning one is yesterday's, the other is today's.
      vi.setSystemTime(new Date(base + 24.1 * 3_600_000));
      expect((await query<AgendaList>('nam', 'meetings.agenda.list')).events.map((e) => e.title)).toEqual(['Họp soon']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('suggests the one event a recording overlaps within 15 minutes, and none when two do or none does; a linked meeting shows its event', async () => {
    const c = await connection('lan');
    await on('lan', c);
    // The recording ran from 30 to 90 minutes from now.
    const m = await meeting('lan', 30, 60);
    await sweep(c, [event('far', 300), event('near', 100, 30)]);
    const suggest = (id: string) => query<AgendaSuggestion>('lan', 'meetings.agenda.suggest', { meetingId: id });
    // Starts 10 minutes after the recording ended: within 15 minutes.
    expect(await suggest(m)).toMatchObject({ linked: null, suggestion: { title: 'Họp near' } });
    // A second event close by: no suggestion (never a guess between two).
    await sweep(c, [event('far', 300), event('near', 100, 30), event('also', 85, 30)]);
    expect((await suggest(m)).suggestion).toBeNull();
    // Nothing near: none.
    await sweep(c, [event('far', 300)]);
    expect((await suggest(m)).suggestion).toBeNull();
    // 16 minutes after the end is out; 14 is in.
    await sweep(c, [event('out', 106), event('far', 300)]);
    expect((await suggest(m)).suggestion).toBeNull();
    await sweep(c, [event('in', 104), event('far', 300)]);
    expect((await suggest(m)).suggestion).toMatchObject({ title: 'Họp in' });
    // Linked: the answer is the link, not a suggestion; another member's meeting is refused.
    const row = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_meetings.calendar_agenda WHERE connection_id = $1 AND external_id = 'in'", [c])).rows[0]?.id as string;
    expect(await exec('lan', 'meetings.agenda.link', { agendaId: row, meetingId: m })).toEqual({ agendaId: row, meetingId: m });
    expect(await suggest(m)).toMatchObject({ linked: { title: 'Họp in', meetingId: m }, suggestion: null });
    const other = await meeting('nam', 30);
    expect(await refuses(suggest(other))).toBe('MEETING_NOT_FOUND');
  });

  it('links a meeting the member recorded to one of their events (one event a meeting), and takes the link away', async () => {
    const c = await connection('nam');
    await on('nam', c);
    await sweep(c, [event('x', 30), event('y', 60)]);
    const ids = (await sqlAdmin<{ id: string; external_id: string }>('SELECT id, external_id FROM ludy_meetings.calendar_agenda WHERE connection_id = $1', [c])).rows;
    const x = ids.find((r) => r.external_id === 'x')?.id as string;
    const y = ids.find((r) => r.external_id === 'y')?.id as string;
    const m = await meeting('nam', 30);
    const lanMeeting = await meeting('lan', 30);
    expect(await refuses(exec('nam', 'meetings.agenda.link', { agendaId: x, meetingId: lanMeeting }))).toBe('MEETING_NOT_FOUND');
    expect(await exec('nam', 'meetings.agenda.link', { agendaId: x, meetingId: m })).toEqual({ agendaId: x, meetingId: m });
    expect(await refuses(exec('nam', 'meetings.agenda.link', { agendaId: y, meetingId: m }))).toBe('AGENDA_MEETING_LINKED');
    // An event linked to a meeting is not taken over by another one; the old link goes first.
    const m2 = await meeting('nam', 30);
    expect(await refuses(exec('nam', 'meetings.agenda.link', { agendaId: x, meetingId: m2 }))).toBe('AGENDA_EVENT_LINKED');
    expect((await cached(c)).find((r) => r.external_id === 'x')?.meeting_id).toBe(m);
    expect(await exec('nam', 'meetings.agenda.link', { agendaId: x, meetingId: null })).toEqual({ agendaId: x, meetingId: null });
    expect(await exec('nam', 'meetings.agenda.link', { agendaId: y, meetingId: m })).toMatchObject({ meetingId: m });
    // The row goes with the meeting.
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, m]);
    expect((await cached(c)).map((r) => r.external_id).sort()).toEqual(['x']);
  });

  it('starts no recording and joins no call: nothing but the cache changes', async () => {
    const c = await connection('lan');
    const before = await meetingCount();
    await on('lan', c);
    await sweep(c, [event('joinable', 5, 30, { joinUrl: 'https://meet.google.com/abc-defg-hij' })]);
    const m = await meeting('lan', 0, 30);
    const during = await meetingCount();
    await query('lan', 'meetings.agenda.list');
    await query('lan', 'meetings.agenda.suggest', { meetingId: m });
    expect(await meetingCount()).toBe(during);
    expect(during).toBe(before + 1);
    const recorded = (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_meetings.audio_segment WHERE org_id = $1", [orgId])).rows[0]?.n;
    expect(Number(recorded)).toBe(0);
  });

  it('can be written only by the worker login in the org\'s system context: not by the API login, a user context or another login', async () => {
    const c = await connection('lan');
    await on('lan', c);
    const call = async (user: string, password: string, context: 'system' | 'user' | 'none', rows: unknown[] = [event('hand', 30)]) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      const client = new pg.Client({ connectionString: url.toString() });
      await client.connect();
      try {
        await client.query('BEGIN');
        if (context === 'system') await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        if (context === 'user') await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [users.lan, 'aal1']).catch(() => undefined);
        await client.query('SELECT ludy_meetings.agenda_replace($1::uuid, now(), $2::jsonb)', [c, JSON.stringify(rows)]);
        await client.query('COMMIT');
        return 'ok';
      } catch (error: unknown) {
        return (error as { code?: string; message?: string }).message?.split('\n')[0] ?? 'error';
      } finally {
        await client.end().catch(() => undefined);
      }
    };
    expect(await call('ludy_app', 'test-app-pw', 'system')).toMatch(/permission denied/);
    expect(await call('ludy_worker', 'test-worker-pw', 'none')).toMatch(/MEETINGS_SYSTEM_CONTEXT|NO_CONTEXT|permission denied/);
    // A list with an event that has no usable id is refused whole, before anything is written.
    for (const bad of [{ ...event('x', 30), id: undefined }, { ...event('x', 30), id: '' }, { ...event('x', 30), id: 7 }]) {
      expect(await call('ludy_worker', 'test-worker-pw', 'system', [event('keep', 30), bad])).toMatch(/AGENDA_INVALID/);
    }
    expect(await cached(c)).toEqual([]);
    expect(await call('ludy_worker', 'test-worker-pw', 'system')).toBe('ok');
    expect((await cached(c)).map((r) => r.external_id)).toEqual(['hand']);
  });

  it('prunes stale unlinked rows of connections the sweep no longer visits while keeping recent and linked rows (#3246)', async () => {
    expect(CALENDAR_AGENDA_STALE_DAYS).toBe(8);
    const staleConn = await connection('lan');
    const activeConn = await connection('nam');
    await on('lan', staleConn);
    await on('nam', activeConn);
    await sweep(staleConn, [event('stale-expired', 30), event('linked-expired', 120)]);
    await sweep(activeConn, [event('fresh-active', 30), event('linked-active', 120)]);

    const mExpired = await meeting('lan', 120);
    const mActive = await meeting('nam', 120);
    const linkedExpiredId = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_meetings.calendar_agenda WHERE connection_id = $1 AND external_id = 'linked-expired'", [staleConn])).rows[0]?.id as string;
    const linkedActiveId = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_meetings.calendar_agenda WHERE connection_id = $1 AND external_id = 'linked-active'", [activeConn])).rows[0]?.id as string;
    await exec('lan', 'meetings.agenda.link', { agendaId: linkedExpiredId, meetingId: mExpired });
    await exec('nam', 'meetings.agenda.link', { agendaId: linkedActiveId, meetingId: mActive });

    // Simulate an expired connection the sweep no longer visits, plus a historical linked event on an active connection.
    await sqlAdmin("UPDATE ludy_kernel.calendar_connection SET status = 'expired' WHERE id = $1", [staleConn]);
    await sqlAdmin("UPDATE ludy_meetings.calendar_agenda SET updated_at = now() - interval '9 days' WHERE connection_id = $1 OR id = $2", [staleConn, linkedActiveId]);
    await sqlAdmin("UPDATE ludy_meetings.calendar_agenda SET updated_at = now() - interval '2 days' WHERE connection_id = $1 AND external_id = 'fresh-active'", [activeConn]);

    const logged: string[] = [];
    const deleted = await pruneStaleCalendarAgenda({
      workerDb,
      log: { log: (line) => logged.push(line), error: () => undefined },
    });
    expect(deleted).toBe(1);
    expect(logged).toEqual(['[meetings-retention] stale calendar_agenda=1']);
    expect(logged.join('\n')).not.toMatch(/stale-expired|linked-expired|fresh-active|linked-active/);

    // Stale unlinked row is gone; linked rows and recent rows stay.
    expect((await cached(staleConn)).map((r) => r.external_id)).toEqual(['linked-expired']);
    expect((await cached(activeConn)).map((r) => r.external_id).sort()).toEqual(['fresh-active', 'linked-active']);

    // Once a stale event is unlinked, the next prune removes it too.
    await exec('nam', 'meetings.agenda.link', { agendaId: linkedActiveId, meetingId: null });
    expect(await pruneStaleCalendarAgenda({ workerDb, log: { log: () => undefined, error: () => undefined } })).toBe(1);
    expect((await cached(activeConn)).map((r) => r.external_id)).toEqual(['fresh-active']);
  });

  it('restricts calendar_agenda_prune_stale to the worker login outside an org context and rejects bad cutoffs (#3246)', async () => {
    const fn = 'ludy_meetings.calendar_agenda_prune_stale(timestamp with time zone)';
    const meta = (
      await sqlAdmin<{ prosecdef: boolean; proconfig: string[] | null; pub: boolean; app: boolean; tenant: boolean; worker: boolean }>(
        `SELECT p.prosecdef, p.proconfig,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
                pg_catalog.has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app,
                pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant,
                pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker
         FROM pg_catalog.pg_proc p
         WHERE p.oid = $1::regprocedure`,
        [fn],
      )
    ).rows[0];
    expect(meta).toEqual({
      prosecdef: true,
      proconfig: ['search_path=pg_catalog, pg_temp'],
      pub: false,
      app: false,
      tenant: false,
      worker: true,
    });

    const roleExecs = (
      await sqlAdmin<{ rolname: string }>(
        `SELECT r.rolname
         FROM pg_catalog.pg_roles r
         WHERE (r.rolname LIKE 'ludy\\_%' OR r.rolname LIKE 'crove\\_%')
           AND r.rolname NOT LIKE '%\\_test\\_%'
           AND r.rolname NOT LIKE 'ludy\\_test%'
           AND r.rolname NOT LIKE 'crove\\_test%'
           AND r.rolname <> 'ludy_migrate_test'
           AND NOT r.rolsuper
           AND pg_catalog.has_function_privilege(r.oid, $1::regprocedure, 'EXECUTE')
         ORDER BY r.rolname`,
        [fn],
      )
    ).rows.map((r) => r.rolname);
    expect(roleExecs).toEqual(['ludy_worker']);

    const callAs = async (user: string, password: string, cutoffExpr: string, withOrgContext = false) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      const client = new pg.Client({ connectionString: url.toString() });
      await client.connect();
      try {
        await client.query('BEGIN');
        if (withOrgContext) await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        const res = await client.query<{ n: number }>(`SELECT ludy_meetings.calendar_agenda_prune_stale(${cutoffExpr}) AS n`);
        await client.query('COMMIT');
        return `ok:${res.rows[0]?.n ?? 0}`;
      } catch (error: unknown) {
        await client.query('ROLLBACK').catch(() => undefined);
        return (error as { message?: string }).message?.split('\n')[0] ?? 'error';
      } finally {
        await client.end().catch(() => undefined);
      }
    };

    expect(await callAs('ludy_app', 'test-app-pw', "now() - interval '8 days'")).toMatch(/permission denied/);
    expect(await callAs('ludy_worker', 'test-worker-pw', "now() - interval '8 days'", true)).toMatch(/MEETINGS_WORKER_ONLY/);
    expect(await callAs('ludy_worker', 'test-worker-pw', 'NULL')).toMatch(/AGENDA_PRUNE_CUTOFF/);
    expect(await callAs('ludy_worker', 'test-worker-pw', "now() - interval '1 hour'")).toMatch(/AGENDA_PRUNE_CUTOFF/);
    expect(await callAs('ludy_worker', 'test-worker-pw', "now() - interval '8 days'")).toBe('ok:0');
  });

  it('serializes an in-flight agenda_replace and switch-off via FOR SHARE so neither order leaks rows (#3246)', async () => {
    const c = await connection('lan');
    await on('lan', c);

    // Direction 1: agenda_replace holds FOR SHARE with an uncommitted row while switch-off runs concurrently via Promise.all.
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const inFlight = new pg.Client({ connectionString: workerUrl.toString() });
    await inFlight.connect();
    try {
      await inFlight.query('BEGIN');
      await inFlight.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      const inserted = await inFlight.query<{ n: number }>(
        'SELECT ludy_meetings.agenda_replace($1::uuid, $2::timestamptz, $3::jsonb) AS n',
        [c, iso(-24 * 60), JSON.stringify([event('in-flight', 30)])],
      );
      expect(inserted.rows[0]?.n).toBe(1);

      const switchOffPromise = off('lan', c);
      const releaseAfterLock = (async () => {
        let waiting = false;
        for (let i = 0; i < 100 && !waiting; i += 1) {
          const hit = await sqlAdmin(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%calendar_connection%' AND query ILIKE '%for update%'",
          );
          waiting = (hit.rowCount ?? 0) > 0;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(waiting).toBe(true);
        await inFlight.query('COMMIT');
      })();

      const [offResult] = await Promise.all([switchOffPromise, releaseAfterLock]);
      expect(offResult).toEqual({ connectionId: c, readEvents: false });
    } finally {
      await inFlight.end().catch(() => undefined);
    }
    expect(await cached(c)).toEqual([]);

    // Direction 2: switch-off holds FOR UPDATE after disabling read_events while agenda_replace runs concurrently via Promise.all.
    await on('lan', c);
    await sweep(c, [event('before-off', 30)]);
    const switcher = new pg.Client({ connectionString: adminUrl });
    await switcher.connect();
    try {
      await switcher.query('BEGIN');
      await switcher.query('SELECT 1 FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, c]);
      await switcher.query('UPDATE ludy_kernel.calendar_connection SET read_events = false WHERE org_id = $1 AND id = $2', [orgId, c]);
      await switcher.query('DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2', [orgId, c]);

      const replacePromise = sweep(c, [event('late-race', 30)]);
      const commitAfterLock = (async () => {
        let waiting = false;
        for (let i = 0; i < 100 && !waiting; i += 1) {
          const hit = await sqlAdmin(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%agenda_replace%'",
          );
          waiting = (hit.rowCount ?? 0) > 0;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(waiting).toBe(true);
        await switcher.query('COMMIT');
      })();

      const [replaceResult] = await Promise.all([replacePromise, commitAfterLock]);
      expect(replaceResult).toEqual({ connectionId: c, written: 0 });
    } finally {
      await switcher.end().catch(() => undefined);
    }
    expect(await cached(c)).toEqual([]);
  });

  // B2 (#3166): the extension's "Sắp họp" card reads the member's next events through a token that holds the `agenda` scope.
  describe('the next meetings for the extension (the agenda scope)', () => {
    const ext = (who: string, tokenId: string, scopes: readonly string[]) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const, mfaAt: null, extension: { tokenId, scopes } });
    // Inserted directly: a sign-in always asks for meetings with agenda, so these single-scope rows exist to prove what each scope alone opens.
    async function token(who: string, scopes: string[]): Promise<string> {
      const id = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $4, 'Test device', $5, now(), now() + interval '30 days', $3)`,
        [orgId, id, users[who], createHash('sha256').update(randomBytes(32)).digest(), scopes],
      );
      return id;
    }
    const next = (who: string, tokenId: string, scopes: readonly string[] = ['agenda']) => runtime.query<AgendaNext>('meetings.agenda.next', {}, { actor: ext(who, tokenId, scopes), orgId });

    it('answers at most 5 events starting within 30 minutes or running now, none recorded, with title, times and join host only', async () => {
      const c = await connection('lan');
      await on('lan', c);
      await sweep(c, [
        event('later', 31),
        event('soon', 29, 30, { joinUrl: 'https://meet.google.com/abc-defg-hij', title: 'Họp giao ban' }),
        event('running', -20, 40, { joinUrl: 'https://us02web.zoom.us/j/12345?pwd=secret' }),
        event('over', -90, 30),
        event('a', 5),
        event('b', 6),
        event('c', 7),
        event('d', 8),
        event('e', 9),
        event('recorded', 1),
      ]);
      const recordedRow = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_meetings.calendar_agenda WHERE connection_id = $1 AND external_id = 'recorded'", [c])).rows[0]?.id as string;
      // Linked to a meeting that ran far from every event here, so only the link (not the recording's time) hides it.
      await exec('lan', 'meetings.agenda.link', { agendaId: recordedRow, meetingId: await meeting('lan', 600) });
      const t = await token('lan', ['agenda']);
      const answer = await next('lan', t);
      expect(answer.enabled).toBe(true);
      // Earliest first: the running one, then the soon ones; five at most, so the 29 minute one is cut by the limit and the 31 minute one by the window.
      expect(answer.events.map((e) => e.title)).toEqual(['Họp running', 'Họp a', 'Họp b', 'Họp c', 'Họp d']);
      // Exactly these fields: id (for prep pairing, #8914), title, times and joinHost; never join_url or invitee count.
      expect(Object.keys(answer.events[0] ?? {}).sort()).toEqual(['endsAt', 'id', 'joinHost', 'startsAt', 'title']);
      expect(answer.events[0]?.joinHost).toBe('us02web.zoom.us');
      expect(JSON.stringify(answer)).not.toMatch(/secret|pwd|12345|abc-defg/);
      // Without the others in the way the Meet event shows its host and the title as the calendar wrote it.
      await sweep(c, [event('soon', 29, 30, { joinUrl: 'https://meet.google.com/abc-defg-hij', title: 'Họp giao ban' })]);
      expect((await next('lan', t)).events).toEqual([expect.objectContaining({ title: 'Họp giao ban', joinHost: 'meet.google.com' })]);
    });

    it('does not offer an event the member already recorded: a meeting they started within its time hides it from the card', async () => {
      const c = await connection('lan');
      await on('lan', c);
      await sweep(c, [event('recorded', 2, 30), event('open', 26, 30), event('late', 28, 30)]);
      const t = await token('lan', ['agenda']);
      expect((await next('lan', t)).events.map((e) => e.title)).toEqual(['Họp recorded', 'Họp open', 'Họp late']);
      // A meeting started right at the first event's time (the extension made it when the member clicked Start).
      await meeting('lan', 2, 30);
      expect((await next('lan', t)).events.map((e) => e.title)).toEqual(['Họp open', 'Họp late']);
      // Another member's recording hides nothing of this member's.
      await meeting('nam', 26, 30);
      expect((await next('lan', t)).events.map((e) => e.title)).toEqual(['Họp open', 'Họp late']);
    });

    it('answers a title of a hundred emoji, which is under 200 characters but over 200 UTF-16 units', async () => {
      const c = await connection('lan');
      await on('lan', c);
      const emoji = '😀'.repeat(100);
      await sweep(c, [event('emoji', 5, 30, { title: emoji })]);
      const answer = await next('lan', await token('lan', ['agenda']));
      expect(answer.events.map((e) => e.title)).toEqual([emoji]);
    });

    it('says the read is not switched on, and reads nothing for another member', async () => {
      const t = await token('nam', ['agenda']);
      expect(await next('nam', t)).toEqual({ enabled: false, events: [] });
      const c = await connection('lan');
      await on('lan', c);
      await sweep(c, [event('mine', 5)]);
      const n = await connection('nam');
      await on('nam', n);
      expect((await next('nam', t)).events).toEqual([]);
      // Switched off again: the cache is gone and the answer says why.
      await off('lan', c);
      expect(await next('lan', await token('lan', ['agenda']))).toEqual({ enabled: false, events: [] });
    });

    it('opens to the agenda scope alone and to that query alone: a meetings token is refused it, an agenda token is refused everything else', async () => {
      const agendaToken = await token('lan', ['agenda']);
      const meetingsToken = await token('lan', ['meetings']);
      const refusedWith = async (promise: Promise<unknown>) => {
        const error = (await promise.then(() => null, (e: unknown) => e)) as { code?: string; details?: { rule?: string } } | null;
        return error === null ? 'ok' : `${error.code} ${error.details?.rule ?? ''}`.trim();
      };
      expect(await refusedWith(next('lan', meetingsToken, ['meetings']))).toBe('FORBIDDEN extension_scope');
      const as = { actor: ext('lan', agendaToken, ['agenda']), orgId };
      const m = await meeting('lan', 1);
      for (const attempt of [
        () => runtime.query('meetings.agenda.list', {}, as),
        () => runtime.query('meetings.agenda.suggest', { meetingId: m }, as),
        () => runtime.execute('meetings.agenda.set_read_events', { connectionId: randomUUID(), enabled: true }, as),
        () => runtime.execute('meetings.agenda.clear', { connectionId: randomUUID() }, as),
        () => runtime.execute('meetings.agenda.link', { agendaId: randomUUID(), meetingId: m }, as),
        () => runtime.query('meetings.meeting.list', {}, as),
        () => runtime.execute('meetings.meeting.create', { title: 'x', consentMethod: 'told_at_start', visibility: 'attendees', language: 'vi', keepVideo: false }, as),
      ]) {
        expect(await refusedWith(attempt()), 'an agenda token reaches only meetings.agenda.next').toBe('FORBIDDEN extension_scope');
      }
      // The read leaves an audit row naming the token.
      await next('lan', agendaToken);
      const audit = (await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE command = 'meetings.agenda.next' AND org_id = $1", [orgId])).rows;
      expect(audit.length).toBeGreaterThan(0);
      expect(audit.some((r) => r.detail.extensionToken === agendaToken)).toBe(true);
    });

    it('refuses a revoked token at once, and a token of another member', async () => {
      const t = await token('lan', ['agenda']);
      expect((await next('lan', t)).events).toEqual([]);
      expect(await refuses(next('nam', t))).toBe('EXTENSION_TOKEN_INVALID');
      await sqlAdmin('UPDATE ludy_kernel.extension_token SET revoked_at = now() WHERE id = $1', [t]);
      expect(await refuses(next('lan', t))).toBe('EXTENSION_TOKEN_INVALID');
    });

    it('lets the sign-in ask for the agenda scope (with or without meetings) and for no scope the database does not know', async () => {
      const issue = (scopes: string[]) =>
        exec('lan', 'kernel.extension.code.issue', { codeHash: createHash('sha256').update(randomBytes(32)).digest('hex'), codeChallenge: 'A'.repeat(43), scopes, deviceName: 'Test device', extensionId: 'a'.repeat(32) });
      // The agenda scope rides with meetings: alone it is refused (its exchange is a meetings command).
      expect(await refuses(issue(['agenda']))).toBe('VALIDATION');
      expect(await issue(['agenda', 'meetings'])).toMatchObject({ expiresInSeconds: 300 });
      expect(await refuses(issue(['nope']))).toBe('VALIDATION');
      // The database refuses an unknown scope even when the application's own check is bypassed.
      const direct = await sqlAdmin("INSERT INTO ludy_kernel.extension_token (org_id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by) VALUES ($1, $2, $3, 'x', ARRAY['nope'], now(), now() + interval '1 day', $2)", [orgId, users.lan, createHash('sha256').update(randomBytes(32)).digest()]).then(() => 'inserted', (e: { code?: string }) => e.code);
      expect(direct).toBe('23514');
    });

    it('merges twin events across connected calendars and hides an unlinked twin once one copy is linked (#7595)', async () => {
      const c1 = await connection('lan');
      const c2 = await connection('lan');
      await on('lan', c1);
      await on('lan', c2);
      const t = await token('lan', ['agenda']);

      const twin = event('twin', 2, 30);
      await sweep(c1, [twin, event('e2', 5), event('e3', 6), event('e4', 7), event('e5', 8)]);
      await sweep(c2, [twin]);
      expect((await next('lan', t)).events.map((e) => e.title)).toEqual(['Họp twin', 'Họp e2', 'Họp e3', 'Họp e4', 'Họp e5']);

      // Linking one copy of the twin to a meeting far away hides the unlinked twin on the second calendar too.
      const twinRow = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_meetings.calendar_agenda WHERE connection_id = $1 AND external_id = 'twin'", [c1])).rows[0]?.id as string;
      await exec('lan', 'meetings.agenda.link', { agendaId: twinRow, meetingId: await meeting('lan', 600) });
      expect((await next('lan', t)).events.map((e) => e.title)).toEqual(['Họp e2', 'Họp e3', 'Họp e4', 'Họp e5']);
    });

    it('filters solo blocks and >12h blocks while keeping joinUrl-only and 12h meetings (#7595)', async () => {
      const c = await connection('lan');
      await on('lan', c);
      const t = await token('lan', ['agenda']);

      await sweep(c, [
        event('solo-block', 5, 8 * 60, { invitees: 0, joinUrl: null }),
        event('too-long', 6, 13 * 60, { invitees: 3, joinUrl: 'https://meet.google.com/long-call' }),
        event('join-only', 7, 30, { invitees: 0, joinUrl: 'https://meet.google.com/solo-host' }),
        event('max-len', 8, 12 * 60, { invitees: 1, joinUrl: null }),
      ]);
      expect((await next('lan', t)).events.map((e) => e.title)).toEqual(['Họp join-only', 'Họp max-len']);
    });

    it('honors the 30-minute window boundary (#7595)', async () => {
      const c = await connection('lan');
      await on('lan', c);
      const t = await token('lan', ['agenda']);

      const nowMs = Date.now();
      const justInStart = new Date(nowMs + (29 * 60 + 50) * 1000);
      const justInEnd = new Date(justInStart.getTime() + 30 * 60_000);
      await sweep(c, [
        event('just-in', 0, 30, { startsAt: justInStart.toISOString(), endsAt: justInEnd.toISOString() }),
        event('just-out', 31, 30),
      ]);
      expect((await next('lan', t)).events.map((e) => e.title)).toEqual(['Họp just-in']);
    });
  });

  // #4477: upcoming 7-day agenda view and hasTranscript/platform badges on MeetingSummary & MeetingDetail.
  describe('upcoming 7-day agenda and meeting summary enrichment (#4477)', () => {
    it('lists active/upcoming events for today + next 7 Vietnam days, drops ended and >7d events, keeps {} today-only, and enforces member RLS', async () => {
      const c = await connection('lan');
      // Off by default -> disabled empty answer.
      expect(await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'upcoming' })).toEqual({ enabled: false, events: [] });
      await on('lan', c);

      const base = vnDayStartMs();
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // Fix clock at 12:00 noon Vietnam time on `base`.
        vi.setSystemTime(new Date(base + 12 * 3_600_000));
        const slot = (id: string, dayOffset: number, startHour: number, endHour: number) => ({
          ...event(id, 0),
          startsAt: new Date(base + (dayOffset * 24 + startHour) * 3_600_000).toISOString(),
          endsAt: new Date(base + (dayOffset * 24 + endHour) * 3_600_000).toISOString(),
        });
        await sweep(
          c,
          [
            {
              ...slot('multiday', -2, 9, 10),
              endsAt: new Date(base + 13 * 3_600_000).toISOString(),
            },
            slot('ended', 0, 9, 10),
            slot('running', 0, 11.5, 12.5),
            slot('later-today', 0, 15, 16),
            slot('tomorrow', 1, 9, 10),
            slot('day7', 7, 10, 11),
            slot('day7-late', 7, 23 + 59 / 60, 24),
            slot('day8', 8, 10, 11),
          ],
          -96 * 60,
        );

        const upcoming = await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'upcoming' });
        expect(upcoming.enabled).toBe(true);
        expect(upcoming.events.map((e) => e.title)).toEqual(['Họp multiday', 'Họp running', 'Họp later-today', 'Họp tomorrow', 'Họp day7']);

        // Default {} and range: 'today' stay on today (includes ended today and an event begun earlier that still runs today, as 'upcoming' does; excludes tomorrow/day7) (#7310).
        const todayDefault = await query<AgendaList>('lan', 'meetings.agenda.list');
        expect(todayDefault.events.map((e) => e.title)).toEqual(['Họp multiday', 'Họp ended', 'Họp running', 'Họp later-today']);
        const todayExplicit = await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'today' });
        expect(todayExplicit.events.map((e) => e.title)).toEqual(['Họp multiday', 'Họp ended', 'Họp running', 'Họp later-today']);

        // Member-only RLS: other members, owner, and admin see nothing.
        for (const who of ['nam', 'owner', 'admin']) {
          expect(await query<AgendaList>(who, 'meetings.agenda.list', { range: 'upcoming' }), who).toEqual({ enabled: false, events: [] });
        }
        const namConn = await connection('nam');
        await on('nam', namConn);
        expect(await query<AgendaList>('nam', 'meetings.agenda.list', { range: 'upcoming' })).toEqual({ enabled: true, events: [] });
      } finally {
        vi.useRealTimers();
      }
    });

    it('exposes hasTranscript (respecting draft vs published RLS) and caller-scoped platform on meeting.list and meeting.get without leaking joinUrl', async () => {
      const c = await connection('lan');
      await on('lan', c);
      await sweep(c, [
        event('meet-ev', 30, 60, { joinUrl: 'https://meet.google.com/secret-meet-code' }),
        event('zoom-ev', 120, 60, { joinUrl: 'https://us02web.zoom.us/j/987654321?pwd=xyz' }),
        event('teams-ev', 210, 60, { joinUrl: 'https://teams.microsoft.com/l/meetup-join/secret-thread' }),
      ]);
      const rows = (await sqlAdmin<{ id: string; external_id: string }>('SELECT id, external_id FROM ludy_meetings.calendar_agenda WHERE connection_id = $1', [c])).rows;
      const agendaIdOf = (extId: string) => rows.find((r) => r.external_id === extId)?.id as string;

      const mMeet = await meeting('lan', 30, 60);
      const mZoom = await meeting('lan', 120, 60);
      const mTeams = await meeting('lan', 210, 60);
      await exec('lan', 'meetings.agenda.link', { agendaId: agendaIdOf('meet-ev'), meetingId: mMeet });
      await exec('lan', 'meetings.agenda.link', { agendaId: agendaIdOf('zoom-ev'), meetingId: mZoom });
      await exec('lan', 'meetings.agenda.link', { agendaId: agendaIdOf('teams-ev'), meetingId: mTeams });

      // Add nam as reader of mMeet and store a draft transcript segment.
      await exec('lan', 'meetings.reader.add', { meetingId: mMeet, userId: users.nam });
      await exec('lan', 'meetings.transcript.draft_store', {
        meetingId: mMeet,
        segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'Lan', text: 'Xin chào mọi người' }],
      });

      // Recorder sees hasTranscript: true on draft and their own platform codes, never raw joinUrl.
      const lanList = await query<MeetingSummary[]>('lan', 'meetings.meeting.list', {});
      expect(lanList.find((m) => m.id === mMeet)).toMatchObject({ hasTranscript: true, platform: 'meet' });
      expect(lanList.find((m) => m.id === mZoom)).toMatchObject({ hasTranscript: false, platform: 'zoom' });
      expect(lanList.find((m) => m.id === mTeams)).toMatchObject({ hasTranscript: false, platform: 'teams' });
      expect(JSON.stringify(lanList)).not.toMatch(/secret-meet-code|987654321|secret-thread/);

      const lanDetail = await query<MeetingDetail>('lan', 'meetings.meeting.get', { meetingId: mMeet });
      expect(lanDetail).toMatchObject({ hasTranscript: true, platform: 'meet' });
      expect(JSON.stringify(lanDetail)).not.toContain('secret-meet-code');

      // Reader (nam) sees hasTranscript: false while transcript is still draft, and platform: null (lan's calendar is private).
      const namDraftList = await query<MeetingSummary[]>('nam', 'meetings.meeting.list', {});
      expect(namDraftList.find((m) => m.id === mMeet)).toMatchObject({ hasTranscript: false, platform: null });
      const namDraftDetail = await query<MeetingDetail>('nam', 'meetings.meeting.get', { meetingId: mMeet });
      expect(namDraftDetail).toMatchObject({ hasTranscript: false, platform: null });

      // Once transcript is published, reader sees hasTranscript: true (platform stays null).
      await sqlAdmin("UPDATE ludy_meetings.transcript_segment SET stage = 'published' WHERE org_id = $1 AND meeting_id = $2", [orgId, mMeet]);
      const namPubList = await query<MeetingSummary[]>('nam', 'meetings.meeting.list', {});
      expect(namPubList.find((m) => m.id === mMeet)).toMatchObject({ hasTranscript: true, platform: null });
      const namPubDetail = await query<MeetingDetail>('nam', 'meetings.meeting.get', { meetingId: mMeet });
      expect(namPubDetail).toMatchObject({ hasTranscript: true, platform: null });

      // Disabling read_events hides platform immediately on both list and get even before cache deletion.
      await sqlAdmin('UPDATE ludy_kernel.calendar_connection SET read_events = false WHERE id = $1', [c]);
      expect((await query<MeetingSummary[]>('lan', 'meetings.meeting.list', {})).find((m) => m.id === mMeet)?.platform).toBeNull();
      expect((await query<MeetingDetail>('lan', 'meetings.meeting.get', { meetingId: mMeet })).platform).toBeNull();
      await off('lan', c);
    });
  });

  // #10054: multi-calendar deduplication, suggestion accuracy, link concurrency serialization, and cleared-task due dates in prep.
  describe('multi-calendar agenda dedupe, link locking, and prep due dates (#10054)', () => {
    it('deduplicates twin upcoming events across connected calendars (preferring the linked copy) and reports more when distinct events exceed AGENDA_LIST_MAX', async () => {
      const c1 = await connection('lan');
      const c2 = await connection('lan');
      await on('lan', c1);
      await on('lan', c2);

      const twinLinked = event('twin-linked', 120, 60);
      const twinUnlinked = event('twin-unlinked', 240, 60);
      await sweep(c1, [twinLinked, twinUnlinked]);
      await sweep(c2, [twinLinked, twinUnlinked]);

      // Link the copy with the larger id so ORDER BY starts_at, id encounters the unlinked twin first.
      const twinRows = (
        await sqlAdmin<{ id: string }>(
          "SELECT id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND external_id = 'twin-linked' ORDER BY id ASC",
          [orgId],
        )
      ).rows;
      expect(twinRows).toHaveLength(2);
      const m = await meeting('lan', 120, 60);
      await exec('lan', 'meetings.agenda.link', { agendaId: twinRows[1]?.id as string, meetingId: m });

      const merged = await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'upcoming' });
      expect(merged.enabled).toBe(true);
      expect(merged.more).toBeUndefined();
      expect(merged.events.map((e) => ({ title: e.title, meetingId: e.meetingId }))).toEqual([
        { title: 'Họp twin-linked', meetingId: m },
        { title: 'Họp twin-unlinked', meetingId: null },
      ]);

      // Exactly AGENDA_LIST_MAX distinct events duplicated on two calendars (100 raw rows < 101 room) must not set more.
      const exactCap = Array.from({ length: AGENDA_LIST_MAX }, (_, i) => event(`cap-${i}`, 60 + i * 30, 30));
      await exec('lan', 'meetings.agenda.link', { agendaId: twinRows[1]?.id as string, meetingId: null });
      await sweep(c1, exactCap);
      await sweep(c2, exactCap);
      const atCap = await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'upcoming' });
      expect(atCap.events).toHaveLength(AGENDA_LIST_MAX);
      expect(atCap.more).toBeUndefined();

      // Exceeding AGENDA_LIST_MAX distinct events sets more: true and caps the returned list at AGENDA_LIST_MAX.
      const overCap = [...exactCap, event('cap-extra', 60 + AGENDA_LIST_MAX * 30, 30)];
      await sweep(c1, overCap);
      const truncated = await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'upcoming' });
      expect(truncated.events).toHaveLength(AGENDA_LIST_MAX);
      expect(truncated.more).toBe(true);
    });

    it('keeps overlap suggestions for twin invites across two calendars and suppresses the unlinked twin once one copy is linked', async () => {
      const c1 = await connection('lan');
      const c2 = await connection('lan');
      await on('lan', c1);
      await on('lan', c2);

      const m1 = await meeting('lan', 30, 60);
      const twinOverlap = event('twin-overlap', 35, 60);
      await sweep(c1, [twinOverlap]);
      await sweep(c2, [twinOverlap]);

      const suggest = (id: string) => query<AgendaSuggestion>('lan', 'meetings.agenda.suggest', { meetingId: id });
      expect(await suggest(m1)).toMatchObject({
        linked: null,
        suggestion: { title: 'Họp twin-overlap', meetingId: null },
      });

      // Link the copy with the larger id to another meeting so the unlinked twin appears first in SQL order.
      const twinRows = (
        await sqlAdmin<{ id: string }>(
          "SELECT id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND external_id = 'twin-overlap' ORDER BY id ASC",
          [orgId],
        )
      ).rows;
      expect(twinRows).toHaveLength(2);
      const otherMeeting = await meeting('lan', 600, 60);
      await exec('lan', 'meetings.agenda.link', { agendaId: twinRows[1]?.id as string, meetingId: otherMeeting });

      // The already-linked copy must hide its unlinked twin rather than suggesting it for m1.
      expect(await suggest(m1)).toEqual({ meetingId: m1, linked: null, suggestion: null });

      // A separate distinct unlinked overlapping event is still suggested alongside the linked twin.
      const distinctOverlap = event('distinct-overlap', 40, 60);
      await sweep(c1, [twinOverlap, distinctOverlap]);
      expect(await suggest(m1)).toMatchObject({
        linked: null,
        suggestion: { title: 'Họp distinct-overlap', meetingId: null },
      });
    });

    it('serializes concurrent meetings.agenda.link calls on the same event with FOR UPDATE OF a (never locking calendar_connection)', async () => {
      const c = await connection('lan');
      await on('lan', c);
      await sweep(c, [event('race-lock', 30), event('race-parallel', 120), event('conn-unlocked', 210)]);
      const rows = (
        await sqlAdmin<{ id: string; external_id: string }>(
          'SELECT id, external_id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2',
          [orgId, c],
        )
      ).rows;
      const idOf = (extId: string) => rows.find((r) => r.external_id === extId)?.id as string;

      // 1. Deterministic lock-wait proof: a competing transaction holding FOR UPDATE on calendar_agenda blocks agendaLink, which then sees the committed meeting_id and refuses with 409 AGENDA_EVENT_LINKED.
      const m1 = await meeting('lan', 30);
      const m2 = await meeting('lan', 30);
      const lockEvId = idOf('race-lock');
      const holder = new pg.Client({ connectionString: adminUrl });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, lockEvId]);
        await holder.query('UPDATE ludy_meetings.calendar_agenda SET meeting_id = $3 WHERE org_id = $1 AND id = $2', [orgId, lockEvId, m1]);

        const rivalPromise = exec('lan', 'meetings.agenda.link', { agendaId: lockEvId, meetingId: m2 });
        const releaseAfterLock = (async () => {
          let waiting = false;
          for (let i = 0; i < 100 && !waiting; i += 1) {
            const hit = await sqlAdmin(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%calendar_agenda%' AND query ILIKE '%for update%'",
            );
            waiting = (hit.rowCount ?? 0) > 0;
            if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
          }
          expect(waiting).toBe(true);
          await holder.query('COMMIT');
        })();

        const [rivalErr] = await Promise.all([
          rivalPromise.then(
            () => null,
            (error: unknown) => ({ code: (error as { code?: string }).code, status: (error as { status?: number }).status }),
          ),
          releaseAfterLock,
        ]);
        expect(rivalErr).toEqual({ code: 'AGENDA_EVENT_LINKED', status: 409 });
      } finally {
        await holder.end().catch(() => undefined);
      }
      expect((await cached(c)).find((r) => r.external_id === 'race-lock')?.meeting_id).toBe(m1);

      // 2. Real parallel Promise.allSettled race: one link succeeds, the other fails with 409 AGENDA_EVENT_LINKED, and the winner stays persisted.
      const m3 = await meeting('lan', 120);
      const m4 = await meeting('lan', 120);
      const parallelEvId = idOf('race-parallel');
      const race = await Promise.allSettled([
        exec<{ agendaId: string; meetingId: string | null }>('lan', 'meetings.agenda.link', { agendaId: parallelEvId, meetingId: m3 }),
        exec<{ agendaId: string; meetingId: string | null }>('lan', 'meetings.agenda.link', { agendaId: parallelEvId, meetingId: m4 }),
      ]);
      const fulfilled = race.filter((r): r is PromiseFulfilledResult<{ agendaId: string; meetingId: string | null }> => r.status === 'fulfilled');
      const rejected = race.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0]?.reason as { code?: string; status?: number }) ?? {}).toMatchObject({ code: 'AGENDA_EVENT_LINKED', status: 409 });
      expect((await cached(c)).find((r) => r.external_id === 'race-parallel')?.meeting_id).toBe(fulfilled[0]?.value.meetingId);

      // 3. Proof that calendar_connection is never locked by agendaLink: a concurrent FOR UPDATE on calendar_connection does not block linking.
      const m5 = await meeting('lan', 210);
      const unlockedEvId = idOf('conn-unlocked');
      const connLock = new pg.Client({ connectionString: adminUrl });
      await connLock.connect();
      try {
        await connLock.query('BEGIN');
        await connLock.query('SELECT 1 FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, c]);
        expect(await exec('lan', 'meetings.agenda.link', { agendaId: unlockedEvId, meetingId: m5 })).toEqual({ agendaId: unlockedEvId, meetingId: m5 });
        await connLock.query('ROLLBACK');
      } finally {
        await connLock.end().catch(() => undefined);
      }
    });

    it('returns dueDate: null in meetings.agenda.prep when a readable linked task cleared due, falls back to when_parsed when no readable task exists, and bounds action rows per meeting', async () => {
      const c = await connection('lan');
      await on('lan', c);

      const series1 = randomUUID();
      const series2 = randomUUID();
      const prev1 = await meeting('lan', -3 * 24 * 60, 45);
      const prev2 = await meeting('lan', -2 * 24 * 60, 45);
      await sqlAdmin('UPDATE ludy_meetings.meeting SET series_id = $2 WHERE org_id = $1 AND id = $3', [orgId, series1, prev1]);
      await sqlAdmin('UPDATE ludy_meetings.meeting SET series_id = $2 WHERE org_id = $1 AND id = $3', [orgId, series2, prev2]);

      await sweep(c, [event('prep-s1', 20, 30), event('prep-s2', 22, 30)]);
      const agendaRows = (
        await sqlAdmin<{ id: string; external_id: string }>(
          'SELECT id, external_id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2',
          [orgId, c],
        )
      ).rows;
      const agenda1 = agendaRows.find((r) => r.external_id === 'prep-s1')?.id as string;
      const agenda2 = agendaRows.find((r) => r.external_id === 'prep-s2')?.id as string;
      await sqlAdmin('UPDATE ludy_meetings.calendar_agenda SET series_id = $2 WHERE org_id = $1 AND id = $3', [orgId, series1, agenda1]);
      await sqlAdmin('UPDATE ludy_meetings.calendar_agenda SET series_id = $2 WHERE org_id = $1 AND id = $3', [orgId, series2, agenda2]);

      const clearedTaskId = (await exec<{ taskId: string }>('lan', 'kernel.task.create', { title: 'Task with cleared due', assigneePositionId: null })).taskId;
      const datedTaskId = (await exec<{ taskId: string }>('lan', 'kernel.task.create', { title: 'Task with explicit due', assigneePositionId: null })).taskId;
      const privateProjectId = (
        await sqlAdmin<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, name, visibility, owner_user_id, created_by)
           VALUES ($1, 'Dự án riêng không đọc được', 'private', $2, $2) RETURNING id`,
          [orgId, users.nam],
        )
      ).rows[0]?.id as string;
      const hiddenTaskId = randomUUID();

      try {
        await sqlAdmin(`UPDATE ludy_kernel.task SET status = 'in_progress', due = NULL WHERE org_id = $1 AND id = $2`, [orgId, clearedTaskId]);
        await sqlAdmin(`UPDATE ludy_kernel.task SET status = 'in_progress', due = '2026-12-28T05:00:00Z'::timestamptz WHERE org_id = $1 AND id = $2`, [orgId, datedTaskId]);
        await sqlAdmin(
          `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, due)
           VALUES ($1, $2, 'Task in private project', 'human', 'system', 'todo', NULL)`,
          [orgId, hiddenTaskId],
        );
        await sqlAdmin(
          `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by)
           VALUES ($1, $2, $3, $4)`,
          [orgId, privateProjectId, hiddenTaskId, users.nam],
        );

        // Series 1: cleared readable task (must stay null, never resurrect when_parsed), unreadable linked task (falls back to when_parsed), unlinked item (falls back to when_parsed), plus 22 extra rows to exercise per-meeting cap.
        await sqlAdmin(
          `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, when_parsed, transcript_seconds, stage, status, flags, tainted, task_id)
           VALUES
             ($1, $2, 'Việc đã xóa hạn trên công việc', 'Lan', 'thứ sáu', '2026-12-20'::date, 10, 'published', 'accepted', '[]'::jsonb, false, $3),
             ($1, $2, 'Việc gắn công việc dự án riêng', 'Nam', 'thứ bảy', '2026-12-22'::date, 20, 'published', 'accepted', '[]'::jsonb, false, $4),
             ($1, $2, 'Việc chưa giao chưa tạo công việc', 'Lan', 'chủ nhật', '2026-12-25'::date, 30, 'published', 'suggested', '[]'::jsonb, false, NULL)`,
          [orgId, prev1, clearedTaskId, hiddenTaskId],
        );
        for (let i = 0; i < 22; i += 1) {
          await sqlAdmin(
            `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, when_parsed, transcript_seconds, stage, status, flags, tainted, task_id)
             VALUES ($1, $2, $3, 'Lan', 'sau', NULL, $4, 'published', 'suggested', '[]'::jsonb, false, NULL)`,
            [orgId, prev1, `Việc dư ${i}`, 100 + i],
          );
        }

        // Series 2: readable linked task with explicit due date overrides stale when_parsed and is not crowded out by series 1's 25 items.
        await sqlAdmin(
          `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, when_parsed, transcript_seconds, stage, status, flags, tainted, task_id)
           VALUES ($1, $2, 'Việc có hạn mới từ công việc', 'Lan', 'thứ sáu', '2026-12-20'::date, 10, 'published', 'accepted', '[]'::jsonb, false, $3)`,
          [orgId, prev2, datedTaskId],
        );

        const prep = await query<AgendaPrep>('lan', 'meetings.agenda.prep');
        expect(prep.enabled).toBe(true);
        const item1 = prep.items.find((it) => it.agendaId === agenda1);
        const item2 = prep.items.find((it) => it.agendaId === agenda2);
        expect(item1?.openActions).toEqual([
          { title: 'Việc đã xóa hạn trên công việc', dueDate: null },
          { title: 'Việc gắn công việc dự án riêng', dueDate: '2026-12-22' },
          { title: 'Việc chưa giao chưa tạo công việc', dueDate: '2026-12-25' },
        ]);
        expect(item2?.openActions).toEqual([
          { title: 'Việc có hạn mới từ công việc', dueDate: '2026-12-28' },
        ]);
      } finally {
        await sqlAdmin('DELETE FROM ludy_projects.project WHERE org_id = $1 AND id = $2', [orgId, privateProjectId]);
        await sqlAdmin('DELETE FROM ludy_kernel.task WHERE org_id = $1 AND id = ANY($2::uuid[])', [orgId, [clearedTaskId, datedTaskId, hiddenTaskId]]);
      }
    });
  });
});
