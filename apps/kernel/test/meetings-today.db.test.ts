// SPDX-License-Identifier: AGPL-3.0-only
// The Today view (#3955) on a real database: the member's own agenda for today (Vietnam time) with the total time and the facts of each event's brief in one read, working with AI off; a recorded event is briefed
// from its meeting and one whose meeting the member no longer reads is simply empty; and an owner, another member and the system context read none of someone else's agenda or facts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MeetingsTodayFacts } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.today' };
// 09:00 today in Vietnam, as a timestamp: the day of the Today view is the Vietnam day.
const VN_NINE = `(date_trunc('day', now() at time zone 'Asia/Ho_Chi_Minh') at time zone 'Asia/Ho_Chi_Minh' + interval '9 hours')`;

suite('the Today view of the meetings page (#3955)', () => {
  const dbName = `ludy_test_today_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  let connection = '';
  const ids: Record<string, string> = {};
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const today = (who: string) => runtime.query<MeetingsTodayFacts>('meetings.today.facts', {}, { actor: asUser(who), orgId });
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
  async function meeting(title: string, daysAgo: number, recorder: string, readers: string[], series: string | null): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id)
       VALUES ($1, $2, $4, 'vi', now() - ($5 || ' days')::interval, now() - ($5 || ' days')::interval + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date - 1, current_date + 365, $6)`,
      [orgId, id, users[recorder], title, String(daysAgo), series],
    );
    for (const who of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    return id;
  }
  // An agenda event of `lan` starting `startExpr` (a SQL expression) and lasting `minutes`.
  // An event with two invitees unless told otherwise: the Today view leaves out a solo block (#7310).
  async function event(
    title: string,
    startExpr: string,
    minutes: number,
    over: { series?: string | null; meetingId?: string | null; who?: string; connection?: string; external?: string; invitees?: number } = {},
  ): Promise<string> {
    return (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, series_id, meeting_id, invitee_count)
         VALUES ($1, $2, $3, $4, $5, ${startExpr}, ${startExpr} + ($6 || ' minutes')::interval, 'Asia/Ho_Chi_Minh', $7, $8, $9) RETURNING id`,
        [orgId, over.connection ?? connection, users[over.who ?? 'lan'], over.external ?? randomUUID(), title, String(minutes), over.series ?? null, over.meetingId ?? null, over.invitees ?? 2],
      )
    ).rows[0]!.id;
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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const appPool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(appPool);
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of ['owner', 'rec', 'lan', 'other']) users[key] = await upsertIdentity(db, { issuer: 'today', subject: key, email: `${key}@today.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Hôm Nay')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.rec, users.lan, users.other]);
    // The seed (09:00 Vietnam time today) and every read below must see one Vietnam day: in the last 90 seconds before Vietnam midnight a run waits for the day to turn (#4086, as #3486 asks of the agenda test).
    const { rows: left } = await sqlAdmin<{ seconds: number }>(`SELECT extract(epoch FROM (date_trunc('day', now() at time zone 'Asia/Ho_Chi_Minh') + interval '1 day') - (now() at time zone 'Asia/Ho_Chi_Minh'))::float8 AS seconds`);
    const seconds = (left[0] as { seconds: number }).seconds;
    if (seconds < 90) await new Promise((resolve) => setTimeout(resolve, seconds * 1000 + 1000));
    // One series: last week's meeting (decisions and an open item) and this morning's, which lan reads.
    const series = randomUUID();
    ids.series = series;
    ids.earlier = await meeting('Giao ban tuần trước', 7, 'rec', ['lan'], series);
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Tóm tắt', $3::jsonb, 'manual', 'published')`, [orgId, ids.earlier, JSON.stringify(['Chốt giá gói kế toán 15.000.000 đồng'])]);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, tainted, transcript_seconds)
       VALUES ($1, $2, $3, 'Gửi báo giá bản cuối', 'Lan', $4, 'thứ sáu', 'published', 'suggested', false, 10)`,
      [orgId, randomUUID(), ids.earlier, users.lan],
    );
    ids.current = await meeting('Giao ban hôm nay', 0, 'rec', ['lan'], series);
    // This morning's meeting starts at 13:00 Vietnam time, like its event, so it is after the first event and never that event's previous meeting, whatever the hour the test runs at.
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET started_at = ${VN_NINE} + interval '4 hours', ended_at = ${VN_NINE} + interval '4 hours 30 minutes' WHERE org_id = $1 AND id = $2`, [orgId, ids.current]);
    ids.hidden = await meeting('Họp riêng của rec', 1, 'rec', [], null);
    connection = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events) VALUES ($1, $2, $3, 'google', 'lan@calendar.test', 'lan', '{}', true)`, [orgId, connection, users.lan]);
    ids.e1 = await event('Giao ban', `${VN_NINE}`, 60, { series });
    ids.e2 = await event('Giao ban đã ghi', `${VN_NINE} + interval '4 hours'`, 90, { series, meetingId: ids.current as string });
    ids.e3 = await event('Cà phê với khách', `${VN_NINE} + interval '7 hours'`, 60);
    ids.yesterday = await event('Họp hôm qua', `${VN_NINE} - interval '1 day'`, 60, { series });
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists today\'s events in order with the total time and the facts of each brief in one read, and leaves out yesterday', async () => {
    const out = await today('lan');
    expect(out.enabled).toBe(true);
    expect(out.items.map((i) => i.event.id)).toEqual([ids.e1, ids.e2, ids.e3]);
    expect(out.totalMinutes).toBe(60 + 90 + 60);
    const [first, second, third] = out.items;
    // An event of a series before it is recorded: what was decided last time and what is open.
    expect(first?.brief).toMatchObject({ empty: false, previous: { meetingId: ids.earlier }, decisions: ['Chốt giá gói kế toán 15.000.000 đồng'] });
    expect(first?.brief.items.map((i) => i.title)).toEqual(['Gửi báo giá bản cuối']);
    // A recorded event is briefed from its meeting, the same facts the meeting's own page shows.
    expect(second?.event.meetingId).toBe(ids.current);
    expect(second?.brief).toMatchObject({ empty: false, previous: { meetingId: ids.earlier } });
    expect(third?.brief.empty).toBe(true);
    expect(JSON.stringify(out)).not.toContain('Họp hôm qua');
    // The same facts as the brief read one event at a time.
    const alone = await runtime.query('meetings.brief.facts', { meetingId: null, agendaId: ids.e1 }, { actor: asUser('lan'), orgId });
    expect(first?.brief).toEqual(alone);
  });

  it('shows each member their own agenda only, and an owner, another member and the system context none of someone else\'s agenda or facts', async () => {
    // `other` has a calendar and an event of their own: they see that one and not lan's, and lan does not see theirs.
    const otherConnection = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events) VALUES ($1, $2, $3, 'google', 'other@calendar.test', 'other', '{}', true)`, [orgId, otherConnection, users.other]);
    const theirs = await event('Việc riêng của other', `${VN_NINE} + interval '2 hours'`, 30, { who: 'other', connection: otherConnection, series: ids.series as string });
    const mine = await today('other');
    expect(mine.items.map((i) => i.event.id)).toEqual([theirs]);
    expect(JSON.stringify(mine)).not.toMatch(/Giao ban|Cà phê/u);
    expect((await today('lan')).items.map((i) => i.event.id)).not.toContain(theirs);
    // `other` reads neither last week's meeting nor its decisions, so even the event they put in the same series briefs them with nothing.
    expect(mine.items[0]?.brief.empty).toBe(true);
    for (const who of ['owner', 'rec']) {
      const out = await today(who);
      expect(out, who).toEqual({ enabled: false, totalMinutes: 0, items: [] });
    }
    expect(await refuses(runtime.query('meetings.today.facts', {}, { actor: SYSTEM, orgId }))).not.toBeNull();
    // Nor does the facts read of one event of someone else's agenda answer.
    expect(await refuses(runtime.query('meetings.brief.facts', { meetingId: null, agendaId: ids.e1 }, { actor: asUser('rec'), orgId }))).toBe('AGENDA_NOT_FOUND');
  });

  it('says what the caps cut: the briefs after the 20th event, the events after the 50th, and the decisions and open items past the brief caps (#7309)', async () => {
    const many = (count: number) =>
      sqlAdmin(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, invitee_count)
         SELECT $1, $2, $3, gen_random_uuid(), 'Họp thêm ' || g, ${VN_NINE} + (g || ' minutes')::interval, ${VN_NINE} + (g || ' minutes')::interval + interval '10 minutes', 'Asia/Ho_Chi_Minh', 2
           FROM generate_series(1, $4::int) g`,
        [orgId, connection, users.lan, count],
      );
    // A day that is not cut says nothing about a cut.
    const plain = await today('lan');
    expect(plain.moreEvents).toBeUndefined();
    expect(plain.briefsFor).toBeUndefined();
    expect(plain.items[0]?.brief.omitted).toBeUndefined();
    // 25 events: all listed, the facts read for the first 20 only.
    await many(22);
    const twentyFive = await today('lan');
    expect(twentyFive.items).toHaveLength(25);
    expect(twentyFive.briefsFor).toBe(20);
    expect(twentyFive.moreEvents).toBeUndefined();
    // 55 events: the first 50 are listed and the day says it has more.
    await many(30);
    const cut = await today('lan');
    expect(cut.items).toHaveLength(50);
    expect(cut.moreEvents).toBe(true);
    expect(cut.briefsFor).toBe(20);
    // More decisions and open items than a brief lists: it lists 8 and 10 and says how many it left out.
    await sqlAdmin('UPDATE ludy_meetings.meeting_result SET decisions = $3::jsonb WHERE org_id = $1 AND meeting_id = $2', [orgId, ids.earlier, JSON.stringify(Array.from({ length: 11 }, (_, i) => `Quyết định ${i + 1}`))]);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, tainted, transcript_seconds)
       SELECT $1, gen_random_uuid(), $2, 'Việc thêm ' || g, 'Lan', $3, 'thứ sáu', 'published', 'suggested', false, 10 + g FROM generate_series(1, 12) g`,
      [orgId, ids.earlier, users.lan],
    );
    const first = (await today('lan')).items[0];
    expect(first?.brief.decisions).toHaveLength(8);
    expect(first?.brief.items).toHaveLength(10);
    expect(first?.brief.omitted).toEqual({ decisions: 3, items: 3, moreDeals: false });
    await sqlAdmin('UPDATE ludy_meetings.meeting_result SET decisions = $3::jsonb WHERE org_id = $1 AND meeting_id = $2', [orgId, ids.earlier, JSON.stringify(['Chốt giá gói kế toán 15.000.000 đồng'])]);
    await sqlAdmin(`DELETE FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2 AND title LIKE 'Việc thêm %'`, [orgId, ids.earlier]);
    await sqlAdmin(`DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND title LIKE 'Họp thêm %'`, [orgId]);
  });

  it('counts the same invite on two connections once, leaves out a multi-day block and a solo block, and counts only the part of an event inside the Vietnam day (#7310)', async () => {
    const second = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events) VALUES ($1, $2, $3, 'google', 'lan2@calendar.test', 'lan 2', '{}', true)`, [orgId, second, users.lan]);
    const shared = randomUUID();
    const first = await event('Họp chung', `${VN_NINE} + interval '1 hour'`, 60, { external: shared });
    const copy = await event('Họp chung', `${VN_NINE} + interval '1 hour'`, 60, { external: shared, connection: second });
    const trip = await event('Công tác Đà Nẵng', `${VN_NINE}`, 72 * 60);
    const focus = await event('Làm việc riêng', `${VN_NINE} + interval '5 hours'`, 30, { invitees: 0 });
    // 23:00 to 02:00 the next day: 60 minutes are inside today.
    const late = await event('Họp muộn', `${VN_NINE} + interval '14 hours'`, 180);
    const out = await today('lan');
    const listed = out.items.map((i) => i.event.id);
    expect(listed.filter((id) => id === first || id === copy)).toHaveLength(1);
    expect(listed).not.toContain(trip);
    expect(listed).not.toContain(focus);
    expect(listed).toContain(late);
    // The day before: 60 + 90 + 60, the shared hour touching the first event (10:00 to 11:00 after 09:00 to 10:00) and the hour of the late event inside the day.
    expect(out.totalMinutes).toBe(60 + 90 + 60 + 60 + 60);
    await sqlAdmin('DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = ANY($2::uuid[])', [orgId, [first, copy, trip, focus, late]]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [orgId, second]);
  });

  it('merges a copy of an event before it counts the cap: a copy of the 50th event is no 51st, and a real 51st is said (#7309)', async () => {
    const second = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events) VALUES ($1, $2, $3, 'google', 'lan3@calendar.test', 'lan 3', '{}', true)`, [orgId, second, users.lan]);
    const put = (connectionId: string, from: number, to: number) =>
      sqlAdmin(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, invitee_count)
         SELECT $1, $2, $3, 'edge-' || g, 'Họp biên ' || g, ${VN_NINE} + (g || ' minutes')::interval, ${VN_NINE} + (g || ' minutes')::interval + interval '10 minutes', 'Asia/Ho_Chi_Minh', 2
           FROM generate_series($4::int, $5::int) g`,
        [orgId, connectionId, users.lan, from, to],
      );
    // The day holds the 3 seeded events, so 47 more make exactly 50 distinct ones; the 47th is also cached on the second connection.
    await put(connection, 1, 47);
    await put(second, 47, 47);
    const exact = await today('lan');
    expect(exact.items).toHaveLength(50);
    expect(exact.moreEvents).toBeUndefined();
    expect(exact.items.filter((i) => i.event.title === 'Họp biên 47')).toHaveLength(1);
    // A real 51st event is said, and the copy does not take its place in the list.
    await put(connection, 48, 48);
    const cut = await today('lan');
    expect(cut.items).toHaveLength(50);
    expect(cut.moreEvents).toBe(true);
    expect(cut.items.filter((i) => i.event.title === 'Họp biên 47')).toHaveLength(1);
    await sqlAdmin(`DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND title LIKE 'Họp biên %'`, [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [orgId, second]);
  });

  it('says the calendar is not read when the member switched the read off, and does not fail the page for an event whose meeting the member no longer reads', async () => {
    await sqlAdmin(`UPDATE ludy_kernel.calendar_connection SET read_events = false WHERE org_id = $1 AND id = $2`, [orgId, connection]);
    expect(await today('lan')).toEqual({ enabled: false, totalMinutes: 0, items: [] });
    await sqlAdmin(`UPDATE ludy_kernel.calendar_connection SET read_events = true WHERE org_id = $1 AND id = $2`, [orgId, connection]);
    const stray = await event('Gắn nhầm họp riêng', `${VN_NINE} + interval '9 hours'`, 30, { meetingId: ids.hidden as string });
    const out = await today('lan');
    const item = out.items.find((i) => i.event.id === stray);
    expect(item?.brief.empty).toBe(true);
    expect(out.items.map((i) => i.event.id)).toContain(stray);
    expect(out.items.filter((i) => i.event.id !== stray)).toHaveLength(3);
    await sqlAdmin('DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = $2', [orgId, stray]);
  });
});
