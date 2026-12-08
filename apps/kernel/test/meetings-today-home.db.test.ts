// SPDX-License-Identifier: AGPL-3.0-only
// Meetings on Home's "Hôm nay cần bạn" (#5978) on a real database: `meetings.today.home` answers the member's own items only, in the shape every line shares: the minutes drafts they left unpublished for a day or more
// (a proposal), the events of their own calendar that ended earlier today with no meeting recorded (a flag) and their next meeting today (a deadline). A draft of someone else's meeting, a fresh draft, a published one, an
// event of another member, a solo block, a recorded or overlapped event and yesterday's event add nothing; a viewer, an owner with no calendar and the system context get nothing; no title or text of a meeting is in an
// item; and `kernel.today` runs it as the member.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zTodayItems, type TodayItem, type TodayList } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.today-home' };
// 09:00 today in Vietnam, as a timestamp: the day of Home's list is the Vietnam day. The clock of every read below is 12:00 that day.
const VN_NINE = `(date_trunc('day', now() at time zone 'Asia/Ho_Chi_Minh') at time zone 'Asia/Ho_Chi_Minh' + interval '9 hours')`;
// Words that must never reach an item: a meeting's title, an event's title, the text of a draft.
const SECRET_TITLE = 'Họp kín về giá với khách Bảy Hổ';
const SECRET_TEXT = 'Tóm tắt có số 0912 345 678';

suite('Meetings on Home\'s Today (#5978)', () => {
  const dbName = `ludy_test_today_home_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  let now = new Date();
  const ids: Record<string, string> = {};
  const users: Record<string, string> = {};
  const connections: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const home = (who: string) => runtime.query<TodayItem[]>('meetings.today.home', { now: now.toISOString() }, { actor: asUser(who), orgId });
  const byId = (items: readonly TodayItem[], id: string) => items.find((i) => i.id === id);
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

  // A meeting `recorder` records; `startedExpr` is a SQL expression, `retention` the text retention date expression.
  async function meeting(recorder: string, over: { startedExpr?: string; retention?: string } = {}): Promise<string> {
    const id = randomUUID();
    const started = over.startedExpr ?? `${VN_NINE} - interval '2 days'`;
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $4, 'vi', ${started}, ${started} + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date - 1, ${over.retention ?? 'current_date + 365'})`,
      [orgId, id, users[recorder], SECRET_TITLE],
    );
    return id;
  }
  // A minutes result of a meeting, at the moment `atExpr` (a SQL expression).
  const result = (meetingId: string, stage: 'draft' | 'published', atExpr: string) =>
    sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, created_at, updated_at) VALUES ($1, $2, $3, '[]'::jsonb, 'manual', $4, ${atExpr}, ${atExpr})`,
      [orgId, meetingId, SECRET_TEXT, stage],
    );
  async function event(who: string, title: string, startExpr: string, minutes: number, over: { joinUrl?: string | null; invitees?: number; meetingId?: string | null } = {}): Promise<string> {
    return (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, join_url, invitee_count, meeting_id)
         VALUES ($1, $2, $3, $4, $5, ${startExpr}, ${startExpr} + ($6 || ' minutes')::interval, 'Asia/Ho_Chi_Minh', $7, $8, $9) RETURNING id`,
        [orgId, connections[who], users[who], randomUUID(), title, String(minutes), over.joinUrl ?? null, over.invitees ?? 0, over.meetingId ?? null],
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
    for (const key of ['owner', 'rec', 'lan', 'other', 'viewer']) users[key] = await upsertIdentity(db, { issuer: 'today-home', subject: key, email: `${key}@today-home.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Trang Chủ')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`, [orgId, users.rec, users.lan, users.other, users.viewer]);
    // The seed and every read must see one Vietnam day: in the last 90 seconds before Vietnam midnight a run waits for the day to turn (as the Today view's test does).
    const { rows: left } = await sqlAdmin<{ seconds: number }>(`SELECT extract(epoch FROM (date_trunc('day', now() at time zone 'Asia/Ho_Chi_Minh') + interval '1 day') - (now() at time zone 'Asia/Ho_Chi_Minh'))::float8 AS seconds`);
    const seconds = (left[0] as { seconds: number }).seconds;
    if (seconds < 90) await new Promise((resolve) => setTimeout(resolve, seconds * 1000 + 1000));
    now = (await sqlAdmin<{ ts: Date }>(`SELECT (${VN_NINE} + interval '3 hours') AS ts`)).rows[0]!.ts;

    // Drafts. `rec` has two that waited 3 days; one made two hours ago, one already published and one whose text date has passed add nothing. `lan` has exactly one old draft, on a meeting `rec` does not read.
    ids.recOld1 = await meeting('rec');
    ids.recOld2 = await meeting('rec');
    ids.recFresh = await meeting('rec');
    ids.recPublished = await meeting('rec');
    ids.recGone = await meeting('rec', { retention: 'current_date - 1' });
    ids.lanOld = await meeting('lan');
    for (const id of [ids.recOld1, ids.recOld2, ids.recGone, ids.lanOld, ids.recPublished]) await result(id as string, 'draft', `${VN_NINE} - interval '3 days'`);
    await result(ids.recFresh as string, 'draft', `${VN_NINE} + interval '1 hour'`);
    await result(ids.recPublished as string, 'published', `${VN_NINE} - interval '3 days'`);

    // Calendars: `lan` and `other` read their own; `owner`, `rec` and the viewer have none.
    for (const who of ['lan', 'other']) {
      connections[who] = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events) VALUES ($1, $2, $3, 'google', $4, $5, '{}', true)`, [orgId, connections[who], users[who], `${who}@calendar.test`, who]);
    }
    // lan, clock 12:00: ended earlier today with nothing recorded (counted), the same shape but linked to a meeting, one a meeting of lan's own overlaps, a solo block, an event of yesterday and one that ends after the clock.
    ids.counted = await event('lan', SECRET_TITLE, `${VN_NINE}`, 60, { joinUrl: 'https://meet.example.com/abc', invitees: 2 });
    ids.linkedMeeting = await meeting('lan', { startedExpr: `${VN_NINE} + interval '105 minutes'` });
    await event('lan', SECRET_TITLE, `${VN_NINE} + interval '105 minutes'`, 30, { invitees: 1, meetingId: ids.linkedMeeting as string });
    ids.overlapMeeting = await meeting('lan', { startedExpr: `${VN_NINE} + interval '145 minutes'` });
    await event('lan', SECRET_TITLE, `${VN_NINE} + interval '140 minutes'`, 20, { invitees: 3 });
    await event('lan', SECRET_TITLE, `${VN_NINE}`, 30);
    await event('lan', SECRET_TITLE, `${VN_NINE} - interval '1 day'`, 60, { invitees: 2 });
    await event('lan', SECRET_TITLE, `${VN_NINE} + interval '2 hours 30 minutes'`, 60, { invitees: 2 });
    // Later today: a solo block at 14:00 (not a meeting), the next meeting at 15:00 and another at 17:00.
    await event('lan', SECRET_TITLE, `${VN_NINE} + interval '5 hours'`, 60);
    ids.next = await event('lan', SECRET_TITLE, `${VN_NINE} + interval '6 hours'`, 60, { invitees: 1 });
    await event('lan', SECRET_TITLE, `${VN_NINE} + interval '8 hours'`, 60, { joinUrl: 'https://meet.example.com/xyz' });
    // other has one ended and unrecorded meeting of their own.
    await event('other', SECRET_TITLE, `${VN_NINE}`, 60, { invitees: 1 });
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists the drafts a member left unpublished for a day or more as one proposal, and leaves out a fresh draft, a published one and one whose text date has passed', async () => {
    const items = await home('rec');
    expect(zTodayItems.safeParse(items).success).toBe(true);
    expect(byId(items, 'drafts-waiting')).toEqual({
      kind: 'proposal',
      app: 'meetings',
      id: 'drafts-waiting',
      title: { key: 'meetings.draftsWaiting', params: { count: 2 } },
      count: 2,
      href: '/meetings',
    });
    // rec has no calendar: nothing else.
    expect(items.map((i) => i.id)).toEqual(['drafts-waiting']);
  });

  it('leads one waiting draft to its meeting, and shows each member their own drafts only', async () => {
    const items = await home('lan');
    expect(byId(items, 'drafts-waiting')).toMatchObject({ count: 1, href: `/meetings/${ids.lanOld}` });
    // other records no meeting: no drafts. rec's drafts are not lan's, and lan's is not rec's.
    expect(byId(await home('other'), 'drafts-waiting')).toBeUndefined();
    expect(JSON.stringify(await home('rec'))).not.toContain(ids.lanOld as string);
  });

  it('counts the calendar meetings that ended earlier today with nothing recorded, and leaves out a linked one, an overlapped one, a solo block, yesterday and one still to come', async () => {
    const items = await home('lan');
    expect(byId(items, 'unrecorded-events')).toEqual({
      kind: 'flag',
      app: 'meetings',
      id: 'unrecorded-events',
      title: { key: 'meetings.unrecordedEvents', params: { count: 1 } },
      count: 1,
      severity: 'info',
      href: '/meetings',
    });
  });

  it('names the next meeting today with its start and how many are left, a solo block not counted', async () => {
    const items = await home('lan');
    const start = (await sqlAdmin<{ at: Date }>('SELECT starts_at AS at FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = $2', [orgId, ids.next])).rows[0]!.at;
    expect(byId(items, 'next-meeting')).toEqual({
      kind: 'deadline',
      app: 'meetings',
      id: 'next-meeting',
      title: { key: 'meetings.nextToday', params: { time: '15:00', count: 2 } },
      dueAt: start.toISOString(),
      href: '/meetings',
    });
  });

  it('shows each member their own calendar only, and a viewer, an owner with no calendar and the system context nothing', async () => {
    const mine = await home('other');
    expect(mine.map((i) => i.id).sort()).toEqual(['unrecorded-events']);
    expect(byId(mine, 'unrecorded-events')).toMatchObject({ count: 1 });
    for (const who of ['owner', 'viewer']) expect(await home(who), who).toEqual([]);
    const system = await runtime.query<TodayItem[]>('meetings.today.home', {}, { actor: SYSTEM, orgId }).then(
      (value) => value,
      () => [] as TodayItem[],
    );
    expect(system).toEqual([]);
  });

  it('holds no title, no name and no text of a meeting in any item', async () => {
    for (const who of ['rec', 'lan', 'other']) {
      const text = JSON.stringify(await home(who));
      expect(text, who).not.toContain('Họp kín');
      expect(text, who).not.toContain('Bảy Hổ');
      expect(text, who).not.toContain('0912');
      expect(text, who).not.toContain('meet.example.com');
    }
  });

  it('adds no calendar item once the member switched the read off, and keeps the drafts', async () => {
    await sqlAdmin('UPDATE ludy_kernel.calendar_connection SET read_events = false WHERE org_id = $1 AND id = $2', [orgId, connections.lan]);
    expect((await home('lan')).map((i) => i.id)).toEqual(['drafts-waiting']);
    await sqlAdmin('UPDATE ludy_kernel.calendar_connection SET read_events = true WHERE org_id = $1 AND id = $2', [orgId, connections.lan]);
    expect((await home('lan')).map((i) => i.id).sort()).toEqual(['drafts-waiting', 'next-meeting', 'unrecorded-events']);
  });

  it('is part of Home: kernel.today runs it as the member and shows its items with the meetings app, a viewer failing no line', async () => {
    const list = await runtime.query<TodayList>('kernel.today', {}, { actor: asUser('rec'), orgId });
    expect(list.items.filter((i) => i.app === 'meetings').map((i) => i.id)).toEqual(['drafts-waiting']);
    expect(list.failed).toBe(0);
    const viewer = await runtime.query<TodayList>('kernel.today', {}, { actor: asUser('viewer'), orgId });
    expect(viewer.items.filter((i) => i.app === 'meetings')).toEqual([]);
    expect(viewer.failed).toBe(0);
  });

  // An invite two connected calendars hold is one event (#7505, as the Today card and the brief read it): Home counted it twice, and left a linked copy's unlinked twin in the count.
  it('counts an invite two connected calendars hold once, in the unrecorded count and in the meetings left today', async () => {
    const second = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events) VALUES ($1, $2, $3, 'google', 'other-second@calendar.test', 'second', '{}', true)`, [orgId, second, users.other]);
    const copy = (connection: string, external: string, startExpr: string, minutes: number, meetingId: string | null = null) =>
      sqlAdmin(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, join_url, invitee_count, meeting_id)
         VALUES ($1, $2, $3, $4, $5, ${startExpr}, ${startExpr} + ($6 || ' minutes')::interval, 'Asia/Ho_Chi_Minh', NULL, 2, $7)`,
        [orgId, connection, users.other, external, SECRET_TITLE, String(minutes), meetingId],
      );
    const paramCount = (item: unknown) => (item as { title?: { params?: { count?: unknown } } } | undefined)?.title?.params?.count;
    const counted = async () => paramCount(byId(await home('other'), 'unrecorded-events'));
    const left = async () => paramCount(byId(await home('other'), 'next-meeting'));
    try {
      // other's own ended meeting, unrecorded: one, as before.
      expect(await counted()).toBe(1);
      // The same ended invite on both calendars: one more, not two.
      const ended = randomUUID();
      await copy(connections.other as string, ended, `${VN_NINE} + interval '70 minutes'`, 20);
      await copy(second, ended, `${VN_NINE} + interval '70 minutes'`, 20);
      expect(await counted()).toBe(2);
      // Another ended invite on both, with one copy linked to a meeting: it is a recorded event, so its unlinked twin is not counted either.
      const linked = randomUUID();
      const recorded = await meeting('other');
      await copy(connections.other as string, linked, `${VN_NINE} + interval '100 minutes'`, 20, recorded);
      await copy(second, linked, `${VN_NINE} + interval '100 minutes'`, 20);
      expect(await counted()).toBe(2);
      // Later today: one invite on both calendars is one meeting left, not two.
      const later = randomUUID();
      await copy(connections.other as string, later, `${VN_NINE} + interval '6 hours'`, 60);
      await copy(second, later, `${VN_NINE} + interval '6 hours'`, 60);
      expect(await left()).toBe(1);
    } finally {
      await sqlAdmin(`DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2`, [orgId, second]);
      await sqlAdmin(`DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND user_id = $2 AND external_id IS NOT NULL AND starts_at > ${VN_NINE} + interval '60 minutes'`, [orgId, users.other]);
      await sqlAdmin(`DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2`, [orgId, second]);
      await sqlAdmin(`DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND recorder_user_id = $2`, [orgId, users.other]);
    }
  });

  it('counts a call a colleague recorded as recorded for a member they added as a reader, and not for one who could only read it org-wide (#7506)', async () => {
    const paramCount = (item: unknown) => (item as { title?: { params?: { count?: unknown } } } | undefined)?.title?.params?.count;
    const counted = async () => paramCount(byId(await home('other'), 'unrecorded-events'));
    const base = await counted();
    let call: string | null = null;
    let colleague: string | null = null;
    try {
      // other's call at 06:00, ended and unrecorded by them: one more than before.
      call = await event('other', SECRET_TITLE, `${VN_NINE} - interval '3 hours'`, 60, { invitees: 2 });
      expect(await counted()).toBe(Number(base) + 1);
      // rec records a meeting of the same hour and shares it with the whole org, without adding other to it: the call is still unrecorded for other.
      colleague = await meeting('rec', { startedExpr: `${VN_NINE} - interval '3 hours'` });
      await sqlAdmin(`UPDATE ludy_meetings.meeting SET visibility = 'org' WHERE org_id = $1 AND id = $2`, [orgId, colleague]);
      expect(await counted()).toBe(Number(base) + 1);
      // rec adds other as a reader of it: the colleague's recording is the call's recording, and the flag goes.
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, meeting_id, user_id) VALUES ($1, $2, $3)`, [orgId, colleague, users.other]);
      expect(await counted()).toBe(base);
      // Another member who is no reader of it is not helped: lan's count is unchanged by the colleague's meeting.
      expect(paramCount(byId(await home('lan'), 'unrecorded-events'))).toBe(1);
    } finally {
      if (colleague !== null) await sqlAdmin(`DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2`, [orgId, colleague]);
      if (call !== null) await sqlAdmin(`DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = $2`, [orgId, call]);
    }
  });

  it('adds nothing and fails no line while Meetings is off for the org', async () => {
    const owner = (enabled: boolean) => runtime.execute('kernel.org.set_app', { module: 'meetings', enabled }, { actor: asUser('owner'), orgId, idempotencyKey: randomUUID() });
    await owner(false);
    try {
      const list = await runtime.query<TodayList>('kernel.today', {}, { actor: asUser('rec'), orgId });
      expect(list.failed).toBe(0);
      expect(list.items.filter((i) => i.app === 'meetings')).toEqual([]);
    } finally {
      await owner(true);
    }
  });
});
