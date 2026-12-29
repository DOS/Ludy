// SPDX-License-Identifier: AGPL-3.0-only
// Assembling the live pieces into the recording when the final upload never arrives (issue #3126, ADR-0052 L4a), on PostgreSQL: the recorder's click joins the pieces in
// order under a fresh audio key (ciphertext only, the length measured by the sandbox), reports a gap without failing, refuses before the window has passed or without
// piece 0, loses cleanly against a final upload in either order, discards the pieces in the same transaction, and leaves shredding, deleting and the AI state alone.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { BlobNotFoundError, DomainError, Runtime, fileKey, memberVyRuntime, sha256Hex, type BlobStore, type CredentialBroker, type UserActor } from '@ludy/kernel-runtime';
import { hashExtensionSecret } from '../src/auth-extension.ts';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp, type HttpDeps } from '../src/http.ts';
import { assembleLivePieces } from '../src/meetings-live-assemble.ts';
import type { MediaMeasurer } from '../src/meetings-measure.ts';
import { runMeetingsRetention, sweepMeetingMedia } from '../src/meetings-retention.ts';
import { meetingsTranscribeBusyDeferral, runMeetingsTranscribe, shouldAutoTranscribeRecordedMedia } from '../src/meetings-transcribe.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { rewriteHistoricalCoreSql } from './pre-cutover-db.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-meetings-assemble-secret-0123456789-abcdef';
const ISSUER = 'crove-auth-meetings-assemble';
const suite = ADMIN ? describe : describe.skip;
const quiet = { log: () => undefined, error: () => undefined };
const OGG = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);

class MemoryStore implements BlobStore {
  readonly storage = new Map<string, Uint8Array>();
  deleteFails = false;
  async put(key: string, bytes: Uint8Array): Promise<string> {
    this.storage.set(key, new Uint8Array(bytes));
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string): Promise<Uint8Array> {
    const bytes = this.storage.get(key);
    if (!bytes) throw new BlobNotFoundError(key);
    return bytes;
  }
  async getRange(key: string, start: number, end: number): Promise<Uint8Array> {
    return (await this.get(key)).subarray(start, end + 1);
  }
  async delete(key: string): Promise<void> {
    if (this.deleteFails) throw new Error('store unavailable');
    this.storage.delete(key);
  }
}

suite('meetings live pieces assembled on PostgreSQL (#3126)', () => {
  const dbName = `ludy_test_meetings_assemble_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let store: MemoryStore;
  let broker: CredentialBroker;
  // The stand-in for crove-media: it keeps the bytes it was asked to measure (the join, decrypted from the sealed blob) and answers a fixed length, or fails when told to.
  const measured: Buffer[] = [];
  const sandbox = { fail: false, seconds: 1800 };
  const measurer: MediaMeasurer = {
    configured: true,
    async measure(_kind, source) {
      const parts: Buffer[] = [];
      for await (const part of source) parts.push(Buffer.from(part));
      if (sandbox.fail) throw new DomainError('MEDIA_PROBE_FAILED', 422, 'The recording could not be read');
      measured.push(Buffer.concat(parts));
      return sandbox.seconds;
    },
    async measureBytes() {
      return sandbox.seconds;
    },
  };
  let app: ReturnType<typeof createHttpApp>;
  let worker: Runtime;
  let appRuntime: Runtime;
  let workerDb: ReturnType<typeof createDb>;
  const accounts = new Map<string, { subject: string; email: string; session: string }>();
  const userIds = new Map<string, string>();
  let slug = '';
  let orgId = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  const count = async (text: string, params: unknown[] = []) => Number((await rows<{ n: string }>(`SELECT count(*)::text AS n FROM (${text}) q`, params))[0]!.n);

  async function token(name: string, mfa = false) {
    let who = accounts.get(name);
    if (!who) {
      who = { subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@assemble.test`, session: randomUUID() };
      accounts.set(name, who);
    }
    const now = Math.floor(Date.now() / 1000);
    const extra = mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : { aal: 'aal1' };
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, is_anonymous: false, ...extra })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, name: string, input: unknown, org: string | null = slug, mfa = false) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await token(name, mfa)}`, 'content-type': 'application/json', ...(org ? { 'x-ludy-org': org } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json()) as { json?: Record<string, unknown> };
    return { status: response.status, body: (body.json ?? body) as Record<string, unknown> };
  }

  async function joinOrg(name: string, role: 'member' | 'viewer', org = slug, owner = 'owner') {
    await token(name);
    const email = accounts.get(name)?.email;
    const invited = await rpc('org/invite', owner, { email, role }, org, true);
    expect(invited.status).toBe(200);
    const accepted = await rpc('invites/accept', name, { token: String(invited.body.acceptPath).split('#')[1] }, null);
    expect(accepted.status).toBe(200);
    userIds.set(name, (await rows<{ id: string }>('SELECT id FROM ludy_kernel.user_account WHERE email = $1', [email]))[0]!.id);
  }

  async function createMeeting(name: string, body: Record<string, unknown> = {}, org = slug) {
    const res = await rpc('meetings/create', name, { title: 'Họp tuần', visibility: 'attendees', consentMethod: 'told_at_start', keepVideo: false, ...body }, org);
    expect(res.status).toBe(200);
    return String(res.body.meetingId);
  }

  async function upload(name: string, meetingId: string, kind: 'audio' | 'video', marker: string, org = slug) {
    const bytes = Buffer.concat([kind === 'audio' ? OGG : MP4, Buffer.alloc(8, 0), Buffer.from(marker.repeat(20))]);
    const form = new FormData();
    form.append('kind', kind);
    form.append('file', new Blob([bytes], { type: kind === 'audio' ? 'audio/ogg' : 'video/mp4' }), kind === 'audio' ? 'a.ogg' : 'v.mp4');
    const res = await app.request(`/api/meetings/${meetingId}/media`, { method: 'POST', headers: { authorization: `Bearer ${await token(name)}`, 'x-ludy-org': org }, body: form });
    expect(res.status).toBe(200);
    return bytes;
  }

  const play = async (name: string, meetingId: string, kind: 'audio' | 'video', org = slug) =>
    app.request(`/api/meetings/${meetingId}/${kind}`, { headers: { authorization: `Bearer ${await token(name)}`, 'x-ludy-org': org } });

  const yesterday = "(pg_catalog.timezone('Asia/Ho_Chi_Minh', pg_catalog.now()))::date - 1";
  const retention = () => runMeetingsRetention({ runtime: worker, workerDb, log: quiet });
  const sweep = () => sweepMeetingMedia({ runtime: worker, workerDb, store, log: quiet });

  beforeAll(async () => {
    store = new MemoryStore();
    broker = {
      keyId: 'k1-assemble-test',
      keyIds: ['k1-assemble-test'],
      derive: (purpose: string) => createHash('sha256').update(`test-secret:${purpose}`).digest(),
      deriveKey: (keyId: string, purpose: string) => createHash('sha256').update(`test-secret:${keyId}:${purpose}`).digest(),
    } as unknown as CredentialBroker;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const login = (user: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = pw;
      return url.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 8 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    const db = createDb(pool);
    workerDb = createDb(workerPool);
    const config = loadConfig({ DATABASE_URL: login('ludy_app', 'test-app-pw'), AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    const registry = { commands: [...kernelCommands, ...financeCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...meetingsQueries] };
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registry);
    appRuntime = runtime;
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry).register({ commands: [orgPurgeCommand({ store })] });
    const deps: HttpDeps = { config, runtime, store, broker, authenticate: createAuthenticator(config, db), pool, aiEnabled: false, mediaMeasurer: measurer };
    app = createHttpApp(deps);
    const created = await rpc('org/create', 'owner', { name: `Assemble Org ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    slug = String(created.body.slug);
    orgId = String(created.body.orgId);
    userIds.set('owner', (await rows<{ id: string }>('SELECT id FROM ludy_kernel.user_account WHERE email = $1', [accounts.get('owner')?.email]))[0]!.id);
    await joinOrg('recorder', 'member');
    await joinOrg('attendee', 'member');
    await joinOrg('otherMember', 'member');
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // A WebM container header, then the opaque slices that follow in a MediaRecorder stream (a Cluster, no header).
  const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
  const CLUSTER = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const piece = (marker: string, seq: number) => Buffer.concat([seq === 0 ? WEBM : CLUSTER, Buffer.from(marker.repeat(40))]);
  const liveMeeting = (name = 'recorder', body: Record<string, unknown> = {}) => createMeeting(name, { liveNotes: true, ...body });

  async function sendChunk(
    name: string,
    meetingId: string,
    seq: number,
    bytes: Buffer,
    opts: { lengthSeconds?: number | string; contentType?: string; contentLength?: string; bearer?: string; seq?: string } = {},
  ) {
    const res = await app.request(`/api/meetings/${meetingId}/live-chunk?seq=${opts.seq ?? seq}&lengthSeconds=${opts.lengthSeconds ?? 15}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.bearer ?? (await token(name))}`,
        'x-ludy-org': slug,
        'content-type': opts.contentType ?? 'audio/webm',
        'content-length': opts.contentLength ?? String(bytes.byteLength),
      },
      body: new Uint8Array(bytes),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  }

  const chunkCount = (meetingId: string) => count('SELECT 1 FROM ludy_meetings.live_chunk WHERE meeting_id = $1', [meetingId]);
  const liveKeyCount = (meetingId: string) => count("SELECT 1 FROM ludy_meetings.media_key WHERE meeting_id = $1 AND kind LIKE 'live:%'", [meetingId]);
  const chunkObjects = async (meetingId: string) =>
    (await rows<{ storage_key: string }>(`SELECT f.storage_key FROM ludy_kernel.file f WHERE f.source = 'meeting_audio' AND f.filename LIKE $1`, [`meeting-${meetingId}-live-%`])).map((r) => r.storage_key);

  const userActor = (name: string): UserActor => ({ type: 'user', userId: userIds.get(name)!, aal: 'aal1', mfaAt: null, sessionId: accounts.get(name)!.session });
  // A well-formed record input for the refusals that never reach the sealing.
  const assembleInput = (meetingId: string, over: Record<string, unknown> = {}) => {
    const sha = createHash('sha256').update(randomBytes(16)).digest('hex');
    return { meetingId, keyId: 'k1-assemble-test', wrappedKeyHex: '00'.repeat(60), storageKey: fileKey(orgId, sha), sizeBytes: 100, sha256: sha, contentType: 'audio/webm', lengthSeconds: 15, pieces: 3, lastSeq: 2, ...over };
  };
  const refusedWith = async (run: () => Promise<unknown>, code: string) => {
    const error = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
  };

  const windowPassed = (meetingId: string) => rows("UPDATE ludy_meetings.meeting SET started_at = now() - interval '5 hours' WHERE id = $1", [meetingId]);
  const click = async (name: string, meetingId: string, bearer?: string, body?: Record<string, unknown>) => {
    const res = await app.request(`/api/meetings/${meetingId}/live-assemble`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer ?? (await token(name))}`,
        'x-ludy-org': slug,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const liveStatus = async (name: string, meetingId: string) => (await rpc('meetings/liveStatus', name, { meetingId })).body as { assemble: { available: boolean; reason: string | null; pieces: number; missing: number[] } };
  const audioRows = (meetingId: string) => count('SELECT 1 FROM ludy_meetings.audio_segment WHERE meeting_id = $1', [meetingId]);
  const audioKeys = (meetingId: string) => count("SELECT 1 FROM ludy_meetings.media_key WHERE meeting_id = $1 AND kind = 'audio'", [meetingId]);
  const runs = () => count('SELECT 1 FROM ludy_kernel.ai_run WHERE org_id = $1', [orgId]);
  const sendAll = async (meetingId: string, seqs: number[], marker = 'p') => {
    for (const seq of seqs) expect((await sendChunk('recorder', meetingId, seq, piece(`${marker}${seq}`, seq))).status).toBe(200);
  };
  const joined = (seqs: number[], marker = 'p') => Buffer.concat(seqs.map((seq) => piece(`${marker}${seq}`, seq)));

  it('joins the pieces in order under a fresh audio key: ciphertext only, the length measured, the pieces discarded, no AI touched', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1, 2, 3], 'join');
    await windowPassed(meetingId);
    expect(await liveStatus('recorder', meetingId)).toMatchObject({ assemble: { available: true, reason: null, pieces: 4, missing: [] } });
    const aiBefore = await runs();
    const liveKeys = (await rows<{ wrapped_key: Buffer }>("SELECT wrapped_key FROM ludy_meetings.media_key WHERE meeting_id = $1", [meetingId])).map((r) => r.wrapped_key.toString('hex'));
    const pieceObjects = await chunkObjects(meetingId);
    sandbox.seconds = 61;
    measured.length = 0;

    const done = await click('recorder', meetingId);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ meetingId, pieces: 4, missing: [], lengthSeconds: 61 });

    // What the sandbox was asked to measure is the pieces' bytes in order, read back from the sealed blob.
    expect(measured).toHaveLength(1);
    expect(measured[0]!.equals(joined([0, 1, 2, 3], 'join'))).toBe(true);
    // The recording is the meeting's audio now: playable, equal to the join, one segment, a fresh key none of the pieces had, the length the sandbox measured.
    expect(await audioRows(meetingId)).toBe(1);
    expect(await audioKeys(meetingId)).toBe(1);
    const audioKey = (await rows<{ wrapped_key: Buffer }>("SELECT wrapped_key FROM ludy_meetings.media_key WHERE meeting_id = $1 AND kind = 'audio'", [meetingId]))[0]!;
    expect(liveKeys).not.toContain(audioKey.wrapped_key.toString('hex'));
    expect((await rows<{ length_seconds: number }>('SELECT length_seconds FROM ludy_meetings.audio_segment WHERE meeting_id = $1', [meetingId]))[0]!.length_seconds).toBe(61);
    const played = await play('recorder', meetingId, 'audio');
    expect(played.status).toBe(200);
    expect(Buffer.from(await played.arrayBuffer()).equals(joined([0, 1, 2, 3], 'join'))).toBe(true);
    expect((await rpc('meetings/get', 'recorder', { meetingId })).body.hasAudio).toBe(true);
    // Ciphertext only: the stored audio object holds no marker and no container header.
    const object = (await rows<{ storage_key: string }>("SELECT f.storage_key FROM ludy_kernel.file f JOIN ludy_meetings.audio_segment s ON s.org_id = f.org_id AND s.file_id = f.id WHERE s.meeting_id = $1", [meetingId]))[0]!;
    const stored = Buffer.from(await store.get(object.storage_key));
    expect(stored.includes(Buffer.from('join'))).toBe(false);
    expect(stored.includes(WEBM)).toBe(false);
    // The pieces went in the same commit as the recording: no row, no key, and their objects are swept.
    expect(await chunkCount(meetingId)).toBe(0);
    expect(await liveKeyCount(meetingId)).toBe(0);
    await sweep();
    for (const key of pieceObjects) expect(store.storage.has(key)).toBe(false);
    expect(store.storage.has(object.storage_key)).toBe(true);
    // Nothing is AI: no run was started and the batch transcript starts only on the recorder's click.
    expect(await runs()).toBe(aiBefore);
    // The audit row has ids and counts, no key, address or bytes.
    const audit = await rows<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.live.assemble_record' AND outcome = 'ok' AND target_id = $2", [orgId, meetingId]);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toMatchObject({ meetingId, pieces: 4, discarded: 4, missing: 0 });
    expect(JSON.stringify(audit)).not.toMatch(/wrapped|storage|sha256|join/i);
    // Joined: nothing more to join.
    expect((await liveStatus('recorder', meetingId)).assemble).toMatchObject({ available: false, reason: 'audio_recorded' });
    expect((await click('recorder', meetingId)).body.code).toBe('MEDIA_ALREADY_RECORDED');
  });

  it('ends the meeting\'s recording when it joins, like an upload does: ended_at is the start plus the length, no stop reason, and the recording chip lets go (#3205)', async () => {
    const meetingId = await liveMeeting();
    // Made with the extension (stamped as the extension scope does): the chip reads these from the server.
    await rows('UPDATE ludy_meetings.meeting SET extension_token_id = $1 WHERE id = $2', [randomUUID(), meetingId]);
    await sendAll(meetingId, [0, 1], 'end');
    await windowPassed(meetingId);
    sandbox.seconds = 61;
    expect((await rows<{ ended: boolean }>('SELECT ended_at IS NOT NULL AS ended FROM ludy_meetings.meeting WHERE id = $1', [meetingId]))[0]!.ended).toBe(false);
    expect((await click('recorder', meetingId)).status).toBe(200);
    const meeting = (await rows<{ gap: number; reason: string | null }>('SELECT extract(epoch FROM ended_at - started_at)::int AS gap, recording_stop_reason AS reason FROM ludy_meetings.meeting WHERE id = $1', [meetingId]))[0]!;
    expect(meeting).toEqual({ gap: 61, reason: null });
    // As if it had started a minute ago: the chip would list it, but for its end time.
    await rows("UPDATE ludy_meetings.meeting SET started_at = now() - interval '1 minute', ended_at = now() WHERE id = $1", [meetingId]);
    expect((await rpc('meetings/recordingNow', 'recorder', {})).body.recording).toBeNull();
    await rows('UPDATE ludy_meetings.meeting SET ended_at = NULL WHERE id = $1', [meetingId]);
    expect((await rpc('meetings/recordingNow', 'recorder', {})).body.recording).toMatchObject({ meetingId });
  });

  it('reports a gap in the pieces and still joins what there is', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1, 3, 4], 'gap');
    await windowPassed(meetingId);
    expect((await liveStatus('recorder', meetingId)).assemble).toEqual({ available: true, reason: null, pieces: 4, missing: [2] });
    measured.length = 0;
    const done = await click('recorder', meetingId);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ pieces: 4, missing: [2] });
    expect(measured[0]!.equals(joined([0, 1, 3, 4], 'gap'))).toBe(true);
    expect(await audioRows(meetingId)).toBe(1);
    const audit = await rows<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.live.assemble_record' AND target_id = $2", [orgId, meetingId]);
    expect(audit[0]!.detail).toMatchObject({ missing: 1, missingSeqs: [2] });
  });

  it('refuses before the window has passed, with no pieces, and without the first piece, and stores nothing', async () => {
    const early = await liveMeeting();
    await sendAll(early, [0, 1]);
    const none = await liveMeeting();
    await windowPassed(none);
    // Piece 0 holds the container header: a meeting that lost it cannot be joined, and the pane says why.
    const headless = await liveMeeting();
    await sendAll(headless, [0, 1, 2]);
    await windowPassed(headless);
    await rows('DELETE FROM ludy_meetings.live_chunk WHERE meeting_id = $1 AND seq = 0', [headless]);
    // A meeting past its audio date has nothing to join.
    const expired = await liveMeeting();
    await sendAll(expired, [0]);
    await windowPassed(expired);
    await rows(`UPDATE ludy_meetings.meeting SET audio_retention_date = ${yesterday} WHERE id = $1`, [expired]);
    const stored = store.storage.size;

    expect((await liveStatus('recorder', early)).assemble).toMatchObject({ available: false, reason: 'still_recording', pieces: 2 });
    const tooEarly = await click('recorder', early);
    expect([tooEarly.status, tooEarly.body.code]).toEqual([409, 'LIVE_STILL_OPEN']);
    expect((await liveStatus('recorder', none)).assemble).toMatchObject({ available: false, reason: 'no_pieces', pieces: 0 });
    const nothing = await click('recorder', none);
    expect([nothing.status, nothing.body.code]).toEqual([404, 'LIVE_NO_PIECES']);
    expect((await liveStatus('recorder', headless)).assemble).toMatchObject({ available: false, reason: 'first_piece_missing', pieces: 2, missing: [0] });
    const noHeader = await click('recorder', headless);
    expect([noHeader.status, noHeader.body.code]).toEqual([409, 'LIVE_FIRST_PIECE_MISSING']);
    expect((await click('recorder', expired)).body.code).toBe('MEDIA_RETENTION_PASSED');

    for (const id of [early, none, headless, expired]) expect(await audioRows(id)).toBe(0);
    expect(store.storage.size).toBe(stored);
    expect(await audioKeys(early)).toBe(0);
  });

  it('is the recorder\'s own click: another member, an owner, an extension token and a meeting that did not opt in get nothing', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1]);
    await windowPassed(meetingId);
    const stored = store.storage.size;
    for (const who of ['attendee', 'otherMember', 'owner']) {
      // A member who may not read the meeting is told it does not exist; one who may read it but did not record it is told no.
      expect([403, 404]).toContain((await click(who, meetingId)).status);
      // They see no piece count either: the status is refused as for a meeting they cannot see, or answers the empty one.
      const seen = (await liveStatus(who, meetingId)).assemble;
      if (seen !== undefined) expect(seen).toEqual({ available: false, reason: 'no_pieces', pieces: 0, missing: [] });
    }
    // An extension token reaches only meetings its own extension_token_id created: a web-created meeting returns 404.
    const bearer = `crx_${randomBytes(32).toString('base64url')}`;
    await rows(
      `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by)
       VALUES ($1, $2, $3, $4, 'Test device', ARRAY['meetings'], now(), now() + interval '30 days', $3)`,
      [orgId, randomUUID(), userIds.get('recorder'), hashExtensionSecret(bearer)],
    );
    const foreignExt = await click('recorder', meetingId, bearer, { finalize: true });
    expect([foreignExt.status, foreignExt.body.code]).toEqual([404, 'MEETING_NOT_FOUND']);
    // The command refuses a caller that did not record the meeting: told it does not exist when they cannot read it, told no when they can.
    const refused = await appRuntime.execute('meetings.live.assemble_record', assembleInput(meetingId, { pieces: 2, lastSeq: 1 }), { actor: userActor('attendee'), orgId }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(DomainError);
    expect(['FORBIDDEN', 'MEETING_NOT_FOUND']).toContain((refused as DomainError).code);
    const plain = await createMeeting('recorder');
    expect((await click('recorder', plain)).status).toBe(404);
    expect(await audioRows(meetingId)).toBe(0);
    expect(store.storage.size).toBe(stored);
    expect(await chunkCount(meetingId)).toBe(2);
  });

  it('lets the creating extension token finalize immediately with stopReason, persists recording_stop_reason, and never returns wrapped keys (#13450)', async () => {
    const extBearer = `crx_${randomBytes(32).toString('base64url')}`;
    const otherBearer = `crx_${randomBytes(32).toString('base64url')}`;
    await rows(
      `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by)
       VALUES ($1, $2, $3, $4, 'Ext Primary', ARRAY['meetings'], now(), now() + interval '30 days', $3),
              ($1, $5, $3, $6, 'Ext Other', ARRAY['meetings'], now(), now() + interval '30 days', $3)`,
      [orgId, randomUUID(), userIds.get('recorder'), hashExtensionSecret(extBearer), randomUUID(), hashExtensionSecret(otherBearer)],
    );
    const createdRes = await app.request('/api/rpc/meetings/create', {
      method: 'POST',
      headers: { authorization: `Bearer ${extBearer}`, 'x-ludy-org': slug, 'content-type': 'application/json' },
      body: JSON.stringify({ json: { title: 'Hop extension stream', visibility: 'attendees', consentMethod: 'told_at_start', keepVideo: false, liveNotes: true } }),
    });
    expect(createdRes.status).toBe(200);
    const createdJson = (await createdRes.json()) as { json?: { meetingId?: string } };
    const extMeetingId = String(createdJson.json?.meetingId);
    expect(extMeetingId).toBeTruthy();

    expect((await sendChunk('recorder', extMeetingId, 0, piece('ext0', 0), { bearer: extBearer })).status).toBe(200);
    expect((await sendChunk('recorder', extMeetingId, 1, piece('ext1', 1), { bearer: extBearer })).status).toBe(200);

    // Another extension token of the same recorder cannot finalize this meeting.
    const wrongTokenRes = await click('recorder', extMeetingId, otherBearer, { finalize: true, stopReason: 'tab_closed' });
    expect([wrongTokenRes.status, wrongTokenRes.body.code]).toEqual([404, 'MEETING_NOT_FOUND']);

    // The creating token finalizes immediately (window NOT passed) with finalize: true, expectedLengthSeconds, and stopReason: 'tab_closed'.
    sandbox.seconds = 32;
    const finalized = await click('recorder', extMeetingId, extBearer, { finalize: true, expectedLengthSeconds: 32, stopReason: 'tab_closed' });
    expect(finalized.status).toBe(200);
    expect(finalized.body).toMatchObject({ meetingId: extMeetingId, fileId: expect.any(String), pieces: 2, missing: [], lengthSeconds: 32 });
    // Wrapped piece keys must NEVER leave the server handler.
    const serialized = JSON.stringify(finalized.body);
    expect(serialized).not.toMatch(/wrappedKey|wrapped_key|keyId|key_id/i);

    const row = (
      await rows<{ recording_stop_reason: string | null }>(
        'SELECT recording_stop_reason FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2',
        [orgId, extMeetingId],
      )
    )[0];
    expect(row?.recording_stop_reason).toBe('tab_closed');
    // Extension status must reflect the measured audio_segment duration so lost-response recovery can verify completeness.
    const extStatusRes = await app.request('/api/rpc/meetings/extensionStatus', {
      method: 'POST',
      headers: { authorization: `Bearer ${extBearer}`, 'x-ludy-org': slug, 'content-type': 'application/json' },
      body: JSON.stringify({ json: { meetingId: extMeetingId } }),
    });
    expect(extStatusRes.status).toBe(200);
    const extStatusJson = (await extStatusRes.json()) as { json?: { hasAudio?: boolean; lengthSeconds?: number | null } };
    expect(extStatusJson.json).toMatchObject({ hasAudio: true, lengthSeconds: 32 });
    expect(await audioRows(extMeetingId)).toBe(1);
    expect(await chunkCount(extMeetingId)).toBe(0);
    // Outbox carries zero-PII meetings.media.recorded event for verified complete audio.
    const recordedEvents = await rows<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'meetings.media.recorded' AND payload->>'meetingId' = $2",
      [orgId, extMeetingId],
    );
    expect(recordedEvents).toHaveLength(1);
    expect(recordedEvents[0]?.payload).toEqual({ meetingId: extMeetingId, kind: 'audio', joinedFromPieces: true, complete: true });
    expect(shouldAutoTranscribeRecordedMedia(recordedEvents[0]!.payload)).toBe(true);
  });

  it('never marks a gapped recovery join as complete, so auto-transcribe does not stamp audio_used_at and a late full upload replaces it (#3187, #13450)', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1, 3], 'recovery-gap');
    await windowPassed(meetingId);
    const recovered = await click('recorder', meetingId);
    expect(recovered.status).toBe(200);
    expect(recovered.body).toMatchObject({ pieces: 3, missing: [2] });

    const events = await rows<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'meetings.media.recorded' AND payload->>'meetingId' = $2",
      [orgId, meetingId],
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toEqual({ meetingId, kind: 'audio', joinedFromPieces: true, complete: false });
    // Worker relay gate must skip recovery joins so audio_used_at stays NULL.
    expect(shouldAutoTranscribeRecordedMedia(events[0]!.payload)).toBe(false);
    const beforeLate = (await rows<{ audio_used_at: Date | null }>('SELECT audio_used_at FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingId]))[0];
    expect(beforeLate?.audio_used_at).toBeNull();

    // Late full upload returns 200, replaces the gapped joined audio, and emits complete: true for auto-transcription.
    const late = await lateUpload(meetingId, 'late-full-after-recovery');
    expect(late.status).toBe(200);
    expect((await segmentOf(meetingId)).joined).toBe(false);
    const allEvents = await rows<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'meetings.media.recorded' AND payload->>'meetingId' = $2 ORDER BY id",
      [orgId, meetingId],
    );
    expect(allEvents).toHaveLength(2);
    expect(allEvents[1]?.payload).toEqual({ meetingId, kind: 'audio', joinedFromPieces: false, complete: true });
    expect(shouldAutoTranscribeRecordedMedia(allEvents[1]!.payload)).toBe(true);
  });

  it('reports a piece whose key is gone as missing, joins the rest, and says so in the answer and the audit', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1, 2, 3], 'key');
    await windowPassed(meetingId);
    await rows("DELETE FROM ludy_meetings.media_key WHERE meeting_id = $1 AND kind = 'live:2'", [meetingId]);
    measured.length = 0;
    const done = await click('recorder', meetingId);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ pieces: 3, missing: [2] });
    expect(measured[0]!.equals(joined([0, 1, 3], 'key'))).toBe(true);
    const audit = await rows<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.live.assemble_record' AND target_id = $2", [orgId, meetingId]);
    expect(audit[0]!.detail).toMatchObject({ pieces: 3, discarded: 4, missing: 1, missingSeqs: [2] });
  });

  it('refuses a record whose piece set is not the one that was joined, or whose address is not its hash, before writing anything', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1, 2]);
    await windowPassed(meetingId);
    const record = (over: Record<string, unknown>) => appRuntime.execute('meetings.live.assemble_record', assembleInput(meetingId, over), { actor: userActor('recorder'), orgId });
    await refusedWith(() => record({ lastSeq: 5 }), 'LIVE_PIECES_CHANGED');
    await refusedWith(() => record({ pieces: 9 }), 'LIVE_PIECES_CHANGED');
    // A set that holds more than the route joined is refused too (a stale plan), unless the rest is named as leftOut.
    await refusedWith(() => record({ pieces: 2 }), 'LIVE_PIECES_CHANGED');
    await refusedWith(() => record({ pieces: 2, leftOut: [7] }), 'LIVE_PIECES_CHANGED');
    await refusedWith(() => record({ storageKey: fileKey(orgId, 'a'.repeat(64)) }), 'INVALID_STORAGE_KEY');
    expect(await audioRows(meetingId)).toBe(0);
    expect(await audioKeys(meetingId)).toBe(0);
    expect(await chunkCount(meetingId)).toBe(3);
    expect(await liveKeyCount(meetingId)).toBe(3);
  });

  it('drops the sealed join when the sandbox cannot read it, or a piece is gone from the store, and keeps the pieces', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1, 2]);
    await windowPassed(meetingId);
    const stored = store.storage.size;
    sandbox.fail = true;
    try {
      const unreadable = await click('recorder', meetingId);
      expect([unreadable.status, unreadable.body.code]).toEqual([422, 'MEDIA_PROBE_FAILED']);
    } finally {
      sandbox.fail = false;
    }
    expect(store.storage.size).toBe(stored);
    // A piece whose object is gone (the store lost it): the join cannot be made whole, so it is refused and nothing stays.
    const [lost] = await chunkObjects(meetingId);
    const kept = store.storage.get(lost!)!;
    store.storage.delete(lost!);
    const gone = await click('recorder', meetingId);
    expect(gone.status).toBe(409);
    store.storage.set(lost!, kept);
    expect(store.storage.size).toBe(stored);
    expect(await audioRows(meetingId)).toBe(0);
    expect(await chunkCount(meetingId)).toBe(3);
    // Both failures are retryable: with the sandbox back and the object restored the click works.
    expect((await click('recorder', meetingId)).status).toBe(200);
    expect(await audioRows(meetingId)).toBe(1);
  });

  it('stops a join that runs past its time limit or whose pieces exceed the size limit, and keeps nothing', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1, 2]);
    await windowPassed(meetingId);
    const stored = store.storage.size;
    const deps = { runtime: appRuntime, store, broker, measurer, maxBytes: 300 * 1024 * 1024 };
    const input = { actor: userActor('recorder'), orgId, meetingId };
    // A clock that is past the deadline at the first piece.
    let tick = 0;
    await refusedWith(() => assembleLivePieces({ ...deps, deadlineMs: 1000, now: () => (tick += 5000) }, input), 'LIVE_ASSEMBLE_TIMEOUT');
    // A size limit below what the pieces hold is refused before a byte is read.
    await refusedWith(() => assembleLivePieces({ ...deps, maxBytes: 10 }, input), 'FILE_TOO_LARGE');
    expect(store.storage.size).toBe(stored);
    expect(await audioRows(meetingId)).toBe(0);
    expect(await chunkCount(meetingId)).toBe(3);
    // Within its limits the same join works.
    expect((await assembleLivePieces(deps, input)).pieces).toBe(3);
  });

  it('loses cleanly against the final upload in either order: one recording, the loser refused and its object dropped', async () => {
    // The final upload first: the pieces are gone with it, so there is nothing to join.
    const first = await liveMeeting();
    await sendAll(first, [0, 1]);
    await windowPassed(first);
    await upload('recorder', first, 'audio', 'final');
    expect((await liveStatus('recorder', first)).assemble).toMatchObject({ available: false, reason: 'audio_recorded' });
    expect((await click('recorder', first)).body.code).toBe('MEDIA_ALREADY_RECORDED');
    expect(await audioRows(first)).toBe(1);

    // An uploaded recording is never replaced: a second upload is refused, and its sealed object dropped.
    const objects = store.storage.size;
    const again = await lateUpload(first, 'second-upload');
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code?: string }).code).toBe('MEDIA_ALREADY_RECORDED');
    expect(store.storage.size).toBe(objects);
    expect(await audioRows(first)).toBe(1);
  });

  // A late complete upload (#3187): sealed under its own key, like the upload route does for any recording.
  const lateUpload = async (meetingId: string, marker: string) =>
    app.request(`/api/meetings/${meetingId}/media?kind=audio`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await token('recorder')}`, 'x-ludy-org': slug, 'content-type': 'audio/ogg', 'content-length': String(OGG.byteLength + 8 + marker.length) },
      body: new Uint8Array(Buffer.concat([OGG, Buffer.alloc(8, 0), Buffer.from(marker)])),
    });
  const segmentOf = async (meetingId: string) => (await rows<{ file_id: string; joined: boolean }>('SELECT file_id, joined_from_pieces AS joined FROM ludy_meetings.audio_segment WHERE meeting_id = $1', [meetingId]))[0]!;
  const joinedMeeting = async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1]);
    await windowPassed(meetingId);
    expect((await click('recorder', meetingId)).status).toBe(200);
    return meetingId;
  };

  it('lets a late complete upload replace the joined recording in one transaction: new key and file in, the joined segment and key out, its object swept (#3187)', async () => {
    const meetingId = await joinedMeeting();
    const joinedSegment = await segmentOf(meetingId);
    expect(joinedSegment.joined).toBe(true);
    const joinedObject = (await rows<{ storage_key: string }>('SELECT storage_key FROM ludy_kernel.file WHERE id = $1', [joinedSegment.file_id]))[0]!.storage_key;
    const joinedKey = (await rows<{ wrapped_key: Buffer }>("SELECT wrapped_key FROM ludy_meetings.media_key WHERE meeting_id = $1 AND kind = 'audio'", [meetingId]))[0]!.wrapped_key.toString('hex');

    const late = await lateUpload(meetingId, 'complete-late');
    expect(late.status).toBe(200);
    // One recording, one key; the segment is the upload's (not joined) under a new file and a new key.
    expect(await audioRows(meetingId)).toBe(1);
    expect(await audioKeys(meetingId)).toBe(1);
    const replaced = await segmentOf(meetingId);
    expect(replaced.joined).toBe(false);
    expect(replaced.file_id).not.toBe(joinedSegment.file_id);
    const newKey = (await rows<{ wrapped_key: Buffer }>("SELECT wrapped_key FROM ludy_meetings.media_key WHERE meeting_id = $1 AND kind = 'audio'", [meetingId]))[0]!.wrapped_key.toString('hex');
    expect(newKey).not.toBe(joinedKey);
    // The meeting plays the new recording, and the audit row says a joined one was replaced.
    const played = await play('recorder', meetingId, 'audio');
    expect(played.status).toBe(200);
    expect(Buffer.from(await played.arrayBuffer()).includes(Buffer.from('complete-late'))).toBe(true);
    const audit = await rows<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.media.record' AND outcome = 'ok' AND target_id = $2", [orgId, meetingId]);
    expect(audit[0]!.detail).toMatchObject({ replacedJoined: true });
    // The joined file row is left for the orphan sweep, which drops its object and then the row.
    expect(store.storage.has(joinedObject)).toBe(true);
    await sweep();
    expect(store.storage.has(joinedObject)).toBe(false);
    expect(await count('SELECT 1 FROM ludy_kernel.file WHERE id = $1', [joinedSegment.file_id])).toBe(0);
    // Nothing joins or replaces it again: the upload stands, and the next upload or a join is refused.
    expect(((await (await lateUpload(meetingId, 'third-try')).json()) as { code?: string }).code).toBe('MEDIA_ALREADY_RECORDED');
    expect((await click('recorder', meetingId)).body.code).toBe('MEDIA_ALREADY_RECORDED');
  });

  it('refuses the replacement once a transcript, minutes or a transcription or summary start was made from the joined recording, and keeps the joined one (#3187)', async () => {
    const ins = (text: string, params: unknown[]) => rows(text, params);
    const cases: Array<[string, (meetingId: string) => Promise<unknown>]> = [
      ['a transcript draft', (id) => ins("INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, text) VALUES ($1, $2, 0, 1, 'xin chào')", [orgId, id])],
      ['minutes', (id) => ins("INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, feature) VALUES ($1, $2, 'Tóm tắt', 'manual')", [orgId, id])],
      ['a transcription or summary start', (id) => ins('UPDATE ludy_meetings.meeting SET audio_used_at = now() WHERE id = $1', [id])],
    ];
    for (const [what, derive] of cases) {
      const meetingId = await joinedMeeting();
      const before = await segmentOf(meetingId);
      await derive(meetingId);
      const objects = store.storage.size;
      const refused = await lateUpload(meetingId, `late-${what.length}-${randomUUID().slice(0, 6)}`);
      expect(refused.status, what).toBe(409);
      expect(((await refused.json()) as { code?: string }).code, what).toBe('MEDIA_JOINED_IN_USE');
      // The joined recording stays whole, flagged and playable, and the late upload's sealed object was dropped.
      expect(await segmentOf(meetingId), what).toEqual(before);
      expect(await audioKeys(meetingId), what).toBe(1);
      expect(store.storage.size, what).toBe(objects);
      expect((await play('recorder', meetingId, 'audio')).status, what).toBe(200);
    }
  });

  it('makes a transcription start wait for the media lock, so it cannot slip in between the check and the commit of a replacement (#3187)', async () => {
    // A transcription start takes the same lock a recording takes, so it cannot slip in between the check and the commit of a replacement.
    const other = await joinedMeeting();
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`meetings.live:${orgId}:${other}`]);
      const start = rpc('meetings/transcript/start', 'recorder', { meetingId: other });
      const settled = await Promise.race([start.then(() => 'answered'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 600))]);
      expect(settled).toBe('waiting');
      await holder.query('COMMIT');
      await start;
    } finally {
      await holder.end();
    }
  });

  it('marks the joins made before the flag existed from the audit trail, and no upload (#3187)', async () => {
    const joined = await joinedMeeting();
    const uploaded = await liveMeeting();
    await sendAll(uploaded, [0]);
    await windowPassed(uploaded);
    expect((await lateUpload(uploaded, 'plain-upload')).status).toBe(200);
    // As a segment from before the column was: not flagged. The migration's own statement then marks it.
    await rows('UPDATE ludy_meetings.audio_segment SET joined_from_pieces = false WHERE meeting_id = $1', [joined]);
    const sqlText = rewriteHistoricalCoreSql(readFileSync(`${MIGRATIONS}/20270105100000_crove_meetings_audio_segment_joined.sql`, 'utf8'));
    const backfill = /\nUPDATE ludy_meetings\.audio_segment[\s\S]*?;\n/.exec(sqlText)![0];
    await rows(backfill);
    expect((await segmentOf(joined)).joined).toBe(true);
    expect((await segmentOf(uploaded)).joined).toBe(false);
    // Repeating it changes nothing.
    await rows(backfill);
    expect((await segmentOf(joined)).joined).toBe(true);
  });

  it('serializes a click and a final upload that arrive together: exactly one recording, the pieces gone, no stray object', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1, 2]);
    await windowPassed(meetingId);
    await sweep();
    const before = new Set(store.storage.keys());
    const pieceObjects = await chunkObjects(meetingId);
    // Both wait on the meeting's media lock held here, then run one after the other.
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    let outcomes: Array<{ status: number }>;
    try {
      await holder.query('BEGIN');
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`meetings.live:${orgId}:${meetingId}`]);
      const both = Promise.all([click('recorder', meetingId), (async () => ({ status: (await app.request(`/api/meetings/${meetingId}/media?kind=audio`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await token('recorder')}`, 'x-ludy-org': slug, 'content-type': 'audio/ogg', 'content-length': String(OGG.byteLength + 8 + 12) },
        body: new Uint8Array(Buffer.concat([OGG, Buffer.alloc(8, 0), Buffer.from('racing-final')])),
      })).status }))()]);
      let waiting = 0;
      for (let i = 0; i < 100 && waiting < 2; i += 1) {
        waiting = await count("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'");
        if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(waiting).toBe(2);
      await holder.query('COMMIT');
      outcomes = await both;
    } finally {
      await holder.end();
    }
    // Whichever got the lock first: the upload first refuses the join (200, 409); the join first is replaced by the upload, which nothing derives from (200, 200).
    const statuses = outcomes.map((o) => o.status).sort();
    expect(statuses[0]).toBe(200);
    expect([200, 409]).toContain(statuses[1]);
    expect(await audioRows(meetingId)).toBe(1);
    expect(await audioKeys(meetingId)).toBe(1);
    expect(await chunkCount(meetingId)).toBe(0);
    expect(await liveKeyCount(meetingId)).toBe(0);
    await sweep();
    for (const key of pieceObjects) expect(store.storage.has(key)).toBe(false);
    // Exactly one new object (the winner's) stays: the loser's sealed object was dropped.
    expect([...store.storage.keys()].filter((key) => !before.has(key))).toHaveLength(1);
  });

  it('leaves shredding and deleting as they were: the joined audio is shredded at its date and goes with the meeting, the pieces of an unjoined one are shredded as before', async () => {
    const joinedId = await liveMeeting();
    await sendAll(joinedId, [0, 1]);
    await windowPassed(joinedId);
    expect((await click('recorder', joinedId)).status).toBe(200);
    const unjoined = await liveMeeting();
    await sendAll(unjoined, [0, 1]);
    const unjoinedObjects = await chunkObjects(unjoined);
    await sweep();
    const objectOf = async (id: string) => (await rows<{ storage_key: string }>("SELECT f.storage_key FROM ludy_kernel.file f JOIN ludy_meetings.audio_segment s ON s.org_id = f.org_id AND s.file_id = f.id WHERE s.meeting_id = $1", [id]))[0]!.storage_key;
    const joinedObject = await objectOf(joinedId);
    // The audio date passes for both.
    await rows(`UPDATE ludy_meetings.meeting SET audio_retention_date = ${yesterday} WHERE id = ANY($1)`, [[joinedId, unjoined]]);
    await retention();
    await sweep();
    expect(await audioKeys(joinedId)).toBe(0);
    expect(await audioRows(joinedId)).toBe(0);
    expect(await liveKeyCount(unjoined)).toBe(0);
    expect(await chunkCount(unjoined)).toBe(0);
    expect(store.storage.has(joinedObject)).toBe(false);
    for (const key of unjoinedObjects) expect(store.storage.has(key)).toBe(false);
    // Deleting a joined meeting takes its audio and its object.
    const doomed = await liveMeeting();
    await sendAll(doomed, [0, 1]);
    await windowPassed(doomed);
    expect((await click('recorder', doomed)).status).toBe(200);
    const doomedObject = await objectOf(doomed);
    expect((await rpc('meetings/delete', 'recorder', { meetingId: doomed })).status).toBe(200);
    await sweep();
    expect(await audioRows(doomed)).toBe(0);
    expect(await audioKeys(doomed)).toBe(0);
    expect(store.storage.has(doomedObject)).toBe(false);
  });

  it('liveAssemblePlan batches wrapped keys in seq order, marks missing middle key as leftOut, and refuses missing seq 0 key (#6566)', async () => {
    const meetingId = await liveMeeting();
    await sendAll(meetingId, [0, 1, 2, 3], 'batch');
    await windowPassed(meetingId);
    const full = await appRuntime.query<{ pieces: Array<{ seq: number; keyId: string }>; missing: number[]; leftOut: number[]; lastSeq: number }>(
      'meetings.live.assemble_plan',
      { meetingId },
      { actor: userActor('recorder'), orgId },
    );
    expect(full.pieces.map((p) => p.seq)).toEqual([0, 1, 2, 3]);
    expect(full.missing).toEqual([]);
    expect(full.leftOut).toEqual([]);
    expect(full.lastSeq).toBe(3);

    // Non-reader sees MEETING_NOT_FOUND, and even a reader who is not the recorder gets FORBIDDEN.
    await refusedWith(
      () => appRuntime.query('meetings.live.assemble_plan', { meetingId }, { actor: userActor('attendee'), orgId }),
      'MEETING_NOT_FOUND',
    );
    await rows('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), meetingId, userIds.get('attendee')]);
    await refusedWith(
      () => appRuntime.query('meetings.live.assemble_plan', { meetingId }, { actor: userActor('attendee'), orgId }),
      'FORBIDDEN',
    );

    // Missing middle key is reported in missing + leftOut while remaining pieces stay in seq order.
    await rows("DELETE FROM ludy_meetings.media_key WHERE meeting_id = $1 AND kind = 'live:2'", [meetingId]);
    const partial = await appRuntime.query<{ pieces: Array<{ seq: number }>; missing: number[]; leftOut: number[]; lastSeq: number }>(
      'meetings.live.assemble_plan',
      { meetingId },
      { actor: userActor('recorder'), orgId },
    );
    expect(partial.pieces.map((p) => p.seq)).toEqual([0, 1, 3]);
    expect(partial.missing).toEqual([2]);
    expect(partial.leftOut).toEqual([2]);
    expect(partial.lastSeq).toBe(3);

    // Missing seq 0 key refuses assemble plan cleanly.
    await rows("DELETE FROM ludy_meetings.media_key WHERE meeting_id = $1 AND kind = 'live:0'", [meetingId]);
    await refusedWith(
      () => appRuntime.query('meetings.live.assemble_plan', { meetingId }, { actor: userActor('recorder'), orgId }),
      'LIVE_FIRST_PIECE_MISSING',
    );
  });

  it('rejects truncated finalize via expectedLengthSeconds before committing, enforces worker-only post-call helpers, and runs real autoStart privately (#13450)', async () => {
    const extBearer = `crx_${randomBytes(32).toString('base64url')}`;
    await rows(
      `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by)
       VALUES ($1, $2, $3, $4, 'Ext AutoTest', ARRAY['meetings'], now(), now() + interval '30 days', $3)`,
      [orgId, randomUUID(), userIds.get('recorder'), hashExtensionSecret(extBearer)],
    );
    const createdRes = await app.request('/api/rpc/meetings/create', {
      method: 'POST',
      headers: { authorization: `Bearer ${extBearer}`, 'x-ludy-org': slug, 'content-type': 'application/json' },
      body: JSON.stringify({ json: { title: 'Hop tu dong DB', visibility: 'attendees', consentMethod: 'told_at_start', keepVideo: false, liveNotes: false } }),
    });
    expect(createdRes.status).toBe(200);
    const meetingId = String(((await createdRes.json()) as { json?: { meetingId?: string } }).json?.meetingId);
    expect((await sendChunk('recorder', meetingId, 0, piece('a0', 0), { bearer: extBearer })).status).toBe(200);
    expect((await sendChunk('recorder', meetingId, 1, piece('a1', 1), { bearer: extBearer })).status).toBe(200);

    // 1. Server rejects truncated finalize BEFORE committing sealed media when expectedLengthSeconds exceeds measured length past tolerance.
    sandbox.seconds = 30;
    const shortRes = await click('recorder', meetingId, extBearer, { finalize: true, expectedLengthSeconds: 120 });
    expect([shortRes.status, shortRes.body.code]).toEqual([409, 'LIVE_ASSEMBLE_INCOMPLETE']);
    expect(await audioRows(meetingId)).toBe(0);
    expect(await chunkCount(meetingId)).toBe(2);

    // Complete finalize succeeds when expectedLengthSeconds matches measured duration.
    const okRes = await click('recorder', meetingId, extBearer, { finalize: true, expectedLengthSeconds: 32 });
    expect(okRes.status).toBe(200);
    expect(await audioRows(meetingId)).toBe(1);

    // 2. Worker-only SECURITY DEFINER guards: ludy_app / user context and cross-org system context are refused.
    const SYSTEM = { type: 'system' as const, component: 'meetings.transcribe' };
    await refusedWith(
      () => appRuntime.query('meetings.post_call.owner', { meetingId }, { actor: userActor('recorder'), orgId }),
      'FORBIDDEN',
    );
    await refusedWith(
      () => appRuntime.execute('meetings.post_call.mark_used', { meetingId }, { actor: userActor('recorder'), orgId }),
      'FORBIDDEN',
    );
    const appSqlDenied = await pool.query('SELECT * FROM ludy_meetings.meeting_post_call_owner($1::uuid, $2::uuid)', [orgId, meetingId]).then(
      () => null,
      (e: unknown) => e,
    );
    expect((appSqlDenied as { code?: string })?.code).toBe('42501');
    const appMarkDenied = await pool.query('SELECT ludy_meetings.meeting_post_call_mark_used($1::uuid, $2::uuid)', [orgId, meetingId]).then(
      () => null,
      (e: unknown) => e,
    );
    expect((appMarkDenied as { code?: string })?.code).toBe('42501');

    // Mismatched org_id returns 42501 inside worker system context.
    const workerClient = await workerPool.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      const crossOrgErr = await workerClient
        .query('SELECT * FROM ludy_meetings.meeting_post_call_owner($1::uuid, $2::uuid)', [randomUUID(), meetingId])
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect((crossOrgErr as { code?: string })?.code).toBe('42501');
      await workerClient.query('ROLLBACK');
    } finally {
      workerClient.release();
    }

    // 3. Expired audio retention or inactive/demoted recorder returns null from meetings.post_call.owner; restoring both resolves the recorder.
    await rows(`UPDATE ludy_meetings.meeting SET audio_retention_date = ${yesterday} WHERE org_id = $1 AND id = $2`, [orgId, meetingId]);
    expect(await worker.query('meetings.post_call.owner', { meetingId }, { actor: SYSTEM, orgId })).toBeNull();
    await rows("UPDATE ludy_meetings.meeting SET audio_retention_date = (pg_catalog.timezone('Asia/Ho_Chi_Minh', pg_catalog.now()))::date + 30 WHERE org_id = $1 AND id = $2", [orgId, meetingId]);

    await rows("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [orgId, userIds.get('recorder')]);
    expect(await worker.query('meetings.post_call.owner', { meetingId }, { actor: SYSTEM, orgId })).toBeNull();
    await rows("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, userIds.get('recorder')]);

    expect(await worker.query('meetings.post_call.owner', { meetingId }, { actor: SYSTEM, orgId })).toEqual({
      meetingId,
      recorderUserId: userIds.get('recorder'),
    });

    // 4. Real end-to-end autoStart on PostgreSQL: stamps audio_used_at, writes strictly private member_vy_result rows,
    //    and writes ZERO org-visible transcript_segment or meeting_result rows.
    const outcome = await runMeetingsTranscribe(
      {
        runtime: worker,
        store,
        broker,
        measurer,
        provider: {
          baseURL: 'https://stt.test/v1',
          apiKey: 'test-key',
          model: 'whisper-1',
          fetch: (async () =>
            new Response(JSON.stringify({ segments: [{ start: 0, end: 15, text: 'Noi dung hop rieng tu' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch,
        },
        summaryWriter: {
          writePostCallSummary: vi.fn(async () => ({
            body: JSON.stringify({ summary: 'Tom tat rieng tu', decisions: [], actionItems: [] }),
          })),
        },
        price: { inputPerMTok: '0.10', outputPerMTok: '0.40', audioPerMinute: '0.006' },
      },
      { orgId, meetingId, autoStart: true },
    );
    expect(outcome).toBe('succeeded');

    const usedRow = (await rows<{ audio_used_at: Date | null }>('SELECT audio_used_at FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingId]))[0];
    expect(usedRow?.audio_used_at).not.toBeNull();
    // Once audio_used_at is stamped, default owner check (requireUnused=true) returns null, while requireUnused=false still resolves recorder.
    expect(await worker.query('meetings.post_call.owner', { meetingId }, { actor: SYSTEM, orgId })).toBeNull();
    expect(await worker.query('meetings.post_call.owner', { meetingId, requireUnused: false }, { actor: SYSTEM, orgId })).toEqual({
      meetingId,
      recorderUserId: userIds.get('recorder'),
    });

    const privateResults = await rows<{ id: string; feature: string; status: string; private_read: boolean; source_result_id: string | null }>(
      `SELECT id, feature, status, private_read, source_result_id FROM ludy_kernel.member_vy_result
       WHERE org_id = $1 AND subject_type = 'meeting' AND subject_id = $2
       ORDER BY feature`,
      [orgId, meetingId],
    );
    const transcribeRes = privateResults.find((r) => r.feature === 'meetings.transcribe');
    const summaryRes = privateResults.find((r) => r.feature === 'meetings.summary');
    expect(privateResults.map(({ feature, status, private_read }) => ({ feature, status, private_read }))).toEqual([
      { feature: 'meetings.summary', status: 'ready', private_read: true },
      { feature: 'meetings.transcribe', status: 'ready', private_read: true },
    ]);
    // Chained post-call summary is bound directly to the exact source transcript result row (#13488).
    expect(transcribeRes?.id).toBeTruthy();
    expect(summaryRes?.source_result_id).toBe(transcribeRes?.id);
    // 5. The recorder is told by the same notice and mail as after a run they clicked (#13392, #13619):
    // outbox, notification, and mail_message carry ids and language only (zero summary text), while the 36h sealed preview holds the render-time summary.
    const summaryRun = (
      await rows<{ run_id: string }>(
        "SELECT run_id FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2 AND feature = 'meetings.summary'",
        [orgId, meetingId],
      )
    )[0]?.run_id;
    const readyEvents = await rows<{ id: string; payload: Record<string, unknown> }>(
      "SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'meetings.summary.ready' AND payload ->> 'meetingId' = $2",
      [orgId, meetingId],
    );
    expect(readyEvents.map((e) => e.payload)).toEqual([
      { meetingId, runId: summaryRun, recorderUserId: userIds.get('recorder'), language: 'vi' },
    ]);
    expect(
      await worker.execute('meetings.summary.ready_notice', { eventId: readyEvents[0]?.id }, { actor: SYSTEM, orgId }),
    ).toEqual({ notified: true, mailed: true });
    const told = await rows<{ user_id: string; detail: unknown }>(
      "SELECT user_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'meetings.summary_ready' AND subject_id = $2",
      [orgId, meetingId],
    );
    expect(told).toEqual([{ user_id: userIds.get('recorder'), detail: {} }]);
    const mailed = await rows<{ subject: string; payload: Record<string, unknown> }>(
      "SELECT subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'meetings.summary_ready' AND source_id = $2",
      [orgId, meetingId],
    );
    expect(mailed).toHaveLength(1);
    expect(Object.keys(mailed[0]?.payload ?? {}).sort()).toEqual(['lang', 'org', 'path', 'recipientUserId', 'runId']);
    expect(JSON.stringify([readyEvents, told, mailed])).not.toContain('Tom tat rieng tu');
    // A member cannot raise it, and a recorder who may no longer record is not announced to.
    const again = { meetingId, runId: summaryRun, language: 'vi' };
    await refusedWith(() => appRuntime.execute('meetings.post_call.summary_ready', again, { actor: userActor('recorder'), orgId }), 'FORBIDDEN');
    await rows("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [orgId, userIds.get('recorder')]);
    expect(await worker.execute('meetings.post_call.summary_ready', again, { actor: SYSTEM, orgId })).toEqual({ queued: false });
    await rows("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, userIds.get('recorder')]);
    // Strictly zero org-visible transcript or summary rows until the recorder explicitly clicks publish/copy.
    expect(await count('SELECT 1 FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId])).toBe(0);
    expect(await count('SELECT 1 FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId])).toBe(0);
  });

  it('hardens post-call auto-summary redaction race under meeting lock and supports bounded VY_RUN_BUSY deferral on PostgreSQL (#13488)', async () => {
    const SYSTEM = { type: 'system' as const, component: 'meetings.transcribe' };
    const recorderId = userIds.get('recorder')!;
    const extBearer = `crx_${randomBytes(32).toString('base64url')}`;
    await rows(
      `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by)
       VALUES ($1, $2, $3, $4, 'Ext HardeningTest', ARRAY['meetings'], now(), now() + interval '30 days', $3)`,
      [orgId, randomUUID(), recorderId, hashExtensionSecret(extBearer)],
    );

    const createFinalizedMeeting = async (title: string): Promise<string> => {
      const createdRes = await app.request('/api/rpc/meetings/create', {
        method: 'POST',
        headers: { authorization: `Bearer ${extBearer}`, 'x-ludy-org': slug, 'content-type': 'application/json' },
        body: JSON.stringify({ json: { title, visibility: 'attendees', consentMethod: 'told_at_start', keepVideo: false, liveNotes: false } }),
      });
      expect(createdRes.status).toBe(200);
      const id = String(((await createdRes.json()) as { json?: { meetingId?: string } }).json?.meetingId);
      expect((await sendChunk('recorder', id, 0, piece('h0', 0), { bearer: extBearer })).status).toBe(200);
      expect((await sendChunk('recorder', id, 1, piece('h1', 1), { bearer: extBearer })).status).toBe(200);
      sandbox.seconds = 30;
      const done = await click('recorder', id, extBearer, { finalize: true, expectedLengthSeconds: 30 });
      expect(done.status).toBe(200);
      return id;
    };

    const meetingA = await createFinalizedMeeting('Hop khoa redaction 13488');

    // 1. Worker-only SECURITY DEFINER guard on ludy_meetings.meeting_post_call_lock:
    //    ludy_app and cross-org system context fail with 42501; valid worker system context returns true/false accurately.
    const appLockDenied = await pool
      .query('SELECT ludy_meetings.meeting_post_call_lock($1::uuid, $2::uuid, $3::uuid)', [orgId, meetingA, recorderId])
      .then(() => null, (e: unknown) => e);
    expect((appLockDenied as { code?: string })?.code).toBe('42501');
    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      await wc.query('SAVEPOINT cross_org');
      const crossOrgErr = await wc
        .query('SELECT ludy_meetings.meeting_post_call_lock($1::uuid, $2::uuid, $3::uuid)', [randomUUID(), meetingA, recorderId])
        .then(() => null, (e: unknown) => e);
      expect((crossOrgErr as { code?: string })?.code).toBe('42501');
      await wc.query('ROLLBACK TO SAVEPOINT cross_org');
      const okTrue = await wc.query<{ ok: boolean }>('SELECT ludy_meetings.meeting_post_call_lock($1::uuid, $2::uuid, $3::uuid) AS ok', [orgId, meetingA, recorderId]);
      expect(okTrue.rows[0]?.ok).toBe(true);
      const wrongRecorder = await wc.query<{ ok: boolean }>('SELECT ludy_meetings.meeting_post_call_lock($1::uuid, $2::uuid, $3::uuid) AS ok', [orgId, meetingA, randomUUID()]);
      expect(wrongRecorder.rows[0]?.ok).toBe(false);
    } finally {
      await wc.query('ROLLBACK').catch(() => undefined);
      wc.release();
    }

    // 2. Concurrent redaction lock test: start and finish meetings.transcribe (leaving ready source result),
    //    then hold FOR NO KEY UPDATE on ludy_meetings.meeting (as meetings.transcript.redact does), launch
    //    start_daily(..., sourceResultId) concurrently, drop private results while holding the lock, commit,
    //    and assert start_daily wakes up and rejects with SOURCE_RESULT_GONE (zero meetings.summary rows created).
    const trStart = await worker.execute<{ runId: string; resultId: string; agentId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: recorderId, feature: 'meetings.transcribe', subjectId: meetingA },
      { actor: SYSTEM, orgId },
    );
    await memberVyRuntime(worker, orgId, { agentId: trStart.agentId, runId: trStart.runId }).execute('kernel.member_vy.result.store', {
      runId: trStart.runId,
      outcome: { status: 'ready', body: JSON.stringify([{ startSeconds: 0, endSeconds: 10, speakerLabel: 'S1', text: 'So dien thoai bi mat' }]) },
    });
    await worker.execute('kernel.member_vy.run.finish', { runId: trStart.runId, errorCode: null }, { actor: SYSTEM, orgId });

    const lockHolder = new pg.Client({ connectionString: adminUrl });
    await lockHolder.connect();
    try {
      await lockHolder.query('BEGIN');
      await lockHolder.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, meetingA]);
      const racingStart = worker.execute(
        'kernel.member_vy.run.start_daily',
        { userId: recorderId, feature: 'meetings.summary', subjectId: meetingA, sourceResultId: trStart.resultId },
        { actor: SYSTEM, orgId },
      );
      // Wait for racingStart to block on the meeting FOR SHARE lock inside meeting_post_call_lock.
      let blocked = false;
      for (let i = 0; i < 40; i++) {
        const waits = await rows<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%meeting_post_call_lock%'`,
        );
        if (Number(waits[0]?.n ?? 0) > 0) {
          blocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(blocked).toBe(true);
      // Simulate redaction deleting the source transcript result row under the meeting lock, then commit.
      await lockHolder.query('DELETE FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND id = $2', [orgId, trStart.resultId]);
      await lockHolder.query('COMMIT');
      await refusedWith(() => racingStart, 'SOURCE_RESULT_GONE');
    } finally {
      await lockHolder.query('ROLLBACK').catch(() => undefined);
      await lockHolder.end();
    }
    expect(
      await count("SELECT 1 FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2 AND feature = 'meetings.summary'", [orgId, meetingA]),
    ).toBe(0);

    // 3. Mid-summary source deletion guard & source_result_id immutability:
    //    Re-create a ready transcribe result, bind a running summary run to it, confirm UPDATE of source_result_id is blocked,
    //    then delete the source transcript result and confirm storing ready summary fails with SOURCE_RESULT_GONE while failing the run succeeds.
    const tr2 = await worker.execute<{ runId: string; resultId: string; agentId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: recorderId, feature: 'meetings.transcribe', subjectId: meetingA },
      { actor: SYSTEM, orgId },
    );
    await memberVyRuntime(worker, orgId, { agentId: tr2.agentId, runId: tr2.runId }).execute('kernel.member_vy.result.store', {
      runId: tr2.runId,
      outcome: { status: 'ready', body: JSON.stringify([{ startSeconds: 0, endSeconds: 10, speakerLabel: 'S1', text: 'Noi dung 2' }]) },
    });
    await worker.execute('kernel.member_vy.run.finish', { runId: tr2.runId, errorCode: null }, { actor: SYSTEM, orgId });

    const sumBound = await worker.execute<{ runId: string; resultId: string; agentId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: recorderId, feature: 'meetings.summary', subjectId: meetingA, sourceResultId: tr2.resultId },
      { actor: SYSTEM, orgId },
    );
    const mutateSource = await admin((c) =>
      c.query('UPDATE ludy_kernel.member_vy_result SET source_result_id = $3 WHERE org_id = $1 AND id = $2', [orgId, sumBound.resultId, randomUUID()]).then(
        () => null,
        (e: unknown) => e,
      ),
    );
    expect((mutateSource as { code?: string })?.code).toBe('42501');

    // Delete source transcript result mid-summary; storing status='ready' must fail with SOURCE_RESULT_GONE.
    await rows('DELETE FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND id = $2', [orgId, tr2.resultId]);
    const sumVy = memberVyRuntime(worker, orgId, { agentId: sumBound.agentId, runId: sumBound.runId });
    await refusedWith(
      () =>
        sumVy.execute('kernel.member_vy.result.store', {
          runId: sumBound.runId,
          outcome: { status: 'ready', body: JSON.stringify({ summary: 'Stale', decisions: [], actionItems: [] }) },
        }),
      'SOURCE_RESULT_GONE',
    );
    // Closing the bound summary run as failed remains allowed after source deletion.
    await sumVy.execute('kernel.member_vy.result.store', {
      runId: sumBound.runId,
      outcome: { status: 'failed', errorCode: 'RUN_CANCELLED' },
    });
    await worker.execute('kernel.member_vy.run.finish', { runId: sumBound.runId, errorCode: 'RUN_CANCELLED' }, { actor: SYSTEM, orgId });

    // 4. VY_RUN_BUSY deferral flow on PostgreSQL: while another meetings.transcribe run is active for the recorder,
    //    a second finalized meeting returns 'busy' with audio_used_at untouched and produces a bounded deferral;
    //    once the first run finishes, executing the deferred job succeeds and binds summary -> transcribe cleanly.
    const meetingB = await createFinalizedMeeting('Hop bi VY_RUN_BUSY 13488');
    const busyBlocker = await worker.execute<{ runId: string; resultId: string; agentId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: recorderId, feature: 'meetings.transcribe', subjectId: meetingA },
      { actor: SYSTEM, orgId },
    );
    const transcribeDeps = {
      runtime: worker,
      store,
      broker,
      measurer,
      provider: {
        baseURL: 'https://stt.test/v1',
        apiKey: 'test-key',
        model: 'whisper-1',
        fetch: (async () =>
          new Response(JSON.stringify({ segments: [{ start: 0, end: 12, text: 'Noi dung cuoc hop B' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      },
      summaryWriter: {
        writePostCallSummary: vi.fn(async () => ({
          body: JSON.stringify({ summary: 'Tom tat cuoc hop B', decisions: [], actionItems: [] }),
        })),
      },
      price: { inputPerMTok: '0.10', outputPerMTok: '0.40', audioPerMinute: '0.006' },
    };

    const initialJob = { orgId, meetingId: meetingB, autoStart: true as const };
    expect(await runMeetingsTranscribe(transcribeDeps, initialJob)).toBe('busy');
    const beforeDefer = (await rows<{ audio_used_at: Date | null }>('SELECT audio_used_at FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingB]))[0];
    expect(beforeDefer?.audio_used_at).toBeNull();

    const deferred = meetingsTranscribeBusyDeferral(initialJob);
    expect(deferred).not.toBeNull();
    expect(deferred!.data.deferAttempt).toBe(1);

    // Finish the blocking run, then execute the deferred job: succeeds with zero duplicate runs and bound source_result_id.
    await memberVyRuntime(worker, orgId, { agentId: busyBlocker.agentId, runId: busyBlocker.runId }).execute('kernel.member_vy.result.store', {
      runId: busyBlocker.runId,
      outcome: { status: 'failed', errorCode: 'RUN_CANCELLED' },
    });
    await worker.execute('kernel.member_vy.run.finish', { runId: busyBlocker.runId, errorCode: 'RUN_CANCELLED' }, { actor: SYSTEM, orgId });

    expect(await runMeetingsTranscribe(transcribeDeps, deferred!.data)).toBe('succeeded');
    const afterDefer = (await rows<{ audio_used_at: Date | null }>('SELECT audio_used_at FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingB]))[0];
    expect(afterDefer?.audio_used_at).not.toBeNull();
    const bResults = await rows<{ id: string; feature: string; status: string; source_result_id: string | null }>(
      `SELECT id, feature, status, source_result_id FROM ludy_kernel.member_vy_result
       WHERE org_id = $1 AND subject_type = 'meeting' AND subject_id = $2
       ORDER BY feature`,
      [orgId, meetingB],
    );
    expect(bResults.map(({ feature, status }) => ({ feature, status }))).toEqual([
      { feature: 'meetings.summary', status: 'ready' },
      { feature: 'meetings.transcribe', status: 'ready' },
    ]);
    expect(bResults.find((r) => r.feature === 'meetings.summary')?.source_result_id).toBe(
      bResults.find((r) => r.feature === 'meetings.transcribe')?.id,
    );
    // Re-running a stale deferred attempt after audio_used_at is stamped skips cleanly with zero duplicate billing,
    // and calling meetings.post_call.mark_used a second time returns marked=false atomically.
    expect(await runMeetingsTranscribe(transcribeDeps, deferred!.data)).toBe('skipped');
    expect(await worker.execute<{ meetingId: string; marked: boolean }>('meetings.post_call.mark_used', { meetingId: meetingB }, { actor: SYSTEM, orgId })).toEqual({
      meetingId: meetingB,
      marked: false,
    });
  });
});
