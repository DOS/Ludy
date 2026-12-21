// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of meetings.translation.copy_result (#10893) on a real database with a fake model: a reader who is not the recorder serializes with the recorder's publish through the shared
// lock of the published lines (never a row lock the UPDATE policy would silently skip), two copies of the same summary run serialize instead of failing on the unique row, a kept
// transcript part is carried forward only while its line still has the text it translated, an expired result fails closed, and the rows stay the member's own.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, defineQuery } from '@ludy/kernel-runtime';
import { lineHash, meetingsCommands, meetingsQueries, setSummaryEnabled, setTranslationTargets } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingTranslation, runTranscriptTranslation, type MeetingTranslationDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// The test's own read of the table, in the caller's own context: what row security shows that actor.
const rowsQuery = defineQuery({
  name: 'test.translate_hardening.rows',
  input: z.object({ meetingId: z.string() }),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input): Promise<number> => {
    const rows = await ctx.trx.selectFrom('ludy_meetings.translation').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).execute();
    return rows.length;
  },
});

suite('meetings.translation.copy_result hardening (#10893)', () => {
  const dbName = `ludy_test_translate_hardening_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown, org = orgId) => runtime.execute<O>(name, input, { actor: asUser(who), orgId: org });
  const query = <O = unknown>(who: string, name: string, input: unknown = {}, org = orgId) => runtime.query<O>(name, input, { actor: asUser(who), orgId: org });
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

  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))));
  afterEach(async () => {
    logged.length = 0;
    setSummaryEnabled(true);
    setTranslationTargets([]);
    await sqlAdmin(`UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now(), error = 'RUN_CANCELLED' WHERE org_id = $1 AND status = 'running'`, [orgId]);
  });

  // A model that translates by prefixing "English: "; `during` runs inside the call (to change the text while the model works).
  const translating = (during?: () => Promise<void>): ModelPort => ({
    generate: async (_who, prompt) => {
      if (during) await during();
      const data = /<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-[0-9a-f]+>/.exec(prompt.user)?.[1] ?? '[]';
      const segments = (JSON.parse(data) as Array<{ n: number; text: string }>).map((s) => ({ n: s.n, text: `English: ${s.text}` }));
      return { text: JSON.stringify({ segments }), usage: { inputTokens: 100, outputTokens: 60 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingTranslationDeps> = {}): MeetingTranslationDeps => ({
    runtime,
    model: translating(),
    meter: () => meter,
    budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }),
    timeoutMs: 5000,
    ...over,
  });

  async function seedMeeting(org = orgId): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp tuần', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [org, meetingId, users.recorder],
    );
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [org, randomUUID(), meetingId, users.attendee]);
    return meetingId;
  }
  async function seedPublishedSummary(): Promise<string> {
    const meetingId = await seedMeeting();
    await exec('recorder', 'meetings.summary.save', { meetingId, summary: 'Chốt báo giá 1.250.000 cho khách A trong tuần này.', decisions: ['Giữ giá cũ cho khách A'] });
    await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });
    return meetingId;
  }
  async function seedLines(meetingId: string, texts: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const [i, text] of texts.entries()) {
      const id = randomUUID();
      ids.push(id);
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, $4, $5, 'Người nói 1', $6, 'published')`,
        [orgId, id, meetingId, i * 25, i * 25 + 24, text],
      );
    }
    return ids;
  }
  const storedRows = async (meetingId: string) =>
    (await sqlAdmin<{ member_user_id: string; kind: string; body: Array<{ k: string; h: string }> }>('SELECT member_user_id, kind, body FROM ludy_meetings.translation WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId])).rows;
  // The summary run of a reader, left uncopied: the model's answer stays in the member's result for copy_result to keep.
  async function summaryRun(who: string, meetingId: string): Promise<string> {
    const done = await runMeetingTranslation(deps(), orgId, asUser(who), meetingId, 'published');
    await sqlAdmin('DELETE FROM ludy_meetings.translation WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    if (!done.runId) throw new Error('Expected summary translation runId');
    return done.runId;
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
    const appPool = createPool({ connectionString: url.toString(), max: 6 });
    pools.push(appPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, rowsQuery] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    setSummaryEnabled(true);
    for (const key of ['owner', 'recorder', 'attendee', 'outsider', 'stranger']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'translate-hardening', subject: key, email: `${key}@translate-hardening.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Dịch Cứng')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('stranger'), 'Công ty Khác')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.recorder, users.attendee, users.outsider]);
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [otherOrgId, users.recorder]);
  }, 300_000);

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    setSummaryEnabled(false);
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('a reader who is not the recorder waits for the published lines lock a publish holds, then keeps the copy', async () => {
    const meetingId = await seedPublishedSummary();
    const runId = await summaryRun('attendee', meetingId);
    const key = `meetings.lines:${orgId.toLowerCase()}:${meetingId.toLowerCase()}`;
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [key]);
      let settled = false;
      const copy = exec('attendee', 'meetings.translation.copy_result', { meetingId, runId }).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(settled).toBe(false);
      await holder.query('COMMIT');
      await expect(copy).resolves.toMatchObject({ meetingId, stage: 'published' });
    } finally {
      await holder.end();
    }
    const rows = await storedRows(meetingId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.member_user_id).toBe(users.attendee);
  });

  it('two copies of the same summary run at once serialize: both succeed and one row is kept', async () => {
    const meetingId = await seedPublishedSummary();
    const runId = await summaryRun('attendee', meetingId);
    const results = await Promise.allSettled([
      exec('attendee', 'meetings.translation.copy_result', { meetingId, runId }),
      exec('attendee', 'meetings.translation.copy_result', { meetingId, runId }),
      exec('attendee', 'meetings.translation.copy_result', { meetingId, runId }),
    ]);
    for (const r of results) expect(r.status).toBe('fulfilled');
    expect((await storedRows(meetingId)).filter((r) => r.kind === 'summary')).toHaveLength(1);
  });

  it('an expired result fails closed, and a result is the member\'s own (another member, another org)', async () => {
    const meetingId = await seedPublishedSummary();
    const runId = await summaryRun('attendee', meetingId);
    expect(await refuses(exec('outsider', 'meetings.translation.copy_result', { meetingId, runId }))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.translation.copy_result', { meetingId, runId }))).toBe('TRANSLATION_RESULT_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.translation.copy_result', { meetingId, runId }, otherOrgId))).not.toBeNull();
    await sqlAdmin(`UPDATE ludy_kernel.member_vy_result SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
    expect(await refuses(exec('attendee', 'meetings.translation.copy_result', { meetingId, runId }))).toBe('TRANSLATION_RESULT_NOT_FOUND');
    expect(await storedRows(meetingId)).toEqual([]);
  });

  it('a kept transcript part whose line changed since is dropped, never carried forward with the old translation', async () => {
    const meetingId = await seedMeeting();
    const [first, second] = await seedLines(meetingId, ['Dòng một: doanh thu 1.000.000 đồng.', 'Dòng hai: khách mới 12 người.']);
    await runTranscriptTranslation(deps(), orgId, asUser('attendee'), meetingId);
    expect((await storedRows(meetingId)).find((r) => r.kind === 'transcript')?.body).toHaveLength(2);
    // Both lines change; while the model translates them, the first changes once more, so its new part is stale and its old kept part is of an older text still.
    await sqlAdmin('UPDATE ludy_meetings.transcript_segment SET text = $3 WHERE org_id = $1 AND id = $2', [orgId, first, 'Dòng một sửa: doanh thu 2.000.000 đồng.']);
    await sqlAdmin('UPDATE ludy_meetings.transcript_segment SET text = $3 WHERE org_id = $1 AND id = $2', [orgId, second, 'Dòng hai sửa: khách mới 15 người.']);
    const racing = translating(async () => {
      await sqlAdmin('UPDATE ludy_meetings.transcript_segment SET text = $3 WHERE org_id = $1 AND id = $2', [orgId, first, 'Dòng một sửa lần hai: doanh thu 3.000.000 đồng.']);
    });
    await runTranscriptTranslation(deps({ model: racing }), orgId, asUser('attendee'), meetingId);
    const lines = (await sqlAdmin<{ id: string; text: string }>('SELECT id, text FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId])).rows;
    const textOf = new Map(lines.map((l) => [l.id, l.text]));
    const body = (await storedRows(meetingId)).find((r) => r.kind === 'transcript')?.body ?? [];
    expect(body.map((p) => p.k)).toContain(second);
    expect(body.map((p) => p.k)).not.toContain(first);
    for (const part of body) expect(part.h).toBe(lineHash(textOf.get(part.k) ?? ''));
    // Row security: the parts are the attendee's alone.
    expect(await query<number>('attendee', 'test.translate_hardening.rows', { meetingId })).toBe(1);
    expect(await query<number>('recorder', 'test.translate_hardening.rows', { meetingId })).toBe(0);
    expect(await query<number>('owner', 'test.translate_hardening.rows', { meetingId })).toBe(0);
  });
});
