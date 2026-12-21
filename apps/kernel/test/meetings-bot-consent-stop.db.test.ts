// SPDX-License-Identifier: AGPL-3.0-only
// Meeting bot in-call consent confirmation, one-click stop and delete, and dropped-stream capture end (L4b-5, #6083, ADR-0052).
// Exercises real PostgreSQL 17 RLS, SECURITY DEFINER guards, crypto-shredding of live:* keys, live_chunk/live_line cleanup,
// token revocation (401), worker-only stream_ended, recorder-only checks, and BOT_OFF gate.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BotNoticeConfirmed, BotStarted, BotStatus, BotStopped, BotStreamEndedDone } from '@ludy/kernel-contract';
import { Runtime, fileKey, type UserActor } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setBotEnabled } from '@ludy/mod-meetings';
import { botActorOf, exchangeBotGrant, verifyBotToken, type BotBilling } from '../src/auth-bot.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const FULL_BILLING: BotBilling = { entitlements: async () => ['full'] };
const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CREATE = { title: 'Họp Zoom Bot', consentMethod: 'told_at_start' as const, visibility: 'org' as const, language: 'vi' as const, keepVideo: false, liveNotes: true };
const SYSTEM = { type: 'system' as const, component: 'meetings.bot' };

suite('meeting bot consent, one-click stop and delete, and dropped-stream end (L4b-5, #6083)', () => {
  const dbName = `ludy_test_bot_consent_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let appDb: ReturnType<typeof createDb>;
  let workerDb: ReturnType<typeof createDb>;
  let orgId = '';
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => ({ code: (error as { code?: string }).code ?? 'ERR', status: (error as { status?: number }).status }),
    );
  async function client<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => client(adminUrl, (c) => c.query<R>(text, params));
  const create = async (who: string, extra: Record<string, unknown> = {}) =>
    (await runtime.execute<{ meetingId: string }>('meetings.meeting.create', { ...CREATE, ...extra }, { actor: asUser(who), orgId })).meetingId;
  let call = 0;
  const zoom = () => `https://us02web.zoom.us/j/${String(83_000_000_000 + call++)}`;
  const start = (who: string, meetingId: string) => runtime.execute<BotStarted>('meetings.bot.start', { meetingId, joinUrl: zoom(), confirmed: true }, { actor: asUser(who), orgId });
  async function claimedBot(who = 'recorder') {
    const meetingId = await create(who);
    const started = await start(who, meetingId);
    const exchanged = await exchangeBotGrant(appDb, started.grant, meetingId, FULL_BILLING);
    if (!exchanged) throw new Error('expected exchange to succeed');
    return { meetingId, started, exchanged, actor: botActorOf(exchanged) };
  }
  const piece = (meetingId: string, seq = 0) => {
    const sha = createHash('sha256').update(randomBytes(16)).digest('hex');
    return { meetingId, seq, keyId: 'k1-consent-stop', wrappedKeyHex: '00'.repeat(60), storageKey: fileKey(orgId, sha), sizeBytes: 120, sha256: sha, contentType: 'application/octet-stream', lengthSeconds: 15, startedAgoMs: 0 };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const as = (name: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = name;
      u.password = password;
      return u.toString();
    };
    appUrl = as('ludy_app', 'test-app-pw');
    workerUrl = as('ludy_worker', 'test-worker-pw');
    const appPool = createPool({ connectionString: appUrl, max: 4 });
    const workerPool = createPool({ connectionString: workerUrl, max: 4 });
    pools.push(appPool, workerPool);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const defs = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);
    for (const key of ['owner', 'recorder', 'other']) users[key] = await upsertIdentity(appDb, { issuer: 'botconsent', subject: key, email: `${key}@botconsent.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Bot Consent')).orgId;
    await sqlAdmin('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3), ($1, $4, $3)', [orgId, users.recorder, 'member', users.other]);
    setBotEnabled(true);
  }, 300_000);

  afterEach(async () => {
    setBotEnabled(true);
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE ended_at IS NULL");
  });

  afterAll(async () => {
    setBotEnabled(false);
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('keeps chunks blocked with BOT_NOTICE_PENDING until meetings.bot.confirm_notice runs, then unlocks storage and preserves timestamp on repeat', async () => {
    const bot = await claimedBot('recorder');
    expect(await refusal(runtime.execute('meetings.bot.chunk', piece(bot.meetingId, 0), { actor: bot.actor, orgId }))).toMatchObject({
      code: 'BOT_NOTICE_PENDING',
      status: 409,
    });

    const first = await runtime.execute<BotNoticeConfirmed>(
      'meetings.bot.confirm_notice',
      { meetingId: bot.meetingId, confirmed: true },
      { actor: asUser('recorder'), orgId },
    );
    expect(first.sessionId).toBe(bot.started.sessionId);
    expect(first.meetingId).toBe(bot.meetingId);
    expect(first.noticeConfirmedAt).toBeTruthy();

    // Repeat is idempotent and keeps the original confirmation timestamp.
    const second = await runtime.execute<BotNoticeConfirmed>(
      'meetings.bot.confirm_notice',
      { meetingId: bot.meetingId, confirmed: true },
      { actor: asUser('recorder'), orgId },
    );
    expect(second.noticeConfirmedAt).toBe(first.noticeConfirmedAt);

    // Chunks are now accepted.
    const stored = await runtime.execute<{ duplicate: boolean }>('meetings.bot.chunk', piece(bot.meetingId, 0), { actor: bot.actor, orgId });
    expect(stored.duplicate).toBe(false);

    // Audit row carries ids only, never secrets or text.
    const audits = (
      await sqlAdmin<{ detail: Record<string, unknown> }>(
        "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.bot.confirm_notice' AND target_id = $2",
        [orgId, bot.meetingId],
      )
    ).rows;
    expect(audits).toHaveLength(2);
    expect(audits[0]?.detail).toEqual({ meetingId: bot.meetingId, sessionId: bot.started.sessionId });
  });

  // #7106: the edge reads how long ago the notice was confirmed from the session itself (an age by the database's own clock), so it can refuse a pre-notice piece before the body is read.
  it('tells the edge how long ago the notice was confirmed, and nothing while it is not', async () => {
    const bot = await claimedBot('recorder');
    expect(await verifyBotToken(appDb, bot.exchanged.token, FULL_BILLING)).toMatchObject({ sessionId: bot.started.sessionId, noticeAgeMs: null });
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET notice_confirmed_at = now() - interval '30 seconds' WHERE id = $1", [bot.started.sessionId]);
    const verified = await verifyBotToken(appDb, bot.exchanged.token, FULL_BILLING);
    expect(verified?.noticeAgeMs).toBeGreaterThanOrEqual(30_000);
    expect(verified?.noticeAgeMs).toBeLessThan(60_000);
  });

  // #7098 (ADR-0052: no audio is stored before the notice): the kernel keeps a piece only if its audio began after the moment the recorder confirmed the notice. The start is the database's now() less what the bot says.
  it('refuses a piece whose audio began before the notice was confirmed, and keeps one that began after it', async () => {
    const bot = await claimedBot('recorder');
    const rows = async () => (await sqlAdmin('SELECT 1 FROM ludy_meetings.live_chunk WHERE meeting_id = $1', [bot.meetingId])).rowCount ?? 0;
    await runtime.execute('meetings.bot.confirm_notice', { meetingId: bot.meetingId, confirmed: true }, { actor: asUser('recorder'), orgId });
    // The notice was confirmed thirty seconds ago.
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET notice_confirmed_at = now() - interval '30 seconds' WHERE id = $1", [bot.started.sessionId]);

    // A piece that began forty seconds ago holds audio from before the notice: refused whole, and nothing is stored.
    expect(await refusal(runtime.execute('meetings.bot.chunk', { ...piece(bot.meetingId, 0), startedAgoMs: 40_000 }, { actor: bot.actor, orgId }))).toMatchObject({
      code: 'BOT_PIECE_BEFORE_NOTICE',
      status: 409,
    });
    expect(await rows()).toBe(0);

    // A piece that began twenty seconds ago began after it: kept (and as the first piece, so seq 0 is not skipped).
    const stored = await runtime.execute<{ duplicate: boolean }>('meetings.bot.chunk', { ...piece(bot.meetingId, 0), startedAgoMs: 20_000 }, { actor: bot.actor, orgId });
    expect(stored.duplicate).toBe(false);
    expect(await rows()).toBe(1);

    // A retry of the piece already kept is answered as kept, even where the gate would refuse the same claim now (a lost answer must not turn a kept piece into a dropped one that frees its seq).
    const again = await runtime.execute<{ duplicate: boolean }>('meetings.bot.chunk', { ...piece(bot.meetingId, 0), startedAgoMs: 40_000 }, { actor: bot.actor, orgId });
    expect(again.duplicate).toBe(true);
    expect(await rows()).toBe(1);

    // The time the kernel itself has had the request counts against the piece (a slow object store, a wait for a lock): a piece that claims to have begun twenty seconds ago, and that the kernel has held for
    // twenty more, began forty seconds ago and is refused; the same claim held for five seconds is kept.
    expect(
      await refusal(runtime.execute('meetings.bot.chunk', { ...piece(bot.meetingId, 1), startedAgoMs: 20_000, receivedAtMs: performance.now() - 20_000 }, { actor: bot.actor, orgId })),
    ).toMatchObject({ code: 'BOT_PIECE_BEFORE_NOTICE', status: 409 });
    expect(await rows()).toBe(1);
    const slow = await runtime.execute<{ duplicate: boolean }>('meetings.bot.chunk', { ...piece(bot.meetingId, 1), startedAgoMs: 20_000, receivedAtMs: performance.now() - 5_000 }, { actor: bot.actor, orgId });
    expect(slow.duplicate).toBe(false);
    expect(await rows()).toBe(2);

    // The claim is part of the input: a piece without it is no piece (a bot that never says when its audio began cannot be held to the notice).
    const without: Record<string, unknown> = { ...piece(bot.meetingId, 2) };
    delete without.startedAgoMs;
    expect(await refusal(runtime.execute('meetings.bot.chunk', without, { actor: bot.actor, orgId }))).toMatchObject({ code: 'VALIDATION' });
    expect(await rows()).toBe(2);
  });

  it('enforces recorder-only access and BOT_OFF on confirm_notice, stop, and status', async () => {
    const bot = await claimedBot('recorder');
    // Another member or owner cannot confirm or stop, and status reveals session: null.
    expect(await refusal(runtime.execute('meetings.bot.confirm_notice', { meetingId: bot.meetingId, confirmed: true }, { actor: asUser('other'), orgId }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(await refusal(runtime.execute('meetings.bot.confirm_notice', { meetingId: bot.meetingId, confirmed: true }, { actor: asUser('owner'), orgId }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(await refusal(runtime.execute('meetings.bot.stop', { meetingId: bot.meetingId }, { actor: asUser('other'), orgId }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(await runtime.query<BotStatus>('meetings.bot.status', { meetingId: bot.meetingId }, { actor: asUser('other'), orgId })).toEqual({
      enabled: true,
      session: null,
    });
    // Direct SQL definer refuses non-recorder.
    const directDenied = await client(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        return await c
          .query('SELECT * FROM ludy_meetings.bot_session_status($1::uuid)', [bot.meetingId])
          .then(() => 'ok', (e: { code?: string }) => e.code);
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(directDenied).toBe('42501');

    // BOT_OFF refuses confirm_notice & stop and returns enabled: false on status.
    setBotEnabled(false);
    expect(await refusal(runtime.execute('meetings.bot.confirm_notice', { meetingId: bot.meetingId, confirmed: true }, { actor: asUser('recorder'), orgId }))).toMatchObject({
      code: 'BOT_OFF',
      status: 422,
    });
    expect(await refusal(runtime.execute('meetings.bot.stop', { meetingId: bot.meetingId }, { actor: asUser('recorder'), orgId }))).toMatchObject({
      code: 'BOT_OFF',
      status: 422,
    });
    expect(await runtime.query<BotStatus>('meetings.bot.status', { meetingId: bot.meetingId }, { actor: asUser('recorder'), orgId })).toEqual({
      enabled: false,
      session: null,
    });
  });

  it('one-click stop ends the session, revokes the token (401), closes capture, shreds live:* keys, deletes live chunks and live lines, and stamps meeting.ended_at', async () => {
    const bot = await claimedBot('recorder');
    await runtime.execute('meetings.bot.confirm_notice', { meetingId: bot.meetingId, confirmed: true }, { actor: asUser('recorder'), orgId });
    await runtime.execute('meetings.bot.chunk', piece(bot.meetingId, 0), { actor: bot.actor, orgId });
    await runtime.execute('meetings.bot.chunk', piece(bot.meetingId, 1), { actor: bot.actor, orgId });
    // Seed a live_line preview row as the recorder would have.
    await sqlAdmin(
      "INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text, tainted) VALUES ($1, $2, $3, 0, 0, 15, 'Nội dung nháp', true)",
      [orgId, randomUUID(), bot.meetingId],
    );

    const beforeStatus = await runtime.query<BotStatus>('meetings.bot.status', { meetingId: bot.meetingId }, { actor: asUser('recorder'), orgId });
    expect(beforeStatus).toMatchObject({
      enabled: true,
      session: {
        sessionId: bot.started.sessionId,
        status: 'claimed',
        captureOpen: true,
        captureLost: false,
        chunkCount: 2,
      },
    });

    const stopped = await runtime.execute<BotStopped>('meetings.bot.stop', { meetingId: bot.meetingId }, { actor: asUser('recorder'), orgId });
    expect(stopped).toEqual({
      meetingId: bot.meetingId,
      sessionId: bot.started.sessionId,
      stopped: true,
      chunksDiscarded: 2,
      liveLinesDeleted: 1,
    });

    // Token is invalidated immediately: edge verify returns null and chunk upload fails with 401.
    expect(await verifyBotToken(appDb, bot.exchanged.token, FULL_BILLING)).toBeNull();
    expect(await refusal(runtime.execute('meetings.bot.chunk', piece(bot.meetingId, 2), { actor: bot.actor, orgId }))).toMatchObject({
      code: 'UNAUTHENTICATED',
      status: 401,
    });

    // Session, capture, media_key, live_chunk, live_line, and meeting.ended_at are all updated/cleaned.
    const sess = (await sqlAdmin<{ status: string; token_hash: string | null; token_expires_at: Date | null; ended_at: Date | null }>(
      'SELECT status, token_hash, token_expires_at, ended_at FROM ludy_meetings.bot_session WHERE id = $1',
      [bot.started.sessionId],
    )).rows[0];
    expect(sess?.status).toBe('ended');
    expect(sess?.token_hash).toBeNull();
    expect(sess?.token_expires_at).toBeNull();
    expect(sess?.ended_at).not.toBeNull();

    const cap = (await sqlAdmin<{ ended_reason: string | null; ended_at: Date | null }>(
      'SELECT ended_reason, ended_at FROM ludy_meetings.capture_session WHERE meeting_id = $1',
      [bot.meetingId],
    )).rows[0];
    expect(cap?.ended_reason).toBe('stopped');
    expect(cap?.ended_at).not.toBeNull();

    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.media_key WHERE meeting_id = $1 AND kind ~ $2', [bot.meetingId, '^live:[0-9]{1,3}$'])).rowCount).toBe(0);
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.live_chunk WHERE meeting_id = $1', [bot.meetingId])).rowCount).toBe(0);
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.live_line WHERE meeting_id = $1', [bot.meetingId])).rowCount).toBe(0);

    // File rows are now orphans ready for sweepMeetingMedia to reclaim S3 blobs.
    const orphans = (await client(workerUrl, (c) => c.query<{ file_id: string }>('SELECT file_id FROM ludy_meetings.meetings_orphan_media(100)'))).rows;
    expect(orphans.length).toBeGreaterThanOrEqual(2);

    const mRow = (await sqlAdmin<{ ended_at: Date | null; recording_stop_reason: string | null }>(
      'SELECT ended_at, recording_stop_reason FROM ludy_meetings.meeting WHERE id = $1',
      [bot.meetingId],
    )).rows[0];
    expect(mRow?.ended_at).not.toBeNull();
    expect(mRow?.recording_stop_reason).toBeNull();

    // Status reflects stopped state with 0 chunks left; repeat stop is an idempotent no-op.
    const afterStatus = await runtime.query<BotStatus>('meetings.bot.status', { meetingId: bot.meetingId }, { actor: asUser('recorder'), orgId });
    expect(afterStatus.session).toMatchObject({ status: 'ended', captureOpen: false, captureLost: false, chunkCount: 0 });
    const repeat = await runtime.execute<BotStopped>('meetings.bot.stop', { meetingId: bot.meetingId }, { actor: asUser('recorder'), orgId });
    expect(repeat).toEqual({ meetingId: bot.meetingId, sessionId: null, stopped: true, chunksDiscarded: 0, liveLinesDeleted: 0 });
  });

  it('ends bot session and closes capture as lost via worker-only meetings.bot.stream_ended', async () => {
    const bot = await claimedBot('other');
    await runtime.execute('meetings.bot.confirm_notice', { meetingId: bot.meetingId, confirmed: true }, { actor: asUser('other'), orgId });
    await runtime.execute('meetings.bot.chunk', piece(bot.meetingId, 0), { actor: bot.actor, orgId });

    // A user actor cannot run meetings.bot.stream_ended, and ludy_app cannot call bot_session_end_system.
    expect(
      await refusal(runtime.execute('meetings.bot.stream_ended', { sessionId: bot.started.sessionId, meetingId: bot.meetingId, reason: 'lost' }, { actor: asUser('other'), orgId })),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    const appSqlDenied = await client(appUrl, (c) =>
      c.query('SELECT ludy_meetings.bot_session_end_system($1::uuid, $2::uuid, $3::uuid, $4::text)', [orgId, bot.started.sessionId, bot.meetingId, 'lost']).then(
        () => 'ok',
        (e: { code?: string }) => e.code,
      ),
    );
    expect(appSqlDenied).toBe('42501');

    // Worker system actor ends the session and closes capture as 'lost'.
    const done = await workerRuntime.execute<BotStreamEndedDone>(
      'meetings.bot.stream_ended',
      { sessionId: bot.started.sessionId, meetingId: bot.meetingId, reason: 'lost' },
      { actor: SYSTEM, orgId },
    );
    expect(done).toEqual({ sessionId: bot.started.sessionId, meetingId: bot.meetingId, ended: true });

    const cap = (await sqlAdmin<{ ended_reason: string | null; ended_at: Date | null }>(
      'SELECT ended_reason, ended_at FROM ludy_meetings.capture_session WHERE meeting_id = $1',
      [bot.meetingId],
    )).rows[0];
    expect(cap?.ended_reason).toBe('lost');
    expect(cap?.ended_at).not.toBeNull();

    // Status surfaces captureLost: true and existing chunkCount so recorder can still click Stop & delete.
    const status = await runtime.query<BotStatus>('meetings.bot.status', { meetingId: bot.meetingId }, { actor: asUser('other'), orgId });
    expect(status.session).toMatchObject({ status: 'ended', captureOpen: false, captureLost: true, chunkCount: 1 });

    // Recorder can still one-click Stop & delete the pieces after a dropped stream.
    const stopped = await runtime.execute<BotStopped>('meetings.bot.stop', { meetingId: bot.meetingId }, { actor: asUser('other'), orgId });
    expect(stopped).toMatchObject({ stopped: true, chunksDiscarded: 1 });
  });

  it('never touches a non-bot capture when meetings.bot.stop is called', async () => {
    const meetingId = await create('recorder', {
      capture: { joinUrl: zoom() },
    });
    const sha = createHash('sha256').update(randomBytes(16)).digest('hex');
    await runtime.execute(
      'meetings.live.chunk',
      { meetingId, seq: 0, keyId: 'k-ext', wrappedKeyHex: '00'.repeat(60), storageKey: fileKey(orgId, sha), sizeBytes: 80, sha256: sha, contentType: 'application/octet-stream', lengthSeconds: 10 },
      { actor: asUser('recorder'), orgId },
    );

    const stopped = await runtime.execute<BotStopped>('meetings.bot.stop', { meetingId }, { actor: asUser('recorder'), orgId });
    expect(stopped).toEqual({ meetingId, sessionId: null, stopped: false, chunksDiscarded: 0, liveLinesDeleted: 0 });
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.live_chunk WHERE meeting_id = $1', [meetingId])).rowCount).toBe(1);
    const cap = (await sqlAdmin<{ kind: string; ended_at: Date | null }>('SELECT kind, ended_at FROM ludy_meetings.capture_session WHERE meeting_id = $1', [meetingId])).rows[0];
    expect(cap?.kind).toBe('app');
    expect(cap?.ended_at).toBeNull();
  });

  // #10387: the window is not a clamp. A piece that claims the longest start the contract allows, held by a slow kernel long enough that its audio began before the notice, is refused, not kept.
  it('makes the notice gate stricter on a slow kernel, never looser, and refuses an absurd held time', async () => {
    const bot = await claimedBot('recorder');
    const rows = async () => (await sqlAdmin('SELECT 1 FROM ludy_meetings.live_chunk WHERE meeting_id = $1', [bot.meetingId])).rowCount ?? 0;
    await runtime.execute('meetings.bot.confirm_notice', { meetingId: bot.meetingId, confirmed: true }, { actor: asUser('recorder'), orgId });
    // The notice was confirmed five hours ago, longer ago than the live window.
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET notice_confirmed_at = now() - interval '5 hours' WHERE id = $1", [bot.started.sessionId]);
    const maxClaim = (4 * 3600 + 15 * 60) * 1000;
    // Claimed 4h15m ago and held two more hours: began 6h15m ago, before the notice. Clamping to the window would have kept it.
    expect(
      await refusal(runtime.execute('meetings.bot.chunk', { ...piece(bot.meetingId, 0), startedAgoMs: maxClaim, receivedAtMs: performance.now() - 2 * 3600 * 1000 }, { actor: bot.actor, orgId })),
    ).toMatchObject({ code: 'BOT_PIECE_BEFORE_NOTICE', status: 409 });
    // A held time past any sane bound is refused whole.
    expect(
      await refusal(runtime.execute('meetings.bot.chunk', { ...piece(bot.meetingId, 0), startedAgoMs: 0, receivedAtMs: performance.now() - 25 * 3600 * 1000 }, { actor: bot.actor, orgId })),
    ).toMatchObject({ code: 'BOT_PIECE_BEFORE_NOTICE', status: 409 });
    expect(await rows()).toBe(0);
    // The same claim with no extra hold began 4h15m ago, after the notice: kept.
    const kept = await runtime.execute<{ duplicate: boolean }>('meetings.bot.chunk', { ...piece(bot.meetingId, 0), startedAgoMs: maxClaim }, { actor: bot.actor, orgId });
    expect(kept.duplicate).toBe(false);
    expect(await rows()).toBe(1);
  });

  // #10387: a meeting ended while start or confirm_notice waited on the meeting row is judged as the locked row stands.
  it('re-checks the meeting under the lock in start and confirm_notice', async () => {
    const waitForLockWaiter = async () => {
      for (let i = 0; i < 200; i += 1) {
        const waiting = await sqlAdmin(
          "SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND usename = 'ludy_app' AND wait_event_type = 'Lock'",
        );
        if ((waiting.rowCount ?? 0) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('the command never waited on the meeting row');
    };
    const endWhileLocked = async (meetingId: string, run: () => Promise<unknown>) =>
      client(adminUrl, async (c) => {
        await c.query('BEGIN');
        await c.query('SELECT 1 FROM ludy_meetings.meeting WHERE id = $1 FOR UPDATE', [meetingId]);
        const pending = refusal(run());
        await waitForLockWaiter();
        await c.query('UPDATE ludy_meetings.meeting SET ended_at = now() WHERE id = $1', [meetingId]);
        await c.query('COMMIT');
        return pending;
      });

    const startMeeting = await create('recorder');
    expect(await endWhileLocked(startMeeting, () => start('recorder', startMeeting))).toMatchObject({ code: 'LIVE_CLOSED', status: 409 });
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.bot_session WHERE meeting_id = $1', [startMeeting])).rowCount).toBe(0);

    const bot = await claimedBot('recorder');
    expect(
      await endWhileLocked(bot.meetingId, () =>
        runtime.execute('meetings.bot.confirm_notice', { meetingId: bot.meetingId, confirmed: true }, { actor: asUser('recorder'), orgId }),
      ),
    ).toMatchObject({ code: 'LIVE_CLOSED', status: 409 });
    const sess = (await sqlAdmin<{ notice_confirmed_at: Date | null }>('SELECT notice_confirmed_at FROM ludy_meetings.bot_session WHERE id = $1', [bot.started.sessionId])).rows[0];
    expect(sess?.notice_confirmed_at).toBeNull();
  });

  // #10387: a repeat stop answers the same and changes nothing: no capture re-closed, no meeting row touched.
  it('repeats meetings.bot.stop without churn on an already stopped meeting', async () => {
    const bot = await claimedBot('recorder');
    await runtime.execute('meetings.bot.confirm_notice', { meetingId: bot.meetingId, confirmed: true }, { actor: asUser('recorder'), orgId });
    await runtime.execute('meetings.bot.chunk', piece(bot.meetingId, 0), { actor: bot.actor, orgId });
    await runtime.execute<BotStopped>('meetings.bot.stop', { meetingId: bot.meetingId }, { actor: asUser('recorder'), orgId });
    const snapshot = async () =>
      (
        await sqlAdmin<{ updated_at: string; ended_at: string; cap_ended_at: string; cap_reason: string }>(
          `SELECT m.updated_at::text, m.ended_at::text, c.ended_at::text AS cap_ended_at, c.ended_reason AS cap_reason
             FROM ludy_meetings.meeting m JOIN ludy_meetings.capture_session c ON c.org_id = m.org_id AND c.meeting_id = m.id WHERE m.id = $1`,
          [bot.meetingId],
        )
      ).rows[0];
    const before = await snapshot();
    const repeat = await runtime.execute<BotStopped>('meetings.bot.stop', { meetingId: bot.meetingId }, { actor: asUser('recorder'), orgId });
    expect(repeat).toEqual({ meetingId: bot.meetingId, sessionId: null, stopped: true, chunksDiscarded: 0, liveLinesDeleted: 0 });
    expect(await snapshot()).toEqual(before);
    expect(before?.cap_reason).toBe('stopped');
  });

  // #10387: the status poll reads the recorder from openMeeting and still hides the session from anyone else.
  it('shows the bot session to the recorder only, from one meeting read', async () => {
    const bot = await claimedBot('recorder');
    expect((await runtime.query<BotStatus>('meetings.bot.status', { meetingId: bot.meetingId }, { actor: asUser('recorder'), orgId })).session).toMatchObject({
      sessionId: bot.started.sessionId,
      status: 'claimed',
    });
    expect(await runtime.query<BotStatus>('meetings.bot.status', { meetingId: bot.meetingId }, { actor: asUser('owner'), orgId })).toEqual({ enabled: true, session: null });
  });
});
