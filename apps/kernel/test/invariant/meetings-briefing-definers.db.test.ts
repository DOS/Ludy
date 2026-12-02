// SPDX-License-Identifier: AGPL-3.0-only
// The two worker definers of the morning briefing, pinned (#5882, found in the review of #5803; #5798, #5799, #5790) on PostgreSQL 17:
//   - `morning_brief_lines_upsert` and `morning_briefing_window` are SECURITY DEFINER with a pinned search_path, and the worker login alone may execute them (not PUBLIC, not the API
//     login, not the tenant role, not any other Ludy role);
//   - `morning_brief_lines_upsert` refuses a meeting the member cannot read (BRIEF_LINES_MEETING_NOT_READABLE) and stores nothing, while the same call for a meeting the member reads stores its lines
//     (so the refusal is the check, not a broken call);
//   - the API login cannot call either definer at all.
// The reserved `meetings.` mail source is pinned next to this file (`mail-reserved-source.test.ts`). Part of the invariant suite: imports only package code under test and test/invariant/fixtures.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { auditRoleFunctionExecute, createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ZONE = 'Asia/Ho_Chi_Minh';
const UPSERT = 'ludy_meetings.morning_brief_lines_upsert(uuid,uuid,uuid,jsonb,timestamptz)';
const WINDOW = 'ludy_meetings.morning_briefing_window(date)';
const SNAPSHOT = 'ludy_meetings.morning_brief_source_snapshot(uuid,uuid,uuid,uuid,uuid)';

suite('morning briefing definers (#5882)', () => {
  const dbName = `ludy_test_briefing_definers_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const NAMES: Record<string, string> = { owner: 'Chủ Bản Tin', rec: 'Người Ghi Họp', reader: 'Người Đọc Họp', outsider: 'Người Ngoài Họp' };
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });

  async function sqlAdmin<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await client.query<R>(text, params);
    } finally {
      await client.end();
    }
  }

  async function createMeeting(recorder: string, title: string, readers: string[]): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting
         (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status,
          consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $3, 'vi', now(), now() + interval '30 minutes', 1800, $4, 'attendees', 'ready',
               'told_at_start', $4, now(), '1.0', current_date + 20, current_date + 365)`,
      [orgId, id, title, users[recorder]],
    );
    for (const reader of readers) {
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [orgId, randomUUID(), id, users[reader]]);
    }
    return id;
  }

  // The worker login in the org's system context, the way the sweep runs it. Returns the error the call raised, or null.
  async function upsertAsWorker(who: string, meetingId: string): Promise<{ code?: string; message?: string } | null> {
    const client = createDbClient({ connectionString: workerUrl }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      try {
        await client.query(`SELECT ludy_meetings.morning_brief_lines_upsert($1::uuid, $2::uuid, $3::uuid, $4::jsonb, now() + interval '12 hours')`, [orgId, users[who], meetingId, JSON.stringify(['Một dòng chuẩn bị'])]);
        await client.query('COMMIT');
        return null;
      } catch (error) {
        await client.query('ROLLBACK');
        const e = error as { code?: string; message?: string };
        return { ...(e.code !== undefined ? { code: e.code } : {}), ...(e.message !== undefined ? { message: e.message } : {}) };
      }
    } finally {
      await client.end();
    }
  }

  const storedLines = (who: string, meetingId: string) =>
    sqlAdmin<{ lines: string[] }>(`SELECT lines FROM ludy_meetings.morning_brief_lines WHERE org_id = $1 AND user_id = $2 AND meeting_id = $3`, [orgId, users[who], meetingId]).then((r) => r.rows);

  async function snapshotAsWorker(
    who: string,
    meetingId: string,
    sourceMeetingId: string | null = null,
    partyId: string | null = null,
  ): Promise<{ error: { code?: string; message?: string } | null; rowCount: number }> {
    const client = createDbClient({ connectionString: workerUrl }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      try {
        const res = await client.query(
          `SELECT * FROM ludy_meetings.morning_brief_source_snapshot($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid)`,
          [orgId, users[who], meetingId, sourceMeetingId, partyId],
        );
        await client.query('COMMIT');
        return { error: null, rowCount: res.rowCount ?? res.rows.length };
      } catch (error) {
        await client.query('ROLLBACK');
        const e = error as { code?: string; message?: string };
        return {
          error: { ...(e.code !== undefined ? { code: e.code } : {}), ...(e.message !== undefined ? { message: e.message } : {}) },
          rowCount: 0,
        };
      }
    } finally {
      await client.end();
    }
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
    const login = (role: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(role) : role;
      url.password = password;
      return url.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');
    const appPool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    pools.push(appPool);
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    for (const key of Object.keys(NAMES)) {
      users[key] = await upsertIdentity(db, { issuer: 'briefing-definers', subject: key, email: `${key}@briefing-definers.test`, name: NAMES[key] as string });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Bản Tin Bất Biến')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.rec, users.reader, users.outsider]);
    // The two members whose lines are asked for are eligible: the morning notice on, with Vy lines (the command is the one a member uses).
    for (const who of ['reader', 'outsider']) {
      await runtime.execute('meetings.morning.set', { enabled: true, minute: 420, timeZone: ZONE, language: 'vi', content: 'full', vyLines: true }, { actor: asUser(who), orgId });
    }
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins both definers: SECURITY DEFINER, a pinned search_path, and EXECUTE for the worker login alone', async () => {
    const worker = dbIds ? dbIds.role('worker') : 'ludy_worker';
    for (const signature of [UPSERT, WINDOW, SNAPSHOT]) {
      const fn = await sqlAdmin<{ prosecdef: boolean; proconfig: string[] | null }>(`SELECT prosecdef, proconfig FROM pg_catalog.pg_proc WHERE oid = pg_catalog.to_regprocedure($1)::oid`, [signature]);
      expect(fn.rows, signature).toHaveLength(1);
      expect(fn.rows[0]?.prosecdef, signature).toBe(true);
      expect(fn.rows[0]?.proconfig, signature).toContain('search_path=pg_catalog, pg_temp');

      // Every grantee of EXECUTE (PUBLIC shows as 'PUBLIC') but the function's owner: the worker login only.
      const grantees = await sqlAdmin<{ grantee: string }>(
        `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee
           FROM pg_catalog.pg_proc p
           CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
           LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
          WHERE p.oid = pg_catalog.to_regprocedure($1)::oid AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
          ORDER BY 1`,
        [signature],
      );
      expect(grantees.rows.map((r) => r.grantee), signature).toEqual([worker]);
    }

    // What each role can really do, membership included: the worker may, no other role that is not a superuser or a built-in one may.
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      for (const signature of [UPSERT, WINDOW, SNAPSHOT]) {
        const { rows, activeAllowed } = await auditRoleFunctionExecute(adminClient, dbIds, signature, ['crove_worker'], 'non_system');
        expect(rows.some((r) => r.rolname === activeAllowed[0] && r.ok), `active role ${activeAllowed[0]} executes ${signature}`).toBe(true);
        expect(rows.filter((r) => r.ok !== r.expected), `${signature}: a role whose EXECUTE is not the worker's`).toEqual([]);
      }
    } finally {
      await adminClient.end();
    }
  });

  it('refuses the API login either definer at all', async () => {
    const client = createDbClient({ connectionString: appUrl }, dbIds);
    await client.connect();
    try {
      await expect(client.query(`SELECT ludy_meetings.morning_brief_lines_upsert($1::uuid, $2::uuid, $3::uuid, '[]'::jsonb, now() + interval '1 hour')`, [orgId, users.reader, randomUUID()])).rejects.toThrow(/permission denied/i);
      await expect(client.query(`SELECT * FROM ludy_meetings.morning_briefing_window(current_date)`)).rejects.toThrow(/permission denied/i);
      await expect(client.query(`SELECT * FROM ludy_meetings.morning_brief_source_snapshot($1::uuid, $2::uuid, $3::uuid, NULL::uuid, NULL::uuid)`, [orgId, users.reader, randomUUID()])).rejects.toThrow(/permission denied/i);
    } finally {
      await client.end();
    }
  });

  it('stores the lines of a meeting the member reads, and refuses and stores nothing for one they cannot read', async () => {
    const readable = await createMeeting('rec', 'Họp có người đọc', ['reader']);
    const hidden = await createMeeting('rec', 'Họp kín không có người này', []);

    // The control: the same call for a meeting the member reads goes through.
    expect(await upsertAsWorker('reader', readable)).toBeNull();
    expect((await storedLines('reader', readable))[0]?.lines).toEqual(['Một dòng chuẩn bị']);

    // The member who is neither the recorder nor a reader nor sees it by the org-visible rule is refused, and no row is written (#5799).
    const refused = await upsertAsWorker('outsider', hidden);
    expect(refused?.code).toBe('42501');
    expect(refused?.message).toMatch(/BRIEF_LINES_MEETING_NOT_READABLE/);
    expect(await storedLines('outsider', hidden)).toEqual([]);
    // Nor does the reader of the other meeting get a line for this one.
    expect((await upsertAsWorker('reader', hidden))?.message).toMatch(/BRIEF_LINES_MEETING_NOT_READABLE/);
    expect(await storedLines('reader', hidden)).toEqual([]);

    // morning_brief_source_snapshot enforces the same readability on both the target meeting and source meeting (#5924).
    const readableSnap = await snapshotAsWorker('reader', readable, readable, null);
    expect(readableSnap).toEqual({ error: null, rowCount: 1 });

    const hiddenTargetSnap = await snapshotAsWorker('outsider', hidden, null, null);
    expect(hiddenTargetSnap.error?.code).toBe('42501');
    expect(hiddenTargetSnap.error?.message).toMatch(/BRIEF_LINES_MEETING_NOT_READABLE/);

    const hiddenSourceSnap = await snapshotAsWorker('reader', readable, hidden, null);
    expect(hiddenSourceSnap.error?.code).toBe('42501');
    expect(hiddenSourceSnap.error?.message).toMatch(/BRIEF_LINES_MEETING_NOT_READABLE/);

    const missingSourceSnap = await snapshotAsWorker('reader', readable, randomUUID(), null);
    expect(missingSourceSnap.error?.code).toBe('22023');
    expect(missingSourceSnap.error?.message).toMatch(/BRIEF_LINES_MEETING_MISSING/);
  });
});
