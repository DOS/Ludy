// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's Vy summarizing a meeting through the API's route logic (#2580, M6 part B2, ADR-0049 stage A) on a real database, with a fake model: who may start it
// (the recorder only, with vy.use, in their own org, with the deployment's switch on), that the run is bound to this meeting, that a model that never answers leaves the run
// failed with a fixed code, that a too long transcript is refused before any call, and that neither the transcript nor the answer reaches a log.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingSummary, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SECRET_LINE = 'Khách A hẹn gặp tại quán cà phê Bình Minh lúc 9 giờ';
const SECRET_ANSWER = 'Cuộc họp bàn việc gặp khách A';

suite('the recorder\'s Vy summary route (#2580, M6 part B2)', () => {
  const dbName = `ludy_test_summary_run_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown, org = orgId) => runtime.execute<O>(name, input, { actor: asUser(who), orgId: org });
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

  // What the model was given and what it said, and everything a handler wrote to the console.
  let modelCalls = 0;
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))));
  afterEach(() => {
    logged.length = 0;
    modelCalls = 0;
    setSummaryEnabled(true);
  });

  const answer = JSON.stringify({ summary: SECRET_ANSWER + '.', decisions: ['Giữ giá cũ'], items: [{ title: 'Gửi báo giá', who: 'Hà', when: 'thứ sáu', seconds: 5 }], dropped: 0 });
  const model = (text: string | (() => Promise<string>)): ModelPort => ({
    generate: async () => {
      modelCalls += 1;
      const out = typeof text === 'string' ? text : await text();
      return { text: out, usage: { inputTokens: 100, outputTokens: 30 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingSummaryDeps> = {}): MeetingSummaryDeps => ({ runtime, model: model(answer), meter: () => meter, budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }), timeoutMs: 2000, ...over });

  async function seedMeeting(recorder: string, segments: Array<[number, number, string]> = [[0, 10, SECRET_LINE], [10, 20, 'Hà sẽ gửi báo giá trước thứ sáu']], org = orgId): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp tuần', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [org, meetingId, users[recorder]],
    );
    if (segments.length > 0 && recorder === 'viewer') {
      // A viewer cannot store a transcript through the command: a segment is put there directly (the case is a recorder who then lost vy.use).
      await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, 0, 10, 'Hà', 'Một dòng', 'draft')`, [org, randomUUID(), meetingId]);
    } else if (segments.length > 0) {
      await exec(recorder, 'meetings.transcript.draft_store', { meetingId, segments: segments.map(([startSeconds, endSeconds, text]) => ({ startSeconds, endSeconds, speakerLabel: 'Hà', text })) }, org);
    }
    return meetingId;
  }
  const runs = async (meetingId: string) => (await sqlAdmin<{ status: string; error_code: string | null; subject_type: string; subject_id: string; feature: string }>(`SELECT status, error_code, subject_type, subject_id, feature FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2`, [orgId, meetingId])).rows;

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
    for (const key of ['owner', 'recorder', 'attendee', 'viewer', 'foreign', 'nouse']) users[key] = await upsertIdentity(createDb(pool), { issuer: 'summary-run', subject: key, email: `${key}@summary-run.test`, name: key === 'recorder' ? 'Hà' : null });
    orgId = (await createOrg(runtime, asUser('owner'), 'Tóm tắt chạy')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('foreign'), 'Org khác')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member')`, [orgId, users.recorder, users.attendee, users.viewer, users.nouse]);
  }, 300_000);

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    setSummaryEnabled(false);
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('runs end to end: the run is bound to the meeting, the result is stored for the recorder, and the recorder copies it into a tainted draft', async () => {
    const meetingId = await seedMeeting('recorder');
    const out = await runMeetingSummary(deps(), orgId, asUser('recorder'), meetingId);
    expect(out).toMatchObject({ meetingId, state: 'ready', errorCode: null });
    expect(modelCalls).toBe(1);
    expect(await runs(meetingId)).toEqual([{ status: 'ready', error_code: null, subject_type: 'meeting', subject_id: meetingId, feature: 'meetings.summary' }]);
    expect(await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: out.runId })).toMatchObject({ items: 1, decisions: 1 });
    // Nothing the member said or the model answered reached a log.
    const everything = logged.join('\n');
    expect(everything).not.toContain('Bình Minh');
    expect(everything).not.toContain(SECRET_ANSWER);
    expect(everything).not.toContain('Giữ giá cũ');
  });

  // Minutes templates (A4, #3162): the same run fills the sections of the template the recorder picked; code writes the headings and the checks are the summary's.
  it('fills the sections of the picked template in the same run, with the summary\'s checks, and copies them into the draft as one text under their headings', async () => {
    const meetingId = await seedMeeting('recorder');
    await exec('recorder', 'meetings.minutes.set_template', { meetingId, summaryTemplate: 'briefing' });
    const prompts: string[] = [];
    const sectionAnswer = JSON.stringify({
      sections: [
        { key: 'plan', text: 'Hà sẽ gửi báo giá trước thứ sáu. Tổng 999 triệu.' },
        { key: 'progress', text: 'Khách A hẹn gặp lúc 9 giờ.' },
        { key: 'unknown', text: 'Không có trong mẫu.' },
      ],
      decisions: ['Giữ giá cũ'],
      items: [{ title: 'Gửi báo giá', who: 'Hà', when: 'thứ sáu', seconds: 15 }],
    });
    const spy: ModelPort = {
      generate: async (_who, prompt) => {
        prompts.push(prompt.system);
        return { text: sectionAnswer, usage: { inputTokens: 100, outputTokens: 30 } };
      },
    };
    const out = await runMeetingSummary(deps({ model: spy }), orgId, asUser('recorder'), meetingId);
    expect(out).toMatchObject({ state: 'ready', errorCode: null });
    // The model was asked for the template's sections by key, with their hints; the headings are not its to write.
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('key "progress" (Kết quả công việc kỳ trước)');
    expect(prompts[0]).toContain('"sections"');
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: out.runId });
    const got = await runtime.query<{ draft: { summary: string; tainted: boolean; decisions: string[] } | null }>('meetings.result.get', { meetingId }, { actor: asUser('recorder'), orgId });
    // The foreign figure removed a sentence, the key the template lacks was dropped, the order is the template's, and the text is still the model's (tainted).
    expect(got.draft?.summary).toBe('Kết quả công việc kỳ trước\nKhách A hẹn gặp lúc 9 giờ.\n\nKế hoạch kỳ tới\nHà sẽ gửi báo giá trước thứ sáu.');
    expect(got.draft?.tainted).toBe(true);
    expect(got.draft?.decisions).toEqual(['Giữ giá cũ']);
  });

  it('stores a bare dash, not a copy of a decision, when a run on a template filled no section', async () => {
    const meetingId = await seedMeeting('recorder');
    await exec('recorder', 'meetings.minutes.set_template', { meetingId, summaryTemplate: 'customer' });
    const only = JSON.stringify({ sections: [], decisions: ['Giữ giá cũ'], items: [] });
    const out = await runMeetingSummary(deps({ model: model(only) }), orgId, asUser('recorder'), meetingId);
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: out.runId });
    const got = await runtime.query<{ draft: { summary: string; decisions: string[] } | null }>('meetings.result.get', { meetingId }, { actor: asUser('recorder'), orgId });
    expect(got.draft).toMatchObject({ summary: '-', decisions: ['Giữ giá cũ'] });
  });

  it('refuses to copy a result into a meeting whose template changed since the run, and a general run keeps its plain summary', async () => {
    const meetingId = await seedMeeting('recorder');
    const out = await runMeetingSummary(deps(), orgId, asUser('recorder'), meetingId);
    await exec('recorder', 'meetings.minutes.set_template', { meetingId, summaryTemplate: 'supplier' });
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: out.runId }))).toBe('SUMMARY_TEMPLATE_CHANGED');
    await exec('recorder', 'meetings.minutes.set_template', { meetingId, summaryTemplate: 'general' });
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: out.runId });
    const got = await runtime.query<{ draft: { summary: string } | null }>('meetings.result.get', { meetingId }, { actor: asUser('recorder'), orgId });
    expect(got.draft?.summary).toBe(`${SECRET_ANSWER}.`);
  });

  it('refuses a member without vy.use, a member who is not the recorder, another org and a switch that is off, before any model call and without a run', async () => {
    // A recorder whose vy.use was taken away by an owner: refused by run.start, after the recorder check and before any read of the transcript.
    const viewerMeeting = await seedMeeting('nouse');
    await exec('owner', 'kernel.member.permission.set', { userId: users.nouse, permission: 'vy.use', allowed: false });
    expect(await refuses(runMeetingSummary(deps(), orgId, asUser('nouse'), viewerMeeting))).toBe('VY_NOT_ALLOWED');
    // A viewer's role cannot ask for it at all (the role check of the status query).
    expect(await refuses(runMeetingSummary(deps(), orgId, asUser('viewer'), viewerMeeting))).toBe('FORBIDDEN');
    const mine = await seedMeeting('recorder');
    expect(await refuses(runMeetingSummary(deps(), orgId, asUser('attendee'), mine))).toBe('MEETING_NOT_FOUND');
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [orgId, randomUUID(), mine, users.attendee]);
    expect(await refuses(runMeetingSummary(deps(), orgId, asUser('attendee'), mine))).toBe('FORBIDDEN');
    // Another org's member names this org's meeting in their own org: no such meeting there.
    expect(await refuses(runMeetingSummary(deps(), otherOrgId, asUser('foreign'), mine))).toBe('MEETING_NOT_FOUND');
    setSummaryEnabled(false);
    expect(await refuses(runMeetingSummary(deps(), orgId, asUser('recorder'), mine))).toBe('SUMMARY_OFF');
    setSummaryEnabled(true);
    expect(await refuses(runMeetingSummary(deps({ model: null }), orgId, asUser('recorder'), mine))).toBe('SUMMARY_OFF');
    expect(modelCalls).toBe(0);
    for (const id of [viewerMeeting, mine]) expect(await runs(id)).toEqual([]);
  });

  it('refuses a meeting with no transcript and a run of another meeting\'s result', async () => {
    const empty = await seedMeeting('recorder', []);
    expect(await refuses(runMeetingSummary(deps(), orgId, asUser('recorder'), empty))).toBe('TRANSCRIPT_EMPTY');
    const a = await seedMeeting('recorder');
    const b = await seedMeeting('recorder');
    const done = await runMeetingSummary(deps(), orgId, asUser('recorder'), a);
    // The result of the run for a cannot be copied into b.
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId: b, runId: done.runId }))).toBe('SUMMARY_RESULT_NOT_FOUND');
  });

  it('leaves the run failed with a fixed code when the model never answers, aborts its signal at the deadline, and stores nothing to copy', async () => {
    const meetingId = await seedMeeting('recorder');
    const started = Date.now();
    let receivedSignal: AbortSignal | undefined;
    let abortedAtCall = true;
    let abortFired = false;
    const customModel: ModelPort = {
      generate: async (_who, _prompt, options) => {
        receivedSignal = options?.signal;
        abortedAtCall = receivedSignal?.aborted ?? true;
        receivedSignal?.addEventListener('abort', () => {
          abortFired = true;
        });
        return new Promise<never>(() => undefined);
      },
    };
    const out = await runMeetingSummary(deps({ model: customModel, timeoutMs: 150 }), orgId, asUser('recorder'), meetingId);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(abortedAtCall).toBe(false);
    expect(receivedSignal?.aborted).toBe(true);
    expect(abortFired).toBe(true);
    expect(out).toMatchObject({ state: 'failed', errorCode: 'SUMMARY_TIMEOUT' });
    expect(await runs(meetingId)).toEqual([{ status: 'failed', error_code: 'SUMMARY_TIMEOUT', subject_type: 'meeting', subject_id: meetingId, feature: 'meetings.summary' }]);
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: out.runId }))).toBe('SUMMARY_RESULT_NOT_READY');
  });

  it('names every other failure by a fixed code: a spent budget, an unusable answer, an empty one, a model that fails, a transcript over the cap', async () => {
    const meetingId = await seedMeeting('recorder');
    const code = async (port: ModelPort, id = meetingId) => (await runMeetingSummary(deps({ model: port }), orgId, asUser('recorder'), id)).errorCode;
    expect(await code({ generate: async () => { throw new AiBudgetExhaustedError('org', null); } })).toBe('AI_BUDGET_EXHAUSTED');
    expect(await code(model('xin lỗi, tôi không làm được'))).toBe('SUMMARY_UNPARSABLE');
    expect(await code(model('{"summary":"","decisions":[],"items":[]}'))).toBe('SUMMARY_EMPTY');
    expect(await code({ generate: async () => { throw new Error(`provider said: ${SECRET_LINE}`); } })).toBe('SUMMARY_FAILED');
    const long = await seedMeeting('recorder', Array.from({ length: 20 }, (_, i): [number, number, string] => [i * 10, i * 10 + 9, 'x'.repeat(3900)]));
    const before = modelCalls;
    expect(await code(model(answer), long)).toBe('SUMMARY_TOO_LONG');
    expect(modelCalls).toBe(before);
    // A failure's own message (which may quote the transcript) is never logged, only its fixed code.
    expect(logged.join('\n')).not.toContain('Bình Minh');
    expect(logged.join('\n')).toContain('SUMMARY_FAILED');
  });

  it('spends no rate on a member who is refused: only the recorder\'s own asks count against the org\'s few a minute', async () => {
    const meetingId = await seedMeeting('recorder');
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [orgId, randomUUID(), meetingId, users.attendee]);
    const budget = new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 1 });
    for (let i = 0; i < 3; i += 1) expect(await refuses(runMeetingSummary(deps({ budget }), orgId, asUser('attendee'), meetingId))).toBe('FORBIDDEN');
    expect((await runMeetingSummary(deps({ budget }), orgId, asUser('recorder'), meetingId)).state).toBe('ready');
    expect(modelCalls).toBe(1);
  });

  it('writes no refusal audit row on repeated status probes or refused summary calls (#2907)', async () => {
    const meetingId = await seedMeeting('recorder');
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [orgId, randomUUID(), meetingId, users.attendee]);
    const countAudits = async () =>
      Number((await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command IN ('meetings.summary.status', 'meetings.summary.start')`, [orgId])).rows[0]?.n ?? '0');
    const before = await countAudits();
    for (let i = 0; i < 3; i += 1) {
      expect(await runtime.query('meetings.summary.status', { meetingId }, { actor: asUser('attendee'), orgId })).toEqual({ meetingId, enabled: false, reason: 'not_recorder', state: 'none', runId: null, errorCode: null, copied: false });
      expect(await refuses(runMeetingSummary(deps(), orgId, asUser('attendee'), meetingId))).toBe('FORBIDDEN');
      expect(await refuses(runMeetingSummary(deps(), orgId, asUser('viewer'), meetingId))).toBe('FORBIDDEN');
    }
    setSummaryEnabled(false);
    for (let i = 0; i < 2; i += 1) {
      expect(await runtime.query('meetings.summary.status', { meetingId }, { actor: asUser('recorder'), orgId })).toEqual({ meetingId, enabled: false, reason: 'off', state: 'none', runId: null, errorCode: null, copied: false });
      expect(await refuses(runMeetingSummary(deps(), orgId, asUser('recorder'), meetingId))).toBe('SUMMARY_OFF');
    }
    expect(await countAudits()).toBe(before);
  });

  it('does not copy a result past its expiry', async () => {
    const meetingId = await seedMeeting('recorder');
    const out = await runMeetingSummary(deps(), orgId, asUser('recorder'), meetingId);
    await sqlAdmin(`UPDATE ludy_kernel.member_vy_result SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE org_id = $1 AND run_id = $2`, [orgId, out.runId]);
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: out.runId }))).toBe('SUMMARY_RESULT_NOT_FOUND');
  });

  it('does not cancel a transcription of the recorder that is still running, and summarizes another meeting meanwhile (one live Vy run per feature, #3029)', async () => {
    const meetingId = await seedMeeting('recorder');
    const other = await seedMeeting('recorder');
    const live = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', { feature: 'meetings.transcribe', subjectType: 'meeting', subjectId: other });
    const before = modelCalls;
    // The summary of another meeting runs and finishes; the transcription is not touched.
    expect((await runMeetingSummary(deps(), orgId, asUser('recorder'), meetingId)).state).toBe('ready');
    expect(modelCalls).toBe(before + 1);
    const state = await sqlAdmin<{ status: string; error: string | null }>('SELECT status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2', [orgId, live.runId]);
    expect(state.rows[0]).toEqual({ status: 'running', error: null });
  });

  it('refuses a summary of a meeting whose own transcription is still running, and starts once it has finished', async () => {
    const meetingId = await seedMeeting('recorder');
    const live = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', { feature: 'meetings.transcribe', subjectType: 'meeting', subjectId: meetingId });
    const before = modelCalls;
    expect(await refuses(runMeetingSummary(deps(), orgId, asUser('recorder'), meetingId))).toBe('TRANSCRIBE_RUNNING');
    expect(modelCalls).toBe(before);
    await sqlAdmin(`UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now() WHERE org_id = $1 AND id = $2`, [orgId, live.runId]);
    expect((await runMeetingSummary(deps(), orgId, asUser('recorder'), meetingId)).state).toBe('ready');
  });

  it('a summary start stamps the meeting\'s recording as used, so a joined one is no longer replaced by a late upload (#3187)', async () => {
    const meetingId = await seedMeeting('recorder');
    const used = () => admin((c) => c.query<{ used: boolean }>('SELECT audio_used_at IS NOT NULL AS used FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingId]));
    expect((await used()).rows[0]?.used).toBe(false);
    await exec('recorder', 'meetings.summary.start', { meetingId });
    expect((await used()).rows[0]?.used).toBe(true);
  });

  it('is rate limited per member, one at a time', async () => {
    const meetingId = await seedMeeting('recorder');
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 100 });
    expect((await runMeetingSummary(deps({ budget }), orgId, asUser('recorder'), meetingId)).state).toBe('ready');
    expect(await refuses(runMeetingSummary(deps({ budget }), orgId, asUser('recorder'), meetingId))).toBe('SUMMARY_BUSY');
  });
});
