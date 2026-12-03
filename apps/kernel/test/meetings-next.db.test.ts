// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting proposed from the published minutes (Meetings #6186) on a real database: the recorder is offered the days that published action items give for a meeting (never a day typed or made up, never a
// draft's, never a word with no day), the default time and length are the meeting's own, the title never carries a private meeting's title, and the one click adds exactly one block to the recorder's own calendar.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { NextMeetingConfirmed, NextMeetingStatus } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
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
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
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

  // A meeting recorded by `rec`, started 09:00 in Vietnam three days ago and an hour long, readable by `readers`.
  const startedAt = vnInstant(vnDay(-3), 9 * 60);
  async function meeting(visibility: 'attendees' | 'org', readers: string[] = [], title = 'Họp giao ban riêng tư'): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $5, 'vi', $4::timestamptz, $4::timestamptz + interval '1 hour', 3600, $3, $6, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [orgId, id, users.rec, startedAt, title, visibility],
    );
    for (const who of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    return id;
  }
  // An action item with the day its words gave (or none), published or still a draft.
  async function item(meetingId: string, title: string, whenDate: string | null, over: { stage?: 'draft' | 'published'; when?: string } = {}): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, when_parsed, stage, status, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, 'Lan', $5, $6::date, $7, 'suggested', false, 10)`,
      [orgId, id, meetingId, title, over.when ?? 'tuần sau', whenDate, over.stage ?? 'published'],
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(appPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of ['owner', 'rec', 'lan', 'other']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'next', subject: key, email: `${key}@next.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Họp Tiếp')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.rec, users.lan, users.other]);
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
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
});
