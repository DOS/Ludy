// SPDX-License-Identifier: AGPL-3.0-only
// The nudge of a meeting series (#3542, part 2) on a real database: about 30 minutes before the next meeting of a series, a person with open items from the previous meeting gets one in-app notice
// (a count and a link, never a title), once; and nobody else does: not a person who is not invited (no such event in their own calendar), who did not read the previous meeting, whose item is done,
// not accepted or now with someone else, nor one who turned the kind off or left.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { GOOGLE_CALENDAR_EVENTS_READ_SCOPE } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, vnDay } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';
import { runMeetingsSeriesNudgeSweep } from '../src/meetings-series-nudge.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'test.series-nudge' };
const KIND = 'meetings.series_open_items';
const suite = ADMIN ? describe : describe.skip;

suite('the series nudge (#3542)', () => {
  const dbName = `ludy_test_nudge_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let workerDb: ReturnType<typeof createDb>;
  let orgId = '';
  let worker: Runtime;
  let appRuntime: Runtime;
  const users: Record<string, string> = {};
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
  const iso = (offsetMinutes: number) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();
  // Pick a start time whose +10m shift stays inside (now, now + 30m) and on the same Asia/Ho_Chi_Minh calendar day (even across 23:30-23:59+07).
  const sameVnDayStartsAt = (nowMs = Date.now()) => {
    // +15m..+25m shares one Vietnam day everywhere except ~23:34-23:46+07; +2m..+12m stays before midnight there.
    const offsetMinutes = vnDay(new Date(nowMs + 14 * 60_000)) === vnDay(new Date(nowMs + 26 * 60_000)) ? 15 : 2;
    return new Date(nowMs + offsetMinutes * 60_000).toISOString();
  };
  const sweep = () => runMeetingsSeriesNudgeSweep({ runtime: worker, workerDb });

  // A member's calendar connection and an event of theirs, starting `startMinutes` from now, in `series` (a series id as the sweep keeps it).
  async function connection(who: string): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events) VALUES ($1, $2, $3, 'google', $4, $4, $5, true)`, [
      orgId,
      id,
      users[who],
      `${who}-${randomUUID().slice(0, 6)}@calendar.test`,
      [GOOGLE_CALENDAR_EVENTS_READ_SCOPE],
    ]);
    return id;
  }
  async function calendarEvent(who: string, startMinutes: number, series: string | null, over: { connectionId?: string; startsAt?: string } = {}): Promise<string> {
    const connectionId = over.connectionId ?? (await connection(who));
    const startsAt = over.startsAt ?? iso(startMinutes);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, series_id)
       VALUES ($1, $2, $3, $4, 'Họp giao ban', $5, $6, 'Asia/Ho_Chi_Minh', $7)`,
      [orgId, connectionId, users[who], randomUUID(), startsAt, new Date(new Date(startsAt).getTime() + 3_600_000).toISOString(), series],
    );
    return connectionId;
  }
  // A meeting recorded by `rec`, started `startMinutes` from now, read by `readers`, in `series`.
  async function meeting(startMinutes: number, readers: string[], series: string | null, title = 'Giao ban tuần trước'): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id)
       VALUES ($1, $2, $6, 'vi', $4, $5, 3600, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365, $7)`,
      [orgId, id, users.rec, iso(startMinutes), iso(startMinutes + 60), title, series],
    );
    for (const who of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    return id;
  }
  async function seat(title: string, holder: string): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id) VALUES ($1, $2, $3, 'kernel', 'member', $4)`, [orgId, id, title, users[holder]]);
    return id;
  }
  // An item of a meeting, published, parsed to `parsed`, accepted when `task` (a status) is given, with the task in `seat`.
  async function item(meetingId: string, title: string, over: { task?: string; parsed?: string; seat?: string; stage?: 'draft' | 'published' } = {}): Promise<void> {
    const id = randomUUID();
    let taskId: string | null = null;
    if (over.task !== undefined) {
      taskId = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, assignee_position_id) VALUES ($1, $2, $3, 'human', 'system', $4, $5)`, [orgId, taskId, title, over.task, over.seat ?? null]);
    }
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ sáu', $6, $7, $8, false, 10)`,
      [orgId, id, meetingId, title, users[over.parsed ?? 'lan'], over.stage ?? 'published', taskId === null ? 'suggested' : 'accepted', taskId],
    );
  }
  const notices = async (who?: string) =>
    (
      await sqlAdmin<{ user_id: string; subject_id: string | null; detail: Record<string, string>; dedupe_key: string }>(
        `SELECT user_id, subject_id, detail, dedupe_key FROM ludy_kernel.notification WHERE org_id = $1 AND kind = $2 ${who ? 'AND user_id = $3' : ''} ORDER BY created_at`,
        who ? [orgId, KIND, users[who]] : [orgId, KIND],
      )
    ).rows;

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
    workerDb = createDb(workerPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
    appRuntime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of ['owner', 'rec', 'lan', 'nam', 'other']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'nudge', subject: key, email: `${key}@nudge.test`, name: key });
    orgId = (await createOrg(appRuntime, { type: 'user', userId: users.owner as string, aal: 'aal1' }, 'Công ty Nhắc việc')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member')`, [orgId, users.rec, users.lan, users.nam, users.other]);
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.task WHERE org_id = $1', [orgId]);
    await sqlAdmin(`DELETE FROM ludy_kernel.position WHERE org_id = $1 AND title LIKE 'Ghế thử%'`, [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.notification WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.notification_mute WHERE org_id = $1', [orgId]);
  });

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('tells a person with open items, once, how many and where, with no title: only their own items count', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan', 'nam'], series, 'Họp riêng về hợp đồng Alpha');
    await item(earlier, 'Gửi báo giá Alpha', { task: 'todo' });
    await item(earlier, 'Gọi lại khách Beta', { task: 'in_progress' });
    await item(earlier, 'Việc của Nam', { task: 'todo', parsed: 'nam' });
    await calendarEvent('lan', 20, series);
    const first = await sweep();
    expect(first).toEqual({ found: 1, sent: 1, failures: 0 });
    const got = await notices('lan');
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ subject_id: earlier, detail: { count: '2' } });
    // A count and ids only: no title of the meeting or of an item.
    expect(JSON.stringify(got[0])).not.toMatch(/Alpha|Beta|hợp đồng|báo giá/);
    // The same pass again finds nothing left to send (the definer leaves out what was told), and writes nothing more.
    expect(await sweep()).toEqual({ found: 0, sent: 0, failures: 0 });
    expect(await notices('lan')).toHaveLength(1);
    // Nam has items but no such event in their own calendar, so is not told.
    expect(await notices('nam')).toHaveLength(0);
  });

  it('does not nudge outside the 30 minutes, for an event that began, or for one that is in no series', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan'], series);
    await item(earlier, 'Việc mở', { task: 'todo' });
    await calendarEvent('lan', 45, series);
    await calendarEvent('lan', -5, series);
    await calendarEvent('lan', 10, null);
    expect(await sweep()).toMatchObject({ found: 0, sent: 0 });
    expect(await notices()).toHaveLength(0);
  });

  it('does not nudge for items that are done, cancelled, not accepted, drafts, or of a meeting the person did not read', async () => {
    const series = randomUUID();
    const read = await meeting(-300, ['lan'], series);
    await item(read, 'Đã xong', { task: 'done' });
    await item(read, 'Đã hủy', { task: 'cancelled' });
    await item(read, 'Chưa ai nhận');
    await item(read, 'Việc nháp', { task: 'todo', stage: 'draft' });
    await calendarEvent('lan', 15, series);
    // Nam has an open item in a meeting of the series they did not read (they read none): no notice, and no hint of it.
    const unread = await meeting(-100, ['lan'], series);
    await item(unread, 'Việc của Nam', { task: 'todo', parsed: 'nam' });
    await calendarEvent('nam', 15, series);
    expect(await sweep()).toMatchObject({ found: 0, sent: 0 });
    expect(await notices()).toHaveLength(0);
  });

  it('follows the task to the person it is with now: the one it was parsed to is not told after a hand-over, the new holder is', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan', 'nam'], series);
    await item(earlier, 'Việc đã giao lại', { task: 'todo', parsed: 'lan', seat: await seat('Ghế thử A', 'nam') });
    await calendarEvent('lan', 15, series);
    await calendarEvent('nam', 15, series);
    expect(await sweep()).toMatchObject({ found: 1, sent: 1 });
    expect(await notices('lan')).toHaveLength(0);
    expect(await notices('nam')).toHaveLength(1);
  });

  it('sends nothing to a person who turned the kind off or left the org', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan', 'nam'], series);
    await item(earlier, 'Việc của Lan', { task: 'todo', parsed: 'lan' });
    await item(earlier, 'Việc của Nam', { task: 'todo', parsed: 'nam' });
    await calendarEvent('lan', 15, series);
    await calendarEvent('nam', 15, series);
    await sqlAdmin('INSERT INTO ludy_kernel.notification_mute (org_id, user_id, kind) VALUES ($1, $2, $3)', [orgId, users.lan, KIND]);
    await sqlAdmin('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, users.nam]);
    // A muted kind or a former member is not even listed, so it cannot push the others past the limit.
    expect(await sweep()).toEqual({ found: 0, sent: 0, failures: 0 });
    expect(await notices()).toHaveLength(0);
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, users.nam]);
  });

  it('goes on with the rest on the next pass when a pass hits its limit, never listing what was told again', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan', 'nam', 'other'], series);
    for (const who of ['lan', 'nam', 'other']) {
      await item(earlier, `Việc của ${who}`, { task: 'todo', parsed: who });
      await calendarEvent(who, 15, series);
    }
    const limited = () => runMeetingsSeriesNudgeSweep({ runtime: worker, workerDb, perPass: 1 });
    expect(await limited()).toEqual({ found: 1, sent: 1, failures: 0 });
    expect(await limited()).toEqual({ found: 1, sent: 1, failures: 0 });
    expect(await limited()).toEqual({ found: 1, sent: 1, failures: 0 });
    expect(await limited()).toEqual({ found: 0, sent: 0, failures: 0 });
    expect(await notices()).toHaveLength(3);
  });

  it('tells a person once for an event in two of their calendars, and again for none when the occurrence moves a little', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan'], series);
    await item(earlier, 'Việc mở', { task: 'todo' });
    const startsAt = sameVnDayStartsAt();
    const shared = await calendarEvent('lan', 15, series, { startsAt });
    await calendarEvent('lan', 15, series, { startsAt });
    // The same start in a second row of the same connection stands for the same event in a second calendar.
    await calendarEvent('lan', 15, series, { connectionId: shared, startsAt });
    expect(await sweep()).toMatchObject({ found: 1, sent: 1 });
    // The occurrence moves by 10 minutes and the cache follows: the same notice, not a second.
    await sqlAdmin(`UPDATE ludy_meetings.calendar_agenda SET starts_at = starts_at + interval '10 minutes', ends_at = ends_at + interval '10 minutes' WHERE org_id = $1`, [orgId]);
    expect(await sweep()).toEqual({ found: 0, sent: 0, failures: 0 });
    expect(await notices('lan')).toHaveLength(1);
  });

  it('keys a nudge by the same Vietnam day in the command and in the definer, on both sides of Vietnam midnight (17:00 UTC) and of a month and a year (#7450)', async () => {
    // The definer leaves out a nudge already told by rebuilding the notice's key in SQL, and the command writes that key in code: if the two named a different day around midnight, a nudge would be told twice or never.
    // The definer cannot be asked at a chosen hour (it reads the database clock), so the two spellings of the day are held side by side at the instants that matter.
    const instants: Array<[string, string]> = [
      ['2026-12-08T16:59:59.999Z', '2026-12-08'],
      ['2026-12-08T17:00:00.000Z', '2026-12-09'],
      ['2026-12-08T17:00:00.001Z', '2026-12-09'],
      ['2026-12-31T16:59:59.999Z', '2026-12-31'],
      ['2026-12-31T17:00:00.000Z', '2027-01-01'],
      ['2027-02-28T17:00:00.000Z', '2027-03-01'],
      ['2028-02-28T17:00:00.000Z', '2028-02-29'],
    ];
    for (const [at, day] of instants) {
      const { rows } = await sqlAdmin<{ day: string }>(`SELECT pg_catalog.to_char($1::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS day`, [at]);
      expect(rows[0]?.day, `SQL day of ${at}`).toBe(day);
      expect(vnDay(new Date(at)), `code day of ${at}`).toBe(day);
    }
    // And on real data, at whatever hour this runs: the key the command wrote is the one the definer rebuilds from the event's start.
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan'], series);
    await item(earlier, 'Việc mở', { task: 'todo' });
    await calendarEvent('lan', 15, series, { startsAt: sameVnDayStartsAt() });
    expect(await sweep()).toMatchObject({ found: 1, sent: 1 });
    const { rows: told } = await sqlAdmin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.notification n
         JOIN ludy_meetings.calendar_agenda a ON a.org_id = n.org_id AND a.user_id = n.user_id
        WHERE n.org_id = $1 AND n.dedupe_key = 'series:' || a.series_id::text || ':' || pg_catalog.to_char(a.starts_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')`,
      [orgId],
    );
    expect(told[0]?.n).toBe('1');
  });

  it('does not nudge from a calendar that is no longer connected or for an org that turned Meetings off', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan', 'nam'], series);
    await item(earlier, 'Việc của Lan', { task: 'todo', parsed: 'lan' });
    await item(earlier, 'Việc của Nam', { task: 'todo', parsed: 'nam' });
    const lanConnection = await calendarEvent('lan', 15, series);
    await calendarEvent('nam', 15, series);
    // The token was refused: the cache stays, but it may be stale (an occurrence cancelled since).
    await sqlAdmin(`UPDATE ludy_kernel.calendar_connection SET status = 'expired' WHERE org_id = $1 AND id = $2`, [orgId, lanConnection]);
    expect(await sweep()).toMatchObject({ found: 1, sent: 1 });
    expect(await notices('lan')).toHaveLength(0);
    expect(await notices('nam')).toHaveLength(1);
    // Meetings off for the org: the definer lists nothing at all.
    await sqlAdmin('DELETE FROM ludy_kernel.notification WHERE org_id = $1', [orgId]);
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['meetings'] WHERE org_id = $1`, [orgId]);
    try {
      expect(await sweep()).toEqual({ found: 0, sent: 0, failures: 0 });
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = '{}' WHERE org_id = $1`, [orgId]);
    }
    expect(await notices()).toHaveLength(0);
  });

  it('checks what the job was told again: a stale nudge writes nothing, and only the system context can ask', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan'], series);
    await item(earlier, 'Việc sắp xong', { task: 'todo' });
    const startsAt = iso(15);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, series_id)
       VALUES ($1, $2, $3, $4, 'Họp', $5, $6, 'Asia/Ho_Chi_Minh', $7)`,
      [orgId, await connection('lan'), users.lan, randomUUID(), startsAt, iso(75), series],
    );
    const args = { userId: users.lan as string, seriesId: series, startsAt };
    // The task is done between the sweep and the command.
    await sqlAdmin(`UPDATE ludy_kernel.task SET status = 'done' WHERE org_id = $1`, [orgId]);
    expect(await worker.execute('meetings.series.nudge', args, { actor: SYSTEM, orgId })).toEqual({ sent: 0 });
    // A person cannot run it, nor read what the sweep reads.
    expect(await refuses(appRuntime.execute('meetings.series.nudge', args, { actor: { type: 'user', userId: users.lan as string, aal: 'aal1' }, orgId }))).toMatch(/FORBIDDEN|ACCESS|NOT_ALLOWED/);
    await expect((pools[0] as pg.Pool).query('SELECT * FROM ludy_meetings.series_nudges_due(10)')).rejects.toThrow(/permission denied/);
  });

  // #7450: the branches of the definer's previous-meeting rule and of its calendar and text-period clauses that no other test would catch if they were removed.
  it('nudges the recorder of the previous meeting too, though they have no reader row', async () => {
    const series = randomUUID();
    // `meeting` is recorded by `rec` and given no readers here: only the recorder branch (`m.recorder_user_id = u.user_id`) can find it for them.
    const earlier = await meeting(-300, [], series);
    await item(earlier, 'Việc của người ghi', { task: 'todo', parsed: 'rec' });
    await calendarEvent('rec', 15, series);
    expect(await sweep()).toEqual({ found: 1, sent: 1, failures: 0 });
    const got = await notices('rec');
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ subject_id: earlier, detail: { count: '1' } });
  });

  it('does not nudge from a calendar the member switched off (read_events), and does again when it is switched on', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan'], series);
    await item(earlier, 'Việc mở', { task: 'todo' });
    const connectionId = await calendarEvent('lan', 15, series);
    await sqlAdmin('UPDATE ludy_kernel.calendar_connection SET read_events = false WHERE org_id = $1 AND id = $2', [orgId, connectionId]);
    expect(await sweep()).toEqual({ found: 0, sent: 0, failures: 0 });
    expect(await notices()).toHaveLength(0);
    await sqlAdmin('UPDATE ludy_kernel.calendar_connection SET read_events = true WHERE org_id = $1 AND id = $2', [orgId, connectionId]);
    expect(await sweep()).toEqual({ found: 1, sent: 1, failures: 0 });
  });

  it('does not nudge about a previous meeting whose text period has ended, though the nightly purge has not run', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan'], series);
    await item(earlier, 'Việc mở', { task: 'todo' });
    await calendarEvent('lan', 15, series);
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 2 WHERE org_id = $1 AND id = $2', [orgId, earlier]);
    expect(await sweep()).toEqual({ found: 0, sent: 0, failures: 0 });
    expect(await notices()).toHaveLength(0);
    // The same meeting with its period still running is nudged: the date was the only difference.
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date + 5 WHERE org_id = $1 AND id = $2', [orgId, earlier]);
    expect(await sweep()).toEqual({ found: 1, sent: 1, failures: 0 });
  });

  it('goes on with the other members when the command fails for one: the failure is counted, the rest are told', async () => {
    const series = randomUUID();
    const earlier = await meeting(-300, ['lan', 'nam', 'other'], series);
    for (const who of ['lan', 'nam', 'other']) {
      await item(earlier, `Việc của ${who}`, { task: 'todo', parsed: who });
      await calendarEvent(who, 15, series);
    }
    // The worker's runtime, but the nudge command of Lan always fails (and its one retry too).
    const failing = new Proxy(worker, {
      get(target, prop) {
        if (prop === 'execute') {
          return (name: string, input?: { userId?: string }, options?: unknown) =>
            name === 'meetings.series.nudge' && input?.userId === users.lan ? Promise.reject(new Error('boom')) : (target.execute.bind(target) as unknown as (...args: unknown[]) => Promise<unknown>)(name, input, options);
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await runMeetingsSeriesNudgeSweep({ runtime: failing, workerDb })).toEqual({ found: 3, sent: 2, failures: 1 });
    } finally {
      warn.mockRestore();
    }
    expect(await notices('lan')).toHaveLength(0);
    expect(await notices('nam')).toHaveLength(1);
    expect(await notices('other')).toHaveLength(1);
    // The next pass, with the command working, tells Lan (nothing was written for her) and nobody twice.
    expect(await sweep()).toEqual({ found: 1, sent: 1, failures: 0 });
    expect(await notices()).toHaveLength(3);
  });

  // #7447: the series id has no org in it, so one person who connects the same recurring event in two orgs has the same series id in both. The definer's org filters are all that keeps the nudge of one org
  // from reading the other's meetings: another org's previous meeting and open item must neither send a notice here nor change its count.
  it('does not cross between two orgs that hold the same series id: only an org with its own previous meeting nudges, with its own count', async () => {
    const series = randomUUID();
    const other = (await createOrg(appRuntime, { type: 'user', userId: users.owner as string, aal: 'aal1' }, 'Công ty Nhắc việc khác')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [other, users.lan]);
    // The other org holds a previous meeting of the series that Lan read, with two open items of hers.
    const away = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id)
       VALUES ($1, $2, 'Họp bên khác', 'vi', $4, $5, 3600, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365, $6)`,
      [other, away, users.owner, iso(-300), iso(-240), series],
    );
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [other, randomUUID(), away, users.lan]);
    for (const title of ['Việc bên khác một', 'Việc bên khác hai']) {
      const taskId = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, $3, 'human', 'system', 'todo')`, [other, taskId, title]);
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds)
         VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ sáu', 'published', 'accepted', $6, false, 10)`,
        [other, randomUUID(), away, title, users.lan, taskId],
      );
    }
    const noticesOther = async () => (await sqlAdmin('SELECT id FROM ludy_kernel.notification WHERE org_id = $1 AND kind = $2', [other, KIND])).rows;
    // Here Lan has an event of the series within the half hour, but this org has no earlier meeting of it: nothing is sent, in either org.
    await calendarEvent('lan', 20, series);
    expect(await sweep()).toMatchObject({ found: 0, sent: 0, failures: 0 });
    expect(await notices()).toHaveLength(0);
    expect(await noticesOther()).toHaveLength(0);
    // With its own previous meeting and one open item the nudge counts that one, never the two of the other org, and names this org's meeting.
    const own = await meeting(-300, ['lan'], series, 'Họp bên mình');
    await item(own, 'Việc bên mình', { task: 'todo' });
    expect(await sweep()).toMatchObject({ found: 1, sent: 1, failures: 0 });
    const got = await notices('lan');
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ subject_id: own, detail: { count: '1' } });
    expect(JSON.stringify(got[0])).not.toMatch(/khác|bên khác/);
    expect(await noticesOther()).toHaveLength(0);
  });
});
