// SPDX-License-Identifier: AGPL-3.0-only
// The recorder copying their Vy's summary of a meeting into their draft (#2580, M6 part B1) on a real database: only the recorder, only a finished run of
// this meeting's summary, the body read back strictly; the draft rows are the model's (tainted), the "who" is matched to an attendee only when one answers to
// the name, the "when" is parsed by code against the meeting's date, and a link in a title is flagged. A new run replaces the model's drafts and leaves
// what the recorder typed. Nothing is shared and an attendee reads none of it until the recorder publishes. The run itself (the route that asks the model)
// is part B2; here the result is stored as that route will store it.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled, transcriptSourceKey } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the recorder\'s Vy summary copied into the draft (#2580, M6 part B1)', () => {
  const dbName = `ludy_test_summary_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown) => runtime.query<O>(name, input, { actor: asUser(who), orgId });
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

  // A meeting held on 2026-11-10 (a Tuesday), recorded by `recorder` and shared with `readers`.
  async function seedMeeting(recorder: string, readers: string[]): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp tuần', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users[recorder]],
    );
    for (const reader of readers) await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [orgId, randomUUID(), meetingId, users[reader]]);
    return meetingId;
  }
  // The key a run's result holds, as the route stores it (#5922): of the lines the recorder reads (the draft while one exists) and, for an expansion of their notes, the notes.
  async function keyFor(meetingId: string, withNotes: boolean): Promise<string> {
    const lines = (await sqlAdmin<{ s: string; e: string; label: string; text: string; stage: string }>(`SELECT start_seconds::text AS s, end_seconds::text AS e, speaker_label AS label, text, stage FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2 ORDER BY start_seconds, id`, [orgId, meetingId])).rows;
    const shown = lines.some((l) => l.stage === 'draft') ? lines.filter((l) => l.stage === 'draft') : lines;
    const note = withNotes ? ((await sqlAdmin<{ body: string }>(`SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId])).rows[0]?.body ?? '') : null;
    return transcriptSourceKey(shown.map((l) => ({ startSeconds: Number(l.s), endSeconds: Number(l.e), speakerLabel: l.label, text: l.text })), note);
  }
  // A body an object without its key gets the key of the text as it is now; a string (a body the test means to be unreadable) is stored as it is.
  async function withKey(meetingId: string, body: unknown): Promise<unknown> {
    if (typeof body !== 'object' || body === null || 'sourceKey' in body) return body;
    return { ...body, sourceKey: await keyFor(meetingId, 'enhanced' in body) };
  }
  // A finished run of `who`'s Vy for the meeting, its result stored as the interactive route will store it.
  async function finishedRun(who: string, meetingId: string, body: unknown, feature = 'meetings.summary'): Promise<string> {
    const started = await exec<{ runId: string }>(who, 'kernel.member_vy.run.start', { feature, subjectType: 'meeting', subjectId: meetingId });
    await exec(who, 'kernel.member_vy.result.store', { runId: started.runId, outcome: { status: 'ready', body: typeof body === 'string' ? body : JSON.stringify(await withKey(meetingId, body)) } });
    return started.runId;
  }
  type Results = { draft: { id: string; summary: string; decisions: string[]; feature: string; tainted: boolean } | null; published: unknown; items: Array<{ id: string; title: string; who: string; whoUserId: string | null; when: string; whenDate: string | null; transcriptSeconds: number | null; flags: string[]; tainted: boolean; stage: string }> };
  const results = (who: string, meetingId: string) => query<Results>(who, 'meetings.result.get', { meetingId });
  const BODY = {
    summary: 'Cuộc họp bàn báo giá cho khách A.',
    decisions: ['Giữ giá cũ'],
    items: [
      { title: 'Gửi báo giá cho khách A', who: 'Lan', when: 'thứ sáu', seconds: 25 },
      { title: 'Xem https://evil.example/x', who: 'Nam', when: 'ngày mai', seconds: 40 },
      { title: 'Đặt lịch họp', who: 'Minh', when: 'tuần sau', seconds: null },
    ],
    dropped: 2,
  };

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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(pool);
    runtime = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);
    const names: Record<string, string> = { owner: 'Chủ', recorder: 'Hà', attendee: 'Nguyễn Thị Lan', another: 'Trần Văn Nam', twin: 'Phạm Văn Nam', stranger: 'Người ngoài' };
    for (const key of Object.keys(names)) users[key] = await upsertIdentity(createDb(pool), { issuer: 'summary', subject: key, email: `${key}@summary.test`, name: names[key] as string });
    orgId = (await createOrg(runtime, asUser('owner'), 'Tóm tắt')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member')`, [orgId, users.recorder, users.attendee, users.another, users.twin, users.stranger]);
  }, 300_000);

  afterAll(async () => {
    setSummaryEnabled(false);
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('copies a finished run into a tainted draft: names matched to one attendee, dates read by code, a link flagged', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee', 'another']);
    const runId = await finishedRun('recorder', meetingId, BODY);
    const out = await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId });
    expect(out).toEqual({ meetingId, decisions: 1, items: 3, dropped: 2 });
    const view = await results('recorder', meetingId);
    expect(view.draft).toMatchObject({ summary: 'Cuộc họp bàn báo giá cho khách A.', decisions: ['Giữ giá cũ'], feature: 'meetings.summary', tainted: true });
    const byTitle = Object.fromEntries(view.items.map((i) => [i.title, i]));
    // "Lan" is one word of one attendee's name; "thứ sáu" after Tuesday 2026-11-10 is Friday 2026-11-13.
    expect(byTitle['Gửi báo giá cho khách A']).toMatchObject({ whoUserId: users.attendee, whenDate: '2026-11-13', transcriptSeconds: 25, flags: [], tainted: true, stage: 'draft' });
    // "Nam" names the attendee "Trần Văn Nam" (the other Nam is not in this meeting); "ngày mai" is the 11th; the link is flagged for a person to read.
    expect(byTitle['Xem https://evil.example/x']).toMatchObject({ whoUserId: users.another, whenDate: '2026-11-11', flags: ['contact_in_title'], tainted: true });
    // "Minh" is nobody here and "tuần sau" is no day: a person picks.
    expect(byTitle['Đặt lịch họp']).toMatchObject({ whoUserId: null, whenDate: null, transcriptSeconds: null });
    // Nothing is shared: an attendee reads nothing of it until the recorder publishes.
    expect(await results('attendee', meetingId)).toMatchObject({ draft: null, published: null, items: [] });
    // Nobody is clean here yet (no seats): the screen asks a person for each.
    expect(view.items.every((i) => (i as { clean?: boolean }).clean === false)).toBe(true);
  });

  // One draft line of the meeting, and the key of it as the route stores it with a run's result.
  const SAID = 'Anh Nam hẹn gửi báo giá cho khách A';
  async function lineWith(meetingId: string, text: string): Promise<void> {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, 5, 9, 'Nam', $4, 'draft')`,
      [orgId, randomUUID(), meetingId, text],
    );
  }
  const keyOf = (text: string) => transcriptSourceKey([{ startSeconds: 5, endSeconds: 9, speakerLabel: 'Nam', text }]);

  it('refuses to copy a run made from text that has changed since (an erase, a correction), and copies one made from the text as it is (#5922)', async () => {
    const meetingId = await seedMeeting('recorder', []);
    await lineWith(meetingId, SAID);
    const runId = await finishedRun('recorder', meetingId, { ...BODY, sourceKey: keyOf(SAID) });
    // The erase of the person named rewrites the line (here as the erase writes it, directly): the run was made from words that are gone.
    const erased = 'Anh [đã xoá] hẹn gửi báo giá cho khách A';
    await sqlAdmin(`UPDATE ludy_meetings.transcript_segment SET text = $1 WHERE org_id = $2 AND meeting_id = $3`, [erased, orgId, meetingId]);
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId }))).toBe('SUMMARY_SOURCE_CHANGED');
    expect((await results('recorder', meetingId)).draft).toBeNull();
    // A run made from the text as it is now is copied.
    const fresh = await finishedRun('recorder', meetingId, { ...BODY, sourceKey: keyOf(erased) });
    expect(await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: fresh })).toMatchObject({ decisions: 1, items: 3 });
    expect((await results('recorder', meetingId)).draft).toMatchObject({ tainted: true });
  });

  it('refuses to copy chapters made from text that has changed since, and copies those made from the text as it is (#5922)', async () => {
    const meetingId = await seedMeeting('recorder', []);
    await lineWith(meetingId, SAID);
    const chapters = (key: string) => ({ chapters: [{ title: 'Báo giá cho khách A', startSeconds: 5 }], dropped: 0, sourceKey: key });
    const runId = await finishedRun('recorder', meetingId, chapters(keyOf(SAID)), 'meetings.chapters');
    const erased = 'Anh [đã xoá] hẹn gửi báo giá cho khách A';
    await sqlAdmin(`UPDATE ludy_meetings.transcript_segment SET text = $1 WHERE org_id = $2 AND meeting_id = $3`, [erased, orgId, meetingId]);
    expect(await refuses(exec('recorder', 'meetings.chapters.copy_result', { meetingId, runId }))).toBe('CHAPTERS_STALE');
    const fresh = await finishedRun('recorder', meetingId, chapters(keyOf(erased)), 'meetings.chapters');
    expect(await exec('recorder', 'meetings.chapters.copy_result', { meetingId, runId: fresh })).toMatchObject({ chapters: 1 });
  });

  // The owner's erasure of a value (kernel.personal_data.erase, second factor fresh): it rewrites the lines of a meeting the owner reads, and leaves the private Vy results of the recorder where they are.
  const asMfa = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const eraseValue = (value: string) => runtime.execute('kernel.personal_data.erase', { value }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });

  // The three runs of one meeting (a summary, chapters, and the expansion of the notes), made from its lines and its notes, for the two tests below.
  async function threeRunsOf(value: string): Promise<{ meetingId: string; summary: string; chapters: string; expansion: string }> {
    // Recorded by the owner, so the erasure reaches it.
    const meetingId = await seedMeeting('owner', []);
    await lineWith(meetingId, `Liên hệ ${value} để gửi báo giá`);
    await exec('owner', 'meetings.notes.save', { meetingId, body: `Hẹn ${value}` });
    const summary = await finishedRun('owner', meetingId, BODY);
    const chapters = await finishedRun('owner', meetingId, { chapters: [{ title: 'Báo giá', startSeconds: 5 }], dropped: 0 }, 'meetings.chapters');
    const expansion = await finishedRun('owner', meetingId, { enhanced: { sections: [{ key: null, lines: [{ own: true, text: `Hẹn ${value}`, seconds: null }] }] }, summary: '', decisions: [], items: [], dropped: 0 });
    // Before anything changes the preview reads.
    expect(await query('owner', 'meetings.notes.preview', { meetingId, runId: expansion })).toMatchObject({ runId: expansion });
    return { meetingId, summary, chapters, expansion };
  }

  it('a change of the lines or of the notes after the run refuses the copy of its summary and chapters, and the preview of an expansion of the notes (#5922)', async () => {
    const { meetingId, summary, chapters, expansion } = await threeRunsOf('nguoi.sua@summary.test');
    // A correction that leaves the results stored (the erasure drops them, see the next test): the lines and the notes are other words now, and the keys of the runs are of the words that were.
    await sqlAdmin(`UPDATE ludy_meetings.transcript_segment SET text = $3 WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId, 'Liên hệ lại để gửi báo giá']);
    // The notes as another words: a raw update, since the save command asks for the version the notes were opened at (#5926) and this test is about the keys, not that guard.
    await sqlAdmin(`UPDATE ludy_meetings.meeting_note SET body = $3 WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId, 'Hẹn lại']);
    expect(await refuses(exec('owner', 'meetings.summary.copy_result', { meetingId, runId: summary }))).toBe('SUMMARY_SOURCE_CHANGED');
    expect(await refuses(exec('owner', 'meetings.chapters.copy_result', { meetingId, runId: chapters }))).toBe('CHAPTERS_STALE');
    expect(await refuses(query('owner', 'meetings.notes.preview', { meetingId, runId: expansion }))).toBe('SUMMARY_SOURCE_CHANGED');
    expect((await results('owner', meetingId)).draft).toBeNull();
  });

  it('a real erasure of a value the run was made from drops the results, so the copy of its summary and chapters and the preview of the notes find nothing (#5922, #5950)', async () => {
    const value = 'nguoi.xoa@summary.test';
    const { meetingId, summary, chapters, expansion } = await threeRunsOf(value);
    await eraseValue(value);
    // The erasure rewrote the lines and the notes and dropped every private result of the meeting: the runs are gone, whatever their keys were.
    expect(await refuses(exec('owner', 'meetings.summary.copy_result', { meetingId, runId: summary }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    expect(await refuses(exec('owner', 'meetings.chapters.copy_result', { meetingId, runId: chapters }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    expect(await refuses(query('owner', 'meetings.notes.preview', { meetingId, runId: expansion }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    expect((await results('owner', meetingId)).draft).toBeNull();
  });

  it('refuses a result that holds no key, as one stored before the key existed: the recorder asks Vy again (#5922)', async () => {
    const meetingId = await seedMeeting('recorder', []);
    await lineWith(meetingId, SAID);
    // `sourceKey: undefined` is left out of the stored JSON: a body as the route stored it before the key.
    const summary = await finishedRun('recorder', meetingId, { ...BODY, sourceKey: undefined });
    const chapters = await finishedRun('recorder', meetingId, { chapters: [{ title: 'Báo giá cho khách A', startSeconds: 5 }], dropped: 0, sourceKey: undefined }, 'meetings.chapters');
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: summary }))).toBe('SUMMARY_SOURCE_CHANGED');
    expect(await refuses(exec('recorder', 'meetings.chapters.copy_result', { meetingId, runId: chapters }))).toBe('CHAPTERS_STALE');
    expect((await results('recorder', meetingId)).draft).toBeNull();
  });

  it('leaves a name that two attendees answer to for a person to pick', async () => {
    const meetingId = await seedMeeting('recorder', ['another', 'twin']);
    const runId = await finishedRun('recorder', meetingId, { summary: 'Họp.', decisions: [], items: [{ title: 'Gửi báo giá', who: 'Nam', when: '', seconds: null }], dropped: 0 });
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId });
    expect((await results('recorder', meetingId)).items[0]).toMatchObject({ whoUserId: null });
  });

  it('is the recorder\'s alone and only for a finished summary run of this very meeting', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const other = await seedMeeting('recorder', []);
    const runId = await finishedRun('recorder', meetingId, BODY);
    expect(await refuses(exec('attendee', 'meetings.summary.copy_result', { meetingId, runId }))).toBe('FORBIDDEN');
    expect(await refuses(exec('stranger', 'meetings.summary.copy_result', { meetingId, runId }))).toBe('MEETING_NOT_FOUND');
    // A run of another meeting, a run of another feature, a run that is not finished, an id that is no run, and a body that is not a summary.
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId: other, runId }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    const transcribe = await finishedRun('recorder', meetingId, BODY, 'meetings.transcribe');
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: transcribe }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    const running = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', { feature: 'meetings.summary', subjectType: 'meeting', subjectId: other });
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId: other, runId: running.runId }))).toBe('SUMMARY_RESULT_NOT_READY');
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: randomUUID() }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    const third = await seedMeeting('recorder', []);
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId: third, runId: await finishedRun('recorder', third, 'not json') }))).toBe('SUMMARY_RESULT_INVALID');
    const fourth = await seedMeeting('recorder', []);
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId: fourth, runId: await finishedRun('recorder', fourth, { summary: 'x', decisions: [], items: [{ title: 'y', who: '', when: '', seconds: -1 }], dropped: 0 }) }))).toBe('SUMMARY_RESULT_INVALID');
  });

  it('refuses a run that another member started for the same meeting, and a run of a second real org where the same user is also a member', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    // The attendee's own Vy run for this very meeting, finished: sealed to the attendee, so the recorder cannot read it, let alone copy it.
    const theirs = await finishedRun('attendee', meetingId, BODY);
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: theirs }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    expect((await results('recorder', meetingId)).draft).toBeNull();
    // A second real org, where the recorder is a member too, with a meeting of its own and a finished summary run of the recorder's there.
    const other = (await createOrg(runtime, asUser('stranger'), 'Org thứ hai')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [other, users.recorder]);
    const foreignMeeting = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp org khác', 'vi', now(), now(), 60, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [other, foreignMeeting, users.recorder],
    );
    const started = await runtime.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'meetings.summary', subjectType: 'meeting', subjectId: foreignMeeting }, { actor: asUser('recorder'), orgId: other });
    await runtime.execute('kernel.member_vy.result.store', { runId: started.runId, outcome: { status: 'ready', body: JSON.stringify({ ...BODY, sourceKey: transcriptSourceKey([]) }) } }, { actor: asUser('recorder'), orgId: other });
    // In this org the run does not exist (the read is scoped to the org of the request), for this meeting and for the other org's meeting alike.
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: started.runId }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId: foreignMeeting, runId: started.runId }))).toBe('MEETING_NOT_FOUND');
    expect((await results('recorder', meetingId)).draft).toBeNull();
    // And in its own org the same run copies.
    expect(await runtime.execute('meetings.summary.copy_result', { meetingId: foreignMeeting, runId: started.runId }, { actor: asUser('recorder'), orgId: other })).toMatchObject({ items: 3 });
  });

  it('copies a run once: a second copy, before or after the review, is refused and duplicates nothing', async () => {
    const meetingId = await seedMeeting('recorder', []);
    const runId = await finishedRun('recorder', meetingId, BODY);
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId });
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId }))).toBe('SUMMARY_ALREADY_COPIED');
    const view = await results('recorder', meetingId);
    await exec('recorder', 'meetings.draft.review', { meetingId, confirmed: true, ids: [view.draft?.id as string, ...view.items.map((i) => i.id)] });
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId }))).toBe('SUMMARY_ALREADY_COPIED');
    expect((await results('recorder', meetingId)).items).toHaveLength(3);
  });

  it('is off until the deployment turns it on', async () => {
    const meetingId = await seedMeeting('recorder', []);
    const runId = await finishedRun('recorder', meetingId, BODY);
    setSummaryEnabled(false);
    try {
      expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId }))).toBe('SUMMARY_OFF');
    } finally {
      setSummaryEnabled(true);
    }
  });

  it('keeps a summary the recorder typed, and refuses to copy over it', async () => {
    const meetingId = await seedMeeting('recorder', []);
    await exec('recorder', 'meetings.summary.save', { meetingId, summary: 'Tôi tự viết.', decisions: [] });
    const runId = await finishedRun('recorder', meetingId, BODY);
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId }))).toBe('DRAFT_SUMMARY_EXISTS');
    expect((await results('recorder', meetingId)).draft).toMatchObject({ summary: 'Tôi tự viết.', feature: 'manual', tainted: false });
    // A run with only items (no summary, no decisions) does not touch the typed summary and still copies its items.
    const itemsOnly = await finishedRun('recorder', meetingId, { summary: '', decisions: [], items: [{ title: 'Chỉ việc', who: '', when: '', seconds: null }], dropped: 0 });
    expect(await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: itemsOnly })).toMatchObject({ items: 1 });
    expect((await results('recorder', meetingId)).draft?.summary).toBe('Tôi tự viết.');
  });

  it('records the run a draft came from, shares nothing until the recorder has read it, and then shares it', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const runId = await finishedRun('recorder', meetingId, BODY);
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId });
    const sources = await sqlAdmin<{ n: string }>(
      `SELECT (SELECT count(*) FROM ludy_meetings.meeting_result WHERE meeting_id = $1 AND source_run_id = $2)::text || '/' || (SELECT count(*) FROM ludy_meetings.action_item WHERE meeting_id = $1 AND source_run_id = $2)::text AS n`,
      [meetingId, runId],
    );
    expect(sources.rows[0]?.n).toBe('1/3');
    // Not yet read: the publish command, and the database, refuse.
    expect(await refuses(exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true }))).toBe('DRAFT_NOT_REVIEWED');
    expect(await refuses(sqlAdmin(`UPDATE ludy_meetings.action_item SET stage = 'published' WHERE meeting_id = $1`, [meetingId]))).toBe('42501');
    // Only the recorder reviews, and only with their own explicit confirmation.
    const shown = await results('recorder', meetingId);
    const ids = [shown.draft?.id as string, ...shown.items.map((i) => i.id)];
    expect(await refuses(exec('attendee', 'meetings.draft.review', { meetingId, confirmed: true, ids }))).toBe('FORBIDDEN');
    expect(await refuses(exec('recorder', 'meetings.draft.review', { meetingId, ids }))).not.toBeNull();
    expect(await refuses(exec('recorder', 'meetings.draft.review', { meetingId, confirmed: true, ids: [] }))).not.toBeNull();
    // Only the rows named lose the mark: the summary and one item here, the other items still wait, and so does the share.
    expect(await exec('recorder', 'meetings.draft.review', { meetingId, confirmed: true, ids: [ids[0] as string, ids[1] as string] })).toEqual({ meetingId, cleared: 2 });
    expect(await refuses(exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true }))).toBe('DRAFT_NOT_REVIEWED');
    expect(await exec('recorder', 'meetings.draft.review', { meetingId, confirmed: true, ids })).toEqual({ meetingId, cleared: 2 });
    const view = await results('recorder', meetingId);
    expect(view.draft?.tainted).toBe(false);
    expect(view.items.every((i) => !i.tainted)).toBe(true);
    expect(await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true })).toMatchObject({ results: 1, items: 3 });
    expect((await results('attendee', meetingId)).published).toMatchObject({ summary: 'Cuộc họp bàn báo giá cho khách A.' });
  });

  it('replaces the model\'s drafts on a new run and leaves what the recorder typed, and an edit of a title makes the item theirs', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    await exec('recorder', 'meetings.action_item.create', { meetingId, title: 'Tự viết', who: '', whoUserId: null, when: '', whenDate: null, transcriptSeconds: null });
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: await finishedRun('recorder', meetingId, BODY) });
    expect((await results('recorder', meetingId)).items).toHaveLength(4);
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: await finishedRun('recorder', meetingId, { summary: 'Họp lần hai.', decisions: [], items: [{ title: 'Việc mới', who: '', when: '', seconds: null }], dropped: 0 }) });
    const view = await results('recorder', meetingId);
    expect(view.draft).toMatchObject({ summary: 'Họp lần hai.', tainted: true });
    expect(view.items.map((i) => i.title).sort()).toEqual(['Tự viết', 'Việc mới']);
    expect(view.items.find((i) => i.title === 'Tự viết')?.tainted).toBe(false);
    expect(view.items.find((i) => i.title === 'Việc mới')?.tainted).toBe(true);
    const id = (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2 AND title = 'Việc mới'`, [orgId, meetingId])).rows[0]?.id as string;
    await exec('recorder', 'meetings.action_item.edit', { itemId: id, whenDate: '2026-11-20' });
    expect((await results('recorder', meetingId)).items.find((i) => i.title === 'Việc mới')?.tainted).toBe(true);
    await exec('recorder', 'meetings.action_item.edit', { itemId: id, title: 'Việc mới, đã sửa' });
    expect((await results('recorder', meetingId)).items.find((i) => i.title === 'Việc mới, đã sửa')?.tainted).toBe(false);
  });
});
