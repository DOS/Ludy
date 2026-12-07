// SPDX-License-Identifier: AGPL-3.0-only
// The meeting bot's audio pieces (L4b-3, #6081, ADR-0052) on a real database. The bot trades its single-use capture grant for a session token (bot_grant_exchange, the API login's alone), the edge turns the token
// into the recorder's own user actor carrying the `bot` facet (bot_session_verify), and meetings.bot.chunk stores a piece exactly as the extension's meetings.live.chunk does, under the row lock of the session,
// renewing the capture's heartbeat. The facet reaches that one command for its own meeting and nothing else, and a refusal never says why. No Zoom, no model, no audio.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BotStarted } from '@ludy/kernel-contract';
import { Runtime, defineCommand, fileKey, type UserActor } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setBotEnabled } from '@ludy/mod-meetings';
import { botActorOf, exchangeBotGrant, hashBotSecret, verifyBotToken, type BotBilling } from '../src/auth-bot.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const FULL_BILLING: BotBilling = { entitlements: async () => ['full'] };
const EMPTY_BILLING: BotBilling = { entitlements: async () => [] };

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CREATE = { title: 'Họp khách', consentMethod: 'told_at_start' as const, visibility: 'org' as const, language: 'vi' as const, keepVideo: false, liveNotes: true };

// A command that declares bot access and only calls the session definer, for a role the context accepts but the definer must refuse (a viewer): the re-check under the session's row lock, apart from the runtime's own checks.
const useProbe = defineCommand({
  name: 'probe.bot.use',
  input: z.strictObject({ meetingId: z.string() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member', 'viewer'],
  bot: { meetingField: 'meetingId' },
  handler: async (ctx, input) => {
    const actor = ctx.actor as UserActor;
    const { rows } = await sql<{ notice_confirmed: boolean }>`SELECT notice_confirmed FROM ludy_meetings.bot_session_use(${actor.bot?.sessionId}::uuid, ${input.meetingId}::uuid)`.execute(ctx.trx);
    return { rows: rows.length };
  },
});

suite('the meeting bot sends audio pieces (L4b-3, #6081)', () => {
  const dbName = `ludy_test_botchunk_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let appDb: ReturnType<typeof createDb>;
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => ({ code: (error as { code?: string }).code ?? 'ERR', status: (error as { status?: number }).status, details: (error as { details?: Record<string, unknown> }).details }),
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
  const zoom = () => `https://us02web.zoom.us/j/${String(82_000_000_000 + call++)}`;
  const start = (who: string, meetingId: string) => runtime.execute<BotStarted>('meetings.bot.start', { meetingId, joinUrl: zoom(), confirmed: true }, { actor: asUser(who), orgId });
  // A started bot that has traded its grant: the session token, the actor the edge makes of it, and the notice confirmed (the hook #6083 builds; here the test sets it).
  async function liveBot(who = 'recorder', over: { notice?: boolean } = {}) {
    const meetingId = await create(who);
    const started = await start(who, meetingId);
    const done = await exchangeBotGrant(appDb, started.grant, meetingId, FULL_BILLING);
    if (!done) throw new Error('the exchange of a fresh grant was refused');
    if (over.notice !== false) await sqlAdmin('UPDATE ludy_meetings.bot_session SET notice_confirmed_at = now() WHERE id = $1', [started.sessionId]);
    return { meetingId, started, done, actor: botActorOf(done) };
  }
  const piece = (meetingId: string, seq = 0) => {
    const sha = createHash('sha256').update(randomBytes(16)).digest('hex');
    return { meetingId, seq, keyId: 'k1-bot-test', wrappedKeyHex: '00'.repeat(60), storageKey: fileKey(orgId, sha), sizeBytes: 100, sha256: sha, contentType: 'application/octet-stream', lengthSeconds: 15, startedAgoMs: 0 };
  };
  // A browser piece (meetings.live.chunk) carries no claim of when its audio began: that is the bot's alone (#7098).
  const withoutClaim = (input: Record<string, unknown>) => {
    const { startedAgoMs: _claim, ...rest } = input;
    return rest;
  };
  const send = (actor: UserActor, input: Record<string, unknown>) => runtime.execute<{ duplicate: boolean }>('meetings.bot.chunk', input, { actor, orgId });
  const chunks = async (meetingId: string) => (await sqlAdmin('SELECT 1 FROM ludy_meetings.live_chunk WHERE meeting_id = $1', [meetingId])).rowCount ?? 0;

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
    pools.push(appPool);
    appDb = createDb(appPool);
    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands, useProbe], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of ['owner', 'recorder', 'other', 'third', 'leaver', 'disabled']) users[key] = await upsertIdentity(appDb, { issuer: 'botchunk', subject: key, email: `${key}@botchunk.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Bot Chunk')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member')`, [orgId, users.recorder, users.other, users.third, users.leaver, users.disabled]);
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

  it('trades a grant once for a session token stored only as its hash, for the meeting it was issued for', async () => {
    const meetingId = await create('recorder');
    const other = await create('recorder');
    const started = await start('recorder', meetingId);
    // Another meeting, a malformed grant and an unknown one are all the same nothing, and the grant stays good.
    expect(await exchangeBotGrant(appDb, started.grant, other, FULL_BILLING)).toBeNull();
    expect(await exchangeBotGrant(appDb, 'x'.repeat(43), meetingId, FULL_BILLING)).toBeNull();
    expect(await exchangeBotGrant(appDb, 'short', meetingId, FULL_BILLING)).toBeNull();
    const done = await exchangeBotGrant(appDb, started.grant, meetingId, FULL_BILLING);
    expect(done).toMatchObject({ orgId, sessionId: started.sessionId, meetingId, userId: users.recorder });
    expect(done?.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = (await sqlAdmin<{ status: string; token_hash: string; token_expires_at: Date }>('SELECT status, token_hash, token_expires_at FROM ludy_meetings.bot_session WHERE id = $1', [started.sessionId])).rows[0];
    expect(row).toMatchObject({ status: 'claimed', token_hash: hashBotSecret(done?.token as string) });
    expect(new Date(row?.token_expires_at as Date).getTime() - Date.now()).toBeGreaterThan(4 * 3600 * 1000);
    // Spent: the same grant again gets nothing, and the token is nowhere in clear.
    expect(await exchangeBotGrant(appDb, started.grant, meetingId, FULL_BILLING)).toBeNull();
    // The claim left exactly one audit row (the system's, naming the session, the meeting and the recorder), with no grant, token or hash in it.
    const claimed = (await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.bot.session_claimed' AND target_id = $2", [orgId, meetingId])).rows;
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.detail).toEqual({ actorVia: 'bot', botSession: started.sessionId, meetingId, recorder: users.recorder });
    const everything = JSON.stringify(claimed[0]?.detail);
    for (const secret of [started.grant, done?.token as string, hashBotSecret(started.grant), hashBotSecret(done?.token as string)]) expect(everything).not.toContain(secret);
    const clear = await sqlAdmin<{ hit: boolean }>(`SELECT EXISTS (SELECT 1 FROM ludy_meetings.bot_session s WHERE s::text LIKE '%' || $1 || '%') AS hit`, [done?.token]);
    expect(clear.rows[0]?.hit).toBe(false);
  });

  it('lets exactly one of concurrent exchanges of one grant win, and refuses the worker login and any member context', async () => {
    const meetingId = await create('recorder');
    const started = await start('recorder', meetingId);
    const results = await Promise.all([1, 2, 3].map(() => exchangeBotGrant(appDb, started.grant, meetingId, FULL_BILLING)));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    // The worker login holds no execute on the definer: it never turns a hash into a session.
    const worker = await client(workerUrl, (c) => c.query('SELECT * FROM ludy_meetings.bot_grant_exchange($1, $2::uuid, $3)', ['0'.repeat(64), meetingId, '1'.repeat(64)]).then(() => 'ran', (e: { code?: string }) => e.code));
    expect(worker).toBe('42501');
  });

  it('verifies a token only while the session is claimed, the token unexpired, the capture open and the recorder a member', async () => {
    const bot = await liveBot();
    const token = bot.done.token;
    expect(await verifyBotToken(appDb, token, FULL_BILLING)).toMatchObject({ sessionId: bot.started.sessionId, meetingId: bot.meetingId, userId: users.recorder });
    expect(await verifyBotToken(appDb, 'y'.repeat(43), FULL_BILLING)).toBeNull();
    expect(await verifyBotToken(appDb, 'bad', FULL_BILLING)).toBeNull();
    await sqlAdmin('UPDATE ludy_meetings.bot_session SET token_expires_at = now() - interval \'1 second\' WHERE id = $1', [bot.started.sessionId]);
    expect(await verifyBotToken(appDb, token, FULL_BILLING)).toBeNull();
    await sqlAdmin('UPDATE ludy_meetings.bot_session SET token_expires_at = now() + interval \'1 hour\' WHERE id = $1', [bot.started.sessionId]);
    expect(await verifyBotToken(appDb, token, FULL_BILLING)).not.toBeNull();
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE meeting_id = $1", [bot.meetingId]);
    expect(await verifyBotToken(appDb, token, FULL_BILLING)).toBeNull();
    // A recorder who left the org, and one who was disabled, no longer have a bot: the token is dead at once.
    const leaver = await liveBot('leaver');
    expect(await verifyBotToken(appDb, leaver.done.token, FULL_BILLING)).not.toBeNull();
    await sqlAdmin('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, users.leaver]);
    expect(await verifyBotToken(appDb, leaver.done.token, FULL_BILLING)).toBeNull();
    const disabled = await liveBot('disabled');
    await sqlAdmin('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [users.disabled]);
    expect(await verifyBotToken(appDb, disabled.done.token, FULL_BILLING)).toBeNull();
  });

  it('stores a piece as the recorder with the bot facet, renews the heartbeat, and audits the session and never audio', async () => {
    const bot = await liveBot();
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET last_seen_at = now() - interval '60 seconds' WHERE meeting_id = $1", [bot.meetingId]);
    const first = piece(bot.meetingId, 0);
    expect(await send(bot.actor, first)).toEqual({ meetingId: bot.meetingId, seq: 0, duplicate: false });
    expect(await chunks(bot.meetingId)).toBe(1);
    const beat = (await sqlAdmin<{ age: number }>('SELECT extract(epoch FROM now() - last_seen_at)::float AS age FROM ludy_meetings.capture_session WHERE meeting_id = $1', [bot.meetingId])).rows[0];
    expect(beat?.age).toBeLessThan(30);
    // A retry of the same number is answered once and stores nothing more.
    expect(await send(bot.actor, { ...piece(bot.meetingId, 0) })).toMatchObject({ duplicate: true });
    expect(await chunks(bot.meetingId)).toBe(1);
    // The same rows as an extension piece: a file row of the meeting audio and a key of kind live:<seq>.
    const kinds = (await sqlAdmin<{ kind: string }>('SELECT kind FROM ludy_meetings.media_key WHERE meeting_id = $1', [bot.meetingId])).rows.map((r) => r.kind);
    expect(kinds).toContain('live:0');
    const audit = (await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.bot.chunk' AND outcome = 'ok' AND target_id = $2", [orgId, bot.meetingId])).rows;
    expect(audit.length).toBeGreaterThanOrEqual(1);
    for (const row of audit) {
      expect(row.detail).toMatchObject({ actorVia: 'bot', botSession: bot.started.sessionId });
      expect(JSON.stringify(row.detail)).not.toContain(bot.done.token);
      expect(JSON.stringify(row.detail)).not.toContain(first.wrappedKeyHex);
    }
  });

  it('refuses a piece until the notice is confirmed, and stores nothing', async () => {
    const bot = await liveBot('recorder', { notice: false });
    expect(await refusal(send(bot.actor, piece(bot.meetingId)))).toMatchObject({ code: 'BOT_NOTICE_PENDING', status: 409 });
    expect(await chunks(bot.meetingId)).toBe(0);
    await sqlAdmin('UPDATE ludy_meetings.bot_session SET notice_confirmed_at = now() WHERE id = $1', [bot.started.sessionId]);
    expect(await send(bot.actor, piece(bot.meetingId))).toMatchObject({ duplicate: false });
  });

  it('refuses with one 401 an expired token, an ended capture and a revoked session, and stores nothing', async () => {
    const expired = await liveBot();
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET token_expires_at = now() - interval '1 second' WHERE id = $1", [expired.started.sessionId]);
    const ended = await liveBot('other');
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE meeting_id = $1", [ended.meetingId]);
    // One recorder is in one call at a time (CAPTURE_ALREADY_RUNNING), so each of the three has a recorder of their own.
    const revoked = await liveBot('third');
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET status = 'ended', ended_at = now() WHERE id = $1", [revoked.started.sessionId]);
    const results = await Promise.all([expired, ended, revoked].map((b) => refusal(send(b.actor, piece(b.meetingId)))));
    for (const r of results) expect(r).toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });
    for (const b of [expired, ended, revoked]) expect(await chunks(b.meetingId)).toBe(0);
  });

  it('re-checks the recorder under the session lock: a recorder demoted to viewer meanwhile gets no session from bot_session_use', async () => {
    const bot = await liveBot();
    const probe = (actor: UserActor) => runtime.execute<{ rows: number }>('probe.bot.use', { meetingId: bot.meetingId }, { actor, orgId });
    expect(await probe(bot.actor)).toEqual({ rows: 1 });
    // A viewer enters the context and passes the probe's role list, but is no owner, admin or member for the definer: no row, so the command would answer its one 401.
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [orgId, users.recorder]);
    try {
      expect(await probe(bot.actor)).toEqual({ rows: 0 });
      // The edge refuses the same token too: the recorder is no longer an owner, admin or member.
      expect(await verifyBotToken(appDb, bot.done.token, FULL_BILLING)).toBeNull();
    } finally {
      await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, users.recorder]);
    }
    // And with the real command, a viewer is refused by its role list before any session is used.
    expect(await verifyBotToken(appDb, bot.done.token, FULL_BILLING)).not.toBeNull();
  });

  it('refuses the facet every other command and query, another meeting, and a facet beside an extension token, before the input is read', async () => {
    const bot = await liveBot();
    const another = await create('recorder');
    const facet = (r: Awaited<ReturnType<typeof refusal>>) => expect(r).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'bot_facet' } });
    // Not even a well-formed input is needed: the refusal comes before the schema, so it says nothing about the input.
    facet(await refusal(runtime.execute('meetings.live.chunk', {}, { actor: bot.actor, orgId })));
    facet(await refusal(runtime.execute('meetings.meeting.create', 'not an object', { actor: bot.actor, orgId })));
    facet(await refusal(runtime.execute('meetings.bot.start', { meetingId: bot.meetingId, joinUrl: zoom(), confirmed: true }, { actor: bot.actor, orgId })));
    facet(await refusal(runtime.execute('kernel.no_such_command', {}, { actor: bot.actor, orgId })));
    facet(await refusal(runtime.query('meetings.meeting.get', { meetingId: bot.meetingId }, { actor: bot.actor, orgId })));
    facet(await refusal(runtime.query('kernel.no_such_query', 7, { actor: bot.actor, orgId })));
    // Its own command, another meeting.
    facet(await refusal(send(bot.actor, piece(another))));
    facet(await refusal(send(bot.actor, { ...piece(bot.meetingId), meetingId: another })));
    // A facet beside an extension token or an MCP grant.
    const both = { ...bot.actor, extension: { tokenId: '01900000-0000-7000-8000-0000000000f1', scopes: ['meetings'] } } as UserActor;
    facet(await refusal(send(both, piece(bot.meetingId))));
    const mcp = { ...bot.actor, mcp: { grantId: '01900000-0000-7000-8000-0000000000f2', clientId: 'c', clientName: 'c', kind: 'company', scopes: [] } } as unknown as UserActor;
    facet(await refusal(send(mcp, piece(bot.meetingId))));
    // A malformed facet.
    const broken = { ...bot.actor, bot: { sessionId: 'nope', meetingId: bot.meetingId } } as UserActor;
    facet(await refusal(send(broken, piece(bot.meetingId))));
    expect(await chunks(bot.meetingId)).toBe(0);
  });

  it('may start again after a bot capture went silent before any piece, and never after a piece was stored', async () => {
    const lost = await liveBot();
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET last_seen_at = now() - interval '5 minutes' WHERE meeting_id = $1", [lost.meetingId]);
    const again = await start('recorder', lost.meetingId);
    expect(again.grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await sqlAdmin<{ status: string }>('SELECT status FROM ludy_meetings.bot_session WHERE id = $1', [lost.started.sessionId])).rows[0]?.status).toBe('ended');
    // The old token is dead with its session.
    expect(await verifyBotToken(appDb, lost.done.token, FULL_BILLING)).toBeNull();
    // A capture with a stored piece is a recording: once it is silent it stays closed.
    // (Another recorder: the first is in the restarted call, and one recorder is in one call at a time.)
    const kept = await liveBot('other');
    await send(kept.actor, piece(kept.meetingId));
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET last_seen_at = now() - interval '5 minutes' WHERE meeting_id = $1", [kept.meetingId]);
    expect(await refusal(start('other', kept.meetingId))).toMatchObject({ code: 'LIVE_CLOSED' });
    // Final media (ended_reason = 'media') never restarts even with zero live_chunk rows and ended_at NULL.
    const mediaEnded = await liveBot('other');
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'media' WHERE meeting_id = $1", [mediaEnded.meetingId]);
    expect(await refusal(start('other', mediaEnded.meetingId))).toMatchObject({ code: 'LIVE_CLOSED' });
  });

  it('refuses a piece with BOT_OFF while the deployment switch is off', async () => {
    const bot = await liveBot();
    setBotEnabled(false);
    expect(await refusal(send(bot.actor, piece(bot.meetingId)))).toMatchObject({ code: 'BOT_OFF' });
    expect(await chunks(bot.meetingId)).toBe(0);
  });

  it('refuses exchange (without spending the grant), verify, and use when meetings is turned off or unentitled', async () => {
    const waitingMeeting = await create('recorder');
    const waiting = await start('recorder', waitingMeeting);
    const active = await liveBot('other');
    const probe = (actor: UserActor, meetingId: string) => runtime.execute<{ rows: number }>('probe.bot.use', { meetingId }, { actor, orgId });

    // Unentitled org gets null at the edge even while meetings is on.
    expect(await verifyBotToken(appDb, active.done.token, EMPTY_BILLING)).toBeNull();
    const unentitledMeeting = await create('third');
    const unentitled = await start('third', unentitledMeeting);
    expect(await exchangeBotGrant(appDb, unentitled.grant, unentitledMeeting, EMPTY_BILLING)).toBeNull();

    await runtime.execute('kernel.org.set_app', { module: 'meetings', enabled: false }, { actor: asUser('owner'), orgId, idempotencyKey: randomUUID() });
    try {
      expect(await exchangeBotGrant(appDb, waiting.grant, waitingMeeting, FULL_BILLING)).toBeNull();
      const stillWaiting = (await sqlAdmin<{ status: string; token_hash: string | null }>('SELECT status, token_hash FROM ludy_meetings.bot_session WHERE id = $1', [waiting.sessionId])).rows[0];
      expect(stillWaiting).toEqual({ status: 'waiting', token_hash: null });
      expect(await verifyBotToken(appDb, active.done.token, FULL_BILLING)).toBeNull();
      // Under the sealed user context, bot_session_use itself returns 0 rows while meetings is off, and meetings.bot.chunk answers MODULE_OFF.
      expect(await probe(active.actor, active.meetingId)).toEqual({ rows: 0 });
      expect(await refusal(send(active.actor, piece(active.meetingId)))).toMatchObject({ code: 'MODULE_OFF' });
    } finally {
      await runtime.execute('kernel.org.set_app', { module: 'meetings', enabled: true }, { actor: asUser('owner'), orgId, idempotencyKey: randomUUID() });
    }

    // Once meetings is turned back on, the unspent waiting grant still exchanges and the active token works again.
    expect(await verifyBotToken(appDb, active.done.token, FULL_BILLING)).not.toBeNull();
    expect(await probe(active.actor, active.meetingId)).toEqual({ rows: 1 });
    expect(await exchangeBotGrant(appDb, waiting.grant, waitingMeeting, FULL_BILLING)).not.toBeNull();
  });

  it('leaves the grant unspent when billing has no meetings entitlement, and exchanges it once the entitlement returns (#7092)', async () => {
    const meetingId = await create('recorder');
    const started = await start('recorder', meetingId);
    const session = () => sqlAdmin<{ status: string; token_hash: string | null; claimed_at: string | null }>('SELECT status, token_hash, claimed_at FROM ludy_meetings.bot_session WHERE id = $1', [started.sessionId]).then((r) => r.rows[0]);
    expect(await exchangeBotGrant(appDb, started.grant, meetingId, EMPTY_BILLING)).toBeNull();
    // Nothing was spent and no session token was left behind: the exchange was rolled back with the refusal.
    expect(await session()).toEqual({ status: 'waiting', token_hash: null, claimed_at: null });
    // A billing outage is not a refusal either: the error goes up and the grant is still unspent.
    await expect(
      exchangeBotGrant(appDb, started.grant, meetingId, {
        entitlements: async () => {
          throw new Error('billing is down');
        },
      }),
    ).rejects.toBeTruthy();
    expect(await session()).toEqual({ status: 'waiting', token_hash: null, claimed_at: null });
    // A billing service that never answers is bounded too: after the limit the exchange fails and rolls back, so the row lock and the connection are not held (#7094).
    await expect(exchangeBotGrant(appDb, started.grant, meetingId, { entitlements: () => new Promise<never>(() => {}) }, 50)).rejects.toBeTruthy();
    expect(await session()).toEqual({ status: 'waiting', token_hash: null, claimed_at: null });
    // The entitlement returns: the same grant exchanges once, and only once.
    const done = await exchangeBotGrant(appDb, started.grant, meetingId, FULL_BILLING);
    expect(done).not.toBeNull();
    expect((await session())?.status).toBe('claimed');
    expect(await exchangeBotGrant(appDb, started.grant, meetingId, FULL_BILLING)).toBeNull();
  });

  it('allows meetings.bot.chunk when live_notes is false while keeping browser meetings.live.chunk gated on LIVE_NOTES_NOT_ENABLED', async () => {
    const meetingId = (
      await runtime.execute<{ meetingId: string }>(
        'meetings.meeting.create',
        { title: 'Họp bot không ghi chú trực tiếp', consentMethod: 'told_at_start', visibility: 'org', language: 'vi', keepVideo: false },
        { actor: asUser('recorder'), orgId },
      )
    ).meetingId;
    const row = (await sqlAdmin<{ live_notes: boolean }>('SELECT live_notes FROM ludy_meetings.meeting WHERE id = $1', [meetingId])).rows[0];
    expect(row?.live_notes).toBe(false);

    const started = await start('recorder', meetingId);
    const done = await exchangeBotGrant(appDb, started.grant, meetingId, FULL_BILLING);
    if (!done) throw new Error('expected exchange to succeed');
    await runtime.execute('meetings.bot.confirm_notice', { meetingId, confirmed: true }, { actor: asUser('recorder'), orgId });
    const botActor = botActorOf(done);

    // Browser live.chunk must still refuse with LIVE_NOTES_NOT_ENABLED on a live_notes = false meeting.
    expect(await refusal(runtime.execute('meetings.live.chunk', withoutClaim(piece(meetingId, 0)), { actor: asUser('recorder'), orgId }))).toMatchObject({
      code: 'LIVE_NOTES_NOT_ENABLED',
      status: 409,
    });
    expect(await chunks(meetingId)).toBe(0);

    // Bot chunk succeeds even though live_notes = false, and stop cleanly discards the chunk.
    expect(await send(botActor, piece(meetingId, 0))).toEqual({ meetingId, seq: 0, duplicate: false });
    expect(await chunks(meetingId)).toBe(1);
    const stopped = await runtime.execute<{ stopped: boolean; chunksDiscarded: number }>('meetings.bot.stop', { meetingId }, { actor: asUser('recorder'), orgId });
    expect(stopped).toMatchObject({ stopped: true, chunksDiscarded: 1 });
  });
});
