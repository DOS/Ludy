// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for #6190 slice 2 (Vy look-alike mishearing suggestions on a click):
//   - recorder only (non-recorder gets reason 'not_recorder' / 403 FORBIDDEN, outsider/unreadable gets 404 MEETING_NOT_FOUND)
//   - draft transcript required ('not_draft' / 409 TRANSCRIPT_NOT_DRAFT for published-only or empty transcript)
//   - AI off, vy.use denied, kill switch paused, and exhausted monthly budget refuse cleanly with 0 model calls
//   - pre-click estimate returns token and USD cost estimate when configured
//   - metered call verifies suggestions against real draft word_matches, drops fabricated tokens, stores counts-only result and ids-only audit, never leaks CANARY meeting text
//   - applying a suggested look-alike token via replace_word updates only ticked segments with `to` while preserving segment times
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingWordLookalikes, wordLookalikesStatusOf, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_TEXT = 'CANARY_OTHER_MEETING_LOOKALIKE_999111';

suite('Vy look-alike mishearing suggestions on PostgreSQL (#6190 slice 2)', () => {
  const dbName = `ludy_test_word_lookalikes_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const asMfa = (who: string) => ({
    type: 'user' as const,
    userId: users[who] as string,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const refuses = (promise: Promise<unknown>) =>
    promise.then(() => null, (error: unknown) => (error as { code?: string; status?: number }) ?? { code: 'ERR' });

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
  const waitForBlockedLock = async (blockerPid: number): Promise<void> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await sqlAdmin<{ waiting: number }>(
        `SELECT count(*)::int AS waiting
         FROM pg_catalog.pg_stat_activity a
         WHERE a.datname = current_database()
           AND $1::int = ANY(pg_catalog.pg_blocking_pids(a.pid))`,
        [blockerPid],
      );
      if ((waiting.rows[0]?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for concurrent command to block on lock');
  };

  let modelCalls = 0;
  let modelReply = '';
  let lastPrompt: { system: string; user: string; feature?: string | undefined } | null = null;
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))),
  );

  afterEach(() => {
    logged.length = 0;
    modelCalls = 0;
    lastPrompt = null;
    setSummaryEnabled(true);
  });

  const model: ModelPort = {
    generate: async (_who, prompt) => {
      modelCalls += 1;
      lastPrompt = prompt;
      return { text: modelReply, usage: { inputTokens: 320, outputTokens: 45 } };
    },
  };
  const noopMeter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const statusDeps = (over: { model?: ModelPort | null; price?: { inputPerMTok: string; outputPerMTok: string } } = {}) => ({
    runtime,
    model: 'model' in over ? (over.model ?? null) : model,
    meter: () => noopMeter,
    price: over.price,
  });
  const runDeps = (over: Partial<MeetingSummaryDeps> = {}): MeetingSummaryDeps => ({
    runtime,
    model,
    meter: () => noopMeter,
    budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }),
    timeoutMs: 2000,
    ...over,
  });

  async function seedMeeting(opts: { stage?: 'draft' | 'published'; empty?: boolean; recorder?: string; texts?: readonly string[] } = {}) {
    const recorderKey = opts.recorder ?? 'recorder';
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp thử gợi ý từ', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users[recorderKey]],
    );
    if (!opts.empty) {
      const stage = opts.stage ?? 'draft';
      const texts =
        opts.texts !== undefined
          ? opts.texts
          : recorderKey === 'otherRecorder'
          ? [CANARY_TEXT]
          : ['Crove là sản phẩm chính.', 'Khách hỏi về Cơ rốp sáng nay.', 'Bản Cờ rốp cũng cần sửa.', 'Ngoài ra có Cơ rốp ở cuối.'];
      for (let i = 0; i < texts.length; i++) {
        await sqlAdmin(
          `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
           VALUES ($1, $2, $3, 'Lan', $4, $5, $6, $7, false)`,
          [orgId, randomUUID(), meetingId, texts[i], i * 10, i * 10 + 9, stage],
        );
      }
    }
    return meetingId;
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
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'recorder', 'reader', 'otherRecorder']) {
      users[key] = await upsertIdentity(db, { issuer: 'lookalikes', subject: key, email: `${key}@lookalikes.test`, name: key });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Lookalikes')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`,
      [orgId, users.recorder, users.reader, users.otherRecorder],
    );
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

  it('enforces recorder-only, draft-only, AI off, vy.use, kill switch, and budget checks with 0 model calls', async () => {
    const draftId = await seedMeeting({ stage: 'draft' });
    const publishedId = await seedMeeting({ stage: 'published' });
    const emptyId = await seedMeeting({ empty: true });

    // Non-recorder member in an org-visible meeting sees not_recorder / 403 FORBIDDEN.
    expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('reader'), draftId)).toEqual({
      meetingId: draftId,
      available: false,
      reason: 'not_recorder',
      estimate: null,
    });
    expect(await refuses(runMeetingWordLookalikes(runDeps(), orgId, asUser('reader'), { meetingId: draftId, from: 'Crôp', to: 'Crove' }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    // Published-only and empty transcripts refuse cleanly.
    expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), publishedId)).toMatchObject({ available: false, reason: 'not_draft' });
    expect(await refuses(runMeetingWordLookalikes(runDeps(), orgId, asUser('recorder'), { meetingId: publishedId, from: 'Crôp', to: 'Crove' }))).toMatchObject({
      code: 'TRANSCRIPT_NOT_DRAFT',
      status: 409,
    });
    expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), emptyId)).toMatchObject({ available: false, reason: 'not_draft' });

    // AI off (both switch and null model) returns reason 'off' and refuses with SUMMARY_OFF.
    setSummaryEnabled(false);
    expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'off', estimate: null });
    expect(await refuses(runMeetingWordLookalikes(runDeps(), orgId, asUser('recorder'), { meetingId: draftId, from: 'Crôp', to: 'Crove' }))).toMatchObject({
      code: 'SUMMARY_OFF',
      status: 422,
    });
    setSummaryEnabled(true);
    expect(await wordLookalikesStatusOf(statusDeps({ model: null }), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'off', estimate: null });

    // Pre-click budget estimate when enabled & priced (outputTokens matches WORD_LOOKALIKES_MAX_OUTPUT_TOKENS = 200).
    const pricedStatus = await wordLookalikesStatusOf(statusDeps({ price: { inputPerMTok: '0.5', outputPerMTok: '1.5' } }), orgId, asUser('recorder'), draftId);
    expect(pricedStatus.available).toBe(true);
    expect(pricedStatus.estimate).not.toBeNull();
    expect(pricedStatus.estimate?.inputTokens).toBeGreaterThanOrEqual(400);
    expect(pricedStatus.estimate?.outputTokens).toBe(200);
    expect(pricedStatus.estimate?.cost).not.toBeNull();

    // Live transcription refuses status with 'transcribing' and run with TRANSCRIBE_RUNNING (0 model calls).
    const liveTranscribe = await runtime.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'meetings.transcribe', subjectType: 'meeting', subjectId: draftId }, { actor: asUser('recorder'), orgId });
    try {
      expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({
        available: false,
        reason: 'transcribing',
        estimate: null,
      });
      expect(await refuses(runMeetingWordLookalikes(runDeps(), orgId, asUser('recorder'), { meetingId: draftId, from: 'Crôp', to: 'Crove' }))).toMatchObject({
        code: 'TRANSCRIBE_RUNNING',
        status: 409,
      });
    } finally {
      await runtime.execute('kernel.member_vy.run.cancel', { runId: liveTranscribe.runId }, { actor: asUser('recorder'), orgId });
    }

    // vy.use denial
    await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
    try {
      expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'forbidden' });
      expect(await refuses(runMeetingWordLookalikes(runDeps(), orgId, asUser('recorder'), { meetingId: draftId, from: 'Crôp', to: 'Crove' }))).toMatchObject({
        code: 'VY_NOT_ALLOWED',
        status: 403,
      });
    } finally {
      await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
    }

    // Kill switch on module 'meetings'
    const engaged = await runtime.execute<{ killSwitchId: string }>('kernel.agent.kill_switch.engage', { scope: 'module', target: 'meetings' }, { actor: asMfa('owner'), orgId });
    try {
      expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'paused' });
      expect(await refuses(runMeetingWordLookalikes(runDeps(), orgId, asUser('recorder'), { meetingId: draftId, from: 'Crôp', to: 'Crove' }))).toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });
    } finally {
      await runtime.execute('kernel.agent.kill_switch.release', { id: engaged.killSwitchId }, { actor: asMfa('owner'), orgId });
    }

    // Hard budget exhausted
    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', '0', 80, true, $2)`,
      [orgId, users.owner],
    );
    try {
      expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'budget' });
      expect(await refuses(runMeetingWordLookalikes(runDeps(), orgId, asUser('recorder'), { meetingId: draftId, from: 'Crôp', to: 'Crove' }))).toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });
    } finally {
      await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
    }

    expect(modelCalls).toBe(0);
  });

  it('says a draft the run would refuse is too long before the click, counting the bytes the agent counts, and prices the estimate on them (#7567)', async () => {
    // A line of 1,500 three-byte letters is 4,500 bytes: the old count (octet_length capped at 4,000, plus 32) let 14 of them through as 56 KB while the run reads 63 KB and refuses at 60 KB.
    const line = 'ộ'.repeat(1_500);
    const fits = await seedMeeting({ texts: Array.from({ length: 12 }, () => line) });
    const tooLong = await seedMeeting({ texts: Array.from({ length: 14 }, () => line) });

    const ok = await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), fits);
    expect(ok).toMatchObject({ available: true, reason: null });
    // 12 lines of 4,500 bytes plus their prefixes, the instruction and the header, at two bytes a token and the fixed 400.
    expect(ok.estimate?.inputTokens).toBeGreaterThan((12 * 4_500) / 2 + 400);

    expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), tooLong)).toEqual({ meetingId: tooLong, available: false, reason: 'too_long', estimate: null });
    // The run route refuses the same draft before it starts a run, and the model is never called.
    const calls = modelCalls;
    expect(await refuses(runMeetingWordLookalikes(runDeps(), orgId, asUser('recorder'), { meetingId: tooLong, from: 'Crôp', to: 'Crove' }))).toMatchObject({ code: 'WORD_LOOKALIKES_TOO_LONG', status: 422 });
    expect(modelCalls).toBe(calls);
  });

  it('says a draft of far too many lines, or of far too many stored bytes, is too long from the size alone (#7630)', async () => {
    // 6,001 lines are more than the cap can hold at the least bytes a line takes; 130 lines of 4,000 letters are over eight times the cap in stored bytes. Neither is loaded to be counted.
    const manyLines = await seedMeeting({ texts: [] });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
       SELECT $1, gen_random_uuid(), $2, 'Lan', 'a', g, g, 'draft', false FROM generate_series(1, 6001) AS g`,
      [orgId, manyLines],
    );
    const manyBytes = await seedMeeting({ texts: [] });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
       SELECT $1, gen_random_uuid(), $2, 'Lan', pg_catalog.repeat('a', 4000), g, g, 'draft', false FROM generate_series(1, 130) AS g`,
      [orgId, manyBytes],
    );
    expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), manyLines)).toEqual({ meetingId: manyLines, available: false, reason: 'too_long', estimate: null });
    expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), manyBytes)).toEqual({ meetingId: manyBytes, available: false, reason: 'too_long', estimate: null });
  });

  it('verifies look-alikes against real draft lines, stores counts only, keeps CANARY isolated, and applies ticked suggestion cleanly', async () => {
    const meetingId = await seedMeeting({ stage: 'draft' });
    await seedMeeting({ stage: 'draft', recorder: 'otherRecorder' });

    modelReply = JSON.stringify({ tokens: ['Cơ rốp', 'Từ bịa ra', 'Cờ rốp'] });
    const answer = await runMeetingWordLookalikes(runDeps(), orgId, asUser('recorder'), { meetingId, from: 'Crôp', to: 'Crove' });

    expect(modelCalls).toBe(1);
    expect(lastPrompt?.user).not.toContain(CANARY_TEXT);
    expect(answer.state).toBe('ready');
    expect(answer.dropped).toBe(1);
    expect(answer.suggestions.map((s) => ({ token: s.token, count: s.matches.length }))).toEqual([
      { token: 'Cơ rốp', count: 2 },
      { token: 'Cờ rốp', count: 1 },
    ]);

    // Stored member_vy_result and audit_event hold counts/ids only, never words or transcript text.
    const results = await sqlAdmin<{ body: string; status: string }>(
      `SELECT r.body, r.status FROM ludy_kernel.member_vy_result r
       JOIN ludy_kernel.ai_run a ON a.org_id = r.org_id AND a.id = r.run_id
       WHERE r.org_id = $1 AND a.feature = 'meetings.word_lookalikes'
       ORDER BY r.created_at DESC LIMIT 1`,
      [orgId],
    );
    expect(results.rows[0]?.status).toBe('ready');
    expect(JSON.parse(results.rows[0]?.body ?? '{}')).toEqual({ v: 1, suggestions: 2, dropped: 1 });

    const audits = await sqlAdmin<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.transcript.word_lookalikes_start'`,
      [orgId],
    );
    const serialized = JSON.stringify(audits.rows);
    expect(serialized).not.toContain('Cơ rốp');
    expect(serialized).not.toContain('Cờ rốp');
    expect(serialized).not.toContain('Crove');

    // Recorder applies ONLY the first match of 'Cơ rốp' via replace_word; times remain preserved.
    const coRop = answer.suggestions[0]!;
    const before = await sqlAdmin<{ id: string; text: string; start_seconds: string }>(
      `SELECT id, text, start_seconds::text FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2 ORDER BY start_seconds`,
      [orgId, meetingId],
    );
    await runtime.execute(
      'meetings.transcript.replace_word',
      { meetingId, from: coRop.token, to: 'Crove', segments: [{ segmentId: coRop.matches[0]!.segmentId, version: coRop.matches[0]!.version }] },
      { actor: asUser('recorder'), orgId },
    );
    const after = await sqlAdmin<{ id: string; text: string; start_seconds: string }>(
      `SELECT id, text, start_seconds::text FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2 ORDER BY start_seconds`,
      [orgId, meetingId],
    );
    expect(after.rows.map((r) => r.text)).toEqual([
      'Crove là sản phẩm chính.',
      'Khách hỏi về Crove sáng nay.',
      'Bản Cờ rốp cũng cần sửa.',
      'Ngoài ra có Cơ rốp ở cuối.',
    ]);
    expect(after.rows.map((r) => r.start_seconds)).toEqual(before.rows.map((r) => r.start_seconds));
  });

  it('evaluates cheap status gates (off, transcribing, forbidden) before oversized transcript reads (#10552)', async () => {
    const hugeId = await seedMeeting({ texts: [] });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
       SELECT $1, gen_random_uuid(), $2, 'Lan', 'a', g, g, 'draft', false FROM generate_series(1, 6001) AS g`,
      [orgId, hugeId],
    );

    // AI off short-circuits before oversized/body byte checks.
    setSummaryEnabled(false);
    expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), hugeId)).toEqual({
      meetingId: hugeId,
      available: false,
      reason: 'off',
      estimate: null,
    });
    setSummaryEnabled(true);

    // Live transcription short-circuits before oversized/body byte checks.
    const liveTranscribe = await runtime.execute<{ runId: string }>(
      'kernel.member_vy.run.start',
      { feature: 'meetings.transcribe', subjectType: 'meeting', subjectId: hugeId },
      { actor: asUser('recorder'), orgId },
    );
    try {
      expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), hugeId)).toEqual({
        meetingId: hugeId,
        available: false,
        reason: 'transcribing',
        estimate: null,
      });
    } finally {
      await runtime.execute('kernel.member_vy.run.cancel', { runId: liveTranscribe.runId }, { actor: asUser('recorder'), orgId });
    }

    // vy.use denial short-circuits before oversized/body byte checks.
    await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
    try {
      expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), hugeId)).toEqual({
        meetingId: hugeId,
        available: false,
        reason: 'forbidden',
        estimate: null,
      });
    } finally {
      await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
    }

    // Once cheap gates pass, the oversized draft reports too_long.
    expect(await wordLookalikesStatusOf(statusDeps(), orgId, asUser('recorder'), hugeId)).toEqual({
      meetingId: hugeId,
      available: false,
      reason: 'too_long',
      estimate: null,
    });
  });

  it('refuses direct word_lookalikes_start on oversized drafts and Vy denials without creating any Vy run (#10552)', async () => {
    const line = 'ộ'.repeat(1_500);
    const tooLongBytes = await seedMeeting({ texts: Array.from({ length: 14 }, () => line) });
    const tooManyLines = await seedMeeting({ texts: [] });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
       SELECT $1, gen_random_uuid(), $2, 'Lan', 'a', g, g, 'draft', false FROM generate_series(1, 6001) AS g`,
      [orgId, tooManyLines],
    );
    const normalDraft = await seedMeeting({ stage: 'draft' });

    const runCountBefore = Number(
      (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.ai_run WHERE org_id = $1 AND feature = 'meetings.word_lookalikes'", [orgId])).rows[0]?.n ?? '0',
    );

    expect(
      await refuses(runtime.execute('meetings.transcript.word_lookalikes_start', { meetingId: tooLongBytes }, { actor: asUser('recorder'), orgId })),
    ).toMatchObject({ code: 'WORD_LOOKALIKES_TOO_LONG', status: 422 });
    expect(
      await refuses(runtime.execute('meetings.transcript.word_lookalikes_start', { meetingId: tooManyLines }, { actor: asUser('recorder'), orgId })),
    ).toMatchObject({ code: 'WORD_LOOKALIKES_TOO_LONG', status: 422 });

    await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
    try {
      expect(
        await refuses(runtime.execute('meetings.transcript.word_lookalikes_start', { meetingId: normalDraft }, { actor: asUser('recorder'), orgId })),
      ).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    } finally {
      await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
    }

    const runCountAfter = Number(
      (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.ai_run WHERE org_id = $1 AND feature = 'meetings.word_lookalikes'", [orgId])).rows[0]?.n ?? '0',
    );
    expect(runCountAfter).toBe(runCountBefore);
  });

  it('serializes concurrent word_lookalikes_start on the same or different meetings with VY_RUN_BUSY and zero RUN_SUPERSEDED (#10552)', async () => {
    const meetingA = await seedMeeting({ stage: 'draft' });
    const meetingB = await seedMeeting({ stage: 'draft' });
    const countBefore = Number(
      (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.ai_run WHERE org_id = $1 AND feature = 'meetings.word_lookalikes'", [orgId])).rows[0]?.n ?? '0',
    );

    // Same-meeting concurrent starts serialize: one succeeds, one fails with VY_RUN_BUSY.
    const startMeeting = (id: string) =>
      runtime.execute<{ meetingId: string; runId: string }>('meetings.transcript.word_lookalikes_start', { meetingId: id }, { actor: asUser('recorder'), orgId });
    const settledSame = await Promise.allSettled([startMeeting(meetingA), startMeeting(meetingA)]);
    const fulfilledSame = settledSame.filter((r): r is PromiseFulfilledResult<{ meetingId: string; runId: string }> => r.status === 'fulfilled');
    const rejectedSame = settledSame.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(fulfilledSame).toHaveLength(1);
    expect(rejectedSame).toHaveLength(1);
    expect(rejectedSame[0]?.reason).toMatchObject({ code: 'VY_RUN_BUSY', status: 409 });

    const liveRunId = fulfilledSame[0]!.value.runId;
    try {
      const runs = await sqlAdmin<{ id: string; status: string; error: string | null }>(
        "SELECT id, status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND feature = 'meetings.word_lookalikes' ORDER BY started_at DESC",
        [orgId],
      );
      expect(runs.rows.length - countBefore).toBe(1);
      expect(runs.rows.some((r) => r.error === 'RUN_SUPERSEDED')).toBe(false);
      expect(runs.rows[0]).toMatchObject({ id: liveRunId, status: 'running' });

      // Route wrapper surfaces VY_RUN_BUSY as WORD_LOOKALIKES_BUSY with 0 model calls.
      const busyAnswer = await runMeetingWordLookalikes(runDeps(), orgId, asUser('recorder'), { meetingId: meetingA, from: 'Crôp', to: 'Crove' });
      expect(busyAnswer).toEqual({ state: 'failed', errorCode: 'WORD_LOOKALIKES_BUSY', suggestions: [], dropped: 0 });
      expect(modelCalls).toBe(0);
    } finally {
      await runtime.execute('kernel.member_vy.run.cancel', { runId: liveRunId }, { actor: asUser('recorder'), orgId });
    }

    // Cross-meeting concurrent starts by the same recorder also serialize: one succeeds, one fails with VY_RUN_BUSY, zero RUN_SUPERSEDED.
    const countBeforeCross = Number(
      (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.ai_run WHERE org_id = $1 AND feature = 'meetings.word_lookalikes'", [orgId])).rows[0]?.n ?? '0',
    );
    const settledCross = await Promise.allSettled([startMeeting(meetingA), startMeeting(meetingB)]);
    const fulfilledCross = settledCross.filter((r): r is PromiseFulfilledResult<{ meetingId: string; runId: string }> => r.status === 'fulfilled');
    const rejectedCross = settledCross.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilledCross).toHaveLength(1);
    expect(rejectedCross).toHaveLength(1);
    expect(rejectedCross[0]?.reason).toMatchObject({ code: 'VY_RUN_BUSY', status: 409 });
    const crossRunId = fulfilledCross[0]!.value.runId;
    try {
      const runs = await sqlAdmin<{ id: string; status: string; error: string | null }>(
        "SELECT id, status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND feature = 'meetings.word_lookalikes' ORDER BY started_at DESC",
        [orgId],
      );
      expect(runs.rows.length - countBeforeCross).toBe(1);
      expect(runs.rows.some((r) => r.error === 'RUN_SUPERSEDED')).toBe(false);
    } finally {
      await runtime.execute('kernel.member_vy.run.cancel', { runId: crossRunId }, { actor: asUser('recorder'), orgId });
    }
  });

  it('re-verifies recorder ownership and text retention under lock in word_lookalikes_start (#10552)', async () => {
    const runCountBefore = Number(
      (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.ai_run WHERE org_id = $1 AND feature = 'meetings.word_lookalikes'", [orgId])).rows[0]?.n ?? '0',
    );
    const startLockKey = `meetings.word_lookalikes.start:${orgId.toLowerCase()}:${(users.recorder as string).toLowerCase()}`;

    // Case 1: recorder transfers while word_lookalikes_start waits on the start advisory lock -> 403 FORBIDDEN on still-readable org meeting.
    const transferredId = await seedMeeting({ stage: 'draft' });
    const blocker1 = new pg.Client({ connectionString: adminUrl });
    await blocker1.connect();
    try {
      const pid1 = (await blocker1.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
      await blocker1.query('BEGIN');
      await blocker1.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [startLockKey]);
      await blocker1.query('UPDATE ludy_meetings.meeting SET recorder_user_id = $3 WHERE org_id = $1 AND id = $2', [orgId, transferredId, users.otherRecorder]);
      const pending = refuses(runtime.execute('meetings.transcript.word_lookalikes_start', { meetingId: transferredId }, { actor: asUser('recorder'), orgId }));
      await waitForBlockedLock(pid1);
      await blocker1.query('COMMIT');
      expect(await pending).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    } finally {
      await blocker1.query('ROLLBACK').catch(() => undefined);
      await blocker1.end();
    }

    // Case 2: text retention expires while word_lookalikes_start waits on the start advisory lock -> 404 MEETING_NOT_FOUND.
    const expiredId = await seedMeeting({ stage: 'draft' });
    const blocker2 = new pg.Client({ connectionString: adminUrl });
    await blocker2.connect();
    try {
      const pid2 = (await blocker2.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
      await blocker2.query('BEGIN');
      await blocker2.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [startLockKey]);
      await blocker2.query(
        "UPDATE ludy_meetings.meeting SET text_retention_date = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1) WHERE org_id = $1 AND id = $2",
        [orgId, expiredId],
      );
      const pending = refuses(runtime.execute('meetings.transcript.word_lookalikes_start', { meetingId: expiredId }, { actor: asUser('recorder'), orgId }));
      await waitForBlockedLock(pid2);
      await blocker2.query('COMMIT');
      expect(await pending).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    } finally {
      await blocker2.query('ROLLBACK').catch(() => undefined);
      await blocker2.end();
    }

    const runCountAfter = Number(
      (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.ai_run WHERE org_id = $1 AND feature = 'meetings.word_lookalikes'", [orgId])).rows[0]?.n ?? '0',
    );
    expect(runCountAfter).toBe(runCountBefore);
  });
});
