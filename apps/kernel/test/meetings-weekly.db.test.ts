// SPDX-License-Identifier: AGPL-3.0-only
// The opt-in weekly notice of the week's meetings (#4967) on a real database: a member turns it on (a Monday time in their own zone) and off, and sees only their own setting; the worker's sweep sends, once a Monday
// at the chosen time, one in-app notice and one mail that hold only four numbers and a link (canary strings pin it: no title, no decision, no item); the four numbers equal what the "this week" card
// (meetings.digest.facts) shows the same member, for a recorder, a reader, an owner and a member limited to one legal entity; and a week with nothing to show, a time not come yet, a day that is not Monday, a muted
// kind, a member who turned it off or left, a disabled account, an org that is closing and a zone the database does not know send nothing; and a second dispatch or pass for the same Monday sends nothing more.
// The tests read the week at a Monday of their own (the `at` of the sweep and of the command): the worker never passes it, so it reads the clock.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { WEEKLY_KIND, briefItemDue, vnDateOf, zWeeklyMail, type DigestFacts, type WeeklyState } from '@ludy/kernel-contract';
import { Runtime, defineCommand } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { sql } from 'kysely';
import { z } from 'zod';
import { runMeetingsWeeklySweep } from '../src/meetings-weekly.ts';
import { weeklyMailTemplate } from '../src/weekly-mail.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.weekly' };
const ZONE = 'Asia/Ho_Chi_Minh';
// The system's own command that asks the worker-only definer for a member's tracked-word number, from the org context the runtime sets for the call (what the notice command does).
const trackedProbe = defineCommand({
  name: 'test.weekly_tracked_probe',
  input: z.strictObject({ org: z.string(), userId: z.string(), at: z.string() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => (await sql<{ tracked: number | null }>`SELECT ludy_meetings.weekly_tracked_hits(${input.org}::uuid, ${input.userId}::uuid, ${input.at}::timestamptz) AS tracked`.execute(ctx.trx)).rows[0]?.tracked ?? null,
});
// Words that must never reach a notice, a mail or an audit row.
const CANARY = /Á Châu|hợp đồng 15|Họp kín|Tuấn|Quyết định bí mật|Việc bí mật/u;

suite("the opt-in weekly notice of the week's meetings (#4967)", () => {
  const dbName = `ludy_test_weekly_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  // A Monday, 08:30 in Vietnam, at or just before now: the instant the week is read at.
  let AT = '';
  let AT_DAY = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const get = (who: string) => runtime.query<WeeklyState>('meetings.weekly.get', {}, { actor: asUser(who), orgId });
  const set = (who: string, input: Record<string, unknown>) => runtime.execute<WeeklyState>('meetings.weekly.set', input, { actor: asUser(who), orgId });
  const facts = (who: string) => runtime.query<DigestFacts>('meetings.digest.facts', { days: 7 }, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
  const notice = (who: string, at: string = AT, day: string = AT_DAY) => worker.execute<{ notified: boolean; mailed: boolean; notificationId?: string | null }>('meetings.weekly.notice', { userId: users[who], day, at }, { actor: SYSTEM, orgId });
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
  const notices = async (who: string) =>
    (await sqlAdmin<{ dedupe_key: string; detail: Record<string, string>; subject_id: string | null }>(`SELECT dedupe_key, detail, subject_id FROM ludy_kernel.notification WHERE org_id = $1 AND user_id = $2 AND kind = $3 ORDER BY created_at`, [orgId, users[who], WEEKLY_KIND])).rows;
  const mails = async () =>
    (await sqlAdmin<{ to_address: string; subject: string | null; source: string; source_id: string | null; payload: Record<string, unknown>; status: string }>(`SELECT to_address, subject, source, source_id, payload, status FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = 'meetings.weekly' ORDER BY created_at`, [orgId])).rows;
  // What the worker's definer says for a member at the Monday: one row of numbers, or none.
  async function due(who: string, at: string = AT) {
    const { rows } = await sql<{ org_id: string; user_id: string; day: string; meetings: number; decisions: number; open_items: number; overdue: number; cut: boolean; english: boolean }>`
      SELECT org_id, user_id, day::text AS day, meetings, decisions, open_items, overdue, cut, english
      FROM ludy_meetings.weekly_notices_due(500, ${orgId}::uuid, ${users[who]}::uuid, NULL::date, ${at}::timestamptz)`.execute(workerDb);
    return rows[0] ?? null;
  }
  // The numbers the card shows, from the same facts: what the notice must say.
  async function cardNumbers(who: string) {
    const card = await facts(who);
    // Overdue is read against the Monday the week is read at, as the definer reads it.
    const today = vnDateOf(AT);
    const items = card.meetings.flatMap((m) => m.items);
    return {
      meetings: card.meetings.length,
      decisions: card.meetings.reduce((n, m) => n + m.decisions.length, 0),
      open: items.length,
      overdue: items.filter((i) => {
        const day = briefItemDue(i);
        return day !== null && day < today;
      }).length,
      cut: card.cut,
    };
  }
  const numbersOf = (row: NonNullable<Awaited<ReturnType<typeof due>>>) => ({ meetings: row.meetings, decisions: row.decisions, open: row.open_items, overdue: row.overdue, cut: row.cut });

  // A meeting started `daysAgo` days before now, recorded by `recorder` and read by `readers` (or by the whole org when its visibility is 'org').
  async function meeting(title: string, daysAgo: number, recorder: string, readers: string[], opts: { visibility?: 'attendees' | 'org'; textDay?: string; at?: string } = {}): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $4, 'vi', ${opts.at ? '$6::timestamptz' : 'now()'} - ($5 || ' days')::interval, ${opts.at ? '$6::timestamptz' : 'now()'} - ($5 || ' days')::interval + interval '30 minutes', 1800, $3, '${opts.visibility ?? 'attendees'}', 'ready', 'told_at_start', $3, now(), '1.0', current_date - 1, ${opts.textDay ?? 'current_date + 365'})`,
      opts.at ? [orgId, id, users[recorder], title, String(daysAgo), opts.at] : [orgId, id, users[recorder], title, String(daysAgo)],
    );
    for (const reader of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[reader]]);
    return id;
  }
  const result = (meetingId: string, decisions: string[], stage: 'draft' | 'published') =>
    sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Tóm tắt', $3::jsonb, 'manual', $4)`, [orgId, meetingId, JSON.stringify(decisions), stage]);
  // A transcript line of a meeting (the tracked-word number counts the published ones).
  const line = (meetingId: string, text: string, stage: 'draft' | 'published' = 'published') =>
    sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, 0, 5, 'Người nói 1', $4, $5)`, [orgId, randomUUID(), meetingId, text, stage]);
  // The tracked-word number the worker definer says for a member at the Monday: a number, or null when the org keeps no tracked word.
  // It is asked from the system's own command in the org's context, as the notice command does.
  const trackedIn = (ctxOrg: string, org: string, who: string) =>
    worker.execute<number | null>('test.weekly_tracked_probe', { org, userId: users[who], at: AT }, { actor: SYSTEM, orgId: ctxOrg });
  const trackedOf = (who: string) => trackedIn(orgId, orgId, who);
  async function item(meetingId: string, title: string, over: { task?: string; due?: string; stage?: 'draft' | 'published'; seconds?: number | null; whenParsed?: string } = {}): Promise<void> {
    let taskId: string | null = null;
    if (over.task !== undefined) {
      taskId = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, due) VALUES ($1, $2, $3, 'human', 'system', $4, ${over.due ? '$5::timestamptz' : 'NULL'})`, over.due ? [orgId, taskId, title, over.task, over.due] : [orgId, taskId, title, over.task]);
    }
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds, when_parsed)
       VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ sáu', $6, $7, $8, false, $9, $10::date)`,
      [orgId, randomUUID(), meetingId, title, users.lan, over.stage ?? 'published', taskId === null ? 'suggested' : 'accepted', taskId, over.seconds === undefined ? 10 : over.seconds, over.whenParsed ?? null],
    );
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
    const registry = { commands: [...kernelCommands, ...meetingsCommands, trackedProbe], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of ['owner', 'rec', 'lan', 'ltd', 'other', 'muted', 'odd', 'gone', 'disabled', 'late', 'early', 'sunday', 'sweepy', 'big', 'quiet', 'hid', 'hidltd', 'tracky', 'trackblind', 'slots', 'windowed', 'zonal', 'zonal2', 'zonal3', 'zoneset', 'tracksets', 'capped', 'opencut', 'overcut', 'overlast', 'overorder', 'overcleared']) {
      users[key] = await upsertIdentity(createDb(appPool), { issuer: 'weekly', subject: key, email: `${key}@weekly.test`, name: key });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Tổng Kết Tuần')).orgId;
    const members = ['rec', 'lan', 'ltd', 'other', 'muted', 'odd', 'gone', 'disabled', 'late', 'early', 'sunday', 'sweepy', 'big', 'quiet', 'hid', 'hidltd', 'tracky', 'trackblind', 'slots', 'windowed', 'zonal', 'zonal2', 'zonal3', 'zoneset', 'tracksets', 'capped', 'opencut', 'overcut', 'overlast', 'overorder', 'overcleared'];
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) SELECT $1, u, 'member' FROM unnest($2::uuid[]) u`, [orgId, members.map((m) => users[m])]);
    // ltd reads one legal entity only (the scope enter_context seals for a member whose only assignments name an entity), so an org-visible meeting is not theirs.
    const branch = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`, [orgId, users.owner])).rows[0]?.id;
    await sqlAdmin(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [orgId, users.ltd, branch, users.owner]);
    await sqlAdmin(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [orgId, users.hidltd, branch, users.owner]);
    // The Monday: the latest one at 01:30 UTC (08:30 in Vietnam) that is not more than a day ahead of now.
    AT = (await sqlAdmin<{ at: string }>(`SELECT to_char(date_trunc('week', now() AT TIME ZONE 'UTC') + interval '90 minutes', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at`)).rows[0]?.at ?? '';
    AT_DAY = AT.slice(0, 10);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('is off until a member turns it on, shows a member only their own setting, and is turned off by deleting the row', async () => {
    expect(await get('lan')).toEqual({ enabled: false, minute: 480, timeZone: ZONE, language: 'vi' });
    expect(await set('lan', { enabled: true, minute: 450, timeZone: ZONE, language: 'en' })).toEqual({ enabled: true, minute: 450, timeZone: ZONE, language: 'en' });
    expect(await get('lan')).toEqual({ enabled: true, minute: 450, timeZone: ZONE, language: 'en' });
    // Nobody else sees it, an owner included; the system context reads no member's setting either.
    for (const who of ['owner', 'rec']) expect(await get(who), who).toMatchObject({ enabled: false });
    expect(await refuses(worker.query('meetings.weekly.get', {}, { actor: SYSTEM, orgId }))).not.toBeNull();
    // Turning it on again changes the one row; defaults fill what the member left out.
    await set('lan', { enabled: true });
    expect(await get('lan')).toEqual({ enabled: true, minute: 480, timeZone: ZONE, language: 'vi' });
    expect((await sqlAdmin(`SELECT 1 FROM ludy_meetings.weekly_notice WHERE org_id = $1 AND user_id = $2`, [orgId, users.lan])).rowCount).toBe(1);
    await set('lan', { enabled: false });
    expect(await get('lan')).toMatchObject({ enabled: false });
    expect((await sqlAdmin(`SELECT 1 FROM ludy_meetings.weekly_notice WHERE org_id = $1 AND user_id = $2`, [orgId, users.lan])).rowCount).toBe(0);
  });

  it('refuses a time that is not a minute of the day and a zone that is not a zone, and no member but the system dispatches', async () => {
    for (const bad of [{ minute: -1 }, { minute: 1440 }, { minute: 7.5 }, { timeZone: 'Mars/Olympus' }, { timeZone: '' }, { language: 'fr' }, { extra: 1 }]) {
      expect(await refuses(set('lan', { enabled: true, ...bad })), JSON.stringify(bad)).not.toBeNull();
    }
    expect(await get('lan')).toMatchObject({ enabled: false });
    expect(await refuses(runtime.execute('meetings.weekly.notice', { userId: users.lan, day: AT_DAY }, { actor: asUser('lan'), orgId }))).not.toBeNull();
  });

  it('keeps the zone as the database spells it and refuses one the sweep could never serve, saving nothing (#7338)', async () => {
    const stored = async () => (await sqlAdmin<{ time_zone: string }>(`SELECT time_zone FROM ludy_meetings.weekly_notice WHERE org_id = $1 AND user_id = $2`, [orgId, users.zoneset])).rows;
    // ICU takes any letter case; the sweep matches the database's list exactly: the save stores the database's spelling, so the notice is served.
    expect(await set('zoneset', { enabled: true, timeZone: 'asia/ho_chi_minh' })).toMatchObject({ enabled: true, timeZone: ZONE });
    expect(await stored()).toEqual([{ time_zone: ZONE }]);
    expect(await set('zoneset', { enabled: true, timeZone: 'AMERICA/NEW_YORK' })).toMatchObject({ timeZone: 'America/New_York' });
    expect(await set('zoneset', { enabled: true, timeZone: 'Europe/London' })).toMatchObject({ timeZone: 'Europe/London' });
    expect(await stored()).toEqual([{ time_zone: 'Europe/London' }]);
    // A name ICU lists and the database's tzdata does not: refused with its own code, and the earlier setting is left alone (the branch runs only when Node's ICU holds such a name).
    const listed = new Set((await sqlAdmin<{ name: string }>(`SELECT name FROM pg_catalog.pg_timezone_names`)).rows.map((row) => row.name.toLowerCase()));
    const unserved = Intl.supportedValuesOf('timeZone').find((name) => !listed.has(name.toLowerCase()));
    if (unserved !== undefined) {
      expect(await refuses(set('zoneset', { enabled: true, timeZone: unserved })), unserved).toBe('TIME_ZONE_NOT_SERVED');
      expect(await stored()).toEqual([{ time_zone: 'Europe/London' }]);
    }
    // Turned off, nothing is stored either way.
    await set('zoneset', { enabled: false });
    expect(await stored()).toEqual([]);
  });

  it('says the same four numbers as the "this week" card, for a recorder, a reader, an owner and a member limited to one legal entity, and nothing to a member who reads nothing', async () => {
    // Readable by lan: one they read as a listed reader, and one the whole org reads. Not readable by lan: a meeting of rec alone. A draft-only meeting, a meeting past its text date and an old one take no place.
    const a = await meeting('Giao ban đầu tuần', 2, 'rec', ['lan']);
    const b = await meeting('Họp khách Á Châu', 1, 'rec', ['lan']);
    const org = await meeting('Họp toàn công ty', 3, 'rec', [], { visibility: 'org' });
    const hidden = await meeting('Họp kín của anh Tuấn', 1, 'rec', []);
    const draftOnly = await meeting('Chỉ có bản nháp', 2, 'rec', ['lan']);
    const expired = await meeting('Họp đã hết hạn lưu', 2, 'rec', ['lan'], { textDay: `date '${AT_DAY}' - 1` });
    // ltd, limited to one legal entity, reads only what they are listed on.
    const own = await meeting('Họp của chi nhánh', 1, 'rec', ['ltd']);
    const old = await meeting('Họp tháng trước', 30, 'rec', ['lan']);
    await result(a, ['Chốt giá gói kế toán', '   ', 'Hẹn khách ký hợp đồng 15 triệu'], 'published');
    await result(a, ['Quyết định bí mật nháp'], 'draft');
    await result(b, ['Gia hạn dịch vụ thêm một quý'], 'published');
    await result(org, ['Nghỉ lễ ngày 2 tháng 9'], 'published');
    await result(hidden, ['Quyết định bí mật của cuộc họp kín'], 'published');
    await result(draftOnly, ['Quyết định bí mật chưa chia sẻ'], 'draft');
    await result(expired, ['Quyết định bí mật đã hết hạn'], 'published');
    await result(old, ['Quyết định bí mật tháng trước'], 'published');
    await result(own, ['Quyết định của chi nhánh'], 'published');
    await item(own, 'Việc của chi nhánh');
    await item(a, 'Gửi báo giá bản cuối', { task: 'in_progress', due: new Date(Date.parse(AT) - 2 * 86_400_000).toISOString() });
    await item(a, 'Việc đã xong', { task: 'done' });
    await item(a, 'Chưa ai nhận việc này');
    await item(a, 'Việc bí mật nháp', { stage: 'draft' });
    await item(b, 'Soạn hợp đồng', { task: 'todo', due: new Date(Date.parse(AT) + 5 * 86_400_000).toISOString() });
    await item(hidden, 'Việc bí mật của cuộc họp kín');
    for (const who of ['lan', 'ltd', 'rec', 'owner', 'other']) await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi') ON CONFLICT DO NOTHING`, [orgId, users[who], ZONE]);
    const seen: Record<string, { meetings: number; decisions: number; open: number; overdue: number; cut: boolean } | null> = {};
    for (const who of ['lan', 'ltd', 'rec', 'owner']) {
      const row = await due(who);
      expect(row, who).not.toBeNull();
      seen[who] = row ? numbersOf(row) : null;
      expect(seen[who], who).toEqual(await cardNumbers(who));
      // A row holds numbers, a day, two flags and ids: nothing of a meeting's text.
      expect(Object.keys(row ?? {}).sort(), who).toEqual(['cut', 'day', 'decisions', 'english', 'meetings', 'open_items', 'org_id', 'overdue', 'user_id']);
      expect(JSON.stringify(row), who).not.toMatch(CANARY);
    }
    // The numbers themselves, so a card and a notice that were both wrong would still be caught.
    expect(seen.lan).toEqual({ meetings: 3, decisions: 4, open: 3, overdue: 1, cut: false });
    // ltd reads the one they are listed on: the org-visible meeting is not theirs (their scope is one entity, not the org), and neither is a or b.
    expect(seen.ltd).toEqual({ meetings: 1, decisions: 1, open: 1, overdue: 0, cut: false });
    // The recorder reads all of their own with a published thing (a, b, the org one, the hidden one and the branch one); an owner reads the org-visible one only, as does a member with nothing of their own.
    expect(seen.rec?.meetings).toBe(5);
    expect(seen.owner).toEqual({ meetings: 1, decisions: 1, open: 0, overdue: 0, cut: false });
    const other = await due('other');
    expect(other && numbersOf(other)).toEqual({ meetings: 1, decisions: 1, open: 0, overdue: 0, cut: false });
    expect(other && numbersOf(other)).toEqual(await cardNumbers('other'));
    // The org-wide meeting is taken back, so the members who read nothing else have nothing to be told of in the tests that follow.
    await sqlAdmin(`DELETE FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2`, [orgId, org]);
    expect(await due('other')).toBeNull();
    expect(await due('owner')).toBeNull();
  });

  it('reports a cut like the card does: at most 30 decisions, and the flag that says it', async () => {
    const m = await meeting('Họp dài nhiều quyết định', 1, 'big', []);
    await result(m, Array.from({ length: 35 }, (_, i) => `Quyết định số ${i + 1}`), 'published');
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.big, ZONE]);
    const row = await due('big');
    expect(row && numbersOf(row)).toEqual({ meetings: 1, decisions: 30, open: 0, overdue: 0, cut: true });
    expect(row && numbersOf(row)).toEqual(await cardNumbers('big'));
  });

  it('sends one in-app notice and one mail with only the numbers and a link, once a Monday, and a second dispatch sends nothing more', async () => {
    const first = await notice('lan');
    expect(first).toMatchObject({ notified: true, mailed: true });
    const mine = await notices('lan');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ dedupe_key: `weekly:${AT_DAY}`, detail: { meetings: '2', decisions: '3', open: '3', overdue: '1', cut: '0' }, subject_id: null });
    const sent = await mails();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to_address: 'lan@weekly.test', source: 'meetings.weekly', source_id: null, status: 'queued', subject: 'Tổng kết các cuộc họp tuần qua' });
    expect(sent[0]?.payload).toEqual({ lang: 'vi', org: 'Công ty Tổng Kết Tuần', meetings: 2, decisions: 3, open: 3, overdue: 1, cut: false, path: expect.stringMatching(/^\/[a-z0-9-]+\/meetings\?tool=digest$/) });
    // No title, no decision, no item: not in the notice, the mail's data, the mail rendered or the audit rows of the command.
    const rendered = await weeklyMailTemplate.render({ messageId: randomUUID(), subject: 'x', payload: zWeeklyMail.parse(sent[0]?.payload), publicUrl: 'https://ludy.test', inboundAddress: null, brand: 'Ludy', execute: async () => undefined as never });
    const audit = (await sqlAdmin<{ detail: unknown; outcome: string }>(`SELECT detail, outcome FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.weekly.notice'`, [orgId])).rows;
    for (const text of [JSON.stringify(mine), JSON.stringify(sent), JSON.stringify(rendered), JSON.stringify(audit)]) expect(text).not.toMatch(CANARY);
    // The audit row names the Monday and nothing that varies (no number, not whether a mail was queued): an owner or admin reads the audit log and must not learn what a member reads.
    // (The runtime adds the acting component to every system audit row, and the worker process that ran it, `workerInstance`: the deployment's, not the member's; both are left out of the comparison, so the rest is exactly what the command wrote.)
    // (The command's refusal of a member who is not the system, tried in the test before, is also a row of this command: it names the refused session, not a Monday, so only the rows that ran are compared.)
    const ran = audit.filter((row) => row.outcome === 'ok');
    expect(ran.length).toBeGreaterThan(0);
    for (const row of ran) {
      const { workerInstance: _worker, component: _component, ...rest } = (row.detail ?? {}) as Record<string, unknown>;
      expect(rest).toEqual({ day: AT_DAY });
    }
    expect(rendered?.text).toContain('2 cuộc họp');
    expect(rendered?.text).toContain('/meetings?tool=digest');
    // The same Monday again: nothing new, by a dispatch of the same row or by a read of the definer.
    expect(await notice('lan')).toEqual({ notified: false, mailed: false });
    expect(await due('lan')).toBeNull();
    expect(await notices('lan')).toHaveLength(1);
    expect(await mails()).toHaveLength(1);
  });

  it('sends nothing before the chosen time, on a day that is not Monday, to a member who muted the kind or turned it off, for a zone the database does not know, or for a week with nothing to show', async () => {
    // early: a Monday time that has not come (10:00 against 08:30), with a meeting to tell of.
    const w = await meeting('Họp của early', 1, 'rec', ['early']);
    await result(w, ['Một quyết định'], 'published');
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 600, $3, 'vi')`, [orgId, users.early, ZONE]);
    expect(await due('early')).toBeNull();
    // ...and the same member two hours later is due, and not after the six hours.
    expect(await due('early', new Date(Date.parse(AT) + 2 * 3_600_000).toISOString())).not.toBeNull();
    expect(await due('early', new Date(Date.parse(AT) + 9 * 3_600_000).toISOString())).toBeNull();
    // The next day is a Tuesday: nobody is due, whatever time they chose (early's time has come by then, and they were not told).
    expect(await due('early', new Date(Date.parse(AT) + 26 * 3_600_000).toISOString())).toBeNull();
    // muted: the kind is off in the notification settings.
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.muted, ZONE]);
    await sqlAdmin(`INSERT INTO ludy_kernel.notification_mute (org_id, user_id, kind) VALUES ($1, $2, $3)`, [orgId, users.muted, WEEKLY_KIND]);
    // odd: a zone name the database does not know, stored by hand: skipped, and the others still read.
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, 'Not/AZone', 'vi')`, [orgId, users.odd]);
    // quiet: a time that has come but a week with nothing published.
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.quiet, ZONE]);
    const draftOnly = await meeting('Chỉ nháp của quiet', 1, 'quiet', []);
    await result(draftOnly, ['Quyết định bí mật nháp'], 'draft');
    for (const who of ['muted', 'odd', 'quiet']) expect(await due(who), who).toBeNull();
    // owner never opted in: nothing though they read meetings.
    await sqlAdmin(`DELETE FROM ludy_meetings.weekly_notice WHERE org_id = $1 AND user_id = $2`, [orgId, users.owner]);
    expect(await due('owner')).toBeNull();
  });

  it('is due in the member\'s own zone: the Monday and the hour are theirs, not Vietnam\'s', async () => {
    const m = await meeting('Họp ở xa', 1, 'rec', ['late', 'sunday']);
    await result(m, ['Quyết định xa'], 'published');
    // Kiritimati is 14 hours ahead: 15:30 on the Monday when it is 08:30 in Vietnam, so 15:00 has come.
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 900, 'Pacific/Kiritimati', 'en')`, [orgId, users.late]);
    const row = await due('late');
    expect(row).toMatchObject({ day: AT_DAY, english: true });
    // Pago Pago is 11 hours behind: still Sunday there, so nothing is due however early they chose.
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 840, 'Pacific/Pago_Pago', 'vi')`, [orgId, users.sunday]);
    expect(await due('sunday')).toBeNull();
    const sentNow = await notice('late');
    expect(sentNow).toMatchObject({ notified: true });
    const english = (await mails()).find((x) => x.to_address === 'late@weekly.test');
    expect(english?.payload).toMatchObject({ lang: 'en' });
    expect(english?.subject).toBe('Your meetings this past week');
  });

  it('sends nothing for a member who left the org or a disabled account', async () => {
    const m = await meeting('Họp của nhóm đã rời', 1, 'rec', ['gone', 'disabled']);
    await result(m, ['Quyết định nhóm'], 'published');
    for (const who of ['gone', 'disabled']) await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users[who], ZONE]);
    expect(await due('gone')).not.toBeNull();
    expect(await due('disabled')).not.toBeNull();
    // Left the org: the membership row goes (its trigger deletes the setting too).
    await sqlAdmin(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [orgId, users.gone]);
    // The setting goes with the membership (a trigger), so a member who comes back finds the switch off.
    expect((await sqlAdmin(`SELECT 1 FROM ludy_meetings.weekly_notice WHERE org_id = $1 AND user_id = $2`, [orgId, users.gone])).rowCount).toBe(0);
    expect(await due('gone')).toBeNull();
    // A disabled account.
    await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [users.disabled]);
    expect(await due('disabled')).toBeNull();
  });

  it('the sweep finds each member due once, hands each to the command, queues push for the written notice, and finds nothing on the next pass', async () => {
    const mine = await meeting('Họp của sweepy', 1, 'rec', ['sweepy']);
    await result(mine, ['Quyết định sweepy'], 'published');
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.sweepy, ZONE]);
    const pushed: Array<{ orgId: string; notificationId: string }> = [];
    const first = await runMeetingsWeeklySweep({ runtime: worker, workerDb, at: AT, onNotified: async (row) => void pushed.push(row) });
    // sweepy and the members above that were still due: each told once. (lan and late were told by the dispatches above.)
    expect(first.failures).toBe(0);
    expect(first.sent).toBe(first.found);
    expect(first.sent).toBeGreaterThanOrEqual(1);
    expect(pushed).toHaveLength(first.sent);
    expect((await notices('sweepy')).map((n) => n.dedupe_key)).toEqual([`weekly:${AT_DAY}`]);
    expect(await runMeetingsWeeklySweep({ runtime: worker, workerDb, at: AT })).toMatchObject({ found: 0, sent: 0, failures: 0 });
    // The worker's own clock reads the real week: it finds nothing wrong, whatever day it is.
    expect((await runMeetingsWeeklySweep({ runtime: worker, workerDb })).failures).toBe(0);
  });

  it('reads a task the way the member\'s own row security shows it: one in another legal entity or in a private project they are not part of is absent, so its item counts as open, as on the card', async () => {
    // A closed task of another legal entity, a closed task of a private project the owner runs, and an item with no task, all on one meeting that hid (the whole org) and hidltd (one entity) read.
    const branch2 = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh hai', 'branch', $2) RETURNING id`, [orgId, users.owner])).rows[0]?.id;
    const project = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.project (org_id, name, visibility, owner_user_id, created_by) VALUES ($1, 'Dự án riêng', 'private', $2, $2) RETURNING id`, [orgId, users.owner])).rows[0]?.id;
    const task = async (title: string, over: { entity?: string; project?: string }) => {
      const id = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, legal_entity_id) VALUES ($1, $2, $3, 'human', 'system', 'done', $4)`, [orgId, id, title, over.entity ?? null]);
      if (over.project) await sqlAdmin(`INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)`, [orgId, over.project, id, users.owner]);
      return id;
    };
    const m = await meeting('Họp có việc ở nơi khác', 1, 'rec', ['hid', 'hidltd']);
    await result(m, ['Quyết định chung'], 'published');
    const itemOf = async (title: string, taskId: string | null) =>
      sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds) VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ sáu', 'published', $6, $7, false, 10)`,
        [orgId, randomUUID(), m, title, users.lan, taskId === null ? 'suggested' : 'accepted', taskId],
      );
    await itemOf('Việc của chi nhánh hai', await task('Việc chi nhánh hai', { entity: branch2 as string }));
    await itemOf('Việc trong dự án riêng', await task('Việc dự án riêng', { project: project as string }));
    await itemOf('Việc chưa có task', null);
    for (const who of ['hid', 'hidltd']) await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users[who], ZONE]);
    // The card, as each member reads it: the whole-org member sees the other entity's closed task (so it is not open) but not the private project's (so it is); the one-entity member sees neither.
    const titles = async (who: string) => (await facts(who)).meetings.flatMap((x) => x.items.map((i) => i.title)).sort();
    expect(await titles('hid')).toEqual(['Việc chưa có task', 'Việc trong dự án riêng']);
    expect(await titles('hidltd')).toEqual(['Việc chưa có task', 'Việc của chi nhánh hai', 'Việc trong dự án riêng']);
    for (const who of ['hid', 'hidltd']) {
      const row = await due(who);
      expect(row, who).not.toBeNull();
      expect(row && numbersOf(row), who).toEqual(await cardNumbers(who));
    }
    expect(numbersOf((await due('hid'))!)).toMatchObject({ meetings: 1, decisions: 1, open: 2 });
    expect(numbersOf((await due('hidltd'))!)).toMatchObject({ meetings: 1, decisions: 1, open: 3 });
  });

  // #8887: a task the reader cannot read does not decide the item's day: the spoken date does, in the notice and on the card alike; the one who can read the task gets the task's own due.
  it('gives a reader who cannot read the task the spoken date, and the one who can its own due date, in the notice and on the card (#8887)', async () => {
    const project = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.project (org_id, name, visibility, owner_user_id, created_by) VALUES ($1, 'Dự án riêng hạn khác', 'private', $2, $2) RETURNING id`, [orgId, users.owner])).rows[0]?.id as string;
    const lateDay = vnDateOf(new Date(Date.parse(AT) - 2 * 86_400_000).toISOString());
    const soonInstant = new Date(Date.parse(AT) + 5 * 86_400_000).toISOString();
    const m = await meeting('Họp việc trong dự án riêng', 1, 'rec', ['hid', 'owner']);
    await result(m, ['Quyết định trong họp riêng'], 'published');
    for (const who of ['hid', 'owner']) await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi') ON CONFLICT DO NOTHING`, [orgId, users[who], ZONE]);
    const before = {} as Record<string, ReturnType<typeof numbersOf>>;
    for (const who of ['hid', 'owner']) before[who] = numbersOf((await due(who))!);
    // An open task of a private project the owner runs, due five days ahead, for an item spoken as late (two days before the Monday): `hid` is no member of the project, so the task is hidden from them.
    const taskId = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, due) VALUES ($1, $2, 'Việc dự án riêng hạn khác', 'human', 'system', 'todo', $3::timestamptz)`, [orgId, taskId, soonInstant]);
    await sqlAdmin(`INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)`, [orgId, project, taskId, users.owner]);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds)
       VALUES ($1, $2, $3, 'Việc trong dự án riêng hạn khác', 'Lan', $4, 'thứ sáu', $5::date, 'published', 'accepted', $6, false, 10)`,
      [orgId, randomUUID(), m, users.lan, lateDay, taskId],
    );
    const hid = numbersOf((await due('hid'))!);
    const owner = numbersOf((await due('owner'))!);
    // Hidden from `hid`: the spoken date (late) decides, so one more open item and one more overdue. The owner reads the task: its own due (ahead) decides, so one more open and none overdue.
    expect({ open: hid.open - before.hid!.open, overdue: hid.overdue - before.hid!.overdue }).toEqual({ open: 1, overdue: 1 });
    expect({ open: owner.open - before.owner!.open, overdue: owner.overdue - before.owner!.overdue }).toEqual({ open: 1, overdue: 0 });
    for (const who of ['hid', 'owner']) expect(numbersOf((await due(who))!), who).toEqual(await cardNumbers(who));
  });

  it('says how often the org\'s tracked words came up in the meetings the member reads, a number and never a word, and leaves the line out when the org keeps none or none came up (#5019)', async () => {
    const WORD = 'kỳ lân xanh';
    const TRACKED = /kỳ lân|Khách hỏi/u;
    const mine = await meeting('Họp thường kỳ của tracky', 1, 'rec', ['tracky']);
    const calm = await meeting('Họp không nhắc từ khóa', 2, 'rec', ['trackblind']);
    const hidden = await meeting('Họp riêng của người ghi', 1, 'rec', []);
    const old = await meeting('Họp từ lâu rồi', 30, 'rec', ['tracky', 'trackblind']);
    const expired = await meeting('Họp đã hết hạn lưu', 2, 'rec', ['tracky', 'trackblind'], { textDay: `date '${AT_DAY}' - 1` });
    for (const m of [mine, calm, hidden, old, expired]) await result(m, ['Một quyết định bình thường'], 'published');
    // 2 + 1 in the meeting tracky reads; a draft line, a meeting they do not read, one older than 7 days and one past its text date say the word too, and none of it is theirs to count.
    await line(mine, `Khách hỏi về ${WORD}, ${WORD} nữa`);
    await line(mine, `Giá ${WORD}`);
    await line(mine, `Một dòng nháp có ${WORD}`, 'draft');
    await line(calm, 'Chào mọi người, hẹn gặp lại');
    for (const m of [hidden, old, expired]) await line(m, `${WORD} ${WORD} ${WORD}`);
    for (const who of ['tracky', 'trackblind']) await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users[who], ZONE]);
    // No tracked word kept: no number at all (not 0), for anyone.
    expect(await trackedOf('tracky')).toBeNull();
    expect(await trackedOf('trackblind')).toBeNull();
    await sqlAdmin('INSERT INTO ludy_meetings.tracker_term (org_id, term, created_by) VALUES ($1, $2, $3)', [orgId, WORD, users.owner]);
    // The words kept: 3 for the one who reads the meeting that says it, 0 for the one who reads none that does (a word said where they cannot read adds nothing).
    expect(await trackedOf('tracky')).toBe(3);
    expect(await trackedOf('trackblind')).toBe(0);
    // The definer keeps the context gate of the alert's: asked for this org from another org's system context, from a member's context or from none, it refuses and says no count.
    const elsewhere = (await createOrg(runtime, asUser('hid'), 'Công ty Khác Tuần')).orgId;
    expect(await refuses(trackedIn(elsewhere, orgId, 'tracky'))).not.toBeNull();
    expect(await refuses(trackedIn(orgId, elsewhere, 'tracky'))).not.toBeNull();
    expect(await refuses(runtime.execute('test.weekly_tracked_probe', { org: orgId, userId: users.tracky, at: AT }, { actor: asUser('tracky'), orgId }))).not.toBeNull();
    await expect(sql`SELECT ludy_meetings.weekly_tracked_hits(${orgId}::uuid, ${users.tracky}::uuid, ${AT}::timestamptz)`.execute(workerDb)).rejects.toThrow(/NO_CONTEXT/);
    // Alone it checks, as the alert's definer does, that Meetings is on for the org and the member's account is enabled: no count (null, not an error) otherwise, and the count is back after. (The org being active is
    // checked too: a closing org, status 'offboarding', still enters a system context, so that guard is reached; it is asserted in the closing org test below.)
    const appsOffBefore = (await sqlAdmin<{ apps_off: string[] }>(`SELECT apps_off FROM ludy_kernel.tenant WHERE org_id = $1`, [orgId])).rows[0]?.apps_off ?? [];
    const setAppsOff = (appsOff: string[]) =>
      admin(async (c) => {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(`UPDATE ludy_kernel.tenant SET apps_off = $2::text[] WHERE org_id = $1`, [orgId, appsOff]);
        await c.query('COMMIT');
      });
    try {
      await setAppsOff(['meetings']);
      expect(await trackedOf('tracky')).toBeNull();
    } finally {
      await setAppsOff(appsOffBefore);
    }
    await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [users.tracky]);
    try {
      expect(await trackedOf('tracky')).toBeNull();
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [users.tracky]);
    }
    expect(await trackedOf('tracky')).toBe(3);
    // The due definer (the sweep's listing too) is the one it was: it has no tracked column, so the pass never pays for the number; only the command asks for it, for the one member.
    const listingColumns = Object.keys((await sql<Record<string, unknown>>`SELECT * FROM ludy_meetings.weekly_notices_due(500, ${orgId}::uuid, NULL::uuid, NULL::date, ${AT}::timestamptz)`.execute(workerDb)).rows[0] ?? {});
    expect(listingColumns).not.toContain('tracked');
    // The four other numbers are still the card's.
    for (const who of ['tracky', 'trackblind']) {
      const row = await due(who);
      expect(row, who).not.toBeNull();
      expect(row && numbersOf(row), who).toEqual(await cardNumbers(who));
      // The row is numbers, a day and flags: the word is nowhere in it.
      expect(JSON.stringify(row), who).not.toMatch(TRACKED);
    }
    // The dispatch: the number is in the member's own notice and mail, and the word, a line or a meeting is in none of the notice, the mail (data and rendered), the audit rows or the logs.
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    let logged = '';
    try {
      expect(await notice('tracky')).toMatchObject({ notified: true, mailed: true });
      expect(await notice('trackblind')).toMatchObject({ notified: true, mailed: true });
      logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const tracky = (await notices('tracky'))[0];
    expect(tracky?.detail).toMatchObject({ tracked: '3' });
    // Exactly the card's numbers and the tracked number: an extra key (a meeting, a term, a per-term count) fails here.
    expect(Object.keys((tracky?.detail ?? {}) as Record<string, unknown>).sort()).toEqual(['cut', 'decisions', 'meetings', 'open', 'overdue', 'tracked']);
    const sent = (await mails()).find((m) => m.to_address === 'tracky@weekly.test');
    expect(sent?.payload).toMatchObject({ tracked: 3 });
    expect(Object.keys((sent?.payload ?? {}) as Record<string, unknown>).sort()).toEqual(['cut', 'decisions', 'lang', 'meetings', 'open', 'org', 'overdue', 'path', 'tracked']);
    const rendered = await weeklyMailTemplate.render({ messageId: randomUUID(), subject: 'x', payload: zWeeklyMail.parse(sent?.payload), publicUrl: 'https://ludy.test', inboundAddress: null, brand: 'Ludy', execute: async () => undefined as never });
    expect(rendered?.text).toContain('xuất hiện 3 lần');
    const audit = (await sqlAdmin<{ detail: unknown; outcome: string }>(`SELECT detail, outcome FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.weekly.notice'`, [orgId])).rows;
    for (const text of [JSON.stringify(await notices('tracky')), JSON.stringify(sent), JSON.stringify(rendered), JSON.stringify(audit), logged]) {
      expect(text).not.toMatch(TRACKED);
      // No seeded meeting id either (the notice names no meeting).
      for (const id of [mine, calm, hidden, old, expired]) expect(text).not.toContain(id);
    }
    // The audit detail is still the Monday and nothing else (no number, not whether a word was found).
    for (const row of audit.filter((r) => r.outcome === 'ok' && (r.detail as Record<string, unknown> | null)?.day !== undefined)) {
      const { workerInstance: _worker, component: _component, ...rest } = (row.detail ?? {}) as Record<string, unknown>;
      expect(rest).toEqual({ day: AT_DAY });
    }
    // Words kept but none came up in what they read (0): no line, not "0".
    const blind = (await notices('trackblind'))[0];
    expect(blind?.detail).not.toHaveProperty('tracked');
    expect((await mails()).find((m) => m.to_address === 'trackblind@weekly.test')?.payload).not.toHaveProperty('tracked');
  });

  it('gives its 50 places only to meetings with a published decision or an open item, as the card does, so minutes-only meetings do not push out one that decided something (#7371)', async () => {
    await admin(async (c) => {
      for (let i = 0; i < 51; i += 1) {
        const id = randomUUID();
        await c.query(
          `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
           VALUES ($1, $2, $4, 'vi', now() - interval '1 day', now() - interval '1 day' + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date - 1, current_date + 365)`,
          [orgId, id, users.slots, `Họp chỉ có biên bản ${i}`],
        );
        await c.query(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Chỉ có tóm tắt', $3::jsonb, 'manual', 'published')`, [orgId, id, JSON.stringify(i % 2 === 0 ? [] : ['  '])]);
      }
    });
    const decided = await meeting('Họp cũ có quyết định', 3, 'slots', []);
    await result(decided, ['Chốt giá mới'], 'published');
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.slots, ZONE]);
    const row = await due('slots');
    // The 51 minutes-only meetings take no place: the one decision shows and nothing was cut, as the card says.
    expect(row && numbersOf(row)).toEqual({ meetings: 1, decisions: 1, open: 0, overdue: 0, cut: false });
    expect(row && numbersOf(row)).toEqual(await cardNumbers('slots'));
  });

  it('reads the week as Vietnam calendar days from the start of the first day, not as rolling hours (#7371)', async () => {
    const at = async (title: string, startsAt: string) => {
      const id = await meeting(title, 0, 'windowed', [], { at: startsAt });
      await result(id, [`Quyết định của ${title}`], 'published');
    };
    // The week is read at the Monday AT: its window starts at the start of the Vietnam day six days before, 17:00 UTC the evening before that.
    const first = (await sqlAdmin<{ at: string }>(`SELECT to_char((date '${AT_DAY}' - 7)::timestamp + interval '17 hours', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at`)).rows[0]?.at ?? '';
    const plus = async (minutes: number) => (await sqlAdmin<{ at: string }>(`SELECT to_char($1::timestamptz + ($2 || ' minutes')::interval, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at`, [first, String(minutes)])).rows[0]?.at ?? '';
    await at('Phút đầu của ngày đầu', await plus(1));
    // A minute before the window (a rolling 7 x 24 hours from the Monday 08:30 would keep it).
    await at('Phút cuối của ngày liền trước', await plus(-1));
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.windowed, ZONE]);
    const row = await due('windowed');
    expect(row && numbersOf(row)).toEqual({ meetings: 1, decisions: 1, open: 0, overdue: 0, cut: false });
  });

  it('rewrites a stored zone saved in another letter case to the database spelling, leaving a listed name and an unknown one alone (#7312, #7371)', async () => {
    for (const [who, zone] of [['zonal', 'asia/ho_chi_minh'], ['zonal2', 'Not/AZone'], ['zonal3', 'Europe/London']] as const) {
      await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users[who], zone]);
      await sqlAdmin(`INSERT INTO ludy_meetings.morning_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 420, $3, 'vi')`, [orgId, users[who], zone]);
    }
    // The backfill is the tail of the migration: run again, as a migration is applied once.
    const file = readFileSync(`${MIGRATIONS}/20270511080000_ludy_meetings_weekly_notice_vn_days.sql`, 'utf8');
    await sqlAdmin(file.slice(file.indexOf('-- Backfill the zone')));
    for (const table of ['weekly_notice', 'morning_notice']) {
      const zones = (await sqlAdmin<{ user_id: string; time_zone: string }>(`SELECT user_id, time_zone FROM ludy_meetings.${table} WHERE org_id = $1 AND user_id = ANY($2::uuid[])`, [orgId, [users.zonal, users.zonal2, users.zonal3]])).rows;
      const zoneOf = (who: string) => zones.find((z) => z.user_id === users[who])?.time_zone;
      expect([table, zoneOf('zonal'), zoneOf('zonal2'), zoneOf('zonal3')]).toEqual([table, ZONE, 'Not/AZone', 'Europe/London']);
    }
  });

  it('counts tracked words only in the meetings the card and the notice read: Vietnam days, and only a meeting with a published decision or an open item (#7376)', async () => {
    const WORD = 'kỳ lân xanh';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.tracker_term (org_id, term, created_by) SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT 1 FROM ludy_meetings.tracker_term WHERE org_id = $1 AND term = $2)`,
      [orgId, WORD, users.owner],
    );
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.tracksets, ZONE]);
    // Minutes only (a result with no decision): the word is said, and it is not counted, as the meeting takes no place on the card.
    const minutes = await meeting('Họp chỉ có biên bản', 1, 'tracksets', []);
    await result(minutes, [], 'published');
    await line(minutes, `${WORD} ${WORD}`);
    // A decision: counted. An open item: counted. A finished item: not.
    const decided = await meeting('Họp có quyết định', 1, 'tracksets', []);
    await result(decided, ['Chốt lịch'], 'published');
    await line(decided, `Nhắc ${WORD}`);
    const opened = await meeting('Họp có việc còn mở', 2, 'tracksets', []);
    await item(opened, 'Gửi báo giá', { task: 'todo' });
    await line(opened, `Nhắc ${WORD}`);
    const finished = await meeting('Họp có việc đã xong', 2, 'tracksets', []);
    await item(finished, 'Đã gửi', { task: 'done' });
    await line(finished, `${WORD} ${WORD}`);
    // The last minute of the Vietnam day before the window (the Monday AT reads the week from the start of the day six days before): a rolling 7 x 24 hours would keep it.
    const first = (await sqlAdmin<{ at: string }>(`SELECT to_char((date '${AT_DAY}' - 7)::timestamp + interval '16 hours 59 minutes', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at`)).rows[0]?.at ?? '';
    const early = await meeting('Họp ngày liền trước cửa sổ', 0, 'tracksets', [], { at: first });
    await result(early, ['Một quyết định'], 'published');
    await line(early, `${WORD} ${WORD} ${WORD}`);
    expect(await trackedOf('tracksets')).toBe(2);
    // The four numbers beside it are the card's, for the same meetings.
    const row = await due('tracksets');
    expect(row && numbersOf(row)).toEqual({ meetings: 2, decisions: 1, open: 1, overdue: 0, cut: false });
  });

  it('caps the tracked-word number at 999: 998 hits say 998, a thousand say 999 (#7435)', async () => {
    const TERM = 'zzz';
    const m = await meeting('Họp nhiều từ khóa', 1, 'capped', []);
    await result(m, ['Một quyết định'], 'published');
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.capped, ZONE]);
    await sqlAdmin('INSERT INTO ludy_meetings.tracker_term (org_id, term, created_by) VALUES ($1, $2, $3)', [orgId, TERM, users.owner]);
    try {
      await line(m, Array(998).fill(TERM).join(' '));
      expect(await trackedOf('capped')).toBe(998);
      // Two more hits make a thousand: the number stops at 999 (the notice writes it "999+").
      await line(m, `${TERM} ${TERM}`);
      expect(await trackedOf('capped')).toBe(999);
    } finally {
      await sqlAdmin('DELETE FROM ludy_meetings.tracker_term WHERE org_id = $1 AND term = $2', [orgId, TERM]);
    }
  });

  it('reports a cut like the card does: at most 30 open items, and the flag that says it, for 31 (#7435)', async () => {
    const m = await meeting('Họp nhiều việc còn mở', 1, 'opencut', []);
    await result(m, ['Một quyết định'], 'published');
    for (let i = 1; i <= 31; i += 1) await item(m, `Việc còn mở số ${i}`);
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.opencut, ZONE]);
    const row = await due('opencut');
    expect(row && numbersOf(row)).toEqual({ meetings: 1, decisions: 1, open: 30, overdue: 0, cut: true });
    expect(row && numbersOf(row)).toEqual(await cardNumbers('opencut'));
  });

  // #7665: the overdue count reads the items the notice shows (the first 30, newest meeting first and in the card's order within a meeting), not every open item of every meeting.
  it('counts overdue only among the open items it shows: a newest meeting with 30 open items none overdue hides an older one with 10 overdue (#7665)', async () => {
    const newest = await meeting('Họp mới nhiều việc', 1, 'overcut', []);
    const older = await meeting('Họp cũ trễ hạn', 2, 'overcut', []);
    for (let i = 1; i <= 30; i += 1) await item(newest, `Việc còn hạn số ${i}`);
    const late = new Date(Date.parse(AT) - 2 * 86_400_000).toISOString();
    for (let i = 1; i <= 10; i += 1) await item(older, `Việc trễ hạn số ${i}`, { task: 'todo', due: late });
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.overcut, ZONE]);
    const row = await due('overcut');
    // 30 open items are shown (all of the newest meeting's), none overdue; the 10 overdue ones of the older meeting are left out and the notice says it is a cut.
    expect(row && numbersOf(row)).toEqual({ meetings: 1, decisions: 0, open: 30, overdue: 0, cut: true });
    expect(row && numbersOf(row)).toEqual(await cardNumbers('overcut'));
  });

  it('counts overdue only among the items shown inside one meeting too: of 31 open items the cut leaves out the 31st, so its being overdue is not counted (#7665)', async () => {
    const m = await meeting('Họp 31 việc', 1, 'overlast', []);
    const late = new Date(Date.parse(AT) - 2 * 86_400_000).toISOString();
    // Items 1 to 3 are overdue and shown, 4 to 30 are not overdue, the 31st (the one the cut leaves out) is overdue.
    for (let i = 1; i <= 31; i += 1) await item(m, `Việc số ${i}`, i <= 3 || i === 31 ? { task: 'todo', due: late } : {});
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.overlast, ZONE]);
    const row = await due('overlast');
    expect(row && numbersOf(row)).toEqual({ meetings: 1, decisions: 0, open: 30, overdue: 3, cut: true });
    expect(row && numbersOf(row)).toEqual(await cardNumbers('overlast'));
  });

  // #7665: the first items shown are chosen in the card's own order, `transcript_seconds` with a NULL last, then creation, then id, not in the order they were written.
  it('counts overdue in the card\'s order when the items\' transcript seconds vary, a NULL sorting last (#7665)', async () => {
    const m = await meeting('Họp thứ tự theo giây', 1, 'overorder', []);
    const late = new Date(Date.parse(AT) - 2 * 86_400_000).toISOString();
    // Written first, so the oldest by creation, but with no transcript second: it sorts last, as the 31st, and is not shown (an ORDER BY created_at, or a NULL first, would show it).
    await item(m, 'Việc không có giây, trễ hạn', { task: 'todo', due: late, seconds: null });
    // 30 items written in descending order of their second (30 first, 1 last): the card lists them from second 1; those at seconds 1 to 3 (written last) are overdue.
    for (let sec = 30; sec >= 1; sec -= 1) await item(m, `Việc ở giây ${sec}`, sec <= 3 ? { task: 'todo', due: late, seconds: sec } : { seconds: sec });
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.overorder, ZONE]);
    const row = await due('overorder');
    expect(row && numbersOf(row)).toEqual({ meetings: 1, decisions: 0, open: 30, overdue: 3, cut: true });
    expect(row && numbersOf(row)).toEqual(await cardNumbers('overorder'));
  });

  // #8869: an item's due date is its task's once there is one (a due date cleared on accept stays cleared), the spoken date only with no task, as the Open actions list reads it (#8856).
  it('counts overdue by the task\'s due date once there is a task: a cleared due is not overdue, a moved one follows the task, a late one is overdue, and an item with no task keeps its spoken date (#8869)', async () => {
    const m = await meeting('Họp hạn của việc', 1, 'overcleared', []);
    const lateDay = vnDateOf(new Date(Date.parse(AT) - 2 * 86_400_000).toISOString());
    const lateInstant = new Date(Date.parse(AT) - 2 * 86_400_000).toISOString();
    const soonDay = vnDateOf(new Date(Date.parse(AT) + 5 * 86_400_000).toISOString());
    const soonInstant = new Date(Date.parse(AT) + 5 * 86_400_000).toISOString();
    // Spoken as late, but the task has no due date (cleared on accept): not overdue.
    await item(m, 'Việc đã bỏ hạn', { task: 'todo', whenParsed: lateDay, seconds: 1 });
    // Spoken as late, the task moved the due date ahead: not overdue.
    await item(m, 'Việc đã dời hạn', { task: 'todo', due: soonInstant, whenParsed: lateDay, seconds: 2 });
    // Spoken for later, the task is late: overdue.
    await item(m, 'Việc trễ hạn của task', { task: 'todo', due: lateInstant, whenParsed: soonDay, seconds: 3 });
    // No task yet: the spoken date counts (late).
    await item(m, 'Việc chỉ có ngày nói', { whenParsed: lateDay, seconds: 4 });
    await sqlAdmin(`INSERT INTO ludy_meetings.weekly_notice (org_id, user_id, send_minute, time_zone, language) VALUES ($1, $2, 480, $3, 'vi')`, [orgId, users.overcleared, ZONE]);
    const row = await due('overcleared');
    expect(row && numbersOf(row)).toEqual({ meetings: 1, decisions: 0, open: 4, overdue: 2, cut: false });
    // The card reads the same rule (briefItemDue, #8887): it counts the same items as overdue, a cleared due included.
    expect(row && numbersOf(row)).toEqual(await cardNumbers('overcleared'));
  });

  it('sends nothing for an org that is closing', async () => {
    const m = await meeting('Họp của quiet', 1, 'quiet', []);
    await result(m, ['Quyết định của quiet'], 'published');
    expect(await due('quiet')).not.toBeNull();
    // Moved as staff, without the triggers (the move's own audit check is kernel.org.offboard's).
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await c.query('COMMIT');
    });
    expect(await due('quiet')).toBeNull();
    // The tracked-word definer says no count for it either (not 0): the org is not active, and the org keeps tracked words from the test above.
    expect(await trackedOf('quiet')).toBeNull();
    expect(await runMeetingsWeeklySweep({ runtime: worker, workerDb, at: AT })).toMatchObject({ found: 0, sent: 0 });
  });
});
