// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for #6565 Slice 2 (Vy guest-aware speaker guessing):
//   - recorder only (non-recorder gets reason 'not_recorder' / 403 FORBIDDEN)
//   - draft transcript with generic speaker labels required ('not_draft' / 'no_targets')
//   - AI off, vy.use denied, kill switch paused, and exhausted monthly budget refuse cleanly with 0 model calls
//   - pre-click estimate returns token and USD cost estimate when configured
//   - unconditional ticket.refund() on model throw, abort, unparsable output, or empty/unusable output (only usable ready guesses consume the rate-limit slot)
//   - metered call resolves allowlisted CRM contactId, accepts grounded guest names, drops unknown/XSS guesses, stores counts-only result and ids-only audit, and keeps CANARY isolated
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
import { SPEAKER_GUESS_PARTICIPANTS_MAX, TRANSCRIPT_SEGMENTS_MAX, type SpeakerGuessFacts } from '@ludy/kernel-contract';
import { DomainError, Runtime, defineQuery } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingSpeakerGuess, speakerGuessStatusOf, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_TEXT = 'CANARY_OTHER_MEETING_SPEAKER_GUESS_998877';

suite('Vy guest-aware speaker guessing on PostgreSQL (#6565 Slice 2)', () => {
  const dbName = `ludy_test_speaker_guess_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let db: ReturnType<typeof createDb>;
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

  let modelCalls = 0;
  let modelReply = '';
  let modelImpl: ((prompt: { system: string; user: string; feature?: string | undefined }, options?: { signal?: AbortSignal | undefined }) => Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }>) | null = null;
  let lastPrompt: { system: string; user: string; feature?: string | undefined } | null = null;
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))),
  );

  afterEach(() => {
    logged.length = 0;
    modelCalls = 0;
    modelImpl = null;
    lastPrompt = null;
    setSummaryEnabled(true);
  });

  const model: ModelPort = {
    generate: async (_who, prompt, options) => {
      modelCalls += 1;
      lastPrompt = prompt;
      if (modelImpl) return modelImpl(prompt, options);
      return { text: modelReply, usage: { inputTokens: 310, outputTokens: 70 } };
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

  async function seedMeeting(opts: { stage?: 'draft' | 'published'; empty?: boolean; namedOnly?: boolean; recorder?: string } = {}) {
    const recorderKey = opts.recorder ?? 'recorder';
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp chốt giải pháp', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users[recorderKey]],
    );
    if (!opts.empty) {
      const stage = opts.stage ?? 'draft';
      const rows =
        recorderKey === 'otherRecorder'
          ? [{ speaker: 'Người nói 1', text: CANARY_TEXT }]
          : opts.namedOnly
            ? [
                { speaker: 'Lan', text: 'Chào anh Minh.' },
                { speaker: 'Anh Minh', text: 'Chào Lan.' },
              ]
            : [
                { speaker: 'Lan', text: 'Chào mọi người, hôm nay chúng ta họp chốt hợp đồng.' },
                { speaker: 'Người nói 2', text: 'Vâng, em là Minh bên công ty Hoa Sen ạ.' },
                { speaker: 'Speaker 3', text: 'Còn mình là Tuấn phụ trách kỹ thuật.' },
              ];
      for (let i = 0; i < rows.length; i++) {
        await sqlAdmin(
          `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false)`,
          [orgId, randomUUID(), meetingId, rows[i]!.speaker, rows[i]!.text, i * 10, i * 10 + 9, stage],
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
    db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'recorder', 'reader', 'otherRecorder']) {
      users[key] = await upsertIdentity(db, { issuer: 'speakerguess', subject: key, email: `${key}@speakerguess.test`, name: key === 'recorder' ? 'Lan' : key });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Speaker Guess')).orgId;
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

  it('enforces recorder-only, draft+generic targets, AI off, vy.use, kill switch, and budget checks with 0 model calls', async () => {
    const draftId = await seedMeeting({ stage: 'draft' });
    const publishedId = await seedMeeting({ stage: 'published' });
    const emptyId = await seedMeeting({ empty: true });
    const namedOnlyId = await seedMeeting({ stage: 'draft', namedOnly: true });

    expect(await speakerGuessStatusOf(statusDeps(), orgId, asUser('reader'), draftId)).toEqual({
      meetingId: draftId,
      available: false,
      reason: 'not_recorder',
      estimate: null,
    });
    expect(await refuses(runMeetingSpeakerGuess(runDeps(), orgId, asUser('reader'), { meetingId: draftId }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    expect(await speakerGuessStatusOf(statusDeps(), orgId, asUser('recorder'), publishedId)).toMatchObject({ available: false, reason: 'not_draft' });
    expect(await refuses(runMeetingSpeakerGuess(runDeps(), orgId, asUser('recorder'), { meetingId: publishedId }))).toMatchObject({
      code: 'TRANSCRIPT_NOT_DRAFT',
      status: 409,
    });
    expect(await speakerGuessStatusOf(statusDeps(), orgId, asUser('recorder'), emptyId)).toMatchObject({ available: false, reason: 'not_draft' });

    expect(await speakerGuessStatusOf(statusDeps(), orgId, asUser('recorder'), namedOnlyId)).toMatchObject({ available: false, reason: 'no_targets' });
    expect(await refuses(runMeetingSpeakerGuess(runDeps(), orgId, asUser('recorder'), { meetingId: namedOnlyId }))).toMatchObject({
      code: 'SPEAKER_GUESS_NO_TARGETS',
      status: 409,
    });

    setSummaryEnabled(false);
    expect(await speakerGuessStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'off', estimate: null });
    expect(await refuses(runMeetingSpeakerGuess(runDeps(), orgId, asUser('recorder'), { meetingId: draftId }))).toMatchObject({
      code: 'SUMMARY_OFF',
      status: 422,
    });
    setSummaryEnabled(true);
    expect(await speakerGuessStatusOf(statusDeps({ model: null }), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'off', estimate: null });

    const pricedStatus = await speakerGuessStatusOf(statusDeps({ price: { inputPerMTok: '0.5', outputPerMTok: '1.5' } }), orgId, asUser('recorder'), draftId);
    expect(pricedStatus.available).toBe(true);
    expect(pricedStatus.estimate?.outputTokens).toBe(500);
    expect(pricedStatus.estimate?.cost).not.toBeNull();

    await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
    try {
      expect(await speakerGuessStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'forbidden' });
      expect(await refuses(runMeetingSpeakerGuess(runDeps(), orgId, asUser('recorder'), { meetingId: draftId }))).toMatchObject({
        code: 'VY_NOT_ALLOWED',
        status: 403,
      });
    } finally {
      await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
    }

    const engaged = await runtime.execute<{ killSwitchId: string }>('kernel.agent.kill_switch.engage', { scope: 'module', target: 'meetings' }, { actor: asMfa('owner'), orgId });
    try {
      expect(await speakerGuessStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'paused' });
      expect(await refuses(runMeetingSpeakerGuess(runDeps(), orgId, asUser('recorder'), { meetingId: draftId }))).toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });
    } finally {
      await runtime.execute('kernel.agent.kill_switch.release', { id: engaged.killSwitchId }, { actor: asMfa('owner'), orgId });
    }

    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', '0', 80, true, $2)`,
      [orgId, users.owner],
    );
    try {
      expect(await speakerGuessStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'budget' });
      expect(await refuses(runMeetingSpeakerGuess(runDeps(), orgId, asUser('recorder'), { meetingId: draftId }))).toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });
    } finally {
      await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
    }

    expect(modelCalls).toBe(0);
  });

  it('unconditionally refunds DraftBudget ticket on model throw, abort, unparsable output, and empty/unusable output', async () => {
    const meetingId = await seedMeeting({ stage: 'draft' });
    const singleSlotBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });

    // 1. Model throws -> refunded
    modelImpl = async () => {
      throw new Error('upstream 502');
    };
    const threw = await runMeetingSpeakerGuess(runDeps({ budget: singleSlotBudget }), orgId, asUser('recorder'), { meetingId });
    expect(threw.state).toBe('failed');

    // 2. Caller aborts -> refunded
    const ac = new AbortController();
    ac.abort(new Error('cancelled'));
    modelImpl = async (_prompt, opts) => {
      if (opts?.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      return { text: '{"guesses": []}', usage: { inputTokens: 10, outputTokens: 5 } };
    };
    const aborted = await runMeetingSpeakerGuess(runDeps({ budget: singleSlotBudget }), orgId, asUser('recorder'), { meetingId }, { signal: ac.signal });
    expect(aborted.state).toBe('failed');

    // 3. Unparsable output -> refunded
    modelImpl = null;
    modelReply = 'not valid json';
    const unparsable = await runMeetingSpeakerGuess(runDeps({ budget: singleSlotBudget }), orgId, asUser('recorder'), { meetingId });
    expect(unparsable).toMatchObject({ state: 'failed', errorCode: 'SPEAKER_GUESS_UNPARSABLE' });

    // 4. Empty / unusable output -> refunded
    modelReply = JSON.stringify({ guesses: [] });
    const emptyRes = await runMeetingSpeakerGuess(runDeps({ budget: singleSlotBudget }), orgId, asUser('recorder'), { meetingId });
    expect(emptyRes).toMatchObject({ state: 'none', guesses: [] });

    // 5. Usable ready guess succeeds because previous 4 failures/empty runs refunded the 1-slot budget; then next call hits SPEAKER_GUESS_BUSY.
    modelReply = JSON.stringify({
      guesses: [
        {
          label: 'Speaker 3',
          suggestedName: 'Khách mời Tuấn',
          confidence: 'medium',
          seconds: 22,
          reason: 'Tự giới thiệu tên Tuấn phụ trách kỹ thuật.',
        },
      ],
    });
    const okRes = await runMeetingSpeakerGuess(runDeps({ budget: singleSlotBudget }), orgId, asUser('recorder'), { meetingId });
    expect(okRes.state).toBe('ready');
    expect(okRes.guesses).toHaveLength(1);

    expect(await refuses(runMeetingSpeakerGuess(runDeps({ budget: singleSlotBudget }), orgId, asUser('recorder'), { meetingId }))).toMatchObject({
      code: 'SPEAKER_GUESS_BUSY',
      status: 429,
    });
  });

  it('resolves linked CRM contactId, accepts grounded guest, filters XSS, stores counts only, and omits text from audit', async () => {
    const meetingId = await seedMeeting({ stage: 'draft' });
    await seedMeeting({ stage: 'draft', recorder: 'otherRecorder' });

    const contactPartyId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Anh Minh')`,
      [orgId, contactPartyId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [orgId, randomUUID(), meetingId, contactPartyId, users.recorder],
    );

    modelReply = JSON.stringify({
      guesses: [
        {
          label: 'Người nói 2',
          suggestedName: 'anh minh',
          contactId: '99999999-9999-4999-8999-999999999999',
          confidence: 'high',
          seconds: 12,
          reason: 'Người nói tự giới thiệu tên Minh bên công ty Hoa Sen.',
        },
        {
          label: 'Speaker 3',
          suggestedName: 'Khách mời Tuấn',
          confidence: 'medium',
          seconds: 22,
          reason: 'Người nói tự giới thiệu tên Tuấn phụ trách kỹ thuật.',
        },
        {
          label: 'Speaker 99',
          suggestedName: '<script>alert(1)</script>',
          confidence: 'high',
          seconds: 5,
          reason: 'Nhãn bịa.',
        },
      ],
    });

    const answer = await runMeetingSpeakerGuess(runDeps(), orgId, asUser('recorder'), { meetingId });
    expect(modelCalls).toBe(1);
    expect(lastPrompt?.user).not.toContain(CANARY_TEXT);
    expect(answer.state).toBe('ready');
    expect(answer.dropped).toBe(1);
    expect(answer.guesses).toEqual([
      {
        label: 'Người nói 2',
        suggestedName: 'Anh Minh',
        contactId: contactPartyId,
        kind: 'contact',
        confidence: 'high',
        seconds: 12,
        reason: 'Người nói tự giới thiệu tên Minh bên công ty Hoa Sen.',
      },
      {
        label: 'Speaker 3',
        suggestedName: 'Khách mời Tuấn',
        contactId: null,
        kind: 'guest',
        confidence: 'medium',
        seconds: 22,
        reason: 'Người nói tự giới thiệu tên Tuấn phụ trách kỹ thuật.',
      },
    ]);

    const results = await sqlAdmin<{ body: string; status: string }>(
      `SELECT r.body, r.status FROM ludy_kernel.member_vy_result r
       JOIN ludy_kernel.ai_run a ON a.org_id = r.org_id AND a.id = r.run_id
       WHERE r.org_id = $1 AND a.feature = 'meetings.speaker_guess'
       ORDER BY r.created_at DESC LIMIT 1`,
      [orgId],
    );
    expect(results.rows[0]?.status).toBe('ready');
    expect(JSON.parse(results.rows[0]?.body ?? '{}')).toEqual({ v: 1, guesses: 2, dropped: 1 });

    const audits = await sqlAdmin<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.speaker.guess_start'`,
      [orgId],
    );
    const serialized = JSON.stringify(audits.rows);
    expect(serialized).not.toContain('Anh Minh');
    expect(serialized).not.toContain('Khách mời Tuấn');
    expect(serialized).not.toContain('Hoa Sen');

    // Explicit human approval applies via meetings.speaker.name.
    await runtime.execute(
      'meetings.speaker.name',
      { meetingId, label: answer.guesses[0]!.label, name: answer.guesses[0]!.suggestedName },
      { actor: asUser('recorder'), orgId },
    );
  });

  it('gates speakerGuessFacts and speakerGuessStart directly with vyReason and live-transcribe checks (#10436)', async () => {
    const draftId = await seedMeeting({ stage: 'draft' });
    const facts = () => runtime.query<SpeakerGuessFacts>('meetings.speaker.guess_facts', { meetingId: draftId }, { actor: asUser('recorder'), orgId });
    const start = () => runtime.execute<{ meetingId: string; runId: string }>('meetings.speaker.guess_start', { meetingId: draftId }, { actor: asUser('recorder'), orgId });

    // 1. AI off -> SUMMARY_OFF (422)
    setSummaryEnabled(false);
    expect(await refuses(facts())).toMatchObject({ code: 'SUMMARY_OFF', status: 422 });
    expect(await refuses(start())).toMatchObject({ code: 'SUMMARY_OFF', status: 422 });
    setSummaryEnabled(true);

    // 2. vy.use revoked -> VY_NOT_ALLOWED (403)
    await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
    try {
      expect(await refuses(facts())).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
      expect(await refuses(start())).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    } finally {
      await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
    }

    // 3. Module kill switch engaged -> AI_BUDGET_EXHAUSTED (422)
    const engaged = await runtime.execute<{ killSwitchId: string }>('kernel.agent.kill_switch.engage', { scope: 'module', target: 'meetings' }, { actor: asMfa('owner'), orgId });
    try {
      expect(await refuses(facts())).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(await refuses(start())).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    } finally {
      await runtime.execute('kernel.agent.kill_switch.release', { id: engaged.killSwitchId }, { actor: asMfa('owner'), orgId });
    }

    // 4. Monthly budget exhausted -> AI_BUDGET_EXHAUSTED (422)
    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', '0', 80, true, $2)`,
      [orgId, users.owner],
    );
    try {
      expect(await refuses(facts())).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(await refuses(start())).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    } finally {
      await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
    }

    // 5. Live transcription running -> TRANSCRIBE_RUNNING (409)
    const liveRun = await runtime.execute<{ runId: string }>(
      'kernel.member_vy.run.start',
      { feature: 'meetings.transcribe', subjectType: 'meeting', subjectId: draftId },
      { actor: asUser('recorder'), orgId },
    );
    try {
      expect(await speakerGuessStatusOf(statusDeps(), orgId, asUser('recorder'), draftId)).toMatchObject({ available: false, reason: 'transcribing' });
      expect(await refuses(facts())).toMatchObject({ code: 'TRANSCRIBE_RUNNING', status: 409 });
      expect(await refuses(start())).toMatchObject({ code: 'TRANSCRIBE_RUNNING', status: 409 });
    } finally {
      await runtime.execute(
        'kernel.member_vy.result.store',
        { runId: liveRun.runId, outcome: { status: 'failed', errorCode: 'CANCELLED' } },
        { actor: asUser('recorder'), orgId },
      );
    }

    // After transcription ends, facts succeeds cleanly.
    const okFacts = await facts();
    expect(okFacts.meetingId).toBe(draftId);
    expect(okFacts.segments).toHaveLength(3);
  });

  it('revalidates meeting existence, retention, recorder ownership, and draft state inside speakerGuessStart locks (#10436)', async () => {
    const audioUsedAt = async (meetingId: string): Promise<string | null> => {
      const res = await sqlAdmin<{ audio_used_at: string | null }>(
        'SELECT audio_used_at::text AS audio_used_at FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2',
        [orgId, meetingId],
      );
      return res.rows[0]?.audio_used_at ?? null;
    };

    async function startAcrossAdvisoryLock(
      meetingId: string,
      lockKey: string,
      mutateUnderLock: (holder: pg.Client) => Promise<void>,
    ): Promise<{ code?: string; status?: number } | null> {
      const holder = new pg.Client({ connectionString: adminUrl });
      await holder.connect();
      let inTx = false;
      let startPromise: Promise<{ code?: string; status?: number } | null> | null = null;
      try {
        await holder.query('BEGIN');
        inTx = true;
        await holder.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [lockKey]);

        let settled = false;
        startPromise = refuses(
          runtime.execute('meetings.speaker.guess_start', { meetingId }, { actor: asUser('recorder'), orgId }),
        ).finally(() => {
          settled = true;
        });

        let waitedOnLock = false;
        const deadline = Date.now() + 5000;
        while (!settled && Date.now() < deadline) {
          const waiting = await sqlAdmin(
            "SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory' AND NOT granted LIMIT 1",
          );
          if (waiting.rows.length > 0) {
            waitedOnLock = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(waitedOnLock).toBe(true);

        await mutateUnderLock(holder);
        await holder.query('COMMIT');
        inTx = false;
        return await startPromise;
      } finally {
        if (inTx) {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (startPromise) await startPromise.catch(() => undefined);
        }
        await holder.end();
      }
    }

    // 1. Concurrent delete while blocked on lockMeetingMedia -> MEETING_NOT_FOUND (404)
    const deletedId = await seedMeeting({ stage: 'draft' });
    expect(
      await startAcrossAdvisoryLock(deletedId, `meetings.live:${orgId}:${deletedId}`, async (holder) => {
        await holder.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, deletedId]);
      }),
    ).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    // 2. Concurrent retention expiry while blocked on lockMeetingMedia -> MEETING_NOT_FOUND (404)
    const expiredId = await seedMeeting({ stage: 'draft' });
    expect(
      await startAcrossAdvisoryLock(expiredId, `meetings.live:${orgId}:${expiredId}`, async (holder) => {
        await holder.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 2 WHERE org_id = $1 AND id = $2', [orgId, expiredId]);
      }),
    ).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await audioUsedAt(expiredId)).toBeNull();

    // 3. Concurrent recorder ownership transfer while blocked on speaker-guess start lock -> FORBIDDEN (403)
    const transferredId = await seedMeeting({ stage: 'draft' });
    expect(
      await startAcrossAdvisoryLock(
        transferredId,
        `meetings.speaker_guess.start:${orgId.toLowerCase()}:${transferredId.toLowerCase()}`,
        async (holder) => {
          await holder.query('UPDATE ludy_meetings.meeting SET recorder_user_id = $3 WHERE org_id = $1 AND id = $2', [
            orgId,
            transferredId,
            users.otherRecorder,
          ]);
        },
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(await audioUsedAt(transferredId)).toBeNull();

    // 4. Concurrent draft publish while blocked on lockMeetingMedia -> TRANSCRIPT_NOT_DRAFT (409)
    const publishedConcurrentlyId = await seedMeeting({ stage: 'draft' });
    expect(
      await startAcrossAdvisoryLock(publishedConcurrentlyId, `meetings.live:${orgId}:${publishedConcurrentlyId}`, async (holder) => {
        await holder.query("UPDATE ludy_meetings.transcript_segment SET stage = 'published' WHERE org_id = $1 AND meeting_id = $2", [
          orgId,
          publishedConcurrentlyId,
        ]);
      }),
    ).toMatchObject({ code: 'TRANSCRIPT_NOT_DRAFT', status: 409 });
    expect(await audioUsedAt(publishedConcurrentlyId)).toBeNull();
  });

  it('prioritizes direct parties over company employees, bounds segments at TRANSCRIPT_SEGMENTS_MAX, dedupes NFC/NFD calendar titles, slices astral emojis safely, and tolerates CRM NOT_FOUND (#10436)', async () => {
    const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

    // 1. Direct-party priority + erased-party exclusion + NFC/NFD calendar dedupe + astral emoji title safety.
    const meetingId = await seedMeeting({ stage: 'draft' });
    // 199 ASCII chars + 1 astral emoji = 200 code points (valid in Postgres CHECK) and 201 UTF-16 units (raw .slice(0, 200) would split the surrogate pair).
    await sqlAdmin('UPDATE ludy_meetings.meeting SET title = $3 WHERE org_id = $1 AND id = $2', [orgId, meetingId, `${'a'.repeat(199)}🎉`]);

    const companyId = randomUUID();
    const directPersonId = randomUUID();
    const erasedPartyId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, created_at)
       VALUES ($1, $2, 'organization', 'Công ty Mẹ Rất Đông', '2026-06-01T00:00:00Z'),
              ($1, $3, 'person', 'Chị Thảo Liên Hệ Trực Tiếp', '2026-11-01T00:00:00Z')`,
      [orgId, companyId, directPersonId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, created_at, erased_at)
       VALUES ($1, $2, 'person', 'Người Đã Xóa', '2026-01-01T00:00:00Z', now())`,
      [orgId, erasedPartyId],
    );
    // Insert 45 employees with earlier created_at than both the company and direct contact.
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, company_id, created_at)
       SELECT $1, gen_random_uuid(), 'person', 'Nhân viên ' || g, $2, timestamptz '2026-01-01T00:00:00Z' + (g * interval '1 minute')
       FROM generate_series(1, 45) AS g`,
      [orgId, companyId],
    );
    for (const partyId of [companyId, directPersonId, erasedPartyId]) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
        [orgId, randomUUID(), meetingId, partyId, users.recorder],
      );
    }

    // Seed NFC + NFD + mixed-case duplicate calendar titles and an astral-emoji title landing right on UTF-16 boundary 199..200.
    const calEv1 = randomUUID();
    const calEv2 = randomUUID();
    const calEv3 = randomUUID();
    const emojiCalTitle = `${'b'.repeat(187)}🚀`;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, title, created_by)
       VALUES ($1, $2, $3, '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 'Asia/Ho_Chi_Minh', 'Họp Quý 1', $3),
              ($1, $4, $3, '2026-11-10T03:05:00Z', '2026-11-10T03:35:00Z', 'Asia/Ho_Chi_Minh', $5, $3),
              ($1, $6, $3, '2026-11-10T03:10:00Z', '2026-11-10T03:40:00Z', 'Asia/Ho_Chi_Minh', $7, $3)`,
      [orgId, calEv1, users.recorder, calEv2, 'Ho\u0323p quy\u0301 1', calEv3, emojiCalTitle],
    );
    for (const calId of [calEv1, calEv2, calEv3]) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, calendar_event_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
        [orgId, randomUUID(), meetingId, calId, users.recorder],
      );
    }
    const connId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
       VALUES ($1, $2, $3, 'google', 'recorder-cal@speakerguess.test', 'recorder-cal@speakerguess.test', ARRAY['https://www.googleapis.com/auth/calendar.freebusy'], true)`,
      [orgId, connId, users.recorder],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.calendar_agenda (org_id, id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, meeting_id)
       VALUES ($1, $2, $3, $4, 'ev-10436', 'HỌP QUÝ 1', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 'Asia/Ho_Chi_Minh', $5)`,
      [orgId, randomUUID(), connId, users.recorder, meetingId],
    );

    const facts = await runtime.query<SpeakerGuessFacts>('meetings.speaker.guess_facts', { meetingId }, { actor: asUser('recorder'), orgId });
    expect(facts.meetingTitle).toBe('a'.repeat(199));
    expect(loneSurrogate.test(facts.meetingTitle ?? '')).toBe(false);
    expect(facts.calendarContext).toBe(`Họp Quý 1 / ${'b'.repeat(187)}`);
    expect(loneSurrogate.test(facts.calendarContext ?? '')).toBe(false);

    expect(facts.participants).toHaveLength(SPEAKER_GUESS_PARTICIPANTS_MAX);
    const contactIds = facts.participants.filter((p) => p.kind === 'contact').map((p) => p.contactId);
    expect(contactIds.slice(0, 2)).toEqual([companyId, directPersonId]);
    expect(contactIds).not.toContain(erasedPartyId);

    // 2. All-astral 150-emoji title (300 UTF-16 units) clamps to <= 200 UTF-16 units without ZodError or lone surrogates.
    const emojiMeetingId = await seedMeeting({ stage: 'draft' });
    await sqlAdmin('UPDATE ludy_meetings.meeting SET title = $3 WHERE org_id = $1 AND id = $2', [orgId, emojiMeetingId, '🎉'.repeat(150)]);
    const emojiFacts = await runtime.query<SpeakerGuessFacts>('meetings.speaker.guess_facts', { meetingId: emojiMeetingId }, { actor: asUser('recorder'), orgId });
    expect(emojiFacts.meetingTitle).toBe('🎉'.repeat(100));
    expect(loneSurrogate.test(emojiFacts.meetingTitle ?? '')).toBe(false);

    // 3. Bounded transcript_segment query (> TRANSCRIPT_SEGMENTS_MAX) never throws ZodError.
    const largeMeetingId = await seedMeeting({ empty: true });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
       SELECT $1, gen_random_uuid(), $2, CASE WHEN g = 1 THEN 'Speaker 1' ELSE 'Lan' END, 'Đoạn hội thoại ' || g, g, g + 1, 'draft', false
       FROM generate_series(1, $3) AS g`,
      [orgId, largeMeetingId, TRANSCRIPT_SEGMENTS_MAX + 5],
    );
    const largeFacts = await runtime.query<SpeakerGuessFacts>('meetings.speaker.guess_facts', { meetingId: largeMeetingId }, { actor: asUser('recorder'), orgId });
    expect(largeFacts.segments).toHaveLength(TRANSCRIPT_SEGMENTS_MAX);
    expect(largeFacts.segments[0]?.startSeconds).toBe(1);
    expect(largeFacts.segments[TRANSCRIPT_SEGMENTS_MAX - 1]?.startSeconds).toBe(TRANSCRIPT_SEGMENTS_MAX);

    // 4. Recoverable NOT_FOUND and MEETING_NOT_FOUND from crm.contact.meeting_facts do not fail speakerGuessFacts;
    // linked deal party resolved via crm.deal.get is included; unexpected errors still surface.
    const crmMeetingId = await seedMeeting({ stage: 'draft' });
    const dealId = randomUUID();
    const dealPartyId = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Anh Hải Cơ Hội')`, [orgId, dealPartyId]);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [orgId, randomUUID(), crmMeetingId, dealId, users.recorder],
    );

    const makeCrmRuntime = (factsErrorCode: string, dealParty: string | null) =>
      new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...meetingsCommands],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...meetingsQueries,
          defineQuery({
            name: 'crm.deal.get',
            input: z.strictObject({ dealId: z.string() }),
            access: ['owner', 'admin', 'member', 'viewer'],
            handler: async () => {
              if (!dealParty) throw new DomainError('NOT_FOUND', 404, 'Deal missing');
              return { partyId: dealParty };
            },
          }),
          defineQuery({
            name: 'crm.contact.meeting_facts',
            input: z.strictObject({ targetKind: z.string(), targetId: z.string() }),
            access: ['owner', 'admin', 'member', 'viewer'],
            handler: async () => {
              throw new DomainError(factsErrorCode, factsErrorCode === 'CRM_BOOM' ? 500 : 404, `CRM ${factsErrorCode}`);
            },
          }),
        ],
      });

    for (const recoverableCode of ['NOT_FOUND', 'MEETING_NOT_FOUND'] as const) {
      const rt = makeCrmRuntime(recoverableCode, dealPartyId);
      const res = await rt.query<SpeakerGuessFacts>('meetings.speaker.guess_facts', { meetingId: crmMeetingId }, { actor: asUser('recorder'), orgId });
      expect(res.participants.some((p) => p.contactId === dealPartyId && p.name === 'Anh Hải Cơ Hội')).toBe(true);
    }

    const failingRt = makeCrmRuntime('CRM_BOOM', dealPartyId);
    expect(
      await refuses(failingRt.query('meetings.speaker.guess_facts', { meetingId: crmMeetingId }, { actor: asUser('recorder'), orgId })),
    ).toMatchObject({ status: 500 });
  });
});
