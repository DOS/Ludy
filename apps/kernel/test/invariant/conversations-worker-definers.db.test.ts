// SPDX-License-Identifier: AGPL-3.0-only
// DB invariants for the worker-only conversation core definers (#2331 items 1 & 6):
//   - ludy_kernel.conversation_inbound_claim(integer, integer)  clamps p_limit to 1..1000 and is runnable by ludy_worker alone;
//   - ludy_kernel.conversation_stale_hides(integer, uuid, uuid)  returns cross-org stale hide targets and is runnable by ludy_worker alone.
// Part of the invariant suite: imports only package code under test and ./fixtures/.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));

const CLAIM = 'ludy_kernel.conversation_inbound_claim(integer,integer)';
const STALE_HIDES = 'ludy_kernel.conversation_stale_hides(integer,uuid,uuid)';
const DEFINERS = [CLAIM, STALE_HIDES] as const;
const SEARCH_PATH = 'search_path=pg_catalog, pg_temp';

describe.skipIf(!ADMIN)('conversation worker definers: security, search_path, and worker-only EXECUTE (#2331)', () => {
  const dbName = `ludy_test_conv_worker_def_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers;
  let adminClient: pg.Client;
  let appPool: pg.Pool;

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const dbBase = new URL(ADMIN as string);
    dbBase.pathname = `/${dbName}`;
    adminUrl = dbBase.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds.roleName('ludy_app');
    app.password = 'test-app-pw';

    adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    appPool = createRawPool({ connectionString: app.toString(), max: 2 }, dbIds);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end().catch(() => undefined);
    await adminClient?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER and search_path = pg_catalog, pg_temp on both functions', async () => {
    for (const signature of DEFINERS) {
      const { rows } = await adminClient.query<{ secdef: boolean; config: string[] | null }>(
        `SELECT p.prosecdef AS secdef, p.proconfig AS config
           FROM pg_catalog.pg_proc p
          WHERE p.oid = pg_catalog.to_regprocedure($1::text)::oid`,
        [signature],
      );
      expect(rows, `${signature} exists`).toHaveLength(1);
      expect(rows[0]?.secdef, `${signature} is SECURITY DEFINER`).toBe(true);
      expect(rows[0]?.config ?? [], `${signature} pins search_path`).toContain(SEARCH_PATH);
    }
  });

  it('grants EXECUTE to ludy_worker alone and denies PUBLIC, ludy_app, and every other role', async () => {
    for (const signature of DEFINERS) {
      const { rows: aclRows } = await adminClient.query<{ grantee: string }>(
        `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee
           FROM pg_catalog.pg_proc p
           CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
           LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
          WHERE p.oid = pg_catalog.to_regprocedure($1::text)::oid
            AND a.privilege_type = 'EXECUTE'
            AND a.grantee <> p.proowner
          ORDER BY 1`,
        [signature],
      );
      expect(aclRows.map((r) => r.grantee), `${signature} granted to worker only`).toEqual(['ludy_worker']);

      const audit = await auditRoleFunctionExecute(adminClient, dbIds, signature, ['crove_worker'], 'non_system');
      expect(audit.rows.some((r) => r.rolname === audit.activeAllowed[0] && r.ok), `worker can execute ${signature}`).toBe(true);
      expect(audit.rows.filter((r) => r.ok !== r.expected), `${signature} role EXECUTE matrix mismatch`).toEqual([]);
    }

    await expect(appPool.query('SELECT * FROM ludy_kernel.conversation_inbound_claim(10, 120)')).rejects.toMatchObject({ code: '42501' });
    await expect(appPool.query('SELECT * FROM ludy_kernel.conversation_stale_hides(10)')).rejects.toMatchObject({ code: '42501' });
  });

  it('clamps p_limit to 1..1000 in conversation_inbound_claim so NULL or negative inputs cannot claim unbounded rows (#2331 item 1)', async () => {
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.roleName('ludy_worker');
    workerUrl.password = 'test-worker-pw';
    const workerClient = new pg.Client({ connectionString: workerUrl.toString() });
    await workerClient.connect();
    try {
      await adminClient.query('DELETE FROM ludy_kernel.conversation_inbound_pending');
      await adminClient.query("INSERT INTO ludy_kernel.conversation_inbound_pending (provider, body) SELECT 'sandbox', 'x'::bytea FROM generate_series(1, 1005)");

      const nullClaim = await workerClient.query<{ seq: string }>('SELECT seq FROM ludy_kernel.conversation_inbound_claim(NULL, 60)');
      expect(nullClaim.rows).toHaveLength(1);

      const negClaim = await workerClient.query<{ seq: string }>('SELECT seq FROM ludy_kernel.conversation_inbound_claim(-5, 60)');
      expect(negClaim.rows).toHaveLength(1);

      const maxClaim = await workerClient.query<{ seq: string }>('SELECT seq FROM ludy_kernel.conversation_inbound_claim(5000, 60)');
      expect(maxClaim.rows).toHaveLength(1000);

      const restClaim = await workerClient.query<{ seq: string }>('SELECT seq FROM ludy_kernel.conversation_inbound_claim(10, 60)');
      expect(restClaim.rows).toHaveLength(3);
    } finally {
      await adminClient.query('DELETE FROM ludy_kernel.conversation_inbound_pending').catch(() => undefined);
      await workerClient.end().catch(() => undefined);
    }
  });

  it('refuses conversation_stale_hides inside an org-scoped transaction (NOT_ORGLESS, 42501)', async () => {
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.roleName('ludy_worker');
    workerUrl.password = 'test-worker-pw';
    const workerClient = new pg.Client({ connectionString: workerUrl.toString() });
    await workerClient.connect();
    try {
      await expect(workerClient.query('SELECT * FROM ludy_kernel.conversation_stale_hides(10)')).resolves.toBeDefined();

      for (const setupSql of [
        "SELECT pg_catalog.set_config('ludy.org_id', '00000000-0000-0000-0000-000000000001', true)",
        "SELECT pg_catalog.set_config('ludy.user_id', '00000000-0000-0000-0000-000000000001', true)",
        'SELECT pg_catalog.pg_advisory_xact_lock(1280656473, pg_catalog.pg_backend_pid())',
      ]) {
        await workerClient.query('BEGIN');
        try {
          await workerClient.query(setupSql);
          await expect(workerClient.query('SELECT * FROM ludy_kernel.conversation_stale_hides(10)')).rejects.toMatchObject({
            code: '42501',
            message: 'NOT_ORGLESS',
          });
        } finally {
          await workerClient.query('ROLLBACK').catch(() => undefined);
        }
      }
    } finally {
      await workerClient.end().catch(() => undefined);
    }
  });
});
