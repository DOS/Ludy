// SPDX-License-Identifier: AGPL-3.0-only
// Narrow SECURITY DEFINER `ludy_finance.account_number_is_own(text)` (#6393, option B of #2484 item 2) on PostgreSQL 17:
//   - pinned SECURITY DEFINER, STABLE, `search_path = pg_catalog, pg_temp`, EXECUTE granted solely to `ludy_tenant`
//     (revoked from PUBLIC, ludy_app, ludy_worker, ludy_definer_tenant);
//   - raises `NO_CONTEXT` (42501) when called without an active org context;
//   - returns false for NULL, empty string, non-digits, <6 digits, and >20 digits;
//   - enforces strict org isolation across recorded `bank_account_number` and `bank_feed_account` rows;
//   - bypasses `le_scope` within the caller's own org so a scoped member still gets true for another entity's own
//     recorded and feed-mapped account numbers, while an opaque-id mapping (`bank_sepay`, `bank_wise`, `bank_stripe`)
//     with `account_number IS NULL` or '' returns false.
// Part of the invariant suite: imports only package code under test and test/invariant/fixtures.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const FN_SIG = 'ludy_finance.account_number_is_own(text)';

suite('ludy_finance.account_number_is_own definer invariant (#6393)', () => {
  const dbName = `ludy_test_acc_is_own_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let orgA = '';
  let orgB = '';
  let entityA = '';
  let entityB = '';
  let ownerA = '';
  let scopedMemberA = '';
  let ownerB = '';

  async function sqlAdmin<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await client.query<R>(text, params);
    } finally {
      await client.end();
    }
  }

  async function inUserContext<T>(userId: string, orgId: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: appUrl }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await enterUser(client, userId, orgId);
      try {
        return await fn(client);
      } finally {
        await client.query('ROLLBACK');
      }
    } finally {
      await client.end();
    }
  }

  async function isOwnAs(userId: string, orgId: string, digits: string | null): Promise<boolean> {
    return inUserContext(userId, orgId, async (client) => {
      const res = await client.query<{ own: boolean }>('SELECT ludy_finance.account_number_is_own($1::text) AS own', [digits]);
      return res.rows[0]?.own === true;
    });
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
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });

    ownerA = await upsertIdentity(db, { issuer: 'acc-is-own', subject: 'owner-a', email: 'owner-a@acc-is-own.test', name: 'Owner A' });
    scopedMemberA = await upsertIdentity(db, { issuer: 'acc-is-own', subject: 'scoped-a', email: 'scoped-a@acc-is-own.test', name: 'Scoped Member A' });
    ownerB = await upsertIdentity(db, { issuer: 'acc-is-own', subject: 'owner-b', email: 'owner-b@acc-is-own.test', name: 'Owner B' });

    orgA = (await createOrg(runtime, { type: 'user', userId: ownerA, aal: 'aal1' }, 'Org A Own Account')).orgId;
    orgB = (await createOrg(runtime, { type: 'user', userId: ownerB, aal: 'aal1' }, 'Org B Own Account')).orgId;

    entityA = (
      await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [orgA],
      )
    ).rows[0]!.id;
    entityB = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhanh Entity B', 'branch', $2) RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgA, scopedMemberA],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgA, scopedMemberA, entityA, ownerA],
    );

    // Org A / Entity B own numbers: recorded, sandbox feed (explicit + external_account_id), and SePay feed (opaque NULL + explicit).
    const connASandbox = randomUUID();
    const connASepay = randomUUID();
    const connAWise = randomUUID();
    const connAStripe = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number)
       VALUES ($1, $2, '1121', '333344445566')`,
      [orgA, entityB],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'bank_sandbox', 'sandbox-a', 'Sandbox A', $4),
              ($1, $3, 'bank_sepay', 'sepay-a', 'SePay A', $4),
              ($1, $5, 'bank_wise', 'wise-a', 'Wise A', $4),
              ($1, $6, 'bank_stripe', 'stripe-a', 'Stripe A', $4)`,
      [orgA, connASandbox, connASepay, ownerA, connAWise, connAStripe],
    );
    await sqlAdmin(
      `INSERT INTO ludy_finance.bank_feed_account (org_id, legal_entity_id, channel_connection_id, external_account_id, account_number, bank_account)
       VALUES ($1, $2, $3, 'ext-explicit-a', '3333555566', '1121'),
              ($1, $2, $3, 'SBX-3333666677', NULL, '1121'),
              ($1, $2, $4, '11223344-5566-7788-9900-aabbccddeeff', NULL, '1121'),
              ($1, $2, $4, '99887766-5544-3322-1100-aabbccddeeff', '3333777788', '1121'),
              ($1, $2, $5, '44445555:66667777:USD', NULL, '1121'),
              ($1, $2, $5, '44445555:88889999:EUR', '', '1121'),
              ($1, $2, $5, '44445555:12121212:GBP', '3333888899', '1121'),
              ($1, $2, $6, 'balance_5555666677', NULL, '1121')`,
      [orgA, entityB, connASandbox, connASepay, connAWise, connAStripe],
    );

    // Org B own numbers: recorded and feed-mapped (explicit + non-opaque external_account_id).
    const connBSandbox = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_finance.bank_account_number (org_id, bank_account, account_number)
       VALUES ($1, '1121', '2222333344')`,
      [orgB],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'bank_sandbox', 'sandbox-b', 'Sandbox B', $3)`,
      [orgB, connBSandbox, ownerB],
    );
    await sqlAdmin(
      `INSERT INTO ludy_finance.bank_feed_account (org_id, channel_connection_id, external_account_id, account_number, bank_account)
       VALUES ($1, $2, 'ext-explicit-b', '2222444455', '1121'),
              ($1, $2, 'SBX-2222555566', NULL, '1121')`,
      [orgB, connBSandbox],
    );
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER, STABLE, search_path, and EXECUTE solely to ludy_tenant', async () => {
    const tenant = dbIds ? dbIds.role('tenant') : 'ludy_tenant';
    const fn = await sqlAdmin<{ prosecdef: boolean; provolatile: string; proconfig: string[] | null }>(
      `SELECT prosecdef, provolatile, proconfig
         FROM pg_catalog.pg_proc
        WHERE oid = pg_catalog.to_regprocedure($1)::oid`,
      [FN_SIG],
    );
    expect(fn.rows).toHaveLength(1);
    expect(fn.rows[0]?.prosecdef).toBe(true);
    expect(fn.rows[0]?.provolatile).toBe('s');
    expect(fn.rows[0]?.proconfig).toContain('search_path=pg_catalog, pg_temp');

    const grantees = await sqlAdmin<{ grantee: string }>(
      `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee
         FROM pg_catalog.pg_proc p
         CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
         LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE p.oid = pg_catalog.to_regprocedure($1)::oid
          AND a.privilege_type = 'EXECUTE'
          AND a.grantee <> p.proowner
        ORDER BY 1`,
      [FN_SIG],
    );
    expect(grantees.rows.map((r) => r.grantee)).toEqual([tenant]);

    // Effective EXECUTE matrix across all non-system, non-superuser roles matches bank_party_rule_hash (ludy_tenant only).
    const mismatch = await sqlAdmin<{ rolname: string }>(
      `SELECT r.rolname
         FROM pg_catalog.pg_roles r
        WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper
          AND pg_catalog.has_function_privilege(r.oid, pg_catalog.to_regprocedure($1), 'EXECUTE')
              IS DISTINCT FROM pg_catalog.has_function_privilege(r.oid, pg_catalog.to_regprocedure('ludy_finance.bank_party_rule_hash(text,text)'), 'EXECUTE')`,
      [FN_SIG],
    );
    expect(mismatch.rows).toEqual([]);

    // Login roles inherit ludy_tenant, so direct calls without entering a tenant context hit the NO_CONTEXT (42501) guard.
    for (const url of [appUrl, workerUrl]) {
      const client = createDbClient({ connectionString: url }, dbIds);
      await client.connect();
      try {
        await expect(client.query(`SELECT ludy_finance.account_number_is_own('333344445566')`)).rejects.toMatchObject({
          code: '42501',
          message: expect.stringMatching(/NO_CONTEXT/),
        });
      } finally {
        await client.end();
      }
    }
  });

  it('raises NO_CONTEXT (42501) when called without an active org context', async () => {
    await expect(sqlAdmin(`SELECT ludy_finance.account_number_is_own('333344445566')`)).rejects.toMatchObject({
      code: '42501',
      message: expect.stringMatching(/NO_CONTEXT/),
    });

    const client = createDbClient({ connectionString: appUrl }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${dbIds ? dbIds.role('tenant') : 'ludy_tenant'}`);
      await expect(client.query(`SELECT ludy_finance.account_number_is_own('333344445566')`)).rejects.toMatchObject({
        code: '42501',
        message: expect.stringMatching(/NO_CONTEXT/),
      });
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });

  it('returns false for NULL, empty string, non-digits, fewer than 6 digits, and more than 20 digits', async () => {
    for (const bad of [null, '', '12AB34', '123 456', '12345', '123456789012345678901']) {
      expect(await isOwnAs(ownerA, orgA, bad), String(bad)).toBe(false);
    }
  });

  it('enforces strict org isolation for recorded and bank-feed account numbers', async () => {
    for (const orgBNumber of ['2222333344', '2222444455', '2222555566']) {
      expect(await isOwnAs(ownerA, orgA, orgBNumber), `org A sees ${orgBNumber}`).toBe(false);
      expect(await isOwnAs(ownerB, orgB, orgBNumber), `org B sees ${orgBNumber}`).toBe(true);
    }
    for (const orgANumber of ['333344445566', '3333555566', '3333666677', '3333777788']) {
      expect(await isOwnAs(ownerB, orgB, orgANumber), `org B sees ${orgANumber}`).toBe(false);
    }
  });

  it('bypasses le_scope within the same org while respecting the opaque-id NULL guard', async () => {
    // Prove RLS hides Entity B's rows from scopedMemberA directly.
    const visibleToScoped = await inUserContext(scopedMemberA, orgA, async (client) => {
      const recorded = (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_finance.bank_account_number')).rows[0]?.n;
      const fed = (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_finance.bank_feed_account')).rows[0]?.n;
      return { recorded, fed };
    });
    expect(visibleToScoped).toEqual({ recorded: 0, fed: 0 });

    // Entity B's own numbers still return true through the definer.
    expect(await isOwnAs(scopedMemberA, orgA, '333344445566')).toBe(true);
    expect(await isOwnAs(scopedMemberA, orgA, '3333555566')).toBe(true);
    expect(await isOwnAs(scopedMemberA, orgA, '3333666677')).toBe(true);
    expect(await isOwnAs(scopedMemberA, orgA, '3333777788')).toBe(true);

    // SePay opaque external_account_id digits are never treated as own when account_number IS NULL (or overridden).
    expect(await isOwnAs(scopedMemberA, orgA, '11223344556677889900')).toBe(false);
    expect(await isOwnAs(scopedMemberA, orgA, '99887766554433221100')).toBe(false);
    expect(await isOwnAs(scopedMemberA, orgA, '9999888877')).toBe(false);

    // The same for Wise and Stripe (#12909), to the owner as well; a number stored on such a mapping still counts.
    for (const userId of [ownerA, scopedMemberA]) {
      for (const idDigits of ['4444555566667777', '4444555588889999', '4444555512121212', '44445555', '5555666677']) {
        expect(await isOwnAs(userId, orgA, idDigits), idDigits).toBe(false);
      }
      expect(await isOwnAs(userId, orgA, '3333888899')).toBe(true);
    }
  });
});
