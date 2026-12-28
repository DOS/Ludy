// SPDX-License-Identifier: AGPL-3.0-only
// Meeting platforms and the recordings they offer (meetings integrations C1, #3173) on a real database: a member connects (the offline sandbox) and sees only their own connection and
// recordings, the worker's sweep replaces the suggestions through one definer, the import walks suggested -> importing -> staged -> claimed -> imported and refuses every other step, another member
// cannot touch the row, the sweep expires what nobody claimed (a faked clock: the test moves the timestamps as the table owner), a disconnect waits for an import in flight and deletes everything it
// listed, and the sealed credential reaches the worker alone, only while the member is still in the org. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { captureCallKey, createOrg, kernelCommands, kernelQueries, setMeetingPlatformVideoImport, upsertIdentity } from '@ludy/kernel';
import { meetingsQueries } from '@ludy/mod-meetings';
import { vietnamToday, type MeetingPlatformConnectionView, type MeetingPlatformRecordingView } from '@ludy/kernel-contract';
import { DomainError, Runtime, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'meeting-platform-test' };
const MIN = 60_000;

// The click that starts an import and the recording of its media belong to the meetings module's commands; the test stands in for them with the same definer calls.
const asDomain = (error: unknown): never => {
  const message = (error as { message?: string } | null)?.message ?? 'ERR';
  throw new DomainError(message, 409, message);
};
const begin = defineCommand({
  name: 'test.mp.begin',
  input: z.strictObject({ recordingId: z.string(), meetingId: z.string(), stagingKey: z.string() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  handler: async (ctx, input) => {
    await sql`SELECT ludy_kernel.meeting_platform_recording_begin(${input.recordingId}::uuid, ${input.meetingId}::uuid, ${input.stagingKey})`.execute(ctx.trx).catch(asDomain);
    return { ok: true };
  },
});
const imported = defineCommand({
  name: 'test.mp.imported',
  input: z.strictObject({ meetingId: z.string() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  handler: async (ctx, input) => {
    await sql`SELECT ludy_kernel.meeting_platform_recording_imported(${input.meetingId}::uuid)`.execute(ctx.trx).catch(asDomain);
    return { ok: true };
  },
});
// Hands the definer a body the command's own schema would have refused.
const rawReplace = defineCommand({
  name: 'test.mp.raw_replace',
  input: z.strictObject({ connectionId: z.string(), rows: z.unknown() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.meeting_platform_recording_replace(${input.connectionId}::uuid, ${JSON.stringify(input.rows)}::jsonb) AS n`.execute(ctx.trx).catch(asDomain);
    return { count: rows[0]?.n };
  },
});
const recordingRows = defineQuery({
  name: 'test.mp.recording_rows',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx): Promise<number> => (await ctx.trx.selectFrom('ludy_kernel.meeting_platform_recording').select('id').where('org_id', '=', ctx.orgId).execute()).length,
});

suite('meeting platforms on PostgreSQL (meetings integrations C1, #3173)', () => {
  const dbName = `ludy_test_meeting_platform_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let api: Runtime;
  let apiWithoutMeetings: Runtime;
  let worker: Runtime;
  let personDb: ReturnType<typeof createDb>;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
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
  // The meeting a click made: begin checks that it exists and is the member's to record, so the test makes a real one (as the command does) with the platform-notice consent.
  const meetingFor = async (o: { orgId: string }, user: string): Promise<string> =>
    (await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_meetings.meeting (org_id, recorder_user_id, title, consent_method, consent_confirmed_by, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp thử', 'platform_notice', $2, '2026-11-imp-v1', current_date + 7, current_date + 30) RETURNING id`,
      [o.orgId, user],
    )).rows[0]?.id as string;
  const person = (name: string) => upsertIdentity(personDb, { issuer: 'mp', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@mp.test`, name: null });

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Công ty ${randomUUID().slice(0, 6)}`);
    const lan = await person('lan');
    const nam = await person('nam');
    const viewer = await person('viewer');
    await sqlAdmin("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, lan, nam, viewer]);
    const exec = <T = unknown>(user: string, command: string, input: unknown = {}) => api.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T = unknown>(user: string, name: string, input: unknown = {}) => api.query<T>(name, input, { actor: asUser(user), orgId });
    const sys = <T = unknown>(command: string, input: unknown = {}) => worker.execute<T>(command, input, { actor: SYSTEM, orgId });
    const sysQuery = <T = unknown>(name: string, input: unknown = {}) => worker.query<T>(name, input, { actor: SYSTEM, orgId });
    return { orgId, owner, lan, nam, viewer, exec, query, sys, sysQuery };
  }
  type Org = Awaited<ReturnType<typeof org>>;

  const envelopeOf = (text: string) => Buffer.from(text).toString('base64');
  async function connect(o: Org, user: string, account = `${randomUUID().slice(0, 8)}@sandbox.test`, provider: 'sandbox' | 'zoom' = 'sandbox', secret = 'sealed-bytes-1') {
    const done = await o.exec<{ connectionId: string; reconnected: boolean }>(user, 'kernel.meeting_platform.connect', {
      provider,
      externalAccount: account,
      displayName: `Tài khoản ${account}`,
      scopes: ['recordings.read'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: 'k1', envelope: envelopeOf(secret) },
    });
    return { ...done, account, secret };
  }

  const listed = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    title: `Họp ${id}`,
    startedAt: new Date(Date.now() - 3_600_000).toISOString(),
    lengthSeconds: 1800,
    sizeBytes: 123_456,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: false,
    ...over,
  });
  const replace = (o: Org, connectionId: string, rows: unknown[]) => o.sys<{ count: number }>('kernel.meeting_platform.recording_replace', { connectionId, rows });
  const mine = (o: Org, user: string) => o.query<MeetingPlatformRecordingView[]>(user, 'kernel.meeting_platform.recordings');
  const rowOf = async (externalId: string, connectionId: string) =>
    (await sqlAdmin<{ id: string; status: string; title: string; staging_key: string | null; error_code: string | null; meeting_id: string | null; size_bytes: string | null }>(
      'SELECT id, status, title, staging_key, error_code, meeting_id, size_bytes FROM ludy_kernel.meeting_platform_recording WHERE connection_id = $1 AND external_id = $2',
      [connectionId, externalId],
    )).rows[0];
  const idOf = async (externalId: string, connectionId: string) => (await rowOf(externalId, connectionId))?.id as string;
  const stagingKey = () => `staging/${randomBytes(32).toString('hex')}`;
  // Walks one listed recording to `importing` as its member, returning the ids the later steps need.
  async function importing(o: Org, user: string, connectionId: string, externalId: string) {
    await replace(o, connectionId, [listed(externalId)]);
    const recordingId = await idOf(externalId, connectionId);
    const meetingId = await meetingFor(o, user);
    const key = stagingKey();
    await o.exec(user, 'test.mp.begin', { recordingId, meetingId, stagingKey: key });
    return { recordingId, meetingId, key };
  }
  const staged = async (o: Org, user: string, connectionId: string, externalId: string) => {
    const r = await importing(o, user, connectionId, externalId);
    await o.sys('kernel.meeting_platform.import_staged', { recordingId: r.recordingId, stagingKey: r.key });
    return r;
  };
  const claimed = async (o: Org, user: string, connectionId: string, externalId: string) => {
    const r = await staged(o, user, connectionId, externalId);
    await o.exec(user, 'kernel.meeting_platform.import.claim', { recordingId: r.recordingId, meetingId: r.meetingId });
    return r;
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
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    personDb = createDb(appPool);
    const kernelDefs = { commands: [...kernelCommands, begin, imported, rawReplace], queries: [...kernelQueries({ inboundDomain: null }), recordingRows] };
    const defs = { commands: kernelDefs.commands, queries: [...kernelDefs.queries, ...meetingsQueries] };
    api = new Runtime(personDb, { manifests: TEST_MANIFESTS }).register(defs);
    apiWithoutMeetings = new Runtime(personDb, { manifests: TEST_MANIFESTS }).register(kernelDefs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(defs);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lets a member connect, shows the connection and its recordings to that member alone, and refuses a viewer', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    expect(c.reconnected).toBe(false);
    await replace(o, c.connectionId, [listed('r1')]);
    const view = await o.query<MeetingPlatformConnectionView[]>(o.lan, 'kernel.meeting_platform.connections');
    expect(view).toMatchObject([{ id: c.connectionId, provider: 'sandbox', status: 'active', statusReason: null }]);
    expect(Object.keys(view[0] as object).sort()).toEqual(['canCreateMeetings', 'connectedAt', 'displayName', 'id', 'lastSyncedAt', 'provider', 'status', 'statusReason']);
    expect(await mine(o, o.lan)).toMatchObject([{ connectionId: c.connectionId, provider: 'sandbox', title: 'Họp r1', status: 'suggested', hasAudio: true, sizeBytes: 123_456, lengthSeconds: 1800, meetingId: null, errorCode: null }]);
    // Another member, an owner and a viewer read none of it.
    for (const who of [o.nam, o.owner, o.viewer]) {
      expect(await o.query(who, 'kernel.meeting_platform.connections')).toEqual([]);
      expect(await mine(o, who)).toEqual([]);
    }
    // The system context reads no recording through the tenant role: the row policy is the member's alone.
    expect(await o.sysQuery<number>('test.mp.recording_rows')).toBe(0);
    // Connecting the same account again is a reconnect of the same row.
    expect(await connect(o, o.lan, c.account)).toMatchObject({ connectionId: c.connectionId, reconnected: true });
    expect(await o.query<unknown[]>(o.lan, 'kernel.meeting_platform.connections')).toHaveLength(1);
    await expect(connect(o, o.viewer)).rejects.toMatchObject({ status: 403 });
    // The audit row holds the ids and provider, never the sealed bytes or the account.
    const audit = await sqlAdmin<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.meeting_platform.connect' AND outcome = 'ok'", [o.orgId]);
    expect(audit.rows.length).toBe(2);
    const text = JSON.stringify(audit.rows);
    expect(text).not.toContain(envelopeOf(c.secret));
    expect(text).not.toContain(c.account);
    expect(text).toContain(c.connectionId);
  });

  it('C2a: every listed recording carries how big a video this deployment can take the audio out of, null when it cannot (#3306)', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    await replace(o, c.connectionId, [listed('v1', { hasAudio: false, hasVideo: true })]);
    // The default is off: no crove-media, no video import.
    expect(await mine(o, o.lan)).toMatchObject([{ hasAudio: false, hasVideo: true, videoImportMaxBytes: null }]);
    setMeetingPlatformVideoImport(1024 ** 3);
    try {
      expect(await mine(o, o.lan)).toMatchObject([{ videoImportMaxBytes: 1024 ** 3 }]);
    } finally {
      setMeetingPlatformVideoImport(null);
    }
  });

  it('a connection that is expired comes back active, to be listed again, when the member connects again', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    await sqlAdmin("UPDATE ludy_kernel.meeting_platform_connection SET status = 'expired', status_reason = 'grant revoked', last_synced_at = now() WHERE id = $1", [c.connectionId]);
    expect(await o.query<MeetingPlatformConnectionView[]>(o.lan, 'kernel.meeting_platform.connections')).toMatchObject([{ status: 'expired', statusReason: 'grant revoked' }]);
    await connect(o, o.lan, c.account, 'sandbox', 'sealed-bytes-2');
    expect(await o.query<MeetingPlatformConnectionView[]>(o.lan, 'kernel.meeting_platform.connections')).toMatchObject([{ status: 'active', statusReason: null, lastSyncedAt: null }]);
  });

  it('starts and finishes a Zoom connect attempt once, for the same member only, wipes the verifier, keeps hash and verifier out of the audit, and refuses a viewer', async () => {
    const o = await org();
    const hash = `sha256:${randomBytes(32).toString('hex')}`;
    const verifier = randomBytes(48).toString('base64url');
    const begun = await o.exec<{ attemptId: string; expiresAt: string }>(o.lan, 'kernel.meeting_platform.oauth_begin', { provider: 'zoom', stateHash: hash, codeVerifier: verifier });
    expect(new Date(begun.expiresAt).getTime()).toBeGreaterThan(Date.now());
    // The attempt is stored under the recording provider's own name, never the calendar's.
    const stored = await sqlAdmin<{ provider: string }>('SELECT provider FROM ludy_kernel.oauth_state WHERE state_hash = $1', [hash]);
    expect(stored.rows.map((r) => r.provider)).toEqual(['zoom_recordings']);
    // Another member cannot finish it, and an unknown state says the same thing.
    await expect(o.exec(o.nam, 'kernel.meeting_platform.oauth_consume', { provider: 'zoom', stateHash: hash })).rejects.toMatchObject({ code: 'OAUTH_STATE_INVALID' });
    await expect(o.exec(o.lan, 'kernel.meeting_platform.oauth_consume', { provider: 'zoom', stateHash: `sha256:${randomBytes(32).toString('hex')}` })).rejects.toMatchObject({ code: 'OAUTH_STATE_INVALID' });
    expect(await o.exec(o.lan, 'kernel.meeting_platform.oauth_consume', { provider: 'zoom', stateHash: hash })).toEqual({ codeVerifier: verifier });
    await expect(o.exec(o.lan, 'kernel.meeting_platform.oauth_consume', { provider: 'zoom', stateHash: hash })).rejects.toMatchObject({ code: 'OAUTH_STATE_USED' });
    // The verifier is wiped with the consume.
    const row = await sqlAdmin<{ code_verifier: string | null }>('SELECT code_verifier FROM ludy_kernel.oauth_state WHERE state_hash = $1', [hash]);
    expect(row.rows[0]?.code_verifier).toBeNull();
    // An attempt that ran out is refused as expired.
    const late = `sha256:${randomBytes(32).toString('hex')}`;
    await o.exec(o.lan, 'kernel.meeting_platform.oauth_begin', { provider: 'zoom', stateHash: late, codeVerifier: verifier });
    await sqlAdmin("UPDATE ludy_kernel.oauth_state SET expires_at = now() - interval '1 minute' WHERE state_hash = $1", [late]);
    await expect(o.exec(o.lan, 'kernel.meeting_platform.oauth_consume', { provider: 'zoom', stateHash: late })).rejects.toMatchObject({ code: 'OAUTH_STATE_EXPIRED' });
    // A viewer starts none; a platform that has no connect dialog (the sandbox) is not a provider of the command.
    await expect(o.exec(o.viewer, 'kernel.meeting_platform.oauth_begin', { provider: 'zoom', stateHash: `sha256:${randomBytes(32).toString('hex')}`, codeVerifier: null })).rejects.toMatchObject({ status: 403 });
    await expect(o.exec(o.lan, 'kernel.meeting_platform.oauth_begin', { provider: 'sandbox', stateHash: `sha256:${randomBytes(32).toString('hex')}`, codeVerifier: null })).rejects.toMatchObject({ code: expect.stringMatching(/VALIDATION|INVALID/) });
    // The audit rows name the attempt and the provider, never the hash or the verifier.
    const audit = await sqlAdmin<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'kernel.meeting_platform.oauth_%' AND outcome = 'ok'", [o.orgId]);
    expect(audit.rows.length).toBeGreaterThanOrEqual(3);
    const text = JSON.stringify(audit.rows);
    expect(text).not.toContain(hash);
    expect(text).not.toContain(verifier);
    expect(text).toContain(begun.attemptId);
  });

  it('refresh clears the last sync of the member own active connections, one or all, and no other', async () => {
    const o = await org();
    const a = await connect(o, o.lan);
    const b = await connect(o, o.lan);
    const expired = await connect(o, o.lan);
    const theirs = await connect(o, o.nam);
    await sqlAdmin("UPDATE ludy_kernel.meeting_platform_connection SET last_synced_at = now() WHERE org_id = $1", [o.orgId]);
    await sqlAdmin("UPDATE ludy_kernel.meeting_platform_connection SET status = 'expired' WHERE id = $1", [expired.connectionId]);
    const synced = async () => Object.fromEntries((await sqlAdmin<{ id: string; s: boolean }>('SELECT id, last_synced_at IS NOT NULL AS s FROM ludy_kernel.meeting_platform_connection WHERE org_id = $1', [o.orgId])).rows.map((r) => [r.id, r.s]));
    expect(await o.exec(o.lan, 'kernel.meeting_platform.refresh', { connectionId: a.connectionId })).toEqual({ refreshed: 1 });
    expect(await synced()).toMatchObject({ [a.connectionId]: false, [b.connectionId]: true, [expired.connectionId]: true, [theirs.connectionId]: true });
    // Another member's id is not theirs to refresh: nothing changes, nothing is revealed.
    expect(await o.exec(o.nam, 'kernel.meeting_platform.refresh', { connectionId: b.connectionId })).toEqual({ refreshed: 0 });
    expect(await o.exec(o.lan, 'kernel.meeting_platform.refresh', {})).toEqual({ refreshed: 2 });
    expect(await synced()).toMatchObject({ [a.connectionId]: false, [b.connectionId]: false, [expired.connectionId]: true, [theirs.connectionId]: true });
    await expect(o.exec(o.viewer, 'kernel.meeting_platform.refresh', {})).rejects.toMatchObject({ status: 403 });
  });

  it('recording_replace inserts, updates the facts of a suggestion, deletes the ones the platform no longer lists and keeps every other row', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    expect(await replace(o, c.connectionId, [listed('a'), listed('b'), listed('c')])).toEqual({ count: 3 });
    expect((await mine(o, o.lan)).map((r) => r.title).sort()).toEqual(['Họp a', 'Họp b', 'Họp c']);
    expect((await sqlAdmin<{ l: boolean }>('SELECT last_synced_at IS NOT NULL AS l FROM ludy_kernel.meeting_platform_connection WHERE id = $1', [c.connectionId])).rows[0]?.l).toBe(true);
    // a changes, b and c vanish, d is new; a repeated id counts once.
    expect(await replace(o, c.connectionId, [listed('a', { title: 'Đã đổi', hasVideo: true, sizeBytes: null, lengthSeconds: null }), listed('d'), listed('d')])).toEqual({ count: 2 });
    expect((await rowOf('a', c.connectionId))?.title).toBe('Đã đổi');
    expect(await rowOf('b', c.connectionId)).toBeUndefined();
    expect(await rowOf('c', c.connectionId)).toBeUndefined();
    expect(await mine(o, o.lan)).toHaveLength(2);
    expect((await mine(o, o.lan)).find((r) => r.title === 'Đã đổi')).toMatchObject({ hasVideo: true, sizeBytes: null, lengthSeconds: null });
    // A dismissed row, an importing row and a failed row keep their state and their title, and the platform's list does not bring them back as suggestions.
    const dismissed = await idOf('d', c.connectionId);
    await o.exec(o.lan, 'kernel.meeting_platform.recording.dismiss', { recordingId: dismissed });
    const running = await importing(o, o.lan, c.connectionId, 'run');
    const failed = await importing(o, o.lan, c.connectionId, 'fail');
    await o.sys('kernel.meeting_platform.import_failed', { recordingId: failed.recordingId, code: 'download_failed', stagingKey: failed.key });
    expect(await replace(o, c.connectionId, [listed('d', { title: 'Mới' }), listed('run', { title: 'Mới' }), listed('fail', { title: 'Mới' })])).toEqual({ count: 0 });
    expect(await rowOf('d', c.connectionId)).toMatchObject({ status: 'dismissed', title: 'Họp d' });
    expect(await rowOf('run', c.connectionId)).toMatchObject({ status: 'importing', title: 'Họp run' });
    expect(await rowOf('fail', c.connectionId)).toMatchObject({ status: 'failed', title: 'Họp fail', error_code: 'download_failed' });
    // An empty list deletes the suggestions only ('a' went; the three rows above stay).
    expect(await replace(o, c.connectionId, [])).toEqual({ count: 0 });
    expect(await rowOf('a', c.connectionId)).toBeUndefined();
    expect(await sqlAdmin('SELECT 1 FROM ludy_kernel.meeting_platform_recording WHERE connection_id = $1', [c.connectionId]).then((r) => r.rowCount)).toBe(3);
    expect(running.recordingId).toBeTruthy();
  });

  it('recording_replace rejects bad rows and does nothing for a connection that is gone, not active or not in the org', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    // The command's own schema.
    for (const rows of [Array.from({ length: 101 }, (_, i) => listed(`x${i}`)), [listed('a', { startedAt: 'yesterday' })], [listed('')], [listed('a', { title: 'x'.repeat(201) })], [{ ...listed('a'), extra: 1 }]]) {
      expect(await refuses(replace(o, c.connectionId, rows))).toBe('VALIDATION');
    }
    // The definer's, behind it.
    const raw = (rows: unknown) => o.sys('test.mp.raw_replace', { connectionId: c.connectionId, rows });
    expect(await refuses(raw({ id: 'a' }))).toBe('MEETING_PLATFORM_INVALID');
    expect(await refuses(raw([{ startedAt: new Date().toISOString() }]))).toBe('MEETING_PLATFORM_INVALID');
    expect(await refuses(raw([{ id: '', startedAt: new Date().toISOString() }]))).toBe('MEETING_PLATFORM_INVALID');
    expect(await refuses(raw([{ id: 'a' }]))).toBe('MEETING_PLATFORM_INVALID');
    expect(await refuses(raw(Array.from({ length: 101 }, (_, i) => ({ id: `x${i}`, startedAt: new Date().toISOString() }))))).toBe('MEETING_PLATFORM_INVALID');
    expect(await rowOf('a', c.connectionId)).toBeUndefined();
    // Only the worker writes suggestions: the API's login is refused by the definer, whatever the actor says.
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.recording_replace', { connectionId: c.connectionId, rows: [] }))).not.toBeNull();
    expect(await refuses(api.execute('kernel.meeting_platform.recording_replace', { connectionId: c.connectionId, rows: [] }, { actor: SYSTEM, orgId: o.orgId }))).toBe('FORBIDDEN');
    // A connection that is expired, unknown, or another org's is left as it is.
    await replace(o, c.connectionId, [listed('keep')]);
    await sqlAdmin("UPDATE ludy_kernel.meeting_platform_connection SET status = 'expired' WHERE id = $1", [c.connectionId]);
    expect(await replace(o, c.connectionId, [listed('new')])).toEqual({ count: 0 });
    expect(await replace(o, c.connectionId, [])).toEqual({ count: 0 });
    expect(await rowOf('keep', c.connectionId)).toBeDefined();
    expect(await rowOf('new', c.connectionId)).toBeUndefined();
    expect(await replace(o, randomUUID(), [listed('z')])).toEqual({ count: 0 });
    const other = await org();
    const there = await connect(other, other.lan);
    expect(await replace(o, there.connectionId, [listed('z')])).toEqual({ count: 0 });
    expect(await rowOf('z', there.connectionId)).toBeUndefined();
  });

  it('walks suggested, importing, staged, claimed and imported, and refuses every other step', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    await replace(o, c.connectionId, [listed('v', { sizeBytes: 5000 }), listed('none', { hasAudio: false, hasVideo: false, hasTranscript: false })]);
    const recordingId = await idOf('v', c.connectionId);
    const meetingId = await meetingFor(o, o.lan);
    const key = stagingKey();
    const as = (user: string, name: string, input: unknown) => o.exec(user, name, input);
    // Nothing moves a suggestion but the member's click: the worker's and the claim's steps are not allowed on it.
    expect(await o.sys('kernel.meeting_platform.import_staged', { recordingId, stagingKey: key })).toMatchObject({ applied: 0 });
    // A suggestion was begun for no meeting, so a claim for any meeting finds nothing to take.
    expect(await refuses(as(o.lan, 'kernel.meeting_platform.import.claim', { recordingId, meetingId }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    // The click needs a meeting that exists and is the member's own: a stranger's, or none, is refused and the row stays a suggestion.
    expect(await refuses(as(o.lan, 'test.mp.begin', { recordingId, meetingId: randomUUID(), stagingKey: key }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    expect(await refuses(as(o.lan, 'test.mp.begin', { recordingId, meetingId: await meetingFor(o, o.nam), stagingKey: key }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    // A recording with no audio, no video and no transcript is not imported (one with a transcript alone begins since C2, #3174: meetings.db.test.ts 34e); a malformed key is refused.
    expect(await refuses(as(o.lan, 'test.mp.begin', { recordingId: await idOf('none', c.connectionId), meetingId, stagingKey: key }))).toBe('MEETING_PLATFORM_NO_AUDIO');
    expect(await refuses(as(o.lan, 'test.mp.begin', { recordingId, meetingId, stagingKey: 'staging/short' }))).toBe('MEETING_PLATFORM_INVALID');
    // Another member, an owner and a viewer cannot begin, claim or dismiss it: for them it does not exist.
    for (const who of [o.nam, o.owner]) {
      expect(await refuses(as(who, 'test.mp.begin', { recordingId, meetingId, stagingKey: key })), who).toBe('MEETING_PLATFORM_NOT_FOUND');
      expect(await refuses(as(who, 'kernel.meeting_platform.import.claim', { recordingId, meetingId })), who).toBe('MEETING_PLATFORM_NOT_FOUND');
      expect(await refuses(as(who, 'kernel.meeting_platform.recording.dismiss', { recordingId })), who).toBe('MEETING_PLATFORM_NOT_FOUND');
    }
    expect((await rowOf('v', c.connectionId))?.status).toBe('suggested');
    // The click.
    await as(o.lan, 'test.mp.begin', { recordingId, meetingId, stagingKey: key });
    expect(await rowOf('v', c.connectionId)).toMatchObject({ status: 'importing', meeting_id: meetingId, staging_key: key });
    expect(await refuses(as(o.lan, 'test.mp.begin', { recordingId, meetingId, stagingKey: stagingKey() }))).toBe('MEETING_PLATFORM_STATE');
    expect(await refuses(as(o.lan, 'kernel.meeting_platform.import.claim', { recordingId, meetingId }))).toBe('MEETING_PLATFORM_STATE');
    expect(await refuses(as(o.lan, 'kernel.meeting_platform.recording.dismiss', { recordingId }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    // The worker is told which rows are importing, without a title.
    const open = await o.sysQuery<Array<Record<string, unknown>>>('kernel.meeting_platform.import_open', { limit: 200 });
    expect(open.find((r) => r.recordingId === recordingId)).toEqual({ orgId: o.orgId, recordingId, connectionId: c.connectionId, provider: 'sandbox', externalId: 'v', hasAudio: true, hasVideo: false, sizeBytes: 5000, stagingKey: key });
    // The worker's bytes arrive.
    expect(await o.sysQuery('kernel.meeting_platform.import_holds', { recordingId, stagingKey: key })).toBe('importing');
    expect(await o.sys('kernel.meeting_platform.import_staged', { recordingId, stagingKey: stagingKey() })).toMatchObject({ applied: 0 });
    expect(await o.sys('kernel.meeting_platform.import_staged', { recordingId, stagingKey: key })).toMatchObject({ applied: 1 });
    expect(await o.sysQuery('kernel.meeting_platform.import_holds', { recordingId, stagingKey: key })).toBe('staged');
    expect(await o.sysQuery('kernel.meeting_platform.import_holds', { recordingId, stagingKey: stagingKey() })).toBe('none');
    expect(await rowOf('v', c.connectionId)).toMatchObject({ status: 'staged', staging_key: key });
    expect((await sqlAdmin<{ s: boolean }>('SELECT staged_at IS NOT NULL AS s FROM ludy_kernel.meeting_platform_recording WHERE id = $1', [recordingId])).rows[0]?.s).toBe(true);
    expect(await o.sys('kernel.meeting_platform.import_staged', { recordingId, stagingKey: key })).toMatchObject({ applied: 0 });
    // A duplicate or stale job cannot fail a row that is staged, whatever it was handed.
    expect(await o.sys('kernel.meeting_platform.import_failed', { recordingId, code: 'timeout', stagingKey: key })).toMatchObject({ applied: 0 });
    expect((await rowOf('v', c.connectionId))?.status).toBe('staged');
    expect((await o.sysQuery<Array<{ recordingId: string }>>('kernel.meeting_platform.import_open', { limit: 200 })).some((r) => r.recordingId === recordingId)).toBe(false);
    // The member's own request takes them: only theirs, once.
    // A request for another meeting is refused before the row moves: it stays staged for the right one.
    expect(await refuses(as(o.lan, 'kernel.meeting_platform.import.claim', { recordingId, meetingId: await meetingFor(o, o.lan) }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    expect((await rowOf('v', c.connectionId))?.status).toBe('staged');
    expect(await refuses(as(o.nam, 'kernel.meeting_platform.import.claim', { recordingId, meetingId }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    expect(await refuses(as(o.lan, 'test.mp.begin', { recordingId, meetingId, stagingKey: stagingKey() }))).toBe('MEETING_PLATFORM_STATE');
    expect(await as(o.lan, 'kernel.meeting_platform.import.claim', { recordingId, meetingId })).toEqual({ stagingKey: key, meetingId, sizeBytes: 5000 });
    expect((await rowOf('v', c.connectionId))?.status).toBe('claimed');
    expect(await refuses(as(o.lan, 'kernel.meeting_platform.import.claim', { recordingId, meetingId }))).toBe('MEETING_PLATFORM_STATE');
    // The audit row of the claim names the recording, never the staging key.
    const audit = await sqlAdmin<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.meeting_platform.import.claim'", [o.orgId]);
    expect(JSON.stringify(audit.rows)).not.toContain(key);
    // Recording the media of another meeting or by another member changes nothing; the owner's own does.
    await as(o.lan, 'test.mp.imported', { meetingId: randomUUID() });
    await as(o.nam, 'test.mp.imported', { meetingId });
    expect((await rowOf('v', c.connectionId))?.status).toBe('claimed');
    await as(o.lan, 'test.mp.imported', { meetingId });
    expect(await rowOf('v', c.connectionId)).toMatchObject({ status: 'imported', staging_key: null, error_code: null, meeting_id: meetingId });
    // Done is done.
    expect(await refuses(as(o.lan, 'test.mp.begin', { recordingId, meetingId, stagingKey: stagingKey() }))).toBe('MEETING_PLATFORM_STATE');
    expect(await refuses(as(o.lan, 'kernel.meeting_platform.import.claim', { recordingId, meetingId }))).toBe('MEETING_PLATFORM_STATE');
    expect(await refuses(as(o.lan, 'kernel.meeting_platform.recording.dismiss', { recordingId }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    expect(await o.sys('kernel.meeting_platform.import_failed', { recordingId, code: 'timeout', stagingKey: key })).toMatchObject({ applied: 0 });
    await as(o.lan, 'kernel.meeting_platform.import.claim_failed', { recordingId, code: 'claim_failed' });
    expect((await rowOf('v', c.connectionId))?.status).toBe('imported');
    expect(await mine(o, o.lan)).toContainEqual(expect.objectContaining({ id: recordingId, status: 'imported', meetingId }));
  });

  it('refuses to begin the second row of a meeting offered twice (a key and the key plus ~transcript) while the first is on its way or done, for any caller of the definer (ADR-0055, #4943)', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    const T = '~transcript';
    await replace(o, c.connectionId, ['P', 'Q', 'R', 'S', 'W', 'Z'].flatMap((k) => [listed(k), listed(`${k}${T}`, { hasAudio: false, hasTranscript: true })]));
    const begun = async (key: string) => {
      const recordingId = await idOf(key, c.connectionId);
      const k = stagingKey();
      await o.exec(o.lan, 'test.mp.begin', { recordingId, meetingId: await meetingFor(o, o.lan), stagingKey: k });
      return { recordingId, stagingKey: k };
    };
    const tryBegin = async (key: string) => refuses(o.exec(o.lan, 'test.mp.begin', { recordingId: await idOf(key, c.connectionId), meetingId: await meetingFor(o, o.lan), stagingKey: stagingKey() }));
    // The first row on its way: the other row of the pair is refused with its own code, from either side, and stays a suggestion (no meeting, no key).
    await begun('P');
    expect(await tryBegin(`P${T}`)).toBe('MEETING_PLATFORM_PAIR_TAKEN');
    expect(await rowOf(`P${T}`, c.connectionId)).toMatchObject({ status: 'suggested', meeting_id: null, staging_key: null });
    await begun(`Q${T}`);
    expect(await tryBegin('Q')).toBe('MEETING_PLATFORM_PAIR_TAKEN');
    expect(await rowOf('Q', c.connectionId)).toMatchObject({ status: 'suggested', meeting_id: null, staging_key: null });
    // Every status that means "the call is taken" refuses the other row: the rows of the first are moved as the table owner would see them move.
    const mv = (key: string, set: string, params: unknown[] = []) => sqlAdmin(`UPDATE ludy_kernel.meeting_platform_recording SET ${set} WHERE connection_id = $1 AND external_id = $2`, [c.connectionId, key, ...params]);
    const meeting = await meetingFor(o, o.lan);
    for (const status of ['staged', 'claimed']) {
      await mv('P', `status = '${status}', staging_key = $3`, [stagingKey()]);
      expect(await tryBegin(`P${T}`), status).toBe('MEETING_PLATFORM_PAIR_TAKEN');
    }
    await mv('P', "status = 'imported', staging_key = NULL, meeting_id = $3", [meeting]);
    expect(await tryBegin(`P${T}`)).toBe('MEETING_PLATFORM_PAIR_TAKEN');
    // A plain key is its own pair: while R is on its way, its own transcript row is refused and a different plain key (Z, with its own pair) begins, and so does an unrelated row's pair.
    await begun('R');
    expect(await tryBegin(`R${T}`)).toBe('MEETING_PLATFORM_PAIR_TAKEN');
    expect(await tryBegin('Z')).toBeNull();
    expect(await rowOf('Z', c.connectionId)).toMatchObject({ status: 'importing' });
    expect(await tryBegin(`Z${T}`)).toBe('MEETING_PLATFORM_PAIR_TAKEN');
    expect(await rowOf('S', c.connectionId)).toMatchObject({ status: 'suggested' });
    // A sibling that is only skipped or failed leaves the row free: dismissed, then a failed try (the worker's), then the row can be begun.
    await o.exec(o.lan, 'kernel.meeting_platform.recording.dismiss', { recordingId: await idOf(`S${T}`, c.connectionId) });
    expect(await tryBegin('S')).toBeNull();
    const failed = await begun(`W${T}`);
    expect(await o.sys('kernel.meeting_platform.import_failed', { recordingId: failed.recordingId, code: 'timeout', stagingKey: failed.stagingKey })).toMatchObject({ applied: 1 });
    expect((await rowOf(`W${T}`, c.connectionId))?.status).toBe('failed');
    expect(await tryBegin('W')).toBeNull();
    // Another member's rows of the same keys (his own connection) are not held by this member's.
    const cn = await connect(o, o.nam);
    await replace(o, cn.connectionId, [listed('P'), listed(`P${T}`, { hasAudio: false, hasTranscript: true })]);
    const theirs = await idOf(`P${T}`, cn.connectionId);
    expect(await refuses(o.exec(o.nam, 'test.mp.begin', { recordingId: theirs, meetingId: await meetingFor(o, o.nam), stagingKey: stagingKey() }))).toBeNull();
  });

  it('makes the begin of one row of a meeting wait for the other row\'s begin in flight, then refuses it (the pair lock inside the definer, ADR-0055, #4943)', async () => {
    // Deterministic: a second connection plays the first start of the occurrence's first row. It takes the pair lock the definer takes and puts that row on its way, then holds its transaction open. The begin of the
    // other row must WAIT on the lock (it would pass if it read before the first commits), and once the first commits, see the row on its way and be refused.
    const o = await org();
    const c = await connect(o, o.lan);
    const T = '~transcript';
    await replace(o, c.connectionId, [listed('X'), listed(`X${T}`, { hasAudio: false, hasTranscript: true })]);
    const first = await idOf('X', c.connectionId);
    const second = await idOf(`X${T}`, c.connectionId);
    const meetingOfFirst = await meetingFor(o, o.lan);
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [`meetings.import.pair:${o.orgId}:${c.connectionId}:X`]);
      await holder.query("UPDATE ludy_kernel.meeting_platform_recording SET status = 'importing', meeting_id = $2, staging_key = $3 WHERE id = $1", [first, meetingOfFirst, stagingKey()]);
      let settled = false;
      const waiting = refuses(o.exec(o.lan, 'test.mp.begin', { recordingId: second, meetingId: await meetingFor(o, o.lan), stagingKey: stagingKey() }));
      void waiting.then(() => {
        settled = true;
      });
      for (let i = 0; ; i++) {
        const w = await sqlAdmin<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_catalog.pg_locks l
           WHERE l.locktype = 'advisory' AND NOT l.granted AND l.database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())`,
        );
        if ((w.rows[0]?.n ?? 0) > 0) break;
        if (i >= 200) throw new Error('the begin of the second row never waited for the one in flight');
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(settled).toBe(false);
      await holder.query('COMMIT');
      expect(await waiting).toBe('MEETING_PLATFORM_PAIR_TAKEN');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await rowOf(`X${T}`, c.connectionId)).toMatchObject({ status: 'suggested', meeting_id: null, staging_key: null });
    expect(await rowOf('X', c.connectionId)).toMatchObject({ status: 'importing' });
  });

  it('a failed import can be tried again, a dismissed or failed suggestion can be dismissed, and the codes are the known ones', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    // The worker's download fails.
    const a = await importing(o, o.lan, c.connectionId, 'a');
    expect(await o.sys('kernel.meeting_platform.import_failed', { recordingId: a.recordingId, code: 'recording_gone', stagingKey: stagingKey() })).toMatchObject({ applied: 0 });
    expect((await rowOf('a', c.connectionId))?.status).toBe('importing');
    await o.sys('kernel.meeting_platform.import_failed', { recordingId: a.recordingId, code: 'recording_gone', stagingKey: a.key });
    expect(await rowOf('a', c.connectionId)).toMatchObject({ status: 'failed', error_code: 'recording_gone', staging_key: null });
    expect(await mine(o, o.lan)).toContainEqual(expect.objectContaining({ id: a.recordingId, status: 'failed', errorCode: 'recording_gone' }));
    expect(await refuses(o.sys('kernel.meeting_platform.import_failed', { recordingId: a.recordingId, code: 'because', stagingKey: stagingKey() }))).toBe('VALIDATION');
    // Again from the failed row.
    await o.exec(o.lan, 'test.mp.begin', { recordingId: a.recordingId, meetingId: await meetingFor(o, o.lan), stagingKey: stagingKey() });
    expect(await rowOf('a', c.connectionId)).toMatchObject({ status: 'importing', error_code: null });
    // The route fails after the claim.
    const b = await claimed(o, o.lan, c.connectionId, 'b');
    expect(await refuses(o.exec(o.nam, 'kernel.meeting_platform.import.claim_failed', { recordingId: b.recordingId, code: 'invalid_media' }))).toBeNull();
    expect((await rowOf('b', c.connectionId))?.status).toBe('claimed');
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.import.claim_failed', { recordingId: b.recordingId, code: 'nonsense' }))).toBe('VALIDATION');
    await o.exec(o.lan, 'kernel.meeting_platform.import.claim_failed', { recordingId: b.recordingId, code: 'invalid_media' });
    expect(await rowOf('b', c.connectionId)).toMatchObject({ status: 'failed', error_code: 'invalid_media', staging_key: null });
    // A failed row is dismissed, and a dismissed one is hidden from the list and cannot be dismissed twice.
    await o.exec(o.lan, 'kernel.meeting_platform.recording.dismiss', { recordingId: b.recordingId });
    expect((await mine(o, o.lan)).some((r) => r.id === b.recordingId)).toBe(false);
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.recording.dismiss', { recordingId: b.recordingId }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    // The worker's steps are the worker's: the API login is refused whatever the actor says.
    expect(await refuses(api.execute('kernel.meeting_platform.import_failed', { recordingId: a.recordingId, code: 'timeout', stagingKey: stagingKey() }, { actor: SYSTEM, orgId: o.orgId }))).toBe('FORBIDDEN');
    expect(await refuses(api.execute('kernel.meeting_platform.import_staged', { recordingId: a.recordingId, stagingKey: stagingKey() }, { actor: SYSTEM, orgId: o.orgId }))).toBe('FORBIDDEN');
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.import_staged', { recordingId: a.recordingId, stagingKey: stagingKey() }))).not.toBeNull();
  });

  it('lists a member own recordings newest first, at most 50, with the provider of their connection', async () => {
    const o = await org();
    const zoom = await connect(o, o.lan, undefined, 'zoom');
    const sandbox = await connect(o, o.lan);
    const day = 86_400_000;
    await replace(o, zoom.connectionId, Array.from({ length: 55 }, (_, i) => listed(`z${i}`, { startedAt: new Date(Date.now() - (i + 2) * 60_000).toISOString() })));
    await replace(o, sandbox.connectionId, [listed('newest', { startedAt: new Date(Date.now() - 1000).toISOString() }), listed('oldest', { startedAt: new Date(Date.now() - 10 * day).toISOString() })]);
    const list = await mine(o, o.lan);
    expect(list).toHaveLength(50);
    expect(list[0]).toMatchObject({ title: 'Họp newest', provider: 'sandbox', connectionId: sandbox.connectionId });
    expect(list[1]).toMatchObject({ title: 'Họp z0', provider: 'zoom', connectionId: zoom.connectionId });
    expect(list.map((r) => r.startedAt)).toEqual(list.map((r) => r.startedAt).sort().reverse());
    expect(list.some((r) => r.title === 'Họp oldest')).toBe(false);
  });

  it('the sweep expires what nobody claimed: staged at 55 minutes, claimed at 60, importing at 2 hours, suggestions at 14 days', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    const back = (id: string, column: 'updated_at' | 'staged_at' | 'started_at', ms: number) =>
      sqlAdmin(`UPDATE ludy_kernel.meeting_platform_recording SET ${column} = now() - ($2 || ' milliseconds')::interval WHERE id = $1`, [id, String(ms)]);
    // staged: 56 minutes (expired) and 54 (kept)
    const staleStaged = await staged(o, o.lan, c.connectionId, 'staged-old');
    const freshStaged = await staged(o, o.lan, c.connectionId, 'staged-new');
    await back(staleStaged.recordingId, 'staged_at', 56 * MIN);
    await back(freshStaged.recordingId, 'staged_at', 54 * MIN);
    // claimed: 61 minutes and 59 (longer than the upload request's own 45-minute limit)
    const staleClaim = await claimed(o, o.lan, c.connectionId, 'claim-old');
    const freshClaim = await claimed(o, o.lan, c.connectionId, 'claim-new');
    await back(staleClaim.recordingId, 'updated_at', 61 * MIN);
    await back(freshClaim.recordingId, 'updated_at', 59 * MIN);
    // importing: 2 hours and a minute, and 1 hour 59
    const staleImport = await importing(o, o.lan, c.connectionId, 'import-old');
    const freshImport = await importing(o, o.lan, c.connectionId, 'import-new');
    await back(staleImport.recordingId, 'updated_at', 121 * MIN);
    await back(freshImport.recordingId, 'updated_at', 119 * MIN);
    // suggestions and dismissed rows: 15 days and 13
    await replace(o, c.connectionId, [listed('sug-old', { startedAt: new Date(Date.now() - 15 * 86_400_000).toISOString() }), listed('sug-new', { startedAt: new Date(Date.now() - 13 * 86_400_000).toISOString() }), listed('dis-old'), listed('imp')]);
    await o.exec(o.lan, 'kernel.meeting_platform.recording.dismiss', { recordingId: await idOf('dis-old', c.connectionId) });
    await back(await idOf('dis-old', c.connectionId), 'started_at', 15 * 86_400_000);
    // The sweep is the worker's alone.
    expect(await refuses(api.execute('kernel.meeting_platform.sweep', {}, { actor: SYSTEM, orgId: o.orgId }))).toBe('FORBIDDEN');
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.sweep', {}))).not.toBeNull();
    const { keys } = await o.sys<{ keys: string[] }>('kernel.meeting_platform.sweep');
    // The keys of the bytes to delete: the staged, the stalled claim and the stalled download (a failed row forgets its key).
    expect(keys).toEqual(expect.arrayContaining([staleStaged.key, staleClaim.key, staleImport.key]));
    expect(keys).not.toContain(freshStaged.key);
    expect(keys).not.toContain(freshClaim.key);
    expect(keys).not.toContain(freshImport.key);
    expect(await rowOf('staged-old', c.connectionId)).toMatchObject({ status: 'failed', error_code: 'not_claimed', staging_key: null });
    expect(await rowOf('claim-old', c.connectionId)).toMatchObject({ status: 'failed', error_code: 'claim_failed', staging_key: null });
    expect(await rowOf('import-old', c.connectionId)).toMatchObject({ status: 'failed', error_code: 'timeout', staging_key: null });
    expect(await rowOf('staged-new', c.connectionId)).toMatchObject({ status: 'staged', staging_key: freshStaged.key });
    expect(await rowOf('claim-new', c.connectionId)).toMatchObject({ status: 'claimed', staging_key: freshClaim.key });
    expect(await rowOf('import-new', c.connectionId)).toMatchObject({ status: 'importing', staging_key: freshImport.key });
    expect(await rowOf('sug-old', c.connectionId)).toBeUndefined();
    expect(await rowOf('dis-old', c.connectionId)).toBeUndefined();
    expect(await rowOf('sug-new', c.connectionId)).toMatchObject({ status: 'suggested' });
    expect(await rowOf('imp', c.connectionId)).toMatchObject({ status: 'suggested' });
    // A second pass has nothing left to expire.
    expect((await o.sys<{ keys: string[] }>('kernel.meeting_platform.sweep')).keys).not.toEqual(expect.arrayContaining([staleStaged.key]));
  });

  it('a disconnect waits for an import in flight, then deletes the connection, its credential and its recordings', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    const keep = await connect(o, o.lan);
    await replace(o, keep.connectionId, [listed('other')]);
    // Importing, staged and claimed each hold it.
    const r = await importing(o, o.lan, c.connectionId, 'one');
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.disconnect', { connectionId: c.connectionId }))).toBe('MEETING_PLATFORM_BUSY');
    await o.sys('kernel.meeting_platform.import_staged', { recordingId: r.recordingId, stagingKey: r.key });
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.disconnect', { connectionId: c.connectionId }))).toBe('MEETING_PLATFORM_BUSY');
    await o.exec(o.lan, 'kernel.meeting_platform.import.claim', { recordingId: r.recordingId, meetingId: r.meetingId });
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.disconnect', { connectionId: c.connectionId }))).toBe('MEETING_PLATFORM_BUSY');
    expect((await o.query<unknown[]>(o.lan, 'kernel.meeting_platform.connections')).length).toBe(2);
    // Another member cannot take it away, an unknown id is not found, and the failed import frees it.
    expect(await refuses(o.exec(o.nam, 'kernel.meeting_platform.disconnect', { connectionId: c.connectionId }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.disconnect', { connectionId: randomUUID() }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    await o.exec(o.lan, 'kernel.meeting_platform.import.claim_failed', { recordingId: r.recordingId, code: 'claim_failed' });
    await replace(o, c.connectionId, [listed('two')]);
    expect(await o.exec(o.lan, 'kernel.meeting_platform.disconnect', { connectionId: c.connectionId })).toEqual({ connectionId: c.connectionId, disconnected: true });
    const left = async (table: string, column: string, id: string) => Number((await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.${table} WHERE ${column} = $1`, [id])).rows[0]?.n);
    expect(await left('meeting_platform_connection', 'id', c.connectionId)).toBe(0);
    expect(await left('meeting_platform_credential', 'id', c.connectionId)).toBe(0);
    expect(await left('meeting_platform_recording', 'connection_id', c.connectionId)).toBe(0);
    // The other connection of the member is as it was.
    expect(await left('meeting_platform_connection', 'id', keep.connectionId)).toBe(1);
    expect(await left('meeting_platform_credential', 'id', keep.connectionId)).toBe(1);
    expect(await left('meeting_platform_recording', 'connection_id', keep.connectionId)).toBe(1);
    // A viewer (demoted after connecting) can still take their own away.
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.lan]);
    expect(await o.exec(o.lan, 'kernel.meeting_platform.disconnect', { connectionId: keep.connectionId })).toMatchObject({ disconnected: true });
  });

  it('hands the sealed credential to the worker alone, for an active connection of a member still in the org', async () => {
    const o = await org();
    const c = await connect(o, o.lan, 'lan@zoom.test', 'zoom', 'sealed-bytes-zoom');
    // Nobody but the worker's system context reads it: not the member, not an owner, not the API's login in a system context.
    for (const who of [o.lan, o.owner]) expect(await refuses(o.query(who, 'kernel.meeting_platform.credential', { connectionId: c.connectionId })), who).not.toBeNull();
    expect(await refuses(api.query('kernel.meeting_platform.credential', { connectionId: c.connectionId }, { actor: SYSTEM, orgId: o.orgId }))).not.toBeNull();
    const got = await o.sysQuery<{ keyId: string; envelope: string; provider: string; externalAccount: string }>('kernel.meeting_platform.credential', { connectionId: c.connectionId });
    expect(got).toEqual({ keyId: 'k1', envelope: envelopeOf('sealed-bytes-zoom'), provider: 'zoom', externalAccount: 'lan@zoom.test' });
    // Another org's worker context does not find it.
    const other = await org();
    expect(await refuses(other.sysQuery('kernel.meeting_platform.credential', { connectionId: c.connectionId }))).toBe('MEETING_PLATFORM_NOT_FOUND');
    // A reconnect seals the new bytes in place.
    await connect(o, o.lan, 'lan@zoom.test', 'zoom', 'sealed-bytes-two');
    expect((await o.sysQuery<{ envelope: string }>('kernel.meeting_platform.credential', { connectionId: c.connectionId })).envelope).toBe(envelopeOf('sealed-bytes-two'));
    // Expired: no credential goes out.
    await sqlAdmin("UPDATE ludy_kernel.meeting_platform_connection SET status = 'expired' WHERE id = $1", [c.connectionId]);
    expect(await refuses(o.sysQuery('kernel.meeting_platform.credential', { connectionId: c.connectionId }))).toBe('MEETING_PLATFORM_NOT_ACTIVE');
    await sqlAdmin("UPDATE ludy_kernel.meeting_platform_connection SET status = 'active' WHERE id = $1", [c.connectionId]);
    expect((await o.sysQuery<{ keyId: string }>('kernel.meeting_platform.credential', { connectionId: c.connectionId })).keyId).toBe('k1');
    // The member left the org, no longer edits in it, or is disabled: nothing goes out.
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.lan]);
    expect(await refuses(o.sysQuery('kernel.meeting_platform.credential', { connectionId: c.connectionId }))).toBe('MEETING_PLATFORM_OWNER_LEFT');
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.lan]);
    await sqlAdmin('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [o.lan]);
    expect(await refuses(o.sysQuery('kernel.meeting_platform.credential', { connectionId: c.connectionId }))).toBe('MEETING_PLATFORM_OWNER_LEFT');
    await sqlAdmin('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [o.lan]);
    await sqlAdmin('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, o.lan]);
    expect(await refuses(o.sysQuery('kernel.meeting_platform.credential', { connectionId: c.connectionId }))).toBe('MEETING_PLATFORM_OWNER_LEFT');
  });

  it('pages the active connections of active orgs for the sweep, leaving out expired ones and members who left', async () => {
    const o = await org();
    const a = await connect(o, o.lan);
    const b = await connect(o, o.nam);
    const expired = await connect(o, o.lan);
    const gone = await connect(o, o.nam);
    await sqlAdmin("UPDATE ludy_kernel.meeting_platform_connection SET status = 'expired' WHERE id = $1", [expired.connectionId]);
    const all: Array<{ orgId: string; connectionId: string; provider: string }> = [];
    let after: { orgId: string; connectionId: string } | null = null;
    for (let page = 0; page < 200; page++) {
      const rows: Array<{ orgId: string; connectionId: string; provider: string }> = await o.sysQuery('kernel.meeting_platform.sync_due', { afterOrg: after?.orgId ?? null, afterId: after?.connectionId ?? null, limit: 2 });
      all.push(...rows);
      if (rows.length < 2) break;
      after = rows[rows.length - 1] as { orgId: string; connectionId: string };
    }
    const mineDue = all.filter((r) => r.orgId === o.orgId);
    expect(mineDue.map((r) => r.connectionId).sort()).toEqual([a.connectionId, b.connectionId, gone.connectionId].sort());
    expect(mineDue.every((r) => r.provider === 'sandbox')).toBe(true);
    // The order is the key's: the cursor never skips or repeats a row.
    expect(new Set(all.map((r) => r.connectionId)).size).toBe(all.length);
    expect([...all].map((r) => `${r.orgId}/${r.connectionId}`)).toEqual([...all].map((r) => `${r.orgId}/${r.connectionId}`).sort());
    await sqlAdmin('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, o.nam]);
    const again = await o.sysQuery<Array<{ orgId: string; connectionId: string }>>('kernel.meeting_platform.sync_due', { afterOrg: null, afterId: null, limit: 1000 });
    expect(again.filter((r) => r.orgId === o.orgId).map((r) => r.connectionId)).toEqual([a.connectionId]);
    // Only the worker's system context pages them.
    expect(await refuses(o.query(o.lan, 'kernel.meeting_platform.sync_due', { afterOrg: null, afterId: null, limit: 10 }))).not.toBeNull();
    expect(await refuses(api.query('kernel.meeting_platform.sync_due', { afterOrg: null, afterId: null, limit: 10 }, { actor: SYSTEM, orgId: o.orgId }))).not.toBeNull();
    expect(await refuses(o.sysQuery('kernel.meeting_platform.import_open', { limit: 0 }))).toBe('VALIDATION');
  });

  it('a failed listing moves the last sync so the connection waits 10 minutes (a refresh brings it back), and an expired grant stops the credential', async () => {
    const o = await org();
    const a = await connect(o, o.lan);
    const b = await connect(o, o.nam);
    const due = async () => (await o.sysQuery<Array<{ orgId: string; connectionId: string }>>('kernel.meeting_platform.sync_due', { afterOrg: null, afterId: null, limit: 1000 })).filter((r) => r.orgId === o.orgId).map((r) => r.connectionId);
    expect((await due()).sort()).toEqual([a.connectionId, b.connectionId].sort());
    // A failed list that leaves the connection active: the code is the reason, the connection is skipped for 10 minutes.
    expect(await o.sys('kernel.meeting_platform.sync_failed', { connectionId: a.connectionId, code: 'platform_unavailable', expired: false })).toMatchObject({ connectionId: a.connectionId });
    expect(await due()).toEqual([b.connectionId]);
    expect(await o.query<MeetingPlatformConnectionView[]>(o.lan, 'kernel.meeting_platform.connections')).toMatchObject([{ status: 'active', statusReason: 'platform_unavailable' }]);
    expect((await o.sysQuery<{ keyId: string }>('kernel.meeting_platform.credential', { connectionId: a.connectionId })).keyId).toBe('k1');
    // 11 minutes later it is due again; a refresh brings it back at once.
    await sqlAdmin("UPDATE ludy_kernel.meeting_platform_connection SET last_synced_at = now() - interval '11 minutes' WHERE id = $1", [a.connectionId]);
    expect((await due()).sort()).toEqual([a.connectionId, b.connectionId].sort());
    await o.sys('kernel.meeting_platform.sync_failed', { connectionId: a.connectionId, code: 'download_failed', expired: false });
    expect(await due()).toEqual([b.connectionId]);
    await o.exec(o.lan, 'kernel.meeting_platform.refresh', {});
    expect((await due()).sort()).toEqual([a.connectionId, b.connectionId].sort());
    // The grant is refused: expired, out of the due list for good, and no credential goes out.
    await o.sys('kernel.meeting_platform.sync_failed', { connectionId: b.connectionId, code: 'connection_expired', expired: true });
    expect(await due()).toEqual([a.connectionId]);
    expect(await o.query<MeetingPlatformConnectionView[]>(o.nam, 'kernel.meeting_platform.connections')).toMatchObject([{ status: 'expired', statusReason: 'connection_expired' }]);
    expect(await refuses(o.sysQuery('kernel.meeting_platform.credential', { connectionId: b.connectionId }))).toBe('MEETING_PLATFORM_NOT_ACTIVE');
    await o.exec(o.nam, 'kernel.meeting_platform.refresh', {});
    expect(await due()).toEqual([a.connectionId]);
    // The code is a known one; the worker's alone; an unknown connection is left as it is.
    expect(await refuses(o.sys('kernel.meeting_platform.sync_failed', { connectionId: a.connectionId, code: 'whatever', expired: false }))).toBe('VALIDATION');
    expect(await refuses(api.execute('kernel.meeting_platform.sync_failed', { connectionId: a.connectionId, code: 'timeout', expired: false }, { actor: SYSTEM, orgId: o.orgId }))).toBe('FORBIDDEN');
    expect(await refuses(o.exec(o.lan, 'kernel.meeting_platform.sync_failed', { connectionId: a.connectionId, code: 'timeout', expired: false }))).not.toBeNull();
    expect(await refuses(o.sys('kernel.meeting_platform.sync_failed', { connectionId: randomUUID(), code: 'timeout', expired: true }))).toBeNull();
    // Connecting again makes it active and due.
    await connect(o, o.nam, b.account);
    expect((await due()).sort()).toEqual([a.connectionId, b.connectionId].sort());
  });

  // An event of the member's own calendar (the sweep's cache), optionally linked to a meeting by the member's own click. One calendar connection a member, made on the first event.
  const calendarConnections = new Map<string, string>();
  const agendaEvent = async (orgId: string, userId: string, startsAt: Date, endsAt: Date, meetingId: string | null = null): Promise<string> => {
    const key = `${orgId}:${userId}`;
    let connection = calendarConnections.get(key);
    if (connection === undefined) {
      connection = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
         VALUES ($1, $2, $3, 'google', $4, 'test', '{}', true)`,
        [orgId, connection, userId, `${connection}@calendar.test`],
      );
      calendarConnections.set(key, connection);
    }
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.calendar_agenda (org_id, id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, join_url, meeting_id)
       VALUES ($1, $2, $3, $4, $5, 'Họp khách', $6, $7, 'Asia/Ho_Chi_Minh', NULL, $8)`,
      [orgId, id, connection, userId, `ext-${id}`, startsAt, endsAt, meetingId],
    );
    return id;
  };

  it('matches a suggested recording to a visible meeting only through the member\'s own calendar event within 15 minutes (#4123, #4537)', async () => {
    const o = await org();
    const c = await connect(o, o.lan);
    const scheduledMeeting = async (
      recorder: string,
      opts: { startedAt: Date; endedAt?: Date | null; lengthSeconds?: number | null; visibility?: 'attendees' | 'org'; readers?: string[] },
    ): Promise<string> => {
      const id = (
        await sqlAdmin<{ id: string }>(
          `INSERT INTO ludy_meetings.meeting
             (org_id, recorder_user_id, visibility, title, started_at, ended_at, length_seconds, consent_method, consent_confirmed_by, consent_notice_version, audio_retention_date, text_retention_date)
           VALUES ($1, $2, $3, 'Họp thử', $4, $5, $6, 'platform_notice', $2, '2026-11-imp-v1', current_date + 7, current_date + 30)
           RETURNING id`,
          [o.orgId, recorder, opts.visibility ?? 'attendees', opts.startedAt, opts.endedAt ?? null, opts.lengthSeconds ?? null],
        )
      ).rows[0]?.id as string;
      for (const readerId of opts.readers ?? []) {
        await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, meeting_id, user_id) VALUES ($1, $2, $3)', [o.orgId, id, readerId]);
      }
      return id;
    };

    const t0 = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 24 * 3_600_000);
    const at = (mins: number) => new Date(t0.getTime() + mins * MIN);

    // 1. Own attendees-only meeting starting 14m after rec-own ends -> 1 match.
    const mOwn = await scheduledMeeting(o.lan, { startedAt: at(44), endedAt: at(74) });
    // 2. Shared org meeting using length_seconds fallback ending 14m before rec-org starts (180..210) -> 1 match.
    const mOrg = await scheduledMeeting(o.nam, { startedAt: at(136), lengthSeconds: 1800, visibility: 'org' });
    // 3. Attendees-only meeting where lan is explicitly in meeting_reader (360..390) -> 1 match.
    const mReader = await scheduledMeeting(o.nam, { startedAt: at(350), endedAt: at(370), visibility: 'attendees', readers: [o.lan] });
    // 4. Ambiguous window with two visible meetings overlapping rec-ambig (540..570) -> null.
    await scheduledMeeting(o.lan, { startedAt: at(545), endedAt: at(575) });
    await scheduledMeeting(o.nam, { startedAt: at(550), endedAt: at(580), visibility: 'org' });
    // 5. Out-of-window meetings for rec-zero (720..750): ends 16m before, ends exactly 15m before (strict >), starts 16m after -> null.
    await scheduledMeeting(o.lan, { startedAt: at(674), endedAt: at(704) });
    await scheduledMeeting(o.lan, { startedAt: at(675), endedAt: at(705) });
    await scheduledMeeting(o.lan, { startedAt: at(766), endedAt: at(796) });
    // 6. Imported recording in an overlapping window -> never matched (matchedMeeting: null).
    const impMeetingId = await scheduledMeeting(o.lan, { startedAt: at(900), endedAt: at(930) });
    // 7. A meeting that overlaps a recording but the member has no calendar event for it: time alone is not a call Ludy can name -> null (#4537).
    await scheduledMeeting(o.lan, { startedAt: at(1000), endedAt: at(1030) });
    // 8. Back-to-back calls: the first is recorded in Ludy (1200..1260), the platform recording is the second (1260..1320). The recording's window reaches both events -> null, so Import stays (#4537).
    await scheduledMeeting(o.lan, { startedAt: at(1200), endedAt: at(1260) });
    // 9. A meeting linked to the event by the member: it is the match, even beside another visible meeting that overlaps the recording.
    const mLinked = await scheduledMeeting(o.lan, { startedAt: at(1500), endedAt: at(1530) });
    await scheduledMeeting(o.nam, { startedAt: at(1505), endedAt: at(1535), visibility: 'org' });

    // The member's calendar: one event for each recording of the cases that have one, 30 minutes long, never two within 15 minutes of each other.
    for (const start of [0, 180, 360, 540, 720]) await agendaEvent(o.orgId, o.lan, at(start), at(start + 30));
    await agendaEvent(o.orgId, o.lan, at(1200), at(1260));
    await agendaEvent(o.orgId, o.lan, at(1260), at(1320));
    await agendaEvent(o.orgId, o.lan, at(1500), at(1530), mLinked);

    await replace(o, c.connectionId, [
      listed('rec-own', { startedAt: at(0).toISOString(), lengthSeconds: 1800 }),
      listed('rec-org', { startedAt: at(180).toISOString(), lengthSeconds: 1800 }),
      listed('rec-reader', { startedAt: at(360).toISOString(), lengthSeconds: 1800 }),
      listed('rec-ambig', { startedAt: at(540).toISOString(), lengthSeconds: 1800 }),
      listed('rec-zero', { startedAt: at(720).toISOString(), lengthSeconds: 1800 }),
      listed('rec-imported', { startedAt: at(900).toISOString(), lengthSeconds: 1800 }),
      listed('rec-nocal', { startedAt: at(1000).toISOString(), lengthSeconds: 1800 }),
      listed('rec-b2b', { startedAt: at(1260).toISOString(), lengthSeconds: 3600 }),
      listed('rec-linked', { startedAt: at(1500).toISOString(), lengthSeconds: 1800 }),
    ]);

    const impRow = await rowOf('rec-imported', c.connectionId);
    const impKey = stagingKey();
    await o.exec(o.lan, 'test.mp.begin', { recordingId: impRow?.id, meetingId: impMeetingId, stagingKey: impKey });
    await o.sys('kernel.meeting_platform.import_staged', { recordingId: impRow?.id, stagingKey: impKey });
    await o.exec(o.lan, 'kernel.meeting_platform.import.claim', { recordingId: impRow?.id, meetingId: impMeetingId });
    await o.exec(o.lan, 'test.mp.imported', { meetingId: impMeetingId });

    const byExt = new Map<string, MeetingPlatformRecordingView>();
    const rows = await mine(o, o.lan);
    const rowById = new Map(rows.map((r) => [r.id, r]));
    for (const ext of ['rec-own', 'rec-org', 'rec-reader', 'rec-ambig', 'rec-zero', 'rec-imported', 'rec-nocal', 'rec-b2b', 'rec-linked']) {
      const dbRow = await rowOf(ext, c.connectionId);
      if (dbRow && rowById.has(dbRow.id)) byExt.set(ext, rowById.get(dbRow.id) as MeetingPlatformRecordingView);
    }

    expect(byExt.get('rec-own')?.matchedMeeting).toEqual({ meetingId: mOwn });
    expect(byExt.get('rec-org')?.matchedMeeting).toEqual({ meetingId: mOrg });
    expect(byExt.get('rec-reader')?.matchedMeeting).toEqual({ meetingId: mReader });
    expect(byExt.get('rec-ambig')?.matchedMeeting).toBeNull();
    expect(byExt.get('rec-zero')?.matchedMeeting).toBeNull();
    expect(byExt.get('rec-imported')?.status).toBe('imported');
    expect(byExt.get('rec-imported')?.matchedMeeting).toBeNull();
    expect(byExt.get('rec-nocal')?.matchedMeeting).toBeNull();
    expect(byExt.get('rec-b2b')?.matchedMeeting).toBeNull();
    expect(byExt.get('rec-linked')?.matchedMeeting).toEqual({ meetingId: mLinked });

    // The single-row claim lookup (`{ recordingId }`) skips matching and keeps the claim path untouched.
    const recOwnView = byExt.get('rec-own') as MeetingPlatformRecordingView;
    const single = await o.query<MeetingPlatformRecordingView[]>(o.lan, 'kernel.meeting_platform.recordings', { recordingId: recOwnView.id });
    expect(single).toHaveLength(1);
    expect(single[0]?.matchedMeeting).toBeNull();
  });

  it('enforces RLS visibility, org scope, retention, failed-import shell exclusion and disabled Meetings app with no existence leak (#4123)', async () => {
    const o = await org();
    const o2 = await org();
    await sqlAdmin("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o2.orgId, o.lan]);
    const c = await connect(o, o.lan);
    const t0 = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 20 * 3_600_000);
    const at = (mins: number) => new Date(t0.getTime() + mins * MIN);
    const insertMeeting = async (targetOrgId: string, recorder: string, startedAt: Date, endedAt: Date, visibility: 'attendees' | 'org', retentionDate: string) =>
      (
        await sqlAdmin<{ id: string }>(
          `INSERT INTO ludy_meetings.meeting
             (org_id, recorder_user_id, visibility, title, started_at, ended_at, consent_method, consent_confirmed_by, consent_notice_version, audio_retention_date, text_retention_date)
           VALUES ($1, $2, $3, 'Họp mật', $4, $5, 'platform_notice', $2, '2026-11-imp-v1', current_date + 7, $6::date)
           RETURNING id`,
          [targetOrgId, recorder, visibility, startedAt, endedAt, retentionDate],
        )
      ).rows[0]?.id as string;

    const futureRetention = '2099-01-01';
    const todayVn = vietnamToday();

    // 1. Only a hidden attendees meeting (nam is recorder, lan not a reader) in window 0..30 -> null.
    await insertMeeting(o.orgId, o.nam, at(0), at(30), 'attendees', futureRetention);
    // 2. One visible + one hidden in window 180..210 -> still matches the visible one (no existence leak of hidden meeting!).
    const mVisible = await insertMeeting(o.orgId, o.lan, at(180), at(210), 'attendees', futureRetention);
    await insertMeeting(o.orgId, o.nam, at(180), at(210), 'attendees', futureRetention);
    // 3. Other org's meeting in window 360..390 -> null.
    await insertMeeting(o2.orgId, o.lan, at(360), at(390), 'org', futureRetention);
    // 4. Expired meeting (text_retention_date <= vietnamToday) in window 540..570 -> null.
    await insertMeeting(o.orgId, o.lan, at(540), at(570), 'org', todayVn);
    // 5. Failed import placeholder shell in window 720..750 -> null.
    const failedMeetingId = await insertMeeting(o.orgId, o.lan, at(720), at(750), 'attendees', futureRetention);

    await replace(o, c.connectionId, [
      listed('rec-hidden', { startedAt: at(0).toISOString(), lengthSeconds: 1800 }),
      listed('rec-vis-hid', { startedAt: at(180).toISOString(), lengthSeconds: 1800 }),
      listed('rec-other-org', { startedAt: at(360).toISOString(), lengthSeconds: 1800 }),
      listed('rec-expired', { startedAt: at(540).toISOString(), lengthSeconds: 1800 }),
      listed('rec-shell', { startedAt: at(720).toISOString(), lengthSeconds: 1800 }),
      listed('rec-failed-src', { startedAt: at(720).toISOString(), lengthSeconds: 1800 }),
    ]);

    // The member's calendar has an event for each window, so each case is decided by what it names and not by the lack of an event.
    for (const start of [0, 180, 360, 540, 720]) await agendaEvent(o.orgId, o.lan, at(start), at(start + 30));

    const failedSrcRow = await rowOf('rec-failed-src', c.connectionId);
    const failedKey = stagingKey();
    await o.exec(o.lan, 'test.mp.begin', { recordingId: failedSrcRow?.id, meetingId: failedMeetingId, stagingKey: failedKey });
    await o.sys('kernel.meeting_platform.import_failed', { recordingId: failedSrcRow?.id, code: 'download_failed', stagingKey: failedKey });

    const rowsByExt = async () => {
      const list = await mine(o, o.lan);
      const map = new Map<string, MeetingPlatformRecordingView>();
      const byId = new Map(list.map((r) => [r.id, r]));
      for (const ext of ['rec-hidden', 'rec-vis-hid', 'rec-other-org', 'rec-expired', 'rec-shell']) {
        const raw = await rowOf(ext, c.connectionId);
        if (raw && byId.has(raw.id)) map.set(ext, byId.get(raw.id) as MeetingPlatformRecordingView);
      }
      return map;
    };

    const first = await rowsByExt();
    expect(first.get('rec-hidden')?.matchedMeeting).toBeNull();
    expect(first.get('rec-vis-hid')?.matchedMeeting).toEqual({ meetingId: mVisible });
    expect(first.get('rec-other-org')?.matchedMeeting).toBeNull();
    expect(first.get('rec-expired')?.matchedMeeting).toBeNull();
    expect(first.get('rec-shell')?.matchedMeeting).toBeNull();

    // 6. Disabling the Meetings app suppresses matches.
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'meetings', enabled: false });
    expect((await rowsByExt()).get('rec-vis-hid')?.matchedMeeting).toBeNull();
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'meetings', enabled: true });
    expect((await rowsByExt()).get('rec-vis-hid')?.matchedMeeting).toEqual({ meetingId: mVisible });

    // 6b. When the deployment omits the meetings module (ctx.installed('meetings') is false), matching stays disabled.
    const uninstalledRows = await apiWithoutMeetings.query<MeetingPlatformRecordingView[]>('kernel.meeting_platform.recordings', {}, { actor: asUser(o.lan), orgId: o.orgId });
    const visHidRow = (await rowOf('rec-vis-hid', c.connectionId)) as { id: string };
    expect(uninstalledRows.find((r) => r.id === visHidRow.id)?.matchedMeeting).toBeNull();

    // 7. A member demoted to viewer still lists their own connection rows but cannot see any meeting (meeting_read denies viewer).
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.lan]);
    await insertMeeting(o.orgId, o.nam, at(900), at(930), 'org', futureRetention);
    await replace(o, c.connectionId, [listed('rec-viewer', { startedAt: at(900).toISOString(), lengthSeconds: 1800 })]);
    const viewerList = await mine(o, o.lan);
    expect(viewerList[0]?.matchedMeeting).toBeNull();
  });

  it('validates meetingKey cleanly and matches open or ended capture sessions for members without a calendar (#4572)', async () => {
    const o = await org();
    const o2 = await org();
    const c = await connect(o, o.lan);
    const keyZoom = captureCallKey(o.orgId, { platform: 'zoom', id: '81000000001' }) as string;
    const keyMeet = captureCallKey(o.orgId, { platform: 'google_meet', id: 'abc-defg-hij' }) as string;
    const keyTeams = captureCallKey(o.orgId, { platform: 'microsoft_teams', id: '19:meeting_aaaa@thread.v2' }) as string;
    const keyHidden = captureCallKey(o.orgId, { platform: 'zoom', id: '81000000099' }) as string;
    const keyOtherOrg = captureCallKey(o2.orgId, { platform: 'zoom', id: '81000000001' }) as string;
    const keyFallback = captureCallKey(o.orgId, { platform: 'google_meet', id: 'zzz-yyyy-xxx' }) as string;

    // Raw join URLs and invalid hashes are refused both at command validation and inside SQL replacement.
    expect(await refuses(replace(o, c.connectionId, [listed('bad-url', { meetingKey: 'https://meet.google.com/abc-defg-hij' })]))).toBe('VALIDATION');
    expect(await refuses(replace(o, c.connectionId, [listed('bad-upper', { meetingKey: keyZoom.toUpperCase() })]))).toBe('VALIDATION');
    expect(await refuses(o.sys('test.mp.raw_replace', { connectionId: c.connectionId, rows: [{ id: 'bad-sql', startedAt: new Date().toISOString(), meetingKey: 'https://zoom.us/j/81000000001' }] }))).not.toBeNull();
    expect(await refuses(o.sys('test.mp.raw_replace', { connectionId: c.connectionId, rows: [{ id: 'bad-type', startedAt: new Date().toISOString(), meetingKey: 123 }] }))).not.toBeNull();

    const t0 = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 24 * 3_600_000);
    const at = (mins: number) => new Date(t0.getTime() + mins * MIN);
    const insertCaptured = async (
      targetOrgId: string,
      recorder: string,
      opts: {
        startedAt: Date;
        endedAt: Date | null;
        visibility?: 'attendees' | 'org';
        readers?: string[];
        retentionDate?: string;
        meetingKey: string;
        captureEndedReason?: 'media' | 'stopped' | 'lost' | null;
      },
    ): Promise<string> => {
      const mId = (
        await sqlAdmin<{ id: string }>(
          `INSERT INTO ludy_meetings.meeting
             (org_id, recorder_user_id, visibility, title, started_at, ended_at, consent_method, consent_confirmed_by, consent_notice_version, audio_retention_date, text_retention_date)
           VALUES ($1, $2, $3, 'Họp có capture', $4, $5, 'told_at_start', $2, '2026-11-v1', current_date + 7, $6::date)
           RETURNING id`,
          [targetOrgId, recorder, opts.visibility ?? 'attendees', opts.startedAt, opts.endedAt, opts.retentionDate ?? '2099-01-01'],
        )
      ).rows[0]?.id as string;
      for (const readerId of opts.readers ?? []) {
        await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, meeting_id, user_id) VALUES ($1, $2, $3)', [targetOrgId, mId, readerId]);
      }
      await sqlAdmin(
        `INSERT INTO ludy_meetings.capture_session (org_id, meeting_id, recorder_user_id, kind, meeting_key, started_at, ended_at, ended_reason)
         VALUES ($1, $2, $3, 'extension', $4, $5, $6, $7)`,
        [targetOrgId, mId, recorder, opts.meetingKey, opts.startedAt, opts.captureEndedReason ? opts.startedAt : null, opts.captureEndedReason ?? null],
      );
      return mId;
    };

    // 1. Open capture on coworker's org meeting matches without any calendar event, even beside another overlapping org meeting!
    const mOpenOrg = await insertCaptured(o.orgId, o.nam, { startedAt: at(0), endedAt: at(30), visibility: 'org', meetingKey: keyZoom, captureEndedReason: null });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, recorder_user_id, visibility, title, started_at, ended_at, consent_method, consent_confirmed_by, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'org', 'Họp khác trùng giờ', $3, $4, 'told_at_start', $2, '2026-11-v1', current_date + 7, '2099-01-01')`,
      [o.orgId, o.owner, at(2), at(28)],
    );
    // 2. Ended capture on meeting where lan is explicitly in meeting_reader matches without any calendar event.
    const mEndedReader = await insertCaptured(o.orgId, o.nam, { startedAt: at(180), endedAt: at(210), visibility: 'attendees', readers: [o.lan], meetingKey: keyMeet, captureEndedReason: 'stopped' });
    // 3. Hidden attendees meeting (lan is neither recorder nor reader) -> no match & no leak.
    await insertCaptured(o.orgId, o.nam, { startedAt: at(360), endedAt: at(390), visibility: 'attendees', meetingKey: keyHidden, captureEndedReason: 'media' });
    // 4. Other org's capture of the exact same external Zoom ID uses a distinct org-salted hash -> no match.
    await insertCaptured(o2.orgId, o2.nam, { startedAt: at(0), endedAt: at(30), visibility: 'org', meetingKey: keyOtherOrg, captureEndedReason: null });
    // 5. Expired text retention -> suppressed even with matching meeting_key.
    const mExpiredKey = captureCallKey(o.orgId, { platform: 'zoom', id: '81000000777' }) as string;
    await insertCaptured(o.orgId, o.lan, { startedAt: at(540), endedAt: at(570), visibility: 'attendees', meetingKey: mExpiredKey, captureEndedReason: 'stopped', retentionDate: vietnamToday() });
    // 6. Recurring room (`keyTeams`): an old occurrence outside 15m window does NOT block next occurrence; matching occurrence DOES match.
    await insertCaptured(o.orgId, o.nam, { startedAt: at(-7 * 24 * 60), endedAt: at(-7 * 24 * 60 + 30), visibility: 'org', meetingKey: keyTeams, captureEndedReason: 'media' });
    const mCurrentSeries = await insertCaptured(o.orgId, o.nam, { startedAt: at(720), endedAt: at(750), visibility: 'org', meetingKey: keyTeams, captureEndedReason: 'media' });
    // 7. Ambiguous key within same 15m window -> null (never guesses).
    const keyAmbig = captureCallKey(o.orgId, { platform: 'zoom', id: '81000000888' }) as string;
    await insertCaptured(o.orgId, o.lan, { startedAt: at(900), endedAt: at(910), visibility: 'attendees', meetingKey: keyAmbig, captureEndedReason: 'stopped' });
    await insertCaptured(o.orgId, o.nam, { startedAt: at(915), endedAt: at(930), visibility: 'org', meetingKey: keyAmbig, captureEndedReason: 'stopped' });
    // 8. Unmatched key (`keyFallback`) still falls back to linked calendar event when calendar has one.
    const mLinked = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_meetings.meeting (org_id, recorder_user_id, visibility, title, started_at, ended_at, consent_method, consent_confirmed_by, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, 'attendees', 'Họp lịch fallback', $3, $4, 'told_at_start', $2, '2026-11-v1', current_date + 7, '2099-01-01')
         RETURNING id`,
        [o.orgId, o.lan, at(1080), at(1110)],
      )
    ).rows[0]?.id as string;
    await agendaEvent(o.orgId, o.lan, at(1080), at(1110), mLinked);

    // Note: no calendar events were inserted for windows 0, 180, 360, 540, 720, 900, 1260!
    await replace(o, c.connectionId, [
      listed('k-open-org', { startedAt: at(0).toISOString(), lengthSeconds: 1800, meetingKey: keyZoom }),
      listed('k-ended-reader', { startedAt: at(180).toISOString(), lengthSeconds: 1800, meetingKey: keyMeet }),
      listed('k-hidden', { startedAt: at(360).toISOString(), lengthSeconds: 1800, meetingKey: keyHidden }),
      listed('k-expired', { startedAt: at(540).toISOString(), lengthSeconds: 1800, meetingKey: mExpiredKey }),
      listed('k-series-old-only', { startedAt: at(1260).toISOString(), lengthSeconds: 1800, meetingKey: keyTeams }),
      listed('k-series-current', { startedAt: at(720).toISOString(), lengthSeconds: 1800, meetingKey: keyTeams }),
      listed('k-ambig', { startedAt: at(900).toISOString(), lengthSeconds: 1800, meetingKey: keyAmbig }),
      listed('k-fallback', { startedAt: at(1080).toISOString(), lengthSeconds: 1800, meetingKey: keyFallback }),
    ]);

    const rows = await mine(o, o.lan);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const viewOf = async (ext: string) => {
      const r = await rowOf(ext, c.connectionId);
      return r ? byId.get(r.id) : undefined;
    };

    expect((await viewOf('k-open-org'))?.matchedMeeting).toEqual({ meetingId: mOpenOrg });
    expect((await viewOf('k-ended-reader'))?.matchedMeeting).toEqual({ meetingId: mEndedReader });
    expect((await viewOf('k-hidden'))?.matchedMeeting).toBeNull();
    expect((await viewOf('k-expired'))?.matchedMeeting).toBeNull();
    expect((await viewOf('k-series-old-only'))?.matchedMeeting).toBeNull();
    expect((await viewOf('k-series-current'))?.matchedMeeting).toEqual({ meetingId: mCurrentSeries });
    expect((await viewOf('k-ambig'))?.matchedMeeting).toBeNull();
    expect((await viewOf('k-fallback'))?.matchedMeeting).toEqual({ meetingId: mLinked });

    // Re-sync updates meeting_key on suggested rows cleanly.
    await replace(o, c.connectionId, [listed('k-hidden', { startedAt: at(360).toISOString(), lengthSeconds: 1800, meetingKey: null })]);
    const refreshedHidden = (await sqlAdmin<{ meeting_key: string | null }>('SELECT meeting_key FROM ludy_kernel.meeting_platform_recording WHERE connection_id = $1 AND external_id = $2', [c.connectionId, 'k-hidden'])).rows[0];
    expect(refreshedHidden?.meeting_key).toBeNull();

    // Direct DB definer contract: ludy_tenant execute only, pinned search_path, no PUBLIC exec, system actor returns empty.
    const meta = (
      await sqlAdmin<{
        prosecdef: boolean;
        proconfig: string[] | null;
        pub: boolean;
        rettype: string;
      }>(
        `SELECT p.prosecdef, p.proconfig, pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
                pg_catalog.pg_get_function_result(p.oid) AS rettype
         FROM pg_catalog.pg_proc p
         WHERE p.oid = 'ludy_meetings.capture_session_match_keys(text[])'::pg_catalog.regprocedure`,
      )
    ).rows[0];
    expect(meta).toEqual({
      prosecdef: true,
      proconfig: ['search_path=pg_catalog, pg_temp'],
      pub: false,
      rettype: 'TABLE(key_index integer, meeting_id uuid)',
    });
  });
});
