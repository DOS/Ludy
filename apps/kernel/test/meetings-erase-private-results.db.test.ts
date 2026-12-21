// SPDX-License-Identifier: AGPL-3.0-only
// The owner's erasure of a value (kernel.personal_data.erase) rewrote the rows of a meeting, and the private Vy results of that meeting went with them (#5950): whatever the feature,
// and whichever member's; a meeting the erasure did not change keeps its results; a run still running is cancelled. The results are sealed to their member, so only a definer reaches them all.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { encodeTranscriptResult, meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the erasure of a value drops the private Vy results of the meetings it rewrote (#5950)', () => {
  const dbName = `ludy_test_erase_vy_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  async function seedMeeting(recorder: string, readers: string[], org: string = orgId): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp tuần', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [org, meetingId, users[recorder]],
    );
    for (const reader of readers) await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [org, randomUUID(), meetingId, users[reader]]);
    return meetingId;
  }
  // A finished run of `who`'s Vy for the meeting, its result stored as the interactive route will store it.
  async function finishedRun(who: string, meetingId: string, body: unknown, feature = 'meetings.summary'): Promise<string> {
    const started = await exec<{ runId: string }>(who, 'kernel.member_vy.run.start', { feature, subjectType: 'meeting', subjectId: meetingId });
    await exec(who, 'kernel.member_vy.result.store', { runId: started.runId, outcome: { status: 'ready', body: typeof body === 'string' ? body : JSON.stringify(body) } });
    return started.runId;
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

  const asMfa = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const eraseValue = (value: string) => runtime.execute<{ erased: Array<{ column: string; rows: number }>; kept: Array<{ column: string; rows: number }> }>('kernel.personal_data.erase', { value }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });
  const lastAudit = () =>
    sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' ORDER BY id DESC LIMIT 1", [orgId]).then((r) => r.rows[0]?.detail);
  const stored = (meetingId: string) =>
    sqlAdmin<{ feature: string; status: string }>("SELECT feature, status FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_type = 'meeting' AND subject_id = $2 ORDER BY feature", [orgId, meetingId]).then((r) => r.rows);
  async function lineWith(meetingId: string, text: string, org: string = orgId): Promise<void> {
    await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, 5, 9, 'Nam', $4, 'draft')`, [org, randomUUID(), meetingId, text]);
  }

  // A private result seeded as the superuser with the binding set aside: the subject type a feature uses for a meeting ('meeting', or 'meetings.meeting' for the tasks a note of Projects takes from one), whoever the member and org.
  async function seedResult(org: string, userId: string, subjectType: string, subjectId: string, feature = 'meetings.summary'): Promise<void> {
    await admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      let agentId = (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.agent WHERE org_id = $1 AND kind = 'member_vy' AND member_user_id = $2`, [org, userId])).rows[0]?.id;
      if (!agentId) {
        agentId = randomUUID();
        await c.query(`INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`, [org, agentId, userId]);
      }
      const runId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, finished_at) VALUES ($1, $2, $3, 'meetings', 'succeeded', true, now() - interval '2 hours', now() + interval '1 hour', now() - interval '90 minutes')`, [org, runId, agentId]);
      await c.query(
        `INSERT INTO ludy_kernel.member_vy_result (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ready', 'Kết quả riêng', now(), now() + interval '30 days')`,
        [org, randomUUID(), userId, runId, feature, subjectType, subjectId],
      );
    });
  }
  // Every private result held under the meeting, of any member and either subject type.
  const heldFor = (org: string, meetingId: string) =>
    sqlAdmin<{ member_user_id: string; subject_type: string }>(
      `SELECT member_user_id, subject_type FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2 AND subject_type IN ('meeting', 'meetings.meeting') ORDER BY member_user_id, subject_type`,
      [org, meetingId],
    ).then((r) => r.rows);

  it('drops the private results of every feature for a meeting whose lines the erasure rewrote, and leaves those of a meeting it did not touch', async () => {
    const value = 'xoa.5950.a@erase.test';
    const changed = await seedMeeting('owner', []);
    const untouched = await seedMeeting('owner', []);
    await lineWith(changed, `Liên hệ ${value} để gửi báo giá`);
    await lineWith(untouched, 'Chốt báo giá tuần này');
    for (const meetingId of [changed, untouched]) {
      await finishedRun('owner', meetingId, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
      await finishedRun('owner', meetingId, { chapters: [{ title: 'Báo giá', startSeconds: 5 }], dropped: 0 }, 'meetings.chapters');
    }
    expect(await stored(changed)).toHaveLength(2);
    const out = await eraseValue(value);
    expect(out.erased.some((e) => e.column === 'ludy_meetings.transcript_segment.text')).toBe(true);
    // Gone for the changed meeting, whatever the feature; kept for the other.
    expect(await stored(changed)).toEqual([]);
    expect(await stored(untouched)).toHaveLength(2);
    expect(await lastAudit()).toMatchObject({ private_vy_results_dropped: 2 });
  });

  it('drops the private results of a meeting the erasure changed in its live preview lines alone (#6027)', async () => {
    const value = 'xoa.5950.live@erase.test';
    const changed = await seedMeeting('owner', []);
    const untouched = await seedMeeting('owner', []);
    // The value is only in a live preview line: the meeting has no transcript line, result, item or title that mentions it.
    await sqlAdmin(`INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text, created_at) VALUES ($1, $2, $3, 1, 0, 10, $4, now() - interval '1 hour')`, [orgId, randomUUID(), changed, `Gửi báo giá cho ${value}`]);
    await sqlAdmin(`INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text, created_at) VALUES ($1, $2, $3, 1, 0, 10, 'Chốt báo giá tuần này', now() - interval '1 hour')`, [orgId, randomUUID(), untouched]);
    for (const meetingId of [changed, untouched]) await finishedRun('owner', meetingId, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    expect(await stored(changed)).toHaveLength(1);
    const out = await eraseValue(value);
    // The erasure counts live lines with the meeting's lines (one `lines` figure), so the proof is in the rows: the live line no longer holds the value and the meeting never had a transcript line.
    expect(out.erased.some((e) => e.column === 'ludy_meetings.transcript_segment.text' && e.rows >= 1), 'the erasure rewrote a line').toBe(true);
    const liveText = (await sqlAdmin<{ text: string }>('SELECT text FROM ludy_meetings.live_line WHERE org_id = $1 AND meeting_id = $2', [orgId, changed])).rows.map((r) => r.text);
    expect(liveText).toHaveLength(1);
    expect(liveText.join(' '), 'the live preview line was rewritten').not.toContain(value);
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2', [orgId, changed])).rows, 'no transcript line was ever there').toEqual([]);
    expect(await stored(changed), 'the private results of the meeting changed in live_line alone are gone').toEqual([]);
    expect(await stored(untouched), 'the meeting whose live lines do not mention it keeps its result').toHaveLength(1);
    expect(await lastAudit()).toMatchObject({ private_vy_results_dropped: 1 });
  });

  it('answers nothing for a run of a rewritten meeting (the result is gone), and cancels a run still running', async () => {
    const value = 'xoa.5950.b@erase.test';
    const meetingId = await seedMeeting('owner', []);
    await lineWith(meetingId, `Gọi ${value} nhé`);
    const done = await finishedRun('owner', meetingId, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    const running = (await exec<{ runId: string }>('owner', 'kernel.member_vy.run.start', { feature: 'meetings.chapters', subjectType: 'meeting', subjectId: meetingId })).runId;
    await eraseValue(value);
    expect(await refuses(query('owner', 'kernel.member_vy.result.get', { runId: done }))).toBe('RESULT_NOT_FOUND');
    const run = await sqlAdmin<{ status: string; error: string | null }>('SELECT status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2', [orgId, running]);
    expect(run.rows[0]).toMatchObject({ status: 'cancelled', error: 'SUBJECT_ERASED' });
    // The model's answer that comes back after the erasure is stored by nobody.
    expect(await refuses(exec('owner', 'kernel.member_vy.result.store', { runId: running, outcome: { status: 'ready', body: '{}' } }))).not.toBeNull();
  });

  it('drops the private results of the meetings a member recorded when the erasure rewrote that member\'s rough notes', async () => {
    const value = 'xoa.5950.c@erase.test';
    const meetingId = await seedMeeting('owner', []);
    const other = await seedMeeting('recorder', []);
    // Another meeting of the same recorder: the erasure learns only whose notes it rewrote, not which meeting they were of, so every meeting of that recorder loses its private results (they are asked again).
    const sibling = await seedMeeting('owner', []);
    await exec('owner', 'meetings.notes.save', { meetingId, body: `Hẹn ${value}` });
    await finishedRun('owner', sibling, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    await finishedRun('owner', meetingId, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    await finishedRun('recorder', other, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    await eraseValue(value);
    expect(await stored(meetingId)).toEqual([]);
    expect(await stored(sibling)).toEqual([]);
    // Another recorder's meeting, whose notes the erasure did not touch, keeps its result.
    expect(await stored(other)).toHaveLength(1);
  });

  it('refuses to copy a transcription run after the erasure even when the lines it made are gone: copy run B, erase, then run A (#5922)', async () => {
    const value = 'xoa.5950.d@erase.test';
    const meetingId = await seedMeeting('owner', []);
    const said = [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: `Liên hệ ${value} nhé` }];
    // Two finished transcription runs of the same audio, each holding the words.
    const runA = await finishedRun('owner', meetingId, encodeTranscriptResult(said), 'meetings.transcribe');
    const runB = await finishedRun('owner', meetingId, encodeTranscriptResult(said), 'meetings.transcribe');
    await exec('owner', 'meetings.transcript.copy_result', { meetingId, runId: runB });
    await eraseValue(value);
    // The erasure rewrote the lines run B made and dropped every private result of the meeting, so run A is not there to copy: the lines carry no mark that could be lost, the result is gone.
    expect(await refuses(exec('owner', 'meetings.transcript.copy_result', { meetingId, runId: runA }))).toBe('TRANSCRIPT_RESULT_NOT_FOUND');
    expect(await refuses(exec('owner', 'meetings.transcript.copy_result', { meetingId, runId: runB }))).toBe('TRANSCRIPT_RESULT_NOT_FOUND');
    const lines = await sqlAdmin<{ text: string }>('SELECT text FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    expect(lines.rows.every((l) => !l.text.includes(value))).toBe(true);
  });

  it('drops the results of every member of a meeting, and those held under the meetings.meeting subject, for the meeting the erasure rewrote only', async () => {
    const value = 'xoa.5950.e@erase.test';
    const changed = await seedMeeting('owner', ['attendee', 'another']);
    const untouched = await seedMeeting('owner', ['attendee', 'another']);
    await lineWith(changed, `Báo ${value} sau`);
    await lineWith(untouched, 'Chốt lịch họp tuần sau');
    // Three members each hold a result under the meeting; one holds another under the subject a note of Projects uses.
    for (const meetingId of [changed, untouched]) {
      for (const who of ['owner', 'attendee', 'another']) await seedResult(orgId, users[who] as string, 'meeting', meetingId);
      await seedResult(orgId, users.attendee as string, 'meetings.meeting', meetingId, 'projects.tasks_from_note');
    }
    expect(await heldFor(orgId, changed)).toHaveLength(4);
    await eraseValue(value);
    expect(await heldFor(orgId, changed), 'every member and both subject types are gone').toEqual([]);
    expect(await heldFor(orgId, untouched), 'the meeting the erasure did not rewrite keeps all four').toHaveLength(4);
    expect(await lastAudit()).toMatchObject({ private_vy_results_dropped: 4 });
  });

  it('deletes nothing of another org: its meetings, its results and a recorder who records in both', async () => {
    const value = 'xoa.5950.f@erase.test';
    // A second org the recorder owns, with a meeting of theirs there and a result on it, and a meeting in the first org with the same person's rough notes carrying the value.
    const other = (await createOrg(runtime, asUser('recorder'), 'Tổ chức khác')).orgId;
    const foreign = await seedMeeting('recorder', [], other);
    await lineWith(foreign, `Báo ${value} sau`, other);
    await seedResult(other, users.recorder as string, 'meeting', foreign);
    await seedResult(other, users.recorder as string, 'meetings.meeting', foreign, 'projects.tasks_from_note');
    const mine = await seedMeeting('recorder', []);
    await exec('recorder', 'meetings.notes.save', { meetingId: mine, body: `Hẹn ${value}` });
    await seedResult(orgId, users.recorder as string, 'meeting', mine);
    await eraseValue(value);
    // The erasure of the first org rewrote that org's notes: the results of the recorder's meetings there are gone; those of their meeting in the other org, its lines included, stay.
    expect(await heldFor(orgId, mine)).toEqual([]);
    expect(await heldFor(other, foreign)).toHaveLength(2);
    const lines = await sqlAdmin<{ text: string }>('SELECT text FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2', [other, foreign]);
    expect(lines.rows.map((l) => l.text)).toEqual([`Báo ${value} sau`]);
  });
});
