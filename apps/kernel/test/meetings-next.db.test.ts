// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting proposed from the published minutes (Meetings #6186) on a real database: the recorder is offered the days that published action items give for a meeting (never a day typed or made up, never a
// draft's, never a word with no day), the default time and length are the meeting's own, the title never carries a private meeting's title, and the one click adds exactly one block to the recorder's own calendar.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { isVietnamHoliday, type NextMeetingConfirmed, type NextMeetingStatus } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { contextToken } from './invariant/fixtures/context-token.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DAY_MS = 86_400_000;
const VN_MS = 7 * 3_600_000;

// The Vietnam calendar day `offset` days from now.
const vnDay = (offset: number): string => new Date(Date.now() + VN_MS + offset * DAY_MS).toISOString().slice(0, 10);
// The instant a Vietnam day at `minute` minutes after midnight is.
const vnInstant = (day: string, minute: number): string => new Date(Date.parse(`${day}T00:00:00Z`) - VN_MS + minute * 60_000).toISOString();

suite('the next meeting proposed from the minutes (#6186)', () => {
  const dbName = `ludy_test_next_meeting_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let orgBId = '';
  let runtime: Runtime;
  let worker: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const asMfa = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const exec = <O = unknown>(who: string, name: string, input: unknown, targetOrg = orgId) => runtime.execute<O>(name, input, { actor: asUser(who), orgId: targetOrg });
  const query = <O = unknown>(who: string, name: string, input: unknown = {}, targetOrg = orgId) => runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrg });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
  const refusesDetail = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => ({ code: (error as { code?: string }).code ?? 'ERR', status: (error as { status?: number }).status ?? null }),
    );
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
  async function waitForLockWaiters(expected: number): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const { rows } = await sqlAdmin<{ count: string }>(
        `SELECT count(*)::text AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      );
      if (Number(rows[0]?.count ?? 0) >= expected) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${expected} lock waiter(s)`);
  }
  async function asMember<T>(who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(users[who] as string, orgId)]);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  // A meeting recorded by `rec`, started 09:00 in Vietnam three days ago and an hour long, readable by `readers`.
  const startedAt = vnInstant(vnDay(-3), 9 * 60);
  async function meeting(
    visibility: 'attendees' | 'org',
    readers: string[] = [],
    title = 'Họp giao ban riêng tư',
    over: { language?: 'vi' | 'en' } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $5, $7, $4::timestamptz, $4::timestamptz + interval '1 hour', 3600, $3, $6, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [orgId, id, users.rec, startedAt, title, visibility, over.language ?? 'vi'],
    );
    for (const who of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    return id;
  }
  // An action item with the day its words gave (or none), published or still a draft.
  async function item(
    meetingId: string,
    title: string,
    whenDate: string | null,
    over: { stage?: 'draft' | 'published'; when?: string; status?: 'suggested' | 'accepted' | 'dismissed'; taskId?: string | null } = {},
  ): Promise<string> {
    const id = randomUUID();
    const itemStatus = over.status ?? 'suggested';
    const dismissedBy = itemStatus === 'dismissed' ? users.rec : null;
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, when_parsed, stage, status, task_id, dismissed_by, dismissed_at, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, 'Lan', $5, $6::date, $7, $8, $9, $10, CASE WHEN $8 = 'dismissed' THEN now() END, false, 10)`,
      [orgId, id, meetingId, title, over.when ?? 'tuần sau', whenDate, over.stage ?? 'published', itemStatus, over.taskId ?? null, dismissedBy],
    );
    return id;
  }
  const status = (who: string, meetingId: string) => query<NextMeetingStatus>(who, 'meetings.next.status', { meetingId });
  const confirm = (who: string, meetingId: string, day: string, over: Record<string, unknown> = {}) =>
    exec<NextMeetingConfirmed>(who, 'meetings.next.confirm', { meetingId, day, startMinute: 10 * 60, lengthMinutes: 45, confirmed: true, ...over });
  const blocks = async (who: string) =>
    (await sqlAdmin<{ id: string; title: string | null; kind: string; status: string; starts_at: Date; ends_at: Date; time_zone: string }>(
      'SELECT id, title, kind, status, starts_at, ends_at, time_zone FROM ludy_kernel.calendar_event WHERE org_id = $1 AND user_id = $2 ORDER BY starts_at',
      [orgId, users[who]],
    )).rows;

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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appUrl = app.toString();
    const appPool = createPool({ connectionString: appUrl, max: 4 });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    pools.push(appPool, workerPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of ['owner', 'ownerB', 'rec', 'lan', 'other']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'next', subject: key, email: `${key}@next.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Họp Tiếp')).orgId;
    orgBId = (await createOrg(runtime, asUser('ownerB'), 'Công ty Khác')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.rec, users.lan, users.other]);
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = ANY($1::uuid[])', [[orgId, orgBId]]);
    await sqlAdmin('DELETE FROM ludy_kernel.availability_rule WHERE org_id = ANY($1::uuid[])', [[orgId, orgBId]]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = ANY($1::uuid[])', [[orgId, orgBId]]);
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = ANY($1::uuid[])', [[orgId, orgBId]]);
    await sqlAdmin('DELETE FROM ludy_kernel.task WHERE org_id = ANY($1::uuid[])', [[orgId, orgBId]]);
  });

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('offers the recorder the days that published items give for a meeting, the meeting\'s own time and length, and its open items as the agenda', async () => {
    const id = await meeting('attendees');
    const d1 = vnDay(7);
    const d2 = vnDay(9);
    await item(id, 'Họp lại với khách A', d1);
    await item(id, 'Chuẩn bị báo giá', d2, { when: 'họp giao ban thứ Tư' });
    // None of these gives a proposal: a word with no day, a day with no meeting word, a day in the past, a draft, a day beyond 180 days, a false friend.
    await item(id, 'Họp lại với khách B', null);
    await item(id, 'Gửi báo giá cho khách', vnDay(5), { when: 'thứ Sáu' });
    await item(id, 'Họp lại với khách C', vnDay(-1));
    await item(id, 'Họp lại với khách D', vnDay(12), { stage: 'draft' });
    await item(id, 'Họp lại với khách E', vnDay(400));
    await item(id, 'Gặp khó khăn với nhà cung cấp', vnDay(6));
    const s = await status('rec', id);
    expect(s.candidates).toEqual([
      { day: d1, itemTitle: 'Họp lại với khách A', added: false },
      { day: d2, itemTitle: 'Chuẩn bị báo giá', added: false },
    ]);
    // The meeting began at 09:00 and lasted an hour: the next one is offered at the same time of day, for the same length.
    expect(s).toMatchObject({ startMinute: 540, lengthMinutes: 60 });
    // An attendees-only meeting never puts its own title on the calendar.
    expect(s.title).toBe('Họp tiếp');
    expect(s.agenda).toEqual(expect.arrayContaining(['Họp lại với khách A', 'Gửi báo giá cho khách']));
    expect(s.agenda).not.toContain('Họp lại với khách D');
    expect(s.agenda.length).toBeLessThanOrEqual(8);
  });

  it('uses the meeting\'s own title in the block only when the whole organization reads the meeting', async () => {
    const privateId = await meeting('attendees', [], 'Họp lương thưởng riêng');
    const orgMeeting = await meeting('org', [], 'Họp giao ban chung');
    for (const id of [privateId, orgMeeting]) await item(id, 'Họp lại', vnDay(7));
    expect((await status('rec', privateId)).title).toBe('Họp tiếp');
    expect((await status('rec', orgMeeting)).title).toBe('Họp tiếp: Họp giao ban chung');
    await confirm('rec', privateId, vnDay(7));
    await confirm('rec', orgMeeting, vnDay(7), { startMinute: 14 * 60 });
    const titles = (await blocks('rec')).map((b) => b.title).sort();
    expect(titles).toEqual(['Họp tiếp', 'Họp tiếp: Họp giao ban chung']);
    expect(JSON.stringify(await blocks('rec'))).not.toContain('lương thưởng');
  });

  it('offers nothing to a reader who did not record the meeting, and refuses to add a block for them', async () => {
    const id = await meeting('attendees', ['lan']);
    await item(id, 'Họp lại với khách A', vnDay(7));
    expect((await status('lan', id)).candidates).toEqual([]);
    expect(await refuses(confirm('lan', id, vnDay(7)))).toBe('FORBIDDEN');
    // A member who cannot read the meeting does not even learn that it exists.
    expect(await refuses(status('other', id))).not.toBeNull();
    expect(await refuses(confirm('other', id, vnDay(7)))).not.toBeNull();
    expect(await blocks('lan')).toEqual([]);
    expect(await blocks('rec')).toEqual([]);
  });

  it('adds exactly one manual block to the recorder\'s own calendar on the click, from the day the minutes gave and the time the recorder chose, and a repeat adds none', async () => {
    const id = await meeting('attendees');
    const day = vnDay(7);
    await item(id, 'Họp lại với khách A', day);
    const first = await confirm('rec', id, day);
    expect(first).toMatchObject({ day, alreadyAdded: false });
    expect(first.startsAt).toBe(vnInstant(day, 10 * 60));
    expect(first.endsAt).toBe(vnInstant(day, 10 * 60 + 45));
    const rows = await blocks('rec');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.eventId, title: 'Họp tiếp', kind: 'manual', status: 'active', time_zone: 'Asia/Ho_Chi_Minh' });
    expect(rows[0]!.starts_at.toISOString()).toBe(vnInstant(day, 10 * 60));
    // The same click again: the same block comes back and nothing is added.
    const again = await confirm('rec', id, day);
    expect(again).toMatchObject({ eventId: first.eventId, alreadyAdded: true });
    expect(await blocks('rec')).toHaveLength(1);
    // The card then says the day is on the calendar; another start on that day is a new block.
    expect((await status('rec', id)).candidates).toEqual([{ day, itemTitle: 'Họp lại với khách A', added: true }]);
    const later = await confirm('rec', id, day, { startMinute: 15 * 60 });
    expect(later.alreadyAdded).toBe(false);
    expect(await blocks('rec')).toHaveLength(2);
    // Only the recorder's own calendar has it: another member's calendar reads none of it.
    const mine = await query<{ events: Array<{ id: string }> }>('rec', 'kernel.calendar.get', { from: vnInstant(day, 0), to: vnInstant(day, 24 * 60) });
    const theirs = await query<{ events: Array<{ id: string }> }>('lan', 'kernel.calendar.get', { from: vnInstant(day, 0), to: vnInstant(day, 24 * 60) });
    expect(mine.events).toHaveLength(2);
    expect(theirs.events).toEqual([]);
  });

  it('refuses a day the minutes do not give, a draft\'s day, a past time, and an item unpublished since the card was shown, and leaves no block', async () => {
    const id = await meeting('attendees');
    const day = vnDay(7);
    const itemId = await item(id, 'Họp lại với khách A', day);
    await item(id, 'Gửi báo giá', vnDay(8));
    await item(id, 'Họp lại với khách D', vnDay(9), { stage: 'draft' });
    await item(id, 'Gặp khó khăn với nhà cung cấp', vnDay(10));
    // A day nobody wrote, a day of an item that names no meeting, a draft's day, a false friend's day, and a day beyond the window.
    for (const typed of [vnDay(20), vnDay(8), vnDay(9), vnDay(10), vnDay(400), '2026-02-30']) {
      expect(await refuses(confirm('rec', id, typed)), typed).toBe('NEXT_MEETING_DATE_INVALID');
    }
    // A time that has passed today.
    const today = vnDay(0);
    await item(id, 'Họp lại hôm nay', today);
    expect(await refuses(confirm('rec', id, today, { startMinute: 0 }))).toBe('NEXT_MEETING_PAST');
    // The item is redacted or unpublished after the card was shown: the day is gone at confirm.
    await sqlAdmin(`UPDATE ludy_meetings.action_item SET stage = 'draft' WHERE org_id = $1 AND id = $2`, [orgId, itemId]);
    expect(await refuses(confirm('rec', id, day))).toBe('NEXT_MEETING_DATE_INVALID');
    expect((await status('rec', id)).candidates.map((c) => c.day)).toEqual([today]);
    // Nothing published at all.
    await sqlAdmin(`UPDATE ludy_meetings.action_item SET stage = 'draft' WHERE org_id = $1 AND meeting_id = $2`, [orgId, id]);
    expect(await refuses(confirm('rec', id, day))).toBe('NEXT_MEETING_NO_MINUTES');
    expect(await blocks('rec')).toEqual([]);
  });

  it('checks the time and the length: steps of five minutes, within a day and four hours', async () => {
    const id = await meeting('attendees');
    const day = vnDay(7);
    await item(id, 'Họp lại với khách A', day);
    for (const bad of [{ startMinute: 601 }, { startMinute: 1440 }, { startMinute: -5 }, { lengthMinutes: 10 }, { lengthMinutes: 250 }, { lengthMinutes: 47 }, { confirmed: false }, { title: 'Họp bí mật' }]) {
      expect(await refuses(confirm('rec', id, day, bad)), JSON.stringify(bad)).not.toBeNull();
    }
    expect(await blocks('rec')).toEqual([]);
  });

  it('gives a meeting past its text retention date no card and no block', async () => {
    const id = await meeting('attendees');
    await item(id, 'Họp lại với khách A', vnDay(7));
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, id]);
    expect(await refuses(status('rec', id))).not.toBeNull();
    expect(await refuses(confirm('rec', id, vnDay(7)))).not.toBeNull();
    expect(await blocks('rec')).toEqual([]);
  });

  it('does not take an item that only sounds like a meeting for one: "phù hợp", "hợp đồng", "hộp", and the paperwork of a meeting give no day', async () => {
    const id = await meeting('attendees');
    for (const [i, title] of ['Kiểm tra giá phù hợp với ngân sách', 'Rà soát hợp đồng với khách', 'Mua hộp để quà', 'Gửi biên bản cuộc họp cho khách', 'Hẹn trả lời khách'].entries()) await item(id, title, vnDay(3 + i));
    expect((await status('rec', id)).candidates).toEqual([]);
    expect(await refuses(confirm('rec', id, vnDay(3)))).toBe('NEXT_MEETING_DATE_INVALID');
  });

  it('writes an audit row with ids, the day and the length, and never a title or an item\'s words', async () => {
    const id = await meeting('org', [], 'Tiêu đề rất riêng qqzz');
    const day = vnDay(7);
    await item(id, 'Họp lại với khách rất riêng wwxx', day);
    const auditRows = async (command: string): Promise<string[]> =>
      (await sqlAdmin<{ row: string }>(`SELECT row_to_json(a)::text AS row FROM ludy_kernel.audit_event a WHERE a.org_id = $1 AND a.command = $2`, [orgId, command])).rows.map((r) => r.row);
    // The other tests of this file confirm in the same org: only the rows this click adds are read.
    const before = new Set(await auditRows('meetings.next.confirm'));
    await confirm('rec', id, day);
    const audits = (await auditRows('meetings.next.confirm')).filter((row) => !before.has(row)).map((row) => ({ row }));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.row).toContain(day);
    expect(audits[0]!.row).not.toContain('qqzz');
    expect(audits[0]!.row).not.toContain('wwxx');
    // The card's read of the minutes is audited too (a sensitive query), with ids only.
    await status('rec', id);
    const reads = await auditRows('meetings.next.status');
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      expect(read).not.toContain('qqzz');
      expect(read).not.toContain('wwxx');
    }
  });

  it('tracks blocks per meeting and time range (#6239 L1): two attendees-only meetings and a standalone manual block do not collide, and a different length adds a block', async () => {
    const m1 = await meeting('attendees', [], 'Cuộc họp A');
    const m2 = await meeting('attendees', [], 'Cuộc họp B');
    const day = vnDay(7);
    await item(m1, 'Họp lại với khách A', day);
    await item(m2, 'Họp lại với khách B', day);
    // An unrelated manual block with the fixed words already on the recorder's calendar does not cause m1/m2 to report added=true or skip adding their blocks.
    const manual = await exec<{ id: string }>('rec', 'kernel.calendar.event.add', {
      startsAt: vnInstant(day, 10 * 60),
      endsAt: vnInstant(day, 10 * 60 + 45),
      timeZone: 'Asia/Ho_Chi_Minh',
      title: 'Họp tiếp',
      kind: 'manual',
    });
    expect((await status('rec', m1)).candidates[0]?.added).toBe(false);
    expect((await status('rec', m2)).candidates[0]?.added).toBe(false);

    const b1 = await confirm('rec', m1, day);
    expect(b1.alreadyAdded).toBe(false);
    expect(b1.eventId).not.toBe(manual.id);
    // m2 still sees added=false and creates its own block at the exact same day and start.
    expect((await status('rec', m2)).candidates[0]?.added).toBe(false);
    const b2 = await confirm('rec', m2, day);
    expect(b2.alreadyAdded).toBe(false);
    expect(b2.eventId).not.toBe(b1.eventId);

    // Same meeting, same start, identical length is idempotent; different length creates a distinct block.
    const b1Repeat = await confirm('rec', m1, day);
    expect(b1Repeat).toMatchObject({ eventId: b1.eventId, alreadyAdded: true });
    const b1Longer = await confirm('rec', m1, day, { lengthMinutes: 90 });
    expect(b1Longer.alreadyAdded).toBe(false);
    expect(b1Longer.eventId).not.toBe(b1.eventId);
    expect(await blocks('rec')).toHaveLength(4);
  });

  it('replaces a stale org meeting title on linked calendar blocks when renamed, switched to attendees-only, erased, retention-purged, or deleted (#6239 L2)', async () => {
    const day = vnDay(7);
    const unrelated = await exec<{ id: string }>('rec', 'kernel.calendar.event.add', {
      startsAt: vnInstant(vnDay(8), 11 * 60),
      endsAt: vnInstant(vnDay(8), 11 * 60 + 60),
      timeZone: 'Asia/Ho_Chi_Minh',
      title: 'Họp tiếp: Lịch giữ nguyên',
      kind: 'manual',
    });
    const keptOtherMeeting = await meeting('org', [], 'Cuộc họp khác giữ nguyên');
    await item(keptOtherMeeting, 'Họp lại', day);
    const keptBlock = await confirm('rec', keptOtherMeeting, day, { startMinute: 16 * 60 });

    // (a) Rename via meetings.meeting.rename resets the block to the fixed title while preserving status.added=true.
    const mRename = await meeting('org', [], 'Họp dự án A');
    await item(mRename, 'Họp lại', day);
    const renameBlock = await confirm('rec', mRename, day, { startMinute: 9 * 60 });
    expect((await blocks('rec')).find((b) => b.id === renameBlock.eventId)?.title).toBe('Họp tiếp: Họp dự án A');
    await exec('rec', 'meetings.meeting.rename', { meetingId: mRename, title: 'Họp dự án B' });
    expect((await blocks('rec')).find((b) => b.id === renameBlock.eventId)?.title).toBe('Họp tiếp');
    expect((await status('rec', mRename)).candidates[0]?.added).toBe(true);

    // (b) Visibility switched to attendees-only resets English block title to 'Next meeting'.
    const mVis = await meeting('org', [], 'Quarterly salary plan', { language: 'en' });
    await item(mVis, 'Next meeting with team', day);
    const visBlock = await confirm('rec', mVis, day, { startMinute: 11 * 60 });
    expect((await blocks('rec')).find((b) => b.id === visBlock.eventId)?.title).toBe('Next meeting: Quarterly salary plan');
    await sqlAdmin("UPDATE ludy_meetings.meeting SET visibility = 'attendees' WHERE org_id = $1 AND id = $2", [orgId, mVis]);
    expect((await blocks('rec')).find((b) => b.id === visBlock.eventId)?.title).toBe('Next meeting');

    // (c) Personal data erase touching the meeting title resets the block to fixed words.
    const eraseEmail = 'next.erase@example.com';
    const mErase = await meeting('org', [], `Họp với ${eraseEmail}`);
    await item(mErase, 'Họp lại', day);
    const eraseBlock = await confirm('rec', mErase, day, { startMinute: 12 * 60 });
    await runtime.execute('kernel.personal_data.erase', { value: eraseEmail }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });
    expect((await blocks('rec')).find((b) => b.id === eraseBlock.eventId)?.title).toBe('Họp tiếp');

    // (d) Text retention shred resets the block title cleanly.
    const mRet = await meeting('org', [], 'Họp hết hạn');
    await item(mRet, 'Họp lại', day);
    const retBlock = await confirm('rec', mRet, day, { startMinute: 13 * 60 });
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, mRet]);
    const shredOutcome = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId: mRet, kind: 'text' }, { actor: { type: 'system', component: 'meetings-next-test' }, orgId });
    expect(shredOutcome.applied).toBe(true);
    expect((await blocks('rec')).find((b) => b.id === retBlock.eventId)?.title).toBe('Họp tiếp');

    // (e) Meeting deletion resets the block title cleanly without breaking CASCADE.
    const mDel = await meeting('org', [], 'Họp sắp xóa');
    await item(mDel, 'Họp lại', day);
    const delBlock = await confirm('rec', mDel, day, { startMinute: 14 * 60 });
    await exec('rec', 'meetings.meeting.delete', { meetingId: mDel });
    expect((await blocks('rec')).find((b) => b.id === delBlock.eventId)?.title).toBe('Họp tiếp');

    // Unrelated manual block and unaffected meeting's block keep their titles.
    const all = await blocks('rec');
    expect(all.find((b) => b.id === unrelated.id)?.title).toBe('Họp tiếp: Lịch giữ nguyên');
    expect(all.find((b) => b.id === keptBlock.eventId)?.title).toBe('Họp tiếp: Cuộc họp khác giữ nguyên');
  });

  it('refuses cross-org access and rejects confirm after redaction or personal data erase removes the candidate (#6239 L4)', async () => {
    const l4Email = 'next.l4@example.com';
    const id = await meeting('org', [], `Họp với ${l4Email}`);
    const day = vnDay(7);
    const itemId = await item(id, `Họp lại với ${l4Email}`, day);

    // Cross-org access: owner of orgB gets not found and creates no block in either org.
    expect(await refuses(query<NextMeetingStatus>('ownerB', 'meetings.next.status', { meetingId: id }, orgBId))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(exec<NextMeetingConfirmed>('ownerB', 'meetings.next.confirm', { meetingId: id, day, startMinute: 10 * 60, lengthMinutes: 45, confirmed: true }, orgBId))).toBe('MEETING_NOT_FOUND');
    expect(await blocks('rec')).toEqual([]);
    expect((await sqlAdmin<{ count: string }>('SELECT count(*)::text AS count FROM ludy_kernel.calendar_event WHERE org_id = $1', [orgBId])).rows[0]?.count).toBe('0');

    // Real personal_data.erase removes the PII from the meeting title and published item before confirm runs.
    await runtime.execute('kernel.personal_data.erase', { value: l4Email }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });
    const afterErase = await status('rec', id);
    expect(afterErase.title).not.toContain(l4Email);
    expect(afterErase.candidates[0]?.itemTitle).not.toContain(l4Email);
    const erasedConfirmed = await confirm('rec', id, day);
    const createdBlock = (await blocks('rec')).find((b) => b.id === erasedConfirmed.eventId);
    expect(createdBlock?.title).not.toContain(l4Email);

    // Draft redaction + removal of the meeting word prevents direct confirm on that meeting's date.
    const draftEmail = 'next.draft@example.com';
    const draftId = await meeting('attendees', [], 'Họp nháp chuẩn bị');
    const draftDay = vnDay(8);
    const draftItemId = await item(draftId, `Gặp khách ${draftEmail}`, draftDay, { stage: 'draft' });
    const scan = await query<{ candidates: Array<{ surface: string; targetId: string; decisionIndex: number | null; kind: string; startPos: number; version: string }> }>(
      'rec',
      'meetings.transcript.redact_candidates',
      { meetingId: draftId },
    );
    const match = scan.candidates.find((c) => c.targetId === draftItemId && c.surface === 'action_item.title');
    expect(match).toBeDefined();
    await exec('rec', 'meetings.transcript.redact', {
      meetingId: draftId,
      confirmed: true,
      items: [{ surface: match!.surface, targetId: match!.targetId, decisionIndex: match!.decisionIndex, kind: match!.kind, startPos: match!.startPos, version: match!.version }],
    });
    const redactedRow = (await sqlAdmin<{ title: string }>('SELECT title FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, draftItemId])).rows[0];
    expect(redactedRow?.title).not.toContain(draftEmail);

    // Directly redacting the published item's meeting word so no meeting word remains makes direct confirm fail cleanly with zero new blocks.
    const countBefore = (await blocks('rec')).length;
    await sqlAdmin("UPDATE ludy_meetings.action_item SET title = 'Công việc đã ẩn', when_drafted = '' WHERE org_id = $1 AND id = $2", [orgId, itemId]);
    expect(await refuses(confirm('rec', id, day, { startMinute: 15 * 60 }))).toBe('NEXT_MEETING_DATE_INVALID');
    expect(await blocks('rec')).toHaveLength(countBefore);
  });

  it('enforces calendar_event owner and manual kind in next_meeting_block RLS and reset_next_meeting_block_titles (#6307)', async () => {
    const seedEvent = async (who: string, kind: 'manual' | 'time_off' | 'booking', title: string, dayOffset: number, startHour: number): Promise<string> => {
      const eventId = randomUUID();
      const d = vnDay(dayOffset);
      await sqlAdmin(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, title, kind, status, created_by)
         VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, 'Asia/Ho_Chi_Minh', $6, $7, 'active', $3)`,
        [orgId, eventId, users[who], vnInstant(d, startHour * 60), vnInstant(d, startHour * 60 + 30), title, kind],
      );
      return eventId;
    };
    const eventTitle = async (eventId: string) =>
      (await sqlAdmin<{ title: string | null }>('SELECT title FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2', [orgId, eventId])).rows[0]?.title;

    const mUpdate = await meeting('org', [], 'Họp dự án RLS');
    const otherManual = await seedEvent('other', 'manual', 'Lịch riêng của người khác', 9, 9);
    const recTimeOff = await seedEvent('rec', 'time_off', 'Nghỉ phép riêng', 9, 10);
    const recBooking = await seedEvent('rec', 'booking', 'Lịch hẹn khách hàng', 9, 11);
    const recManual = await seedEvent('rec', 'manual', 'Họp tiếp: Tiêu đề cũ', 9, 12);

    // Direct tenant SQL inserts under rec's RLS context: reject other user's manual event and rec's non-manual events, allow rec's own manual event.
    await asMember('rec', async (c) => {
      const attemptInsert = async (eventId: string): Promise<string> => {
        await c.query('SAVEPOINT p_block');
        try {
          await c.query(
            `INSERT INTO ludy_meetings.next_meeting_block (org_id, id, meeting_id, calendar_event_id, user_id, language)
             VALUES ($1, $2, $3, $4, $5, 'vi')`,
            [orgId, randomUUID(), mUpdate, eventId, users.rec],
          );
          await c.query('RELEASE SAVEPOINT p_block');
          return 'allowed';
        } catch (error) {
          await c.query('ROLLBACK TO SAVEPOINT p_block');
          return (error as { code?: string }).code ?? 'ERR';
        }
      };

      expect(await attemptInsert(otherManual)).toBe('42501');
      expect(await attemptInsert(recTimeOff)).toBe('42501');
      expect(await attemptInsert(recBooking)).toBe('42501');
      expect(await attemptInsert(recManual)).toBe('allowed');
    });

    // Defense-in-depth trigger check on UPDATE: bypass RLS via admin seed to link all 3 events, then rename meeting.
    await sqlAdmin(
      `INSERT INTO ludy_meetings.next_meeting_block (org_id, id, meeting_id, calendar_event_id, user_id, language)
       VALUES ($1, $2, $3, $4, $5, 'vi'), ($1, $6, $3, $7, $5, 'vi'), ($1, $8, $3, $9, $5, 'vi')`,
      [orgId, randomUUID(), mUpdate, otherManual, users.rec, randomUUID(), recTimeOff, randomUUID(), recManual],
    );
    await exec('rec', 'meetings.meeting.rename', { meetingId: mUpdate, title: 'Họp đã đổi tên' });
    expect(await eventTitle(otherManual)).toBe('Lịch riêng của người khác');
    expect(await eventTitle(recTimeOff)).toBe('Nghỉ phép riêng');
    expect(await eventTitle(recManual)).toBe('Họp tiếp');

    // Defense-in-depth trigger check on DELETE: other user's linked manual event stays untouched while rec's own resets cleanly.
    const mDel = await meeting('org', [], 'Họp sắp xóa RLS');
    const otherManualDel = await seedEvent('other', 'manual', 'Lịch khác lúc xóa', 10, 9);
    const recManualDel = await seedEvent('rec', 'manual', 'Họp tiếp: Sắp xóa', 10, 12);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.next_meeting_block (org_id, id, meeting_id, calendar_event_id, user_id, language)
       VALUES ($1, $2, $3, $4, $5, 'vi'), ($1, $6, $3, $7, $5, 'vi')`,
      [orgId, randomUUID(), mDel, otherManualDel, users.rec, randomUUID(), recManualDel],
    );
    await exec('rec', 'meetings.meeting.delete', { meetingId: mDel });
    expect(await eventTitle(otherManualDel)).toBe('Lịch khác lúc xóa');
    expect(await eventTitle(recManualDel)).toBe('Họp tiếp');
  });

  it('lists at most eight open items as the agenda, in the order of the minutes, and none from a draft (#7566)', async () => {
    const id = await meeting('attendees');
    const titles = Array.from({ length: 10 }, (_, i) => `Việc mở số ${i + 1}`);
    await item(id, 'Họp lại với khách A', vnDay(7));
    for (const title of titles) await item(id, title, null);
    await item(id, 'Việc nháp không vào chương trình', null, { stage: 'draft' });
    const s = await status('rec', id);
    // The first of the minutes is the item that gave the day; then the next seven open ones, never a ninth line and never a draft.
    expect(s.agenda).toEqual(['Họp lại với khách A', ...titles.slice(0, 7)]);
    expect(s.agenda).toHaveLength(8);
    expect(s.agenda).not.toContain('Việc nháp không vào chương trình');
  });

  it('holds the meeting while the click re-reads the minutes: an item unpublished while the click waits is no longer a day it may add (#7566)', async () => {
    const id = await meeting('attendees');
    const day = vnDay(7);
    const itemId = await item(id, 'Họp lại với khách A', day);
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    try {
      // Another transaction holds the meeting row, as a redaction or an unpublish does while it runs.
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, id]);
      let answered = false;
      const click = confirm('rec', id, day).then(
        (done) => {
          answered = true;
          return done;
        },
        (error: unknown) => {
          answered = true;
          throw error;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 800));
      // Without the lock the click would have read the item (still published) and added the block already.
      expect(answered).toBe(false);
      await holder.query("UPDATE ludy_meetings.action_item SET stage = 'draft' WHERE org_id = $1 AND id = $2", [orgId, itemId]);
      await holder.query('COMMIT');
      expect(await refuses(click)).toBe('NEXT_MEETING_NO_MINUTES');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await blocks('rec')).toEqual([]);
  });

  it('takes today as the Vietnam day at 17:30 UTC, when it is already tomorrow there: yesterday in Vietnam is not offered and a start already past is refused (#7566)', async () => {
    const id = await meeting('attendees');
    await item(id, 'Họp lại ngày hôm qua', '2026-12-08');
    await item(id, 'Họp lại ngày hôm nay', '2026-12-09');
    await item(id, 'Họp lại ngày mai', '2026-12-10');
    // 17:30 UTC on 8 December is 00:30 on 9 December in Vietnam. Only Date is moved: the context tokens are still signed with the real clock the database checks them with.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T17:30:00Z'));
    try {
      expect((await status('rec', id)).candidates.map((c) => c.day)).toEqual(['2026-12-09', '2026-12-10']);
      expect(await refuses(confirm('rec', id, '2026-12-08'))).toBe('NEXT_MEETING_DATE_INVALID');
      // 00:15 on the 9th has already passed (it is 00:30 there); 10:00 has not.
      expect(await refuses(confirm('rec', id, '2026-12-09', { startMinute: 15 }))).toBe('NEXT_MEETING_PAST');
      const added = await confirm('rec', id, '2026-12-09', { startMinute: 10 * 60 });
      expect(added.startsAt).toBe('2026-12-09T03:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the title of a private meeting and the words of its items out of the audit row of the calendar block it adds (#7566)', async () => {
    const id = await meeting('attendees', [], 'Tiêu đề kín ppyy');
    const day = vnDay(7);
    await item(id, 'Họp lại với khách kín rrtt', day);
    const auditRows = async (command: string): Promise<string[]> =>
      (await sqlAdmin<{ row: string }>(`SELECT row_to_json(a)::text AS row FROM ludy_kernel.audit_event a WHERE a.org_id = $1 AND a.command = $2`, [orgId, command])).rows.map((r) => r.row);
    const before = new Set(await auditRows('kernel.calendar.event.add'));
    await confirm('rec', id, day);
    const added = (await auditRows('kernel.calendar.event.add')).filter((row) => !before.has(row));
    // The nested command is audited (so the check below reads something), and holds the fixed words of the block, never the private title or an item's words.
    expect(added.length).toBeGreaterThan(0);
    for (const row of added) {
      expect(row).not.toContain('ppyy');
      expect(row).not.toContain('rrtt');
    }
  });
  // ---- Free days of the recorder's own calendar when no item gave a day (#7679). Working hours are saved for all seven days, 08:00 to 18:00, so the days offered do not depend on the weekday the suite runs on;
  // the public holidays (which the booking pages skip too) are taken out of the expected days.
  const everyDay = { timeZone: 'Asia/Ho_Chi_Minh', windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 8 * 60, end: 18 * 60 })) };
  const saveHours = (who: string) => exec(who, 'kernel.calendar.hours.save', everyDay);
  // A connected calendar whose busy times were read: active, with a finished sync. (The suggestions need it as well as the hours: with neither, "free" would be a guess.)
  const connect = (who: string, over: { status?: 'active' | 'expired'; synced?: boolean } = {}) =>
    sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, status, last_synced_at) VALUES ($1, $2, $3, 'google', $4, $4, '{}', $5, CASE WHEN $6 THEN now() END)`,
      [orgId, randomUUID(), users[who], `${who}-${randomUUID()}@calendar.test`, over.status ?? 'active', over.synced ?? true],
    );
  const setUp = async (who: string) => {
    await saveHours(who);
    await connect(who);
  };
  const workDays = (): string[] => Array.from({ length: 14 }, (_, i) => vnDay(i + 1)).filter((d) => !isVietnamHoliday(d));
  const busy = (who: string, day: string, from: number, to: number) =>
    exec<{ id: string }>(who, 'kernel.calendar.event.add', { startsAt: vnInstant(day, from), endsAt: vnInstant(day, to), timeZone: 'Asia/Ho_Chi_Minh', title: 'Việc bận', kind: 'manual' });
  // Published minutes in which no item gives a day for a meeting.
  async function minutesWithoutDay(): Promise<string> {
    const id = await meeting('attendees');
    await item(id, 'Gửi báo giá cho khách', null, { when: '' });
    return id;
  }
  const auditRows = async (command: string): Promise<string[]> =>
    (await sqlAdmin<{ row: string }>(`SELECT row_to_json(a)::text AS row FROM ludy_kernel.audit_event a WHERE a.org_id = $1 AND a.command = $2`, [orgId, command])).rows.map((r) => r.row);

  it('offers up to three free days of the recorder\'s own calendar when no item gave a day, each at the start of its free slot, and writes nothing (#7679)', async () => {
    const id = await minutesWithoutDay();
    await setUp('rec');
    const days = workDays();
    const s = await status('rec', id);
    expect(s.candidates).toEqual([]);
    expect(s.suggestions).toEqual(days.slice(0, 3).map((day) => ({ day, startMinute: 540, added: false })));
    // The meeting's own length and the open items still come with it.
    expect(s).toMatchObject({ lengthMinutes: 60, agenda: ['Gửi báo giá cho khách'] });
    expect(await blocks('rec')).toEqual([]);
    // A busy morning moves the first day's slot to noon (the nearest free start to nine o'clock); a day busy all day is left out and the next one comes in.
    await busy('rec', days[0]!, 8 * 60, 12 * 60);
    await busy('rec', days[1]!, 0, 24 * 60);
    expect((await status('rec', id)).suggestions).toEqual([
      { day: days[0], startMinute: 12 * 60, added: false },
      { day: days[2], startMinute: 540, added: false },
      { day: days[3], startMinute: 540, added: false },
    ]);
  });

  it('leaves the card as it was with no saved working hours, with no free slot in the next two weeks, and with no published minutes (#7679)', async () => {
    const id = await minutesWithoutDay();
    // Nothing saved and nothing connected: no day is made up from the default hours.
    expect(await status('rec', id)).toMatchObject({ candidates: [], suggestions: [] });
    // Hours saved, but every day of the next fourteen is taken (one block from the start of tomorrow, thirteen days long).
    await setUp('rec');
    await busy('rec', vnDay(1), 0, 14 * 24 * 60);
    expect(await status('rec', id)).toMatchObject({ candidates: [], suggestions: [], agenda: [] });
    // Published minutes are needed too: with only a draft nothing is offered.
    const draftOnly = await meeting('attendees');
    await item(draftOnly, 'Gửi báo giá', null, { stage: 'draft' });
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = $1', [orgId]);
    expect(await status('rec', draftOnly)).toMatchObject({ candidates: [], suggestions: [] });
    expect((await status('rec', id)).suggestions).toHaveLength(3);
  });

  it('offers a day only from real data: saved hours AND an active connected calendar that was read, and neither alone is enough (#7679)', async () => {
    const id = await minutesWithoutDay();
    // Saved hours with no calendar: a "free" day would be a guess, so the card stays as it was; the click refuses such a day too.
    await saveHours('rec');
    expect(await status('rec', id)).toMatchObject({ candidates: [], suggestions: [] });
    const day = workDays()[0] as string;
    expect(await refuses(confirm('rec', id, day))).toBe('NEXT_MEETING_DATE_INVALID');
    // A calendar whose grant expired, or whose busy times were never read, is no data.
    await connect('rec', { status: 'expired' });
    await connect('rec', { synced: false });
    expect((await status('rec', id)).suggestions).toEqual([]);
    expect(await refuses(confirm('rec', id, day))).toBe('NEXT_MEETING_DATE_INVALID');
    // A connected calendar with no saved hours: the default hours are not used.
    await sqlAdmin('DELETE FROM ludy_kernel.availability_rule WHERE org_id = $1 AND user_id = $2', [orgId, users.rec]);
    await connect('rec');
    expect((await status('rec', id)).suggestions).toEqual([]);
    expect(await refuses(confirm('rec', id, day))).toBe('NEXT_MEETING_DATE_INVALID');
    expect(await blocks('rec')).toEqual([]);
    // Both: three days.
    await saveHours('rec');
    expect((await status('rec', id)).suggestions).toHaveLength(3);
  });

  it('offers only the days of the minutes when an item gave one, and no free day beside them (#7679)', async () => {
    const id = await meeting('attendees');
    const day = vnDay(7);
    await item(id, 'Họp lại với khách A', day);
    await setUp('rec');
    const s = await status('rec', id);
    expect(s.candidates.map((c) => c.day)).toEqual([day]);
    expect(s.suggestions).toEqual([]);
    // A free day that no item gave is refused at the click, whatever the calendar says.
    expect(await refuses(confirm('rec', id, workDays()[0] as string))).toBe('NEXT_MEETING_DATE_INVALID');
    expect(await blocks('rec')).toEqual([]);
  });

  it('reads the recorder\'s calendar and nobody else\'s: another member\'s hours and busy time change nothing, and a reader is offered nothing (#7679)', async () => {
    const id = await meeting('attendees', ['lan']);
    await item(id, 'Gửi báo giá cho khách', null, { when: '' });
    const days = workDays();
    // Lan, a reader, has hours of her own and a calendar blocked for the whole fortnight; the recorder has hours and one busy morning.
    await setUp('lan');
    await busy('lan', vnDay(1), 0, 14 * 24 * 60);
    await setUp('rec');
    await busy('rec', days[0]!, 8 * 60, 12 * 60);
    expect((await status('rec', id)).suggestions.map((d) => d.day)).toEqual(days.slice(0, 3));
    expect((await status('rec', id)).suggestions[0]).toMatchObject({ day: days[0], startMinute: 12 * 60 });
    // The reader is offered nothing, even though her own calendar is saved, and cannot add a block from a suggested day.
    expect(await status('lan', id)).toMatchObject({ candidates: [], suggestions: [] });
    expect(await refuses(confirm('lan', id, days[1] as string))).toBe('FORBIDDEN');
    // The other way round: the recorder has no saved hours and the reader has, so the recorder is offered nothing (the reader's hours are not borrowed).
    await sqlAdmin('DELETE FROM ludy_kernel.availability_rule WHERE org_id = $1 AND user_id = $2', [orgId, users.rec]);
    expect((await status('rec', id)).suggestions).toEqual([]);
    expect(await refuses(confirm('rec', id, days[1] as string))).toBe('NEXT_MEETING_DATE_INVALID');
    // And the connected calendar: the recorder has hours but no calendar of their own, the reader has one, and it is not borrowed either.
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND user_id = $2', [orgId, users.rec]);
    await saveHours('rec');
    expect((await status('rec', id)).suggestions).toEqual([]);
    expect((await blocks('lan')).filter((b) => b.title === 'Họp tiếp')).toEqual([]);
  });

  it('adds one block on a suggested day at the time the recorder chose, only when that time is clear, and a repeat adds none (#7679)', async () => {
    const id = await minutesWithoutDay();
    await setUp('rec');
    const [first, second] = workDays() as [string, string];
    await busy('rec', first, 10 * 60 + 15, 11 * 60);
    // 10:00 to 10:45 runs into the busy block: refused, and nothing is added.
    expect(await refuses(confirm('rec', id, first))).toBe('NEXT_MEETING_SLOT_BUSY');
    expect((await blocks('rec')).filter((b) => b.title === 'Họp tiếp')).toEqual([]);
    const before = new Set(await auditRows('meetings.next.confirm'));
    const added = await confirm('rec', id, first, { startMinute: 12 * 60 });
    expect(added).toMatchObject({ day: first, alreadyAdded: false, startsAt: vnInstant(first, 12 * 60), endsAt: vnInstant(first, 12 * 60 + 45) });
    const mine = (await blocks('rec')).filter((b) => b.title === 'Họp tiếp');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id: added.eventId, kind: 'manual', status: 'active' });
    // The audit row says the day came from the calendar, with ids only.
    const audits = (await auditRows('meetings.next.confirm')).filter((row) => !before.has(row));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatch(/"daySource":\s*"calendar"/u);
    expect(audits[0]).not.toContain('Gửi báo giá');
    // The same click again: the block is found, and the busy time it made is not held against it.
    expect(await confirm('rec', id, first, { startMinute: 12 * 60 })).toMatchObject({ eventId: added.eventId, alreadyAdded: true });
    expect((await blocks('rec')).filter((b) => b.title === 'Họp tiếp')).toHaveLength(1);
    // The card marks the day.
    expect((await status('rec', id)).suggestions.find((d) => d.day === first)).toMatchObject({ added: true });
    // Another day, at the time of its own free slot, is a second block.
    expect((await confirm('rec', id, second, { startMinute: 540 })).alreadyAdded).toBe(false);
    expect((await blocks('rec')).filter((b) => b.title === 'Họp tiếp')).toHaveLength(2);
  });

  it('refuses a day that is not free for the chosen length, today, a day past the fortnight and a date that does not exist, and leaves no block (#7679)', async () => {
    const id = await minutesWithoutDay();
    await setUp('rec');
    const days = workDays();
    // A day busy until 17:30 holds only a half hour: free for 30 minutes at 17:30, not for 45.
    await busy('rec', days[0]!, 8 * 60, 17 * 60 + 30);
    expect(await refuses(confirm('rec', id, days[0] as string, { startMinute: 17 * 60 + 30 }))).toBe('NEXT_MEETING_DATE_INVALID');
    expect((await confirm('rec', id, days[0] as string, { startMinute: 17 * 60 + 30, lengthMinutes: 30 })).alreadyAdded).toBe(false);
    // A day taken whole, today, a day past the fortnight, a day in the past, and dates that do not exist.
    await busy('rec', days[1]!, 0, 24 * 60);
    for (const typed of [days[1] as string, vnDay(0), vnDay(-1), vnDay(15), vnDay(40), '2026-02-30']) {
      expect(await refuses(confirm('rec', id, typed)), typed).toBe('NEXT_MEETING_DATE_INVALID');
    }
    expect((await blocks('rec')).filter((b) => b.title === 'Họp tiếp')).toHaveLength(1);
    // A published minute is needed here too.
    await sqlAdmin(`UPDATE ludy_meetings.action_item SET stage = 'draft' WHERE org_id = $1 AND meeting_id = $2`, [orgId, id]);
    expect(await refuses(confirm('rec', id, days[2] as string))).toBe('NEXT_MEETING_NO_MINUTES');
  });

  it('returns MEETING_NOT_FOUND (404) when a meeting is deleted or its text retention expires against ctx.now while waiting on lockMeeting (#10319)', async () => {
    // (a) Meeting deleted while confirm waits on the meeting row lock.
    const deletedId = await meeting('attendees');
    const day = vnDay(7);
    await item(deletedId, 'Họp lại với khách A', day);
    const deleteHolder = new pg.Client({ connectionString: adminUrl });
    await deleteHolder.connect();
    try {
      await deleteHolder.query('BEGIN');
      await deleteHolder.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, deletedId]);
      let answered = false;
      const click = confirm('rec', deletedId, day).then(
        (done) => {
          answered = true;
          return done;
        },
        (error: unknown) => {
          answered = true;
          throw error;
        },
      );
      await waitForLockWaiters(1);
      expect(answered).toBe(false);
      await deleteHolder.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, deletedId]);
      await deleteHolder.query('COMMIT');
      expect(await refusesDetail(click)).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
    } finally {
      await deleteHolder.query('ROLLBACK').catch(() => undefined);
      await deleteHolder.end();
    }
    expect(await blocks('rec')).toEqual([]);

    // (b) Text retention expires at the Vietnam day boundary of ctx.now while confirm waits on lockMeeting.
    const expiredId = await meeting('attendees');
    await item(expiredId, 'Họp lại ngày mai', '2026-12-10');
    await sqlAdmin("UPDATE ludy_meetings.meeting SET text_retention_date = '2026-12-10' WHERE org_id = $1 AND id = $2", [orgId, expiredId]);
    vi.useFakeTimers({ toFake: ['Date'] });
    // 17:30 UTC on 8 Dec is 00:30 on 9 Dec in Vietnam, so text_retention_date = 2026-12-09 is <= vnDay(ctx.now).
    vi.setSystemTime(new Date('2026-12-08T17:30:00Z'));
    const retentionHolder = new pg.Client({ connectionString: adminUrl });
    await retentionHolder.connect();
    try {
      await retentionHolder.query('BEGIN');
      await retentionHolder.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, expiredId]);
      let answered = false;
      const click = confirm('rec', expiredId, '2026-12-10').then(
        (done) => {
          answered = true;
          return done;
        },
        (error: unknown) => {
          answered = true;
          throw error;
        },
      );
      await waitForLockWaiters(1);
      expect(answered).toBe(false);
      await retentionHolder.query("UPDATE ludy_meetings.meeting SET text_retention_date = '2026-12-09' WHERE org_id = $1 AND id = $2", [orgId, expiredId]);
      await retentionHolder.query('COMMIT');
      expect(await refusesDetail(click)).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
    } finally {
      await retentionHolder.query('ROLLBACK').catch(() => undefined);
      await retentionHolder.end();
      vi.useRealTimers();
    }
    expect(await blocks('rec')).toEqual([]);
  });

  it('excludes dismissed published action items from candidates and confirm while keeping accepted items whose linked task is done (#10319)', async () => {
    const id = await meeting('attendees');
    const dDismissed = vnDay(6);
    const dAccepted = vnDay(8);
    await item(id, 'Họp lại bị bỏ qua', dDismissed, { status: 'dismissed' });
    const doneTaskId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, 'Việc đã xong', 'human', 'system', 'done')`,
      [orgId, doneTaskId],
    );
    await item(id, 'Họp lại đã chốt xong việc', dAccepted, { status: 'accepted', taskId: doneTaskId });

    const s = await status('rec', id);
    expect(s.candidates).toEqual([{ day: dAccepted, itemTitle: 'Họp lại đã chốt xong việc', added: false }]);
    expect(s.agenda).toEqual([]);
    expect(await refusesDetail(confirm('rec', id, dDismissed))).toEqual({ code: 'NEXT_MEETING_DATE_INVALID', status: 422 });
    const confirmed = await confirm('rec', id, dAccepted);
    expect(confirmed.alreadyAdded).toBe(false);

    // A meeting whose only published items are dismissed offers no calendar suggestions and fails confirm with NEXT_MEETING_NO_MINUTES.
    await setUp('rec');
    const dismissedOnly = await meeting('attendees');
    await item(dismissedOnly, 'Họp lại duy nhất bị bỏ qua', vnDay(9), { status: 'dismissed' });
    expect(await status('rec', dismissedOnly)).toMatchObject({ candidates: [], suggestions: [], agenda: [] });
    expect(await refusesDetail(confirm('rec', dismissedOnly, workDays()[0] as string))).toEqual({ code: 'NEXT_MEETING_NO_MINUTES', status: 409 });
  });

  it('rejects calendar free-day confirms outside saved working hours or crossing midnight with 422 while keeping 409 for busy overlaps (#10319)', async () => {
    const id = await minutesWithoutDay();
    await setUp('rec');
    const [first, second] = workDays() as [string, string];

    // Before 08:00, at 18:00, and 17:30+45m ending past 18:00 are all outside 08:00-18:00 working hours.
    expect(await refusesDetail(confirm('rec', id, first, { startMinute: 7 * 60, lengthMinutes: 45 }))).toEqual({ code: 'NEXT_MEETING_DATE_INVALID', status: 422 });
    expect(await refusesDetail(confirm('rec', id, first, { startMinute: 18 * 60, lengthMinutes: 45 }))).toEqual({ code: 'NEXT_MEETING_DATE_INVALID', status: 422 });
    expect(await refusesDetail(confirm('rec', id, first, { startMinute: 17 * 60 + 30, lengthMinutes: 45 }))).toEqual({ code: 'NEXT_MEETING_DATE_INVALID', status: 422 });

    // Busy event overlap inside working hours still returns NEXT_MEETING_SLOT_BUSY (409).
    await busy('rec', second, 10 * 60 + 15, 11 * 60);
    expect(await refusesDetail(confirm('rec', id, second, { startMinute: 10 * 60, lengthMinutes: 45 }))).toEqual({ code: 'NEXT_MEETING_SLOT_BUSY', status: 409 });

    // Even when working hours run until midnight (24:00), a meeting crossing midnight (23:30 + 60m) is rejected with 422.
    await exec('rec', 'kernel.calendar.hours.save', {
      timeZone: 'Asia/Ho_Chi_Minh',
      windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 8 * 60, end: 24 * 60 })),
    });
    expect(await refusesDetail(confirm('rec', id, first, { startMinute: 23 * 60 + 30, lengthMinutes: 60 }))).toEqual({ code: 'NEXT_MEETING_DATE_INVALID', status: 422 });

    // A clear slot inside saved working hours succeeds.
    expect((await confirm('rec', id, first, { startMinute: 12 * 60, lengthMinutes: 45 })).alreadyAdded).toBe(false);
    expect((await blocks('rec')).filter((b) => b.title === 'Họp tiếp')).toHaveLength(1);
  });

  it('batches added-day lookups across candidate and suggestion days and scopes calendar_event by e.user_id (#10319)', async () => {
    const id = await meeting('attendees');
    const d1 = vnDay(3);
    const d2 = vnDay(7);
    const d3 = vnDay(14);
    await item(id, 'Họp lần 1', d1);
    await item(id, 'Họp lần 2', d2);
    await item(id, 'Họp lần 3', d3);
    await confirm('rec', id, d1);
    await confirm('rec', id, d3);

    // Seed a cross-user event on d2 linked via admin SQL to verify defense-in-depth e.user_id = userId filtering, plus an intermediate block on vnDay(5) outside the candidate set.
    const otherEventId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, title, kind, status, created_by)
       VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, 'Asia/Ho_Chi_Minh', 'Họp tiếp', 'manual', 'active', $3)`,
      [orgId, otherEventId, users.other, vnInstant(d2, 10 * 60), vnInstant(d2, 10 * 60 + 45)],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.next_meeting_block (org_id, id, meeting_id, calendar_event_id, user_id, language)
       VALUES ($1, $2, $3, $4, $5, 'vi')`,
      [orgId, randomUUID(), id, otherEventId, users.rec],
    );
    const midEventId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, title, kind, status, created_by)
       VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, 'Asia/Ho_Chi_Minh', 'Họp tiếp', 'manual', 'active', $3)`,
      [orgId, midEventId, users.rec, vnInstant(vnDay(5), 10 * 60), vnInstant(vnDay(5), 10 * 60 + 45)],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.next_meeting_block (org_id, id, meeting_id, calendar_event_id, user_id, language)
       VALUES ($1, $2, $3, $4, $5, 'vi')`,
      [orgId, randomUUID(), id, midEventId, users.rec],
    );

    expect((await status('rec', id)).candidates).toEqual([
      { day: d1, itemTitle: 'Họp lần 1', added: true },
      { day: d2, itemTitle: 'Họp lần 2', added: false },
      { day: d3, itemTitle: 'Họp lần 3', added: true },
    ]);

    // Batched added flags on calendar free-day suggestions as well.
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = $1', [orgId]);
    const freeId = await minutesWithoutDay();
    await setUp('rec');
    const [s1, s2, s3] = workDays() as [string, string, string];
    await confirm('rec', freeId, s1, { startMinute: 12 * 60, lengthMinutes: 45 });
    await confirm('rec', freeId, s3, { startMinute: 12 * 60, lengthMinutes: 45 });
    expect((await status('rec', freeId)).suggestions).toEqual([
      { day: s1, startMinute: 540, added: true },
      { day: s2, startMinute: 540, added: false },
      { day: s3, startMinute: 540, added: true },
    ]);
  });

  it('serializes concurrent free-slot confirms across two meetings by the same recorder without double-booking (#10319)', async () => {
    const m1 = await minutesWithoutDay();
    const m2 = await minutesWithoutDay();
    await setUp('rec');
    const [day1, day2] = workDays() as [string, string];

    // (a) Verify confirm waits on the per-(orgId, userId) advisory lock and re-reads busy time committed by the lock holder.
    const lockKey = `meetings.next.confirm:${orgId.toLowerCase()}:${(users.rec as string).toLowerCase()}`;
    const lockHolder = new pg.Client({ connectionString: adminUrl });
    await lockHolder.connect();
    try {
      await lockHolder.query('BEGIN');
      await lockHolder.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [lockKey]);
      let answered = false;
      const blocked = confirm('rec', m1, day1, { startMinute: 10 * 60, lengthMinutes: 60 }).then(
        (done) => {
          answered = true;
          return done;
        },
        (error: unknown) => {
          answered = true;
          throw error;
        },
      );
      await waitForLockWaiters(1);
      expect(answered).toBe(false);
      await lockHolder.query(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, title, kind, status, created_by)
         VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, 'Asia/Ho_Chi_Minh', 'Họp tiếp', 'manual', 'active', $3)`,
        [orgId, randomUUID(), users.rec, vnInstant(day1, 10 * 60), vnInstant(day1, 11 * 60)],
      );
      await lockHolder.query('COMMIT');
      expect(await refusesDetail(blocked)).toEqual({ code: 'NEXT_MEETING_SLOT_BUSY', status: 409 });
    } finally {
      await lockHolder.query('ROLLBACK').catch(() => undefined);
      await lockHolder.end();
    }

    // (b) Two concurrent confirms on distinct meetings for the exact same free slot serialize so only one block is created.
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = $1', [orgId]);
    const h1 = new pg.Client({ connectionString: adminUrl });
    const h2 = new pg.Client({ connectionString: adminUrl });
    await Promise.all([h1.connect(), h2.connect()]);
    try {
      await Promise.all([h1.query('BEGIN'), h2.query('BEGIN')]);
      await Promise.all([
        h1.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, m1]),
        h2.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, m2]),
      ]);
      const c1 = confirm('rec', m1, day2, { startMinute: 10 * 60, lengthMinutes: 60 });
      const c2 = confirm('rec', m2, day2, { startMinute: 10 * 60, lengthMinutes: 60 });
      await waitForLockWaiters(2);
      await Promise.all([h1.query('COMMIT'), h2.query('COMMIT')]);
      const settled = await Promise.allSettled([c1, c2]);
      const fulfilled = settled.filter((r): r is PromiseFulfilledResult<NextMeetingConfirmed> => r.status === 'fulfilled');
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(fulfilled[0]!.value.alreadyAdded).toBe(false);
      expect(rejected).toHaveLength(1);
      expect((rejected[0]!.reason as { code?: string; status?: number })).toMatchObject({ code: 'NEXT_MEETING_SLOT_BUSY', status: 409 });
    } finally {
      await Promise.all([
        h1.query('ROLLBACK').catch(() => undefined).finally(() => h1.end()),
        h2.query('ROLLBACK').catch(() => undefined).finally(() => h2.end()),
      ]);
    }
    expect((await blocks('rec')).filter((b) => b.title === 'Họp tiếp')).toHaveLength(1);
  });
});
