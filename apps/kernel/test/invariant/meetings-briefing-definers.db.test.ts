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
const STORE = 'ludy_meetings.morning_brief_lines_store(uuid,uuid,uuid,uuid,uuid,uuid[],boolean,bytea,jsonb,timestamptz)';
const ERASE_FOR = 'ludy_meetings.morning_brief_lines_erase_for(text,text,uuid[],boolean,uuid[])';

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
  const NAMES: Record<string, string> = { owner: 'Chủ Bản Tin', rec: 'Người Ghi Họp', reader: 'Người Đọc Họp', outsider: 'Người Ngoài Họp', limited: 'Người Giới Hạn Chi Nhánh' };
  let branchAId = '';
  let branchBId = '';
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
    sqlAdmin<{ lines: string[]; source_meeting_id: string | null; party_id: string | null }>(
      `SELECT lines, source_meeting_id, party_id FROM ludy_meetings.morning_brief_lines WHERE org_id = $1 AND user_id = $2 AND meeting_id = $3`,
      [orgId, users[who], meetingId],
    ).then((r) => r.rows);

  async function storeAsWorker(
    who: string,
    meetingId: string,
    sourceMeetingId: string | null,
    partyId: string | null,
    decisions: readonly string[],
    partyName: string | null,
    lines: readonly string[] = ['Một dòng chuẩn bị'],
    options: { checkCrm?: boolean; partyVersion?: number | null; deals?: readonly unknown[] } = {},
  ): Promise<{ error: { code?: string; message?: string } | null; stored: boolean }> {
    const checkCrm = options.checkCrm ?? false;
    const partyVersion = partyId ? (options.partyVersion ?? 1) : null;
    const deals = options.deals ?? [];
    const client = createDbClient({ connectionString: workerUrl }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      try {
        const res = await client.query<{ stored: boolean }>(
          `SELECT ludy_meetings.morning_brief_lines_store(
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, ARRAY[]::uuid[], $6::boolean,
             ludy_meetings.morning_brief_digest_of(
               $4::uuid, $5::uuid, $7::integer, $6::boolean, $8::jsonb, '[]'::jsonb, $9::text, $10::jsonb
             ),
             $11::jsonb, now() + interval '12 hours'
           ) AS stored`,
          [
            orgId,
            users[who],
            meetingId,
            sourceMeetingId,
            partyId,
            checkCrm,
            partyVersion,
            JSON.stringify(decisions),
            partyName,
            JSON.stringify(deals),
            JSON.stringify(lines),
          ],
        );
        await client.query('COMMIT');
        return { error: null, stored: res.rows[0]?.stored === true };
      } catch (error) {
        await client.query('ROLLBACK');
        const e = error as { code?: string; message?: string };
        return {
          error: { ...(e.code !== undefined ? { code: e.code } : {}), ...(e.message !== undefined ? { message: e.message } : {}) },
          stored: false,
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
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member')`,
      [orgId, users.rec, users.reader, users.outsider, users.limited],
    );
    const brA = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh A', 'branch', $2) RETURNING id`,
      [orgId, users.owner],
    );
    const brB = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id`,
      [orgId, users.owner],
    );
    branchAId = brA.rows[0]!.id;
    branchBId = brB.rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgId, users.limited, branchAId, users.owner],
    );
    // The members whose lines are asked for are eligible: the morning notice on, with Vy lines (the command is the one a member uses).
    for (const who of ['reader', 'outsider', 'limited']) {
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

  it('pins the morning briefing definers: SECURITY DEFINER, a pinned search_path, and role-scoped EXECUTE', async () => {
    const worker = dbIds ? dbIds.role('worker') : 'ludy_worker';
    const tenant = dbIds ? dbIds.role('tenant') : 'ludy_tenant';
    for (const signature of [UPSERT, WINDOW, STORE]) {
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

    const eraseFn = await sqlAdmin<{ prosecdef: boolean; proconfig: string[] | null }>(`SELECT prosecdef, proconfig FROM pg_catalog.pg_proc WHERE oid = pg_catalog.to_regprocedure($1)::oid`, [ERASE_FOR]);
    expect(eraseFn.rows, ERASE_FOR).toHaveLength(1);
    expect(eraseFn.rows[0]?.prosecdef, ERASE_FOR).toBe(true);
    expect(eraseFn.rows[0]?.proconfig, ERASE_FOR).toContain('search_path=pg_catalog, pg_temp');
    const eraseGrantees = await sqlAdmin<{ grantee: string }>(
      `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee
         FROM pg_catalog.pg_proc p
         CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
         LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE p.oid = pg_catalog.to_regprocedure($1)::oid AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
        ORDER BY 1`,
      [ERASE_FOR],
    );
    expect(eraseGrantees.rows.map((r) => r.grantee), ERASE_FOR).toEqual([tenant]);

    // What each role can really do, membership included: the worker may, no other role that is not a superuser or a built-in one may.
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      for (const signature of [UPSERT, WINDOW, STORE]) {
        const { rows, activeAllowed } = await auditRoleFunctionExecute(adminClient, dbIds, signature, ['crove_worker'], 'non_system');
        expect(rows.some((r) => r.rolname === activeAllowed[0] && r.ok), `active role ${activeAllowed[0]} executes ${signature}`).toBe(true);
        expect(rows.filter((r) => r.ok !== r.expected), `${signature}: a role whose EXECUTE is not the worker's`).toEqual([]);
      }
      const mismatchRoles = await adminClient.query<{ rolname: string }>(
        `SELECT r.rolname
           FROM pg_catalog.pg_roles r
          WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper
            AND pg_catalog.has_function_privilege(r.oid, pg_catalog.to_regprocedure($1), 'EXECUTE')
                IS DISTINCT FROM pg_catalog.has_function_privilege(r.oid, pg_catalog.to_regprocedure('ludy_meetings.morning_brief_lines_erase(text,text)'), 'EXECUTE')`,
        [ERASE_FOR],
      );
      expect(mismatchRoles.rows).toEqual([]);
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
      await expect(client.query(`SELECT ludy_meetings.morning_brief_lines_store($1::uuid, $2::uuid, $3::uuid, NULL::uuid, NULL::uuid, ARRAY[]::uuid[], false, '\\x0000000000000000000000000000000000000000000000000000000000000000'::bytea, '[]'::jsonb, now() + interval '1 hour')`, [orgId, users.reader, randomUUID()])).rejects.toThrow(/permission denied/i);
    } finally {
      await client.end();
    }
  });

  it('stores the lines of a meeting the member reads, and refuses and stores nothing for one they cannot read', async () => {
    const readable = await createMeeting('rec', 'Họp có người đọc', ['reader']);
    const readableSource = await createMeeting('rec', 'Họp trước có người đọc', ['reader']);
    const hidden = await createMeeting('rec', 'Họp kín không có người này', []);
    const expired = await createMeeting('rec', 'Họp hết hạn chữ', ['reader']);
    await sqlAdmin(
      `UPDATE ludy_meetings.meeting SET text_retention_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date WHERE org_id = $1 AND id = $2`,
      [orgId, expired],
    );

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

    // Expired text retention date is refused on both upsert and store (#5924).
    const expiredUpsert = await upsertAsWorker('reader', expired);
    expect(expiredUpsert?.code).toBe('22023');
    expect(expiredUpsert?.message).toMatch(/BRIEF_LINES_MEETING_MISSING/);
    expect(await storedLines('reader', expired)).toEqual([]);

    const expiredStore = await storeAsWorker('reader', expired, null, null, [], null);
    expect(expiredStore.error?.code).toBe('22023');
    expect(expiredStore.error?.message).toMatch(/BRIEF_LINES_MEETING_MISSING/);
    expect(await storedLines('reader', expired)).toEqual([]);

    // expired has series_id = NULL and was tested above; link readable and readableSource in one series with readableSource earlier.
    const readableSeriesId = randomUUID();
    await sqlAdmin(
      `UPDATE ludy_meetings.meeting SET series_id = $3 WHERE org_id = $1 AND id = $2`,
      [orgId, readable, readableSeriesId],
    );
    await sqlAdmin(
      `UPDATE ludy_meetings.meeting
       SET series_id = $3, started_at = now() - interval '2 days', ended_at = now() - interval '2 days' + interval '30 minutes'
       WHERE org_id = $1 AND id = $2`,
      [orgId, readableSource, readableSeriesId],
    );
    const wrongSeriesSource = await createMeeting('rec', 'Họp khác chuỗi', ['reader']);
    await sqlAdmin(
      `UPDATE ludy_meetings.meeting
       SET series_id = $3, started_at = now() - interval '2 days', ended_at = now() - interval '2 days' + interval '30 minutes'
       WHERE org_id = $1 AND id = $2`,
      [orgId, wrongSeriesSource, randomUUID()],
    );

    // morning_brief_lines_store enforces readability and series precedence on both the target meeting and source meeting (#5924).
    const readableStore = await storeAsWorker('reader', readable, readableSource, null, [], null, ['Dòng từ store']);
    expect(readableStore).toEqual({ error: null, stored: true });
    expect((await storedLines('reader', readable))[0]).toMatchObject({ lines: ['Dòng từ store'], source_meeting_id: readableSource, party_id: null });

    const wrongSeriesStore = await storeAsWorker('reader', readable, wrongSeriesSource, null, [], null, ['Sai chuỗi']);
    expect(wrongSeriesStore).toEqual({ error: null, stored: false });
    expect((await storedLines('reader', readable))[0]?.lines).toEqual(['Dòng từ store']);

    const hiddenTargetStore = await storeAsWorker('outsider', hidden, null, null, [], null);
    expect(hiddenTargetStore.error?.code).toBe('42501');
    expect(hiddenTargetStore.error?.message).toMatch(/BRIEF_LINES_MEETING_NOT_READABLE/);
    expect(await storedLines('outsider', hidden)).toEqual([]);

    const hiddenSourceStore = await storeAsWorker('reader', readable, hidden, null, [], null, ['Không được ghi đè']);
    expect(hiddenSourceStore.error?.code).toBe('42501');
    expect(hiddenSourceStore.error?.message).toMatch(/BRIEF_LINES_MEETING_NOT_READABLE/);
    expect((await storedLines('reader', readable))[0]?.lines).toEqual(['Dòng từ store']);

    const missingSourceStore = await storeAsWorker('reader', readable, randomUUID(), null, [], null, ['Không được ghi đè']);
    expect(missingSourceStore.error?.code).toBe('22023');
    expect(missingSourceStore.error?.message).toMatch(/BRIEF_LINES_MEETING_MISSING/);

    // Unlinked party_id or a party outside an LE-scoped user's record_le returns false and stores nothing (#5924).
    const partyBId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách Chi Nhánh B', 'organization') RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.record_le (org_id, record_type, record_id, legal_entity_id, created_by)
       VALUES ($1, 'kernel.party', $2, $3, $4)`,
      [orgId, partyBId, branchBId, users.owner],
    );
    const limitedMeeting = await createMeeting('rec', 'Họp cho limited', ['limited']);

    const unlinkedPartyRes = await storeAsWorker('limited', limitedMeeting, null, partyBId, [], 'Khách Chi Nhánh B');
    expect(unlinkedPartyRes).toEqual({ error: null, stored: false });
    expect(await storedLines('limited', limitedMeeting)).toEqual([]);

    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, randomUUID(), limitedMeeting, partyBId, users.owner],
    );
    const outOfLeRes = await storeAsWorker('limited', limitedMeeting, null, partyBId, [], 'Khách Chi Nhánh B');
    expect(outOfLeRes).toEqual({ error: null, stored: false });
    expect(await storedLines('limited', limitedMeeting)).toEqual([]);

    // Forged party_id when meeting links a deal belonging to a different party returns false and stores nothing (B1, #5924).
    const partyAId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách Cơ Hội A', 'organization') RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    let actualStageId = (
      await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 AND kind = 'open' ORDER BY position LIMIT 1`,
        [orgId],
      )
    ).rows[0]?.id;
    if (!actualStageId) {
      actualStageId = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position)
         VALUES ($1, $2, 'Mới mở', 'open', 1)`,
        [orgId, actualStageId],
      );
    }
    const dealAId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by)
       VALUES ($1, $2, $3, 'Cơ hội A', 10000000, $4, 'a0', $5)`,
      [orgId, dealAId, partyAId, actualStageId, users.owner],
    );
    const dealMeeting = await createMeeting('rec', 'Họp gắn cơ hội A', ['reader']);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, deal_id, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, randomUUID(), dealMeeting, dealAId, users.owner],
    );
    // Use another org-wide partyCId so the rejection proves deal_id mismatch specifically blocks even when the party is readable.
    const partyCId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách Không Liên Quan C', 'organization') RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    const mismatchedDealParty = await storeAsWorker('reader', dealMeeting, null, partyCId, [], 'Khách Không Liên Quan C', ['Dòng giả mạo'], {
      checkCrm: true,
      partyVersion: 1,
    });
    expect(mismatchedDealParty).toEqual({ error: null, stored: false });
    expect(await storedLines('reader', dealMeeting)).toEqual([]);
  });
});
