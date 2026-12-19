// SPDX-License-Identifier: AGPL-3.0-only
// Keyword trackers (#4818) on a real database: an owner or admin keeps up to 20 words, every member reads the list, nobody else writes it; a meeting says how often each word came up and at which
// seconds, counted by code from the lines the caller reads (a reader the published lines, the recorder the draft); a week lists the hits across the meetings the caller reads, never those they cannot;
// a member who cannot read a meeting finds no meeting; and the audit rows hold ids and counts, never a word.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { TRACKER_TERMS_MAX, type TrackerDone, type TrackerHits, type TrackerTerms, type TrackerWeek } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Keyword trackers (#4818)', () => {
  const dbName = `ludy_test_tracker_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const NAMES: Record<string, string> = { owner: 'Chủ Công Ty', adm: 'Quản Trị Viên', rec: 'Phạm Quang Minh', lan: 'Trần Thị Lan', nam: 'Nguyễn Văn Nam', other: 'Bạn Không Đọc' };
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const run = <T>(command: string, who: string, input: unknown) => runtime.execute<T>(command, input, { actor: asUser(who), orgId });
  const ask = <T>(query: string, who: string, input: unknown) => runtime.query<T>(query, input, { actor: asUser(who), orgId });
  const add = (who: string, term: string) => run<TrackerDone>('meetings.tracker.add', who, { term });
  const remove = (who: string, termId: string) => run<TrackerDone>('meetings.tracker.remove', who, { termId });
  // The list is ordered by the database's collation, which the test does not depend on.
  const terms = (who: string) => ask<TrackerTerms>('meetings.tracker.list', who, {}).then((r) => r.terms.map((t) => t.term).sort());
  const hits = (who: string, meetingId: string) => ask<TrackerHits>('meetings.tracker.hits', who, { meetingId });
  const week = (who: string, weeksBack = 0) => ask<TrackerWeek>('meetings.tracker.week', who, { weeksBack });
  // Start from an empty list in every test.
  const clearTerms = () => sqlAdmin('DELETE FROM ludy_meetings.tracker_term WHERE org_id = $1', [orgId]);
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

  // A meeting recorded by `rec` and read by `lan` and `nam` (held on Wednesday 25 November 2026, Vietnam time, unless a start is given).
  async function meeting(
    title: string,
    readers: string[] = ['lan', 'nam'],
    startedSql = "'2026-11-25T03:00:00Z'",
    endedSql = "'2026-11-25T04:00:00Z'",
    opts: { id?: string; createdSql?: string; recorder?: string } = {},
  ): Promise<string> {
    const id = opts.id ?? randomUUID();
    const createdSql = opts.createdSql ?? 'now()';
    const recorderId = users[opts.recorder ?? 'rec'];
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, created_at)
       VALUES ($1, $2, $4, 'vi', ${startedSql}, ${endedSql}, 3600, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date - 1, current_date + 365, ${createdSql})`,
      [orgId, id, recorderId, title],
    );
    for (const reader of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[reader]]);
    return id;
  }
  const say = (meetingId: string, seconds: number, text: string, stage: 'draft' | 'published' = 'draft') =>
    sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3::numeric, $3::numeric + 5, 'Người nói 1', $4, $5::text)`, [orgId, meetingId, seconds, text, stage]);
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
    for (const key of Object.keys(NAMES)) users[key] = await upsertIdentity(db, { issuer: 'trk', subject: key, email: `${key}@trk.test`, name: NAMES[key] as string });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Từ Khóa')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'admin')`, [orgId, users.rec, users.lan, users.nam, users.other, users.adm]);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('an owner or admin keeps the words, every member reads them, nobody else writes; a word is one row whatever its case', async () => {
    await clearTerms();
    const giaTerm = await add('owner', 'giá');
    await add('adm', 'Đối thủ Đại Việt');
    await expect(add('rec', 'hợp đồng')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(add('owner', 'GIÁ')).rejects.toMatchObject({ code: 'TRACKER_TERM_TAKEN' });
    // A term is judged by the glossary's rules: an address, a run of digits and a word with no letter are refused.
    for (const bad of ['gui@example.com', 'www.doithu.vn', '0912345678', '!!!']) await expect(add('owner', bad), bad).rejects.toThrow();
    for (const who of ['owner', 'adm', 'rec', 'lan', 'other']) expect(await terms(who), who).toEqual(['giá', 'Đối thủ Đại Việt'].sort());
    await expect(remove('lan', giaTerm.termId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await remove('adm', giaTerm.termId)).toEqual({ termId: giaTerm.termId });
    expect(await terms('lan')).toEqual(['Đối thủ Đại Việt']);
    await expect(remove('owner', giaTerm.termId)).rejects.toMatchObject({ code: 'TRACKER_TERM_NOT_FOUND' });
  });

  it('keeps at most 20 words an org, and the limit does not hold up a remove', async () => {
    await clearTerms();
    for (let i = 0; i < TRACKER_TERMS_MAX; i++) await add('owner', `từ khóa số ${String.fromCharCode(97 + i)}`);
    await expect(add('owner', 'từ khóa thứ hai mươi mốt')).rejects.toMatchObject({ code: 'TRACKER_MAX' });
    const first = (await ask<TrackerTerms>('meetings.tracker.list', 'owner', {})).terms[0];
    await remove('owner', first?.id as string);
    expect((await add('owner', 'từ khóa thứ hai mươi mốt')).termId).toBeTruthy();
  }, 120_000);

  it('counts a word in a meeting and lists the seconds of the lines, from the lines the caller reads', async () => {
    await clearTerms();
    await add('owner', 'giá');
    await add('owner', 'hợp đồng');
    await add('owner', 'Đại Việt');
    const id = await meeting('Họp bán hàng');
    await say(id, 5, 'Chào mọi người', 'published');
    await say(id, 12.4, 'Giá bên Đại Việt thấp hơn, giá của mình cao', 'published');
    await say(id, 12.9, 'Giảm giá được không', 'published');
    await say(id, 40, 'Ký hợp đồng trước thứ Sáu, hợp đồng mẫu gửi sau', 'published');
    await say(id, 90, 'Chỉ nhắc đến giám đốc', 'published');
    const seen = await hits('lan', id);
    expect(seen.tracked).toBe(3);
    expect(seen.hits.map((h) => [h.term, h.count, h.seconds, h.more]).sort()).toEqual(
      [
        ['giá', 3, [12], false],
        ['hợp đồng', 2, [40], false],
        ['Đại Việt', 1, [12], false],
      ].sort(),
    );
    // A word nobody said is not listed, and a meeting with no tracked word at all answers with none.
    await clearTerms();
    expect(await hits('lan', id)).toEqual({ meetingId: id, tracked: 0, hits: [] });
  });

  it('a reader counts the published lines, the recorder the draft they are working on', async () => {
    await clearTerms();
    await add('owner', 'giá');
    const id = await meeting('Họp có bản nháp');
    await say(id, 10, 'Giá đã đăng', 'published');
    await say(id, 20, 'Giá nháp một, giá nháp hai', 'draft');
    expect((await hits('lan', id)).hits.map((h) => [h.count, h.seconds])).toEqual([[1, [10]]]);
    expect((await hits('rec', id)).hits.map((h) => [h.count, h.seconds])).toEqual([[2, [20]]]);
  });

  it('lists at most 20 seconds a word and says when there were more', async () => {
    await clearTerms();
    await add('owner', 'giá');
    const id = await meeting('Họp nói giá mãi');
    for (let s = 0; s < 25; s++) await say(id, s * 10, `Giá lần ${s}`, 'published');
    const [hit] = (await hits('lan', id)).hits;
    expect(hit).toMatchObject({ count: 25, more: true });
    expect(hit?.seconds).toHaveLength(20);
    expect(hit?.seconds[0]).toBe(0);
  });

  it('a member who cannot read the meeting finds no meeting, and an owner has no extra right to it', async () => {
    await clearTerms();
    await add('owner', 'giá');
    const id = await meeting('Họp riêng của nhóm');
    await say(id, 10, 'Giá rất riêng', 'published');
    for (const who of ['other', 'owner', 'adm']) await expect(hits(who, id), who).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
  });

  it('a week counts the meetings the caller reads and lists the busiest first, never one they cannot read', async () => {
    await clearTerms();
    // The meetings of the earlier tests may fall in this week too: start from none.
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await add('owner', 'giá');
    await add('owner', 'hợp đồng');
    const now = ["now() - interval '1 minute'", 'now()'] as const;
    const a = await meeting('Họp A', ['lan'], ...now);
    const b = await meeting('Họp B', ['lan'], ...now);
    const hidden = await meeting('Họp riêng', ['nam'], ...now);
    for (const [id, text] of [[a, 'Giá, giá và giá'], [b, 'Giá một lần, hợp đồng một lần'], [hidden, 'Giá giá giá giá giá giá riêng tư']] as const) await say(id, 10, text, 'published');
    const seen = await week('lan');
    expect(seen).toMatchObject({ tracked: 2, meetings: 2, cut: false });
    expect(seen.terms.map((t) => [t.term, t.count, t.meetings.map((m) => [m.title, m.count]), t.moreMeetings])).toEqual([
      ['giá', 4, [['Họp A', 3], ['Họp B', 1]], 0],
      ['hợp đồng', 1, [['Họp B', 1]], 0],
    ]);
    // The reader of the other meeting counts that one and not the first two.
    expect((await week('nam')).terms.map((t) => [t.term, t.count])).toEqual([['giá', 6]]);
    // An owner who reads none of them counts none (no extra right), and a week with no meeting is empty.
    expect(await week('owner')).toMatchObject({ meetings: 0, terms: [] });
    expect(await week('lan', 5)).toMatchObject({ meetings: 0, terms: [] });
  });

  // #7530: the lines a viewer may read end with the text period: a meeting past it is gone to everyone though the nightly purge may not have run yet.
  it('finds no meeting whose text period has ended, for a reader and for the recorder', async () => {
    await clearTerms();
    await add('owner', 'giá');
    const id = await meeting('Họp hết hạn chữ');
    await say(id, 10, 'Giá đã quá hạn lưu', 'published');
    expect((await hits('lan', id)).hits.map((h) => [h.term, h.count])).toEqual([['giá', 1]]);
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = (timezone('Asia/Ho_Chi_Minh', now() - interval '1 day'))::date WHERE org_id = $1 AND id = $2`, [orgId, id]);
    for (const who of ['lan', 'rec']) await expect(hits(who, id), who).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
  });

  it('a week leaves out a meeting whose text period has ended, and counts none of its words', async () => {
    await clearTerms();
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await add('owner', 'giá');
    const now = ["now() - interval '1 minute'", 'now()'] as const;
    const live = await meeting('Họp còn hạn', ['lan'], ...now);
    const gone = await meeting('Họp hết hạn', ['lan'], ...now);
    await say(live, 10, 'Giá còn hạn', 'published');
    await say(gone, 10, 'Giá giá giá hết hạn', 'published');
    const before = await week('lan');
    expect(before.terms.map((t) => [t.term, t.count])).toEqual([['giá', 4]]);
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = (timezone('Asia/Ho_Chi_Minh', now() - interval '1 day'))::date WHERE org_id = $1 AND id = $2`, [orgId, gone]);
    const after = await week('lan');
    expect(after).toMatchObject({ meetings: 1 });
    expect(after.terms.map((t) => [t.term, t.count, t.meetings.map((m) => [m.title, m.count])])).toEqual([['giá', 1, [['Họp còn hạn', 1]]]]);
  });

  it('a week includes meetings with null started_at using created_at inside the window and keeps caller RLS', async () => {
    await clearTerms();
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await add('owner', 'giá');
    const thisWeekStart = (await week('lan', 0)).weekStart;
    const prevWeekStart = (await week('lan', 1)).weekStart;
    const nullAtWeekStart = await meeting('Họp không có giờ bắt đầu', ['lan'], 'NULL', 'NULL', { createdSql: `'${thisWeekStart}T00:00:00+07:00'::timestamptz` });
    const nullJustBeforeWeek = await meeting('Họp cuối tuần trước không giờ bắt đầu', ['lan'], 'NULL', 'NULL', {
      createdSql: `'${thisWeekStart}T00:00:00+07:00'::timestamptz - interval '1 second'`,
    });
    const startedOldCreatedNow = await meeting('Họp nhập từ tuần trước', ['lan'], `'${prevWeekStart}T04:00:00+07:00'::timestamptz`, `'${prevWeekStart}T05:00:00+07:00'::timestamptz`, {
      createdSql: `'${thisWeekStart}T04:00:00+07:00'::timestamptz`,
    });
    const nullHidden = await meeting('Họp riêng không giờ bắt đầu', ['nam'], 'NULL', 'NULL', { createdSql: `'${thisWeekStart}T03:30:00+07:00'::timestamptz` });
    await say(nullAtWeekStart, 10, 'Giá chưa bấm giờ', 'published');
    await say(nullJustBeforeWeek, 10, 'Giá sát nửa đêm tuần trước', 'published');
    await say(startedOldCreatedNow, 10, 'Giá nhập muộn', 'published');
    await say(nullHidden, 10, 'Giá riêng tư', 'published');

    const current = await week('lan', 0);
    expect(current).toMatchObject({ meetings: 1, cut: false });
    expect(current.terms.map((t) => [t.term, t.count, t.meetings.map((m) => [m.title, m.count])])).toEqual([
      ['giá', 1, [['Họp không có giờ bắt đầu', 1]]],
    ]);
    const previous = await week('lan', 1);
    expect(previous).toMatchObject({ meetings: 2, cut: false });
    expect(previous.terms.map((t) => [t.term, t.count])).toEqual([['giá', 2]]);
    // Caller RLS still hides unread null-started meetings from other members and owners.
    expect(await week('other', 0)).toMatchObject({ meetings: 0, terms: [] });
    expect(await week('owner', 0)).toMatchObject({ meetings: 0, terms: [] });
  });

  it('a week counts only the active stage per meeting across mixed recorder and reader roles without double-counting', async () => {
    await clearTerms();
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await add('owner', 'giá');
    await add('owner', 'hợp đồng');
    await add('owner', 'đối thủ');
    const thisWeekStart = (await week('lan', 0)).weekStart;
    const recDual = await meeting('Họp rec ghi hai bản', ['lan'], `'${thisWeekStart}T02:00:00+07:00'::timestamptz`, `'${thisWeekStart}T03:00:00+07:00'::timestamptz`);
    const lanDual = await meeting('Họp lan ghi hai bản', ['rec'], `'${thisWeekStart}T03:00:00+07:00'::timestamptz`, `'${thisWeekStart}T04:00:00+07:00'::timestamptz`, { recorder: 'lan' });
    const pubOnly = await meeting('Họp chỉ có bản đã đăng', ['lan'], `'${thisWeekStart}T04:00:00+07:00'::timestamptz`, `'${thisWeekStart}T05:00:00+07:00'::timestamptz`);
    await say(recDual, 10, 'Giá cũ một, giá cũ hai', 'published');
    await say(recDual, 20, 'Hợp đồng trong bản nháp', 'draft');
    await say(lanDual, 10, 'Giá lan đăng', 'published');
    await say(lanDual, 20, 'Đối thủ trong nháp lan', 'draft');
    await say(pubOnly, 10, 'Giá đã đăng', 'published');

    // rec records recDual (counts draft) and pubOnly (no draft -> published), and reads lanDual (counts published only).
    const recWeek = await week('rec', 0);
    expect(recWeek).toMatchObject({ meetings: 3, cut: false });
    expect(recWeek.terms.map((t) => [t.term, t.count, t.meetings.map((m) => [m.title, m.count]).sort()])).toEqual([
      ['giá', 2, [['Họp chỉ có bản đã đăng', 1], ['Họp lan ghi hai bản', 1]].sort()],
      ['hợp đồng', 1, [['Họp rec ghi hai bản', 1]]],
    ]);
    // lan records lanDual (counts draft), and reads recDual + pubOnly (counts published only).
    const lanWeek = await week('lan', 0);
    expect(lanWeek).toMatchObject({ meetings: 3, cut: false });
    expect(lanWeek.terms.map((t) => [t.term, t.count, t.meetings.map((m) => [m.title, m.count])])).toEqual([
      ['giá', 3, [['Họp rec ghi hai bản', 2], ['Họp chỉ có bản đã đăng', 1]]],
      ['đối thủ', 1, [['Họp lan ghi hai bản', 1]]],
    ]);
  });

  it('trackerHits selects the active stage before applying the 20,000-line SQL cap', async () => {
    await clearTerms();
    await add('owner', 'giá');
    await add('owner', 'hợp đồng');
    const id = await meeting('Họp dài hai bản', ['lan']);
    try {
      // 20,000 published lines before the draft lines: applying LIMIT before stage selection would hide every draft line and fall back to published.
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         SELECT $1::uuid, $2::uuid, g::numeric, g::numeric + 1, 'Người nói 1', CASE WHEN g IN (0, 19999) THEN 'Giá cũ' ELSE '.' END, 'published'
         FROM generate_series(0, 19999) g`,
        [orgId, id],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         SELECT $1::uuid, $2::uuid, (25000 + g)::numeric, (25001 + g)::numeric, 'Người nói 1', 'Hợp đồng bản nháp', 'draft'
         FROM generate_series(0, 2) g`,
        [orgId, id],
      );
      expect((await hits('rec', id)).hits.map((h) => [h.term, h.count, h.seconds, h.more])).toEqual([
        ['hợp đồng', 3, [25000, 25001, 25002], false],
      ]);
      expect((await hits('lan', id)).hits.map((h) => [h.term, h.count, h.seconds, h.more])).toEqual([
        ['giá', 2, [0, 19999], false],
      ]);
    } finally {
      await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, id]);
    }
  }, 120_000);

  it('trackerWeek applies active-stage selection before the 60,000-line cap, orders by meeting chronology, and never falls back to stale published lines', async () => {
    await clearTerms();
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await add('owner', 'giá');
    await add('owner', 'hợp đồng');
    await add('owner', 'đối thủ');
    const thisWeekStart = (await week('lan', 0)).weekStart;
    // Deliberately invert UUID order relative to meeting chronology so UUID ordering would read the latest meeting first.
    const firstId = 'ffffffff-0000-4000-8000-000000000001';
    const secondId = '88888888-0000-4000-8000-000000000002';
    const thirdId = '00000000-0000-4000-8000-000000000003';
    try {
      await meeting('Họp đầu', ['lan'], `'${thisWeekStart}T02:00:00+07:00'::timestamptz`, `'${thisWeekStart}T03:00:00+07:00'::timestamptz`, { id: firstId });
      await meeting('Họp giữa', ['lan'], 'NULL', 'NULL', { id: secondId, createdSql: `'${thisWeekStart}T03:00:00+07:00'::timestamptz` });
      await meeting('Họp cuối', ['lan'], `'${thisWeekStart}T04:00:00+07:00'::timestamptz`, `'${thisWeekStart}T05:00:00+07:00'::timestamptz`, { id: thirdId });

      // First meeting: 35,000 published rows + 35,000 draft rows (active stage for rec is 35,000 draft rows only).
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         SELECT $1::uuid, $2::uuid, g::numeric, g::numeric + 1, 'Người nói 1', CASE WHEN g < 3 THEN 'Giá cũ' ELSE '.' END, 'published'
         FROM generate_series(0, 34999) g`,
        [orgId, firstId],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         SELECT $1::uuid, $2::uuid, g::numeric, g::numeric + 1, 'Người nói 1', CASE WHEN g = 34999 THEN 'Hợp đồng đầu' ELSE '.' END, 'draft'
         FROM generate_series(0, 34999) g`,
        [orgId, firstId],
      );
      // Middle meeting (started_at IS NULL, ordered by created_at): 24,998 published rows (cumulative 59,998 active rows).
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         SELECT $1::uuid, $2::uuid, g::numeric, g::numeric + 1, 'Người nói 1', CASE WHEN g = 24997 THEN 'Hợp đồng giữa' ELSE '.' END, 'published'
         FROM generate_series(0, 24997) g`,
        [orgId, secondId],
      );
      // Last meeting (lowest UUID): 5 earlier-timestamp published rows with 'giá' + 5 draft rows with 'đối thủ' straddling the 60,000-line cap.
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         SELECT $1::uuid, $2::uuid, g::numeric, g::numeric + 1, 'Người nói 1', 'Giá cũ cuối', 'published'
         FROM generate_series(0, 4) g`,
        [orgId, thirdId],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         SELECT $1::uuid, $2::uuid, (100 + g)::numeric, (101 + g)::numeric, 'Người nói 1', 'Đối thủ nháp', 'draft'
         FROM generate_series(0, 4) g`,
        [orgId, thirdId],
      );

      const recStraddle = await week('rec', 0);
      expect(recStraddle).toMatchObject({ meetings: 3, cut: true });
      expect(recStraddle.terms.map((t) => [t.term, t.count, t.meetings.map((m) => [m.title, m.count])])).toEqual([
        ['hợp đồng', 2, [['Họp giữa', 1], ['Họp đầu', 1]]],
        ['đối thủ', 2, [['Họp cuối', 2]]],
      ]);

      // Reader sees published lines only in exact chronological order, trimmed on the last meeting.
      const lanStraddle = await week('lan', 0);
      expect(lanStraddle).toMatchObject({ meetings: 3, cut: true });
      expect(lanStraddle.terms.map((t) => [t.term, t.count, t.meetings.map((m) => [m.title, m.count])])).toEqual([
        ['giá', 5, [['Họp đầu', 3], ['Họp cuối', 2]]],
        ['hợp đồng', 1, [['Họp giữa', 1]]],
      ]);

      // Push all of thirdId's draft rows strictly past row 60,000: rec still never falls back to thirdId's stale published rows.
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         SELECT $1::uuid, $2::uuid, (25000 + g)::numeric, (25001 + g)::numeric, 'Người nói 1', '.', 'published'
         FROM generate_series(0, 1) g`,
        [orgId, secondId],
      );
      const recPastCap = await week('rec', 0);
      expect(recPastCap).toMatchObject({ meetings: 3, cut: true });
      expect(recPastCap.terms.map((t) => [t.term, t.count, t.meetings.map((m) => [m.title, m.count])])).toEqual([
        ['hợp đồng', 2, [['Họp giữa', 1], ['Họp đầu', 1]]],
      ]);
    } finally {
      await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    }
  }, 120_000);

  it('the audit rows hold ids and counts, never a word or a line', async () => {
    await clearTerms();
    const made = await add('owner', 'từ khóa kiểm toán riêng');
    const id = await meeting('Họp kiểm toán từ khóa');
    await say(id, 10, 'Nói từ khóa kiểm toán riêng trong họp', 'published');
    await hits('lan', id);
    await week('lan');
    await remove('owner', made.termId);
    const audit = await sqlAdmin<{ row: string }>(`SELECT audit_event::text AS row FROM ludy_kernel.audit_event WHERE org_id = $1 AND audit_event::text LIKE '%meetings.tracker.%'`, [orgId]);
    expect(audit.rows.length).toBeGreaterThanOrEqual(4);
    const text = audit.rows.map((r) => r.row).join('\n');
    for (const secret of ['kiểm toán riêng', 'Nói từ khóa']) expect(text, secret).not.toContain(secret);
    expect(text).toContain('termCount');
  });
});
