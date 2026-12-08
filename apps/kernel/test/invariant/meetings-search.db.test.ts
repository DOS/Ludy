// SPDX-License-Identifier: AGPL-3.0-only
// Search across meeting text (issue #2589, meetings plan L2, ADR-0047 point 2), on PostgreSQL 17. What must hold on every later change to it:
// - The search finds a transcript line only for a caller who reads it: the recorder (one stage of their own meeting: the working draft while one exists, else the published lines, #4940) and a reader of the meeting (published lines). An owner or
//   admin who is not a reader, a member who is not named, a draft that is not theirs, another org, and a meeting past its text date give no id; a viewer, an agent, the system context and
//   a caller with no context are refused (42501) and an invalid page raises; the answer is the same for a word that is not there and a line that is not theirs.
// - The folded words (transcript_segment.search) are a GENERATED column: nothing writes them, the database rebuilds them from the text on every update, so a correction or an erasure of
//   a mention leaves nothing of the old text in them, and no delete, purge or erase path has a second copy to clear.
// - A search definer of ludy_meetings pins search_path, is granted to no PUBLIC, worker or app login, and answers ids only (never text).
// Part of the invariant suite; imports package code under test only. Set CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'kernel.agent' };
const suite = ADMIN ? describe : describe.skip;
const SEARCH = 'ludy_meetings.search_segment_ids(text, integer, integer)';

suite('search across meeting text on PostgreSQL (#2589, ADR-0047)', () => {
  const dbName = `ludy_test_meetings_search_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  const users = { owner: '', admin: '', recorder: '', attendee: '', stranger: '', viewer: '', outsider: '', limited: '' };
  const seg: Record<string, string> = {};
  let agent = { agentId: '', runId: '' };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  interface Actor {
    name: string;
    url: () => string;
    enter: (c: pg.Client) => Promise<unknown>;
  }
  const member = (name: string, userId: () => string, org: () => string = () => orgId): Actor => ({
    name,
    url: () => appUrl,
    enter: (c) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org(), contextToken(userId(), org())]),
  });
  const system: Actor = { name: 'the system context', url: () => workerUrl, enter: (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]) };
  const agentActor: Actor = { name: 'an agent context', url: () => workerUrl, enter: (c) => c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgId, agent.agentId, agent.runId]) };
  const noContext: Actor = { name: 'no context', url: () => appUrl, enter: async () => undefined };
  async function run<T>(actor: Actor, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: actor.url() }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await actor.enter(c);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }
  const outcome = <T>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (error: { code?: string; message: string }) => ({ ok: false as const, code: error.code ?? '', message: error.message }));
  const idsFor = async (actor: Actor, q: string, limit = 51, offset = 0) => (await run(actor, (c) => c.query<{ id: string }>(`SELECT id FROM ${SEARCH.replace(/\(.*/, '')}($1, $2, $3)`, [q, limit, offset]))).rows.map((r) => r.id);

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
    const runtimeFor = (url: string) => {
      const pool = createDbPool({ connectionString: url, max: 4 }, dbIds);
      pools.push(pool);
      const db = createDb(pool);
      return { db, runtime: new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...financeQueries] }) };
    };
    const apiRuntime = runtimeFor(appUrl);
    const worker = runtimeFor(workerUrl).runtime;
    for (const key of Object.keys(users) as Array<keyof typeof users>) users[key] = await upsertIdentity(apiRuntime.db, { issuer: 'meetings-search-inv', subject: key, email: `${key}@meetings-search-inv.test`, name: null });
    orgId = (await createOrg(apiRuntime.runtime, asUser(users.owner), 'Tìm trong họp (bất biến)')).orgId;
    otherOrgId = (await createOrg(apiRuntime.runtime, asUser(users.outsider), 'Org khác (bất biến)')).orgId;
    const meeting = async (id: string, org: string, recorder: string, visibility: 'attendees' | 'org', textRetention = 'current_date + 365', readers: string[] = []) => {
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
           VALUES ($1, $2, 'Họp thử', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, $4, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, ${textRetention})`,
          [org, id, recorder, visibility],
        );
        for (const reader of readers) await c.query(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [org, randomUUID(), id, reader]);
      });
    };
    const line = async (key: string, org: string, meetingId: string, stage: 'draft' | 'published', text: string) => {
      seg[key] = randomUUID();
      await admin((c) => c.query(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, 0, 5, 'Hà', $4, $5)`, [org, seg[key], meetingId, text, stage]));
    };
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer'), ($1, $7, 'member')`, [
        orgId,
        users.admin,
        users.recorder,
        users.attendee,
        users.stranger,
        users.viewer,
        users.limited,
      ]);
      // A member whose role covers one branch only: the org-wide scope ('*') a meeting shared with the org needs is not theirs.
      const branch = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`, [orgId, users.owner])).rows[0]?.id;
      await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [orgId, users.limited, branch, users.owner]);
    });
    const hidden = randomUUID();
    const shared = randomUUID();
    const expired = randomUUID();
    const foreign = randomUUID();
    await meeting(hidden, orgId, users.recorder, 'attendees', undefined, [users.attendee]);
    await meeting(shared, orgId, users.recorder, 'org');
    await meeting(expired, orgId, users.recorder, 'org', `(timezone('Asia/Ho_Chi_Minh', now()))::date`);
    await meeting(foreign, otherOrgId, users.outsider, 'org');
    await line('hiddenPublished', orgId, hidden, 'published', 'Chiết khấu kín cho nhóm lương');
    await line('hiddenDraft', orgId, hidden, 'draft', 'Nháp chiết khấu của người ghi');
    await line('sharedPublished', orgId, shared, 'published', 'Chiết khấu chung cho khách quen');
    await line('sharedDraft', orgId, shared, 'draft', 'Nháp chiết khấu riêng');
    await line('expired', orgId, expired, 'published', 'Chiết khấu hết hạn chữ');
    await line('foreign', otherOrgId, foreign, 'published', 'Chiết khấu của org khác');
    const installed = await apiRuntime.runtime.execute<{ agentId: string; positionId: string }>('kernel.agent.template.install', { templateKey: 'finance.chief_accountant', reportsTo: null }, { actor: { ...asUser(users.owner), aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) }, orgId });
    await apiRuntime.runtime.execute('kernel.task.create', { title: 'Việc thử', assigneePositionId: installed.positionId }, { actor: asUser(users.owner), orgId });
    const started = await worker.execute<{ runId: string | null }>('kernel.agent.run.start', { agentId: installed.agentId }, { actor: SYSTEM, orgId });
    agent = { agentId: installed.agentId, runId: started.runId as string };
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('names a line only to a caller who reads it', async () => {
    const recorder = member('the recorder', () => users.recorder);
    const attendee = member('an attendee', () => users.attendee);
    // The recorder: one stage of each of their own meetings, the working draft while one exists (#4940), and nothing past its text date or of another org.
    expect((await idsFor(recorder, 'chiet khau')).sort()).toEqual([seg.hiddenDraft, seg.sharedDraft].sort());
    // A named attendee: published lines of the meeting they are named in and of the shared one; never a draft.
    expect((await idsFor(attendee, 'chiet khau')).sort()).toEqual([seg.hiddenPublished, seg.sharedPublished].sort());
    // A member not named, an owner and an admin who are no readers of the attendees-only meeting: only the shared meeting's published line.
    for (const actor of [member('a member who is not named', () => users.stranger), member('an owner', () => users.owner), member('an admin', () => users.admin)]) {
      expect(await idsFor(actor, 'chiet khau'), actor.name).toEqual([seg.sharedPublished]);
      expect(await idsFor(actor, 'luong'), actor.name).toEqual([]);
    }
    // A member limited to one branch has no org-wide scope: a meeting shared with the org is not theirs unless they are named, and nothing here names them.
    expect(await idsFor(member('a member limited to a branch', () => users.limited), 'chiet khau')).toEqual([]);
    // Another org's user sees their own org's line only, in their own org's context.
    expect(await idsFor(member('another org', () => users.outsider, () => otherOrgId), 'chiet khau')).toEqual([seg.foreign]);
    // A word nobody wrote answers the same empty list as a line the caller may not read.
    expect(await idsFor(member('an owner', () => users.owner), 'khongaiviet')).toEqual([]);
    // A member of org A who enters org B's context is refused by the context itself.
    const crossed = await outcome(run(member('a member of another org', () => users.owner, () => otherOrgId), (c) => c.query(`SELECT * FROM ludy_meetings.search_segment_ids('chiet', 10, 0)`)));
    expect(crossed.ok).toBe(false);
  });

  // #7449: the search reads in two ways. The early way (the meetings the caller reads, newest first) answers while it is within its limits: 300 meetings seen, 40 readable ones visited. Past them the answer is the
  // fallback's (every line that holds the words, found by the index), which carries the same readers, stage and text date rules in its own SQL. The seeds above are a handful of meetings, so only the early way
  // runs for them; here one more newer meetings than that limit, shared with the org (no lines), are put in front of the old ones, so a caller who reads them all visits more than the limit before reaching the meetings with the words, and the
  // lines can only come from the fallback. A fallback with a weaker readers, stage or text date rule would show up here; one that never ran would show nothing.
  it('holds the same rules when the early way gives up and the fallback answers', async () => {
    // The padding is tied to the limit the function really has: read from its definition, so a raised limit makes the padding grow with it (and a limit that is gone, or no longer read this way, fails here
    // instead of letting the early way answer and the test pass without the fallback having run).
    const definition = (await admin((c) => c.query<{ def: string }>(`SELECT pg_catalog.pg_get_functiondef('ludy_meetings.search_segment_ids(text, integer, integer)'::regprocedure) AS def`))).rows[0]?.def ?? '';
    const limit = Number(/v_visited > (\d+)/.exec(definition)?.[1]);
    expect(Number.isInteger(limit) && limit > 0 && limit < 300, `the visited-meetings limit read from the definition: ${limit}`).toBe(true);
    const pad = await admin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         SELECT $1::uuid, gen_random_uuid(), 'Họp đệm', 'vi', now() + interval '1 day' + n * interval '1 minute', now() + interval '1 day' + n * interval '1 minute' + interval '30 minutes', 1800, $2::uuid, 'org', 'ready', 'told_at_start', $2::uuid, now(), '1.0', current_date + 30, current_date + 365
           FROM generate_series(1, $3::int) AS n
         RETURNING id`,
        [orgId, users.recorder, limit + 1],
      ),
    );
    const padIds = pad.rows.map((r) => r.id);
    expect(padIds).toHaveLength(limit + 1);
    try {
      // The recorder: the working draft of each of their meetings while one exists, nothing past its text date, nothing of another org.
      expect((await idsFor(member('the recorder', () => users.recorder), 'chiet khau')).sort()).toEqual([seg.hiddenDraft, seg.sharedDraft].sort());
      // A named attendee: published lines of the meeting they are named in and of the shared one; never a draft.
      expect((await idsFor(member('an attendee', () => users.attendee), 'chiet khau')).sort()).toEqual([seg.hiddenPublished, seg.sharedPublished].sort());
      // A member who is not named, an owner and an admin who are no readers of the attendees-only meeting: only the shared meeting's published line.
      for (const actor of [member('a member who is not named', () => users.stranger), member('an owner', () => users.owner), member('an admin', () => users.admin)]) {
        expect(await idsFor(actor, 'chiet khau'), actor.name).toEqual([seg.sharedPublished]);
        expect(await idsFor(actor, 'luong'), actor.name).toEqual([]);
      }
      // The same page rules: a page never holds more than it was asked for.
      expect(await idsFor(member('an attendee', () => users.attendee), 'chiet khau', 1)).toHaveLength(1);
    } finally {
      await admin((c) => c.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = ANY($2::uuid[])', [orgId, padIds]));
    }
  });

  it('refuses a viewer, an agent, the system context and a caller with no context, and an invalid page', async () => {
    for (const actor of [member('a viewer', () => users.viewer), agentActor, system, noContext]) {
      expect(await outcome(run(actor, (c) => c.query(`SELECT * FROM ludy_meetings.search_segment_ids('chiet', 10, 0)`))), actor.name).toMatchObject({ ok: false, code: '42501' });
    }
    const owner = member('an owner', () => users.owner);
    for (const [limit, offset] of [[0, 0], [52, 0], [10, -1], [10, 201]]) {
      expect(await outcome(run(owner, (c) => c.query(`SELECT * FROM ludy_meetings.search_segment_ids('chiet', $1, $2)`, [limit, offset]))), `limit ${limit} offset ${offset}`).toMatchObject({ ok: false, code: '22023' });
    }
    expect(await outcome(run(owner, (c) => c.query(`SELECT * FROM ludy_meetings.search_segment_ids(NULL, 10, 0)`)))).toMatchObject({ ok: false, code: '22023' });
    // Text that folds to nothing is no hit, not an error; a page never holds more than it was asked for.
    expect(await idsFor(owner, '!!! ...')).toEqual([]);
    // Words of one letter only could match most lines of every org before the org is filtered: no hit.
    expect(await idsFor(owner, 'c')).toEqual([]);
    expect(await idsFor(owner, 'c h')).toEqual([]);
    expect(await idsFor(owner, 'chiet', 1)).toHaveLength(1);
  });

  it('pins the search definer: search_path, no PUBLIC, worker or app grant, ids only', async () => {
    const rows = await admin(async (c) =>
      (
        await c.query<{ sig: string; secdef: boolean; config: string[] | null; ret: string; public_exec: boolean; app_exec: boolean; worker_exec: boolean }>(
          `SELECT n.nspname || '.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' AS sig, p.prosecdef AS secdef, p.proconfig AS config,
                  pg_catalog.pg_get_function_result(p.oid) AS ret,
                  pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                  pg_catalog.has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app_exec,
                  pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker_exec
             FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'ludy_meetings' AND p.proname LIKE 'search\\_%'`,
        )
      ).rows,
    );
    // The names are part of the contract: another search definer is a new surface to review.
    expect(rows.map((r) => r.sig)).toEqual([SEARCH]);
    for (const row of rows) {
      expect(row.secdef).toBe(true);
      expect(row.config?.some((s) => s === 'search_path=pg_catalog, pg_temp')).toBe(true);
      expect(row.public_exec).toBe(false);
      // ludy_app and ludy_worker inherit the grant of ludy_tenant; the worker's system context is refused inside (the test above), and no login role has a grant of its own (below).
      expect(row.ret).toBe('TABLE(id uuid)');
    }
    // The grant belongs to ludy_tenant, not to a login role directly.
    const direct = await admin((c) => c.query(`SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a WHERE p.proname = 'search_segment_ids' AND a.privilege_type = 'EXECUTE' AND a.grantee <> 'ludy_tenant'::regrole AND a.grantee <> p.proowner`));
    expect(direct.rowCount).toBe(0);
  });

  it('keeps the folded words a generated column nothing writes, rebuilt from the text on every update', async () => {
    const col = await admin((c) => c.query<{ attgenerated: string; typ: string }>(`SELECT a.attgenerated, pg_catalog.format_type(a.atttypid, NULL) AS typ FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'ludy_meetings.transcript_segment'::regclass AND a.attname = 'search' AND NOT a.attisdropped`));
    expect(col.rows[0]).toEqual({ attgenerated: 's', typ: 'tsvector' });
    // No role writes it: an insert or update that names it is refused by the database, as the owner's too.
    await expect(admin((c) => c.query(`UPDATE ludy_meetings.transcript_segment SET search = to_tsvector('simple', 'x') WHERE id = $1`, [seg.sharedPublished]))).rejects.toMatchObject({ code: '428C9' });
    // An update of the text rebuilds it in the same statement: the old words are gone, the new ones are there.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(`UPDATE ludy_meetings.transcript_segment SET text = 'Giá mới hoàn toàn' WHERE id = $1`, [seg.sharedDraft]);
      const words = (await c.query<{ search: string }>(`SELECT search::text AS search FROM ludy_meetings.transcript_segment WHERE id = $1`, [seg.sharedDraft])).rows[0]?.search ?? '';
      await c.query('ROLLBACK');
      expect(words).toContain('hoan');
      expect(words).not.toContain('chiet');
    });
    // Nor an insert that names it, from the login role that writes meeting text.
    const named = await outcome(
      run(member('the recorder', () => users.recorder), (c) =>
        c.query(`INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage, search) SELECT org_id, meeting_id, 0, 1, 'Hà', 'x', 'draft', to_tsvector('simple', 'chiet') FROM ludy_meetings.transcript_segment WHERE id = $1`, [seg.hiddenDraft]),
      ),
    );
    expect(named).toMatchObject({ ok: false, code: '428C9' });
  });
});
