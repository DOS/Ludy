// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7): only ludy_worker may execute ludy_finance.document_request_reminders_due(uuid, integer),
// a pinned SECURITY DEFINER cross-org pre-filter that refuses any non-worker session even if EXECUTE were granted (#10569).
// Keep this directory self-contained: import package code under test, never helpers from outside test/invariant/.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';
import { createDbClient, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const FN = 'ludy_finance.document_request_reminders_due(uuid,integer)';
const ROLES = ['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'ludy_prober', 'ludy_reporter'];

const suite = ADMIN ? describe : describe.skip;

suite('document_request_reminders_due worker-only invariants on PostgreSQL (#10569)', () => {
  const dbName = `ludy_test_docreqrem_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';

  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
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
    const loginUrl = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    appUrl = loginUrl('ludy_app', 'test-app-pw');
    workerUrl = loginUrl('ludy_worker', 'test-worker-pw');
  });

  afterAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lets only ludy_worker execute ludy_finance.document_request_reminders_due with pinned search_path', async () => {
    const { matrix, shape } = await withClient(adminUrl, async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role FROM unnest($1::text[]) r WHERE has_function_privilege(r, $2::regprocedure, 'EXECUTE') ORDER BY 1`,
        [ROLES, FN],
      );
      const { rows: defs } = await c.query<{ definer: boolean; config: string[]; public: boolean }>(
        `SELECT p.prosecdef AS definer, p.proconfig AS config,
                EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0) AS public
         FROM pg_proc p WHERE p.oid = $1::regprocedure`,
        [FN],
      );
      return { matrix: rows, shape: defs };
    });
    expect(matrix).toEqual([{ role: 'ludy_worker' }]);
    expect(shape).toEqual([{ definer: true, config: ['search_path=pg_catalog, pg_temp'], public: false }]);

    await expect(
      withClient(appUrl, (c) => c.query('SELECT * FROM ludy_finance.document_request_reminders_due($1::uuid, $2::int)', [null, 10])),
    ).rejects.toMatchObject({ code: '42501' });

    const res = await withClient(workerUrl, (c) =>
      c.query<{ org_id: string }>('SELECT org_id FROM ludy_finance.document_request_reminders_due($1::uuid, $2::int)', [null, 10]),
    );
    expect(Array.isArray(res.rows)).toBe(true);
  });
});
