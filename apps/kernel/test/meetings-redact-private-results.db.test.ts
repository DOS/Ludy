// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's redaction (meetings.transcript.redact) rewrote the rows of a meeting, and the private Vy results of EVERY member of that meeting went with it (#6038), not the recorder's own alone: a run
// another member still has open is ended, a meeting the redaction did not touch keeps its results, and the definer that does it (ludy_meetings.redact_drop_private_results) answers to the recorder of that
// meeting alone, the owner of the org included. The results are sealed to their member, so only a definer reaches them all.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, defineCommand } from '@ludy/kernel-runtime';
import { z } from 'zod';
import type { TranscriptRedactCandidates, TranscriptRedacted } from '@ludy/kernel-contract';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

// Test-only command: the definer as a person's command runs it (every role may reach the command, the definer decides who may drop).
const redactDropAs = defineCommand({
  name: 'meetings.redact_drop_test.run',
  input: z.strictObject({ meetingId: z.string().uuid() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input) => {
    const { sql } = await import('kysely');
    const { rows } = await sql<{ n: number }>`SELECT ludy_meetings.redact_drop_private_results(${input.meetingId}::uuid) AS n`.execute(ctx.trx);
    return { n: Number(rows[0]?.n ?? 0) };
  },
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite("the recorder's redaction drops the private Vy results of every member of the meeting it rewrote (#6038)", () => {
  const dbName = `ludy_test_redact_vy_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown) => runtime.query<O>(name, input, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
  // The words a refusal carries (code and message, whatever the runtime wraps it in): the definer's own refusal is REDACT_FORBIDDEN, SQLSTATE 42501, answered by the runtime as FORBIDDEN.
  const refusalText = (promise: Promise<unknown>) =>
    promise.then(
      () => '',
      (error: unknown) => `${(error as { code?: string }).code ?? ''} ${(error as { message?: string }).message ?? ''} ${(error as { cause?: { code?: string; message?: string } }).cause?.code ?? ''} ${(error as { cause?: { message?: string } }).cause?.message ?? ''}`,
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
      commands: [...kernelCommands, ...meetingsCommands, redactDropAs],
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

  async function lineWith(meetingId: string, text: string, org: string = orgId): Promise<void> {
    await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, 5, 9, 'Nam', $4, 'draft')`, [org, randomUUID(), meetingId, text]);
  }

  // The candidates of the meeting as the recorder's screen lists them, all selected.
  async function redactAll(meetingId: string): Promise<TranscriptRedacted> {
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(scan.candidates.length).toBeGreaterThanOrEqual(1);
    return exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', {
      meetingId,
      confirmed: true,
      items: scan.candidates.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: c.decisionIndex, kind: c.kind, startPos: c.startPos, version: c.version })),
    });
  }
  const heldIn = (meetingId: string) =>
    sqlAdmin<{ member_user_id: string; feature: string }>(
      `SELECT member_user_id, feature FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_type IN ('meeting', 'meetings.meeting') AND subject_id = $2 ORDER BY member_user_id, feature`,
      [orgId, meetingId],
    ).then((r) => r.rows);
  // A private result seeded as the superuser with the binding set aside: the subject type a feature uses for a meeting ('meeting', or 'meetings.meeting' for the proposal of Projects' tasks_from_source), whoever the member.
  async function seedResult(userId: string, subjectType: string, subjectId: string, feature = 'projects.tasks_from_source'): Promise<void> {
    await admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      let agentId = (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.agent WHERE org_id = $1 AND kind = 'member_vy' AND member_user_id = $2`, [orgId, userId])).rows[0]?.id;
      if (!agentId) {
        agentId = randomUUID();
        await c.query(`INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`, [orgId, agentId, userId]);
      }
      const runId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, finished_at) VALUES ($1, $2, $3, 'meetings', 'succeeded', true, now() - interval '2 hours', now() + interval '1 hour', now() - interval '90 minutes')`, [orgId, runId, agentId]);
      await c.query(
        `INSERT INTO ludy_kernel.member_vy_result (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ready', 'Kết quả riêng', now(), now() + interval '30 days')`,
        [orgId, randomUUID(), userId, runId, feature, subjectType, subjectId],
      );
    });
  }
  const dropAs = (who: string, meetingId: string) => exec<{ n: number }>(who, 'meetings.redact_drop_test.run', { meetingId });

  it('drops the results of the other members of the meeting and ends their open run, for the meeting the redaction rewrote only', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee', 'another']);
    const untouched = await seedMeeting('recorder', ['attendee']);
    await lineWith(meetingId, 'Liên hệ 0912345678 để gửi báo giá');
    await lineWith(untouched, 'Chốt báo giá tuần này');
    // The recorder's own result, the attendee's finished and running ones, and another member's: all on the meeting; and the attendee's on the meeting that is left alone.
    await finishedRun('recorder', meetingId, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    const attendeeDone = await finishedRun('attendee', meetingId, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    const attendeeOpen = (await exec<{ runId: string }>('attendee', 'kernel.member_vy.run.start', { feature: 'meetings.chapters', subjectType: 'meeting', subjectId: meetingId })).runId;
    await finishedRun('another', meetingId, { chapters: [{ title: 'Báo giá', startSeconds: 5 }], dropped: 0 }, 'meetings.chapters');
    await finishedRun('attendee', untouched, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    expect(await heldIn(meetingId)).toHaveLength(4);
    const done = await redactAll(meetingId);
    // The recorder's own are counted as before; every member's are gone.
    expect(done.droppedVyResults).toBe(1);
    expect(await heldIn(meetingId), 'no member holds a private result of the redacted meeting').toEqual([]);
    expect(await heldIn(untouched), 'the meeting the redaction did not touch keeps the attendee\'s result').toHaveLength(1);
    // The attendee's run that was still open is cancelled, so the model's answer that comes back is stored by nobody; the one with a ready result is closed as succeeded.
    const runs = await sqlAdmin<{ id: string; status: string; error: string | null; private_read: boolean }>('SELECT id, status, error, private_read FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = ANY($2::uuid[])', [orgId, [attendeeDone, attendeeOpen]]);
    const by = new Map(runs.rows.map((r) => [r.id, r]));
    expect(by.get(attendeeOpen)).toMatchObject({ status: 'cancelled', error: 'SUBJECT_REDACTED' });
    expect(by.get(attendeeDone)).toMatchObject({ status: 'succeeded', error: null });
    // The run closed as succeeded carries the private_read of its ready result, as the finish command, the cancel and the member's own drop do.
    expect(by.get(attendeeDone)?.private_read, 'the closed run took the private_read of its ready result').toBe(true);
    expect(await refuses(exec('attendee', 'kernel.member_vy.result.store', { runId: attendeeOpen, outcome: { status: 'ready', body: '{}' } }))).not.toBeNull();
    // The audit names the count of the other members' results and nothing else of them.
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.transcript.redact' AND detail ->> 'meetingId' = $2 ORDER BY id DESC LIMIT 1", [orgId, meetingId]);
    expect(audit.rows[0]?.detail).toMatchObject({ droppedVyResults: 1, droppedOtherVyResults: 3 });
  });

  it('drops the results stored under the subject meetings.meeting too (the proposal of Projects tasks_from_source), the recorder\'s own and another member\'s, and leaves an untouched meeting alone (#6038, audit of #2592)', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const untouched = await seedMeeting('recorder', ['attendee']);
    await lineWith(meetingId, 'Liên hệ 0912345678 để gửi báo giá');
    await lineWith(untouched, 'Chốt báo giá tuần này');
    await seedResult(users.recorder as string, 'meetings.meeting', meetingId);
    await seedResult(users.attendee as string, 'meetings.meeting', meetingId);
    await seedResult(users.attendee as string, 'meetings.meeting', untouched);
    expect(await heldIn(meetingId)).toHaveLength(2);
    const done = await redactAll(meetingId);
    // The recorder's own drop is by the subject `meeting` and finds nothing here; the definer drops both subject types, so it is the one that removes these.
    expect(done.droppedVyResults).toBe(0);
    expect(await heldIn(meetingId), 'no member holds a result of the redacted meeting under either subject').toEqual([]);
    expect(await heldIn(untouched), 'the meeting the redaction did not touch keeps its result').toHaveLength(1);
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.transcript.redact' AND detail ->> 'meetingId' = $2 ORDER BY id DESC LIMIT 1", [orgId, meetingId]);
    expect(audit.rows[0]?.detail).toMatchObject({ droppedVyResults: 0, droppedOtherVyResults: 2 });
  });

  it('answers to the recorder of the meeting alone: the owner, an admin, a reader and a stranger to the meeting are refused and drop nothing', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const other = await seedMeeting('another', []);
    await finishedRun('attendee', meetingId, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    // A meeting recorded by someone else: the recorder of THIS meeting cannot drop its results either.
    await finishedRun('another', other, { summary: 'Họp.', decisions: [], items: [], dropped: 0 });
    for (const who of ['owner', 'attendee', 'another', 'stranger']) {
      expect(await refuses(dropAs(who, meetingId)), `${who} calling it for a meeting they do not record`).not.toBeNull();
    }
    expect(await refuses(dropAs('recorder', other)), 'the recorder of another meeting').not.toBeNull();
    expect(await refuses(dropAs('recorder', randomUUID())), 'a meeting that is not there').not.toBeNull();
    // Every refusal is the definer's own (SQLSTATE 42501, which the runtime answers as FORBIDDEN; every role may reach the test command, so no role check stands in), the same for a meeting that is another's and for one that is not there.
    const refusals = [await refusalText(dropAs('owner', meetingId)), await refusalText(dropAs('another', meetingId)), await refusalText(dropAs('recorder', other)), await refusalText(dropAs('recorder', randomUUID()))];
    for (const text of refusals) expect(text).toMatch(/FORBIDDEN/);
    expect(new Set(refusals).size, 'the same words for a meeting that is another\'s and one that is not there').toBe(1);
    expect(await heldIn(meetingId), 'nothing was dropped by a refused caller').toHaveLength(1);
    expect(await heldIn(other)).toHaveLength(1);
    // Positive control: the recorder of the meeting drops the attendee's result and is told how many; a second call finds nothing.
    expect(await dropAs('recorder', meetingId)).toEqual({ n: 1 });
    expect(await heldIn(meetingId)).toEqual([]);
    expect(await dropAs('recorder', meetingId)).toEqual({ n: 0 });
  });
});
