// SPDX-License-Identifier: AGPL-3.0-only
// Meeting media file rows as a member's Vy sees them (#2874, ADR-0047, ADR-0049): the file policy shows a member-Vy run the segment files of the meeting its own live
// run names, when its member is that meeting's recorder, and nothing else: not another member's meeting, not a video file, not a file no segment names.
// Part of the invariant suite; it imports code under test, never helpers from outside test/invariant/. Set CROVE_TEST_ADMIN_URL to a superuser URL; each run makes
// its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { contextToken } from './fixtures/context-token.ts';
import { meetingsCommands, meetingsQueries, setTranscribeEnabled } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('a member Vy run sees only its own meeting segment files (#2874)', () => {
  const dbName = `ludy_test_inv_media_vy_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let orgId = '';
  let otherOrgId = '';
  const users: Record<string, string> = {};
  const meetings: Record<string, string> = {};
  const runs: Record<string, { agentId: string; runId: string }> = {};
  const audioFile: Record<string, string> = {};
  const videoFile: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedMeeting(recorder: string, inOrg: string = orgId): Promise<string> {
    const id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, 'Họp', 'vi', now(), now() + interval '10 minutes', 600, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
        [inOrg, id, users[recorder]],
      );
      const sha = randomUUID().replaceAll('-', '').padEnd(64, '0');
      const file = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source) VALUES ($1, $2, $3, $4, 'a.opus', 'audio/ogg', 100, 'meeting_audio')`, [inOrg, file, sha, `org/${inOrg}/${sha}`]);
      await c.query(`INSERT INTO ludy_meetings.audio_segment (org_id, id, meeting_id, file_id, segment_order, start_offset_seconds, length_seconds) VALUES ($1, $2, $3, $4, 0, 0, 600)`, [inOrg, randomUUID(), id, file]);
      audioFile[id] = file;
      const vsha = randomUUID().replaceAll('-', '').padEnd(64, '1');
      const video = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source) VALUES ($1, $2, $3, $4, 'v.webm', 'video/webm', 100, 'meeting_video')`, [inOrg, video, vsha, `org/${inOrg}/${vsha}`]);
      await c.query(`INSERT INTO ludy_meetings.meeting_video (org_id, id, meeting_id, file_id, length_seconds, video_retention_date) VALUES ($1, $2, $3, $4, 600, current_date + 7)`, [inOrg, randomUUID(), id, video]);
      videoFile[id] = video;
      await c.query(`INSERT INTO ludy_meetings.media_key (org_id, id, meeting_id, key_id, kind, wrapped_key) VALUES ($1, $2, $3, 'k1', 'audio', $4)`, [inOrg, randomUUID(), id, Buffer.alloc(60, 7)]);
    });
    return id;
  }

  // A run of `who`'s Vy for `meeting`, started by the member's own command as the app does.
  async function startRun(who: string, meeting: string, inOrg: string = orgId): Promise<{ agentId: string; runId: string }> {
    const started = await app.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'meetings.transcribe', subjectType: 'meeting', subjectId: meeting }, { actor: asUser(who), orgId: inOrg });
    const agent = await admin((c) => c.query<{ id: string }>(`SELECT id FROM ludy_kernel.agent WHERE org_id = $1 AND member_user_id = $2 AND kind = 'member_vy'`, [inOrg, users[who]]));
    return { agentId: agent.rows[0]?.id as string, runId: started.runId };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');
    const appPool = createDbPool({ connectionString: appUrl, max: 3 }, dbIds, { canonicalizeCatalog: false });
    const workerPool = createDbPool({ connectionString: workerUrl, max: 4 }, dbIds, { canonicalizeCatalog: false });
    pools.push(appPool, workerPool);
    setTranscribeEnabled(true);
    const register = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    app = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(register);
    for (const key of ['owner', 'recorder', 'other', 'stranger']) {
      users[key] = await upsertIdentity(createDb(appPool), { issuer: 'inv-media-vy', subject: key, email: `${key}@inv-media-vy.test`, name: null });
    }
    orgId = (await createOrg(app, { type: 'user', userId: users.owner as string, aal: 'aal1' }, 'Invariant media vy')).orgId;
    await admin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [orgId, users.recorder, users.other]));
    otherOrgId = (await createOrg(app, { type: 'user', userId: users.stranger as string, aal: 'aal1' }, 'Invariant media vy 2')).orgId;
    meetings.strangers = await seedMeeting('stranger', otherOrgId);
    runs.stranger = await startRun('stranger', meetings.strangers as string, otherOrgId);
    meetings.mine = await seedMeeting('recorder');
    meetings.theirs = await seedMeeting('other');
    runs.recorder = await startRun('recorder', meetings.mine as string);
    runs.other = await startRun('other', meetings.theirs as string);
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // The file ids this run's member-scoped context reads of the four test files (every file row of the org is asked for by id).
  async function seenBy(who: string): Promise<string[]> {
    const run = runs[who] as { agentId: string; runId: string };
    const c = createDbClient({ connectionString: workerUrl }, dbIds, { canonicalizeCatalog: false });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgId, run.agentId, run.runId]);
      return (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.file WHERE org_id = $1', [orgId])).rows.map((r) => r.id);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  it("the recorder's own live run sees the segment file of its own meeting, and no video file", async () => {
    const seen = await seenBy('recorder');
    expect(seen).toContain(audioFile[meetings.mine as string]);
    expect(seen).not.toContain(videoFile[meetings.mine as string]);
  });

  it("another member's Vy run sees none of the recorder's files, and its own meeting's segment file only", async () => {
    const seen = await seenBy('other');
    expect(seen).toContain(audioFile[meetings.theirs as string]);
    expect(seen).not.toContain(audioFile[meetings.mine as string]);
    expect(seen).not.toContain(videoFile[meetings.mine as string]);
    expect(seen).not.toContain(videoFile[meetings.theirs as string]);
  });

  it("the recorder's run does not see another member's meeting files", async () => {
    const seen = await seenBy('recorder');
    expect(seen).not.toContain(audioFile[meetings.theirs as string]);
    expect(seen).not.toContain(videoFile[meetings.theirs as string]);
  });
  const asRun = (who: string) => (c: pg.Client) => {
    const run = runs[who] as { agentId: string; runId: string };
    const org = who === 'stranger' ? otherOrgId : orgId;
    return c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [org, run.agentId, run.runId]);
  };

  // The set form the file policy reads once per statement: the segment file ids of the run's own meeting, an empty set for everything else.
  async function mediaFiles(enter: (c: pg.Client) => Promise<unknown>, url: string = workerUrl): Promise<string[]> {
    const c = createDbClient({ connectionString: url }, dbIds, { canonicalizeCatalog: false });
    await c.connect();
    try {
      await c.query('BEGIN');
      await enter(c);
      return (await c.query<{ m: string }>('SELECT m FROM ludy_meetings.member_vy_media_files() AS m')).rows.map((r) => r.m);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  it('member_vy_media_files returns the run\'s own meeting segment files and nothing else', async () => {
    const mine = meetings.mine as string;
    const theirs = meetings.theirs as string;
    expect(await mediaFiles(asRun('recorder')), 'the recorder run').toEqual([audioFile[mine]]);
    expect(await mediaFiles(asRun('other')), "another member's run").toEqual([audioFile[theirs]]);
    expect(await mediaFiles(asRun('stranger')), "another org's run, its own meeting").toEqual([audioFile[meetings.strangers as string]]);
  });

  it('member_vy_media_files is empty for a user and the system context', async () => {
    const asUserCtx = (who: string) => (c: pg.Client) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(users[who] as string, orgId)]);
    expect(await mediaFiles(asUserCtx('recorder'), appUrl), 'the recorder as a user').toEqual([]);
    expect(await mediaFiles(asUserCtx('owner'), appUrl), 'an owner as a user').toEqual([]);
    expect(await mediaFiles((c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId])), 'the system').toEqual([]);
  });

  // The three cases the Platform PO's review of #2875 left open (#2903).
  it('member_vy_media_files is empty once the run\'s agent is no longer active, even with a running transcribe result', async () => {
    // The context cannot be entered for an inactive agent (AGENT_NOT_ACTIVE), so the agent is paused after the entry, in the same transaction, as the superuser (whose login passes the worker check). The helper checks the status and so does audio_for_member_vy behind it: this case pins the two together.
    const run = runs.recorder as { agentId: string; runId: string };
    const c = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgId, run.agentId, run.runId]);
      const before = (await c.query<{ m: string }>('SELECT m FROM ludy_meetings.member_vy_media_files() AS m')).rows.map((r) => r.m);
      expect(before, 'active: its own meeting segment file').toEqual([audioFile[meetings.mine as string]]);
      // The agent write guard is set aside for the statement that pauses the agent (a superuser's session_replication_role), as the seeding of the other tests does.
      await c.query('SET LOCAL session_replication_role = replica');
      for (const status of ['paused', 'retired']) {
        await c.query('UPDATE ludy_kernel.agent SET status = $1 WHERE org_id = $2 AND id = $3', [status, orgId, run.agentId]);
        const during = (await c.query<{ m: string }>('SELECT m FROM ludy_meetings.member_vy_media_files() AS m')).rows.map((r) => r.m);
        expect(during, `${status}: an empty set, not an error`).toEqual([]);
      }
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  });

  it('a member-Vy context of one org reads none of another org\'s media file rows, whatever the statement touches', async () => {
    const c = createDbClient({ connectionString: workerUrl }, dbIds, { canonicalizeCatalog: false });
    await c.connect();
    try {
      await c.query('BEGIN');
      await asRun('recorder')(c);
      // No org filter at all: every file row the context may read.
      const everything = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.file')).rows.map((r) => r.id);
      const set = (await c.query<{ m: string }>('SELECT m FROM ludy_meetings.member_vy_media_files() AS m')).rows.map((r) => r.m);
      const strangers = [audioFile[meetings.strangers as string], videoFile[meetings.strangers as string]];
      for (const file of strangers) expect(everything, 'a file row of another org').not.toContain(file);
      // The helper's set is exactly the run's own meeting file (this pins the file policy and the helper together: neither layer is isolated here).
      expect(set).toEqual([audioFile[meetings.mine as string]]);
      // And a direct ask by id.
      expect((await c.query('SELECT 1 FROM ludy_kernel.file WHERE id = ANY($1::uuid[])', [strangers])).rowCount).toBe(0);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  });

  it('a login that is not a ludy_worker member is refused the member-Vy context entry, and even with a valid sealed context the helper answers it an empty set, not an error', async () => {
    const run = runs.recorder as { agentId: string; runId: string };
    // (a) The app login cannot enter the context at all (no EXECUTE on the entry function), and with no context the helper answers an empty set.
    const c = createDbClient({ connectionString: appUrl }, dbIds, { canonicalizeCatalog: false });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SAVEPOINT entry');
      await expect(c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgId, run.agentId, run.runId])).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied for function/) });
      await c.query('ROLLBACK TO SAVEPOINT entry');
      expect((await c.query('SELECT m FROM ludy_meetings.member_vy_media_files() AS m')).rows).toEqual([]);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
    // (b) A valid sealed context (entered by a worker-capable session) read by the app login: audio_for_member_vy refuses a login that is not a worker (MEETINGS_WORKER_ONLY), and the helper
    // turns that refusal into an empty set instead of an error. The seal is transaction-local, so it survives the change of session authorization (agents.db.test.ts does the same).
    const d = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await d.connect();
    try {
      await d.query('BEGIN');
      await d.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgId, run.agentId, run.runId]);
      expect((await d.query<{ m: string }>('SELECT m FROM ludy_meetings.member_vy_media_files() AS m')).rows.map((r) => r.m), 'a worker-capable session').toEqual([audioFile[meetings.mine as string]]);
      await d.query('SET SESSION AUTHORIZATION ludy_app');
      expect((await d.query<{ m: string }>('SELECT m FROM ludy_meetings.member_vy_media_files() AS m')).rows, 'the app login').toEqual([]);
    } finally {
      await d.query('ROLLBACK').catch(() => {});
      await d.end();
    }
  });

  it('the file policy runs the helper once per statement: one function scan, hashed, not a call per row', async () => {
    const c = createDbClient({ connectionString: workerUrl }, dbIds, { canonicalizeCatalog: false });
    await c.connect();
    try {
      await c.query('BEGIN');
      await asRun('recorder')(c);
      const plan = (await c.query<{ 'QUERY PLAN': string }>('EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) SELECT id FROM ludy_kernel.file WHERE org_id = $1', [orgId])).rows
        .map((r) => r['QUERY PLAN'])
        .join('\n');
      expect(plan).toMatch(/Function Scan on member_vy_media_files[^\n]*loops=1\b/);
      // Video files are not in the set: the recorder's run reads the segment file ids of its meeting only (checked above).
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  });
});
