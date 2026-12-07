// SPDX-License-Identifier: AGPL-3.0-only
// The doorbell-to-bot-session definers of the meeting bot (#7112, design note docs/plan/meetings-bot-rtms-wiring.md, L4b-6 slice 2): bot_rtms_ring binds a Zoom RTMS notice to the ONE waiting bot session that
// Ludy asked Zoom to stream (never by anything the webhook body says about an org), once per stream; bot_rtms_launch_claim hands the oldest bound session to one agent with a fresh grant; bot_rtms_end ends the
// session bound to a stream. Real PostgreSQL 17, the real migrations, the real login roles.
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BotStarted } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setBotEnabled, setBotRtmsEnabled } from '@ludy/mod-meetings';
import { exchangeBotGrant, hashBotSecret, type BotBilling } from '../src/auth-bot.ts';
import { endBotSession, ringBotSession } from '../src/zoom-rtms-bot.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const FULL_BILLING: BotBilling = { entitlements: async () => ['full'] };
const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CREATE = { title: 'Họp Zoom Bot', consentMethod: 'told_at_start' as const, visibility: 'org' as const, language: 'vi' as const, keepVideo: false, liveNotes: true };
const URLS = ['wss://rtms-sg.zoom.us/signaling/abc'];

suite('the doorbell-to-bot-session definers (#7112 slice 2)', () => {
  const dbName = `ludy_test_bot_rtms_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appDb: ReturnType<typeof createDb>;
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });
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
  let call = 0;
  const zoom = () => `https://us02web.zoom.us/j/${84_000_000_000 + call++}`;
  let n = 0;
  // A recorder with a Zoom account (the operator id Zoom names, stored lower case), a meeting, and a bot session Ludy has asked Zoom to stream.
  async function requested(who: string, operator: string, over: { requestedAgo?: string; connection?: boolean; connectionStatus?: string } = {}) {
    const meetingId = (await runtime.execute<{ meetingId: string }>('meetings.meeting.create', CREATE, { actor: asUser(who), orgId })).meetingId;
    const started = await runtime.execute<BotStarted>('meetings.bot.start', { meetingId, joinUrl: zoom(), confirmed: true }, { actor: asUser(who), orgId });
    if (over.connection !== false) {
      await sqlAdmin(
        "INSERT INTO ludy_kernel.meeting_platform_connection (org_id, user_id, provider, external_account, display_name, status) VALUES ($1, $2, 'zoom', $3, 'Zoom', $4) ON CONFLICT DO NOTHING",
        [orgId, users[who], operator.toLowerCase(), over.connectionStatus ?? 'active'],
      );
    }
    if (over.requestedAgo !== 'never') {
      await sqlAdmin(`UPDATE ludy_meetings.bot_session SET rtms_requested_at = now() - $2::interval WHERE id = $1`, [started.sessionId, over.requestedAgo ?? '5 seconds']);
    }
    return { meetingId, started };
  }
  const ids = () => {
    n += 1;
    return { uuid: `uuid/${Date.now()}+${n}==`, stream: `stream-${Date.now()}-${n}` };
  };
  const ring = async (operator: string, uuid: string, stream: string, urls: string[] = URLS, ts: string = String(Date.now())) =>
    (await sql<{ n: number }>`SELECT ludy_meetings.bot_rtms_ring(${operator}, ${uuid}, ${stream}, ${urls}::text[], ${ts}) AS n`.execute(appDb)).rows[0]?.n;
  const end = async (uuid: string, stream: string, event: string) => (await sql<{ n: number }>`SELECT ludy_meetings.bot_rtms_end(${uuid}, ${stream}, ${event}) AS n`.execute(appDb)).rows[0]?.n;
  const claim = async (hash: string) =>
    (await sql<{ org_id: string; session_id: string; meeting_id: string; zoom_uuid: string; stream_id: string; server_urls: string[] | null }>`SELECT * FROM ludy_meetings.bot_rtms_launch_claim(${hash})`.execute(appDb)).rows;
  const row = async (sessionId: string) =>
    (
      await sqlAdmin<{ status: string; rtms_stream_key: string | null; rtms_server_urls: string[] | null; rtms_launched_at: Date | null; grant_hash: string; token_hash: string | null }>(
        'SELECT status, rtms_stream_key, rtms_server_urls, rtms_launched_at, grant_hash, token_hash FROM ludy_meetings.bot_session WHERE id = $1',
        [sessionId],
      )
    ).rows[0];
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');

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
    const u = new URL(adminUrl);
    u.username = 'ludy_app';
    u.password = 'test-app-pw';
    const appPool = createPool({ connectionString: u.toString(), max: 4 });
    pools.push(appPool);
    appDb = createDb(appPool);
    const defs = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    for (const key of ['owner', 'recorder', 'other']) users[key] = await upsertIdentity(appDb, { issuer: 'botrtms', subject: key, email: `${key}@botrtms.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Bot RTMS')).orgId;
    await sqlAdmin('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3), ($1, $4, $3)', [orgId, users.recorder, 'member', users.other]);
    setBotEnabled(true);
  }, 300_000);

  afterEach(async () => {
    setBotEnabled(true);
    setBotRtmsEnabled(false);
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE ended_at IS NULL");
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET status = 'ended', ended_at = now() WHERE status IN ('waiting', 'claimed')");
  });

  afterAll(async () => {
    setBotEnabled(false);
    setBotRtmsEnabled(false);
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('binds a notice to the one session Ludy asked Zoom to stream, for the recorder whose Zoom account is the operator, and only once per stream', async () => {
    const { started } = await requested('recorder', 'OpAbC123');
    const { uuid, stream } = ids();
    // The operator id comes in as Zoom writes it (any case); the connection stores it lower case.
    expect(await ring('OpAbC123', uuid, stream)).toBe(1);
    const bound = await row(started.sessionId);
    expect(bound?.rtms_stream_key).toBe(sha(`${uuid}|${stream}`));
    expect(bound?.rtms_server_urls).toEqual(URLS);
    // A retry of the same notice, with other addresses, binds nothing and changes nothing (two kernels, a restart, Zoom's resend).
    expect(await ring('OpAbC123', uuid, stream, ['wss://other.zoom.us/x'])).toBe(0);
    expect((await row(started.sessionId))?.rtms_server_urls).toEqual(URLS);
    // Another stream of the same operator finds no waiting, unbound session.
    expect(await ring('OpAbC123', ids().uuid, ids().stream)).toBe(0);
  });

  it('binds nothing for a session Ludy never asked Zoom to stream, one asked too long ago, an operator with no active connection, or no operator match at all', async () => {
    const never = await requested('recorder', 'OpNever01', { requestedAgo: 'never' });
    expect(await ring('OpNever01', ids().uuid, ids().stream)).toBe(0);
    expect((await row(never.started.sessionId))?.rtms_stream_key).toBeNull();
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE ended_at IS NULL");

    const old = await requested('recorder', 'OpOld0001', { requestedAgo: '11 minutes' });
    expect(await ring('OpOld0001', ids().uuid, ids().stream)).toBe(0);
    expect((await row(old.started.sessionId))?.rtms_stream_key).toBeNull();
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE ended_at IS NULL");

    const expired = await requested('recorder', 'OpExp0001', { connectionStatus: 'expired' });
    expect(await ring('OpExp0001', ids().uuid, ids().stream)).toBe(0);
    expect((await row(expired.started.sessionId))?.rtms_stream_key).toBeNull();
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE ended_at IS NULL");

    const mine = await requested('recorder', 'OpMine001');
    // Somebody else's Zoom user id is not this recorder's.
    expect(await ring('OpSomeoneElse', ids().uuid, ids().stream)).toBe(0);
    expect((await row(mine.started.sessionId))?.rtms_stream_key).toBeNull();
  });

  it('binds nothing when two waiting sessions match the operator (the same Zoom account connected by two recorders): it fails closed', async () => {
    const a = await requested('recorder', 'OpTwin001');
    const b = await requested('other', 'OpTwin001');
    expect(await ring('OpTwin001', ids().uuid, ids().stream)).toBe(0);
    expect((await row(a.started.sessionId))?.rtms_stream_key).toBeNull();
    expect((await row(b.started.sessionId))?.rtms_stream_key).toBeNull();
  });

  it('binds a stream once when two rings of it arrive at the same time, and not a session whose life is over', async () => {
    const { started } = await requested('recorder', 'OpRace001');
    const { uuid, stream } = ids();
    const both = await Promise.all([ring('OpRace001', uuid, stream), ring('OpRace001', uuid, stream)]);
    expect([...both].sort()).toEqual([0, 1]);
    expect((await row(started.sessionId))?.rtms_stream_key).toBe(sha(`${uuid}|${stream}`));
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE ended_at IS NULL");

    // A session past its expiry is not bound, and one whose capture ended is not either.
    const lapsed = await requested('recorder', 'OpLapsed1');
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET expires_at = now() - interval '1 second', created_at = now() - interval '1 hour' WHERE id = $1", [lapsed.started.sessionId]);
    expect(await ring('OpLapsed1', ids().uuid, ids().stream)).toBe(0);
    const closed = await requested('recorder', 'OpClosed1');
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE meeting_id = $1", [closed.meetingId]);
    expect(await ring('OpClosed1', ids().uuid, ids().stream)).toBe(0);
  });

  it('refuses addresses that are not wss on a zoom.us host, a stale or malformed event time and malformed ids, and binds nothing', async () => {
    const { started } = await requested('recorder', 'OpBad0001');
    const { uuid, stream } = ids();
    for (const urls of [['ws://rtms.zoom.us/x'], ['wss://evil.example.com/x'], ['wss://rtms.zoom.us.evil.com/x'], ['wss://user:pw@rtms.zoom.us/x'], ['wss://rtms.zoom.us:8443/x'], [URLS[0] as string, 'wss://evil.example.com/y']]) {
      expect(await ring('OpBad0001', uuid, stream, urls), urls.join(',')).toBe(0);
    }
    expect(await ring('OpBad0001', uuid, stream, URLS, String(Date.now() - 2 * 3600_000))).toBe(0);
    expect(await ring('OpBad0001', uuid, stream, URLS, 'not a number')).toBe(0);
    expect(await ring('OpBad0001', '', stream)).toBe(0);
    expect(await ring('OpBad0001', uuid, '')).toBe(0);
    expect(await ring('', uuid, stream)).toBe(0);
    expect((await row(started.sessionId))?.rtms_stream_key).toBeNull();
    // The same session still binds for a good notice.
    expect(await ring('OpBad0001', uuid, stream)).toBe(1);
  });

  it('launches a bound session once with a fresh grant: the old grant stops working, the new one exchanges, the addresses are cleared, and two claims at once get one', async () => {
    const { meetingId, started } = await requested('recorder', 'OpLaunch1');
    // An unbound session is not claimable.
    const freshRaw = randomBytes(32).toString('base64url');
    expect(await claim(hashBotSecret(freshRaw))).toEqual([]);
    const { uuid, stream } = ids();
    expect(await ring('OpLaunch1', uuid, stream)).toBe(1);
    const second = randomBytes(32).toString('base64url');
    const both = await Promise.all([claim(hashBotSecret(freshRaw)), claim(hashBotSecret(second))]);
    const rows = both.flat();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ org_id: orgId, session_id: started.sessionId, meeting_id: meetingId, zoom_uuid: uuid, stream_id: stream, server_urls: URLS });
    const launched = await row(started.sessionId);
    expect(launched?.rtms_launched_at).not.toBeNull();
    expect(launched?.rtms_server_urls).toBeNull();
    // A launched session never holds addresses again: the table refuses both at once.
    await expect(sqlAdmin("UPDATE ludy_meetings.bot_session SET rtms_server_urls = ARRAY['wss://rtms-sg.zoom.us/x'] WHERE id = $1", [started.sessionId])).rejects.toThrow(/bot_session_rtms_ck/);
    expect([hashBotSecret(freshRaw), hashBotSecret(second)]).toContain(launched?.grant_hash);
    // Nothing is left to claim.
    expect(await claim(hashBotSecret(randomBytes(32).toString('base64url')))).toEqual([]);
    // The grant the recorder was shown at start no longer works; the fresh one does.
    expect(await exchangeBotGrant(appDb, started.grant, meetingId, FULL_BILLING)).toBeNull();
    const winner = launched?.grant_hash === hashBotSecret(freshRaw) ? freshRaw : second;
    expect(await exchangeBotGrant(appDb, winner, meetingId, FULL_BILLING)).not.toBeNull();
  });

  it('ends the session and capture bound to a stream when Zoom says it stopped, was interrupted or hit its limit, once, and does nothing for a stream that is not ours', async () => {
    const stop = await requested('recorder', 'OpEnd0001');
    const s1 = ids();
    expect(await ring('OpEnd0001', s1.uuid, s1.stream)).toBe(1);
    expect(await end('unknown-uuid', 'unknown-stream', 'stopped')).toBe(0);
    expect(await end(s1.uuid, s1.stream, 'stopped')).toBe(1);
    expect(await end(s1.uuid, s1.stream, 'stopped')).toBe(0);
    expect((await row(stop.started.sessionId))?.status).toBe('ended');
    // Ended before any launch: the addresses do not stay behind.
    expect((await row(stop.started.sessionId))?.rtms_server_urls).toBeNull();
    expect((await sqlAdmin('SELECT ended_reason FROM ludy_meetings.capture_session WHERE meeting_id = $1', [stop.meetingId])).rows[0]).toMatchObject({ ended_reason: 'stopped' });

    const lost = await requested('recorder', 'OpEnd0002');
    const s2 = ids();
    expect(await ring('OpEnd0002', s2.uuid, s2.stream)).toBe(1);
    expect(await end(s2.uuid, s2.stream, 'interrupted')).toBe(1);
    expect((await sqlAdmin('SELECT ended_reason FROM ludy_meetings.capture_session WHERE meeting_id = $1', [lost.meetingId])).rows[0]).toMatchObject({ ended_reason: 'lost' });

    // Zoom's concurrency limit names the meeting and no stream.
    const limited = await requested('recorder', 'OpEnd0003');
    const s3 = ids();
    expect(await ring('OpEnd0003', s3.uuid, s3.stream)).toBe(1);
    expect(await end(s3.uuid, '', 'limited')).toBe(1);
    expect((await row(limited.started.sessionId))?.status).toBe('ended');
    // An event that is none of the three ends nothing.
    const other = await requested('recorder', 'OpEnd0004');
    const s4 = ids();
    expect(await ring('OpEnd0004', s4.uuid, s4.stream)).toBe(1);
    expect(await end(s4.uuid, s4.stream, 'whatever')).toBe(0);
    expect((await row(other.started.sessionId))?.status).toBe('waiting');
  });

  it('the kernel helpers of the doorbell ring and end through the definers: a count each time, none for what binds nothing', async () => {
    const { started } = await requested('recorder', 'OpHelper01');
    const { uuid, stream } = ids();
    const notice = { operatorId: 'OpHelper01', meetingUuid: uuid, streamId: stream, serverUrls: URLS, eventTs: String(Date.now()) };
    expect(await ringBotSession(appDb, { ...notice, operatorId: 'someone-else' })).toBe(0);
    expect(await ringBotSession(appDb, notice)).toBe(1);
    // The same notice again (a restart, a second kernel) binds nothing more.
    expect(await ringBotSession(appDb, notice)).toBe(0);
    // An event that is no end ends nothing; the three that are, end once.
    expect(await endBotSession(appDb, { event: 'meeting.ended', meetingUuid: uuid, streamId: stream })).toBe(0);
    expect((await row(started.sessionId))?.status).toBe('waiting');
    expect(await endBotSession(appDb, { event: 'meeting.rtms_stopped', meetingUuid: uuid, streamId: stream })).toBe(1);
    expect(await endBotSession(appDb, { event: 'meeting.rtms_stopped', meetingUuid: uuid, streamId: stream })).toBe(0);
    expect((await row(started.sessionId))?.status).toBe('ended');
    const limited = await requested('recorder', 'OpHelper02');
    const s2 = ids();
    expect(await ringBotSession(appDb, { ...notice, operatorId: 'OpHelper02', meetingUuid: s2.uuid, streamId: s2.stream })).toBe(1);
    expect(await endBotSession(appDb, { event: 'rtms.concurrency_limited', meetingUuid: s2.uuid, streamId: '' })).toBe(1);
    expect((await row(limited.started.sessionId))?.status).toBe('ended');
  });

  it('starts a session without showing any grant when the Zoom RTMS switch is on: the answer carries none, and no value opens the waiting session until the launch makes one', async () => {
    setBotRtmsEnabled(true);
    const meetingId = (await runtime.execute<{ meetingId: string }>('meetings.meeting.create', CREATE, { actor: asUser('recorder'), orgId })).meetingId;
    const answer = await runtime.execute<Record<string, unknown>>('meetings.bot.start', { meetingId, joinUrl: zoom(), confirmed: true }, { actor: asUser('recorder'), orgId });
    expect(Object.keys(answer).sort()).toEqual(['expiresAt', 'meetingId', 'sessionId']);
    const stored = await row(answer.sessionId as string);
    expect(stored?.status).toBe('waiting');
    // The hash in the row is of a value nobody was shown: neither a guess nor the session id opens it.
    expect(await exchangeBotGrant(appDb, randomBytes(32).toString('base64url'), meetingId, FULL_BILLING)).toBeNull();
    expect(await exchangeBotGrant(appDb, answer.sessionId as string, meetingId, FULL_BILLING)).toBeNull();
    // With the switch off the same command shows the grant once, as before.
    setBotRtmsEnabled(false);
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE ended_at IS NULL");
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET status = 'ended', ended_at = now() WHERE status IN ('waiting', 'claimed')");
    const meetingId2 = (await runtime.execute<{ meetingId: string }>('meetings.meeting.create', CREATE, { actor: asUser('recorder'), orgId })).meetingId;
    const old = await runtime.execute<BotStarted>('meetings.bot.start', { meetingId: meetingId2, joinUrl: zoom(), confirmed: true }, { actor: asUser('recorder'), orgId });
    expect(old.grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('is executable by the API login only (no worker, no tenant login)', async () => {
    const privilege = async (role: string, fn: string) =>
      (await sqlAdmin<{ ok: boolean }>('SELECT pg_catalog.has_function_privilege($1, $2::pg_catalog.regprocedure, \'EXECUTE\') AS ok', [role, fn])).rows[0]?.ok;
    for (const fn of ['ludy_meetings.bot_rtms_ring(text,text,text,text[],text)', 'ludy_meetings.bot_rtms_end(text,text,text)', 'ludy_meetings.bot_rtms_launch_claim(text)']) {
      expect(await privilege('ludy_app', fn), `${fn} app`).toBe(true);
      expect(await privilege('ludy_worker', fn), `${fn} worker`).toBe(false);
      expect(await privilege('ludy_tenant', fn), `${fn} tenant`).toBe(false);
    }
  });
});
