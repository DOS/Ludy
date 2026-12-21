// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant (Decision 7, Refs #9546): worker-only SECURITY DEFINER helpers for CRM batch enrichment
// (`ludy_crm.enrichment_due_schedules`, `ludy_crm.enrichment_stale_runs`, `ludy_crm.enrichment_prune_orgs`)
// execute exclusively as `ludy_worker` with no active tenant/system context (`ctx_actor_type() IS NOT NULL` raises 42501),
// have zero execute grants for `PUBLIC`, `ludy_tenant`, `ludy_app`, or `ludy_definer_tenant`, and pin `search_path = pg_catalog, pg_temp`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const WORKER_DEFINERS = [
  'ludy_crm.enrichment_due_schedules(timestamp with time zone,uuid,integer)',
  'ludy_crm.enrichment_stale_runs(timestamp with time zone,timestamp with time zone,uuid,integer)',
  'ludy_crm.enrichment_prune_orgs(timestamp with time zone,uuid,integer)',
] as const;

suite('CRM batch enrichment worker-only definers invariant (#9546)', () => {
  const dbName = `ludy_test_crm_enrich_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';
  let orgId = '';

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const rootUrl = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: rootUrl.toString() });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    rootUrl.pathname = `/${dbName}`;
    adminUrl = rootUrl.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);

    const passwords = { app: `app_${randomUUID()}`, worker: `wrk_${randomUUID()}` };
    await setActiveRolePasswords(adminUrl, { ludy_app: passwords.app, ludy_worker: passwords.worker }, dbIds);
    const urlFor = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appUrl = urlFor('ludy_app', passwords.app);
    workerUrl = urlFor('ludy_worker', passwords.worker);

    const appPool = createDbPool({ connectionString: appUrl, max: 2 }, dbIds);
    try {
      const db = createDb(appPool);
      const appRuntime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands],
        queries: [...kernelQueries({ inboundDomain: null })],
      });
      const owner = await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `owner-${randomUUID().slice(0, 8)}@enrich-inv.test`,
        name: null,
      });
      const created = await createOrg(
        appRuntime,
        { type: 'user', userId: owner, aal: 'aal1' },
        `Enrich Inv ${randomUUID().slice(0, 6)}`,
      );
      orgId = created.orgId;
    } finally {
      await appPool.end();
    }
  }, 120_000);

  afterAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('restricts EXECUTE to ludy_worker only, pins search_path, and rejects active tenant/system contexts with 42501', async () => {
    await withAdmin(async (adminClient) => {
      for (const sig of WORKER_DEFINERS) {
        const { rows } = await auditRoleFunctionExecute(adminClient, dbIds, sig, ['ludy_worker']);
        expect(rows.length).toBeGreaterThan(0);
        for (const r of rows) {
          expect(r.ok, `${sig} role=${r.rolname}`).toBe(r.expected);
        }

        const procRes = await adminClient.query<{ prosecdef: boolean; proconfig: string[] | null }>(
          'SELECT prosecdef, proconfig FROM pg_catalog.pg_proc WHERE oid = $1::regprocedure',
          [sig],
        );
        expect(procRes.rows[0]?.prosecdef, sig).toBe(true);
        expect(procRes.rows[0]?.proconfig, sig).toContain('search_path=pg_catalog, pg_temp');
      }
    });

    const appClient = createDbClient({ connectionString: appUrl }, dbIds);
    await appClient.connect();
    try {
      await expect(appClient.query('SELECT * FROM ludy_crm.enrichment_due_schedules(now(), NULL, 10)')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(appClient.query('SELECT * FROM ludy_crm.enrichment_stale_runs(now(), now(), NULL, 10)')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(appClient.query('SELECT * FROM ludy_crm.enrichment_prune_orgs(now(), NULL, 10)')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await appClient.end();
    }

    const workerClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await workerClient.connect();
    try {
      // Allowed bare (outside tenant/system context):
      await expect(workerClient.query('SELECT * FROM ludy_crm.enrichment_due_schedules(now(), NULL, 10)')).resolves.toBeTruthy();
      await expect(workerClient.query('SELECT * FROM ludy_crm.enrichment_stale_runs(now(), now(), NULL, 10)')).resolves.toBeTruthy();
      await expect(workerClient.query('SELECT * FROM ludy_crm.enrichment_prune_orgs(now(), NULL, 10)')).resolves.toBeTruthy();

      // Refused inside an active system context (42501); isolate each call so 25P02 never masks subsequent checks:
      for (const query of [
        'SELECT * FROM ludy_crm.enrichment_due_schedules(now(), NULL, 10)',
        'SELECT * FROM ludy_crm.enrichment_stale_runs(now(), now(), NULL, 10)',
        'SELECT * FROM ludy_crm.enrichment_prune_orgs(now(), NULL, 10)',
      ]) {
        await workerClient.query('BEGIN');
        try {
          await workerClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
          await expect(workerClient.query(query)).rejects.toMatchObject({
            code: '42501',
          });
        } finally {
          await workerClient.query('ROLLBACK');
        }
      }
    } finally {
      await workerClient.end();
    }
  });
});
