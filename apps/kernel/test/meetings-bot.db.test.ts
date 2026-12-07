// SPDX-License-Identifier: AGPL-3.0-only
// The meeting bot's session and capture grant (ADR-0052 L4b-2, #6080) on a real database: meetings.bot.start refuses with the bot switch off, for anyone but the recorder, without the consent record, for a
// call that is not Zoom's and for a meeting whose recording ended; it takes the meeting's capture as kind 'bot' and refuses a second capture of the same call or meeting with CAPTURE_ALREADY_RUNNING; and it
// issues a grant that is shown once, stored only as its SHA-256, expires, is bound to its one meeting and is spent by its first exchange (bot_grant_exchange, the API login's; bot_grant_peek shows its org first, #7092). No Zoom, no model.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { BOT_GRANT_TTL_SECONDS, type BotStarted } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setBotEnabled } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CREATE = { title: 'Họp khách', consentMethod: 'told_at_start' as const, visibility: 'org' as const, language: 'vi' as const, keepVideo: false };
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

suite('the meeting bot session and its capture grant (L4b-2, #6080)', () => {
  const dbName = `ludy_test_bot_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let appUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => ({ code: (error as { code?: string }).code ?? 'ERR', details: (error as { details?: unknown }).details }),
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
  const create = async (who: string, extra: Record<string, unknown> = {}) => (await runtime.execute<{ meetingId: string }>('meetings.meeting.create', { ...CREATE, ...extra }, { actor: asUser(who), orgId })).meetingId;
  const start = (who: string, meetingId: string, joinUrl: string, over: Record<string, unknown> = {}) => runtime.execute<BotStarted>('meetings.bot.start', { meetingId, joinUrl, confirmed: true, ...over }, { actor: asUser(who), orgId });
  // Each test has its own Zoom call, so what an earlier test left open never decides a later one.
  let call = 0;
  const zoom = () => `https://us02web.zoom.us/j/${String(81_000_000_000 + call++)}`;
  const exchange = (hash: string, meetingId: string) => client(appUrl, (c) => c.query<{ org_id: string; session_id: string; meeting_id: string; recorder_user_id: string }>('SELECT org_id, session_id, meeting_id, recorder_user_id FROM ludy_meetings.bot_grant_exchange($1, $2, $3)', [hash, meetingId, sha256(randomUUID())]));
  const peek = (hash: string, meetingId: string) => client(appUrl, (c) => c.query<{ org_id: string }>('SELECT org_id FROM ludy_meetings.bot_grant_peek($1, $2)', [hash, meetingId]));
  const session = async (meetingId: string) => (await sqlAdmin<{ id: string; status: string; grant_hash: string; platform: string; expires_at: Date; recorder_user_id: string }>('SELECT * FROM ludy_meetings.bot_session WHERE meeting_id = $1', [meetingId])).rows[0];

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
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of ['owner', 'admin', 'recorder', 'other']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'bot', subject: key, email: `${key}@bot.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Bot')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.admin, users.recorder, users.other]);
    setBotEnabled(true);
  }, 300_000);

  // A bot capture stays live for 90 seconds, and one recorder is in one call at a time: each test ends what it opened, so it never decides the next.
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

  it('refuses with BOT_OFF while the deployment\'s switch is off, and changes nothing', async () => {
    const meetingId = await create('recorder');
    setBotEnabled(false);
    expect(await refusal(start('recorder', meetingId, zoom()))).toMatchObject({ code: 'BOT_OFF' });
    expect(await session(meetingId)).toBeUndefined();
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.capture_session WHERE meeting_id = $1', [meetingId])).rowCount).toBe(0);
  });

  it('starts a bot for the recorder\'s own meeting: a capture of kind bot, a session, and a grant shown once and stored only as its hash', async () => {
    const meetingId = await create('recorder');
    const started = await start('recorder', meetingId, zoom());
    expect(started.grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(started.meetingId).toBe(meetingId);
    const row = await session(meetingId);
    expect(row).toMatchObject({ id: started.sessionId, status: 'waiting', platform: 'zoom', grant_hash: sha256(started.grant), recorder_user_id: users.recorder });
    const life = new Date(row?.expires_at as Date).getTime() - Date.now();
    expect(life).toBeGreaterThan((BOT_GRANT_TTL_SECONDS - 60) * 1000);
    expect(life).toBeLessThanOrEqual(BOT_GRANT_TTL_SECONDS * 1000);
    expect((await sqlAdmin<{ kind: string }>('SELECT kind FROM ludy_meetings.capture_session WHERE meeting_id = $1 AND ended_at IS NULL', [meetingId])).rows).toEqual([{ kind: 'bot' }]);
    // The grant is in no table and no audit row, and the audit row names the session.
    const everywhere = await sqlAdmin<{ hit: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ludy_kernel.audit_event e WHERE e.org_id = $1 AND e::text LIKE '%' || $2 || '%') AS hit`,
      [orgId, started.grant],
    );
    expect(everywhere.rows[0]?.hit).toBe(false);
    const audited = await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.bot.start' AND audit_event::text LIKE '%' || $2 || '%'`, [orgId, started.sessionId]);
    expect(Number(audited.rows[0]?.n)).toBe(1);
  });

  it('refuses anyone who is not the recorder: an owner, an admin and another member', async () => {
    const meetingId = await create('recorder');
    for (const who of ['owner', 'admin', 'other']) expect(await refusal(start(who, meetingId, zoom())), who).toMatchObject({ code: 'FORBIDDEN' });
    expect(await session(meetingId)).toBeUndefined();
  });

  it('refuses without a confirmed click', async () => {
    const meetingId = await create('recorder');
    expect(await refusal(start('recorder', meetingId, zoom(), { confirmed: false }))).not.toBeNull();
    expect(await refusal(runtime.execute('meetings.bot.start', { meetingId, joinUrl: zoom() }, { actor: asUser('recorder'), orgId }))).not.toBeNull();
    expect(await session(meetingId)).toBeUndefined();
  });

  it('refuses with CONSENT_MISSING when the meeting has no consent record', async () => {
    const meetingId = await create('recorder');
    await sqlAdmin("UPDATE ludy_meetings.meeting SET consent_notice_version = '' WHERE id = $1", [meetingId]);
    expect(await refusal(start('recorder', meetingId, zoom()))).toMatchObject({ code: 'CONSENT_MISSING' });
    await sqlAdmin("UPDATE ludy_meetings.meeting SET consent_notice_version = '2026-11-v1', consent_confirmed_by = $2 WHERE id = $1", [meetingId, users.other]);
    expect(await refusal(start('recorder', meetingId, zoom()))).toMatchObject({ code: 'CONSENT_MISSING' });
    expect(await session(meetingId)).toBeUndefined();
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.capture_session WHERE meeting_id = $1', [meetingId])).rowCount).toBe(0);
  });

  it('is for Zoom calls only, and not for a meeting whose recording ended', async () => {
    const meetingId = await create('recorder');
    for (const url of ['https://meet.google.com/abc-defg-hij', 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0', 'https://example.com/j/81000000000', 'not a url']) {
      expect(await refusal(start('recorder', meetingId, url)), url).toMatchObject({ code: 'BOT_PLATFORM_UNSUPPORTED' });
    }
    await sqlAdmin("UPDATE ludy_meetings.meeting SET ended_at = now() WHERE id = $1", [meetingId]);
    expect(await refusal(start('recorder', meetingId, zoom()))).toMatchObject({ code: 'LIVE_CLOSED' });
    expect(await session(meetingId)).toBeUndefined();
  });

  it('refuses a second capture of the same meeting or of the same call with CAPTURE_ALREADY_RUNNING', async () => {
    const url = zoom();
    const first = await create('recorder');
    await start('recorder', first, url);
    // The same meeting again: the bot already holds it, and the recorder is told which kind and since when.
    const again = await refusal(start('recorder', first, zoom()));
    expect(again).toMatchObject({ code: 'CAPTURE_ALREADY_RUNNING', details: { kind: 'bot' } });
    // The same call in another meeting of another member: held, and told nothing more.
    const second = await create('other');
    expect(await refusal(start('other', second, url))).toMatchObject({ code: 'CAPTURE_ALREADY_RUNNING' });
    expect(await session(second)).toBeUndefined();
    // A meeting a client is already recording (an app capture) takes no bot.
    const held = await create('admin', { capture: { joinUrl: zoom() } });
    expect(await refusal(start('admin', held, zoom()))).toMatchObject({ code: 'CAPTURE_ALREADY_RUNNING', details: { kind: 'app' } });
    expect(await session(held)).toBeUndefined();
  });

  it('spends a grant at its first exchange, once, and only for the meeting it was issued for', async () => {
    const meetingId = await create('recorder');
    const other = await create('recorder');
    const started = await start('recorder', meetingId, zoom());
    const hash = sha256(started.grant);
    // Bound to one meeting: another meeting's id gets nothing, and the grant stays good.
    expect((await exchange(hash, other)).rows).toEqual([]);
    expect((await session(meetingId))?.status).toBe('waiting');
    const won = await exchange(hash, meetingId);
    expect(won.rows).toEqual([{ org_id: orgId, session_id: started.sessionId, meeting_id: meetingId, recorder_user_id: users.recorder }]);
    expect((await session(meetingId))?.status).toBe('claimed');
    // Spent: the same grant again gets nothing.
    expect((await exchange(hash, meetingId)).rows).toEqual([]);
  });

  it('peeks the org of a live grant without spending it, and tells nothing for any grant the exchange would refuse (#7092)', async () => {
    const meetingId = await create('recorder');
    const other = await create('recorder');
    const started = await start('recorder', meetingId, zoom());
    const hash = sha256(started.grant);
    // The org and nothing else, as often as asked, and the grant stays good.
    expect((await peek(hash, meetingId)).rows).toEqual([{ org_id: orgId }]);
    expect((await peek(hash, meetingId)).rows).toEqual([{ org_id: orgId }]);
    expect((await session(meetingId))?.status).toBe('waiting');
    // Another meeting, an unknown grant and a malformed one get the same nothing.
    expect((await peek(hash, other)).rows).toEqual([]);
    expect((await peek(sha256('never issued'), meetingId)).rows).toEqual([]);
    expect((await peek('not a hash', meetingId)).rows).toEqual([]);
    // Spent: no longer shown.
    expect((await exchange(hash, meetingId)).rows).toHaveLength(1);
    expect((await peek(hash, meetingId)).rows).toEqual([]);
    // A recorder holds one call at a time: end this capture before the next start.
    const endCapture = (id: string) => sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE meeting_id = $1", [id]);
    await endCapture(meetingId);
    // Expired, a recorder who left, a capture that is over: nothing either.
    const old = await create('recorder');
    const expired = await start('recorder', old, zoom());
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET created_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes' WHERE id = $1", [expired.sessionId]);
    expect((await peek(sha256(expired.grant), old)).rows).toEqual([]);
    await endCapture(old);
    const left = await create('other');
    const gone = await start('other', left, zoom());
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [orgId, users.other]);
    expect((await peek(sha256(gone.grant), left)).rows).toEqual([]);
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, users.other]);
    const over = await create('recorder');
    const ended = await start('recorder', over, zoom());
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE meeting_id = $1", [over]);
    expect((await peek(sha256(ended.grant), over)).rows).toEqual([]);
  });

  it('lets exactly one of three concurrent exchanges of the same grant win', async () => {
    const meetingId = await create('recorder');
    const started = await start('recorder', meetingId, zoom());
    const hash = sha256(started.grant);
    const results = await Promise.all([exchange(hash, meetingId), exchange(hash, meetingId), exchange(hash, meetingId)]);
    expect(results.map((r) => r.rows.length).sort()).toEqual([0, 0, 1]);
    expect((await session(meetingId))?.status).toBe('claimed');
  });

  it('refuses a reader of the meeting who is not its recorder', async () => {
    const meetingId = await create('recorder', { visibility: 'attendees', readerUserIds: [users.other] });
    expect(await refusal(start('other', meetingId, zoom()))).toMatchObject({ code: 'FORBIDDEN' });
    expect(await session(meetingId)).toBeUndefined();
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.capture_session WHERE meeting_id = $1', [meetingId])).rowCount).toBe(0);
  });

  it('refuses an expired grant, an unknown one and a malformed one alike', async () => {
    const meetingId = await create('recorder');
    const started = await start('recorder', meetingId, zoom());
    await sqlAdmin("UPDATE ludy_meetings.bot_session SET created_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes' WHERE id = $1", [started.sessionId]);
    expect((await exchange(sha256(started.grant), meetingId)).rows).toEqual([]);
    expect((await session(meetingId))?.status).toBe('waiting');
    expect((await exchange(sha256('never issued'), meetingId)).rows).toEqual([]);
    expect((await exchange('not a hash', meetingId)).rows).toEqual([]);
  });

  it('refuses an exchange of a grant whose recorder has since left the org, and whose capture is over', async () => {
    const left = await create('other');
    const gone = await start('other', left, zoom());
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [orgId, users.other]);
    expect((await exchange(sha256(gone.grant), left)).rows).toEqual([]);
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, users.other]);
    const over = await create('recorder');
    const ended = await start('recorder', over, zoom());
    await sqlAdmin("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE meeting_id = $1", [over]);
    expect((await exchange(sha256(ended.grant), over)).rows).toEqual([]);
  });

  it('keeps the table and the exchange from every login but the ones meant: the API login reads nothing, and the worker login cannot exchange', async () => {
    const meetingId = await create('recorder');
    const started = await start('recorder', meetingId, zoom());
    await expect(client(appUrl, (c) => c.query('SELECT grant_hash FROM ludy_meetings.bot_session'))).rejects.toThrow(/permission denied/);
    await expect(client(appUrl, (c) => c.query('INSERT INTO ludy_meetings.bot_session (org_id, meeting_id, recorder_user_id, platform, grant_hash, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval \'1 minute\')', [orgId, meetingId, users.recorder, 'zoom', '0'.repeat(64)]))).rejects.toThrow(/permission denied/);
    await expect(client(workerUrl, (c) => c.query('SELECT * FROM ludy_meetings.bot_grant_exchange($1, $2, $3)', [sha256(started.grant), meetingId, sha256('a token')]))).rejects.toThrow(/permission denied/);
    await expect(client(workerUrl, (c) => c.query('SELECT * FROM ludy_meetings.bot_grant_peek($1, $2)', [sha256(started.grant), meetingId]))).rejects.toThrow(/permission denied/);
    // The session is untouched by those tries.
    expect((await session(meetingId))?.status).toBe('waiting');
    // The table holds a grant's hash and the hash of a session token (#6081), the Zoom stream's ids and addresses of the RTMS wiring (#7112), and nothing that could be the grant or the token.
    const columns = await sqlAdmin<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'ludy_meetings' AND table_name = 'bot_session' ORDER BY ordinal_position`);
    expect(columns.rows.map((r) => r.column_name)).toEqual(['org_id', 'id', 'meeting_id', 'recorder_user_id', 'platform', 'grant_hash', 'status', 'created_at', 'expires_at', 'claimed_at', 'ended_at', 'token_hash', 'token_expires_at', 'notice_confirmed_at', 'last_chunk_at', 'rtms_requested_at', 'rtms_stream_key', 'rtms_meeting_uuid', 'rtms_stream_id', 'rtms_server_urls', 'rtms_bound_at']);
  });

  it('is gone with its meeting, and takes no idempotency key, so no replay can store the grant', async () => {
    const meetingId = await create('recorder');
    expect(await refusal(runtime.execute('meetings.bot.start', { meetingId, joinUrl: zoom(), confirmed: true }, { actor: asUser('recorder'), orgId, idempotencyKey: 'bot-start-1' }))).not.toBeNull();
    expect(await session(meetingId)).toBeUndefined();
    await start('recorder', meetingId, zoom());
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE id = $1', [meetingId]);
    expect(await session(meetingId)).toBeUndefined();
  });

  it('is deleted with the org: the purge names the table, and a session goes with its meeting', async () => {
    const def = await sqlAdmin<{ named: boolean }>(`SELECT pg_get_functiondef('ludy_kernel.org_purge(integer)'::regprocedure) ~ 'ludy_meetings.bot_session' AS named`);
    expect(def.rows[0]?.named).toBe(true);
    // The purge deletes the org's meetings, and the session is tied to its meeting with ON DELETE CASCADE: no row outlives it.
    const meetingId = await create('recorder');
    await start('recorder', meetingId, zoom());
    expect((await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingId])).rowCount).toBe(1);
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.bot_session WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId])).rowCount).toBe(0);
  });

  it('keeps a recorder to one call at a time: a second meeting of theirs is refused while the first holds', async () => {
    const first = await create('recorder');
    await start('recorder', first, zoom());
    const second = await create('recorder');
    expect(await refusal(start('recorder', second, zoom()))).toMatchObject({ code: 'CAPTURE_ALREADY_RUNNING', details: { kind: 'bot', own: true } });
    expect(await session(second)).toBeUndefined();
  });
});
